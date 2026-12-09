import type * as GeoJSON from "geojson";
import { familyCatalog } from "../../format/src/families";
import { project, unproject, type Manifest } from "../../format/src/index";
import {
  bounds as polygonBounds,
  inside,
  intersectsRectangle,
  validatePolygon,
  type Polygon,
} from "../../offline/src/geometry";
import { DISK_RESERVE, MIB } from "../../provisioning/src/capacity";
import type { SourceKind } from "../../provisioning/src/source-cache";
import type { CoverageSource } from "./index";
import {
  densityWeightForBounds,
  estimateChunkBytes,
  isLandCell,
  sphericalAreaKm2,
  type ContributionPreset,
} from "./density-grid";

export type { ContributionPreset };

export type ContributionStrategy =
  | "balanced"
  | "fill-gaps"
  | "mirror-fragile"
  | "upgrade-stale";

export interface ContributionSource extends CoverageSource {
  trust?: "local" | "trusted" | "community";
  sourceSha256?: string;
  sourceDate?: string;
  canMirror?: boolean;
}

export interface LocalPbfInfo {
  id: string;
  kind: SourceKind;
  name: string;
  sha256: string;
  bytes: number;
  bounds?: [number, number, number, number];
  sourceDate?: string;
}

export interface ContributionRequest {
  budgetBytes: number;
  freeDiskBytes?: number;
  strategy: ContributionStrategy;
  preset: ContributionPreset;
  families?: string[];
  scopeBounds?: [number, number, number, number];
  scopePolygon?: [number, number][];
  targetEpoch?: string;
  maxChunkBytes?: number;
}

export type CellStatus = "hole" | "fragile" | "stale" | "resilient";

export interface MirrorAction {
  kind: "mirror";
  sourceId: string;
  name: string;
  root?: string;
  publisher?: string;
  bytes: number;
  currentHosts: number;
  newHosts: number;
  bounds: [number, number, number, number];
  reason: string;
  priority: number;
}

export interface BuildAction {
  kind: "build";
  id: string;
  suggestedName: string;
  polygon: [number, number][];
  bounds: [number, number, number, number];
  z11Bounds: { x0: number; x1: number; y0: number; y1: number };
  paddingCells: number;
  estimatedBytes: number;
  estimatedScratchBytes: number;
  families: string[];
  preset: ContributionPreset;
  targetEpoch?: string;
  matchedPbfId?: string;
  matchedPbfName?: string;
  readyToBuild: boolean;
  blockingNote?: string;
  cellsCovered: number;
  areaKm2: number;
  reason: string;
  priority: number;
}

export interface ContributionPlan {
  version: 1;
  generatedAt: string;
  budgetBytes: number;
  effectiveBudgetBytes: number;
  targetEpoch?: string;
  strategy: ContributionStrategy;
  preset: ContributionPreset;
  summary: {
    allocatedBytes: number;
    mirrorBytes: number;
    estimatedBuildBytes: number;
    mirrorCount: number;
    buildCount: number;
    holeCells: number;
    fragileCells: number;
    staleCells: number;
    resilientCells: number;
    totalLandCells: number;
  };
  heatmap: GeoJSON.FeatureCollection;
  actions: Array<MirrorAction | BuildAction>;
  notes: string[];
}

export interface Z11SnappedBounds {
  bounds: [number, number, number, number];
  polygon: [number, number][];
  z11Bounds: { x0: number; x1: number; y0: number; y1: number };
  paddingCells: number;
  adjacentNeighbors: number;
}

const GIB = 1024 ** 3;
const Z11_N = 1 << 11; // 2048
/** Safe y range at z11 staying strictly inside ±85° Web Mercator polygon bounds. */
const Z11_Y_MIN = 2;
const Z11_Y_MAX = Z11_N - 3;
const SNAP_EPS = 1e-9;

/** Minimum free disk headroom preserved when clamping a volunteer contribution budget. */
export const CONTRIBUTION_DISK_RESERVE = Math.max(DISK_RESERVE, 20 * GIB);
export const DEFAULT_MAX_CHUNK_BYTES = 25 * GIB;

const EUROPE_BOUNDS: [number, number, number, number] = [-25, 34, 45, 72];
const PLANET_BOUNDS: [number, number, number, number] = [-180, -85, 180, 85];

export const CONTRIBUTION_COLORS = {
  hole: "#f05a3e",
  fragile: "#e68a00",
  stale: "#7447e6",
  resilient: "#12a168",
  "proposed-build": "#1d6ef2",
  "proposed-mirror": "#0d9db8",
} as const;

export const PRESET_FAMILIES: Readonly<Record<ContributionPreset, readonly string[]>> = {
  display: [
    "tile:land",
    "tile:water",
    "tile:buildings",
    "tile:roads",
    "tile:railways",
    "tile:peaks",
    "labels",
  ],
  routing: ["routing:driving", "routing:cycling", "routing:walking"],
  navigation: [
    "tile:land",
    "tile:water",
    "tile:buildings",
    "tile:roads",
    "tile:railways",
    "tile:peaks",
    "labels",
    "routing:driving",
    "routing:cycling",
    "routing:walking",
    "search",
  ],
  full: [
    "tile:land",
    "tile:water",
    "tile:buildings",
    "tile:roads",
    "tile:railways",
    "tile:peaks",
    "labels",
    "routing:driving",
    "routing:cycling",
    "routing:walking",
    "search",
    "ai-scene",
    "query",
    "features",
    "boundaries",
    "objects",
  ],
};

type BBox = [number, number, number, number];

function boxPolygon(b: BBox): [number, number][] {
  return [
    [b[0], b[1]],
    [b[2], b[1]],
    [b[2], b[3]],
    [b[0], b[3]],
  ];
}

function closedGeoRing(b: BBox): number[][] {
  return [
    [b[0], b[1]],
    [b[2], b[1]],
    [b[2], b[3]],
    [b[0], b[3]],
    [b[0], b[1]],
  ];
}

function boxesIntersect(a: BBox, b: BBox): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function intersectBoxes(a: BBox, b: BBox): BBox | null {
  const w = Math.max(a[0], b[0]);
  const s = Math.max(a[1], b[1]);
  const e = Math.min(a[2], b[2]);
  const n = Math.min(a[3], b[3]);
  return e > w && n > s ? [w, s, e, n] : null;
}

function boxContains(outer: BBox, inner: BBox, eps = 1e-6): boolean {
  return (
    outer[0] <= inner[0] + eps &&
    outer[1] <= inner[1] + eps &&
    outer[2] >= inner[2] - eps &&
    outer[3] >= inner[3] - eps
  );
}

