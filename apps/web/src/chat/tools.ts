import Ajv, { type ValidateFunction } from "ajv";
import type { AgentTools } from "../../../../packages/chat/src/agent";
import type { ToolDefinition } from "../../../../packages/chat/src/protocol";
import { chatSpecs } from "../../../../packages/chat/src/tool-specs";
import type {
  AtlasReader,
  ReadEvent,
} from "../../../../packages/format/src/reader";
import type {
  OperationInputs,
  RemoteOperations,
} from "../../../../packages/operations/src/index";
import type { CatalogEntry } from "../../../../packages/operations/src/registry";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { RoutingComposition } from "../../../../packages/routing/src/composition";
import {
  automaticSceneSpecs,
  sceneSpecs,
} from "../../../../packages/scene/src/tools";
import type { BrowserAcquisition } from "../acquisition-client";
import { WorkerRouter } from "../worker-router";
import { ChatActivity } from "./activity";
import { CodeClient } from "./code-client";
import { ChatDataClient } from "./data-client";
import type { ImageInfo } from "./image";
import type { ScanPixels } from "./image-colors";
import { imageSpecs } from "./image-trace";
import { ChatInsights } from "./insights";
import { ChatLayers } from "./layers";
import { ChatRecipes } from "./recipes";
import { sheetRowsSpec, type ChatSheet } from "./spreadsheet";
import {
  boundsFromPinnedScope,
  buildChatContext,
  type PinnedScope,
} from "./tool-context";
import {
  buildGatedToolDefinitions,
  deriveToolGatingState,
  gatingCacheKey,
} from "./tool-gating";
import {
  createDocumentAppearanceController,
  executeAcquisitionTool,
  executeDeviceRoutingTool,
  executeGeocodeTool,
  executeImageTool,
  executeMapUiTool,
  executeRouteWaypointsTool,
  executeRunCodeTool,
  type AttachedImageEntry,
  type ExportArtifact,
  type MapAppearanceController,
  type ToolHandlerEnv,
} from "./tool-handlers";
import { waypointSpecs, type WaypointProgress } from "./waypoints";

const WORKSPACE_STATE_TOOLS = new Set([
  "workspace_prepare",
  "workspace_query",
  "search",
  "query_peaks",
  "place_geometry",
  "boundary_search",
  "boundary_lookup",
  "object_get",
  "route",
  "isochrone",
  "geocode_addresses",
  "route_waypoints",
  "spatial_shape",
  "spatial_bands",
  "street_pattern",
  "scene_sketch",
  "scene_geometry",
  "run_code",
]);

const SERIAL_BROWSER_TOOLS = new Set([
  "map_camera",
  "map_annotate",
  "map_appearance",
  "map_export",
]);

export class ChatTools implements AgentTools {
  private screenshots = new Map<string, string>();
  private exports = new Map<string, ExportArtifact>();
  latestScreenshot?: { id: string; url: string };
  screenshotPixels(id: string) {
    return this.screenshots.get(id);
  }
  exportArtifact(id: string) {
    return this.exports.get(id);
  }
  readonly images = new Map<string, AttachedImageEntry>();
  attachImage(info: ImageInfo, pixels: ScanPixels) {
    this.images.set(info.id, { info, pixels });
    this.invalidateDefinitions();
  }
  readonly sheets = new Map<string, ChatSheet>();
  attach(sheet: ChatSheet) {
    this.sheets.set(sheet.id, sheet);
    this.invalidateDefinitions();
  }
  readonly code = new CodeClient();
  readonly data: ChatDataClient;
  readonly activity: ChatActivity;
  readonly layers: ChatLayers;
  readonly insights: ChatInsights;
  readonly recipes: ChatRecipes;
  private router?: WorkerRouter;
  private catalogCache?: CatalogEntry[];
  private definitionsCache?: { key: string; defs: ToolDefinition[] };
  private validators = new Map<string, ValidateFunction>();
  private progress?: (text: string) => void;
  private hasWorkspaceState = false;
  private activeFields = new Set<string>();
  selectedBounds?: [number, number, number, number];
  pinnedScope?: PinnedScope;
  readonly appearance?: MapAppearanceController;

  setPinnedScope(scope?: PinnedScope) {
    this.pinnedScope = scope;
    this.selectedBounds = boundsFromPinnedScope(scope);
  }

