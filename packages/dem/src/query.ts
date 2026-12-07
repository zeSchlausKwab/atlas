/**
 * Web Mercator DEM1 tile math, bilinear elevation sampling, and polyline
 * elevation profile computation over `.atlas` v4 archives.
 */

import { project, unproject, type DataFamilyV4 } from "../../format/src/index";
import type { AtlasReader } from "../../format/src/reader";
import {
  DEM1_DEFAULT_GRID_SIZE,
  DEM1_DEFAULT_OVERLAP,
  decodeDem1,
  type Dem1Grid,
} from "./codec";

const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;

export interface DemLayerDescriptor {
  id: string;
  familyId: string;
  blockPrefix: string;
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  tileSize: number;
  overlap: number;
  gridSize: number;
}

export interface DemTileCoord {
  z: number;
  tx: number;
  ty: number;
  /** Fractional sample coordinate inside the `gridSize x gridSize` DEM1 grid. */
  gx: number;
  gy: number;
}

export interface ElevationSampleOptions {
  /** DEM layer id (e.g. `"glo30"`). Defaults to the first `dem:*` family in the archive. */
  layerId?: string;
  /** Preferred zoom level (defaults to family `maxZoom`, falling back downwards if missing). */
  zoom?: number;
  /** Optional per-query decoded grid cache to avoid re-decoding the same tile repeatedly. */
  tileCache?: Map<string, Dem1Grid | null>;
}

export interface ElevationProfilePoint {
  lon: number;
  lat: number;
  distanceMeters: number;
  elevationMeters: number | null;
  gradePercent: number | null;
}

export interface ElevationProfile {
  points: ElevationProfilePoint[];
  totalDistanceMeters: number;
  ascentMeters: number;
  descentMeters: number;
  minElevationMeters: number | null;
  maxElevationMeters: number | null;
  /** Maximum absolute segment grade in percent (`|dh/ds| * 100`). */
  maxGradePercent: number;
  maxUphillGradePercent: number;
  maxDownhillGradePercent: number;
  missingSamples: number;
}

export interface ElevationProfileOptions extends ElevationSampleOptions {
  /** Densification interval along each polyline segment in meters (default 30; 0 disables densification). */
  sampleIntervalMeters?: number;
}

export function demTileKey(layerId: string, z: number, tx: number, ty: number): string {
  return `dem/${layerId}/${z}/${tx}/${ty}`;
}

/**
 * Pixel-center Web Mercator coordinates `(u, v)` of sample `(col, row)` inside a
 * `gridSize × gridSize` tile with `overlap` border pixels (default 258×258, overlap 1).
 *
 * Guarantees exact sample alignment across tile borders:
 *   tile(tx, ty) col=256 == tile(tx+1, ty) col=0
 *   tile(tx, ty) col=257 == tile(tx+1, ty) col=1
 */
export function demSampleMercator(
  z: number,
  tx: number,
  ty: number,
  col: number,
  row: number,
  gridSize = DEM1_DEFAULT_GRID_SIZE,
  overlap = DEM1_DEFAULT_OVERLAP,
): [number, number] {
  const n = 2 ** z;
  const tileSize = gridSize - 2 * overlap;
  const u = (tx + (col - overlap + 0.5) / tileSize) / n;
  const v = (ty + (row - overlap + 0.5) / tileSize) / n;
  return [u, v];
}

export function demSampleLonLat(
  z: number,
  tx: number,
  ty: number,
  col: number,
  row: number,
  gridSize = DEM1_DEFAULT_GRID_SIZE,
  overlap = DEM1_DEFAULT_OVERLAP,
): [number, number] {
  const [uRaw, vRaw] = demSampleMercator(z, tx, ty, col, row, gridSize, overlap);
  const u = ((uRaw % 1) + 1) % 1;
  const v = Math.max(0, Math.min(1, vRaw));
  return unproject(u, v);
}

export function demTileBounds(
  z: number,
  tx: number,
  ty: number,
): [number, number, number, number] {
  const n = 2 ** z;
  const [west, north] = unproject(tx / n, ty / n);
  const [east, south] = unproject((tx + 1) / n, (ty + 1) / n);
  return [west, south, east, north];
}

/** Map WGS84 `(lon, lat)` at zoom `z` to tile `(tx, ty)` and fractional grid `(gx, gy)`. */
export function lonLatToDemTile(
  lon: number,
  lat: number,
  z: number,
  gridSize = DEM1_DEFAULT_GRID_SIZE,
  overlap = DEM1_DEFAULT_OVERLAP,
): DemTileCoord {
  const n = 2 ** z;
  const tileSize = gridSize - 2 * overlap;
  const [u, v] = project(lon, lat);
  const ux = u * n;
  const vy = v * n;
  const tx = Math.max(0, Math.min(n - 1, Math.floor(ux)));
  const ty = Math.max(0, Math.min(n - 1, Math.floor(vy)));
  const gx = (ux - tx) * tileSize + overlap - 0.5;
  const gy = (vy - ty) * tileSize + overlap - 0.5;
  return { z, tx, ty, gx, gy };
}

