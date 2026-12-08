/** Synchronous geometry helpers backed by the shared Rust/WASM spatial kernel. */
import type {
  Feature,
  FeatureCollection,
  Geometry,
  LineString,
  MultiLineString,
  MultiPolygon,
  Point,
  Polygon,
  Position,
} from "geojson";
import { ensureSpatialWasmSync, type SpatialWasm } from "./wasm";

export type GeomBounds = [number, number, number, number];
export type SurfaceGeometry = Polygon | MultiPolygon;
export type SurfaceInput = SurfaceGeometry | Feature<SurfaceGeometry>;
export type PointInput = Position | Point | Feature<Point>;
export type GeomInput = Geometry | Feature;
export type DistanceInput = Geometry | Feature | Position;
export type BboxInput =
  | GeomInput
  | FeatureCollection
  | Position
  | { geometry?: Geometry | null; coordinates?: Position | null }
  | ReadonlyArray<BboxInput>
  | null
  | undefined;
export type PrimitiveGeometry = Exclude<
  Geometry,
  { type: "GeometryCollection" }
>;

export interface StitchGap {
  meters: number;
  from: Position;
  to: Position;
}

export interface StitchLinesResult {
  lines: Position[][];
  segmentsIn: number;
  chainsOut: number;
  totalMeters: number;
  maxGapMeters: number;
  gaps: StitchGap[];
}

/** Mean Earth radius in metres, matching Turf's Haversine formula and `crates/spatial/src/measure.rs`. */
const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEG_LAT = EARTH_RADIUS_M * DEG_TO_RAD;
const EXACT_STITCH_EPS_M = 1e-6;

function isValidPosition(p: unknown): p is Position {
  return (
    Array.isArray(p) &&
    p.length >= 2 &&
    typeof p[0] === "number" &&
    typeof p[1] === "number" &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1])
  );
}

function extractPosition(input: PointInput | null | undefined): [number, number] | null {
  if (!input) return null;
  if (Array.isArray(input)) {
    return isValidPosition(input) ? [input[0]!, input[1]!] : null;
  }
  const geom = input.type === "Feature" ? input.geometry : input;
  if (geom?.type === "Point" && isValidPosition(geom.coordinates)) {
    return [geom.coordinates[0]!, geom.coordinates[1]!];
  }
  return null;
}

function sanitizeRing(ring: Position[] | undefined): Position[] | null {
  if (!Array.isArray(ring) || ring.length < 3) return null;
  for (let i = 0; i < ring.length; i++) {
    if (!isValidPosition(ring[i])) return null;
  }
  // A 3-element closed ring [a, b, a] has only 2 distinct vertices and zero area.
  if (
    ring.length === 3 &&
    ring[0]![0] === ring[2]![0] &&
    ring[0]![1] === ring[2]![1]
  ) {
    return null;
  }
  return ring;
}

function sanitizePolygonCoords(
  rings: Position[][] | undefined,
): Position[][] | null {
  if (!Array.isArray(rings) || rings.length === 0) return null;
  const exterior = sanitizeRing(rings[0]);
  if (!exterior) return null;
  const out: Position[][] = [exterior];
  for (let i = 1; i < rings.length; i++) {
    const hole = sanitizeRing(rings[i]);
    if (hole) out.push(hole);
  }
  return out;
}

function sanitizeSurface(
  input: SurfaceInput | null | undefined,
): SurfaceGeometry | null {
  if (!input) return null;
  const geom = input.type === "Feature" ? input.geometry : input;
  if (!geom) return null;
  if (geom.type === "Polygon") {
    const coords = sanitizePolygonCoords(geom.coordinates);
    return coords ? { type: "Polygon", coordinates: coords } : null;
  }
  if (geom.type === "MultiPolygon") {
    if (!Array.isArray(geom.coordinates) || geom.coordinates.length === 0) {
      return null;
    }
    const polys: Position[][][] = [];
    for (const poly of geom.coordinates) {
      const coords = sanitizePolygonCoords(poly);
      if (coords) polys.push(coords);
    }
    if (polys.length === 0) return null;
    if (polys.length === 1) {
      return { type: "Polygon", coordinates: polys[0]! };
    }
    return { type: "MultiPolygon", coordinates: polys };
  }
  return null;
}

function flattenSanitizedGeometries(
  input: GeomInput | null | undefined,
  out: PrimitiveGeometry[] = [],
): PrimitiveGeometry[] {
  if (!input) return out;
  const geom = input.type === "Feature" ? input.geometry : input;
  if (!geom) return out;
  switch (geom.type) {
    case "GeometryCollection":
      if (Array.isArray(geom.geometries)) {
        for (const child of geom.geometries) {
          flattenSanitizedGeometries(child, out);
        }
      }
      return out;
    case "Point":
      if (isValidPosition(geom.coordinates)) out.push(geom);
      return out;
    case "MultiPoint": {
      const pts = Array.isArray(geom.coordinates)
        ? geom.coordinates.filter(isValidPosition)
        : [];
      if (pts.length === 1) out.push({ type: "Point", coordinates: pts[0]! });
      else if (pts.length > 1) out.push({ type: "MultiPoint", coordinates: pts });
      return out;
    }
    case "LineString": {
      const pts = Array.isArray(geom.coordinates)
        ? geom.coordinates.filter(isValidPosition)
        : [];
      if (pts.length === 1) out.push({ type: "Point", coordinates: pts[0]! });
      else if (pts.length >= 2)
        out.push({ type: "LineString", coordinates: pts });
      return out;
    }
    case "MultiLineString": {
      if (!Array.isArray(geom.coordinates)) return out;
      const lines: Position[][] = [];
      for (const line of geom.coordinates) {
        const pts = Array.isArray(line) ? line.filter(isValidPosition) : [];
        if (pts.length === 1) out.push({ type: "Point", coordinates: pts[0]! });
        else if (pts.length >= 2) lines.push(pts);
      }
      if (lines.length === 1)
        out.push({ type: "LineString", coordinates: lines[0]! });
      else if (lines.length > 1)
        out.push({ type: "MultiLineString", coordinates: lines });
      return out;
    }
    case "Polygon":
    case "MultiPolygon": {
      const surf = sanitizeSurface(geom);
      if (surf) out.push(surf);
      return out;
    }
  }
}

function extendBoxFromCoords(coords: Position[], box: GeomBounds): void {
  for (let i = 0; i < coords.length; i++) {
    const p = coords[i]!;
    const x = p[0]!;
    const y = p[1]!;
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (x > box[2]) box[2] = x;
    if (y > box[3]) box[3] = y;
  }
}

function primitiveBox(g: PrimitiveGeometry): GeomBounds {
  const box: GeomBounds = [Infinity, Infinity, -Infinity, -Infinity];
  switch (g.type) {
    case "Point": {
      const x = g.coordinates[0]!;
      const y = g.coordinates[1]!;
      return [x, y, x, y];
    }
    case "MultiPoint":
    case "LineString":
      extendBoxFromCoords(g.coordinates, box);
      return box;
    case "MultiLineString":
    case "Polygon":
      for (const ring of g.coordinates) extendBoxFromCoords(ring, box);
      return box;
    case "MultiPolygon":
      for (const poly of g.coordinates) {
        for (const ring of poly) extendBoxFromCoords(ring, box);
      }
      return box;
  }
}

