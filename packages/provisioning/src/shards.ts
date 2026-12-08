import {
  MAP_LAYERS,
  TRANSPORT_MODES,
  project,
  unproject,
  type MapLayer,
  type TransportMode,
} from "../../format/src/index";
import { compareUtf8 } from "../../format/src/merkle";
import { DEFAULT_ZSTD_LEVEL } from "../../format/src/zstd";
import { FEATURE_KINDS, type FeatureKind } from "../../features/src/index";
import type { Polygon } from "../../offline/src/geometry";
import type { PackageSelection } from "./selection";

const MIB = 1024 * 1024;
const NO_SIZE_LIMIT = Number.MAX_SAFE_INTEGER;
function validBudget(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= MIB
  );
}

/** Canonical global shard zoom level (`32 × 32 = 1,024` Web Mercator cells). */
export const CANONICAL_SHARD_ZOOM = 5 as const;
export const CANONICAL_SHARD_GRID_SIZE = 1 << CANONICAL_SHARD_ZOOM; // 32
/** Standard routing border overlap at z14 for seamless cross-shard RCL4 federation. */
export const CANONICAL_ROUTING_PADDING_CELLS = 1 as const;
/** Canonical shard display zoom range (`z0–4` overview lives in Compact World). */
export const CANONICAL_SHARD_MIN_ZOOM = 5 as const;
export const CANONICAL_SHARD_MAX_ZOOM = 16 as const;
/** Canonical TPK1 fine-zoom tile-pack configuration (docs/FORMAT-V4.md §4.4). */
export const CANONICAL_TILE_PACK = {
  minZoom: 14,
  packSize: 4 as const,
};
/** Exact Web Mercator latitude limit: `atan(sinh(pi)) * 180 / pi`. */
export const MERCATOR_MAX_LAT = (Math.atan(Math.sinh(Math.PI)) * 180) / Math.PI;
/** Maximum polygon latitude accepted by `PackageSelection` / `validPosition`. */
export const SELECTION_MAX_LAT = 85;

const EPS = 1e-12;
const MAX_SHARD_ZOOM = 24;
const SHARD_ID_RE = /^z(0|[1-9]\d*)\/(0|[1-9]\d*)\/(0|[1-9]\d*)$/;
const NOSTR_Z5_TAG_RE = /^atlas-z5-(0|[1-9]\d*)-(0|[1-9]\d*)$/;
const HASH_RE = /^[a-f0-9]{64}$/;

export type Bounds = [number, number, number, number];

export interface ShardCoord {
  z: number;
  x: number;
  y: number;
}

export interface Z5ShardCoord {
  z: 5;
  x: number;
  y: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function assertShardCoord(z: number, x: number, y: number): void {
  if (!Number.isInteger(z) || z < 0 || z > MAX_SHARD_ZOOM) {
    throw new Error(
      `Invalid shard zoom: ${String(z)} (expected integer 0..${MAX_SHARD_ZOOM})`,
    );
  }
  const n = 2 ** z;
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    x >= n ||
    y < 0 ||
    y >= n
  ) {
    throw new Error(
      `Invalid shard coordinates for z${z}: (${String(x)}, ${String(y)})`,
    );
  }
}

/** Validate `[west, south, east, north]` bounds (allows antimeridian-crossing spans). */
export function validateShardBounds(bbox: Bounds): void {
  if (
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    !bbox.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new Error("Invalid bounding box");
  }
  const [, south, , north] = bbox;
  if (south < -90 || north > 90 || south > north) {
    throw new Error("Invalid latitude bounds");
  }
}

/** Split longitude span `[w, e]` into 1 or 2 monotonic spans inside `[-180, 180]`. */
function normalizeLonRanges(w: number, e: number): Array<[number, number]> {
  if (!Number.isFinite(w) || !Number.isFinite(e)) {
    throw new Error("Invalid longitude bounds");
  }
  if (e - w >= 360) return [[-180, 180]];
  if (w < -180 || e > 180) {
    const nw = wrapLon(w);
    const ne = e === 180 ? 180 : wrapLon(e);
    if (nw <= ne) return [[nw, ne]];
    const out: Array<[number, number]> = [];
    if (nw < 180) out.push([nw, 180]);
    if (ne > -180) out.push([-180, ne]);
    return out.length ? out : [[nw, nw]];
  }
  if (w <= e) return [[w, e]];
  // Antimeridian-crossing bbox inside [-180, 180], e.g. [175, -20, -175, 20].
  const out: Array<[number, number]> = [];
  if (w < 180) out.push([w, 180]);
  if (e > -180) out.push([-180, e]);
  return out.length ? out : [[-180, -180]];
}

