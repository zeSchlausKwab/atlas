import { createHash } from "node:crypto";
import { link, open, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { PNG } from "pngjs";
import { StreamWriter } from "../../cli/src/stream-writer";
import {
  project,
  sha256,
  unproject,
  type Manifest,
} from "../../format/src/index";
import {
  rasterTile,
  validateRasters,
  type RasterLayer,
} from "../../format/src/raster";
import { encodePackage, type InputBlock } from "../../format/src/writer";

const EARTH_RADIUS = 6378137;
const MERCATOR_HALF_WORLD = Math.PI * EARTH_RADIUS;
const MAX_MERCATOR_LAT = 85.05112878;

export const SENTINEL2_CLOUDLESS_DEFAULTS = {
  id: "sentinel2",
  name: "Sentinel-2 Cloudless",
  kind: "imagery" as const,
  encoding: "webp" as const,
  tileSize: 256 as const,
  minZoom: 0,
  maxZoom: 13,
  attribution:
    "Sentinel-2 cloudless by EOX IT Services GmbH (Contains modified Copernicus Sentinel data)",
  license: "CC-BY-4.0",
} as const;

export type SupportedGeoCrs = "EPSG:4326" | "EPSG:3857" | `EPSG:${number}`;

export interface GeoTiffImage {
  width: number;
  height: number;
  bands: number;
  bitsPerSample: number;
  compression: number;
  tiled: boolean;
  crs: SupportedGeoCrs;
  pixelScale?: [number, number];
  tiepoint?: [number, number, number, number, number, number];
  /** Affine transform mapping pixel (col, row) to CRS (X, Y): X = a*col + b*row + c, Y = d*col + e*row + f */
  transform: [number, number, number, number, number, number];
  bounds: [number, number, number, number];
  /** Decoded RGBA pixels (width * height * 4). */
  rgba: Uint8Array;
}

export type TileEncoderFn = (
  rgba: Uint8Array,
  width: number,
  height: number,
  encoding: RasterLayer["encoding"],
) => Promise<Uint8Array> | Uint8Array;

export interface CogImportOptions {
  /** Layer ID (e.g. "sentinel2", "imagery"). Default: "imagery". */
  id?: string;
  /** Human display name. */
  name?: string;
  kind?: RasterLayer["kind"];
  encoding?: RasterLayer["encoding"];
  tileSize?: 256 | 512;
  minZoom?: number;
  maxZoom?: number;
  /** Override detected CRS (e.g. "EPSG:4326", "EPSG:3857", "EPSG:32633"). */
  crs?: SupportedGeoCrs;
  attribution: string;
  license: string;
  sourceUrl?: string;
  sourceFilename?: string;
  /** Built-in WebP backend: "pure" (deterministic RFC 9649 VP8L, default) or "cwebp" (native CLI). */
  webpBackend?: "pure" | "cwebp";
  /** Optional quality (0-100) for native cwebp backend; ignored by lossless pure-TS encoder. */
  webpQuality?: number;
  /** Optional lossless flag for native cwebp backend (default true for deterministic output). */
  webpLossless?: boolean;
  /** Pluggable tile encoder override (required when encoding is "avif" or "jpeg"). */
  encodeTile?: TileEncoderFn;
}

export interface CogImportProgress {
  phase: "decode" | "overviews" | "tiles" | "directory" | "payload";
  completed: number;
  total: number;
}

export interface CogImportResult {
  layer: RasterLayer;
  tiles: number;
  size: number;
  output?: string;
  width: number;
  height: number;
  bands: number;
  crs: string;
}

// ============================================================================
// Pure-TypeScript RFC 9649 Lossless WebP (VP8L) Encoder
// ============================================================================

const VP8L_CODE_LENGTH_ORDER = [
  17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
] as const;

class LsbBitWriter {
  private buf = new Uint8Array(1024);
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  private ensure(extra: number) {
    const need = this.bytePos + extra;
    if (need <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < need) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.bytePos));
    this.buf = grown;
  }

  writeBits(value: number, bits: number) {
    let v = value >>> 0;
    let remaining = bits;
    while (remaining > 0) {
      const take = Math.min(remaining, 24 - this.bitCount);
      this.bitBuf |= (v & ((1 << take) - 1)) << this.bitCount;
      this.bitCount += take;
      v >>>= take;
      remaining -= take;
      while (this.bitCount >= 8) {
        this.ensure(1);
        this.buf[this.bytePos++] = this.bitBuf & 0xff;
        this.bitBuf >>>= 8;
        this.bitCount -= 8;
      }
    }
  }

  finish(): Uint8Array {
    if (this.bitCount > 0) {
      this.ensure(1);
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
    return this.buf.slice(0, this.bytePos);
  }
}

function reverseBits(code: number, len: number): number {
  let out = 0;
  let v = code;
  for (let i = 0; i < len; i++) {
    out = (out << 1) | (v & 1);
    v >>>= 1;
  }
  return out;
}

interface HuffmanNode {
  freq: number;
  sym: number;
  left?: HuffmanNode;
  right?: HuffmanNode;
}

function buildLengthLimitedCodeLengths(
  freqs: Uint32Array,
  maxBits: number,
): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) {
    if (freqs[i]! > 0) used.push(i);
  }
  if (used.length <= 1) return lengths;
  if (used.length === 2) {
    lengths[used[0]!] = 1;
    lengths[used[1]!] = 1;
    return lengths;
  }

  let scale = 1;
  for (let attempt = 0; attempt < 24; attempt++) {
    lengths.fill(0);
    const nodes: HuffmanNode[] = used.map((sym) => ({
      sym,
      freq: Math.max(1, Math.ceil(freqs[sym]! / scale)),
    }));
    while (nodes.length > 1) {
      // Deterministic sort: lowest frequency first, tie-break by smallest symbol index.
      nodes.sort((a, b) => a.freq - b.freq || a.sym - b.sym);
      const left = nodes.shift()!;
      const right = nodes.shift()!;
      nodes.push({
        sym: Math.min(left.sym, right.sym),
        freq: left.freq + right.freq,
        left,
        right,
      });
    }
    let deepest = 0;
    const walk = (node: HuffmanNode, depth: number) => {
      if (!node.left && !node.right) {
        lengths[node.sym] = depth;
        if (depth > deepest) deepest = depth;
        return;
      }
      if (node.left) walk(node.left, depth + 1);
      if (node.right) walk(node.right, depth + 1);
    };
    walk(nodes[0]!, 0);
    if (deepest <= maxBits) return lengths;
    scale *= 2;
  }

  // Deterministic uniform fallback guaranteed <= maxBits for alphabet <= 2^maxBits.
  lengths.fill(0);
  let k = 1;
  while (1 << k < used.length) k++;
  const excess = (1 << k) - used.length;
  for (let i = 0; i < used.length; i++) {
    lengths[used[i]!] = i < excess ? k - 1 : k;
  }
  return lengths;
}

