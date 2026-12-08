import type {
  Feature,
  FeatureCollection,
  MultiPolygon,
  Polygon,
} from "geojson";
import { AtlasWorkspace, WorkspaceError } from "../../workspace/src/index";
import { checkPolygons } from "../../spatial/src/checks";
import { constructShape, distanceBands } from "../../spatial/src/construction";
import {
  createField,
  fieldContours,
  type SampledField,
} from "../../spatial/src/fields";
import {
  aggregate,
  property,
  spatialOperation,
  type SpatialInput,
} from "../../spatial/src/index";
import {
  filterRows,
  inspectRow,
  normalizeRows,
  rowFeatures,
  summary,
} from "./analysis";
import type { GeometryResults, ResultMeta } from "./geometry";
import { canonical } from "./recipes";
import { measureStreets, roadBounds, streetAnchor } from "./street-pattern";
import { thematic } from "./thematic";

export interface RoadStudyCache {
  key: string;
  workspace: string;
  result: string;
}

export interface DataSpatialContext {
  policy: "bounded" | "interactive";
  workspace: AtlasWorkspace;
  results: GeometryResults;
  fields: Map<string, { field: SampledField; meta: ResultMeta }>;
  getRoadStudy(): RoadStudyCache | undefined;
  setRoadStudy(next: RoadStudyCache | undefined): void;
  snapshot(ref: string): { rows: any[]; meta: ResultMeta };
  resolve(
    ref: string,
  ): Promise<{ collection: FeatureCollection; meta: ResultMeta }>;
}

export async function runStreetPattern(
  ctx: DataSpatialContext,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const selected = ctx.results.get(input.result);
  const candidate = selected.collection.features.find((f) => f.id === input.id);
  if (
    (selected.meta.operation !== "search" &&
      selected.meta.operation !== "boundary_search") ||
    candidate?.geometry.type !== "Point"
  )
    throw Error("Choose an exact candidate ID from an indexed place search.");
  const point = candidate.geometry.coordinates as [number, number];
  const radius = input.radiusMeters;
  if (!Number.isInteger(radius) || radius < 50 || radius > 2000)
    throw Error("Choose a radius from 50 to 2000 metres.");
  const bounds = roadBounds(point, radius + 100);
  const key = JSON.stringify(bounds);
  let roads;
  const cached = ctx.getRoadStudy();
  if (cached?.key === key) {
    try {
      roads = ctx.workspace.snapshot(cached.result);
    } catch (e) {
      if (!(e instanceof WorkspaceError && e.code === "expired_reference"))
        throw e;
    }
  }
  const reused = !!roads;
  if (!roads) {
    if (cached) {
      ctx.workspace.release(cached.workspace);
      ctx.setRoadStudy(undefined);
    }
    const prepared = await ctx.workspace.prepare(
      { bounds, families: ["roads"], geometry: true },
      signal,
      progress,
    );
    try {
      const query = ctx.workspace.query({ workspace: prepared.workspace });
      roads = ctx.workspace.snapshot(query.result);
      ctx.setRoadStudy({
        key,
        workspace: prepared.workspace,
        result: query.result,
      });
    } catch (e) {
      ctx.workspace.release(prepared.workspace);
      throw e;
    }
  }
  signal.throwIfAborted();
  const anchor = streetAnchor(
    roads.rows,
    point,
    candidate.properties?.name ?? "",
  );
  const measured = measureStreets(
    roads.rows,
    anchor.center,
    radius,
    input.includeFootways === true,
  );
  return ctx.results.save(measured.collection, {
    operation: "street_pattern",
    snapshots: roads.meta.snapshots,
    scope: "retained road centerlines within the study circle",
    radiusMeters: radius,
    includeFootways: input.includeFootways === true,
    anchor: { ...anchor, searchId: candidate.id },
    workspaceReused: reused,
    summary: measured.summary,
    style: measured.style,
    legend: measured.legend,
    method:
      "Length in metres, clipped to a local metric circle. Bearings clockwise from north modulo 180°. Sector assignment uses clipped segment midpoints. Paired grid strength ranges from 0 to 1; mixed below 0.45. Each reported axis share is length within about 15 degrees.",
  });
}

