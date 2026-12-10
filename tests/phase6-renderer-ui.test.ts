import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  initSync,
  mesh_tile,
} from "../packages/renderer/pkg/atlas_renderer";
import {
  createTileMesher,
  InlineTileMesher,
  WorkerTileMesher,
} from "../packages/renderer/src/mesher";
import {
  SharedMeshCache,
  TileScheduler,
} from "../packages/renderer/src/tile-scheduler";
import { MapLabels, SpatialBoxGrid } from "../packages/renderer/src/labels";
import {
  RasterCompositor,
  RasterPlane,
} from "../packages/renderer/src/raster";
import { FeatureOverlay } from "../packages/renderer/src/features";
import { BorderOverlay } from "../packages/renderer/src/borders";
import { ChatLayers } from "../apps/web/src/chat/layers";
import { MapInput } from "../packages/renderer/src/input";
import {
  BaseMap,
  clampWorldCenter,
} from "../packages/renderer/src/base-map";
import { CompositionMap } from "../packages/renderer/src/composition";
import { PAPER } from "../packages/renderer/src/style";
import type { Camera } from "../packages/renderer/src/camera";
import {
  clampSidebarWidth,
  setupWorkbenchLayout,
} from "../apps/web/src/map-workbench";
import { StyleControls } from "../apps/web/src/style";
import { awaitParallelRelays } from "../apps/web/src/client-composer";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage } from "../packages/format/src/writer";
import {
  project,
  type Block,
  type Manifest,
} from "../packages/format/src/index";
import type { MapFeature } from "../packages/features/src/index";
import type { OverlayFrame } from "../packages/renderer/src/overlays";

const ROOT = resolve(import.meta.dir, "..");
const WASM_PATH = resolve(ROOT, "packages/renderer/pkg/atlas_renderer_bg.wasm");

let wasmReady = false;
function ensureWasm() {
  if (wasmReady) return;
  const bytes = readFileSync(WASM_PATH);
  initSync({ module: bytes });
  wasmReady = true;
}

interface Til2Feature {
  cls: number;
  kind: 1 | 2 | 3; // 1=point, 2=line, 3=polygon
  height?: number;
  minHeight?: number;
  rings: Array<Array<[number, number]>>;
}