  constructor(
    readonly map: WorkspaceMap,
    readonly readers: AtlasReader[],
    readonly enabled: () => Set<string>,
    readonly offline: () => boolean,
    readonly onTransfer?: (event: ReadEvent) => void,
    readonly acquisition?: BrowserAcquisition,
    remotes?: Array<RemoteOperations | undefined>,
    appearance: MapAppearanceController | undefined = createDocumentAppearanceController(),
  ) {
    this.appearance = appearance;
    this.data = new ChatDataClient(readers, offline, onTransfer, remotes);
    this.activity = new ChatActivity(map);
    this.layers = new ChatLayers(map);
    this.insights = new ChatInsights(this.data, this.layers);
    this.recipes = new ChatRecipes(this.data, this.layers);
    try {
      const composition = new RoutingComposition(
        readers
          .filter((r) => r.index.manifest.transport)
          .map((reader, i) => ({ id: String(i), reader })),
      );
      this.router = new WorkerRouter(
        composition,
        (p) => this.progress?.("Routing · " + p.cells.length + " cells"),
        { searchStates: 2_000_000 },
      );
    } catch {
      /* Capability context explains absent/incompatible graph data. */
    }
  }

  get mode() {
    return this.data.mode;
  }

  private invalidateDefinitions() {
    this.definitionsCache = undefined;
  }

  async configure(
    mode: "device" | "server",
    index: number,
    signal: AbortSignal,
  ) {
    if (
      this.insights.getSnapshot().busy ||
      this.recipes.getSnapshot().some((r) => r.running)
    )
      throw new Error(
        "Wait for the current chart or recipe to finish before switching tools.",
      );
    await this.data.configure(mode, index, signal);
    this.activity.clear();
    this.insights.clear();
    this.recipes.clear();
    this.hasWorkspaceState = false;
    this.activeFields.clear();
    this.catalogCache = undefined;
    this.definitionsCache = undefined;
    this.validators.clear();
  }

  get sourceBytes() {
    return (
      (this.acquisition?.sourceBytes ?? 0) +
      this.data.sourceBytes +
      this.readers.reduce((n, r) => n + r.bytesByPurpose.routing, 0)
    );
  }

  isParallelSafe(name: string): boolean {
    return !SERIAL_BROWSER_TOOLS.has(name);
  }

  context() {
    return buildChatContext({
      mode: this.mode,
      readers: this.readers,
      serverIndex: this.data.serverIndex,
      map: this.map,
      selectedBounds: this.selectedBounds,
      pinnedScope: this.pinnedScope,
      offline: this.offline(),
      enabledPurposes: this.enabled(),
      sheets: this.sheets,
      hasRouter: !!this.router,
      recipes: this.recipes,
      insights: this.insights,
      layers: this.layers,
    });
  }

  private gatingState() {
    return deriveToolGatingState({
      mode: this.mode,
      readers: this.readers,
      serverIndex: this.data.serverIndex,
      enabledPurposes: this.enabled(),
      hasImages: this.images.size > 0,
      hasSheets: this.sheets.size > 0,
      hasAcquisition: Boolean(this.acquisition),
      hasRouter: Boolean(this.router),
      hasWorkspaceState: this.hasWorkspaceState,
      hasRecipes: this.recipes.getSnapshot().length > 0,
      hasFields: this.activeFields.size > 0,
      hasCharts: this.insights.getSnapshot().charts.length > 0,
      hasLayers: this.layers.getSnapshot().length > 0,
      hasAppearance: Boolean(this.appearance),
      serverSupportedTools: this.data.server?.supportedTools,
    });
  }

  async definitions(signal: AbortSignal) {
    const descriptors =
      this.catalogCache ??
      ((await this.data.call("__catalog", {}, signal)) as CatalogEntry[]);
    this.catalogCache = descriptors;

    const state = this.gatingState();
    const key = gatingCacheKey(state);
    const cached = this.definitionsCache;
    if (cached?.key === key) return cached.defs;

    const defs = buildGatedToolDefinitions(descriptors, state);

    const ajv = new Ajv({ strict: false, ownProperties: true });
    for (const d of defs) {
      if (!this.validators.has(d.function.name)) {
        this.validators.set(d.function.name, ajv.compile(d.function.parameters));
      }
    }
    this.definitionsCache = { key, defs };
    return defs;
  }

  private sheet(id: string) {
    const exact = this.sheets.get(id);
    if (exact) return exact;
    const matches = [...this.sheets.values()].filter(
      (s) => s.sheet === id || s.name === id,
    );
    if (matches.length === 1) return matches[0]!;
    const options = [...this.sheets.values()]
      .map((s) => s.sheet + " (" + s.id + ")")
      .join(", ");
    throw Error("Choose an unambiguous worksheet from: " + options);
  }

