/** Optional metadata travels with exported geometry, independently of OSM tags. */
export interface GeometryPrecision {
  schema: "generalized-geometry-v1";
  method: "visvalingam-whyatt" | "douglas-peucker";
  projection: "EPSG:3857";
  areaTolerance?: number;
  distanceTolerance?: number;
  sourceRetained?: boolean;
  maxZoom: number;
  coverageTopology: "per-feature";
}
export function geometryPrecision(
  value: unknown,
): GeometryPrecision | undefined {
  if (value === undefined) return;
  const p = value as GeometryPrecision;
  if (
    !p ||
    p.schema !== "generalized-geometry-v1" ||
    !["visvalingam-whyatt", "douglas-peucker"].includes(p.method) ||
    p.projection !== "EPSG:3857" ||
    !(p.method === "visvalingam-whyatt"
      ? Number.isFinite(p.areaTolerance) &&
        p.areaTolerance! > 0 &&
        p.distanceTolerance === undefined
      : Number.isFinite(p.distanceTolerance) &&
        p.distanceTolerance! > 0 &&
        p.areaTolerance === undefined) ||
    (p.sourceRetained !== undefined && typeof p.sourceRetained !== "boolean") ||
    !Number.isInteger(p.maxZoom) ||
    p.maxZoom < 0 ||
    p.maxZoom > 6 ||
    p.coverageTopology !== "per-feature"
  )
    throw new Error("Invalid generalized geometry precision");
  return {
    schema: p.schema,
    method: p.method,
    projection: p.projection,
    ...(p.method === "visvalingam-whyatt"
      ? { areaTolerance: p.areaTolerance }
      : { distanceTolerance: p.distanceTolerance }),
    maxZoom: p.maxZoom,
    coverageTopology: p.coverageTopology,
    ...(p.sourceRetained === undefined
      ? {}
      : { sourceRetained: p.sourceRetained }),
  };
}