function z11RangeForBounds(b: BBox): { x0: number; x1: number; y0: number; y1: number } {
  const nw = project(Math.max(-180, Math.min(180, b[0])), Math.max(-85, Math.min(85, b[3])));
  const se = project(Math.max(-180, Math.min(180, b[2])), Math.max(-85, Math.min(85, b[1])));
  const x0 = Math.max(0, Math.min(Z11_N - 1, Math.floor(nw[0] * Z11_N + SNAP_EPS)));
  const x1 = Math.max(x0, Math.min(Z11_N - 1, Math.ceil(se[0] * Z11_N - SNAP_EPS) - 1));
  const y0 = Math.max(Z11_Y_MIN, Math.min(Z11_Y_MAX, Math.floor(nw[1] * Z11_N + SNAP_EPS)));
  const y1 = Math.max(y0, Math.min(Z11_Y_MAX, Math.ceil(se[1] * Z11_N - SNAP_EPS) - 1));
  return { x0, x1, y0, y1 };
}

function boundsFromZ11(z11: { x0: number; x1: number; y0: number; y1: number }): BBox {
  const sw = unproject(z11.x0 / Z11_N, (z11.y1 + 1) / Z11_N);
  const ne = unproject((z11.x1 + 1) / Z11_N, z11.y0 / Z11_N);
  return [sw[0], sw[1], ne[0], ne[1]];
}

/**
 * Largest exact z11 cell range intersecting `target` that stays strictly contained inside
 * `container`, or null if no whole z11 cell fits inside the overlap.
 */
function fitZ11InsideBounds(
  target: BBox,
  container: BBox,
): { x0: number; x1: number; y0: number; y1: number } | null {
  const inter = intersectBoxes(target, container);
  if (!inter) return null;
  let { x0, x1, y0, y1 } = z11RangeForBounds(inter);
  const b = boundsFromZ11({ x0, x1, y0, y1 });
  const eps = 1e-6;
  if (b[0] < container[0] - eps) x0++;
  if (b[2] > container[2] + eps) x1--;
  if (b[1] < container[1] - eps) y1--;
  if (b[3] > container[3] + eps) y0++;
  if (x0 > x1 || y0 > y1) return null;
  return { x0, x1, y0, y1 };
}

/**
 * Snap `[w, s, e, n]` cleanly to exact Web Mercator `z11` MLD macro-cell boundaries (`2048×2048`)
 * so volunteer chunks never split a `z11` routing macro-cell. Calculates `paddingCells` (`2` when
 * adjacent to or overlapping existing routing chunks, `1` otherwise).
 */
export function snapBoundsToZ11(
  bounds: BBox,
  neighborBounds?: BBox[],
): Z11SnappedBounds {
  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    !bounds.every(Number.isFinite) ||
    bounds[0] < -180 ||
    bounds[2] > 180 ||
    bounds[1] < -90 ||
    bounds[3] > 90 ||
    bounds[0] >= bounds[2] ||
    bounds[1] >= bounds[3]
  ) {
    throw new Error("Invalid bounds for z11 snapping.");
  }
  const z11Bounds = z11RangeForBounds(bounds);
  const snapped = boundsFromZ11(z11Bounds);
  let adjacentNeighbors = 0;
  if (neighborBounds?.length) {
    for (const nb of neighborBounds) {
      if (
        !Array.isArray(nb) ||
        nb.length !== 4 ||
        !nb.every(Number.isFinite) ||
        !(nb[2] > nb[0]) ||
        !(nb[3] > nb[1])
      ) {
        continue;
      }
      const nz = z11RangeForBounds(nb);
      // Adjacent (touching seam, within 1 z11 cell, or overlapping) triggers 2-cell seam guard padding.
      if (
        nz.x0 <= z11Bounds.x1 + 1 &&
        nz.x1 >= z11Bounds.x0 - 1 &&
        nz.y0 <= z11Bounds.y1 + 1 &&
        nz.y1 >= z11Bounds.y0 - 1
      ) {
        adjacentNeighbors++;
      }
    }
  }
  return {
    bounds: snapped,
    polygon: boxPolygon(snapped),
    z11Bounds,
    paddingCells: adjacentNeighbors > 0 ? 2 : 1,
    adjacentNeighbors,
  };
}

function sourceEpoch(source: ContributionSource): string | undefined {
  return (
    source.sourceSha256 ||
    source.manifest.transport?.federation?.sourceRevision ||
    source.manifest.source?.sha256 ||
    undefined
  );
}

function sourceDate(source: ContributionSource): string {
  return (
    source.sourceDate ??
    source.manifest.source?.extraction?.sourceDate ??
    ""
  );
}

function hostKeyOf(source: ContributionSource): string {
  if (source.publisher) return source.publisher;
  return source.location === "local" ? "local" : "remote:unknown";
}

function offerDedupKey(source: ContributionSource): string {
  const host = hostKeyOf(source);
  const artifact = source.root || source.id;
  return `${host}::${artifact}`;
}

function manifestFamilySet(m: Manifest): Set<string> {
  const set = new Set<string>(familyCatalog(m).map((f) => f.id));
  if (
    m.semantics?.addresses === "osm-explicit" &&
    m.capabilities.includes("location-search")
  ) {
    set.add("addresses");
  }
  if (set.has("features")) {
    for (const kind of m.featureKinds ?? []) {
      if (kind !== "objects" && kind !== "boundaries") {
        set.add(`features:${kind}`);
      }
    }
  }
  if (set.has("query") || m.capabilities.includes("peak-query")) {
    set.add("query");
    set.add("peaks");
  }
  if (m.capabilities.includes("reverse-street")) {
    set.add("reverse");
    set.add("search");
  }
  if (set.has("boundaries")) {
    set.add("boundary-display");
  }
  return set;
}

function hasRoutingCapability(families: readonly string[]): boolean {
  return families.some((f) => f.startsWith("routing:"));
}

function pointCoveredBySource(
  lon: number,
  lat: number,
  source: ContributionSource,
): boolean {
  const b = source.manifest.bounds;
  if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) return false;
  if (source.manifest.selection?.polygon) {
    return inside([lon, lat], source.manifest.selection.polygon);
  }
  return true;
}

interface AnalyzedSource {
  source: ContributionSource;
  hostKey: string;
  epoch?: string;
  families: Set<string>;
  hasRouting: boolean;
  bounds: BBox;
}

function deduplicateSources(sources: ContributionSource[]): AnalyzedSource[] {
  const seen = new Map<string, ContributionSource>();
  for (const s of sources) {
    const key = offerDedupKey(s);
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, s);
      continue;
    }
    // Prefer verified over unverified, local over remote, trusted over community.
    const score = (x: ContributionSource) =>
      (x.verified ? 8 : 0) +
      (x.location === "local" ? 4 : 0) +
      (x.trust === "local" ? 3 : x.trust === "trusted" ? 2 : 1);
    if (score(s) > score(prev)) {
      seen.set(key, s);
    }
  }
  const out: AnalyzedSource[] = [];
  for (const source of seen.values()) {
    const families = manifestFamilySet(source.manifest);
    out.push({
      source,
      hostKey: hostKeyOf(source),
      epoch: sourceEpoch(source),
      families,
      hasRouting:
        !!source.manifest.transport &&
        Object.keys(source.manifest.transport.profiles).length > 0,
      bounds: source.manifest.bounds,
    });
  }
  return out;
}

