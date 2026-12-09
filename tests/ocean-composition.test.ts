import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initSync, mesh_tile } from "../packages/renderer/pkg/atlas_renderer";
import {
  project,
  type Manifest,
  type MapLayer,
} from "../packages/format/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import {
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  encodeTil3,
  encodeTpk1,
} from "../packages/format/src/tiles";
import { zstdCompress } from "../packages/format/src/zstd";
import { ensureSpatialWasm } from "../packages/spatial/src/wasm";
import {
  contains,
  CoveredTiles,
  hasOceanFill,
  isOceanBasemap,
  planComposition,
  type CompositionSource,
} from "../packages/renderer/src/composition-plan";
import {
  CompositionMap,
  type CompositionStats,
} from "../packages/renderer/src/composition";
import {
  OCEAN_SOLID_LEAVES_KEY,
  OceanSolidLeafIndex,
  decodeOceanSolidLeaves,
  encodeOceanSolidLeaves,
} from "../packages/renderer/src/ocean-leaves";
import {
  TilePresentation,
  type RenderTile,
  type TileView,
} from "../packages/renderer/src/tile-presentation";
import {
  TileScheduler,
  type TileRequest,
} from "../packages/renderer/src/tile-scheduler";
import { InlineTileMesher } from "../packages/renderer/src/mesher";
import { defaultSourcePriority } from "../apps/web/src/client-composer";

const ROOT = resolve(import.meta.dir, "..");
const WASM_PATH = resolve(ROOT, "packages/renderer/pkg/atlas_renderer_bg.wasm");

beforeAll(async () => {
  initSync({ module: readFileSync(WASM_PATH) });
  await ensureSpatialWasm();
});

const baseManifest: Manifest = {
  format: "atlas",
  version: 1,
  name: "Base",
  source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
  bounds: [-180, -85, 180, 85],
  minZoom: 0,
  maxZoom: 16,
  features: 1,
  peaks: 0,
  places: [],
  capabilities: ["vector-rendering"],
  limitations: [],
  tileLayers: ["land", "water", "buildings", "roads"],
  snapshot: "a".repeat(64),
};

function makeSource(
  id: string,
  overrides: Partial<Manifest> = {},
  sourceOverrides: Partial<CompositionSource> = {},
): CompositionSource {
  const manifest: Manifest = {
    ...baseManifest,
    name: id,
    ...overrides,
    source: {
      ...baseManifest.source,
      ...(overrides.source ?? {}),
    },
  };
  return {
    id,
    manifest,
    enabled: true,
    layers: [...(manifest.tileLayers ?? ["water"])],
    labels: manifest.capabilities.includes("map-labels"),
    ...sourceOverrides,
  };
}

function makeOceanTil3(): Uint8Array {
  return encodeTil3([
    {
      layerClass: TIL3_LAYER_CLASS.WATER,
      subclass: TIL3_SUBCLASS.water.OCEAN,
      geometry: 3,
      parts: [
        [
          [0, 0],
          [65535, 0],
          [65535, 65535],
          [0, 65535],
          [0, 0],
        ],
      ],
    },
  ]);
}

function makeCoastalOceanTil3(): Uint8Array {
  return encodeTil3([
    {
      layerClass: TIL3_LAYER_CLASS.WATER,
      subclass: TIL3_SUBCLASS.water.OCEAN,
      geometry: 3,
      parts: [
        [
          [0, 0],
          [32768, 0],
          [32768, 65535],
          [0, 65535],
          [0, 0],
        ],
      ],
    },
  ]);
}

function makeInlandWaterTil3(): Uint8Array {
  return encodeTil3([
    {
      layerClass: TIL3_LAYER_CLASS.WATER,
      subclass: TIL3_SUBCLASS.water.RIVERBANK,
      geometry: 3,
      parts: [
        [
          [20000, 10000],
          [50000, 10000],
          [50000, 40000],
          [20000, 40000],
          [20000, 10000],
        ],
      ],
    },
  ]);
}

async function pumpScheduler(
  scheduler: TileScheduler,
  request: TileRequest,
  maxTicks = 40,
) {
  let state = scheduler.update(request);
  for (let i = 0; i < maxTicks && (state.loading > 0 || state.missing > 0); i++) {
    await Bun.sleep(2);
    state = scheduler.update(request);
  }
  return state;
}

