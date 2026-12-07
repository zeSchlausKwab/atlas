/**
 * ATLAS v4 `DEM1` numeric terrain grid binary codec (docs/FORMAT-V4.md §5.1).
 *
 * Wire layout (before `zstd` level 6 compression):
 *   magic:       4 bytes ASCII "DEM1"
 *   width:       u16 LE  (1..=1024; standard 258 = 256 + 2x1px border overlap)
 *   height:      u16 LE  (1..=1024; standard 258)
 *   scale_mm:    u16 LE  (vertical quantization step in mm; >= 1; default 100 = 0.1m)
 *   offset_m:    i16 LE  (base elevation in meters)
 *   nodata_val:  i16 LE  (quantized sentinel value; default -32768)
 *   samples:     width * height × u16 LE zigzag-encoded wrapping i16 2D Paeth residuals
 *                in row-major order (y = 0..height-1, x = 0..width-1).
 *
 * 2D Paeth predictor at (x, y) over quantized i16 grid `q` (treating out-of-bounds
 * or `=== nodata_val` neighbors as absent):
 *   - has(left) && has(up) && has(upLeft): standard Paeth(left, up, upLeft)
 *   - has(left) && has(up):                (left + up) >> 1  (floor average)
 *   - has(left):                           left
 *   - has(up):                             up
 *   - has(upLeft):                         upLeft
 *   - otherwise:                           0
 *
 * Residual:
 *   r_i16 = wrapping_i16(q[y, x] - pred)
 *   zz_u16 = ((r_i16 << 1) ^ (r_i16 >> 15)) & 0xffff
 *
 * Reconstruction:
 *   r_i16 = (zz_u16 >>> 1) ^ -(zz_u16 & 1)
 *   q[y, x] = wrapping_i16(pred + r_i16)
 *   elevation_m = q === nodata_val ? NaN : offset_m + (q * scale_mm) / 1000
 */

import { DEFAULT_ZSTD_LEVEL, zstdCompress, zstdDecompress } from "../../format/src/zstd";

export const DEM1_MAGIC = "DEM1";
export const DEM1_HEADER_BYTES = 14;
export const DEM1_DEFAULT_TILE_SIZE = 256;
export const DEM1_DEFAULT_OVERLAP = 1;
export const DEM1_DEFAULT_GRID_SIZE = DEM1_DEFAULT_TILE_SIZE + 2 * DEM1_DEFAULT_OVERLAP; // 258
export const DEM1_DEFAULT_SCALE_MM = 100; // 0.1 m
export const DEM1_DEFAULT_NODATA = -32768;
export const DEM1_MAX_DIMENSION = 1024;
export const DEM1_MAX_SAMPLES = DEM1_MAX_DIMENSION * DEM1_MAX_DIMENSION;
export const DEM1_MAX_RAW_BYTES = DEM1_HEADER_BYTES + DEM1_MAX_SAMPLES * 2;

const encoder = new TextEncoder();
const decoder = new TextDecoder("ascii");

export interface Dem1Grid {
  width: number;
  height: number;
  scaleMm: number;
  offsetM: number;
  nodataVal: number;
  /** Quantized signed 16-bit samples in row-major order (`nodataVal` marks missing samples). */
  quantized: Int16Array;
  /** Reconstructed elevation in meters (`NaN` for nodata samples). */
  elevations: Float32Array;
}

export interface Dem1EncodeOptions {
  width: number;
  height: number;
  /** Vertical quantization step in millimeters (default 100 = 0.1m). */
  scaleMm?: number;
  /** Base elevation in meters (auto-selected when omitted). */
  offsetM?: number;
  /** Quantized nodata sentinel (default -32768). */
  nodataVal?: number;
}

function wrapI16(v: number): number {
  return (v << 16) >> 16;
}

export function zigzagEncodeI16(r: number): number {
  const s = wrapI16(r);
  return ((s << 1) ^ (s >> 15)) & 0xffff;
}

export function zigzagDecodeI16(zz: number): number {
  const u = zz & 0xffff;
  return wrapI16((u >>> 1) ^ -(u & 1));
}

