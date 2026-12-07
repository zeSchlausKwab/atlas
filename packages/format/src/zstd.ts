/**
 * Cross-runtime Zstandard codec for ATLAS v4:
 * - Uses native `Bun.zstdCompressSync` / `Bun.zstdDecompressSync` in Bun (level 6 default).
 * - Uses a self-contained, zero-dependency RFC 8878 Zstandard decompressor in browsers
 *   (and valid raw-block frame encoder if compression is invoked outside Bun).
 * - Zero Node/Bun static imports so browser bundles stay 100% clean.
 */

export const ZSTD_MAGIC = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]);
export const DEFAULT_ZSTD_LEVEL = 6;
const ZSTD_MAGIC_U32 = 0xfd2fb528;
const SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC_BASE = 0x184d2a50;
const MAX_BLOCK_SIZE = 128 * 1024;
const MAX_WINDOW_SIZE = 128 * 1024 * 1024;

interface BunZstdRuntime {
  zstdCompressSync?: (
    data: Uint8Array,
    options?: { level?: number },
  ) => Uint8Array;
  zstdDecompressSync?: (data: Uint8Array) => Uint8Array;
}

function getBunRuntime(): BunZstdRuntime | undefined {
  return (globalThis as unknown as { Bun?: BunZstdRuntime }).Bun;
}

export function isZstdFrame(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd
  );
}

/** Compress bytes to a deterministic Zstandard frame (level 6 by default in Bun;
 * valid raw-block Zstandard frame fallback in browsers without native zstd). */
export function zstdCompress(
  raw: Uint8Array,
  level = DEFAULT_ZSTD_LEVEL,
): Uint8Array<ArrayBuffer> {
  const bun = getBunRuntime();
  if (typeof bun?.zstdCompressSync === "function") {
    const out = bun.zstdCompressSync(raw, { level });
    if (
      out.buffer instanceof ArrayBuffer &&
      out.byteOffset === 0 &&
      out.byteLength === out.buffer.byteLength
    ) {
      return out as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(out.byteLength);
    copy.set(out);
    return copy;
  }
  return encodeRawZstdFrame(raw);
}

/** Browser-safe RFC 8878 raw-block Zstandard frame encoder (deterministic, zero deps). */
function encodeRawZstdFrame(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = raw.byteLength;
  const blockCount = len === 0 ? 1 : Math.ceil(len / MAX_BLOCK_SIZE);
  // Header: 4B magic + 1B FHD (single_segment=1, FCS_flag=2 -> 4-byte FCS) + 4B FCS = 9 bytes
  const headerLen = 9;
  const out = new Uint8Array(headerLen + blockCount * 3 + len);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, ZSTD_MAGIC_U32, true);
  // FCS_flag = 2 (bits 7..6 = 0b10), Single_Segment_flag = 1 (bit 5 = 1) => 0xA0
  out[4] = 0xa0;
  dv.setUint32(5, len, true);
  let dst = headerLen;
  if (len === 0) {
    // Single empty last raw block: last=1, type=0, size=0 -> 0x000001
    out[dst++] = 1;
    out[dst++] = 0;
    out[dst++] = 0;
    return out;
  }
  let src = 0;
  while (src < len) {
    const chunk = Math.min(MAX_BLOCK_SIZE, len - src);
    const last = src + chunk >= len ? 1 : 0;
    const hdr = (chunk << 3) | last; // block_type = 0 (Raw)
    out[dst++] = hdr & 0xff;
    out[dst++] = (hdr >>> 8) & 0xff;
    out[dst++] = (hdr >>> 16) & 0xff;
    out.set(raw.subarray(src, src + chunk), dst);
    dst += chunk;
    src += chunk;
  }
  return out;
}

/** Peek the declared Frame_Content_Size of a single Zstandard frame, if present. */
export function peekZstdContentSize(bytes: Uint8Array): number | undefined {
  if (!isZstdFrame(bytes) || bytes.byteLength < 5) return undefined;
  const fhd = bytes[4]!;
  const fcsFlag = fhd >>> 6;
  const singleSegment = (fhd & 0x20) !== 0;
  const dictIdFlag = fhd & 0x03;
  const dictBytes = dictIdFlag === 3 ? 4 : dictIdFlag;
  const fcsOffset = 5 + (singleSegment ? 0 : 1) + dictBytes;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (fcsFlag === 0) {
    if (!singleSegment) return undefined;
    return fcsOffset + 1 <= bytes.byteLength ? bytes[fcsOffset]! : undefined;
  }
  if (fcsFlag === 1) {
    return fcsOffset + 2 <= bytes.byteLength
      ? dv.getUint16(fcsOffset, true) + 256
      : undefined;
  }
  if (fcsFlag === 2) {
    return fcsOffset + 4 <= bytes.byteLength
      ? dv.getUint32(fcsOffset, true)
      : undefined;
  }
  if (fcsOffset + 8 <= bytes.byteLength) {
    const lo = dv.getUint32(fcsOffset, true);
    const hi = dv.getUint32(fcsOffset + 4, true);
    const v = hi * 0x100000000 + lo;
    return Number.isSafeInteger(v) ? v : undefined;
  }
  return undefined;
}

