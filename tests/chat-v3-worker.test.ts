import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import { createApiHandler } from "../apps/server/api";
import { RemoteChatData } from "../apps/web/src/chat/remote-data";
import {
  allChatToolSpecs,
  deriveToolGatingState,
  filterChatToolSpecs,
  gatingCacheKey,
} from "../apps/web/src/chat/tool-gating";
import { ChatDataRuntime } from "../packages/chat/src/data";
import { buildFeatures } from "../packages/features/src/compile";
import {
  project,
  type Manifest,
  type Peak,
} from "../packages/format/src/index";
import {
  AtlasReader,
  FileSource,
  type DataPurpose,
} from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import type { Location } from "../packages/geocoding/src/model";
import { PagedSearchBuilder } from "../packages/geocoding/src/paged-build";
import { ObjectWriter } from "../packages/objects/src/build";
import type { SourceObject } from "../packages/objects/src/index";
import {
  AtlasEngine,
  RemoteOperations,
} from "../packages/operations/src/index";

const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const signal = () => new AbortController().signal;

function rectPoly(
  w: number,
  s: number,
  e: number,
  n: number,
): Polygon {
  return {
    type: "Polygon",
    coordinates: [
      [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
        [w, s],
      ],
    ],
  };
}

interface V3ChunkOptions {
  name: string;
  bounds: [number, number, number, number];
  locations?: Location[];
  land?: Feature<Polygon>[];
  objects?: SourceObject[];
  peaks?: Peak[];
  pagedPeaks?: boolean;
  includePeakCapability?: boolean;
}