/** Format a canonical shard ID: `z<z>/<x>/<y>` (e.g. `"z5/17/11"`). */
export function shardId(z: number, x: number, y: number): string {
  assertShardCoord(z, x, y);
  return `z${z}/${x}/${y}`;
}

/** Parse and strictly validate a canonical shard ID (`"z<z>/<x>/<y>"`, no leading zeros). */
export function parseShardId(id: string): ShardCoord {
  if (typeof id !== "string") throw new Error("Invalid shard ID");
  const m = SHARD_ID_RE.exec(id);
  if (!m) throw new Error(`Invalid shard ID: ${id}`);
  const z = Number(m[1]);
  const x = Number(m[2]);
  const y = Number(m[3]);
  assertShardCoord(z, x, y);
  return { z, x, y };
}

/** Parse and strictly validate a canonical `z5/<x>/<y>` shard ID (`0 <= x, y < 32`). */
export function parseZ5ShardId(id: string): Z5ShardCoord {
  const parsed = parseShardId(id);
  if (parsed.z !== CANONICAL_SHARD_ZOOM) {
    throw new Error(`Expected canonical z5 shard ID, got: ${id}`);
  }
  return { z: 5, x: parsed.x, y: parsed.y };
}

/** Return true iff `id` is a strictly valid canonical `z5/<x>/<y>` shard ID. */
export function isCanonicalZ5ShardId(id: string): boolean {
  if (typeof id !== "string") return false;
  const m = SHARD_ID_RE.exec(id);
  if (!m) return false;
  const z = Number(m[1]);
  const x = Number(m[2]);
  const y = Number(m[3]);
  return z === CANONICAL_SHARD_ZOOM && x >= 0 && x < 32 && y >= 0 && y < 32;
}

/** Convert canonical `"z5/<x>/<y>"` to Nostr discovery `#t` tag `"atlas-z5-<x>-<y>"`. */
export function shardIdToNostrTag(id: string): string {
  const { x, y } = parseZ5ShardId(id);
  return `atlas-z5-${x}-${y}`;
}

/** Convert Nostr discovery `#t` tag `"atlas-z5-<x>-<y>"` back to `"z5/<x>/<y>"`, or `null`. */
export function nostrTagToShardId(tag: string): string | null {
  if (typeof tag !== "string") return null;
  const m = NOSTR_Z5_TAG_RE.exec(tag);
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (x < 0 || x >= 32 || y < 0 || y >= 32) return null;
  return `z5/${x}/${y}`;
}

/**
 * Exact Web Mercator geographic bounding box `[west, south, east, north]` for tile `(z, x, y)`.
 *
 * Uses the standard slippy-map XYZ convention (`x=0` at `-180°`, `y=0` at `+85.05112878°N`).
 */
export function shardBounds(z: number, x: number, y: number): Bounds {
  assertShardCoord(z, x, y);
  const n = 2 ** z;
  const [west, north] = unproject(x / n, y / n);
  const [east, south] = unproject((x + 1) / n, (y + 1) / n);
  return [west, south, east, north];
}

/**
 * 4-corner CCW polygon for shard `(z, x, y)`, clamped to `±maxLat` (default `85°` so polar
 * cells `y=0` and `y=2^z-1` satisfy `PackageSelection` / `validPosition` bounds).
 */
export function shardPolygon(
  z: number,
  x: number,
  y: number,
  maxLat = SELECTION_MAX_LAT,
): Polygon {
  const [west, south, east, north] = shardBounds(z, x, y);
  const s = clamp(south, -maxLat, maxLat);
  const n = clamp(north, -maxLat, maxLat);
  if (s >= n) {
    throw new Error(`Shard z${z}/${x}/${y} has zero latitude span after clamping`);
  }
  return [
    [west, s],
    [east, s],
    [east, n],
    [west, n],
  ];
}

/**
 * Resolve all Web Mercator shard coordinates `(z, x, y)` intersecting `bbox = [west, south, east, north]`.
 *
 * Boundary convention (identical to `packages/hashtree/src/spatial-tags.ts` `coveringZ5Tiles`):
 * - Non-degenerate spans use half-open tile intervals with `EPS = 1e-12` inset so passing
 *   the exact `shardBounds(z, x, y)` resolves to ONLY that single shard (zero neighbor spillover).
 * - Degenerate point/edge spans (`west == east` or `south == north`) resolve to the half-open
 *   cell `[west, east) × (south, north]` clamped to `[0, 2^z - 1]`.
 * - Antimeridian-crossing bboxes (`west > east`, e.g. `[175, -20, -175, 20]`) split cleanly
 *   across `±180°`.
 * - Results are returned in deterministic `(x asc, y asc)` order.
 */