function boxesOverlap(a: GeomBounds, b: GeomBounds): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Spherical area in square metres (Chamberlain-Duquette, WGS84 radius). */
export function geomArea(
  input: FeatureCollection | Feature | Geometry | null | undefined,
): number {
  if (!input) return 0;
  if (input.type === "FeatureCollection") {
    let total = 0;
    for (const f of input.features) total += geomArea(f);
    return total;
  }
  const geom = input.type === "Feature" ? input.geometry : input;
  if (!geom) return 0;
  if (geom.type === "GeometryCollection") {
    let total = 0;
    for (const child of geom.geometries) total += geomArea(child);
    return total;
  }
  if (geom.type !== "Polygon" && geom.type !== "MultiPolygon") return 0;
  const clean = sanitizeSurface(geom);
  if (!clean) return 0;
  return ensureSpatialWasmSync().spherical_area_json(JSON.stringify(clean));
}

/** Exact planar geometry intersection predicate supporting Features, Geometries, and GeometryCollections. */
export function geomIntersects(
  a: GeomInput | null | undefined,
  b: GeomInput | null | undefined,
): boolean {
  const partsA = flattenSanitizedGeometries(a);
  if (!partsA.length) return false;
  const partsB = flattenSanitizedGeometries(b);
  if (!partsB.length) return false;

  const boxesA = partsA.map(primitiveBox);
  const boxesB = partsB.map(primitiveBox);
  let wasm: ReturnType<typeof ensureSpatialWasmSync> | undefined;
  let jsonA: Array<string | undefined> | undefined;
  let jsonB: Array<string | undefined> | undefined;

  for (let i = 0; i < partsA.length; i++) {
    const ba = boxesA[i]!;
    for (let j = 0; j < partsB.length; j++) {
      if (!boxesOverlap(ba, boxesB[j]!)) continue;
      wasm ??= ensureSpatialWasmSync();
      jsonA ??= new Array(partsA.length);
      jsonB ??= new Array(partsB.length);
      const ja = (jsonA[i] ??= JSON.stringify(partsA[i]));
      const jb = (jsonB[j] ??= JSON.stringify(partsB[j]));
      if (wasm.geometries_intersect(ja, jb)) return true;
    }
  }
  return false;
}

/** Point-in-polygon test supporting `{ ignoreBoundary: true }` (strict interior) and holes. */
export function geomPointInPolygon(
  point: PointInput,
  polygon: SurfaceInput,
  options?: { ignoreBoundary?: boolean },
): boolean {
  const pos = extractPosition(point);
  if (!pos) return false;
  const clean = sanitizeSurface(polygon);
  if (!clean) return false;
  const box = primitiveBox(clean);
  if (pos[0] < box[0] || pos[0] > box[2] || pos[1] < box[1] || pos[1] > box[3]) {
    return false;
  }
  const wasm = ensureSpatialWasmSync();
  const polyJson = JSON.stringify(clean);
  return options?.ignoreBoundary
    ? wasm.point_in_polygon_strict_json(pos[0], pos[1], polyJson)
    : wasm.point_in_polygon_json(pos[0], pos[1], polyJson);
}

/** Polygon difference: subtracts the union of all `subtractors` from `a`, returning `null` when empty. */
export function geomDifference(
  a: SurfaceInput,
  ...subtractors: Array<SurfaceInput | null | undefined>
): Feature<SurfaceGeometry> | null {
  const cleanA = sanitizeSurface(a);
  if (!cleanA) return null;
  const boxA = primitiveBox(cleanA);
  const masks: SurfaceGeometry[] = [];
  for (const sub of subtractors) {
    const cleanSub = sanitizeSurface(sub);
    if (cleanSub && boxesOverlap(boxA, primitiveBox(cleanSub))) {
      masks.push(cleanSub);
    }
  }
  if (!masks.length) {
    return { type: "Feature", properties: {}, geometry: cleanA };
  }
  const res = JSON.parse(
    ensureSpatialWasmSync().overlay_op(
      JSON.stringify([cleanA]),
      JSON.stringify(masks),
      "difference",
    ),
  ) as { geometry: SurfaceGeometry | null };
  return res.geometry
    ? { type: "Feature", properties: {}, geometry: res.geometry }
    : null;
}

/** Polygon intersection between two surfaces, returning `null` when disjoint or zero-area. */
export function geomIntersect(
  a: SurfaceInput,
  b: SurfaceInput,
): Feature<SurfaceGeometry> | null {
  const cleanA = sanitizeSurface(a);
  if (!cleanA) return null;
  const cleanB = sanitizeSurface(b);
  if (!cleanB) return null;
  if (!boxesOverlap(primitiveBox(cleanA), primitiveBox(cleanB))) return null;
  const res = JSON.parse(
    ensureSpatialWasmSync().overlay_op(
      JSON.stringify([cleanA]),
      JSON.stringify([cleanB]),
      "intersection",
    ),
  ) as { geometry: SurfaceGeometry | null };
  return res.geometry
    ? { type: "Feature", properties: {}, geometry: res.geometry }
    : null;
}

/** Balanced O(N log N) polygon dissolve / union, returning `null` when all inputs are empty. */
export function geomUnion(
  ...polys: Array<SurfaceInput | null | undefined>
): Feature<SurfaceGeometry> | null {
  const clean: SurfaceGeometry[] = [];
  for (const poly of polys) {
    const s = sanitizeSurface(poly);
    if (s) clean.push(s);
  }
  if (!clean.length) return null;
  if (clean.length === 1) {
    return { type: "Feature", properties: {}, geometry: clean[0]! };
  }
  const res = JSON.parse(
    ensureSpatialWasmSync().dissolve_polygons(JSON.stringify(clean)),
  ) as { geometry: SurfaceGeometry | null };
  return res.geometry
    ? { type: "Feature", properties: {}, geometry: res.geometry }
    : null;
}

/** Clips a GeoJSON Feature to `[west, south, east, north]`, preserving `id` and `properties`. Returns `null` if clipped away. */
export function geomBboxClip(
  feature: Feature<SurfaceGeometry>,
  bbox: GeomBounds,
): Feature<SurfaceGeometry> | null;
export function geomBboxClip(
  feature: Feature,
  bbox: GeomBounds,
): Feature | null;
export function geomBboxClip(
  feature: Feature,
  bbox: GeomBounds,
): Feature | null {
  const [w, s, e, n] = bbox;
  if (
    !Number.isFinite(w) ||
    !Number.isFinite(s) ||
    !Number.isFinite(e) ||
    !Number.isFinite(n) ||
    w >= e ||
    s >= n
  ) {
    throw new Error("Invalid bounding box for geomBboxClip");
  }
  const parts = flattenSanitizedGeometries(feature);
  if (!parts.length) return null;
  const { bbox: _staleBbox, ...rest } = feature;

  const mask: Polygon = {
    type: "Polygon",
    coordinates: [
      [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
        [w, s],
      ],
    ],
  };

  if (parts.length === 1) {
    const geom = parts[0]!;
    const gBox = primitiveBox(geom);
    if (!boxesOverlap(gBox, bbox)) return null;
    if (gBox[0] >= w && gBox[2] <= e && gBox[1] >= s && gBox[3] <= n) {
      return { ...rest, geometry: geom };
    }
    const clipped = JSON.parse(
      ensureSpatialWasmSync().clip_batch(
        JSON.stringify([geom]),
        JSON.stringify([mask]),
      ),
    ) as Array<Geometry | null>;
    return clipped[0] ? { ...rest, geometry: clipped[0] } : null;
  }

  const clipped = JSON.parse(
    ensureSpatialWasmSync().clip_batch(
      JSON.stringify(parts),
      JSON.stringify([mask]),
    ),
  ) as Array<Geometry | null>;
  const kept = clipped.filter((g): g is Geometry => g !== null);
  if (!kept.length) return null;
  return {
    ...rest,
    geometry:
      kept.length === 1
        ? kept[0]!
        : { type: "GeometryCollection", geometries: kept },
  };
}

