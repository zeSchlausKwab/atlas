import { project, unproject, type Manifest } from '../../format/src/index';
import type { MapOffer } from '../../format/src/catalog';
import { HASH } from './offer';

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32.length; i++) BASE32_DECODE[BASE32.charCodeAt(i)] = i;

const Z5_ZOOM = 5;
const Z5_SIZE = 1 << Z5_ZOOM; // 32
const MERCATOR_MAX_LAT = (Math.atan(Math.sinh(Math.PI)) * 180) / Math.PI;
const EPS = 1e-12;

export const MAX_GEOHASH_P2 = 16;
export const MAX_GEOHASH_P3 = 24;
export const MAX_Z5_TILES = 24;
export const GLOBAL_TAG = 'atlas-global';
export const GEOHASH_PATTERN = /^[0-9b-hjkmnp-z]{1,12}$/;
export const Z5_TILE_PATTERN =
  /^atlas-z5-(?:[0-9]|[12][0-9]|3[01])-(?:[0-9]|[12][0-9]|3[01])$/;

export type Bounds = [number, number, number, number];

export interface SpatialFilterResult {
  geohashes: string[];
  z5Tiles: string[];
  global: boolean;
  tTags: string[];
}

export interface SpatialTagMetadata {
  geohashes: string[];
  z5Tiles: string[];
  global: boolean;
  epoch?: string;
  sourceDate?: string;
  capabilities: string[];
  /** Native FIPS peer identity (`npub1...`) advertised in `["native-peer", npub]`. */
  nativePeer?: string;
  /** Optional public numeric FIPS underlay address advertised in `["fips-addr", "udp://ip:port"]`. */
  fipsAddr?: string;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Validates `[west, south, east, north]`, allowing antimeridian-crossing or unwrapped longitudes. */
export function validateBounds(bounds: Bounds): void {
  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    !bounds.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    throw new Error('Invalid bounding box');
  }
  const [, s, , n] = bounds;
  if (s < -90 || n > 90 || s > n) {
    throw new Error('Invalid latitude bounds');
  }
}

/** Splits longitude range into 1 or 2 monotonic spans inside `[-180, 180]`. */
function normalizeLonRanges(w: number, e: number): Array<[number, number]> {
  if (!Number.isFinite(w) || !Number.isFinite(e)) {
    throw new Error('Invalid longitude bounds');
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

/** Tests whether two geographic bboxes overlap, including antimeridian-crossing spans. */
export function boundsOverlap(a: Bounds, b: Bounds): boolean {
  validateBounds(a);
  validateBounds(b);
  if (a[1] > b[3] || a[3] < b[1]) return false;
  const aLons = normalizeLonRanges(a[0], a[2]);
  const bLons = normalizeLonRanges(b[0], b[2]);
  for (const [aw, ae] of aLons) {
    for (const [bw, be] of bLons) {
      if (aw <= be && ae >= bw) return true;
    }
  }
  return false;
}

function segmentIntersectsBox(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w: number,
  s: number,
  e: number,
  n: number,
): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const checks: [number, number][] = [
    [-dx, x0 - w],
    [dx, e - x0],
    [-dy, y0 - s],
    [dy, n - y0],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function pointOnSegment(
  px: number,
  py: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  const cross = (py - y0) * (x1 - x0) - (px - x0) * (y1 - y0);
  if (Math.abs(cross) > EPS) return false;
  return (
    px >= Math.min(x0, x1) - EPS &&
    px <= Math.max(x0, x1) + EPS &&
    py >= Math.min(y0, y1) - EPS &&
    py <= Math.max(y0, y1) + EPS
  );
}

function pointInPolygon(
  px: number,
  py: number,
  polygon: [number, number][],
): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (pointOnSegment(px, py, xi, yi, xj, yj)) return true;
    if ((yi > py) !== (yj > py)) {
      const xIntersect = xi + ((py - yi) * (xj - xi)) / (yj - yi);
      if (px < xIntersect) inside = !inside;
    }
  }
  return inside;
}

function sanitizePolygon(
  polygon?: [number, number][],
): [number, number][] | undefined {
  if (!Array.isArray(polygon) || polygon.length < 3) return undefined;
  const pts: [number, number][] = [];
  for (const p of polygon) {
    if (
      !Array.isArray(p) ||
      p.length < 2 ||
      typeof p[0] !== 'number' ||
      typeof p[1] !== 'number' ||
      !Number.isFinite(p[0]) ||
      !Number.isFinite(p[1])
    ) {
      return undefined;
    }
    pts.push([p[0], p[1]]);
  }
  if (
    pts.length === 3 &&
    pts[0]![0] === pts[2]![0] &&
    pts[0]![1] === pts[2]![1]
  ) {
    return undefined;
  }
  return pts;
}

function polygonBounds(polygon: [number, number][]): Bounds {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const [x, y] of polygon) {
    if (x < w) w = x;
    if (y < s) s = y;
    if (x > e) e = x;
    if (y > n) n = y;
  }
  return [w, s, e, n];
}

