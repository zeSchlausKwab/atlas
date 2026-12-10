import { routingCapability } from "../../format/src/capabilities";
import { TRANSPORT_MODES, type TransportMode } from "../../format/src/index";
import type { FeatureCollection, MultiPolygon } from "geojson";
export type { TransportMode };
import { PagedRouter, readRoutingCell, type RoutingProgress } from "./paged";
import init from "../pkg/atlas_routing_wasm";
import { AtlasReader } from "../../format/src/reader";

export type Position = [number, number];
export type IsochroneUnit = "seconds" | "meters";
export type RoadClass =
  | "unknown"
  | "motorway"
  | "trunk"
  | "primary"
  | "secondary"
  | "tertiary"
  | "residential"
  | "service"
  | "track"
  | "path"
  | "footway"
  | "cycleway"
  | "steps"
  | "ferry"
  | "unclassified";

export type ManeuverType =
  | "depart"
  | "left"
  | "slight-left"
  | "straight"
  | "slight-right"
  | "right"
  | "u-turn"
  | "arrive";

export interface Maneuver {
  type: ManeuverType;
  instruction: string;
  coordinates: Position;
  coordinateIndex: number;
  bearingBefore: number;
  bearingAfter: number;
  bearingDelta: number;
  meters: number;
  seconds: number;
  wayId: string;
  streetName?: string;
  roadClass?: RoadClass;
}

export interface Snap {
  coordinates: Position;
  distanceMeters: number;
  wayId: string;
}

export interface RouteLeg {
  start: Snap;
  end: Snap;
  coordinates: Position[];
  meters: number;
  seconds: number;
  visited: number;
  wayIds: string[];
  maneuvers: Maneuver[];
}

export interface RouteOptions {
  /** Maximum snapping distance in meters (default 150, allowed 1–2000). */
  snapLimitMeters?: number;
  /** Cooperative cancellation signal that preserves the decoded WASM cell cache. */
  signal?: AbortSignal;
  /** Optional intermediate stops between start and end. */
  waypoints?: Position[];
}

export interface IsochroneOptions {
  /** Time bands ("seconds", default) or distance bands ("meters"). */
  unit?: IsochroneUnit;
  /** Maximum snapping distance in meters (default 150, allowed 1–2000). */
  snapLimitMeters?: number;
  /** Cooperative cancellation signal that preserves the decoded WASM cell cache. */
  signal?: AbortSignal;
}

export interface MatrixOptions {
  /** Maximum snapping distance in meters (default 150, allowed 1–2000). */
  snapLimitMeters?: number;
  /** Cooperative cancellation signal that preserves the decoded WASM cell cache. */
  signal?: AbortSignal;
  /** Upper bound on origins.length * destinations.length (default 2500). */
  maxPairs?: number;
}

export type MatrixCell =
  | {
      status: "found";
      seconds: number;
      meters: number;
      visited: number;
    }
  | {
      status: "no-route";
      visited: number;
    }
  | {
      status: "unsnappable";
      endpoint: "start" | "end";
      limitMeters: number;
    }
  | {
      status: "missing-data";
      missing: string[];
      reason: string;
    }
  | {
      status: "budget-exceeded";
    };

export interface MatrixResult extends ResultMetrics {
  status: "ok" | "missing-data" | "budget-exceeded";
  /** Row-major travel durations in seconds (`durations[originIndex][destIndex]`). */
  durations: (number | null)[][];
  /** Row-major travel distances in meters (`distances[originIndex][destIndex]`). */
  distances: (number | null)[][];
  /** Row-major per-pair routing outcome (`entries[originIndex][destIndex]`). */
  entries: MatrixCell[][];
  /** Snapped origin coordinates (`null` if unsnappable or missing data). */
  origins: (Snap | null)[];
  /** Snapped destination coordinates (`null` if unsnappable or missing data). */
  destinations: (Snap | null)[];
  /** Aggregate search states expanded across all origin-destination pairs. */
  visited: number;
  /** Deduplicated sorted missing cell keys when `status === "missing-data"`. */
  missing?: string[];
  /** Human-readable reason when `status === "missing-data"`. */
  reason?: string;
}

export type WalkingResult =
  | {
      status: "found";
      coordinates: Position[];
      meters: number;
      seconds?: number;
      visited: number;
      start: Snap;
      end: Snap;
      wayIds: string[];
      maneuvers?: Maneuver[];
      legs?: RouteLeg[];
      waypoints?: Position[];
    }
  | {
      status: "no-route";
      start: Snap;
      end: Snap;
      visited: number;
      legIndex?: number;
    }
  | {
      status: "unsnappable";
      endpoint: "start" | "end";
      limitMeters: number;
      waypointIndex?: number;
    };

