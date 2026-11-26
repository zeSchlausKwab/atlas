import type { FeatureCollection, Geometry, Position } from "geojson";

export function validateDrawing(
  value: unknown,
): asserts value is FeatureCollection {
  const fc = value as FeatureCollection;
  if (!fc || fc.type !== "FeatureCollection" || !Array.isArray(fc.features))
    throw new Error("Drawing must be a FeatureCollection");
  const position = (p: Position) => {
    if (
      !Array.isArray(p) ||
      p.length !== 2 ||
      !p.every(Number.isFinite) ||
      Math.abs(p[0]!) > 180 ||
      Math.abs(p[1]!) > 85
    )
      throw new Error("Invalid drawing coordinates");
  };
  const line = (p: Position[], min = 2) => {
    if (!Array.isArray(p) || p.length < min)
      throw new Error("Invalid drawing line");
    p.forEach(position);
  };
  const polygon = (rings: Position[][]) => {
    if (!Array.isArray(rings) || !rings.length)
      throw new Error("Invalid drawing polygon");
    for (const ring of rings) {
      line(ring, 4);
      if (ring[0]![0] !== ring.at(-1)![0] || ring[0]![1] !== ring.at(-1)![1])
        throw new Error("Polygon rings must be closed");
    }
  };
  for (const f of fc.features) {
    if (f?.type !== "Feature" || !f.geometry)
      throw new Error("Invalid drawing feature");
    const g = f.geometry;
    switch (g.type) {
      case "Point":
        position(g.coordinates);
        break;
      case "MultiPoint":
        if (!Array.isArray(g.coordinates)) throw new Error("Invalid points");
        g.coordinates.forEach(position);
        break;
      case "LineString":
        line(g.coordinates);
        break;
      case "MultiLineString":
        if (!Array.isArray(g.coordinates)) throw new Error("Invalid lines");
        g.coordinates.forEach((p) => line(p));
        break;
      case "Polygon":
        polygon(g.coordinates);
        break;
      case "MultiPolygon":
        if (!Array.isArray(g.coordinates)) throw new Error("Invalid polygons");
        g.coordinates.forEach(polygon);
        break;
      default:
        throw new Error("Unsupported drawing geometry");
    }
  }
}

export function drawingBounds(
  fc: FeatureCollection,
): [number, number, number, number] | null {
  const box: [number, number, number, number] = [
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
  ];
  const visit = (p: unknown): void => {
    if (!Array.isArray(p)) return;
    if (typeof p[0] === "number") {
      box[0] = Math.min(box[0], p[0]);
      box[2] = Math.max(box[2], p[0]);
      box[1] = Math.min(box[1], p[1]);
      box[3] = Math.max(box[3], p[1]);
    } else p.forEach(visit);
  };
  for (const f of fc.features)
    if (f.geometry.type !== "GeometryCollection") visit(f.geometry.coordinates);
  return Number.isFinite(box[0]) ? box : null;
}

export function collection(
  geometry: Geometry,
  properties: Record<string, unknown> = {},
): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [{ type: "Feature", geometry, properties }],
  };
}