function resolveTargetEpoch(
  request: ContributionRequest,
  verified: AnalyzedSource[],
  localPbfs: LocalPbfInfo[],
): string | undefined {
  if (request.targetEpoch) return request.targetEpoch;
  if (localPbfs.length > 0) {
    const rank = (k: LocalPbfInfo["kind"]) =>
      k === "planet" ? 3 : k === "europe" ? 2 : 1;
    const sorted = [...localPbfs].sort((a, b) => {
      const dateCmp = (b.sourceDate ?? "").localeCompare(a.sourceDate ?? "");
      if (dateCmp !== 0) return dateCmp;
      const kindCmp = rank(b.kind) - rank(a.kind);
      if (kindCmp !== 0) return kindCmp;
      return a.sha256.localeCompare(b.sha256);
    });
    return sorted[0]!.sha256;
  }
  // Pick the most widely hosted epoch across verified sources, breaking ties by newest sourceDate.
  const epochHosts = new Map<string, { hosts: Set<string>; latestDate: string }>();
  for (const item of verified) {
    if (!item.epoch) continue;
    let entry = epochHosts.get(item.epoch);
    if (!entry) {
      entry = { hosts: new Set(), latestDate: "" };
      epochHosts.set(item.epoch, entry);
    }
    entry.hosts.add(item.hostKey);
    const d = sourceDate(item.source);
    if (d > entry.latestDate) entry.latestDate = d;
  }
  let bestEpoch: string | undefined;
  let bestCount = -1;
  let bestDate = "";
  for (const [epoch, info] of epochHosts) {
    if (
      info.hosts.size > bestCount ||
      (info.hosts.size === bestCount && info.latestDate > bestDate) ||
      (info.hosts.size === bestCount &&
        info.latestDate === bestDate &&
        (!bestEpoch || epoch < bestEpoch))
    ) {
      bestEpoch = epoch;
      bestCount = info.hosts.size;
      bestDate = info.latestDate;
    }
  }
  return bestEpoch;
}

function pbfBounds(pbf: LocalPbfInfo): BBox | undefined {
  if (pbf.bounds) return pbf.bounds;
  switch (pbf.kind) {
    case "planet":
      return PLANET_BOUNDS;
    case "europe":
      return EUROPE_BOUNDS;
    case "north-america":
      return [-170, 5, -50, 84];
    case "central-america":
      return [-95, 5, -58, 28];
    case "south-america":
      return [-85, -58, -32, 15];
    case "africa":
      return [-26, -38, 55, 38];
    case "asia":
      return [25, -12, 180, 82];
    case "australia-oceania":
      return [110, -52, 180, 25];
    case "dach":
      return [5.5, 45.5, 17.5, 55.2];
    default:
      return undefined;
  }
}

function matchLocalPbf(
  chunkBounds: BBox,
  localPbfs: LocalPbfInfo[],
  targetEpoch: string | undefined,
  pinnedEpoch: boolean,
): { pbf?: LocalPbfInfo; blockingNote?: string } {
  if (!localPbfs.length) {
    const inEurope = boxContains(EUROPE_BOUNDS, chunkBounds);
    return {
      blockingNote: inEurope
        ? "No local OSM PBF available. Download OSM Europe PBF (Geofabrik) or OSM Planet PBF to unlock building this chunk."
        : "No local OSM PBF available. Download OSM Planet PBF (or a covering regional PBF) to unlock building this chunk.",
    };
  }
  const specificity = (k: LocalPbfInfo["kind"]) =>
    k === "regional" || k === "dach" ? 3 : k === "planet" ? 1 : 2;
  const covering = localPbfs
    .filter((p) => {
      const pb = pbfBounds(p);
      return pb ? boxContains(pb, chunkBounds) : false;
    })
    .sort((a, b) => {
      const aMatch = targetEpoch && a.sha256 === targetEpoch ? 1 : 0;
      const bMatch = targetEpoch && b.sha256 === targetEpoch ? 1 : 0;
      if (bMatch !== aMatch) return bMatch - aMatch;
      const specCmp = specificity(b.kind) - specificity(a.kind);
      if (specCmp !== 0) return specCmp;
      return a.bytes - b.bytes;
    });

  if (!covering.length) {
    const available = localPbfs.map((p) => p.name).join(", ");
    const inEurope = boxContains(EUROPE_BOUNDS, chunkBounds);
    return {
      blockingNote: inEurope
        ? `Local PBF (${available}) does not cover this area. Download OSM Europe PBF or OSM Planet PBF to build.`
        : `Local PBF (${available}) does not cover this area. Download OSM Planet PBF (or a matching regional PBF) to build.`,
    };
  }

  const best = covering[0]!;
  if (pinnedEpoch && targetEpoch && best.sha256 !== targetEpoch) {
    return {
      blockingNote: `Local PBF "${best.name}" does not match requested target epoch ${targetEpoch.slice(0, 12)}. Download the matching OSM PBF revision to stitch cleanly.`,
    };
  }
  return { pbf: best };
}

function regionLabelForBounds(b: BBox): string {
  const lon = (b[0] + b[2]) / 2;
  const lat = (b[1] + b[3]) / 2;
  let region = "Regional";
  if (lon >= 5 && lon <= 17.5 && lat >= 45.5 && lat <= 55.2) region = "Central Europe";
  else if (lon >= -12 && lon < 5 && lat >= 36 && lat <= 60) region = "Western Europe";
  else if (lon > 17.5 && lon <= 40 && lat >= 42 && lat <= 62) region = "Eastern Europe";
  else if (lon >= -10 && lon <= 35 && lat >= 55 && lat <= 72) region = "Northern Europe";
  else if (lon >= -10 && lon <= 30 && lat >= 34 && lat < 45.5) region = "Southern Europe";
  else if (lon >= -130 && lon <= -55 && lat >= 24 && lat <= 60) region = "North America";
  else if (lon >= -85 && lon <= -34 && lat >= -56 && lat < 14) region = "South America";
  else if (lon >= 100 && lon <= 150 && lat >= 18 && lat <= 50) region = "East Asia";
  else if (lon >= 65 && lon < 100 && lat >= 5 && lat <= 38) region = "South Asia";
  else if (lon >= 92 && lon <= 145 && lat >= -12 && lat < 18) region = "Southeast Asia";
  else if (lon >= 110 && lon <= 180 && lat >= -48 && lat <= -10) region = "Oceania";
  else if (lon >= -20 && lon <= 52 && lat >= -36 && lat < 34) region = "Africa";
  else if (lon > 34 && lon <= 65 && lat >= 12 && lat <= 42) region = "Middle East";
  const fmtLon = (v: number) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? "E" : "W"}`;
  const fmtLat = (v: number) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? "N" : "S"}`;
  return `${region} (${fmtLon(b[0])}–${fmtLon(b[2])}, ${fmtLat(b[1])}–${fmtLat(b[3])})`;
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