export function shardCoordsForBounds(
  bbox: Bounds,
  z = CANONICAL_SHARD_ZOOM,
): ShardCoord[] {
  validateShardBounds(bbox);
  if (!Number.isInteger(z) || z < 0 || z > MAX_SHARD_ZOOM) {
    throw new Error(
      `Invalid shard zoom: ${String(z)} (expected integer 0..${MAX_SHARD_ZOOM})`,
    );
  }
  const n = 2 ** z;

  const clampedS = clamp(bbox[1], -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT);
  const clampedN = clamp(bbox[3], -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT);
  const vN = project(0, clampedN)[1] * n;
  const vS = project(0, clampedS)[1] * n;
  const distinctLat = Math.abs(vS - vN) > EPS;
  const yStart = clamp(
    Math.floor(vN + (distinctLat ? EPS : 0)),
    0,
    n - 1,
  );
  const yEnd = !distinctLat
    ? yStart
    : clamp(Math.ceil(vS - EPS) - 1, yStart, n - 1);

  const lonRanges = normalizeLonRanges(bbox[0], bbox[2]);
  const xSet = new Set<number>();
  for (const [w, e] of lonRanges) {
    const uW = ((w + 180) / 360) * n;
    const uE = ((e + 180) / 360) * n;
    const distinctLon = Math.abs(uE - uW) > EPS;
    const xStart = clamp(
      Math.floor(uW + (distinctLon ? EPS : 0)),
      0,
      n - 1,
    );
    const xEnd = !distinctLon
      ? xStart
      : clamp(Math.ceil(uE - EPS) - 1, xStart, n - 1);
    for (let x = xStart; x <= xEnd; x++) xSet.add(x);
  }

  const xs = [...xSet].sort((a, b) => a - b);
  const out: ShardCoord[] = [];
  for (const x of xs) {
    for (let y = yStart; y <= yEnd; y++) {
      out.push({ z, x, y });
    }
  }
  return out;
}

/**
 * Resolve all canonical shard IDs (`"z5/<x>/<y>"` by default) intersecting `bbox`,
 * sorted deterministically by `(x asc, y asc)`.
 */
export function shardsForBounds(
  bbox: Bounds,
  z = CANONICAL_SHARD_ZOOM,
): string[] {
  return shardCoordsForBounds(bbox, z).map((c) => shardId(c.z, c.x, c.y));
}

export type CanonicalShardProfile =
  | "display"
  | "driving"
  | "driving-nav"
  | "navigation"
  | "full";

export interface CanonicalShardRecipeOptions {
  /** Target canonical `z5` shard (`"z5/x/y"` or `{ x, y }`). */
  shard: string | { x: number; y: number };
  /** Pinned source snapshot / planet digest (64 lowercase hex). */
  snapshot: string;
  /** Preset family bundle (default: `"navigation"`). Overridable per field below. */
  profile?: CanonicalShardProfile;
  /** Optional display name (1–80 chars; defaults to `"Shard z5/<x>/<y>"`).
   *  Note: archive name lives in the outer manifest only and never affects `merkleRoot`. */
  name?: string;
  /** Zoom range (defaults to `5..16`, aligning `z >= 5` cleanly to the `z5` grid). */
  minZoom?: number;
  maxZoom?: number;
  layers?: readonly MapLayer[];
  placeNames?: boolean;
  streetNames?: boolean;
  pois?: boolean;
  profiles?: readonly TransportMode[];
  search?: boolean;
  reverse?: boolean;
  peaks?: boolean;
  featureKinds?: readonly FeatureKind[];
  aiScene?: boolean;
  boundaryMaxAdminLevel?: number;
  ocean?: { sha256: string };
  rasters?: readonly string[];
  /** Routing cell padding at z14. Canonical `z5` shards REQUIRE `1` for cross-shard federation. */
  paddingCells?: number;
  /** Output byte ceiling (defaults to `NO_SIZE_LIMIT`). */
  maxBytes?: number;
}

export interface CanonicalShardSelection extends PackageSelection {
  /** Canonical shard identifier (`"z5/<x>/<y>"`). */
  readonly shard: string;
  /** Exact Web Mercator `[west, south, east, north]` cell bounds. */
  readonly shardBounds: Bounds;
}