function haversineMeters(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  if (lon1 === lon2 && lat1 === lat2) return 0;
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const lat1R = lat1 * DEG_TO_RAD;
  const lat2R = lat2 * DEG_TO_RAD;
  const sinLat = Math.sin(dLat * 0.5);
  const sinLon = Math.sin(dLon * 0.5);
  const h =
    sinLat * sinLat + Math.cos(lat1R) * Math.cos(lat2R) * sinLon * sinLon;
  return (
    2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))))
  );
}

/** Exact spherical Haversine distance (`R = 6371008.8 m`). */
export function geomDistance(
  a: PointInput,
  b: PointInput,
  units: "meters" | "kilometers" = "kilometers",
): number {
  const pa = extractPosition(a);
  const pb = extractPosition(b);
  if (!pa || !pb) {
    throw new Error("Invalid point coordinates for geomDistance");
  }
  const meters = haversineMeters(pa[0], pa[1], pb[0], pb[1]);
  return units === "meters" ? meters : meters / 1000;
}

/** Representative point guaranteed on/inside the geometry (outside polygon holes). */
export function geomPointOnFeature(
  input: GeomInput,
): Feature<Point> | null {
  const parts = flattenSanitizedGeometries(input);
  if (!parts.length) return null;
  const pts = JSON.parse(
    ensureSpatialWasmSync().points_batch(JSON.stringify([parts[0]!]), "surface"),
  ) as Array<[number, number] | null>;
  const pt = pts[0];
  return pt
    ? {
        type: "Feature",
        properties: {},
        geometry: { type: "Point", coordinates: pt },
      }
    : null;
}

/** Closest point on a LineString/MultiLineString to `point` using great-circle minor-arc projection. */
export function geomNearestPointOnLine(
  line:
    | LineString
    | MultiLineString
    | Feature<LineString | MultiLineString>,
  point: PointInput,
  units: "meters" | "kilometers" = "kilometers",
): Feature<Point, { dist: number }> {
  const pos = extractPosition(point);
  if (!pos) throw new Error("Invalid point coordinates for geomNearestPointOnLine");
  const parts = flattenSanitizedGeometries(line);
  if (!parts.length) {
    throw new Error("Invalid line geometry for geomNearestPointOnLine");
  }
  const res = JSON.parse(
    ensureSpatialWasmSync().closest_point_json(
      pos[0],
      pos[1],
      JSON.stringify(parts[0]!),
    ),
  ) as { distanceM: number; point: [number, number] };
  return {
    type: "Feature",
    properties: {
      dist: units === "meters" ? res.distanceM : res.distanceM / 1000,
    },
    geometry: { type: "Point", coordinates: res.point },
  };
}

function extendBoxPoint(lon: number, lat: number, box: GeomBounds): void {
  if (lon < box[0]) box[0] = lon;
  if (lat < box[1]) box[1] = lat;
  if (lon > box[2]) box[2] = lon;
  if (lat > box[3]) box[3] = lat;
}

function extendBoxFromValidCoords(coords: unknown, box: GeomBounds): void {
  if (!Array.isArray(coords)) return;
  for (let i = 0; i < coords.length; i++) {
    const p = coords[i];
    if (isValidPosition(p)) {
      extendBoxPoint(p[0]!, p[1]!, box);
    }
  }
}

function extendBoxFromInput(input: BboxInput, box: GeomBounds): void {
  if (!input) return;
  if (Array.isArray(input)) {
    if (isValidPosition(input)) {
      extendBoxPoint(input[0]!, input[1]!, box);
      return;
    }
    const items = input as ReadonlyArray<BboxInput>;
    for (let i = 0; i < items.length; i++) {
      extendBoxFromInput(items[i], box);
    }
    return;
  }
  if (typeof input !== "object") return;
  const obj = input as Record<string, unknown>;
  if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
    for (let i = 0; i < obj.features.length; i++) {
      extendBoxFromInput(obj.features[i] as BboxInput, box);
    }
    return;
  }
  if (obj.type === "Feature") {
    extendBoxFromInput(obj.geometry as BboxInput, box);
    return;
  }
  switch (obj.type) {
    case "GeometryCollection":
      if (Array.isArray(obj.geometries)) {
        for (let i = 0; i < obj.geometries.length; i++) {
          extendBoxFromInput(obj.geometries[i] as BboxInput, box);
        }
      }
      return;
    case "Point":
      if (isValidPosition(obj.coordinates)) {
        extendBoxPoint(obj.coordinates[0]!, obj.coordinates[1]!, box);
      }
      return;
    case "MultiPoint":
    case "LineString":
      extendBoxFromValidCoords(obj.coordinates, box);
      return;
    case "MultiLineString":
    case "Polygon":
      if (Array.isArray(obj.coordinates)) {
        for (const ring of obj.coordinates) extendBoxFromValidCoords(ring, box);
      }
      return;
    case "MultiPolygon":
      if (Array.isArray(obj.coordinates)) {
        for (const poly of obj.coordinates) {
          if (Array.isArray(poly)) {
            for (const ring of poly) extendBoxFromValidCoords(ring, box);
          }
        }
      }
      return;
  }
  if (obj.geometry && typeof obj.geometry === "object") {
    extendBoxFromInput(obj.geometry as BboxInput, box);
  } else if (isValidPosition(obj.coordinates)) {
    extendBoxPoint(obj.coordinates[0]!, obj.coordinates[1]!, box);
  }
}

/** Bounding box `[west, south, east, north]` for any Geometry, Feature, FeatureCollection, Position, or array thereof. */
export function geomBbox(input: BboxInput): GeomBounds | null {
  const box: GeomBounds = [Infinity, Infinity, -Infinity, -Infinity];
  extendBoxFromInput(input, box);
  return box[0] <= box[2] && box[1] <= box[3] ? box : null;
}

function polylineLengthMeters(coords: Position[]): number {
  let total = 0;
  let prev: Position | null = null;
  for (let i = 0; i < coords.length; i++) {
    const p = coords[i];
    if (!isValidPosition(p)) continue;
    if (prev) {
      total += haversineMeters(prev[0]!, prev[1]!, p[0]!, p[1]!);
    }
    prev = p;
  }
  return total;
}