/** Bilinear elevation sampling inside a decoded `Dem1Grid` at fractional sample coords `(gx, gy)`. */
export function sampleDem1GridBilinear(
  grid: Dem1Grid,
  gx: number,
  gy: number,
): number | null {
  const cx = Math.max(0, Math.min(grid.width - 1, gx));
  const cy = Math.max(0, Math.min(grid.height - 1, gy));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, grid.width - 1);
  const y1 = Math.min(y0 + 1, grid.height - 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const e00 = grid.elevations[y0 * grid.width + x0]!;
  const e10 = grid.elevations[y0 * grid.width + x1]!;
  const e01 = grid.elevations[y1 * grid.width + x0]!;
  const e11 = grid.elevations[y1 * grid.width + x1]!;

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  if (
    Number.isFinite(e00) &&
    Number.isFinite(e10) &&
    Number.isFinite(e01) &&
    Number.isFinite(e11)
  ) {
    return w00 * e00 + w10 * e10 + w01 * e01 + w11 * e11;
  }

  let sum = 0;
  let weightSum = 0;
  if (w00 > 0 && Number.isFinite(e00)) {
    sum += w00 * e00;
    weightSum += w00;
  }
  if (w10 > 0 && Number.isFinite(e10)) {
    sum += w10 * e10;
    weightSum += w10;
  }
  if (w01 > 0 && Number.isFinite(e01)) {
    sum += w01 * e01;
    weightSum += w01;
  }
  if (w11 > 0 && Number.isFinite(e11)) {
    sum += w11 * e11;
    weightSum += w11;
  }
  return weightSum > 0 ? sum / weightSum : null;
}

/** Resolve available `DEM1` family descriptor from an opened `AtlasReader`. */
export function resolveDemLayer(
  reader: AtlasReader,
  layerId?: string,
): DemLayerDescriptor | null {
  const families: readonly DataFamilyV4[] = reader.index?.families ?? [];
  const manifestFamilies = reader.index?.manifest?.families ?? [];
  const candidates = families.length > 0 ? families : manifestFamilies;

  const targetFamilyId = layerId ? `dem:${layerId}` : undefined;
  const fam = candidates.find(
    (f) =>
      f.schema.id === "atlas/dem" &&
      (targetFamilyId ? f.id === targetFamilyId : f.id.startsWith("dem:")),
  );
  if (!fam) return null;

  const id = fam.id.slice(4);
  const demMeta = reader.index?.manifest?.dem as
    | {
        layers?: Array<{
          id?: string;
          tileSize?: number;
          overlap?: number;
          gridSize?: number;
        }>;
      }
    | undefined;
  const layerMeta = demMeta?.layers?.find((l) => l.id === id);
  const overlap = layerMeta?.overlap ?? DEM1_DEFAULT_OVERLAP;
  const tileSize = layerMeta?.tileSize ?? DEM1_DEFAULT_GRID_SIZE - 2 * overlap;
  const gridSize = layerMeta?.gridSize ?? tileSize + 2 * overlap;

  return {
    id,
    familyId: fam.id,
    blockPrefix: fam.blockPrefix,
    bounds: fam.coverage.bounds,
    minZoom: fam.coverage.minZoom ?? reader.index.manifest.minZoom,
    maxZoom: fam.coverage.maxZoom ?? reader.index.manifest.maxZoom,
    tileSize,
    overlap,
    gridSize,
  };
}

/** Read and decode a single `DEM1` tile block from an `AtlasReader`, returning `null` if absent. */
export async function readDemTile(
  reader: AtlasReader,
  layerId: string,
  z: number,
  tx: number,
  ty: number,
  tileCache?: Map<string, Dem1Grid | null>,
): Promise<Dem1Grid | null> {
  const key = demTileKey(layerId, z, tx, ty);
  if (tileCache?.has(key)) {
    return tileCache.get(key) ?? null;
  }
  if (!reader.blockDescriptor(key)) {
    tileCache?.set(key, null);
    return null;
  }
  try {
    const raw = await reader.block(key);
    const grid = decodeDem1(raw);
    tileCache?.set(key, grid);
    return grid;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Block not present")) {
      tileCache?.set(key, null);
      return null;
    }
    throw err;
  }
}