export interface CanonicalShardRecipe {
  /** Canonical shard identifier (`"z5/<x>/<y>"`). */
  shard: string;
  coord: Z5ShardCoord;
  /** Exact Web Mercator `[west, south, east, north]` cell bounds. */
  bounds: Bounds;
  /** Deterministic `PackageSelection` ready for `validateSelection` / `planPreparation` / `preparePackage`. */
  selection: CanonicalShardSelection;
  /** Pinned v4 codec & determinism parameters (docs/FORMAT-V4.md §6.2). */
  determinism: {
    formatVersion: 4;
    zstdLevel: number;
    tilePack: { minZoom: number; packSize: 4 };
    paddingCells: 1;
    keyOrder: "utf8-codepoint";
  };
}

function canonicalOrder<T extends string>(
  items: readonly T[],
  reference: readonly T[],
  label: string,
): T[] {
  const seen = new Set<T>();
  for (const item of items) {
    if (!reference.includes(item)) {
      throw new Error(`Unsupported ${label}: ${String(item)}`);
    }
    seen.add(item);
  }
  return reference.filter((item) => seen.has(item));
}

function profileDefaults(profile: CanonicalShardProfile): {
  layers: MapLayer[];
  placeNames: boolean;
  streetNames: boolean;
  pois: boolean;
  profiles: TransportMode[];
  search: boolean;
  reverse: boolean;
  peaks: boolean;
  featureKinds: FeatureKind[];
  aiScene: boolean;
} {
  if (profile === "display") {
    return {
      layers: [...MAP_LAYERS],
      placeNames: true,
      streetNames: true,
      pois: true,
      profiles: [],
      search: false,
      reverse: false,
      peaks: true,
      featureKinds: [],
      aiScene: false,
    };
  }
  if (profile === "driving") {
    return {
      layers: [...MAP_LAYERS],
      placeNames: true,
      streetNames: true,
      pois: true,
      profiles: ["driving"],
      search: false,
      reverse: false,
      peaks: true,
      featureKinds: [],
      aiScene: false,
    };
  }
  if (profile === "driving-nav") {
    return {
      layers: [...MAP_LAYERS],
      placeNames: true,
      streetNames: true,
      pois: true,
      profiles: ["driving"],
      search: true,
      reverse: true,
      peaks: true,
      featureKinds: [],
      aiScene: false,
    };
  }
  if (profile === "full") {
    return {
      layers: [...MAP_LAYERS],
      placeNames: true,
      streetNames: true,
      pois: true,
      profiles: [...TRANSPORT_MODES],
      search: true,
      reverse: true,
      peaks: true,
      featureKinds: [...FEATURE_KINDS],
      aiScene: true,
    };
  }
  // "navigation" (default): full cartography + labels + all 3 routing modes + search/reverse/peaks.
  return {
    layers: [...MAP_LAYERS],
    placeNames: true,
    streetNames: true,
    pois: true,
    profiles: [...TRANSPORT_MODES],
    search: true,
    reverse: true,
    peaks: true,
    featureKinds: [],
    aiScene: false,
  };
}

/**
 * Build a deterministic canonical `z5/<x>/<y>` `PackageSelection` + recipe metadata
 * with fixed `paddingCells: 1` for cross-shard routing federation, canonical array ordering,
 * and pinned v4 codec parameters (docs/FORMAT-V4.md §6.1–6.2).
 */
