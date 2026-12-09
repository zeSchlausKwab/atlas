import geojsonvt from "geojson-vt";
import type { FeatureCollection, Polygon, MultiPolygon } from "geojson";
import { project, TILE_EXTENT, type Manifest } from "../../format/src/index";
import type { OceanSolidLeaf } from "../../format/src/ocean-leaves";
import {
  encodeTil3,
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  type Til3FeatureInput,
} from "../../format/src/tiles";
import type { InputBlock } from "../../format/src/writer";
import { selectedCell } from "../../offline/src/geometry";
import { encodeTile } from "./tile-codec";
import { compactDisplayTile } from "./display-tile";

export interface OceanTilesOptions {
  /** Tile encoding format: `"til2"` for legacy callers (`BlockSpool`/`WaterPatchWriter`),
   *  `"til3"` for native `TIL3` (`CLASS_WATER = 1`, `WATER_OCEAN = 1`).
   *  Defaults to `"til3"` when `adaptive` is enabled, otherwise `"til2"`. */
  tileFormat?: "til2" | "til3";
  /** Enable adaptive quadtree pruning of verified 100% solid-ocean tiles. */
  adaptive?: boolean;
  /** Minimum zoom at which a verified solid-ocean tile may become a leaf and stop recursing.
   *  Clamped to `>= manifest.minZoom`; defaults to `Math.max(manifest.minZoom, 4)`. */
  minSolidZoom?: number;
  /** Called immediately before emitting each verified solid-ocean leaf tile. */
  onSolidLeaf?: (leaf: OceanSolidLeaf) => void;
  /** Optional single subtree root `(z, x, y)` to walk (used by chunked basemap builders). */
  rootCell?: { z: number; x: number; y: number };
  /** Simplification tolerance in tile units (defaults to `TILE_EXTENT / 512`). */
  tolerance?: number;
}