function buildCanonicalCodes(
  lengths: Uint8Array,
  maxBits: number,
): Uint16Array {
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i]!;
    if (l > 0) blCount[l]!++;
  }
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym++) {
    const l = lengths[sym]!;
    if (l > 0) {
      codes[sym] = reverseBits(nextCode[l]!, l);
      nextCode[l]!++;
    }
  }
  return codes;
}

interface PrefixTable {
  lengths: Uint8Array;
  codes: Uint16Array;
}

function writeVp8lPrefixCode(
  bw: LsbBitWriter,
  freqs: Uint32Array,
  alphabetSize: number,
): PrefixTable {
  const lengths = new Uint8Array(alphabetSize);
  const codes = new Uint16Array(alphabetSize);
  const used: number[] = [];
  for (let i = 0; i < alphabetSize; i++) {
    if (freqs[i]! > 0) used.push(i);
  }

  // Simple 1-symbol code (0 bits per pixel!).
  if (used.length <= 1) {
    const s0 = used[0] ?? 0;
    bw.writeBits(1, 1); // is_simple
    bw.writeBits(0, 1); // num_symbols - 1 = 0
    if (s0 <= 1) {
      bw.writeBits(0, 1); // is_first_8bits = 0
      bw.writeBits(s0, 1);
    } else {
      bw.writeBits(1, 1); // is_first_8bits = 1
      bw.writeBits(s0, 8);
    }
    return { lengths, codes };
  }

  // Simple 2-symbol code (1 bit per pixel).
  if (used.length === 2 && used[0]! <= 255 && used[1]! <= 255) {
    const s0 = used[0]!;
    const s1 = used[1]!;
    bw.writeBits(1, 1); // is_simple
    bw.writeBits(1, 1); // num_symbols - 1 = 1
    if (s0 <= 1) {
      bw.writeBits(0, 1);
      bw.writeBits(s0, 1);
    } else {
      bw.writeBits(1, 1);
      bw.writeBits(s0, 8);
    }
    bw.writeBits(s1, 8);
    lengths[s0] = 1;
    codes[s0] = 0;
    lengths[s1] = 1;
    codes[s1] = 1;
    return { lengths, codes };
  }

  // Normal canonical prefix code (RFC 9649 §4.1).
  const builtLengths = buildLengthLimitedCodeLengths(freqs, 15);
  const builtCodes = buildCanonicalCodes(builtLengths, 15);
  lengths.set(builtLengths);
  codes.set(builtCodes);

  // RLE-encode code lengths using symbols 0..15, 17 (3..10 zeros), 18 (11..138 zeros).
  const tokens: Array<{ sym: number; extraBits: number; extraVal: number }> =
    [];
  for (let i = 0; i < alphabetSize; ) {
    const l = lengths[i]!;
    if (l === 0) {
      let run = 1;
      while (i + run < alphabetSize && lengths[i + run] === 0 && run < 138)
        run++;
      if (run >= 11) {
        tokens.push({ sym: 18, extraBits: 7, extraVal: run - 11 });
        i += run;
        continue;
      }
      if (run >= 3) {
        tokens.push({ sym: 17, extraBits: 3, extraVal: run - 3 });
        i += run;
        continue;
      }
    }
    tokens.push({ sym: l, extraBits: 0, extraVal: 0 });
    i++;
  }

  const clFreqs = new Uint32Array(19);
  for (const t of tokens) clFreqs[t.sym]!++;

  let clUsedCount = 0;
  let singleClSym = -1;
  for (let i = 0; i < 19; i++) {
    if (clFreqs[i]! > 0) {
      clUsedCount++;
      singleClSym = i;
    }
  }

  let clLengths: Uint8Array;
  let clCodes: Uint16Array;
  if (clUsedCount === 1) {
    // Emit a valid 2-symbol code-length tree (1 bit each) for universal libwebp compatibility.
    const secondSym = singleClSym === 0 ? 1 : 0;
    clLengths = new Uint8Array(19);
    clLengths[singleClSym] = 1;
    clLengths[secondSym] = 1;
    clCodes = buildCanonicalCodes(clLengths, 7);
  } else {
    clLengths = buildLengthLimitedCodeLengths(clFreqs, 7);
    clCodes = buildCanonicalCodes(clLengths, 7);
  }

  let numCodeLengths = 4;
  for (let idx = VP8L_CODE_LENGTH_ORDER.length - 1; idx >= 4; idx--) {
    if (clLengths[VP8L_CODE_LENGTH_ORDER[idx]!]! > 0) {
      numCodeLengths = idx + 1;
      break;
    }
  }

  bw.writeBits(0, 1); // is_simple = 0 (normal code)
  bw.writeBits(numCodeLengths - 4, 4);
  for (let idx = 0; idx < numCodeLengths; idx++) {
    bw.writeBits(clLengths[VP8L_CODE_LENGTH_ORDER[idx]!]!, 3);
  }
  bw.writeBits(0, 1); // use_max_symbol = 0 (full alphabet)

  for (const t of tokens) {
    bw.writeBits(clCodes[t.sym]!, clLengths[t.sym]!);
    if (t.extraBits > 0) bw.writeBits(t.extraVal, t.extraBits);
  }

  return { lengths, codes };
}

/** Deterministic pure-TypeScript RFC 9649 Lossless WebP (VP8L) encoder. */
export function encodeLosslessWebP(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 16384 ||
    height > 16384
  )
    throw new Error("Invalid WebP dimensions");
  const pixelCount = width * height;
  if (rgba.byteLength !== pixelCount * 4)
    throw new Error("RGBA buffer size disagrees with dimensions");

  const gFreq = new Uint32Array(280);
  const rFreq = new Uint32Array(256);
  const bFreq = new Uint32Array(256);
  const aFreq = new Uint32Array(256);
  let alphaIsUsed = false;

  for (let i = 0; i < rgba.byteLength; i += 4) {
    rFreq[rgba[i]!]!++;
    gFreq[rgba[i + 1]!]!++;
    bFreq[rgba[i + 2]!]!++;
    const a = rgba[i + 3]!;
    aFreq[a]!++;
    if (a !== 255) alphaIsUsed = true;
  }

  const bw = new LsbBitWriter();
  bw.writeBits(0, 1); // no transforms
  bw.writeBits(0, 1); // no color cache
  bw.writeBits(0, 1); // no meta prefix codes

  const gTable = writeVp8lPrefixCode(bw, gFreq, 280);
  const rTable = writeVp8lPrefixCode(bw, rFreq, 256);
  const bTable = writeVp8lPrefixCode(bw, bFreq, 256);
  const aTable = writeVp8lPrefixCode(bw, aFreq, 256);
  writeVp8lPrefixCode(bw, new Uint32Array(40), 40); // distance table (unused)

  for (let i = 0; i < rgba.byteLength; i += 4) {
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    const a = rgba[i + 3]!;
    // VP8L channel order is G, R, B, A.
    const gl = gTable.lengths[g]!;
    if (gl) bw.writeBits(gTable.codes[g]!, gl);
    const rl = rTable.lengths[r]!;
    if (rl) bw.writeBits(rTable.codes[r]!, rl);
    const bl = bTable.lengths[b]!;
    if (bl) bw.writeBits(bTable.codes[b]!, bl);
    const al = aTable.lengths[a]!;
    if (al) bw.writeBits(aTable.codes[a]!, al);
  }

  const bitstream = bw.finish();
  const vp8lSize = 5 + bitstream.byteLength;
  const pad = vp8lSize & 1;
  const riffSize = 4 + 8 + vp8lSize + pad;
  const out = new Uint8Array(8 + riffSize);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  dv.setUint32(16, vp8lSize, true);
  out[20] = 0x2f; // VP8L signature
  const headerBits =
    ((width - 1) & 0x3fff) |
    (((height - 1) & 0x3fff) << 14) |
    ((alphaIsUsed ? 1 : 0) << 28);
  dv.setUint32(21, headerBits >>> 0, true);
  out.set(bitstream, 25);
  return out;
}

