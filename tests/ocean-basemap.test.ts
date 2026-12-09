import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FeatureCollection, MultiPolygon, Polygon } from "geojson";
import {
  FORMAT_VERSION,
  HEADER_FLAG_ZSTD_INDEX,
  project,
  TILE_EXTENT,
  unproject,
} from "../packages/format/src/index";
import {
  decodeOceanSolidLeaves,
  encodeOceanSolidLeaves,
  OCEAN_SOLID_LEAVES_KEY,
  type OceanSolidLeaf,
} from "../packages/format/src/ocean-leaves";
import { AtlasReader, FileSource, purposeOf } from "../packages/format/src/reader";
import {
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  tileMagic,
} from "../packages/format/src/tiles";
import {
  decodeDisplayTile,
  unpackDisplayTilePack,
} from "../packages/renderer/src/til3-decoder";
import { geomBboxClip } from "../packages/spatial/src/geom";
import {
  encodeSolidOceanTileTil3,
  oceanTiles,
} from "../packages/cli/src/ocean-tiles";
import {
  assembleOceanBasemap,
  buildOceanBasemap,
  buildOgrOceanClipArgs,
  clampOceanBounds,
  oceanChunkCells,
  type OceanChunkClipper,
} from "../packages/cli/src/ocean-basemap";

function rectRing(
  w: number,
  s: number,
  e: number,
  n: number,
  ccw = true,
): [number, number][] {
  return ccw
    ? [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
        [w, s],
      ]
    : [
        [w, s],
        [w, n],
        [e, n],
        [e, s],
        [w, s],
      ];
}

function coversWaterTil3(
  tileBytes: Uint8Array,
  lon: number,
  lat: number,
  z: number,
  x: number,
  y: number,
): boolean {
  const [wx, wy] = project(lon, lat);
  const px = (wx * 2 ** z - x) * TILE_EXTENT;
  const py = (wy * 2 ** z - y) * TILE_EXTENT;
  const decoded = decodeDisplayTile(tileBytes);
  for (const f of decoded.features) {
    if (f.layerClass !== TIL3_LAYER_CLASS.WATER || f.geometry !== 3) continue;
    let inside = false;
    for (const part of f.parts) {
      const n = part.length >>> 1;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ax = part[i * 2]!;
        const ay = part[i * 2 + 1]!;
        const bx = part[j * 2]!;
        const by = part[j * 2 + 1]!;
        if (
          ay > py !== by > py &&
          px < ((bx - ax) * (py - ay)) / (by - ay) + ax
        ) {
          inside = !inside;
        }
      }
    }
    if (inside) return true;
  }
  return false;
}

function makeMemoryClipper(
  source: FeatureCollection<Polygon | MultiPolygon>,
  oversizedBbox?: (bbox: [number, number, number, number]) => boolean,
): OceanChunkClipper {
  return async (bbox, { signal }) => {
    signal.throwIfAborted();
    if (oversizedBbox?.(bbox)) {
      return { kind: "oversized", bytes: 200 * 1024 * 1024 };
    }
    const features: FeatureCollection<Polygon | MultiPolygon>["features"] = [];
    for (const feature of source.features) {
      const clipped = geomBboxClip(feature, bbox);
      if (clipped) {
        features.push({
          type: "Feature",
          properties: {},
          geometry: clipped.geometry,
        });
      }
    }
    return {
      kind: "ok",
      data: { type: "FeatureCollection", features },
      bytes: JSON.stringify(features).length,
    };
  };
}

