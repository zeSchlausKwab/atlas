import { describe, expect, test } from "bun:test";
import type { FeatureCollection } from "geojson";
import { buildChatContext } from "../apps/web/src/chat/tool-context";
import {
  buildGatedToolDefinitions,
  deriveToolGatingState,
} from "../apps/web/src/chat/tool-gating";
import {
  executeAcquisitionTool,
  executeImageTool,
  executeMapUiTool,
  executeRoutingTool,
  type ExportArtifact,
  type MapAppearanceState,
  type ToolHandlerEnv,
} from "../apps/web/src/chat/tool-handlers";
import { ChatLayers } from "../apps/web/src/chat/layers";
import { ChatTools } from "../apps/web/src/chat/tools";
import { serializeFeaturesForExport } from "../packages/chat/src/export-formats";
import { selectCompatibleRoutingGroup } from "../packages/routing/src/composition";
import type { AtlasReader } from "../packages/format/src/reader";
import type { RouteResult } from "../packages/routing/src/index";

function makeMockMap() {
  let fitted: Array<[number, number]> | undefined;
  let invalidated = 0;
  const overlays: Array<{ id: string }> = [];
  const map: any = {
    center: [0.5, 0.5] as [number, number],
    zoom: 12,
    camera: {
      center: [0.5, 0.5],
      zoom: 12,
      width: 800,
      height: 600,
      pitch: 0,
      bearing: 0,
    },
    overlays: {
      add(o: { id: string }) {
        overlays.push(o);
        return () => {
          const i = overlays.indexOf(o);
          if (i >= 0) overlays.splice(i, 1);
        };
      },
    },
    invalidate() {
      invalidated++;
    },
    fit() {
      fitted = [
        [10, 46],
        [17, 49],
      ];
    },
    fitPositions(coords: Array<[number, number]>) {
      fitted = coords;
    },
    viewBounds(): [number, number, number, number] {
      return [16.2, 48.1, 16.5, 48.3];
    },
    endPicking() {},
    captureScreenshot() {
      return { url: "data:image/png;base64,AA==", width: 800, height: 600 };
    },
    get _fitted() {
      return fitted;
    },
    get _invalidated() {
      return invalidated;
    },
  };
  return map;
}

function makeMockReader(opts: {
  name: string;
  snapshot: string;
  bounds: [number, number, number, number];
  sourceSha: string;
  transport?: boolean;
  graphSnapshot?: string;
}): AtlasReader {
  return {
    bytesRead: 0,
    bytesByPurpose: { routing: 0 },
    options: {},
    index: {
      header: { fileLength: 1024 },
      manifest: {
        name: opts.name,
        snapshot: opts.snapshot,
        bounds: opts.bounds,
        source: { url: "https://example.org/pbf", sha256: opts.sourceSha },
        capabilities: [
          "vector-rendering",
          "location-search",
          "reverse-street",
          "peak-query",
          "feature-extraction",
          "administrative-boundaries",
          "source-objects",
          ...(opts.transport ? ["routing-driving", "routing-walking"] : []),
        ],
        featureKinds: ["roads", "water", "buildings"],
        ...(opts.transport
          ? {
              transport: {
                version: 1,
                graphSnapshot: opts.graphSnapshot ?? opts.sourceSha.slice(0, 16),
                profiles: {
                  driving: { prefix: "routing/driving/cells", version: 3 },
                  walking: { prefix: "routing/walking/cells", version: 3 },
                },
              },
            }
          : {}),
      },
    },
  } as unknown as AtlasReader;
}

