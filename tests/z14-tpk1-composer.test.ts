import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  initSync,
  mesh_tile,
} from "../packages/renderer/pkg/atlas_renderer";
import {
  project,
  type Block,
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
  type Tpk1TileSlot,
} from "../packages/format/src/tiles";
import { zstdCompress, zstdDecompressPure } from "../packages/format/src/zstd";
import { InlineTileMesher } from "../packages/renderer/src/mesher";
import {
  TileScheduler,
  type TileRequest,
} from "../packages/renderer/src/tile-scheduler";
import {
  CoveredTiles,
  coverageOf,
  planComposition,
  type CompositionSource,
} from "../packages/renderer/src/composition-plan";
import {
  CompositionMap,
  type CompositionStats,
} from "../packages/renderer/src/composition";
import {
  cacheCoverage,
  cacheDetailView,
} from "../packages/renderer/src/cache-coverage";
import { ensureSpatialWasm } from "../packages/spatial/src/wasm";

const ROOT = resolve(import.meta.dir, "..");
const WASM_PATH = resolve(ROOT, "packages/renderer/pkg/atlas_renderer_bg.wasm");

beforeAll(async () => {
  initSync({ module: readFileSync(WASM_PATH) });
  await ensureSpatialWasm();
});

function msh1TriangleCount(packed: Uint8Array): number {
  const magic = String.fromCharCode(...packed.subarray(0, 4));
  expect(magic === "MSH2" || magic === "MSH1").toBe(true);
  const dv = new DataView(
    packed.buffer,
    packed.byteOffset,
    packed.byteLength,
  );
  const passCount = magic === "MSH2" ? dv.getUint8(13) : 9;
  let totalIndices = 0;
  for (let i = 0; i < passCount; i++) {
    totalIndices += dv.getUint32(16 + i * 12 + 4, true);
  }
  return Math.floor(totalIndices / 3);
}

function tileCoord(lon: number, lat: number, z: number): [number, number] {
  const [wx, wy] = project(lon, lat);
  const n = 2 ** z;
  return [Math.floor(wx * n), Math.floor(wy * n)];
}

function makeLayerTil3(layer: MapLayer, tag = "vienna"): Uint8Array {
  switch (layer) {
    case "land":
      return encodeTil3([
        {
          layerClass: TIL3_LAYER_CLASS.LAND,
          subclass: TIL3_SUBCLASS.land.PARK,
          geometry: 3,
          parts: [
            [
              [4000, 4000],
              [28000, 4000],
              [28000, 28000],
              [4000, 28000],
              [4000, 4000],
            ],
          ],
        },
      ]);
    case "water":
      return encodeTil3([
        {
          layerClass: TIL3_LAYER_CLASS.WATER,
          subclass: TIL3_SUBCLASS.water.RIVERBANK,
          geometry: 3,
          parts: [
            [
              [34000, 4000],
              [58000, 4000],
              [58000, 28000],
              [34000, 28000],
              [34000, 4000],
            ],
          ],
        },
      ]);
    case "buildings":
      return encodeTil3([
        {
          layerClass: TIL3_LAYER_CLASS.BUILDINGS,
          subclass: TIL3_SUBCLASS.buildings.RESIDENTIAL,
          geometry: 3,
          name: `${tag}-house`,
          buildingHeight: { heightDm: 185, minHeightDm: 0, source: 1 },
          parts: [
            [
              [12000, 34000],
              [26000, 34000],
              [26000, 52000],
              [12000, 52000],
              [12000, 34000],
            ],
          ],
        },
      ]);
    case "roads":
      return encodeTil3([
        {
          layerClass: TIL3_LAYER_CLASS.ROADS,
          subclass: TIL3_SUBCLASS.roads.PRIMARY,
          geometry: 2,
          name: `${tag}-ringstrasse`,
          parts: [
            [
              [5000, 60000],
              [60000, 60000],
            ],
          ],
        },
      ]);
    default:
      throw new Error(`Unsupported test layer: ${layer}`);
  }
}