test("OSL1 encode/decode round-trips exact wire layout and validates malformed inputs", () => {
  expect(OCEAN_SOLID_LEAVES_KEY).toBe("ocean/solid-leaves");
  expect(purposeOf(OCEAN_SOLID_LEAVES_KEY)).toBe("map");

  const empty = encodeOceanSolidLeaves([]);
  expect(empty.byteLength).toBe(8);
  expect(new TextDecoder().decode(empty.subarray(0, 4))).toBe("OSL1");
  expect(new DataView(empty.buffer).getUint32(4, true)).toBe(0);
  expect(decodeOceanSolidLeaves(empty)).toEqual([]);

  const leaves: OceanSolidLeaf[] = [
    { z: 0, x: 0, y: 0 },
    { z: 4, x: 8, y: 7 },
    { z: 6, x: 33, y: 21 },
    { z: 13, x: 4096, y: 2999 },
    { z: 14, x: 16383, y: 12345 },
  ];
  const encoded = encodeOceanSolidLeaves(leaves);
  expect(encoded.byteLength).toBe(8 + leaves.length * 9);
  expect(Array.from(encoded.subarray(0, 4))).toEqual([0x4f, 0x53, 0x4c, 0x31]);
  const dv = new DataView(encoded.buffer);
  expect(dv.getUint32(4, true)).toBe(leaves.length);
  // Check second record wire layout: offset 8 + 9 = 17 -> u8 z=4, u32 LE x=8, u32 LE y=7
  expect(encoded[17]).toBe(4);
  expect(dv.getUint32(18, true)).toBe(8);
  expect(dv.getUint32(22, true)).toBe(7);

  expect(decodeOceanSolidLeaves(encoded)).toEqual(leaves);

  // Validation failures
  expect(() => decodeOceanSolidLeaves(new Uint8Array(7))).toThrow(/Truncated/);
  const badMagic = encoded.slice();
  badMagic[3] = 0x32; // "OSL2"
  expect(() => decodeOceanSolidLeaves(badMagic)).toThrow(/magic/);
  expect(() => decodeOceanSolidLeaves(encoded.subarray(0, encoded.length - 1))).toThrow(
    /Truncated/,
  );
  const trailing = new Uint8Array(encoded.length + 1);
  trailing.set(encoded);
  expect(() => decodeOceanSolidLeaves(trailing)).toThrow(/Trailing/);

  const badCoord = encodeOceanSolidLeaves([{ z: 4, x: 15, y: 15 }]);
  new DataView(badCoord.buffer).setUint32(9, 16, true); // x = 16 >= 2^4
  expect(() => decodeOceanSolidLeaves(badCoord)).toThrow(/Invalid OSL1 leaf/);

  expect(() => encodeOceanSolidLeaves([{ z: 25, x: 0, y: 0 }])).toThrow(/zoom/);
  expect(() => encodeOceanSolidLeaves([{ z: 4, x: 16, y: 0 }])).toThrow(/x=16/);
  expect(() => encodeOceanSolidLeaves([{ z: 4, x: 0, y: -1 }])).toThrow(/y=-1/);
});

test("TIL3 WATER_OCEAN (subclass=1) encodes, decodes via til3-decoder, and meshes in WASM", async () => {
  const solid = encodeSolidOceanTileTil3("water");
  expect(tileMagic(solid)).toBe("TIL3");
  const decoded = decodeDisplayTile(solid);
  expect(decoded.codec).toBe("TIL3");
  expect(decoded.features.length).toBe(1);
  const feat = decoded.features[0]!;
  expect(feat.layerClass).toBe(TIL3_LAYER_CLASS.WATER);
  expect(feat.subclass).toBe(TIL3_SUBCLASS.water.OCEAN);
  expect(feat.layer).toBe("water");
  expect(feat.visualClass).toBe(1);
  expect(feat.geometry).toBe(3);
  expect(feat.parts.length).toBe(1);
  expect(Array.from(feat.parts[0]!)).toEqual([
    0,
    0,
    TILE_EXTENT,
    0,
    TILE_EXTENT,
    TILE_EXTENT,
    0,
    TILE_EXTENT,
    0,
    0,
  ]);

  // Verify Rust/WASM renderer natively meshes TIL3 WATER_OCEAN without errors.
  const rendererWasm = await import("../packages/renderer/pkg/atlas_renderer");
  const wasmBytes = await Bun.file(
    new URL("../packages/renderer/pkg/atlas_renderer_bg.wasm", import.meta.url),
  ).arrayBuffer();
  rendererWasm.initSync({ module: wasmBytes });
  const meshed = rendererWasm.mesh_tile(solid);
  expect(meshed.byteLength).toBeGreaterThan(0);
});

