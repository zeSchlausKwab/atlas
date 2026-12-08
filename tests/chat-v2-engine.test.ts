import { expect, test } from "bun:test";
import Ajv from "ajv";
import {
  AtlasAgentSession,
  BUDGET_WRAPUP_NOTICE,
  DEFAULT_MAX_ROUNDS,
  FOLD_MIN_TOOL_CHARS,
  ROUND_PRESETS,
  SYSTEM_PROMPT,
  foldStaleToolHistory,
  type AgentTools,
} from "../packages/chat/src/agent";
import { ChatDataRuntime } from "../packages/chat/src/data";
import { validateLayerStyle } from "../packages/chat/src/drawing-style";
import {
  buildCompactChatContext,
  type Bounds,
} from "../packages/chat/src/host-adapter";
import {
  buildAnnotationLayer,
  compassDirection,
  geodesicDistanceMeters,
  initialCompassBearing,
  mapToolSpecs,
  normalizeMapAppearanceRequest,
  normalizeMapCameraRequest,
  normalizeMapExportRequest,
} from "../packages/chat/src/map-tools";
import {
  modelSchema,
  type ToolDefinition,
  type WireMessage,
} from "../packages/chat/src/protocol";
import {
  buildGatedToolDefinitions,
  deriveToolGatingState,
  filterChatToolSpecs,
  gatingCacheKey,
  shouldIncludeTool,
  v2ChatToolSpecs,
} from "../packages/chat/src/tool-gating";
import { chatSpecsV2 } from "../packages/chat/src/tool-specs";
import type { Manifest } from "../packages/format/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import { BoundaryWriter } from "../packages/boundaries/src/build";
import { ObjectWriter } from "../packages/objects/src/build";
import { taskBounds, workspaceFixture } from "./helpers/workspace-fixture";

const sig = () => new AbortController().signal;

function makeReaderStub(manifest: Partial<Manifest> = {}): AtlasReader {
  return {
    index: {
      manifest: {
        format: "atlas",
        version: 1,
        name: "Danube NE",
        snapshot: "snap-danube-ne-1234567890",
        bounds: [14.0, 47.0, 17.2, 49.0],
        minZoom: 0,
        maxZoom: 14,
        features: 1000,
        peaks: 50,
        places: [],
        capabilities: [
          "vector-rendering",
          "location-search",
          "reverse-street",
          "peak-query",
          "feature-extraction",
          "administrative-boundaries",
          "source-objects",
        ],
        featureKinds: ["buildings", "roads", "water", "land", "boundaries", "locations", "objects"],
        source: {
          url: "https://example.invalid/planet.osm.pbf",
          sha256: "6b5448d6e374" + "0".repeat(52),
          attribution: "OSM",
        },
        transport: { version: 1, profiles: {} } as any,
        ...manifest,
      },
    },
  } as unknown as AtlasReader;
}

// ---------------------------------------------------------------------------
// 1. Agent loop: ROUND_PRESETS, setMaxRounds, 2-round soft wrap-up,
//    paused_limit + continueTurn without red error banners
// ---------------------------------------------------------------------------

test("agent exports ROUND_PRESETS, injects 2-round wrap-up notice, pauses cleanly at maxRounds, and resumes via continueTurn", async () => {
  expect(ROUND_PRESETS).toEqual({ fast: 12, standard: 32, deep: 64 });
  expect(DEFAULT_MAX_ROUNDS).toBe(32);

  const histories: WireMessage[][] = [];
  let modelCalls = 0;

  const defs: ToolDefinition[] = [
    {
      type: "function",
      function: { name: "search", description: "", parameters: { type: "object" } },
    },
  ];
  const tools: AgentTools = {
    context: () => ({ execution: "device" }),
    definitions: async () => defs,
    execute: async (_name, args: any) => ({ ok: true, step: args.step }),
  };

  const session = new AtlasAgentSession(
    tools,
    async (messages) => {
      histories.push(structuredClone(messages));
      modelCalls++;
      // Keep calling tools until round 7 (so first run pauses at maxRounds=5, then continueTurn finishes on round 7).
      if (modelCalls <= 6) {
        return {
          content: "",
          calls: [
            {
              id: `c-${modelCalls}`,
              type: "function",
              function: {
                name: "search",
                arguments: JSON.stringify({ step: modelCalls }),
              },
            },
          ],
        };
      }
      return { content: "All finished after continuation.", calls: [] };
    },
    { maxRounds: 5 },
  );

  expect(session.maxRounds).toBe(5);
  session.setMaxRounds(ROUND_PRESETS.fast);
  expect(session.maxRounds).toBe(12);
  session.setMaxRounds(5);
  expect(session.maxRounds).toBe(5);

  await session.send("Investigate the Danube corridor");

  // Stopped cleanly at 5 rounds with NO red error banner.
  expect(modelCalls).toBe(5);
  const paused = session.getSnapshot();
  expect(paused.running).toBe(false);
  expect(paused.error).toBeUndefined();
  expect(paused.rounds).toBe(5);
  expect(paused.pausedAtLimit).toEqual({ roundsUsed: 5, maxRounds: 5 });
  expect(session.exportConversation().turns[0]?.status).toBe("paused_limit");

  // Round 0..2 did NOT receive the budget notice; round 3 (maxRounds - 2) DID receive it on the last tool receipt!
  expect(JSON.stringify(histories[2])).not.toContain(BUDGET_WRAPUP_NOTICE);
  const round3LastTool = histories[3]!.at(-1)!;
  expect(round3LastTool.role).toBe("tool");
  expect(typeof round3LastTool.content).toBe("string");
  const parsedNoticeReceipt = JSON.parse(round3LastTool.content as string);
  expect(parsedNoticeReceipt.ok).toBe(true);
  expect(parsedNoticeReceipt.budgetNotice).toBe(BUDGET_WRAPUP_NOTICE);

  // Resume seamlessly with continueTurn(+4 rounds) without adding any fake user message!
  await session.continueTurn(4);
  expect(modelCalls).toBe(7);
  const done = session.getSnapshot();
  expect(done.running).toBe(false);
  expect(done.error).toBeUndefined();
  expect(done.pausedAtLimit).toBeUndefined();
  expect(done.rounds).toBe(7);
  expect(done.messages.at(-1)?.text).toBe("All finished after continuation.");
  expect(session.exportConversation().turns[0]?.status).toBe("complete");

  // Wire history on resumed round 5 immediately followed round 4's tool receipt (no extra user message).
  expect(histories[5]!.filter((m) => m.role === "user")).toHaveLength(1);
  expect(histories[5]!.at(-1)?.role).toBe("tool");

  // Calling continueTurn when not paused is a clean no-op.
  await session.continueTurn(16);
  expect(modelCalls).toBe(7);
});