/** Geodesic length in metres (Haversine, `R = 6371008.8 m`) for LineString/MultiLineString; 0 otherwise. */
export function geomLengthMeters(
  geom: GeomInput | FeatureCollection | null | undefined,
): number {
  if (!geom) return 0;
  if (geom.type === "FeatureCollection") {
    let total = 0;
    for (const f of geom.features) total += geomLengthMeters(f);
    return total;
  }
  const g = geom.type === "Feature" ? geom.geometry : geom;
  if (!g) return 0;
  switch (g.type) {
    case "GeometryCollection": {
      let total = 0;
      for (const child of g.geometries) total += geomLengthMeters(child);
      return total;
    }
    case "LineString":
      return Array.isArray(g.coordinates)
        ? polylineLengthMeters(g.coordinates)
        : 0;
    case "MultiLineString": {
      if (!Array.isArray(g.coordinates)) return 0;
      let total = 0;
      for (const line of g.coordinates) {
        if (Array.isArray(line)) total += polylineLengthMeters(line);
      }
      return total;
    }
    default:
      return 0;
  }
}

/** Exact spherical lower bound on Haversine distance (m) from (lon, lat) to AABB `[w, s, e, n]`. */
function minHaversineToBounds(
  lon: number,
  lat: number,
  b: GeomBounds,
): number {
  const inLon = lon >= b[0] && lon <= b[2];
  const inLat = lat >= b[1] && lat <= b[3];
  if (inLon && inLat) return 0;
  if (inLon) {
    const cLat = lat < b[1] ? b[1] : lat > b[3] ? b[3] : lat;
    return EARTH_RADIUS_M * Math.abs(lat - cLat) * DEG_TO_RAD;
  }
  const cLon = Math.abs(lon - b[0]) <= Math.abs(lon - b[2]) ? b[0] : b[2];
  const dLon = Math.abs(lon - cLon) * DEG_TO_RAD;
  if (dLon >= Math.PI * 0.5) {
    const ds = haversineMeters(lon, lat, cLon, b[1]);
    const dn = haversineMeters(lon, lat, cLon, b[3]);
    return ds < dn ? ds : dn;
  }
  const latR = lat * DEG_TO_RAD;
  const optLatDeg = Math.atan(Math.tan(latR) / Math.cos(dLon)) / DEG_TO_RAD;
  const cLat = optLatDeg < b[1] ? b[1] : optLatDeg > b[3] ? b[3] : optLatDeg;
  return haversineMeters(lon, lat, cLon, cLat);
}

/** Exact great-circle minor-arc closest distance (m) from P(pLon, pLat) to arc A->B, matching `crates/spatial/src/measure.rs`. */
function closestDistanceToSphericalSegmentMeters(
  pLon: number,
  pLat: number,
  aLon: number,
  aLat: number,
  bLon: number,
  bLat: number,
): number {
  const pLo = pLon * DEG_TO_RAD;
  const pLa = pLat * DEG_TO_RAD;
  const cpLa = Math.cos(pLa);
  const px = cpLa * Math.cos(pLo);
  const py = cpLa * Math.sin(pLo);
  const pz = Math.sin(pLa);

  const aLo = aLon * DEG_TO_RAD;
  const aLa = aLat * DEG_TO_RAD;
  const caLa = Math.cos(aLa);
  const ax = caLa * Math.cos(aLo);
  const ay = caLa * Math.sin(aLo);
  const az = Math.sin(aLa);

  const bLo = bLon * DEG_TO_RAD;
  const bLa = bLat * DEG_TO_RAD;
  const cbLa = Math.cos(bLa);
  const bx = cbLa * Math.cos(bLo);
  const by = cbLa * Math.sin(bLo);
  const bz = Math.sin(bLa);

  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const nLen2 = nx * nx + ny * ny + nz * nz;
  if (nLen2 < 1e-24) {
    return haversineMeters(pLon, pLat, aLon, aLat);
  }
  const invN = 1 / Math.sqrt(nLen2);
  const nhx = nx * invN;
  const nhy = ny * invN;
  const nhz = nz * invN;
  const pDotN = px * nhx + py * nhy + pz * nhz;
  const qx = px - pDotN * nhx;
  const qy = py - pDotN * nhy;
  const qz = pz - pDotN * nhz;
  const qLen2 = qx * qx + qy * qy + qz * qz;
  if (qLen2 > 1e-24) {
    const invQ = 1 / Math.sqrt(qLen2);
    const qhx = qx * invQ;
    const qhy = qy * invQ;
    const qhz = qz * invQ;
    const c1 =
      (ay * qhz - az * qhy) * nx +
      (az * qhx - ax * qhz) * ny +
      (ax * qhy - ay * qhx) * nz;
    const c2 =
      (qhy * bz - qhz * by) * nx +
      (qhz * bx - qhx * bz) * ny +
      (qhx * by - qhy * bx) * nz;
    if (c1 >= 0 && c2 >= 0) {
      const lat = Math.asin(Math.max(-1, Math.min(1, qhz))) / DEG_TO_RAD;
      const lon = Math.atan2(qhy, qhx) / DEG_TO_RAD;
      return haversineMeters(pLon, pLat, lon, lat);
    }
  }
  const da = haversineMeters(pLon, pLat, aLon, aLat);
  const db = haversineMeters(pLon, pLat, bLon, bLat);
  return da <= db ? da : db;
}

interface SegmentChunk {
  box: GeomBounds;
  coords: Position[];
  start: number;
  end: number; // inclusive last vertex index; segments are i -> i+1 for i in [start, end)
  closeToFirst?: boolean;
}

const DISTANCE_CHUNK_EDGES = 16;

function appendLineChunks(
  coords: Position[],
  closedRing: boolean,
  chunks: SegmentChunk[],
): void {
  const n = coords.length;
  if (n < 2) return;
  const needsClosing =
    closedRing &&
    (coords[0]![0] !== coords[n - 1]![0] || coords[0]![1] !== coords[n - 1]![1]);
  for (let start = 0; start < n - 1; start += DISTANCE_CHUNK_EDGES) {
    const end = Math.min(n - 1, start + DISTANCE_CHUNK_EDGES);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxSpan = 0;
    for (let i = start; i <= end; i++) {
      const p = coords[i]!;
      const x = p[0]!;
      const y = p[1]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (i > start) {
        const prev = coords[i - 1]!;
        const span = Math.abs(x - prev[0]!) + Math.abs(y - prev[1]!);
        if (span > maxSpan) maxSpan = span;
      }
    }
    const closeThis = needsClosing && end === n - 1;
    if (closeThis) {
      const first = coords[0]!;
      const last = coords[n - 1]!;
      const fx = first[0]!;
      const fy = first[1]!;
      if (fx < minX) minX = fx;
      if (fy < minY) minY = fy;
      if (fx > maxX) maxX = fx;
      if (fy > maxY) maxY = fy;
      const span = Math.abs(fx - last[0]!) + Math.abs(fy - last[1]!);
      if (span > maxSpan) maxSpan = span;
    }
    chunks.push({
      box: [
        minX,
        Math.max(-90, minY - maxSpan),
        maxX,
        Math.min(90, maxY + maxSpan),
      ],
      coords,
      start,
      end,
      ...(closeThis ? { closeToFirst: true } : {}),
    });
  }
}