describe("OSL1 solid-ocean leaves codec & lookup index", () => {
  test("encode/decode round-trip, byteOffset slices, and malformed input rejection", () => {
    const leaves = [
      { z: 4, x: 7, y: 5 },
      { z: 6, x: 32, y: 21 },
      { z: 12, x: 2048, y: 1365 },
    ];
    const encoded = encodeOceanSolidLeaves(leaves);
    expect(encoded.byteLength).toBe(8 + leaves.length * 9);
    expect(String.fromCharCode(...encoded.subarray(0, 4))).toBe("OSL1");
    expect(decodeOceanSolidLeaves(encoded)).toEqual(leaves);

    // Slice with non-zero byteOffset must decode identically.
    const padded = new Uint8Array(encoded.byteLength + 7);
    padded.set(encoded, 5);
    const sliced = padded.subarray(5, 5 + encoded.byteLength);
    expect(decodeOceanSolidLeaves(sliced)).toEqual(leaves);

    // Empty table round-trips cleanly.
    const empty = encodeOceanSolidLeaves([]);
    expect(empty.byteLength).toBe(8);
    expect(decodeOceanSolidLeaves(empty)).toEqual([]);

    // Reject bad magic, truncated buffer, trailing bytes, and out-of-range coords.
    const badMagic = new Uint8Array(encoded);
    badMagic[3] = 0x32;
    expect(() => decodeOceanSolidLeaves(badMagic)).toThrow(/magic/i);
    expect(() => decodeOceanSolidLeaves(encoded.subarray(0, 7))).toThrow(
      /truncated/i,
    );
    expect(() =>
      decodeOceanSolidLeaves(new Uint8Array([...encoded, 0])),
    ).toThrow(/length/i);
    expect(() => encodeOceanSolidLeaves([{ z: 4, x: 16, y: 0 }])).toThrow(
      /out of range/i,
    );
  });

  test("OceanSolidLeafIndex resolves deduplicated ancestors for viewport ranges", () => {
    const index = new OceanSolidLeafIndex([
      { z: 6, x: 32, y: 21 },
      { z: 6, x: 32, y: 21 }, // duplicate ignored
      { z: 8, x: 132, y: 84 },
    ]);
    expect(index.size).toBe(2);
    expect(index.minZoom).toBe(6);
    expect(index.maxZoom).toBe(8);
    expect(index.has(6, 32, 21)).toBe(true);
    expect(index.has(6, 33, 21)).toBe(false);

    // At z14, (6, 32, 21) covers x in [8192..8447], y in [5376..5631];
    // (8, 132, 84) covers x in [8448..8511], y in [5376..5439].
    const hits = index.ancestorsForRange(14, 8192, 8500, 5376, 5400);
    expect(hits).toEqual([
      { z: 6, x: 32, y: 21 },
      { z: 8, x: 132, y: 84 },
    ]);

    // At z6 itself, (6, 32, 21) is NOT returned as a strictly coarser ancestor.
    expect(index.ancestorsForRange(6, 32, 33, 21, 21)).toEqual([]);
    expect(index.findAncestor(14, 8200, 5400)).toEqual({ z: 6, x: 32, y: 21 });
    expect(index.findAncestor(14, 9000, 5400)).toBeUndefined();
  });
});