export function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function predictDem1Sample(
  grid: Int16Array,
  width: number,
  x: number,
  y: number,
  nodataVal: number,
): number {
  const rowStart = y * width;
  const hasA = x > 0 && grid[rowStart + x - 1]! !== nodataVal;
  const hasB = y > 0 && grid[rowStart - width + x]! !== nodataVal;
  const hasC = x > 0 && y > 0 && grid[rowStart - width + x - 1]! !== nodataVal;
  if (hasA && hasB && hasC) {
    return paethPredictor(
      grid[rowStart + x - 1]!,
      grid[rowStart - width + x]!,
      grid[rowStart - width + x - 1]!,
    );
  }
  if (hasA && hasB) {
    return (grid[rowStart + x - 1]! + grid[rowStart - width + x]!) >> 1;
  }
  if (hasA) return grid[rowStart + x - 1]!;
  if (hasB) return grid[rowStart - width + x]!;
  if (hasC) return grid[rowStart - width + x - 1]!;
  return 0;
}

function validateDem1Params(
  width: number,
  height: number,
  scaleMm: number,
  offsetM: number,
  nodataVal: number,
): void {
  if (
    !Number.isInteger(width) ||
    width < 1 ||
    width > DEM1_MAX_DIMENSION ||
    !Number.isInteger(height) ||
    height < 1 ||
    height > DEM1_MAX_DIMENSION
  ) {
    throw new Error(`Invalid DEM1 dimensions: ${width}x${height}`);
  }
  if (!Number.isInteger(scaleMm) || scaleMm < 1 || scaleMm > 0xffff) {
    throw new Error(`Invalid DEM1 scale_mm: ${scaleMm}`);
  }
  if (!Number.isInteger(offsetM) || offsetM < -32768 || offsetM > 32767) {
    throw new Error(`Invalid DEM1 offset_m: ${offsetM}`);
  }
  if (!Number.isInteger(nodataVal) || nodataVal < -32768 || nodataVal > 32767) {
    throw new Error(`Invalid DEM1 nodata_val: ${nodataVal}`);
  }
}

/**
 * Quantize floating-point meter elevations into `Int16Array` samples using
 * `(scaleMm, offsetM, nodataVal)`. Auto-chooses `offsetM` if omitted.
 */
export function quantizeDem1Elevations(
  elevations: ArrayLike<number>,
  options: Dem1EncodeOptions,
): {
  width: number;
  height: number;
  scaleMm: number;
  offsetM: number;
  nodataVal: number;
  quantized: Int16Array;
} {
  const { width, height } = options;
  const nodataVal = options.nodataVal ?? DEM1_DEFAULT_NODATA;
  let scaleMm = options.scaleMm ?? DEM1_DEFAULT_SCALE_MM;
  const count = width * height;
  if (elevations.length !== count) {
    throw new Error(
      `DEM1 sample length mismatch: expected ${count}, got ${elevations.length}`,
    );
  }

  let minE = Infinity;
  let maxE = -Infinity;
  for (let i = 0; i < count; i++) {
    const v = elevations[i]!;
    if (Number.isFinite(v)) {
      if (v < minE) minE = v;
      if (v > maxE) maxE = v;
    }
  }

  let offsetM: number;
  if (options.offsetM !== undefined) {
    offsetM = options.offsetM;
  } else if (!Number.isFinite(minE)) {
    offsetM = 0;
  } else {
    // Keep offset_m = 0 when all elevations already fit comfortably in i16 at scaleMm.
    const maxAbsMeters = (32766 * scaleMm) / 1000;
    if (minE >= -maxAbsMeters && maxE <= maxAbsMeters) {
      offsetM = 0;
    } else {
      offsetM = Math.max(-32768, Math.min(32767, Math.round((minE + maxE) / 2)));
    }
    // If dynamic range still exceeds i16 range and caller did not pin scaleMm, widen scaleMm.
    if (options.scaleMm === undefined && Number.isFinite(minE)) {
      const halfSpan = Math.max(Math.abs(maxE - offsetM), Math.abs(minE - offsetM));
      const neededScaleMm = Math.ceil((halfSpan * 1000) / 32766);
      if (neededScaleMm > scaleMm) {
        scaleMm = Math.min(0xffff, neededScaleMm);
      }
    }
  }

  validateDem1Params(width, height, scaleMm, offsetM, nodataVal);

  const quantized = new Int16Array(count);
  const invStep = 1000 / scaleMm;
  for (let i = 0; i < count; i++) {
    const v = elevations[i]!;
    if (!Number.isFinite(v)) {
      quantized[i] = nodataVal;
      continue;
    }
    let q = Math.round((v - offsetM) * invStep);
    if (q < -32768) q = -32768;
    else if (q > 32767) q = 32767;
    if (q === nodataVal) {
      q = nodataVal === -32768 ? -32767 : nodataVal === 32767 ? 32766 : nodataVal - 1;
    }
    quantized[i] = q;
  }

  return { width, height, scaleMm, offsetM, nodataVal, quantized };
}

