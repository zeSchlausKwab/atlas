import type {
  Feature,
  FeatureCollection,
  Geometry,
  Polygon,
  MultiPolygon,
  Position,
} from "geojson";
import { ensureSpatialWasm } from "./wasm";

export {
  ensureSpatialWasm,
  ensureSpatialWasmSync,
  getSpatialWasmSync,
  initSpatialWasm,
  initSpatialWasmSync,
  isSpatialWasmReady,
  type SpatialWasm,
} from "./wasm";

export {
  geomArea,
  geomBbox,
  geomBboxClip,
  geomContains,
  geomDifference,
  geomDistance,
  geomDistanceMeters,
  geomIntersect,
  geomIntersects,
  geomLengthMeters,
  geomNearestPointOnLine,
  geomPointInPolygon,
  geomPointOnFeature,
  geomSimplify,
  geomStitchLines,
  geomUnion,
  geomWithin,
  type BboxInput,
  type DistanceInput,
  type GeomBounds,
  type GeomInput,
  type PointInput,
  type StitchGap,
  type StitchLinesResult,
  type SurfaceGeometry,
  type SurfaceInput,
} from "./geom";

export type Bounds = [number, number, number, number];
export type Shape = Feature<Exclude<Geometry, { type: "GeometryCollection" }>>;
export type Surface = Feature<Polygon | MultiPolygon>;
export type Properties = Record<string, unknown>;
export interface Output {
  collection: FeatureCollection;
  summary: Properties;
  units: Record<string, string>;
  notes: string[];
}
export interface SpatialInput {
  operation:
    | "measure"
    | "points"
    | "buffer"
    | "overlay"
    | "clip"
    | "hull"
    | "nearest"
    | "join"
    | "filter"
    | "grid";
  mode?: string;
  distanceMeters?: number;
  maxDistanceMeters?: number;
  k?: number;
  bounds?: Bounds;
  cellMeters?: number;
  sparse?: boolean;
  preserveAttributes?: boolean;
  field?: string;
  excludeSameId?: boolean;
  invert?: boolean;
}
export function fc(
  features: Surface[],
): FeatureCollection<Polygon | MultiPolygon>;
export function fc(features: Feature[]): FeatureCollection;
export function fc(features: Feature[]): FeatureCollection {
  return { type: "FeatureCollection", features };
}
export const polygon = (f: Feature): f is Surface =>
  f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
const identity = (f: Feature, index: number) =>
  String(f.id ?? f.properties?.id ?? `feature-${index}`);