describe("planComposition additive ocean channel", () => {
  test("Global Ocean shines underneath ocean-less z5 shard while Compact World Overview yields at z14", () => {
    // z5/15/11 covers roughly [-11.25, 40.98, 0, 48.92] (Atlantic France / Bay of Biscay).
    const z5Shard = makeSource("z5/15/11", {
      bounds: [-11.25, 40.98, 0, 48.92],
      minZoom: 5,
      maxZoom: 16,
      tileLayers: ["land", "water", "buildings", "roads"],
      capabilities: ["vector-rendering", "map-labels"],
    });
    const globalOcean = makeSource("global-ocean", {
      bounds: [-180, -85, 180, 85],
      minZoom: 0,
      maxZoom: 14,
      tileLayers: ["water"],
      capabilities: ["vector-rendering", "ocean-basemap"],
    });
    const worldOverview = makeSource("world-overview", {
      bounds: [-180, -85, 180, 85],
      minZoom: 0,
      maxZoom: 6,
      tileLayers: ["land", "water"],
      capabilities: ["vector-rendering", "map-labels", "boundary-rendering"],
      source: {
        url: "https://example.test/planet.osm.pbf",
        sha256: "b".repeat(64),
        attribution: "OSM",
        inputs: [
          {
            url: `atlas:clipped-ocean:${"c".repeat(64)}`,
            sha256: "c".repeat(64),
            bytes: 1234,
          },
        ],
      },
    });

    expect(isOceanBasemap(globalOcean.manifest)).toBe(true);
    expect(hasOceanFill(z5Shard.manifest)).toBe(false);
    expect(hasOceanFill(globalOcean.manifest)).toBe(true);
    expect(hasOceanFill(worldOverview.manifest)).toBe(true);

    // Even when worldOverview is listed FIRST, at z14 it is deferred (maxZoom <= 6).
    const plan = planComposition([worldOverview, z5Shard, globalOcean], 14);

    // Global Ocean never participates in the "water" channel.
    expect(
      plan.some((p) => p.source === "global-ocean" && p.channel === "water"),
    ).toBe(false);

    // z5/15/11 owns land, water, buildings inside its bbox.
    const insidePoint = project(-4.5, 45.0);
    const outsidePoint = project(-30.0, 35.0);
    for (const ch of ["land", "water", "buildings"] as const) {
      const part = plan.find((p) => p.source === "z5/15/11" && p.channel === ch)!;
      expect(part).toBeDefined();
      expect(contains(part.coverage, insidePoint)).toBe(true);
    }

    // Global Ocean owns "ocean" EVERYWHERE at z14 — including underneath z5/15/11!
    const oceanPart = plan.find(
      (p) => p.source === "global-ocean" && p.channel === "ocean",
    )!;
    expect(oceanPart).toBeDefined();
    expect(contains(oceanPart.coverage, insidePoint)).toBe(true);
    expect(contains(oceanPart.coverage, outsidePoint)).toBe(true);

    // World Overview yields to z5/15/11 inside the shard bbox at z14.
    const overviewWater = plan.find(
      (p) => p.source === "world-overview" && p.channel === "water",
    )!;
    expect(contains(overviewWater.coverage, insidePoint)).toBe(false);
    expect(contains(overviewWater.coverage, outsidePoint)).toBe(true);

    // At z4 (within overview maxZoom), an overview listed above Global Ocean
    // claims "ocean" so ocean is not double-drawn.
    const lowPlan = planComposition([worldOverview, z5Shard, globalOcean], 4);
    expect(
      lowPlan.some((p) => p.source === "global-ocean" && p.channel === "ocean"),
    ).toBe(false);
  });

  test("shards with ocean-fill capability or atlas:clipped-ocean: provenance clip ocean inside their bbox", () => {
    const oceanFillShard = makeSource("shard-ocean-fill", {
      bounds: [-10, 40, 0, 50],
      minZoom: 5,
      maxZoom: 16,
      tileLayers: ["land", "water", "buildings"],
      capabilities: ["vector-rendering", "ocean-fill"],
    });
    const legacyClippedShard = makeSource("shard-legacy-ocean", {
      bounds: [10, 40, 20, 50],
      minZoom: 5,
      maxZoom: 16,
      tileLayers: ["land", "water", "buildings"],
      capabilities: ["vector-rendering"],
      source: {
        url: "fixture",
        sha256: "d".repeat(64),
        attribution: "Test",
        inputs: [
          {
            url: `atlas:clipped-ocean:${"e".repeat(64)}`,
            sha256: "e".repeat(64),
            bytes: 4096,
          },
        ],
      },
    });
    const globalOcean = makeSource("global-ocean", {
      bounds: [-180, -85, 180, 85],
      minZoom: 0,
      maxZoom: 14,
      tileLayers: ["water"],
      capabilities: ["vector-rendering", "ocean-basemap"],
    });

    const plan = planComposition(
      [oceanFillShard, legacyClippedShard, globalOcean],
      14,
    );
    const oceanPart = plan.find(
      (p) => p.source === "global-ocean" && p.channel === "ocean",
    )!;
    expect(oceanPart).toBeDefined();
    expect(contains(oceanPart.coverage, project(-5, 45))).toBe(false);
    expect(contains(oceanPart.coverage, project(15, 45))).toBe(false);
    expect(contains(oceanPart.coverage, project(5, 45))).toBe(true);

    // If a higher shard with ocean-fill turns OFF its water layer, it must NOT clip ocean.
    oceanFillShard.layers = ["land", "buildings"];
    const waterOffPlan = planComposition([oceanFillShard, globalOcean], 14);
    const oceanAfterOff = waterOffPlan.find(
      (p) => p.source === "global-ocean" && p.channel === "ocean",
    )!;
    expect(contains(oceanAfterOff.coverage, project(-5, 45))).toBe(true);
  });

  test("disabling water on Global Ocean disables its ocean part", () => {
    const globalOcean = makeSource(
      "global-ocean",
      {
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        tileLayers: ["water"],
        capabilities: ["vector-rendering", "ocean-basemap"],
      },
      { layers: [] },
    );
    const plan = planComposition([globalOcean], 14);
    expect(plan).toHaveLength(0);
  });

  test("higher-priority regional ocean-basemap clips lower-priority global ocean-basemap on ocean channel", () => {
    const europeOcean = makeSource("europe-ocean", {
      bounds: [-12, 34, 46, 72],
      minZoom: 0,
      maxZoom: 14,
      tileLayers: ["water"],
      capabilities: ["vector-rendering", "ocean-basemap"],
    });
    const globalOcean = makeSource("global-ocean", {
      bounds: [-180, -85, 180, 85],
      minZoom: 0,
      maxZoom: 14,
      tileLayers: ["water"],
      capabilities: ["vector-rendering", "ocean-basemap"],
    });
    const plan = planComposition([europeOcean, globalOcean], 14);
    const euPart = plan.find(
      (p) => p.source === "europe-ocean" && p.channel === "ocean",
    )!;
    const globalPart = plan.find(
      (p) => p.source === "global-ocean" && p.channel === "ocean",
    )!;
    expect(contains(euPart.coverage, project(4, 52))).toBe(true);
    expect(contains(globalPart.coverage, project(4, 52))).toBe(false);
    expect(contains(globalPart.coverage, project(-60, 30))).toBe(true);
  });
});

