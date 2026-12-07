import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initSync, mesh_tile } from "../packages/renderer/pkg/atlas_renderer";
import {
  TIL3_ATTR,
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  encodeTil3,
} from "../packages/format/src/tiles";
import { zstdCompress } from "../packages/format/src/zstd";
import type { AtlasReader } from "../packages/format/src/reader";
import {
  InlineTileMesher,
  WorkerTileMesher,
} from "../packages/renderer/src/mesher";
import {
  extractTil3InlineLabels,
  prepareNativeTileForWebGL2,
} from "../packages/renderer/src/til3-decoder";
import {
  ALPINE_TOPO,
  BLUEPRINT,
  MIDNIGHT,
  PALETTE_SIZE,
  PALETTE_SLOTS,
  PAPER,
  STYLE_PRESETS,
  compilePalette,
  compileStyle,
  contrastRatio,
  parseStyle,
} from "../packages/renderer/src/style";
import {
  MapLabels,
  SpatialBoxGrid,
  shieldPillColors,
} from "../packages/renderer/src/labels";
import type { Camera } from "../packages/renderer/src/camera";

const ROOT = resolve(import.meta.dir, "..");
const WASM_PATH = resolve(ROOT, "packages/renderer/pkg/atlas_renderer_bg.wasm");

const PASS_LAND = 0;
const PASS_WATER_AREA = 1;
const PASS_WATER_LINE = 2;
const PASS_TUNNEL_ROAD = 3;
const PASS_TUNNEL_RAIL = 4;
const PASS_BUILDINGS = 5;
const PASS_BUILDING_EDGES = 6;
const PASS_PATH_SURFACE = 7;
const PASS_ROAD_MINOR = 8;
const PASS_ROAD_MAJOR = 9;
const PASS_RAIL_SURFACE = 10;
const PASS_BRIDGE_ROAD = 11;
const PASS_BRIDGE_RAIL = 12;
const PASS_BOUNDARY = 13;
const PASS_PEAKS = 14;

const STYLE_FLAG_TUNNEL = 1 << 0;
const STYLE_FLAG_BRIDGE = 1 << 1;
const STYLE_FLAG_DASHED = 1 << 2;
const STYLE_FLAG_SUBTLE_TINT = 1 << 3;
const STYLE_FLAG_MINOR_FADE = 1 << 4;
const STYLE_FLAG_RAIL_TIE = 1 << 5;
const STYLE_FLAG_NO_CASING = 1 << 7;

interface UnpackedMsh2Vertex {
  x: number;
  y: number;
  ox: number;
  oy: number;
  nx: number;
  ny: number;
  h: number;
  palette: number;
  flags: number;
  dash: number;
  seed: number;
}

function parseMsh2Pass(
  packed: Uint8Array,
  pass: number,
  extruded = false,
): UnpackedMsh2Vertex[] {
  expect(String.fromCharCode(...packed.subarray(0, 4))).toBe("MSH2");
  const dv = new DataView(
    packed.buffer,
    packed.byteOffset,
    packed.byteLength,
  );
  const vertexCount = dv.getUint32(8, true);
  const useU32 = dv.getUint8(12) === 1;
  const passCount = dv.getUint8(13);
  const stride = dv.getUint8(14);
  expect(passCount).toBe(15);
  expect(stride).toBe(16);

  const headerBytes = 16 + passCount * 12;
  const base = 16 + pass * 12;
  const elemOffset = dv.getUint32(base, true);
  const indexCount = dv.getUint32(base + 4, true);
  const flatCount = dv.getUint32(base + 8, true);
  const count = extruded ? indexCount : flatCount;
  const idxBase = headerBytes + vertexCount * stride;
  const idxElemSize = useU32 ? 4 : 2;

  const out: UnpackedMsh2Vertex[] = [];
  for (let i = 0; i < count; i++) {
    const off = idxBase + (elemOffset + i) * idxElemSize;
    const vIdx = useU32 ? dv.getUint32(off, true) : dv.getUint16(off, true);
    const vOff = headerBytes + vIdx * stride;
    out.push({
      x: dv.getUint16(vOff, true) / 65535,
      y: dv.getUint16(vOff + 2, true) / 65535,
      ox: (dv.getInt16(vOff + 4, true) / 32767) * 8.0,
      oy: (dv.getInt16(vOff + 6, true) / 32767) * 8.0,
      nx: dv.getInt8(vOff + 8) / 127,
      ny: dv.getInt8(vOff + 9) / 127,
      h: dv.getInt16(vOff + 10, true) / 16,
      palette: dv.getUint8(vOff + 12),
      flags: dv.getUint8(vOff + 13),
      dash: dv.getUint8(vOff + 14),
      seed: dv.getUint8(vOff + 15),
    });
  }
  return out;
}

