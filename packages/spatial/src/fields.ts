/** Task-local sampled fields backed by Rust/WASM BVH distance, splatted Gaussian KDE, and marching squares. */
import type { Feature, FeatureCollection, MultiPolygon, Polygon } from "geojson";
import {
  fc,
  boundsOf,
  coordinates,
  validBounds,
  positive,
  numeric,
  property,
  type Bounds,
  type Output,
} from "./index";
import { checkpoint, validateCoordinates } from "./construction";
import { ensureSpatialWasm } from "./wasm";

type XY = [number, number];

export interface FieldInput {
  kind: "distance" | "density";
  bounds: Bounds;
  cellMeters: number;
  bandwidthMeters?: number;
  weightField?: string;
  weightUnit?: string;
}
export interface SampledField {
  readonly values: Float64Array;
  readonly nx: number;
  readonly ny: number;
  readonly bounds: Bounds;
  readonly description: {
    kind: FieldInput["kind"];
    unit: string;
    requestedCellMeters: number;
    spacingMeters: XY;
    dimensions: XY;
    samples: number;
    sampleBytes: number;
    knownSamples: number;
    unknownSamples: number;
    min: number | null;
    max: number | null;
    sourceFeatures: number;
    acceptedPoints: number;
    unknownWeights: number;
    bounds: Bounds;
    parameters: FieldInput;
    notes: string[];
    projection: { name: string; center: XY; eastWestScaleVariation: number };
  };
}

export async function createField(
  input: FieldInput,
  source: FeatureCollection,
  signal: AbortSignal,
  progress?: (s: string) => void,
): Promise<SampledField> {
  const tick = checkpoint(signal, progress);
  await tick("Indexing field geometry");
  const wasm = await ensureSpatialWasm();
  validBounds(input.bounds);
  positive(input.cellMeters, "cellMeters");
  validateCoordinates(source);
  if (!["distance", "density"].includes(input.kind))
    throw new Error("Unknown field kind");
  const b = [...input.bounds] as Bounds,
    lon = (b[0] + b[2]) / 2,
    lat = (b[1] + b[3]) / 2;
  const radians = Math.PI / 180,
    my = 6371008.8 * radians,
    mx = my * Math.cos(lat * radians);

  // Advertise metric limitations instead of silently using degree distances as metres.
  let minLat = b[1],
    maxLat = b[3],
    minLon = b[0],
    maxLon = b[2];
  for (const f of source.features) {
    const s = boundsOf(f);
    minLat = Math.min(minLat, s[1]);
    maxLat = Math.max(maxLat, s[3]);
    minLon = Math.min(minLon, s[0]);
    maxLon = Math.max(maxLon, s[2]);
  }
  const variation = Math.max(
    Math.abs(Math.cos(lat * radians) / Math.cos(minLat * radians) - 1),
    Math.abs(Math.cos(lat * radians) / Math.cos(maxLat * radians) - 1),
  );
  if (variation > 0.02 || maxLon - minLon > 20)
    throw new Error(
      "This field uses a local planar metric. Reduce the region/source extent (east–west scale variation must stay below 2%, longitude span below 20°); use spatial_bands for geographic buffers.",
    );
  const width = (b[2] - b[0]) * mx,
    height = (b[3] - b[1]) * my;
  const nx = Math.max(2, Math.ceil(width / input.cellMeters) + 1),
    ny = Math.max(2, Math.ceil(height / input.cellMeters) + 1);
  if (!Number.isSafeInteger(nx * ny) || nx * ny > 0xffffffff)
    throw new Error(
      "Field dimensions exceed the runtime array representation; increase cellMeters",
    );

  let unknownWeights = 0;
  let acceptedPoints = 0;
  let values: Float64Array;

  if (input.kind === "density") {
    positive(input.bandwidthMeters, "bandwidthMeters");
    const packed: number[] = [];
    for (const f of source.features) {
      if (f.geometry.type !== "Point" && f.geometry.type !== "MultiPoint")
        throw new Error(
          "Density requires points; use spatial_points explicitly for representative locations",
        );
      const weight = input.weightField
        ? property(f.properties, input.weightField)
        : 1;
      if (!numeric(weight)) {
        unknownWeights++;
        continue;
      }
      if (weight < 0) throw new Error("Density weights must be non-negative");
      for (const p of coordinates(f.geometry)) {
        packed.push(p[0]!, p[1]!, weight);
        acceptedPoints++;
      }
    }
    await tick("Splatting Gaussian density field");
    try {
      values = wasm.density_field(
        new Float64Array(packed),
        b[0],
        b[1],
        b[2],
        b[3],
        nx,
        ny,
        input.bandwidthMeters,
      );
    } catch {
      throw new Error(
        "Could not allocate field samples; increase cellMeters or reduce the area",
      );
    }
  } else {
    await tick("Sampling distance field");
    try {
      values = wasm.distance_field(
        JSON.stringify(source.features.map((f) => f.geometry)),
        b[0],
        b[1],
        b[2],
        b[3],
        nx,
        ny,
      );
    } catch {
      throw new Error(
        "Could not allocate field samples; increase cellMeters or reduce the area",
      );
    }
  }

  signal.throwIfAborted();
  let min = Infinity,
    max = -Infinity,
    known = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (Number.isFinite(v)) {
      known++;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }

  const unit =
    input.kind === "distance"
      ? "m"
      : `${input.weightField ? (input.weightUnit ?? "weight") : "retained points"}/km²`;
  return {
    values,
    nx,
    ny,
    bounds: b,
    description: {
      kind: input.kind,
      unit,
      requestedCellMeters: input.cellMeters,
      spacingMeters: [width / (nx - 1), height / (ny - 1)],
      dimensions: [nx, ny],
      samples: values.length,
      sampleBytes: values.byteLength,
      knownSamples: known,
      unknownSamples: values.length - known,
      min: known ? min : null,
      max: known ? max : null,
      sourceFeatures: source.features.length,
      acceptedPoints,
      unknownWeights,
      bounds: b,
      parameters: structuredClone(input),
      projection: {
        name: "local equirectangular, spherical Earth",
        center: [lon, lat],
        eastWestScaleVariation: variation,
      },
      notes: [
        "Samples lie on an inclusive regular lattice. Contours interpolate between samples; cellMeters controls spatial resolution, not source precision. Sampling can miss features narrower than the spacing.",
        input.kind === "distance"
          ? "Distance to retained geometry: polygon interiors are zero, holes are outside, lines are centerlines. This is not flood depth, risk or travel time."
          : "Gaussian kernel density of retained points/weights, truncated at four bandwidths (0.034% kernel mass omitted), without boundary correction; not population or observed coverage.",
        "Only supplied source features contribute. Query a padded area first; missing source coverage remains unknown. Empty sources produce unknown samples, never a false zero field.",
      ],
    },
  };
}