function collectBoundaryData(parts: PrimitiveGeometry[]): {
  vertices: Position[];
  chunks: SegmentChunk[];
  isolatedPoints: Position[];
} {
  const vertices: Position[] = [];
  const chunks: SegmentChunk[] = [];
  const isolatedPoints: Position[] = [];
  for (const g of parts) {
    switch (g.type) {
      case "Point":
        vertices.push(g.coordinates);
        isolatedPoints.push(g.coordinates);
        break;
      case "MultiPoint":
        for (const p of g.coordinates) {
          vertices.push(p);
          isolatedPoints.push(p);
        }
        break;
      case "LineString":
        for (const p of g.coordinates) vertices.push(p);
        appendLineChunks(g.coordinates, false, chunks);
        break;
      case "MultiLineString":
        for (const line of g.coordinates) {
          for (const p of line) vertices.push(p);
          appendLineChunks(line, false, chunks);
        }
        break;
      case "Polygon":
        for (const ring of g.coordinates) {
          for (const p of ring) vertices.push(p);
          appendLineChunks(ring, true, chunks);
        }
        break;
      case "MultiPolygon":
        for (const poly of g.coordinates) {
          for (const ring of poly) {
            for (const p of ring) vertices.push(p);
            appendLineChunks(ring, true, chunks);
          }
        }
        break;
    }
  }
  return { vertices, chunks, isolatedPoints };
}

function minDistancePointToChunks(
  lon: number,
  lat: number,
  chunks: SegmentChunk[],
  isolatedPoints: Position[],
  best: number,
): number {
  for (let i = 0; i < isolatedPoints.length; i++) {
    const p = isolatedPoints[i]!;
    const d = haversineMeters(lon, lat, p[0]!, p[1]!);
    if (d < best) {
      best = d;
      if (best === 0) return 0;
    }
  }
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c]!;
    if (minHaversineToBounds(lon, lat, chunk.box) >= best) continue;
    const coords = chunk.coords;
    for (let i = chunk.start; i < chunk.end; i++) {
      const a = coords[i]!;
      const b = coords[i + 1]!;
      const d = closestDistanceToSphericalSegmentMeters(
        lon,
        lat,
        a[0]!,
        a[1]!,
        b[0]!,
        b[1]!,
      );
      if (d < best) {
        best = d;
        if (best === 0) return 0;
      }
    }
    if (chunk.closeToFirst) {
      const a = coords[chunk.end]!;
      const b = coords[0]!;
      const d = closestDistanceToSphericalSegmentMeters(
        lon,
        lat,
        a[0]!,
        a[1]!,
        b[0]!,
        b[1]!,
      );
      if (d < best) {
        best = d;
        if (best === 0) return 0;
      }
    }
  }
  return best;
}

function toGeomInput(
  input: DistanceInput | null | undefined,
): GeomInput | null {
  if (!input) return null;
  if (Array.isArray(input)) {
    return isValidPosition(input)
      ? { type: "Point", coordinates: [input[0]!, input[1]!] }
      : null;
  }
  return input;
}

/** Shortest spherical distance in metres (`R = 6371008.8 m`) between positions, Features, or Geometries. Returns 0 when intersecting, `Infinity` for empty inputs. */
export function geomDistanceMeters(
  a: DistanceInput | null | undefined,
  b: DistanceInput | null | undefined,
): number {
  const posA = extractPosition(a as PointInput);
  const posB = extractPosition(b as PointInput);
  if (posA && posB) {
    return haversineMeters(posA[0], posA[1], posB[0], posB[1]);
  }
  const ga = toGeomInput(a);
  const gb = toGeomInput(b);
  const partsA = flattenSanitizedGeometries(ga);
  if (!partsA.length) return Infinity;
  const partsB = flattenSanitizedGeometries(gb);
  if (!partsB.length) return Infinity;

  if (posA) {
    for (const part of partsB) {
      if (
        (part.type === "Polygon" || part.type === "MultiPolygon") &&
        geomPointInPolygon(posA, part)
      ) {
        return 0;
      }
    }
    const dataB = collectBoundaryData(partsB);
    return minDistancePointToChunks(
      posA[0],
      posA[1],
      dataB.chunks,
      dataB.isolatedPoints,
      Infinity,
    );
  }
  if (posB) {
    for (const part of partsA) {
      if (
        (part.type === "Polygon" || part.type === "MultiPolygon") &&
        geomPointInPolygon(posB, part)
      ) {
        return 0;
      }
    }
    const dataA = collectBoundaryData(partsA);
    return minDistancePointToChunks(
      posB[0],
      posB[1],
      dataA.chunks,
      dataA.isolatedPoints,
      Infinity,
    );
  }

  if (geomIntersects(ga, gb)) return 0;

  const dataA = collectBoundaryData(partsA);
  const dataB = collectBoundaryData(partsB);
  if (!dataA.vertices.length || !dataB.vertices.length) return Infinity;

  // Seed upper bound from representative vertices so chunk bbox pruning engages immediately.
  let best = haversineMeters(
    dataA.vertices[0]![0]!,
    dataA.vertices[0]![1]!,
    dataB.vertices[0]![0]!,
    dataB.vertices[0]![1]!,
  );
  if (best === 0) return 0;

  for (let i = 0; i < dataA.vertices.length; i++) {
    const v = dataA.vertices[i]!;
    best = minDistancePointToChunks(
      v[0]!,
      v[1]!,
      dataB.chunks,
      dataB.isolatedPoints,
      best,
    );
    if (best === 0) return 0;
  }
  if (dataA.chunks.length > 0) {
    for (let i = 0; i < dataB.vertices.length; i++) {
      const v = dataB.vertices[i]!;
      best = minDistancePointToChunks(v[0]!, v[1]!, dataA.chunks, [], best);
      if (best === 0) return 0;
    }
  }
  return best;
}

interface CachedWithinIndex {
  key: string;
  index: InstanceType<SpatialWasm["WasmSpatialIndex"]>;
  bytes: number;
}

const WITHIN_CACHE_MAX_ENTRIES = 4;
const WITHIN_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const withinIndexCache: CachedWithinIndex[] = [];
let withinCacheBytes = 0;