function encodeTil2(features: Til2Feature[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const push = (bytes: Uint8Array) => chunks.push(bytes);
  const u8 = (v: number) => push(new Uint8Array([v]));
  const u16 = (v: number) => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    push(b);
  };
  const u32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    push(b);
  };
  const f32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    push(b);
  };
  push(new TextEncoder().encode("TIL2"));
  u32(features.length);
  for (const f of features) {
    u8(f.cls);
    u8(f.kind);
    u16(f.rings.length);
    if (f.cls === 2) {
      const h = f.height ?? -1;
      const min = f.minHeight ?? 0;
      f32(h);
      f32(min);
      u8(h > 0 ? 1 : 0);
    }
    for (const ring of f.rings) {
      u32(ring.length);
      for (const [x, y] of ring) {
        u16(Math.round(Math.max(0, Math.min(1, x)) * 65535));
        u16(Math.round(Math.max(0, Math.min(1, y)) * 65535));
      }
    }
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function makeCamera(overrides: Partial<Camera> = {}): Camera {
  return {
    center: [0.5, 0.5],
    zoom: 12,
    width: 800,
    height: 600,
    pitch: 0,
    bearing: 0,
    ...overrides,
  };
}

function makeManifest(
  overrides: Partial<Omit<Manifest, "snapshot">> = {},
): Omit<Manifest, "snapshot"> {
  return {
    format: "atlas",
    version: 1,
    name: "Phase6 Test",
    bounds: [9.4, 47.0, 9.7, 47.3],
    minZoom: 8,
    maxZoom: 14,
    features: 10,
    peaks: 0,
    capabilities: ["vector-rendering", "map-labels", "boundary-rendering"],
    tileLayers: ["land", "water", "buildings", "roads", "railways", "peaks"],
    places: [],
    limitations: [],
    source: {
      url: "https://example.test/osm",
      sha256: "0".repeat(64),
      attribution: "© OpenStreetMap contributors",
    },
    ...overrides,
  };
}

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const rgb = [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ].map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("Phase 6.1 — WASM worker meshing & compact GPU packing", () => {
  test("mesh_tile produces compact MSH2 packed buffers and skips tile-border building walls", () => {
    ensureWasm();
    const interiorBuilding: Til2Feature = {
      cls: 2,
      kind: 3,
      height: 18,
      minHeight: 0,
      rings: [
        [
          [0.2, 0.2],
          [0.6, 0.2],
          [0.6, 0.6],
          [0.2, 0.6],
          [0.2, 0.2],
        ],
      ],
    };
    const borderClippedBuilding: Til2Feature = {
      cls: 2,
      kind: 3,
      height: 18,
      minHeight: 0,
      rings: [
        [
          [0.0, 0.0],
          [0.4, 0.0],
          [0.4, 0.4],
          [0.0, 0.4],
          [0.0, 0.0],
        ],
      ],
    };
    const road: Til2Feature = {
      cls: 4,
      kind: 2,
      rings: [
        [
          [0.1, 0.5],
          [0.9, 0.5],
        ],
      ],
    };

    const interiorPacked = mesh_tile(encodeTil2([interiorBuilding, road]));
    const borderPacked = mesh_tile(encodeTil2([borderClippedBuilding, road]));

    // Check MSH2 magic header, pass count (15), and 16-byte vertex stride
    expect(String.fromCharCode(...interiorPacked.slice(0, 4))).toBe("MSH2");
    const viewA = new DataView(
      interiorPacked.buffer,
      interiorPacked.byteOffset,
      interiorPacked.byteLength,
    );
    const viewB = new DataView(
      borderPacked.buffer,
      borderPacked.byteOffset,
      borderPacked.byteLength,
    );
    const passCount = viewA.getUint8(13);
    const vertexStride = viewA.getUint8(14);
    expect(passCount).toBe(15);
    expect(vertexStride).toBe(16);
    const vertsA = viewA.getUint32(8, true);
    const vertsB = viewB.getUint32(8, true);
    const PASS_BUILDINGS = 5;
    const PASS_BUILDING_EDGES = 6;
    const bldgIndicesA = viewA.getUint32(16 + PASS_BUILDINGS * 12 + 4, true);
    const bldgIndicesB = viewB.getUint32(16 + PASS_BUILDINGS * 12 + 4, true);
    const edgeIndicesA = viewA.getUint32(16 + PASS_BUILDING_EDGES * 12 + 4, true);
    const edgeIndicesB = viewB.getUint32(16 + PASS_BUILDING_EDGES * 12 + 4, true);

    expect(vertsA).toBeGreaterThan(0);
    // Border-clipped building touches x=0 and y=0 (2 of 4 walls omitted -> fewer wall + edge indices).
    expect(bldgIndicesB).toBeLessThan(bldgIndicesA);
    expect(edgeIndicesB).toBeLessThan(edgeIndicesA);
    expect(vertsB).toBeLessThan(vertsA);

    // Compact 16-byte vertex + u16 index payload stays well under legacy 28-byte non-indexed triangles.
    const totalIndicesA = Array.from({ length: passCount }, (_, i) =>
      viewA.getUint32(16 + i * 12 + 4, true),
    ).reduce((a, b) => a + b, 0);
    const legacyBytes = totalIndicesA * 28;
    const gpuBytes = interiorPacked.byteLength - (16 + passCount * 12);
    expect(gpuBytes).toBeLessThan(legacyBytes * 0.65);
  });

  test("WorkerTileMesher transfers buffers without detaching caller input and supports AbortSignal", async () => {
    const sentTransfers: ArrayBuffer[][] = [];
    class FakeWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      terminated = false;
      postMessage(msg: any, transfer?: Transferable[]) {
        sentTransfers.push((transfer ?? []) as ArrayBuffer[]);
        const out = new Uint8Array([0x4d, 0x53, 0x48, 0x31, 1, 2, 3, 4]);
        setTimeout(() => {
          if (!this.terminated) {
            this.onmessage?.({
              data: {
                id: msg.id,
                packed: out.buffer,
                byteOffset: 0,
                byteLength: out.byteLength,
              },
            } as MessageEvent);
          }
        }, 5);
      }
      terminate() {
        this.terminated = true;
      }
    }

    const mesher = new WorkerTileMesher({
      workerUrl: "/mesh-worker.js",
      WorkerCtor: FakeWorker as unknown as typeof Worker,
    });
    const cachedInput = new Uint8Array([10, 20, 30, 40]);
    const result = await mesher.mesh(cachedInput);
    expect(result.slice(0, 4)).toEqual(
      new Uint8Array([0x4d, 0x53, 0x48, 0x31]),
    );
    // Input buffer was copied for transfer so caller cache remains intact.
    expect(cachedInput.byteLength).toBe(4);
    expect(cachedInput[0]).toBe(10);
    expect(sentTransfers[0]!.length).toBe(1);
    expect(sentTransfers[0]![0]).not.toBe(cachedInput.buffer);

    // Abort mid-flight rejects with AbortError
    const ac = new AbortController();
    const pending = mesher.mesh(cachedInput, ac.signal);
    ac.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    mesher.destroy();

    // Inline fallback when Worker is undefined
    const origWorker = globalThis.Worker;
    (globalThis as any).Worker = undefined;
    try {
      const fallback = createTileMesher();
      expect(fallback).toBeInstanceOf(InlineTileMesher);
      fallback.destroy();
    } finally {
      if (origWorker === undefined) delete (globalThis as any).Worker;
      else (globalThis as any).Worker = origWorker;
    }
  });
});

