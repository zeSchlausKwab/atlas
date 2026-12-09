import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { FeatureCollection, MultiPolygon, Polygon } from "geojson";
import { familyCatalog } from "../../format/src/families";
import {
  project,
  unproject,
  type Manifest,
} from "../../format/src/index";
import {
  encodeOceanSolidLeaves,
  OCEAN_SOLID_LEAVES_KEY,
  type OceanSolidLeaf,
} from "../../format/src/ocean-leaves";
import { encodeTpk1, type Tpk1TileSlot } from "../../format/src/tiles";
import type { InputBlock } from "../../format/src/writer";
import { normalizeOcean } from "../../provisioning/src/ocean-source";
import { runCompiler } from "../../provisioning/src/process";
import { oceanTiles } from "./ocean-tiles";
import { StreamWriter } from "./stream-writer";

export interface OceanBasemapOptions {
  oceanZipPath: string;
  oceanSource: { url: string; sha256: string; bytes: number };
  outputPath: string;
  workDir: string;
  name: string;
  bounds?: [number, number, number, number];
  minZoom?: number;
  maxZoom?: number;
  signal?: AbortSignal;
  progress?: (message: string) => void;
}

export interface OceanBasemapResult {
  outputPath: string;
  bytes: number;
  coastalTiles: number;
  solidLeaves: number;
  packedBlocks: number;
}

export type OceanChunkClipResult =
  | {
      kind: "ok";
      data: FeatureCollection<Polygon | MultiPolygon>;
      bytes: number;
    }
  | {
      kind: "oversized";
      bytes: number;
    };

export type OceanChunkClipper = (
  bbox: [number, number, number, number],
  options: {
    simplifyDegrees?: number;
    maxBytes?: number;
    signal: AbortSignal;
  },
) => Promise<OceanChunkClipResult>;

export interface AssembleOceanBasemapOptions
  extends Omit<OceanBasemapOptions, "oceanZipPath"> {
  clipChunk: OceanChunkClipper;
  /** Mercator cell zoom used to partition regional/global clipping (default `4`). */
  chunkZoom?: number;
  /** Minimum zoom at which non-leaf coastal tiles are packed into `4×4` `TPK1` blocks (default `14`). */
  packMinZoom?: number;
  /** Uncompressed chunk byte cap before adaptive sub-chunking into 4 child cells (default `128 MiB`). */
  maxChunkBytes?: number;
}

export interface OceanChunkCell {
  z: number;
  x: number;
  y: number;
  bounds: [number, number, number, number];
}

const DEFAULT_WORLD_BOUNDS: [number, number, number, number] = [
  -180, -85, 180, 85,
];
const MAX_MERCATOR_LAT = 85;
const DEFAULT_CHUNK_ZOOM = 4;
const DEFAULT_PACK_MIN_ZOOM = 14;
const DEFAULT_MAX_CHUNK_BYTES = 128 * 1024 * 1024;
const MAX_SUBDIVIDE_CHUNK_ZOOM = 7;
const INTERIOR_CLIP_PAD_DEGREES = 1e-4;
const SHA256_RE = /^[a-f0-9]{64}$/;

/** Clamp geographic bounds to valid Web Mercator ocean coverage `[-180, -85, 180, 85]`. */
export function clampOceanBounds(
  bounds?: readonly [number, number, number, number],
): [number, number, number, number] {
  const raw = bounds ?? DEFAULT_WORLD_BOUNDS;
  if (raw.length !== 4 || !raw.every(Number.isFinite)) {
    throw new Error("Ocean basemap bounds must contain 4 finite numbers");
  }
  const west = Math.max(-180, Math.min(180, raw[0]));
  const south = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, raw[1]));
  const east = Math.max(-180, Math.min(180, raw[2]));
  const north = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, raw[3]));
  if (west >= east || south >= north) {
    throw new Error(
      `Invalid ocean basemap bounds after ±85° clamping: [${west}, ${south}, ${east}, ${north}]`,
    );
  }
  return [west, south, east, north];
}

