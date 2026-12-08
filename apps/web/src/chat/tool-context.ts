import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { routingCompatibility } from "../../../../packages/routing/src/composition";
import { hasAutoScene } from "../../../../packages/scene/src/automatic";
import { hasRegion } from "../../../../packages/scene/src/regional";
import type { ChatInsights } from "./insights";
import type { ChatLayers } from "./layers";
import type { ChatRecipes } from "./recipes";
import { sheetInfo, type ChatSheet } from "./spreadsheet";

export type PinnedScope =
  | { kind: "bbox"; bounds: [number, number, number, number] }
  | { kind: "point"; coordinates: [number, number] }
  | { kind: "polygon"; rings: [number, number][][] };

export function boundsFromPinnedScope(
  scope?: PinnedScope,
): [number, number, number, number] | undefined {
  if (!scope) return undefined;
  if (scope.kind === "bbox") return scope.bounds;
  if (scope.kind === "point") {
    const [lon, lat] = scope.coordinates;
    return [
      Math.max(-180, lon - 0.0015),
      Math.max(-85, lat - 0.001),
      Math.min(180, lon + 0.0015),
      Math.min(85, lat + 0.001),
    ];
  }
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const ring of scope.rings) {
    for (const [lon, lat] of ring) {
      if (lon < minLon) minLon = lon;
      if (lat < minLat) minLat = lat;
      if (lon > maxLon) maxLon = lon;
      if (lat > maxLat) maxLat = lat;
    }
  }
  if (!Number.isFinite(minLon)) return undefined;
  return [minLon, minLat, maxLon, maxLat];
}

export interface ChatContextInput {
  mode: "device" | "server";
  readers: AtlasReader[];
  serverIndex: number;
  map: WorkspaceMap;
  selectedBounds?: [number, number, number, number];
  pinnedScope?: PinnedScope;
  offline: boolean;
  enabledPurposes: ReadonlySet<string>;
  sheets: Map<string, ChatSheet>;
  hasRouter: boolean;
  recipes: ChatRecipes;
  insights: ChatInsights;
  layers: ChatLayers;
}

export function buildChatContext(input: ChatContextInput) {
  const {
    mode,
    readers,
    serverIndex,
    map,
    selectedBounds,
    pinnedScope,
    offline,
    enabledPurposes,
    sheets,
    hasRouter,
    recipes,
    insights,
    layers,
  } = input;
  const effectiveSelectedBounds =
    selectedBounds ?? boundsFromPinnedScope(pinnedScope);
  const activeReaders = mode === "server" ? [readers[serverIndex]!] : readers;
  const routingAvailable =
    mode === "server"
      ? !!readers[serverIndex]?.index.manifest.transport
      : hasRouter;
  const routingNote =
    mode === "device" &&
    !routingAvailable &&
    activeReaders.some((r) => !!r.index.manifest.transport)
      ? routingCompatibility(activeReaders.map((r) => r.index.manifest)).message
      : undefined;
  return {
    execution: mode,
    serverMap:
      mode === "server" ? readers[serverIndex]!.index.manifest.name : null,
    referenceScope:
      "Workspaces, results and recipes belong to their execution side and selected server map. Never reuse references from another execution side/map; prepare automatically on the selected side when needed.",
    geographicScope: {
      default: "user-request-or-established-task",
      cameraIsFilter: false,
      pinnedAreaUse:
        "Only when the request refers to here/this spot/analysis area/selected area; named places override it.",
      missingScope: "Ask the user which place or area.",
    },
    worksheets: [...sheets.values()].map(sheetInfo),
    viewportBounds: map.viewBounds(),
    selectedBounds: effectiveSelectedBounds ?? null,
    pinnedScope: pinnedScope ?? null,
    zoom: map.zoom,
    cacheOnly: offline,
    enabledPurposes: [...enabledPurposes],
    datasets: activeReaders.map((r) => ({
      name: r.index.manifest.name,
      snapshot: r.index.manifest.snapshot,
      sourceRevision: r.index.manifest.source.sha256,
      ...(hasAutoScene(r.index.manifest)
        ? {
            aiScene:
              "Use scene_find for region-wide bridge and island evidence, then scene_sketch and map_draw.",
          }
        : {}),
      ...(mode === "device" && hasRegion(r.index.manifest)
        ? {
            regionalScene:
              "Use scene_read for the directory and its evidence pages, then scene_geometry and map_draw for grounded drawings.",
          }
        : {}),
      bounds: r.index.manifest.bounds,
      capabilities: r.index.manifest.capabilities,
      featureKinds: r.index.manifest.featureKinds,
      semantics: r.index.manifest.semantics,
      featureSchema: r.index.manifest.featureSchema ?? 1,
    })),
    routingAvailable,
    ...(routingNote ? { routingNote } : {}),
    recipes: recipes.getSnapshot().map((r) => ({
      recipe: r.recipe,
      title: r.definition.title,
      parameters: r.parameters,
      result: r.result,
      count: r.count,
      running: r.running,
      error: r.error,
    })),
    charts: insights
      .getSnapshot()
      .charts.map(({ id, title, kind, result }) => ({
        id,
        title,
        kind,
        result,
      })),
    layers: layers
      .getSnapshot()
      .map(({ id, title, count, result, color, style, legend, visible }) => ({
        id,
        title,
        count,
        result,
        color,
        style,
        legend,
        visible,
      })),
    limitations: [
      "Coverage is retained source data, not real-world completeness.",
      "Missing values are unknown.",
      mode === "server"
        ? "Map queries, preparation and analysis use only the selected server map. Server workspace limits apply. Drawing, downloads and custom JavaScript still use this device; model inference requires internet."
        : "Map tools execute locally; model inference requires internet.",
    ],
  };
}
