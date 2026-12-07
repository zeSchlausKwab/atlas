/**
 * Zero-seam Sobel/Horn hillshade and slope-angle RGBA raster generation
 * from `258×258` `DEM1` tiles (256×256 interior + 1px overlap border).
 */

import { unproject } from "../../format/src/index";
import { DEM1_DEFAULT_OVERLAP, type Dem1Grid } from "./codec";

const EARTH_CIRCUMFERENCE_M = 2 * Math.PI * 6_378_137;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface HillshadeOptions {
  /** Sun azimuth in degrees clockwise from North (default 315 = NW). */
  azimuthDeg?: number;
  /** Sun altitude above horizon in degrees (default 45). */
  altitudeDeg?: number;
  /** Vertical exaggeration factor (default 1.0). */
  zFactor?: number;
  /** Border overlap pixels on each side (default 1 for 258×258 tiles). */
  overlap?: number;
}

export interface SlopeOptions {
  /** Border overlap pixels on each side (default 1 for 258×258 tiles). */
  overlap?: number;
  /** Custom RGBA colorizer receiving slope angle in degrees `[0..90]`. */
  colorize?: (slopeDeg: number) => [number, number, number, number];
}

export interface RgbaRaster {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface SlopeRaster extends RgbaRaster {
  /** Per-pixel slope angle in degrees (`NaN` where elevation is nodata). */
  slopeDegrees: Float32Array;
}

export interface SlopeAspectGrid {
  width: number;
  height: number;
  /** Slope angle in degrees `[0..90]` (`NaN` for nodata). */
  slopeDegrees: Float32Array;
  /** Downslope aspect in degrees clockwise from North `[0..360)` (`NaN` for flat or nodata). */
  aspectDegrees: Float32Array;
}

/** Exact Web Mercator meters-per-pixel at tile `(z, ty)` and interior pixel row `iy`. */
export function metersPerPixelAtRow(
  z: number,
  ty: number,
  iy: number,
  tileHeight = 256,
): number {
  const n = 2 ** z;
  const v = (ty + (iy + 0.5) / tileHeight) / n;
  const [, lat] = unproject(0.5, Math.max(0, Math.min(1, v)));
  return (EARTH_CIRCUMFERENCE_M * Math.cos(lat * DEG_TO_RAD)) / (tileHeight * n);
}

/**
 * Evaluate Horn (1981) 3×3 weighted finite-difference gradient `(dz_deast, dz_dnorth)`
 * at interior pixel `(ix, iy)` using its 1-pixel overlap neighborhood.
 */
function hornGradient(
  elevations: Float32Array,
  gridWidth: number,
  col: number,
  row: number,
  cellMeters: number,
): { dzDeast: number; dzDnorth: number } | null {
  const center = elevations[row * gridWidth + col]!;
  if (!Number.isFinite(center)) return null;

  const at = (c: number, r: number): number => {
    const v = elevations[r * gridWidth + c]!;
    return Number.isFinite(v) ? v : center;
  };

  const a = at(col - 1, row - 1);
  const b = at(col, row - 1);
  const c = at(col + 1, row - 1);
  const d = at(col - 1, row);
  const f = at(col + 1, row);
  const g = at(col - 1, row + 1);
  const h = at(col, row + 1);
  const i = at(col + 1, row + 1);

  const inv = 1 / (8 * cellMeters);
  const dzDeast = (c + 2 * f + i - (a + 2 * d + g)) * inv;
  // Top row (a,b,c) is North; bottom row (g,h,i) is South.
  const dzDnorth = (a + 2 * b + c - (g + 2 * h + i)) * inv;
  return { dzDeast, dzDnorth };
}

/**
 * Generate a zero-seam Horn/Sobel Lambertian hillshade RGBA raster for a `DEM1` tile.
 * Adjacent tiles share identical 1-pixel overlap borders and identical row pixel-scale,
 * yielding seamless gradients across tile edges.
 */
export function renderHillshadeRgba(
  grid: Dem1Grid,
  z: number,
  ty: number,
  options: HillshadeOptions = {},
): RgbaRaster {
  const overlap = options.overlap ?? DEM1_DEFAULT_OVERLAP;
  if (overlap < 1) {
    throw new Error("Hillshade requires overlap >= 1 pixel for 3x3 Horn kernel");
  }
  const width = grid.width - 2 * overlap;
  const height = grid.height - 2 * overlap;
  if (width <= 0 || height <= 0) {
    throw new Error(
      `DEM1 grid ${grid.width}x${grid.height} too small for overlap ${overlap}`,
    );
  }

  const azimuthRad = (options.azimuthDeg ?? 315) * DEG_TO_RAD;
  const altitudeRad = (options.altitudeDeg ?? 45) * DEG_TO_RAD;
  const zFactor = options.zFactor ?? 1.0;

  // Unit sun direction in ENU (East, North, Up)
  const sx = Math.sin(azimuthRad) * Math.cos(altitudeRad);
  const sy = Math.cos(azimuthRad) * Math.cos(altitudeRad);
  const sz = Math.sin(altitudeRad);

  const rgba = new Uint8ClampedArray(width * height * 4);

  for (let iy = 0; iy < height; iy++) {
    const row = iy + overlap;
    const cellMeters = metersPerPixelAtRow(z, ty, iy, height);
    for (let ix = 0; ix < width; ix++) {
      const col = ix + overlap;
      const outIdx = (iy * width + ix) * 4;
      const grad = hornGradient(grid.elevations, grid.width, col, row, cellMeters);
      if (!grad) {
        rgba[outIdx] = 0;
        rgba[outIdx + 1] = 0;
        rgba[outIdx + 2] = 0;
        rgba[outIdx + 3] = 0;
        continue;
      }
      const nx = -grad.dzDeast * zFactor;
      const ny = -grad.dzDnorth * zFactor;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      const dot = (nx * sx + ny * sy + nz * sz) * invLen;
      const shade = Math.max(0, Math.min(255, Math.round(dot * 255)));
      rgba[outIdx] = shade;
      rgba[outIdx + 1] = shade;
      rgba[outIdx + 2] = shade;
      rgba[outIdx + 3] = 255;
    }
  }

  return { width, height, rgba };
}

/** Default alpine slope-angle color ramp (degrees -> RGBA). */
export function defaultSlopeColor(slopeDeg: number): [number, number, number, number] {
  if (slopeDeg < 20) return [0, 0, 0, 0];
  if (slopeDeg < 30) return [245, 224, 66, 140]; // 20–30° yellow
  if (slopeDeg < 35) return [245, 148, 39, 175]; // 30–35° orange (avalanche caution)
  if (slopeDeg < 45) return [224, 52, 46, 200]; // 35–45° red (prime avalanche terrain)
  return [156, 39, 176, 215]; // 45°+ purple (extreme steepness)
}

/** Compute exact slope (degrees) and downslope aspect (degrees CW from North) for a DEM1 tile. */
export function computeSlopeAspect(
  grid: Dem1Grid,
  z: number,
  ty: number,
  overlap = DEM1_DEFAULT_OVERLAP,
): SlopeAspectGrid {
  if (overlap < 1) {
    throw new Error("Slope computation requires overlap >= 1 pixel");
  }
  const width = grid.width - 2 * overlap;
  const height = grid.height - 2 * overlap;
  if (width <= 0 || height <= 0) {
    throw new Error(
      `DEM1 grid ${grid.width}x${grid.height} too small for overlap ${overlap}`,
    );
  }

  const slopeDegrees = new Float32Array(width * height);
  const aspectDegrees = new Float32Array(width * height);

  for (let iy = 0; iy < height; iy++) {
    const row = iy + overlap;
    const cellMeters = metersPerPixelAtRow(z, ty, iy, height);
    for (let ix = 0; ix < width; ix++) {
      const col = ix + overlap;
      const idx = iy * width + ix;
      const grad = hornGradient(grid.elevations, grid.width, col, row, cellMeters);
      if (!grad) {
        slopeDegrees[idx] = Number.NaN;
        aspectDegrees[idx] = Number.NaN;
        continue;
      }
      const mag = Math.hypot(grad.dzDeast, grad.dzDnorth);
      slopeDegrees[idx] = Math.atan(mag) * RAD_TO_DEG;
      if (mag < 1e-9) {
        aspectDegrees[idx] = Number.NaN;
      } else {
        // Downslope vector is (-dzDeast, -dzDnorth); azimuth CW from North: atan2(east, north)
        const deg = Math.atan2(-grad.dzDeast, -grad.dzDnorth) * RAD_TO_DEG;
        aspectDegrees[idx] = (deg + 360) % 360;
      }
    }
  }

  return { width, height, slopeDegrees, aspectDegrees };
}

/** Generate a zero-seam slope-angle RGBA overlay raster + per-pixel slope degree array. */
export function renderSlopeRgba(
  grid: Dem1Grid,
  z: number,
  ty: number,
  options: SlopeOptions = {},
): SlopeRaster {
  const overlap = options.overlap ?? DEM1_DEFAULT_OVERLAP;
  const colorize = options.colorize ?? defaultSlopeColor;
  const { width, height, slopeDegrees } = computeSlopeAspect(grid, z, ty, overlap);
  const rgba = new Uint8ClampedArray(width * height * 4);

  for (let i = 0; i < slopeDegrees.length; i++) {
    const deg = slopeDegrees[i]!;
    const outIdx = i * 4;
    if (!Number.isFinite(deg)) {
      rgba[outIdx] = 0;
      rgba[outIdx + 1] = 0;
      rgba[outIdx + 2] = 0;
      rgba[outIdx + 3] = 0;
      continue;
    }
    const [r, g, b, a] = colorize(deg);
    rgba[outIdx] = r;
    rgba[outIdx + 1] = g;
    rgba[outIdx + 2] = b;
    rgba[outIdx + 3] = a;
  }

  return { width, height, rgba, slopeDegrees };
}