function polygonIntersectsBox(
  polygon: [number, number][],
  polyBox: Bounds,
  box: Bounds,
): boolean {
  const [w, s, e, n] = box;
  if (polyBox[2] < w || polyBox[0] > e || polyBox[3] < s || polyBox[1] > n) {
    return false;
  }
  // Check polygon edges against closed AABB (also catches any polygon vertex inside box).
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [x0, y0] = polygon[j]!;
    const [x1, y1] = polygon[i]!;
    if (segmentIntersectsBox(x0, y0, x1, y1, w, s, e, n)) return true;
  }
  // Box may lie strictly inside polygon; testing center/corners catches containment.
  return (
    pointInPolygon((w + e) * 0.5, (s + n) * 0.5, polygon) ||
    pointInPolygon(w, s, polygon)
  );
}

/** Pure TypeScript base32 geohash encoder (zero external dependencies). */
export function encodeGeohash(
  lat: number,
  lon: number,
  precision = 3,
): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('Invalid geohash coordinates');
  }
  if (!Number.isInteger(precision) || precision < 1 || precision > 12) {
    throw new Error('Geohash precision must be an integer between 1 and 12');
  }
  const cLat = clamp(lat, -90, 90);
  const cLon = clamp(lon, -180, 180);
  let minLat = -90;
  let maxLat = 90;
  let minLon = -180;
  let maxLon = 180;
  let isLon = true;
  let bit = 0;
  let ch = 0;
  let out = '';

  while (out.length < precision) {
    if (isLon) {
      const mid = (minLon + maxLon) * 0.5;
      if (cLon >= mid) {
        ch = (ch << 1) | 1;
        minLon = mid;
      } else {
        ch <<= 1;
        maxLon = mid;
      }
    } else {
      const mid = (minLat + maxLat) * 0.5;
      if (cLat >= mid) {
        ch = (ch << 1) | 1;
        minLat = mid;
      } else {
        ch <<= 1;
        maxLat = mid;
      }
    }
    isLon = !isLon;
    bit++;
    if (bit === 5) {
      out += BASE32[ch]!;
      bit = 0;
      ch = 0;
    }
  }
  return out;
}

/** Decodes a base32 geohash into exact `[west, south, east, north]` degree bounds. */
export function geohashBounds(hash: string): Bounds {
  if (typeof hash !== 'string' || !GEOHASH_PATTERN.test(hash)) {
    throw new Error(`Invalid geohash: ${String(hash)}`);
  }
  let minLat = -90;
  let maxLat = 90;
  let minLon = -180;
  let maxLon = 180;
  let isLon = true;

  for (let i = 0; i < hash.length; i++) {
    const code = hash.charCodeAt(i);
    const val = code < 128 ? BASE32_DECODE[code]! : -1;
    if (val < 0) throw new Error(`Invalid geohash character in ${hash}`);
    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isLon) {
        const mid = (minLon + maxLon) * 0.5;
        if (val & mask) minLon = mid;
        else maxLon = mid;
      } else {
        const mid = (minLat + maxLat) * 0.5;
        if (val & mask) minLat = mid;
        else maxLat = mid;
      }
      isLon = !isLon;
    }
  }
  return [minLon, minLat, maxLon, maxLat];
}