export function buildCanonicalShardRecipe(
  options: CanonicalShardRecipeOptions,
): CanonicalShardRecipe {
  const coord: Z5ShardCoord =
    typeof options.shard === "string"
      ? parseZ5ShardId(options.shard)
      : (() => {
          assertShardCoord(
            CANONICAL_SHARD_ZOOM,
            options.shard.x,
            options.shard.y,
          );
          return { z: 5 as const, x: options.shard.x, y: options.shard.y };
        })();

  if (typeof options.snapshot !== "string" || !HASH_RE.test(options.snapshot)) {
    throw new Error("Canonical shard recipe requires a 64-hex source snapshot");
  }

  const paddingCells = options.paddingCells ?? CANONICAL_ROUTING_PADDING_CELLS;
  if (paddingCells !== CANONICAL_ROUTING_PADDING_CELLS) {
    throw new Error(
      `Canonical z5 shards require paddingCells=${CANONICAL_ROUTING_PADDING_CELLS} for routing federation (got ${String(paddingCells)})`,
    );
  }

  const minZoom = options.minZoom ?? CANONICAL_SHARD_MIN_ZOOM;
  const maxZoom = options.maxZoom ?? CANONICAL_SHARD_MAX_ZOOM;
  if (
    !Number.isInteger(minZoom) ||
    !Number.isInteger(maxZoom) ||
    minZoom < CANONICAL_SHARD_ZOOM ||
    maxZoom > 18 ||
    minZoom > maxZoom
  ) {
    throw new Error(
      `Canonical z5 shard zoom range must satisfy ${CANONICAL_SHARD_ZOOM} <= minZoom <= maxZoom <= 18`,
    );
  }

  const id = shardId(coord.z, coord.x, coord.y);
  const name = (options.name ?? `Shard ${id}`).trim();
  if (!name || name.length > 80) {
    throw new Error("Shard name must be 1–80 characters");
  }

  const maxBytes = options.maxBytes ?? NO_SIZE_LIMIT;
  if (!validBudget(maxBytes)) {
    throw new Error(
      "Canonical shard maxBytes must be a safe integer >= 1 MiB",
    );
  }

  if (
    options.ocean !== undefined &&
    (!options.ocean || !HASH_RE.test(options.ocean.sha256))
  ) {
    throw new Error("Invalid ocean source fingerprint");
  }

  const defaults = profileDefaults(options.profile ?? "navigation");
  const layers = canonicalOrder(
    options.layers ?? defaults.layers,
    MAP_LAYERS,
    "map layer",
  );
  const profiles = canonicalOrder(
    options.profiles ?? defaults.profiles,
    TRANSPORT_MODES,
    "transport mode",
  );
  const featureKinds = canonicalOrder(
    options.featureKinds ?? defaults.featureKinds,
    FEATURE_KINDS,
    "feature kind",
  );
  const rasters = options.rasters
    ? [...new Set(options.rasters)].sort(compareUtf8)
    : undefined;

  if (
    options.boundaryMaxAdminLevel !== undefined &&
    (!Number.isInteger(options.boundaryMaxAdminLevel) ||
      options.boundaryMaxAdminLevel < 1 ||
      options.boundaryMaxAdminLevel > 12 ||
      !featureKinds.includes("boundaries"))
  ) {
    throw new Error(
      "boundaryMaxAdminLevel must be 1–12 and requires boundaries feature kind",
    );
  }

  const placeNames = options.placeNames ?? defaults.placeNames;
  const streetNames = options.streetNames ?? defaults.streetNames;
  const pois = options.pois ?? defaults.pois;
  const search = options.search ?? defaults.search;
  const reverse = options.reverse ?? defaults.reverse;
  const peaks = options.peaks ?? defaults.peaks;
  const aiScene = options.aiScene ?? defaults.aiScene;

  if (
    !aiScene &&
    !rasters?.length &&
    !layers.length &&
    !profiles.length &&
    !featureKinds.length &&
    !placeNames &&
    !streetNames &&
    !pois &&
    !search &&
    !reverse &&
    !peaks
  ) {
    throw new Error("Canonical shard recipe must select at least one capability");
  }

  const bounds = shardBounds(coord.z, coord.x, coord.y);
  const polygon = shardPolygon(coord.z, coord.x, coord.y);

  const selection: CanonicalShardSelection = {
    shard: id,
    shardBounds: bounds,
    snapshot: options.snapshot,
    name,
    polygon,
    minZoom,
    maxZoom,
    layers,
    placeNames,
    streetNames,
    pois,
    profiles,
    search,
    reverse,
    peaks,
    featureKinds,
    paddingCells: CANONICAL_ROUTING_PADDING_CELLS,
    maxBytes,
    ...(aiScene ? { aiScene: true } : {}),
    ...(options.boundaryMaxAdminLevel !== undefined
      ? { boundaryMaxAdminLevel: options.boundaryMaxAdminLevel }
      : {}),
    ...(options.ocean ? { ocean: { sha256: options.ocean.sha256 } } : {}),
    ...(rasters?.length ? { rasters } : {}),
  };

  return {
    shard: id,
    coord,
    bounds,
    selection,
    determinism: {
      formatVersion: 4,
      zstdLevel: DEFAULT_ZSTD_LEVEL,
      tilePack: { ...CANONICAL_TILE_PACK },
      paddingCells: CANONICAL_ROUTING_PADDING_CELLS,
      keyOrder: "utf8-codepoint",
    },
  };
}

/** Convenience wrapper returning the deterministic `CanonicalShardSelection` (`PackageSelection`) directly. */
export function canonicalZ5Selection(
  options: CanonicalShardRecipeOptions,
): CanonicalShardSelection {
  return buildCanonicalShardRecipe(options).selection;
}