export function property(props: Properties | null, key: string): unknown {
  if (!props) return null;
  if (Object.hasOwn(props, key)) return props[key] ?? null;
  let value: unknown = props;
  for (const part of key.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part))
      return null;
    value = (value as Properties)[part];
  }
  return value ?? null;
}
export const numeric = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
export function boundsOf(f: Feature): Bounds {
  return geometryBoundsOf(f.geometry);
}
export function geometryBoundsOf(g: Geometry): Bounds {
  const b: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of coordinates(g)) {
    const x = p[0]!,
      y = p[1]!;
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  return b;
}
export function coordinates(g: Geometry): Position[] {
  if (g.type === "GeometryCollection")
    throw new Error("Flatten GeometryCollections before spatial analysis");
  if (g.type === "Point") return [g.coordinates];
  if (g.type === "LineString" || g.type === "MultiPoint") return g.coordinates;
  if (g.type === "Polygon" || g.type === "MultiLineString")
    return g.coordinates.flat();
  return g.coordinates.flat(2);
}
export function segments(g: Geometry): Position[][] {
  switch (g.type) {
    case "LineString":
      return [g.coordinates];
    case "MultiLineString":
    case "Polygon":
      return g.coordinates;
    case "MultiPolygon":
      return g.coordinates.flat();
    default:
      return [];
  }
}
export function rect(b: Bounds): Surface {
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [b[0], b[1]],
          [b[2], b[1]],
          [b[2], b[3]],
          [b[0], b[3]],
          [b[0], b[1]],
        ],
      ],
    },
  };
}
export function validBounds(b?: Bounds): asserts b is Bounds {
  if (
    !b ||
    b.length !== 4 ||
    !b.every(Number.isFinite) ||
    b[0] >= b[2] ||
    b[1] >= b[3] ||
    b[0] < -180 ||
    b[2] > 180 ||
    b[1] < -85 ||
    b[3] > 85
  )
    throw new Error(
      "Use non-crossing [west,south,east,north] bounds within ±85° latitude",
    );
}
export function positive(
  value: number | undefined,
  name: string,
): asserts value is number {
  if (!numeric(value) || value <= 0)
    throw new Error(name + " must be a positive finite number");
}
function derived(
  f: Feature,
  props: Properties,
  geometry = f.geometry,
): Feature {
  const { bbox: _bbox, ...rest } = f;
  return {
    ...rest,
    geometry,
    properties: { ...f.properties, ...props, geometryType: geometry.type },
  };
}
export function checkedGeometry(f: Feature) {
  if (!f.geometry)
    throw new Error("Prepare geometry:true for spatial operations");
  if (!coordinates(f.geometry).length)
    throw new Error("Empty geometry cannot be measured; filter it first");
  for (const line of segments(f.geometry))
    for (let i = 1; i < line.length; i++)
      if (Math.abs(line[i]![0]! - line[i - 1]![0]!) >= 180)
        throw new Error(
          "Split antimeridian-crossing geometry before spatial operations",
        );
}
/** Static bounding-box tree for repeated candidate lookups in a task. */
export class BoxTree {
  private node?: {
    box: Bounds;
    left?: BoxTree;
    right?: BoxTree;
    entries?: Array<{ box: Bounds; index: number }>;
  };
  constructor(entries: Array<{ box: Bounds; index: number }>) {
    if (!entries.length) return;
    const box: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const e of entries) {
      box[0] = Math.min(box[0], e.box[0]);
      box[1] = Math.min(box[1], e.box[1]);
      box[2] = Math.max(box[2], e.box[2]);
      box[3] = Math.max(box[3], e.box[3]);
    }
    if (entries.length <= 16) this.node = { box, entries };
    else {
      const axis = box[2] - box[0] > box[3] - box[1] ? 0 : 1;
      entries.sort(
        (a, b) =>
          a.box[axis]! + a.box[axis + 2]! - (b.box[axis]! + b.box[axis + 2]!),
      );
      const mid = Math.floor(entries.length / 2);
      this.node = {
        box,
        left: new BoxTree(entries.slice(0, mid)),
        right: new BoxTree(entries.slice(mid)),
      };
    }
  }
  search(box: Bounds, out: number[] = []): number[] {
    const n = this.node;
    if (!n || !overlap(n.box, box)) return out;
    if (n.entries)
      for (const e of n.entries) {
        if (overlap(e.box, box)) out.push(e.index);
      }
    else {
      n.left!.search(box, out);
      n.right!.search(box, out);
    }
    return out;
  }
}
const overlap = (a: Bounds, b: Bounds) =>
  a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