function encodeGridCell(
  ix: number,
  iy: number,
  precision: 2 | 3,
  lonBits: number,
  latBits: number,
): string {
  let out = '';
  let lonShift = lonBits - 1;
  let latShift = latBits - 1;
  let isLon = true;
  for (let c = 0; c < precision; c++) {
    let val = 0;
    for (let b = 0; b < 5; b++) {
      let bit: number;
      if (isLon) {
        bit = (ix >>> lonShift) & 1;
        lonShift--;
      } else {
        bit = (iy >>> latShift) & 1;
        latShift--;
      }
      val = (val << 1) | bit;
      isLon = !isLon;
    }
    out += BASE32[val]!;
  }
  return out;
}

/**
 * Computes all covering precision-2 or precision-3 geohashes intersecting `bounds`
 * (optionally refined by `polygon`). Returns `null` when exceeding `maxCells`.
 */
export function coveringGeohashes(
  bounds: Bounds,
  precision: 2 | 3,
  polygon?: [number, number][],
  maxCells: number = precision === 2 ? MAX_GEOHASH_P2 : MAX_GEOHASH_P3,
): string[] | null {
  validateBounds(bounds);
  if (precision !== 2 && precision !== 3) {
    throw new Error('Geohash precision must be 2 or 3');
  }
  if (typeof maxCells !== 'number' || Number.isNaN(maxCells) || maxCells < 1) {
    throw new Error('maxCells must be >= 1');
  }

  const totalBits = precision * 5;
  const lonBits = Math.ceil(totalBits / 2);
  const latBits = Math.floor(totalBits / 2);
  const cols = 1 << lonBits;
  const rows = 1 << latBits;

  const s = clamp(bounds[1], -90, 90);
  const n = clamp(bounds[3], -90, 90);
  const vS = ((s + 90) / 180) * rows;
  const vN = ((n + 90) / 180) * rows;
  const iyStart = clamp(Math.floor(vS + (s < n ? EPS : 0)), 0, rows - 1);
  const iyEnd =
    s === n
      ? iyStart
      : clamp(Math.ceil(vN - EPS) - 1, iyStart, rows - 1);

  const lonRanges = normalizeLonRanges(bounds[0], bounds[2]);
  const cleanPoly = sanitizePolygon(polygon);
  const polyBox = cleanPoly ? polygonBounds(cleanPoly) : undefined;

  const colRanges: Array<[number, number]> = [];
  let bboxTotal = 0;
  for (const [w, e] of lonRanges) {
    const uW = ((w + 180) / 360) * cols;
    const uE = ((e + 180) / 360) * cols;
    const ixStart = clamp(Math.floor(uW + (w < e ? EPS : 0)), 0, cols - 1);
    const ixEnd =
      w === e
        ? ixStart
        : clamp(Math.ceil(uE - EPS) - 1, ixStart, cols - 1);
    colRanges.push([ixStart, ixEnd]);
    bboxTotal += (ixEnd - ixStart + 1) * (iyEnd - iyStart + 1);
  }

  // Without polygon filtering, every bbox grid cell is included; short-circuit early.
  if (!cleanPoly && bboxTotal > maxCells) return null;

  const cells = new Set<string>();
  for (const [ixStart, ixEnd] of colRanges) {
    for (let ix = ixStart; ix <= ixEnd; ix++) {
      const cellW = -180 + (ix * 360) / cols;
      const cellE = -180 + ((ix + 1) * 360) / cols;
      if (polyBox && (polyBox[2] < cellW || polyBox[0] > cellE)) continue;
      for (let iy = iyStart; iy <= iyEnd; iy++) {
        if (cleanPoly && polyBox) {
          const cellS = -90 + (iy * 180) / rows;
          const cellN = -90 + ((iy + 1) * 180) / rows;
          if (!polygonIntersectsBox(cleanPoly, polyBox, [cellW, cellS, cellE, cellN])) {
            continue;
          }
        }
        cells.add(encodeGridCell(ix, iy, precision, lonBits, latBits));
        if (cells.size > maxCells) return null;
      }
    }
  }

  return [...cells].sort();
}

/**
 * Computes covering Web Mercator `z5` tile tags (`atlas-z5-<x>-<y>`) intersecting `bounds`
 * (optionally refined by `polygon`). Returns `null` when exceeding `maxTiles`.
 */