describe("Phase 6.1 — TileScheduler prioritization, cancellation & SharedMeshCache", () => {
  test("TileScheduler prioritizes center tiles first and aborts in-flight prepare on pan away", async () => {
    const requestedOrder: string[] = [];
    const abortedKeys: string[] = [];

    const blocks: Block[] = [];
    for (let x = 0; x < 4; x++) {
      for (let y = 0; y < 4; y++) {
        blocks.push({
          key: `tile/land/2/${x}/${y}`,
          z: 2,
          x,
          y,
          offset: 0,
          length: 64,
          hash: "0".repeat(64),
          features: 1,
        });
      }
    }

    const fakeReader = {
      tilesCached: (
        _z: number,
        minX: number,
        maxX: number,
        minY: number,
        maxY: number,
      ) => ({
        complete: true,
        blocks: blocks.filter(
          (b) =>
            b.x! >= minX && b.x! <= maxX && b.y! >= minY && b.y! <= maxY,
        ),
      }),
      tiles: async () => blocks,
      block: async (key: string) => {
        requestedOrder.push(key);
        return new Uint8Array(16);
      },
    };

    const uploaded: string[] = [];
    const scheduler = new TileScheduler(
      fakeReader,
      {
        prepare: async (block, bytes, signal) => {
          return new Promise<Uint8Array>((resolve, reject) => {
            const t = setTimeout(() => resolve(bytes), 40);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                abortedKeys.push(block.key);
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        },
        upload: (b) => {
          uploaded.push(b.key);
          return 1000;
        },
        remove: () => {},
        show: () => {},
      },
      () => {},
      () => {},
      1024 * 1024,
    );

    // Viewport centered directly on tile (2/2/2): center (0.625, 0.625)
    scheduler.update({
      range: [2, 0, 3, 0, 3],
      layers: ["land"],
      bounds: [0.125, 0.125, 1.125, 1.125],
    });
    await Bun.sleep(5);

    expect(requestedOrder.length).toBeGreaterThan(2);
    // Center tile (2/2/2) must be scheduled first before perimeter tiles!
    expect(requestedOrder[0]).toBe("tile/land/2/2/2");

    // Pan viewport strictly to (0,0) so (2/2/2) & outer tiles leave viewport and abort mid-prepare
    scheduler.update({
      range: [2, 0, 0, 0, 0],
      layers: ["land"],
      bounds: [0, 0, 0.25, 0.25],
    });
    expect(abortedKeys).toContain("tile/land/2/2/2");

    scheduler.destroy();
    expect(uploaded.length).toBe(0);
  });

  test("SharedMeshCache enforces one unified budget across sources and resetGpu clears residency without deleting GL handles", async () => {
    const shared = new SharedMeshCache(4000);
    const removedA: string[] = [];
    const removedB: string[] = [];

    const makeBlock = (x: number, y: number): Block => ({
      key: `tile/land/2/${x}/${y}`,
      z: 2,
      x,
      y,
      offset: 0,
      length: 16,
      hash: "0".repeat(64),
      features: 1,
    });
    const makeSimpleReader = (b: Block) => ({
      tilesCached: (
        _z: number,
        minX: number,
        maxX: number,
        minY: number,
        maxY: number,
      ) => ({
        complete: true,
        blocks:
          b.x! >= minX && b.x! <= maxX && b.y! >= minY && b.y! <= maxY
            ? [b]
            : [],
      }),
      tiles: async () => [b],
      block: async () => new Uint8Array(16),
    });

    const schedA = new TileScheduler(
      makeSimpleReader(makeBlock(2, 2)),
      { upload: () => 2500, remove: (k) => removedA.push(k), show: () => {} },
      () => {},
      () => {},
      { cache: shared, prefix: "srcA::" },
    );
    const schedB = new TileScheduler(
      makeSimpleReader(makeBlock(2, 2)),
      { upload: () => 2500, remove: (k) => removedB.push(k), show: () => {} },
      () => {},
      () => {},
      { cache: shared, prefix: "srcB::" },
    );

    const viewOn = {
      range: [2, 2, 2, 2, 2] as [number, number, number, number, number],
      layers: ["land" as const],
      bounds: [0.5, 0.5, 0.75, 0.75] as [number, number, number, number],
    };
    const viewOff = {
      range: [2, 0, 0, 0, 0] as [number, number, number, number, number],
      layers: ["land" as const],
      bounds: [0, 0, 0.25, 0.25] as [number, number, number, number],
    };

    // Load & upload tile in A (2500 B), then release A's view so it is evictable
    schedA.update(viewOn);
    await Bun.sleep(10);
    schedA.update(viewOn);
    expect(shared.stats.bytes).toBe(2500);
    schedA.update(viewOff);

    // Load & upload tile in B (2500 B) -> total 5000 > 4000 budget -> evicts A's inactive mesh
    schedB.update(viewOn);
    await Bun.sleep(10);
    schedB.update(viewOn);
    expect(removedA).toContain("tile/land/2/2/2");
    expect(shared.stats.bytes).toBeLessThanOrEqual(4000);

    // resetGpu drops GPU residency without invoking backend.remove on lost GL handles
    shared.resetGpu();
    expect(shared.stats.entries).toBe(0);
    expect(shared.stats.bytes).toBe(0);
    expect(removedB).toEqual([]);

    schedA.destroy();
    schedB.destroy();
  });
});

describe("Phase 6.1 — SpatialBoxGrid & parallel label directory reads", () => {
  test("SpatialBoxGrid matches linear collision detection accurately", () => {
    const grid = new SpatialBoxGrid(64);
    const accepted: Array<[number, number, number, number]> = [];
    const linearCollides = (b: [number, number, number, number]) =>
      accepted.some(
        ([x0, y0, x1, y1]) =>
          !(b[2] <= x0 || b[0] >= x1 || b[3] <= y0 || b[1] >= y1),
      );
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    for (let i = 0; i < 350; i++) {
      const x = rand() * 800;
      const y = rand() * 600;
      const box: [number, number, number, number] = [x, y, x + 55, y + 16];
      const expected = linearCollides(box);
      expect(grid.collides(box)).toBe(expected);
      if (!expected) {
        grid.insert(box);
        accepted.push(box);
      }
    }
    expect(grid.size).toBe(accepted.length);
    expect(accepted.length).toBeGreaterThan(20);
  });

  test("MapLabels queries multiple label directory tiers in parallel", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const reader = {
      index: {
        manifest: {
          ...makeManifest({
            capabilities: ["vector-rendering", "map-labels"],
            minZoom: 12,
            maxZoom: 14,
            bounds: [-180, -85, 180, 85],
            labelZoom: 12,
          }),
          snapshot: "sha256:" + "b".repeat(64),
        },
        blocks: [],
        pages: [
          {
            prefix: "labels/roads/13",
            z: 12,
            x: 0,
            y: 0,
            count: 1,
            key: "index/labels/roads/13/12/0/0",
            offset: 0,
            length: 16,
            hash: "0".repeat(64),
          },
          {
            prefix: "labels/pois/13",
            z: 12,
            x: 0,
            y: 0,
            count: 1,
            key: "index/labels/pois/13/12/0/0",
            offset: 0,
            length: 16,
            hash: "0".repeat(64),
          },
        ],
      },
      offline: false,
      spatial: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(15);
        inFlight--;
        return [];
      },
    } as unknown as AtlasReader;

    const labels = new MapLabels(reader, () => {}, () => {});
    labels.roads = true;
    labels.pois = true;
    const fakeCtx = {
      save() {},
      restore() {},
      measureText: () => ({ width: 30 }),
      fillText() {},
      strokeText() {},
      beginPath() {},
      arc() {},
      fill() {},
      stroke() {},
    } as unknown as CanvasRenderingContext2D;

    labels.draw(
      fakeCtx,
      makeCamera({ zoom: 15 }),
      PAPER.labels,
      new SpatialBoxGrid(),
    );
    await Bun.sleep(45);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    labels.destroy();
  });
});