interface RawVtFeature {
  type: string;
  geometry: unknown;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface RawVtTile {
  numFeatures: number;
  source?: RawVtFeature[] | null;
}

interface MercatorRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const FULL_TILE_RING_TIL3 = new Uint16Array([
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

const SOLID_WATER_TILE_TIL3 = encodeTil3(
  [
    {
      layerClass: TIL3_LAYER_CLASS.WATER,
      subclass: TIL3_SUBCLASS.water.OCEAN,
      geometry: 3,
      parts: [FULL_TILE_RING_TIL3],
    },
  ],
  { sort: false },
);

const SOLID_LAND_TILE_TIL3 = encodeTil3(
  [
    {
      layerClass: TIL3_LAYER_CLASS.LAND,
      subclass: TIL3_SUBCLASS.land.GENERIC,
      geometry: 3,
      parts: [FULL_TILE_RING_TIL3],
    },
  ],
  { sort: false },
);

const SOLID_WATER_TILE_TIL2 = encodeTile([
  {
    type: 3,
    tags: { class: 1 },
    geometry: [
      [
        [0, 0],
        [TILE_EXTENT, 0],
        [TILE_EXTENT, TILE_EXTENT],
        [0, TILE_EXTENT],
        [0, 0],
      ],
    ],
  } as unknown as geojsonvt.Feature,
]);

const SOLID_LAND_TILE_TIL2 = encodeTile([
  {
    type: 3,
    tags: { class: 0 },
    geometry: [
      [
        [0, 0],
        [TILE_EXTENT, 0],
        [TILE_EXTENT, TILE_EXTENT],
        [0, TILE_EXTENT],
        [0, 0],
      ],
    ],
  } as unknown as geojsonvt.Feature,
]);

/** Return the canonical single-polygon full-tile `TIL3` payload (`WATER_OCEAN = 1` for water). */
export function encodeSolidOceanTileTil3(
  layer: "land" | "water" = "water",
): Uint8Array<ArrayBuffer> {
  return layer === "water" ? SOLID_WATER_TILE_TIL3 : SOLID_LAND_TILE_TIL3;
}

function clampTileCoord(v: number): number {
  return Math.max(0, Math.min(TILE_EXTENT, Math.round(v)));
}

/** Encode geojson-vt polygon features into native `TIL3` (`CLASS_WATER = 1`, `WATER_OCEAN = 1`). */
export function encodeOceanTileTil3(
  features: geojsonvt.Feature[],
  layer: "land" | "water" = "water",
  zoom?: number,
): { bytes: Uint8Array<ArrayBuffer>; features: number } {
  const layerClass =
    layer === "water" ? TIL3_LAYER_CLASS.WATER : TIL3_LAYER_CLASS.LAND;
  const subclass =
    layer === "water"
      ? TIL3_SUBCLASS.water.OCEAN
      : TIL3_SUBCLASS.land.GENERIC;
  const filterSmall = zoom !== undefined && zoom < 13;
  const minimumArea = (TILE_EXTENT / 512) ** 2;
  const encoded: Til3FeatureInput[] = [];

  for (const f of features) {
    if (f.type !== 3) continue;
    const rawRings = f.geometry as unknown as number[][][];
    const parts: Uint16Array[] = [];
    let keepExterior = true;

    for (const ring of rawRings) {
      if (ring.length < 3) continue;
      const coords = new Uint16Array(ring.length * 2);
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i]!;
        coords[i * 2] = clampTileCoord(pt[0]!);
        coords[i * 2 + 1] = clampTileCoord(pt[1]!);
      }
      let twiceArea = 0;
      const n = ring.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        twiceArea +=
          coords[i * 2]! * coords[j * 2 + 1]! -
          coords[j * 2]! * coords[i * 2 + 1]!;
      }
      if (twiceArea === 0) continue;
      if (filterSmall) {
        // geojson-vt emits clockwise exteriors in screen coords (positive shoelace),
        // followed by negative holes. Retain all nonzero holes of a retained exterior.
        if (twiceArea > 0) keepExterior = twiceArea / 2 >= minimumArea;
        if (!keepExterior) continue;
      }
      parts.push(coords);
    }

    if (parts.length > 0) {
      encoded.push({
        layerClass,
        subclass,
        geometry: 3,
        parts,
      });
    }
  }

  if (encoded.length === 0) {
    return { bytes: new Uint8Array(0), features: 0 };
  }
  return {
    bytes: encodeTil3(encoded, { sort: false }),
    features: encoded.length,
  };
}

function ringBounds(ring: readonly number[]): MercatorRect | null {
  const count = Math.floor(ring.length / 3);
  if (count < 2) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = ring[i * 3]!;
    const y = ring[i * 3 + 1]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1 };
}

/** Verify that an unsimplified geojson-vt ring `[x, y, z, ...]` is an exact
 *  axis-aligned rectangle with every vertex and edge strictly on its bbox boundary
 *  and exact shoelace area matching `(x1 - x0) * (y1 - y0)`. */
function exactAxisAlignedRect(
  ring: readonly number[],
  bbox: MercatorRect,
  eps: number,
): MercatorRect | null {
  const count = Math.floor(ring.length / 3);
  if (count < 4) return null;
  const { x0, y0, x1, y1 } = bbox;
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= eps || h <= eps) return null;

  let twiceArea = 0;
  for (let i = 0; i < count; i++) {
    const ax = ring[i * 3]!;
    const ay = ring[i * 3 + 1]!;
    const j = (i + 1) % count;
    const bx = ring[j * 3]!;
    const by = ring[j * 3 + 1]!;

    const aLeft = Math.abs(ax - x0) <= eps;
    const aRight = Math.abs(ax - x1) <= eps;
    const aTop = Math.abs(ay - y0) <= eps;
    const aBottom = Math.abs(ay - y1) <= eps;
    if (!(aLeft || aRight || aTop || aBottom)) return null;

    const bLeft = Math.abs(bx - x0) <= eps;
    const bRight = Math.abs(bx - x1) <= eps;
    const bTop = Math.abs(by - y0) <= eps;
    const bBottom = Math.abs(by - y1) <= eps;
    if (
      !(
        (aLeft && bLeft) ||
        (aRight && bRight) ||
        (aTop && bTop) ||
        (aBottom && bBottom)
      )
    ) {
      return null;
    }

    twiceArea += (ax - x0) * (by - y0) - (bx - x0) * (ay - y0);
  }

  const expectedArea = w * h;
  const absArea = Math.abs(twiceArea) / 2;
  if (Math.abs(absArea - expectedArea) > expectedArea * 1e-6) {
    return null;
  }
  return bbox;
}

