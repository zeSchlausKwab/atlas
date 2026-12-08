import { objectSchema } from "../../operations/src/registry";
import { colorSchema } from "./drawing-style";
import { recipeOpSpec, recipeSpecs } from "./recipe-specs";
import { constructionSpecs, fieldOpSpec } from "./construction-specs";
const ref = { type: "string", minLength: 1 };
const field = {
  type: "string",
  minLength: 1,
  description:
    "Property name or dotted path (e.g. tags.highway, address.street, geometryType). OSM tags require the 'tags.' prefix.",
};
const bounds = {
  type: "array",
  items: { type: "number" },
  minItems: 4,
  maxItems: 4,
};
const position = {
  type: "array",
  items: { type: "number" },
  minItems: 2,
  maxItems: 2,
};
const positive = { type: "number", exclusiveMinimum: 0 };
export const conditionSchema = objectSchema(
  {
    field,
    op: { enum: ["eq", "exists", "gt", "gte", "lt", "lte", "contains"] },
    value: { type: ["string", "number", "boolean"] },
  },
  ["field", "op", "value"],
);

/** Consolidated V2 inspection tool replacing workspace_result/result_rows/result_summary/result_check/feature_inspect/analyze. */
export const resultInspectSpec: [string, string, Record<string, unknown>] = [
  "result_inspect",
  "Inspect any cached workspace or geometry RESULT ID without new reads. mode='rows' pages normalized attributes (offset, limit<=100, fields); mode='summary' reports fields, geometry types, and optional field stats/categories; mode='stats' computes numeric stats on field (reporting unknowns separately); mode='group' counts distinct values of field; mode='feature' reads one feature by id or index; mode='check' verifies polygon validity, summed area, optional disjointness, clip bounds, and excludeResult mask.",
  objectSchema(
    {
      result: ref,
      mode: { enum: ["rows", "summary", "stats", "group", "feature", "check"] },
      field,
      fields: { type: "array", items: ref },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      id: ref,
      index: { type: "integer", minimum: 0 },
      disjoint: { type: "boolean" },
      bounds,
      excludeResult: ref,
      toleranceM2: { type: "number", minimum: 0 },
    },
    ["result", "mode"],
  ),
];

/** Consolidated V2 transform tool replacing result_filter, result_merge, result_style. */
export const resultTransformSpec: [string, string, Record<string, unknown>] = [
  "result_transform",
  "Transform cached results into a new reusable result with zero map reads. mode='filter' filters/sorts result (where AND conditions, ids, sort, limit); mode='merge' combines and deduplicates results[] by stable source ID; mode='style' applies thematic colors/breaks/categories/labelField/unit so map_draw inherits style and legend automatically.",
  objectSchema(
    {
      mode: { enum: ["filter", "merge", "style"] },
      result: ref,
      results: { type: "array", items: ref, minItems: 1 },
      where: { type: "array", items: conditionSchema },
      ids: { type: "array", items: ref },
      sort: objectSchema({ field, direction: { enum: ["asc", "desc"] } }, [
        "field",
      ]),
      limit: { type: "integer", minimum: 1 },
      field: ref,
      breaks: { type: "array", minItems: 1, items: { type: "number" } },
      categories: {
        type: "array",
        minItems: 1,
        items: objectSchema(
          { value: { type: ["string", "number", "boolean"] }, label: ref },
          ["value"],
        ),
      },
      colors: { type: "array", minItems: 1, items: colorSchema },
      labelField: ref,
      unit: ref,
      unknownColor: colorSchema,
    },
    ["mode"],
  ),
];