/** No I/O. Backed by the shared Rust/WASM spatial kernel; retains source properties and semantics. */
export async function spatialOperation(
  input: SpatialInput,
  source: FeatureCollection,
  target: FeatureCollection | undefined,
  signal: AbortSignal,
  progress: (message: string) => void = () => {},
): Promise<Output> {
  const wasm = await ensureSpatialWasm();
  let steps = 0,
    lastYield = performance.now();
  const tick = async () => {
    signal.throwIfAborted();
    if (++steps === 1 || performance.now() - lastYield > 30) {
      progress(`${input.operation} · ${steps.toLocaleString()} items checked`);
      await new Promise<void>((r) => setTimeout(r, 0));
      lastYield = performance.now();
      signal.throwIfAborted();
    }
  };
  for (const f of [...source.features, ...(target?.features ?? [])]) {
    checkedGeometry(f);
    await tick();
  }
  const result: Output = {
    collection: fc([]),
    summary: { inputCount: source.features.length },
    units: {},
    notes: [
      "Retained source geometries only; coverage and unknown source attributes remain limitations.",
    ],
  };
  const out = result.collection.features;

  if (input.operation === "measure") {
    if (source.features.length) {
      const measured = JSON.parse(
        wasm.measure_batch(
          JSON.stringify(source.features.map((f) => f.geometry)),
        ),
      ) as Array<{
        areaM2: number | null;
        lengthM: number | null;
        perimeterM: number | null;
      }>;
      for (let i = 0; i < source.features.length; i++) {
        out.push(derived(source.features[i]!, measured[i]!));
      }
    }
    result.units = { areaM2: "m²", lengthM: "m", perimeterM: "m" };
    result.notes.push(
      "Spherical area subtracts holes; perimeter includes hole boundaries. Non-applicable metrics are null. Sum of feature areas/lengths may double-count overlaps or parallel tracks.",
    );
  } else if (input.operation === "points") {
    if (source.features.length) {
      const mode = input.mode === "centroid" ? "centroid" : "surface";
      const pts = JSON.parse(
        wasm.points_batch(
          JSON.stringify(source.features.map((f) => f.geometry)),
          mode,
        ),
      ) as Array<[number, number] | null>;
      for (let i = 0; i < source.features.length; i++) {
        const pt = pts[i];
        if (!pt) continue;
        out.push(
          derived(
            source.features[i]!,
            { pointMethod: input.mode ?? "surface" },
            { type: "Point", coordinates: pt },
          ),
        );
      }
    }
    result.notes.push(
      input.mode === "centroid"
        ? "Vertex-mean centroids can lie outside concave polygons or in holes."
        : "Representative surface points, not entrances or verified access points.",
    );
  } else if (input.operation === "buffer") {
    positive(input.distanceMeters, "distanceMeters");
    if (source.features.length) {
      const buffered = JSON.parse(
        wasm.buffer_batch(
          JSON.stringify(source.features.map((f) => f.geometry)),
          input.distanceMeters,
          16,
        ),
      ) as Array<Polygon | MultiPolygon | null>;
      for (let i = 0; i < source.features.length; i++) {
        const geom = buffered[i];
        if (!geom) throw new Error("Buffer failed for " + source.features[i]!.id);
        out.push(
          derived(
            source.features[i]!,
            { bufferMeters: input.distanceMeters },
            geom,
          ),
        );
      }
    }
    result.units = { bufferMeters: "m" };
    result.notes.push(
      "Approximate geographic buffers using a local azimuthal equidistant projection per feature and bounded polygonal arcs; not travel-time areas. Overlaps remain separate; union them for a single region.",
    );
  } else if (input.operation === "overlay") {
    const mode = input.mode ?? "intersection";
    if (mode !== "union" && !target)
      throw new Error("Intersection and difference need another result");
    if (
      source.features.some((f) => !polygon(f)) ||
      (target?.features.some((f) => !polygon(f)) ?? false)
    )
      throw new Error(
        "Polygon overlay requires only Polygon/MultiPolygon inputs; use spatial_filter for points or lines",
      );
    const srcJson = JSON.stringify(source.features.map((f) => f.geometry));
    const tgtJson = JSON.stringify(
      (target?.features ?? []).map((f) => f.geometry),
    );
    if (input.preserveAttributes && mode !== "union") {
      const pieces = JSON.parse(
        wasm.overlay_preserve(srcJson, tgtJson, mode),
      ) as Array<{
        sourceIndex: number;
        targetIndex: number | null;
        geometry: Polygon | MultiPolygon;
        areaM2: number;
      }>;
      for (const piece of pieces) {
        const src = source.features[piece.sourceIndex]!;
        const tgt =
          piece.targetIndex !== null
            ? target!.features[piece.targetIndex]!
            : undefined;
        out.push(
          derived(
            src,
            {
              operation: mode,
              sourceId: identity(src, piece.sourceIndex),
              ...(tgt
                ? {
                    targetId: identity(tgt, piece.targetIndex!),
                    targetProperties: tgt.properties ?? {},
                  }
                : {}),
              areaM2: piece.areaM2,
            },
            piece.geometry,
          ),
        );
      }
      result.units = { areaM2: "m²" };
      result.notes.push(
        "Attribute-preserving polygon overlay computed via R-tree candidate indexing. Source attributes are preserved on each output polygon.",
      );
    } else {
      const res = JSON.parse(
        wasm.overlay_op(srcJson, tgtJson, mode),
      ) as { geometry: Polygon | MultiPolygon | null; areaM2: number };
      if (res.geometry)
        out.push({
          type: "Feature",
          id: "overlay",
          geometry: res.geometry,
          properties: { operation: mode, areaM2: res.areaM2 },
        });
      result.units = { areaM2: "m²" };
      result.notes.push(
        "Each side is dissolved with balanced O(N log N) union before the set operation. Overlay attributes describe the combined area; source identities remain in provenance.",
      );
    }
  } else if (input.operation === "clip") {
    const hasTarget = Boolean(target && target.features.length > 0);
    if (!hasTarget) validBounds(input.bounds);
    else if (input.bounds) validBounds(input.bounds);
    if (target && target.features.some((f) => !polygon(f)))
      throw new Error(
        "Polygon clipping mask must contain only Polygon/MultiPolygon inputs",
      );
    let maskGeoms: Array<Polygon | MultiPolygon>;
    if (hasTarget && input.bounds) {
      const intersected = JSON.parse(
        wasm.overlay_op(
          JSON.stringify(target!.features.map((f) => f.geometry)),
          JSON.stringify([rect(input.bounds).geometry]),
          "intersection",
        ),
      ) as { geometry: Polygon | MultiPolygon | null };
      maskGeoms = intersected.geometry ? [intersected.geometry] : [];
    } else if (hasTarget) {
      maskGeoms = target!.features.map((f) => f.geometry as Polygon | MultiPolygon);
    } else {
      maskGeoms = [rect(input.bounds!).geometry];
    }
    if (source.features.length && maskGeoms.length) {
      const clipped = JSON.parse(
        wasm.clip_batch(
          JSON.stringify(source.features.map((f) => f.geometry)),
          JSON.stringify(maskGeoms),
        ),
      ) as Array<Geometry | null>;
      for (let i = 0; i < source.features.length; i++) {
        const g = clipped[i];
        if (g) out.push(derived(source.features[i]!, { clipped: true }, g));
      }
    }
    result.notes.push(
      hasTarget
        ? "Geometry clipped to the supplied polygon/isochrone mask; measurement afterwards applies to clipped geometry."
        : "Geometry clipped to the requested rectangle; measurement afterwards applies to clipped geometry.",
    );
  } else if (input.operation === "hull") {
    if (source.features.length) {
      const res = JSON.parse(
        wasm.convex_hull_batch(
          JSON.stringify(source.features.map((f) => f.geometry)),
        ),
      ) as { geometry: Polygon | null; areaM2: number };
      if (res.geometry)
        out.push({
          type: "Feature",
          id: "hull",
          geometry: res.geometry,
          properties: { areaM2: res.areaM2 },
        });
    }
    result.units = { areaM2: "m²" };
    result.notes.push(
      "Convex hull can include large gaps and is not actual coverage; collinear/fewer-than-three distinct vertices yield an empty result.",
    );
  } else if (input.operation === "nearest") {
    if (!target) throw new Error("Nearest needs a target result");
    positive(input.maxDistanceMeters, "maxDistanceMeters");
    const k = input.k ?? 1;
    if (!Number.isInteger(k) || k < 1)
      throw new Error("k must be a positive integer");
    const tgtIds = target.features.map((f, i) => identity(f, i));
    const srcIds = source.features.map((f, i) => identity(f, i));
    const index = new wasm.WasmSpatialIndex(
      JSON.stringify(target.features.map((f) => f.geometry)),
      JSON.stringify(tgtIds),
    );
    let matched = 0,
      candidates = 0;
    try {
      const batch = JSON.parse(
        index.knn_batch(
          JSON.stringify(source.features.map((f) => f.geometry)),
          JSON.stringify(srcIds),
          k,
          input.maxDistanceMeters,
          Boolean(input.excludeSameId),
        ),
      ) as Array<{
        originPoint: Position;
        hits: Array<{
          targetIndex: number;
          distanceM: number;
          nearestPoint: Position;
        }>;
        candidateChecks: number;
      }>;
      for (let i = 0; i < source.features.length; i++) {
        const f = source.features[i]!;
        const entry = batch[i]!;
        candidates += entry.candidateChecks;
        if (entry.hits.length) matched++;
        if (k > 1 && input.mode === "connectors") {
          if (!entry.hits.length) {
            out.push(
              derived(f, {
                rank: null,
                nearestId: null,
                nearestName: null,
                distanceM: null,
                nearestPoint: null,
                originPoint: entry.originPoint,
                matched: false,
              }),
            );
          } else {
            for (let r = 0; r < entry.hits.length; r++) {
              const hit = entry.hits[r]!;
              const other = target.features[hit.targetIndex]!;
              out.push(
                derived(
                  f,
                  {
                    rank: r + 1,
                    nearestId: tgtIds[hit.targetIndex]!,
                    nearestName: other.properties?.name ?? null,
                    distanceM: hit.distanceM,
                    nearestPoint: hit.nearestPoint,
                    originPoint: entry.originPoint,
                    matched: true,
                  },
                  {
                    type: "LineString",
                    coordinates: [entry.originPoint, hit.nearestPoint],
                  },
                ),
              );
            }
          }
          continue;
        }
        const best = entry.hits[0];
        const other = best ? target.features[best.targetIndex] : null;
        out.push(
          derived(
            f,
            {
              nearestId: best ? tgtIds[best.targetIndex]! : null,
              nearestName: other?.properties?.name ?? null,
              distanceM: best?.distanceM ?? null,
              nearestPoint: best?.nearestPoint ?? null,
              originPoint: entry.originPoint,
              matched: Boolean(best),
              ...(k > 1
                ? {
                    matchCount: entry.hits.length,
                    nearestMatches: entry.hits.map((h, r) => ({
                      rank: r + 1,
                      id: tgtIds[h.targetIndex]!,
                      name: target.features[h.targetIndex]!.properties?.name ?? null,
                      distanceM: h.distanceM,
                      point: h.nearestPoint,
                    })),
                  }
                : {}),
            },
            input.mode === "connectors" && best
              ? {
                  type: "LineString",
                  coordinates: [entry.originPoint, best.nearestPoint],
                }
              : f.geometry,
          ),
        );
      }
    } finally {
      index.free();
    }
    result.summary = {
      ...result.summary,
      matched,
      unmatched: source.features.length - matched,
      candidateChecks: candidates,
      maxDistanceMeters: input.maxDistanceMeters,
      ...(k > 1 ? { k } : {}),
    };
    result.units = { distanceM: "m" };
    result.notes.push(
      "Spherical straight-line distance from each source's representative point to target geometry using best-first spatial index traversal, not footprint-to-footprint or route distance. Inside a target polygon gives zero. Null means no retained target within the requested radius; it is not a real-world absence. Connector mode retains unmatched source shapes.",
    );
  } else if (input.operation === "join" || input.operation === "filter") {
    if (!target) throw new Error("Spatial relation needs another result");
    const predicate = input.mode ?? "intersects";
    const dwithinM =
      predicate === "dwithin"
        ? (input.distanceMeters ?? input.maxDistanceMeters)
        : 0;
    if (predicate === "dwithin") positive(dwithinM, "distanceMeters");
    if (
      predicate === "representative_within" &&
      target.features.some((f) => !polygon(f))
    )
      throw new Error("representative_within requires polygon targets");

    const tgtIds = target.features.map((f, i) => identity(f, i));
    const srcIds = source.features.map((f, i) => identity(f, i));
    const index = new wasm.WasmSpatialIndex(
      JSON.stringify(target.features.map((f) => f.geometry)),
      JSON.stringify(tgtIds),
    );
    let pairs = 0;
    try {
      if (input.operation === "join") {
        const joined = JSON.parse(
          index.spatial_join(
            JSON.stringify(source.features.map((f) => f.geometry)),
            JSON.stringify(srcIds),
            predicate,
            dwithinM ?? 0,
            Boolean(input.excludeSameId),
          ),
        ) as { matches: number[][]; totalPairs: number };
        pairs = joined.totalPairs;
        for (let i = 0; i < source.features.length; i++) {
          const matches = joined.matches[i]!;
          out.push(
            derived(source.features[i]!, {
              matchCount: matches.length,
              matchIds: matches.map((ti) => tgtIds[ti]!),
              ...(input.field
                ? aggregate(
                    matches.map((ti) =>
                      property(target.features[ti]!.properties, input.field!),
                    ),
                  )
                : {}),
            }),
          );
        }
      } else {
        const filtered = JSON.parse(
          index.spatial_filter(
            JSON.stringify(source.features.map((f) => f.geometry)),
            JSON.stringify(srcIds),
            predicate,
            dwithinM ?? 0,
            Boolean(input.excludeSameId),
            Boolean(input.invert),
          ),
        ) as { matchedIndices: number[]; candidateChecks: number };
        pairs = filtered.matchedIndices.length;
        for (const i of filtered.matchedIndices) {
          out.push(source.features[i]!);
        }
      }
    } finally {
      index.free();
    }
    result.summary = { ...result.summary, pairs, outputCount: out.length };
    result.notes.push(
      predicate === "representative_within"
        ? "Source representative points inside/on target polygons; polygon holes excluded."
        : predicate === "dwithin"
          ? `Retained features within ${dwithinM} m straight-line distance of target geometry.`
          : predicate === "contains" ||
              predicate === "within" ||
              predicate === "touches"
            ? `DE-9IM spatial predicate '${predicate}' evaluated via R-tree candidate indexing. Whole source features are retained.`
            : "Geometry intersection includes touching boundaries and line crossings. Whole source features are retained; this is not clipping.",
    );
    if (input.field)
      result.notes.push(
        "Numeric aggregates ignore unknown/non-numeric values and report them separately. Overlapping targets can produce multiple matches.",
      );
  } else if (input.operation === "grid") {
    validBounds(input.bounds);
    positive(input.cellMeters, "cellMeters");
    const mode = input.mode ?? "rect";
    const isHex = mode === "hex" || mode === "hexagon";
    const sparse = input.sparse ?? isHex;
    const gridOut = JSON.parse(
      wasm.grid_aggregate(
        JSON.stringify(source.features.map((f) => f.geometry)),
        input.bounds[0],
        input.bounds[1],
        input.bounds[2],
        input.bounds[3],
        input.cellMeters,
        mode,
        sparse,
      ),
    ) as {
      cells: Array<{
        id: string;
        geometry: Polygon;
        featureIndices: number[];
        areaM2: number;
        densityPerKm2: number;
      }>;
      assigned: number;
      outside: number;
      columns: number;
      rows: number;
      sparse: boolean;
      shape: string;
    };
    for (const cell of gridOut.cells) {
      out.push({
        type: "Feature",
        id: cell.id,
        geometry: cell.geometry,
        properties: {
          count: cell.featureIndices.length,
          areaM2: cell.areaM2,
          densityPerKm2: cell.densityPerKm2,
          ...(input.field
            ? aggregate(
                cell.featureIndices.map((i) =>
                  property(source.features[i]!.properties, input.field!),
                ),
              )
            : {}),
        },
      });
    }
    result.units = { areaM2: "m²", densityPerKm2: "features/km²" };
    result.summary = {
      ...result.summary,
      assigned: gridOut.assigned,
      outside: gridOut.outside,
      columns: gridOut.columns,
      rows: gridOut.rows,
      sparse: gridOut.sparse,
      shape: gridOut.shape,
    };
    result.notes.push(
      sparse
        ? "Each feature assigned once by representative surface point into sparse occupied cells (empty cells omitted). Approximate metre-sized geographic cells at the bounds' mid-latitude; density uses each cell's spherical area."
        : "Each feature assigned once by representative surface point, not by intersected area or clipped line length. Approximate metre-sized geographic cells at the bounds' mid-latitude; density uses each cell's spherical area. Empty cells are zero retained observations, not proof of complete source coverage.",
    );
  } else throw new Error("Unknown spatial operation");

  signal.throwIfAborted();
  result.summary.outputCount = out.length;
  return result;
}

export function aggregate(values: unknown[]) {
  const numbers = values.filter(numeric);
  let sum = 0,
    min = Infinity,
    max = -Infinity;
  for (const n of numbers) {
    sum += n;
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  return {
    knownCount: numbers.length,
    unknownCount: values.length - numbers.length,
    sum: numbers.length ? sum : null,
    mean: numbers.length ? sum / numbers.length : null,
    min: numbers.length ? min : null,
    max: numbers.length ? max : null,
  };
}