interface GridCell {
  x: number;
  y: number;
  bounds: BBox;
  status: CellStatus;
  hosts: number;
  density: number;
  estimatedBytes: number;
  adjacentToCoverage: boolean;
}

const SAMPLE_OFFSETS = [0.125, 0.375, 0.625, 0.875] as const;

/** Count distinct hosts covering >= 50% of a box's 4x4 sample points. */
function analyzeBoxCoverage(
  box: BBox,
  overlapping: AnalyzedSource[],
  requestedFamilies: readonly string[],
  targetEpoch: string | undefined,
): { currentHosts: Set<string>; anyHosts: Set<string> } {
  const [w, s, e, n] = box;
  const dw = e - w;
  const dh = n - s;
  const currentPointsPerHost = new Map<string, number>();
  const anyPointsPerHost = new Map<string, number>();

  for (let iy = 0; iy < 4; iy++) {
    const lat = s + dh * SAMPLE_OFFSETS[iy]!;
    for (let ix = 0; ix < 4; ix++) {
      const lon = w + dw * SAMPLE_OFFSETS[ix]!;
      const anyHere = new Set<string>();
      const currentFamiliesByHost = new Map<string, Set<string>>();

      for (let i = 0; i < overlapping.length; i++) {
        const item = overlapping[i]!;
        if (!pointCoveredBySource(lon, lat, item.source)) continue;
        anyHere.add(item.hostKey);
        if (!targetEpoch || item.epoch === targetEpoch) {
          let fset = currentFamiliesByHost.get(item.hostKey);
          if (!fset) {
            fset = new Set<string>();
            currentFamiliesByHost.set(item.hostKey, fset);
          }
          for (const f of item.families) fset.add(f);
        }
      }

      for (const h of anyHere) {
        anyPointsPerHost.set(h, (anyPointsPerHost.get(h) ?? 0) + 1);
      }
      for (const [h, fset] of currentFamiliesByHost) {
        let complete = true;
        for (let k = 0; k < requestedFamilies.length; k++) {
          if (!fset.has(requestedFamilies[k]!)) {
            complete = false;
            break;
          }
        }
        if (complete) {
          currentPointsPerHost.set(h, (currentPointsPerHost.get(h) ?? 0) + 1);
        }
      }
    }
  }

  const currentHosts = new Set<string>();
  const anyHosts = new Set<string>();
  for (const [h, count] of currentPointsPerHost) {
    if (count >= 8) currentHosts.add(h);
  }
  for (const [h, count] of anyPointsPerHost) {
    if (count >= 8) anyHosts.add(h);
  }
  return { currentHosts, anyHosts };
}

/** True when at least part of the source's footprint has < 2 capable target-epoch hosts. */
function hasFragileFootprint(
  item: AnalyzedSource,
  overlapping: AnalyzedSource[],
  requestedFamilies: readonly string[],
  targetEpoch: string | undefined,
): boolean {
  const [w, s, e, n] = item.bounds;
  const dw = e - w;
  const dh = n - s;
  let checked = 0;
  for (let iy = 0; iy < 4; iy++) {
    const lat = s + dh * SAMPLE_OFFSETS[iy]!;
    for (let ix = 0; ix < 4; ix++) {
      const lon = w + dw * SAMPLE_OFFSETS[ix]!;
      if (!pointCoveredBySource(lon, lat, item.source)) continue;
      checked++;
      const familiesByHost = new Map<string, Set<string>>();
      for (let i = 0; i < overlapping.length; i++) {
        const other = overlapping[i]!;
        if (targetEpoch && other.epoch !== targetEpoch) continue;
        if (!pointCoveredBySource(lon, lat, other.source)) continue;
        let fset = familiesByHost.get(other.hostKey);
        if (!fset) {
          fset = new Set<string>();
          familiesByHost.set(other.hostKey, fset);
        }
        for (const f of other.families) fset.add(f);
      }
      let capableHosts = 0;
      for (const fset of familiesByHost.values()) {
        let complete = true;
        for (let k = 0; k < requestedFamilies.length; k++) {
          if (!fset.has(requestedFamilies[k]!)) {
            complete = false;
            break;
          }
        }
        if (complete) capableHosts++;
      }
      if (capableHosts < 2) return true;
    }
  }
  return checked === 0;
}

function subdivideZ11ToFit(
  initial: { x0: number; x1: number; y0: number; y1: number },
  limitBytes: number,
  capSpec: ContributionPreset | string[],
): Array<{ x0: number; x1: number; y0: number; y1: number }> {
  const queue = [initial];
  const results: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  let guard = 0;
  while (queue.length > 0 && guard < 128) {
    guard++;
    const cur = queue.shift()!;
    const b = boundsFromZ11(cur);
    if (!isLandCell(b)) continue;
    const est = estimateChunkBytes(b, capSpec);
    if (est <= 0) continue;
    const w = cur.x1 - cur.x0 + 1;
    const h = cur.y1 - cur.y0 + 1;
    if (est <= limitBytes || (w <= 2 && h <= 2)) {
      if (est <= limitBytes) results.push(cur);
      continue;
    }
    if (w >= h && w > 1) {
      const mid = cur.x0 + Math.floor((w - 1) / 2);
      queue.push({ x0: cur.x0, x1: mid, y0: cur.y0, y1: cur.y1 });
      queue.push({ x0: mid + 1, x1: cur.x1, y0: cur.y0, y1: cur.y1 });
    } else if (h > 1) {
      const mid = cur.y0 + Math.floor((h - 1) / 2);
      queue.push({ x0: cur.x0, x1: cur.x1, y0: cur.y0, y1: mid });
      queue.push({ x0: cur.x0, x1: cur.x1, y0: mid + 1, y1: cur.y1 });
    }
  }
  return results;
}

/**
 * Deterministic volunteer coverage, redundancy & storage-budget planner.
 * Analyzes land cells on a bounded Web Mercator grid (`z6`, or `z7` for <= 12°×12° scopes),
 * classifies `hole` / `fragile` / `stale` / `resilient` status, and packs prioritized Mirror
 * and `z11`-snapped Build actions safely within disk budget & headroom.
 */