/** Decompress a Zstandard buffer enforcing `maxLength` (or exact `expectedLength` if `exact=true`). */
export function zstdDecompress(
  bytes: Uint8Array,
  maxLength: number,
  exact = false,
): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(maxLength) || maxLength < 0)
    throw new Error("Invalid zstd max output length");
  const declared = peekZstdContentSize(bytes);
  if (declared !== undefined) {
    if (declared > maxLength)
      throw new Error("Decoded zstd payload exceeds limit");
    if (exact && declared !== maxLength)
      throw new Error("Decoded zstd size mismatch");
  }
  const bun = getBunRuntime();
  if (typeof bun?.zstdDecompressSync === "function") {
    const out = bun.zstdDecompressSync(bytes);
    if (out.byteLength > maxLength)
      throw new Error("Decoded zstd payload exceeds limit");
    if (exact && out.byteLength !== maxLength)
      throw new Error("Decoded zstd size mismatch");
    if (
      out.buffer instanceof ArrayBuffer &&
      out.byteOffset === 0 &&
      out.byteLength === out.buffer.byteLength
    ) {
      return out as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(out.byteLength);
    copy.set(out);
    return copy;
  }
  return zstdDecompressPure(bytes, maxLength, exact);
}

// ============================================================================
// Pure-TypeScript RFC 8878 Zstandard Decompressor (browser runtime & tests)
// ============================================================================

interface FseTable {
  accuracyLog: number;
  symbol: Uint8Array;
  bits: Uint8Array;
  baseline: Uint16Array;
}

interface HufTable {
  maxBits: number;
  symbol: Uint8Array;
  bits: Uint8Array;
}

const LL_DEFAULT_NORM = new Int16Array([
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3,
  2, 1, 1, 1, 1, 1, -1, -1, -1, -1,
]);
const ML_DEFAULT_NORM = new Int16Array([
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1,
  -1, -1, -1,
]);
const OF_DEFAULT_NORM = new Int16Array([
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1,
  -1, -1, -1, -1,
]);

const LL_BASE = new Uint32Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28,
  32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
]);
const LL_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6,
  7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);
const ML_BASE = new Uint32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
  24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 37, 39, 41, 43, 47, 51, 59,
  67, 83, 99, 131, 259, 515, 1027, 2051, 4099, 8195, 16387, 32771, 65539,
]);
const ML_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13,
  14, 15, 16,
]);

function highBit(v: number): number {
  return 31 - Math.clz32(v);
}

function buildFseTable(norm: Int16Array, count: number, accuracyLog: number): FseTable {
  const tableSize = 1 << accuracyLog;
  const tableMask = tableSize - 1;
  const step = (tableSize >>> 1) + (tableSize >>> 3) + 3;
  const symbol = new Uint8Array(tableSize);
  const bits = new Uint8Array(tableSize);
  const baseline = new Uint16Array(tableSize);
  const symbolNext = new Uint16Array(count);

  let highThreshold = tableSize - 1;
  for (let s = 0; s < count; s++) {
    const p = norm[s]!;
    if (p === -1) {
      symbol[highThreshold--] = s;
      symbolNext[s] = 1;
    } else if (p > 0) {
      symbolNext[s] = p;
    }
  }

  let pos = 0;
  for (let s = 0; s < count; s++) {
    const p = norm[s]!;
    if (p <= 0) continue;
    for (let i = 0; i < p; i++) {
      symbol[pos] = s;
      do {
        pos = (pos + step) & tableMask;
      } while (pos > highThreshold);
    }
  }
  if (pos !== 0) throw new Error("Corrupted FSE distribution");

  for (let i = 0; i < tableSize; i++) {
    const s = symbol[i]!;
    const nextState = symbolNext[s]!++;
    const nb = accuracyLog - highBit(nextState);
    bits[i] = nb;
    baseline[i] = (nextState << nb) - tableSize;
  }

  return { accuracyLog, symbol, bits, baseline };
}

function makeRleFseTable(sym: number): FseTable {
  return {
    accuracyLog: 0,
    symbol: Uint8Array.of(sym),
    bits: Uint8Array.of(0),
    baseline: Uint16Array.of(0),
  };
}

const DEFAULT_LL_TABLE = buildFseTable(LL_DEFAULT_NORM, 36, 6);
const DEFAULT_ML_TABLE = buildFseTable(ML_DEFAULT_NORM, 53, 6);
const DEFAULT_OF_TABLE = buildFseTable(OF_DEFAULT_NORM, 29, 5);