/** Deterministic lossless PNG tile encoder using pngjs. */
export function encodeLosslessPng(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return new Uint8Array(PNG.sync.write(png, { deflateLevel: 6 }));
}

/** Optional native `cwebp` tile encoder (uses PNG stdin -> WebP stdout). */
export function createCwebpTileEncoder(
  options: { lossless?: boolean; quality?: number } = {},
): TileEncoderFn {
  const lossless = options.lossless !== false;
  const quality = options.quality ?? 82;
  return (rgba, width, height, encoding) => {
    if (encoding !== "webp")
      throw new Error(`cwebp encoder only supports webp, got ${encoding}`);
    const pngBytes = encodeLosslessPng(rgba, width, height);
    const args = lossless
      ? ["cwebp", "-quiet", "-lossless", "-z", "6", "-o", "-", "--", "-"]
      : ["cwebp", "-quiet", "-q", String(quality), "-o", "-", "--", "-"];
    const proc = Bun.spawnSync(args, {
      stdin: pngBytes,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        `cwebp failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
      );
    }
    return new Uint8Array(proc.stdout);
  };
}

// ============================================================================
// Pure-TypeScript GeoTIFF / Cloud-Optimized GeoTIFF Reader
// ============================================================================

const TIFF_TYPE_SIZES: Record<number, number> = {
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
  16: 8, // LONG8 (BigTIFF)
  17: 8, // SLONG8 (BigTIFF)
  18: 8, // IFD8 (BigTIFF)
};

function readTiffTagValues(
  bytes: Uint8Array,
  dv: DataView,
  littleEndian: boolean,
  type: number,
  count: number,
  valueOffsetFieldStart: number,
  isBigTiff: boolean,
): number[] | string {
  const unitSize = TIFF_TYPE_SIZES[type];
  if (!unitSize) throw new Error(`Unsupported TIFF tag type: ${type}`);
  const totalBytes = count * unitSize;
  const inlineLimit = isBigTiff ? 8 : 4;
  let dataStart: number;
  if (totalBytes <= inlineLimit) {
    dataStart = valueOffsetFieldStart;
  } else {
    dataStart = isBigTiff
      ? Number(dv.getBigUint64(valueOffsetFieldStart, littleEndian))
      : dv.getUint32(valueOffsetFieldStart, littleEndian);
  }
  if (
    !Number.isSafeInteger(dataStart) ||
    dataStart < 0 ||
    dataStart + totalBytes > bytes.byteLength
  )
    throw new Error("TIFF tag data out of bounds");

  if (type === 2) {
    let end = dataStart + totalBytes;
    while (end > dataStart && bytes[end - 1] === 0) end--;
    return new TextDecoder().decode(bytes.subarray(dataStart, end));
  }

  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const at = dataStart + i * unitSize;
    switch (type) {
      case 1:
      case 7:
        out.push(bytes[at]!);
        break;
      case 6:
        out.push(dv.getInt8(at));
        break;
      case 3:
        out.push(dv.getUint16(at, littleEndian));
        break;
      case 8:
        out.push(dv.getInt16(at, littleEndian));
        break;
      case 4:
        out.push(dv.getUint32(at, littleEndian));
        break;
      case 9:
        out.push(dv.getInt32(at, littleEndian));
        break;
      case 5: {
        const num = dv.getUint32(at, littleEndian);
        const den = dv.getUint32(at + 4, littleEndian);
        out.push(den ? num / den : 0);
        break;
      }
      case 10: {
        const num = dv.getInt32(at, littleEndian);
        const den = dv.getInt32(at + 4, littleEndian);
        out.push(den ? num / den : 0);
        break;
      }
      case 11:
        out.push(dv.getFloat32(at, littleEndian));
        break;
      case 12:
        out.push(dv.getFloat64(at, littleEndian));
        break;
      case 16:
      case 18:
        out.push(Number(dv.getBigUint64(at, littleEndian)));
        break;
      case 17:
        out.push(Number(dv.getBigInt64(at, littleEndian)));
        break;
    }
  }
  return out;
}

function undoHorizontalPredictor(
  buf: Uint8Array,
  rowWidth: number,
  rows: number,
  channels: number,
  bytesPerSample: number,
  littleEndian: boolean,
) {
  if (bytesPerSample === 1) {
    for (let r = 0; r < rows; r++) {
      const rowOff = r * rowWidth * channels;
      for (let x = channels; x < rowWidth * channels; x++) {
        buf[rowOff + x] = (buf[rowOff + x]! + buf[rowOff + x - channels]!) & 0xff;
      }
    }
  } else if (bytesPerSample === 2) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let r = 0; r < rows; r++) {
      const rowOff = r * rowWidth * channels * 2;
      for (let c = 0; c < channels; c++) {
        let acc = dv.getUint16(rowOff + c * 2, littleEndian);
        for (let x = 1; x < rowWidth; x++) {
          const at = rowOff + (x * channels + c) * 2;
          acc = (acc + dv.getUint16(at, littleEndian)) & 0xffff;
          dv.setUint16(at, acc, littleEndian);
        }
      }
    }
  }
}

function detectCrsFromGeoKeys(
  geoKeys: number[] | undefined,
  sampleX: number,
  sampleY: number,
): SupportedGeoCrs {
  if (geoKeys && geoKeys.length >= 4) {
    const numKeys = geoKeys[3]!;
    let modelType = 0;
    let geographicType = 0;
    let projectedType = 0;
    for (let i = 0; i < numKeys && 4 + i * 4 + 3 < geoKeys.length; i++) {
      const base = 4 + i * 4;
      const keyId = geoKeys[base]!;
      const tiffTagLocation = geoKeys[base + 1]!;
      const value = geoKeys[base + 3]!;
      if (tiffTagLocation !== 0) continue;
      if (keyId === 1024) modelType = value;
      else if (keyId === 2048) geographicType = value;
      else if (keyId === 3072) projectedType = value;
    }
    if (projectedType === 3857 || projectedType === 900913) return "EPSG:3857";
    if (
      (projectedType >= 32601 && projectedType <= 32660) ||
      (projectedType >= 32701 && projectedType <= 32760)
    )
      return `EPSG:${projectedType}`;
    if (geographicType === 4326 || modelType === 2) return "EPSG:4326";
    if (projectedType > 0) return `EPSG:${projectedType}`;
  }
  if (Math.abs(sampleX) <= 180 && Math.abs(sampleY) <= 90) return "EPSG:4326";
  return "EPSG:3857";
}

// WGS84 UTM forward / inverse projection for Sentinel-2 UTM COGs (EPSG:32601..32760).
function parseUtmEpsg(
  crs: string,
): { zone: number; southern: boolean } | undefined {
  const m = /^EPSG:(326|327)(\d{2})$/.exec(crs);
  if (!m) return undefined;
  const zone = Number(m[2]);
  if (zone < 1 || zone > 60) return undefined;
  return { zone, southern: m[1] === "327" };
}

function wgs84ToUtm(
  lonDeg: number,
  latDeg: number,
  zone: number,
  southern: boolean,
): [number, number] {
  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const e2 = 2 * f - f * f;
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996;
  const lon0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const tanLat = Math.tan(lat);
  const N = a / Math.sqrt(1 - e2 * sinLat * sinLat);
  const T = tanLat * tanLat;
  const C = ep2 * cosLat * cosLat;
  const A = cosLat * (lon - lon0);
  const M =
    a *
    ((1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256) * lat -
      ((3 * e2) / 8 + (3 * e2 * e2) / 32 + (45 * e2 ** 3) / 1024) *
        Math.sin(2 * lat) +
      ((15 * e2 * e2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * lat) -
      ((35 * e2 ** 3) / 3072) * Math.sin(6 * lat));
  const easting =
    k0 *
      N *
      (A +
        ((1 - T + C) * A ** 3) / 6 +
        ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5) / 120) +
    500000;
  const northing =
    k0 *
      (M +
        N *
          tanLat *
          ((A * A) / 2 +
            ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24 +
            ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6) / 720)) +
    (southern ? 10000000 : 0);
  return [easting, northing];
}

function utmToWgs84(
  easting: number,
  northing: number,
  zone: number,
  southern: boolean,
): [number, number] {
  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const e2 = 2 * f - f * f;
  const ep2 = e2 / (1 - e2);
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const k0 = 0.9996;
  const x = easting - 500000;
  const y = southern ? northing - 10000000 : northing;
  const M = y / k0;
  const mu =
    M / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const sinP = Math.sin(phi1);
  const cosP = Math.cos(phi1);
  const tanP = Math.tan(phi1);
  const N1 = a / Math.sqrt(1 - e2 * sinP * sinP);
  const T1 = tanP * tanP;
  const C1 = ep2 * cosP * cosP;
  const R1 = (a * (1 - e2)) / Math.pow(1 - e2 * sinP * sinP, 1.5);
  const D = x / (N1 * k0);
  const lat =
    phi1 -
    ((N1 * tanP) / R1) *
      ((D * D) / 2 -
        ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4) / 24 +
        ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) *
          D ** 6) /
          720);
  const lon0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const lon =
    lon0 +
    (D -
      ((1 + 2 * T1 + C1) * D ** 3) / 6 +
      ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) *
        D ** 5) /
        120) /
      cosP;
  return [(lon * 180) / Math.PI, (lat * 180) / Math.PI];
}

function crsPointToWgs84(
  x: number,
  y: number,
  crs: SupportedGeoCrs,
): [number, number] {
  if (crs === "EPSG:4326") return [x, y];
  if (crs === "EPSG:3857") {
    const nx = (x / MERCATOR_HALF_WORLD + 1) / 2;
    const ny = (1 - y / MERCATOR_HALF_WORLD) / 2;
    return unproject(nx, ny);
  }
  const utm = parseUtmEpsg(crs);
  if (utm) return utmToWgs84(x, y, utm.zone, utm.southern);
  throw new Error(`Unsupported GeoTIFF CRS: ${crs}`);
}

function mercatorNormToCrs(
  nx: number,
  ny: number,
  crs: SupportedGeoCrs,
): [number, number] {
  if (crs === "EPSG:3857") {
    return [
      (nx * 2 - 1) * MERCATOR_HALF_WORLD,
      (1 - ny * 2) * MERCATOR_HALF_WORLD,
    ];
  }
  const [lon, lat] = unproject(nx, ny);
  if (crs === "EPSG:4326") return [lon, lat];
  const utm = parseUtmEpsg(crs);
  if (utm) return wgs84ToUtm(lon, lat, utm.zone, utm.southern);
  throw new Error(`Unsupported GeoTIFF CRS: ${crs}`);
}

/** Decode an RGB/RGBA/Grayscale GeoTIFF or Cloud-Optimized GeoTIFF (uncompressed or deflate, strips or tiles). */
export function parseGeoTiff(
  bytes: Uint8Array,
  crsOverride?: SupportedGeoCrs,
): GeoTiffImage {
  if (bytes.byteLength < 16) throw new Error("Truncated GeoTIFF header");
  const endian0 = bytes[0];
  const endian1 = bytes[1];
  let littleEndian: boolean;
  if (endian0 === 0x49 && endian1 === 0x49) littleEndian = true;
  else if (endian0 === 0x4d && endian1 === 0x4d) littleEndian = false;
  else throw new Error("Invalid TIFF byte order marker");

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint16(2, littleEndian);
  const isBigTiff = magic === 43;
  if (magic !== 42 && !isBigTiff)
    throw new Error(`Invalid TIFF magic: ${magic}`);

  let ifdOffset: number;
  if (isBigTiff) {
    if (dv.getUint16(4, littleEndian) !== 8 || dv.getUint16(6, littleEndian) !== 0)
      throw new Error("Unsupported BigTIFF header");
    ifdOffset = Number(dv.getBigUint64(8, littleEndian));
  } else {
    ifdOffset = dv.getUint32(4, littleEndian);
  }
  if (!Number.isSafeInteger(ifdOffset) || ifdOffset < 8 || ifdOffset >= bytes.byteLength)
    throw new Error("Invalid TIFF IFD offset");

  const tags = new Map<number, number[] | string>();
  const entryCount = isBigTiff
    ? Number(dv.getBigUint64(ifdOffset, littleEndian))
    : dv.getUint16(ifdOffset, littleEndian);
  const entrySize = isBigTiff ? 20 : 12;
  const entriesStart = ifdOffset + (isBigTiff ? 8 : 2);
  if (entriesStart + entryCount * entrySize > bytes.byteLength)
    throw new Error("Truncated TIFF IFD entries");

  for (let i = 0; i < entryCount; i++) {
    const base = entriesStart + i * entrySize;
    const tagId = dv.getUint16(base, littleEndian);
    const type = dv.getUint16(base + 2, littleEndian);
    const count = isBigTiff
      ? Number(dv.getBigUint64(base + 4, littleEndian))
      : dv.getUint32(base + 4, littleEndian);
    const valOffField = base + (isBigTiff ? 12 : 8);
    if (!TIFF_TYPE_SIZES[type]) continue;
    tags.set(
      tagId,
      readTiffTagValues(
        bytes,
        dv,
        littleEndian,
        type,
        count,
        valOffField,
        isBigTiff,
      ),
    );
  }

  const numArr = (id: number): number[] | undefined => {
    const v = tags.get(id);
    return Array.isArray(v) ? v : undefined;
  };
  const num1 = (id: number, fallback?: number): number => {
    const v = numArr(id);
    if (v && v.length > 0) return v[0]!;
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required TIFF tag ${id}`);
  };

  const width = num1(256);
  const height = num1(257);
  if (width < 1 || height < 1 || width * height > 64 * 1024 * 1024)
    throw new Error(`Unsupported GeoTIFF dimensions: ${width}x${height}`);

  const bands = num1(277, 1);
  if (![1, 3, 4].includes(bands))
    throw new Error(`Unsupported SamplesPerPixel (${bands}); expected 1, 3, or 4`);

  const bpsArr = numArr(258) ?? [8];
  const bitsPerSample = bpsArr[0]!;
  if (bitsPerSample !== 8 && bitsPerSample !== 16)
    throw new Error(`Unsupported BitsPerSample (${bitsPerSample}); expected 8 or 16`);
  if (bpsArr.some((b) => b !== bitsPerSample))
    throw new Error("Mixed BitsPerSample across bands is unsupported");

  const compression = num1(259, 1);
  if (compression !== 1 && compression !== 8 && compression !== 32946)
    throw new Error(
      `Unsupported GeoTIFF compression (${compression}); expected uncompressed (1) or deflate (8/32946)`,
    );

  const planarConfig = num1(284, 1);
  if (planarConfig !== 1 && planarConfig !== 2)
    throw new Error(`Unsupported PlanarConfiguration: ${planarConfig}`);

  const predictor = num1(317, 1);
  if (predictor !== 1 && predictor !== 2)
    throw new Error(`Unsupported TIFF Predictor: ${predictor}`);

  const nodataRaw = tags.get(42113);
  const nodataVal =
    typeof nodataRaw === "string" && nodataRaw.trim().length > 0
      ? Number(nodataRaw.trim())
      : undefined;

  // Georeferencing: ModelPixelScaleTag (33550) + ModelTiepointTag (33922), or ModelTransformationTag (34264).
  const scaleTag = numArr(33550);
  const tieTag = numArr(33922);
  const transTag = numArr(34264);
  let transform: [number, number, number, number, number, number];
  let pixelScale: [number, number] | undefined;
  let tiepoint: [number, number, number, number, number, number] | undefined;

  if (scaleTag && scaleTag.length >= 2 && tieTag && tieTag.length >= 6) {
    const sx = scaleTag[0]!;
    const sy = scaleTag[1]!;
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx <= 0 || sy <= 0)
      throw new Error("Invalid ModelPixelScaleTag");
    const [i0, j0, k0, x0, y0, z0] = tieTag as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    pixelScale = [sx, sy];
    tiepoint = [i0, j0, k0, x0, y0, z0];
    // X = x0 + (col - i0) * sx, Y = y0 - (row - j0) * sy
    transform = [sx, 0, x0 - i0 * sx, 0, -sy, y0 + j0 * sy];
  } else if (transTag && transTag.length === 16) {
    transform = [
      transTag[0]!,
      transTag[1]!,
      transTag[3]!,
      transTag[4]!,
      transTag[5]!,
      transTag[7]!,
    ];
  } else {
    throw new Error(
      "GeoTIFF missing georeferencing tags (ModelPixelScaleTag + ModelTiepointTag or ModelTransformationTag)",
    );
  }

  const centerX =
    transform[0] * (width / 2) + transform[1] * (height / 2) + transform[2];
  const centerY =
    transform[3] * (width / 2) + transform[4] * (height / 2) + transform[5];
  const crs =
    crsOverride ?? detectCrsFromGeoKeys(numArr(34735), centerX, centerY);

  // Sample border points to get exact WGS84 bounds even for curved CRS (e.g. UTM).
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const edgeSamples = 16;
  const sampleCorner = (col: number, row: number) => {
    const cx = transform[0] * col + transform[1] * row + transform[2];
    const cy = transform[3] * col + transform[4] * row + transform[5];
    const [lon, lat] = crsPointToWgs84(cx, cy, crs);
    if (lon < west) west = lon;
    if (lon > east) east = lon;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  };
  for (let i = 0; i <= edgeSamples; i++) {
    const t = i / edgeSamples;
    sampleCorner(t * width, 0);
    sampleCorner(t * width, height);
    sampleCorner(0, t * height);
    sampleCorner(width, t * height);
  }
  west = Math.max(-180, west);
  east = Math.min(180, east);
  south = Math.max(-MAX_MERCATOR_LAT, south);
  north = Math.min(MAX_MERCATOR_LAT, north);
  if (!(west < east && south < north))
    throw new Error("Invalid GeoTIFF geographic bounds");

  // Decode pixel payload from tiles (COG) or strips.
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  const bytesPerSample = bitsPerSample / 8;
  const tileWidth = numArr(322)?.[0];
  const tileHeight = numArr(323)?.[0];
  const tileOffsets = numArr(324);
  const tileByteCounts = numArr(325);
  const tiled =
    tileWidth !== undefined &&
    tileHeight !== undefined &&
    tileOffsets !== undefined &&
    tileByteCounts !== undefined;

  const decompressChunk = (offset: number, count: number): Uint8Array => {
    if (offset < 0 || count < 0 || offset + count > bytes.byteLength)
      throw new Error("TIFF data chunk out of bounds");
    const slice = bytes.subarray(offset, offset + count);
    if (compression === 1) return slice.slice();
    return new Uint8Array(inflateSync(slice));
  };

  const readSample8 = (
    chunk: Uint8Array,
    chunkDv: DataView,
    sampleIndex: number,
  ): number => {
    if (bytesPerSample === 1) return chunk[sampleIndex]!;
    return chunkDv.getUint16(sampleIndex * 2, littleEndian) >>> 8;
  };

  if (tiled) {
    if (tileWidth! < 1 || tileHeight! < 1)
      throw new Error("Invalid TIFF tile dimensions");
    const tilesAcross = Math.ceil(width / tileWidth!);
    const tilesDown = Math.ceil(height / tileHeight!);
    const tilesPerPlane = tilesAcross * tilesDown;
    const expectedTiles = planarConfig === 1 ? tilesPerPlane : tilesPerPlane * bands;
    if (tileOffsets!.length < expectedTiles || tileByteCounts!.length < expectedTiles)
      throw new Error("Truncated TIFF tile offset/bytecount table");

    const channelsPerChunk = planarConfig === 1 ? bands : 1;
    for (let idx = 0; idx < expectedTiles; idx++) {
      const plane = planarConfig === 1 ? 0 : Math.floor(idx / tilesPerPlane);
      const tileInPlane = planarConfig === 1 ? idx : idx % tilesPerPlane;
      const tx = tileInPlane % tilesAcross;
      const ty = Math.floor(tileInPlane / tilesAcross);
      const chunk = decompressChunk(tileOffsets![idx]!, tileByteCounts![idx]!);
      if (predictor === 2) {
        undoHorizontalPredictor(
          chunk,
          tileWidth!,
          tileHeight!,
          channelsPerChunk,
          bytesPerSample,
          littleEndian,
        );
      }
      const chunkDv = new DataView(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength,
      );
      const copyW = Math.min(tileWidth!, width - tx * tileWidth!);
      const copyH = Math.min(tileHeight!, height - ty * tileHeight!);
      for (let py = 0; py < copyH; py++) {
        const dstY = ty * tileHeight! + py;
        for (let px = 0; px < copyW; px++) {
          const dstX = tx * tileWidth! + px;
          const dstOff = (dstY * width + dstX) * 4;
          const srcBase = (py * tileWidth! + px) * channelsPerChunk;
          if (planarConfig === 1) {
            if (bands === 1) {
              const v = readSample8(chunk, chunkDv, srcBase);
              rgba[dstOff] = v;
              rgba[dstOff + 1] = v;
              rgba[dstOff + 2] = v;
              rgba[dstOff + 3] =
                nodataVal !== undefined && v === nodataVal ? 0 : 255;
            } else {
              const r = readSample8(chunk, chunkDv, srcBase);
              const g = readSample8(chunk, chunkDv, srcBase + 1);
              const b = readSample8(chunk, chunkDv, srcBase + 2);
              const a =
                bands === 4
                  ? readSample8(chunk, chunkDv, srcBase + 3)
                  : nodataVal !== undefined &&
                      r === nodataVal &&
                      g === nodataVal &&
                      b === nodataVal
                    ? 0
                    : 255;
              rgba[dstOff] = r;
              rgba[dstOff + 1] = g;
              rgba[dstOff + 2] = b;
              rgba[dstOff + 3] = a;
            }
          } else {
            const v = readSample8(chunk, chunkDv, srcBase);
            if (bands === 1) {
              rgba[dstOff] = v;
              rgba[dstOff + 1] = v;
              rgba[dstOff + 2] = v;
              rgba[dstOff + 3] =
                nodataVal !== undefined && v === nodataVal ? 0 : 255;
            } else {
              rgba[dstOff + plane] = v;
            }
          }
        }
      }
    }
  } else {
    const stripOffsets = numArr(273);
    const stripByteCounts = numArr(279);
    const rowsPerStrip = num1(278, height);
    if (!stripOffsets || !stripByteCounts)
      throw new Error("GeoTIFF missing StripOffsets/StripByteCounts or TileOffsets");
    const stripsPerPlane = Math.ceil(height / rowsPerStrip);
    const expectedStrips =
      planarConfig === 1 ? stripsPerPlane : stripsPerPlane * bands;
    if (
      stripOffsets.length < expectedStrips ||
      stripByteCounts.length < expectedStrips
    )
      throw new Error("Truncated TIFF strip offset/bytecount table");

    const channelsPerChunk = planarConfig === 1 ? bands : 1;
    for (let idx = 0; idx < expectedStrips; idx++) {
      const plane = planarConfig === 1 ? 0 : Math.floor(idx / stripsPerPlane);
      const stripInPlane = planarConfig === 1 ? idx : idx % stripsPerPlane;
      const startRow = stripInPlane * rowsPerStrip;
      const stripRows = Math.min(rowsPerStrip, height - startRow);
      const chunk = decompressChunk(stripOffsets[idx]!, stripByteCounts[idx]!);
      if (predictor === 2) {
        undoHorizontalPredictor(
          chunk,
          width,
          stripRows,
          channelsPerChunk,
          bytesPerSample,
          littleEndian,
        );
      }
      const chunkDv = new DataView(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength,
      );
      for (let py = 0; py < stripRows; py++) {
        const dstY = startRow + py;
        for (let px = 0; px < width; px++) {
          const dstOff = (dstY * width + px) * 4;
          const srcBase = (py * width + px) * channelsPerChunk;
          if (planarConfig === 1) {
            if (bands === 1) {
              const v = readSample8(chunk, chunkDv, srcBase);
              rgba[dstOff] = v;
              rgba[dstOff + 1] = v;
              rgba[dstOff + 2] = v;
              rgba[dstOff + 3] =
                nodataVal !== undefined && v === nodataVal ? 0 : 255;
            } else {
              const r = readSample8(chunk, chunkDv, srcBase);
              const g = readSample8(chunk, chunkDv, srcBase + 1);
              const b = readSample8(chunk, chunkDv, srcBase + 2);
              const a =
                bands === 4
                  ? readSample8(chunk, chunkDv, srcBase + 3)
                  : nodataVal !== undefined &&
                      r === nodataVal &&
                      g === nodataVal &&
                      b === nodataVal
                    ? 0
                    : 255;
              rgba[dstOff] = r;
              rgba[dstOff + 1] = g;
              rgba[dstOff + 2] = b;
              rgba[dstOff + 3] = a;
            }
          } else {
            const v = readSample8(chunk, chunkDv, srcBase);
            if (bands === 1) {
              rgba[dstOff] = v;
              rgba[dstOff + 1] = v;
              rgba[dstOff + 2] = v;
              rgba[dstOff + 3] =
                nodataVal !== undefined && v === nodataVal ? 0 : 255;
            } else {
              rgba[dstOff + plane] = v;
            }
          }
        }
      }
    }
  }

  if (planarConfig === 2 && bands === 3 && nodataVal !== undefined) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (
        rgba[i] === nodataVal &&
        rgba[i + 1] === nodataVal &&
        rgba[i + 2] === nodataVal
      ) {
        rgba[i + 3] = 0;
      }
    }
  }

  return {
    width,
    height,
    bands,
    bitsPerSample,
    compression,
    tiled,
    crs,
    pixelScale,
    tiepoint,
    transform,
    bounds: [west, south, east, north],
    rgba,
  };
}

