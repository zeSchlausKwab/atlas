import Ajv from "ajv";
import type { FeatureCollection } from "geojson";
import { boundarySpecs } from "../../boundaries/src/tools";
import { AtlasReader } from "../../format/src/reader";
import { AtlasGeocoder } from "../../geocoding/src/index";
import { objectSpecs } from "../../objects/src/tools";
import { OperationRegistry } from "../../operations/src/registry";
import type { SampledField } from "../../spatial/src/fields";
import { AtlasWorkspace } from "../../workspace/src/index";
import { workspaceTools } from "../../workspace/src/tools";
import {
  normalizeRows,
  prepareChart,
  rowFeatures,
  type ChartInput,
} from "./analysis";
import { analysisSpecs } from "./analysis-specs";
import {
  runAutoSceneTool,
  runBoundaryTool,
  runObjectTool,
  runRegionalSceneTool,
} from "./data-scene";
import {
  runInspectLocationTool,
  runPlaceGeometryTool,
  runReverseTool,
  runSearchTool,
  searchCandidates as querySearchCandidates,
} from "./data-search";
import { runQueryPeaksTool } from "./data-peaks";
import {
  runAnalyze,
  runBandsOrShape,
  runFieldOp,
  runFieldOperation,
  runResultAnalysis,
  runResultCheck,
  runResultInspect,
  runResultMerge,
  runResultRows,
  runResultStyle,
  runResultTransform,
  runSpatialOp,
  runSpatialOperation,
  runStreetPattern,
  type DataSpatialContext,
  type RoadStudyCache,
} from "./data-spatial";
import { GeometryResults, validateDrawing, type ResultMeta } from "./geometry";
import { AnalysisRecipes } from "./recipes";

const OBJECT_TOOLS = new Set(objectSpecs.map(([id]) => id));

function normalizeRecipeDefinition(definition: any) {
  if (!definition || !Array.isArray(definition.steps)) return definition;
  return {
    ...definition,
    steps: definition.steps.map((step: any) => {
      if (!step || typeof step !== "object" || !step.args) return step;
      if (step.tool === "spatial_op" && typeof step.args.action === "string") {
        const { action, ...rest } = step.args;
        return { ...step, tool: `spatial_${action}`, args: rest };
      }
      if (step.tool === "field_op" && typeof step.args.action === "string") {
        const { action, ...rest } = step.args;
        return { ...step, tool: `field_${action}`, args: rest };
      }
      if (
        step.tool === "result_transform" &&
        typeof step.args.mode === "string"
      ) {
        const { mode, ...rest } = step.args;
        return { ...step, tool: `result_${mode}`, args: rest };
      }
      if (step.tool === "result_inspect" && step.args.mode === "check") {
        const { mode: _mode, ...rest } = step.args;
        return { ...step, tool: "result_check", args: rest };
      }
      return step;
    }),
  };
}

export class ChatDataRuntime {
  private readonly fields = new Map<
    string,
    { field: SampledField; meta: ResultMeta }
  >();
  private roadStudy?: RoadStudyCache;
  readonly recipes = new AnalysisRecipes();
  private validators = new Map(
    [...analysisSpecs, ...boundarySpecs, ...objectSpecs].map(
      ([name, , schema]) => [
        name,
        new Ajv({ strict: false, ownProperties: true }).compile(schema),
      ],
    ),
  );
  readonly workspace: AtlasWorkspace;
  readonly results: GeometryResults;
  readonly registry: OperationRegistry;
  readonly geocoders: AtlasGeocoder[];

  constructor(
    readonly readers: AtlasReader[],
    readonly policy: "bounded" | "interactive" = "interactive",
  ) {
    this.results =
      policy === "bounded"
        ? new GeometryResults(16 * 1024 ** 2, 64)
        : new GeometryResults();
    this.workspace = new AtlasWorkspace(readers, policy);
    this.registry = new OperationRegistry(readers[0]!.index.manifest, {
      scanFeatures: () => {
        throw new Error("Use a task workspace");
      },
    });
    for (const plugin of workspaceTools(this.workspace))
      this.registry.register(plugin, "atlas-core-1");
    this.geocoders = readers.map((r) => new AtlasGeocoder(r));
  }

  private spatialContext(): DataSpatialContext {
    return {
      policy: this.policy,
      workspace: this.workspace,
      results: this.results,
      fields: this.fields,
      getRoadStudy: () => this.roadStudy,
      setRoadStudy: (next) => {
        this.roadStudy = next;
      },
      snapshot: (ref) => this.snapshot(ref),
      resolve: (ref) => this.resolve(ref),
    };
  }

  definitions() {
    return this.registry.catalog();
  }

  snapshot(ref: string) {
    if (ref.startsWith("geo-")) {
      const saved = this.results.get(ref);
      return { rows: saved.collection.features, ...saved };
    }
    return this.workspace.snapshot(ref);
  }

