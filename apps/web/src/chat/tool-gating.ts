import { colorSchema } from "../../../../packages/chat/src/drawing-style";
import { objectSchema, positionSchema } from "../../../../packages/operations/src/registry";
import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { CatalogEntry } from "../../../../packages/operations/src/registry";
import type { ToolDefinition } from "../../../../packages/chat/src/protocol";
import { chatSpecs } from "../../../../packages/chat/src/tool-specs";
import { hasAutoScene } from "../../../../packages/scene/src/automatic";
import { hasRegion } from "../../../../packages/scene/src/regional";
import {
  automaticSceneSpecs,
  sceneSpecs,
} from "../../../../packages/scene/src/tools";
import { imageSpecs } from "./image-trace";
import { sheetRowsSpec } from "./spreadsheet";
import { waypointSpecs } from "./waypoints";

export type ToolSpecEntry = [string, string, Record<string, unknown>];

export interface ToolGatingState {
  mode: "device" | "server";
  hasImages: boolean;
  hasSheets: boolean;
  hasAcquisition: boolean;
  hasAutoScene: boolean;
  hasRegionalScene: boolean;
  hasSearch: boolean;
  hasReverse: boolean;
  hasPeaks: boolean;
  hasRouting: boolean;
  hasFeatures: boolean;
  hasBoundaries: boolean;
  hasSourceObjects: boolean;
  hasWorkspaceState: boolean;
  hasRecipes: boolean;
  hasFields: boolean;
  hasCharts: boolean;
  hasLayers: boolean;
  hasAppearance?: boolean;
  serverSupportedTools?: ReadonlySet<string>;
}

const IMAGE_TOOLS = new Set([
  "image_register",
  "image_trace",
  "image_trace_color",
]);
const SPREADSHEET_TOOLS = new Set(["spreadsheet_rows"]);
const AUTO_SCENE_TOOLS = new Set(["scene_find", "scene_sketch"]);
const REGIONAL_SCENE_TOOLS = new Set(["scene_read", "scene_geometry"]);
const ACQUISITION_TOOLS = new Set([
  "acquisition_catalog",
  "acquisition_plan",
  "acquisition_save",
  "acquisition_status",
]);
const ROUTING_TOOLS = new Set(["route", "isochrone", "route_waypoints"]);
const SEARCH_TOOLS = new Set(["search", "geocode_addresses"]);
const BOUNDARY_TOOLS = new Set(["boundary_search", "boundary_lookup"]);
const OBJECT_TOOLS = new Set([
  "source_catalog",
  "object_search",
  "object_get",
  "object_members",
]);
const FIELD_FOLLOWUP_TOOLS = new Set([
  "field_contours",
  "field_inspect",
  "field_release",
]);
const LAYER_EDIT_TOOLS = new Set(["map_style", "map_undo"]);

export function deriveToolGatingState(input: {
  mode: "device" | "server";
  readers: AtlasReader[];
  serverIndex: number;
  enabledPurposes: ReadonlySet<string>;
  hasImages: boolean;
  hasSheets: boolean;
  hasAcquisition: boolean;
  hasRouter: boolean;
  hasWorkspaceState: boolean;
  hasRecipes: boolean;
  hasFields: boolean;
  hasCharts: boolean;
  hasLayers: boolean;
  hasAppearance?: boolean;
  serverSupportedTools?: ReadonlySet<string>;
}): ToolGatingState {
  const activeReaders = (
    input.mode === "server"
      ? [input.readers[input.serverIndex]].filter(
          (r): r is AtlasReader => Boolean(r),
        )
      : input.readers
  );
  const manifests = activeReaders.map((r) => r.index.manifest);
  const enabled = input.enabledPurposes;

  return {
    mode: input.mode,
    hasImages: input.hasImages,
    hasSheets: input.hasSheets,
    hasAcquisition: input.hasAcquisition,
    hasAutoScene:
      enabled.has("ai-scene") && manifests.some((m) => hasAutoScene(m)),
    hasRegionalScene:
      input.mode === "device" &&
      enabled.has("features") &&
      manifests.some((m) => hasRegion(m)),
    hasSearch:
      enabled.has("search") &&
      manifests.some((m) => m.capabilities.includes("location-search")),
    hasReverse:
      enabled.has("search") &&
      manifests.some((m) => m.capabilities.includes("reverse-street")),
    hasPeaks:
      enabled.has("queries") &&
      manifests.some((m) => m.capabilities.includes("peak-query")),
    hasRouting:
      enabled.has("routing") &&
      (input.mode === "server"
        ? manifests.some((m) => Boolean(m.transport))
        : input.hasRouter),
    hasFeatures:
      enabled.has("features") &&
      manifests.some(
        (m) =>
          m.capabilities.includes("feature-extraction") ||
          (m.featureKinds?.length ?? 0) > 0,
      ),
    hasBoundaries:
      enabled.has("features") &&
      manifests.some((m) =>
        m.capabilities.includes("administrative-boundaries"),
      ),
    hasSourceObjects:
      enabled.has("features") &&
      manifests.some((m) => m.capabilities.includes("source-objects")),
    hasWorkspaceState: input.hasWorkspaceState,
    hasRecipes: input.hasRecipes,
    hasFields: input.hasFields,
    hasCharts: input.hasCharts,
    hasLayers: input.hasLayers,
    hasAppearance: input.hasAppearance,
    serverSupportedTools: input.serverSupportedTools,
  };
}