// ============================================================================
// Overview Pyramid & Web Mercator Reprojection / Tiling
// ============================================================================

interface PixelLevel {
  width: number;
  height: number;
  data: Uint8Array;
}

function buildOverviewLevel(source: PixelLevel): PixelLevel {
  const width = Math.ceil(source.width / 2);
  const height = Math.ceil(source.height / 2);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let j = y * 2; j < Math.min(y * 2 + 2, source.height); j++) {
        for (let i = x * 2; i < Math.min(x * 2 + 2, source.width); i++) {
          const k = (j * source.width + i) * 4;
          const alpha = source.data[k + 3]!;
          r += source.data[k]! * alpha;
          g += source.data[k + 1]! * alpha;
          b += source.data[k + 2]! * alpha;
          a += alpha;
          count++;
        }
      }
      const dst = (y * width + x) * 4;
      if (a > 0) {
        data[dst] = Math.round(r / a);
        data[dst + 1] = Math.round(g / a);
        data[dst + 2] = Math.round(b / a);
      }
      data[dst + 3] = Math.round(a / count);
    }
  }
  return { width, height, data };
}

function sampleBilinear(
  level: PixelLevel,
  x: number,
  y: number,
  out: Uint8Array,
  at: number,
): boolean {
  const left = Math.floor(x);
  const top = Math.floor(y);
  const fx = x - left;
  const fy = y - top;
  let a = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let j = 0; j < 2; j++) {
    const sy = Math.max(0, Math.min(level.height - 1, top + j));
    const wy = j ? fy : 1 - fy;
    for (let i = 0; i < 2; i++) {
      const sx = Math.max(0, Math.min(level.width - 1, left + i));
      const wx = i ? fx : 1 - fx;
      const k = (sy * level.width + sx) * 4;
      const alpha = level.data[k + 3]!;
      const weight = wx * wy * alpha;
      a += weight;
      r += level.data[k]! * weight;
      g += level.data[k + 1]! * weight;
      b += level.data[k + 2]! * weight;
    }
  }
  if (a <= 0.5) return false;
  out[at] = Math.round(r / a);
  out[at + 1] = Math.round(g / a);
  out[at + 2] = Math.round(b / a);
  out[at + 3] = Math.round(a);
  return true;
}