/** Bilinear elevation point sampling at `(lon, lat)` from an `.atlas` v4 DEM archive. */
export async function sampleElevation(
  reader: AtlasReader,
  lon: number,
  lat: number,
  options: ElevationSampleOptions = {},
): Promise<number | null> {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const layer = resolveDemLayer(reader, options.layerId);
  if (!layer) return null;

  const startZoom =
    options.zoom !== undefined
      ? Math.max(layer.minZoom, Math.min(layer.maxZoom, options.zoom))
      : layer.maxZoom;

  for (let z = startZoom; z >= layer.minZoom; z--) {
    const coord = lonLatToDemTile(lon, lat, z, layer.gridSize, layer.overlap);
    const grid = await readDemTile(
      reader,
      layer.id,
      z,
      coord.tx,
      coord.ty,
      options.tileCache,
    );
    if (!grid) continue;
    const overlap = Math.max(0, Math.floor((grid.width - layer.tileSize) / 2));
    const adjusted =
      grid.width === layer.gridSize
        ? coord
        : lonLatToDemTile(lon, lat, z, grid.width, overlap);
    const val = sampleDem1GridBilinear(grid, adjusted.gx, adjusted.gy);
    if (val !== null) return val;
  }
  return null;
}

/** Haversine great-circle distance in meters between two WGS84 points. */
export function haversineMeters(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Compute an elevation profile along a route polyline `[lon, lat][]`:
 * total distance, cumulative ascent/descent, min/max elevation, and max grade %.
 */
export async function elevationProfile(
  reader: AtlasReader,
  coordinates: ReadonlyArray<readonly [number, number]>,
  options: ElevationProfileOptions = {},
): Promise<ElevationProfile> {
  if (coordinates.length === 0) {
    return {
      points: [],
      totalDistanceMeters: 0,
      ascentMeters: 0,
      descentMeters: 0,
      minElevationMeters: null,
      maxElevationMeters: null,
      maxGradePercent: 0,
      maxUphillGradePercent: 0,
      maxDownhillGradePercent: 0,
      missingSamples: 0,
    };
  }

  const interval = options.sampleIntervalMeters ?? 30;
  const sampledCoords: Array<{ lon: number; lat: number; distanceMeters: number }> = [];
  let cumulativeDist = 0;

  sampledCoords.push({
    lon: coordinates[0]![0],
    lat: coordinates[0]![1],
    distanceMeters: 0,
  });

  for (let i = 1; i < coordinates.length; i++) {
    const [lon0, lat0] = coordinates[i - 1]!;
    const [lon1, lat1] = coordinates[i]!;
    const segDist = haversineMeters(lon0, lat0, lon1, lat1);
    if (segDist <= 0) continue;

    const steps =
      interval > 0 && segDist > interval ? Math.ceil(segDist / interval) : 1;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const lon = lon0 + (lon1 - lon0) * t;
      const lat = lat0 + (lat1 - lat0) * t;
      sampledCoords.push({
        lon,
        lat,
        distanceMeters: cumulativeDist + segDist * t,
      });
    }
    cumulativeDist += segDist;
  }

  const tileCache = options.tileCache ?? new Map<string, Dem1Grid | null>();
  const sampleOpts: ElevationSampleOptions = { ...options, tileCache };

  const points: ElevationProfilePoint[] = [];
  let ascentMeters = 0;
  let descentMeters = 0;
  let minElevationMeters: number | null = null;
  let maxElevationMeters: number | null = null;
  let maxGradePercent = 0;
  let maxUphillGradePercent = 0;
  let maxDownhillGradePercent = 0;
  let missingSamples = 0;

  let prevElev: number | null = null;
  let prevDist = 0;

  for (const pt of sampledCoords) {
    const elev = await sampleElevation(reader, pt.lon, pt.lat, sampleOpts);
    let gradePercent: number | null = null;
    if (elev === null) {
      missingSamples++;
    } else {
      if (minElevationMeters === null || elev < minElevationMeters) {
        minElevationMeters = elev;
      }
      if (maxElevationMeters === null || elev > maxElevationMeters) {
        maxElevationMeters = elev;
      }
      if (prevElev !== null) {
        const ds = pt.distanceMeters - prevDist;
        const dh = elev - prevElev;
        if (dh > 0) ascentMeters += dh;
        else if (dh < 0) descentMeters += -dh;
        if (ds > 1e-6) {
          gradePercent = (dh / ds) * 100;
          const absGrade = Math.abs(gradePercent);
          if (absGrade > maxGradePercent) maxGradePercent = absGrade;
          if (gradePercent > maxUphillGradePercent) {
            maxUphillGradePercent = gradePercent;
          }
          if (-gradePercent > maxDownhillGradePercent) {
            maxDownhillGradePercent = -gradePercent;
          }
        }
      }
      prevElev = elev;
      prevDist = pt.distanceMeters;
    }

    points.push({
      lon: pt.lon,
      lat: pt.lat,
      distanceMeters: pt.distanceMeters,
      elevationMeters: elev,
      gradePercent,
    });
  }

  return {
    points,
    totalDistanceMeters: cumulativeDist,
    ascentMeters,
    descentMeters,
    minElevationMeters,
    maxElevationMeters,
    maxGradePercent,
    maxUphillGradePercent,
    maxDownhillGradePercent,
    missingSamples,
  };
}
