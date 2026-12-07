/**
 * Standalone `dem-import` pipeline (docs/FORMAT-V4.md §5.1):
 * - Reads uncompressed or Deflate-compressed GeoTIFFs (Float32 / Float64 / Int16 / UInt16 / Int32,
 *   strip or tiled, Predictor 1/2/3, ModelPixelScaleTag + ModelTiepointTag / ModelTransformationTag,
 *   GDAL_NODATA, EPSG:4326 or EPSG:3857) or raw elevation grids.
 * - Resamples into seamless `258×258` (`256×256` interior + `1px` overlap border) Web Mercator
 *   tiles across `minZoom..maxZoom`.
 * - Writes a deterministic standalone `.atlas` v4 archive (`dem/<id>/<z>/<x>/<y>` + `DataFamilyV4`
 *   with `FAM1`/`PAG1` Merkle root and `zstd` level 6 blocks).
 */

import { deflateSync, inflateSync } from "node:zlib";
import { link, open, rm } from "node:fs/promises";
import { StreamWriter } from "../../cli/src/stream-writer";
import {
  project,
  sha256,
  type DataFamily,
  type Manifest,
} from "../../format/src/index";
import { compareUtf8 } from "../../format/src/merkle";
import { encodePackage, type InputBlock } from "../../format/src/writer";
import {
  DEM1_DEFAULT_GRID_SIZE,
  DEM1_DEFAULT_NODATA,
  DEM1_DEFAULT_OVERLAP,
  DEM1_DEFAULT_SCALE_MM,
  DEM1_DEFAULT_TILE_SIZE,
  encodeDem1Zstd,
} from "./codec";
import { demSampleMercator, demTileKey } from "./query";

const EARTH_HALF_CIRCUMFERENCE_M = Math.PI * 6_378_137;

// ============================================================================
// Pure-TypeScript GeoTIFF Elevation Reader & Synthetic Encoder
// ============================================================================

export interface ParsedGeoTiff {
  width: number;
  height: number;
  /** CRS EPSG code (`4326` WGS84 geographic or `3857` Web Mercator). */
  epsg: 4326 | 3857;
  /** True when `GTRasterTypeGeoKey === 2` (PixelIsPoint, e.g. Copernicus GLO-30). */
  pixelIsPoint: boolean;
  /** Bounds in WGS84 `[west, south, east, north]`. */
  bounds: [number, number, number, number];
  /** Affine transform mapping pixel `(col, row)` -> native CRS `(X, Y)`:
   *  `X = originX + col * scaleX`, `Y = originY - row * scaleY`. */
  originX: number;
  originY: number;
  scaleX: number;
  scaleY: number;
  nodata: number | undefined;
  /** Elevation values in meters (`NaN` for nodata), row-major `width * height`. */
  elevations: Float32Array;
}

export interface RawElevationGrid {
  kind: "raw-grid";
  width: number;
  height: number;
  bounds: [number, number, number, number];
  elevations: Float32Array | Int16Array | number[];
  nodata?: number;
  pixelIsPoint?: boolean;
  epsg?: 4326 | 3857;
}

export type DemInputSource =
  | { kind: "geotiff-file"; path: string }
  | { kind: "geotiff-bytes"; bytes: Uint8Array; label?: string }
  | RawElevationGrid;

const TIFF_TYPE_SIZES: Readonly<Record<number, number>> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};

interface IfdEntry {
  tag: number;
  type: number;
  count: number;
  valueOffset: number;
}

function readTagNumbers(
  dv: DataView,
  bytes: Uint8Array,
  entry: IfdEntry,
  le: boolean,
): number[] {
  const typeSize = TIFF_TYPE_SIZES[entry.type];
  if (!typeSize) throw new Error(`Unsupported TIFF tag type ${entry.type}`);
  const totalBytes = entry.count * typeSize;
  const dataOffset = totalBytes <= 4 ? entry.valueOffset : dv.getUint32(entry.valueOffset, le);
  if (dataOffset + totalBytes > bytes.byteLength) {
    throw new Error(`TIFF tag ${entry.tag} data out of bounds`);
  }
  const out: number[] = [];
  for (let i = 0; i < entry.count; i++) {
    const pos = dataOffset + i * typeSize;
    switch (entry.type) {
      case 1:
      case 7:
        out.push(bytes[pos]!);
        break;
      case 3:
        out.push(dv.getUint16(pos, le));
        break;
      case 4:
        out.push(dv.getUint32(pos, le));
        break;
      case 6:
        out.push(dv.getInt8(pos));
        break;
      case 8:
        out.push(dv.getInt16(pos, le));
        break;
      case 9:
        out.push(dv.getInt32(pos, le));
        break;
      case 11:
        out.push(dv.getFloat32(pos, le));
        break;
      case 12:
        out.push(dv.getFloat64(pos, le));
        break;
      default:
        throw new Error(`Unsupported numeric TIFF tag type ${entry.type}`);
    }
  }
  return out;
}

function readTagAscii(
  dv: DataView,
  bytes: Uint8Array,
  entry: IfdEntry,
  le: boolean,
): string {
  const totalBytes = entry.count;
  const dataOffset = totalBytes <= 4 ? entry.valueOffset : dv.getUint32(entry.valueOffset, le);
  if (dataOffset + totalBytes > bytes.byteLength) {
    throw new Error(`TIFF ASCII tag ${entry.tag} out of bounds`);
  }
  let end = dataOffset + totalBytes;
  while (end > dataOffset && bytes[end - 1] === 0) end--;
  return new TextDecoder("ascii").decode(bytes.subarray(dataOffset, end));
}