async function buildV3Chunk(opt: V3ChunkOptions) {
  const dir = await mkdtemp(join(tmpdir(), "atlas-chat-v3-"));
  try {
    const blocks: InputBlock[] = [
      {
        key: "tile/land/0/0/0",
        z: 0,
        x: 0,
        y: 0,
        bytes: new Uint8Array([84, 73, 76, 49, 0, 0, 0, 0]),
      },
    ];
    const capabilities = new Set<string>(["vector-rendering"]);
    const featureKinds = new Set<"land" | "objects">();

    if (opt.locations?.length) {
      capabilities.add("location-search");
      const searchBuilder = new PagedSearchBuilder(join(dir, "search.sqlite"));
      for (const loc of opt.locations) searchBuilder.addLocation(loc);
      await searchBuilder.finish(
        {
          add: async (b: InputBlock) => {
            blocks.push(b);
          },
        },
        { search: true, reverse: false },
      );
      await searchBuilder.dispose();
    }

    if (opt.land?.length) {
      capabilities.add("feature-extraction");
      featureKinds.add("land");
      const fc: FeatureCollection = {
        type: "FeatureCollection",
        features: opt.land,
      };
      for (const [key, features] of buildFeatures(fc)) {
        blocks.push({
          key,
          bytes: encode({ schema: "features-v1", features }),
        });
      }
    }

    if (opt.objects?.length) {
      capabilities.add("feature-extraction");
      capabilities.add("source-objects");
      featureKinds.add("objects");
      const writer = new ObjectWriter({
        add: async (b: InputBlock) => {
          blocks.push(b);
        },
      });
      for (const obj of opt.objects) await writer.add(obj);
      await writer.finish();
    }

    if (opt.peaks && opt.includePeakCapability !== false) {
      capabilities.add("peak-query");
      if (opt.pagedPeaks) {
        const known = opt.peaks
          .filter((p) => p.elevation !== null)
          .sort((a, b) => b.elevation! - a.elevation!);
        blocks.push({
          key: "query/peaks",
          bytes: encode({
            schema: "peaks-paged-v1",
            peak: known[0] ?? null,
            known: known.length,
            unknown: opt.peaks.length - known.length,
          }),
        });
        const byCell = new Map<string, Peak[]>();
        for (const p of opt.peaks) {
          const [px, py] = project(p.coordinates[0], p.coordinates[1]);
          const cx = Math.min(255, Math.floor(px * 256));
          const cy = Math.min(255, Math.floor(py * 256));
          const key = `query/peaks-data/8/${cx}/${cy}`;
          const list = byCell.get(key) ?? [];
          list.push(p);
          byCell.set(key, list);
        }
        for (const [key, list] of byCell) {
          blocks.push({ key, bytes: encode(list) });
        }
      } else {
        blocks.push({ key: "query/peaks", bytes: encode(opt.peaks) });
      }
    }

    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: opt.name,
      source: {
        url: `fixture://${opt.name.toLowerCase().replaceAll(/\s+/g, "-")}`,
        sha256: "b".repeat(64),
        attribution: "Synthetic Eastern Austria Fixture",
      },
      bounds: opt.bounds,
      minZoom: 0,
      maxZoom: 16,
      features: opt.land?.length ?? 0,
      peaks: opt.peaks?.length ?? 0,
      places: [],
      tileLayers: ["land"],
      ...(featureKinds.size
        ? { featureZoom: 12, featureKinds: [...featureKinds] }
        : {}),
      capabilities: [...capabilities],
      limitations: [],
    };

    const bytes = await encodePackage(manifest, blocks, { paged: true });
    const source = new FileSource(new Blob([bytes]));
    const reader = await new AtlasReader(source).open();
    return { bytes, source, reader };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Simulates chat-data-worker / acquisition-worker cloning PackageIndex across postMessage. */
function cloneAsWorkerReader(
  opened: AtlasReader,
  purposes: readonly DataPurpose[],
  useSeedFork: boolean,
  onReadKey?: (key: string) => void,
) {
  const clonedIndex = structuredClone(opened.index);
  if (useSeedFork) {
    const seed = new AtlasReader(
      opened.source,
      onReadKey ? (e) => onReadKey(e.key) : undefined,
      { purposes },
    );
    seed.index = clonedIndex;
    const reader = seed.fork();
    seed.dispose();
    return reader;
  }
  const reader = new AtlasReader(
    opened.source,
    onReadKey ? (e) => onReadKey(e.key) : undefined,
    { purposes },
  );
  reader.index = clonedIndex;
  return reader;
}

describe("v3 worker-cloned AtlasReader & federated query_peaks", () => {
  test("worker-cloned v3 paged AtlasReader reads objects/tag-index, paged search, and workspace_prepare cleanly across multi-chunk archives", async () => {
    const chunkA = await buildV3Chunk({
      name: "Vienna Alps",
      bounds: [15.55, 47.6, 16.3, 48.12],
      locations: [
        {
          id: "node/26863390",
          name: "Klosterwappen",
          aliases: ["Schneeberg"],
          kind: "poi",
          category: "peak",
          coordinates: [15.8045, 47.7671],
          tags: { natural: "peak", ele: "2076" },
        },
        {
          id: "node/1001",
          name: "Puchberg am Schneeberg",
          aliases: [],
          kind: "place",
          category: "village",
          coordinates: [15.908, 47.788],
          tags: { place: "village" },
        },
      ],
      land: [
        {
          type: "Feature",
          properties: {
            id: "way/5001",
            class: 0,
            name: "Schneeberg Plateau",
            tags: { natural: "bare_rock", name: "Schneeberg Plateau" },
          },
          geometry: rectPoly(15.79, 47.76, 15.82, 47.78),
        },
      ],
      objects: [
        {
          id: "node/26863390",
          tags: { natural: "peak", name: "Klosterwappen", ele: "2076" },
          geometry: { type: "Point", coordinates: [15.8045, 47.7671] },
          geometryStatus: "complete",
        },
        {
          id: "node/26863391",
          tags: { natural: "peak", name: "Kaiserstein", ele: "2061" },
          geometry: { type: "Point", coordinates: [15.807, 47.772] },
          geometryStatus: "complete",
        },
        // Add >256 distinct tag terms so ObjectWriter builds a multi-level objects/tag-index/26/* tree.
        ...Array.from({ length: 300 }, (_, i) => ({
          id: `node/${300000 + i}`,
          tags: {
            tourism: "information",
            name: `Marker ${String(i).padStart(3, "0")}`,
          },
          geometry: {
            type: "Point" as const,
            coordinates: [15.7 + (i % 20) * 0.01, 47.7 + Math.floor(i / 20) * 0.01],
          },
          geometryStatus: "complete" as const,
        })),
      ],
      peaks: [
        {
          id: "node/26863390",
          name: "Klosterwappen",
          coordinates: [15.8045, 47.7671],
          elevation: 2076,
        },
      ],
    });

    const chunkB = await buildV3Chunk({
      name: "Mostviertel & Lilienfeld Alps",
      bounds: [15.3, 47.6, 15.85, 48.12],
      locations: [
        {
          id: "node/26863147",
          name: "Heukuppe",
          aliases: ["Rax"],
          kind: "poi",
          category: "peak",
          coordinates: [15.6895, 47.689],
          tags: { natural: "peak", ele: "2007" },
        },
      ],
      land: [
        {
          type: "Feature",
          properties: {
            id: "way/5002",
            class: 0,
            name: "Rax Plateau",
            tags: { natural: "grassland", name: "Rax Plateau" },
          },
          geometry: rectPoly(15.68, 47.68, 15.71, 47.7),
        },
      ],
      objects: [
        {
          id: "node/26863147",
          tags: { natural: "peak", name: "Heukuppe", ele: "2007" },
          geometry: { type: "Point", coordinates: [15.6895, 47.689] },
          geometryStatus: "complete",
        },
      ],
      peaks: [
        {
          id: "node/26863147",
          name: "Heukuppe",
          coordinates: [15.6895, 47.689],
          elevation: 2007,
        },
      ],
      pagedPeaks: true,
    });

    // Confirm fixtures are genuinely v3 paged (spatial blocks live in index.pages, not root index.blocks).
    expect(chunkA.reader.index.pages.length).toBeGreaterThan(0);
    expect(chunkB.reader.index.pages.length).toBeGreaterThan(0);
    expect(
      chunkA.reader.index.pages.some((p) => p.prefix === "objects/tag-index"),
    ).toBe(true);
    expect(
      chunkB.reader.index.pages.some((p) => p.prefix === "query/peaks-data"),
    ).toBe(true);

    // Exercise both direct `reader.index = cloned` (chat-data-worker) and `seed.index = cloned; seed.fork()` (acquisition-worker).
    for (const useSeedFork of [false, true]) {
      const workerReaders = [
        cloneAsWorkerReader(
          chunkA.reader,
          ["search", "features", "ai-scene", "queries"],
          useSeedFork,
        ),
        cloneAsWorkerReader(
          chunkB.reader,
          ["search", "features", "ai-scene", "queries"],
          useSeedFork,
        ),
      ];
      const runtime = new ChatDataRuntime(workerReaders);
      try {
        // 1. object_search must resolve paged objects/tag-index/26/* blocks without throwing.
        const objRes = await runtime.invoke(
          "object_search",
          { tag: { key: "natural", value: "peak" }, limit: 10 },
          signal(),
        );
        expect(objRes.matched).toBe(3);
        expect(objRes.matches.map((m: any) => m.name).sort()).toEqual([
          "Heukuppe",
          "Kaiserstein",
          "Klosterwappen",
        ]);
        expect(objRes.execution.sourceBytes).toBeGreaterThan(0);

        // 2. search must resolve paged search/terms + postings + records across both chunks.
        const searchRes = await runtime.invoke(
          "search",
          { query: "Klosterwappen", limit: 5 },
          signal(),
        );
        expect(searchRes.matches.length).toBeGreaterThanOrEqual(1);
        expect(searchRes.matches[0].name).toBe("Klosterwappen");
        expect(searchRes.execution.sourceBytes).toBeGreaterThan(0);

        const searchB = await runtime.invoke(
          "search",
          { query: "Heukuppe", limit: 5 },
          signal(),
        );
        expect(searchB.matches[0]?.name).toBe("Heukuppe");

        // 3. workspace_prepare must read paged locations & land across both chunks (non-zero records and bytes).
        const prep = await runtime.invoke(
          "workspace_prepare",
          {
            bounds: [15.65, 47.65, 15.95, 47.82],
            families: ["locations", "land"],
          },
          signal(),
        );
        expect(prep.records).toBe(5);
        expect(prep.readBytes).toBeGreaterThan(0);
        expect(prep.execution.sourceBytes).toBeGreaterThan(0);

        // 4. query_peaks must also read paged query/peaks-data/8/* cleanly through the worker reader.
        const peaks = await runtime.invoke("query_peaks", { limit: 5 }, signal());
        expect(peaks.peak?.name).toBe("Klosterwappen");
        expect(peaks.peaks.map((p: Peak) => p.name)).toEqual([
          "Klosterwappen",
          "Heukuppe",
        ]);
      } finally {
        runtime.clear();
        for (const r of workerReaders) r.dispose();
      }
    }

    chunkA.reader.dispose();
    chunkB.reader.dispose();
  });

  test("federated query_peaks finds true highest peak across 4 mixed unpaged/paged chunks, deduplicates overlaps, and enforces queries purpose gating", async () => {
    const viennaAlps = await buildV3Chunk({
      name: "Vienna Alps, Schneeberg & Neusiedler See",
      bounds: [15.55, 47.6, 16.92, 48.12],
      peaks: [
        {
          id: "node/26863390",
          name: "Klosterwappen",
          coordinates: [15.8045, 47.7671],
          elevation: 2076,
        },
        {
          id: "node/77777",
          name: "Seam Ridge",
          coordinates: [15.65, 47.75],
          elevation: 1500,
        },
        {
          id: "node/99901",
          name: "Unmeasured Hill",
          coordinates: [15.85, 47.78],
          elevation: null,
        },
      ],
    });
    const mostviertel = await buildV3Chunk({
      name: "Mostviertel & Lilienfeld Alps",
      bounds: [15.3, 47.6, 15.72, 48.12],
      pagedPeaks: true,
      peaks: [
        {
          id: "node/26863147",
          name: "Heukuppe",
          coordinates: [15.6895, 47.689],
          elevation: 2007,
        },
        {
          // Duplicate OSM ID in overlap strip
          id: "node/77777",
          name: "Seam Ridge",
          coordinates: [15.65, 47.75],
          elevation: 1500,
        },
        {
          id: "node/99902",
          name: "Unnamed Knoll",
          coordinates: [15.5, 47.72],
          elevation: null,
        },
      ],
    });
    const wachau = await buildV3Chunk({
      name: "Wachau, Krems & St. Pölten",
      bounds: [15.3, 48.03, 16.28, 48.48],
      peaks: [
        {
          id: "node/1918890163",
          name: "Jauerling",
          coordinates: [15.338, 48.3398],
          elevation: 961,
        },
      ],
    });
    const viennaEast = await buildV3Chunk({
      name: "Vienna & Danube East",
      bounds: [16.18, 48.03, 16.98, 48.46],
      peaks: [
        {
          id: "node/296425420",
          name: "Anninger",
          coordinates: [16.2459, 48.0475],
          elevation: 675,
        },
      ],
    });

    const allOpened = [viennaAlps, mostviertel, wachau, viennaEast].map(
      (c) => c.reader,
    );
    const readKeys: string[] = [];
    const trackedReaders = allOpened.map((r) =>
      cloneAsWorkerReader(
        r,
        ["search", "features", "ai-scene", "queries"],
        false,
        (key) => readKeys.push(key),
      ),
    );
    const runtime = new ChatDataRuntime(trackedReaders);

    try {
      // 1. Default fast summary path returns Klosterwappen (2076 m) without reading query/peaks-data/* cells.
      const summary = await runtime.invoke("query_peaks", {}, signal());
      expect(summary.peak).toMatchObject({
        id: "node/26863390",
        name: "Klosterwappen",
        elevation: 2076,
      });
      expect(summary.peaks).toHaveLength(1);
      expect(summary.bounds).toEqual([15.8045, 47.7671, 15.8045, 47.7671]);
      expect(summary.requestedBounds).toBeNull();
      expect(summary.perSource).toHaveLength(4);
      expect(summary.snapshots).toHaveLength(4);
      expect(readKeys.some((k) => k.startsWith("query/peaks-data/"))).toBe(
        false,
      );
      // Returned result reference resolves to a drawable GeoJSON Point feature.
      const resolved = await runtime.resolve(summary.result);
      expect(resolved.collection.features).toHaveLength(1);
      expect(resolved.collection.features[0]?.geometry).toEqual({
        type: "Point",
        coordinates: [15.8045, 47.7671],
      });

      // 2. Ranked multi-peak query reads paged cells, deduplicates overlap Seam Ridge, and sorts descending.
      const ranked = await runtime.invoke(
        "query_peaks",
        { limit: 10 },
        signal(),
      );
      expect(readKeys.some((k) => k.startsWith("query/peaks-data/"))).toBe(
        true,
      );
      expect(ranked.peaks.map((p: Peak) => [p.name, p.elevation])).toEqual([
        ["Klosterwappen", 2076],
        ["Heukuppe", 2007],
        ["Seam Ridge", 1500],
        ["Jauerling", 961],
        ["Anninger", 675],
      ]);
      expect(ranked.known).toBe(5);
      expect(ranked.unknown).toBe(2);
      expect(ranked.matched).toBe(5);
      expect(ranked.truncated).toBe(false);
      expect(ranked.bounds).toEqual([15.338, 47.689, 16.2459, 48.3398]);
      expect(ranked.requestedBounds).toBeNull();

      // 3. Bounds & minElevation filtering narrows cleanly to Mostviertel's Heukuppe and preserves result bounds.
      const bounded = await runtime.invoke(
        "query_peaks",
        { bounds: [15.3, 47.6, 15.72, 47.74], minElevation: 1600, limit: 5 },
        signal(),
      );
      expect(bounded.peak?.name).toBe("Heukuppe");
      expect(bounded.peaks.map((p: Peak) => p.name)).toEqual(["Heukuppe"]);
      expect(bounded.matched).toBe(1);
      expect(bounded.bounds).toEqual([15.6895, 47.689, 15.6895, 47.689]);
      expect(bounded.requestedBounds).toEqual([15.3, 47.6, 15.72, 47.74]);

      // Empty results (both non-overlapping bounds and unmatched filter) preserve bounds: null.
      const outside = await runtime.invoke(
        "query_peaks",
        { bounds: [10.0, 46.0, 10.5, 46.5], limit: 5 },
        signal(),
      );
      expect(outside.peak).toBeNull();
      expect(outside.peaks).toEqual([]);
      expect(outside.bounds).toBeNull();
      expect(outside.requestedBounds).toEqual([10.0, 46.0, 10.5, 46.5]);

      const unmatched = await runtime.invoke(
        "query_peaks",
        { bounds: [15.3, 47.6, 15.72, 47.74], minElevation: 5000, limit: 5 },
        signal(),
      );
      expect(unmatched.peak).toBeNull();
      expect(unmatched.peaks).toEqual([]);
      expect(unmatched.bounds).toBeNull();
      expect(unmatched.requestedBounds).toEqual([15.3, 47.6, 15.72, 47.74]);

      // 4. Purpose gating inside ChatDataRuntime rejects when "queries" is disabled.
      const noQueriesReaders = allOpened.map((r) =>
        cloneAsWorkerReader(r, ["search", "features", "ai-scene"], false),
      );
      const restrictedRuntime = new ChatDataRuntime(noQueriesReaders);
      try {
        await expect(
          restrictedRuntime.invoke("query_peaks", {}, signal()),
        ).rejects.toThrow("Data purpose not enabled: queries");
      } finally {
        restrictedRuntime.clear();
        for (const r of noQueriesReaders) r.dispose();
      }

      // 5. Client tool-gating respects "queries" purpose, "peak-query" capability, and serverSupportedTools.
      const specs = allChatToolSpecs();
      const baseInput = {
        mode: "device" as const,
        readers: allOpened,
        serverIndex: 0,
        hasImages: false,
        hasSheets: false,
        hasAcquisition: false,
        hasRouter: false,
        hasWorkspaceState: false,
        hasRecipes: false,
        hasFields: false,
        hasCharts: false,
        hasLayers: false,
      };
      const enabledState = deriveToolGatingState({
        ...baseInput,
        enabledPurposes: new Set(["search", "features", "queries"]),
      });
      const disabledState = deriveToolGatingState({
        ...baseInput,
        enabledPurposes: new Set(["search", "features"]),
      });
      expect(
        filterChatToolSpecs(specs, enabledState).some(
          ([n]) => n === "query_peaks",
        ),
      ).toBe(true);
      expect(
        filterChatToolSpecs(specs, disabledState).some(
          ([n]) => n === "query_peaks",
        ),
      ).toBe(false);
      expect(gatingCacheKey(enabledState)).not.toBe(
        gatingCacheKey(disabledState),
      );

      const olderServerState = deriveToolGatingState({
        ...baseInput,
        mode: "server",
        enabledPurposes: new Set(["queries"]),
        serverSupportedTools: new Set(["search", "workspace_query"]),
      });
      expect(
        filterChatToolSpecs(specs, olderServerState).some(
          ([n]) => n === "query_peaks",
        ),
      ).toBe(false);

      // 6. Server mode works end-to-end (including paged peaks + operator disable switch).
      const engine = new AtlasEngine(mostviertel.reader, undefined, allOpened);
      const api = createApiHandler(engine);
      const remote = new RemoteOperations(
        "unused",
        mostviertel.reader.index.manifest.snapshot,
        (path, init) => api(new Request("http://host/maps/demo/api" + path, init)),
      );
      const serverClient = new RemoteChatData(remote, () => false);
      try {
        await serverClient.call("__catalog", {}, signal());
        expect(serverClient.supportedTools.has("query_peaks")).toBe(true);

        const serverSummary = await serverClient.call(
          "query_peaks",
          {},
          signal(),
        );
        expect(serverSummary.execution.side).toBe("server");
        expect(serverSummary.peak).toMatchObject({
          id: "node/26863390",
          name: "Klosterwappen",
          elevation: 2076,
        });

        const serverRanked = await serverClient.call(
          "query_peaks",
          { limit: 3 },
          signal(),
        );
        expect(serverRanked.peaks.map((p: Peak) => p.name)).toEqual([
          "Klosterwappen",
          "Heukuppe",
          "Seam Ridge",
        ]);
        const drawn = await serverClient.call(
          "__resolve",
          { result: serverRanked.result },
          signal(),
        );
        expect(drawn.collection.features).toHaveLength(3);

        // Operator disabling "peak" on host blocks query_peaks in server Chat.
        engine.registry.setEnabled("peak", false);
        await expect(
          serverClient.call("query_peaks", {}, signal()),
        ).rejects.toThrow("disabled");
      } finally {
        await serverClient.close();
        engine.destroy();
      }
    } finally {
      runtime.clear();
      for (const r of trackedReaders) r.dispose();
      for (const r of allOpened) r.dispose();
    }
  });

  test("readPagedPeaks rejects malformed non-array query/peaks-data cells fatally even alongside a healthy chunk", async () => {
    const healthy = await buildV3Chunk({
      name: "Healthy Chunk",
      bounds: [16.0, 48.0, 16.5, 48.4],
      peaks: [
        {
          id: "node/1",
          name: "Healthy Peak",
          coordinates: [16.2, 48.2],
          elevation: 800,
        },
      ],
    });
    const [px, py] = project(15.6, 47.7);
    const cx = Math.min(255, Math.floor(px * 256));
    const cy = Math.min(255, Math.floor(py * 256));
    const corruptSummaryPayload = encode({
      schema: "peaks-paged-v1",
      peak: {
        id: "node/2",
        name: "Bad Cell Peak",
        coordinates: [15.6, 47.7],
        elevation: 1900,
      },
      known: 1,
      unknown: 0,
    });
    const corruptBytes = await encodePackage(
      {
        format: "atlas",
        version: 1,
        name: "Corrupt Cell Chunk",
        source: {
          url: "fixture://corrupt-cell",
          sha256: "c".repeat(64),
          attribution: "Synthetic",
        },
        bounds: [15.3, 47.6, 15.8, 48.0],
        minZoom: 0,
        maxZoom: 16,
        features: 0,
        peaks: 1,
        places: [],
        tileLayers: ["land"],
        capabilities: ["vector-rendering", "peak-query"],
        limitations: [],
      },
      [
        {
          key: "tile/land/0/0/0",
          z: 0,
          x: 0,
          y: 0,
          bytes: new Uint8Array([84, 73, 76, 49, 0, 0, 0, 0]),
        },
        { key: "query/peaks", bytes: corruptSummaryPayload },
        // Invalid: spatial cell contains a summary object instead of a Peak[] array.
        { key: `query/peaks-data/8/${cx}/${cy}`, bytes: corruptSummaryPayload },
      ],
      { paged: true },
    );
    const corruptReader = await new AtlasReader(
      new FileSource(new Blob([corruptBytes])),
    ).open();
    const runtime = new ChatDataRuntime([healthy.reader, corruptReader]);
    try {
      await expect(
        runtime.invoke("query_peaks", { limit: 5 }, signal()),
      ).rejects.toThrow("Invalid peak query block");
    } finally {
      runtime.clear();
      healthy.reader.dispose();
      corruptReader.dispose();
    }
  });
});
