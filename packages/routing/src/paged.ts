import {
  ownsRoutingCell,
  type RoutingFederation,
} from "../../format/src/routing-contract";
import { selectedCell } from "../../offline/src/geometry";
import init, { CellWalkingRouter } from "../pkg/atlas_routing_wasm";
import type { AtlasReader } from "../../format/src/reader";
import {
  DEFAULT_SNAP_LIMIT_METERS,
  validateMatrix,
  validateSnapLimit,
  validateTransport,
  validateWaypoints,
  type IsochroneOptions,
  type IsochroneResult,
  type IsochroneUnit,
  type Maneuver,
  type MatrixCell,
  type MatrixOptions,
  type MatrixResult,
  type Position,
  type Reachable,
  type RouteLeg,
  type RouteOptions,
  type RouteResult,
  type Snap,
  type TransportMode,
  type WalkingResult,
} from "./index";

export interface RoutingBudget {
  cellBytes?: number;
  searchStates?: number;
}

export interface CellRead {
  bytes?: Uint8Array;
  empty?: boolean;
  /** Hint that this archive/provider has no MLD macro-cell overlays at this zoom. */
  noOverlay?: boolean;
  missing?: boolean;
  reason?: string;
  fetchedBytes: number;
}

export interface RoutingProgress {
  phase: "searching" | "missing-data" | "complete" | "budget-exceeded";
  cells: Array<{
    key: string;
    state: "cached" | "loaded" | "loading" | "missing";
  }>;
  fetchedBytes: number;
  reusedCells: number;
  loadedCells: number;
  residentCells: number;
  memoryBytes: number;
  computeMs: number;
  visited: number;
}

const CELL_KEY_RE =
  /^(routing\/(?:(?:walking|cycling|driving)\/)?cells)\/(14|11|8)\/(\d+)\/(\d+)$/;
const FETCH_CONCURRENCY = 16;
const YIELD_SLICE_MS = 12;
const textDecoder = new TextDecoder();

export function parseRoutingCellKey(key: string) {
  const m = CELL_KEY_RE.exec(key);
  if (!m) return null;
  const z = +m[2]!,
    x = +m[3]!,
    y = +m[4]!;
  const max = 1 << z;
  if (x >= max || y >= max) return null;
  return { prefix: m[1]!, z, x, y };
}

/** A macro-cell (z11 or z8) is owned by a federation member iff all four corner z14 cells are owned. */
export function ownsRoutingMacroCell(
  federation: RoutingFederation,
  z: number,
  x: number,
  y: number,
) {
  if (z === 14) return ownsRoutingCell(federation, x, y);
  const shift = 14 - z;
  const x0 = x << shift;
  const x1 = ((x + 1) << shift) - 1;
  const y0 = y << shift;
  const y1 = ((y + 1) << shift) - 1;
  return (
    ownsRoutingCell(federation, x0, y0) &&
    ownsRoutingCell(federation, x1, y0) &&
    ownsRoutingCell(federation, x0, y1) &&
    ownsRoutingCell(federation, x1, y1)
  );
}

/** The manifest must not advertise OSM identity while serving legacy ordinals. */
export function checkRoutingCodec(
  reader: AtlasReader,
  key: string,
  bytes: Uint8Array,
) {
  const parsed = parseRoutingCellKey(key);
  const magic = textDecoder.decode(bytes.subarray(0, 4));
  if (parsed && (parsed.z === 11 || parsed.z === 8)) {
    if (magic !== "MLD1")
      throw new Error(
        "Routing overlay payload does not match its advertised identity codec",
      );
    return;
  }
  const mode = key.split("/")[1] as TransportMode;
  const codec = reader.index.manifest.transport?.profiles[mode]?.codec as
    | string
    | undefined;
  if (codec && codec !== "mld1" && magic !== codec.toUpperCase())
    throw new Error(
      "Routing payload does not match its advertised identity codec",
    );
}

export function readerHasOverlay(
  reader: AtlasReader,
  prefix: string,
  z: number,
) {
  return (
    reader.index.pages.some((p) => p.prefix === prefix && p.z === z) ||
    reader.index.blocks.some((b) => b.key.startsWith(`${prefix}/${z}/`))
  );
}