export interface ResultMetrics {
  cells?: RoutingProgress;
  profile?: TransportMode;
  snapshot: string;
  computeMs: number;
  graphCached: boolean;
  graphBytes: number;
}

export type Incomplete =
  | { status: "missing-data"; missing: string[]; reason: string }
  | { status: "budget-exceeded" };

export interface Reachable {
  status: "reachable";
  start: Snap;
  visited: number;
  contours: FeatureCollection<
    MultiPolygon,
    {
      seconds: number;
      minutes: number;
      meters?: number;
      unit?: IsochroneUnit;
      areaKm2: number;
      approximate: true;
    }
  >;
  resolutionMeters: number;
  segments: number;
  unit?: IsochroneUnit;
}

export type RouteResult = (WalkingResult | Incomplete) & ResultMetrics;
export type IsochroneResult = (
  | Reachable
  | Exclude<WalkingResult, { status: "found" }>
  | Incomplete
) &
  ResultMetrics;

export const DEFAULT_SNAP_LIMIT_METERS = 150;
export const MIN_SNAP_LIMIT_METERS = 1;
export const MAX_SNAP_LIMIT_METERS = 2000;
export const MAX_MATRIX_POINTS = 50;
export const DEFAULT_MAX_MATRIX_PAIRS = 2500;
export const SERVER_MAX_MATRIX_PAIRS = 1000;

function isValidPosition(p: unknown): p is Position {
  return (
    Array.isArray(p) &&
    p.length === 2 &&
    typeof p[0] === "number" &&
    typeof p[1] === "number" &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1]) &&
    Math.abs(p[0]) <= 180 &&
    Math.abs(p[1]) <= 85
  );
}

export function validateMatrix(
  origins: Position[],
  destinations: Position[],
  maxPairs = DEFAULT_MAX_MATRIX_PAIRS,
) {
  if (
    !Array.isArray(origins) ||
    origins.length < 1 ||
    origins.length > MAX_MATRIX_POINTS ||
    !origins.every(isValidPosition)
  ) {
    throw new Error(
      `Origins must be 1–${MAX_MATRIX_POINTS} finite [lon, lat] positions`,
    );
  }
  if (
    !Array.isArray(destinations) ||
    destinations.length < 1 ||
    destinations.length > MAX_MATRIX_POINTS ||
    !destinations.every(isValidPosition)
  ) {
    throw new Error(
      `Destinations must be 1–${MAX_MATRIX_POINTS} finite [lon, lat] positions`,
    );
  }
  if (
    !Number.isInteger(maxPairs) ||
    maxPairs < 1 ||
    origins.length * destinations.length > maxPairs
  ) {
    throw new Error(
      `Matrix exceeds maximum of ${maxPairs} origin-destination pairs (${origins.length}×${destinations.length})`,
    );
  }
}

export function validateSnapLimit(snapLimitMeters?: number) {
  if (snapLimitMeters === undefined) return;
  if (
    typeof snapLimitMeters !== "number" ||
    !Number.isFinite(snapLimitMeters) ||
    snapLimitMeters < MIN_SNAP_LIMIT_METERS ||
    snapLimitMeters > MAX_SNAP_LIMIT_METERS
  ) {
    throw new Error(
      `Snap limit must be between ${MIN_SNAP_LIMIT_METERS} and ${MAX_SNAP_LIMIT_METERS} meters`,
    );
  }
}

export function validateWaypoints(waypoints: Position[]) {
  if (
    !Array.isArray(waypoints) ||
    waypoints.length < 2 ||
    waypoints.length > 100 ||
    !waypoints.every(
      (p) =>
        Array.isArray(p) &&
        p.length === 2 &&
        Number.isFinite(p[0]) &&
        Number.isFinite(p[1]) &&
        Math.abs(p[0]) <= 180 &&
        Math.abs(p[1]) <= 85,
    )
  ) {
    throw new Error("Waypoints must be 2–100 finite [lon, lat] positions");
  }
}

