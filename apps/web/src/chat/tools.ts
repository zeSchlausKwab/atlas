import { traceScanColor, type ScanPixels } from "./image-colors";
import {
  imageSpecs,
  registerImage,
  traceImage,
  type Registration,
} from "./image-trace";
import type { ImageInfo } from "./image";
import { addressesFromSheet, geocodeAddresses, routeWaypoints, waypointSpecs, type WaypointProgress } from "./waypoints";
import { sheetInfo, sheetRowsSpec, type ChatSheet } from "./spreadsheet";
import { ChatActivity } from "./activity";
import type { RemoteOperations, OperationInputs } from "../../../../packages/operations/src/index";
import { chatSpecs } from "../../../../packages/chat/src/tool-specs";
import type { BrowserAcquisition } from "../acquisition-client";
import { ChatRecipes } from "./recipes";
import Ajv, { type ValidateFunction } from "ajv";
import type { AgentTools } from "../../../../packages/chat/src/agent";
import type { ToolDefinition } from "../../../../packages/chat/src/protocol";
import {
  collection,
  drawingBounds,
  type ResultMeta,
} from "../../../../packages/chat/src/geometry";
import type { CatalogEntry } from "../../../../packages/operations/src/registry";
import type {
  AtlasReader,
  ReadEvent,
} from "../../../../packages/format/src/reader";
import { RoutingComposition } from "../../../../packages/routing/src/composition";
import type { TransportMode } from "../../../../packages/routing/src/index";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { WorkerRouter } from "../worker-router";
import { ChatDataClient } from "./data-client";
import { ChatInsights } from "./insights";
import { ChatLayers } from "./layers";
import { CodeClient } from "./code-client";
import { hasRegion } from "../../../../packages/scene/src/regional";
import { hasAutoScene } from "../../../../packages/scene/src/automatic";
import {
  sceneSpecs,
  automaticSceneSpecs,
} from "../../../../packages/scene/src/tools";
export class ChatTools implements AgentTools {
  private screenshots = new Map<string, string>();
  latestScreenshot?: { id: string; url: string };
  screenshotPixels(id: string) {
    return this.screenshots.get(id);
  }
  readonly images = new Map<
    string,
    { info: ImageInfo; pixels: ScanPixels; alignment?: Registration }
  >();
  attachImage(info: ImageInfo, pixels: ScanPixels) {
    this.images.set(info.id, { info, pixels });
    this.definitionsCache = undefined;
  }
  readonly sheets = new Map<string, ChatSheet>();
  attach(sheet: ChatSheet) {
    this.sheets.set(sheet.id, sheet);
    this.definitionsCache = undefined;
  }
  readonly code = new CodeClient();
  readonly data: ChatDataClient;
  readonly activity: ChatActivity;
  readonly layers: ChatLayers;
  readonly insights: ChatInsights;
  readonly recipes: ChatRecipes;
  private router?: WorkerRouter;
  private definitionsCache?: ToolDefinition[];
  private validators = new Map<string, ValidateFunction>();
  private progress?: (text: string) => void;
  selectedBounds?: [number, number, number, number];
  constructor(
    readonly map: WorkspaceMap,
    readonly readers: AtlasReader[],
    readonly enabled: () => Set<string>,
    readonly offline: () => boolean,
    readonly onTransfer?: (event: ReadEvent) => void,
    readonly acquisition?: BrowserAcquisition,
    remotes?: Array<RemoteOperations | undefined>,
  ) {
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
  context() {
    return {
      execution: this.mode,
      serverMap:
        this.mode === "server"
          ? this.readers[this.data.serverIndex]!.index.manifest.name
          : null,
      referenceScope:
        "Workspaces, results and recipes belong to their execution side and selected server map. Never reuse references from another execution side/map; prepare automatically on the selected side when needed.",
      geographicScope: {
        default: "user-request-or-established-task",
        cameraIsFilter: false,
        pinnedAreaUse:
          "Only when the request refers to here/analysis area/selected area; named places override it.",
        missingScope: "Ask the user which place or area.",
      },
      worksheets: [...this.sheets.values()].map(sheetInfo),
      viewportBounds: this.map.viewBounds(),
      selectedBounds: this.selectedBounds ?? null,
      zoom: this.map.zoom,
      cacheOnly: this.offline(),
      enabledPurposes: [...this.enabled()],
      datasets: (this.mode === "server"
        ? [this.readers[this.data.serverIndex]!]
        : this.readers
      ).map((r) => ({
        name: r.index.manifest.name,
        snapshot: r.index.manifest.snapshot,
        sourceRevision: r.index.manifest.source.sha256,
        ...(hasAutoScene(r.index.manifest)
          ? {
              aiScene:
                "Use scene_find for region-wide bridge and island evidence, then scene_sketch and map_draw.",
            }
          : {}),
        ...(this.mode === "device" && hasRegion(r.index.manifest)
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
      routingAvailable:
        this.mode === "server"
          ? !!this.readers[this.data.serverIndex]?.index.manifest.transport
          : !!this.router,
      recipes: this.recipes.getSnapshot().map((r) => ({
        recipe: r.recipe,
        title: r.definition.title,
        parameters: r.parameters,
        result: r.result,
        count: r.count,
        running: r.running,
        error: r.error,
      })),
      charts: this.insights
        .getSnapshot()
        .charts.map(({ id, title, kind, result }) => ({
          id,
          title,
          kind,
          result,
        })),
      layers: this.layers
        .getSnapshot()
        .map(({ id, title, count, result, color, style, legend }) => ({
          id,
          title,
          count,
          result,
          color,
          style,
          legend,
        })),
      limitations: [
        "Coverage is retained source data, not real-world completeness.",
        "Missing values are unknown.",
        this.mode === "server"
          ? "Map queries, preparation and analysis use only the selected server map. Server workspace limits apply. Drawing, downloads and custom JavaScript still use this device; DeepSeek inference requires internet."
          : "Map tools execute locally; DeepSeek inference requires internet.",
      ],
    };
  }
  async definitions(signal: AbortSignal) {
    if (this.definitionsCache) return this.definitionsCache;
    const descriptors = (await this.data.call(
      "__catalog",
      {},
      signal,
    )) as CatalogEntry[];
    const definitions: ToolDefinition[] = [
      ...descriptors.map((d) => ({
        type: "function" as const,
        function: {
          name: d.id,
          description: d.description,
          parameters: d.inputSchema,
        },
      })),
      ...[
        ...chatSpecs,
        ...(this.images.size ? imageSpecs : []),
        ...waypointSpecs,
        ...(this.sheets.size ? [sheetRowsSpec] : []),
        ...((this.mode === "server"
          ? [this.readers[this.data.serverIndex]!]
          : this.readers
        ).some((r) => hasAutoScene(r.index.manifest))
          ? automaticSceneSpecs
          : []),
        ...(this.mode === "device" &&
        this.readers.some((r) => hasRegion(r.index.manifest))
          ? sceneSpecs
          : []),
      ]
        .filter(
          ([name]) =>
            name !== "street_pattern" ||
            this.mode === "device" ||
            this.data.server?.supportedTools.has(name),
        )
        .map(([name, description, parameters]) => ({
          type: "function" as const,
          function: {
            name,
            description:
              this.mode === "server" &&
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
        })),
    ];
    const ajv = new Ajv({ strict: false, ownProperties: true });
    for (const d of definitions)
      this.validators.set(d.function.name, ajv.compile(d.function.parameters));
    this.definitionsCache = definitions;
    return definitions;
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
  async execute(
    name: string,
    args: unknown,
    signal: AbortSignal,
    progress: (text: string) => void = () => {},
  ) {
    const id = this.activity.start(name, args);
    try {
      const value = await this.executeTool(name, args, signal, (message, update) => {
        this.activity.progress(id, message, update);
        progress(message);
      });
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
    const i = args as any,
      before = this.sourceBytes,
      responseBefore = this.data.server?.responseBytes ?? 0,
      serverSourceBefore = this.data.server?.sourceBytes ?? 0,
      started = performance.now();
    const requirePurpose = (p: string) => {
      if (!this.enabled().has(p))
        throw new Error(p + " is disabled in Data settings.");
    };
    if (name === "street_pattern") {
      requirePurpose("features");
      requirePurpose("search");
    }
    if (name === "workspace_prepare")
      for (const f of i.families)
        requirePurpose(f === "locations" ? "search" : "features");
    if (name === "search" || name === "reverse") requirePurpose("search");
    if (
      name === "place_geometry" ||
      name.startsWith("boundary_") ||
      name === "scene_read" ||
      name === "scene_geometry"
    )
      requirePurpose("features");
    if (name === "scene_find" || name === "scene_sketch")
      requirePurpose("ai-scene");
    if (name === "route" || name === "isochrone") requirePurpose("routing");
    let result: any;
    if (name.startsWith("acquisition_")) {
      if (!this.acquisition)
        throw Error("Browser acquisition is unavailable for this map session.");
      if (name === "acquisition_plan") {
        for (const f of i.families) {
          if (f.startsWith("routing:")) requirePurpose("routing");
          if (["search", "addresses"].includes(f)) requirePurpose("search");
          if (
            ["features", "objects", "boundaries"].includes(f) ||
            f.startsWith("features:")
          )
            requirePurpose("features");
          if (f === "ai-scene") requirePurpose("ai-scene");
          if (f === "query") requirePurpose("queries");
        }
      }
      const action = {
        acquisition_catalog: "catalog",
        acquisition_plan: "plan",
        acquisition_save: "acquire",
        acquisition_status: "list",
      }[name]!;
      result = await this.acquisition.call(
        action,
        name === "acquisition_plan"
          ? {
              ...i,
              paddingCells: i.paddingCells ?? 1,
              sourceIds: i.sourceIds ?? [
                ...new Set(this.acquisition.sourceIds),
              ],
            }
          : i,
        signal,
        progress,
      );
    } else if (name === "spreadsheet_rows") {
      const sheet = this.sheet(i.sheet);
      const offset = i.offset ?? 0;
      result = {
        columns: sheet.columns,
        total: sheet.rows.length,
        rows: sheet.rows.slice(offset, offset + (i.limit ?? 10)),
      };
    } else if (name === "geocode_addresses") {
      requirePurpose("search");
      if (!!i.sheet !== !!i.columns || !!i.sheet === !!i.records)
        throw Error("Supply records, or a worksheet and column mapping.");
      const sheet = i.sheet ? this.sheet(i.sheet) : undefined;
      const items = sheet ? addressesFromSheet(sheet, i.columns) : i.records;
      const { collection, ...report } = await geocodeAddresses(
        items,
        i.siteToleranceMeters ?? 30,
        async (query) => {
          const input = { query, limit: 30 };
          if (this.mode === "device")
            return this.data.call("__address_candidates", input, signal);
          const found = await this.hostOperation("search", input, signal);
          return {
            matches: found.matches,
            truncated: found.total > found.matches.length,
          };
        },
        signal,
        progress,
        sheet?.id,
      );
      result = collection.features.length
        ? {
            ...(await this.data.call(
              "__save",
              {
                collection,
                meta: {
                  operation: name,
                  snapshots: this.sourceSnapshots(),
                  scope: "retained-source-data",
                },
              },
              signal,
            )),
            ...report,
          }
        : report;
    } else if (name === "route_waypoints") {
      requirePurpose("routing");
      if (this.mode === "device" && !this.router)
        throw Error("This map has no compatible routing graph.");
      const points = await this.data.call(
        "__resolve",
        { result: i.result },
        signal,
      );
      const cancel = () => this.router?.cancel();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const { collection, ...report } = await routeWaypoints(
          points.collection,
          i.close,
          (start, end) =>
            this.mode === "device"
              ? this.router!.route(start, end, i.profile)
              : this.hostOperation(
                  "route",
                  { start, end, profile: i.profile },
                  signal,
                ),
          signal,
          progress,
          i.order,
        );
        result = await this.data.call(
          "__save",
          {
            collection,
            meta: {
              operation: name,
              input: i.result,
              profile: i.profile,
              scope: "retained-source-data",
              snapshots: this.sourceSnapshots(),
              ...report,
            },
          },
          signal,
        );
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } else if (name === "map_context") result = this.context();
    else if (name === "recipe_define") {
      result = await this.data.call(name, i, signal, progress);
      this.recipes.add(result);
    } else if (name === "recipe_run")
      result = await this.recipes.run(
        i.recipe,
        i.parameters ?? {},
        signal,
        progress,
      );
    else if (name === "chart_show")
      result = await this.insights.show(i, signal);
    else if (name === "chart_remove") result = this.insights.remove(i.chart);
    else if (name === "run_code") {
      progress("Reading cached results for local code execution…");
      const results: Record<string, unknown> = Object.create(null);
      for (const ref of i.results ?? [])
        results[ref] = await this.data.call(
          "__snapshot",
          { result: ref },
          signal,
        );
      progress("Running JavaScript on this device · Stop cancels execution");
      const sheets = Object.fromEntries(
        (i.sheets ?? []).map((id: string) => [id, this.sheet(id)]),
      );
      const output = await this.code.run(i.code, { results, sheets }, signal);
      signal.throwIfAborted();
      const parents = Object.values(results).map((r: any) => r.meta);
      result = {
        value: output.value,
        console: output.console,
        inputs: parents,
      };
      if (output.collection)
        Object.assign(
          result,
          await this.data.call(
            "__save",
            {
              collection: output.collection,
              meta: {
                operation: "run_code",
                inputs: parents,
                scope: "derived-from-retained-data",
              },
            },
            signal,
          ),
        );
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
      const image = this.images.get(i.image);
      if (!image)
        throw Error("Unknown image. Use the ID of an attachment in this chat.");
      if (name === "image_register") {
        const alignment = registerImage(i.controls);
        image.alignment = alignment;
        result = {
          image: i.image,
          landmarks: alignment.controls.length,
          fitRmsMeters: alignment.fitRmsMeters,
          note:
            alignment.fitRmsMeters === null
              ? "Three landmarks determine the fit. Accuracy is unmeasured."
              : "Fit residual measures agreement at landmarks. Placement elsewhere is approximate.",
        };
      } else {
        if (!image.alignment)
          throw Error("Align this image with image_register first.");
        const provenance = {
          method: "Approximate scan tracing",
          image: image.info,
          controls: image.alignment.controls,
          fitRmsMeters: image.alignment.fitRmsMeters,
        };
        if (name === "image_trace_color") {
          const { collection, sampledColor, omitted } = traceScanColor(
            image.pixels,
            image.alignment,
            i,
            image.info.name,
          );
          result = { sampledColor, omitted, count: collection.features.length };
          if (collection.features.length)
            Object.assign(
              result,
              this.layers.add(
                collection,
                i.title,
                sampledColor,
                undefined,
                { fillOpacity: 0.65, strokeWidth: 0.6 },
                [],
                {
                  ...provenance,
                  sample: i.sample,
                  region: i.region,
                  tolerance: i.tolerance ?? 32,
                },
              ),
            );
        } else {
          const fc = traceImage(image.info, image.alignment, i.paths);
          result = this.layers.add(
            fc,
            i.title,
            i.color,
            undefined,
            { labelProperty: "label" },
            [],
            provenance,
          );
        }
      }
    } else if (name === "map_screenshot") {
      const { url, ...frame } = this.map.captureScreenshot();
      const captureId = crypto.randomUUID();
      this.screenshots.set(captureId, url);
      if (this.screenshots.size > 12) {
        const oldest = this.screenshots.keys().next().value;
        if (oldest) this.screenshots.delete(oldest);
      }
      this.latestScreenshot = { id: captureId, url };
      result = { captureId, ...frame, bounds: this.map.viewBounds() };
    } else if (name === "map_draw") {
      if (!!i.result === !!i.geojson)
        throw new Error("Provide either result or geojson");
      const saved = i.result
        ? await this.data.call("__resolve", { result: i.result }, signal)
        : { collection: i.geojson };
      signal.throwIfAborted();
      result = this.layers.add(
        saved.collection,
        i.title,
        i.color,
        i.result,
        { ...saved.meta?.style, ...i.style },
        i.legend ?? saved.meta?.legend,
        saved.meta,
      );
    } else if (name === "map_style") {
      const { layer, ...update } = i;
      result = this.layers.restyle(layer, update);
    } else if (name === "map_undo") {
      signal.throwIfAborted();
      result = this.layers.undo(i.layer);
    } else if (name === "map_view") {
      if (!!i.layer === !!i.result)
        throw new Error("Provide either layer or result");
      if (i.layer) {
        signal.throwIfAborted();
        this.layers.fit(i.layer);
      } else {
        const saved = await this.data.call(
          "__resolve",
          { result: i.result },
          signal,
        );
        signal.throwIfAborted();
        this.layers.fitBounds(drawingBounds(saved.collection));
      }
      result = { fitted: i.layer ?? i.result };
    } else if (
      this.mode === "server" &&
      (name === "route" || name === "isochrone")
    ) {
      result = await this.data.call(name, i, signal, progress);
    } else if (name === "route" || name === "isochrone") {
      if (!this.router)
        throw new Error(
          "Selected maps do not provide compatible routing graphs",
        );
      this.progress = progress;
      const cancel = () => this.router?.cancel();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const r =
          name === "route"
            ? await this.router.route(
                i.start,
                i.end,
                i.profile as TransportMode,
              )
            : await this.router.isochrone(
                i.start,
                i.bands,
                i.profile as TransportMode,
              );
        signal.throwIfAborted();
        const meta: ResultMeta = {
          status: r.status,
          profile: i.profile,
          snapshot: r.snapshot,
          snapshots: this.readers.map((r) => r.index.manifest.snapshot),
          scope: "retained-source-data",
          computeMs: r.computeMs,
          sourceBytes: this.sourceBytes - before,
        };
        if (r.status === "found") {
          Object.assign(meta, {
            meters: r.meters,
            seconds: r.seconds,
            visited: r.visited,
            start: r.start,
            end: r.end,
          });
          result = await this.data.call(
            "__save",
            {
              collection: collection({
                type: "LineString",
                coordinates: r.coordinates,
              }),
              meta,
            },
            signal,
          );
        } else if (r.status === "reachable") {
          Object.assign(meta, {
            approximate: true,
            resolutionMeters: r.resolutionMeters,
            bands: r.contours.features.map((f) => f.properties),
            visited: r.visited,
          });
          result = await this.data.call(
            "__save",
            { collection: r.contours, meta },
            signal,
          );
        } else
          result = {
            ...meta,
            ...("reason" in r ? { reason: r.reason } : {}),
            ...("missing" in r ? { missingCells: r.missing.length } : {}),
          };
      } finally {
        signal.removeEventListener("abort", cancel);
        this.progress = undefined;
      }
    } else result = await this.data.call(name, i, signal, progress);
    signal.throwIfAborted();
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
  async clear(signal: AbortSignal) {
    this.screenshots.clear();
    this.latestScreenshot = undefined;
    this.sheets.clear();
    this.images.clear();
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
    this.latestScreenshot = undefined;
    this.sheets.clear();
    this.images.clear();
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