test("adaptive oceanTiles prunes open-ocean quadrant to solid leaf AND preserves a tiny 50 m island to z14", async () => {
  // Two adjacent z4 cells at y=7 (north of equator, lat ~0°..21.943°):
  //   (4, 8, 7): lon [0°, 22.5°] -> 100% pure open ocean
  //   (4, 9, 7): lon [22.5°, 45°] -> open ocean with a tiny ~50 m x 50 m island hole!
  const northLat = unproject(0, 7 / 16)[1]; // ~21.9430455334°
  const southLat = unproject(0, 8 / 16)[1]; // 0°
  const bounds: [number, number, number, number] = [0, southLat, 45, northLat];

  // 50 m x 50 m island around (33.75°, 11.0°): ~0.00045° wide & tall
  const islandLon = 33.75;
  const islandLat = 11.0;
  const halfDeg = 0.000225; // total width ~50 meters

  const ocean: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            rectRing(0, southLat, 45, northLat, true),
            // Hole (CW in lon/lat)
            rectRing(
              islandLon - halfDeg,
              islandLat - halfDeg,
              islandLon + halfDeg,
              islandLat + halfDeg,
              false,
            ),
          ],
        },
      },
    ],
  };

  const emitted = new Map<string, Uint8Array>();
  const solidLeaves: OceanSolidLeaf[] = [];

  await oceanTiles(
    ocean,
    { bounds, minZoom: 0, maxZoom: 14 },
    new AbortController().signal,
    async (block) => {
      emitted.set(block.key, block.bytes);
    },
    "water",
    {
      adaptive: true,
      minSolidZoom: 4,
      onSolidLeaf: (leaf) => solidLeaves.push(leaf),
    },
  );

  const solidSet = new Set(solidLeaves.map((l) => `${l.z}/${l.x}/${l.y}`));

  // (a) Open-ocean cell (4, 8, 7) MUST be pruned as a solid-ocean leaf at z4 with ZERO deeper children.
  expect(solidSet.has("4/8/7")).toBe(true);
  expect(emitted.has("tile/water/4/8/7")).toBe(true);
  expect(tileMagic(emitted.get("tile/water/4/8/7")!)).toBe("TIL3");
  for (const key of emitted.keys()) {
    const [, , zs, xs, ys] = key.split("/");
    const z = Number(zs),
      x = Number(xs),
      y = Number(ys);
    if (z > 4 && x >> (z - 4) === 8 && y >> (z - 4) === 7) {
      throw new Error(`Open-ocean leaf (4,8,7) leaked descendant tile ${key}`);
    }
  }

  // (b) Cell (4, 9, 7) containing the 50 m island MUST NOT be pruned at z4..z13,
  //     MUST subdivide all the way to z14, and MUST preserve the island hole at z14!
  const [iw, ih] = project(islandLon, islandLat);
  for (let z = 4; z <= 13; z++) {
    const ix = Math.floor(iw * 2 ** z);
    const iy = Math.floor(ih * 2 ** z);
    expect(solidSet.has(`${z}/${ix}/${iy}`)).toBe(false);
    expect(emitted.has(`tile/water/${z}/${ix}/${iy}`)).toBe(true);
  }
  const ix14 = Math.floor(iw * 2 ** 14);
  const iy14 = Math.floor(ih * 2 ** 14);
  const islandTile14 = emitted.get(`tile/water/14/${ix14}/${iy14}`);
  expect(islandTile14).toBeDefined();
  const decoded14 = decodeDisplayTile(islandTile14!);
  expect(decoded14.codec).toBe("TIL3");
  expect(decoded14.features.length).toBe(1);
  expect(decoded14.features[0]!.subclass).toBe(TIL3_SUBCLASS.water.OCEAN);
  expect(decoded14.features[0]!.parts.length).toBe(2); // outer ocean ring + 50 m island hole!

  // Center of 50 m island is dry land (not water); ~100 m away is water.
  expect(coversWaterTil3(islandTile14!, islandLon, islandLat, 14, ix14, iy14)).toBe(
    false,
  );
  expect(
    coversWaterTil3(islandTile14!, islandLon + 0.001, islandLat, 14, ix14, iy14),
  ).toBe(true);

  // Adaptive pruning keeps total emitted tiles tiny (~50 instead of 2,097,152!).
  expect(emitted.size).toBeLessThan(120);
  expect(solidLeaves.length).toBeGreaterThan(20);
});