export function coveringZ5Tiles(
  bounds: Bounds,
  polygon?: [number, number][],
  maxTiles: number = MAX_Z5_TILES,
): string[] | null {
  validateBounds(bounds);
  if (typeof maxTiles !== 'number' || Number.isNaN(maxTiles) || maxTiles < 1) {
    throw new Error('maxTiles must be >= 1');
  }

  const clampedS = clamp(bounds[1], -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT);
  const clampedN = clamp(bounds[3], -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT);
  const vN = project(0, clampedN)[1] * Z5_SIZE;
  const vS = project(0, clampedS)[1] * Z5_SIZE;
  const distinctLat = Math.abs(vS - vN) > EPS;
  const yStart = clamp(
    Math.floor(vN + (distinctLat ? EPS : 0)),
    0,
    Z5_SIZE - 1,
  );
  const yEnd = !distinctLat
    ? yStart
    : clamp(Math.ceil(vS - EPS) - 1, yStart, Z5_SIZE - 1);

  const lonRanges = normalizeLonRanges(bounds[0], bounds[2]);
  const cleanPoly = sanitizePolygon(polygon);
  const polyBox = cleanPoly ? polygonBounds(cleanPoly) : undefined;

  const colRanges: Array<[number, number]> = [];
  let bboxTotal = 0;
  for (const [w, e] of lonRanges) {
    const uW = ((w + 180) / 360) * Z5_SIZE;
    const uE = ((e + 180) / 360) * Z5_SIZE;
    const xStart = clamp(Math.floor(uW + (w < e ? EPS : 0)), 0, Z5_SIZE - 1);
    const xEnd =
      w === e
        ? xStart
        : clamp(Math.ceil(uE - EPS) - 1, xStart, Z5_SIZE - 1);
    colRanges.push([xStart, xEnd]);
    bboxTotal += (xEnd - xStart + 1) * (yEnd - yStart + 1);
  }

  if (!cleanPoly && bboxTotal > maxTiles) return null;

  const tiles = new Set<string>();
  for (const [xStart, xEnd] of colRanges) {
    for (let x = xStart; x <= xEnd; x++) {
      const tileW = (x / Z5_SIZE) * 360 - 180;
      const tileE = ((x + 1) / Z5_SIZE) * 360 - 180;
      if (polyBox && (polyBox[2] < tileW || polyBox[0] > tileE)) continue;
      for (let y = yStart; y <= yEnd; y++) {
        if (cleanPoly && polyBox) {
          const tileS = y === Z5_SIZE - 1 ? -90 : unproject(0, (y + 1) / Z5_SIZE)[1];
          const tileN = y === 0 ? 90 : unproject(0, y / Z5_SIZE)[1];
          if (!polygonIntersectsBox(cleanPoly, polyBox, [tileW, tileS, tileE, tileN])) {
            continue;
          }
        }
        tiles.add(`atlas-z5-${x}-${y}`);
        if (tiles.size > maxTiles) return null;
      }
    }
  }

  return [...tiles].sort();
}

/** Returns concise deterministic capability slugs derived from authoritative manifest metadata. */
export function capabilitySlugs(manifest: Manifest): string[] {
  const caps = new Set(manifest.capabilities ?? []);
  const families = new Set((manifest.families ?? []).map((f) => f.id));
  const kinds = manifest.featureKinds;
  const slugs: string[] = [];

  if (caps.has('vector-rendering') || (manifest.tileLayers?.length ?? 0) > 0) {
    slugs.push('vector');
  }
  for (const mode of ['driving', 'cycling', 'walking'] as const) {
    if (manifest.transport?.profiles?.[mode]) {
      slugs.push(`routing:${mode}`);
    }
  }
  if (
    caps.has('location-search') ||
    caps.has('reverse-street') ||
    caps.has('address-search') ||
    families.has('search')
  ) {
    slugs.push('search');
  }
  if (caps.has('map-labels') || manifest.labelZoom !== undefined || families.has('labels')) {
    slugs.push('labels');
  }
  const hasGenericFeatures = kinds
    ? kinds.some((k) => k !== 'objects' && k !== 'boundaries')
    : manifest.featureZoom !== undefined || caps.has('feature-extraction');
  if (hasGenericFeatures || families.has('features')) {
    slugs.push('features');
  }
  if (kinds?.includes('objects') || families.has('objects')) {
    slugs.push('objects');
  }
  if (
    kinds?.includes('boundaries') ||
    caps.has('boundary-rendering') ||
    families.has('boundaries') ||
    families.has('boundary-display')
  ) {
    slugs.push('boundaries');
  }
  if (caps.has('peak-query') || families.has('query')) {
    slugs.push('peaks');
  }
  if (caps.has('ai-scene') || families.has('ai-scene')) {
    slugs.push('ai-scene');
  }
  if (caps.has('raster-rendering') || (manifest.rasters?.length ?? 0) > 0) {
    slugs.push('raster');
  }

  return slugs;
}