function invertAffine(
  t: [number, number, number, number, number, number],
): [number, number, number, number, number, number] {
  const [a, b, c, d, e, f] = t;
  const det = a * e - b * d;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-18)
    throw new Error("Singular GeoTIFF georeferencing transform");
  return [
    e / det,
    -b / det,
    (b * f - c * e) / det,
    -d / det,
    a / det,
    (c * d - a * f) / det,
  ];
}

function deriveMaxZoom(geo: GeoTiffImage, tileSize: number): number {
  const [w, n] = project(geo.bounds[0], geo.bounds[3]);
  const [e, s] = project(geo.bounds[2], geo.bounds[1]);
  const spanX = Math.max(1e-12, e - w);
  const spanY = Math.max(1e-12, s - n);
  const z = Math.floor(
    Math.log2(Math.min(geo.width / (spanX * tileSize), geo.height / (spanY * tileSize))) +
      1e-9,
  );
  return Math.max(0, Math.min(18, z));
}

function listPyramidTiles(
  bounds: [number, number, number, number],
  minZoom: number,
  maxZoom: number,
): Array<{ z: number; x: number; y: number }> {
  const [w, n] = project(bounds[0], bounds[3]);
  const [e, s] = project(bounds[2], bounds[1]);
  const tiles: Array<{ z: number; x: number; y: number }> = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const scale = 2 ** z;
    const x0 = Math.max(0, Math.floor(w * scale));
    const x1 = Math.min(scale, Math.ceil(e * scale));
    const y0 = Math.max(0, Math.floor(n * scale));
    const y1 = Math.min(scale, Math.ceil(s * scale));
    for (let x = x0; x < x1; x++) {
      for (let y = y0; y < y1; y++) {
        tiles.push({ z, x, y });
      }
    }
  }
  return tiles;
}