export function runResultRows(
  ctx: DataSpatialContext,
  name: string,
  input: any,
) {
  const saved = ctx.snapshot(input.result);
  const rows = normalizeRows(saved.rows);
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new Error("Invalid result page");
  if (input.fields?.includes("geometry"))
    throw new Error("Use map_draw; raw geometry stays on the device");
  const page: unknown[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const row of rows.slice(offset, offset + limit)) {
    const properties = input.fields
      ? Object.fromEntries(
          input.fields.map((k: string) => [
            k,
            property(row.properties, k) ?? null,
          ]),
        )
      : row.properties;
    const item =
      name === "workspace_result"
        ? { id: row.id, ...properties }
        : {
            id: row.id,
            geometryType: row.geometry?.type ?? null,
            properties,
          };
    const size = encoder.encode(JSON.stringify(item)).length;
    if (bytes + size > 256 * 1024) {
      if (!page.length)
        throw new Error("Row exceeds page size; select fewer fields");
      break;
    }
    bytes += size;
    page.push(item);
  }
  return {
    result: input.result,
    rows: page,
    total: rows.length,
    count: rows.length,
    offset,
    nextOffset: offset + page.length < rows.length ? offset + page.length : null,
    provenance: saved.meta,
  };
}

export async function runResultMerge(ctx: DataSpatialContext, input: any) {
  const entries = new Map<string, Feature>();
  const parents: ResultMeta[] = [];
  for (const ref of input.results) {
    const saved = await ctx.resolve(ref);
    parents.push(saved.meta);
    for (const feature of saved.collection.features) {
      const id = feature.id ?? feature.properties?.id;
      if (id == null) throw new Error("Merging requires stable source IDs");
      const key = String(id);
      const previous = entries.get(key);
      if (previous && canonical(previous) !== canonical(feature))
        throw new Error("Conflicting copies of " + key);
      entries.set(key, feature);
    }
  }
  return ctx.results.save(
    { type: "FeatureCollection", features: [...entries.values()] },
    { operation: "result_merge", inputs: parents },
  );
}

export async function runResultStyle(ctx: DataSpatialContext, input: any) {
  const saved = await ctx.resolve(input.result);
  const styled = thematic(saved.collection, input);
  return ctx.results.save(styled.collection, {
    operation: "result_style",
    inputs: [saved.meta],
    units: saved.meta.units,
    style: styled.style,
    legend: styled.legend,
    counts: styled.counts,
    unknown: styled.unknown,
    parameters: input,
  });
}

export async function runResultCheck(
  ctx: DataSpatialContext,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const saved = await ctx.resolve(input.result);
  const mask = input.excludeResult
    ? await ctx.resolve(input.excludeResult)
    : undefined;
  const checks = await checkPolygons(
    saved.collection,
    input,
    mask?.collection,
    signal,
    progress,
  );
  return {
    result: input.result,
    count: saved.collection.features.length,
    checks,
    provenance: saved.meta,
  };
}

export async function runBandsOrShape(
  ctx: DataSpatialContext,
  name: "spatial_bands" | "spatial_shape",
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const source = input.result ? await ctx.resolve(input.result) : undefined;
  if (name === "spatial_bands" && !source)
    throw new Error("Distance bands need a cached source result");
  const mask = input.excludeResult
    ? await ctx.resolve(input.excludeResult)
    : undefined;
  const result =
    name === "spatial_bands"
      ? await distanceBands(
          input,
          source!.collection,
          signal,
          progress,
          mask?.collection,
        )
      : await constructShape(input, source?.collection, signal, progress);
  signal.throwIfAborted();
  return ctx.results.save(result.collection, {
    operation: name,
    parameters: input,
    inputs: [...(source ? [source.meta] : []), ...(mask ? [mask.meta] : [])],
    summary: result.summary,
    units: result.units,
    notes: result.notes,
    scope: source ? "derived-from-retained-data" : "authored-geometry",
  });
}