test("adaptive oceanTiles handles seamless split-grid seams while rejecting notches, corners, and narrow gaps", async () => {
  const northLat = unproject(0, 7 / 16)[1];
  const southLat = unproject(0, 8 / 16)[1];
  const bounds: [number, number, number, number] = [0, southLat, 22.5, northLat];

  // 1. Two seamless split rectangles (mimicking water-polygons-split-4326 grid seam at lon=11.25°)
  const seamlessSplit: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: { type: "Polygon", coordinates: [rectRing(0, southLat, 11.25, northLat)] },
      },
      {
        type: "Feature",
        properties: {},
        geometry: { type: "Polygon", coordinates: [rectRing(11.25, southLat, 22.5, northLat)] },
      },
    ],
  };
  const seamlessLeaves: OceanSolidLeaf[] = [];
  const seamlessTiles: string[] = [];
  await oceanTiles(
    seamlessSplit,
    { bounds, minZoom: 4, maxZoom: 10 },
    new AbortController().signal,
    async (b) => {
      seamlessTiles.push(b.key);
    },
    "water",
    { adaptive: true, minSolidZoom: 4, onSolidLeaf: (l) => seamlessLeaves.push(l) },
  );
  expect(seamlessLeaves).toEqual([{ z: 4, x: 8, y: 7 }]);
  expect(seamlessTiles).toEqual(["tile/water/4/8/7"]);

  // 2. Two split rectangles separated by a tiny 50 m land channel at lon=11.25°..11.25045°
  const gappedSplit: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: { type: "Polygon", coordinates: [rectRing(0, southLat, 11.25, northLat)] },
      },
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [rectRing(11.25045, southLat, 22.5, northLat)],
        },
      },
    ],
  };
  const gappedLeaves: OceanSolidLeaf[] = [];
  await oceanTiles(
    gappedSplit,
    { bounds, minZoom: 4, maxZoom: 8 },
    new AbortController().signal,
    async () => {},
    "water",
    { adaptive: true, minSolidZoom: 4, onSolidLeaf: (l) => gappedLeaves.push(l) },
  );
  expect(gappedLeaves.some((l) => l.z === 4 && l.x === 8 && l.y === 7)).toBe(false);

  // 3. Diagonal triangle (all vertices on tile boundary, zero holes, NOT full tile!)
  const diagonalCorner: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, southLat],
              [22.5, southLat],
              [22.5, northLat],
              [0, southLat],
            ],
          ],
        },
      },
    ],
  };
  const diagLeaves: OceanSolidLeaf[] = [];
  await oceanTiles(
    diagonalCorner,
    { bounds, minZoom: 4, maxZoom: 7 },
    new AbortController().signal,
    async () => {},
    "water",
    { adaptive: true, minSolidZoom: 4, onSolidLeaf: (l) => diagLeaves.push(l) },
  );
  expect(diagLeaves.some((l) => l.z === 4 && l.x === 8 && l.y === 7)).toBe(false);
  // Lower-right sub-quadrants inside the ocean half CAN become solid leaves at deeper zooms.
  expect(diagLeaves.length).toBeGreaterThan(0);

  // 4. Tiny 50 m notch on west edge (no hole ring, just an edge indentation)
  const midLat = (southLat + northLat) / 2;
  const notchedEdge: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, southLat],
              [22.5, southLat],
              [22.5, northLat],
              [0, northLat],
              [0, midLat + 0.00045],
              [0.00045, midLat + 0.00045],
              [0.00045, midLat],
              [0, midLat],
              [0, southLat],
            ],
          ],
        },
      },
    ],
  };
  const notchLeaves: OceanSolidLeaf[] = [];
  await oceanTiles(
    notchedEdge,
    { bounds, minZoom: 4, maxZoom: 14 },
    new AbortController().signal,
    async () => {},
    "water",
    { adaptive: true, minSolidZoom: 4, onSolidLeaf: (l) => notchLeaves.push(l) },
  );
  expect(notchLeaves.some((l) => l.z === 4 && l.x === 8 && l.y === 7)).toBe(false);
});