export function shouldIncludeTool(
  name: string,
  state: ToolGatingState,
): boolean {
  if (IMAGE_TOOLS.has(name)) return state.hasImages;
  if (SPREADSHEET_TOOLS.has(name)) return state.hasSheets;
  if (AUTO_SCENE_TOOLS.has(name)) {
    return (
      state.hasAutoScene &&
      (state.mode === "device" ||
        !state.serverSupportedTools ||
        state.serverSupportedTools.has(name))
    );
  }
  if (REGIONAL_SCENE_TOOLS.has(name)) return state.hasRegionalScene;
  if (ACQUISITION_TOOLS.has(name)) return state.hasAcquisition;
  if (name === "recipe_define")
    return state.hasWorkspaceState || state.hasRecipes;
  if (name === "recipe_run") return state.hasRecipes;
  if (ROUTING_TOOLS.has(name)) return state.hasRouting;
  if (SEARCH_TOOLS.has(name)) return state.hasSearch;
  if (name === "reverse") return state.hasReverse;
  if (name === "query_peaks") {
    return (
      state.hasPeaks &&
      (state.mode === "device" ||
        !state.serverSupportedTools ||
        state.serverSupportedTools.has(name))
    );
  }
  if (name === "place_geometry")
    return state.hasSearch && (state.hasFeatures || state.hasBoundaries);
  if (name === "street_pattern") {
    return (
      state.hasSearch &&
      state.hasFeatures &&
      (state.mode === "device" ||
        Boolean(state.serverSupportedTools?.has(name)))
    );
  }
  if (BOUNDARY_TOOLS.has(name)) return state.hasBoundaries;
  if (OBJECT_TOOLS.has(name)) return state.hasSourceObjects;
  if (FIELD_FOLLOWUP_TOOLS.has(name)) return state.hasFields;
  if (name === "chart_remove") return state.hasCharts;
  if (LAYER_EDIT_TOOLS.has(name)) return state.hasLayers;
  if (name === "map_export") return state.hasWorkspaceState || state.hasLayers;
  if (name === "map_appearance") return state.hasAppearance !== false;
  return true;
}

export function gatingCacheKey(state: ToolGatingState): string {
  const flags = [
    state.mode,
    state.hasImages,
    state.hasSheets,
    state.hasAcquisition,
    state.hasAutoScene,
    state.hasRegionalScene,
    state.hasSearch,
    state.hasReverse,
    state.hasPeaks,
    state.hasRouting,
    state.hasFeatures,
    state.hasBoundaries,
    state.hasSourceObjects,
    state.hasWorkspaceState,
    state.hasRecipes,
    state.hasFields,
    state.hasCharts,
    state.hasLayers,
    state.hasAppearance !== false,
  ]
    .map((v) => (typeof v === "boolean" ? (v ? "1" : "0") : v))
    .join(":");
  const serverKey = state.serverSupportedTools
    ? [...state.serverSupportedTools].sort().join(",")
    : "";
  return `${flags}|${serverKey}`;
}

const refSchema = { type: "string", minLength: 1, maxLength: 100 };
const boundsSchema = {
  type: "array",
  items: { type: "number" },
  minItems: 4,
  maxItems: 4,
};

const annotationItemSchema = objectSchema(
  {
    point: positionSchema,
    coordinates: positionSchema,
    label: { type: "string", minLength: 1, maxLength: 120 },
    title: { type: "string", minLength: 1, maxLength: 120 },
    name: { type: "string", minLength: 1, maxLength: 120 },
    subtitle: { type: "string", maxLength: 300 },
    note: { type: "string", maxLength: 300 },
    number: { type: "integer", minimum: 1, maximum: 999 },
    color: colorSchema,
  },
  [],
);