describe("TilePresentation & TileScheduler adaptive OSL1 solid-ocean leaves", () => {
  test("TilePresentation renders z6 solid-ocean leaf alongside z14 coastal tiles and transitions z13 -> z14 cleanly", () => {
    const p = new TilePresentation();
    const leaf6: RenderTile = {
      key: "tile/water/6/32/21",
      z: 6,
      x: 32,
      y: 21,
    };
    const coast13: RenderTile = {
      key: "tile/water/13/4224/2688",
      z: 13,
      x: 4224,
      y: 2688,
    };
    const coast14a: RenderTile = {
      key: "tile/water/14/8448/5376",
      z: 14,
      x: 8448,
      y: 5376,
    };
    const coast14b: RenderTile = {
      key: "tile/water/14/8449/5376",
      z: 14,
      x: 8449,
      y: 5376,
    };
    // Bounds spanning eastern edge of (6, 32, 21) [x = 32/64..33/64 = 8192/16384..8448/16384]
    // and coastal tiles 8448, 8449 at z14.
    const bounds: [number, number, number, number] = [
      8446 / 16384,
      5376 / 16384,
      8450 / 16384,
      5378 / 16384,
    ];
    const makeView = (
      zoom: number,
      blocks: RenderTile[],
      complete = true,
    ): TileView => ({
      zoom,
      bounds,
      layers: ["water"],
      blocks,
      complete,
    });

    // Initial progressive load at z14: leaf6 loads first, then coast14a while coast14b is still pending.
    // leaf6 (z=6 < 14) is part of target and MUST NOT falsely trigger stale-zoom lock!
    const resident = new Set<string>([leaf6.key]);
    expect(
      p.select(makeView(14, [leaf6, coast14a, coast14b]), resident).map((t) => t.key),
    ).toEqual([leaf6.key]);

    resident.add(coast14a.key);
    expect(
      p.select(makeView(14, [leaf6, coast14a, coast14b]), resident).map((t) => t.key),
    ).toEqual([leaf6.key, coast14a.key]);

    resident.add(coast14b.key);
    expect(
      p.select(makeView(14, [leaf6, coast14a, coast14b]), resident).map((t) => t.key),
    ).toEqual([leaf6.key, coast14a.key, coast14b.key]);

    // Now test clean z13 -> z14 transition with shared z6 solid leaf.
    const p2 = new TilePresentation();
    const res2 = new Set<string>([leaf6.key, coast13.key]);
    expect(
      p2.select(makeView(13, [leaf6, coast13]), res2).map((t) => t.key),
    ).toEqual([leaf6.key, coast13.key]);

    // Zooming to z14 while directory is incomplete holds [leaf6, coast13].
    expect(
      p2.select(makeView(14, [leaf6], false), res2).map((t) => t.key),
    ).toEqual([leaf6.key, coast13.key]);

    // Partial z14 upload (coast14a ready, coast14b still loading) still holds [leaf6, coast13]
    // so coast13 and coast14a are never double-drawn together.
    res2.add(coast14a.key);
    expect(
      p2.select(makeView(14, [leaf6, coast14a, coast14b]), res2).map((t) => t.key),
    ).toEqual([leaf6.key, coast13.key]);

    // Once all z14 coastal tiles are resident, swaps atomically to [leaf6, coast14a, coast14b].
    res2.add(coast14b.key);
    expect(
      p2.select(makeView(14, [leaf6, coast14a, coast14b]), res2).map((t) => t.key),
    ).toEqual([leaf6.key, coast14a.key, coast14b.key]);
  });

  test("TileScheduler resolves OSL1 z6 solid leaf + z14 TPK1 coastal tile together and transitions z13 -> z14", async () => {
    // Solid leaf at z6: (6, 32, 21) -> covers z13 x=4096..4223, z14 x=8192..8447, y=5376..5631.
    // Coastal tile immediately east of it: z13 (13, 4224, 2688), z14 (14, 8448, 5376) in TPK1 pack (2112, 1344).
    const leafTil3 = makeOceanTil3();
    const coast13Til3 = makeCoastalOceanTil3();
    const coast14PackRaw = encodeTpk1(
      [{ dx: 0, dy: 0, bytes: makeCoastalOceanTil3() }],
      4,
    );
    const osl1 = encodeOceanSolidLeaves([{ z: 6, x: 32, y: 21 }]);

    const inputs: InputBlock[] = [
      {
        key: OCEAN_SOLID_LEAVES_KEY,
        bytes: osl1,
        features: 1,
      },
      {
        key: "tile/water/6/32/21",
        bytes: zstdCompress(leafTil3, 6),
        codec: "zstd",
        rawLength: leafTil3.byteLength,
        features: 1,
      },
      {
        key: "tile/water/13/4224/2688",
        bytes: zstdCompress(coast13Til3, 6),
        codec: "zstd",
        rawLength: coast13Til3.byteLength,
        features: 1,
      },
      {
        key: "tile/water/14/p/2112/1344",
        bytes: zstdCompress(coast14PackRaw, 6),
        codec: "zstd",
        rawLength: coast14PackRaw.byteLength,
        features: 1,
      },
    ];

    const pkg = await encodePackage(
      {
        ...baseManifest,
        name: "Global Ocean & Coastlines (z0–14)",
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        tileLayers: ["water"],
        tilePack: { minZoom: 14, packSize: 4 },
        capabilities: ["vector-rendering", "ocean-basemap"],
      },
      inputs,
    );

    const tileReads: string[] = [];
    const reader = await new AtlasReader(
      new FileSource(new Blob([pkg])),
      (e) => {
        if (!e.cached && (e.key.startsWith("tile/") || e.key === OCEAN_SOLID_LEAVES_KEY)) {
          tileReads.push(e.key);
        }
      },
    ).open();

    const mesher = new InlineTileMesher(mesh_tile);
    const uploaded = new Map<string, { z: number; x: number; y: number }>();
    let shown: string[] = [];
    const errors: string[] = [];

    const scheduler = new TileScheduler(
      reader,
      {
        prepare: (_b, raw, signal) => mesher.mesh(raw, signal),
        upload: (b, packed) => {
          uploaded.set(b.key, { z: b.z!, x: b.x!, y: b.y! });
          return packed.byteLength;
        },
        remove: (k) => uploaded.delete(k),
        show: (keys) => {
          shown = keys;
        },
      },
      () => {},
      (e) => errors.push(e),
    );

    try {
      // Load z13 straddling solid leaf (6, 32, 21) and coastal tile (13, 4224, 2688).
      const req13: TileRequest = {
        range: [13, 4223, 4224, 2688, 2688],
        layers: ["water"],
        bounds: [4223 / 8192, 2688 / 8192, 4225 / 8192, 2689 / 8192],
      };
      const state13 = await pumpScheduler(scheduler, req13);
      expect(errors).toEqual([]);
      expect(state13.loading).toBe(0);
      expect(state13.missing).toBe(0);
      expect(state13.tiles).toBe(2);
      expect([...shown].sort()).toEqual([
        "tile/water/13/4224/2688",
        "tile/water/6/32/21",
      ]);

      // Zoom cleanly from z13 to z14 straddling the same z6 solid leaf + z14 TPK1 coastal tile.
      const req14: TileRequest = {
        range: [14, 8447, 8448, 5376, 5376],
        layers: ["water"],
        bounds: [8447 / 16384, 5376 / 16384, 8449 / 16384, 5377 / 16384],
      };
      const state14 = await pumpScheduler(scheduler, req14);
      expect(errors).toEqual([]);
      expect(state14.loading).toBe(0);
      expect(state14.missing).toBe(0);
      expect(state14.tiles).toBe(2);
      expect([...shown].sort()).toEqual([
        "tile/water/14/8448/5376",
        "tile/water/6/32/21",
      ]);

      // OSL1 block and z6 solid leaf were each fetched exactly once across z13 -> z14!
      expect(tileReads.filter((k) => k === OCEAN_SOLID_LEAVES_KEY)).toHaveLength(1);
      expect(tileReads.filter((k) => k === "tile/water/6/32/21")).toHaveLength(1);
    } finally {
      scheduler.destroy();
      mesher.destroy();
      reader.dispose();
    }
  });

  test("TileScheduler handles ocean archives without OSL1, skips shadowed solid leaves via CoveredTiles, and recovers on retry()", async () => {
    // 1. Archive WITHOUT "ocean/solid-leaves" loads z14 tiles cleanly without errors.
    const coastTil3 = makeCoastalOceanTil3();
    const noOslPkg = await encodePackage(
      {
        ...baseManifest,
        name: "Ocean without OSL1",
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        tileLayers: ["water"],
        capabilities: ["vector-rendering", "ocean-basemap"],
      },
      [
        {
          key: "tile/water/14/8448/5376",
          bytes: zstdCompress(coastTil3, 6),
          codec: "zstd",
          rawLength: coastTil3.byteLength,
          features: 1,
        },
      ],
    );
    const noOslReader = await new AtlasReader(
      new FileSource(new Blob([noOslPkg])),
    ).open();
    let shownNoOsl: string[] = [];
    const errorsNoOsl: string[] = [];
    const schedNoOsl = new TileScheduler(
      noOslReader,
      {
        upload: (_b, raw) => raw.byteLength,
        remove: () => {},
        show: (keys) => {
          shownNoOsl = keys;
        },
      },
      () => {},
      (e) => errorsNoOsl.push(e),
    );
    try {
      const state = await pumpScheduler(schedNoOsl, {
        range: [14, 8447, 8448, 5376, 5376],
        layers: ["water"],
        bounds: [8447 / 16384, 5376 / 16384, 8449 / 16384, 5377 / 16384],
      });
      expect(errorsNoOsl).toEqual([]);
      expect(state.loading).toBe(0);
      expect(state.missing).toBe(0);
      expect(shownNoOsl).toEqual(["tile/water/14/8448/5376"]);
    } finally {
      schedNoOsl.destroy();
      noOslReader.dispose();
    }

    // 2. CoveredTiles skips a z6 solid leaf completely shadowed by an ocean-fill shard.
    const leafTil3 = makeOceanTil3();
    const oslPkg = await encodePackage(
      {
        ...baseManifest,
        name: "Global Ocean OSL1",
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        tileLayers: ["water"],
        capabilities: ["vector-rendering", "ocean-basemap"],
      },
      [
        {
          key: OCEAN_SOLID_LEAVES_KEY,
          bytes: encodeOceanSolidLeaves([{ z: 6, x: 32, y: 21 }]),
          features: 1,
        },
        {
          key: "tile/water/6/32/21",
          bytes: zstdCompress(leafTil3, 6),
          codec: "zstd",
          rawLength: leafTil3.byteLength,
          features: 1,
        },
      ],
    );
    const shadowedReads: string[] = [];
    const oslReader = await new AtlasReader(
      new FileSource(new Blob([oslPkg])),
      (e) => {
        if (!e.cached && e.key.startsWith("tile/")) shadowedReads.push(e.key);
      },
    ).open();
    // z6/32/21 spans lon [0, 5.625], lat [48.922, 52.483]. Cover it completely with an ocean-fill shard.
    const oceanFillShard = makeSource("ocean-fill-cover", {
      bounds: [-1, 48, 7, 54],
      minZoom: 5,
      maxZoom: 16,
      tileLayers: ["water"],
      capabilities: ["vector-rendering", "ocean-fill"],
    });
    const globalOceanSrc = makeSource("global-ocean", oslReader.index.manifest);
    const plan = planComposition([oceanFillShard, globalOceanSrc], 14);
    const oceanCoverage = plan.find(
      (p) => p.source === "global-ocean" && p.channel === "ocean",
    )!.coverage;
    const covered = new CoveredTiles(oslReader);
    covered.parts.set("ocean", oceanCoverage);

    let shownShadowed: string[] = [];
    const schedShadowed = new TileScheduler(
      covered,
      {
        upload: (_b, raw) => raw.byteLength,
        remove: () => {},
        show: (keys) => {
          shownShadowed = keys;
        },
      },
      () => {},
      (e) => {
        throw new Error(e);
      },
    );
    try {
      const state = await pumpScheduler(schedShadowed, {
        range: [14, 8200, 8202, 5400, 5402],
        layers: ["water"],
        bounds: [8200 / 16384, 5400 / 16384, 8203 / 16384, 5403 / 16384],
      });
      expect(state.loading).toBe(0);
      expect(state.missing).toBe(0);
      expect(shownShadowed).toEqual([]);
      expect(shadowedReads).toEqual([]);
    } finally {
      schedShadowed.destroy();
      oslReader.dispose();
    }

    // 3. Transient failure loading OSL1 recovers cleanly after retry().
    let failOslOnce = true;
    const leafBlock = {
      key: "tile/water/6/32/21",
      z: 6,
      x: 32,
      y: 21,
      offset: 0,
      length: leafTil3.byteLength,
      hash: "f".repeat(64),
      features: 1,
    };
    const flakyReader = {
      hasBlock: (key: string) => key === OCEAN_SOLID_LEAVES_KEY,
      tilesCached: (z: number) => ({
        complete: true,
        blocks: z === 6 ? [leafBlock] : [],
      }),
      tiles: async (z: number) => (z === 6 ? [leafBlock] : []),
      block: async (key: string) => {
        if (key === OCEAN_SOLID_LEAVES_KEY) {
          if (failOslOnce) {
            failOslOnce = false;
            throw new Error("offline");
          }
          return encodeOceanSolidLeaves([{ z: 6, x: 32, y: 21 }]);
        }
        return leafTil3;
      },
    };
    let shownRetry: string[] = [];
    const retryErrors: string[] = [];
    const schedRetry = new TileScheduler(
      flakyReader,
      {
        upload: (_b, raw) => raw.byteLength,
        remove: () => {},
        show: (keys) => {
          shownRetry = keys;
        },
      },
      () => {},
      (e) => retryErrors.push(e),
    );
    try {
      const req: TileRequest = {
        range: [14, 8200, 8201, 5400, 5401],
        layers: ["water"],
        bounds: [8200 / 16384, 5400 / 16384, 8202 / 16384, 5402 / 16384],
      };
      const first = await pumpScheduler(schedRetry, req);
      expect(first.loading).toBe(0);
      expect(retryErrors).toHaveLength(1);
      expect(shownRetry).toEqual([]);

      schedRetry.retry();
      const second = await pumpScheduler(schedRetry, req);
      expect(second.loading).toBe(0);
      expect(second.missing).toBe(0);
      expect(shownRetry).toEqual(["tile/water/6/32/21"]);
    } finally {
      schedRetry.destroy();
    }
  });
});