  async resolve(
    ref: string,
  ): Promise<{ collection: FeatureCollection; meta: ResultMeta }> {
    if (ref.startsWith("geo-")) return this.results.get(ref);
    const { rows, meta } = this.workspace.snapshot(ref);
    const collection = rowFeatures(normalizeRows(rows));
    validateDrawing(collection);
    return { collection, meta: { units: { heightMeters: "m" }, ...meta } };
  }

  chart(input: ChartInput) {
    const saved = this.snapshot(input.result);
    return prepareChart(input, normalizeRows(saved.rows), saved.meta);
  }

  select(ref: string, indexes: number[]) {
    const saved = this.snapshot(ref);
    const rows = normalizeRows(saved.rows);
    if (
      !Array.isArray(indexes) ||
      indexes.some((i) => !Number.isInteger(i) || i < 0 || i >= rows.length)
    )
      throw new Error("Invalid chart row selection");
    return this.results.save(
      rowFeatures([...new Set(indexes)].map((i) => rows[i]!)),
      {
        operation: "chart_selection",
        inputs: [saved.meta],
        units: (saved.meta as ResultMeta).units,
        sourceResult: ref,
      },
    );
  }

  async searchCandidates(
    input: {
      query: string;
      limit?: number;
      tag?: { key: string; value: string };
    },
    signal: AbortSignal,
  ) {
    return querySearchCandidates(this.readers, this.geocoders, input, signal);
  }