function uncompressChunk(chunk: Uint8Array, compression: number): Uint8Array {
  if (compression === 1) return chunk;
  if (compression === 8 || compression === 32946) {
    return new Uint8Array(inflateSync(chunk));
  }
  throw new Error(`Unsupported GeoTIFF compression: ${compression}`);
}

function decodeRasterBlock(
  raw: Uint8Array,
  blockW: number,
  blockH: number,
  bitsPerSample: number,
  sampleFormat: number,
  predictor: number,
  le: boolean,
  nodata: number | undefined,
): Float32Array {
  const bytesPerSample = bitsPerSample / 8;
  const expectedBytes = blockW * blockH * bytesPerSample;
  if (raw.byteLength < expectedBytes) {
    throw new Error(
      `Truncated GeoTIFF block: expected ${expectedBytes} bytes, got ${raw.byteLength}`,
    );
  }
  const out = new Float32Array(blockW * blockH);

  if (predictor === 3) {
    if (sampleFormat !== 3 || (bitsPerSample !== 32 && bitsPerSample !== 64)) {
      throw new Error("TIFF Predictor=3 requires IEEE float32/float64 samples");
    }
    const rowBytes = blockW * bytesPerSample;
    const tmp = new Uint8Array(rowBytes);
    const sampleBuf = new Uint8Array(bytesPerSample);
    const sampleDv = new DataView(sampleBuf.buffer);
    for (let r = 0; r < blockH; r++) {
      const srcRow = r * rowBytes;
      tmp[0] = raw[srcRow]!;
      for (let k = 1; k < rowBytes; k++) {
        tmp[k] = (tmp[k - 1]! + raw[srcRow + k]!) & 0xff;
      }
      for (let c = 0; c < blockW; c++) {
        for (let b = 0; b < bytesPerSample; b++) {
          sampleBuf[b] = tmp[b * blockW + c]!;
        }
        // TIFF Tech Note 3 stores floating-point byte planes in big-endian order.
        const val =
          bitsPerSample === 32
            ? sampleDv.getFloat32(0, false)
            : sampleDv.getFloat64(0, false);
        out[r * blockW + c] =
          !Number.isFinite(val) || (nodata !== undefined && val === nodata)
            ? Number.NaN
            : val;
      }
    }
    return out;
  }

  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let r = 0; r < blockH; r++) {
    let acc = 0;
    for (let c = 0; c < blockW; c++) {
      const bytePos = (r * blockW + c) * bytesPerSample;
      let val: number;
      if (sampleFormat === 3 && bitsPerSample === 32) {
        val = dv.getFloat32(bytePos, le);
      } else if (sampleFormat === 3 && bitsPerSample === 64) {
        val = dv.getFloat64(bytePos, le);
      } else if (sampleFormat === 2 && bitsPerSample === 16) {
        if (predictor === 2) {
          acc = ((acc + dv.getInt16(bytePos, le)) << 16) >> 16;
          val = acc;
        } else {
          val = dv.getInt16(bytePos, le);
        }
      } else if (sampleFormat === 1 && bitsPerSample === 16) {
        if (predictor === 2) {
          acc = (acc + dv.getUint16(bytePos, le)) & 0xffff;
          val = acc;
        } else {
          val = dv.getUint16(bytePos, le);
        }
      } else if (sampleFormat === 2 && bitsPerSample === 32) {
        if (predictor === 2) {
          acc = (acc + dv.getInt32(bytePos, le)) | 0;
          val = acc;
        } else {
          val = dv.getInt32(bytePos, le);
        }
      } else {
        throw new Error(
          `Unsupported GeoTIFF sample format=${sampleFormat}, bits=${bitsPerSample}`,
        );
      }
      out[r * blockW + c] =
        !Number.isFinite(val) || (nodata !== undefined && val === nodata)
          ? Number.NaN
          : val;
    }
  }
  return out;
}

function mercatorMetersToLonLat(mx: number, my: number): [number, number] {
  const lon = (mx / EARTH_HALF_CIRCUMFERENCE_M) * 180;
  const lat =
    (Math.atan(Math.sinh((my / EARTH_HALF_CIRCUMFERENCE_M) * Math.PI)) * 180) /
    Math.PI;
  return [lon, lat];
}

function lonLatToMercatorMeters(lon: number, lat: number): [number, number] {
  const [u, v] = project(lon, lat);
  return [
    (u * 2 - 1) * EARTH_HALF_CIRCUMFERENCE_M,
    (1 - v * 2) * EARTH_HALF_CIRCUMFERENCE_M,
  ];
}

/**
 * Parse a single-band GeoTIFF elevation raster (float32/float64/int16/uint16/int32,
 * uncompressed or Deflate, striped or tiled, Predictor 1/2/3).
 */