function resolveTileEncoder(options: CogImportOptions): TileEncoderFn {
  if (options.encodeTile) return options.encodeTile;
  const encoding = options.encoding ?? "webp";
  if (encoding === "png") {
    return (rgba, w, h) => encodeLosslessPng(rgba, w, h);
  }
  if (encoding === "webp") {
    if (options.webpBackend === "cwebp") {
      return createCwebpTileEncoder({
        lossless: options.webpLossless,
        quality: options.webpQuality,
      });
    }
    return (rgba, w, h) => encodeLosslessWebP(rgba, w, h);
  }
  throw new Error(
    `No built-in tile encoder for '${encoding}'; supply options.encodeTile`,
  );
}

async function renderCogPyramid(
  inputBytes: Uint8Array,
  options: CogImportOptions,
  signal: AbortSignal,
  progress: (p: CogImportProgress) => void,
  onTile: (key: string, bytes: Uint8Array) => Promise<void>,
): Promise<{
  layer: RasterLayer;
  tiles: number;
  width: number;
  height: number;
  bands: number;
  crs: SupportedGeoCrs;
}> {
  signal.throwIfAborted();
  progress({ phase: "decode", completed: 0, total: 1 });
  const geo = parseGeoTiff(inputBytes, options.crs);
  const inputHash = await sha256(inputBytes);
  progress({ phase: "decode", completed: 1, total: 1 });

  const tileSize = options.tileSize ?? 256;
  const encoding = options.encoding ?? "webp";
  const minZoom = options.minZoom ?? 0;
  const maxZoom = options.maxZoom ?? deriveMaxZoom(geo, tileSize);
  if (
    !Number.isInteger(minZoom) ||
    !Number.isInteger(maxZoom) ||
    minZoom < 0 ||
    maxZoom > 18 ||
    minZoom > maxZoom
  )
    throw new Error(`Invalid zoom range: z${minZoom}..z${maxZoom}`);

  const sourceFilename = options.sourceFilename ?? "source.tif";
  const layer: RasterLayer = {
    id: options.id ?? "imagery",
    name: options.name ?? sourceFilename.replace(/\.(geo)?tiff?$/i, ""),
    version: 1,
    kind: options.kind ?? "imagery",
    crs: "EPSG:3857",
    matrix: "xyz",
    encoding,
    tileSize,
    minZoom,
    maxZoom,
    bounds: geo.bounds,
    source: {
      url: options.sourceUrl ?? `cog:${sourceFilename}`,
      attribution: options.attribution,
      license: options.license,
      sha256: inputHash,
    },
    cog: {
      filename: sourceFilename,
      crs: geo.crs,
      width: geo.width,
      height: geo.height,
      bands: geo.bands,
      resampling: "area-overviews-and-bilinear",
      ...(geo.pixelScale ? { pixelScale: geo.pixelScale } : {}),
      ...(geo.tiepoint ? { tiepoint: geo.tiepoint } : {}),
    },
  };
  validateRasters([layer]);

  const levels: PixelLevel[] = [
    { width: geo.width, height: geo.height, data: geo.rgba },
  ];
  const expectedLevels = Math.max(
    1,
    Math.ceil(Math.log2(Math.max(geo.width, geo.height))) + 1,
  );
  progress({ phase: "overviews", completed: 1, total: expectedLevels });
  while (levels.at(-1)!.width > 1 || levels.at(-1)!.height > 1) {
    signal.throwIfAborted();
    levels.push(buildOverviewLevel(levels.at(-1)!));
    progress({
      phase: "overviews",
      completed: levels.length,
      total: expectedLevels,
    });
  }

  const inv = invertAffine(geo.transform);
  const encoderFn = resolveTileEncoder(options);
  const candidates = listPyramidTiles(geo.bounds, minZoom, maxZoom);
  let emitted = 0;

  progress({ phase: "tiles", completed: 0, total: candidates.length });
  for (let i = 0; i < candidates.length; i++) {
    signal.throwIfAborted();
    const { z, x, y } = candidates[i]!;
    const worldPixels = 2 ** z * tileSize;

    // Estimate local source-pixels-per-output-pixel ratio at the tile center.
    const cnx = (x * tileSize + tileSize / 2) / worldPixels;
    const cny = (y * tileSize + tileSize / 2) / worldPixels;
    const [cx0, cy0] = mercatorNormToCrs(cnx, cny, geo.crs);
    const [cx1, cy1] = mercatorNormToCrs(cnx + 1 / worldPixels, cny, geo.crs);
    const [cx2, cy2] = mercatorNormToCrs(cnx, cny + 1 / worldPixels, geo.crs);
    const dxCol = Math.hypot(
      inv[0] * (cx1 - cx0) + inv[1] * (cy1 - cy0),
      inv[3] * (cx1 - cx0) + inv[4] * (cy1 - cy0),
    );
    const dyRow = Math.hypot(
      inv[0] * (cx2 - cx0) + inv[1] * (cy2 - cy0),
      inv[3] * (cx2 - cx0) + inv[4] * (cy2 - cy0),
    );
    const ratio = Math.max(1, dxCol, dyRow);
    const levelIdx = Math.max(
      0,
      Math.min(levels.length - 1, Math.floor(Math.log2(ratio))),
    );
    const level = levels[levelIdx]!;
    const scaleX = level.width / geo.width;
    const scaleY = level.height / geo.height;

    const tileRgba = new Uint8Array(tileSize * tileSize * 4);
    let anyOpaque = false;

    for (let py = 0; py < tileSize; py++) {
      const ny = (y * tileSize + py + 0.5) / worldPixels;
      for (let px = 0; px < tileSize; px++) {
        const nx = (x * tileSize + px + 0.5) / worldPixels;
        const [sxCrs, syCrs] = mercatorNormToCrs(nx, ny, geo.crs);
        const col = inv[0] * sxCrs + inv[1] * syCrs + inv[2];
        const row = inv[3] * sxCrs + inv[4] * syCrs + inv[5];
        if (col < 0 || col >= geo.width || row < 0 || row >= geo.height)
          continue;
        const sampled = sampleBilinear(
          level,
          col * scaleX - 0.5,
          row * scaleY - 0.5,
          tileRgba,
          (py * tileSize + px) * 4,
        );
        if (sampled) anyOpaque = true;
      }
    }

    if (anyOpaque) {
      const encoded = await encoderFn(tileRgba, tileSize, tileSize, encoding);
      rasterTile(encoded, layer);
      await onTile(`raster/${layer.id}/${z}/${x}/${y}`, encoded);
      emitted++;
    }
    progress({ phase: "tiles", completed: i + 1, total: candidates.length });
  }

  if (emitted === 0)
    throw new Error("GeoTIFF produced zero non-empty raster tiles");

  return {
    layer,
    tiles: emitted,
    width: geo.width,
    height: geo.height,
    bands: geo.bands,
    crs: geo.crs,
  };
}