export function validateTransport(
  profile: unknown,
  bands?: unknown,
  unit: IsochroneUnit = "seconds",
): asserts profile is TransportMode {
  if (!TRANSPORT_MODES.includes(profile as TransportMode))
    throw new Error("Unknown transport mode");
  if (unit !== "seconds" && unit !== "meters")
    throw new Error("Unknown isochrone unit");
  const maxVal = unit === "meters" ? 50_000 : 1800;
  if (
    bands !== undefined &&
    (!Array.isArray(bands) ||
      bands.length < 1 ||
      bands.length > 4 ||
      !bands.every(
        (n, i) =>
          typeof n === "number" &&
          Number.isFinite(n) &&
          n > 0 &&
          n <= maxVal &&
          (!i || n > bands[i - 1]),
      ))
  )
    throw new Error(
      unit === "meters"
        ? "Use 1–4 increasing distance bands between 0 and 50000 meters"
        : "Use 1–4 increasing time bands between 0 and 1800 seconds",
    );
}

export function profilePrefix(reader: AtlasReader, mode: TransportMode) {
  validateTransport(mode);
  const capability = routingCapability(reader.index.manifest, mode);
  if (capability?.storage === "cells") return capability.prefix;
  throw new Error(
    `${mode} cells are unavailable. Compile transport data for this package.`,
  );
}

/** The same verified Rust/WASM engine runs in the browser or on the server. */
export class AtlasRouter {
  private paged?: PagedRouter;
  private dead = false;
  constructor(
    readonly reader: AtlasReader,
    readonly initialize: () => Promise<unknown> = () =>
      init({
        module_or_path: new URL(
          "./wasm/atlas_routing_wasm_bg.wasm",
          globalThis.location.href,
        ).href,
      }),
    readonly options: {
      onProgress?: (p: RoutingProgress) => void;
    } = {},
  ) {}

  async route(
    start: Position,
    end: Position,
    profile: TransportMode = "walking",
    options?: RouteOptions,
  ): Promise<RouteResult> {
    validateTransport(profile);
    validateSnapLimit(options?.snapLimitMeters);
    options?.signal?.throwIfAborted();
    if (options?.waypoints?.length) {
      return this.routeWaypoints(
        [start, ...options.waypoints, end],
        profile,
        options,
      );
    }
    if (
      this.reader.options.purposes &&
      !this.reader.options.purposes.includes("routing")
    )
      throw new Error("Routing is disabled");
    if (this.dead) throw new Error("Router has been disposed");
    return this.getPaged().route(
      start,
      end,
      profile,
      profilePrefix(this.reader, profile),
      options,
    );
  }

  async routeWaypoints(
    waypoints: Position[],
    profile: TransportMode = "walking",
    options?: RouteOptions,
  ): Promise<RouteResult> {
    validateTransport(profile);
    validateWaypoints(waypoints);
    validateSnapLimit(options?.snapLimitMeters);
    options?.signal?.throwIfAborted();
    if (
      this.reader.options.purposes &&
      !this.reader.options.purposes.includes("routing")
    )
      throw new Error("Routing is disabled");
    if (this.dead) throw new Error("Router has been disposed");
    return this.getPaged().routeWaypoints(
      waypoints,
      profile,
      profilePrefix(this.reader, profile),
      options,
    );
  }

  private getPaged() {
    return (this.paged ??= new PagedRouter(
      this.reader.index.manifest.snapshot,
      (key) => readRoutingCell(this.reader, key),
      this.options.onProgress,
      this.initialize,
    ));
  }

  isochrone(
    start: Position,
    bands: number[],
    profile: TransportMode = "walking",
    options?: IsochroneOptions,
  ): Promise<IsochroneResult> {
    validateTransport(profile, bands, options?.unit);
    validateSnapLimit(options?.snapLimitMeters);
    if (
      this.reader.options.purposes &&
      !this.reader.options.purposes.includes("routing")
    )
      throw new Error("Routing is disabled");
    if (this.dead) throw new Error("Router has been disposed");
    return this.getPaged().isochrone(
      start,
      bands,
      profile,
      profilePrefix(this.reader, profile),
      options,
    );
  }

  async matrix(
    origins: Position[],
    destinations: Position[],
    profile: TransportMode = "walking",
    options?: MatrixOptions,
  ): Promise<MatrixResult> {
    validateTransport(profile);
    validateMatrix(origins, destinations, options?.maxPairs);
    validateSnapLimit(options?.snapLimitMeters);
    options?.signal?.throwIfAborted();
    if (
      this.reader.options.purposes &&
      !this.reader.options.purposes.includes("routing")
    )
      throw new Error("Routing is disabled");
    if (this.dead) throw new Error("Router has been disposed");
    return this.getPaged().matrix(
      origins,
      destinations,
      profile,
      profilePrefix(this.reader, profile),
      options,
    );
  }

  destroy() {
    this.dead = true;
    this.paged?.destroy();
  }
}