export function planContribution(
  request: ContributionRequest,
  sources: ContributionSource[],
  localPbfs: LocalPbfInfo[] = [],
): ContributionPlan {
  if (!Number.isFinite(request.budgetBytes) || request.budgetBytes < 0) {
    throw new Error("Contribution budget must be a non-negative finite byte count.");
  }
  if (
    request.freeDiskBytes !== undefined &&
    (!Number.isFinite(request.freeDiskBytes) || request.freeDiskBytes < 0)
  ) {
    throw new Error("Free disk space must be a non-negative finite byte count.");
  }
  const maxChunkBytes = request.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
  if (!Number.isFinite(maxChunkBytes) || maxChunkBytes <= 0) {
    throw new Error("maxChunkBytes must be a positive finite byte count.");
  }

  let scopePolygon: Polygon | undefined;
  let scopeBounds: BBox = [-180, -85, 180, 85];
  if (request.scopePolygon) {
    validatePolygon(request.scopePolygon);
    if (request.scopePolygon.some((p) => Math.abs(p[1]) > 85)) {
      throw new Error("Scope polygon latitude must stay between 85°S and 85°N.");
    }
    scopePolygon = request.scopePolygon;
    scopeBounds = polygonBounds(scopePolygon);
  }
  if (request.scopeBounds) {
    const sb = request.scopeBounds;
    if (
      !Array.isArray(sb) ||
      sb.length !== 4 ||
      !sb.every(Number.isFinite) ||
      sb[0] < -180 ||
      sb[2] > 180 ||
      sb[1] < -90 ||
      sb[3] > 90 ||
      sb[0] >= sb[2] ||
      sb[1] >= sb[3]
    ) {
      throw new Error("Invalid scopeBounds.");
    }
    const clamped: BBox = [
      sb[0],
      Math.max(-85, sb[1]),
      sb[2],
      Math.min(85, sb[3]),
    ];
    if (!(clamped[3] > clamped[1])) {
      throw new Error("scopeBounds must span latitudes within 85°S–85°N.");
    }
    if (scopePolygon) {
      const merged = intersectBoxes(scopeBounds, clamped);
      if (!merged) throw new Error("scopePolygon and scopeBounds do not intersect.");
      scopeBounds = merged;
    } else {
      scopeBounds = clamped;
    }
  }

  const notes: string[] = [];
  let effectiveBudgetBytes = Math.floor(request.budgetBytes);
  if (request.freeDiskBytes !== undefined) {
    const safeCap = Math.max(0, Math.floor(request.freeDiskBytes - CONTRIBUTION_DISK_RESERVE));
    if (safeCap < effectiveBudgetBytes) {
      notes.push(
        `Budget clamped from ${formatGiB(effectiveBudgetBytes)} to ${formatGiB(safeCap)} to preserve ${formatGiB(CONTRIBUTION_DISK_RESERVE)} disk headroom (${formatGiB(request.freeDiskBytes)} free).`,
      );
      effectiveBudgetBytes = safeCap;
    }
  }

  const requestedFamilies = request.families?.length
    ? [...new Set(request.families)]
    : [...PRESET_FAMILIES[request.preset]];
  const capSpec: ContributionPreset | string[] = request.families?.length
    ? requestedFamilies
    : request.preset;

  const deduped = deduplicateSources(sources);
  const verified = deduped.filter((s) => s.source.verified);
  const targetEpoch = resolveTargetEpoch(request, verified, localPbfs);

  // Choose grid zoom: z7 for regional scopes <= 12°×12°, z6 otherwise (strictly bounded cell count).
  const lonSpan = scopeBounds[2] - scopeBounds[0];
  const latSpan = scopeBounds[3] - scopeBounds[1];
  const gridZoom = lonSpan <= 12 && latSpan <= 12 ? 7 : 6;
  const gridN = 1 << gridZoom;

  const nw = project(scopeBounds[0], scopeBounds[3]);
  const se = project(scopeBounds[2], scopeBounds[1]);
  const gx0 = Math.max(0, Math.min(gridN - 1, Math.floor(nw[0] * gridN + SNAP_EPS)));
  const gx1 = Math.max(gx0, Math.min(gridN - 1, Math.ceil(se[0] * gridN - SNAP_EPS) - 1));
  const gy0 = Math.max(0, Math.min(gridN - 1, Math.floor(nw[1] * gridN + SNAP_EPS)));
  const gy1 = Math.max(gy0, Math.min(gridN - 1, Math.ceil(se[1] * gridN - SNAP_EPS) - 1));

  // Filter verified sources to those intersecting the scope once.
  const scopeSources = verified.filter((s) => boxesIntersect(s.bounds, scopeBounds));

  const cells = new Map<string, GridCell>();
  const cellKey = (x: number, y: number) => `${x},${y}`;
  let holeCells = 0;
  let fragileCells = 0;
  let staleCells = 0;
  let resilientCells = 0;

  for (let y = gy0; y <= gy1; y++) {
    const north = unproject(0, y / gridN)[1];
    const south = unproject(0, (y + 1) / gridN)[1];
    for (let x = gx0; x <= gx1; x++) {
      const west = (x / gridN) * 360 - 180;
      const east = ((x + 1) / gridN) * 360 - 180;
      const rawBounds: BBox = [west, south, east, north];
      const clipped = intersectBoxes(rawBounds, scopeBounds);
      if (!clipped) continue;
      if (scopePolygon && !intersectsRectangle(scopePolygon, clipped)) continue;
      if (!isLandCell(clipped)) continue;

      const overlapping = scopeSources.filter((s) => boxesIntersect(s.bounds, clipped));
      const { currentHosts, anyHosts } = analyzeBoxCoverage(
        clipped,
        overlapping,
        requestedFamilies,
        targetEpoch,
      );

      let status: CellStatus;
      let hosts: number;
      if (currentHosts.size >= 2) {
        status = "resilient";
        hosts = currentHosts.size;
        resilientCells++;
      } else if (currentHosts.size === 1) {
        status = "fragile";
        hosts = 1;
        fragileCells++;
      } else if (anyHosts.size >= 1) {
        status = "stale";
        hosts = anyHosts.size;
        staleCells++;
      } else {
        status = "hole";
        hosts = 0;
        holeCells++;
      }

      const density = densityWeightForBounds(clipped);
      const estimatedBytes = estimateChunkBytes(clipped, capSpec);
      cells.set(cellKey(x, y), {
        x,
        y,
        bounds: clipped,
        status,
        hosts,
        density,
        estimatedBytes,
        adjacentToCoverage: false,
      });
    }
  }

  // Mark cells adjacent to existing coverage so builds expand contiguous territories first.
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;
  for (const cell of cells.values()) {
    for (const [dx, dy] of dirs) {
      const nb = cells.get(cellKey(cell.x + dx, cell.y + dy));
      if (nb && nb.status !== "hole") {
        cell.adjacentToCoverage = true;
        break;
      }
    }
  }

  const totalLandCells = cells.size;
  if (totalLandCells === 0) {
    notes.push("No land cells found in the requested scope; oceans and polar zones are excluded.");
  }

  // Track which roots/snapshots are already hosted locally.
  const localRoots = new Set<string>();
  const localSnapshots = new Set<string>();
  for (const item of verified) {
    if (item.source.location === "local") {
      if (item.source.root) localRoots.add(item.source.root);
      if (item.source.manifest.snapshot) localSnapshots.add(item.source.manifest.snapshot);
    }
  }

  // Count distinct hosts per artifact (root or snapshot).
  const artifactHosts = new Map<string, Set<string>>();
  for (const item of verified) {
    const key = item.source.root || item.source.manifest.snapshot || item.source.id;
    let set = artifactHosts.get(key);
    if (!set) {
      set = new Set<string>();
      artifactHosts.set(key, set);
    }
    set.add(item.hostKey);
  }

  const pinnedEpoch = !!request.targetEpoch;
  const usableScopePbfs = localPbfs.filter((p) => {
    if (pinnedEpoch && targetEpoch && p.sha256 !== targetEpoch) return false;
    const pb = pbfBounds(p);
    if (!pb || !boxesIntersect(pb, scopeBounds)) return false;
    const fitted = fitZ11InsideBounds(scopeBounds, pb);
    return !!fitted && isLandCell(boundsFromZ11(fitted));
  });
  const hasLocalPbfsInScope = usableScopePbfs.length > 0;
  const allowMirrors =
    request.strategy === "balanced" || request.strategy === "mirror-fragile";
  const allowBuilds = request.strategy !== "mirror-fragile";

  const mirrorBudget = !allowMirrors
    ? 0
    : request.strategy === "mirror-fragile" || !hasLocalPbfsInScope
      ? effectiveBudgetBytes
      : Math.floor(effectiveBudgetBytes * 0.35);

  // 1. Score & pack Mirror actions (verified remote 1-host chunks not hosted locally).
  const mirrorActions: MirrorAction[] = [];
  let mirrorBytes = 0;

  if (allowMirrors && mirrorBudget > 0 && totalLandCells > 0) {
    const seenArtifacts = new Set<string>();
    const candidates: Array<{
      item: AnalyzedSource;
      priority: number;
      currentHosts: number;
      reason: string;
    }> = [];

    for (const item of scopeSources) {
      const s = item.source;
      if (s.location !== "remote" || !s.verified || s.canMirror === false || s.bytes <= 0) {
        continue;
      }
      if (s.root && localRoots.has(s.root)) continue;
      if (s.manifest.snapshot && localSnapshots.has(s.manifest.snapshot)) continue;
      if (scopePolygon && !intersectsRectangle(scopePolygon, item.bounds)) continue;
      if (!isLandCell(item.bounds)) continue;

      const artifactKey = s.root || s.manifest.snapshot || s.id;
      if (seenArtifacts.has(artifactKey)) continue;
      seenArtifacts.add(artifactKey);

      const hostCount = artifactHosts.get(artifactKey)?.size ?? 1;
      if (hostCount !== 1) continue;

      // Skip outdated-epoch chunks when a canonical targetEpoch is active.
      if (targetEpoch && item.epoch && item.epoch !== targetEpoch) continue;

      // Skip if the chunk's entire footprint is already covered by 2+ independent target-epoch hosts.
      const footprintOverlap = scopeSources.filter((other) =>
        boxesIntersect(other.bounds, item.bounds),
      );
      if (
        !hasFragileFootprint(
          item,
          footprintOverlap,
          requestedFamilies,
          targetEpoch,
        )
      ) {
        continue;
      }

      const matchedCaps = requestedFamilies.filter((f) => item.families.has(f)).length;
      const capRatio = requestedFamilies.length > 0 ? matchedCaps / requestedFamilies.length : 1;
      const nearExisting = scopeSources.some(
        (other) =>
          other !== item &&
          other.hostKey !== item.hostKey &&
          boxesIntersect(
            [
              item.bounds[0] - 2,
              item.bounds[1] - 2,
              item.bounds[2] + 2,
              item.bounds[3] + 2,
            ],
            other.bounds,
          ),
      );
      const trustBonus = s.trust === "trusted" ? 10 : s.trust === "community" ? 5 : 8;
      const densityBonus = Math.round(densityWeightForBounds(item.bounds) * 10);
      const priority = Math.round(
        40 +
          capRatio * 25 +
          (nearExisting ? 15 : 0) +
          trustBonus +
          densityBonus,
      );

      const capDesc =
        capRatio >= 1
          ? "full requested capabilities"
          : `${matchedCaps}/${requestedFamilies.length} requested capabilities`;
      candidates.push({
        item,
        priority,
        currentHosts: 1,
        reason: `Single-host fragile archive (${formatGiB(s.bytes)}, ${capDesc}); mirroring raises redundancy 1 → 2 hosts immediately.`,
      });
    }

    candidates.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.item.source.bytes !== b.item.source.bytes) {
        return a.item.source.bytes - b.item.source.bytes;
      }
      return a.item.source.id.localeCompare(b.item.source.id);
    });

    for (const c of candidates) {
      const s = c.item.source;
      if (mirrorBytes + s.bytes > mirrorBudget) continue;
      mirrorBytes += s.bytes;
      mirrorActions.push({
        kind: "mirror",
        sourceId: s.id,
        name: s.manifest.name,
        root: s.root,
        publisher: s.publisher,
        bytes: s.bytes,
        currentHosts: c.currentHosts,
        newHosts: c.currentHosts + 1,
        bounds: [...c.item.bounds],
        reason: c.reason,
        priority: c.priority,
      });
    }
  }

  // 2. Cluster & pack z11-snapped Build actions.
  const buildActions: BuildAction[] = [];
  const buildTargetStatus = new Map<string, CellStatus>();
  let readyBuildBytes = 0;

  if (allowBuilds && totalLandCells > 0 && effectiveBudgetBytes > 0) {
    const routingNeighborBounds: BBox[] = verified
      .filter((v) => v.hasRouting)
      .map((v) => v.bounds);
    const planHasRouting = hasRoutingCapability(requestedFamilies);

    const statusOrder: CellStatus[] =
      request.strategy === "upgrade-stale"
        ? ["stale"]
        : request.strategy === "fill-gaps"
          ? ["hole"]
          : ["hole", "stale"];

    // When no local PBF covers this scope, mirrors may consume up to 100% of effectiveBudgetBytes;
    // still emit up to 3 top blocked Build actions (each within effectiveBudgetBytes & maxChunkBytes)
    // explaining which PBF unlocks building without consuming ready build budget.
    const maxBlockedPreviews = 3;
    let blockedCount = 0;
    let remainingBuildBudget = hasLocalPbfsInScope
      ? Math.max(0, effectiveBudgetBytes - mirrorBytes)
      : effectiveBudgetBytes;

    if (!hasLocalPbfsInScope && effectiveBudgetBytes > 0) {
      notes.push(
        localPbfs.length === 0
          ? "No local verified OSM PBF found: allocated up to 100% of budget to fragile mirrors and listed top blocked build gaps with PBF requirements."
          : "No local OSM PBF covers this scope/epoch: allocated up to 100% of budget to fragile mirrors and listed top blocked build gaps with PBF requirements.",
      );
    }

    const cellCoversUsablePbf = (cellBounds: BBox): boolean =>
      usableScopePbfs.some((p) => {
        const pb = pbfBounds(p);
        if (!pb) return false;
        const fitted = fitZ11InsideBounds(cellBounds, pb);
        return !!fitted && isLandCell(boundsFromZ11(fitted));
      });

    const pbfCoveredKeys = new Set<string>();
    for (const [k, cell] of cells) {
      if (cellCoversUsablePbf(cell.bounds)) pbfCoveredKeys.add(k);
    }

    const fitRectForUsablePbf = (rect: BBox): { z11: { x0: number; x1: number; y0: number; y1: number }; bounds: BBox } => {
      const snapped = snapBoundsToZ11(rect, routingNeighborBounds);
      // If any usable PBF already contains the full snapped rectangle, preserve full z11 bounds.
      if (
        usableScopePbfs.some((p) => {
          const pb = pbfBounds(p);
          return !!pb && boxContains(pb, snapped.bounds);
        })
      ) {
        return { z11: snapped.z11Bounds, bounds: snapped.bounds };
      }
      // Otherwise clip cleanly inward to the largest overlapping usable regional PBF.
      let best: { z11: { x0: number; x1: number; y0: number; y1: number }; bounds: BBox; area: number } | undefined;
      for (const p of usableScopePbfs) {
        const pb = pbfBounds(p);
        if (!pb) continue;
        const fitted = fitZ11InsideBounds(rect, pb);
        if (!fitted) continue;
        const fb = boundsFromZ11(fitted);
        if (!isLandCell(fb)) continue;
        const area = sphericalAreaKm2(fb);
        if (!best || area > best.area) {
          best = { z11: fitted, bounds: fb, area };
        }
      }
      return best
        ? { z11: best.z11, bounds: best.bounds }
        : { z11: snapped.z11Bounds, bounds: snapped.bounds };
    };

    const usedCells = new Set<string>();
    const emittedZ11Keys = new Set<string>();

    for (const targetStatus of statusOrder) {
      if (remainingBuildBudget < 64 * MIB) break;
      if (!hasLocalPbfsInScope && blockedCount >= maxBlockedPreviews) break;

      const candidateCells = [...cells.values()]
        .filter((c) => c.status === targetStatus && !usedCells.has(cellKey(c.x, c.y)))
        .sort((a, b) => {
          const aPbf = pbfCoveredKeys.has(cellKey(a.x, a.y)) ? 1 : 0;
          const bPbf = pbfCoveredKeys.has(cellKey(b.x, b.y)) ? 1 : 0;
          if (bPbf !== aPbf) return bPbf - aPbf;
          const score = (c: GridCell) =>
            (c.adjacentToCoverage ? 25 : 0) + c.density * 20;
          const diff = score(b) - score(a);
          if (Math.abs(diff) > 1e-6) return diff;
          if (a.y !== b.y) return a.y - b.y;
          return a.x - b.x;
        });

      for (const seed of candidateCells) {
        if (remainingBuildBudget < 64 * MIB) break;
        const sk = cellKey(seed.x, seed.y);
        if (usedCells.has(sk)) continue;
        const seedPbfCovered = pbfCoveredKeys.has(sk);
        // Once all PBF-covered cells are handled, cap blocked gap previews and skip them if ready builds filled the budget.
        if (!seedPbfCovered && blockedCount >= maxBlockedPreviews) continue;

        const chunkLimit = Math.min(maxChunkBytes, remainingBuildBudget);
        if (chunkLimit < 64 * MIB) break;

        // Grow a contiguous rectangle of unassigned cells of the same targetStatus and PBF readiness.
        let rx0 = seed.x;
        let rx1 = seed.x;
        let ry0 = seed.y;
        let ry1 = seed.y;

        const rectBounds = (x0: number, x1: number, y0: number, y1: number): BBox => {
          let w = Infinity;
          let s = Infinity;
          let e = -Infinity;
          let n = -Infinity;
          for (let yy = y0; yy <= y1; yy++) {
            for (let xx = x0; xx <= x1; xx++) {
              const cell = cells.get(cellKey(xx, yy))!;
              if (cell.bounds[0] < w) w = cell.bounds[0];
              if (cell.bounds[1] < s) s = cell.bounds[1];
              if (cell.bounds[2] > e) e = cell.bounds[2];
              if (cell.bounds[3] > n) n = cell.bounds[3];
            }
          }
          return [w, s, e, n];
        };

        const canUseRect = (x0: number, x1: number, y0: number, y1: number): boolean => {
          for (let yy = y0; yy <= y1; yy++) {
            for (let xx = x0; xx <= x1; xx++) {
              const k = cellKey(xx, yy);
              if (usedCells.has(k)) return false;
              const cell = cells.get(k);
              if (!cell || cell.status !== targetStatus) return false;
              if (pbfCoveredKeys.has(k) !== seedPbfCovered) return false;
            }
          }
          return true;
        };

        const estimateRect = (x0: number, x1: number, y0: number, y1: number): number => {
          const rb = rectBounds(x0, x1, y0, y1);
          const fitted = seedPbfCovered ? fitRectForUsablePbf(rb).bounds : rb;
          return estimateChunkBytes(fitted, capSpec);
        };

        while (true) {
          const curEst = estimateRect(rx0, rx1, ry0, ry1);
          if (curEst >= chunkLimit) break;

          const expansions: Array<{
            x0: number;
            x1: number;
            y0: number;
            y1: number;
            aspect: number;
            est: number;
          }> = [];
          const tries = [
            { x0: rx0, x1: rx1 + 1, y0: ry0, y1: ry1 },
            { x0: rx0 - 1, x1: rx1, y0: ry0, y1: ry1 },
            { x0: rx0, x1: rx1, y0: ry0, y1: ry1 + 1 },
            { x0: rx0, x1: rx1, y0: ry0 - 1, y1: ry1 },
          ];
          for (const t of tries) {
            const w = t.x1 - t.x0 + 1;
            const h = t.y1 - t.y0 + 1;
            const aspect = Math.max(w / h, h / w);
            if (aspect > 3) continue;
            if (!canUseRect(t.x0, t.x1, t.y0, t.y1)) continue;
            const est = estimateRect(t.x0, t.x1, t.y0, t.y1);
            if (est <= chunkLimit) {
              expansions.push({ ...t, aspect, est });
            }
          }
          if (!expansions.length) break;
          expansions.sort((a, b) => {
            if (Math.abs(a.aspect - b.aspect) > 0.01) return a.aspect - b.aspect;
            return b.est - a.est;
          });
          const best = expansions[0]!;
          rx0 = best.x0;
          rx1 = best.x1;
          ry0 = best.y0;
          ry1 = best.y1;
        }

        let rectCellCount = 0;
        let rectAdjacent = false;
        for (let yy = ry0; yy <= ry1; yy++) {
          for (let xx = rx0; xx <= rx1; xx++) {
            const k = cellKey(xx, yy);
            usedCells.add(k);
            rectCellCount++;
            if (cells.get(k)?.adjacentToCoverage) rectAdjacent = true;
          }
        }

        const rawRect = rectBounds(rx0, rx1, ry0, ry1);
        const initialFit = seedPbfCovered
          ? fitRectForUsablePbf(rawRect)
          : (() => {
              const s = snapBoundsToZ11(rawRect, routingNeighborBounds);
              return { z11: s.z11Bounds, bounds: s.bounds };
            })();
        const initialEst = estimateChunkBytes(initialFit.bounds, capSpec);

        const z11Pieces =
          initialEst <= chunkLimit
            ? [initialFit.z11]
            : subdivideZ11ToFit(initialFit.z11, chunkLimit, capSpec);

        // Sort subdivided pieces by density descending so the highest-value slice gets picked first.
        z11Pieces.sort((a, b) => {
          const da = densityWeightForBounds(boundsFromZ11(a));
          const db = densityWeightForBounds(boundsFromZ11(b));
          if (Math.abs(db - da) > 1e-6) return db - da;
          if (a.y0 !== b.y0) return a.y0 - b.y0;
          return a.x0 - b.x0;
        });

        for (const piece of z11Pieces) {
          if (remainingBuildBudget < 64 * MIB) break;

          const pieceKey = `${piece.x0}-${piece.y0}-${piece.x1}-${piece.y1}`;
          if (emittedZ11Keys.has(pieceKey)) continue;

          const snapped = snapBoundsToZ11(boundsFromZ11(piece), routingNeighborBounds);
          const estBytes = estimateChunkBytes(snapped.bounds, capSpec);
          if (estBytes <= 0 || estBytes > remainingBuildBudget || estBytes > maxChunkBytes) {
            continue;
          }

          const pbfMatch = matchLocalPbf(
            snapped.bounds,
            localPbfs,
            targetEpoch,
            pinnedEpoch,
          );
          const readyToBuild = !!pbfMatch.pbf;
          if (!readyToBuild && blockedCount >= maxBlockedPreviews) {
            continue;
          }
          const areaKm2 = Math.round(sphericalAreaKm2(snapped.bounds));
          const cellsCovered = Math.max(
            1,
            Math.round(rectCellCount / Math.max(1, z11Pieces.length)),
          );
          const density = densityWeightForBounds(snapped.bounds);
          const priority = Math.round(
            (targetStatus === "hole" ? 50 : 35) +
              (rectAdjacent ? 20 : 0) +
              density * 25 +
              (readyToBuild ? 30 : 0),
          );
          const suggestedName = regionLabelForBounds(snapped.bounds);
          const reason =
            targetStatus === "hole"
              ? `Fills ${cellsCovered} uncovered land cell${cellsCovered === 1 ? "" : "s"} (~${areaKm2.toLocaleString("en-US")} km²) snapped to z11 routing grid${snapped.paddingCells > 1 ? " with 2-cell seam padding" : ""}.`
              : `Upgrades ${cellsCovered} stale land cell${cellsCovered === 1 ? "" : "s"} (~${areaKm2.toLocaleString("en-US")} km²) to target epoch & capabilities on z11 routing grid.`;

          emittedZ11Keys.add(pieceKey);
          const buildId = `build-${pieceKey}`;
          buildTargetStatus.set(buildId, targetStatus);
          buildActions.push({
            kind: "build",
            id: buildId,
            suggestedName,
            polygon: snapped.polygon,
            bounds: snapped.bounds,
            z11Bounds: snapped.z11Bounds,
            paddingCells: snapped.paddingCells,
            estimatedBytes: estBytes,
            estimatedScratchBytes: Math.max(2 * GIB, Math.round(estBytes * 2.5 + 512 * MIB)),
            families: [...requestedFamilies],
            preset: request.preset,
            targetEpoch,
            matchedPbfId: pbfMatch.pbf?.id,
            matchedPbfName: pbfMatch.pbf?.name,
            readyToBuild,
            blockingNote: pbfMatch.blockingNote,
            cellsCovered,
            areaKm2,
            reason,
            priority,
          });

          if (readyToBuild) {
            remainingBuildBudget -= estBytes;
            readyBuildBytes += estBytes;
            if (planHasRouting) {
              routingNeighborBounds.push(snapped.bounds);
            }
          } else {
            blockedCount++;
          }
        }
      }
    }
  }

  if (request.strategy === "upgrade-stale" && staleCells === 0 && totalLandCells > 0) {
    notes.push("No stale cells found in scope.");
  }
  if (request.strategy === "fill-gaps" && holeCells === 0 && totalLandCells > 0) {
    notes.push("No uncovered hole cells found in scope.");
  }

  const actions: Array<MirrorAction | BuildAction> = [
    ...mirrorActions,
    ...buildActions,
  ].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.kind !== b.kind) return a.kind === "mirror" ? -1 : 1;
    const idA = a.kind === "mirror" ? a.sourceId : a.id;
    const idB = b.kind === "mirror" ? b.sourceId : b.id;
    return idA.localeCompare(idB);
  });

  // Build vibrant GeoJSON heatmap FeatureCollection.
  const features: GeoJSON.Feature[] = [];
  for (const cell of cells.values()) {
    const label =
      cell.status === "hole"
        ? "Uncovered gap (0 hosts)"
        : cell.status === "fragile"
          ? "Fragile (1 host)"
          : cell.status === "stale"
            ? `Stale coverage (${cell.hosts} host${cell.hosts === 1 ? "" : "s"})`
            : `Resilient (${cell.hosts} hosts)`;
    features.push({
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [closedGeoRing(cell.bounds)],
      },
      properties: {
        kind: "cell",
        status: cell.status,
        hosts: cell.hosts,
        color: CONTRIBUTION_COLORS[cell.status],
        label,
      },
    });
  }

  for (const action of actions) {
    if (action.kind === "mirror") {
      features.push({
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [closedGeoRing(action.bounds)],
        },
        properties: {
          kind: "proposed-mirror",
          status: "fragile",
          hosts: action.currentHosts,
          color: CONTRIBUTION_COLORS["proposed-mirror"],
          label: `Mirror · ${action.name}`,
          sourceId: action.sourceId,
        },
      });
    } else {
      features.push({
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [closedGeoRing(action.bounds)],
        },
        properties: {
          kind: "proposed-build",
          status: buildTargetStatus.get(action.id) ?? "hole",
          hosts: 0,
          color: CONTRIBUTION_COLORS["proposed-build"],
          label: `Build · ${action.suggestedName}`,
          actionId: action.id,
          readyToBuild: action.readyToBuild,
        },
      });
    }
  }

  const allocatedBytes = mirrorBytes + readyBuildBytes;

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    budgetBytes: request.budgetBytes,
    effectiveBudgetBytes,
    targetEpoch,
    strategy: request.strategy,
    preset: request.preset,
    summary: {
      allocatedBytes,
      mirrorBytes,
      estimatedBuildBytes: readyBuildBytes,
      mirrorCount: mirrorActions.length,
      buildCount: buildActions.length,
      holeCells,
      fragileCells,
      staleCells,
      resilientCells,
      totalLandCells,
    },
    heatmap: {
      type: "FeatureCollection",
      features,
    },
    actions,
    notes,
  };
}