/** Consolidated V2 spatial geometry tool replacing all 12 spatial_* tools. */
export const spatialOpSpec: [string, string, Record<string, unknown>] = [
  "spatial_op",
  "Run typed spherical/planar geometry operations on cached results with zero map reads. action: 'measure' (areaM2/lengthM/perimeterM), 'points' (mode: surface|centroid), 'buffer' (distanceMeters), 'overlay' (mode: union|intersection|difference, optional other), 'clip' (bounds), 'hull', 'nearest' (other, maxDistanceMeters, mode: source|connectors), 'filter' (other, mode: intersects|representative_within, invert?), 'join' (other, mode?, field?), 'grid' (bounds, cellMeters, field?), 'bands' (distancesMeters[], excludeSource?, excludeResult?, bounds?), 'shape' (kind: circle|rectangle|polygon|corridor, center/radiusMeters/bounds/rings/result).",
  objectSchema(
    {
      action: {
        enum: [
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
          "bands",
          "shape",
        ],
      },
      result: ref,
      other: ref,
      mode: {
        enum: [
          "surface",
          "centroid",
          "union",
          "intersection",
          "difference",
          "source",
          "connectors",
          "intersects",
          "representative_within",
        ],
      },
      distanceMeters: positive,
      maxDistanceMeters: positive,
      distancesMeters: { type: "array", items: positive, minItems: 1 },
      bounds,
      cellMeters: positive,
      field,
      invert: { type: "boolean" },
      excludeSameId: { type: "boolean" },
      excludeSource: { type: "boolean" },
      excludeResult: ref,
      toleranceMeters: positive,
      kind: { enum: ["circle", "rectangle", "polygon", "corridor"] },
      center: position,
      radiusMeters: positive,
      rings: {
        type: "array",
        minItems: 1,
        items: { type: "array", minItems: 3, items: position },
      },
    },
    ["action"],
  ),
];

/** Consolidated V2 chart tool replacing chart_show and chart_remove. */
export const chartOpSpec: [string, string, Record<string, unknown>] = [
  "chart_op",
  "Show or remove linked interactive charts on the device from cached results. action='show' renders histogram/categories (needs field), scatter (needs x, y), or table (optional columns) with title and unit; action='remove' deletes chart by ID.",
  objectSchema(
    {
      action: { enum: ["show", "remove"] },
      result: ref,
      chart: ref,
      title: { type: "string", minLength: 1 },
      kind: { enum: ["histogram", "categories", "scatter", "table"] },
      field,
      x: field,
      y: field,
      bins: { type: "integer", minimum: 1 },
      columns: { type: "array", items: field, minItems: 1 },
      unit: { type: "string" },
    },
    ["action"],
  ),
];

export const analysisSpecsV2: Array<[string, string, Record<string, unknown>]> =
  [
    resultInspectSpec,
    resultTransformSpec,
    spatialOpSpec,
    fieldOpSpec,
    recipeOpSpec,
  ];

export const chartSpecsV2: Array<[string, string, Record<string, unknown>]> = [
  chartOpSpec,
];