/** Encode a pre-quantized `Int16Array` grid to uncompressed `DEM1` wire bytes. */
export function encodeDem1Quantized(input: {
  width: number;
  height: number;
  scaleMm: number;
  offsetM: number;
  nodataVal: number;
  quantized: Int16Array;
}): Uint8Array<ArrayBuffer> {
  const { width, height, scaleMm, offsetM, nodataVal, quantized } = input;
  validateDem1Params(width, height, scaleMm, offsetM, nodataVal);
  const count = width * height;
  if (quantized.length !== count) {
    throw new Error(
      `DEM1 quantized length mismatch: expected ${count}, got ${quantized.length}`,
    );
  }

  const out = new Uint8Array(DEM1_HEADER_BYTES + count * 2);
  const dv = new DataView(out.buffer);
  out.set(encoder.encode(DEM1_MAGIC), 0);
  dv.setUint16(4, width, true);
  dv.setUint16(6, height, true);
  dv.setUint16(8, scaleMm, true);
  dv.setInt16(10, offsetM, true);
  dv.setInt16(12, nodataVal, true);

  let at = DEM1_HEADER_BYTES;
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    for (let x = 0; x < width; x++) {
      const q = quantized[rowStart + x]!;
      const pred = predictDem1Sample(quantized, width, x, y, nodataVal);
      const residual = wrapI16(q - pred);
      dv.setUint16(at, zigzagEncodeI16(residual), true);
      at += 2;
    }
  }
  return out;
}

/** Encode floating-point elevation meters (`NaN` = nodata) to uncompressed `DEM1` bytes. */
export function encodeDem1(
  elevations: ArrayLike<number>,
  options: Dem1EncodeOptions,
): Uint8Array<ArrayBuffer> {
  return encodeDem1Quantized(quantizeDem1Elevations(elevations, options));
}

/** Encode floating-point elevation meters and compress with `zstd` level 6. */
export function encodeDem1Zstd(
  elevations: ArrayLike<number>,
  options: Dem1EncodeOptions,
): { raw: Uint8Array<ArrayBuffer>; compressed: Uint8Array<ArrayBuffer> } {
  const raw = encodeDem1(elevations, options);
  const compressed = zstdCompress(raw, DEFAULT_ZSTD_LEVEL);
  return { raw, compressed };
}

/** Decode and strictly validate uncompressed `DEM1` wire bytes. */
export function decodeDem1(bytes: Uint8Array): Dem1Grid {
  if (bytes.byteLength < DEM1_HEADER_BYTES) {
    throw new Error("Truncated DEM1 header");
  }
  if (decoder.decode(bytes.subarray(0, 4)) !== DEM1_MAGIC) {
    throw new Error("Invalid DEM1 magic");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = dv.getUint16(4, true);
  const height = dv.getUint16(6, true);
  const scaleMm = dv.getUint16(8, true);
  const offsetM = dv.getInt16(10, true);
  const nodataVal = dv.getInt16(12, true);
  validateDem1Params(width, height, scaleMm, offsetM, nodataVal);

  const count = width * height;
  const expectedLength = DEM1_HEADER_BYTES + count * 2;
  if (bytes.byteLength < expectedLength) {
    throw new Error(
      `Truncated DEM1 payload: expected ${expectedLength} bytes, got ${bytes.byteLength}`,
    );
  }
  if (bytes.byteLength > expectedLength) {
    throw new Error(
      `Trailing DEM1 bytes: expected ${expectedLength} bytes, got ${bytes.byteLength}`,
    );
  }

  const quantized = new Int16Array(count);
  const elevations = new Float32Array(count);
  const stepM = scaleMm / 1000;

  let at = DEM1_HEADER_BYTES;
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    for (let x = 0; x < width; x++) {
      const zz = dv.getUint16(at, true);
      at += 2;
      const residual = zigzagDecodeI16(zz);
      const pred = predictDem1Sample(quantized, width, x, y, nodataVal);
      const q = wrapI16(pred + residual);
      const idx = rowStart + x;
      quantized[idx] = q;
      elevations[idx] = q === nodataVal ? Number.NaN : offsetM + q * stepM;
    }
  }

  return { width, height, scaleMm, offsetM, nodataVal, quantized, elevations };
}

/** Decompress a `zstd`-compressed `DEM1` block and strictly decode it. */
export function decodeDem1Zstd(compressed: Uint8Array): Dem1Grid {
  const raw = zstdDecompress(compressed, DEM1_MAX_RAW_BYTES);
  return decodeDem1(raw);
}