beforeAll(() => {
  initSync({ module: readFileSync(WASM_PATH) });
});

describe("Native TIL3 -> MSH2 WebGL2/WASM Renderer", () => {
  test("meshes native TIL3 directly into MSH2 16-byte vertices with sorted land, road hierarchy, bridges, tunnels, dashed trails, and peaks", async () => {
    const til3 = encodeTil3([
      // Land polygons intentionally unsorted to verify precedence sorting:
      // base landuse (farmland) -> biome (forest, glacier) -> overlay (park)
      {
        layerClass: TIL3_LAYER_CLASS.LAND,
        subclass: TIL3_SUBCLASS.land.PARK,
        geometry: 3,
        osmId: 1,
        parts: [[[4000, 4000], [18000, 4000], [18000, 18000], [4000, 18000], [4000, 4000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.LAND,
        subclass: TIL3_SUBCLASS.land.GLACIER,
        geometry: 3,
        osmId: 2,
        parts: [[[22000, 4000], [36000, 4000], [36000, 18000], [22000, 18000], [22000, 4000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.LAND,
        subclass: TIL3_SUBCLASS.land.FARMLAND,
        geometry: 3,
        osmId: 3,
        parts: [[[2000, 2000], [40000, 2000], [40000, 22000], [2000, 22000], [2000, 2000]]],
      },
      // Water polygon + intermittent stream
      {
        layerClass: TIL3_LAYER_CLASS.WATER,
        subclass: TIL3_SUBCLASS.water.LAKE,
        geometry: 3,
        osmId: 4,
        parts: [[[42000, 4000], [58000, 4000], [58000, 16000], [42000, 16000], [42000, 4000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.WATER,
        subclass: TIL3_SUBCLASS.water.STREAM,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_INTERMITTENT,
        osmId: 5,
        parts: [[[44000, 18000], [58000, 22000]]],
      },
      // Buildings: historic church + alpine hut
      {
        layerClass: TIL3_LAYER_CLASS.BUILDINGS,
        subclass: TIL3_SUBCLASS.buildings.RELIGIOUS,
        geometry: 3,
        buildingHeight: { heightDm: 320, minHeightDm: 0, source: 1 },
        osmId: 6,
        parts: [[[8000, 26000], [16000, 26000], [16000, 34000], [8000, 34000], [8000, 26000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.BUILDINGS,
        subclass: TIL3_SUBCLASS.buildings.ALPINE_HUT,
        geometry: 3,
        buildingHeight: { heightDm: 75, minHeightDm: 0, source: 1 },
        osmId: 7,
        parts: [[[20000, 26000], [26000, 26000], [26000, 32000], [20000, 32000], [20000, 26000]]],
      },
      // Surface roads across hierarchy
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.MOTORWAY,
        geometry: 2,
        ref: "A1",
        osmId: 8,
        parts: [[[4000, 40000], [60000, 40000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.PRIMARY,
        geometry: 2,
        ref: "B1",
        osmId: 9,
        parts: [[[4000, 44000], [60000, 44000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.RESIDENTIAL,
        geometry: 2,
        osmId: 10,
        parts: [[[4000, 48000], [60000, 48000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.SERVICE,
        geometry: 2,
        osmId: 11,
        parts: [[[4000, 51000], [60000, 51000]]],
      },
      // Bridge motorway & tunnel road
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.TRUNK,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_BRIDGE,
        zLayer: 1,
        ref: "S1",
        osmId: 12,
        parts: [[[10000, 38000], [50000, 38000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.PRIMARY,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_TUNNEL,
        zLayer: -1,
        osmId: 13,
        parts: [[[10000, 54000], [50000, 54000]]],
      },
      // Alpine T4 dashed trail & cycleway
      {
        layerClass: TIL3_LAYER_CLASS.PATHS,
        subclass: TIL3_SUBCLASS.paths.ALPINE_PATH,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_UNPAVED,
        gradeRank: 4,
        osmId: 14,
        parts: [[[5000, 57000], [55000, 57000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.PATHS,
        subclass: TIL3_SUBCLASS.paths.CYCLEWAY,
        geometry: 2,
        osmId: 15,
        parts: [[[5000, 59000], [55000, 59000]]],
      },
      // Main railway & subway tunnel
      {
        layerClass: TIL3_LAYER_CLASS.RAIL,
        subclass: TIL3_SUBCLASS.rail.MAIN_RAIL,
        geometry: 2,
        osmId: 16,
        parts: [[[6000, 36000], [56000, 36000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.RAIL,
        subclass: TIL3_SUBCLASS.rail.SUBWAY,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_TUNNEL,
        zLayer: -2,
        osmId: 17,
        parts: [[[6000, 37000], [56000, 37000]]],
      },
      // Peak + viewpoint + alpine hut point
      {
        layerClass: TIL3_LAYER_CLASS.PEAKS,
        subclass: TIL3_SUBCLASS.peaks.PEAK,
        geometry: 1,
        name: "Schneeberg",
        elevationMeters: 2076,
        gradeRank: 1,
        osmId: 18,
        parts: [[[30000, 30000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.PEAKS,
        subclass: TIL3_SUBCLASS.peaks.VIEWPOINT,
        geometry: 1,
        name: "Kahlenberg Blick",
        osmId: 19,
        parts: [[[45000, 30000]]],
      },
      // Protected boundary
      {
        layerClass: TIL3_LAYER_CLASS.BOUNDARY,
        subclass: TIL3_SUBCLASS.boundary.PROTECTED_AREA,
        geometry: 2,
        osmId: 20,
        parts: [[[2000, 62000], [62000, 62000]]],
      },
    ]);

    // InlineTileMesher handles zstd-compressed native TIL3 directly without TIL2 downgrade
    const mesher = new InlineTileMesher(mesh_tile);
    const packed = await mesher.mesh(zstdCompress(til3, 6));

    // Land sorted: farmland (prec 0) -> glacier (prec 1) -> park (prec 2)
    const landVerts = parseMsh2Pass(packed, PASS_LAND);
    const landPalettes = landVerts.reduce<number[]>((acc, v) => {
      if (acc.at(-1) !== v.palette) acc.push(v.palette);
      return acc;
    }, []);
    expect(landPalettes).toEqual([
      PALETTE_SLOTS.LAND_FARMLAND,
      PALETTE_SLOTS.LAND_GLACIER,
      PALETTE_SLOTS.LAND_PARK,
    ]);

    // Water area + dashed intermittent stream
    expect(parseMsh2Pass(packed, PASS_WATER_AREA).every((v) => v.palette === PALETTE_SLOTS.WATER_LAKE)).toBe(true);
    const streamVerts = parseMsh2Pass(packed, PASS_WATER_LINE);
    expect(streamVerts.length).toBeGreaterThan(0);
    expect(streamVerts.every((v) => v.palette === PALETTE_SLOTS.WATER_STREAM && (v.flags & STYLE_FLAG_DASHED) !== 0)).toBe(true);

    // Buildings retain architectural subclasses, heights, walls, and roof outlines
    const bldgRoofs = parseMsh2Pass(packed, PASS_BUILDINGS, false);
    const bldgAll = parseMsh2Pass(packed, PASS_BUILDINGS, true);
    expect(bldgAll.length).toBeGreaterThan(bldgRoofs.length);
    expect(bldgRoofs.some((v) => v.palette === PALETTE_SLOTS.BLDG_RELIGIOUS && Math.abs(v.h - 32) < 0.1)).toBe(true);
    expect(bldgRoofs.some((v) => v.palette === PALETTE_SLOTS.BLDG_ALPINE_HUT && Math.abs(v.h - 7.5) < 0.1)).toBe(true);
    expect(bldgRoofs.every((v) => (v.flags & STYLE_FLAG_SUBTLE_TINT) !== 0)).toBe(true);
    expect(parseMsh2Pass(packed, PASS_BUILDING_EDGES, true).length).toBeGreaterThan(0);

    // Major road pass: primary drawn BEFORE motorway (ascending hierarchy), motorway wider than primary
    const majorVerts = parseMsh2Pass(packed, PASS_ROAD_MAJOR);
    const firstPrimary = majorVerts.findIndex((v) => v.palette === PALETTE_SLOTS.ROAD_PRIMARY);
    const firstMotorway = majorVerts.findIndex((v) => v.palette === PALETTE_SLOTS.ROAD_MOTORWAY);
    expect(firstPrimary).toBeGreaterThanOrEqual(0);
    expect(firstMotorway).toBeGreaterThan(firstPrimary);
    const maxMag = (verts: UnpackedMsh2Vertex[]) =>
      Math.max(...verts.map((v) => Math.hypot(v.ox, v.oy)));
    expect(maxMag(majorVerts.filter((v) => v.palette === PALETTE_SLOTS.ROAD_MOTORWAY))).toBeGreaterThan(
      maxMag(majorVerts.filter((v) => v.palette === PALETTE_SLOTS.ROAD_PRIMARY)),
    );

    // Minor road pass: service flagged MINOR_FADE and drawn before residential
    const minorVerts = parseMsh2Pass(packed, PASS_ROAD_MINOR);
    const serviceVerts = minorVerts.filter((v) => v.palette === PALETTE_SLOTS.ROAD_SERVICE);
    const resVerts = minorVerts.filter((v) => v.palette === PALETTE_SLOTS.ROAD_RESIDENTIAL);
    expect(serviceVerts.length).toBeGreaterThan(0);
    expect(serviceVerts.every((v) => (v.flags & STYLE_FLAG_MINOR_FADE) !== 0)).toBe(true);
    expect(maxMag(resVerts)).toBeGreaterThan(maxMag(serviceVerts));

    // Bridges & tunnels separated cleanly
    const bridgeVerts = parseMsh2Pass(packed, PASS_BRIDGE_ROAD);
    expect(bridgeVerts.length).toBeGreaterThan(0);
    expect(bridgeVerts.every((v) => v.palette === PALETTE_SLOTS.ROAD_TRUNK && (v.flags & STYLE_FLAG_BRIDGE) !== 0)).toBe(true);

    const tunnelRoad = parseMsh2Pass(packed, PASS_TUNNEL_ROAD);
    expect(tunnelRoad.length).toBeGreaterThan(0);
    expect(tunnelRoad.every((v) => (v.flags & STYLE_FLAG_TUNNEL) !== 0 && (v.flags & STYLE_FLAG_DASHED) !== 0)).toBe(true);

    const tunnelRail = parseMsh2Pass(packed, PASS_TUNNEL_RAIL);
    expect(tunnelRail.length).toBeGreaterThan(0);
    expect(tunnelRail.every((v) => v.palette === PALETTE_SLOTS.RAIL_SUBWAY && (v.flags & STYLE_FLAG_TUNNEL) !== 0)).toBe(true);

    // Surface rail gets sleeper-tie flag; alpine path gets dashed + no-casing flags
    const railVerts = parseMsh2Pass(packed, PASS_RAIL_SURFACE);
    expect(railVerts.every((v) => (v.flags & STYLE_FLAG_RAIL_TIE) !== 0)).toBe(true);
    const pathVerts = parseMsh2Pass(packed, PASS_PATH_SURFACE);
    const alpineVerts = pathVerts.filter((v) => v.palette === PALETTE_SLOTS.PATH_ALPINE);
    expect(alpineVerts.length).toBeGreaterThan(0);
    expect(alpineVerts.every((v) => (v.flags & (STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING)) === (STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING))).toBe(true);

    // Peaks (3 verts summit triangle + 6 verts viewpoint diamond = 9 verts) & boundary
    expect(parseMsh2Pass(packed, PASS_PEAKS).length).toBe(9);
    expect(parseMsh2Pass(packed, PASS_BOUNDARY).every((v) => v.palette === PALETTE_SLOTS.BOUNDARY_PROTECTED)).toBe(true);
  });

  test("WorkerTileMesher sends raw TIL3 straight to the worker without TIL2 transcoding", async () => {
    const til3 = encodeTil3([
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.MOTORWAY,
        geometry: 2,
        parts: [[[1000, 1000], [50000, 50000]]],
      },
    ]);
    const compressed = zstdCompress(til3, 6);
    expect(String.fromCharCode(...prepareNativeTileForWebGL2(compressed).subarray(0, 4))).toBe("TIL3");

    let seenMagic = "";
    class InspectWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: { id: number; bytes: ArrayBuffer }) {
        const view = new Uint8Array(msg.bytes);
        seenMagic = String.fromCharCode(...view.subarray(0, 4));
        const packed = mesh_tile(view);
        const buf = packed.slice().buffer;
        queueMicrotask(() => {
          this.onmessage?.({
            data: { id: msg.id, packed: buf, byteOffset: 0, byteLength: buf.byteLength },
          } as MessageEvent);
        });
      }
      terminate() {}
    }

    const workerMesher = new WorkerTileMesher({
      workerUrl: "/mesh-worker.js",
      WorkerCtor: InspectWorker as unknown as typeof Worker,
    });
    try {
      const out = await workerMesher.mesh(compressed);
      expect(seenMagic).toBe("TIL3");
      expect(String.fromCharCode(...out.subarray(0, 4))).toBe("MSH2");
    } finally {
      workerMesher.destroy();
    }
  });
});

describe("Curated Cartographic Presets, WCAG Contrast & Live Palette Derivation", () => {
  test("all 4 presets (Paper, Midnight, Alpine Topo, Blueprint) round-trip v1 style JSON and satisfy >= 4.5:1 label contrast", () => {
    expect(Object.keys(STYLE_PRESETS).sort()).toEqual([
      "alpine",
      "blueprint",
      "midnight",
      "paper",
    ]);

    for (const preset of [PAPER, MIDNIGHT, ALPINE_TOPO, BLUEPRINT]) {
      expect(parseStyle(JSON.parse(JSON.stringify(preset)))).toEqual(preset);

      // WCAG AA >= 4.5:1 for labels on halo AND background
      expect(contrastRatio(preset.labels.color, preset.labels.halo)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(preset.labels.color, preset.background)).toBeGreaterThanOrEqual(4.5);

      // Highway shield pills meet >= 4.5:1 text contrast on EVERY preset
      for (const sub of [
        TIL3_SUBCLASS.roads.MOTORWAY,
        TIL3_SUBCLASS.roads.TRUNK,
        TIL3_SUBCLASS.roads.PRIMARY,
        TIL3_SUBCLASS.roads.SECONDARY,
      ]) {
        const pill = shieldPillColors(sub, preset.labels);
        expect(contrastRatio(pill.text, pill.fill)).toBeGreaterThanOrEqual(4.5);
      }

      const compiled = compileStyle(preset);
      expect(compiled.colors.length).toBe(24);
      expect(compiled.palette.length).toBe(PALETTE_SIZE * 3);
      expect(compiled.palette.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
    }

    // Midnight keeps residential streets muted silver-blue (NOT orange!), distinct from amber motorway
    const midnightPal = compilePalette(MIDNIGHT);
    const slotRgb = (pal: Float32Array, slot: number) => [
      pal[slot * 3]!,
      pal[slot * 3 + 1]!,
      pal[slot * 3 + 2]!,
    ];
    const mw = slotRgb(midnightPal, PALETTE_SLOTS.ROAD_MOTORWAY);
    const res = slotRgb(midnightPal, PALETTE_SLOTS.ROAD_RESIDENTIAL);
    expect(mw[0]!).toBeGreaterThan(0.8); // luminous amber-gold motorway
    expect(res[2]!).toBeGreaterThan(res[0]!); // cool muted silver-blue local streets

    // Alpine Topo differentiates conifer forest, glacier ice-blue, alpine crimson trail, and cyan cycleway
    const alpinePal = compilePalette(ALPINE_TOPO);
    const glacier = slotRgb(alpinePal, PALETTE_SLOTS.LAND_GLACIER);
    const forest = slotRgb(alpinePal, PALETTE_SLOTS.LAND_FOREST);
    const alpineTrail = slotRgb(alpinePal, PALETTE_SLOTS.PATH_ALPINE);
    const cycleway = slotRgb(alpinePal, PALETTE_SLOTS.PATH_CYCLEWAY);
    expect(glacier[2]!).toBeGreaterThan(glacier[0]!); // icy blue glacier
    expect(forest[1]!).toBeGreaterThan(forest[0]!); // lush green conifer
    expect(alpineTrail[0]!).toBeGreaterThan(0.7); // bold crimson trail
    expect(cycleway[2]!).toBeGreaterThan(0.6); // vivid cyan cycleway

    // Live color picker edit updates derived palette slots immediately
    const custom = parseStyle(PAPER);
    custom.colors.water = "#7a22cc";
    const before = compilePalette(PAPER);
    const after = compilePalette(custom);
    expect(after[PALETTE_SLOTS.WATER_LAKE * 3]).not.toBeCloseTo(
      before[PALETTE_SLOTS.WATER_LAKE * 3]!,
      2,
    );
    expect(after[PALETTE_SLOTS.WATER_RIVER * 3]).not.toBeCloseTo(
      before[PALETTE_SLOTS.WATER_RIVER * 3]!,
      2,
    );
  });

  test("web client UI exposes Alpine Topo preset button & swatch without oklch neutral mixing", () => {
    const html = readFileSync(resolve(ROOT, "apps/web/index.html"), "utf8");
    const css = readFileSync(resolve(ROOT, "apps/shared/client.css"), "utf8");
    expect(html).toContain('data-preset="alpine"');
    expect(html).toContain("swatch-alpine");
    expect(html).toContain("Alpine Topo");
    expect(css).toContain(".swatch-alpine");
    expect(css).not.toMatch(/color-mix\(\s*in\s+oklch\b/i);
  });
});

describe("Inline TIL3 Highway Shields & Peak Elevation Labels", () => {
  test("extracts and renders collision-checked road ref shields and peak elevation captions even without labels/12", () => {
    const z = 12;
    const x = 2236;
    const y = 1420;
    const n = 2 ** z;
    const til3 = encodeTil3([
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.MOTORWAY,
        geometry: 2,
        ref: "A1;E60",
        name: "Westautobahn",
        parts: [[[10000, 20000], [50000, 20000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.ROADS,
        subclass: TIL3_SUBCLASS.roads.PRIMARY,
        geometry: 2,
        ref: "B1",
        parts: [[[10000, 48000], [50000, 48000]]],
      },
      {
        layerClass: TIL3_LAYER_CLASS.PEAKS,
        subclass: TIL3_SUBCLASS.peaks.PEAK,
        geometry: 1,
        name: "Schneeberg",
        elevationMeters: 2076,
        gradeRank: 1,
        parts: [[[32000, 34000]]],
      },
      // Overlapping secondary peak right on top of Schneeberg -> must be rejected by collision grid!
      {
        layerClass: TIL3_LAYER_CLASS.PEAKS,
        subclass: TIL3_SUBCLASS.peaks.PEAK,
        geometry: 1,
        name: "Minor Knob",
        elevationMeters: 900,
        gradeRank: 5,
        parts: [[[32100, 34050]]],
      },
    ]);

    const extracted = extractTil3InlineLabels(til3, z, x, y);
    expect(extracted.shields.map((s) => s.ref)).toEqual(["A1", "B1"]);
    expect(extracted.peaks.map((p) => p.caption)).toEqual([
      "Schneeberg 2076 m",
      "Minor Knob 900 m",
    ]);

    const reader = {
      index: { manifest: {}, blocks: [], pages: [] },
    } as unknown as AtlasReader;
    const labels = new MapLabels(reader, () => {}, () => {});
    labels.ingestTile(`tile/roads/${z}/${x}/${y}`, z, x, y, til3);
    labels.setActiveTiles([`tile/roads/${z}/${x}/${y}`]);

    const drawnTexts: string[] = [];
    const ctx = {
      font: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      lineJoin: "miter",
      lineWidth: 1,
      fillStyle: "",
      strokeStyle: "",
      save() {},
      restore() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      closePath() {},
      fill() {},
      stroke() {},
      measureText(t: string) {
        return { width: t.length * 7 };
      },
      strokeText() {},
      fillText(text: string) {
        drawnTexts.push(text);
      },
    } as unknown as CanvasRenderingContext2D;

    const camera: Camera = {
      center: [(x + 0.5) / n, (y + 0.5) / n],
      zoom: 12.2, // below z13 and no labelZoom in manifest -> inline shields & peaks still render!
      width: 640,
      height: 480,
      pitch: 0,
      bearing: 0,
    };

    const grid = new SpatialBoxGrid();
    const stats = labels.draw(ctx, camera, ALPINE_TOPO.labels, grid);
    expect(stats.shields).toBe(2);
    expect(stats.peaks).toBe(1);
    expect(drawnTexts).toContain("A1");
    expect(drawnTexts).toContain("B1");
    expect(drawnTexts).toContain("Schneeberg 2076 m");
    expect(drawnTexts).not.toContain("Minor Knob 900 m");

    // Removing the tile evicts its inline labels cleanly
    labels.removeTile(`tile/roads/${z}/${x}/${y}`);
    drawnTexts.length = 0;
    const afterEvict = labels.draw(ctx, camera, ALPINE_TOPO.labels, new SpatialBoxGrid());
    expect(afterEvict.shields).toBe(0);
    expect(afterEvict.peaks).toBe(0);
    expect(drawnTexts).toEqual([]);
    labels.destroy();
  });
});
