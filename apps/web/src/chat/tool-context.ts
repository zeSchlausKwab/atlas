import {
  buildCompactChatContext,
  type Bounds,
  type CompactChatContext,
  type PinnedSpatialScope,
} from "../../../../packages/chat/src/host-adapter";
import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { routingCompatibility } from "../../../../packages/routing/src/composition";
import type { ChatInsights } from "./insights";
import type { ChatLayers } from "./layers";
import type { ChatRecipes } from "./recipes";
import { sheetInfo, type ChatSheet } from "./spreadsheet";

export type PinnedScope = PinnedSpatialScope;

export function boundsFromPinnedScope(
  scope?: PinnedScope,
): Bounds | undefined {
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

export interface OmittedRoutingSourceSummary {
  id: string;
  snapshot: string;
  name: string;
}

export interface ChatContextInput {
  mode: "device" | "server";
  readers: AtlasReader[];
  serverIndex: number;
  map: WorkspaceMap;
  selectedBounds?: Bounds;
  pinnedScope?: PinnedScope;
  offline: boolean;
  enabledPurposes: ReadonlySet<string>;
  sheets: Map<string, ChatSheet>;
  hasRouter: boolean;
  routingNote?: string;
  omittedRoutingSources?: readonly OmittedRoutingSourceSummary[];
  recipes: ChatRecipes;
  insights: ChatInsights;
  layers: ChatLayers;
}

export interface WebChatContext extends CompactChatContext {
  omittedRoutingSources?: Array<{ name: string; snapshot: string }>;
}

export function buildChatContext(input: ChatContextInput): WebChatContext {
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
    omittedRoutingSources,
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

  let routingNote = mode === "device" ? input.routingNote : undefined;
  if (
    mode === "device" &&
    !routingNote &&
    !routingAvailable &&
    activeReaders.some((r) => !!r.index.manifest.transport)
  ) {
    routingNote = routingCompatibility(
      activeReaders.map((r) => r.index.manifest),
    ).message;
  }

  const compact = buildCompactChatContext({
    mode,
    readers,
    serverIndex,
    viewportBounds: map.viewBounds(),
    zoom: map.zoom,
    pinnedScope,
    selectedBounds: effectiveSelectedBounds,
    offline,
    enabledPurposes,
    routingAvailable,
    routingNote,
    worksheets: [...sheets.values()].map(sheetInfo),
    recipes: recipes.getSnapshot().map((r) => ({
      recipe: r.recipe,
      title: r.definition.title,
      ...(r.result ? { result: r.result } : {}),
      ...(r.count !== undefined ? { count: r.count } : {}),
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
      .map(({ id, title, count, result, visible }) => ({
        id,
        title,
        count,
        ...(result ? { result } : {}),
        visible,
      })),
  });

  if (mode === "device" && omittedRoutingSources?.length) {
    return {
      ...compact,
      omittedRoutingSources: omittedRoutingSources.map((s) => ({
        name: s.name,
        snapshot: s.snapshot.slice(0, 10),
      })),
    };
  }
  return compact;
}