export const browserMapInteractionSpecs: ToolSpecEntry[] = [
  [
    "map_camera",
    "Control the map camera directly without creating a dummy layer. Use action:'fit' with bounds, layer, or result; action:'fly_to' with center [lon,lat] and optional zoom (0–22); or action:'overview' to frame loaded maps or drawings.",
    objectSchema(
      {
        action: { enum: ["fit", "fly_to", "overview"] },
        result: refSchema,
        layer: refSchema,
        bounds: boundsSchema,
        center: positionSchema,
        zoom: { type: "number", minimum: 0, maximum: 22 },
        paddingPx: { type: "integer", minimum: 0, maximum: 200 },
        scope: { enum: ["maps", "drawings", "all"] },
      },
      ["action"],
    ),
  ],
  [
    "map_annotate",
    "Add storytelling map annotations without raw GeoJSON boilerplate: callout pins (kind:'pin'), numbered sequence stops (kind:'stops'), or geodesic distance/bearing rulers (kind:'ruler'). Set fit:true to frame immediately.",
    objectSchema(
      {
        kind: { enum: ["pin", "stops", "ruler"] },
        title: { type: "string", minLength: 1, maxLength: 80 },
        color: colorSchema,
        fit: { type: "boolean" },
        point: positionSchema,
        coordinates: positionSchema,
        label: { type: "string", minLength: 1, maxLength: 160 },
        subtitle: { type: "string", maxLength: 300 },
        note: { type: "string", maxLength: 300 },
        items: { type: "array", items: annotationItemSchema, minItems: 1, maxItems: 50 },
        stops: { type: "array", items: annotationItemSchema, minItems: 1, maxItems: 50 },
        connect: { type: "boolean" },
        from: positionSchema,
        to: positionSchema,
        points: { type: "array", items: positionSchema, minItems: 2, maxItems: 50 },
      },
      ["kind"],
    ),
  ],
  [
    "map_appearance",
    "Toggle base map display layers (land, water, roads, railways, buildings, peaks, boundaries, labels, coverageOutlines), switch theme ('dark', 'light', 'system'), or reset:true to restore defaults.",
    objectSchema(
      {
        layers: objectSchema(
          {
            land: { type: "boolean" },
            water: { type: "boolean" },
            roads: { type: "boolean" },
            railways: { type: "boolean" },
            buildings: { type: "boolean" },
            peaks: { type: "boolean" },
            boundaries: { type: "boolean" },
            labels: { type: "boolean" },
            coverageOutlines: { type: "boolean" },
          },
          [],
        ),
        theme: { enum: ["dark", "light", "system"] },
        reset: { type: "boolean" },
      },
      [],
    ),
  ],
  [
    "map_export",
    "Generate a downloadable GeoJSON, CSV, or GPX file card inside chat from a cached result or drawn layer.",
    objectSchema(
      {
        format: { enum: ["geojson", "csv", "gpx"] },
        result: refSchema,
        layer: refSchema,
        title: { type: "string", minLength: 1, maxLength: 80 },
      },
      ["format"],
    ),
  ],
];

function augmentMapDrawSpec(spec: ToolSpecEntry): ToolSpecEntry {
  const [name, description, parameters] = spec;
  if (name !== "map_draw") return spec;
  const props = (parameters as { properties?: Record<string, unknown> }).properties;
  if (!props || "fit" in props) return spec;
  return [
    name,
    description + " Pass fit:true to frame the map to the new drawing in the same call.",
    {
      ...parameters,
      properties: {
        ...props,
        fit: {
          type: "boolean",
          description: "Frame the map camera to this drawing immediately.",
        },
      },
    },
  ];
}

export function allChatToolSpecs(): ToolSpecEntry[] {
  const baseSpecs: ToolSpecEntry[] = [
    ...chatSpecs.map(augmentMapDrawSpec),
    ...imageSpecs,
    ...waypointSpecs,
    sheetRowsSpec,
    ...automaticSceneSpecs,
    ...sceneSpecs,
  ];
  const seen = new Set(baseSpecs.map(([name]) => name));
  for (const spec of browserMapInteractionSpecs) {
    if (!seen.has(spec[0])) {
      baseSpecs.push(spec);
      seen.add(spec[0]);
    }
  }
  return baseSpecs;
}

export function filterChatToolSpecs(
  specs: ToolSpecEntry[],
  state: ToolGatingState,
): ToolSpecEntry[] {
  return specs.filter(([name]) => shouldIncludeTool(name, state));
}

export function buildGatedToolDefinitions(
  descriptors: CatalogEntry[],
  state: ToolGatingState,
): ToolDefinition[] {
  const specDefinitions = filterChatToolSpecs(allChatToolSpecs(), state).map(
    ([name, description, parameters]) => ({
      type: "function" as const,
      function: {
        name,
        description:
          state.mode === "server" &&
          !name.startsWith("acquisition_") &&
          !name.startsWith("map_") &&
          !name.startsWith("chart_") &&
          !name.startsWith("image_") &&
          name !== "spreadsheet_rows" &&
          name !== "run_code"
            ? description
                .replaceAll("on this device", "on the selected server")
                .replaceAll("locally", "in this session")
            : description,
        parameters,
      },
    }),
  );

  return [
    ...descriptors.map((d) => ({
      type: "function" as const,
      function: {
        name: d.id,
        description: d.description,
        parameters: d.inputSchema,
      },
    })),
    ...specDefinitions,
  ];
}