describe("CompositionMap ocean draw order, clip binding, global gate, and startup priority", () => {
  test("visibleIds draws ocean-basemap tiles (including OSL1 leaf) BEFORE non-ocean z5 shard tiles, honors global Water toggle, and fits detailed shards", async () => {
    // Location straddling z6/32/21 (lon [0°, 5.625°]) and z14/8448/5376 (lon >= 5.625°):
    //   - West side (lon < 5.625°) is outside the z5 shard: covered by z6/32/21 in both
    //     Natural Earth World Overview (z0-6) and Global Ocean (OSL1 solid leaf).
    //   - East side (lon >= 5.625°) is inside the z5 shard: z14/8448/5376 coastal ocean
    //     + z5 shard inland water!
    const shardBounds: [number, number, number, number] = [
      5.625, 48.92, 11.25, 55.78,
    ];

    const leafTil3 = makeOceanTil3();
    const coast14Til3 = makeCoastalOceanTil3();
    const osl1 = encodeOceanSolidLeaves([{ z: 6, x: 32, y: 21 }]);

    const overviewPkg = await encodePackage(
      {
        ...baseManifest,
        name: "Compact World Overview (z0–6)",
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 6,
        tileLayers: ["land", "water"],
        capabilities: ["vector-rendering"],
      },
      [
        {
          key: "tile/water/6/32/21",
          bytes: zstdCompress(leafTil3, 6),
          codec: "zstd",
          rawLength: leafTil3.byteLength,
          features: 1,
        },
      ],
    );

    const oceanPkg = await encodePackage(
      {
        ...baseManifest,
        name: "Global Ocean & Coastlines (z0–14)",
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        tileLayers: ["water"],
        capabilities: ["vector-rendering", "ocean-basemap"],
      },
      [
        { key: OCEAN_SOLID_LEAVES_KEY, bytes: osl1, features: 1 },
        {
          key: "tile/water/6/32/21",
          bytes: zstdCompress(leafTil3, 6),
          codec: "zstd",
          rawLength: leafTil3.byteLength,
          features: 1,
        },
        {
          key: "tile/water/14/8448/5376",
          bytes: zstdCompress(coast14Til3, 6),
          codec: "zstd",
          rawLength: coast14Til3.byteLength,
          features: 1,
        },
      ],
    );

    const inlandTil3 = makeInlandWaterTil3();
    const shardPkg = await encodePackage(
      {
        ...baseManifest,
        name: "z5/16/10",
        bounds: shardBounds,
        minZoom: 5,
        maxZoom: 16,
        tileLayers: ["land", "water", "buildings", "roads"],
        capabilities: ["vector-rendering"],
      },
      [
        {
          key: "tile/water/14/8448/5376",
          bytes: zstdCompress(inlandTil3, 6),
          codec: "zstd",
          rawLength: inlandTil3.byteLength,
          features: 1,
        },
      ],
    );

    const overviewReader = await new AtlasReader(
      new FileSource(new Blob([overviewPkg])),
    ).open();
    const oceanReader = await new AtlasReader(
      new FileSource(new Blob([oceanPkg])),
    ).open();
    const shardReader = await new AtlasReader(
      new FileSource(new Blob([shardPkg])),
    ).open();

    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origResizeObserver = globalThis.ResizeObserver;
    const origWorker = globalThis.Worker;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;

    const fakeCtx = () => ({
      setTransform() {},
      clearRect() {},
      save() {},
      restore() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      clip() {},
      stroke() {},
      fill() {},
      setLineDash() {},
      drawImage() {},
      strokeText() {},
      fillText() {},
      measureText: () => ({ width: 20 }),
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
    });
    const makeCanvas = () =>
      ({
        className: "",
        clientWidth: 800,
        clientHeight: 600,
        width: 800,
        height: 600,
        style: {},
        classList: { add() {}, remove() {} },
        setAttribute() {},
        after() {},
        before() {},
        remove() {},
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          width: 800,
          height: 600,
        }),
        getContext: () => fakeCtx(),
      }) as unknown as HTMLCanvasElement;

    (globalThis as any).document = { createElement: () => makeCanvas() };
    (globalThis as any).window = { devicePixelRatio: 1 };
    (globalThis as any).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    (globalThis as any).Worker = undefined;
    (globalThis as any).requestAnimationFrame = () => 1;
    (globalThis as any).cancelAnimationFrame = () => {};

    const gpuTiles = new Map<
      number,
      { z: number; x: number; y: number; bytes: number; clip?: number }
    >();
    let visibleIds: number[] = [];
    const clips = new Set<number>();
    const errors: string[] = [];

    let map: CompositionMap | undefined;
    try {
      map = new CompositionMap(
        makeCanvas(),
        () => {},
        (id, e) => errors.push(`${id}: ${e}`),
      );
      map.renderer = {
        set_style() {},
        clear_clips() {
          clips.clear();
        },
        set_clip(id: number) {
          clips.add(id);
        },
        upload_tile(
          id: number,
          z: number,
          x: number,
          y: number,
          packed: Uint8Array,
        ) {
          gpuTiles.set(id, { z, x, y, bytes: packed.byteLength });
        },
        tile_bytes_id(id: number) {
          return gpuTiles.get(id)?.bytes ?? 0;
        },
        remove_tile_id(id: number) {
          gpuTiles.delete(id);
        },
        set_tile_clip_id(id: number, clipId: number) {
          const entry = gpuTiles.get(id);
          if (entry) entry.clip = clipId;
        },
        set_visible_ids(ids: Uint32Array) {
          visibleIds = Array.from(ids);
        },
        render() {
          return visibleIds.length * 2;
        },
        clear() {
          gpuTiles.clear();
        },
        free() {},
      } as any;

      // Put z5 shard FIRST, Natural Earth overview SECOND, and globalOcean LAST to prove
      // draw ordering enforces overview < ocean < detailed independent of insertion order!
      map.setSources([
        {
          id: "z5-shard",
          manifest: shardReader.index.manifest,
          reader: shardReader,
          enabled: true,
          layers: ["land", "water", "buildings", "roads"],
          labels: false,
          color: "#cc603d",
        },
        {
          id: "world-overview",
          manifest: overviewReader.index.manifest,
          reader: overviewReader,
          enabled: true,
          layers: ["land", "water"],
          labels: false,
          color: "#76569b",
        },
        {
          id: "global-ocean",
          manifest: oceanReader.index.manifest,
          reader: oceanReader,
          enabled: true,
          layers: ["water"],
          labels: false,
          color: "#327e94",
        },
      ]);

      // fit() with no explicit ids frames the detailed z5 shard (not the whole globe).
      map.fit();
      expect(map.zoom).toBeGreaterThan(4);
      // Explicit fit(["global-ocean"]) still frames the full global ocean bounds.
      map.fit(["global-ocean"]);
      expect(map.zoom).toBeLessThan(3);

      // Center right on the boundary of z6/32/21 and z14/8448/5376 at zoom 14.
      map.center = [8448 / 16384, 5376.5 / 16384];
      map.zoom = 14.2;

      let last: CompositionStats | undefined;
      for (let tick = 0; tick < 40; tick++) {
        last = (map as any).renderFrame();
        if (last && last.loading === 0 && last.missing === 0 && last.tiles >= 4) {
          break;
        }
        await Bun.sleep(2);
      }

      expect(errors).toEqual([]);
      expect(last).toBeDefined();
      expect(last!.loading).toBe(0);
      expect(last!.missing).toBe(0);
      expect(last!.fallbackTiles).toBe(0);
      // 1 overview z6 tile + 2 ocean tiles (z6/32/21 + z14/8448/5376) + 1 z5 shard water tile
      expect(visibleIds).toHaveLength(4);

      const tileIdsMap = (map as any).tileIds as Map<string, number>;
      const sessions = (map as any).sessions as Map<string, { prefix: string }>;
      const overviewPrefix = sessions.get("world-overview")!.prefix;
      const oceanPrefix = sessions.get("global-ocean")!.prefix;
      const shardPrefix = sessions.get("z5-shard")!.prefix;

      const overviewTileId = tileIdsMap.get(
        `${overviewPrefix}tile/water/6/32/21`,
      )!;
      const oceanLeafId = tileIdsMap.get(`${oceanPrefix}tile/water/6/32/21`)!;
      const oceanCoastId = tileIdsMap.get(
        `${oceanPrefix}tile/water/14/8448/5376`,
      )!;
      const shardWaterId = tileIdsMap.get(
        `${shardPrefix}tile/water/14/8448/5376`,
      )!;

      expect(overviewTileId).toBeDefined();
      expect(oceanLeafId).toBeDefined();
      expect(oceanCoastId).toBeDefined();
      expect(shardWaterId).toBeDefined();

      // CRITICAL: Strict 3-tier order: overview < ocean < z5-shard!
      const overviewPos = visibleIds.indexOf(overviewTileId);
      const oceanLeafPos = visibleIds.indexOf(oceanLeafId);
      const oceanCoastPos = visibleIds.indexOf(oceanCoastId);
      const shardPos = visibleIds.indexOf(shardWaterId);
      expect(overviewPos).toBe(0);
      expect(oceanLeafPos).toBeGreaterThan(overviewPos);
      expect(oceanCoastPos).toBeGreaterThan(overviewPos);
      expect(oceanLeafPos).toBeLessThan(shardPos);
      expect(oceanCoastPos).toBeLessThan(shardPos);

      // Every visible tile has a valid uploaded clip polygon bound.
      for (const id of visibleIds) {
        expect(clips.has(gpuTiles.get(id)!.clip!)).toBe(true);
      }

      // Toggling global Water OFF hides overview water, ocean, and shard water tiles!
      map.setLayers(["land", "buildings", "roads"] as MapLayer[]);
      const afterOff = (map as any).renderFrame() as CompositionStats;
      expect(afterOff.tiles).toBe(0);
      expect(visibleIds).toHaveLength(0);
    } finally {
      map?.destroy();
      overviewReader.dispose();
      oceanReader.dispose();
      shardReader.dispose();
      if (origDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDocument;
      if (origWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWindow;
      if (origResizeObserver === undefined)
        delete (globalThis as any).ResizeObserver;
      else (globalThis as any).ResizeObserver = origResizeObserver;
      if (origWorker === undefined) delete (globalThis as any).Worker;
      else (globalThis as any).Worker = origWorker;
      if (origRaf === undefined) delete (globalThis as any).requestAnimationFrame;
      else (globalThis as any).requestAnimationFrame = origRaf;
      if (origCancelRaf === undefined)
        delete (globalThis as any).cancelAnimationFrame;
      else (globalThis as any).cancelAnimationFrame = origCancelRaf;
    }
  });

  test("defaultSourcePriority sorts detailed shards first, ocean-basemap second, world overview last", () => {
    const offers = [
      {
        id: "overview",
        enabled: true,
        manifest: { maxZoom: 6, capabilities: ["vector-rendering"] },
      },
      {
        id: "ocean",
        enabled: true,
        manifest: {
          maxZoom: 14,
          capabilities: ["vector-rendering", "ocean-basemap"],
        },
      },
      {
        id: "z5-15-11",
        enabled: true,
        manifest: { maxZoom: 16, capabilities: ["vector-rendering"] },
      },
      {
        id: "vienna",
        enabled: true,
        manifest: { maxZoom: 16, capabilities: ["vector-rendering", "ocean-fill"] },
      },
    ];
    offers.sort(
      (a, b) =>
        Number(b.enabled) - Number(a.enabled) ||
        defaultSourcePriority(a.manifest) - defaultSourcePriority(b.manifest),
    );
    expect(offers.map((o) => o.id)).toEqual([
      "z5-15-11",
      "vienna",
      "ocean",
      "overview",
    ]);
  });
});