function cellGeoBounds(
  z: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const n = 2 ** z;
  const west = unproject(x / n, 0)[0];
  const east = unproject((x + 1) / n, 0)[0];
  const north = unproject(0, y / n)[1];
  const south = unproject(0, (y + 1) / n)[1];
  return [west, south, east, north];
}

function intersectBounds(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): [number, number, number, number] | null {
  const w = Math.max(a[0], b[0]);
  const s = Math.max(a[1], b[1]);
  const e = Math.min(a[2], b[2]);
  const n = Math.min(a[3], b[3]);
  if (w >= e || s >= n) return null;
  return [w, s, e, n];
}

/** Partition geographic `bounds` into disjoint Mercator cells at `chunkZoom` (default `z4`). */
export function oceanChunkCells(
  bounds: readonly [number, number, number, number],
  chunkZoom = DEFAULT_CHUNK_ZOOM,
): OceanChunkCell[] {
  if (!Number.isInteger(chunkZoom) || chunkZoom < 0 || chunkZoom > 12) {
    throw new Error(`Invalid ocean chunk zoom: ${chunkZoom}`);
  }
  const clamped = clampOceanBounds(bounds);
  const n = 2 ** chunkZoom;
  const nw = project(clamped[0], clamped[3]);
  const se = project(clamped[2], clamped[1]);
  const cx0 = Math.max(0, Math.min(n - 1, Math.floor(nw[0] * n)));
  const cx1 = Math.max(0, Math.min(n - 1, Math.floor(se[0] * n)));
  const cy0 = Math.max(0, Math.min(n - 1, Math.floor(nw[1] * n)));
  const cy1 = Math.max(0, Math.min(n - 1, Math.floor(se[1] * n)));
  const cells: OceanChunkCell[] = [];
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const clipped = intersectBounds(clamped, cellGeoBounds(chunkZoom, cx, cy));
      if (clipped) {
        cells.push({ z: chunkZoom, x: cx, y: cy, bounds: clipped });
      }
    }
  }
  return cells;
}

/** Build the `ogr2ogr` command line to clip `water-polygons-split-4326.zip` to `bbox`. */
export function buildOgrOceanClipArgs(
  oceanZipPath: string,
  outPath: string,
  bbox: readonly [number, number, number, number],
  simplifyDegrees?: number,
): string[] {
  const absPath = resolve(oceanZipPath);
  const srcDataset = absPath.toLowerCase().endsWith(".zip")
    ? `/vsizip/${absPath}/water-polygons-split-4326/water_polygons.shp`
    : absPath;
  const bboxStrings = bbox.map(String);
  return [
    "ogr2ogr",
    "-f",
    "GeoJSON",
    outPath,
    srcDataset,
    "-spat",
    ...bboxStrings,
    "-clipsrc",
    ...bboxStrings,
    ...(simplifyDegrees !== undefined && simplifyDegrees > 0
      ? ["-simplify", String(simplifyDegrees)]
      : []),
    "-makevalid",
    "-t_srs",
    "EPSG:4326",
    "-dim",
    "XY",
    "-lco",
    "COORDINATE_PRECISION=9",
  ];
}

