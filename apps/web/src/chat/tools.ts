import type { RemoteOperations } from "../../../../packages/operations/src/index";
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
import { sceneSpecs } from "../../../../packages/scene/src/tools";
export class ChatTools implements AgentTools {
  readonly code = new CodeClient();
  readonly data: ChatDataClient;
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
      routingAvailable: !!this.router,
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
        ...(this.mode === "device" &&
        this.readers.some((r) => hasRegion(r.index.manifest))
          ? sceneSpecs
          : []),
      ].map(([name, description, parameters]) => ({
        type: "function" as const,
        function: {
          name,
          description:
            this.mode === "server" &&
            !name.startsWith("acquisition_") &&
            !name.startsWith("map_") &&
            !name.startsWith("chart_") &&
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
  async execute(
    name: string,
    args: unknown,
    signal: AbortSignal,
    progress: (text: string) => void = () => {},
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
      started = performance.now();
    const requirePurpose = (p: string) => {
      if (!this.enabled().has(p))
        throw new Error(p + " is disabled in Data settings.");
    };
    if (name === "workspace_prepare")
      for (const f of i.families)
        requirePurpose(f === "locations" ? "search" : "features");
    if (name === "search" || name === "reverse") requirePurpose("search");
    if (
      name === "place_geometry" ||
      name.startsWith("boundary_") ||
      name.startsWith("scene_")
    )
      requirePurpose("features");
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
      const output = await this.code.run(i.code, { results }, signal);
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
        i.style ?? saved.meta?.style,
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
          !name.startsWith("chart_")
            ? "server"
            : "device",
        computeMs: performance.now() - started,
        sourceBytes:
          result?.execution?.sourceBytes ?? this.sourceBytes - before,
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
    this.map.endPicking("chat-inspect");
    this.recipes.clear();
    this.insights.clear();
    this.layers.clear();
    await this.data.call("__clear", {}, signal);
  }
  destroy() {
    this.insights.destroy();
    this.code.destroy();
    this.router?.cancel();
    this.data.destroy();
    this.layers.destroy();
    this.map.endPicking("chat");
    this.map.endPicking("chat-inspect");
  }
}