  private sourceSnapshots() {
    return (
      this.mode === "server"
        ? [this.readers[this.data.serverIndex]!]
        : this.readers
    ).map((r) => r.index.manifest.snapshot);
  }

  private async hostOperation<K extends "search" | "route">(
    name: K,
    args: OperationInputs[K],
    signal: AbortSignal,
  ) {
    if (this.offline())
      throw Error("Turn off Cache only to query the selected server.");
    const server = this.data.server!;
    const reply = await server.remote.call(name, args, signal);
    server.sourceBytes += reply.execution.sourceBytes;
    server.responseBytes += reply.execution.responseBytes;
    return reply.result;
  }

  private handlerEnv(): ToolHandlerEnv {
    return {
      mode: this.mode,
      map: this.map,
      readers: this.readers,
      data: this.data,
      layers: this.layers,
      code: this.code,
      router: this.router,
      acquisition: this.acquisition,
      appearance: this.appearance,
      images: this.images,
      screenshots: this.screenshots,
      exports: this.exports,
      setLatestScreenshot: (entry) => {
        this.latestScreenshot = entry;
      },
      setRouterProgress: (fn) => {
        this.progress = fn;
      },
      sourceBytes: () => this.sourceBytes,
      sourceSnapshots: () => this.sourceSnapshots(),
      sheet: (id) => this.sheet(id),
      requirePurpose: (p) => {
        if (!this.enabled().has(p))
          throw new Error(p + " is disabled in Data settings.");
      },
      hostOperation: (name, args, signal) =>
        this.hostOperation(name, args, signal),
    };
  }

  async execute(
    name: string,
    args: unknown,
    signal: AbortSignal,
    progress: (text: string) => void = () => {},
  ) {
    const id = this.activity.start(name, args);
    try {
      const value = await this.executeTool(
        name,
        args,
        signal,
        (message, update) => {
          this.activity.progress(id, message, update);
          progress(message);
        },
      );
      this.activity.finish(id, "done", value);
      return value;
    } catch (err) {
      this.activity.finish(
        id,
        signal.aborted ? "cancelled" : "failed",
        undefined,
        String(err),
      );
      throw err;
    }
  }