  async invoke(
    name: string,
    input: any,
    signal: AbortSignal,
    progress: (message: string) => void = () => {},
  ) {
    signal.throwIfAborted();
    if (
      this.policy === "bounded" &&
      (["field_create", "spatial_grid"].includes(name) ||
        (name === "field_op" && input?.action === "create") ||
        (name === "spatial_op" && input?.action === "grid"))
    ) {
      const b = input?.bounds;
      if (
        !Array.isArray(b) ||
        b.length !== 4 ||
        !b.every((v: unknown) => typeof v === "number" && Number.isFinite(v)) ||
        b[0] >= b[2] ||
        b[1] >= b[3]
      )
        throw new Error(
          "Bounds [west, south, east, north] are required and must contain four finite numbers with west < east and south < north.",
        );
      const cell = input?.cellMeters;
      const dx =
        (b[2] - b[0]) * 111196 * Math.cos(((b[1] + b[3]) * Math.PI) / 360);
      const dy = (b[3] - b[1]) * 111196;
      if (
        typeof cell !== "number" ||
        !Number.isFinite(cell) ||
        cell <= 0 ||
        (Math.ceil(dx / cell) + 2) * (Math.ceil(dy / cell) + 2) > 10000
      )
        throw new Error(
          "Server analysis is limited to 10,000 cells or samples; increase cellMeters or narrow the bounds.",
        );
    }

    const start = performance.now();
    const before = this.bytesRead;
    const spatial = this.spatialContext();
    let value: any;

    if (name === "street_pattern") {
      value = await runStreetPattern(spatial, input, signal, progress);
    } else if (name === "scene_find" || name === "scene_sketch") {
      value = await runAutoSceneTool(
        this.readers,
        this.results,
        name,
        input,
        signal,
      );
    } else if (name === "scene_read" || name === "scene_geometry") {
      value = await runRegionalSceneTool(
        this.readers,
        this.results,
        name,
        input,
        signal,
      );
    } else if (name === "recipe_op") {
      if (input?.action === "define") {
        const { action: _action, ...def } = input;
        value = this.recipes.define(normalizeRecipeDefinition(def));
      } else if (input?.action === "run") {
        value = await this.recipes.run(
          input.recipe,
          input.parameters ?? {},
          async (tool, args) => {
            const validate = this.validators.get(tool);
            if (!validate || !validate(args))
              throw new Error(
                `Invalid recipe arguments for ${tool}: ${JSON.stringify(validate?.errors)}`,
              );
            return this.invoke(tool, args, signal, progress);
          },
          signal,
          progress,
        );
      } else {
        throw new Error(
          `Invalid recipe_op action '${String(input?.action)}'. Expected 'define' or 'run'.`,
        );
      }
    } else if (name === "recipe_define") {
      value = this.recipes.define(normalizeRecipeDefinition(input));
    } else if (name === "recipe_run") {
      value = await this.recipes.run(
        input.recipe,
        input.parameters ?? {},
        async (tool, args) => {
          const validate = this.validators.get(tool);
          if (!validate || !validate(args))
            throw new Error(
              `Invalid recipe arguments for ${tool}: ${JSON.stringify(validate?.errors)}`,
            );
          return this.invoke(tool, args, signal, progress);
        },
        signal,
        progress,
      );
    } else if (name === "result_inspect") {
      value = await runResultInspect(spatial, input, signal, progress);
    } else if (name === "result_transform") {
      value = await runResultTransform(spatial, input);
    } else if (name === "spatial_op") {
      value = await runSpatialOp(spatial, input, signal, progress);
    } else if (name === "field_op") {
      value = await runFieldOp(spatial, input, signal, progress);
    } else if (
      name === "result_rows" ||
      (name === "workspace_result" && input.result.startsWith("geo-"))
    ) {
      value = runResultRows(spatial, name, input);
    } else if (name === "result_merge") {
      value = await runResultMerge(spatial, input);
    } else if (name === "result_style") {
      value = await runResultStyle(spatial, input);
    } else if (name === "result_check") {
      value = await runResultCheck(spatial, input, signal, progress);
    } else if (name === "spatial_bands" || name === "spatial_shape") {
      value = await runBandsOrShape(spatial, name, input, signal, progress);
    } else if (
      name === "field_create" ||
      name === "field_contours" ||
      name === "field_inspect" ||
      name === "field_release"
    ) {
      value = await runFieldOperation(spatial, name, input, signal, progress);
    } else if (name.startsWith("spatial_")) {
      value = await runSpatialOperation(spatial, name, input, signal, progress);
    } else if (
      name === "result_filter" ||
      name === "result_summary" ||
      name === "feature_inspect"
    ) {
      value = runResultAnalysis(spatial, name, input);
    } else if (name.startsWith("workspace_")) {
      if (name === "workspace_result" && input.fields?.includes("geometry"))
        throw new Error(
          "Use map_draw with the result reference; raw geometry is not sent to the model.",
        );
      if (
        name === "workspace_prepare" &&
        input &&
        typeof input.query === "object" &&
        input.query !== null &&
        !Array.isArray(input.query)
      ) {
        const { query, ...prepareInput } = input;
        const prepDesc = this.registry.describe("workspace_prepare");
        const queryDesc = this.registry.describe("workspace_query");
        if (!prepDesc || !queryDesc) throw new Error("Unknown workspace tool");
        const prepared: any = await this.registry.invoke(
          prepDesc,
          prepareInput,
          signal,
          progress,
        );
        const queried: any = await this.registry.invoke(
          queryDesc,
          { ...query, workspace: prepared.workspace },
          signal,
          progress,
        );
        value = {
          ...prepared,
          ...queried,
          workspace: prepared.workspace,
          result: queried.result,
        };
      } else {
        const d = this.registry.describe(name);
        if (!d) throw new Error("Unknown workspace tool");
        value = await this.registry.invoke(d, input, signal, progress);
      }
    } else if (name === "analyze") {
      value = await runAnalyze(spatial, input);
    } else if (name === "object_query") {
      const { mode, ...rest } = input ?? {};
      if (mode !== "search" && mode !== "get" && mode !== "members") {
        throw new Error(
          `Invalid object_query mode '${String(mode)}'. Expected one of: search, get, members.`,
        );
      }
      value = await runObjectTool(
        this.readers,
        this.results,
        `object_${mode}`,
        rest,
        signal,
        progress,
      );
    } else if (OBJECT_TOOLS.has(name)) {
      value = await runObjectTool(
        this.readers,
        this.results,
        name,
        input,
        signal,
        progress,
      );
    } else if (name === "boundary_search" || name === "boundary_lookup") {
      value = await runBoundaryTool(
        this.readers,
        this.results,
        name,
        input,
        signal,
        progress,
      );
    } else if (name === "place_geometry") {
      value = await runPlaceGeometryTool(
        this.readers,
        this.results,
        input,
        signal,
        progress,
      );
    } else if (name === "search") {
      value = await runSearchTool(
        this.readers,
        this.geocoders,
        this.results,
        input,
        signal,
      );
    } else if (name === "inspect_location") {
      value = await runInspectLocationTool(
        this.readers,
        this.geocoders,
        input,
        signal,
      );
    } else if (name === "reverse") {
      value = await runReverseTool(
        this.readers,
        this.geocoders,
        input.point,
        signal,
      );
    } else if (name === "query_peaks") {
      value = await runQueryPeaksTool(
        this.readers,
        this.results,
        input,
        signal,
        this.policy,
      );
    } else {
      throw new Error("Unknown data tool");
    }

    signal.throwIfAborted();
    return {
      ...value,
      execution: {
        side: "device",
        computeMs: performance.now() - start,
        sourceBytes: this.bytesRead - before,
      },
    };
  }

  get bytesRead() {
    return (
      this.workspace.bytesRead +
      this.readers.reduce((n, r) => n + r.bytesRead, 0)
    );
  }

  clear() {
    this.recipes.clear();
    this.fields.clear();
    this.roadStudy = undefined;
    this.workspace.clear();
    this.results.clear();
  }
}
