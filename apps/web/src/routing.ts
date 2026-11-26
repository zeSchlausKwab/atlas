import { isRoutingCell, unproject } from "../../../packages/format/src/index";
import { parseCoordinates } from "../../../packages/geocoding/src/index";
import {
  parseRoutingCellKey,
  type RoutingProgress,
} from "../../../packages/routing/src/paged";
import { OperationSession, executionText } from "./operations";
import {
  DEFAULT_SNAP_LIMIT_METERS,
  MAX_SNAP_LIMIT_METERS,
  MIN_SNAP_LIMIT_METERS,
  type Maneuver,
  type Position,
  type RouteResult,
} from "../../../packages/routing/src/index";
import { AtlasReader } from "../../../packages/format/src/reader";
import type { WorkspaceMap } from "../../../packages/renderer/src/workspace-map";
import { WorkerRouter } from "./worker-router";

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(`route-${id}`);
const distance = (meters: number) =>
  meters >= 1000
    ? `${(meters / 1000).toFixed(2)} km`
    : `${Math.round(meters)} m`;

const DEFAULT_ENDPOINT_NAMES: readonly [string, string] = [
  "Choose start on map",
  "Choose destination on map",
];
const DEFAULT_ROUTE_HINT =
  "Search, enter lat, lon, or pick A and B on the map.";
const NUMERIC_COORD_PAIR_RE =
  /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*,\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/;
const ENDPOINT_SEARCH_DEBOUNCE_MS = 160;
const ENDPOINT_PICKLIST_LIMIT = 6;
const BOUNDARY_EPS = 1e-6;

export interface RouteStateSnapshot {
  points: [Position | null, Position | null];
  names: [string, string];
  waypoints: Array<{ position: Position; name: string }>;
  snapLimitMeters: number;
}

export interface RouteSessionIdentity {
  reader: AtlasReader;
  sources?: readonly { id: string; reader: AtlasReader }[];
  composition?: { snapshot: string; sources: readonly { id: string; reader: AtlasReader }[] };
}

export interface MissingCellInfo {
  key: string;
  z: number;
  x: number;
  y: number;
  bounds: [number, number, number, number];
  center: [number, number];
  outerBoundary: boolean;
}

export interface MissingDataAnalysis {
  kind: "outer-boundary" | "internal-gap" | "offline-cache";
  cells: MissingCellInfo[];
  combinedBounds: [number, number, number, number] | null;
  hostPrepareUrl?: string;
}

export type ParsedEndpointInput =
  | { kind: "coordinates"; position: Position; label: string }
  | { kind: "invalid-coordinates"; error: string }
  | { kind: "query" };

interface EndpointCandidate {
  name: string;
  meta: string;
  position: Position;
}

function formatCoordLabel(position: Position) {
  return `${position[1].toFixed(5)}, ${position[0].toFixed(5)}`;
}