function readFseTable(
  src: Uint8Array,
  start: number,
  end: number,
  maxSymbol: number,
  maxLog: number,
): { table: FseTable; nextPos: number } {
  if (start >= end) throw new Error("Truncated FSE table");
  let bitPos = start * 8;
  const bitEnd = end * 8;
  const readBits = (n: number): number => {
    if (bitPos + n > bitEnd) throw new Error("Truncated FSE header");
    let v = 0;
    for (let i = 0; i < n; i++) {
      const idx = bitPos + i;
      v |= ((src[idx >>> 3]! >>> (idx & 7)) & 1) << i;
    }
    bitPos += n;
    return v;
  };
  const peekBits = (n: number): number => {
    let v = 0;
    const avail = Math.min(n, bitEnd - bitPos);
    for (let i = 0; i < avail; i++) {
      const idx = bitPos + i;
      v |= ((src[idx >>> 3]! >>> (idx & 7)) & 1) << i;
    }
    return v;
  };

  const accuracyLog = readBits(4) + 5;
  if (accuracyLog > maxLog) throw new Error("FSE accuracy log too large");
  let remaining = (1 << accuracyLog) + 1;
  let threshold = 1 << accuracyLog;
  let bitCount = accuracyLog + 1;
  const norm = new Int16Array(maxSymbol + 1);
  let symbol = 0;
  let previous0 = false;

  while (remaining > 1 && symbol <= maxSymbol) {
    if (previous0) {
      let repeat = readBits(2);
      while (repeat === 3) {
        symbol += 3;
        if (symbol > maxSymbol) throw new Error("FSE symbol overflow");
        repeat = readBits(2);
      }
      symbol += repeat;
      if (symbol > maxSymbol) throw new Error("FSE symbol overflow");
    }
    const max = 2 * threshold - 1 - remaining;
    const lowBits = bitCount - 1;
    const small = peekBits(lowBits);
    let count: number;
    if (small < max) {
      bitPos += lowBits;
      count = small;
    } else {
      const full = readBits(bitCount);
      count = full >= threshold ? full - max : full;
    }
    const prob = count - 1;
    remaining -= prob === -1 ? 1 : prob;
    norm[symbol++] = prob;
    previous0 = prob === 0;
    while (remaining < threshold) {
      bitCount--;
      threshold >>>= 1;
    }
  }
  if (remaining !== 1) throw new Error("Corrupted FSE table probabilities");
  const nextPos = (bitPos + 7) >>> 3;
  if (nextPos > end) throw new Error("FSE header overran section");
  return { table: buildFseTable(norm, symbol, accuracyLog), nextPos };
}

class ReverseBitReader {
  private bitPos: number; // total bits remaining to read from the top
  private readonly startBit: number;

  constructor(
    private readonly src: Uint8Array,
    start: number,
    end: number,
  ) {
    if (end <= start) throw new Error("Empty reverse bitstream");
    const lastByte = src[end - 1]!;
    if (lastByte === 0) throw new Error("Invalid reverse bitstream padding");
    const topBit = highBit(lastByte);
    this.startBit = start * 8;
    this.bitPos = (end - 1) * 8 + topBit;
  }

  get remaining(): number {
    return this.bitPos - this.startBit;
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    const next = this.bitPos - n;
    if (next < this.startBit) throw new Error("Reverse bitstream underflow");
    this.bitPos = next;
    return this.extract(next, n);
  }

  /** Reads `n` bits; returns -1 on underflow (used by 2-state FSE Huffman weight loop). */
  tryReadBits(n: number): number {
    if (n === 0) return 0;
    const next = this.bitPos - n;
    if (next < this.startBit) {
      this.bitPos = next;
      return -1;
    }
    this.bitPos = next;
    return this.extract(next, n);
  }

  /** Peeks up to `n` bits left-aligned (zero-padded in low bits if fewer than `n` remain). */
  peekLeftAligned(n: number): number {
    const avail = this.bitPos - this.startBit;
    if (avail <= 0) return 0;
    if (avail >= n) return this.extract(this.bitPos - n, n);
    return this.extract(this.startBit, avail) << (n - avail);
  }

  skip(n: number): void {
    this.bitPos -= n;
    if (this.bitPos < this.startBit)
      throw new Error("Reverse bitstream underflow");
  }

  private extract(lowBit: number, n: number): number {
    let byteIdx = lowBit >>> 3;
    let bitOff = lowBit & 7;
    let acc = 0;
    let filled = 0;
    while (filled < n) {
      const take = Math.min(8 - bitOff, n - filled);
      const chunk = (this.src[byteIdx]! >>> bitOff) & ((1 << take) - 1);
      acc |= chunk << filled;
      filled += take;
      byteIdx++;
      bitOff = 0;
    }
    return acc >>> 0;
  }
}