function dedupeSortedCoords(values: number[], eps: number): number[] {
  values.sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of values) {
    if (out.length === 0 || v - out[out.length - 1]! > eps) {
      out.push(v);
    }
  }
  return out;
}

const MAX_SOLID_RECTS = 128;
const MAX_SOLID_GRID_CELLS = 1024;

/**
 * Verify on **unsimplified** `geojson-vt` raw source features that tile `(z, tx, ty)`
 * is 100% solid ocean with ZERO interior rings/holes, ZERO interior coastline vertices,
 * and ZERO gaps (including seamless adjacent split rectangles from `water-polygons-split-4326`).
 *
 * Conservative by construction: any island (even sub-meter), notch, diagonal edge,
 * or hole returns `false` so coastal geometry is NEVER pruned.
 */
export function isSolidOceanSource(
  source: readonly RawVtFeature[] | null | undefined,
  z: number,
  tx: number,
  ty: number,
): boolean {
  if (!source || source.length === 0) return false;
  const n = 2 ** z;
  const x0 = tx / n;
  const x1 = (tx + 1) / n;
  const y0 = ty / n;
  const y1 = (ty + 1) / n;
  // 5e-11 in normalized Web Mercator is ~2 mm at the equator (~0.17 mm at 85°):
  // >3x margin over ogr2ogr COORDINATE_PRECISION=9 latitude rounding at ±85°
  // (~1.6e-11 in Mercator Y) while remaining orders of magnitude below any real island.
  const eps = Math.min(5e-11, (x1 - x0) * 1e-5);
  const rects: MercatorRect[] = [];

  for (const feature of source) {
    let polygons: readonly (readonly (readonly number[])[])[];
    if (feature.type === "Polygon") {
      polygons = [feature.geometry as readonly (readonly number[])[]];
    } else if (feature.type === "MultiPolygon") {
      polygons = feature.geometry as readonly (readonly (readonly number[])[])[];
    } else {
      return false;
    }

    for (const rings of polygons) {
      if (rings.length === 0) continue;
      const outer = rings[0]!;
      const bbox = ringBounds(outer);
      if (!bbox) continue;
      // Ignore degenerate 0-area boundary slivers left by geojson-vt's inclusive
      // clip/wrap edge test (`a >= k1 && a <= k2`) when a neighbor shares an outer edge.
      if (
        bbox.x1 <= x0 + eps ||
        bbox.x0 >= x1 - eps ||
        bbox.y1 <= y0 + eps ||
        bbox.y0 >= y1 - eps
      ) {
        continue;
      }
      // Any hole inside a polygon intersecting the tile interior disqualifies solid ocean.
      if (rings.length !== 1) return false;
      const rect = exactAxisAlignedRect(outer, bbox, eps);
      if (!rect) return false;
      rects.push(rect);
      if (rects.length > MAX_SOLID_RECTS) return false;
    }
  }

  if (rects.length === 0) return false;

  // Fast path: a single exact hole-free ocean rectangle covers the full tile.
  for (const r of rects) {
    if (
      r.x0 <= x0 + eps &&
      r.x1 >= x1 - eps &&
      r.y0 <= y0 + eps &&
      r.y1 >= y1 - eps
    ) {
      return true;
    }
  }
  if (rects.length === 1) return false;

  // Exact 2D coordinate-compression union test for adjacent split ocean rectangles
  // (e.g. grid seams in OSMData `water-polygons-split-4326.zip`): verifies zero uncovered gaps.
  const xsRaw = [x0, x1];
  const ysRaw = [y0, y1];
  for (const r of rects) {
    xsRaw.push(Math.max(x0, Math.min(x1, r.x0)));
    xsRaw.push(Math.max(x0, Math.min(x1, r.x1)));
    ysRaw.push(Math.max(y0, Math.min(y1, r.y0)));
    ysRaw.push(Math.max(y0, Math.min(y1, r.y1)));
  }
  const xs = dedupeSortedCoords(xsRaw, eps);
  const ys = dedupeSortedCoords(ysRaw, eps);
  if (xs.length < 2 || ys.length < 2) return false;
  if ((xs.length - 1) * (ys.length - 1) > MAX_SOLID_GRID_CELLS) return false;

  for (let i = 0; i < xs.length - 1; i++) {
    const cx0 = xs[i]!;
    const cx1 = xs[i + 1]!;
    if (cx1 - cx0 <= eps) continue;
    for (let j = 0; j < ys.length - 1; j++) {
      const cy0 = ys[j]!;
      const cy1 = ys[j + 1]!;
      if (cy1 - cy0 <= eps) continue;
      let covered = false;
      for (let k = 0; k < rects.length; k++) {
        const r = rects[k]!;
        if (
          r.x0 <= cx0 + eps &&
          r.x1 >= cx1 - eps &&
          r.y0 <= cy0 + eps &&
          r.y1 >= cy1 - eps
        ) {
          covered = true;
          break;
        }
      }
      if (!covered) return false;
    }
  }
  return true;
}