function getOrCreateWithinIndex(
  wasm: SpatialWasm,
  outerGeoms: PrimitiveGeometry[],
): { index: InstanceType<SpatialWasm["WasmSpatialIndex"]>; temporary: boolean } {
  const outerJson = JSON.stringify(outerGeoms);
  const bytes = outerJson.length;
  for (let i = withinIndexCache.length - 1; i >= 0; i--) {
    const entry = withinIndexCache[i]!;
    if (entry.key === outerJson) {
      if (i !== withinIndexCache.length - 1) {
        withinIndexCache.splice(i, 1);
        withinIndexCache.push(entry);
      }
      return { index: entry.index, temporary: false };
    }
  }
  const idsJson = JSON.stringify(outerGeoms.map((_, idx) => `o${idx}`));
  const index = new wasm.WasmSpatialIndex(outerJson, idsJson);
  if (bytes > WITHIN_CACHE_MAX_BYTES) {
    return { index, temporary: true };
  }
  while (
    withinIndexCache.length >= WITHIN_CACHE_MAX_ENTRIES ||
    (withinIndexCache.length > 0 &&
      withinCacheBytes + bytes > WITHIN_CACHE_MAX_BYTES)
  ) {
    const evicted = withinIndexCache.shift()!;
    withinCacheBytes -= evicted.bytes;
    evicted.index.free();
  }
  withinIndexCache.push({ key: outerJson, index, bytes });
  withinCacheBytes += bytes;
  return { index, temporary: false };
}

function unionPrimitiveBoxes(parts: PrimitiveGeometry[]): GeomBounds {
  const box: GeomBounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < parts.length; i++) {
    const b = primitiveBox(parts[i]!);
    if (b[0] < box[0]) box[0] = b[0];
    if (b[1] < box[1]) box[1] = b[1];
    if (b[2] > box[2]) box[2] = b[2];
    if (b[3] > box[3]) box[3] = b[3];
  }
  return box;
}

/** Exact OGC DE-9IM `Within` predicate with fast bounding-box pre-check and full polygon-hole support via Rust/WASM. */
export function geomWithin(
  inner: GeomInput | Position | null | undefined,
  outer: GeomInput | null | undefined,
): boolean {
  const innerGeom = toGeomInput(inner);
  const partsInner = flattenSanitizedGeometries(innerGeom);
  if (!partsInner.length) return false;
  const partsOuter = flattenSanitizedGeometries(outer);
  if (!partsOuter.length) return false;

  const boxInner = unionPrimitiveBoxes(partsInner);
  const boxOuter = unionPrimitiveBoxes(partsOuter);
  if (
    boxInner[0] < boxOuter[0] ||
    boxInner[2] > boxOuter[2] ||
    boxInner[1] < boxOuter[1] ||
    boxInner[3] > boxOuter[3]
  ) {
    return false;
  }

  let normalizedOuter = partsOuter;
  if (
    partsOuter.length > 1 &&
    partsOuter.every(
      (p) => p.type === "Polygon" || p.type === "MultiPolygon",
    )
  ) {
    const polys: Position[][][] = [];
    for (const p of partsOuter) {
      if (p.type === "Polygon") polys.push(p.coordinates);
      else if (p.type === "MultiPolygon") {
        for (const sub of p.coordinates) polys.push(sub);
      }
    }
    normalizedOuter = [{ type: "MultiPolygon", coordinates: polys }];
  }

  const wasm = ensureSpatialWasmSync();
  const { index, temporary } = getOrCreateWithinIndex(wasm, normalizedOuter);
  try {
    const res = JSON.parse(
      index.spatial_filter(
        JSON.stringify(partsInner),
        JSON.stringify(partsInner.map((_, idx) => `i${idx}`)),
        "within",
        0,
        false,
        false,
      ),
    ) as { matchedIndices: number[] };
    return res.matchedIndices.length === partsInner.length;
  } finally {
    if (temporary) index.free();
  }
}

/** Exact OGC DE-9IM `Contains` predicate (`geomContains(outer, inner) === geomWithin(inner, outer)`). */
export function geomContains(
  outer: GeomInput | null | undefined,
  inner: GeomInput | Position | null | undefined,
): boolean {
  return geomWithin(inner, outer);
}

function dedupConsecutivePositions(raw: Position[]): Position[] {
  const out: Position[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    if (!isValidPosition(p)) continue;
    const prev = out.length > 0 ? out[out.length - 1]! : null;
    if (prev && prev[0] === p[0] && prev[1] === p[1]) continue;
    out.push(p.length > 2 ? [...p] : [p[0]!, p[1]!]);
  }
  return out;
}

function extractLineSegments(
  item:
    | Geometry
    | Feature
    | Position[]
    | { geometry?: Geometry | null }
    | null
    | undefined,
  out: Position[][],
): void {
  if (!item) return;
  if (Array.isArray(item)) {
    const clean = dedupConsecutivePositions(item);
    if (clean.length >= 2) out.push(clean);
    return;
  }
  if (typeof item !== "object") return;
  const geom =
    "type" in item && item.type === "Feature"
      ? item.geometry
      : "geometry" in item && item.geometry
        ? item.geometry
        : (item as Geometry);
  if (!geom) return;
  switch (geom.type) {
    case "GeometryCollection":
      if (Array.isArray(geom.geometries)) {
        for (const child of geom.geometries) extractLineSegments(child, out);
      }
      return;
    case "LineString":
      if (Array.isArray(geom.coordinates)) {
        const clean = dedupConsecutivePositions(geom.coordinates);
        if (clean.length >= 2) out.push(clean);
      }
      return;
    case "MultiLineString":
      if (Array.isArray(geom.coordinates)) {
        for (const line of geom.coordinates) {
          if (Array.isArray(line)) {
            const clean = dedupConsecutivePositions(line);
            if (clean.length >= 2) out.push(clean);
          }
        }
      }
      return;
  }
}

interface StitchEndpoint {
  epId: number;
  segIdx: number;
  lon: number;
  lat: number;
  dirX: number;
  dirY: number;
}

interface StitchCandidate {
  epA: number;
  epB: number;
  dist: number;
  exact: boolean;
  alignDot: number;
}

function outwardUnitDir(from: Position, next: Position): [number, number] {
  const cosLat = Math.max(0.01, Math.cos(from[1]! * DEG_TO_RAD));
  const dx = (next[0]! - from[0]!) * cosLat;
  const dy = next[1]! - from[1]!;
  const len = Math.hypot(dx, dy);
  return len > 1e-15 ? [dx / len, dy / len] : [0, 0];
}

/**
 * Chains oriented or unoriented line segments end-to-end across gaps `<= maxGapMeters` (default 50 m).
 * Prioritizes exact shared endpoints before fuzzy gap bridges, favors smooth continuation at junctions,
 * prevents cycles via Union-Find, and returns chains ordered longest-first with bridged gap diagnostics.
 */