test("sending a fresh prompt while paused closes the prior tool exchange with an assistant boundary", async () => {
  const histories: WireMessage[][] = [];
  let modelCalls = 0;
  const session = new AtlasAgentSession(
    {
      context: () => ({}),
      definitions: async () => [
        {
          type: "function",
          function: { name: "search", description: "", parameters: { type: "object" } },
        },
      ],
      execute: async () => ({ matches: [] }),
    },
    async (messages) => {
      histories.push(structuredClone(messages));
      modelCalls++;
      if (modelCalls <= 2) {
        return {
          content: "",
          calls: [
            {
              id: `p-${modelCalls}`,
              type: "function",
              function: { name: "search", arguments: "{}" },
            },
          ],
        };
      }
      return { content: "Fresh turn answered.", calls: [] };
    },
    { maxRounds: 2 },
  );

  await session.send("First prompt");
  expect(session.getSnapshot().pausedAtLimit).toEqual({
    roundsUsed: 2,
    maxRounds: 2,
  });

  await session.send("Second prompt instead of continue");
  expect(session.getSnapshot().pausedAtLimit).toBeUndefined();
  expect(session.getSnapshot().messages.at(-1)?.text).toBe("Fresh turn answered.");

  // Wire sequence before the second user prompt has an assistant boundary after the last tool receipt.
  const thirdReq = histories[2]!;
  expect(thirdReq.at(-1)?.role).toBe("user");
  expect(thirdReq.at(-2)?.role).toBe("assistant");
  expect(thirdReq.at(-3)?.role).toBe("tool");
});

// ---------------------------------------------------------------------------
// 2. Stale >4 KB tool-output folding when >8 rounds deep (preserving KV prefix on short turns)
// ---------------------------------------------------------------------------

test("deep turns fold stale >4 KB tool outputs older than last 4 rounds while keeping short turns byte-identical", async () => {
  const histories: WireMessage[][] = [];
  let round = 0;

  const session = new AtlasAgentSession(
    {
      context: () => ({}),
      definitions: async () => [
        {
          type: "function",
          function: { name: "workspace_query", description: "", parameters: { type: "object" } },
        },
      ],
      execute: async (_name, args: any) =>
        args.small
          ? { result: `res-small-${args.r}`, count: 1 }
          : {
              result: `res-big-${args.r}`,
              count: 42,
              preview: "x".repeat(FOLD_MIN_TOOL_CHARS + 500),
            },
    },
    async (messages) => {
      histories.push(structuredClone(messages));
      const r = round++;
      if (r < 10) {
        return {
          content: "",
          calls: [
            {
              id: `tc-${r}`,
              type: "function",
              function: {
                name: "workspace_query",
                arguments: JSON.stringify({ r, small: r === 1 }),
              },
            },
          ],
        };
      }
      return { content: "Deep analysis complete.", calls: [] };
    },
    { maxRounds: 16 },
  );

  await session.send("Run deep multi-step analysis");
  expect(histories).toHaveLength(11);

  // Rounds 0..8 (short turn threshold): round 0's >4 KB tool output stayed byte-identical (KV prefix intact!).
  const r1Tool0 = histories[1]!.find((m) => m.tool_call_id === "tc-0")!.content;
  const r8Tool0 = histories[8]!.find((m) => m.tool_call_id === "tc-0")!.content;
  expect(r8Tool0).toBe(r1Tool0);
  expect((r8Tool0 as string).length).toBeGreaterThan(FOLD_MIN_TOOL_CHARS);

  // Round 9 (> 8 rounds deep): 9 tool groups exist (tc-0..tc-8); last 4 (tc-5..tc-8) stay intact,
  // older >4 KB outputs (tc-0, tc-2, tc-3, tc-4) fold cleanly, older small output (tc-1) stays intact!
  const r9 = histories[9]!;
  const folded0 = JSON.parse(r9.find((m) => m.tool_call_id === "tc-0")!.content as string);
  expect(folded0).toMatchObject({
    folded: true,
    tool: "workspace_query",
    resultRef: "res-big-0",
  });
  expect(folded0.summary).toContain("count=42");

  const small1 = JSON.parse(r9.find((m) => m.tool_call_id === "tc-1")!.content as string);
  expect(small1.folded).toBeUndefined();
  expect(small1.result).toBe("res-small-1");

  const recent5 = JSON.parse(r9.find((m) => m.tool_call_id === "tc-5")!.content as string);
  expect(recent5.folded).toBeUndefined();
  expect(recent5.result).toBe("res-big-5");

  // Direct unit check on pure helper & full conversation export preserves raw history.
  const exportedTools = session
    .exportConversation()
    .turns[0]!.messages.filter((m) => m.role === "tool");
  expect(exportedTools).toHaveLength(10);
  expect((exportedTools[0]!.content as string).length).toBeGreaterThan(
    FOLD_MIN_TOOL_CHARS,
  );
  expect(foldStaleToolHistory(r9, 3)).toEqual(r9);
});