function readHuffmanTree(
  src: Uint8Array,
  start: number,
  end: number,
): { table: HufTable; nextPos: number } {
  if (start >= end) throw new Error("Truncated Huffman header");
  const headerByte = src[start]!;
  const weights: number[] = [];
  let nextPos: number;

  if (headerByte < 128) {
    const compressedSize = headerByte;
    const fseEnd = start + 1 + compressedSize;
    if (fseEnd > end) throw new Error("Truncated FSE Huffman weights");
    const { table, nextPos: dataStart } = readFseTable(
      src,
      start + 1,
      fseEnd,
      12,
      6,
    );
    const br = new ReverseBitReader(src, dataStart, fseEnd);
    let state1 = br.readBits(table.accuracyLog);
    let state2 = br.readBits(table.accuracyLog);
    for (;;) {
      weights.push(table.symbol[state1]!);
      if (weights.length > 255) throw new Error("Huffman weight count overflow");
      const b1 = br.tryReadBits(table.bits[state1]!);
      if (b1 < 0) {
        weights.push(table.symbol[state2]!);
        break;
      }
      state1 = table.baseline[state1]! + b1;

      weights.push(table.symbol[state2]!);
      if (weights.length > 255) throw new Error("Huffman weight count overflow");
      const b2 = br.tryReadBits(table.bits[state2]!);
      if (b2 < 0) {
        weights.push(table.symbol[state1]!);
        break;
      }
      state2 = table.baseline[state2]! + b2;
    }
    nextPos = fseEnd;
  } else {
    const numWeights = headerByte - 127;
    const byteCount = (numWeights + 1) >>> 1;
    if (start + 1 + byteCount > end)
      throw new Error("Truncated direct Huffman weights");
    for (let i = 0; i < numWeights; i++) {
      const b = src[start + 1 + (i >>> 1)]!;
      weights.push((i & 1) === 0 ? b >>> 4 : b & 0x0f);
    }
    nextPos = start + 1 + byteCount;
  }

  if (weights.length === 0 || weights.length > 255)
    throw new Error("Invalid Huffman weight table length");

  let weightSum = 0;
  for (const w of weights) {
    if (w > 11) throw new Error("Huffman weight out of range");
    if (w > 0) weightSum += 1 << (w - 1);
  }
  if (weightSum === 0) throw new Error("Empty Huffman weight sum");
  const maxBits = highBit(weightSum) + 1;
  if (maxBits > 11) throw new Error("Huffman maxBits exceeds 11");
  const leftOver = (1 << maxBits) - weightSum;
  if (leftOver <= 0 || (leftOver & (leftOver - 1)) !== 0)
    throw new Error("Invalid Huffman weight Kraft sum");
  weights.push(highBit(leftOver) + 1);

  const rankCount = new Uint16Array(maxBits + 2);
  for (const w of weights) {
    if (w > 0) rankCount[w]!++;
  }
  const rankStart = new Uint16Array(maxBits + 2);
  let offset = 0;
  for (let w = 1; w <= maxBits; w++) {
    rankStart[w] = offset;
    offset += rankCount[w]! * (1 << (w - 1));
  }
  const tableSize = 1 << maxBits;
  if (offset !== tableSize) throw new Error("Corrupted Huffman table layout");

  const symbol = new Uint8Array(tableSize);
  const bits = new Uint8Array(tableSize);
  for (let s = 0; s < weights.length; s++) {
    const w = weights[s]!;
    if (w === 0) continue;
    const nb = maxBits + 1 - w;
    const len = 1 << (w - 1);
    const base = rankStart[w]!;
    symbol.fill(s, base, base + len);
    bits.fill(nb, base, base + len);
    rankStart[w] = base + len;
  }

  return { table: { maxBits, symbol, bits }, nextPos };
}

function decodeHuffmanStream(
  src: Uint8Array,
  start: number,
  end: number,
  table: HufTable,
  out: Uint8Array,
  outStart: number,
  outLen: number,
): void {
  if (outLen === 0) return;
  const br = new ReverseBitReader(src, start, end);
  const { maxBits, symbol, bits } = table;
  for (let i = 0; i < outLen; i++) {
    const idx = br.peekLeftAligned(maxBits);
    out[outStart + i] = symbol[idx]!;
    br.skip(bits[idx]!);
  }
  if (br.remaining !== 0) throw new Error("Trailing bits in Huffman stream");
}

function growBuffer(
  buf: Uint8Array<ArrayBuffer>,
  needed: number,
  maxLength: number,
): Uint8Array<ArrayBuffer> {
  if (needed > maxLength) throw new Error("Decoded zstd payload exceeds limit");
  if (needed <= buf.byteLength) return buf;
  let nextLen = Math.max(256, buf.byteLength);
  while (nextLen < needed) nextLen = Math.min(maxLength, nextLen * 2);
  const next = new Uint8Array(nextLen);
  next.set(buf);
  return next;
}

/** Pure-TypeScript RFC 8878 Zstandard decompressor (supports multi-frame, raw/RLE/compressed
 * blocks, 1/4-stream Huffman, FSE/RLE/predefined/repeat sequence tables, repeat offsets). */