describe("Phase 1 cross-track web chat integration", () => {
  test("selectCompatibleRoutingGroup + buildChatContext preserve compact schema, pinnedScope, routingNote, and omittedRoutingSources", () => {
    const map = makeMockMap();
    const layers = new ChatLayers(map);
    const revA = "a".repeat(64);
    const revB = "b".repeat(64);
    const readers = [
      makeMockReader({
        name: "Danube NE",
        snapshot: "snap-danube-ne-2026",
        bounds: [14.5, 47.5, 17.5, 49.0],
        sourceSha: revA,
        transport: true,
        graphSnapshot: "graph-oct5",
      }),
      makeMockReader({
        name: "Alps NW",
        snapshot: "snap-alps-nw-2026",
        bounds: [11.0, 47.0, 14.6, 48.8],
        sourceSha: revA,
        transport: true,
        graphSnapshot: "graph-oct5",
      }),
      makeMockReader({
        name: "Vienna & Wachau v4",
        snapshot: "snap-vienna-oct6",
        bounds: [15.0, 48.0, 16.6, 48.5],
        sourceSha: revB,
        transport: true,
        graphSnapshot: "graph-oct6",
      }),
      makeMockReader({
        name: "World Overview",
        snapshot: "snap-world-overview",
        bounds: [-180, -85, 180, 85],
        sourceSha: "c".repeat(64),
        transport: false,
      }),
    ];

    const selection = selectCompatibleRoutingGroup(
      readers.map((reader, i) => ({ id: String(i), reader })),
    );
    expect(selection.composition).toBeDefined();
    expect(selection.selectedSources.map((s) => s.reader.index.manifest.name)).toEqual([
      "Danube NE",
      "Alps NW",
    ]);
    expect(selection.omittedSources.map((s) => s.name)).toEqual([
      "Vienna & Wachau v4",
    ]);
    expect(selection.note).toContain("Vienna & Wachau v4");

    const ctx = buildChatContext({
      mode: "device",
      readers,
      serverIndex: 0,
      map,
      pinnedScope: { kind: "point", coordinates: [16.3738, 48.2082] },
      offline: false,
      enabledPurposes: new Set(["search", "features", "queries", "routing"]),
      sheets: new Map(),
      hasRouter: true,
      routingNote: selection.note,
      omittedRoutingSources: selection.omittedSources,
      recipes: { getSnapshot: () => [] } as any,
      insights: { getSnapshot: () => ({ charts: [] }) } as any,
      layers,
    });

    expect(ctx.execution).toBe("device");
    expect(ctx.routingAvailable).toBe(true);
    expect(ctx.routingNote).toBe(selection.note);
    expect(ctx.omittedRoutingSources).toEqual([
      { name: "Vienna & Wachau v4", snapshot: "snap-vienn" },
    ]);
    expect(ctx.pinnedScope).toEqual({
      kind: "point",
      coordinates: [16.3738, 48.2082],
    });
    expect(ctx.selectedBounds).toBeDefined();
    expect(ctx.datasets.length).toBe(4);
    expect(ctx.datasets[0]!.snapshot.length).toBe(10);
    expect(ctx.datasets[0]!.sourceRevision.length).toBe(8);
    expect(ctx.datasets[0]!.caps).toContain("search");
    expect(ctx.datasets[0]!.caps).toContain("drive");
  });

  test("web tool-handlers wire map_annotate (buildAnnotationLayer), map_camera, map_appearance, map_export (export-formats), image_op, acquisition_op, and multi-waypoint route(draw:true)", async () => {
    const map = makeMockMap();
    const layers = new ChatLayers(map);
    const exportsMap = new Map<string, ExportArtifact>();
    const savedResults = new Map<
      string,
      { collection: FeatureCollection; meta: Record<string, unknown> }
    >();
    let saveSeq = 0;

    let appearanceState: MapAppearanceState = {
      layers: {
        land: true,
        water: true,
        roads: true,
        railways: true,
        buildings: true,
        peaks: true,
        boundaries: true,
        labels: true,
        coverageOutlines: false,
      },
      theme: "system",
      styleName: "Paper",
    };

    const routeCalls: Array<[number, number][]> = [];
    const acquisitionCalls: Array<{ action: string; args: unknown }> = [];

    const env: ToolHandlerEnv = {
      mode: "device",
      map,
      readers: [
        makeMockReader({
          name: "Danube NE",
          snapshot: "snap-danube-1234",
          bounds: [14.5, 47.5, 17.5, 49.0],
          sourceSha: "a".repeat(64),
          transport: true,
        }),
      ],
      data: {
        async call(name: string, input: any) {
          if (name === "__save") {
            const id = `geo-${++saveSeq}`;
            savedResults.set(id, {
              collection: input.collection,
              meta: input.meta,
            });
            return {
              result: id,
              count: input.collection.features.length,
              meta: input.meta,
            };
          }
          if (name === "__resolve") {
            const hit = savedResults.get(input.result);
            if (!hit) throw new Error("Unknown result");
            return hit;
          }
          throw new Error(`Unexpected data call: ${name}`);
        },
      } as any,
      layers,
      code: {} as any,
      router: {
        cancel() {},
        async route(start: [number, number], end: [number, number]): Promise<RouteResult> {
          routeCalls.push([start, end]);
          return {
            status: "found",
            snapshot: "snap-danube-1234",
            computeMs: 5,
            graphCached: true,
            graphBytes: 0,
            coordinates: [start, [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2], end],
            meters: 1200,
            seconds: 120,
            visited: 42,
            wayIds: [],
            start: { coordinates: start, distanceMeters: 1, wayId: "1" },
            end: { coordinates: end, distanceMeters: 1, wayId: "2" },
          };
        },
      } as any,
      acquisition: {
        sourceIds: ["src-1"],
        async call(action: string, args: unknown) {
          acquisitionCalls.push({ action, args });
          return { ok: true, action };
        },
      } as any,
      appearance: {
        apply(patch) {
          appearanceState = {
            layers: { ...appearanceState.layers, ...patch.layers },
            theme: patch.theme ?? appearanceState.theme,
            styleName: patch.theme === "dark" ? "Midnight" : "Paper",
          };
          return appearanceState;
        },
      },
      images: new Map([
        [
          "img-1",
          {
            info: {
              id: "img-1",
              name: "historic.png",
              width: 1000,
              height: 1000,
              bytes: 100,
            },
            pixels: {
              width: 2,
              height: 2,
              data: new Uint8ClampedArray(16),
            },
          },
        ],
      ]),
      screenshots: new Map(),
      exports: exportsMap,
      setLatestScreenshot() {},
      setRouterProgress() {},
      sourceBytes: () => 0,
      sourceSnapshots: () => ["snap-danube-1234"],
      sheet: () => {
        throw new Error("no sheet");
      },
      requirePurpose() {},
      hostOperation: async () => {
        throw new Error("device mode");
      },
    };

    const signal = new AbortController().signal;

    // 1. map_annotate ruler (via packages/chat/src/map-tools.ts buildAnnotationLayer)
    const ruler: any = await executeMapUiTool(
      env,
      "map_annotate",
      {
        kind: "ruler",
        title: "Vienna to Passau",
        from: [16.3738, 48.2082],
        to: [13.4319, 48.5667],
        fit: true,
      },
      signal,
    );
    expect(ruler.kind).toBe("ruler");
    expect(ruler.distanceMeters).toBeGreaterThan(210_000);
    expect(ruler.distanceMeters).toBeLessThan(230_000);
    expect(ruler.compass).toBe("WNW");
    expect(ruler.fitted).toBe(true);
    expect(layers.getLayer(ruler.layer)?.collection.features[0]?.properties?.annotationKind).toBe(
      "ruler",
    );

    // 2. map_export GPX using packages/chat/src/export-formats.ts
    const exported: any = await executeMapUiTool(
      env,
      "map_export",
      { layer: ruler.layer, format: "gpx", title: "Danube Ruler" },
      signal,
    );
    expect(exported.filename).toBe("danube-ruler.gpx");
    expect(exported.format).toBe("gpx");
    expect(exported.mimeType).toBe("application/gpx+xml");
    expect(exportsMap.has(exported.exportId)).toBe(true);

    // Verify canonical export-formats parity directly
    const directPayload = serializeFeaturesForExport(
      layers.getLayer(ruler.layer)!.collection,
      "gpx",
      "Danube Ruler",
    );
    expect(exported.bytes).toBe(directPayload.bytes);
    expect(directPayload.content).toContain("<wpt ");
    expect(directPayload.content).toContain("<trk>");
    expect(directPayload.content.lastIndexOf("<wpt ")).toBeLessThan(
      directPayload.content.indexOf("<trk>"),
    );

    // 3. map_camera fly_to without zoom defaults cleanly to current zoom
    const cam: any = await executeMapUiTool(
      env,
      "map_camera",
      { action: "fly_to", center: [14.2858, 48.3069] },
      signal,
    );
    expect(cam.action).toBe("fly_to");
    expect(cam.zoom).toBe(12);

    // 4. map_appearance toggles layers and theme
    const app: any = await executeMapUiTool(
      env,
      "map_appearance",
      { layers: { buildings: false }, theme: "dark" },
      signal,
    );
    expect(app.theme).toBe("dark");
    expect(app.layers.buildings).toBe(false);

    // 5. route with intermediate waypoints and draw: true
    const routed = await executeRoutingTool(
      env,
      "route",
      {
        start: [16.37, 48.21],
        waypoints: [[15.62, 48.41]],
        end: [14.29, 48.31],
        profile: "cycling",
        draw: true,
      },
      0,
      signal,
      () => {},
    );
    expect(routeCalls.length).toBe(2);
    expect(routed.result).toBe("geo-1");
    expect(routed.layer).toBeTruthy();
    expect(routed.fitted).toBe(true);
    const savedRoute = savedResults.get("geo-1")!;
    expect(savedRoute.collection.features[0]?.geometry.type).toBe("LineString");
    expect((savedRoute.collection.features[0]?.geometry as any).coordinates.length).toBe(5);
    expect(savedRoute.meta.meters).toBe(2400);
    expect(savedRoute.meta.seconds).toBe(240);

    // 6. image_op register + trace
    const reg: any = await executeImageTool(
      env,
      "image_op",
      {
        action: "register",
        image: "img-1",
        controls: [
          { landmark: "A", xy: [0, 0], lonLat: [16.3, 48.2] },
          { landmark: "B", xy: [900, 0], lonLat: [16.4, 48.2] },
          { landmark: "C", xy: [0, 900], lonLat: [16.3, 48.1] },
        ],
      },
      signal,
      () => {},
    );
    expect(reg.landmarks).toBe(3);

    const traced: any = await executeImageTool(
      env,
      "image_op",
      {
        action: "trace",
        image: "img-1",
        title: "Old Canal",
        paths: [
          {
            label: "Canal",
            kind: "line",
            vertices: [
              [100, 100],
              [300, 300],
            ],
          },
        ],
      },
      signal,
      () => {},
    );
    expect(traced.count).toBe(1);

    // 7. acquisition_op catalog + status
    const acqCat = await executeAcquisitionTool(
      env,
      "acquisition_op",
      { action: "catalog" },
      signal,
      () => {},
    );
    expect(acqCat.action).toBe("catalog");
    expect(acquisitionCalls[0]?.action).toBe("catalog");
  });

  test("ChatTools Turn-0 definitions use progressive V2 gating and unlock post-load tools cleanly after data load", async () => {
    const prevWorker = globalThis.Worker;
    const savedResults = new Map<string, any>();
    let seq = 0;

    class StubWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      postMessage(msg: any) {
        if (msg.type === "init") return;
        if (msg.type !== "call") return;
        queueMicrotask(() => {
          let value: any = {};
          if (msg.name === "__catalog") {
            value = [
              {
                id: "workspace_prepare",
                description: "Prepare workspace",
                inputSchema: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    families: { type: "array", items: { type: "string" } },
                    bounds: { type: "array", items: { type: "number" } },
                  },
                  required: ["families"],
                },
              },
              {
                id: "workspace_query",
                description: "Query workspace",
                inputSchema: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    workspace: { type: "string" },
                    text: { type: "string" },
                  },
                  required: ["workspace"],
                },
              },
              {
                id: "workspace_release",
                description: "Release workspace",
                inputSchema: {
                  type: "object",
                  properties: { workspace: { type: "string" } },
                },
              },
              {
                id: "workspace_catalog",
                description: "Legacy catalog",
                inputSchema: { type: "object" },
              },
              {
                id: "workspace_result",
                description: "Legacy result",
                inputSchema: { type: "object" },
              },
            ];
          } else if (msg.name === "workspace_prepare") {
            value = { workspace: "ws-1", result: "res-1", count: 2 };
            savedResults.set("res-1", {
              collection: {
                type: "FeatureCollection",
                features: [
                  {
                    type: "Feature",
                    id: "way/1",
                    geometry: {
                      type: "LineString",
                      coordinates: [
                        [16.3, 48.2],
                        [16.4, 48.22],
                      ],
                    },
                    properties: { name: "Donau" },
                  },
                ],
              },
              meta: { operation: "workspace_query" },
            });
          } else if (msg.name === "field_op") {
            value =
              msg.input.action === "create"
                ? { field: "fld-1" }
                : { released: "fld-1" };
          } else if (msg.name === "__chart") {
            value = {
              result: msg.input.result,
              title: msg.input.title,
              kind: msg.input.kind,
              count: 1,
              unknownCount: 0,
              bars: [],
            };
          } else if (msg.name === "recipe_op") {
            value = {
              recipe: "rec-1",
              definition: {
                title: msg.input.title,
                parameters: msg.input.parameters,
                steps: msg.input.steps,
                output: msg.input.output,
              },
              parameters: { dist: 100 },
            };
          } else if (msg.name === "__resolve") {
            value = savedResults.get(msg.input.result);
          } else if (msg.name === "__clear") {
            value = {};
          } else {
            value = { ok: true, id: ++seq };
          }
          this.onmessage?.({
            data: { type: "result", id: msg.id, value },
          } as MessageEvent);
        });
      }
      terminate() {}
    }

    (globalThis as any).Worker = StubWorker;
    try {
      const map = makeMockMap();
      const reader = makeMockReader({
        name: "Danube NE",
        snapshot: "snap-danube-1234",
        bounds: [14.5, 47.5, 17.5, 49.0],
        sourceSha: "a".repeat(64),
        transport: true,
      });
      const tools = new ChatTools(
        map,
        [reader],
        () => new Set(["search", "features", "queries", "routing"]),
        () => false,
        undefined,
        undefined,
        undefined,
        undefined,
      );
      const signal = new AbortController().signal;

      // Turn 0 definitions: compact V2 core surface without post-load tools
      const turn0 = await tools.definitions(signal);
      const turn0Names = new Set(turn0.map((d) => d.function.name));
      expect(turn0Names.has("workspace_prepare")).toBe(true);
      expect(turn0Names.has("inspect_location")).toBe(true);
      expect(turn0Names.has("object_query")).toBe(true);
      expect(turn0Names.has("map_camera")).toBe(true);
      expect(turn0Names.has("map_annotate")).toBe(true);
      // Post-load & retired v1 tools hidden on Turn 0
      for (const hidden of [
        "result_inspect",
        "result_transform",
        "spatial_op",
        "field_op",
        "chart_op",
        "recipe_op",
        "run_code",
        "map_export",
        "workspace_release",
        "workspace_catalog",
        "workspace_result",
        "scene_find",
        "map_view",
      ]) {
        expect(turn0Names.has(hidden)).toBe(false);
      }
      // workspace_prepare inline query schema is augmented in device mode
      const prepDef = turn0.find((d) => d.function.name === "workspace_prepare")!;
      expect((prepDef.function.parameters as any).properties.query).toBeDefined();

      // Execute workspace_prepare with inline query -> unlocks post-load tools!
      const prepared = await tools.execute(
        "workspace_prepare",
        { families: ["water"], query: { text: "Donau" } },
        signal,
      );
      expect(prepared.workspace).toBe("ws-1");
      expect(prepared.result).toBe("res-1");

      const turn1 = await tools.definitions(signal);
      const turn1Names = new Set(turn1.map((d) => d.function.name));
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
        expect(turn1Names.has(unlocked)).toBe(true);
      }

      // Verify chart_op (show + remove), field_op (create + release), recipe_op (define), and map_draw(fit:true)
      const shown = await tools.execute(
        "chart_op",
        { action: "show", result: "res-1", title: "Waterways", kind: "table" },
        signal,
      );
      expect(shown.chart).toBeTruthy();
      expect(tools.insights.getSnapshot().charts.length).toBe(1);
      await tools.execute(
        "chart_op",
        { action: "remove", chart: shown.chart },
        signal,
      );
      expect(tools.insights.getSnapshot().charts.length).toBe(0);

      const fld = await tools.execute(
        "field_op",
        {
          action: "create",
          result: "res-1",
          kind: "distance",
          bounds: [16.2, 48.1, 16.5, 48.3],
          cellMeters: 50,
        },
        signal,
      );
      expect(fld.field).toBe("fld-1");
      await tools.execute(
        "field_op",
        { action: "release", field: "fld-1" },
        signal,
      );

      const rec = await tools.execute(
        "recipe_op",
        {
          action: "define",
          title: "Buffer test",
          parameters: { dist: { value: 100, min: 10, max: 500 } },
          steps: [
            {
              id: "buf",
              tool: "spatial_op",
              args: { action: "buffer", result: "res-1", distanceMeters: "$param.dist" },
            },
          ],
          output: "buf",
        },
        signal,
      );
      expect(rec.recipe).toBe("rec-1");
      expect(tools.recipes.getSnapshot().length).toBe(1);

      const drawn = await tools.execute(
        "map_draw",
        { result: "res-1", title: "Danube", fit: true },
        signal,
      );
      expect(drawn.fitted).toBe(true);
      expect(tools.layers.getSnapshot().length).toBe(1);

      // Verify state gating directly agrees
      const stateAfterDraw = deriveToolGatingState({
        mode: "device",
        readers: [reader],
        serverIndex: 0,
        enabledPurposes: new Set(["search", "features", "queries", "routing"]),
        hasImages: false,
        hasSheets: false,
        hasAcquisition: false,
        hasRouter: true,
        hasWorkspaceState: true,
        hasRecipes: true,
        hasFields: false,
        hasCharts: false,
        hasLayers: true,
      });
      const gated = buildGatedToolDefinitions([], stateAfterDraw);
      expect(gated.some((d) => d.function.name === "map_style")).toBe(true);
      expect(gated.some((d) => d.function.name === "map_undo")).toBe(true);

      tools.destroy();
    } finally {
      if (prevWorker === undefined) delete (globalThis as any).Worker;
      else globalThis.Worker = prevWorker;
    }
  });
});