test("adaptive oceanTiles tolerates ogr2ogr COORDINATE_PRECISION=9 rounding at high Arctic latitudes (83.5°–85°N)", async () => {
  const round9 = (v: number) => Number(v.toFixed(9));
  const west = round9(unproject(0 / 256, 0)[0]);
  const east = round9(unproject(1 / 256, 0)[0]);
  // Test z8/0/1..10 (covering ~83.49°N to ~84.93°N) where each tile polygon's
  // clipped coordinates are rounded to 9 decimal degrees (matching ogr2ogr).
  for (let ty = 1; ty <= 10; ty++) {
    const north = round9(unproject(0, ty / 256)[1]);
    const south = round9(unproject(0, (ty + 1) / 256)[1]);
    const bounds: [number, number, number, number] = [west, south, east, north];
    const roundedTileOcean: FeatureCollection<Polygon> = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [rectRing(west, south, east, north)],
          },
        },
      ],
    };
    const leaves: OceanSolidLeaf[] = [];
    const keys: string[] = [];
    await oceanTiles(
      roundedTileOcean,
      { bounds, minZoom: 8, maxZoom: 12 },
      new AbortController().signal,
      async (b) => {
        keys.push(b.key);
      },
      "water",
      {
        adaptive: true,
        minSolidZoom: 8,
        rootCell: { z: 8, x: 0, y: ty },
        onSolidLeaf: (l) => leaves.push(l),
      },
    );
    expect(leaves).toEqual([{ z: 8, x: 0, y: ty }]);
    expect(keys).toEqual([`tile/water/8/0/${ty}`]);
  }

  // Verify a tiny 50 m Arctic rock at ~84.8°N inside z8/0/2 is STILL never pruned!
  const north2 = round9(unproject(0, 2 / 256)[1]);
  const south2 = round9(unproject(0, 3 / 256)[1]);
  const midLon = (west + east) / 2;
  const midLat = (south2 + north2) / 2;
  const halfLat = 0.000225; // ~25 m half-height
  const halfLon = 0.0025; // ~25 m half-width at 84.8°N
  const arcticIsland: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            rectRing(west, south2, east, north2, true),
            rectRing(
              round9(midLon - halfLon),
              round9(midLat - halfLat),
              round9(midLon + halfLon),
              round9(midLat + halfLat),
              false,
            ),
          ],
        },
      },
    ],
  };
  const islandLeaves: OceanSolidLeaf[] = [];
  const islandKeys = new Set<string>();
  await oceanTiles(
    arcticIsland,
    { bounds: [west, south2, east, north2], minZoom: 8, maxZoom: 14 },
    new AbortController().signal,
    async (b) => {
      islandKeys.add(b.key);
    },
    "water",
    {
      adaptive: true,
      minSolidZoom: 8,
      rootCell: { z: 8, x: 0, y: 2 },
      onSolidLeaf: (l) => islandLeaves.push(l),
    },
  );
  expect(islandLeaves.some((l) => l.z === 8 && l.x === 0 && l.y === 2)).toBe(
    false,
  );
  const [iw, ih] = project(midLon, midLat);
  const ix14 = Math.floor(iw * 2 ** 14);
  const iy14 = Math.floor(ih * 2 ** 14);
  expect(islandKeys.has(`tile/water/14/${ix14}/${iy14}`)).toBe(true);
});