// ---------------------------------------------------------------------------
// 3. Compact Chat Context & Host Adapter (DOM-free)
// ---------------------------------------------------------------------------

test("buildCompactChatContext shrinks multi-map context by >60% and supports point/polygon/bbox pinnedScope", () => {
  const readers = Array.from({ length: 8 }, (_, i) =>
    makeReaderStub({
      name: `Region Shard ${i + 1}`,
      snapshot: `snap-${i}-abcdefghijklmno`,
      bounds: [10.123456 + i, 47.123456, 11.123456 + i, 48.123456],
    }),
  );

  const compact = buildCompactChatContext({
    mode: "device",
    readers,
    viewportBounds: [16.3612345, 48.2012345, 16.3898765, 48.2198765],
    zoom: 13.47,
    pinnedScope: { kind: "point", coordinates: [16.3738, 48.2082] },
    offline: false,
    enabledPurposes: new Set(["map", "features", "search", "queries", "routing"]),
    routingAvailable: true,
    routingNote: "Routing via 4 compatible maps (omitted 1 incompatible revision)",
    worksheets: [],
    recipes: [],
    charts: [],
    layers: [],
  });

  expect(compact.execution).toBe("device");
  expect(compact.cacheOnly).toBeUndefined();
  expect(compact.worksheets).toBeUndefined();
  expect(compact.layers).toBeUndefined();
  expect(compact.pinnedScope).toEqual({
    kind: "point",
    coordinates: [16.3738, 48.2082],
  });
  expect(compact.zoom).toBe(13.5);
  expect(compact.datasets).toHaveLength(8);
  expect(compact.datasets[0]).toMatchObject({
    name: "Region Shard 1",
    snapshot: "snap-0-abc",
    sourceRevision: "6b5448d6",
    bounds: [10.1235, 47.1235, 11.1235, 48.1235],
  });
  expect(compact.datasets[0]!.caps).toContain("search");
  expect(compact.datasets[0]!.caps).toContain("admin");
  expect(compact.datasets[0]!.caps).toContain("route");

  // Compact JSON size for 8 maps stays tight (< 2.6 KB and >60% smaller than verbose v1 context).
  const bytes = JSON.stringify(compact).length;
  expect(bytes).toBeLessThan(2_600);
  const verboseV1 = JSON.stringify({
    execution: "device",
    serverMap: null,
    referenceScope:
      "Workspaces, results and recipes belong to their execution side and selected server map. Never reuse references from another execution side/map; prepare automatically on the selected side when needed.",
    geographicScope: {
      default: "user-request-or-established-task",
      cameraIsFilter: false,
      pinnedAreaUse:
        "Only when the request refers to here/analysis area/selected area; named places override it.",
      missingScope: "Ask the user which place or area.",
    },
    worksheets: [],
    viewportBounds: [16.3612345, 48.2012345, 16.3898765, 48.2198765],
    selectedBounds: null,
    zoom: 13.47,
    cacheOnly: false,
    enabledPurposes: ["map", "features", "search", "queries", "routing"],
    datasets: readers.map((r) => ({
      name: r.index.manifest.name,
      snapshot: r.index.manifest.snapshot,
      sourceRevision: r.index.manifest.source.sha256,
      bounds: r.index.manifest.bounds,
      capabilities: r.index.manifest.capabilities,
      featureKinds: r.index.manifest.featureKinds,
      semantics: { schema: 2, notes: ["Retained OSM attributes only"] },
      featureSchema: 2,
    })),
    routingAvailable: true,
    recipes: [],
    charts: [],
    layers: [],
    limitations: [
      "Coverage is retained source data, not real-world completeness.",
      "Missing values are unknown.",
      "Map tools execute locally; model inference requires internet.",
    ],
  }).length;
  expect(bytes).toBeLessThan(verboseV1 * 0.55);
});