describe("Phase 6.1 — Single shared RasterCompositor & sparse raster range queries", () => {
  test("RasterCompositor shares one canvas across multiple RasterPlanes and sparse rasters report zero false missing errors", async () => {
    const manifest = makeManifest({
      bounds: [-180, -85, 180, 85],
      minZoom: 4,
      maxZoom: 4,
      capabilities: ["vector-rendering", "raster-rendering"],
      rasters: [
        {
          id: "relief",
          name: "Relief",
          version: 1,
          kind: "shaded-relief",
          crs: "EPSG:3857",
          matrix: "xyz",
          encoding: "png",
          tileSize: 256,
          minZoom: 4,
          maxZoom: 4,
          bounds: [-180, -85, 180, 85],
          source: {
            url: "https://example.test/dem",
            attribution: "Test DEM",
            license: "CC0",
          },
        },
      ],
    });
    const archive = await encodePackage(
      manifest,
      [
        {
          key: "raster/relief/4/8/5",
          z: 4,
          x: 8,
          y: 5,
          bytes: TINY_PNG,
        },
      ],
      { paged: true },
    );
    const reader = await new AtlasReader(
      new FileSource(new Blob([archive])),
    ).open();

    const inserted: any[] = [];
    const fakeOverlay = {
      before(el: any) {
        inserted.push(el);
      },
    } as unknown as HTMLCanvasElement;
    const origDocument = globalThis.document;
    (globalThis as any).document = {
      createElement() {
        return {
          className: "",
          width: 0,
          height: 0,
          style: {},
          setAttribute() {},
          remove() {},
          getContext: () => ({
            setTransform() {},
            clearRect() {},
            save() {},
            restore() {},
            beginPath() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            clip() {},
            drawImage() {},
            globalCompositeOperation: "source-over",
            globalAlpha: 1,
          }),
        };
      },
    };
    try {
      const compositor = new RasterCompositor(fakeOverlay);
      const errors: string[] = [];
      const planeA = new RasterPlane(
        reader,
        compositor,
        () => {},
        (e) => errors.push(e),
      );
      const planeB = new RasterPlane(
        reader,
        compositor,
        () => {},
        (e) => errors.push(e),
      );

      // Only ONE canvas inserted into DOM despite two RasterPlane instances
      expect(inserted.length).toBe(1);
      expect(inserted[0].className).toBe("raster-plane");

      // View an empty region far from tile (4/8/5) — sparse range query must NOT report false missing errors
      const emptyCam = makeCamera({
        center: [0.05, 0.05],
        zoom: 4,
        width: 256,
        height: 256,
      });
      compositor.beginFrame(emptyCam, 1);
      planeA.draw(
        emptyCam,
        1,
        0.7,
        { relief: { enabled: true, opacity: 0.7 } },
        false,
      );
      planeB.draw(
        emptyCam,
        1,
        0.7,
        { relief: { enabled: true, opacity: 0.7 } },
        false,
      );
      compositor.endFrame();
      await Bun.sleep(25);

      expect(errors).toEqual([]);
      expect(planeA.stats.missing).toBe(0);
      expect(planeA.stats.wanted).toBe(0);

      planeA.destroy();
      planeB.destroy();
      compositor.destroy();
      reader.dispose();
    } finally {
      if (origDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDocument;
    }
  });
});

describe("Phase 6.1 — worldProjector + viewport culling in FeatureOverlay, BorderOverlay & ChatLayers", () => {
  test("FeatureOverlay draws on-screen polygons and culls off-screen features completely", () => {
    const origPath2D = globalThis.Path2D;
    (globalThis as any).Path2D = class FakePath2D {
      moveTo() {}
      lineTo() {}
      closePath() {}
      arc() {}
    };
    try {
      const overlay = new FeatureOverlay();
      const vienna = [16.373, 48.208] as [number, number];
      const cam = makeCamera({
        center: project(vienna[0], vienna[1]),
        zoom: 14,
        width: 600,
        height: 600,
      });
      const makeCtx = () => {
        let fills = 0;
        let strokes = 0;
        const ctx = {
          save() {},
          restore() {},
          beginPath() {},
          fill() {
            fills++;
          },
          stroke() {
            strokes++;
          },
        } as unknown as CanvasRenderingContext2D;
        return { ctx, counts: () => ({ fills, strokes }) };
      };

      const nyFeature: MapFeature = {
        type: "Feature",
        id: "way/ny",
        bbox: [-74.01, 40.7, -74.0, 40.71],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-74.01, 40.7],
              [-74.0, 40.7],
              [-74.0, 40.71],
              [-74.01, 40.71],
              [-74.01, 40.7],
            ],
          ],
        },
        properties: { id: "way/ny", name: "NY", kind: "buildings", tags: {} },
      };
      overlay.features = [nyFeature];
      const offCtx = makeCtx();
      overlay.draw(offCtx.ctx, cam);
      expect(offCtx.counts()).toEqual({ fills: 0, strokes: 0 });

      const viennaFeature: MapFeature = {
        type: "Feature",
        id: "way/vienna",
        bbox: [16.372, 48.207, 16.374, 48.209],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [16.372, 48.207],
              [16.374, 48.207],
              [16.374, 48.209],
              [16.372, 48.209],
              [16.372, 48.207],
            ],
          ],
        },
        properties: {
          id: "way/vienna",
          name: "Vienna",
          kind: "buildings",
          tags: {},
        },
      };
      overlay.features = [viennaFeature];
      const onCtx = makeCtx();
      overlay.draw(onCtx.ctx, cam);
      expect(onCtx.counts()).toEqual({ fills: 1, strokes: 1 });
    } finally {
      if (origPath2D === undefined) delete (globalThis as any).Path2D;
      else (globalThis as any).Path2D = origPath2D;
    }
  });

  test("ChatLayers culls off-screen features via world bbox before projecting", () => {
    const origPath2D = globalThis.Path2D;
    (globalThis as any).Path2D = class FakePath2D {
      moveTo() {}
      lineTo() {}
      closePath() {}
      arc() {}
    };
    try {
      let registeredDraw: ((frame: OverlayFrame) => void) | undefined;
      const fakeMap = {
        overlays: {
          add(layer: { draw: (frame: OverlayFrame) => void }) {
            registeredDraw = layer.draw;
            return () => {};
          },
        },
        invalidate() {},
      } as any;
      const layers = new ChatLayers(fakeMap);
      layers.add(
        {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              id: "p1",
              geometry: { type: "Point", coordinates: [-74.006, 40.7128] },
              properties: { name: "NYC" },
            },
          ],
        },
        "NYC Points",
      );

      let draws = 0;
      const ctx = {
        save() {},
        restore() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        arc() {
          draws++;
        },
        fill() {
          draws++;
        },
        stroke() {
          draws++;
        },
        setLineDash() {},
        measureText: () => ({ width: 20 }),
        fillText() {
          draws++;
        },
        strokeText() {},
      } as unknown as CanvasRenderingContext2D;

      const makeFrame = (camera: Camera) =>
        ({ camera, ctx, style: PAPER }) as unknown as OverlayFrame;

      registeredDraw!(
        makeFrame(
          makeCamera({
            center: project(16.373, 48.208),
            zoom: 14,
            width: 600,
            height: 600,
          }),
        ),
      );
      expect(draws).toBe(0);

      registeredDraw!(
        makeFrame(
          makeCamera({
            center: project(-74.006, 40.7128),
            zoom: 14,
            width: 600,
            height: 600,
          }),
        ),
      );
      expect(draws).toBeGreaterThan(0);
      layers.destroy();
    } finally {
      if (origPath2D === undefined) delete (globalThis as any).Path2D;
      else (globalThis as any).Path2D = origPath2D;
    }
  });

  test("BorderOverlay uses worldProjector and viewport culling", () => {
    const src = readFileSync(
      resolve(ROOT, "packages/renderer/src/borders.ts"),
      "utf8",
    );
    expect(src).toContain("worldProjector");
    expect(src).toContain("cameraBounds");
    expect(BorderOverlay).toBeDefined();
  });
});