/** OSM coastline ways are open lines, not water areas. Supply assembled ocean
 * polygons, clipped to this package's coverage, separately from inland water.
 * Async depth-first traversal bounds memory and applies writer backpressure.
 */
export async function oceanTiles(
  data: FeatureCollection<Polygon | MultiPolygon>,
  manifest: Pick<Manifest, "bounds" | "minZoom" | "maxZoom" | "selection">,
  signal: AbortSignal,
  emit: (tile: InputBlock) => Promise<void>,
  layer: "land" | "water" = "water",
  options: OceanTilesOptions = {},
) {
  validateOcean(data, manifest.bounds);
  const [west, south, east, north] = manifest.bounds;
  const adaptive = options.adaptive === true;
  const tileFormat = options.tileFormat ?? (adaptive ? "til3" : "til2");
  const minSolidZoom = Math.max(manifest.minZoom, options.minSolidZoom ?? 4);
  const solidBytes =
    tileFormat === "til3"
      ? encodeSolidOceanTileTil3(layer)
      : layer === "water"
        ? SOLID_WATER_TILE_TIL2
        : SOLID_LAND_TILE_TIL2;

  for (const f of data.features)
    f.properties = { class: layer === "water" ? 1 : 0 };
  signal.throwIfAborted();
  const index = geojsonvt(data, {
    maxZoom: manifest.maxZoom,
    extent: TILE_EXTENT,
    buffer: 0,
    tolerance: options.tolerance ?? TILE_EXTENT / 512,
    indexMaxZoom: 0,
    indexMaxPoints: 100000,
  });
  const internals = index as unknown as {
    tiles: Record<number, RawVtTile>;
    tileCoords: unknown[];
  };
  const nw = project(west, north),
    se = project(east, south);
  const id = (z: number, x: number, y: number) => (2 ** z * y + x) * 32 + z;
  let count = 0;

  async function walk(z: number, x: number, y: number) {
    signal.throwIfAborted();
    const n = 2 ** z,
      key = id(z, x, y);
    if (
      x < Math.floor(nw[0] * n) ||
      x > Math.min(n - 1, Math.floor(se[0] * n)) ||
      y < Math.floor(nw[1] * n) ||
      y > Math.min(n - 1, Math.floor(se[1] * n)) ||
      (manifest.selection && !selectedCell(manifest.selection.polygon, z, x, y))
    ) {
      delete internals.tiles[key];
      return;
    }
    const tile = index.getTile(z, x, y);
    internals.tileCoords.length = 0;
    const rawTile = internals.tiles[key];
    // Never prune on simplified geometry: inspect unsimplified geojson-vt `source`
    // features so tiny islands or coastline notches can never disappear.
    const isSolid =
      adaptive &&
      z >= manifest.minZoom &&
      isSolidOceanSource(rawTile?.source, z, x, y);
    const isSolidLeaf = isSolid && z >= minSolidZoom && z < manifest.maxZoom;

    if (z >= manifest.minZoom) {
      if (isSolid) {
        if (isSolidLeaf) options.onSolidLeaf?.({ z, x, y });
        await emit({
          key: `tile/${layer}/${z}/${x}/${y}`,
          z,
          x,
          y,
          bytes: solidBytes,
          features: 1,
        });
        count++;
      } else if (tile) {
        let bytes: Uint8Array;
        let features: number;
        if (tileFormat === "til3") {
          const encoded = encodeOceanTileTil3(tile.features, layer, z);
          bytes = encoded.bytes;
          features = encoded.features;
        } else {
          bytes = compactDisplayTile(encodeTile(tile.features), z);
          features = new DataView(bytes.buffer, bytes.byteOffset).getUint32(
            4,
            true,
          );
        }
        if (features) {
          await emit({
            key: `tile/${layer}/${z}/${x}/${y}`,
            z,
            x,
            y,
            bytes,
            features,
          });
          count++;
        }
      }
    }

    if (!isSolidLeaf && z < manifest.maxZoom && rawTile?.numFeatures)
      for (let dx = 0; dx < 2; dx++)
        for (let dy = 0; dy < 2; dy++)
          await walk(z + 1, x * 2 + dx, y * 2 + dy);
    delete internals.tiles[key];
  }

  if (options.rootCell) {
    const { z, x, y } = options.rootCell;
    // Drill down to the requested chunk root and drop off-path ancestors immediately.
    index.getTile(z, x, y);
    internals.tileCoords.length = 0;
    const rootKey = id(z, x, y);
    for (const k of Object.keys(internals.tiles)) {
      if (Number(k) !== rootKey) delete internals.tiles[Number(k)];
    }
    await walk(z, x, y);
  } else {
    await walk(0, 0, 0);
  }
  return count;
}