export function geomStitchLines(
  lines: ReadonlyArray<
    | Geometry
    | Feature
    | Position[]
    | { geometry?: Geometry | null }
    | null
    | undefined
  >,
  maxGapMeters = 50,
): StitchLinesResult {
  const segments: Position[][] = [];
  if (Array.isArray(lines)) {
    for (let i = 0; i < lines.length; i++) {
      extractLineSegments(lines[i], segments);
    }
  }
  const n = segments.length;
  if (n === 0) {
    return {
      lines: [],
      segmentsIn: 0,
      chainsOut: 0,
      totalMeters: 0,
      maxGapMeters: 0,
      gaps: [],
    };
  }

  const threshold =
    Number.isFinite(maxGapMeters) && maxGapMeters >= 0 ? maxGapMeters : 50;

  const openEndpoints: StitchEndpoint[] = [];
  let minLon = Infinity;
  let maxLon = -Infinity;
  let maxAbsLat = 0;

  for (let s = 0; s < n; s++) {
    const seg = segments[s]!;
    const first = seg[0]!;
    const last = seg[seg.length - 1]!;
    const isClosedRing =
      seg.length >= 4 &&
      haversineMeters(first[0]!, first[1]!, last[0]!, last[1]!) <=
        EXACT_STITCH_EPS_M;
    if (isClosedRing) continue;

    const [sx, sy] = outwardUnitDir(first, seg[1]!);
    const [ex, ey] = outwardUnitDir(last, seg[seg.length - 2]!);
    openEndpoints.push(
      {
        epId: s * 2,
        segIdx: s,
        lon: first[0]!,
        lat: first[1]!,
        dirX: sx,
        dirY: sy,
      },
      {
        epId: s * 2 + 1,
        segIdx: s,
        lon: last[0]!,
        lat: last[1]!,
        dirX: ex,
        dirY: ey,
      },
    );
    if (first[0]! < minLon) minLon = first[0]!;
    if (first[0]! > maxLon) maxLon = first[0]!;
    if (last[0]! < minLon) minLon = last[0]!;
    if (last[0]! > maxLon) maxLon = last[0]!;
    const absA = Math.abs(first[1]!);
    const absB = Math.abs(last[1]!);
    if (absA > maxAbsLat) maxAbsLat = absA;
    if (absB > maxAbsLat) maxAbsLat = absB;
  }

  const candidates: StitchCandidate[] = [];
  const epCount = openEndpoints.length;
  const pushCandidate = (a: StitchEndpoint, b: StitchEndpoint, dist: number) => {
    const epA = a.epId < b.epId ? a.epId : b.epId;
    const epB = a.epId < b.epId ? b.epId : a.epId;
    candidates.push({
      epA,
      epB,
      dist,
      exact: dist <= EXACT_STITCH_EPS_M,
      alignDot: a.dirX * b.dirX + a.dirY * b.dirY,
    });
  };

  if (threshold === 0) {
    const exactBuckets = new Map<string, StitchEndpoint[]>();
    for (let i = 0; i < epCount; i++) {
      const ep = openEndpoints[i]!;
      const key = `${ep.lon},${ep.lat}`;
      let bucket = exactBuckets.get(key);
      if (!bucket) {
        bucket = [];
        exactBuckets.set(key, bucket);
      }
      for (let j = 0; j < bucket.length; j++) {
        const other = bucket[j]!;
        if (other.segIdx === ep.segIdx) continue;
        pushCandidate(other, ep, 0);
      }
      bucket.push(ep);
    }
  } else if (
    epCount > 128 &&
    threshold < 500_000 &&
    maxAbsLat <= 85 &&
    maxLon - minLon <= 180
  ) {
    const cellLat = Math.max(threshold / 111_000, 1e-6) * 1.05;
    const cellLon =
      cellLat / Math.max(0.05, Math.cos(maxAbsLat * DEG_TO_RAD));
    const grid = new Map<string, StitchEndpoint[]>();
    for (let i = 0; i < epCount; i++) {
      const ep = openEndpoints[i]!;
      const cx = Math.floor(ep.lon / cellLon);
      const cy = Math.floor(ep.lat / cellLat);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = grid.get(`${cx + dx},${cy + dy}`);
          if (!bucket) continue;
          for (let j = 0; j < bucket.length; j++) {
            const other = bucket[j]!;
            if (other.segIdx === ep.segIdx) continue;
            const d = haversineMeters(ep.lon, ep.lat, other.lon, other.lat);
            if (d <= threshold) pushCandidate(other, ep, d);
          }
        }
      }
      const key = `${cx},${cy}`;
      let home = grid.get(key);
      if (!home) {
        home = [];
        grid.set(key, home);
      }
      home.push(ep);
    }
  } else {
    const maxDLat = (threshold / 111_000) * 1.05 + 1e-9;
    for (let i = 0; i < epCount; i++) {
      const a = openEndpoints[i]!;
      for (let j = i + 1; j < epCount; j++) {
        const b = openEndpoints[j]!;
        if (a.segIdx === b.segIdx) continue;
        if (Math.abs(a.lat - b.lat) > maxDLat) continue;
        const d = haversineMeters(a.lon, a.lat, b.lon, b.lat);
        if (d <= threshold) pushCandidate(a, b, d);
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (!a.exact) {
      const dd = a.dist - b.dist;
      if (Math.abs(dd) > 1e-6) return dd;
    }
    const da = a.alignDot - b.alignDot;
    if (Math.abs(da) > 1e-9) return da;
    if (a.epA !== b.epA) return a.epA - b.epA;
    return a.epB - b.epB;
  });

  const partner = new Int32Array(n * 2).fill(-1);
  const edgeGap = new Float64Array(n * 2);
  const ufParent = new Int32Array(n);
  for (let i = 0; i < n; i++) ufParent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (ufParent[r] !== r) r = ufParent[r]!;
    let cur = x;
    while (cur !== r) {
      const next = ufParent[cur]!;
      ufParent[cur] = r;
      cur = next;
    }
    return r;
  };

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    if (partner[c.epA] !== -1 || partner[c.epB] !== -1) continue;
    const rA = find(c.epA >> 1);
    const rB = find(c.epB >> 1);
    if (rA === rB) continue;
    ufParent[rB] = rA;
    partner[c.epA] = c.epB;
    partner[c.epB] = c.epA;
    if (!c.exact) {
      edgeGap[c.epA] = c.dist;
      edgeGap[c.epB] = c.dist;
    }
  }

  const visited = new Uint8Array(n);
  const built: Array<{
    coords: Position[];
    lengthMeters: number;
    firstSeg: number;
    gaps: StitchGap[];
  }> = [];

  const walkChain = (startSeg: number, startEp: number) => {
    const coords: Position[] = [];
    const chainGaps: StitchGap[] = [];
    let curSeg = startSeg;
    let enterEp = startEp;
    let firstSeg = startSeg;

    while (true) {
      visited[curSeg] = 1;
      if (curSeg < firstSeg) firstSeg = curSeg;
      const seg = segments[curSeg]!;
      const forward = enterEp === curSeg * 2;
      const exitEp = forward ? curSeg * 2 + 1 : curSeg * 2;

      if (coords.length === 0) {
        if (forward) {
          for (let i = 0; i < seg.length; i++) coords.push([...seg[i]!]);
        } else {
          for (let i = seg.length - 1; i >= 0; i--) coords.push([...seg[i]!]);
        }
      } else {
        const gapM = edgeGap[enterEp]!;
        if (gapM > EXACT_STITCH_EPS_M) {
          const fromPos = coords[coords.length - 1]!;
          const nextFirst = forward ? seg[0]! : seg[seg.length - 1]!;
          chainGaps.push({
            meters: gapM,
            from: [fromPos[0]!, fromPos[1]!],
            to: [nextFirst[0]!, nextFirst[1]!],
          });
          if (forward) {
            for (let i = 0; i < seg.length; i++) coords.push([...seg[i]!]);
          } else {
            for (let i = seg.length - 1; i >= 0; i--) coords.push([...seg[i]!]);
          }
        } else {
          // Exact shared endpoint: skip duplicate joining vertex.
          if (forward) {
            for (let i = 1; i < seg.length; i++) coords.push([...seg[i]!]);
          } else {
            for (let i = seg.length - 2; i >= 0; i--) coords.push([...seg[i]!]);
          }
        }
      }

      const nextEnter = partner[exitEp]!;
      if (nextEnter === -1) break;
      const nextSeg = nextEnter >> 1;
      if (visited[nextSeg]) break;
      curSeg = nextSeg;
      enterEp = nextEnter;
    }

    built.push({
      coords,
      lengthMeters: polylineLengthMeters(coords),
      firstSeg,
      gaps: chainGaps,
    });
  };

  for (let s = 0; s < n; s++) {
    if (visited[s]) continue;
    const startFree = partner[s * 2] === -1;
    const endFree = partner[s * 2 + 1] === -1;
    if (startFree) {
      walkChain(s, s * 2);
    } else if (endFree) {
      walkChain(s, s * 2 + 1);
    }
  }
  for (let s = 0; s < n; s++) {
    if (!visited[s]) walkChain(s, s * 2);
  }

  built.sort(
    (a, b) => b.lengthMeters - a.lengthMeters || a.firstSeg - b.firstSeg,
  );

  const outLines: Position[][] = [];
  const allGaps: StitchGap[] = [];
  let totalMeters = 0;
  let largestGap = 0;
  for (let i = 0; i < built.length; i++) {
    const ch = built[i]!;
    outLines.push(ch.coords);
    totalMeters += ch.lengthMeters;
    for (let g = 0; g < ch.gaps.length; g++) {
      const gap = ch.gaps[g]!;
      allGaps.push(gap);
      if (gap.meters > largestGap) largestGap = gap.meters;
    }
  }

  return {
    lines: outLines,
    segmentsIn: n,
    chainsOut: outLines.length,
    totalMeters,
    maxGapMeters: largestGap,
    gaps: allGaps,
  };
}

