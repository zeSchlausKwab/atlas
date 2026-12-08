import type { FeatureCollection } from "geojson";
import type { Manifest, TransportMode } from "../../format/src/index";
import type { AtlasReader } from "../../format/src/reader";
import type { DrawingStyle, LegendEntry } from "./drawing-style";
import type { ResultMeta } from "./geometry";
import type { CodeOutput, SandboxLimits } from "./sandbox";

export type Bounds = [number, number, number, number];

export type PinnedSpatialScope =
  | { kind: "bbox"; bounds: Bounds }
  | { kind: "point"; coordinates: [number, number] }
  | { kind: "polygon"; rings: [number, number][][] };

export interface MapStateSnapshot {
  viewportBounds: Bounds;
  zoom: number;
  pinnedScope?: PinnedSpatialScope;
}

export interface DrawLayerSpec {
  collection: FeatureCollection;
  title: string;
  color?: string;
  result?: string;
  style?: DrawingStyle;
  legend?: LegendEntry[];
  meta?: ResultMeta;
  fit?: boolean;
}

export interface StyleLayerPatch {
  title?: string;
  color?: string;
  style?: DrawingStyle;
  legend?: LegendEntry[];
}

export type MapCameraRequest =
  | {
      action: "fit";
      result?: string;
      layer?: string;
      bounds?: Bounds;
      paddingPx?: number;
    }
  | {
      action: "fly_to";
      center: [number, number];
      zoom: number;
    }
  | {
      action: "overview";
      scope?: "maps" | "drawings" | "all";
    };

export interface MapAnnotateStopInput {
  point: [number, number];
  label: string;
  subtitle?: string;
  number?: number;
}

export type MapAnnotateRequest =
  | {
      kind: "pin";
      title?: string;
      point: [number, number];
      label: string;
      subtitle?: string;
      color?: string;
      fit?: boolean;
    }
  | {
      kind: "stops";
      title?: string;
      stops: MapAnnotateStopInput[];
      connect?: boolean;
      color?: string;
      fit?: boolean;
    }
  | {
      kind: "ruler";
      title?: string;
      from: [number, number];
      to: [number, number];
      label?: string;
      color?: string;
      fit?: boolean;
    };

export const BASE_DISPLAY_LAYERS = [
  "land",
  "water",
  "roads",
  "railways",
  "buildings",
  "peaks",
  "boundaries",
  "labels",
  "coverageOutlines",
] as const;

export type BaseDisplayLayer = (typeof BASE_DISPLAY_LAYERS)[number];
export type MapThemePreset = "dark" | "light" | "system";

export interface MapAppearanceRequest {
  layers?: Partial<Record<BaseDisplayLayer, boolean>>;
  theme?: MapThemePreset;
  reset?: boolean;
}

export type MapExportFormat = "geojson" | "csv" | "gpx";

export interface MapExportRequest {
  result?: string;
  layer?: string;
  format: MapExportFormat;
  title?: string;
}

export interface RouteRequest {
  start: [number, number];
  end: [number, number];
  waypoints?: [number, number][];
  profile: TransportMode;
  draw?: boolean;
}

export type RouteOutput = Record<string, unknown>;

export interface IsochroneRequest {
  start: [number, number];
  profile: TransportMode;
  bands: number[];
}

export type IsochroneOutput = Record<string, unknown>;