export function validateOcean(
  data: FeatureCollection<Polygon | MultiPolygon>,
  bounds: Manifest["bounds"],
) {
  if (data.type !== "FeatureCollection" || !data.features?.length)
    throw Error("Expected a nonempty ocean polygon FeatureCollection");
  const [west, south, east, north] = bounds;
  let points = 0;
  for (const feature of data.features) {
    const g = feature.geometry;
    if (!g || !["Polygon", "MultiPolygon"].includes(g.type))
      throw Error("Ocean input must contain polygons only");
    const polygons = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    for (const polygon of polygons)
      for (const ring of polygon) {
        if (
          ring.length < 4 ||
          ring[0]![0] !== ring.at(-1)![0] ||
          ring[0]![1] !== ring.at(-1)![1]
        )
          throw Error("Ocean polygon rings must be closed");
        for (const [lon, lat] of ring) {
          if (
            !Number.isFinite(lon) ||
            !Number.isFinite(lat) ||
            lon! < west - 1e-8 ||
            lon! > east + 1e-8 ||
            lat! < south - 1e-8 ||
            lat! > north + 1e-8
          )
            throw Error(
              "Clip ocean polygons to the archive bounds before tiling",
            );
          if (++points > 25000000)
            throw Error(
              "Ocean input exceeds 25 million points; partition the coastline input",
            );
        }
      }
  }
}