function pointToSegmentDistSqMeters(
  p: Position,
  a: Position,
  b: Position,
): number {
  const cosLat = Math.cos(0.5 * (a[1]! + b[1]!) * DEG_TO_RAD);
  const scaleX = METERS_PER_DEG_LAT * cosLat;
  const px = (p[0]! - a[0]!) * scaleX;
  const py = (p[1]! - a[1]!) * METERS_PER_DEG_LAT;
  const dx = (b[0]! - a[0]!) * scaleX;
  const dy = (b[1]! - a[1]!) * METERS_PER_DEG_LAT;
  const segLenSq = dx * dx + dy * dy;
  if (segLenSq <= 1e-18) {
    return px * px + py * py;
  }
  let t = (px * dx + py * dy) / segLenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const ex = px - t * dx;
  const ey = py - t * dy;
  return ex * ex + ey * ey;
}

function simplifyCoordsDP(coords: Position[], toleranceMeters: number): Position[] {
  const n = coords.length;
  if (n <= 2 || !Number.isFinite(toleranceMeters) || toleranceMeters <= 0) {
    return coords.map((p) => [...p]);
  }
  const tolSq = toleranceMeters * toleranceMeters;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: number[] = [0, n - 1];

  while (stack.length > 0) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    if (end - start <= 1) continue;
    const a = coords[start]!;
    const b = coords[end]!;
    let maxDistSq = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const dSq = pointToSegmentDistSqMeters(coords[i]!, a, b);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        maxIdx = i;
      }
    }
    if (maxDistSq > tolSq && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push(start, maxIdx, maxIdx, end);
    }
  }

  const out: Position[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push([...coords[i]!]);
  }
  return out;
}

function simplifyRingDP(
  ring: Position[],
  toleranceMeters: number,
  isExterior: boolean,
): Position[] | null {
  if (ring.length < 4) {
    return isExterior ? ring.map((p) => [...p]) : null;
  }
  const simplified = simplifyCoordsDP(ring, toleranceMeters);
  if (simplified.length >= 4) {
    simplified[simplified.length - 1] = [...simplified[0]!];
    return simplified;
  }
  if (!isExterior) return null;

  // Preserve a non-degenerate triangle for exterior rings even under aggressive tolerance.
  const n = ring.length;
  const p0 = ring[0]!;
  let idxA = 1;
  let maxA = -1;
  for (let i = 1; i < n - 1; i++) {
    const dSq = pointToSegmentDistSqMeters(ring[i]!, p0, p0);
    if (dSq > maxA) {
      maxA = dSq;
      idxA = i;
    }
  }
  let idxB = idxA === 1 ? 2 : 1;
  let maxB = -1;
  const pA = ring[idxA]!;
  for (let i = 1; i < n - 1; i++) {
    if (i === idxA) continue;
    const dSq = pointToSegmentDistSqMeters(ring[i]!, p0, pA);
    if (dSq > maxB) {
      maxB = dSq;
      idxB = i;
    }
  }
  const firstIdx = Math.min(idxA, idxB);
  const secondIdx = Math.max(idxA, idxB);
  return [
    [...p0],
    [...ring[firstIdx]!],
    [...ring[secondIdx]!],
    [...p0],
  ];
}

function simplifyPolygonRings(
  rings: Position[][],
  toleranceMeters: number,
): Position[][] {
  if (!rings.length) return [];
  const out: Position[][] = [];
  const ext = simplifyRingDP(rings[0]!, toleranceMeters, true);
  if (ext) out.push(ext);
  for (let i = 1; i < rings.length; i++) {
    const hole = simplifyRingDP(rings[i]!, toleranceMeters, false);
    if (hole) out.push(hole);
  }
  return out;
}

/** Metric Douglas-Peucker simplification preserving LineString, Polygon, Multi*, and GeometryCollection structure. */
export function geomSimplify(
  geom: Geometry | Feature,
  toleranceMeters: number,
): Geometry {
  const g = geom && geom.type === "Feature" ? geom.geometry : geom;
  if (!g) {
    throw new Error("Invalid geometry for geomSimplify");
  }
  const tol =
    Number.isFinite(toleranceMeters) && toleranceMeters > 0
      ? toleranceMeters
      : 0;
  switch (g.type) {
    case "Point":
      return { type: "Point", coordinates: [...g.coordinates] };
    case "MultiPoint":
      return {
        type: "MultiPoint",
        coordinates: g.coordinates.map((p) => [...p]),
      };
    case "LineString":
      return {
        type: "LineString",
        coordinates: simplifyCoordsDP(g.coordinates, tol),
      };
    case "MultiLineString":
      return {
        type: "MultiLineString",
        coordinates: g.coordinates.map((line) => simplifyCoordsDP(line, tol)),
      };
    case "Polygon":
      return {
        type: "Polygon",
        coordinates: simplifyPolygonRings(g.coordinates, tol),
      };
    case "MultiPolygon":
      return {
        type: "MultiPolygon",
        coordinates: g.coordinates.map((poly) =>
          simplifyPolygonRings(poly, tol),
        ),
      };
    case "GeometryCollection":
      return {
        type: "GeometryCollection",
        geometries: g.geometries.map((child) => geomSimplify(child, tol)),
      };
  }
}