export function zstdDecompressPure(
  src: Uint8Array,
  maxLength: number,
  exact = false,
): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(maxLength) || maxLength < 0)
    throw new Error("Invalid zstd max output length");
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  let pos = 0;
  const end = src.byteLength;
  if (end < 4) throw new Error("Truncated zstd stream");

  const initialHint = peekZstdContentSize(src);
  let out = new Uint8Array(
    initialHint !== undefined && initialHint <= maxLength
      ? initialHint
      : Math.min(maxLength, Math.max(256, end * 2)),
  );
  let outPos = 0;

  while (pos < end) {
    if (pos + 4 > end) throw new Error("Truncated zstd frame magic");
    const magic = dv.getUint32(pos, true);
    pos += 4;
    if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC_BASE) {
      if (pos + 4 > end) throw new Error("Truncated zstd skippable frame");
      const skipLen = dv.getUint32(pos, true);
      pos += 4 + skipLen;
      if (pos > end) throw new Error("Zstd skippable frame exceeds input");
      continue;
    }
    if (magic !== ZSTD_MAGIC_U32) throw new Error("Invalid zstd magic");
    if (pos >= end) throw new Error("Truncated zstd frame header");

    const fhd = src[pos++]!;
    const fcsFlag = fhd >>> 6;
    const singleSegment = (fhd & 0x20) !== 0;
    const reserved = (fhd & 0x08) !== 0;
    const hasChecksum = (fhd & 0x04) !== 0;
    const dictIdFlag = fhd & 0x03;
    if (reserved) throw new Error("Invalid zstd reserved header bit");

    let windowSize = 0;
    if (!singleSegment) {
      if (pos >= end) throw new Error("Truncated zstd window descriptor");
      const wd = src[pos++]!;
      const exponent = wd >>> 3;
      const mantissa = wd & 0x07;
      const base = 1 << (10 + exponent);
      windowSize = base + (base >>> 3) * mantissa;
      if (windowSize > MAX_WINDOW_SIZE)
        throw new Error("Zstd window size exceeds safety cap");
    }

    if (dictIdFlag !== 0) {
      const dictBytes = dictIdFlag === 3 ? 4 : dictIdFlag;
      if (pos + dictBytes > end) throw new Error("Truncated zstd dict ID");
      let dictId = 0;
      for (let i = 0; i < dictBytes; i++) dictId |= src[pos + i]! << (i * 8);
      pos += dictBytes;
      if (dictId !== 0) throw new Error("Zstd dictionaries are not supported");
    }

    let fcs: number | undefined;
    if (fcsFlag === 0) {
      if (singleSegment) {
        if (pos + 1 > end) throw new Error("Truncated zstd FCS");
        fcs = src[pos++]!;
      }
    } else if (fcsFlag === 1) {
      if (pos + 2 > end) throw new Error("Truncated zstd FCS");
      fcs = dv.getUint16(pos, true) + 256;
      pos += 2;
    } else if (fcsFlag === 2) {
      if (pos + 4 > end) throw new Error("Truncated zstd FCS");
      fcs = dv.getUint32(pos, true);
      pos += 4;
    } else {
      if (pos + 8 > end) throw new Error("Truncated zstd FCS");
      const lo = dv.getUint32(pos, true);
      const hi = dv.getUint32(pos + 4, true);
      fcs = hi * 0x100000000 + lo;
      pos += 8;
      if (!Number.isSafeInteger(fcs)) throw new Error("Zstd FCS overflow");
    }

    if (singleSegment && fcs !== undefined) windowSize = fcs;
    if (fcs !== undefined) {
      if (outPos + fcs > maxLength)
        throw new Error("Decoded zstd payload exceeds limit");
      out = growBuffer(out, outPos + fcs, maxLength);
    }

    const frameStartOut = outPos;
    const rep = [1, 4, 8];
    let hufTable: HufTable | undefined;
    let llTable: FseTable | undefined;
    let ofTable: FseTable | undefined;
    let mlTable: FseTable | undefined;

    let lastBlock = false;
    while (!lastBlock) {
      if (pos + 3 > end) throw new Error("Truncated zstd block header");
      const bh = src[pos]! | (src[pos + 1]! << 8) | (src[pos + 2]! << 16);
      pos += 3;
      lastBlock = (bh & 1) !== 0;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockType === 3) throw new Error("Invalid zstd reserved block type");

      if (blockType === 0) {
        // Raw block
        if (pos + blockSize > end) throw new Error("Truncated zstd raw block");
        out = growBuffer(out, outPos + blockSize, maxLength);
        out.set(src.subarray(pos, pos + blockSize), outPos);
        outPos += blockSize;
        pos += blockSize;
        continue;
      }

      if (blockType === 1) {
        // RLE block
        if (pos + 1 > end) throw new Error("Truncated zstd RLE block");
        const b = src[pos++]!;
        out = growBuffer(out, outPos + blockSize, maxLength);
        out.fill(b, outPos, outPos + blockSize);
        outPos += blockSize;
        continue;
      }

      // Compressed block
      const blockEnd = pos + blockSize;
      if (blockEnd > end) throw new Error("Truncated zstd compressed block");
      const maxBlockOut = Math.min(
        MAX_BLOCK_SIZE,
        windowSize > 0 ? Math.max(windowSize, MAX_BLOCK_SIZE) : MAX_BLOCK_SIZE,
      );

      // 1. Literals section
      if (pos >= blockEnd) throw new Error("Truncated zstd literals header");
      const litByte0 = src[pos++]!;
      const litType = litByte0 & 3;
      const sizeFormat = (litByte0 >>> 2) & 3;
      let regenSize = 0;
      let compSize = 0;
      let fourStreams = false;

      if (litType === 0 || litType === 1) {
        // Raw or RLE literals
        if (sizeFormat === 0 || sizeFormat === 2) {
          regenSize = litByte0 >>> 3;
        } else if (sizeFormat === 1) {
          if (pos + 1 > blockEnd) throw new Error("Truncated literals size");
          regenSize = (litByte0 >>> 4) | (src[pos++]! << 4);
        } else {
          if (pos + 2 > blockEnd) throw new Error("Truncated literals size");
          regenSize =
            (litByte0 >>> 4) | (src[pos++]! << 4) | (src[pos++]! << 12);
        }
      } else {
        // Compressed or Treeless Huffman literals
        if (sizeFormat === 0 || sizeFormat === 1) {
          fourStreams = sizeFormat === 1;
          if (pos + 2 > blockEnd) throw new Error("Truncated literals size");
          const v = (litByte0 >>> 4) | (src[pos]! << 4) | (src[pos + 1]! << 12);
          pos += 2;
          regenSize = v & 0x3ff;
          compSize = v >>> 10;
        } else if (sizeFormat === 2) {
          fourStreams = true;
          if (pos + 3 > blockEnd) throw new Error("Truncated literals size");
          const v =
            (litByte0 >>> 4) |
            (src[pos]! << 4) |
            (src[pos + 1]! << 12) |
            (src[pos + 2]! << 20);
          pos += 3;
          regenSize = v & 0x3fff;
          compSize = v >>> 14;
        } else {
          fourStreams = true;
          if (pos + 4 > blockEnd) throw new Error("Truncated literals size");
          const b1 = src[pos]!;
          const b2 = src[pos + 1]!;
          const b3 = src[pos + 2]!;
          const b4 = src[pos + 3]!;
          pos += 4;
          regenSize = (litByte0 >>> 4) | (b1 << 4) | ((b2 & 0x3f) << 12);
          compSize = (b2 >>> 6) | (b3 << 2) | (b4 << 10);
        }
      }

      if (regenSize > maxBlockOut)
        throw new Error("Zstd literals size exceeds block limit");

      let literals: Uint8Array;
      if (litType === 0) {
        if (pos + regenSize > blockEnd)
          throw new Error("Truncated raw literals");
        literals = src.subarray(pos, pos + regenSize);
        pos += regenSize;
      } else if (litType === 1) {
        if (pos + 1 > blockEnd) throw new Error("Truncated RLE literal");
        literals = new Uint8Array(regenSize);
        literals.fill(src[pos++]!);
      } else {
        const litEnd = pos + compSize;
        if (litEnd > blockEnd) throw new Error("Truncated Huffman literals");
        let streamStart = pos;
        if (litType === 2) {
          const parsed = readHuffmanTree(src, pos, litEnd);
          hufTable = parsed.table;
          streamStart = parsed.nextPos;
        } else if (!hufTable) {
          throw new Error("Zstd treeless literals without prior Huffman tree");
        }
        literals = new Uint8Array(regenSize);
        if (!fourStreams) {
          decodeHuffmanStream(
            src,
            streamStart,
            litEnd,
            hufTable,
            literals,
            0,
            regenSize,
          );
        } else {
          if (streamStart + 6 > litEnd)
            throw new Error("Truncated 4-stream Huffman jump table");
          const s1 = src[streamStart]! | (src[streamStart + 1]! << 8);
          const s2 = src[streamStart + 2]! | (src[streamStart + 3]! << 8);
          const s3 = src[streamStart + 4]! | (src[streamStart + 5]! << 8);
          const p0 = streamStart + 6;
          const p1 = p0 + s1;
          const p2 = p1 + s2;
          const p3 = p2 + s3;
          if (p3 > litEnd) throw new Error("Invalid 4-stream Huffman jump table");
          const partLen = (regenSize + 3) >>> 2;
          const lastLen = regenSize - partLen * 3;
          if (lastLen < 0) throw new Error("Invalid 4-stream literals length");
          decodeHuffmanStream(src, p0, p1, hufTable, literals, 0, partLen);
          decodeHuffmanStream(src, p1, p2, hufTable, literals, partLen, partLen);
          decodeHuffmanStream(
            src,
            p2,
            p3,
            hufTable,
            literals,
            partLen * 2,
            partLen,
          );
          decodeHuffmanStream(
            src,
            p3,
            litEnd,
            hufTable,
            literals,
            partLen * 3,
            lastLen,
          );
        }
        pos = litEnd;
      }

      // 2. Sequences section
      if (pos >= blockEnd) throw new Error("Truncated zstd sequences section");
      const seqByte0 = src[pos++]!;
      let numSeq: number;
      if (seqByte0 === 0) {
        numSeq = 0;
      } else if (seqByte0 < 128) {
        numSeq = seqByte0;
      } else if (seqByte0 < 255) {
        if (pos + 1 > blockEnd) throw new Error("Truncated sequence count");
        numSeq = ((seqByte0 - 128) << 8) + src[pos++]!;
      } else {
        if (pos + 2 > blockEnd) throw new Error("Truncated sequence count");
        numSeq = src[pos]! + (src[pos + 1]! << 8) + 0x7f00;
        pos += 2;
      }

      if (numSeq === 0) {
        if (pos !== blockEnd) throw new Error("Trailing bytes in 0-sequence block");
        out = growBuffer(out, outPos + literals.byteLength, maxLength);
        out.set(literals, outPos);
        outPos += literals.byteLength;
        continue;
      }

      if (pos >= blockEnd) throw new Error("Truncated sequence mode byte");
      const modes = src[pos++]!;
      if ((modes & 3) !== 0)
        throw new Error("Invalid zstd sequence mode reserved bits");
      const llMode = (modes >>> 6) & 3;
      const ofMode = (modes >>> 4) & 3;
      const mlMode = (modes >>> 2) & 3;

      const loadTable = (
        mode: number,
        def: FseTable,
        prev: FseTable | undefined,
        maxSym: number,
        maxLog: number,
      ): FseTable => {
        if (mode === 0) return def;
        if (mode === 1) {
          if (pos >= blockEnd) throw new Error("Truncated RLE FSE symbol");
          const sym = src[pos++]!;
          if (sym > maxSym) throw new Error("RLE FSE symbol out of range");
          return makeRleFseTable(sym);
        }
        if (mode === 2) {
          const parsed = readFseTable(src, pos, blockEnd, maxSym, maxLog);
          pos = parsed.nextPos;
          return parsed.table;
        }
        if (!prev) throw new Error("Zstd FSE repeat mode without previous table");
        return prev;
      };

      llTable = loadTable(llMode, DEFAULT_LL_TABLE, llTable, 35, 9);
      ofTable = loadTable(ofMode, DEFAULT_OF_TABLE, ofTable, 31, 8);
      mlTable = loadTable(mlMode, DEFAULT_ML_TABLE, mlTable, 52, 9);

      const br = new ReverseBitReader(src, pos, blockEnd);
      let llState = br.readBits(llTable.accuracyLog);
      let ofState = br.readBits(ofTable.accuracyLog);
      let mlState = br.readBits(mlTable.accuracyLog);

      let litPos = 0;
      for (let i = 0; i < numSeq; i++) {
        const ofCode = ofTable.symbol[ofState]!;
        const mlCode = mlTable.symbol[mlState]!;
        const llCode = llTable.symbol[llState]!;
        if (ofCode > 31 || mlCode > 52 || llCode > 35)
          throw new Error("Invalid zstd sequence symbol code");

        const ofExtra = br.readBits(ofCode);
        const offsetValue =
          ofCode === 31
            ? 0x80000000 + ofExtra
            : ((1 << ofCode) >>> 0) + ofExtra;
        const ml = ML_BASE[mlCode]! + br.readBits(ML_BITS[mlCode]!);
        const ll = LL_BASE[llCode]! + br.readBits(LL_BITS[llCode]!);

        if (i < numSeq - 1) {
          llState = llTable.baseline[llState]! + br.readBits(llTable.bits[llState]!);
          mlState = mlTable.baseline[mlState]! + br.readBits(mlTable.bits[mlState]!);
          ofState = ofTable.baseline[ofState]! + br.readBits(ofTable.bits[ofState]!);
        }

        let actualOffset: number;
        if (offsetValue > 3) {
          actualOffset = offsetValue - 3;
          rep[2] = rep[1]!;
          rep[1] = rep[0]!;
          rep[0] = actualOffset;
        } else if (ll === 0) {
          if (offsetValue === 3) {
            actualOffset = rep[0]! - 1;
            if (actualOffset <= 0) throw new Error("Invalid zstd repeat offset");
            rep[2] = rep[1]!;
            rep[1] = rep[0]!;
            rep[0] = actualOffset;
          } else if (offsetValue === 1) {
            actualOffset = rep[1]!;
            rep[1] = rep[0]!;
            rep[0] = actualOffset;
          } else {
            actualOffset = rep[2]!;
            rep[2] = rep[1]!;
            rep[1] = rep[0]!;
            rep[0] = actualOffset;
          }
        } else {
          if (offsetValue === 1) {
            actualOffset = rep[0]!;
          } else if (offsetValue === 2) {
            actualOffset = rep[1]!;
            rep[1] = rep[0]!;
            rep[0] = actualOffset;
          } else {
            actualOffset = rep[2]!;
            rep[2] = rep[1]!;
            rep[1] = rep[0]!;
            rep[0] = actualOffset;
          }
        }

        if (litPos + ll > literals.byteLength)
          throw new Error("Zstd literals overran section");
        const matchBase = outPos + ll - actualOffset;
        if (actualOffset <= 0 || matchBase < frameStartOut)
          throw new Error("Zstd match offset out of bounds");

        out = growBuffer(out, outPos + ll + ml, maxLength);
        if (ll > 0) {
          out.set(literals.subarray(litPos, litPos + ll), outPos);
          litPos += ll;
          outPos += ll;
        }
        if (actualOffset >= ml) {
          out.copyWithin(outPos, outPos - actualOffset, outPos - actualOffset + ml);
          outPos += ml;
        } else {
          for (let j = 0; j < ml; j++) {
            out[outPos] = out[outPos - actualOffset]!;
            outPos++;
          }
        }
      }

      if (br.remaining !== 0)
        throw new Error("Trailing bits in zstd sequence bitstream");

      const remLit = literals.byteLength - litPos;
      if (remLit > 0) {
        out = growBuffer(out, outPos + remLit, maxLength);
        out.set(literals.subarray(litPos), outPos);
        outPos += remLit;
      }
      pos = blockEnd;
    }

    if (fcs !== undefined && outPos - frameStartOut !== fcs)
      throw new Error("Zstd decoded frame size mismatch");
    if (hasChecksum) {
      if (pos + 4 > end) throw new Error("Truncated zstd content checksum");
      // Verify 4-byte little-endian low 32 bits of XXH64(frameBytes, seed=0)
      const expected = dv.getUint32(pos, true);
      const actual = xxh64Low32(out.subarray(frameStartOut, outPos));
      if (actual !== expected) throw new Error("Zstd content checksum mismatch");
      pos += 4;
    }
  }

  if (exact && outPos !== maxLength)
    throw new Error("Decoded zstd size mismatch");
  if (outPos === out.byteLength && out.buffer instanceof ArrayBuffer) {
    return out as Uint8Array<ArrayBuffer>;
  }
  const result = new Uint8Array(outPos);
  result.set(out.subarray(0, outPos));
  return result;
}

