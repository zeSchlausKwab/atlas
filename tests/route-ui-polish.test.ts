import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  RouteControls,
  analyzeMissingRoutingData,
  cellBoundsFromKey,
  hostPrepareUrlForReaders,
  parseEndpointCoordinates,
  shouldPreserveRouteState,
  type RouteStateSnapshot,
} from "../apps/web/src/routing";
import { project, type Manifest } from "../packages/format/src/index";
import { FileSource, HttpSource, type AtlasReader } from "../packages/format/src/reader";
import type { WorkspaceMap } from "../packages/renderer/src/workspace-map";
import type { OperationSession } from "../apps/web/src/operations";
import type { Position, RouteResult } from "../packages/routing/src/index";
import type { Location } from "../packages/geocoding/src/index";

const ROOT = resolve(import.meta.dir, "..");

type Listener = (event: any) => void;

class MockElement {
  tagName: string;
  id = "";
  className = "";
  type = "";
  value = "";
  placeholder = "";
  autocomplete = "";
  checked = false;
  selected = false;
  disabled = false;
  hidden = false;
  href = "";
  target = "";
  rel = "";
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  private _textContent = "";
  private listeners = new Map<string, Array<{ fn: Listener; signal?: AbortSignal }>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    this._textContent = v;
    for (const c of this.children) c.parentElement = null;
    this.children = [];
  }

  get nextSibling(): MockElement | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1]!
      : null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: MockElement[]) {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  insertBefore(node: MockElement, ref: MockElement | null) {
    node.remove();
    node.parentElement = this;
    if (!ref) {
      this.children.push(node);
      return node;
    }
    const idx = this.children.indexOf(ref);
    if (idx === -1) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }

  replaceChildren(...nodes: MockElement[]) {
    this._textContent = "";
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }

  matches(selector: string): boolean {
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.className.split(/\s+/).includes(cls);
    }
    const dataMatch = /^\[data-([a-z0-9-]+)=['"]?([^'"\]]+)['"]?\]$/.exec(selector);
    if (dataMatch) {
      const camel = dataMatch[1]!.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return this.dataset[camel] === dataMatch[2];
    }
    return this.tagName === selector.toUpperCase();
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(
    type: string,
    fn: Listener,
    options?: { signal?: AbortSignal },
  ) {
    if (options?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    const entry = { fn, signal: options?.signal };
    list.push(entry);
    this.listeners.set(type, list);
    options?.signal?.addEventListener(
      "abort",
      () => {
        const cur = this.listeners.get(type);
        if (!cur) return;
        const idx = cur.indexOf(entry);
        if (idx >= 0) cur.splice(idx, 1);
      },
      { once: true },
    );
  }

  dispatchEvent(event: any): boolean {
    const type = typeof event === "string" ? event : event.type;
    const payload =
      typeof event === "string"
        ? { type, target: this, preventDefault() {} }
        : { target: this, preventDefault() {}, ...event };
    for (const entry of [...(this.listeners.get(type) ?? [])]) {
      if (!entry.signal?.aborted) entry.fn(payload);
    }
    return true;
  }

  click() {
    this.dispatchEvent({ type: "click" });
  }

  focus() {}
  scrollIntoView() {}
}

class MockDocument {
  root = new MockElement("div");
  activeElement: MockElement | null = null;
  private listeners = new Map<string, Array<{ fn: Listener; signal?: AbortSignal }>>();

  createElement(tag: string) {
    return new MockElement(tag);
  }

  getElementById(id: string): MockElement | null {
    return this.root.querySelector(`#${id}`);
  }

  querySelectorAll(selector: string): MockElement[] {
    return this.root.querySelectorAll(selector);
  }

  querySelector(selector: string): MockElement | null {
    return this.root.querySelector(selector);
  }

  addEventListener(
    type: string,
    fn: Listener,
    options?: { signal?: AbortSignal },
  ) {
    if (options?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    const entry = { fn, signal: options?.signal };
    list.push(entry);
    this.listeners.set(type, list);
    options?.signal?.addEventListener(
      "abort",
      () => {
        const cur = this.listeners.get(type);
        if (!cur) return;
        const idx = cur.indexOf(entry);
        if (idx >= 0) cur.splice(idx, 1);
      },
      { once: true },
    );
  }

  dispatchClick(target: MockElement) {
    for (const entry of [...(this.listeners.get("click") ?? [])]) {
      if (!entry.signal?.aborted) entry.fn({ type: "click", target });
    }
  }
}

function buildRouteDom(options: { includeStaticInputs?: boolean } = {}) {
  const includeStaticInputs = options.includeStaticInputs !== false;
  const doc = new MockDocument();
  const mk = (tag: string, id?: string, className?: string) => {
    const el = doc.createElement(tag);
    if (id) el.id = id;
    if (className) el.className = className;
    return el;
  };

  const endpoints = mk("div", "route-endpoints", "route-endpoints");
  if (includeStaticInputs) {
    const startField = mk("div", undefined, "route-endpoint-field");
    startField.dataset.endpoint = "start";
    const startRow = mk("div", undefined, "route-endpoint-row");
    const startInput = mk("input", "route-start-input", "route-endpoint-input");
    const startBtn = mk("button", "route-start", "endpoint endpoint-pick");
    const startLabel = mk("span", "route-start-label", "sr-only");
    startBtn.append(startLabel);
    startRow.append(startInput, startBtn);
    const startResults = mk("ul", "route-start-results", "route-endpoint-results");
    startResults.hidden = true;
    startField.append(startRow, startResults);

    const endField = mk("div", undefined, "route-endpoint-field");
    endField.dataset.endpoint = "end";
    const endRow = mk("div", undefined, "route-endpoint-row");
    const endInput = mk("input", "route-end-input", "route-endpoint-input");
    const endBtn = mk("button", "route-end", "endpoint endpoint-pick");
    const endLabel = mk("span", "route-end-label", "sr-only");
    endBtn.append(endLabel);
    endRow.append(endInput, endBtn);
    const endResults = mk("ul", "route-end-results", "route-endpoint-results");
    endResults.hidden = true;
    endField.append(endRow, endResults);

    endpoints.append(startField, endField);
  } else {
    const startBtn = mk("button", "route-start", "endpoint");
    startBtn.append(mk("span", "route-start-label"));
    const endBtn = mk("button", "route-end", "endpoint");
    endBtn.append(mk("span", "route-end-label"));
    endpoints.append(startBtn, endBtn);
  }

  doc.root.append(
    endpoints,
    mk("p", "route-composition-scope"),
    mk("select", "route-budget"),
    mk("ul", "route-sources"),
    mk("button", "route-example"),
    mk("p", "route-hint"),
    mk("button", "route-calculate"),
    mk("button", "route-reverse"),
    mk("button", "route-cancel"),
    mk("button", "route-clear"),
    mk("div", "route-result"),
    mk("div", "route-cell-panel"),
    Object.assign(mk("input", "route-cell-overlay"), { checked: true }),
    mk("p", "route-cell-metrics"),
    mk("button", "route-resume"),
    mk("button", "route-beyond"),
    mk("button", "route-compare"),
    mk("p", "route-proof"),
    mk("input", "offline"),
  );

  return doc;
}

function withMockDom<T>(
  doc: MockDocument,
  fn: () => T | Promise<T>,
): Promise<T> {
  const origDoc = globalThis.document;
  (globalThis as any).document = doc;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (origDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDoc;
    });
}

function makeReader(options: {
  name: string;
  bounds: [number, number, number, number];
  snapshot: string;
  graphSnapshot?: string;
  completeBounds?: [number, number, number, number];
  httpUrl?: string;
  offline?: boolean;
}): AtlasReader {
  const source = options.httpUrl
    ? new HttpSource(options.httpUrl)
    : new FileSource(new Blob([new Uint8Array(8)]));
  const manifest: Manifest = {
    format: "atlas",
    version: 1,
    name: options.name,
    source: { url: "https://example.test/osm", sha256: "0".repeat(64), attribution: "OSM" },
    bounds: options.bounds,
    minZoom: 8,
    maxZoom: 16,
    features: 100,
    peaks: 0,
    places: [],
    capabilities: ["transport-routing", "location-search"],
    limitations: [],
    snapshot: options.snapshot,
    transport: {
      version: 1,
      ...(options.graphSnapshot ? { graphSnapshot: options.graphSnapshot } : {}),
      ...(options.completeBounds
        ? {
            federation: {
              version: 1,
              namespace: "openstreetmap",
              sourceRevision: "a".repeat(64),
              contract: "atlas-osm-transport-v1",
              segmentIdentity: "osm-way-segment-v1",
              completeBounds: options.completeBounds,
            },
          }
        : {}),
      profiles: {
        driving: {
          prefix: "routing/driving/cells",
          zoom: 14,
          count: 10,
          codec: "rcl4",
          nodes: 100,
          segments: 200,
          turns: 0,
          skippedWays: 0,
          unsupportedRestrictions: 0,
          excludedRestrictionWays: 0,
        },
        walking: {
          prefix: "routing/walking/cells",
          zoom: 14,
          count: 10,
          codec: "rcl4",
          nodes: 100,
          segments: 200,
          turns: 0,
          skippedWays: 0,
          unsupportedRestrictions: 0,
          excludedRestrictionWays: 0,
        },
      },
    },
  };
  return {
    source,
    offline: options.offline ?? false,
    options: {},
    index: {
      header: { version: 3, flags: 1, indexOffset: 32, fileLength: 1024 },
      manifest,
      blocks: [],
      pages: [],
      tileCount: 0,
      blockCount: 0,
    },
  } as unknown as AtlasReader;
}

function makeMockMap() {
  const endpointCalls: Array<[Position | null, Position | null]> = [];
  let routeVal: any = null;
  let pickCallback: ((pos: Position) => void) | null = null;
  let pickCancel: (() => void) | null = null;
  const map = {
    canvas: {
      focus() {},
      scrollIntoView() {},
    },
    setEndpoints(a: Position | null, b: Position | null) {
      endpointCalls.push([a ? ([...a] as Position) : null, b ? ([...b] as Position) : null]);
    },
    setRoute(r: any) {
      routeVal = r;
    },
    fitRoute() {},
    fitPositions() {},
    setRoutingCells() {},
    beginPicking(
      _owner: string,
      onPick: (pos: Position) => void,
      onCancel: () => void,
    ) {
      pickCallback = onPick;
      pickCancel = onCancel;
    },
    endPicking() {
      pickCallback = null;
      pickCancel = null;
    },
  } as unknown as WorkspaceMap;
  return {
    map,
    endpointCalls,
    getRoute: () => routeVal,
    triggerPick: (pos: Position) => pickCallback?.(pos),
    cancelPick: () => pickCancel?.(),
  };
}

function makeMockOps(options: {
  reader: AtlasReader;
  sources?: Array<{ id: string; reader: AtlasReader }>;
  compositionSnapshot?: string;
  onSearch?: (query: string) => Promise<{ matches: Location[]; total: number }>;
  onRoute?: (
    start: Position,
    end: Position,
  ) => Promise<RouteResult & { execution: any }>;
}): OperationSession {
  const sources = options.sources;
  const composition = sources
    ? {
        snapshot: options.compositionSnapshot ?? "comp-east-austria",
        compatibility: "osm-source" as const,
        sources,
        served: new Map(),
      }
    : undefined;
  return {
    reader: options.reader,
    sources,
    composed: !!sources,
    composition,
    mode: "device",
    profile: "driving",
    routingAvailable: true,
    routingBudget: { searchStates: 250000 },
    remote: undefined,
    subscribeProgress: () => () => {},
    cancelRoute: () => {},
    setRoutingBudget: () => {},
    search: async (query: string) => {
      const res = (await options.onSearch?.(query)) ?? { matches: [], total: 0 };
      return {
        ...res,
        snapshot: options.reader.index.manifest.snapshot,
        cached: false,
        scope: "test",
        execution: {
          side: "device" as const,
          operation: "search",
          computeMs: 1,
          sourceBytes: 0,
          responseBytes: 0,
        },
      };
    },
    route: async (start: Position, end: Position) => {
      if (options.onRoute) return options.onRoute(start, end);
      return {
        status: "found",
        coordinates: [start, end],
        meters: 1200,
        seconds: 120,
        visited: 42,
        start: { coordinates: start, distanceMeters: 5, wayId: "way/1" },
        end: { coordinates: end, distanceMeters: 8, wayId: "way/2" },
        wayIds: ["way/1", "way/2"],
        snapshot: options.reader.index.manifest.snapshot,
        profile: "driving",
        computeMs: 3,
        graphCached: true,
        graphBytes: 0,
        execution: {
          side: "device" as const,
          operation: "route",
          computeMs: 3,
          sourceBytes: 0,
          responseBytes: 0,
        },
      };
    },
  } as unknown as OperationSession;
}

function cellKeyFor(lon: number, lat: number, mode = "driving", z = 14) {
  const [wx, wy] = project(lon, lat);
  const n = 2 ** z;
  const x = Math.floor(wx * n);
  const y = Math.floor(wy * n);
  return `routing/${mode}/cells/${z}/${x}/${y}`;
}

describe("Route UI Polish — Task 1: Zero DOM duplication across mount/destroy cycles", () => {
  test("repeated mount/destroy cycles leave zero leftover controls and always mount exactly 1 of each", async () => {
    const doc = buildRouteDom({ includeStaticInputs: true });
    const reader = makeReader({
      name: "Vienna East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
    });
    const ops = makeMockOps({ reader });
    const { map } = makeMockMap();

    await withMockDom(doc, () => {
      for (let cycle = 0; cycle < 5; cycle++) {
        const ctrl = new RouteControls(reader, map, ops);
        expect(doc.querySelectorAll("#route-waypoints").length).toBe(1);
        expect(doc.querySelectorAll("#route-add-stop").length).toBe(1);
        expect(doc.querySelectorAll("#route-snap-limit").length).toBe(1);
        expect(doc.querySelectorAll(".route-snap-limit").length).toBe(1);

        ctrl.destroy();
        expect(doc.querySelectorAll("#route-waypoints").length).toBe(0);
        expect(doc.querySelectorAll("#route-add-stop").length).toBe(0);
        expect(doc.querySelectorAll("#route-snap-limit").length).toBe(0);
        expect(doc.querySelectorAll(".route-snap-limit").length).toBe(0);
      }
    });
  });

  test("defensively removes pre-existing stale controls before mounting and cleans up fallback dynamic inputs", async () => {
    const doc = buildRouteDom({ includeStaticInputs: false });
    const container = doc.getElementById("route-endpoints")!;
    // Inject stale duplicated nodes as if a prior instance leaked without destroy()
    for (let i = 0; i < 2; i++) {
      const wp = doc.createElement("div");
      wp.id = "route-waypoints";
      const add = doc.createElement("button");
      add.id = "route-add-stop";
      const snap = doc.createElement("label");
      snap.className = "route-snap-limit";
      const sel = doc.createElement("select");
      sel.id = "route-snap-limit";
      snap.append(sel);
      container.append(wp, add, snap);
    }

    const reader = makeReader({
      name: "Vienna East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
    });
    const ops = makeMockOps({ reader });
    const { map } = makeMockMap();

    await withMockDom(doc, () => {
      const ctrl = new RouteControls(reader, map, ops);
      expect(doc.querySelectorAll("#route-waypoints").length).toBe(1);
      expect(doc.querySelectorAll("#route-add-stop").length).toBe(1);
      expect(doc.querySelectorAll("#route-snap-limit").length).toBe(1);
      expect(doc.querySelectorAll(".route-snap-limit").length).toBe(1);
      expect(doc.querySelectorAll("#route-start-input").length).toBe(1);
      expect(doc.querySelectorAll("#route-end-input").length).toBe(1);

      ctrl.destroy();
      expect(doc.querySelectorAll("#route-waypoints").length).toBe(0);
      expect(doc.querySelectorAll("#route-add-stop").length).toBe(0);
      expect(doc.querySelectorAll("#route-snap-limit").length).toBe(0);
      expect(doc.querySelectorAll("#route-start-input").length).toBe(0);
      expect(doc.querySelectorAll("#route-end-input").length).toBe(0);
    });
  });
});

describe("Route UI Polish — Task 2: Preserve Route state across Tool source switches", () => {
  test("snapshotState and restoreState preserve A/B, names, waypoints, snapLimitMeters, and map markers without wiping", async () => {
    const doc = buildRouteDom({ includeStaticInputs: true });
    const readerA = makeReader({
      name: "Vienna & Danube East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
      completeBounds: [15.3, 47.6, 16.98, 48.48],
    });
    const readerB = makeReader({
      name: "Wachau, Krems & St. Pölten",
      bounds: [15.3, 48.03, 16.28, 48.48],
      snapshot: "2".repeat(64),
      completeBounds: [15.3, 47.6, 16.98, 48.48],
    });
    const sharedSources = [
      { id: "vienna", reader: readerA },
      { id: "wachau", reader: readerB },
    ];
    const opsA = makeMockOps({ reader: readerA, sources: sharedSources });
    const opsB = makeMockOps({ reader: readerB, sources: sharedSources });
    const { map, endpointCalls } = makeMockMap();

    await withMockDom(doc, () => {
      const ctrl1 = new RouteControls(readerA, map, opsA);
      ctrl1.useLocation(0, [16.3731, 48.2085], "Stephansplatz");
      ctrl1.useLocation(1, [15.6232, 48.2047], "St. Pölten");
      ctrl1.addWaypoint([16.058, 48.327], "Tulln");
      ctrl1.setSnapLimit(1000);

      const snapshot: RouteStateSnapshot = ctrl1.snapshotState();
      expect(snapshot.points).toEqual([
        [16.3731, 48.2085],
        [15.6232, 48.2047],
      ]);
      expect(snapshot.names).toEqual(["Stephansplatz", "St. Pölten"]);
      expect(snapshot.waypoints).toEqual([
        { position: [16.058, 48.327], name: "Tulln" },
      ]);
      expect(snapshot.snapLimitMeters).toBe(1000);

      endpointCalls.length = 0;
      ctrl1.destroy();

      // Switch Tool source from readerA -> readerB with preserved snapshot
      expect(shouldPreserveRouteState(opsA, opsB)).toBe(true);
      const ctrl2 = new RouteControls(readerB, map, opsB, snapshot);

      // Map endpoints must be re-rendered directly without ever flashing (null, null)
      expect(endpointCalls).toEqual([
        [
          [16.3731, 48.2085],
          [15.6232, 48.2047],
        ],
      ]);
      expect(ctrl2.snapshotState()).toEqual(snapshot);
      expect(doc.getElementById("route-start-input")!.value).toBe("Stephansplatz");
      expect(doc.getElementById("route-end-input")!.value).toBe("St. Pölten");
      expect(doc.getElementById("route-start-label")!.textContent).toBe("Stephansplatz");
      expect(doc.getElementById("route-end-label")!.textContent).toBe("St. Pölten");
      expect(doc.getElementById("route-snap-limit")!.value).toBe("1000");
      expect(doc.querySelectorAll(".route-waypoint-row").length).toBe(1);
      expect(doc.querySelector(".route-waypoint-row")!.textContent).toContain("Tulln");

      // Refreshing after configureOperations keeps restored state intact
      ctrl2.refresh();
      expect(ctrl2.snapshotState()).toEqual(snapshot);
      expect(doc.getElementById("route-calculate")!.disabled).toBe(false);

      // Explicit Clear still wipes everything cleanly
      doc.getElementById("route-clear")!.click();
      expect(ctrl2.snapshotState().points).toEqual([null, null]);
      expect(ctrl2.snapshotState().waypoints).toEqual([]);
      expect(doc.getElementById("route-start-input")!.value).toBe("");
      expect(doc.getElementById("route-end-input")!.value).toBe("");

      ctrl2.destroy();
    });
  });

  test("shouldPreserveRouteState rejects completely different/incompatible datasets and main.ts wires preservation", () => {
    const readerEast = makeReader({
      name: "Eastern Austria",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
      completeBounds: [15.3, 47.6, 16.98, 48.48],
    });
    const readerOther = makeReader({
      name: "Liechtenstein",
      bounds: [9.45, 47.04, 9.65, 47.27],
      snapshot: "9".repeat(64),
      graphSnapshot: "8".repeat(64),
    });
    const opsEast = makeMockOps({ reader: readerEast });
    const opsOther = makeMockOps({ reader: readerOther });
    expect(shouldPreserveRouteState(opsEast, opsOther)).toBe(false);

    const mainSrc = readFileSync(resolve(ROOT, "apps/web/src/main.ts"), "utf8");
    expect(mainSrc).toContain("snapshotState()");
    expect(mainSrc).toContain("shouldPreserveRouteState");
    expect(mainSrc).toContain("bindTools(true)");
  });
});

describe("Route UI Polish — Task 3: Direct search & coordinate input for A and B", () => {
  test("parseEndpointCoordinates parses lat, lon pairs, flags out-of-range numbers, and passes text queries through", () => {
    expect(parseEndpointCoordinates("48.2085, 16.3731")).toEqual({
      kind: "coordinates",
      position: [16.3731, 48.2085],
      label: "48.20850, 16.37310",
    });
    expect(parseEndpointCoordinates(" -33.8688 , 151.2093 ")).toEqual({
      kind: "coordinates",
      position: [151.2093, -33.8688],
      label: "-33.86880, 151.20930",
    });
    const invalid = parseEndpointCoordinates("95.0, 200.0");
    expect(invalid.kind).toBe("invalid-coordinates");
    expect(parseEndpointCoordinates("Stephansplatz, Wien")).toEqual({ kind: "query" });
    expect(parseEndpointCoordinates("Mariahilfer Straße 10")).toEqual({ kind: "query" });
  });

  test("typing lat, lon coordinates for A and B updates map markers and triggers routing", async () => {
    const doc = buildRouteDom({ includeStaticInputs: true });
    const reader = makeReader({
      name: "Vienna East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
    });
    const routeCalls: Array<[Position, Position]> = [];
    const searchCalls: string[] = [];
    const ops = makeMockOps({
      reader,
      onSearch: async (q) => {
        searchCalls.push(q);
        return { matches: [], total: 0 };
      },
      onRoute: async (start, end) => {
        routeCalls.push([start, end]);
        return {
          status: "found",
          coordinates: [start, end],
          meters: 2350,
          seconds: 260,
          visited: 80,
          start: { coordinates: start, distanceMeters: 4, wayId: "way/1" },
          end: { coordinates: end, distanceMeters: 6, wayId: "way/2" },
          wayIds: ["way/1", "way/2"],
          snapshot: reader.index.manifest.snapshot,
          profile: "driving",
          computeMs: 5,
          graphCached: true,
          graphBytes: 0,
          execution: {
            side: "device",
            operation: "route",
            computeMs: 5,
            sourceBytes: 0,
            responseBytes: 0,
          },
        };
      },
    });
    const { map, endpointCalls } = makeMockMap();

    await withMockDom(doc, async () => {
      const ctrl = new RouteControls(reader, map, ops);
      const startInput = doc.getElementById("route-start-input")!;
      const startResults = doc.getElementById("route-start-results")!;
      const endInput = doc.getElementById("route-end-input")!;

      // Invalid out-of-range coordinate should show an error and never invoke search
      startInput.value = "95, 200";
      startInput.dispatchEvent({ type: "input" });
      expect(startResults.hidden).toBe(false);
      expect(startResults.textContent).toContain("±85");
      expect(searchCalls).toEqual([]);

      // Valid Start A coordinates -> inline coordinate option -> Enter sets A
      startInput.value = "48.2085, 16.3731";
      startInput.dispatchEvent({ type: "input" });
      expect(startResults.hidden).toBe(false);
      expect(startResults.textContent).toContain("48.20850, 16.37310");
      startInput.dispatchEvent({ type: "keydown", key: "Enter" });
      expect(startResults.hidden).toBe(true);
      expect(ctrl.snapshotState().points).toEqual([[16.3731, 48.2085], null]);
      expect(routeCalls.length).toBe(0);

      // Valid Destination B coordinates + Enter -> sets B and automatically routes!
      endInput.value = "48.2194, 16.3918";
      endInput.dispatchEvent({ type: "keydown", key: "Enter" });
      await Bun.sleep(10);

      expect(routeCalls).toEqual([
        [
          [16.3731, 48.2085],
          [16.3918, 48.2194],
        ],
      ]);
      expect(endpointCalls.at(-1)).toEqual([
        [16.3731, 48.2085],
        [16.3918, 48.2194],
      ]);
      expect(doc.getElementById("route-result")!.dataset.state).toBe("found");
      expect(doc.getElementById("route-result")!.textContent).toContain("2.35 km");

      ctrl.destroy();
    });
  });

  test("searching place/street names renders inline picklist, supports click & keyboard selection, and keeps map picking working", async () => {
    const doc = buildRouteDom({ includeStaticInputs: true });
    const reader = makeReader({
      name: "Vienna East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
    });
    const catalog: Record<string, Location[]> = {
      Stephans: [
        {
          id: "node/1",
          name: "Stephansplatz",
          aliases: [],
          kind: "place",
          category: "square",
          coordinates: [16.3731, 48.2085],
          context: "Innere Stadt, Wien",
        },
        {
          id: "node/2",
          name: "Stephansdom",
          aliases: [],
          kind: "poi",
          category: "cathedral",
          coordinates: [16.3735, 48.2086],
          context: "Wien",
        },
      ],
      Prater: [
        {
          id: "node/3",
          name: "Prater",
          aliases: [],
          kind: "place",
          category: "park",
          coordinates: [16.402, 48.211],
          context: "Leopoldstadt",
        },
        {
          id: "node/4",
          name: "Praterstern",
          aliases: [],
          kind: "poi",
          category: "railway_station",
          coordinates: [16.3918, 48.2194],
          context: "Wien",
        },
      ],
    };
    const routeCalls: Array<[Position, Position]> = [];
    const ops = makeMockOps({
      reader,
      onSearch: async (q) => ({
        matches: catalog[q] ?? [],
        total: (catalog[q] ?? []).length,
      }),
      onRoute: async (start, end) => {
        routeCalls.push([start, end]);
        return {
          status: "found",
          coordinates: [start, end],
          meters: 1900,
          seconds: 210,
          visited: 50,
          start: { coordinates: start, distanceMeters: 3, wayId: "way/1" },
          end: { coordinates: end, distanceMeters: 5, wayId: "way/2" },
          wayIds: ["way/1", "way/2"],
          snapshot: reader.index.manifest.snapshot,
          profile: "driving",
          computeMs: 4,
          graphCached: true,
          graphBytes: 0,
          execution: {
            side: "device",
            operation: "route",
            computeMs: 4,
            sourceBytes: 0,
            responseBytes: 0,
          },
        };
      },
    });
    const { map, triggerPick } = makeMockMap();

    await withMockDom(doc, async () => {
      const ctrl = new RouteControls(reader, map, ops);
      const startInput = doc.getElementById("route-start-input")!;
      const startResults = doc.getElementById("route-start-results")!;
      const endInput = doc.getElementById("route-end-input")!;
      const endResults = doc.getElementById("route-end-results")!;

      // Type Start A query -> wait debounce -> click first match
      startInput.value = "Stephans";
      startInput.dispatchEvent({ type: "input" });
      await Bun.sleep(210);

      expect(startResults.hidden).toBe(false);
      const startButtons = startResults.querySelectorAll("button");
      expect(startButtons.length).toBe(2);
      expect(startButtons[0]!.textContent).toContain("Stephansplatz");
      startButtons[0]!.click();

      expect(startResults.hidden).toBe(true);
      expect(startInput.value).toBe("Stephansplatz");
      expect(ctrl.snapshotState().points[0]).toEqual([16.3731, 48.2085]);

      // Type Destination B query -> ArrowDown to 2nd match (Praterstern) -> Enter picks & routes!
      endInput.value = "Prater";
      endInput.dispatchEvent({ type: "input" });
      await Bun.sleep(210);

      expect(endResults.hidden).toBe(false);
      expect(endResults.querySelectorAll("button").length).toBe(2);
      endInput.dispatchEvent({ type: "keydown", key: "ArrowDown" });
      endInput.dispatchEvent({ type: "keydown", key: "Enter" });
      await Bun.sleep(10);

      expect(endResults.hidden).toBe(true);
      expect(endInput.value).toBe("Praterstern");
      expect(routeCalls).toEqual([
        [
          [16.3731, 48.2085],
          [16.3918, 48.2194],
        ],
      ]);

      // Existing map-click picking still works and syncs the input box
      doc.getElementById("route-start")!.click();
      triggerPick([16.3605, 48.2145]);
      await Bun.sleep(10);
      expect(startInput.value).toBe("48.21450, 16.36050");
      expect(routeCalls.length).toBe(2);

      ctrl.destroy();
    });
  });
});

describe("Route UI Polish — Task 4: Clearer missing-cell boundary UX", () => {
  const chunkVienna = () =>
    makeReader({
      name: "Vienna & Danube East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
      httpUrl: "http://192.168.0.179:3100/maps/vienna.atlas",
    });
  const chunkWachau = () =>
    makeReader({
      name: "Wachau, Krems & St. Pölten",
      bounds: [15.3, 48.03, 16.28, 48.48],
      snapshot: "2".repeat(64),
      httpUrl: "http://192.168.0.179:3100/maps/wachau.atlas",
    });
  const chunkAlps = () =>
    makeReader({
      name: "Vienna Alps & Neusiedler See",
      bounds: [15.55, 47.6, 16.92, 48.12],
      snapshot: "3".repeat(64),
      httpUrl: "http://192.168.0.179:3100/maps/alps.atlas",
    });

  test("cellBoundsFromKey unprojects routing cell keys accurately and hostPrepareUrlForReaders detects HTTP vs local", () => {
    const key = cellKeyFor(16.3731, 48.2085);
    const info = cellBoundsFromKey(key);
    expect(info).not.toBeNull();
    expect(info!.z).toBe(14);
    expect(info!.bounds[0]).toBeLessThanOrEqual(16.3731);
    expect(info!.bounds[2]).toBeGreaterThanOrEqual(16.3731);
    expect(info!.bounds[1]).toBeLessThanOrEqual(48.2085);
    expect(info!.bounds[3]).toBeGreaterThanOrEqual(48.2085);
    expect(cellBoundsFromKey("not-a-cell")).toBeNull();

    expect(hostPrepareUrlForReaders([chunkVienna()])).toBe(
      "http://192.168.0.179:3100/host#prepare",
    );
    const localReader = makeReader({
      name: "Local file",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "4".repeat(64),
    });
    expect(hostPrepareUrlForReaders([localReader])).toBeUndefined();
  });

  test("distinguishes outer extract boundary, internal coverage gap, and offline cache miss in RouteControls UI", async () => {
    const sources = [
      { id: "vienna", reader: chunkVienna() },
      { id: "wachau", reader: chunkWachau() },
      { id: "alps", reader: chunkAlps() },
    ];
    // Combined bounds of the 3 L-shaped chunks: [15.30, 47.60, 16.98, 48.48]
    const outerKey = cellKeyFor(15.25, 48.2); // Strictly west of 15.30
    const rimKey = cellKeyFor(16.98, 48.2); // Straddling east rim 16.98
    const cutoutKey = cellKeyFor(15.42, 47.82); // Strictly inside combined bounds (SW cutout)
    const interiorViennaKey = cellKeyFor(16.37, 48.2); // Strictly inside Vienna chunk

    // Pure classification assertions
    const outerAnalysis = analyzeMissingRoutingData(
      [outerKey],
      "Outside composition",
      sources,
    );
    expect(outerAnalysis.kind).toBe("outer-boundary");
    expect(outerAnalysis.cells[0]!.outerBoundary).toBe(true);
    expect(outerAnalysis.hostPrepareUrl).toBe(
      "http://192.168.0.179:3100/host#prepare",
    );

    const rimAnalysis = analyzeMissingRoutingData(
      [rimKey],
      "Outside composition",
      sources,
    );
    expect(rimAnalysis.kind).toBe("outer-boundary");

    const gapAnalysis = analyzeMissingRoutingData(
      [cutoutKey],
      "The route needs complete routing cells outside the selected composition.",
      sources,
    );
    expect(gapAnalysis.kind).toBe("internal-gap");
    expect(gapAnalysis.cells[0]!.outerBoundary).toBe(false);

    const offlineReader = makeReader({
      name: "Vienna East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      snapshot: "1".repeat(64),
      httpUrl: "http://192.168.0.179:3100/maps/vienna.atlas",
      offline: true,
    });
    const offlineAnalysis = analyzeMissingRoutingData(
      [interiorViennaKey],
      "Not cached: cell",
      [{ reader: offlineReader }],
    );
    expect(offlineAnalysis.kind).toBe("offline-cache");

    // End-to-end RouteControls rendering checks
    const scenarios = [
      {
        label: "outer-boundary (HTTP)",
        reader: sources[0]!.reader,
        sources,
        missing: [outerKey],
        reason: "Outside coverage",
        expectedKind: "outer-boundary",
        expectedText: /outer extract boundary/i,
        expectResumeHidden: true,
        expectHostLink: "http://192.168.0.179:3100/host#prepare",
      },
      {
        label: "outer-boundary (local file)",
        reader: makeReader({
          name: "Local Vienna",
          bounds: [16.18, 48.03, 16.98, 48.46],
          snapshot: "5".repeat(64),
        }),
        sources: undefined,
        missing: [outerKey],
        reason: "Outside coverage",
        expectedKind: "outer-boundary",
        expectedText: /outer extract boundary/i,
        expectResumeHidden: true,
        expectHostLink: null,
      },
      {
        label: "internal-gap (SW cutout)",
        reader: sources[0]!.reader,
        sources,
        missing: [cutoutKey],
        reason: "The route needs complete routing cells outside the selected composition.",
        expectedKind: "internal-gap",
        expectedText: /internal coverage gap/i,
        expectResumeHidden: true,
        expectHostLink: "http://192.168.0.179:3100/host#prepare",
      },
      {
        label: "offline-cache miss",
        reader: offlineReader,
        sources: undefined,
        missing: [interiorViennaKey],
        reason: "Not cached",
        expectedKind: "offline-cache",
        expectedText: /offline cache miss/i,
        expectResumeHidden: false,
        expectHostLink: null,
      },
    ];

    for (const s of scenarios) {
      const doc = buildRouteDom({ includeStaticInputs: true });
      const { map } = makeMockMap();
      const ops = makeMockOps({
        reader: s.reader,
        sources: s.sources,
        onRoute: async () => ({
          status: "missing-data",
          missing: s.missing,
          reason: s.reason,
          snapshot: s.reader.index.manifest.snapshot,
          profile: "driving",
          computeMs: 4,
          graphCached: false,
          graphBytes: 0,
          execution: {
            side: "device",
            operation: "route",
            computeMs: 4,
            sourceBytes: 0,
            responseBytes: 0,
          },
        }),
      });

      await withMockDom(doc, async () => {
        const ctrl = new RouteControls(s.reader, map, ops);
        ctrl.useLocation(0, [16.3731, 48.2085], "A");
        ctrl.useLocation(1, [15.6232, 48.2047], "B");
        await Bun.sleep(10);

        const box = doc.getElementById("route-result")!;
        expect(box.dataset.state).toBe("missing-data");
        expect(box.dataset.missingKind).toBe(s.expectedKind);
        expect(box.textContent).toMatch(s.expectedText);
        // Must show succinct lat, lon coordinates for the missing cell
        const coordsEl = box.querySelector(".route-missing-coords");
        expect(coordsEl).not.toBeNull();
        expect(coordsEl!.textContent).toMatch(/\d+\.\d{4},\s*\d+\.\d{4}/);
        // Resume button visibility
        expect(doc.getElementById("route-resume")!.hidden).toBe(
          s.expectResumeHidden,
        );
        // Host Console #prepare link presence
        const actionLink = box.querySelector(".route-missing-action");
        if (s.expectHostLink) {
          expect(actionLink).not.toBeNull();
          expect(actionLink!.href).toBe(s.expectHostLink);
        } else {
          expect(actionLink).toBeNull();
        }
        ctrl.destroy();
      });
    }
  });
});