async function buildViennaV4Archive(options: {
  name: string;
  bounds: [number, number, number, number];
  layers?: MapLayer[];
  packSize?: 4 | 8;
  tag?: string;
}): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  centers: Record<13 | 14 | 15 | 16, [number, number]>;
}> {
  const layers = options.layers ?? ["land", "water", "buildings", "roads"];
  const packSize = options.packSize ?? 4;
  const tag = options.tag ?? options.name;
  const [w, s, e, n] = options.bounds;
  const centerLon = (w + e) / 2;
  const centerLat = (s + n) / 2;
  const centers = {
    13: tileCoord(centerLon, centerLat, 13),
    14: tileCoord(centerLon, centerLat, 14),
    15: tileCoord(centerLon, centerLat, 15),
    16: tileCoord(centerLon, centerLat, 16),
  } as const;

  const inputs: InputBlock[] = [];

  // z13: direct zstd-compressed TIL3 tiles (2x2 around center)
  for (const layer of layers) {
    const [cx, cy] = centers[13];
    for (let dx = 0; dx <= 1; dx++) {
      for (let dy = 0; dy <= 1; dy++) {
        const raw = makeLayerTil3(layer, `${tag}-z13`);
        const stored = zstdCompress(raw, 6);
        inputs.push({
          key: `tile/${layer}/13/${cx + dx}/${cy + dy}`,
          bytes: stored,
          codec: "zstd",
          rawLength: raw.byteLength,
          features: 1,
        });
      }
    }
  }

  // z14, z15, z16: zstd-compressed TPK1 packs covering the map bounds
  for (const z of [14, 15, 16] as const) {
    const [cx, cy] = centers[z];
    const px = Math.floor(cx / packSize);
    const py = Math.floor(cy / packSize);
    const dx0 = cx - px * packSize;
    const dy0 = cy - py * packSize;
    for (const layer of layers) {
      const slots: Tpk1TileSlot[] = [];
      const seen = new Set<string>();
      for (const [ddx, ddy] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [-1, 0],
      ]) {
        const sdx = dx0 + ddx;
        const sdy = dy0 + ddy;
        if (sdx < 0 || sdx >= packSize || sdy < 0 || sdy >= packSize) continue;
        const id = `${sdx},${sdy}`;
        if (seen.has(id)) continue;
        seen.add(id);
        slots.push({
          dx: sdx,
          dy: sdy,
          bytes: makeLayerTil3(layer, `${tag}-z${z}-${sdx}-${sdy}`),
        });
      }
      const packRaw = encodeTpk1(slots, packSize);
      const packStored = zstdCompress(packRaw, 6);
      // Verify browser pure-TS zstd decoder round-trips each pack cleanly.
      expect(zstdDecompressPure(packStored, packRaw.byteLength, true)).toEqual(
        packRaw,
      );
      inputs.push({
        key: `tile/${layer}/${z}/p/${px}/${py}`,
        bytes: packStored,
        codec: "zstd",
        rawLength: packRaw.byteLength,
        features: slots.length,
      });
    }
  }

  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: options.name,
    source: {
      url: "https://example.test/vienna.osm.pbf",
      sha256: "a".repeat(64),
      attribution: "© OpenStreetMap contributors",
    },
    bounds: options.bounds,
    minZoom: 13,
    maxZoom: 16,
    features: inputs.reduce((acc, b) => acc + (b.features ?? 0), 0),
    peaks: 0,
    places: [],
    capabilities: ["vector-rendering"],
    limitations: [],
    tileLayers: layers,
    tilePack: { minZoom: 14, packSize },
  };
  const bytes = await encodePackage(manifest, inputs);
  return { bytes, centers };
}

async function pumpScheduler(
  scheduler: TileScheduler,
  request: TileRequest,
  maxTicks = 24,
) {
  let state = scheduler.update(request);
  for (let i = 0; i < maxTicks && (state.loading > 0 || state.missing > 0); i++) {
    await Bun.sleep(2);
    state = scheduler.update(request);
  }
  return state;
}