function createOgrOceanClipper(
  oceanZipPath: string,
  workDir: string,
  progress: (message: string) => void,
): OceanChunkClipper {
  let seq = 0;
  return async (bbox, { simplifyDegrees, maxBytes, signal }) => {
    signal.throwIfAborted();
    if (!Bun.which("ogr2ogr")) {
      throw new Error(
        "Ocean basemap compilation needs GDAL (ogr2ogr) on the server",
      );
    }
    const outPath = join(
      workDir,
      `ocean-chunk-${process.pid}-${++seq}.geojson`,
    );
    try {
      await rm(outPath, { force: true });
      const args = buildOgrOceanClipArgs(
        oceanZipPath,
        outPath,
        bbox,
        simplifyDegrees,
      );
      await runCompiler(args, workDir, signal, (line) => {
        if (line.trim()) progress(`ogr2ogr: ${line.trim()}`);
      });
      signal.throwIfAborted();
      const file = Bun.file(outPath);
      if (!(await file.exists())) {
        return {
          kind: "ok",
          data: { type: "FeatureCollection", features: [] },
          bytes: 0,
        };
      }
      const bytes = file.size;
      if (maxBytes !== undefined && bytes > maxBytes) {
        return { kind: "oversized", bytes };
      }
      if (bytes === 0) {
        return {
          kind: "ok",
          data: { type: "FeatureCollection", features: [] },
          bytes: 0,
        };
      }
      const raw = await file.json();
      const data = normalizeOcean(raw);
      return { kind: "ok", data, bytes };
    } finally {
      await rm(outPath, { force: true });
    }
  };
}

interface PendingPack {
  key: string;
  z: number;
  px: number;
  py: number;
  slots: Tpk1TileSlot[];
  features: number;
}

/**
 * Assemble a standalone ATLAS v4 Ocean & Coastlines archive (`TIL3` `WATER_OCEAN`,
 * `TPK1` 4×4 packs at `z >= packMinZoom`, `OSL1` `ocean/solid-leaves`, `zstd` compression,
 * and v4 family Merkle trees) using an injectable chunk clipper.
 */