function formatCoord(value: number): string {
  const rounded = Math.round(value * 1e5) / 1e5;
  return String(rounded === 0 ? 0 : rounded);
}

/**
 * Computes deterministic coarse spatial, epoch, capability, bbox, and byte-size Nostr tags
 * for a `MapOffer` without flooding relays on continent/world archives.
 */
export function offerSpatialTags(offer: MapOffer): string[][] {
  const manifest = offer.manifest;
  const bounds = manifest.bounds;
  const polygon = sanitizePolygon(manifest.selection?.polygon);
  const tags: string[][] = [];

  const p2 = coveringGeohashes(bounds, 2, polygon, MAX_GEOHASH_P2);
  const p3 = p2 ? coveringGeohashes(bounds, 3, polygon, MAX_GEOHASH_P3) : null;
  const z5 = coveringZ5Tiles(bounds, polygon, MAX_Z5_TILES);
  const isGlobal = p2 === null || z5 === null;

  if (p2) {
    for (const gh of p2) tags.push(['g', gh]);
  }
  if (p3) {
    for (const gh of p3) tags.push(['g', gh]);
  }
  if (z5) {
    for (const tile of z5) tags.push(['t', tile]);
  }
  if (isGlobal) {
    tags.push(['t', GLOBAL_TAG]);
  }

  const sha256 = manifest.source?.sha256;
  if (typeof sha256 === 'string' && HASH.test(sha256)) {
    tags.push(['epoch', sha256]);
  }
  const sourceDate = manifest.source?.extraction?.sourceDate?.trim();
  if (sourceDate && sourceDate.length <= 64) {
    tags.push(['source-date', sourceDate]);
  }
  for (const slug of capabilitySlugs(manifest)) {
    tags.push(['cap', slug]);
  }
  tags.push(['bbox', bounds.map(formatCoord).join(',')]);
  if (Number.isSafeInteger(offer.bytes) && offer.bytes > 0) {
    tags.push(['bytes', String(offer.bytes)]);
  }

  return tags;
}

/**
 * Computes covering `#g` geohashes and `atlas-z5-*` tags for a viewport bounding box.
 * When `precision` is omitted, emits both precision-2 and precision-3 geohashes so
 * queries match both regional (p2-only) and fine-grained (p2+p3) offers.
 */
export function spatialFilterForBounds(
  bounds: Bounds,
  options?: { precision?: 2 | 3; includeGlobal?: boolean },
): SpatialFilterResult {
  validateBounds(bounds);
  const precision = options?.precision;
  let geohashes: string[];
  let geohashOverflow = false;

  if (precision === 2) {
    const p2 = coveringGeohashes(bounds, 2, undefined, MAX_GEOHASH_P2);
    geohashOverflow = p2 === null;
    geohashes = p2 ?? [];
  } else if (precision === 3) {
    const p3 = coveringGeohashes(bounds, 3, undefined, MAX_GEOHASH_P3);
    geohashOverflow = p3 === null;
    geohashes = p3 ?? [];
  } else {
    const p2 = coveringGeohashes(bounds, 2, undefined, MAX_GEOHASH_P2);
    const p3 = p2 ? coveringGeohashes(bounds, 3, undefined, MAX_GEOHASH_P3) : null;
    geohashOverflow = p2 === null;
    geohashes = p2 ? [...new Set([...p2, ...(p3 ?? [])])].sort() : [];
  }

  const z5 = coveringZ5Tiles(bounds, undefined, MAX_Z5_TILES);
  const z5Tiles = z5 ?? [];
  const global = Boolean(options?.includeGlobal) || geohashOverflow || z5 === null;
  const tTags = global ? [...z5Tiles, GLOBAL_TAG] : [...z5Tiles];

  return { geohashes, z5Tiles, global, tTags };
}