export interface ContourInput {
  thresholds: number[];
  mode?: "bands" | "lines";
}

export async function fieldContours(
  field: SampledField,
  input: ContourInput,
  signal: AbortSignal,
  progress?: (s: string) => void,
): Promise<Output> {
  const tick = checkpoint(signal, progress);
  await tick("Tracing cached field contours");
  const wasm = await ensureSpatialWasm();
  const thresholds = input.thresholds,
    mode = input.mode ?? "bands";
  if (!["bands", "lines"].includes(mode))
    throw new Error("Unknown contour mode");
  if (
    !Array.isArray(thresholds) ||
    thresholds.length < (mode === "bands" ? 2 : 1) ||
    thresholds.some(
      (v, i) => !Number.isFinite(v) || (i > 0 && v <= thresholds[i - 1]!),
    )
  )
    throw new Error(
      "Use finite, strictly increasing thresholds; bands need at least two endpoints",
    );
  const { nx, ny, values, bounds: b } = field;
  const thresholdArr = new Float64Array(thresholds);
  const features: Feature[] = [];

  if (mode === "lines") {
    const lines = JSON.parse(
      wasm.contour_lines(
        values,
        nx,
        ny,
        b[0],
        b[1],
        b[2],
        b[3],
        thresholdArr,
      ),
    ) as Array<{ value: number; coordinates: number[][][] }>;
    for (const item of lines) {
      features.push({
        type: "Feature",
        geometry: { type: "MultiLineString", coordinates: item.coordinates },
        properties: {
          value: item.value,
          label: `${item.value} ${field.description.unit}`,
          unit: field.description.unit,
        },
      });
    }
  } else {
    const bands = JSON.parse(
      wasm.contour_bands(
        values,
        nx,
        ny,
        b[0],
        b[1],
        b[2],
        b[3],
        thresholdArr,
      ),
    ) as Array<{
      bandIndex: number;
      lower: number;
      upper: number;
      geometry: Polygon | MultiPolygon;
      areaM2: number;
    }>;
    for (const band of bands) {
      features.push({
        type: "Feature",
        geometry: band.geometry,
        properties: {
          bandIndex: band.bandIndex,
          lower: band.lower,
          upper: band.upper,
          unit: field.description.unit,
          label: `${band.lower}–${band.upper} ${field.description.unit}`,
          areaM2: band.areaM2,
        },
      });
    }
  }

  signal.throwIfAborted();
  return {
    collection: fc(features),
    summary: {
      mode,
      features: features.length,
      thresholds,
      field: field.description,
    },
    units: {
      value: field.description.unit,
      lower: field.description.unit,
      upper: field.description.unit,
      areaM2: "m²",
    },
    notes: [
      ...field.description.notes,
      "Bands are [lower,upper); values outside the requested endpoints are omitted. Field edges close filled polygons but are not drawn as isolines.",
    ],
  };
}