export function parseEndpointCoordinates(raw: string): ParsedEndpointInput {
  const trimmed = raw.trim();
  if (!NUMERIC_COORD_PAIR_RE.test(trimmed)) return { kind: "query" };
  try {
    const position = parseCoordinates(trimmed);
    return {
      kind: "coordinates",
      position,
      label: formatCoordLabel(position),
    };
  } catch (err) {
    return {
      kind: "invalid-coordinates",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function cellBoundsFromKey(key: string): Omit<MissingCellInfo, "outerBoundary"> | null {
  const parsed = parseRoutingCellKey(key);
  if (!parsed) return null;
  const { z, x, y } = parsed;
  const n = 2 ** z;
  const [west, north] = unproject(x / n, y / n);
  const [east, south] = unproject((x + 1) / n, (y + 1) / n);
  const [centerLon, centerLat] = unproject((x + 0.5) / n, (y + 0.5) / n);
  return {
    key,
    z,
    x,
    y,
    bounds: [west, south, east, north],
    center: [centerLon, centerLat],
  };
}

function extractHttpOrigin(rawUrl: string | undefined): string | undefined {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return undefined;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return undefined;
  }
}

export function hostPrepareUrlForReaders(
  readers: readonly AtlasReader[],
): string | undefined {
  for (const r of readers) {
    const src = r.source as { url?: string; apiUrl?: string } | undefined;
    const origin =
      extractHttpOrigin(src?.apiUrl) ??
      extractHttpOrigin(src?.url) ??
      extractHttpOrigin(r.options?.sourceId);
    if (origin) return `${origin}/host#prepare`;
  }
  return undefined;
}

function touchesOrOutsideBounds(
  cell: readonly [number, number, number, number],
  bounds: readonly [number, number, number, number],
): boolean {
  return (
    cell[0] <= bounds[0] + BOUNDARY_EPS ||
    cell[2] >= bounds[2] - BOUNDARY_EPS ||
    cell[1] <= bounds[1] + BOUNDARY_EPS ||
    cell[3] >= bounds[3] - BOUNDARY_EPS
  );
}

export function analyzeMissingRoutingData(
  missingKeys: readonly string[],
  reason: string,
  sources: readonly { reader: AtlasReader }[],
): MissingDataAnalysis {
  let minW = Infinity;
  let minS = Infinity;
  let maxE = -Infinity;
  let maxN = -Infinity;
  let allHaveCompleteBounds = sources.length > 0;
  let compW = Infinity;
  let compS = Infinity;
  let compE = -Infinity;
  let compN = -Infinity;

  for (const s of sources) {
    const b = s.reader.index.manifest.bounds;
    if (b[0] < minW) minW = b[0];
    if (b[1] < minS) minS = b[1];
    if (b[2] > maxE) maxE = b[2];
    if (b[3] > maxN) maxN = b[3];

    const cb = s.reader.index.manifest.transport?.federation?.completeBounds;
    if (cb) {
      if (cb[0] < compW) compW = cb[0];
      if (cb[1] < compS) compS = cb[1];
      if (cb[2] > compE) compE = cb[2];
      if (cb[3] > compN) compN = cb[3];
    } else {
      allHaveCompleteBounds = false;
    }
  }

  const combinedBounds: [number, number, number, number] | null =
    Number.isFinite(minW) &&
    Number.isFinite(minS) &&
    Number.isFinite(maxE) &&
    Number.isFinite(maxN)
      ? [minW, minS, maxE, maxN]
      : null;

  const combinedCompleteBounds: [number, number, number, number] | null =
    allHaveCompleteBounds &&
    Number.isFinite(compW) &&
    Number.isFinite(compS) &&
    Number.isFinite(compE) &&
    Number.isFinite(compN)
      ? [compW, compS, compE, compN]
      : null;

  const cells: MissingCellInfo[] = [];
  for (const key of missingKeys) {
    const geom = cellBoundsFromKey(key);
    if (!geom) continue;
    const outerBoundary =
      (combinedBounds
        ? touchesOrOutsideBounds(geom.bounds, combinedBounds)
        : false) ||
      (combinedCompleteBounds
        ? touchesOrOutsideBounds(geom.bounds, combinedCompleteBounds)
        : false);
    cells.push({ ...geom, outerBoundary });
  }

  const anyOffline = sources.some((s) => s.reader.offline);
  const cacheOrUnavailableReason =
    /not cached|cache|offline|unavailable from the selected hosts/i.test(reason);

  let kind: MissingDataAnalysis["kind"];
  if (cells.length > 0 && cells.every((c) => c.outerBoundary)) {
    kind = "outer-boundary";
  } else if (anyOffline) {
    kind = "offline-cache";
  } else if (
    cells.length > 0 &&
    cells.some((c) => c.outerBoundary) &&
    !cacheOrUnavailableReason
  ) {
    kind = "outer-boundary";
  } else if (cacheOrUnavailableReason) {
    kind = "offline-cache";
  } else {
    kind = "internal-gap";
  }

  return {
    kind,
    cells,
    combinedBounds,
    hostPrepareUrl: hostPrepareUrlForReaders(sources.map((s) => s.reader)),
  };
}

function routeIdentityKey(session: RouteSessionIdentity): string | undefined {
  if (session.composition?.snapshot) return `comp:${session.composition.snapshot}`;
  const m = session.reader.index.manifest;
  const f = m.transport?.federation;
  if (f) return `fed:${f.namespace}:${f.sourceRevision}:${f.contract}:${f.segmentIdentity}`;
  if (m.transport?.graphSnapshot) return `graph:${m.transport.graphSnapshot}`;
  return `snap:${m.snapshot}`;
}

export function shouldPreserveRouteState(
  prev: RouteSessionIdentity,
  next: RouteSessionIdentity,
): boolean {
  const prevKey = routeIdentityKey(prev);
  const nextKey = routeIdentityKey(next);
  if (prevKey && nextKey && prevKey === nextKey) return true;

  const prevSnaps = new Set(
    (prev.sources?.length ? prev.sources : [{ reader: prev.reader }]).map(
      (s) => s.reader.index.manifest.snapshot,
    ),
  );
  const nextSnaps = (
    next.sources?.length ? next.sources : [{ reader: next.reader }]
  ).map((s) => s.reader.index.manifest.snapshot);
  return nextSnaps.some((snap) => prevSnaps.has(snap));
}

export class RouteControls {
  private router: OperationSession;
  private localWorker?: WorkerRouter;
  private activeAbort?: AbortController;
  private points: [Position | null, Position | null] = [null, null];
  private names: [string, string] = [
    DEFAULT_ENDPOINT_NAMES[0],
    DEFAULT_ENDPOINT_NAMES[1],
  ];
  private waypoints: Array<{ position: Position; name: string }> = [];
  private snapLimitMeters = DEFAULT_SNAP_LIMIT_METERS;
  private picking: 0 | 1 | "waypoint" | null = null;
  private busy = false;
  private mode: "device" | "server" = "device";
  private revision = 0;
  private dead = false;
  private abort = new AbortController();
  private unsubscribeProgress?: () => void;
  private supported: boolean;
  private cells = new Map<string, { key: string; state: string }>();
  private waypointsEl?: HTMLDivElement;
  private addStopBtn?: HTMLButtonElement;
  private snapWrapEl?: HTMLLabelElement;
  private snapSelect?: HTMLSelectElement;
  private mountedDynamicNodes: HTMLElement[] = [];
  private endpointInputs: [HTMLInputElement | null, HTMLInputElement | null] = [
    null,
    null,
  ];
  private endpointResults: [HTMLUListElement | null, HTMLUListElement | null] =
    [null, null];
  private endpointCandidates: [EndpointCandidate[], EndpointCandidate[]] = [
    [],
    [],
  ];
  private endpointActiveIndex: [number, number] = [-1, -1];
  private endpointSearchRev: [number, number] = [0, 0];
  private endpointSearchQuery: [string, string] = ["", ""];
  private searchTimers: [
    ReturnType<typeof setTimeout> | undefined,
    ReturnType<typeof setTimeout> | undefined,
  ] = [undefined, undefined];

  private progress(p: RoutingProgress) {
    this.cells = new Map(p.cells.map((c) => [c.key, c]));
    this.drawCells();
    const composition = this.operations.composition;
    element("route-sources").replaceChildren(
      ...(composition?.sources ?? []).map((s) => {
        const li = document.createElement("li");
        const count = p.cells.filter(
          (c) => composition!.served.get(c.key)?.source === s.id,
        ).length;
        li.textContent = `${s.reader.index.manifest.name}: ${count} cells`;
        return li;
      }),
    );
    element("route-cell-metrics").textContent =
      `${p.loadedCells} cells used · ${p.reusedCells} reused · ${(p.fetchedBytes / 1e6).toFixed(2)} MB downloaded · ${(p.memoryBytes / 1048576).toFixed(1)} MiB estimated engine memory · ${p.computeMs.toFixed(0)} ms compute. ${this.reader.options.store?.available ? "Cached on this device (128 MiB limit)." : "Persistent storage unavailable; keep this tab open."}`;
  }

  private drawCells() {
    this.map.setRoutingCells(
      element<HTMLInputElement>("route-cell-overlay").checked
        ? [...this.cells.values()]
        : [],
    );
  }

  constructor(
    readonly reader: AtlasReader,
    readonly map: WorkspaceMap,
    readonly operations: OperationSession,
    initialState?: RouteStateSnapshot,
  ) {
    this.router = operations;
    this.supported =
      operations.routingAvailable || !!reader.index.manifest.transport;
    this.mountWaypointControls();
    this.mountEndpointInputs();
    const places = reader.index.manifest.places;
    const composed = operations.composed;
    const covered = (point: Position) =>
      (operations.composition?.sources ?? [{ reader }]).some((s) => {
        const [w, south, e, n] = s.reader.index.manifest.bounds;
        return (
          point[0] >= w && point[0] <= e && point[1] >= south && point[1] <= n
        );
      });
    const vienna = reader.index.manifest.name === "Vienna Plus";
    const danube =
      (composed || !vienna) &&
      covered([16.3696, 48.2027]) &&
      covered([17.1128, 48.1452]);
    const a = danube
        ? { name: "Vienna", coordinates: [16.3696, 48.2027] as Position }
        : vienna
          ? {
              name: "Stephansplatz",
              coordinates: [16.3731, 48.2085] as Position,
            }
          : places.find((p) => p.name === "Vaduz"),
      b = danube
        ? { name: "Bratislava", coordinates: [17.1128, 48.1452] as Position }
        : vienna
          ? { name: "Praterstern", coordinates: [16.3918, 48.2194] as Position }
          : places.find((p) => p.name === "Schaan");
    if (a && b) button("example").textContent = `Try ${a.name} → ${b.name} ↗`;
    const on = (id: string, action: () => void) =>
      button(id).addEventListener("click", action, {
        signal: this.abort.signal,
      });
    on("start", () => this.pick(0));
    on("end", () => this.pick(1));
    on("compare", () => void this.compare());
    on("calculate", () => void this.calculate());
    on("reverse", () => {
      this.points.reverse();
      this.names.reverse();
      this.waypoints.reverse();
      this.closeAllEndpointResults();
      this.syncEndpointInputs(true);
      this.renderWaypoints();
      this.map.setEndpoints(...this.points);
      void this.calculate();
    });
    on("clear", () => this.clear());
    on("example", () => {
      const start =
        !composed && vienna && this.operations.profile === "driving"
          ? { name: "Schottentor", coordinates: [16.3605, 48.2145] as Position }
          : a;
      if (!start || !b) return;
      this.points = [start.coordinates, b.coordinates];
      this.names = [start.name, b.name];
      this.waypoints = [];
      this.closeAllEndpointResults();
      this.syncEndpointInputs(true);
      this.renderWaypoints();
      this.map.setEndpoints(...this.points);
      this.map.fitPositions([start.coordinates, b.coordinates]);
      void this.calculate();
    });
    button("example").hidden = !a || !b;
    if (initialState) {
      this.restoreState(initialState);
    } else {
      this.clear();
    }
    element<HTMLSelectElement>("route-budget").value = String(
      operations.routingBudget.searchStates ?? 250000,
    );
    element("route-budget").addEventListener(
      "change",
      () => {
        operations.setRoutingBudget({
          searchStates: Number(
            element<HTMLSelectElement>("route-budget").value,
          ),
        });
        this.localWorker?.dispose();
        this.localWorker = undefined;
        this.profileChanged();
      },
      { signal: this.abort.signal },
    );
    on("cancel", () => {
      this.cancelActive();
      this.revision++;
      this.busy = false;
      this.update();
      element("route-result").textContent = "Routing cancelled.";
      element("route-result").dataset.state = "cancelled";
    });
    element("route-cell-panel").hidden = !(
      operations.composition || reader.index.manifest.transport
    );
    this.unsubscribeProgress = operations.subscribeProgress((p) => {
      if (!this.dead) this.progress(p);
    });
    element("route-cell-overlay").addEventListener(
      "change",
      () => this.drawCells(),
      { signal: this.abort.signal },
    );
    on("resume", () => {
      const input = element<HTMLInputElement>("offline");
      input.checked = false;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      void this.calculate();
    });
    on("beyond", () => {
      this.points = [
        [16.3731, 48.2085],
        [16.3124, 48.1859],
      ];
      this.names = ["Stephansplatz", "Schönbrunn"];
      this.waypoints = [];
      this.closeAllEndpointResults();
      this.syncEndpointInputs(true);
      this.renderWaypoints();
      map.setEndpoints(...this.points);
      map.fitPositions(this.points.filter((p): p is Position => p !== null));
      void this.calculate();
    });
    button("beyond").hidden = !vienna;
    void reader.options.store
      ?.keys(reader.index.manifest.snapshot)
      .then((keys) => {
        if (this.dead) return;
        for (const key of keys)
          if (isRoutingCell(key) && !this.cells.has(key))
            this.cells.set(key, { key, state: "cached" });
        this.drawCells();
      });
    if (!this.supported)
      element("route-hint").textContent =
        "This package has no walking graph. Rebuild it with the current generator.";
  }

  private findEndpointsContainer(): HTMLElement | null {
    const byId = document.getElementById("route-endpoints");
    if (byId) return byId;
    const startBtn = document.getElementById("route-start");
    const closest = startBtn?.closest?.(".route-endpoints") as HTMLElement | null;
    return closest ?? startBtn?.parentElement ?? null;
  }

  private mountWaypointControls() {
    const endpointsContainer = this.findEndpointsContainer();
    if (!endpointsContainer) return;

    // Defensively remove any stale dynamically mounted controls before mounting fresh ones.
    for (const selector of [
      "#route-waypoints",
      "#route-add-stop",
      ".route-snap-limit",
      "[data-route-dynamic='true']",
    ]) {
      for (const stale of endpointsContainer.querySelectorAll?.(selector) ?? []) {
        stale.remove();
      }
    }
    document.getElementById("route-waypoints")?.remove();
    document.getElementById("route-add-stop")?.remove();
    const staleSnap = document.getElementById("route-snap-limit");
    if (staleSnap) {
      const wrap = staleSnap.closest?.(".route-snap-limit") ?? staleSnap.parentElement;
      if (wrap?.className?.includes("route-snap-limit")) wrap.remove();
      else staleSnap.remove();
    }

    const list = document.createElement("div");
    list.className = "route-waypoints";
    list.id = "route-waypoints";
    const endBtn = document.getElementById("route-end");
    const endAnchor =
      (endBtn?.closest?.(".route-endpoint-field") as HTMLElement | null) ??
      endBtn;
    endpointsContainer.insertBefore(
      list,
      endAnchor && endAnchor.parentElement === endpointsContainer
        ? endAnchor
        : null,
    );
    this.waypointsEl = list;

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.id = "route-add-stop";
    addBtn.className = "text-button";
    addBtn.textContent = "+ Add stop";
    addBtn.addEventListener("click", () => this.pick("waypoint"), {
      signal: this.abort.signal,
    });
    endpointsContainer.append(addBtn);
    this.addStopBtn = addBtn;

    const snapWrap = document.createElement("label");
    snapWrap.className = "route-snap-limit";
    snapWrap.textContent = "Snap radius ";
    const select = document.createElement("select");
    select.id = "route-snap-limit";
    for (const meters of [150, 300, 500, 1000, 2000]) {
      const opt = document.createElement("option");
      opt.value = String(meters);
      opt.textContent = meters >= 1000 ? `${meters / 1000} km` : `${meters} m`;
      if (meters === DEFAULT_SNAP_LIMIT_METERS) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener(
      "change",
      () => {
        this.setSnapLimit(Number(select.value));
      },
      { signal: this.abort.signal },
    );
    snapWrap.append(select);
    endpointsContainer.append(snapWrap);
    this.snapWrapEl = snapWrap;
    this.snapSelect = select;
  }

  private mountEndpointInputs() {
    const endpointsContainer = this.findEndpointsContainer();
    const specs: Array<{
      index: 0 | 1;
      id: "start" | "end";
      placeholder: string;
      ariaLabel: string;
      listLabel: string;
    }> = [
      {
        index: 0,
        id: "start",
        placeholder: "Start place, street, or lat, lon",
        ariaLabel: "Start A place, street, or coordinates",
        listLabel: "Start A matches",
      },
      {
        index: 1,
        id: "end",
        placeholder: "Destination place, street, or lat, lon",
        ariaLabel: "Destination B place, street, or coordinates",
        listLabel: "Destination B matches",
      },
    ];

    for (const spec of specs) {
      let input = document.getElementById(
        `route-${spec.id}-input`,
      ) as HTMLInputElement | null;
      let results = document.getElementById(
        `route-${spec.id}-results`,
      ) as HTMLUListElement | null;

      // Fallback dynamic mount when used with minimal DOM fixtures lacking static inputs.
      if (!input && endpointsContainer) {
        const anchor = document.getElementById(`route-${spec.id}`);
        if (anchor && anchor.parentElement === endpointsContainer) {
          const wrap = document.createElement("div");
          wrap.className = "route-endpoint-field";
          wrap.dataset.routeDynamic = "true";
          input = document.createElement("input");
          input.id = `route-${spec.id}-input`;
          input.className = "route-endpoint-input";
          input.type = "search";
          input.placeholder = spec.placeholder;
          input.setAttribute("aria-label", spec.ariaLabel);
          input.autocomplete = "off";
          results = document.createElement("ul");
          results.id = `route-${spec.id}-results`;
          results.className = "route-endpoint-results";
          results.setAttribute("role", "listbox");
          results.setAttribute("aria-label", spec.listLabel);
          results.hidden = true;
          wrap.append(input, results);
          endpointsContainer.insertBefore(wrap, anchor.nextSibling);
          this.mountedDynamicNodes.push(wrap);
        }
      }

      this.endpointInputs[spec.index] = input;
      this.endpointResults[spec.index] = results;

      if (input) {
        input.addEventListener(
          "input",
          () => this.onEndpointInput(spec.index),
          { signal: this.abort.signal },
        );
        input.addEventListener(
          "keydown",
          (event) => this.onEndpointKeydown(spec.index, event as KeyboardEvent),
          { signal: this.abort.signal },
        );
      }
    }

    if (typeof document.addEventListener === "function") {
      document.addEventListener(
        "click",
        (event) => {
          const target = event.target as Node | null;
          if (!target) return;
          for (const i of [0, 1] as const) {
            const input = this.endpointInputs[i];
            const list = this.endpointResults[i];
            if (!list || list.hidden) continue;
            if (input?.contains?.(target) || list.contains?.(target)) continue;
            this.closeEndpointResults(i);
          }
        },
        { signal: this.abort.signal },
      );
    }
  }

  private syncEndpointInput(i: 0 | 1, force = false) {
    const input = this.endpointInputs[i];
    if (!input) return;
    if (!force && document.activeElement === input) return;
    input.value = this.points[i] ? this.names[i]! : "";
  }

  private syncEndpointInputs(force = false) {
    this.syncEndpointInput(0, force);
    this.syncEndpointInput(1, force);
  }

  private closeEndpointResults(i: 0 | 1) {
    clearTimeout(this.searchTimers[i]);
    this.searchTimers[i] = undefined;
    this.endpointSearchRev[i]++;
    this.endpointCandidates[i] = [];
    this.endpointActiveIndex[i] = -1;
    this.endpointSearchQuery[i] = "";
    const list = this.endpointResults[i];
    if (list) {
      list.replaceChildren();
      list.hidden = true;
    }
  }

  private closeAllEndpointResults() {
    this.closeEndpointResults(0);
    this.closeEndpointResults(1);
  }

  private renderEndpointMessage(
    i: 0 | 1,
    text: string,
    isError = false,
  ) {
    const list = this.endpointResults[i];
    if (!list) return;
    const li = document.createElement("li");
    li.className = "route-picklist-note";
    if (isError) li.dataset.state = "error";
    li.textContent = text;
    list.replaceChildren(li);
    list.hidden = false;
  }

  private renderEndpointCandidates(
    i: 0 | 1,
    candidates: EndpointCandidate[],
  ) {
    this.endpointCandidates[i] = candidates;
    this.endpointActiveIndex[i] = candidates.length > 0 ? 0 : -1;
    const list = this.endpointResults[i];
    if (!list) return;
    list.replaceChildren(
      ...candidates.map((candidate, idx) => {
        const li = document.createElement("li");
        li.setAttribute("role", "option");
        li.setAttribute(
          "aria-selected",
          String(idx === this.endpointActiveIndex[i]),
        );
        const btn = document.createElement("button");
        btn.type = "button";
        if (idx === this.endpointActiveIndex[i]) btn.className = "is-active";
        const name = document.createElement("strong");
        name.textContent = candidate.name;
        const meta = document.createElement("span");
        meta.textContent = candidate.meta;
        btn.append(name, meta);
        btn.addEventListener(
          "click",
          () => this.selectEndpoint(i, candidate.position, candidate.name),
          { signal: this.abort.signal },
        );
        li.append(btn);
        return li;
      }),
    );
    list.hidden = candidates.length === 0;
  }

  private updateEndpointActiveHighlight(i: 0 | 1) {
    const list = this.endpointResults[i];
    if (!list) return;
    const items = [...list.children];
    items.forEach((li, idx) => {
      const active = idx === this.endpointActiveIndex[i];
      li.setAttribute("aria-selected", String(active));
      const btn = li.querySelector?.("button");
      if (btn) btn.className = active ? "is-active" : "";
    });
  }

  private onEndpointInput(i: 0 | 1) {
    const input = this.endpointInputs[i];
    if (!input) return;
    clearTimeout(this.searchTimers[i]);
    this.searchTimers[i] = undefined;
    this.endpointSearchRev[i]++;
    const raw = input.value.trim();

    if (!raw) {
      this.closeEndpointResults(i);
      if (this.points[i] !== null) {
        this.points[i] = null;
        this.names[i] = DEFAULT_ENDPOINT_NAMES[i];
        this.map.setEndpoints(...this.points);
        this.update();
      }
      return;
    }

    const parsed = parseEndpointCoordinates(raw);
    if (parsed.kind === "coordinates") {
      this.endpointSearchQuery[i] = raw;
      this.renderEndpointCandidates(i, [
        {
          name: parsed.label,
          meta: "Coordinates (lat, lon) · press Enter or click to set",
          position: parsed.position,
        },
      ]);
      return;
    }
    if (parsed.kind === "invalid-coordinates") {
      this.endpointCandidates[i] = [];
      this.endpointActiveIndex[i] = -1;
      this.endpointSearchQuery[i] = "";
      this.renderEndpointMessage(i, parsed.error, true);
      return;
    }

    if (raw.length < 2) {
      this.closeEndpointResults(i);
      return;
    }

    this.searchTimers[i] = setTimeout(() => {
      this.searchTimers[i] = undefined;
      void this.runEndpointSearch(i, raw, false);
    }, ENDPOINT_SEARCH_DEBOUNCE_MS);
  }

  private onEndpointKeydown(i: 0 | 1, event: KeyboardEvent) {
    const candidates = this.endpointCandidates[i];
    if (event.key === "ArrowDown" && candidates.length > 0) {
      event.preventDefault();
      this.endpointActiveIndex[i] =
        (this.endpointActiveIndex[i] + 1) % candidates.length;
      this.updateEndpointActiveHighlight(i);
      return;
    }
    if (event.key === "ArrowUp" && candidates.length > 0) {
      event.preventDefault();
      this.endpointActiveIndex[i] =
        (this.endpointActiveIndex[i] - 1 + candidates.length) %
        candidates.length;
      this.updateEndpointActiveHighlight(i);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.closeEndpointResults(i);
      this.syncEndpointInput(i, true);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      clearTimeout(this.searchTimers[i]);
      this.searchTimers[i] = undefined;
      const raw = this.endpointInputs[i]?.value.trim() ?? "";
      if (!raw) return;

      const parsed = parseEndpointCoordinates(raw);
      if (parsed.kind === "coordinates") {
        this.selectEndpoint(i, parsed.position, parsed.label);
        return;
      }
      if (parsed.kind === "invalid-coordinates") {
        this.endpointCandidates[i] = [];
        this.renderEndpointMessage(i, parsed.error, true);
        element("route-hint").textContent = parsed.error;
        return;
      }

      if (this.endpointSearchQuery[i] === raw && candidates.length > 0) {
        const picked =
          candidates[Math.max(0, this.endpointActiveIndex[i])] ?? candidates[0]!;
        this.selectEndpoint(i, picked.position, picked.name);
        return;
      }

      if (raw.length < 2) {
        this.renderEndpointMessage(
          i,
          "Enter at least 2 characters or lat, lon coordinates.",
        );
        return;
      }

      void this.runEndpointSearch(i, raw, true);
    }
  }

  private async runEndpointSearch(
    i: 0 | 1,
    query: string,
    autoPickFirst: boolean,
  ) {
    if (this.dead || !this.supported) return;
    const rev = ++this.endpointSearchRev[i];
    if (this.endpointCandidates[i].length === 0) {
      this.renderEndpointMessage(i, "Searching…");
    }
    try {
      const result = await this.operations.search(query);
      if (this.dead || rev !== this.endpointSearchRev[i]) return;
      const candidates: EndpointCandidate[] = result.matches
        .slice(0, ENDPOINT_PICKLIST_LIMIT)
        .map((record) => ({
          name: record.name,
          meta: `${record.kind === "poi" ? record.category.replaceAll("_", " ") : record.kind}${record.context ? ` · ${record.context}` : ""}`,
          position: record.coordinates,
        }));
      this.endpointSearchQuery[i] = query;
      if (autoPickFirst && candidates.length > 0) {
        this.selectEndpoint(i, candidates[0]!.position, candidates[0]!.name);
        return;
      }
      if (candidates.length === 0) {
        this.endpointCandidates[i] = [];
        this.endpointActiveIndex[i] = -1;
        this.renderEndpointMessage(
          i,
          "No matching place or street in this extract.",
        );
        return;
      }
      this.renderEndpointCandidates(i, candidates);
    } catch (err) {
      if (this.dead || rev !== this.endpointSearchRev[i]) return;
      if (err instanceof Error && err.name === "AbortError") return;
      this.endpointCandidates[i] = [];
      this.endpointActiveIndex[i] = -1;
      this.endpointSearchQuery[i] = "";
      this.renderEndpointMessage(
        i,
        err instanceof Error ? err.message : String(err),
        true,
      );
    }
  }

  private selectEndpoint(i: 0 | 1, position: Position, name: string) {
    if (!this.supported || this.busy) return;
    this.closeEndpointResults(i);
    this.picking = null;
    element("route-proof").hidden = true;
    this.points[i] = position;
    this.names[i] = name;
    this.syncEndpointInput(i, true);
    this.map.setEndpoints(...this.points);
    if (this.points[0] && this.points[1]) {
      this.update();
      void this.calculate();
    } else {
      element("route-hint").textContent =
        i === 0
          ? "Start A set. Search, enter lat, lon, or pick destination B on the map."
          : "Destination B set. Search, enter lat, lon, or pick start A on the map.";
      this.update();
    }
  }

  snapshotState(): RouteStateSnapshot {
    return {
      points: [
        this.points[0] ? ([...this.points[0]] as Position) : null,
        this.points[1] ? ([...this.points[1]] as Position) : null,
      ],
      names: [this.names[0], this.names[1]],
      waypoints: this.waypoints.map((wp) => ({
        position: [...wp.position] as Position,
        name: wp.name,
      })),
      snapLimitMeters: this.snapLimitMeters,
    };
  }

  restoreState(snapshot: RouteStateSnapshot) {
    this.cancelActive();
    this.closeAllEndpointResults();
    button("resume").hidden = true;
    element("route-proof").hidden = true;
    this.revision++;
    this.busy = false;
    this.picking = null;
    this.points = [
      snapshot.points[0] ? ([...snapshot.points[0]] as Position) : null,
      snapshot.points[1] ? ([...snapshot.points[1]] as Position) : null,
    ];
    this.names = [
      snapshot.points[0]
        ? snapshot.names[0] || formatCoordLabel(snapshot.points[0])
        : DEFAULT_ENDPOINT_NAMES[0],
      snapshot.points[1]
        ? snapshot.names[1] || formatCoordLabel(snapshot.points[1])
        : DEFAULT_ENDPOINT_NAMES[1],
    ];
    this.waypoints = snapshot.waypoints.map((wp) => ({
      position: [...wp.position] as Position,
      name: wp.name,
    }));
    const snap = snapshot.snapLimitMeters;
    this.snapLimitMeters =
      Number.isFinite(snap) &&
      snap >= MIN_SNAP_LIMIT_METERS &&
      snap <= MAX_SNAP_LIMIT_METERS
        ? snap
        : DEFAULT_SNAP_LIMIT_METERS;
    if (this.snapSelect) this.snapSelect.value = String(this.snapLimitMeters);
    this.syncEndpointInputs(true);
    this.renderWaypoints();
    this.map.setEndpoints(...this.points);
    element("route-result").hidden = true;
    element("route-hint").textContent =
      this.points[0] && this.points[1]
        ? "Endpoints restored. Click Find route to calculate."
        : DEFAULT_ROUTE_HINT;
    this.update();
  }

  private renderWaypoints() {
    if (!this.waypointsEl) return;
    this.waypointsEl.replaceChildren(
      ...this.waypoints.map((wp, idx) => {
        const row = document.createElement("div");
        row.className = "route-waypoint-row";
        const label = document.createElement("span");
        label.textContent = `Stop ${idx + 1}: ${wp.name}`;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "text-button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", `Remove stop ${idx + 1}`);
        remove.disabled = this.busy;
        remove.addEventListener("click", () => this.removeWaypoint(idx), {
          signal: this.abort.signal,
        });
        row.append(label, remove);
        return row;
      }),
    );
  }

  addWaypoint(position: Position, name?: string) {
    if (!this.supported) return;
    this.waypoints.push({
      position,
      name: name ?? formatCoordLabel(position),
    });
    this.renderWaypoints();
    this.update();
    if (this.points[0] && this.points[1]) void this.calculate();
  }

  removeWaypoint(index: number) {
    if (index < 0 || index >= this.waypoints.length) return;
    this.waypoints.splice(index, 1);
    this.renderWaypoints();
    this.update();
    if (this.points[0] && this.points[1]) void this.calculate();
  }

  setWaypoints(waypoints: Position[]) {
    if (waypoints.length < 2) return;
    const first = waypoints[0]!;
    const last = waypoints[waypoints.length - 1]!;
    this.points = [first, last];
    this.names = [formatCoordLabel(first), formatCoordLabel(last)];
    this.waypoints = waypoints.slice(1, -1).map((position) => ({
      position,
      name: formatCoordLabel(position),
    }));
    this.closeAllEndpointResults();
    this.syncEndpointInputs(true);
    this.renderWaypoints();
    this.map.setEndpoints(...this.points);
    this.update();
    void this.calculate();
  }

  setSnapLimit(meters: number) {
    if (
      !Number.isFinite(meters) ||
      meters < MIN_SNAP_LIMIT_METERS ||
      meters > MAX_SNAP_LIMIT_METERS
    )
      return;
    this.snapLimitMeters = meters;
    if (this.snapSelect) this.snapSelect.value = String(meters);
    if (this.points[0] && this.points[1] && !this.busy) void this.calculate();
  }

  private cancelActive() {
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    this.localWorker?.cancel();
    this.operations.cancelRoute();
  }

  profileChanged() {
    this.clear();
    this.map.setRoute(null);
    this.cells.clear();
    this.drawCells();
    this.refresh();
  }

  refresh() {
    if (
      !this.operations.composed &&
      this.reader.index.manifest.name === "Vienna Plus"
    )
      button("example").textContent =
        `Try ${this.operations.profile === "driving" ? "Schottentor" : "Stephansplatz"} → Praterstern ↗`;
    element("route-proof").hidden = true;
    if (this.busy) this.cancelActive();
    const expectedSource = this.operations.composition ?? this.reader;
    if (this.localWorker && this.localWorker.reader !== expectedSource) {
      this.localWorker.dispose();
      this.localWorker = undefined;
    }
    this.revision++;
    this.busy = false;
    this.picking = null;
    if (this.mode !== this.operations.mode) {
      this.mode = this.operations.mode;
      this.map.setRoute(null);
      this.cells.clear();
      this.drawCells();
      element("route-sources").replaceChildren();
      element("route-cell-metrics").textContent = "";
      element("route-result").hidden = true;
      button("resume").hidden = true;
    }
    element<HTMLSelectElement>("route-budget").disabled =
      this.mode === "server";
    if (this.snapSelect) this.snapSelect.disabled = this.mode === "server";
    this.supported = this.operations.routingAvailable;
    const scope = element("route-composition-scope");
    scope.hidden = !this.operations.composed;
    scope.textContent =
      this.operations.mode === "server"
        ? `Server routes use ${this.reader.index.manifest.name}. Choose This device to route across compatible maps.`
        : (this.operations.compositionError ??
          `${this.operations.composition?.sources.length ?? 0} transport maps · ${this.operations.composition?.compatibility === "osm-source" ? "independent OSM builds" : "shared graph"} · cells fetched on demand.`);
    if (!this.supported) this.map.setRoute(null);
    this.update();
  }

  private update() {
    button("cancel").disabled = !this.busy;
    button("compare").disabled =
      this.operations.composed ||
      !this.supported ||
      this.busy ||
      !this.points[0] ||
      !this.points[1] ||
      this.waypoints.length > 0 ||
      this.snapLimitMeters !== DEFAULT_SNAP_LIMIT_METERS ||
      !this.operations.remote ||
      this.reader.offline;
    for (const [i, id] of (["start", "end"] as const).entries()) {
      const idx = i as 0 | 1;
      button(id).disabled = !this.supported || this.busy;
      button(id).setAttribute("aria-pressed", String(this.picking === idx));
      element(`route-${id}-label`).textContent = this.names[idx]!;
      const input = this.endpointInputs[idx];
      if (input) input.disabled = !this.supported || this.busy;
      this.syncEndpointInput(idx, false);
    }
    if (this.addStopBtn) {
      this.addStopBtn.disabled = !this.supported || this.busy;
      this.addStopBtn.setAttribute(
        "aria-pressed",
        String(this.picking === "waypoint"),
      );
    }
    button("example").disabled = !this.supported || this.busy;
    button("beyond").disabled = !this.supported || this.busy;
    button("resume").disabled = !this.supported || this.busy;
    for (const id of ["calculate", "reverse"])
      button(id).disabled =
        !this.supported || this.busy || !this.points[0] || !this.points[1];
    button("clear").disabled =
      !this.supported ||
      (!this.points[0] &&
        !this.points[1] &&
        this.waypoints.length === 0 &&
        this.picking === null);
    this.renderWaypoints();
    if (this.picking === null) this.map.endPicking("route");
    else
      this.map.beginPicking(
        "route",
        (position) => this.choosePoint(position),
        () => {
          this.picking = null;
          this.update();
        },
        this.picking === "waypoint"
          ? "Choose an intermediate stop on the map. Drag to pan; Enter chooses the center; Escape cancels."
          : `Choose ${this.picking === 0 ? "start A" : "destination B"} on the map. Drag to pan; Enter chooses the center; Escape cancels.`,
      );
  }

  private choosePoint(position: Position) {
    if (this.picking === null || this.busy) return;
    if (this.picking === "waypoint") {
      this.picking = null;
      this.addWaypoint(position);
      return;
    }
    const i = this.picking;
    this.closeEndpointResults(i);
    element("route-proof").hidden = true;
    this.points[i] = position;
    this.names[i] = formatCoordLabel(position);
    this.syncEndpointInput(i, true);
    this.map.setEndpoints(...this.points);
    if (this.points[0] && this.points[1]) void this.calculate();
    else this.pick(i === 0 ? 1 : 0);
  }

  useLocation(i: 0 | 1, position: Position, name: string) {
    if (!this.supported) return;
    this.closeAllEndpointResults();
    this.revision++;
    this.busy = false;
    this.picking = null;
    element("route-proof").hidden = true;
    this.points[i] = position;
    this.names[i] = name;
    this.syncEndpointInput(i, true);
    this.map.setEndpoints(...this.points);
    this.update();
    if (this.points[0] && this.points[1]) void this.calculate();
    else this.pick(i === 0 ? 1 : 0);
  }

  private pick(i: 0 | 1 | "waypoint") {
    this.closeAllEndpointResults();
    this.picking = this.picking === i ? null : i;
    const text =
      this.picking === null
        ? DEFAULT_ROUTE_HINT
        : this.picking === "waypoint"
          ? "Choose an intermediate stop on the map. Drag to pan; Enter chooses the map center."
          : `Choose ${this.picking === 0 ? "start A" : "destination B"} on the map. Drag to pan; Enter chooses the map center.`;
    element("route-hint").textContent = text;
    this.update();
    if (this.picking !== null) {
      if (
        typeof matchMedia === "function" &&
        matchMedia("(max-width: 700px)").matches
      )
        this.map.canvas.scrollIntoView({ block: "center" });
      this.map.canvas.focus({ preventScroll: true });
    }
  }

  private clear() {
    this.cancelActive();
    this.closeAllEndpointResults();
    button("resume").hidden = true;
    element("route-proof").hidden = true;
    this.revision++;
    this.busy = false;
    this.points = [null, null];
    this.names = [DEFAULT_ENDPOINT_NAMES[0], DEFAULT_ENDPOINT_NAMES[1]];
    this.waypoints = [];
    this.picking = null;
    this.syncEndpointInputs(true);
    this.renderWaypoints();
    this.map.setEndpoints(null, null);
    element("route-result").hidden = true;
    delete element("route-result").dataset.missingKind;
    element("route-hint").textContent = DEFAULT_ROUTE_HINT;
    this.update();
  }

  private renderManeuvers(maneuvers: Maneuver[]) {
    const details = document.createElement("details");
    details.className = "route-maneuvers-panel";
    const summary = document.createElement("summary");
    summary.textContent = `Turn-by-turn directions (${maneuvers.length} steps)`;
    const list = document.createElement("ol");
    list.className = "route-maneuvers";
    for (const step of maneuvers) {
      const li = document.createElement("li");
      const meta =
        step.type === "arrive"
          ? ""
          : ` · ${distance(step.meters)} (${Math.max(1, Math.round(step.seconds))} s)`;
      li.textContent = `${step.instruction}${meta}`;
      list.append(li);
    }
    details.append(summary, list);
    return details;
  }

  private renderMissingData(
    box: HTMLElement,
    missing: readonly string[],
    reason: string,
  ) {
    const routingSources = this.operations.composition?.sources ?? [
      { reader: this.reader },
    ];
    const analysis = analyzeMissingRoutingData(missing, reason, routingSources);
    box.dataset.missingKind = analysis.kind;

    const count = missing.length;
    const cellWord = count === 1 ? "routing cell" : "routing cells";
    const title = document.createElement("strong");
    title.className = "route-missing-title";

    const detail = document.createElement("p");
    if (analysis.kind === "outer-boundary") {
      title.textContent = "Reached outer extract boundary";
      detail.textContent = `Search stopped at the outer edge of the selected map coverage (${count} ${cellWord} outside or on the extract boundary). Pick points inside the extract or add an adjacent map.`;
      button("resume").hidden = !routingSources.some((s) => s.reader.offline);
    } else if (analysis.kind === "offline-cache") {
      const anyOffline = routingSources.some((s) => s.reader.offline);
      title.textContent = anyOffline
        ? "Offline cache miss"
        : "Routing cell unavailable";
      detail.textContent = anyOffline
        ? `Search paused: ${count} ${cellWord} inside coverage ${count === 1 ? "is" : "are"} not cached on this device. Reconnect and resume; this does not mean there is no route.`
        : `Search paused: ${count} ${cellWord} inside coverage could not be fetched. ${reason} Retry to resume.`;
      button("resume").hidden = false;
    } else {
      title.textContent = "Internal coverage gap";
      detail.textContent = `Search paused at an uncovered gap inside the selected maps’ combined bounds (${count} missing ${cellWord}). Select a covering map chunk or extend coverage; a missing cell does not mean there is no route.`;
      button("resume").hidden = true;
    }

    box.append(title, detail);

    if (analysis.cells.length > 0) {
      const shown = analysis.cells
        .slice(0, 3)
        .map(
          (c) =>
            `${c.center[1].toFixed(4)}, ${c.center[0].toFixed(4)} (z${c.z}/${c.x}/${c.y})`,
        );
      const extra =
        analysis.cells.length > 3
          ? ` (+${analysis.cells.length - 3} more)`
          : "";
      const coords = document.createElement("p");
      coords.className = "route-missing-coords";
      coords.textContent = `Missing near ${shown.join(" · ")}${extra}`;
      box.append(coords);
    }

    if (analysis.hostPrepareUrl && analysis.kind !== "offline-cache") {
      const link = document.createElement("a");
      link.className = "route-missing-action";
      link.href = analysis.hostPrepareUrl;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "Open Host Console to extend coverage ↗";
      box.append(link);
    }
  }

  private async runMultiStopOrCustom(
    stops: Position[],
    signal: AbortSignal,
  ): Promise<RouteResult & { execution: { side: "device" | "server"; operation: string; computeMs: number; sourceBytes: number; responseBytes: number } }> {
    const started = performance.now();
    if (this.operations.mode === "device") {
      this.localWorker ??= new WorkerRouter(
        this.operations.composition ?? this.reader,
        (p) => {
          if (!this.dead) this.progress(p);
        },
        this.operations.routingBudget,
      );
      const result = await this.localWorker.routeWaypoints(
        stops,
        this.operations.profile,
        { snapLimitMeters: this.snapLimitMeters, signal },
      );
      return {
        ...result,
        execution: {
          side: "device",
          operation: "route",
          computeMs: performance.now() - started,
          sourceBytes: result.graphBytes,
          responseBytes: 0,
        },
      };
    }
    // Server mode: compose consecutive legs through OperationSession.
    const coordinates: Position[] = [];
    const wayIds: string[] = [];
    const maneuvers: Maneuver[] = [];
    let meters = 0;
    let seconds = 0;
    let visited = 0;
    let responseBytes = 0;
    let lastExec = {
      side: "server" as const,
      operation: "route",
      computeMs: 0,
      sourceBytes: 0,
      responseBytes: 0,
    };
    let startSnap: Extract<RouteResult, { status: "found" }>["start"] | undefined;
    let endSnap: Extract<RouteResult, { status: "found" }>["end"] | undefined;
    let snapshot = this.reader.index.manifest.snapshot;
    for (let i = 0; i < stops.length - 1; i++) {
      signal.throwIfAborted();
      const leg = await this.router.route(stops[i]!, stops[i + 1]!);
      responseBytes += leg.execution.responseBytes;
      lastExec = {
        side: "server",
        operation: "route",
        computeMs: performance.now() - started,
        sourceBytes: leg.execution.sourceBytes,
        responseBytes,
      };
      snapshot = leg.snapshot;
      if (leg.status !== "found") {
        return { ...leg, execution: lastExec };
      }
      startSnap ??= leg.start;
      endSnap = leg.end;
      const offset = coordinates.length > 0 ? coordinates.length - 1 : 0;
      if (coordinates.length === 0) coordinates.push(...leg.coordinates);
      else coordinates.push(...leg.coordinates.slice(1));
      for (const w of leg.wayIds) {
        if (wayIds[wayIds.length - 1] !== w) wayIds.push(w);
      }
      for (const m of leg.maneuvers ?? []) {
        maneuvers.push({ ...m, coordinateIndex: offset + m.coordinateIndex });
      }
      meters += leg.meters;
      seconds += leg.seconds ?? leg.meters / (4.8 / 3.6);
      visited += leg.visited;
    }
    return {
      status: "found",
      coordinates,
      meters,
      seconds,
      visited,
      start: startSnap!,
      end: endSnap!,
      wayIds,
      maneuvers,
      waypoints: stops,
      snapshot,
      profile: this.operations.profile,
      computeMs: performance.now() - started,
      graphCached: false,
      graphBytes: 0,
      execution: lastExec,
    };
  }

  private async calculate() {
    element("route-proof").hidden = true;
    button("resume").hidden = true;
    if (!this.points[0] || !this.points[1]) return;
    const revision = ++this.revision;
    this.picking = null;
    this.busy = true;
    for (const [key, c] of this.cells)
      if (c.state === "missing" || c.state === "loading")
        this.cells.delete(key);
    this.drawCells();
    this.map.setRoute(null);
    this.update();
    const box = element("route-result");
    box.hidden = false;
    box.dataset.state = "loading";
    delete box.dataset.missingKind;
    box.textContent =
      this.operations.mode === "server"
        ? "Calculating on the server…"
        : `Loading the ${this.operations.profile} network…`;
    element("route-hint").textContent =
      "Routing uses the network independently of visible tiles.";
    const controller = new AbortController();
    this.activeAbort = controller;
    try {
      const useExtended =
        this.waypoints.length > 0 ||
        this.snapLimitMeters !== DEFAULT_SNAP_LIMIT_METERS;
      const stops: Position[] = [
        this.points[0],
        ...this.waypoints.map((w) => w.position),
        this.points[1],
      ];
      const result = useExtended
        ? await this.runMultiStopOrCustom(stops, controller.signal)
        : await this.router.route(this.points[0], this.points[1]);
      if (this.dead || revision !== this.revision) return;
      if (result.cells && result.execution.side === "device")
        this.progress(result.cells);
      else if (result.cells)
        element("route-cell-metrics").textContent =
          `Server used ${result.cells.loadedCells} routing cells · ${(result.cells.fetchedBytes / 1e6).toFixed(2)} MB read on server · ${(result.cells.memoryBytes / 1048576).toFixed(1)} MiB estimated engine memory. Coverage overlay shows this device's cache.`;
      box.replaceChildren();
      box.dataset.state = result.status;
      if (result.status === "found") {
        const title = document.createElement("strong");
        title.textContent =
          this.waypoints.length > 0
            ? `${distance(result.meters)} (${stops.length} stops)`
            : distance(result.meters);
        const time = document.createElement("p");
        time.className = "route-time";
        const minutes =
          result.meters < 1
            ? 0
            : Math.max(
                1,
                Math.round(
                  (result.seconds ?? result.meters / (4.8 / 3.6)) / 60,
                ),
              );
        time.textContent = `~${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`} ${this.operations.profile} · estimated travel time`;
        const computation = document.createElement("p");
        computation.textContent = `${executionText(result.execution)} · ${result.visited.toLocaleString()} nodes explored. ${result.execution.side === "server" ? "The network stayed on the server." : result.cells ? "Using selectively loaded routing cells." : result.graphCached ? "Using the cached walking graph." : "Walking graph is now available on this device."}`;
        const snap = document.createElement("p");
        snap.textContent = `Snapped A ${Math.round(result.start.distanceMeters)} m / B ${Math.round(result.end.distanceMeters)} m to the network. Dotted offsets are excluded from distance and time.`;
        box.append(title, time, computation, snap);
        if (result.maneuvers?.length) {
          box.append(this.renderManeuvers(result.maneuvers));
        }
        this.map.setRoute(result);
        this.map.fitRoute();
      } else if (result.status === "no-route") {
        box.textContent =
          "No path connects these snapped points in this extract’s transport graph. A connection may exist outside the extract or on ways excluded by this profile. Try different points.";
      } else if (result.status === "missing-data") {
        this.renderMissingData(box, result.missing, result.reason);
      } else if (result.status === "budget-exceeded") {
        box.textContent =
          result.execution.side === "server"
            ? "Search reached the server’s configured limit. Try a shorter route. This is not a no-route result."
            : "Search reached the configured limit. Increase Client search limit or try a shorter route. This is not a no-route result.";
      } else {
        box.textContent = `No eligible ${this.operations.profile} segment within ${result.limitMeters} m of ${result.endpoint === "start" ? "A" : "B"}. Pick closer to a road or path in this extract.`;
      }
    } catch (e) {
      if (this.dead || revision !== this.revision) return;
      if (e instanceof Error && e.name === "AbortError") return;
      box.dataset.state = "error";
      box.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      if (this.activeAbort === controller) this.activeAbort = undefined;
      if (!this.dead && revision === this.revision) {
        this.busy = false;
        this.update();
      }
    }
  }

  private async compare() {
    if (!this.points[0] || !this.points[1]) return;
    const revision = ++this.revision;
    this.busy = true;
    this.update();
    const box = element("route-proof");
    box.hidden = false;
    box.textContent = "Running both engines against the same snapshot…";
    try {
      const proof = await this.operations.compareRoute(
        this.points[0],
        this.points[1],
      );
      if (this.dead || revision !== this.revision) return;
      box.dataset.state = proof.same ? "match" : "different";
      box.textContent = proof.same
        ? `Match: identical ${proof.device.status === "found" ? `${distance(proof.device.meters)} route, coordinates and OSM way sequence` : proof.device.status} on this device and server. Snapshot ${proof.device.snapshot.slice(0, 12)}. Server response ${(proof.server.execution.responseBytes / 1000).toFixed(1)} KB.`
        : "The results differ; check the operation details.";
    } catch (e) {
      if (revision === this.revision) {
        box.dataset.state = "error";
        box.textContent = String(e);
      }
    } finally {
      if (!this.dead && revision === this.revision) {
        this.busy = false;
        this.update();
      }
    }
  }

  destroy() {
    this.dead = true;
    this.revision++;
    this.abort.abort();
    this.cancelActive();
    this.closeAllEndpointResults();
    this.localWorker?.dispose();
    this.localWorker = undefined;
    this.unsubscribeProgress?.();
    this.waypointsEl?.remove();
    this.waypointsEl = undefined;
    this.addStopBtn?.remove();
    this.addStopBtn = undefined;
    this.snapWrapEl?.remove();
    this.snapWrapEl = undefined;
    this.snapSelect = undefined;
    for (const node of this.mountedDynamicNodes) node.remove();
    this.mountedDynamicNodes = [];
    for (const input of this.endpointInputs) {
      if (input) input.disabled = true;
    }
    this.endpointInputs = [null, null];
    this.endpointResults = [null, null];
    this.map.setRoutingCells([]);
    this.map.endPicking("route");
    for (const id of [
      "cancel",
      "compare",
      "example",
      "start",
      "end",
      "calculate",
      "reverse",
      "clear",
    ])
      button(id).disabled = true;
    element("route-result").hidden = true;
    delete element("route-result").dataset.missingKind;
  }
}