function buildCogManifest(layer: RasterLayer): Omit<Manifest, "snapshot"> {
  return {
    format: "atlas",
    version: 1,
    name: layer.name,
    bounds: layer.bounds,
    minZoom: layer.minZoom,
    maxZoom: layer.maxZoom,
    features: 0,
    peaks: 0,
    places: [],
    tileLayers: [],
    rasters: [layer],
    capabilities: ["raster-rendering"],
    source: {
      url: layer.source.url,
      attribution: layer.source.attribution,
      sha256: layer.source.sha256!,
    },
    limitations: [
      "Visual satellite/raster imagery only; pixel values are not elevation measurements.",
      "Reprojected from GeoTIFF/COG into XYZ Web Mercator tiles using area overviews and bilinear resampling.",
    ],
  };
}

/** In-memory GeoTIFF/COG -> deterministic `.atlas` v4 `raster:<id>` archive builder. */
export async function importCogBytes(
  inputBytes: Uint8Array,
  options: CogImportOptions,
  signal = new AbortController().signal,
  progress: (p: CogImportProgress) => void = () => {},
): Promise<{ bytes: Uint8Array<ArrayBuffer>; result: CogImportResult }> {
  const blocks: InputBlock[] = [];
  const info = await renderCogPyramid(
    inputBytes,
    options,
    signal,
    progress,
    async (key, bytes) => {
      blocks.push({ key, bytes, features: 0 });
    },
  );
  const manifest = buildCogManifest(info.layer);
  const bytes = await encodePackage(manifest, blocks, {
    paged: true,
    codec: "zstd",
    version: 4,
  });
  return {
    bytes,
    result: {
      ...info,
      size: bytes.byteLength,
    },
  };
}

