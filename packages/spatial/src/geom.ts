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
import { ensureSpatialWasmSync } from "./wasm";

export type GeomBounds = [number, number, number, number];
export type SurfaceGeometry = Polygon | MultiPolygon;
export type SurfaceInput = SurfaceGeometry | Feature<SurfaceGeometry>;
export type PointInput = Position | Point | Feature<Point>;
export type GeomInput = Geometry | Feature;
export type PrimitiveGeometry = Exclude<
  Geometry,
  { type: "GeometryCollection" }
>;

/** Mean Earth radius in metres, matching Turf's Haversine formula and `crates/spatial/src/measure.rs`. */
const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;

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
  const dLat = (pb[1] - pa[1]) * DEG_TO_RAD;
  const dLon = (pb[0] - pa[0]) * DEG_TO_RAD;
  const lat1 = pa[1] * DEG_TO_RAD;
  const lat2 = pb[1] * DEG_TO_RAD;
  const sinLat = Math.sin(dLat * 0.5);
  const sinLon = Math.sin(dLon * 0.5);
  const h =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  const meters =
    2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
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