export const analysisSpecs: Array<[string, string, Record<string, unknown>]> = [
  ...constructionSpecs,
  ...recipeSpecs,
  ...analysisSpecsV2,
  [
    "spatial_measure",
    "Add areaM2 for polygons, lengthM for roads/rails/water lines, perimeterM for polygon outer and hole boundaries. Spherical units; non-applicable values null. Returns a cached result with original attributes. Use result_summary, result_filter, chart_show or map_draw next.",
    objectSchema({ result: ref }, ["result"]),
  ],
  [
    "spatial_points",
    "Convert each geometry to one representative surface point (default, on/inside the feature), or a vertex-mean centroid that may fall outside polygons. Preserves attributes/IDs. Useful for labels, proportional markers and proximity; these are not entrances.",
    objectSchema({ result: ref, mode: { enum: ["surface", "centroid"] } }, [
      "result",
    ]),
  ],
  [
    "spatial_buffer",
    "Buffer points, lines or polygons by distanceMeters. Useful for river/rail/road corridors or POI catchments by straight-line distance. Returns one polygon per source, preserving attributes; overlaps remain until spatial_overlay union. Approximate geographic buffers, not walking areas.",
    objectSchema({ result: ref, distanceMeters: positive }, [
      "result",
      "distanceMeters",
    ]),
  ],
  [
    "spatial_overlay",
    "Union, intersection or difference of polygon sets, dissolving each side first. Preserves holes. Use union with only result to dissolve overlapping buffers. For filtering points/lines use spatial_filter; rectangle clipping uses spatial_clip. Combined properties describe operation/area; input provenance is retained.",
    objectSchema(
      {
        result: ref,
        other: ref,
        mode: { enum: ["union", "intersection", "difference"] },
      },
      ["result", "mode"],
    ),
  ],
  [
    "spatial_clip",
    "Clip point, line and polygon geometry to a rectangle. Use before measurement for lengths/areas within a study boundary; preserves source attributes.",
    objectSchema({ result: ref, bounds }, ["result", "bounds"]),
  ],
  [
    "spatial_hull",
    "Create one convex hull around cached geometry. This can include large gaps; it is not a coverage boundary or reachable area. Collinear or insufficient points return an empty result.",
    objectSchema({ result: ref }, ["result"]),
  ],
  [
    "spatial_nearest",
    "For each source representative point find the nearest retained target geometry within maxDistanceMeters. Works for POIs, roads, rails, water and polygons. Adds distanceM, nearestId/name/point, matched. Null means no match within radius, not real-world absence. Straight-line distance, not routing or minimum footprint separation. mode:connectors draws links (unmatched retain source geometry).",
    objectSchema(
      {
        result: ref,
        other: ref,
        maxDistanceMeters: positive,
        excludeSameId: { type: "boolean" },
        mode: { enum: ["source", "connectors"] },
      },
      ["result", "other", "maxDistanceMeters"],
    ),
  ],
  [
    "spatial_filter",
    "Retain source geometries that intersect any target geometry (including touching), or whose representative point is within/on a target polygon. invert:true selects non-matches. Returns whole features; not clipping. For proximity, buffer the target first.",
    objectSchema(
      {
        result: ref,
        other: ref,
        mode: { enum: ["intersects", "representative_within"] },
        invert: { type: "boolean" },
        excludeSameId: { type: "boolean" },
      },
      ["result", "other"],
    ),
  ],
  [
    "spatial_join",
    "For each source geometry count intersecting target features: matchCount and matchIds. Optionally aggregate a numeric target field into sum/mean/min/max and knownCount/unknownCount. mode:representative_within tests each source representative point inside target polygons. Use polygons as source and POIs as target to count POIs per area. Overlapping sources can count a target multiple times.",
    objectSchema(
      {
        result: ref,
        other: ref,
        mode: { enum: ["intersects", "representative_within"] },
        field,
        excludeSameId: { type: "boolean" },
      },
      ["result", "other"],
    ),
  ],
  [
    "spatial_grid",
    "Aggregate cached features into an approximately cellMeters-sized geographic square grid within bounds. One representative surface point assigns each feature to one cell. Returns count, areaM2, densityPerKm2; optional numeric field adds sum/mean/min/max and knownCount/unknownCount. Empty cells retained. Does NOT measure clipped road length or polygon cover per cell. Count is retained features, not population.",
    objectSchema({ result: ref, bounds, cellMeters: positive, field }, [
      "result",
      "bounds",
      "cellMeters",
    ]),
  ],
  [
    "result_filter",
    "Filter/sort cached source or derived geometry results, including spatial metrics. AND conditions; unknown values fail numeric comparisons. Optionally keep a requested top N with limit; response reports total matches before that selection. ids matches exact source IDs. No new source reads.",
    objectSchema(
      {
        result: ref,
        where: { type: "array", items: conditionSchema },
        ids: { type: "array", items: ref },
        sort: objectSchema({ field, direction: { enum: ["asc", "desc"] } }, [
          "field",
        ]),
        limit: { type: "integer", minimum: 1 },
      },
      ["result"],
    ),
  ],
  [
    "result_summary",
    "Inspect any cached result: property names/types, geometry counts, and numeric statistics or category counts for an optional field. Unknowns reported separately; numeric strings are not silently converted. Includes provenance and units of derived operations. Use this instead of code for measurements and grouping.",
    objectSchema({ result: ref, field }, ["result"]),
  ],
  [
    "feature_inspect",
    "Read one cached feature's attributes, source identity, geometry type and provenance without returning raw geometry. Select exact id or zero-based index. For interactive inspection the user can also click Inspect drawings.",
    objectSchema(
      { result: ref, id: ref, index: { type: "integer", minimum: 0 } },
      ["result"],
    ),
  ],
];
export const chartSpecs: Array<[string, string, Record<string, unknown>]> = [
  [
    "chart_show",
    "Show a linked histogram, categorical bar chart, scatterplot or attribute table from a cached result. Charts are interactive on the device: selecting a bar, point, or table row highlights its source geometry. histogram/categories need field; scatter needs x and y. histogram bins default 12. Counts include all retained rows; missing/non-numeric values reported separately. Table columns are property paths. Use meaningful title and unit; this does not fetch source data.",
    objectSchema(
      {
        result: ref,
        title: { type: "string", minLength: 1 },
        kind: { enum: ["histogram", "categories", "scatter", "table"] },
        field,
        x: field,
        y: field,
        bins: { type: "integer", minimum: 1 },
        columns: { type: "array", items: field, minItems: 1 },
        unit: { type: "string" },
      },
      ["result", "title", "kind"],
    ),
  ],
  [
    "chart_remove",
    "Remove a chart from the analysis panel. Cached results stay available.",
    objectSchema({ chart: ref }, ["chart"]),
  ],
];