describe("z >= 14 TPK1 display tiles in single-map and composed web client", () => {
  test("single-map TileScheduler renders z13 direct TIL3 and z14-16 TPK1 4x4 packs with real WASM MSH1 geometry", async () => {
    const layers: MapLayer[] = ["land", "water", "buildings", "roads"];
    const { bytes, centers } = await buildViennaV4Archive({
      name: "Vienna & Wachau v4",
      bounds: [16.25, 48.15, 16.45, 48.27],
      layers,
    });
    const packReads: string[] = [];
    const reader = await new AtlasReader(
      new FileSource(new Blob([bytes])),
      (e) => {
        if (!e.cached && e.key.startsWith("tile/")) packReads.push(e.key);
      },
      { purposes: ["map", "labels"] },
    ).open();

    const mesher = new InlineTileMesher(mesh_tile);
    const uploaded = new Map<
      string,
      { z: number; x: number; y: number; triangles: number }
    >();
    let shown: string[] = [];
    const errors: string[] = [];
    const scheduler = new TileScheduler(
      reader,
      {
        prepare: (_b, raw, signal) => mesher.mesh(raw, signal),
        upload: (b, packed) => {
          const triangles = msh1TriangleCount(packed);
          uploaded.set(b.key, { z: b.z!, x: b.x!, y: b.y!, triangles });
          return packed.byteLength;
        },
        remove: (key) => uploaded.delete(key),
        show: (keys) => {
          shown = keys;
        },
      },
      () => {},
      (e) => errors.push(e),
    );

    try {
      for (const z of [13, 14, 15, 16] as const) {
        const [cx, cy] = centers[z];
        const n = 2 ** z;
        const req: TileRequest = {
          range: [z, cx - 1, cx + 1, cy - 1, cy + 1],
          layers,
          bounds: [(cx - 1) / n, (cy - 1) / n, (cx + 2) / n, (cy + 2) / n],
        };
        const state = await pumpScheduler(scheduler, req);
        expect(errors).toEqual([]);
        expect(state.loading).toBe(0);
        expect(state.missing).toBe(0);
        expect(state.wanted).toBeGreaterThan(0);
        expect(state.tiles).toBe(state.wanted);
        expect(shown.length).toBe(state.wanted);

        const shownLayers = new Set(shown.map((k) => k.split("/")[1]));
        expect(shownLayers).toEqual(new Set(layers));

        const totalTriangles = shown.reduce(
          (sum, k) => sum + (uploaded.get(k)?.triangles ?? 0),
          0,
        );
        expect(totalTriangles).toBeGreaterThan(0);

        for (const k of shown) {
          const info = uploaded.get(k)!;
          expect(info.z).toBe(z);
          expect(info.x).toBeGreaterThanOrEqual(cx - 1);
          expect(info.x).toBeLessThanOrEqual(cx + 1);
          expect(info.y).toBeGreaterThanOrEqual(cy - 1);
          expect(info.y).toBeLessThanOrEqual(cy + 1);
          expect(info.triangles).toBeGreaterThan(0);
        }
      }

      // Each z14-16 TPK1 pack was fetched at most once (4 layers * 3 zooms = 12 packs).
      const tpkReads = packReads.filter((k) => k.includes("/p/"));
      expect(tpkReads.length).toBe(12);
      expect(new Set(tpkReads).size).toBe(12);
    } finally {
      scheduler.destroy();
      mesher.destroy();
      reader.dispose();
    }
  });

  test("CompositionMap + CoveredTiles renders Vienna v4 buildings/streets/land/water at z13, z14, z15, and z16 (regression for TILES 0/0)", async () => {
    const layers: MapLayer[] = ["land", "water", "buildings", "roads"];
    const viennaBounds: [number, number, number, number] = [
      16.25, 48.15, 16.45, 48.27,
    ];
    const { bytes } = await buildViennaV4Archive({
      name: "Vienna & Wachau v4",
      bounds: viennaBounds,
      layers,
    });
    const reader = await new AtlasReader(
      new FileSource(new Blob([bytes])),
      undefined,
      { purposes: ["map", "labels"] },
    ).open();

    // First verify CoveredTiles directly does NOT drop z14-16 TPK1 packs for Vienna.
    const covered = new CoveredTiles(reader);
    const plan = planComposition(
      [
        {
          id: "vienna",
          manifest: reader.index.manifest,
          enabled: true,
          layers,
          labels: false,
        },
      ],
      14,
    );
    for (const part of plan) covered.parts.set(part.channel, part.coverage);
    for (const z of [14, 15, 16] as const) {
      const [cx, cy] = tileCoord(16.35, 48.21, z);
      const blocks = await covered.tiles(z, cx - 1, cx + 1, cy - 1, cy + 1, layers);
      expect(blocks.length).toBe(4);
      expect(blocks.every((b) => b.key.includes(`/${z}/p/`))).toBe(true);
    }

    // Now exercise the real CompositionMap.renderFrame() pipeline end-to-end with
    // real WASM mesh_tile and a mock WebGL renderer tallying real MSH1 triangles.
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
    (globalThis as any).Worker = undefined; // force InlineTileMesher -> real WASM mesh_tile
    (globalThis as any).requestAnimationFrame = () => 1;
    (globalThis as any).cancelAnimationFrame = () => {};

    const gpuTiles = new Map<
      number,
      { z: number; x: number; y: number; bytes: number; triangles: number; clip?: number }
    >();
    let visibleIds: number[] = [];
    const clips = new Set<number>();
    const statsLog: CompositionStats[] = [];
    const errors: string[] = [];

    let map: CompositionMap | undefined;
    try {
      map = new CompositionMap(
        makeCanvas(),
        (s) => statsLog.push(s),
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
          gpuTiles.set(id, {
            z,
            x,
            y,
            bytes: packed.byteLength,
            triangles: msh1TriangleCount(packed),
          });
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
          return visibleIds.reduce(
            (sum, id) => sum + (gpuTiles.get(id)?.triangles ?? 0),
            0,
          );
        },
        clear() {
          gpuTiles.clear();
        },
        free() {},
      } as any;

      map.setSources([
        {
          id: "https://192.168.0.179:3100/maps/vienna-v4.atlas",
          manifest: reader.index.manifest,
          reader,
          enabled: true,
          layers,
          labels: false,
          color: "#cc603d",
        },
      ]);
      map.center = project(16.35, 48.21);

      for (const zoom of [13.9, 14.0, 15.2, 16.5]) {
        const expectedZ = Math.floor(zoom);
        map.zoom = zoom;
        let last: CompositionStats | undefined;
        for (let tick = 0; tick < 30; tick++) {
          last = (map as any).renderFrame();
          if (last && last.loading === 0 && last.missing === 0 && last.tiles > 0)
            break;
          await Bun.sleep(2);
        }
        expect(errors).toEqual([]);
        expect(last).toBeDefined();
        expect(last!.sources).toBe(1);
        expect(last!.wanted).toBeGreaterThan(0);
        expect(last!.tiles).toBe(last!.wanted);
        expect(last!.missing).toBe(0);
        expect(last!.loading).toBe(0);
        expect(last!.triangles).toBeGreaterThan(0);
        expect(visibleIds.length).toBe(last!.tiles);
        for (const id of visibleIds) {
          const t = gpuTiles.get(id)!;
          expect(t.z).toBe(expectedZ);
          expect(clips.has(t.clip!)).toBe(true);
        }
      }
    } finally {
      map?.destroy();
      reader.dispose();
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

  test("multi-map composition at z14-16 skips fully shadowed TPK1 packs and filters shadowed child tiles in straddling packs", async () => {
    // Pick a concrete z14 4x4 pack in Vienna: px=2236 (x=8944..8947), py=1420 (y=5680..5683)
    // and an adjacent pack completely inside the high-priority detail map: px=2237 (x=8948..8951), py=1420.
    const z14 = 14;
    const n14 = 2 ** z14;
    // Unproject helper via inverse Mercator
    const unproj = (wx: number, wy: number): [number, number] => [
      wx * 360 - 180,
      (Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180) / Math.PI,
    ];
    // Detail map covers east half of pack 2236 (from x=8945.5 through x=8947, strictly
    // shadowing tiles 8946 & 8947) AND all of pack 2237 (x=8948..8951).
    const [detailW, detailS] = unproj(8945.5 / n14, 5684 / n14);
    const [detailE, detailN] = unproj(8952 / n14, 5680 / n14);
    // Regional map covers BOTH packs 2236 and 2237 completely (x=8944..8951)
    const [regW, regS] = unproj(8944 / n14, 5684 / n14);
    const [regE, regN] = unproj(8952 / n14, 5680 / n14);

    const buildPack = (tag: string, coords: Array<[number, number]>) => {
      const raw = encodeTpk1(
        coords.map(([dx, dy]) => ({
          dx,
          dy,
          bytes: makeLayerTil3("buildings", `${tag}-${dx}-${dy}`),
        })),
        4,
      );
      return { raw, stored: zstdCompress(raw, 6) };
    };

    const straddlePack = buildPack("reg-straddle", [
      [0, 1], // x=8944 (uncovered -> MUST render from regional)
      [1, 1], // x=8945 (half uncovered -> MUST render from regional)
      [2, 1], // x=8946 (100% shadowed by detail -> MUST be skipped in regional)
      [3, 1], // x=8947 (100% shadowed by detail -> MUST be skipped in regional)
    ]);
    const shadowedPack = buildPack("reg-shadowed", [
      [0, 1], // x=8948 (100% shadowed by detail -> pack MUST NOT even be fetched!)
      [1, 1], // x=8949
    ]);
    const detailPackA = buildPack("detail-a", [
      [2, 1], // x=8946
      [3, 1], // x=8947
    ]);
    const detailPackB = buildPack("detail-b", [
      [0, 1], // x=8948
      [1, 1], // x=8949
    ]);

    // Also populate z15 and z16 TPK1 packs inside both uncovered regional and detail zones.
    const z15RegPack = buildPack("reg-z15", [[0, 0]]); // px=4472 (x=17888), py=2840 (y=11360)
    const z15DetailPack = buildPack("detail-z15", [[0, 0]]); // px=4474 (x=17896), py=2840
    const z16RegPack = buildPack("reg-z16", [[0, 0]]); // px=8944 (x=35776), py=5680 (y=22720)
    const z16DetailPack = buildPack("detail-z16", [[0, 0]]); // px=8948 (x=35792), py=5680

    const makeManifest = (
      name: string,
      bounds: [number, number, number, number],
    ): Omit<Manifest, "snapshot"> => ({
      format: "atlas",
      version: 1,
      name,
      source: { url: "fixture", sha256: "b".repeat(64), attribution: "Test" },
      bounds,
      minZoom: 14,
      maxZoom: 16,
      features: 8,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering"],
      limitations: [],
      tileLayers: ["buildings"],
      tilePack: { minZoom: 14, packSize: 4 },
    });

    const detailPkg = await encodePackage(
      makeManifest("Detail Vienna", [detailW, detailS, detailE, detailN]),
      [
        {
          key: "tile/buildings/14/p/2236/1420",
          bytes: detailPackA.stored,
          codec: "zstd",
          rawLength: detailPackA.raw.byteLength,
          features: 2,
        },
        {
          key: "tile/buildings/14/p/2237/1420",
          bytes: detailPackB.stored,
          codec: "zstd",
          rawLength: detailPackB.raw.byteLength,
          features: 2,
        },
        {
          key: "tile/buildings/15/p/4474/2840",
          bytes: z15DetailPack.stored,
          codec: "zstd",
          rawLength: z15DetailPack.raw.byteLength,
          features: 1,
        },
        {
          key: "tile/buildings/16/p/8948/5680",
          bytes: z16DetailPack.stored,
          codec: "zstd",
          rawLength: z16DetailPack.raw.byteLength,
          features: 1,
        },
      ],
    );
    const regionalPkg = await encodePackage(
      makeManifest("Regional Vienna", [regW, regS, regE, regN]),
      [
        {
          key: "tile/buildings/14/p/2236/1420",
          bytes: straddlePack.stored,
          codec: "zstd",
          rawLength: straddlePack.raw.byteLength,
          features: 4,
        },
        {
          key: "tile/buildings/14/p/2237/1420",
          bytes: shadowedPack.stored,
          codec: "zstd",
          rawLength: shadowedPack.raw.byteLength,
          features: 2,
        },
        {
          key: "tile/buildings/15/p/4472/2840",
          bytes: z15RegPack.stored,
          codec: "zstd",
          rawLength: z15RegPack.raw.byteLength,
          features: 1,
        },
        {
          key: "tile/buildings/16/p/8944/5680",
          bytes: z16RegPack.stored,
          codec: "zstd",
          rawLength: z16RegPack.raw.byteLength,
          features: 1,
        },
      ],
    );

    const regionalReads: string[] = [];
    const detailReader = await new AtlasReader(
      new FileSource(new Blob([detailPkg])),
    ).open();
    const regionalReader = await new AtlasReader(
      new FileSource(new Blob([regionalPkg])),
      (e) => {
        if (!e.cached && e.key.startsWith("tile/")) regionalReads.push(e.key);
      },
    ).open();

    const sources: CompositionSource[] = [
      {
        id: "detail",
        manifest: detailReader.index.manifest,
        enabled: true,
        layers: ["buildings"],
        labels: false,
      },
      {
        id: "regional",
        manifest: regionalReader.index.manifest,
        enabled: true,
        layers: ["buildings"],
        labels: false,
      },
    ];
    const parts = planComposition(sources, 14);
    const detailTiles = new CoveredTiles(detailReader);
    const regionalTiles = new CoveredTiles(regionalReader);
    for (const p of parts) {
      if (p.source === "detail") detailTiles.parts.set(p.channel, p.coverage);
      if (p.source === "regional")
        regionalTiles.parts.set(p.channel, p.coverage);
    }

    const mesher = new InlineTileMesher(mesh_tile);
    let detailShown: string[] = [];
    let regionalShown: string[] = [];
    const detailSched = new TileScheduler(
      detailTiles,
      {
        prepare: (_b, raw, sig) => mesher.mesh(raw, sig),
        upload: (_b, packed) => {
          expect(msh1TriangleCount(packed)).toBeGreaterThan(0);
          return packed.byteLength;
        },
        remove: () => {},
        show: (k) => {
          detailShown = k;
        },
      },
      () => {},
      (e) => {
        throw new Error(e);
      },
    );
    const regionalSched = new TileScheduler(
      regionalTiles,
      {
        prepare: (_b, raw, sig) => mesher.mesh(raw, sig),
        upload: (_b, packed) => {
          expect(msh1TriangleCount(packed)).toBeGreaterThan(0);
          return packed.byteLength;
        },
        remove: () => {},
        show: (k) => {
          regionalShown = k;
        },
      },
      () => {},
      (e) => {
        throw new Error(e);
      },
    );

    try {
      const req: TileRequest = {
        range: [14, 8944, 8951, 5680, 5683],
        layers: ["buildings"],
        bounds: [8944 / n14, 5680 / n14, 8952 / n14, 5684 / n14],
      };
      const detailState = await pumpScheduler(detailSched, req);
      const regionalState = await pumpScheduler(regionalSched, req);

      expect(detailState.tiles).toBe(4);
      expect(detailShown.sort()).toEqual([
        "tile/buildings/14/8946/5681",
        "tile/buildings/14/8947/5681",
        "tile/buildings/14/8948/5681",
        "tile/buildings/14/8949/5681",
      ]);

      // Regional only uploads the 2 uncovered tiles from the straddling pack!
      expect(regionalState.tiles).toBe(2);
      expect(regionalShown.sort()).toEqual([
        "tile/buildings/14/8944/5681",
        "tile/buildings/14/8945/5681",
      ]);

      // Regional NEVER fetched the completely shadowed pack 2237/1420!
      expect(regionalReads).toEqual(["tile/buildings/14/p/2236/1420"]);

      // Both composed sources also render non-zero geometry at z15 and z16.
      for (const [z, regX, detX, y] of [
        [15, 17888, 17896, 11360],
        [16, 35776, 35792, 22720],
      ] as const) {
        const nz = 2 ** z;
        const zReq: TileRequest = {
          range: [z, regX, detX + 1, y, y + 1],
          layers: ["buildings"],
          bounds: [regX / nz, y / nz, (detX + 2) / nz, (y + 2) / nz],
        };
        const dRes = await pumpScheduler(detailSched, zReq);
        const rRes = await pumpScheduler(regionalSched, zReq);
        expect(dRes.tiles).toBe(1);
        expect(detailShown).toEqual([`tile/buildings/${z}/${detX}/${y}`]);
        expect(rRes.tiles).toBe(1);
        expect(regionalShown).toEqual([`tile/buildings/${z}/${regX}/${y}`]);
      }
    } finally {
      detailSched.destroy();
      regionalSched.destroy();
      mesher.destroy();
      detailReader.dispose();
      regionalReader.dispose();
    }
  });

  test("TileScheduler protects >64 active viewport TPK1 packs from LRU thrashing and cacheCoverage inspects z14 packs accurately", async () => {
    // 70 active 4x4 packs in one wide viewport (> old hard limit of 64).
    const packRaw = encodeTpk1(
      [{ dx: 0, dy: 0, bytes: makeLayerTil3("roads", "wide") }],
      4,
    );
    const blocks: Block[] = [];
    for (let i = 0; i < 70; i++) {
      const px = 2200 + (i % 10);
      const py = 1400 + Math.floor(i / 10);
      blocks.push({
        key: `tile/roads/14/p/${px}/${py}`,
        z: 14,
        x: px,
        y: py,
        offset: i * packRaw.byteLength,
        length: packRaw.byteLength,
        hash: "c".repeat(64),
        features: 1,
      });
    }
    const readCounts = new Map<string, number>();
    const reader = {
      tilesCached: () => ({ complete: true, blocks }),
      tiles: async () => blocks,
      block: async (key: string) => {
        readCounts.set(key, (readCounts.get(key) ?? 0) + 1);
        return packRaw;
      },
      tilePackSize: () => 4 as const,
    };

    let shown: string[] = [];
    const scheduler = new TileScheduler(
      reader,
      {
        upload: () => 128,
        remove: () => {},
        show: (keys) => {
          shown = keys;
        },
      },
      () => {},
      (e) => {
        throw new Error(e);
      },
    );

    const n = 2 ** 14;
    const req: TileRequest = {
      range: [14, 2200 * 4, 2210 * 4 - 1, 1400 * 4, 1407 * 4 - 1],
      layers: ["roads"],
      bounds: [
        (2200 * 4) / n,
        (1400 * 4) / n,
        (2210 * 4) / n,
        (1407 * 4) / n,
      ],
    };
    const state = await pumpScheduler(scheduler, req, 120);
    expect(state.loading).toBe(0);
    expect(state.missing).toBe(0);
    expect(state.wanted).toBe(70);
    expect(state.tiles).toBe(70);
    expect(shown.length).toBe(70);
    // Every pack fetched exactly once — zero thrash!
    expect(readCounts.size).toBe(70);
    for (const count of readCounts.values()) expect(count).toBe(1);
    scheduler.destroy();

    // Also verify cacheDetailView + cacheCoverage on 8x8 TPK1 packs through CoveredTiles.
    const { bytes, centers } = await buildViennaV4Archive({
      name: "Vienna 8x8 pack",
      bounds: [16.25, 48.15, 16.45, 48.27],
      layers: ["buildings"],
      packSize: 8,
    });
    const r8 = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
    try {
      const [cx, cy] = centers[14];
      const covered8 = new CoveredTiles(r8);
      covered8.parts.set("buildings", coverageOf(r8.index.manifest));
      const found = await covered8.tiles(14, cx, cx, cy, cy, ["buildings"]);
      expect(found.length).toBe(1);
      expect(found[0]!.key).toBe(
        `tile/buildings/14/p/${Math.floor(cx / 8)}/${Math.floor(cy / 8)}`,
      );
      await r8.block(found[0]!.key);

      const n14 = 2 ** 14;
      const detail = cacheDetailView(
        {
          zoom: 14,
          bounds: [cx / n14, cy / n14, (cx + 0.5) / n14, (cy + 0.5) / n14],
          layers: ["buildings"],
          complete: true,
          blocks: [],
        },
        0,
        16,
        covered8,
      );
      const cells = cacheCoverage(detail, (k) => r8.cache.has(k));
      expect(cells).toHaveLength(1);
      expect(cells[0]).toMatchObject({
        z: 14,
        x: cx,
        y: cy,
        total: 1,
        cached: 1,
        fraction: 1,
      });
    } finally {
      r8.dispose();
    }
  });
});
