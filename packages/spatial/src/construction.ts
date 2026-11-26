/** Geometry construction is deterministic, Rust/WASM-backed, and has no data-source or UI dependencies. */
import type {
  Feature,
  FeatureCollection,
  MultiPolygon,
  Polygon,
  Position,
} from "geojson";
import {
  fc,
  polygon,
  rect,
  validBounds,
  positive,
  checkedGeometry,
  coordinates,
  type Bounds,
  type Surface,
  type Output,
} from "./index";
import { ensureSpatialWasm } from "./wasm";

/** Hard cap on quarter-circle tessellation steps to prevent unbounded vertex blowup. */
export const MAX_QUADRANT_STEPS = 64;

export function checkpoint(
  signal: AbortSignal,
  progress: (s: string) => void = () => {},
) {
  let last = 0;
  return async (message: string) => {
    signal.throwIfAborted();
    if (performance.now() - last < 25) return;
    progress(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    signal.throwIfAborted();
    last = performance.now();
  };
}
export function validateCoordinates(source: FeatureCollection) {
  for (const f of source.features) {
    checkedGeometry(f);
    for (const p of coordinates(f.geometry))
      if (
        p.length !== 2 ||
        !p.every(Number.isFinite) ||
        Math.abs(p[0]!) > 180 ||
        Math.abs(p[1]!) > 85
      )
        throw new Error(
          "Use finite [longitude,latitude] coordinates within ±85° latitude",
        );
  }
}
/** Quarter-circle tessellation steps bounded by sagitta tolerance and capped at MAX_QUADRANT_STEPS. */
export function steps(radius: number, tolerance: number): number {
  positive(radius, "radiusMeters");
  positive(tolerance, "toleranceMeters");
  const angle = Math.acos(1 - Math.min(tolerance / radius, 1));
  if (!Number.isFinite(angle) || angle <= 0) return MAX_QUADRANT_STEPS;
  const n = Math.max(8, Math.ceil(Math.PI / (4 * angle)));
  if (!Number.isFinite(n)) return MAX_QUADRANT_STEPS;
  return Math.min(n, MAX_QUADRANT_STEPS);
}

type PolyGeometry = Polygon | MultiPolygon;

async function dissolvePolys(
  geometries: PolyGeometry[],
): Promise<PolyGeometry | null> {
  if (!geometries.length) return null;
  if (geometries.length === 1) return geometries[0]!;
  const wasm = await ensureSpatialWasm();
  const out = JSON.parse(
    wasm.dissolve_polygons(JSON.stringify(geometries)),
  ) as { geometry: PolyGeometry | null };
  return out.geometry;
}

async function overlayPair(
  a: PolyGeometry | null,
  b: PolyGeometry | null,
  mode: "union" | "intersection" | "difference",
): Promise<{ geometry: PolyGeometry | null; areaM2: number }> {
  const wasm = await ensureSpatialWasm();
  return JSON.parse(
    wasm.overlay_op(
      JSON.stringify(a ? [a] : []),
      JSON.stringify(b ? [b] : []),
      mode,
    ),
  ) as { geometry: PolyGeometry | null; areaM2: number };
}

async function buffered(
  source: FeatureCollection,
  radius: number,
  tolerance: number,
  tick: (s: string) => Promise<void>,
): Promise<PolyGeometry | null> {
  if (!source.features.length) return null;
  steps(radius, tolerance);
  await tick(
    `Buffering ${source.features.length} geometries at ${radius} m`,
  );
  const wasm = await ensureSpatialWasm();
  const out = JSON.parse(
    wasm.buffer_dissolve(
      JSON.stringify(source.features.map((f) => f.geometry)),
      radius,
      tolerance,
    ),
  ) as { geometry: PolyGeometry | null; areaM2: number };
  if (!out.geometry)
    throw new Error(
      `Could not buffer source geometries at ${radius} m; no partial result was saved`,
    );
  return out.geometry;
}

const notes = [
  "Approximate geographic buffers. toleranceMeters controls round-join tessellation (capped at 64 steps per quarter-circle), not source accuracy or total projection error.",
  "Polygon distances start at mapped area boundaries; line distances start at centerlines. These are proximity zones, not modeled flood hazard or network travel areas.",
  "Prepare source data beyond the analysis bounds by at least the largest distance. Clipping applies after buffering; unqueried neighboring objects can otherwise be missed.",
];
function output(
  features: Feature[],
  summary: Record<string, unknown>,
  extraNotes = notes,
): Output {
  return {
    collection: fc(features),
    summary,
    units: {
      fromMeters: "m",
      toMeters: "m",
      radiusMeters: "m",
      areaM2: "m²",
      toleranceMeters: "m",
    },
    notes: extraNotes,
  };
}
export interface BandsInput {
  distancesMeters: number[];
  excludeSource?: boolean;
  bounds?: Bounds;
  toleranceMeters?: number;
}
export async function distanceBands(
  input: BandsInput,
  source: FeatureCollection,
  signal: AbortSignal,
  progress?: (s: string) => void,
  exclusion?: FeatureCollection,
): Promise<Output> {
  const tick = checkpoint(signal, progress);
  await tick("Preparing distance bands");
  const wasm = await ensureSpatialWasm();
  validateCoordinates(source);
  const distances = input.distancesMeters,
    tolerance = input.toleranceMeters ?? 2;
  if (
    !Array.isArray(distances) ||
    !distances.length ||
    distances.some(
      (v, i) =>
        !Number.isFinite(v) || v <= 0 || (i > 0 && v <= distances[i - 1]!),
    )
  )
    throw new Error(
      "distancesMeters must be positive, finite and strictly increasing",
    );
  positive(tolerance, "toleranceMeters");
  if (input.bounds) validBounds(input.bounds);
  if (exclusion) {
    validateCoordinates(exclusion);
    if (exclusion.features.some((f) => !polygon(f)))
      throw new Error("Exclusion mask must contain only polygons");
  }
  const mask = exclusion
    ? await dissolvePolys(
        exclusion.features.map((f) => f.geometry as PolyGeometry),
      )
    : null;
  const surfaces = source.features.filter(polygon);
  const original = await dissolvePolys(surfaces.map((f) => f.geometry));
  const clipRect = input.bounds ? rect(input.bounds).geometry : null;
  let previous: PolyGeometry | null =
    input.excludeSource === false ? null : original;
  const features: Feature[] = [];
  for (let i = 0; i < distances.length; i++) {
    const outer = await buffered(source, distances[i]!, tolerance, tick);
    // Preserve nesting even if separate geographic buffer projections round differently.
    const nested =
      outer && original
        ? (await overlayPair(outer, original, "union")).geometry
        : outer;
    const current =
      nested && previous
        ? (await overlayPair(nested, previous, "union")).geometry
        : nested;
    let band: PolyGeometry | null =
      current && previous
        ? (await overlayPair(current, previous, "difference")).geometry
        : current;
    previous = current;
    if (band && mask)
      band = (await overlayPair(band, mask, "difference")).geometry;
    if (band && clipRect)
      band = (await overlayPair(band, clipRect, "intersection")).geometry;
    if (band) {
      const areaM2 = wasm.spherical_area_json(JSON.stringify(band));
      features.push({
        type: "Feature",
        geometry: band,
        properties: {
          bandIndex: i,
          fromMeters: i ? distances[i - 1]! : 0,
          toMeters: distances[i],
          label: `${i ? distances[i - 1] : 0}–${distances[i]} m`,
          areaM2,
          toleranceMeters: tolerance,
        },
      });
    }
    await tick(`Completed ${i + 1}/${distances.length} distance bands`);
  }
  signal.throwIfAborted();
  return output(features, {
    sourceFeatures: source.features.length,
    polygonFeatures: surfaces.length,
    lineFeatures: source.features.filter((f) =>
      /LineString$/.test(f.geometry.type),
    ).length,
    requestedBands: distances.length,
    returnedBands: features.length,
    excludeSource: input.excludeSource !== false,
    exclusionFeatures: exclusion?.features.length ?? 0,
  });
}
export interface ShapeInput {
  kind: "circle" | "rectangle" | "polygon" | "corridor";
  center?: Position;
  radiusMeters?: number;
  bounds?: Bounds;
  rings?: Position[][];
  toleranceMeters?: number;
}
export async function constructShape(
  input: ShapeInput,
  source: FeatureCollection | undefined,
  signal: AbortSignal,
  progress?: (s: string) => void,
): Promise<Output> {
  const tick = checkpoint(signal, progress);
  await tick("Constructing shape");
  const wasm = await ensureSpatialWasm();
  const tolerance = input.toleranceMeters ?? 2;
  let shapeGeom: PolyGeometry | null;
  let shapeAreaM2 = 0;

  if (input.kind === "rectangle") {
    validBounds(input.bounds);
    shapeGeom = rect(input.bounds).geometry;
    shapeAreaM2 = wasm.spherical_area_json(JSON.stringify(shapeGeom));
  } else if (input.kind === "polygon") {
    if (!input.rings?.length || input.rings.some((r) => r.length < 3))
      throw new Error(
        "Provide an outer ring and optional holes, each with at least three vertices",
      );
    for (const r of input.rings) {
      for (const p of r) {
        if (
          p.length !== 2 ||
          !p.every(Number.isFinite) ||
          Math.abs(p[0]!) > 180 ||
          Math.abs(p[1]!) > 85
        )
          throw new Error(
            "Use finite [longitude,latitude] coordinates within ±85° latitude",
          );
      }
    }
    const validated = JSON.parse(
      wasm.validate_polygon_rings(JSON.stringify(input.rings)),
    ) as { geometry: Polygon | null; areaM2: number };
    shapeGeom = validated.geometry;
    shapeAreaM2 = validated.areaM2;
  } else if (input.kind === "circle" || input.kind === "corridor") {
    positive(input.radiusMeters, "radiusMeters");
    const geometry =
      input.kind === "circle"
        ? fc([
            {
              type: "Feature",
              properties: {},
              geometry: { type: "Point", coordinates: input.center ?? [] },
            },
          ])
        : source;
    if (!geometry) throw new Error("Corridor needs a cached line result");
    validateCoordinates(geometry);
    if (
      input.kind === "corridor" &&
      geometry.features.some((f) => !/LineString$/.test(f.geometry.type))
    )
      throw new Error("Corridor accepts only lines; filter geometryType first");
    shapeGeom = await buffered(geometry, input.radiusMeters, tolerance, tick);
    if (shapeGeom)
      shapeAreaM2 = wasm.spherical_area_json(JSON.stringify(shapeGeom));
  } else throw new Error("Unknown shape kind");

  signal.throwIfAborted();
  return output(
    shapeGeom
      ? [
          {
            type: "Feature",
            geometry: shapeGeom,
            properties: {
              kind: input.kind,
              areaM2: shapeAreaM2,
              radiusMeters: input.radiusMeters ?? null,
            },
          },
        ]
      : [],
    { kind: input.kind, sourceFeatures: source?.features.length ?? 0 },
    [
      "Constructed geometry; it is not an observed boundary. A corridor's radiusMeters is its half-width.",
      ...notes.slice(0, 1),
    ],
  );
}