export async function runFieldOperation(
  ctx: DataSpatialContext,
  name: "field_create" | "field_contours" | "field_inspect" | "field_release",
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  if (name === "field_create") {
    if (ctx.policy === "bounded" && ctx.fields.size >= 4)
      throw new Error(
        "Server field limit reached. Release an existing field first.",
      );
    const source = await ctx.resolve(input.result);
    const field = await createField(input, source.collection, signal, progress);
    const ref = "field-" + crypto.randomUUID();
    const meta: ResultMeta = {
      operation: name,
      parameters: input,
      inputs: [source.meta],
      scope: "derived-from-retained-data",
    };
    signal.throwIfAborted();
    if (ctx.policy === "bounded" && ctx.fields.size >= 4)
      throw new Error(
        "Server field limit reached. Release an existing field first.",
      );
    ctx.fields.set(ref, { field, meta });
    return { field: ref, ...field.description, provenance: meta };
  }
  const saved = ctx.fields.get(input.field);
  if (!saved)
    throw new Error("Unknown or released field; create a field first");
  if (name === "field_release") {
    ctx.fields.delete(input.field);
    return {
      released: input.field,
      sampleBytesFreed: saved.field.values.byteLength,
    };
  }
  if (name === "field_inspect") {
    return {
      field: input.field,
      ...saved.field.description,
      provenance: saved.meta,
    };
  }
  const result = await fieldContours(saved.field, input, signal, progress);
  signal.throwIfAborted();
  return ctx.results.save(result.collection, {
    operation: name,
    parameters: input,
    inputs: [saved.meta],
    summary: result.summary,
    units: result.units,
    notes: result.notes,
    field: input.field,
    scope: "derived-from-retained-data",
  });
}

export async function runSpatialOperation(
  ctx: DataSpatialContext,
  name: string,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const source = await ctx.resolve(input.result);
  const target = input.other ? await ctx.resolve(input.other) : undefined;
  const result = await spatialOperation(
    { ...input, operation: name.slice(8) } as SpatialInput,
    source.collection,
    target?.collection,
    signal,
    progress,
  );
  signal.throwIfAborted();
  if (input.field && (name === "spatial_join" || name === "spatial_grid")) {
    const meta = name === "spatial_join" ? target?.meta : source.meta;
    const unit = (meta?.units as Record<string, string> | undefined)?.[
      input.field
    ];
    if (unit)
      for (const metric of ["sum", "mean", "min", "max"])
        result.units[metric] = unit;
  }
  return ctx.results.save(result.collection, {
    operation: name,
    parameters: input,
    inputs: [source.meta, ...(target ? [target.meta] : [])],
    summary: result.summary,
    units: {
      ...((source.meta.units as Record<string, string>) ?? {}),
      ...result.units,
    },
    notes: result.notes,
    scope: "derived-from-retained-data",
  });
}

export function runResultAnalysis(
  ctx: DataSpatialContext,
  name: "result_filter" | "result_summary" | "feature_inspect",
  input: any,
) {
  const saved = ctx.snapshot(input.result);
  const rows = normalizeRows(saved.rows);
  if (name === "result_summary")
    return { ...summary(rows, input.field), provenance: saved.meta };
  if (name === "feature_inspect")
    return { ...inspectRow(rows, input), provenance: saved.meta };
  const filtered = filterRows(rows, input);
  return {
    ...ctx.results.save(rowFeatures(filtered.rows), {
      operation: name,
      parameters: input,
      inputs: [saved.meta],
      units: (saved.meta as ResultMeta).units,
    }),
    matched: filtered.matched,
    limited: filtered.limited,
  };
}

export async function runAnalyze(ctx: DataSpatialContext, input: any) {
  let region: Feature<Polygon | MultiPolygon> | undefined;
  let regionMeta: ResultMeta | undefined;
  if (input.operation === "within") {
    const saved = await ctx.resolve(input.regionResult);
    const shapes = saved.collection.features.filter((f) =>
      ["Polygon", "MultiPolygon"].includes(f.geometry.type),
    );
    if (shapes.length !== 1)
      throw new Error(
        "Spatial region must contain exactly one polygon or multipolygon; request a single isochrone band.",
      );
    region = shapes[0] as Feature<Polygon | MultiPolygon>;
    regionMeta = saved.meta;
  }
  const value = ctx.workspace.analyze({
    result: input.result,
    operation: input.operation,
    field: input.field,
    region,
  });
  return regionMeta ? { ...value, region: regionMeta } : value;
}