test("assembleOceanBasemap builds a valid ATLAS v4 archive with TIL3, TPK1 z14 packs, OSL1, zstd, and v4 Merkle trees", async () => {
  const dir = await mkdtemp("/tmp/atlas-ocean-basemap-");
  const outputPath = join(dir, "ocean-basemap.atlas");
  const workDir = join(dir, "work");

  // 3 adjacent z4 cells along row y=7:
  //   (4, 8, 7) [0°..22.5°]: pure open ocean -> solid leaf at z4
  //   (4, 9, 7) [22.5°..45°]: ocean with tiny 50 m island -> subdivided to z14 & TPK1 packed!
  //   (4, 10, 7) [45°..67.5°]: pure land (0 ocean polygons) -> skipped cleanly!
  // Also trigger adaptive oversized-chunk subdivision on (4, 9, 7) -> 4 z5 children!
  const northLat = unproject(0, 7 / 16)[1];
  const southLat = unproject(0, 8 / 16)[1];
  const bounds: [number, number, number, number] = [0, southLat, 67.5, northLat];

  const islandLon = 33.75;
  const islandLat = 11.0;
  const halfDeg = 0.000225;

  const syntheticWorld: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            rectRing(0, southLat, 45, northLat, true),
            rectRing(
              islandLon - halfDeg,
              islandLat - halfDeg,
              islandLon + halfDeg,
              islandLat + halfDeg,
              false,
            ),
          ],
        },
      },
    ],
  };

  const oceanSource = {
    url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
    sha256: "a".repeat(64),
    bytes: 907_000_000,
  };

  let simulatedOversizeOnce = false;
  const clipChunk = makeMemoryClipper(syntheticWorld, (bbox) => {
    // Force cell (4, 9, 7) full-res clip once to test adaptive z4 -> z5 subdivision fallback.
    if (
      !simulatedOversizeOnce &&
      bbox[0] > 20 &&
      bbox[0] < 23 &&
      bbox[2] > 44 &&
      bbox[2] < 46
    ) {
      simulatedOversizeOnce = true;
      return true;
    }
    return false;
  });

  const progressMessages: string[] = [];
  try {
    const result = await assembleOceanBasemap({
      oceanSource,
      outputPath,
      workDir,
      name: "Test Ocean & Coastlines (z0–14)",
      bounds,
      minZoom: 0,
      maxZoom: 14,
      clipChunk,
      progress: (m) => progressMessages.push(m),
    });

    expect(simulatedOversizeOnce).toBe(true);
    expect(result.outputPath).toBe(outputPath);
    expect(result.bytes).toBe(Bun.file(outputPath).size);
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.coastalTiles).toBeGreaterThan(0);
    expect(result.solidLeaves).toBeGreaterThan(0);
    expect(result.packedBlocks).toBeGreaterThan(0);
    expect(progressMessages.length).toBeGreaterThan(0);

    // Open with restricted browser map purposes (`["map", "labels"]`) to verify reader.ts `purposeOf("ocean/...") === "map"`.
    const reader = await new AtlasReader(
      new FileSource(Bun.file(outputPath)),
      undefined,
      { purposes: ["map", "labels"] },
    ).open();
    try {
      expect(reader.index.header.version).toBe(FORMAT_VERSION);
      expect(reader.index.header.flags & HEADER_FLAG_ZSTD_INDEX).toBe(
        HEADER_FLAG_ZSTD_INDEX,
      );
      const manifest = reader.index.manifest;
      expect(manifest.name).toBe("Test Ocean & Coastlines (z0–14)");
      expect(manifest.tileLayers).toEqual(["water"]);
      expect(manifest.capabilities).toEqual([
        "vector-rendering",
        "ocean-basemap",
      ]);
      expect(manifest.minZoom).toBe(0);
      expect(manifest.maxZoom).toBe(14);
      expect(manifest.bounds).toEqual(bounds);
      expect(manifest.source.sha256).toBe(oceanSource.sha256);
      expect(manifest.source.inputs).toEqual([oceanSource]);
      expect(manifest.tilePack).toEqual({ minZoom: 14, packSize: 4 });

      // Verify v4 family Merkle trees (`tile:water` and `ocean`) cryptographically.
      const waterFam = reader.family("tile:water");
      const oceanFam = reader.family("ocean");
      expect(waterFam).toBeDefined();
      expect(waterFam!.tilePack).toEqual({ minZoom: 14, packSize: 4 });
      expect(oceanFam).toBeDefined();
      expect(oceanFam!.blockPrefix).toBe("ocean/");
      const waterRoot = await reader.readFamilyRoot("tile:water");
      expect(waterRoot.pages.length).toBeGreaterThan(0);
      await reader.readFamilyPage("tile:water", 0, waterRoot);
      const oceanRoot = await reader.readFamilyRoot("ocean");
      expect(oceanRoot.pages.length).toBe(1);
      const oceanPage = await reader.readFamilyPage("ocean", 0, oceanRoot);
      expect(oceanPage.entries.map((e) => e.key)).toEqual([
        OCEAN_SOLID_LEAVES_KEY,
      ]);

      // Verify OSL1 solid leaves block reads cleanly under map purposes.
      const oslBytes = await reader.block(OCEAN_SOLID_LEAVES_KEY);
      const leaves = decodeOceanSolidLeaves(oslBytes);
      expect(leaves.length).toBe(result.solidLeaves);
      const leafKeys = new Set(leaves.map((l) => `${l.z}/${l.x}/${l.y}`));
      expect(leafKeys.has("4/8/7")).toBe(true);
      // Every solid leaf must have its corresponding tile/water/{z}/{x}/{y} block present & valid TIL3 WATER_OCEAN.
      for (const leaf of leaves) {
        expect(leaf.z).toBeGreaterThanOrEqual(4);
        expect(leaf.z).toBeLessThan(14);
        const tileBytes = await reader.block(
          `tile/water/${leaf.z}/${leaf.x}/${leaf.y}`,
        );
        const dec = decodeDisplayTile(tileBytes);
        expect(dec.codec).toBe("TIL3");
        expect(dec.features[0]!.subclass).toBe(TIL3_SUBCLASS.water.OCEAN);
      }

      // Coarse z0..z3 tiles exist and decode as TIL3 WATER_OCEAN.
      for (let z = 0; z <= 3; z++) {
        const tiles = await reader.tiles(z, 0, 2 ** z - 1, 0, 2 ** z - 1, [
          "water",
        ]);
        expect(tiles.length).toBeGreaterThan(0);
        const raw = await reader.block(tiles[0]!.key);
        const dec = decodeDisplayTile(raw);
        expect(dec.codec).toBe("TIL3");
        expect(dec.features[0]!.subclass).toBe(TIL3_SUBCLASS.water.OCEAN);
      }

      // Open-ocean z4 cell (4, 8, 7) has ZERO z14 tiles in the archive.
      const openOceanZ14 = await reader.tiles(
        14,
        8 * 1024,
        9 * 1024 - 1,
        7 * 1024,
        8 * 1024 - 1,
        ["water"],
      );
      expect(openOceanZ14.length).toBe(0);

      // Tiny 50 m island tile at z14 is stored inside a TPK1 4×4 pack and preserves the island hole!
      const [iw, ih] = project(islandLon, islandLat);
      const ix14 = Math.floor(iw * 2 ** 14);
      const iy14 = Math.floor(ih * 2 ** 14);
      const px = Math.floor(ix14 / 4);
      const py = Math.floor(iy14 / 4);
      const z14Blocks = await reader.tiles(14, ix14, ix14, iy14, iy14, [
        "water",
      ]);
      expect(z14Blocks.length).toBe(1);
      expect(z14Blocks[0]!.key).toBe(`tile/water/14/p/${px}/${py}`);

      // Verify both direct TPK1 unpack and transparent reader.block("tile/water/14/x/y") extraction.
      const packBytes = await reader.block(z14Blocks[0]!.key);
      expect(tileMagic(packBytes)).toBe("TPK1");
      const unpacked = unpackDisplayTilePack(packBytes, "water", 14, px, py);
      const matched = unpacked.find((t) => t.x === ix14 && t.y === iy14);
      expect(matched).toBeDefined();

      const directTile = await reader.block(`tile/water/14/${ix14}/${iy14}`);
      expect(directTile).toEqual(matched!.bytes);
      expect(coversWaterTil3(directTile, islandLon, islandLat, 14, ix14, iy14)).toBe(
        false,
      );
      expect(
        coversWaterTil3(directTile, islandLon + 0.001, islandLat, 14, ix14, iy14),
      ).toBe(true);
    } finally {
      reader.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("oceanChunkCells, clampOceanBounds, and buildOgrOceanClipArgs handle global, Europe, ±85°, and antimeridian bounds", async () => {
  expect(clampOceanBounds()).toEqual([-180, -85, 180, 85]);
  expect(clampOceanBounds([-190, -90, 190, 90])).toEqual([-180, -85, 180, 85]);
  expect(() => clampOceanBounds([10, 0, -10, 20])).toThrow(/Invalid/);
  expect(() => clampOceanBounds([0, 86, 10, 89])).toThrow(/Invalid/);

  const globalCells = oceanChunkCells([-180, -85, 180, 85], 4);
  expect(globalCells.length).toBe(256);
  for (const c of globalCells) {
    expect(c.bounds[0]).toBeGreaterThanOrEqual(-180);
    expect(c.bounds[2]).toBeLessThanOrEqual(180);
    expect(c.bounds[1]).toBeGreaterThanOrEqual(-85);
    expect(c.bounds[3]).toBeLessThanOrEqual(85);
    expect(c.bounds[0]).toBeLessThan(c.bounds[2]);
    expect(c.bounds[1]).toBeLessThan(c.bounds[3]);
  }

  const europeCells = oceanChunkCells([-12, 34, 46, 72], 4);
  expect(europeCells.length).toBe(16);
  for (const c of europeCells) {
    expect(c.bounds[0]).toBeGreaterThanOrEqual(-12);
    expect(c.bounds[2]).toBeLessThanOrEqual(46);
    expect(c.bounds[1]).toBeGreaterThanOrEqual(34);
    expect(c.bounds[3]).toBeLessThanOrEqual(72);
  }

  const args = buildOgrOceanClipArgs(
    "/data/water-polygons-split-4326.zip",
    "/tmp/out.geojson",
    [-12, 34, 46, 72],
    0.02,
  );
  expect(args[0]).toBe("ogr2ogr");
  expect(args).toContain(
    "/vsizip//data/water-polygons-split-4326.zip/water-polygons-split-4326/water_polygons.shp",
  );
  expect(args).toContain("-spat");
  expect(args).toContain("-clipsrc");
  expect(args).toContain("-simplify");
  expect(args).toContain("0.02");
  expect(args).toContain("-makevalid");

  await expect(
    buildOceanBasemap({
      oceanZipPath: "/nonexistent/water-polygons-split-4326.zip",
      oceanSource: { url: "https://example.test/o.zip", sha256: "b".repeat(64), bytes: 1 },
      outputPath: "/tmp/should-not-exist.atlas",
      workDir: "/tmp/should-not-exist-work",
      name: "Missing source",
    }),
  ).rejects.toThrow(/not found/);
});

test("assembleOceanBasemap handles land-only bounds cleanly and cleans up on abort", async () => {
  const dir = await mkdtemp("/tmp/atlas-ocean-edge-");
  const oceanSource = {
    url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
    sha256: "c".repeat(64),
    bytes: 12345,
  };
  const emptyClipper: OceanChunkClipper = async (_bbox, { signal }) => {
    signal.throwIfAborted();
    return {
      kind: "ok",
      data: { type: "FeatureCollection", features: [] },
      bytes: 0,
    };
  };

  try {
    const landOut = join(dir, "land-only.atlas");
    const landResult = await assembleOceanBasemap({
      oceanSource,
      outputPath: landOut,
      workDir: join(dir, "land-work"),
      name: "Land-only fixture",
      bounds: [6, 46, 10, 48],
      minZoom: 0,
      maxZoom: 8,
      clipChunk: emptyClipper,
    });
    expect(landResult.coastalTiles).toBe(0);
    expect(landResult.solidLeaves).toBe(0);
    expect(landResult.packedBlocks).toBe(0);
    expect(landResult.bytes).toBe(Bun.file(landOut).size);

    const reader = await new AtlasReader(
      new FileSource(Bun.file(landOut)),
      undefined,
      { purposes: ["map"] },
    ).open();
    try {
      expect(reader.index.manifest.capabilities).toEqual([
        "vector-rendering",
        "ocean-basemap",
      ]);
      expect(decodeOceanSolidLeaves(await reader.block(OCEAN_SOLID_LEAVES_KEY))).toEqual([]);
    } finally {
      reader.dispose();
    }

    // Abort mid-build cleans up partial files and leaves no output archive.
    const abortOut = join(dir, "aborted.atlas");
    const controller = new AbortController();
    let calls = 0;
    await expect(
      assembleOceanBasemap({
        oceanSource,
        outputPath: abortOut,
        workDir: join(dir, "abort-work"),
        name: "Aborted fixture",
        bounds: [-12, 34, 46, 72],
        minZoom: 0,
        maxZoom: 6,
        signal: controller.signal,
        clipChunk: async (bbox, opts) => {
          if (++calls === 2) controller.abort(new Error("cancelled"));
          return emptyClipper(bbox, opts);
        },
      }),
    ).rejects.toThrow();
    expect(await Bun.file(abortOut).exists()).toBe(false);
    expect(await Bun.file(abortOut + ".payload.part").exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