  private async executeTool(
    name: string,
    args: unknown,
    signal: AbortSignal,
    progress: WaypointProgress = () => {},
  ) {
    signal.throwIfAborted();
    await this.definitions(signal);
    const validate = this.validators.get(name);
    if (!validate || !validate(args))
      throw new Error(
        "Invalid " +
          name +
          " arguments: " +
          JSON.stringify(validate?.errors ?? []).slice(0, 600),
      );

    const env = this.handlerEnv();
    const i = args as any;
    const before = this.sourceBytes;
    const responseBefore = this.data.server?.responseBytes ?? 0;
    const serverSourceBefore = this.data.server?.sourceBytes ?? 0;
    const started = performance.now();

    if (name === "street_pattern") {
      env.requirePurpose("features");
      env.requirePurpose("search");
    } else if (name === "workspace_prepare") {
      for (const f of i.families)
        env.requirePurpose(f === "locations" ? "search" : "features");
    } else if (name === "search" || name === "reverse") {
      env.requirePurpose("search");
    } else if (name === "query_peaks") {
      env.requirePurpose("queries");
    } else if (
      name === "place_geometry" ||
      name.startsWith("boundary_") ||
      name === "scene_read" ||
      name === "scene_geometry"
    ) {
      env.requirePurpose("features");
    } else if (name === "scene_find" || name === "scene_sketch") {
      env.requirePurpose("ai-scene");
    } else if (name === "route" || name === "isochrone") {
      env.requirePurpose("routing");
    }

    let result: any;
    if (name.startsWith("acquisition_")) {
      result = await executeAcquisitionTool(env, name, i, signal, progress);
    } else if (name === "spreadsheet_rows") {
      const sheet = this.sheet(i.sheet);
      const offset = i.offset ?? 0;
      result = {
        columns: sheet.columns,
        total: sheet.rows.length,
        rows: sheet.rows.slice(offset, offset + (i.limit ?? 10)),
      };
    } else if (name === "geocode_addresses") {
      result = await executeGeocodeTool(env, i, signal, progress);
    } else if (name === "route_waypoints") {
      result = await executeRouteWaypointsTool(env, i, signal, progress);
    } else if (name === "map_context") {
      result = this.context();
    } else if (name === "recipe_define") {
      result = await this.data.call(name, i, signal, progress);
      this.recipes.add(result);
    } else if (name === "recipe_run") {
      result = await this.recipes.run(
        i.recipe,
        i.parameters ?? {},
        signal,
        progress,
      );
    } else if (name === "chart_show") {
      result = await this.insights.show(i, signal);
    } else if (name === "chart_remove") {
      result = this.insights.remove(i.chart);
    } else if (name === "run_code") {
      result = await executeRunCodeTool(env, i, signal, progress);
    } else if (name === "street_pattern" && i.draw) {
      result = await this.data.call(name, i, signal, progress);
      const saved = await this.data.call(
        "__resolve",
        { result: result.result },
        signal,
      );
      signal.throwIfAborted();
      const layer = this.layers.add(
        saved.collection,
        "Street directions · " + i.radiusMeters + " m",
        "#397cc0",
        result.result,
        saved.meta.style,
        saved.meta.legend,
        saved.meta,
      );
      if (result.count) this.layers.fit(layer.layer);
      result = { ...result, layer: layer.layer };
    } else if (name.startsWith("image_")) {
      result = await executeImageTool(env, name, i, signal, progress);
    } else if (
      name === "map_screenshot" ||
      name === "map_draw" ||
      name === "map_annotate" ||
      name === "map_camera" ||
      name === "map_appearance" ||
      name === "map_export" ||
      name === "map_style" ||
      name === "map_undo" ||
      name === "map_view"
    ) {
      result = await executeMapUiTool(env, name, i, signal);
    } else if (
      this.mode === "server" &&
      (name === "route" || name === "isochrone")
    ) {
      result = await this.data.call(name, i, signal, progress);
    } else if (name === "route" || name === "isochrone") {
      result = await executeDeviceRoutingTool(
        env,
        name,
        i,
        before,
        signal,
        progress,
      );
    } else {
      result = await this.data.call(name, i, signal, progress);
    }

    signal.throwIfAborted();

    // Update gating state when tools create/release workspace results, fields, recipes, charts, or layers.
    if (WORKSPACE_STATE_TOOLS.has(name) || typeof result?.result === "string") {
      this.hasWorkspaceState = true;
    }
    if (name === "field_create" && typeof result?.field === "string") {
      this.activeFields.add(result.field);
    } else if (name === "field_release" && typeof result?.released === "string") {
      this.activeFields.delete(result.released);
    }

    return {
      ...result,
      execution: {
        side:
          this.mode === "server" &&
          !name.startsWith("map_") &&
          !name.startsWith("acquisition_") &&
          name !== "run_code" &&
          !name.startsWith("image_") &&
          name !== "spreadsheet_rows" &&
          !name.startsWith("chart_")
            ? "server"
            : "device",
        computeMs: performance.now() - started,
        sourceBytes:
          result?.execution?.sourceBytes ??
          (this.mode === "server"
            ? (this.data.server?.sourceBytes ?? 0) - serverSourceBefore
            : this.sourceBytes - before),
        ...(this.mode === "server"
          ? {
              responseBytes:
                (this.data.server?.responseBytes ?? 0) - responseBefore,
            }
          : {}),
      },
    };
  }

  private clearExports() {
    for (const item of this.exports.values()) {
      if (item.url && typeof URL !== "undefined") {
        URL.revokeObjectURL(item.url);
      }
    }
    this.exports.clear();
  }

  async clear(signal: AbortSignal) {
    this.screenshots.clear();
    this.clearExports();
    this.latestScreenshot = undefined;
    this.sheets.clear();
    this.images.clear();
    this.hasWorkspaceState = false;
    this.activeFields.clear();
    this.definitionsCache = undefined;
    this.activity.clear();
    this.map.endPicking("chat-inspect");
    this.recipes.clear();
    this.insights.clear();
    this.layers.clear();
    await this.data.call("__clear", {}, signal);
  }

  destroy() {
    this.screenshots.clear();
    this.clearExports();
    this.latestScreenshot = undefined;
    this.sheets.clear();
    this.images.clear();
    this.activeFields.clear();
    this.activity.destroy();
    this.insights.destroy();
    this.code.destroy();
    this.router?.cancel();
    this.data.destroy();
    this.layers.destroy();
    this.map.endPicking("chat");
    this.map.endPicking("chat-inspect");
  }
}
