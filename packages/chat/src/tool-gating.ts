import type { AtlasReader } from "../../format/src/reader";
import type { CatalogEntry } from "../../operations/src/registry";
import type { ToolDefinition } from "./protocol";
import { chatSpecsV2 } from "./tool-specs";

export type ToolSpecEntry = [string, string, Record<string, unknown>];

export interface ToolGatingState {
  mode: "device" | "server";
  hasImages: boolean;
  hasSheets: boolean;
  hasAcquisition: boolean;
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

/** Tools whose successful execution establishes workspace/result state and unlocks post-load analysis tools. */
export const WORKSPACE_STATE_TOOLS: ReadonlySet<string> = new Set([
  "workspace_prepare",
  "workspace_query",
  "search",
  "query_peaks",
  "place_geometry",
  "boundary_search",
  "boundary_lookup",
  "object_query",
  "object_get",
  "route",
  "isochrone",
  "route_waypoints",
  "geocode_addresses",
  "spatial_op",
  "spatial_shape",
  "spatial_bands",
  "street_pattern",
  "run_code",
]);

const RETIRED_V1_TOOLS = new Set([
  "scene_find",
  "scene_sketch",
  "scene_read",
  "scene_geometry",
  "workspace_catalog",
  "workspace_result",
  "map_view",
]);

const IMAGE_TOOLS = new Set([
  "image_op",
  "image_register",
  "image_trace",
  "image_trace_color",
]);
const SPREADSHEET_TOOLS = new Set(["spreadsheet_rows"]);
const ACQUISITION_TOOLS = new Set([
  "acquisition_op",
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
  "object_query",
  "object_search",
  "object_get",
  "object_members",
]);
const POST_LOAD_RESULT_TOOLS = new Set([
  "result_inspect",
  "result_transform",
  "spatial_op",
  "workspace_release",
]);
const LAYER_EDIT_TOOLS = new Set(["map_style", "map_undo"]);
const DEVICE_ONLY_TOOLS = new Set([
  "run_code",
  "spreadsheet_rows",
  "image_op",
  "acquisition_op",
  "chart_op",
  "map_draw",
  "map_annotate",
  "map_camera",
  "map_appearance",
  "map_style",
  "map_undo",
  "map_screenshot",
  "map_export",
  "map_context",
]);

function serverAllows(name: string, state: ToolGatingState): boolean {
  if (state.mode !== "server") return true;
  if (DEVICE_ONLY_TOOLS.has(name)) return true;
  if (!state.serverSupportedTools) return true;
  return state.serverSupportedTools.has(name);
}

export function deriveToolGatingState(input: {
  mode: "device" | "server";
  readers: readonly AtlasReader[];
  serverIndex?: number;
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
  const idx = input.serverIndex ?? 0;
  const activeReaders =
    input.mode === "server"
      ? [input.readers[idx]].filter((r): r is AtlasReader => Boolean(r))
      : input.readers;
  const manifests = activeReaders.map((r) => r.index.manifest);
  const enabled = input.enabledPurposes;

  return {
    mode: input.mode,
    hasImages: input.hasImages,
    hasSheets: input.hasSheets,
    hasAcquisition: input.hasAcquisition,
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
    ...(input.hasAppearance !== undefined
      ? { hasAppearance: input.hasAppearance }
      : {}),
    serverSupportedTools: input.serverSupportedTools,
  };
}

/** Progressive v2 gating: minimal Turn-0 core surface, unlocking analysis/post-load tools once data/attachments/layers exist. */
export function shouldIncludeTool(
  name: string,
  state: ToolGatingState,
): boolean {
  if (RETIRED_V1_TOOLS.has(name)) return false;
  if (IMAGE_TOOLS.has(name)) return state.hasImages;
  if (SPREADSHEET_TOOLS.has(name)) return state.hasSheets;
  if (ACQUISITION_TOOLS.has(name)) return state.hasAcquisition;
  if (ROUTING_TOOLS.has(name)) return state.hasRouting && serverAllows(name, state);
  if (SEARCH_TOOLS.has(name)) return state.hasSearch && serverAllows(name, state);
  if (name === "inspect_location") {
    return (state.hasReverse || state.hasBoundaries) && serverAllows(name, state);
  }
  if (name === "reverse") return state.hasReverse && serverAllows(name, state);
  if (name === "query_peaks") return state.hasPeaks && serverAllows(name, state);
  if (name === "place_geometry") {
    return (
      state.hasSearch &&
      (state.hasFeatures || state.hasBoundaries) &&
      serverAllows(name, state)
    );
  }
  if (name === "street_pattern") {
    return state.hasSearch && state.hasFeatures && serverAllows(name, state);
  }
  if (BOUNDARY_TOOLS.has(name)) {
    return state.hasBoundaries && serverAllows(name, state);
  }
  if (OBJECT_TOOLS.has(name)) {
    return state.hasSourceObjects && serverAllows(name, state);
  }
  if (name === "workspace_prepare" || name === "workspace_query") {
    return (
      (state.hasFeatures ||
        state.hasSearch ||
        state.hasBoundaries ||
        state.hasSourceObjects) &&
      serverAllows(name, state)
    );
  }
  if (POST_LOAD_RESULT_TOOLS.has(name)) {
    return state.hasWorkspaceState && serverAllows(name, state);
  }
  if (name === "field_op") {
    return (state.hasWorkspaceState || state.hasFields) && serverAllows(name, state);
  }
  if (name === "chart_op") {
    return state.hasWorkspaceState || state.hasCharts;
  }
  if (name === "recipe_op") {
    return (state.hasWorkspaceState || state.hasRecipes) && serverAllows(name, state);
  }
  if (name === "run_code") {
    return state.hasWorkspaceState || state.hasSheets;
  }
  if (name === "map_export") {
    return state.hasWorkspaceState || state.hasLayers || state.hasSheets;
  }
  if (name === "map_appearance") {
    return state.hasAppearance !== false;
  }
  if (LAYER_EDIT_TOOLS.has(name)) return state.hasLayers;
  return serverAllows(name, state);
}

export function gatingCacheKey(state: ToolGatingState): string {
  const flags = [
    state.mode,
    state.hasImages,
    state.hasSheets,
    state.hasAcquisition,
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

export function v2ChatToolSpecs(): ToolSpecEntry[] {
  return [...chatSpecsV2];
}

export function filterChatToolSpecs(
  specs: readonly ToolSpecEntry[],
  state: ToolGatingState,
): ToolSpecEntry[] {
  return specs.filter(([name]) => shouldIncludeTool(name, state));
}

function buildInlineQuerySchema(
  queryDescriptor?: CatalogEntry,
): Record<string, unknown> {
  const queryProps = (
    queryDescriptor?.inputSchema as
      | { properties?: Record<string, unknown> }
      | undefined
  )?.properties;
  const fields: Record<string, unknown> = {};
  for (const key of ["ids", "text", "where", "sort", "limit", "offset"]) {
    if (queryProps && Object.hasOwn(queryProps, key)) {
      fields[key] = structuredClone(queryProps[key]);
    }
  }
  if (Object.keys(fields).length === 0) {
    fields.ids = { type: "array", items: { type: "string", minLength: 1 } };
    fields.text = { type: "string", maxLength: 120 };
    fields.where = { type: "array", items: { type: "object" } };
    fields.sort = {
      oneOf: [
        { type: "object" },
        { type: "array", items: { type: "object" }, minItems: 1 },
      ],
    };
    fields.limit = { type: "integer", minimum: 1 };
    fields.offset = { type: "integer", minimum: 0 };
  }
  return {
    type: "object",
    additionalProperties: false,
    description:
      "Optional inline query executed immediately on the prepared workspace, returning both workspace and result IDs in one call.",
    properties: fields,
  };
}

export function buildGatedToolDefinitions(
  descriptors: readonly CatalogEntry[],
  state: ToolGatingState,
): ToolDefinition[] {
  const queryDescriptor = descriptors.find((d) => d.id === "workspace_query");
  const workspaceDefs = descriptors
    .filter((d) => shouldIncludeTool(d.id, state))
    .map((d) => {
      if (d.id === "workspace_prepare" && state.mode === "device") {
        const cloned = structuredClone(d.inputSchema) as Record<
          string,
          unknown
        >;
        const props =
          cloned.properties && typeof cloned.properties === "object"
            ? (cloned.properties as Record<string, unknown>)
            : {};
        cloned.properties = {
          ...props,
          query: buildInlineQuerySchema(queryDescriptor),
        };
        return {
          type: "function" as const,
          function: {
            name: d.id,
            description:
              d.description +
              " Optionally pass query:{ids?,text?,where?,sort?,limit?,offset?} to prepare and query in a single call (returning both workspace and result IDs).",
            parameters: cloned,
          },
        };
      }
      return {
        type: "function" as const,
        function: {
          name: d.id,
          description: d.description,
          parameters: d.inputSchema,
        },
      };
    });

  const specDefs = filterChatToolSpecs(v2ChatToolSpecs(), state).map(
    ([name, description, parameters]) => ({
      type: "function" as const,
      function: {
        name,
        description:
          state.mode === "server" && !DEVICE_ONLY_TOOLS.has(name)
            ? description
                .replaceAll("on this device", "on the selected server")
                .replaceAll("locally", "in this session")
            : description,
        parameters,
      },
    }),
  );

  return [...workspaceDefs, ...specDefs];
}