describe("Phase 6.1 — BaseMap pole clamping, 3D composition & WebGL context recovery", () => {
  test("clampWorldCenter clamps world-Y away from Mercator poles and keeps X in [0, 1]", () => {
    expect(clampWorldCenter([-0.5, -0.2])).toEqual([0, 0.001]);
    expect(clampWorldCenter([1.5, 1.2])).toEqual([1, 0.999]);
    expect(clampWorldCenter([0.42, 0.35])).toEqual([0.42, 0.35]);
    expect(clampWorldCenter([Number.NaN, Number.POSITIVE_INFINITY])).toEqual([
      0.5, 0.5,
    ]);
  });

  test("CompositionMap inherits BaseMap, keeps extrude: true in 3D, and recovers cleanly from webglcontextlost/restored", () => {
    expect(Object.getPrototypeOf(CompositionMap)).toBe(BaseMap);

    let restoredCalls = 0;
    let onContextRestoredCalls = 0;
    let invalidateCalls = 0;
    let resetGpuCalls = 0;
    let sceneNotified: any = null;

    const fakeMap = Object.create(CompositionMap.prototype) as any;
    fakeMap.dead = false;
    fakeMap.contextLost = false;
    fakeMap.frame = 0;
    fakeMap.animFrame = 0;
    fakeMap.scene = {
      pitch: 0,
      bearing: 0,
      extrude: false,
      fallbackHeight: 12,
      heightScale: 1,
      shading: 0.8,
    };
    fakeMap.tileIds = new Map([["src::tile/land/12/1/1", 1]]);
    fakeMap.nextTileId = 2;
    fakeMap.sharedMeshes = {
      resetGpu: () => {
        resetGpuCalls++;
      },
    };
    fakeMap.renderer = {
      restore: () => {
        restoredCalls++;
      },
    };
    fakeMap.onSceneChange = (s: any) => {
      sceneNotified = s;
    };
    fakeMap.onContextRestored = () => {
      onContextRestoredCalls++;
    };
    fakeMap.invalidate = () => {
      invalidateCalls++;
    };
    fakeMap.cancelAnimation = () => {};

    // 3D extrusion MUST stay enabled in CompositionMap!
    fakeMap.setScene({
      pitch: 50,
      bearing: -20,
      extrude: true,
      fallbackHeight: 15,
      heightScale: 1.2,
      shading: 0.75,
    });
    expect(fakeMap.scene.extrude).toBe(true);
    expect(fakeMap.scene.pitch).toBe(50);
    expect(sceneNotified?.extrude).toBe(true);

    // WebGL context loss & restoration recovery
    let prevented = false;
    fakeMap.handleContextLost({
      preventDefault() {
        prevented = true;
      },
    } as Event);
    expect(prevented).toBe(true);
    expect(fakeMap.contextLost).toBe(true);

    fakeMap.handleContextRestored();
    expect(restoredCalls).toBe(1);
    expect(resetGpuCalls).toBe(1);
    expect(onContextRestoredCalls).toBe(1);
    expect(fakeMap.tileIds.size).toBe(0);
    expect(fakeMap.contextLost).toBe(false);
    expect(invalidateCalls).toBeGreaterThan(0);
  });
});

