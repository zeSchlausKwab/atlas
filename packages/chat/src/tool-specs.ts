import { acquisitionSpecs } from "../../acquisition/src/tools";
import { objectSpecs } from "../../objects/src/tools";
import { boundarySpecs } from "../../boundaries/src/tools";
import { objectSchema, positionSchema } from "../../operations/src/registry";
import { colorSchema, drawingStyleSchema, legendSchema } from "./drawing-style";
import { analysisSpecs, chartSpecs } from "./analysis-specs";
const ref = { type: "string", minLength: 1, maxLength: 100 };
const profile = { enum: ["walking", "cycling", "driving"] };
const text = { type: "string", minLength: 1, maxLength: 120 };
export const chatSpecs: Array<[string, string, Record<string, unknown>]> = [
  ...acquisitionSpecs,
  ...analysisSpecs,
  ...objectSpecs,
  ...boundarySpecs,
  ...chartSpecs,
  [
    "street_pattern",
    "Measure local street orientation within a radius around ONE indexed search candidate. Uses nearby same-name ways to refine the center, clips retained roads, and returns a styled drawing, length-weighted directions, sector labels attached to example streets and named OSM IDs. Same point and radius reuse roads on follow-up. Set includeFootways for pedestrian, cycling and path ways. Use draw:true to display and frame the result immediately when requested.",
    objectSchema(
      {
        result: ref,
        id: text,
        radiusMeters: { type: "integer", minimum: 50, maximum: 2000 },
        includeFootways: { type: "boolean" },
        draw: { type: "boolean" },
      },
      ["result", "id", "radiusMeters"],
    ),
  ],
  [
    "run_code",
    "Run custom JavaScript on cached results in an isolated browser QuickJS worker. Pass optional worksheet IDs in sheets; data.sheets[id] contains columns and rows of {number, values} in original order. Pass result IDs in results; data.results[id] has rows (full retained attributes and geometry when prepared) and meta (coverage/provenance). Geo results additionally have collection. Write a synchronous function body with return for a concise summary. console.log records diagnostics. emit(GeoJSON FeatureCollection) stores computed geometry locally and returns a result ID for map_draw; never return raw geometry in the summary. geo.area(feature) returns square metres; geo.intersects(a,b) tests GeoJSON intersection. data is frozen. No fetch, DOM, imports, credentials or host APIs. A fresh JS context per call; use result references to reuse data. Stop cancels execution.",
    objectSchema(
      {
        code: { type: "string", minLength: 1 },
        results: { type: "array", items: ref, uniqueItems: true },
        sheets: { type: "array", items: ref, maxItems: 4, uniqueItems: true },
      },
      ["code"],
    ),
  ],
  [
    "map_context",
    "Get available datasets, cache state and camera/reference bounds. Camera bounds and an optional pinned rectangle are context only; they do not restrict named-place requests.",
    objectSchema({}),
  ],
  [
    "search",
    "Search addresses or named places across ALL selected maps regardless of viewport or pinned rectangle. Optional tag (e.g. leisure=park) filters BEFORE ranking/page limits so transit stops and addresses cannot crowd out parks. Returns ranked candidates with context/tags and a point result reference. Points are not place boundaries: use place_geometry for a chosen footprint; clarify ambiguous matches.",
    objectSchema(
      {
        query: text,
        tag: objectSchema({ key: text, value: text }, ["key", "value"]),
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      ["query"],
    ),
  ],
  [
    "place_geometry",
    "Retrieve the retained source footprint of ONE chosen search candidate, independent of the camera. Pass the search result reference and its exact OSM id; family defaults to land (parks). Returns full geometry, bounds and boundaryAvailable. Use its polygon with spatial_filter after preparing its bounds. An empty result means no retained polygon was found at the search anchor, not absence in the real world. Never substitute a guessed circle/box; ask for clarification if necessary.",
    objectSchema(
      {
        result: ref,
        id: text,
        family: { enum: ["land", "water", "buildings", "boundaries"] },
      },
      ["result", "id"],
    ),
  ],
  [
    "reverse",
    "Find the nearest retained street within 1 km; not house-number reverse geocoding.",
    objectSchema({ point: positionSchema }),
  ],
  [
    "query_peaks",
    "Find the highest recorded peak or top peaks across ALL selected maps (independent of the viewport unless bounds are provided). Reads dedicated peak indexes (query/peaks and query/peaks-data). Omit bounds/minElevation and keep default limit:1 for an instant highest-peak summary; pass limit>1, bounds, or minElevation to rank multiple deduplicated peaks. Saves returned peaks as a drawable point result reference for map_draw/map_view. Recorded OSM numeric elevations only (not a terrain DEM maximum); unknown elevations are counted separately.",
    objectSchema(
      {
        bounds: {
          type: "array",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
        },
        minElevation: { type: "number" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      [],
    ),
  ],
  [
    "analyze",
    "Compute count, numeric stats (including unknowns), or grouping on a RESULT ID returned by workspace_query (never a workspace ID). Query without filters first to analyze all rows. 'within' filters geometry intersection with ONE polygon from regionResult, e.g. one approximate isochrone. Requires geometry:true for buildings.",
    objectSchema(
      {
        result: ref,
        operation: { enum: ["count", "stats", "group", "within"] },
        field: { type: "string", maxLength: 270 },
        regionResult: ref,
      },
      ["result", "operation"],
    ),
  ],
  [
    "route",
    "Compute a route on this device across compatible selected maps. Coordinates must be resolved, not guessed. Saves geometry as a result reference; call map_draw to show it.",
    objectSchema({ start: positionSchema, end: positionSchema, profile }, [
      "start",
      "end",
      "profile",
    ]),
  ],
  [
    "isochrone",
    "Compute an approximate reachable area on this device. Saves a polygon result reference. Use one band for spatial filtering.",
    objectSchema(
      {
        start: positionSchema,
        profile,
        bands: {
          type: "array",
          items: { type: "integer", minimum: 60, maximum: 1800 },
          minItems: 1,
          maxItems: 4,
        },
      },
      ["start", "profile", "bands"],
    ),
  ],
  [
    "map_draw",
    "Draw a cached result or authored GeoJSON. Supports per-feature colors, marker radii and text/number labels via style property bindings, plus a legend. For categories/height bands/grids use run_code to emit computed properties (e.g. fill, label, radius), then bind colorProperty/labelProperty/radiusProperty. Use center labels and pointRadius:12 for numbered stops in ONE layer. Sizes are screen pixels. Dense labels declutter; geometry remains. Returns a removable layer ID.",
    objectSchema(
      {
        result: ref,
        geojson: {
          type: "object",
          description:
            "Small authored drawing only. Use result references for source objects.",
        },
        title: { type: "string", minLength: 1, maxLength: 80 },
        color: colorSchema,
        style: drawingStyleSchema,
        legend: legendSchema,
      },
      ["title"],
    ),
  ],
  [
    "map_style",
    "Restyle an existing chat layer without fetching or recomputing geometry. Omitted fields stay unchanged; style is merged, null property bindings are removed, legend replaces the previous legend ([] clears it). Use for opacity, sizes, label changes or switching existing property bindings; new computed values need run_code and a new drawing.",
    objectSchema(
      {
        layer: ref,
        title: { type: "string", minLength: 1, maxLength: 80 },
        color: colorSchema,
        style: drawingStyleSchema,
        legend: legendSchema,
      },
      ["layer"],
    ),
  ],
  [
    "map_screenshot",
    "See the current Atlas map as an image, including painted map layers, labels and chat drawings. Captures the map canvas on the device in either execution mode. HTML controls, legend panels and chat are outside the image. Loading, missing and fallback information describes the captured frame.",
    objectSchema({}),
  ],
  [
    "map_view",
    "Fit the map to a result or drawing layer. Does not change the analysis selection.",
    objectSchema({ result: ref, layer: ref }, []),
  ],
  [
    "map_undo",
    "Remove a specific chat drawing, or the most recent chat layer. Source data and manual tool overlays stay unchanged.",
    objectSchema({ layer: ref }, []),
  ],
];