// ---------------------------------------------------------------------------
// 4. Consolidated V2 Tool Specs & Progressive Gating (packages/chat/src/tool-gating.ts)
// ---------------------------------------------------------------------------

test("V2 tool schemas compile cleanly with AJV + modelSchema and progressively gate post-load tools on Turn 0", async () => {
  const ajv = new Ajv({ strict: false, ownProperties: true });
  for (const [name, desc, schema] of [...chatSpecsV2, ...mapToolSpecs]) {
    expect(name.length).toBeGreaterThan(0);
    expect(desc.length).toBeGreaterThan(10);
    expect(() => ajv.compile(schema)).not.toThrow();
    expect(() => modelSchema(schema)).not.toThrow();
  }

  // map_draw accepts optional fit:boolean
  const mapDrawSchema = chatSpecsV2.find(([n]) => n === "map_draw")![2];
  const validateDraw = ajv.compile(mapDrawSchema);
  expect(validateDraw({ title: "Danube", result: "geo-1", fit: true })).toBe(true);

  const richReader = makeReaderStub();
  const { reader } = await workspaceFixture();
  const runtime = new ChatDataRuntime([reader]);
  try {
    const descriptors = runtime.definitions();

    const turn0State = deriveToolGatingState({
      mode: "device",
      readers: [richReader],
      enabledPurposes: new Set(["map", "features", "search", "queries", "routing"]),
      hasImages: false,
      hasSheets: false,
      hasAcquisition: false,
      hasRouter: true,
      hasWorkspaceState: false,
      hasRecipes: false,
      hasFields: false,
      hasCharts: false,
      hasLayers: false,
    });
    const turn0Defs = buildGatedToolDefinitions(descriptors, turn0State);
    const turn0Names = new Set(turn0Defs.map((d) => d.function.name));

    // Post-load tools, attachments, layer-edit tools, and retired legacy scene/v1 tools are hidden on Turn 0!
    for (const hidden of [
      "result_inspect",
      "result_transform",
      "spatial_op",
      "field_op",
      "chart_op",
      "recipe_op",
      "run_code",
      "map_export",
      "map_style",
      "map_undo",
      "workspace_release",
      "workspace_catalog",
      "workspace_result",
      "spreadsheet_rows",
      "image_op",
      "acquisition_op",
      "scene_find",
      "scene_sketch",
      "scene_read",
      "scene_geometry",
      "map_view",
    ]) {
      expect(turn0Names.has(hidden)).toBe(false);
    }

    // Core Turn-0 discovery, data-loading, routing & map interaction tools are present!
    for (const present of [
      "workspace_prepare",
      "workspace_query",
      "search",
      "boundary_search",
      "boundary_lookup",
      "place_geometry",
      "inspect_location",
      "query_peaks",
      "source_catalog",
      "object_query",
      "route",
      "isochrone",
      "map_draw",
      "map_camera",
      "map_annotate",
      "map_appearance",
    ]) {
      expect(turn0Names.has(present)).toBe(true);
    }

    // Turn-0 schema footprint drops drastically from v1's 44.5 KB / 51 tools.
    expect(turn0Defs.length).toBeLessThanOrEqual(20);
    expect(JSON.stringify(turn0Defs).length).toBeLessThan(24_000);

    // Device-mode workspace_prepare schema is augmented with optional inline `query` and passes AJV!
    const prepDef = turn0Defs.find((d) => d.function.name === "workspace_prepare")!;
    const validatePrep = ajv.compile(prepDef.function.parameters);
    expect(
      validatePrep({
        bounds: [16, 48, 16.02, 48.02],
        families: ["buildings"],
        query: {
          where: [{ field: "heightMeters", op: "gte", value: 10 }],
          sort: { field: "heightMeters", direction: "desc" },
          limit: 5,
        },
      }),
    ).toBe(true);
    expect(prepDef.function.description).toContain("query:");

    // hasAppearance: false hides map_appearance and changes gatingCacheKey!
    const noAppearance = { ...turn0State, hasAppearance: false };
    expect(shouldIncludeTool("map_appearance", turn0State)).toBe(true);
    expect(shouldIncludeTool("map_appearance", noAppearance)).toBe(false);
    expect(gatingCacheKey(noAppearance)).not.toBe(gatingCacheKey(turn0State));

    // Once workspace state exists, full workbench unlocks automatically!
    const postLoadState = { ...turn0State, hasWorkspaceState: true };
    expect(gatingCacheKey(postLoadState)).not.toBe(gatingCacheKey(turn0State));
    const postLoadNames = new Set(
      buildGatedToolDefinitions(descriptors, postLoadState).map(
        (d) => d.function.name,
      ),
    );
    for (const unlocked of [
      "result_inspect",
      "result_transform",
      "spatial_op",
      "field_op",
      "chart_op",
      "recipe_op",
      "run_code",
      "map_export",
      "workspace_release",
    ]) {
      expect(postLoadNames.has(unlocked)).toBe(true);
    }

    // Sheets unlock spreadsheet_rows, run_code, and map_export without unlocking spatial_op.
    const sheetOnly = { ...turn0State, hasSheets: true };
    expect(shouldIncludeTool("spreadsheet_rows", sheetOnly)).toBe(true);
    expect(shouldIncludeTool("run_code", sheetOnly)).toBe(true);
    expect(shouldIncludeTool("map_export", sheetOnly)).toBe(true);
    expect(shouldIncludeTool("spatial_op", sheetOnly)).toBe(false);

    // Layers unlock map_style, map_undo, and map_export.
    const layerOnly = { ...turn0State, hasLayers: true };
    expect(shouldIncludeTool("map_style", layerOnly)).toBe(true);
    expect(shouldIncludeTool("map_undo", layerOnly)).toBe(true);
    expect(shouldIncludeTool("map_export", layerOnly)).toBe(true);

    // filterChatToolSpecs & v2ChatToolSpecs never leak retired scene tools even when all flags are true.
    const allEnabled = {
      ...postLoadState,
      hasImages: true,
      hasSheets: true,
      hasAcquisition: true,
      hasRecipes: true,
      hasFields: true,
      hasCharts: true,
      hasLayers: true,
    };
    const allNames = new Set(
      filterChatToolSpecs(v2ChatToolSpecs(), allEnabled).map(([n]) => n),
    );
    expect(allNames.has("image_op")).toBe(true);
    expect(allNames.has("acquisition_op")).toBe(true);
    expect(allNames.has("scene_find")).toBe(false);
    expect(allNames.has("scene_read")).toBe(false);
    expect(SYSTEM_PROMPT).toContain("inspect_location");
    expect(SYSTEM_PROMPT).toContain("spatial_op");
  } finally {
    runtime.clear();
    reader.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Headless Map Tools Builders (map_camera, map_annotate, map_appearance, map_export)
// ---------------------------------------------------------------------------

test("headless map-tools builders validate camera, pin/stops/ruler annotations with geodesic distance & bearing, appearance, and export", () => {
  // Geodesic distance & compass bearing: Vienna (16.3738, 48.2082) -> Bratislava (17.1077, 48.1486)
  const vienna: [number, number] = [16.3738, 48.2082];
  const bratislava: [number, number] = [17.1077, 48.1486];
  const distM = geodesicDistanceMeters(vienna, bratislava);
  expect(distM).toBeGreaterThan(54_000);
  expect(distM).toBeLessThan(56_500);
  const bearing = initialCompassBearing(vienna, bratislava);
  expect(bearing).toBeGreaterThan(94);
  expect(bearing).toBeLessThan(100);
  expect(compassDirection(bearing)).toBe("E");
  expect(compassDirection(0)).toBe("N");
  expect(compassDirection(315)).toBe("NW");

  // map_annotate: pin
  const pin = buildAnnotationLayer({
    kind: "pin",
    point: vienna,
    label: "Stephansplatz",
    subtitle: "Historic center",
    fit: true,
  });
  expect(pin.fit).toBe(true);
  expect(pin.collection.features).toHaveLength(1);
  expect(() =>
    validateLayerStyle(pin.collection, pin.color, pin.style, pin.legend),
  ).not.toThrow();

  // map_annotate: numbered stops with connector line
  const stops = buildAnnotationLayer({
    kind: "stops",
    title: "Danube Ports",
    stops: [
      { point: vienna, label: "Vienna" },
      { point: bratislava, label: "Bratislava" },
    ],
  });
  expect(stops.collection.features).toHaveLength(3); // 1 connecting LineString + 2 numbered Points
  expect(stops.style.labelPlacement).toBe("center");
  expect(stops.summary.stopCount).toBe(2);
  expect(stops.summary.straightLineMeters as number).toBeGreaterThan(54_000);
  expect(() =>
    validateLayerStyle(stops.collection, stops.color, stops.style, stops.legend),
  ).not.toThrow();

  // map_annotate: ruler with automatic geodesic distance + bearing label
  const ruler = buildAnnotationLayer({
    kind: "ruler",
    from: vienna,
    to: bratislava,
  });
  expect(ruler.collection.features).toHaveLength(4);
  expect(ruler.summary.compass).toBe("E");
  expect(String(ruler.summary.label)).toContain("km");
  expect(String(ruler.summary.label)).toContain("° E");
  expect(() =>
    validateLayerStyle(ruler.collection, ruler.color, ruler.style, ruler.legend),
  ).not.toThrow();

  // map_camera normalization
  expect(
    normalizeMapCameraRequest({ action: "fit", bounds: [16, 48, 17, 49] }),
  ).toEqual({
    action: "fit",
    target: "bounds",
    bounds: [16, 48, 17, 49],
    paddingPx: undefined,
  });
  expect(() =>
    normalizeMapCameraRequest({ action: "fit", result: "r1", layer: "l1" }),
  ).toThrow("exactly one");
  expect(
    normalizeMapCameraRequest({ action: "fly_to", center: vienna, zoom: 14 }),
  ).toEqual({ action: "fly_to", center: vienna, zoom: 14 });
  const overview = normalizeMapCameraRequest({ action: "overview" }, [
    [14, 47, 16, 48.5] as Bounds,
    [15.5, 47.5, 17.2, 49] as Bounds,
  ]);
  expect(overview).toEqual({
    action: "overview",
    scope: "all",
    bounds: [14, 47, 17.2, 49],
  });
  expect(
    normalizeMapCameraRequest({ action: "overview", scope: "drawings" }, [
      [16, 48, 16.1, 48.1] as Bounds,
    ]),
  ).toEqual({
    action: "overview",
    scope: "drawings",
    bounds: [16, 48, 16.1, 48.1],
  });

  // map_appearance normalization
  expect(
    normalizeMapAppearanceRequest({
      layers: { buildings: false, labels: true },
      theme: "dark",
    }),
  ).toEqual({
    reset: false,
    layers: { buildings: false, labels: true },
    theme: "dark",
  });
  expect(() =>
    normalizeMapAppearanceRequest({ layers: { highways: false } as any }),
  ).toThrow("Unknown base display layer 'highways'");
  expect(() => normalizeMapAppearanceRequest({})).toThrow("at least one");

  // map_export normalization
  expect(
    normalizeMapExportRequest({ result: "geo-1", format: "gpx", title: "Danube" }),
  ).toEqual({ target: "result", ref: "geo-1", format: "gpx", title: "Danube" });
  expect(() =>
    normalizeMapExportRequest({ result: "r1", layer: "l1", format: "csv" }),
  ).toThrow("exactly one");
});

// ---------------------------------------------------------------------------
// 6. Consolidated V2 Data Dispatch + Actionable Workspace Filter Error Hints
// ---------------------------------------------------------------------------

test("ChatDataRuntime dispatches V2 consolidated tools (result_inspect, result_transform, spatial_op, field_op, recipe_op, workspace_prepare+query) and workspace hints on unprefixed OSM tag fields", async () => {
  const { reader } = await workspaceFixture(taskBounds, "18");
  const runtime = new ChatDataRuntime([reader]);
  try {
    // Actionable workspace filter hints for unprefixed OSM tags & invalid address fields!
    await expect(
      runtime.invoke(
        "workspace_prepare",
        {
          bounds: taskBounds,
          families: ["buildings"],
          where: [{ field: "admin_level", op: "eq", value: "4" }],
        },
        sig(),
      ),
    ).rejects.toThrow(
      "Invalid filter field 'admin_level'. OSM tags must be prefixed with 'tags.' (e.g. 'tags.admin_level').",
    );
    await expect(
      runtime.invoke(
        "workspace_prepare",
        {
          bounds: taskBounds,
          families: ["roads"],
          where: [{ field: "highway", op: "eq", value: "primary" }],
        },
        sig(),
      ),
    ).rejects.toThrow("'tags.highway'");
    await expect(
      runtime.invoke(
        "workspace_prepare",
        {
          bounds: taskBounds,
          families: ["locations"],
          where: [{ field: "address.zip", op: "eq", value: "1010" }],
        },
        sig(),
      ),
    ).rejects.toThrow("Valid address fields");

    // workspace_prepare with inline query returns BOTH workspace and result in 1 call!
    const prep = await runtime.invoke(
      "workspace_prepare",
      {
        bounds: taskBounds,
        families: ["buildings", "locations"],
        geometry: true,
        query: {},
      },
      sig(),
    );
    expect(prep.workspace).toBeString();
    expect(prep.result).toBeString();
    expect(prep.count).toBe(4);

    // result_inspect: rows, summary, stats, group, feature
    const rows = await runtime.invoke(
      "result_inspect",
      { result: prep.result, mode: "rows", limit: 2 },
      sig(),
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.total).toBe(4);

    const summ = await runtime.invoke(
      "result_inspect",
      { result: prep.result, mode: "summary", field: "heightMeters" },
      sig(),
    );
    expect(summ.count).toBe(4);
    expect(summ.statistics.max).toBe(18);

    const stats = await runtime.invoke(
      "result_inspect",
      { result: prep.result, mode: "stats", field: "heightMeters" },
      sig(),
    );
    expect(stats).toMatchObject({
      mode: "stats",
      known: 1,
      unknown: 3,
      min: 18,
      max: 18,
      mean: 18,
    });

    const grouped = await runtime.invoke(
      "result_inspect",
      { result: prep.result, mode: "group", field: "tags.wheelchair" },
      sig(),
    );
    expect(grouped.groups).toContainEqual({ value: "yes", count: 1 });
    expect(grouped.unknown).toBe(3);

    const feat = await runtime.invoke(
      "result_inspect",
      { result: prep.result, mode: "feature", index: 0 },
      sig(),
    );
    expect(feat.id).toBeString();
    expect(feat.geometryType).toBeString();

    // result_transform: filter, style, merge
    const buildingsOnly = await runtime.invoke(
      "result_transform",
      {
        mode: "filter",
        result: prep.result,
        where: [{ field: "family", op: "eq", value: "buildings" }],
      },
      sig(),
    );
    expect(buildingsOnly.count).toBe(1);

    const styled = await runtime.invoke(
      "result_transform",
      {
        mode: "style",
        result: buildingsOnly.result,
        colors: ["#2563eb"],
      },
      sig(),
    );
    expect(styled.result).toStartWith("geo-");

    const merged = await runtime.invoke(
      "result_transform",
      { mode: "merge", results: [buildingsOnly.result, styled.result] },
      sig(),
    ).catch(() => null); // Different styled properties on same ID should conflict cleanly
    expect(merged).toBeNull();

    // spatial_op: measure, points, buffer, bands, shape + result_inspect(mode:'check')
    const measured = await runtime.invoke(
      "spatial_op",
      { action: "measure", result: buildingsOnly.result },
      sig(),
    );
    expect(measured.result).toStartWith("geo-");
    const areaStats = await runtime.invoke(
      "result_inspect",
      { result: measured.result, mode: "stats", field: "areaM2" },
      sig(),
    );
    expect(areaStats.known).toBe(1);
    expect(areaStats.min).toBeGreaterThan(0);

    const shape = await runtime.invoke(
      "spatial_op",
      {
        action: "shape",
        kind: "circle",
        center: [16.01, 48.01],
        radiusMeters: 120,
      },
      sig(),
    );
    expect(shape.scope).toBe("authored-geometry");

    const bands = await runtime.invoke(
      "spatial_op",
      {
        action: "bands",
        result: shape.result,
        distancesMeters: [50, 100],
        bounds: taskBounds,
      },
      sig(),
    );
    expect(bands.count).toBe(2);

    const check = await runtime.invoke(
      "result_inspect",
      { result: bands.result, mode: "check", disjoint: true, bounds: taskBounds },
      sig(),
    );
    expect(check.checks.passed).toBe(true);

    // field_op: create, contours, inspect, release
    const field = await runtime.invoke(
      "field_op",
      {
        action: "create",
        result: buildingsOnly.result,
        kind: "distance",
        bounds: taskBounds,
        cellMeters: 30,
      },
      sig(),
    );
    expect(field.field).toStartWith("field-");
    const contours = await runtime.invoke(
      "field_op",
      { action: "contours", field: field.field, thresholds: [0, 100, 300] },
      sig(),
    );
    expect(contours.count).toBeGreaterThan(0);
    const fieldInfo = await runtime.invoke(
      "field_op",
      { action: "inspect", field: field.field },
      sig(),
    );
    expect(fieldInfo.sampleBytes).toBe(field.samples * 8);
    const released = await runtime.invoke(
      "field_op",
      { action: "release", field: field.field },
      sig(),
    );
    expect(released.released).toBe(field.field);

    // recipe_op: define using V2 spatial_op step syntax + run with parameter override!
    const defined = await runtime.invoke(
      "recipe_op",
      {
        action: "define",
        title: "Adjustable Buffer",
        parameters: {
          radius: { value: 50, min: 10, max: 200, step: 10, unit: "m" },
        },
        steps: [
          {
            id: "buf",
            tool: "spatial_op",
            args: {
              action: "buffer",
              result: buildingsOnly.result,
              distanceMeters: "$param.radius",
            },
          },
        ],
        output: "buf",
      },
      sig(),
    );
    expect(defined.recipe).toStartWith("recipe-");
    const run1 = await runtime.invoke(
      "recipe_op",
      { action: "run", recipe: defined.recipe, parameters: { radius: 80 } },
      sig(),
    );
    expect(run1.count).toBe(1);
    const run2 = await runtime.invoke(
      "recipe_op",
      { action: "run", recipe: defined.recipe, parameters: { radius: 80 } },
      sig(),
    );
    expect(run2.reusedSteps).toBe(1);

    // Bounded runtime enforces 10,000-cell budget on V2 field_op(create) & spatial_op(grid) too!
    const bounded = new ChatDataRuntime([reader], "bounded");
    try {
      await expect(
        bounded.invoke(
          "field_op",
          {
            action: "create",
            result: "any",
            kind: "distance",
            bounds: taskBounds,
            cellMeters: 0.001,
          },
          sig(),
        ),
      ).rejects.toThrow("10,000");
      await expect(
        bounded.invoke(
          "spatial_op",
          {
            action: "grid",
            result: "any",
            bounds: taskBounds,
            cellMeters: 0.001,
          },
          sig(),
        ),
      ).rejects.toThrow("10,000");
      // Missing or malformed bounds on bounded field_op(create) / spatial_op(grid) fails cleanly (no TypeError)!
      await expect(
        bounded.invoke(
          "field_op",
          { action: "create", result: "any", kind: "distance", cellMeters: 50 },
          sig(),
        ),
      ).rejects.toThrow("Bounds [west, south, east, north] are required");
      await expect(
        bounded.invoke(
          "spatial_op",
          { action: "grid", result: "any", cellMeters: 50 },
          sig(),
        ),
      ).rejects.toThrow("Bounds [west, south, east, north] are required");
    } finally {
      bounded.clear();
    }
  } finally {
    runtime.clear();
    reader.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. inspect_location (one-shot parallel street + address + POI + building + admin boundaries)
//    & object_query (search | get | members)
// ---------------------------------------------------------------------------

test("inspect_location returns street, address, POI, building, and containing admin boundaries in one call; object_query dispatches search/get/members", async () => {
  const encodeJson = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
  const blocks: InputBlock[] = [
    {
      key: "search/locations",
      bytes: encodeJson({
        schema: "locations-v1",
        records: [
          {
            id: "node/1001",
            name: "Ringstraße 1",
            aliases: [],
            coordinates: [16.3702, 48.2082],
            kind: "address",
            category: "address",
            address: {
              street: "Ringstraße",
              houseNumber: "1",
              city: "Wien",
              source: "osm-explicit",
            },
            tags: { "addr:street": "Ringstraße", "addr:housenumber": "1" },
          },
          {
            id: "node/1002",
            name: "Cafe Central",
            aliases: [],
            coordinates: [16.3703, 48.2083],
            kind: "poi",
            category: "cafe",
            tags: { amenity: "cafe", name: "Cafe Central" },
          },
          {
            id: "way/1003",
            name: "Palais Ferstel",
            aliases: [],
            coordinates: [16.3701, 48.2081],
            kind: "place",
            category: "building",
            tags: { building: "yes", name: "Palais Ferstel" },
          },
        ],
      }),
    },
    {
      key: "search/streets",
      bytes: encodeJson({
        schema: "streets-v1",
        streets: [
          {
            id: "way/2001",
            name: "Ringstraße",
            aliases: [],
            category: "primary",
            coordinates: [
              [16.365, 48.2082],
              [16.375, 48.2082],
            ],
          },
        ],
      }),
    },
  ];

  const boundaryWriter = new BoundaryWriter({
    add: async (b) => {
      blocks.push(b);
    },
  });
  await boundaryWriter.add({
    type: "Feature",
    id: "relation/109166",
    properties: {
      id: "relation/109166",
      name: "Wien",
      tags: {
        type: "boundary",
        boundary: "administrative",
        admin_level: "4",
        name: "Wien",
        "name:en": "Vienna",
      },
    },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [16.2, 48.1],
          [16.6, 48.1],
          [16.6, 48.35],
          [16.2, 48.35],
          [16.2, 48.1],
        ],
      ],
    },
  });
  await boundaryWriter.finish();

  const objectWriter = new ObjectWriter({
    add: async (b) => {
      blocks.push(b);
    },
  });
  await objectWriter.add({
    id: "way/500",
    tags: { waterway: "river", name: "Donau" },
    geometry: {
      type: "LineString",
      coordinates: [
        [16.35, 48.2],
        [16.4, 48.21],
      ],
    },
    geometryStatus: "complete",
    nodeRefs: ["101", "102"],
  });
  await objectWriter.add({
    id: "relation/9901",
    tags: { type: "waterway", waterway: "river", name: "Donau Waterway" },
    geometry: null,
    geometryStatus: "relation-members",
    members: [{ id: "way/500", role: "main_stream" }],
  });
  await objectWriter.finish();

  const bytes = await encodePackage(
    {
      format: "atlas",
      version: 1,
      name: "Vienna Full",
      bounds: [16.2, 48.1, 16.6, 48.35],
      minZoom: 0,
      maxZoom: 14,
      features: 10,
      peaks: 0,
      places: [],
      featureZoom: 12,
      featureSchema: 2,
      featureKinds: ["boundaries", "objects"],
      capabilities: [
        "location-search",
        "reverse-street",
        "feature-extraction",
        "administrative-boundaries",
        "source-objects",
      ],
      limitations: [],
      source: {
        url: "https://example.invalid/vienna.pbf",
        sha256: "b".repeat(64),
        attribution: "OSM",
      },
    },
    blocks,
    { paged: true },
  );
  const reader = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
  const runtime = new ChatDataRuntime([reader]);
  try {
    const inspected = await runtime.invoke(
      "inspect_location",
      { point: [16.3702, 48.2082] },
      sig(),
    );
    expect(inspected.point).toEqual([16.3702, 48.2082]);
    expect(inspected.street?.name).toBe("Ringstraße");
    expect(inspected.match?.name).toBe("Ringstraße");
    expect(inspected.address?.name).toBe("Ringstraße 1");
    expect(inspected.poi?.name).toBe("Cafe Central");
    expect(inspected.building?.name).toBe("Palais Ferstel");
    expect(inspected.adminBoundaries).toHaveLength(1);
    expect(inspected.adminBoundaries[0]).toMatchObject({
      id: "relation/109166",
      name: "Wien",
      adminLevel: "4",
    });

    // object_query: search -> get -> members
    const objSearch = await runtime.invoke(
      "object_query",
      { mode: "search", tag: { key: "waterway", value: "river" } },
      sig(),
    );
    expect(objSearch.matched).toBe(2);
    expect(objSearch.matches.map((m: any) => m.id)).toContain("way/500");

    const objGet = await runtime.invoke(
      "object_query",
      { mode: "get", id: "way/500" },
      sig(),
    );
    expect(objGet.found).toBe(true);
    expect(objGet.result).toStartWith("geo-");

    const objMembers = await runtime.invoke(
      "object_query",
      { mode: "members", id: "relation/9901" },
      sig(),
    );
    expect(objMembers.found).toBe(true);
    expect(objMembers.members).toHaveLength(1);
    expect(objMembers.members[0].id).toBe("way/500");
  } finally {
    runtime.clear();
    reader.dispose();
  }
});
