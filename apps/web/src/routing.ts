import { isRoutingCell } from "../../../packages/format/src/index";
import type { RoutingProgress } from "../../../packages/routing/src/paged";
import { OperationSession, executionText } from "./operations";
import {
  DEFAULT_SNAP_LIMIT_METERS,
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

export class RouteControls {
  private router: OperationSession;
  private localWorker?: WorkerRouter;
  private activeAbort?: AbortController;
  private points: [Position | null, Position | null] = [null, null];
  private names: [string, string] = [
    "Choose start on map",
    "Choose destination on map",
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
  private snapSelect?: HTMLSelectElement;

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
  ) {
    this.router = operations;
    this.supported = !!reader.index.manifest.transport;
    this.mountWaypointControls();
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
      this.renderWaypoints();
      this.map.setEndpoints(...this.points);
      this.map.fitPositions([start.coordinates, b.coordinates]);
      void this.calculate();
    });
    button("example").hidden = !a || !b;
    this.clear();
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

  private mountWaypointControls() {
    const startBtn = document.getElementById("route-start");
    const endpointsContainer = startBtn?.parentElement;
    if (!endpointsContainer) return;

    const list = document.createElement("div");
    list.className = "route-waypoints";
    list.id = "route-waypoints";
    const endBtn = document.getElementById("route-end");
    endpointsContainer.insertBefore(list, endBtn ?? null);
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
    this.snapSelect = select;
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
      name: name ?? `${position[1].toFixed(5)}, ${position[0].toFixed(5)}`,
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
    this.names = [
      `${first[1].toFixed(5)}, ${first[0].toFixed(5)}`,
      `${last[1].toFixed(5)}, ${last[0].toFixed(5)}`,
    ];
    this.waypoints = waypoints.slice(1, -1).map((position) => ({
      position,
      name: `${position[1].toFixed(5)}, ${position[0].toFixed(5)}`,
    }));
    this.renderWaypoints();
    this.map.setEndpoints(...this.points);
    this.update();
    void this.calculate();
  }

  setSnapLimit(meters: number) {
    if (!Number.isFinite(meters) || meters < 1 || meters > 2000) return;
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
    for (const [i, id] of ["start", "end"].entries()) {
      button(id).disabled = !this.supported || this.busy;
      button(id).setAttribute("aria-pressed", String(this.picking === i));
      element(`route-${id}-label`).textContent = this.names[i]!;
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
    element("route-proof").hidden = true;
    this.points[i] = position;
    this.names[i] = `${position[1].toFixed(5)}, ${position[0].toFixed(5)}`;
    this.map.setEndpoints(...this.points);
    if (this.points[0] && this.points[1]) void this.calculate();
    else this.pick(i === 0 ? 1 : 0);
  }

  useLocation(i: 0 | 1, position: Position, name: string) {
    if (!this.supported) return;
    this.revision++;
    this.busy = false;
    this.picking = null;
    element("route-proof").hidden = true;
    this.points[i] = position;
    this.names[i] = name;
    this.map.setEndpoints(...this.points);
    this.update();
    if (this.points[0] && this.points[1]) void this.calculate();
    else this.pick(i === 0 ? 1 : 0);
  }

  private pick(i: 0 | 1 | "waypoint") {
    this.picking = this.picking === i ? null : i;
    const text =
      this.picking === null
        ? "Pick A and B on the map, or try the example."
        : this.picking === "waypoint"
          ? "Choose an intermediate stop on the map. Drag to pan; Enter chooses the map center."
          : `Choose ${this.picking === 0 ? "start A" : "destination B"} on the map. Drag to pan; Enter chooses the map center.`;
    element("route-hint").textContent = text;
    this.update();
    if (this.picking !== null) {
      if (matchMedia("(max-width: 700px)").matches)
        this.map.canvas.scrollIntoView({ block: "center" });
      this.map.canvas.focus({ preventScroll: true });
    }
  }

  private clear() {
    this.cancelActive();
    button("resume").hidden = true;
    element("route-proof").hidden = true;
    this.revision++;
    this.busy = false;
    this.points = [null, null];
    this.names = ["Choose start on map", "Choose destination on map"];
    this.waypoints = [];
    this.picking = null;
    this.renderWaypoints();
    this.map.setEndpoints(null, null);
    element("route-result").hidden = true;
    element("route-hint").textContent =
      "Pick A and B on the map, or try the example.";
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
        box.textContent = `Search paused: ${result.missing.length} routing ${result.missing.length === 1 ? "cell is" : "cells are"} missing. ${result.reason} Reconnect and resume; a missing cell does not mean there is no route.`;
        button("resume").hidden = false;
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
    this.localWorker?.dispose();
    this.localWorker = undefined;
    this.unsubscribeProgress?.();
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
  }
}