/** Standalone file-to-file GeoTIFF/COG -> `.atlas` v4 `raster:<id>` importer. */
export async function importCog(
  inputPath: string,
  outputPath: string,
  options: CogImportOptions,
  maxBytes = Number.MAX_SAFE_INTEGER,
  signal = new AbortController().signal,
  progress: (p: CogImportProgress) => void = () => {},
): Promise<CogImportResult> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error("Invalid output budget");
  if (
    resolve(inputPath) === resolve(outputPath) ||
    (await Bun.file(outputPath).exists())
  )
    throw new Error("Output already exists; choose a new .atlas file");

  const inputBytes = new Uint8Array(await Bun.file(inputPath).arrayBuffer());
  const sourceFilename = options.sourceFilename ?? basename(inputPath);
  const staging = outputPath + ".cog.part";
  const lock = await open(outputPath + ".lock", "wx");
  let writer: StreamWriter | undefined;
  try {
    writer = await new StreamWriter(staging, maxBytes).open();
    const info = await renderCogPyramid(
      inputBytes,
      { ...options, sourceFilename },
      signal,
      progress,
      async (key, bytes) => {
        await writer!.add({ key, bytes, features: 0 }, { compress: false });
      },
    );
    const manifest = buildCogManifest(info.layer);
    const size = await writer.finish(
      manifest,
      undefined,
      (stage, completed, total) => {
        signal.throwIfAborted();
        progress({ phase: stage, completed, total });
      },
    );
    signal.throwIfAborted();
    await link(staging, outputPath);
    return {
      ...info,
      size,
      output: resolve(outputPath),
    };
  } catch (err) {
    await writer?.abort();
    throw err;
  } finally {
    await rm(staging, { force: true });
    await lock.close();
    await rm(outputPath + ".lock", { force: true });
  }
}

/** Helper to compute deterministic SHA-256 hex synchronously in Node/Bun scripts. */
export function sha256SyncHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