// XXH64 (seed = 0) low 32 bits using BigInt for RFC 8878 Content_Checksum verification.
const XXH_P1 = 0x9e3779b185ebca87n;
const XXH_P2 = 0xc2b2ae3d27d4eb4fn;
const XXH_P3 = 0x165667b19e3779f9n;
const XXH_P4 = 0x85ebca77c2b2ae63n;
const XXH_P5 = 0x27d4eb2f165667c5n;
const MASK64 = 0xffffffffffffffffn;

function rotl64(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK64;
}

function xxh64Round(acc: bigint, input: bigint): bigint {
  acc = (acc + input * XXH_P2) & MASK64;
  acc = rotl64(acc, 31n);
  return (acc * XXH_P1) & MASK64;
}

function xxh64MergeRound(acc: bigint, val: bigint): bigint {
  val = xxh64Round(0n, val);
  acc ^= val;
  return (acc * XXH_P1 + XXH_P4) & MASK64;
}

function xxh64Low32(data: Uint8Array): number {
  const len = data.byteLength;
  const dv = new DataView(data.buffer, data.byteOffset, len);
  let p = 0;
  let h: bigint;
  if (len >= 32) {
    let v1 = (XXH_P1 + XXH_P2) & MASK64;
    let v2 = XXH_P2;
    let v3 = 0n;
    let v4 = (-XXH_P1) & MASK64;
    const limit = len - 32;
    while (p <= limit) {
      v1 = xxh64Round(v1, dv.getBigUint64(p, true));
      v2 = xxh64Round(v2, dv.getBigUint64(p + 8, true));
      v3 = xxh64Round(v3, dv.getBigUint64(p + 16, true));
      v4 = xxh64Round(v4, dv.getBigUint64(p + 24, true));
      p += 32;
    }
    h =
      (rotl64(v1, 1n) +
        rotl64(v2, 7n) +
        rotl64(v3, 12n) +
        rotl64(v4, 18n)) &
      MASK64;
    h = xxh64MergeRound(h, v1);
    h = xxh64MergeRound(h, v2);
    h = xxh64MergeRound(h, v3);
    h = xxh64MergeRound(h, v4);
  } else {
    h = XXH_P5;
  }
  h = (h + BigInt(len)) & MASK64;
  while (p + 8 <= len) {
    const k1 = xxh64Round(0n, dv.getBigUint64(p, true));
    h ^= k1;
    h = (rotl64(h, 27n) * XXH_P1 + XXH_P4) & MASK64;
    p += 8;
  }
  if (p + 4 <= len) {
    h ^= (BigInt(dv.getUint32(p, true)) * XXH_P1) & MASK64;
    h = (rotl64(h, 23n) * XXH_P2 + XXH_P3) & MASK64;
    p += 4;
  }
  while (p < len) {
    h ^= (BigInt(data[p]!) * XXH_P5) & MASK64;
    h = (rotl64(h, 11n) * XXH_P1) & MASK64;
    p++;
  }
  h ^= h >> 33n;
  h = (h * XXH_P2) & MASK64;
  h ^= h >> 29n;
  h = (h * XXH_P3) & MASK64;
  h ^= h >> 32n;
  return Number(h & 0xffffffffn);
}