describe("Phase 6.2 — MapInput gestures (touch rotate/tilt, dblclick zoom, pan inertia)", () => {
  function makeCanvasMock() {
    const listeners = new Map<string, Array<(e: any) => void>>();
    const canvas = {
      addEventListener: (type: string, fn: (e: any) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener: () => {},
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      focus: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    } as unknown as HTMLCanvasElement;
    const emit = (type: string, event: any) => {
      const payload = {
        preventDefault() {},
        button: 0,
        pointerType: "touch",
        ...event,
      };
      for (const fn of listeners.get(type) ?? []) fn(payload);
    };
    return { canvas, emit };
  }

  test("two-finger twist rotates bearing and two-finger vertical drag tilts pitch", () => {
    const { canvas, emit } = makeCanvasMock();
    const orbits: Array<[number, number]> = [];
    const input = new MapInput(canvas, {
      pan: () => {},
      orbit: (x, y) => orbits.push([x, y]),
      zoom: () => {},
      click: () => {},
      command: () => {},
    });

    emit("pointerdown", { pointerId: 1, clientX: 100, clientY: 200 });
    emit("pointerdown", { pointerId: 2, clientX: 200, clientY: 200 });
    emit("pointermove", { pointerId: 1, clientX: 115, clientY: 165 });
    emit("pointermove", { pointerId: 2, clientX: 185, clientY: 235 });
    expect(orbits.some(([dx]) => Math.abs(dx) > 5)).toBe(true);

    emit("pointerup", { pointerId: 1, clientX: 115, clientY: 165 });
    emit("pointerup", { pointerId: 2, clientX: 185, clientY: 235 });
    orbits.length = 0;

    emit("pointerdown", { pointerId: 3, clientX: 100, clientY: 300 });
    emit("pointerdown", { pointerId: 4, clientX: 220, clientY: 300 });
    emit("pointermove", { pointerId: 3, clientX: 100, clientY: 250 });
    emit("pointermove", { pointerId: 4, clientX: 220, clientY: 250 });
    expect(orbits.some(([, dy]) => Math.abs(dy) > 10)).toBe(true);
    input.destroy();
  });

  test("double-click calls smoothZoom (+1 normal, -1 with Shift)", () => {
    const { canvas, emit } = makeCanvasMock();
    const smoothZooms: Array<[number, number, number]> = [];
    const input = new MapInput(canvas, {
      pan: () => {},
      orbit: () => {},
      zoom: () => {},
      smoothZoom: (d, x, y) => smoothZooms.push([d, x, y]),
      click: () => {},
      command: () => {},
    });

    emit("dblclick", { clientX: 320, clientY: 240, shiftKey: false });
    emit("dblclick", { clientX: 320, clientY: 240, shiftKey: true });
    // MapInput converts client coordinates to viewport-center-relative offsets (320-400=-80, 240-300=-60)
    expect(smoothZooms).toEqual([
      [1, -80, -60],
      [-1, -80, -60],
    ]);
    input.destroy();
  });

  test("fast flick emits smooth RAF inertia without breaking synchronous mouse drag delta", async () => {
    const { canvas, emit } = makeCanvasMock();
    const pans: Array<[number, number]> = [];
    const rafQueue: Array<(t: number) => void> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    (globalThis as any).cancelAnimationFrame = () => {};

    try {
      const input = new MapInput(canvas, {
        pan: (x, y) => pans.push([x, y]),
        orbit: () => {},
        zoom: () => {},
        click: () => {},
        command: () => {},
      });

      emit("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 100,
        clientY: 100,
      });
      emit("pointermove", {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 120,
        clientY: 110,
      });
      await Bun.sleep(10);
      emit("pointermove", {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 160,
        clientY: 130,
      });
      emit("pointerup", {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 160,
        clientY: 130,
      });
      expect(pans.at(-1)).toEqual([40, 20]);

      expect(rafQueue.length).toBeGreaterThan(0);
      rafQueue.shift()!(performance.now() + 16);
      expect(pans.length).toBeGreaterThan(2);
      input.destroy();
    } finally {
      if (origRaf === undefined) delete (globalThis as any).requestAnimationFrame;
      else (globalThis as any).requestAnimationFrame = origRaf;
      if (origCancelRaf === undefined)
        delete (globalThis as any).cancelAnimationFrame;
      else (globalThis as any).cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe("Phase 6.2 — Modular CSS, WCAG contrast, HTML workbench, compass & parallel relays", () => {
  test("CSS modular split preserves host styles.css import and satisfies WCAG AA contrast and >= 11px font sizes", () => {
    const stylesCss = readFileSync(
      resolve(ROOT, "apps/shared/styles.css"),
      "utf8",
    );
    const tokensCss = readFileSync(
      resolve(ROOT, "apps/shared/tokens.css"),
      "utf8",
    );
    const clientCss = readFileSync(
      resolve(ROOT, "apps/shared/client.css"),
      "utf8",
    );
    const hostCss = readFileSync(resolve(ROOT, "apps/shared/host.css"), "utf8");

    expect(stylesCss).toContain('@import "./tokens.css";');
    expect(stylesCss).toContain('@import "./host.css";');
    expect(hostCss.length).toBeGreaterThan(5000);
    expect(clientCss.length).toBeGreaterThan(15000);

    // Host Console classes loaded via /styles.css (tokens.css + host.css) must remain present
    const hostBundle = `${tokensCss}\n${hostCss}`;
    expect(hostBundle).toContain(".section-heading");
    expect(hostBundle).toContain(".plugin-identity");
    // No duplicate .confirm-dialog ruleset in client.css
    expect(clientCss.match(/^\.confirm-dialog\s*\{/gm)?.length).toBe(1);
    // Shared Host Console classes remain available via /styles.css (tokens.css + host.css)
    const hostBundleCss = `${tokensCss}\n${hostCss}`;
    expect(hostBundleCss).toContain(".section-heading");
    expect(hostBundleCss).toContain(".plugin-identity");
    // No duplicate .confirm-dialog blocks in client.css
    expect(clientCss.match(/^\.confirm-dialog\s*\{/gm)?.length).toBe(1);

    const paperHex = tokensCss.match(/--paper:\s*(#[0-9a-fA-F]{6})/)?.[1];
    const mutedHex = tokensCss.match(/--muted:\s*(#[0-9a-fA-F]{6})/)?.[1];
    expect(paperHex).toBe("#f3f1e9");
    expect(mutedHex).toBeDefined();
    expect(contrastRatio(mutedHex!, paperHex!)).toBeGreaterThanOrEqual(4.5);

    const tinyMatches = [
      ...(tokensCss.match(/font-size:\s*([0-9]|10)px/g) ?? []),
      ...(clientCss.match(/font-size:\s*([0-9]|10)px/g) ?? []),
      ...(tokensCss.match(/font:[^;\n]*\b([0-9]|10)px\b/g) ?? []),
      ...(clientCss.match(/font:[^;\n]*\b([0-9]|10)px\b/g) ?? []),
    ];
    expect(tinyMatches).toEqual([]);
  });

  test("index.html, compose.html, sw.js & build-web.ts wire modular CSS, mesh-worker, dismissible banners, compass & purge dialog", () => {
    const indexHtml = readFileSync(resolve(ROOT, "apps/web/index.html"), "utf8");
    const composeHtml = readFileSync(
      resolve(ROOT, "apps/web/compose.html"),
      "utf8",
    );
    const swJs = readFileSync(resolve(ROOT, "apps/web/sw.js"), "utf8");
    const buildWeb = readFileSync(
      resolve(ROOT, "scripts/build-web.ts"),
      "utf8",
    );

    expect(indexHtml).toContain('href="./tokens.css"');
    expect(indexHtml).toContain('href="./client.css"');
    expect(indexHtml).not.toContain('href="/styles.css"');
    expect(indexHtml).not.toContain('href="./styles.css"');
    expect(composeHtml).toContain('href="./tokens.css"');
    expect(composeHtml).toContain('href="./client.css"');

    expect(swJs).toContain('"/tokens.css"');
    expect(swJs).toContain('"/client.css"');
    expect(swJs).toContain('"/mesh-worker.js"');
    expect(buildWeb).toContain('"mesh-worker"');
    expect(buildWeb).toContain('"apps/shared/tokens.css"');
    expect(buildWeb).toContain('"apps/shared/client.css"');

    expect(indexHtml).toMatch(
      /<div>\s*<dt>Source geometry<\/dt>\s*<dd id="bytes-features">0 KB<\/dd>\s*<\/div>\s*<div>\s*<dt>AI scene<\/dt>\s*<dd id="bytes-ai-scene">0 KB<\/dd>\s*<\/div>/,
    );

    expect(indexHtml).toContain('class="map-banner-stack"');
    expect(indexHtml).toContain('id="error-dismiss"');
    expect(indexHtml).toContain('id="pick-dismiss"');
    expect(indexHtml).toContain('id="reset-view"');
    expect(indexHtml).toContain('id="purge-caches-dialog"');
    expect(indexHtml).toContain('id="purge-confirm"');
    expect(indexHtml).toContain('id="purge-cancel"');
    expect(indexHtml).toContain('id="single-raster-controls"');

    expect(indexHtml).not.toContain("Composition uses 2D geometry");
    expect(indexHtml).not.toContain("Client composer");
  });

  test("clampSidebarWidth & setupWorkbenchLayout toggle sidebar/inspector cleanly across 390px, 768px, 1280px, and 1700px", () => {
    expect(clampSidebarWidth(100, 1280)).toBe(280);
    expect(clampSidebarWidth(900, 1700)).toBe(640);
    expect(clampSidebarWidth(500, 768)).toBe(422);

    const makeEl = (id: string) => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(e: any) => void>>();
      return {
        id,
        hidden: false,
        dataset: {} as Record<string, string>,
        classList: {
          add() {},
          remove() {},
        },
        style: { setProperty() {} },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        addEventListener: (type: string, fn: (e: any) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        click: () => {
          for (const fn of listeners.get("click") ?? []) fn({});
        },
      };
    };

    for (const width of [390, 768, 1280, 1700]) {
      const elements = new Map<string, ReturnType<typeof makeEl>>();
      for (const id of [
        "toggle-sidebar",
        "close-sidebar",
        "map-open-sidebar",
        "toggle-inspector",
        "close-inspector",
        "sidebar-resizer",
        "drawer-backdrop",
        "open-composer",
      ])
        elements.set(id, makeEl(id));

      const body = makeEl("body");
      const docElement = makeEl("html");
      const winListeners = new Map<string, Array<(e: any) => void>>();

      const origDoc = globalThis.document;
      const origWin = globalThis.window;
      const origLS = globalThis.localStorage;
      (globalThis as any).localStorage = {
        getItem: () => null,
        setItem: () => {},
      };
      (globalThis as any).document = {
        body,
        documentElement: docElement,
        getElementById: (id: string) => elements.get(id) ?? null,
        dispatchEvent: () => true,
      };
      (globalThis as any).window = {
        innerWidth: width,
        addEventListener: (type: string, fn: (e: any) => void) => {
          const list = winListeners.get(type) ?? [];
          list.push(fn);
          winListeners.set(type, list);
        },
      };

      try {
        setupWorkbenchLayout();
        expect(body.dataset.sidebar).toBe(width <= 1023 ? "closed" : "open");
        expect(body.dataset.inspector).toBe("closed");

        elements.get("toggle-sidebar")!.click();
        expect(body.dataset.sidebar).toBe(width <= 1023 ? "open" : "closed");

        elements.get("toggle-inspector")!.click();
        expect(body.dataset.inspector).toBe("open");
        if (width <= 1023) expect(body.dataset.sidebar).toBe("closed");

        for (const fn of winListeners.get("keydown") ?? [])
          fn({ key: "Escape" });
        expect(body.dataset.inspector).toBe("closed");
      } finally {
        if (origDoc === undefined) delete (globalThis as any).document;
        else (globalThis as any).document = origDoc;
        if (origWin === undefined) delete (globalThis as any).window;
        else (globalThis as any).window = origWin;
        if (origLS === undefined) delete (globalThis as any).localStorage;
        else (globalThis as any).localStorage = origLS;
      }
    }
  });

  test("StyleControls interactive compass hides when aligned, rotates with bearing, and smoothly resets on click", () => {
    const elements = new Map<string, any>();
    const makeEl = (id: string) => {
      const attrs = new Map<string, string>();
      const e = {
        id,
        hidden: false,
        checked: false,
        value: "",
        textContent: "",
        dataset: {} as Record<string, string>,
        style: { transform: "" },
        onclick: null as null | (() => void),
        onchange: null as null | ((ev: any) => void),
        oninput: null as null | ((ev: any) => void),
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
      };
      elements.set(id, e);
      return e;
    };
    for (const id of [
      "scene-demo",
      "scene-flat",
      "reset-view",
      "scene-extrude",
      "style-export",
      "style-import",
      "style-file",
      "style-status",
      "scene-orientation",
      "scene-badge",
    ])
      makeEl(id);
    const compassEl = makeEl("compass-inner");

    const smoothResets: boolean[] = [];
    const fakeMap: any = {
      zoom: 14,
      setStyle() {},
      setScene() {},
      resetViewSmooth(resetExtrude: boolean) {
        smoothResets.push(resetExtrude);
      },
    };

    const origDoc = globalThis.document;
    const origLS = globalThis.localStorage;
    (globalThis as any).localStorage = { getItem: () => null, setItem: () => {} };
    (globalThis as any).document = {
      getElementById: (id: string) => elements.get(id) ?? makeEl(id),
      querySelectorAll: () => [],
      querySelector: (sel: string) => (sel === ".compass" ? compassEl : null),
      dispatchEvent: () => true,
    };
    try {
      const ctrl = new StyleControls(() => fakeMap);
      expect(elements.get("reset-view")!.hidden).toBe(true);

      ctrl.receiveScene({
        pitch: 45,
        bearing: 30,
        extrude: true,
        fallbackHeight: 12,
        heightScale: 1,
        shading: 0.8,
      });
      expect(elements.get("reset-view")!.hidden).toBe(false);
      expect(compassEl.style.transform).toBe("rotate(-30deg)");

      elements.get("reset-view")!.onclick!();
      expect(smoothResets).toEqual([false]);

      elements.get("scene-flat")!.onclick!();
      expect(smoothResets).toEqual([false, true]);
    } finally {
      if (origDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDoc;
      if (origLS === undefined) delete (globalThis as any).localStorage;
      else (globalThis as any).localStorage = origLS;
    }
  });

  test("awaitParallelRelays finishes promptly when one relay responds and another hangs (no 15s serial stall)", async () => {
    const start = performance.now();
    const res = await awaitParallelRelays(
      [
        async () => {
          await Bun.sleep(15);
          return "fast-relay";
        },
        () => new Promise<string>(() => {}),
      ],
      { graceMs: 60, timeoutMs: 2_000 },
    );
    const elapsed = performance.now() - start;
    expect(res.fulfilled).toEqual(["fast-relay"]);
    expect(res.timedOut).toBe(false);
    expect(elapsed).toBeLessThan(500);

    const start2 = performance.now();
    const allHanging = await awaitParallelRelays(
      [() => new Promise(() => {}), () => new Promise(() => {})],
      { graceMs: 50, timeoutMs: 80 },
    );
    expect(allHanging.timedOut).toBe(true);
    expect(performance.now() - start2).toBeLessThan(400);
  });

  test("client-composer exposes ↓ priority button, incremental card DOM updates, and debounced replaceState", () => {
    const src = readFileSync(
      resolve(ROOT, "apps/web/src/client-composer.ts"),
      "utf8",
    );
    expect(src).toContain("Lower priority of");
    expect(src).toContain("Raise priority of");
    expect(src).toContain("composition-priority-buttons");
    expect(src).toContain("SAVE_DEBOUNCE_MS");
    expect(src).toContain("awaitParallelRelays");
    expect(src).not.toContain('el("sources").replaceChildren()');
  });
});