export async function readRoutingCell(
  reader: AtlasReader,
  key: string,
): Promise<CellRead> {
  if (reader.options.purposes && !reader.options.purposes.includes("routing"))
    throw new Error("Routing is disabled");
  const parsed = parseRoutingCellKey(key);
  if (!parsed) throw new Error("Invalid cell request");
  const { prefix, z, x, y } = parsed;
  const isOverlay = z === 11 || z === 8;

  if (isOverlay && !readerHasOverlay(reader, prefix, z)) {
    return { empty: true, noOverlay: true, fetchedBytes: 0 };
  }

  const federation = reader.index.manifest.transport?.federation;
  if (federation) {
    if (isOverlay) {
      if (!ownsRoutingMacroCell(federation, z, x, y))
        return { empty: true, fetchedBytes: 0 };
    } else if (!ownsRoutingCell(federation, x, y)) {
      return {
        missing: true,
        reason: "This cell lies outside the source's complete routing coverage.",
        fetchedBytes: 0,
      };
    }
  }

  const before = reader.bytesByPurpose.routing;
  try {
    const blocks = await reader.spatial(prefix, z, x, x, y, y);
    if (!blocks.length) {
      if (isOverlay) return { empty: true, fetchedBytes: 0 };
      const selection = reader.index.manifest.selection;
      if (
        selection?.routingPaddingCells !== undefined &&
        !selectedCell(
          selection.polygon,
          14,
          x,
          y,
          selection.routingPaddingCells,
        )
      )
        return {
          missing: true,
          reason:
            "The route or isochrone needs cells beyond this prepared map’s routing coverage.",
          fetchedBytes: 0,
        };
      return { empty: true, fetchedBytes: 0 };
    }
    const bytes = await reader.block(key);
    checkRoutingCodec(reader, key, bytes);
    return {
      bytes,
      fetchedBytes: reader.bytesByPurpose.routing - before,
    };
  } catch (e) {
    if (
      reader.offline &&
      e instanceof Error &&
      e.message.startsWith("Not cached:")
    ) {
      // If an overlay cell isn't cached offline, let search fall back cleanly to cached z14 cells.
      if (isOverlay) return { empty: true, fetchedBytes: 0 };
      return {
        missing: true,
        reason: "Cache only is enabled.",
        fetchedBytes: reader.bytesByPurpose.routing - before,
      };
    }
    if (e instanceof TypeError && /fetch|network|load/i.test(e.message)) {
      return {
        missing: true,
        reason: "The network is unavailable.",
        fetchedBytes: reader.bytesByPurpose.routing - before,
      };
    }
    throw e;
  }
}

export interface ParsedCellRef {
  key: string;
  z: number;
  x: number;
  y: number;
}

export type DecodedStep =
  | {
      status: "need-blocks";
      cells: ParsedCellRef[];
      mandatory: number;
      visited: number;
    }
  | { status: "running" | "budget-exceeded"; visited: number }
  | { status: "complete"; result: WalkingResult }
  | { status: "reachable"; result: Reachable };

/** Decode compact little-endian binary step payloads returned by `CellWalkingRouter.step_bin()`. */
export function decodeStepBin(buf: Uint8Array, prefix: string): DecodedStep {
  if (buf.byteLength < 1) throw new Error("Empty binary step payload");
  const tag = buf[0]!;
  if (tag === 0) {
    if (buf.byteLength < 5) throw new Error("Truncated Running step payload");
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    return { status: "running", visited: view.getUint32(1, true) };
  }
  if (tag === 1) {
    if (buf.byteLength < 13)
      throw new Error("Truncated NeedBlocks step payload");
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const visited = view.getUint32(1, true);
    const mandatory = view.getUint32(5, true);
    const count = view.getUint32(9, true);
    if (buf.byteLength < 13 + count * 9)
      throw new Error("Truncated NeedBlocks cell list");
    const cells = new Array<ParsedCellRef>(count);
    for (let i = 0; i < count; i++) {
      const off = 13 + i * 9;
      const z = buf[off]!;
      const x = view.getUint32(off + 1, true);
      const y = view.getUint32(off + 5, true);
      cells[i] = { key: `${prefix}/${z}/${x}/${y}`, z, x, y };
    }
    return { status: "need-blocks", cells, mandatory, visited };
  }
  if (tag === 2) {
    if (buf.byteLength < 5)
      throw new Error("Truncated BudgetExceeded step payload");
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    return { status: "budget-exceeded", visited: view.getUint32(1, true) };
  }
  if (tag === 3) {
    const result = JSON.parse(
      textDecoder.decode(buf.subarray(1)),
    ) as WalkingResult;
    return { status: "complete", result };
  }
  if (tag === 4) {
    const result = JSON.parse(textDecoder.decode(buf.subarray(1))) as Reachable;
    return { status: "reachable", result };
  }
  throw new Error(`Invalid binary step tag: ${tag}`);
}