/** Consolidated V2 result_inspect dispatcher (rows | summary | stats | group | feature | check). */
export async function runResultInspect(
  ctx: DataSpatialContext,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const { mode, ...rest } = input ?? {};
  switch (mode) {
    case "rows":
      return runResultRows(ctx, "result_rows", rest);
    case "summary":
      return runResultAnalysis(ctx, "result_summary", rest);
    case "feature":
      return runResultAnalysis(ctx, "feature_inspect", rest);
    case "check":
      return runResultCheck(ctx, rest, signal, progress);
    case "stats": {
      if (!rest.field || typeof rest.field !== "string")
        throw new Error("result_inspect(mode='stats') requires a field name.");
      const saved = ctx.snapshot(rest.result);
      const rows = normalizeRows(saved.rows);
      const values = rows.map((row) => property(row.properties, rest.field));
      const stats = aggregate(values);
      return {
        result: rest.result,
        mode: "stats",
        field: rest.field,
        count: rows.length,
        known: stats.knownCount,
        unknown: stats.unknownCount,
        ...stats,
        provenance: saved.meta,
      };
    }
    case "group": {
      if (!rest.field || typeof rest.field !== "string")
        throw new Error("result_inspect(mode='group') requires a field name.");
      const saved = ctx.snapshot(rest.result);
      const rows = normalizeRows(saved.rows);
      const counts = new Map<string, { value: unknown; count: number }>();
      let unknown = 0;
      for (const row of rows) {
        const value = property(row.properties, rest.field);
        if (value == null) {
          unknown++;
          continue;
        }
        const key = JSON.stringify(value);
        const bucket = counts.get(key) ?? { value, count: 0 };
        bucket.count++;
        counts.set(key, bucket);
      }
      const groups = [...counts.values()].sort(
        (a, b) =>
          b.count - a.count || String(a.value).localeCompare(String(b.value)),
      );
      return {
        result: rest.result,
        mode: "group",
        field: rest.field,
        count: rows.length,
        groups,
        unknown,
        provenance: saved.meta,
      };
    }
    default:
      throw new Error(
        `Invalid result_inspect mode '${String(mode)}'. Expected one of: rows, summary, stats, group, feature, check.`,
      );
  }
}

/** Consolidated V2 result_transform dispatcher (filter | merge | style). */
export async function runResultTransform(
  ctx: DataSpatialContext,
  input: any,
) {
  const { mode, ...rest } = input ?? {};
  switch (mode) {
    case "filter":
      return runResultAnalysis(ctx, "result_filter", rest);
    case "merge":
      return runResultMerge(ctx, rest);
    case "style":
      return runResultStyle(ctx, rest);
    default:
      throw new Error(
        `Invalid result_transform mode '${String(mode)}'. Expected one of: filter, merge, style.`,
      );
  }
}

const SPATIAL_STANDARD_ACTIONS = new Set([
  "measure",
  "points",
  "buffer",
  "overlay",
  "clip",
  "hull",
  "nearest",
  "filter",
  "join",
  "grid",
]);

/** Consolidated V2 spatial_op dispatcher covering all 12 native spatial geometry actions. */
export async function runSpatialOp(
  ctx: DataSpatialContext,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const { action, ...rest } = input ?? {};
  if (action === "bands") {
    return runBandsOrShape(ctx, "spatial_bands", rest, signal, progress);
  }
  if (action === "shape") {
    return runBandsOrShape(ctx, "spatial_shape", rest, signal, progress);
  }
  if (typeof action === "string" && SPATIAL_STANDARD_ACTIONS.has(action)) {
    return runSpatialOperation(ctx, `spatial_${action}`, rest, signal, progress);
  }
  throw new Error(
    `Invalid spatial_op action '${String(action)}'. Expected one of: measure, points, buffer, overlay, clip, hull, nearest, filter, join, grid, bands, shape.`,
  );
}

/** Consolidated V2 field_op dispatcher (create | contours | inspect | release). */
export async function runFieldOp(
  ctx: DataSpatialContext,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const { action, ...rest } = input ?? {};
  switch (action) {
    case "create":
      return runFieldOperation(ctx, "field_create", rest, signal, progress);
    case "contours":
      return runFieldOperation(ctx, "field_contours", rest, signal, progress);
    case "inspect":
      return runFieldOperation(ctx, "field_inspect", rest, signal, progress);
    case "release":
      return runFieldOperation(ctx, "field_release", rest, signal, progress);
  }
  throw new Error(
    `Invalid field_op action '${String(action)}'. Expected one of: create, contours, inspect, release.`,
  );
}