export function parseGeoTiff(bytes: Uint8Array): ParsedGeoTiff {
  if (bytes.byteLength < 8) throw new Error("Truncated TIFF header");
  const byteOrder = String.fromCharCode(bytes[0]!, bytes[1]!);
  if (byteOrder !== "II" && byteOrder !== "MM") {
    throw new Error(`Invalid TIFF byte order: ${byteOrder}`);
  }
  const le = byteOrder === "II";
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint16(2, le);
  if (magic !== 42) throw new Error(`Unsupported TIFF magic: ${magic}`);
  const ifdOffset = dv.getUint32(4, le);
  if (ifdOffset + 2 > bytes.byteLength) throw new Error("TIFF IFD offset out of bounds");

  const entryCount = dv.getUint16(ifdOffset, le);
  const tags = new Map<number, IfdEntry>();
  let pos = ifdOffset + 2;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 12 > bytes.byteLength) throw new Error("Truncated TIFF IFD entry");
    const tag = dv.getUint16(pos, le);
    const type = dv.getUint16(pos + 2, le);
    const count = dv.getUint32(pos + 4, le);
    tags.set(tag, { tag, type, count, valueOffset: pos + 8 });
    pos += 12;
  }

  const getNums = (tag: number): number[] | undefined => {
    const e = tags.get(tag);
    return e ? readTagNumbers(dv, bytes, e, le) : undefined;
  };
  const getOne = (tag: number, fallback?: number): number => {
    const nums = getNums(tag);
    if (nums && nums.length > 0) return nums[0]!;
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required TIFF tag ${tag}`);
  };

  const width = getOne(256);
  const height = getOne(257);
  const bitsPerSample = getOne(258);
  const compression = getOne(259, 1);
  const samplesPerPixel = getOne(277, 1);
  const predictor = getOne(317, 1);
  const sampleFormat = getOne(339, 1);

  if (samplesPerPixel !== 1) {
    throw new Error(`DEM GeoTIFF must be single-band (SamplesPerPixel=${samplesPerPixel})`);
  }
  if (width < 1 || height < 1 || width * height > 256_000_000) {
    throw new Error(`Invalid GeoTIFF dimensions: ${width}x${height}`);
  }

  // Parse GDAL_NODATA tag (42113)
  let nodata: number | undefined;
  const nodataEntry = tags.get(42113);
  if (nodataEntry) {
    const str = readTagAscii(dv, bytes, nodataEntry, le).trim();
    if (str.length > 0 && str.toLowerCase() !== "nan") {
      const parsed = Number(str);
      if (Number.isFinite(parsed)) nodata = parsed;
    }
  }

  // Parse GeoKeyDirectoryTag (34735)
  let pixelIsPoint = false;
  let epsg: 4326 | 3857 = 4326;
  const geoKeys = getNums(34735);
  if (geoKeys && geoKeys.length >= 4) {
    const numKeys = geoKeys[3]!;
    for (let k = 0; k < numKeys; k++) {
      const base = 4 + k * 4;
      if (base + 3 >= geoKeys.length) break;
      const keyId = geoKeys[base]!;
      const tiffTagLocation = geoKeys[base + 1]!;
      const val = geoKeys[base + 3]!;
      if (tiffTagLocation !== 0) continue;
      if (keyId === 1025 && val === 2) pixelIsPoint = true;
      if (keyId === 3072 && val === 3857) epsg = 3857;
      if (keyId === 2048 && val === 4326) epsg = 4326;
    }
  }

  // Parse georeferencing: ModelPixelScaleTag (33550) + ModelTiepointTag (33922), or ModelTransformationTag (34264)
  const pixelScale = getNums(33550);
  const tiepoints = getNums(33922);
  const transform = getNums(34264);

  let originX: number;
  let originY: number;
  let scaleX: number;
  let scaleY: number;

  if (pixelScale && pixelScale.length >= 2 && tiepoints && tiepoints.length >= 6) {
    scaleX = pixelScale[0]!;
    scaleY = pixelScale[1]!;
    const [ti, tj, , tx, ty] = tiepoints as [number, number, number, number, number, number];
    if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
      throw new Error("Invalid GeoTIFF ModelPixelScaleTag");
    }
    originX = tx - ti * scaleX;
    originY = ty + tj * scaleY;
  } else if (transform && transform.length === 16) {
    scaleX = transform[0]!;
    scaleY = -transform[5]!;
    originX = transform[3]!;
    originY = transform[7]!;
    if (
      Math.abs(transform[1]!) > 1e-12 ||
      Math.abs(transform[4]!) > 1e-12 ||
      scaleX <= 0 ||
      scaleY <= 0
    ) {
      throw new Error("Rotated or non-north-up GeoTIFF ModelTransformationTag is not supported");
    }
  } else {
    throw new Error(
      "GeoTIFF missing georeferencing tags (ModelPixelScaleTag + ModelTiepointTag or ModelTransformationTag)",
    );
  }

  // Read pixel payload (strip-based or tiled)
  const elevations = new Float32Array(width * height);
  elevations.fill(Number.NaN);

  const tileOffsets = getNums(324);
  const tileByteCounts = getNums(325);
  if (tileOffsets && tileByteCounts) {
    const tileW = getOne(322);
    const tileH = getOne(323);
    const tilesAcross = Math.ceil(width / tileW);
    const tilesDown = Math.ceil(height / tileH);
    if (tileOffsets.length < tilesAcross * tilesDown) {
      throw new Error("GeoTIFF TileOffsets shorter than tile grid");
    }
    let idx = 0;
    for (let ty = 0; ty < tilesDown; ty++) {
      for (let tx = 0; tx < tilesAcross; tx++, idx++) {
        const off = tileOffsets[idx]!;
        const len = tileByteCounts[idx]!;
        if (off + len > bytes.byteLength) throw new Error("GeoTIFF tile data out of bounds");
        const raw = uncompressChunk(bytes.subarray(off, off + len), compression);
        const block = decodeRasterBlock(
          raw,
          tileW,
          tileH,
          bitsPerSample,
          sampleFormat,
          predictor,
          le,
          nodata,
        );
        const copyW = Math.min(tileW, width - tx * tileW);
        const copyH = Math.min(tileH, height - ty * tileH);
        for (let r = 0; r < copyH; r++) {
          const dstRow = (ty * tileH + r) * width + tx * tileW;
          const srcRow = r * tileW;
          for (let c = 0; c < copyW; c++) {
            elevations[dstRow + c] = block[srcRow + c]!;
          }
        }
      }
    }
  } else {
    const stripOffsets = getNums(273);
    const stripByteCounts = getNums(279);
    if (!stripOffsets || !stripByteCounts) {
      throw new Error("GeoTIFF missing both StripOffsets and TileOffsets");
    }
    const rowsPerStrip = getOne(278, height);
    for (let s = 0; s < stripOffsets.length; s++) {
      const startRow = s * rowsPerStrip;
      if (startRow >= height) break;
      const stripRows = Math.min(rowsPerStrip, height - startRow);
      const off = stripOffsets[s]!;
      const len = stripByteCounts[s]!;
      if (off + len > bytes.byteLength) throw new Error("GeoTIFF strip data out of bounds");
      const raw = uncompressChunk(bytes.subarray(off, off + len), compression);
      const block = decodeRasterBlock(
        raw,
        width,
        stripRows,
        bitsPerSample,
        sampleFormat,
        predictor,
        le,
        nodata,
      );
      elevations.set(block, startRow * width);
    }
  }

  // Compute WGS84 bounds
  const spanX = pixelIsPoint ? Math.max(1, width - 1) * scaleX : width * scaleX;
  const spanY = pixelIsPoint ? Math.max(1, height - 1) * scaleY : height * scaleY;
  const minX = originX;
  const maxX = originX + spanX;
  const maxY = originY;
  const minY = originY - spanY;

  let bounds: [number, number, number, number];
  if (epsg === 3857) {
    const [w, s] = mercatorMetersToLonLat(minX, minY);
    const [e, n] = mercatorMetersToLonLat(maxX, maxY);
    bounds = [w, s, e, n];
  } else {
    bounds = [minX, minY, maxX, maxY];
  }

  return {
    width,
    height,
    epsg,
    pixelIsPoint,
    bounds,
    originX,
    originY,
    scaleX,
    scaleY,
    nodata,
    elevations,
  };
}

export interface EncodeGeoTiffOptions {
  width: number;
  height: number;
  bounds: [number, number, number, number];
  elevations: Float32Array | Int16Array | number[];
  sampleType?: "float32" | "int16";
  compression?: "none" | "deflate";
  nodata?: number;
  pixelIsPoint?: boolean;
  tiled?: { tileWidth: number; tileHeight: number };
}

/**
 * Encode a valid single-band WGS84 GeoTIFF (uncompressed or Deflate, float32 or int16,
 * striped or tiled) with `ModelPixelScaleTag`, `ModelTiepointTag`, `GeoKeyDirectoryTag`,
 * and optional `GDAL_NODATA`.
 */
export function encodeGeoTiff(options: EncodeGeoTiffOptions): Uint8Array<ArrayBuffer> {
  const { width, height, bounds, elevations } = options;
  const sampleType = options.sampleType ?? "float32";
  const compression = options.compression ?? "none";
  const pixelIsPoint = options.pixelIsPoint ?? false;
  const count = width * height;
  if (elevations.length !== count) {
    throw new Error(`GeoTIFF elevation count mismatch: expected ${count}, got ${elevations.length}`);
  }

  const [west, south, east, north] = bounds;
  const scaleX = pixelIsPoint ? (east - west) / Math.max(1, width - 1) : (east - west) / width;
  const scaleY = pixelIsPoint ? (north - south) / Math.max(1, height - 1) : (north - south) / height;

  const bytesPerSample = sampleType === "float32" ? 4 : 2;
  const bitsPerSample = sampleType === "float32" ? 32 : 16;
  const sampleFormat = sampleType === "float32" ? 3 : 2;
  const compCode = compression === "deflate" ? 8 : 1;

  const packBlock = (blockVals: number[] | Float32Array): Uint8Array => {
    const raw = new Uint8Array(blockVals.length * bytesPerSample);
    const dv = new DataView(raw.buffer);
    for (let i = 0; i < blockVals.length; i++) {
      const v = blockVals[i]!;
      if (sampleType === "float32") {
        const outV = Number.isFinite(v)
          ? v
          : options.nodata !== undefined
            ? options.nodata
            : Number.NaN;
        dv.setFloat32(i * 4, outV, true);
      } else {
        const outV = Number.isFinite(v)
          ? Math.max(-32768, Math.min(32767, Math.round(v)))
          : (options.nodata ?? -32768);
        dv.setInt16(i * 2, outV, true);
      }
    }
    return compression === "deflate" ? new Uint8Array(deflateSync(raw)) : raw;
  };

  const chunks: Uint8Array[] = [];
  if (options.tiled) {
    const { tileWidth, tileHeight } = options.tiled;
    const tilesAcross = Math.ceil(width / tileWidth);
    const tilesDown = Math.ceil(height / tileHeight);
    for (let ty = 0; ty < tilesDown; ty++) {
      for (let tx = 0; tx < tilesAcross; tx++) {
        const block = new Float32Array(tileWidth * tileHeight);
        block.fill(Number.NaN);
        const copyW = Math.min(tileWidth, width - tx * tileWidth);
        const copyH = Math.min(tileHeight, height - ty * tileHeight);
        for (let r = 0; r < copyH; r++) {
          for (let c = 0; c < copyW; c++) {
            block[r * tileWidth + c] = elevations[(ty * tileHeight + r) * width + (tx * tileWidth + c)]!;
          }
        }
        chunks.push(packBlock(block));
      }
    }
  } else {
    const full = new Float32Array(count);
    for (let i = 0; i < count; i++) full[i] = elevations[i]!;
    chunks.push(packBlock(full));
  }

  // Build IFD tags (must be sorted by ascending tag id per TIFF spec)
  interface WriteTag {
    tag: number;
    type: number;
    count: number;
    data: Uint8Array;
  }
  const u16 = (...vals: number[]) => {
    const b = new Uint8Array(vals.length * 2);
    const dv = new DataView(b.buffer);
    vals.forEach((v, i) => dv.setUint16(i * 2, v, true));
    return b;
  };
  const u32 = (...vals: number[]) => {
    const b = new Uint8Array(vals.length * 4);
    const dv = new DataView(b.buffer);
    vals.forEach((v, i) => dv.setUint32(i * 4, v, true));
    return b;
  };
  const f64 = (...vals: number[]) => {
    const b = new Uint8Array(vals.length * 8);
    const dv = new DataView(b.buffer);
    vals.forEach((v, i) => dv.setFloat64(i * 8, v, true));
    return b;
  };

  // Placeholders for chunk offsets (filled once layout size is known)
  const offsetTagId = options.tiled ? 324 : 273;
  const countTagId = options.tiled ? 325 : 279;

  const writeTags: WriteTag[] = [
    { tag: 256, type: 4, count: 1, data: u32(width) },
    { tag: 257, type: 4, count: 1, data: u32(height) },
    { tag: 258, type: 3, count: 1, data: u16(bitsPerSample) },
    { tag: 259, type: 3, count: 1, data: u16(compCode) },
    { tag: 262, type: 3, count: 1, data: u16(1) }, // MinIsBlack
    { tag: 277, type: 3, count: 1, data: u16(1) }, // SamplesPerPixel
    { tag: 339, type: 3, count: 1, data: u16(sampleFormat) },
    { tag: 33550, type: 12, count: 3, data: f64(scaleX, scaleY, 0) },
    { tag: 33922, type: 12, count: 6, data: f64(0, 0, 0, west, north, 0) },
    {
      tag: 34735,
      type: 3,
      count: 16,
      data: u16(
        1, 1, 0, 3,
        1024, 0, 1, 2, // GTModelTypeGeoKey = Geographic
        1025, 0, 1, pixelIsPoint ? 2 : 1, // GTRasterTypeGeoKey
        2048, 0, 1, 4326, // GeographicTypeGeoKey = WGS84
      ),
    },
  ];
  if (options.tiled) {
    writeTags.push(
      { tag: 322, type: 4, count: 1, data: u32(options.tiled.tileWidth) },
      { tag: 323, type: 4, count: 1, data: u32(options.tiled.tileHeight) },
      { tag: offsetTagId, type: 4, count: chunks.length, data: u32(...chunks.map(() => 0)) },
      { tag: countTagId, type: 4, count: chunks.length, data: u32(...chunks.map((c) => c.byteLength)) },
    );
  } else {
    writeTags.push(
      { tag: offsetTagId, type: 4, count: 1, data: u32(0) },
      { tag: 278, type: 4, count: 1, data: u32(height) },
      { tag: countTagId, type: 4, count: 1, data: u32(chunks[0]!.byteLength) },
    );
  }
  if (options.nodata !== undefined) {
    const ascii = new TextEncoder().encode(`${options.nodata}\0`);
    writeTags.push({ tag: 42113, type: 2, count: ascii.byteLength, data: ascii });
  }
  writeTags.sort((a, b) => a.tag - b.tag);

  // Layout: [8B header][IFD (2 + 12*N + 4)][out-of-line tag values][chunks]
  const ifdStart = 8;
  const ifdSize = 2 + writeTags.length * 12 + 4;
  let extraOffset = ifdStart + ifdSize;
  const tagOffsets = new Map<number, number>();
  for (const t of writeTags) {
    if (t.data.byteLength > 4) {
      tagOffsets.set(t.tag, extraOffset);
      extraOffset += t.data.byteLength + (t.data.byteLength & 1);
    }
  }
  const chunkOffsets: number[] = [];
  let payloadCursor = extraOffset;
  for (const ch of chunks) {
    chunkOffsets.push(payloadCursor);
    payloadCursor += ch.byteLength;
  }
  // Fill chunk offsets into offset tag data
  const offsetTag = writeTags.find((t) => t.tag === offsetTagId)!;
  offsetTag.data = u32(...chunkOffsets);

  const out = new Uint8Array(payloadCursor);
  const dv = new DataView(out.buffer);
  out[0] = 0x49; // 'I'
  out[1] = 0x49; // 'I'
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdStart, true);

  let at = ifdStart;
  dv.setUint16(at, writeTags.length, true);
  at += 2;
  for (const t of writeTags) {
    dv.setUint16(at, t.tag, true);
    dv.setUint16(at + 2, t.type, true);
    dv.setUint32(at + 4, t.count, true);
    if (t.data.byteLength <= 4) {
      out.set(t.data, at + 8);
    } else {
      const off = tagOffsets.get(t.tag)!;
      dv.setUint32(at + 8, off, true);
      out.set(t.data, off);
    }
    at += 12;
  }
  dv.setUint32(at, 0, true); // next IFD = 0

  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, chunkOffsets[i]!);
  }
  return out;
}

// ============================================================================
// Resampling & Standalone `.atlas` v4 DEM Pyramid Importer
// ============================================================================

function rawGridToParsed(src: RawElevationGrid): ParsedGeoTiff {
  const { width, height, bounds } = src;
  const count = width * height;
  if (src.elevations.length !== count) {
    throw new Error(`Raw elevation grid length mismatch: expected ${count}, got ${src.elevations.length}`);
  }
  const elevations = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const v = src.elevations[i]!;
    elevations[i] =
      !Number.isFinite(v) || (src.nodata !== undefined && v === src.nodata)
        ? Number.NaN
        : v;
  }
  const pixelIsPoint = src.pixelIsPoint ?? false;
  const epsg = src.epsg ?? 4326;
  const [west, south, east, north] = bounds;
  let originX: number, originY: number, scaleX: number, scaleY: number;
  if (epsg === 3857) {
    const [minX, minY] = lonLatToMercatorMeters(west, south);
    const [maxX, maxY] = lonLatToMercatorMeters(east, north);
    originX = minX;
    originY = maxY;
    scaleX = pixelIsPoint ? (maxX - minX) / Math.max(1, width - 1) : (maxX - minX) / width;
    scaleY = pixelIsPoint ? (maxY - minY) / Math.max(1, height - 1) : (maxY - minY) / height;
  } else {
    originX = west;
    originY = north;
    scaleX = pixelIsPoint ? (east - west) / Math.max(1, width - 1) : (east - west) / width;
    scaleY = pixelIsPoint ? (north - south) / Math.max(1, height - 1) : (north - south) / height;
  }
  return {
    width,
    height,
    epsg,
    pixelIsPoint,
    bounds,
    originX,
    originY,
    scaleX,
    scaleY,
    nodata: src.nodata,
    elevations,
  };
}

/** Sample a single `ParsedGeoTiff` bilinearly at WGS84 `(lon, lat)`, returning `NaN` if outside/nodata. */
export function sampleGeoTiffBilinear(
  tif: ParsedGeoTiff,
  lon: number,
  lat: number,
): number {
  let xCoord: number;
  let yCoord: number;
  if (tif.epsg === 3857) {
    [xCoord, yCoord] = lonLatToMercatorMeters(lon, lat);
  } else {
    xCoord = lon;
    yCoord = lat;
  }

  let colF = (xCoord - tif.originX) / tif.scaleX;
  let rowF = (tif.originY - yCoord) / tif.scaleY;
  if (!tif.pixelIsPoint) {
    colF -= 0.5;
    rowF -= 0.5;
  }

  // Allow half-pixel outer footprint for PixelIsArea and tiny numerical epsilon for PixelIsPoint
  const margin = tif.pixelIsPoint ? 1e-6 : 0.5 + 1e-6;
  if (
    colF < -margin ||
    colF > tif.width - 1 + margin ||
    rowF < -margin ||
    rowF > tif.height - 1 + margin
  ) {
    return Number.NaN;
  }

  const cx = Math.max(0, Math.min(tif.width - 1, colF));
  const cy = Math.max(0, Math.min(tif.height - 1, rowF));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, tif.width - 1);
  const y1 = Math.min(y0 + 1, tif.height - 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const e00 = tif.elevations[y0 * tif.width + x0]!;
  const e10 = tif.elevations[y0 * tif.width + x1]!;
  const e01 = tif.elevations[y1 * tif.width + x0]!;
  const e11 = tif.elevations[y1 * tif.width + x1]!;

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
  let wSum = 0;
  if (w00 > 0 && Number.isFinite(e00)) {
    sum += w00 * e00;
    wSum += w00;
  }
  if (w10 > 0 && Number.isFinite(e10)) {
    sum += w10 * e10;
    wSum += w10;
  }
  if (w01 > 0 && Number.isFinite(e01)) {
    sum += w01 * e01;
    wSum += w01;
  }
  if (w11 > 0 && Number.isFinite(e11)) {
    sum += w11 * e11;
    wSum += w11;
  }
  return wSum > 0 ? sum / wSum : Number.NaN;
}

export interface DemImportOptions {
  /** Input GeoTIFF files, in-memory GeoTIFF buffers, or raw elevation grids. */
  sources: readonly DemInputSource[];
  /** DEM layer identifier (e.g. `"glo30"` -> family `"dem:glo30"`, prefix `"dem/glo30/"`). */
  id?: string;
  /** Human-readable archive name (defaults to `DEM <id>`). */
  name?: string;
  /** Minimum Web Mercator zoom to generate (default 0). */
  minZoom?: number;
  /** Maximum Web Mercator zoom to generate (default 12). */
  maxZoom?: number;
  /** Optional clip bounds `[west, south, east, north]`; defaults to union of source bounds. */
  bounds?: [number, number, number, number];
  /** Vertical quantization step in mm (default 100 = 0.1m). */
  scaleMm?: number;
  /** Quantized nodata sentinel (default -32768). */
  nodataVal?: number;
  /** Provenance metadata. */
  sourceUrl?: string;
  attribution?: string;
  license?: string;
  verticalDatum?: string;
  /** Optional canonical z5 shard tag (e.g. `"z5/17/11"`). */
  shard?: string;
  /** Optional progress callback. */
  progress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface DemImportResult {
  layerId: string;
  familyId: string;
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  tileCount: number;
  bytes: number;
  merkleRoot: string;
  directoryRootHash: string;
  outputPath?: string;
}

function tileRangeForBounds(
  bounds: [number, number, number, number],
  z: number,
): { txMin: number; txMax: number; tyMin: number; tyMax: number } {
  const n = 2 ** z;
  const eps = 1e-9;
  const [uMin, vMin] = project(bounds[0], bounds[3]); // west, north
  const [uMax, vMax] = project(bounds[2], bounds[1]); // east, south
  const txMin = Math.max(0, Math.min(n - 1, Math.floor(uMin * n)));
  const txMax = Math.max(txMin, Math.min(n - 1, Math.floor((uMax * n) - eps)));
  const tyMin = Math.max(0, Math.min(n - 1, Math.floor(vMin * n)));
  const tyMax = Math.max(tyMin, Math.min(n - 1, Math.floor((vMax * n) - eps)));
  return { txMin, txMax, tyMin, tyMax };
}

async function loadSources(sources: readonly DemInputSource[]): Promise<ParsedGeoTiff[]> {
  if (sources.length === 0) throw new Error("At least one DEM source is required");
  const parsed: ParsedGeoTiff[] = [];
  for (const s of sources) {
    if (s.kind === "raw-grid") {
      parsed.push(rawGridToParsed(s));
    } else if (s.kind === "geotiff-bytes") {
      parsed.push(parseGeoTiff(s.bytes));
    } else {
      const buf = new Uint8Array(await Bun.file(s.path).arrayBuffer());
      parsed.push(parseGeoTiff(buf));
    }
  }
  return parsed;
}

async function buildDemBlocksAndManifest(options: DemImportOptions): Promise<{
  manifest: Omit<Manifest, "snapshot">;
  blocks: InputBlock[];
  layerId: string;
  familyId: string;
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
}> {
  const layerId = options.id ?? "glo30";
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(layerId)) {
    throw new Error(`Invalid DEM layer id: ${layerId}`);
  }
  const minZoom = options.minZoom ?? 0;
  const maxZoom = options.maxZoom ?? 12;
  if (
    !Number.isInteger(minZoom) ||
    !Number.isInteger(maxZoom) ||
    minZoom < 0 ||
    maxZoom > 18 ||
    minZoom > maxZoom
  ) {
    throw new Error(`Invalid DEM zoom range: z${minZoom}..z${maxZoom}`);
  }
  const scaleMm = options.scaleMm ?? DEM1_DEFAULT_SCALE_MM;
  const nodataVal = options.nodataVal ?? DEM1_DEFAULT_NODATA;
  const gridSize = DEM1_DEFAULT_GRID_SIZE;
  const overlap = DEM1_DEFAULT_OVERLAP;

  const rasters = await loadSources(options.sources);

  let bounds: [number, number, number, number];
  if (options.bounds) {
    bounds = [...options.bounds];
  } else {
    let w = Infinity,
      s = Infinity,
      e = -Infinity,
      n = -Infinity;
    for (const r of rasters) {
      w = Math.min(w, r.bounds[0]);
      s = Math.min(s, r.bounds[1]);
      e = Math.max(e, r.bounds[2]);
      n = Math.max(n, r.bounds[3]);
    }
    bounds = [
      Math.max(-180, w),
      Math.max(-85.05112878, s),
      Math.min(180, e),
      Math.min(85.05112878, n),
    ];
  }

  // Collect all candidate (z, tx, ty) tiles and sort deterministically by UTF-8 key order
  const jobs: Array<{ key: string; z: number; tx: number; ty: number }> = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const { txMin, txMax, tyMin, tyMax } = tileRangeForBounds(bounds, z);
    for (let tx = txMin; tx <= txMax; tx++) {
      for (let ty = tyMin; ty <= tyMax; ty++) {
        jobs.push({ key: demTileKey(layerId, z, tx, ty), z, tx, ty });
      }
    }
  }
  jobs.sort((a, b) => compareUtf8(a.key, b.key));

  const sampleMulti = (lon: number, lat: number): number => {
    for (const r of rasters) {
      if (
        lon < r.bounds[0] - r.scaleX ||
        lon > r.bounds[2] + r.scaleX ||
        lat < r.bounds[1] - r.scaleY ||
        lat > r.bounds[3] + r.scaleY
      ) {
        continue;
      }
      const v = sampleGeoTiffBilinear(r, lon, lat);
      if (Number.isFinite(v)) return v;
    }
    return Number.NaN;
  };

  const blocks: InputBlock[] = [];
  const identities: string[] = [];
  const elevBuf = new Float32Array(gridSize * gridSize);

  for (let j = 0; j < jobs.length; j++) {
    options.signal?.throwIfAborted();
    const job = jobs[j]!;
    let validCount = 0;

    for (let row = 0; row < gridSize; row++) {
      for (let col = 0; col < gridSize; col++) {
        const [uRaw, vRaw] = demSampleMercator(
          job.z,
          job.tx,
          job.ty,
          col,
          row,
          gridSize,
          overlap,
        );
        const u = ((uRaw % 1) + 1) % 1;
        const v = Math.max(0, Math.min(1, vRaw));
        const lon = u * 360 - 180;
        const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * v))) * 180) / Math.PI;
        const elev = sampleMulti(lon, lat);
        elevBuf[row * gridSize + col] = elev;
        if (Number.isFinite(elev)) validCount++;
      }
    }

    if (validCount === 0) {
      options.progress?.(j + 1, jobs.length);
      continue;
    }

    const { raw, compressed } = encodeDem1Zstd(elevBuf, {
      width: gridSize,
      height: gridSize,
      scaleMm,
      nodataVal,
    });
    const blockHash = await sha256(compressed);
    identities.push(`${job.key}:${blockHash}`);
    blocks.push({
      key: job.key,
      bytes: compressed,
      codec: "zstd",
      rawLength: raw.byteLength,
      features: validCount,
    });
    options.progress?.(j + 1, jobs.length);
  }

  if (blocks.length === 0) {
    throw new Error("No valid elevation samples found within DEM bounds");
  }

  const fingerprint = await sha256(new TextEncoder().encode(identities.join("\n")));
  const familyId = `dem:${layerId}`;
  const sourceUrl = options.sourceUrl ?? "https://copernicus-dem-30m.s3.amazonaws.com/";
  const attribution =
    options.attribution ??
    "Copernicus DEM GLO-30 © DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018";
  const license = options.license;
  const verticalDatum = options.verticalDatum ?? "EGM2008";

  const family: DataFamily = {
    id: familyId,
    version: 1,
    schema: { id: "atlas/dem", version: 1 },
    encoding: "dem1",
    blockPrefix: `dem/${layerId}/`,
    coverage: { bounds, minZoom, maxZoom },
    provenance: {
      url: sourceUrl,
      attribution,
      fingerprint,
      ...(license ? { license } : {}),
    },
    dependencies: [],
  };

  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: options.name ?? `Terrain DEM (${layerId})`,
    source: {
      url: sourceUrl,
      sha256: fingerprint,
      attribution,
    },
    bounds,
    minZoom,
    maxZoom,
    features: 0,
    peaks: 0,
    places: [],
    tileLayers: [],
    capabilities: ["terrain-elevation"],
    limitations: [
      "Quantized numeric elevation surface (DEM1); accuracy bounded by input DEM resolution and scale_mm.",
    ],
    ...(options.shard ? { shard: options.shard } : {}),
    dem: {
      version: 1,
      layers: [
        {
          id: layerId,
          encoding: "dem1",
          tileSize: DEM1_DEFAULT_TILE_SIZE,
          overlap,
          gridSize,
          scaleMm,
          nodataVal,
          minZoom,
          maxZoom,
          bounds,
          verticalDatum,
        },
      ],
    },
    families: [family],
  };

  return { manifest, blocks, layerId, familyId, bounds, minZoom, maxZoom };
}

/** Build a deterministic standalone `.atlas` v4 DEM archive in memory. */
export async function buildDemAtlasBytes(options: DemImportOptions): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  result: DemImportResult;
}> {
  const { manifest, blocks, layerId, familyId, bounds, minZoom, maxZoom } =
    await buildDemBlocksAndManifest(options);
  const bytes = await encodePackage(manifest, blocks);

  // Extract authoritative v4 family Merkle root by reading back the encoded header/footer
  const { parseHeader, decodeIndex } = await import("../../format/src/index");
  const header = parseHeader(bytes.subarray(0, 32));
  const index = await decodeIndex(header, bytes.subarray(header.indexOffset, header.fileLength));
  const fam = index.families.find((f) => f.id === familyId);
  if (!fam) throw new Error(`Missing encoded DEM family ${familyId}`);

  return {
    bytes,
    result: {
      layerId,
      familyId,
      bounds,
      minZoom,
      maxZoom,
      tileCount: blocks.length,
      bytes: bytes.byteLength,
      merkleRoot: fam.merkleRoot,
      directoryRootHash: fam.directoryRootHash,
    },
  };
}

/**
 * Import GeoTIFF / raw elevation sources into a deterministic standalone `.atlas` v4
 * file on disk using atomic staging (never overwrites existing output).
 */
export async function importDemToAtlas(
  options: DemImportOptions & { output: string; maxBytes?: number },
): Promise<DemImportResult> {
  const { output, maxBytes = 64 * 1024 ** 3 } = options;
  if (await Bun.file(output).exists()) {
    throw new Error(`Output already exists: ${output}`);
  }
  const lock = await open(output + ".lock", "wx");
  const staging = output + ".dem.part";
  let writer: StreamWriter | undefined;
  try {
    const { manifest, blocks, layerId, familyId, bounds, minZoom, maxZoom } =
      await buildDemBlocksAndManifest(options);
    writer = await new StreamWriter(staging, maxBytes).open();
    for (const block of blocks) {
      options.signal?.throwIfAborted();
      await writer.add(block, { compress: false });
    }
    const size = await writer.finish(manifest);
    options.signal?.throwIfAborted();
    await link(staging, output);

    const { AtlasReader, FileSource } = await import("../../format/src/reader");
    const reader = await new AtlasReader(new FileSource(Bun.file(output))).open();
    try {
      const fam = reader.family(familyId);
      if (!fam) throw new Error(`Missing DEM family ${familyId} after write`);
      return {
        layerId,
        familyId,
        bounds,
        minZoom,
        maxZoom,
        tileCount: blocks.length,
        bytes: size,
        merkleRoot: fam.merkleRoot,
        directoryRootHash: fam.directoryRootHash,
        outputPath: output,
      };
    } finally {
      reader.dispose();
    }
  } catch (e) {
    await writer?.abort();
    throw e;
  } finally {
    await rm(staging, { force: true });
    await lock.close();
    await rm(output + ".lock", { force: true });
  }
}