function makeAbortError(signal?: AbortSignal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException("Routing cancelled", "AbortError");
}

function yieldTurn(): Promise<void> {
  if (typeof setImmediate === "function") {
    return new Promise((resolve) => setImmediate(resolve));
  }
  if (typeof MessageChannel === "function") {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        ch.port2.close();
        resolve();
      };
      ch.port2.postMessage(undefined);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function mapBounded<T, R>(
  items: T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length <= 1) {
    if (!items.length) return [];
    signal?.throwIfAborted();
    return [await fn(items[0]!, 0)];
  }
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        if (signal?.aborted) throw makeAbortError(signal);
        const idx = cursor++;
        results[idx] = await fn(items[idx]!, idx);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Host-independent orchestration; the browser supplies cell bytes over worker RPC. */
export class PagedRouter {
  private prefix = "routing/cells";
  private profile: TransportMode = "walking";
  private address(key: string) {
    return key.replace("routing/cells", this.prefix);
  }
  private kernel?: CellWalkingRouter;
  private pending?: string;
  private dead = false;
  private tail: Promise<unknown> = Promise.resolve();
  private states = new Map<
    string,
    RoutingProgress["cells"][number]["state"]
  >();
  private fetched = new Set<string>();
  private noOverlayZooms = new Set<string>();
  private fetchedBytes = 0;
  private computeMs = 0;
  private visited = 0;

  constructor(
    readonly snapshot: string,
    readonly read: (key: string) => Promise<CellRead>,
    readonly onProgress: (p: RoutingProgress) => void = () => {},
    readonly initialize: () => Promise<unknown> = () =>
      init({
        module_or_path: new URL(
          "./wasm/atlas_routing_wasm_bg.wasm",
          globalThis.location.href,
        ).href,
      }),
    readonly budget: RoutingBudget = {},
  ) {
    const bytes = budget.cellBytes ?? 96 * 1024 * 1024,
      states = budget.searchStates ?? 250_000;
    if (
      !Number.isInteger(bytes) ||
      bytes < 1048576 ||
      bytes > 256 * 1048576 ||
      !Number.isInteger(states) ||
      states < 1000 ||
      states > 2_000_000
    )
      throw new Error("Invalid routing budget");
  }

  private progress(
    phase: RoutingProgress["phase"],
    silent = false,
  ): RoutingProgress {
    const used =
      this.kernel
        ?.used_keys()
        .split(",")
        .filter(Boolean)
        .map((k) => this.address(k)) ?? [];
    for (const key of used)
      if (!this.states.has(key)) this.states.set(key, "cached");
    const progress = {
      phase,
      cells: [...this.states].map(([key, state]) => ({ key, state })),
      fetchedBytes: this.fetchedBytes,
      reusedCells: used.filter((k) => !this.fetched.has(k)).length,
      loadedCells: used.length,
      residentCells: this.kernel?.cell_count() ?? 0,
      memoryBytes: this.kernel?.memory_bytes() ?? 0,
      computeMs: this.computeMs,
      visited: this.visited,
    };
    if (!silent) this.onProgress(progress);
    return progress;
  }

  /** Number of decoded routing cells currently resident in the WASM cache (all profiles). */
  get residentCells() {
    return this.kernel?.cell_count() ?? 0;
  }

  route(
    a: Position,
    b: Position,
    profile: TransportMode = "walking",
    prefix = "routing/cells",
    options?: RouteOptions,
  ): Promise<RouteResult> {
    validateTransport(profile);
    validateSnapLimit(options?.snapLimitMeters);
    if (options?.waypoints?.length) {
      return this.routeWaypoints(
        [a, ...options.waypoints, b],
        profile,
        prefix,
        options,
      );
    }
    return this.enqueue(
      a,
      b,
      profile,
      prefix,
      undefined,
      "seconds",
      options?.snapLimitMeters,
      options?.signal,
    ) as Promise<RouteResult>;
  }

  routeWaypoints(
    waypoints: Position[],
    profile: TransportMode = "walking",
    prefix = "routing/cells",
    options?: RouteOptions,
  ): Promise<RouteResult> {
    validateTransport(profile);
    validateWaypoints(waypoints);
    validateSnapLimit(options?.snapLimitMeters);
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(makeAbortError(signal));
    const run = this.tail.then(() => {
      if (signal?.aborted) throw makeAbortError(signal);
      return this.runWaypoints(
        waypoints,
        profile,
        prefix,
        options?.snapLimitMeters,
        signal,
      );
    });
    this.tail = run.catch(() => {});
    return raceAbort(run, signal);
  }

  isochrone(
    a: Position,
    bands: number[],
    profile: TransportMode = "walking",
    prefix = "routing/cells",
    options?: IsochroneOptions,
  ): Promise<IsochroneResult> {
    const unit = options?.unit ?? "seconds";
    validateTransport(profile, bands, unit);
    validateSnapLimit(options?.snapLimitMeters);
    return this.enqueue(
      a,
      a,
      profile,
      prefix,
      bands,
      unit,
      options?.snapLimitMeters,
      options?.signal,
    ) as Promise<IsochroneResult>;
  }

  matrix(
    origins: Position[],
    destinations: Position[],
    profile: TransportMode = "walking",
    prefix = "routing/cells",
    options?: MatrixOptions,
  ): Promise<MatrixResult> {
    validateTransport(profile);
    validateMatrix(origins, destinations, options?.maxPairs);
    validateSnapLimit(options?.snapLimitMeters);
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(makeAbortError(signal));
    const run = this.tail.then(() => {
      if (signal?.aborted) throw makeAbortError(signal);
      return this.runMatrix(
        origins,
        destinations,
        profile,
        prefix,
        options?.snapLimitMeters,
        signal,
      );
    });
    this.tail = run.catch(() => {});
    return raceAbort(run, signal);
  }

  private enqueue(
    a: Position,
    b: Position,
    profile: TransportMode,
    prefix: string,
    bands?: number[],
    unit: IsochroneUnit = "seconds",
    snapLimitMeters?: number,
    signal?: AbortSignal,
  ) {
    validateTransport(profile, bands, unit);
    validateSnapLimit(snapLimitMeters);
    if (signal?.aborted) return Promise.reject(makeAbortError(signal));
    const run = this.tail.then(() => {
      if (signal?.aborted) throw makeAbortError(signal);
      return this.run(
        a,
        b,
        profile,
        prefix,
        bands,
        unit,
        snapLimitMeters,
        signal,
      );
    });
    this.tail = run.catch(() => {});
    return raceAbort(run, signal);
  }

  private async runWaypoints(
    waypoints: Position[],
    profile: TransportMode,
    prefix: string,
    snapLimitMeters?: number,
    signal?: AbortSignal,
  ): Promise<RouteResult> {
    if (waypoints.length === 2) {
      const single = (await this.run(
        waypoints[0]!,
        waypoints[1]!,
        profile,
        prefix,
        undefined,
        "seconds",
        snapLimitMeters,
        signal,
      )) as RouteResult;
      if (single.status === "found") {
        return {
          ...single,
          waypoints,
          legs: [
            {
              start: single.start,
              end: single.end,
              coordinates: single.coordinates,
              meters: single.meters,
              seconds: single.seconds ?? single.meters / (4.8 / 3.6),
              visited: single.visited,
              wayIds: single.wayIds,
              maneuvers: single.maneuvers ?? [],
            },
          ],
        };
      }
      return single;
    }

    const legs: RouteLeg[] = [];
    const coordinates: Position[] = [];
    const wayIds: string[] = [];
    const maneuvers: Maneuver[] = [];
    const combinedCells = new Map<
      string,
      RoutingProgress["cells"][number]["state"]
    >();
    let meters = 0;
    let seconds = 0;
    let visited = 0;
    let computeMs = 0;
    let fetchedBytes = 0;
    let reusedCells = 0;
    let graphCached = true;

    for (let i = 0; i < waypoints.length - 1; i++) {
      if (signal?.aborted) throw makeAbortError(signal);
      const leg = (await this.run(
        waypoints[i]!,
        waypoints[i + 1]!,
        profile,
        prefix,
        undefined,
        "seconds",
        snapLimitMeters,
        signal,
      )) as RouteResult;
      computeMs += leg.computeMs;
      fetchedBytes += leg.graphBytes;
      graphCached &&= leg.graphCached;
      if (leg.cells) {
        reusedCells += leg.cells.reusedCells;
        for (const c of leg.cells.cells) {
          if (!combinedCells.has(c.key) || c.state === "loaded")
            combinedCells.set(c.key, c.state);
        }
      }
      if (leg.status !== "found") {
        const mapped =
          leg.status === "unsnappable"
            ? {
                ...leg,
                waypointIndex: leg.endpoint === "start" ? i : i + 1,
              }
            : leg.status === "no-route"
              ? { ...leg, legIndex: i }
              : leg;
        return {
          ...mapped,
          computeMs,
          graphBytes: fetchedBytes,
          graphCached,
        };
      }
      const coordOffset =
        coordinates.length > 0 ? coordinates.length - 1 : 0;
      if (coordinates.length === 0) coordinates.push(...leg.coordinates);
      else coordinates.push(...leg.coordinates.slice(1));
      for (const w of leg.wayIds) {
        if (wayIds[wayIds.length - 1] !== w) wayIds.push(w);
      }
      const legManeuvers = leg.maneuvers ?? [];
      for (let mIdx = 0; mIdx < legManeuvers.length; mIdx++) {
        const m = legManeuvers[mIdx]!;
        const isIntermediateArrive =
          i < waypoints.length - 2 && m.type === "arrive";
        const isIntermediateDepart = i > 0 && m.type === "depart";
        maneuvers.push({
          ...m,
          instruction: isIntermediateArrive
            ? `Arrive at stop ${i + 1}`
            : isIntermediateDepart
              ? `Continue from stop ${i} (${m.instruction})`
              : m.instruction,
          coordinateIndex: coordOffset + m.coordinateIndex,
        });
      }
      const legSeconds = leg.seconds ?? leg.meters / (4.8 / 3.6);
      meters += leg.meters;
      seconds += legSeconds;
      visited += leg.visited;
      legs.push({
        start: leg.start,
        end: leg.end,
        coordinates: leg.coordinates,
        meters: leg.meters,
        seconds: legSeconds,
        visited: leg.visited,
        wayIds: leg.wayIds,
        maneuvers: legManeuvers,
      });
    }

    const progress: RoutingProgress = {
      phase: "complete",
      cells: [...combinedCells].map(([key, state]) => ({ key, state })),
      fetchedBytes,
      reusedCells,
      loadedCells: combinedCells.size,
      residentCells: this.kernel?.cell_count() ?? 0,
      memoryBytes: this.kernel?.memory_bytes() ?? 0,
      computeMs,
      visited,
    };
    this.onProgress(progress);
    return {
      status: "found",
      coordinates,
      meters,
      seconds,
      visited,
      start: legs[0]!.start,
      end: legs[legs.length - 1]!.end,
      wayIds,
      maneuvers,
      legs,
      waypoints,
      snapshot: this.snapshot,
      profile,
      computeMs,
      graphCached,
      graphBytes: fetchedBytes,
      cells: progress,
    };
  }

  private async runMatrix(
    origins: Position[],
    destinations: Position[],
    profile: TransportMode,
    prefix: string,
    snapLimitMeters?: number,
    signal?: AbortSignal,
  ): Promise<MatrixResult> {
    const rows = origins.length;
    const cols = destinations.length;
    const durations: (number | null)[][] = Array.from({ length: rows }, () =>
      new Array<number | null>(cols).fill(null),
    );
    const distances: (number | null)[][] = Array.from({ length: rows }, () =>
      new Array<number | null>(cols).fill(null),
    );
    const entries: MatrixCell[][] = Array.from({ length: rows }, () =>
      new Array<MatrixCell>(cols),
    );
    const snappedOrigins: (Snap | null)[] = new Array<Snap | null>(rows).fill(
      null,
    );
    const snappedDestinations: (Snap | null)[] = new Array<Snap | null>(
      cols,
    ).fill(null);

    const combinedCells = new Map<
      string,
      RoutingProgress["cells"][number]["state"]
    >();
    const missingKeys = new Set<string>();
    let firstReason = "";
    let hasMissing = false;
    let hasBudgetExceeded = false;
    let visited = 0;
    let computeMs = 0;
    let fetchedBytes = 0;
    let reusedCells = 0;
    let graphCached = true;
    let lastYield = performance.now();

    for (let i = 0; i < rows; i++) {
      const origin = origins[i]!;
      for (let j = 0; j < cols; j++) {
        if (signal?.aborted) throw makeAbortError(signal);
        const dest = destinations[j]!;
        const pair = (await this.run(
          origin,
          dest,
          profile,
          prefix,
          undefined,
          "seconds",
          snapLimitMeters,
          signal,
          true,
          false,
        )) as RouteResult;
        computeMs += pair.computeMs;
        fetchedBytes += pair.graphBytes;
        graphCached &&= pair.graphCached;
        if (pair.cells) {
          reusedCells += pair.cells.reusedCells;
          for (const c of pair.cells.cells) {
            const prev = combinedCells.get(c.key);
            if (
              !prev ||
              c.state === "missing" ||
              (prev === "cached" && c.state === "loaded")
            ) {
              combinedCells.set(c.key, c.state);
            }
          }
        }
        if (pair.status === "found") {
          const secs = pair.seconds ?? pair.meters / (4.8 / 3.6);
          durations[i]![j] = secs;
          distances[i]![j] = pair.meters;
          entries[i]![j] = {
            status: "found",
            seconds: secs,
            meters: pair.meters,
            visited: pair.visited,
          };
          visited += pair.visited;
          if (!snappedOrigins[i]) snappedOrigins[i] = pair.start;
          if (!snappedDestinations[j]) snappedDestinations[j] = pair.end;
        } else if (pair.status === "no-route") {
          entries[i]![j] = {
            status: "no-route",
            visited: pair.visited,
          };
          visited += pair.visited;
          if (!snappedOrigins[i]) snappedOrigins[i] = pair.start;
          if (!snappedDestinations[j]) snappedDestinations[j] = pair.end;
        } else if (pair.status === "unsnappable") {
          entries[i]![j] = {
            status: "unsnappable",
            endpoint: pair.endpoint,
            limitMeters: pair.limitMeters,
          };
        } else if (pair.status === "missing-data") {
          hasMissing = true;
          for (const k of pair.missing) missingKeys.add(k);
          if (!firstReason && pair.reason) firstReason = pair.reason;
          entries[i]![j] = {
            status: "missing-data",
            missing: pair.missing,
            reason: pair.reason,
          };
          visited += pair.cells?.visited ?? 0;
          // Reset pending search state so subsequent pairs do not resume this pair.
          this.pending = undefined;
          this.kernel?.cancel();
        } else {
          hasBudgetExceeded = true;
          entries[i]![j] = { status: "budget-exceeded" };
          visited += pair.cells?.visited ?? 0;
        }

        if (performance.now() - lastYield >= YIELD_SLICE_MS) {
          this.onProgress({
            phase: "searching",
            cells: [...combinedCells].map(([key, state]) => ({ key, state })),
            fetchedBytes,
            reusedCells,
            loadedCells: combinedCells.size,
            residentCells: this.kernel?.cell_count() ?? 0,
            memoryBytes: this.kernel?.memory_bytes() ?? 0,
            computeMs,
            visited,
          });
          await yieldTurn();
          lastYield = performance.now();
        }
      }
    }

    const status: MatrixResult["status"] = hasMissing
      ? "missing-data"
      : hasBudgetExceeded
        ? "budget-exceeded"
        : "ok";
    const progress: RoutingProgress = {
      phase: status === "ok" ? "complete" : status,
      cells: [...combinedCells].map(([key, state]) => ({ key, state })),
      fetchedBytes,
      reusedCells,
      loadedCells: combinedCells.size,
      residentCells: this.kernel?.cell_count() ?? 0,
      memoryBytes: this.kernel?.memory_bytes() ?? 0,
      computeMs,
      visited,
    };
    this.onProgress(progress);

    return {
      status,
      durations,
      distances,
      entries,
      origins: snappedOrigins,
      destinations: snappedDestinations,
      visited,
      ...(hasMissing
        ? { missing: [...missingKeys].sort(), reason: firstReason }
        : {}),
      snapshot: this.snapshot,
      profile,
      computeMs,
      graphCached,
      graphBytes: fetchedBytes,
      cells: progress,
    };
  }

  private async run(
    a: Position,
    b: Position,
    profile: TransportMode,
    prefix: string,
    bands?: number[],
    unit: IsochroneUnit = "seconds",
    snapLimitMeters = DEFAULT_SNAP_LIMIT_METERS,
    signal?: AbortSignal,
    summaryOnly = false,
    emitProgress = true,
  ): Promise<RouteResult | IsochroneResult> {
    if (this.dead) throw new Error("Router disposed");
    if (signal?.aborted) throw makeAbortError(signal);
    if (!this.kernel) {
      await raceAbort(this.initialize(), signal);
      if (this.dead) throw new Error("Router disposed");
      if (signal?.aborted) throw makeAbortError(signal);
      this.kernel = CellWalkingRouter.with_limits(
        this.budget.cellBytes ?? 96 * 1024 * 1024,
        this.budget.searchStates ?? 250_000,
      );
    }
    const signature = JSON.stringify([
      a,
      b,
      profile,
      prefix,
      bands,
      unit,
      snapLimitMeters,
      summaryOnly,
    ]);
    this.prefix = prefix;
    this.profile = profile;
    const noMld =
      this.noOverlayZooms.has(`${prefix}:11`) &&
      this.noOverlayZooms.has(`${prefix}:8`);
    this.kernel.set_mld_enabled(!noMld);
    if (this.pending !== signature) {
      this.kernel.set_profile(
        ["walking", "cycling", "driving"].indexOf(profile),
      );
      this.kernel.set_snap_limit(snapLimitMeters);
      if (bands) {
        this.kernel.begin_isochrone_with_unit(
          ...a,
          new Float64Array(bands),
          unit,
        );
      } else if (summaryOnly) {
        this.kernel.begin_summary(...a, ...b);
      } else {
        this.kernel.begin(...a, ...b);
      }
      this.states.clear();
      this.fetched.clear();
      this.fetchedBytes = 0;
      this.computeMs = 0;
      this.visited = 0;
    }
    this.pending = signature;
    let lastYield = performance.now();
    // Remember speculative prefetches that were outside coverage/unavailable during this
    // run so repeated queue peeks don't re-hit the reader until/unless they become mandatory.
    const speculativeMissing = new Map<string, CellRead>();
    try {
      while (!this.dead) {
        if (signal?.aborted) throw makeAbortError(signal);
        const before = performance.now();
        const step = decodeStepBin(this.kernel.step_bin(), this.prefix);
        this.computeMs += performance.now() - before;
        if ("visited" in step) this.visited = step.visited;
        if (step.status === "complete" || step.status === "reachable") {
          this.pending = undefined;
          if ("visited" in step.result) this.visited = step.result.visited;
          const progress = this.progress("complete", !emitProgress);
          return {
            ...step.result,
            snapshot: this.snapshot,
            profile,
            computeMs: this.computeMs,
            graphCached: this.fetchedBytes === 0,
            graphBytes: this.fetchedBytes,
            cells: progress,
          };
        }
        if (step.status === "budget-exceeded") {
          this.pending = undefined;
          return {
            status: "budget-exceeded",
            snapshot: this.snapshot,
            profile,
            computeMs: this.computeMs,
            graphCached: this.fetchedBytes === 0,
            graphBytes: this.fetchedBytes,
            cells: this.progress("budget-exceeded", !emitProgress),
          };
        }
        if (step.status === "need-blocks") {
          const cells = step.cells;
          const mandatoryCount = Math.min(
            cells.length,
            Math.max(1, step.mandatory),
          );
          for (let i = 0; i < cells.length; i++) {
            const cell = cells[i]!;
            const key = cell.key;
            if (
              (cell.z === 11 || cell.z === 8) &&
              this.noOverlayZooms.has(`${this.prefix}:${cell.z}`)
            ) {
              continue;
            }
            if (i < mandatoryCount || !speculativeMissing.has(key)) {
              this.states.set(key, "loading");
            }
          }
          if (emitProgress) this.progress("searching");
          // Fetch all needed frontier cells concurrently (up to FETCH_CONCURRENCY in parallel).
          const reads = await raceAbort(
            mapBounded(cells, FETCH_CONCURRENCY, signal, (cell, i) => {
              if (
                (cell.z === 11 || cell.z === 8) &&
                this.noOverlayZooms.has(`${this.prefix}:${cell.z}`)
              ) {
                return Promise.resolve({
                  empty: true,
                  noOverlay: true,
                  fetchedBytes: 0,
                });
              }
              if (i >= mandatoryCount) {
                const cachedMissing = speculativeMissing.get(cell.key);
                if (cachedMissing) return Promise.resolve(cachedMissing);
              }
              return this.read(cell.key);
            }),
            signal,
          );
          if (this.dead) throw new Error("Router disposed");
          if (signal?.aborted) throw makeAbortError(signal);
          const missing: string[] = [];
          let reason = "";
          for (let i = 0; i < cells.length; i++) {
            const cell = cells[i]!;
            const key = cell.key;
            const data = reads[i]!;
            this.fetchedBytes += data.fetchedBytes;
            if (data.missing) {
              if (i < mandatoryCount) {
                missing.push(key);
                reason = data.reason ?? "";
                this.states.set(key, "missing");
              } else {
                // Speculative prefetch outside coverage: do not abort unless this cell
                // actually reaches the top of the frontier as a mandatory read.
                speculativeMissing.set(key, {
                  missing: true,
                  reason: data.reason,
                  fetchedBytes: 0,
                });
                this.states.delete(key);
              }
            } else if (data.empty) {
              if (data.noOverlay && (cell.z === 11 || cell.z === 8)) {
                this.noOverlayZooms.add(`${this.prefix}:${cell.z}`);
                if (
                  this.noOverlayZooms.has(`${this.prefix}:11`) &&
                  this.noOverlayZooms.has(`${this.prefix}:8`)
                ) {
                  this.kernel.set_mld_enabled(false);
                }
              }
              this.kernel.empty_at(cell.z, cell.x, cell.y);
              this.states.delete(key);
            } else if (data.bytes) {
              const view = new DataView(
                data.bytes.buffer,
                data.bytes.byteOffset,
                data.bytes.byteLength,
              );
              if (
                data.bytes.length < 16 ||
                view.getUint32(4, true) !== cell.z ||
                view.getUint32(8, true) !== cell.x ||
                view.getUint32(12, true) !== cell.y
              )
                throw new Error("Routing cell address mismatch");
              const t = performance.now();
              this.kernel.load(data.bytes);
              this.computeMs += performance.now() - t;
              this.states.set(key, data.fetchedBytes ? "loaded" : "cached");
              if (data.fetchedBytes) this.fetched.add(key);
            } else throw new Error("Invalid routing cell response");
          }
          if (missing.length)
            return {
              status: "missing-data",
              missing,
              reason,
              snapshot: this.snapshot,
              profile,
              computeMs: this.computeMs,
              graphCached: this.fetchedBytes === 0,
              graphBytes: this.fetchedBytes,
              cells: this.progress("missing-data", !emitProgress),
            };
          lastYield = performance.now();
          continue;
        }
        if (emitProgress) this.progress("searching");
        // Avoid 4ms setTimeout clamping: only yield once our slice budget (~12ms) expires.
        if (performance.now() - lastYield >= YIELD_SLICE_MS) {
          await yieldTurn();
          lastYield = performance.now();
        }
      }
      throw new Error("Router disposed");
    } catch (e) {
      if (signal?.aborted) {
        // Cancel active search cleanly while keeping the 96 MiB WASM cell cache intact!
        this.pending = undefined;
        this.kernel?.cancel();
        throw makeAbortError(signal);
      }
      throw e;
    }
  }

  destroy() {
    this.dead = true;
    this.kernel?.free();
    this.kernel = undefined;
  }
}