export async function assembleOceanBasemap(
  options: AssembleOceanBasemapOptions,
): Promise<OceanBasemapResult> {
  const signal = options.signal ?? new AbortController().signal;
  const progress = options.progress ?? (() => {});
  signal.throwIfAborted();

  const name = options.name.trim();
  if (!name) throw new Error("Ocean basemap name must not be empty");
  if (
    !options.oceanSource ||
    typeof options.oceanSource.url !== "string" ||
    !options.oceanSource.url.trim() ||
    !SHA256_RE.test(options.oceanSource.sha256) ||
    !Number.isSafeInteger(options.oceanSource.bytes) ||
    options.oceanSource.bytes < 0
  ) {
    throw new Error("Invalid oceanSource metadata");
  }

  const minZoom = options.minZoom ?? 0;
  const maxZoom = options.maxZoom ?? 14;
  if (
    !Number.isInteger(minZoom) ||
    !Number.isInteger(maxZoom) ||
    minZoom < 0 ||
    maxZoom > 18 ||
    minZoom > maxZoom
  ) {
    throw new Error(`Invalid ocean basemap zoom range: ${minZoom}..${maxZoom}`);
  }

  const bounds = clampOceanBounds(options.bounds);
  const chunkZoom = options.chunkZoom ?? DEFAULT_CHUNK_ZOOM;
  const packMinZoom = options.packMinZoom ?? DEFAULT_PACK_MIN_ZOOM;
  const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;

  await mkdir(options.workDir, { recursive: true });
  await mkdir(dirname(options.outputPath), { recursive: true });

  const writer = await new StreamWriter(
    options.outputPath,
    Number.MAX_SAFE_INTEGER,
    join(
      options.workDir,
      `ocean-basemap-${process.pid}-${Math.random().toString(16).slice(2)}.directory.part`,
    ),
  ).open();

  let coastalTiles = 0;
  let packedBlocks = 0;
  const solidLeafList: OceanSolidLeaf[] = [];
  let pendingSolidLeafKey: string | null = null;

  // Streaming TPK1 4×4 pack accumulator. When every chunk (including any dense
  // subdivided child up to MAX_SUBDIVIDE_CHUNK_ZOOM) satisfies `z <= packMinZoom - 2`,
  // every 4×4 pack lies completely inside one DFS subtree within one chunk (O(1) RAM).
  const pendingPacks = new Map<string, PendingPack>();
  const activePackKeyByZoom = new Map<number, string>();
  const streamPacksPerSubtree =
    Math.max(chunkZoom, MAX_SUBDIVIDE_CHUNK_ZOOM) <= packMinZoom - 2;

  const flushPack = async (packKey: string) => {
    const pack = pendingPacks.get(packKey);
    if (!pack) return;
    pendingPacks.delete(packKey);
    const bytes = encodeTpk1(pack.slots, 4);
    await writer.add({
      key: `tile/water/${pack.z}/p/${pack.px}/${pack.py}`,
      bytes,
      features: pack.features,
    });
    packedBlocks++;
  };

  const flushAllPacks = async () => {
    const keys = [...pendingPacks.keys()].sort();
    for (const k of keys) {
      await flushPack(k);
    }
    activePackKeyByZoom.clear();
  };

  const emitTile = async (tile: InputBlock) => {
    signal.throwIfAborted();
    const isSolidLeaf =
      pendingSolidLeafKey !== null && tile.key === pendingSolidLeafKey;
    pendingSolidLeafKey = null;

    if (!isSolidLeaf) {
      coastalTiles++;
    }

    const z = tile.z!;
    const x = tile.x!;
    const y = tile.y!;

    if (!isSolidLeaf && z >= packMinZoom) {
      const px = Math.floor(x / 4);
      const py = Math.floor(y / 4);
      const dx = x - px * 4;
      const dy = y - py * 4;
      const packKey = `${z}/${px}/${py}`;

      if (streamPacksPerSubtree) {
        const prevKey = activePackKeyByZoom.get(z);
        if (prevKey && prevKey !== packKey) {
          await flushPack(prevKey);
        }
        activePackKeyByZoom.set(z, packKey);
      }

      let pack = pendingPacks.get(packKey);
      if (!pack) {
        pack = { key: packKey, z, px, py, slots: [], features: 0 };
        pendingPacks.set(packKey, pack);
      }
      pack.slots.push({ dx, dy, bytes: tile.bytes });
      pack.features += tile.features ?? 1;
      return;
    }

    await writer.add(tile);
  };

  const padInteriorBounds = (
    cellBounds: readonly [number, number, number, number],
  ): [number, number, number, number] => [
    cellBounds[0] > bounds[0]
      ? Math.max(bounds[0], cellBounds[0] - INTERIOR_CLIP_PAD_DEGREES)
      : cellBounds[0],
    cellBounds[1] > bounds[1]
      ? Math.max(bounds[1], cellBounds[1] - INTERIOR_CLIP_PAD_DEGREES)
      : cellBounds[1],
    cellBounds[2] < bounds[2]
      ? Math.min(bounds[2], cellBounds[2] + INTERIOR_CLIP_PAD_DEGREES)
      : cellBounds[2],
    cellBounds[3] < bounds[3]
      ? Math.min(bounds[3], cellBounds[3] + INTERIOR_CLIP_PAD_DEGREES)
      : cellBounds[3],
  ];

  try {
    // 1. Coarse overview pass for z < chunkZoom (<= 85 tiles globally at z0..z3).
    const coarseMaxZoom = Math.min(maxZoom, chunkZoom - 1);
    if (minZoom <= coarseMaxZoom) {
      const coarseSimplify = 360 / (512 * 2 ** coarseMaxZoom) / 4;
      progress(
        `Ocean basemap: clipping coarse overview z${minZoom}–z${coarseMaxZoom}`,
      );
      let clipped = await options.clipChunk(bounds, {
        simplifyDegrees: coarseSimplify,
        maxBytes: maxChunkBytes,
        signal,
      });
      if (clipped.kind === "oversized") {
        clipped = await options.clipChunk(bounds, {
          simplifyDegrees: coarseSimplify * 4,
          maxBytes: maxChunkBytes,
          signal,
        });
      }
      if (clipped.kind === "oversized") {
        throw new Error(
          `Coarse ocean overview exceeds ${maxChunkBytes} bytes even after simplification`,
        );
      }
      if (clipped.data.features.length > 0) {
        await oceanTiles(
          clipped.data,
          { bounds, minZoom, maxZoom: coarseMaxZoom },
          signal,
          emitTile,
          "water",
          {
            tileFormat: "til3",
            adaptive: false,
          },
        );
      }
      progress(
        `Ocean basemap: coarse overview z${minZoom}–z${coarseMaxZoom} complete (${coastalTiles.toLocaleString("en-US")} tiles)`,
      );
    }

    // 2. Bounded per-cell adaptive quadtree tiling for z >= chunkZoom.
    if (maxZoom >= chunkZoom) {
      const cells = oceanChunkCells(bounds, chunkZoom);
      const minSolidZoom = Math.max(minZoom, chunkZoom);

      const processCell = async (
        cell: OceanChunkCell,
        label: string,
      ): Promise<void> => {
        signal.throwIfAborted();
        const clipBox = padInteriorBounds(cell.bounds);
        const clipped = await options.clipChunk(clipBox, {
          maxBytes: maxChunkBytes,
          signal,
        });

        if (clipped.kind === "oversized") {
          if (cell.z >= Math.min(maxZoom, MAX_SUBDIVIDE_CHUNK_ZOOM)) {
            throw new Error(
              `Ocean chunk z${cell.z}/${cell.x}/${cell.y} (${clipped.bytes} bytes) exceeds ${maxChunkBytes} byte limit`,
            );
          }
          progress(
            `Ocean basemap: subdividing dense chunk ${label} (${(clipped.bytes / 1024 ** 2).toFixed(1)} MiB -> z${cell.z + 1})`,
          );
          // Emit the single cell.z overview tile from a simplified clip before recursing to children.
          if (cell.z >= minZoom) {
            const simplified = await options.clipChunk(clipBox, {
              simplifyDegrees: 360 / (512 * 2 ** cell.z) / 4,
              maxBytes: maxChunkBytes,
              signal,
            });
            if (simplified.kind === "ok" && simplified.data.features.length > 0) {
              await oceanTiles(
                simplified.data,
                { bounds, minZoom: cell.z, maxZoom: cell.z },
                signal,
                emitTile,
                "water",
                {
                  tileFormat: "til3",
                  adaptive: false,
                  rootCell: { z: cell.z, x: cell.x, y: cell.y },
                },
              );
            }
          }
          for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const childX = cell.x * 2 + dx;
              const childY = cell.y * 2 + dy;
              const childBounds = intersectBounds(
                bounds,
                cellGeoBounds(cell.z + 1, childX, childY),
              );
              if (childBounds) {
                await processCell(
                  { z: cell.z + 1, x: childX, y: childY, bounds: childBounds },
                  `${label}/z${cell.z + 1}/${childX}/${childY}`,
                );
              }
            }
          }
          return;
        }

        if (clipped.data.features.length === 0) return;

        await oceanTiles(
          clipped.data,
          {
            bounds,
            minZoom: Math.max(minZoom, cell.z),
            maxZoom,
          },
          signal,
          emitTile,
          "water",
          {
            tileFormat: "til3",
            adaptive: true,
            minSolidZoom,
            rootCell: { z: cell.z, x: cell.x, y: cell.y },
            onSolidLeaf: (leaf) => {
              solidLeafList.push(leaf);
              pendingSolidLeafKey = `tile/water/${leaf.z}/${leaf.x}/${leaf.y}`;
            },
          },
        );

        if (streamPacksPerSubtree && cell.z <= packMinZoom - 2) {
          await flushAllPacks();
        }
      };

      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i]!;
        await processCell(
          cell,
          `${i + 1}/${cells.length} (z${cell.z}/${cell.x}/${cell.y})`,
        );
        progress(
          `Ocean basemap: chunk ${i + 1}/${cells.length} (z${cell.z}/${cell.x}/${cell.y}) · ${coastalTiles.toLocaleString("en-US")} coastal tiles, ${solidLeafList.length.toLocaleString("en-US")} solid leaves, ${packedBlocks.toLocaleString("en-US")} packed blocks`,
        );
      }
    }

    await flushAllPacks();

    // 3. Deduplicate and sort solid-ocean leaves deterministically, then encode OSL1.
    solidLeafList.sort((a, b) => a.z - b.z || a.y - b.y || a.x - b.x);
    const dedupedLeaves: OceanSolidLeaf[] = [];
    for (const leaf of solidLeafList) {
      const prev = dedupedLeaves[dedupedLeaves.length - 1];
      if (!prev || prev.z !== leaf.z || prev.x !== leaf.x || prev.y !== leaf.y) {
        dedupedLeaves.push(leaf);
      }
    }
    const solidLeafBytes = encodeOceanSolidLeaves(dedupedLeaves);
    await writer.add({
      key: OCEAN_SOLID_LEAVES_KEY,
      bytes: solidLeafBytes,
      features: dedupedLeaves.length,
    });

    // 4. Finalize ATLAS v4 archive with v4 family Merkle trees & zstd compression.
    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name,
      source: {
        url: options.oceanSource.url,
        sha256: options.oceanSource.sha256,
        attribution:
          "© OpenStreetMap contributors · ODbL (OSMData water polygons)",
        inputs: [
          {
            url: options.oceanSource.url,
            sha256: options.oceanSource.sha256,
            bytes: options.oceanSource.bytes,
          },
        ],
      },
      bounds,
      minZoom,
      maxZoom,
      tileLayers: ["water"],
      ...(packedBlocks > 0
        ? { tilePack: { minZoom: packMinZoom, packSize: 4 as const } }
        : {}),
      features: writer.featureCount("tile/"),
      featureCountKind: "tile-records",
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "ocean-basemap"],
      limitations: [
        "Standalone ocean and coastline display basemap compiled from assembled OSM water polygons.",
        "Open-ocean tiles use adaptive quadtree solid-ocean leaf pruning (OSL1); all coastlines and islands are retained to maxZoom.",
        "Coverage is clipped to ±85° latitude. Contains ocean display tiles only; no inland water, land, roads, routing, or search.",
      ],
    };
    manifest.families = familyCatalog(manifest);

    signal.throwIfAborted();
    const bytes = await writer.finish(manifest, async () => {
      signal.throwIfAborted();
    });
    progress(
      `Ocean basemap complete: ${(bytes / 1024 ** 2).toFixed(1)} MiB (${coastalTiles.toLocaleString("en-US")} coastal tiles, ${dedupedLeaves.length.toLocaleString("en-US")} solid leaves, ${packedBlocks.toLocaleString("en-US")} packed blocks)`,
    );

    return {
      outputPath: options.outputPath,
      bytes,
      coastalTiles,
      solidLeaves: dedupedLeaves.length,
      packedBlocks,
    };
  } catch (error) {
    await writer.abort();
    throw error;
  }
}

/**
 * Compile a standalone ATLAS v4 Ocean & Coastlines `.atlas` archive directly from
 * OSMData `water-polygons-split-4326.zip` using memory-bounded geographic chunking
 * and adaptive quadtree open-ocean pruning.
 */
export async function buildOceanBasemap(
  options: OceanBasemapOptions,
): Promise<OceanBasemapResult> {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  if (!options.oceanZipPath || !(await Bun.file(options.oceanZipPath).exists())) {
    throw new Error(`Ocean source file not found: ${options.oceanZipPath}`);
  }
  const progress = options.progress ?? (() => {});
  const clipChunk = createOgrOceanClipper(
    options.oceanZipPath,
    options.workDir,
    progress,
  );
  return assembleOceanBasemap({
    oceanSource: options.oceanSource,
    outputPath: options.outputPath,
    workDir: options.workDir,
    name: options.name,
    bounds: options.bounds,
    minZoom: options.minZoom,
    maxZoom: options.maxZoom,
    signal,
    progress,
    clipChunk,
  });
}