/** Portable, DOM-free host interface for web workbench, CLI, tests, and Earthly. */
export interface ChatHostAdapter {
  readonly mode: "device" | "server";
  readonly readers: readonly AtlasReader[];
  readonly enabledPurposes: () => ReadonlySet<string>;
  readonly offline: () => boolean;
  /** Viewport & user-pinned spatial scope (point, polygon, or bbox). */
  getMapState(): MapStateSnapshot;
  /** Drawing, styling, camera framing, and optional canvas capture. */
  drawLayer(spec: DrawLayerSpec): Promise<{ layer: string; count: number }>;
  styleLayer(layer: string, patch: StyleLayerPatch): void;
  removeLayer(layer?: string): boolean;
  fitView(bounds: Bounds): void;
  captureScreenshot?(): Promise<{
    captureId: string;
    dataUrl: string;
    meta: Record<string, unknown>;
  }>;
  /** Optional v2 map interaction controls. */
  setCamera?(
    req: MapCameraRequest,
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  setAppearance?(
    req: MapAppearanceRequest,
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  exportLayer?(
    req: MapExportRequest,
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Routing & QuickJS execution hooks (Web Worker in browser, native/JS bridge in Earthly). */
  route?(
    req: RouteRequest,
    signal: AbortSignal,
    progress: (msg: string) => void,
  ): Promise<RouteOutput>;
  isochrone?(
    req: IsochroneRequest,
    signal: AbortSignal,
    progress: (msg: string) => void,
  ): Promise<IsochroneOutput>;
  runCode?(
    code: string,
    data: unknown,
    limits: SandboxLimits,
    signal: AbortSignal,
  ): Promise<CodeOutput>;
}

export interface CompactWorksheetSummary {
  id: string;
  file?: string;
  sheet: string;
  rows: number;
  columns: string[];
}

export interface CompactRecipeSummary {
  recipe: string;
  title: string;
  result?: string;
  count?: number;
}

export interface CompactChartSummary {
  id: string;
  title: string;
  kind: string;
  result: string;
}

export interface CompactLayerSummary {
  id: string;
  title: string;
  count: number;
  result?: string;
  visible?: boolean;
}

export interface CompactDatasetSummary {
  name: string;
  snapshot: string;
  sourceRevision: string;
  bounds: Bounds;
  caps: string[];
  families?: string[];
}

export interface CompactChatContextInput {
  mode: "device" | "server";
  readers: readonly AtlasReader[];
  serverIndex?: number;
  viewportBounds: Bounds;
  zoom: number;
  pinnedScope?: PinnedSpatialScope | null;
  selectedBounds?: Bounds | null;
  offline: boolean;
  enabledPurposes: ReadonlySet<string> | readonly string[];
  routingAvailable: boolean;
  routingNote?: string;
  worksheets?: readonly CompactWorksheetSummary[];
  recipes?: readonly CompactRecipeSummary[];
  charts?: readonly CompactChartSummary[];
  layers?: readonly CompactLayerSummary[];
}

export interface CompactChatContext {
  execution: "device" | "server";
  serverMap?: string | null;
  viewportBounds: Bounds;
  zoom: number;
  pinnedScope?: PinnedSpatialScope;
  selectedBounds?: Bounds;
  cacheOnly?: true;
  purposes: string[];
  datasets: CompactDatasetSummary[];
  routingAvailable: boolean;
  routingNote?: string;
  worksheets?: CompactWorksheetSummary[];
  recipes?: CompactRecipeSummary[];
  charts?: CompactChartSummary[];
  layers?: CompactLayerSummary[];
}

const CAPABILITY_CODES: Record<string, string> = {
  "vector-rendering": "tile",
  "location-search": "search",
  "reverse-street": "rev",
  "peak-query": "peaks",
  "feature-extraction": "feat",
  "administrative-boundaries": "admin",
  "source-objects": "obj",
  "routing-walking": "walk",
  "routing-cycling": "cycle",
  "routing-driving": "drive",
  "routing:walking": "walk",
  "routing:cycling": "cycle",
  "routing:driving": "drive",
  "ai-scene": "scene",
};

function roundCoord(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function compactBounds(bounds: Bounds, digits = 4): Bounds {
  return [
    roundCoord(bounds[0], digits),
    roundCoord(bounds[1], digits),
    roundCoord(bounds[2], digits),
    roundCoord(bounds[3], digits),
  ];
}

function compactCapabilities(manifest: Manifest): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cap of manifest.capabilities) {
    const code = CAPABILITY_CODES[cap] ?? cap;
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  if (
    manifest.transport &&
    !seen.has("walk") &&
    !seen.has("cycle") &&
    !seen.has("drive") &&
    !seen.has("route")
  ) {
    out.push("route");
  }
  return out;
}

/** Build a slim, token-efficient map context (~70% smaller than v1 verbose manifest dumps). */
export function buildCompactChatContext(
  input: CompactChatContextInput,
): CompactChatContext {
  const serverIndex = input.serverIndex ?? 0;
  const activeReaders =
    input.mode === "server"
      ? [input.readers[serverIndex]].filter((r): r is AtlasReader => Boolean(r))
      : input.readers;

  const datasets: CompactDatasetSummary[] = activeReaders.map((reader) => {
    const m = reader.index.manifest;
    return {
      name: m.name,
      snapshot: m.snapshot.slice(0, 10),
      sourceRevision: m.source.sha256.slice(0, 8),
      bounds: compactBounds(m.bounds, 4),
      caps: compactCapabilities(m),
      ...(m.featureKinds?.length ? { families: [...m.featureKinds] } : {}),
    };
  });

  const pinnedScope =
    input.pinnedScope ??
    (input.selectedBounds
      ? ({ kind: "bbox", bounds: compactBounds(input.selectedBounds, 5) } as const)
      : undefined);

  const selectedBounds =
    input.selectedBounds ??
    (pinnedScope?.kind === "bbox" ? pinnedScope.bounds : undefined);

  const ctx: CompactChatContext = {
    execution: input.mode,
    ...(input.mode === "server"
      ? { serverMap: activeReaders[0]?.index.manifest.name ?? null }
      : {}),
    viewportBounds: compactBounds(input.viewportBounds, 5),
    zoom: roundCoord(input.zoom, 1),
    ...(pinnedScope ? { pinnedScope } : {}),
    ...(selectedBounds ? { selectedBounds: compactBounds(selectedBounds, 5) } : {}),
    ...(input.offline ? { cacheOnly: true } : {}),
    purposes: [...input.enabledPurposes],
    datasets,
    routingAvailable: input.routingAvailable,
    ...(input.routingNote ? { routingNote: input.routingNote } : {}),
  };

  if (input.worksheets?.length) ctx.worksheets = [...input.worksheets];
  if (input.recipes?.length) ctx.recipes = [...input.recipes];
  if (input.charts?.length) ctx.charts = [...input.charts];
  if (input.layers?.length) ctx.layers = [...input.layers];

  return ctx;
}
