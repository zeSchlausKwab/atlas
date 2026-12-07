/**
 * Deterministic, offset-free family-rooted Merkle trees and wire-transferable
 * `FAM1` / `PAG1` directory blobs for ATLAS v4 (docs/FORMAT-V4.md §3.1).
 */

import { DEFAULT_ZSTD_LEVEL, zstdCompress, zstdDecompress } from "./zstd";

export const NON_SPATIAL_PAGE_SIZE = 256;

export const CODEC_RAW = 0 as const;
export const CODEC_GZIP = 1 as const;
export const CODEC_ZSTD = 2 as const;
export type WireCodecCode =
  | typeof CODEC_RAW
  | typeof CODEC_GZIP
  | typeof CODEC_ZSTD;
export type BlockCodec = "gzip" | "zstd";

export const FAM1_MAGIC = "FAM1";
export const PAG1_MAGIC = "PAG1";
export const FAM1_VERSION = 1;
export const PAG1_VERSION = 1;
export const FAM1_FLAG_HAS_TILE_PACK = 1;
export const PAG1_ENTRY_FLAG_HAS_ZXY = 1;

export const PAGE_KIND_ROOT = 0 as const;
export const PAGE_KIND_SPATIAL = 1 as const;
export const PAGE_KIND_SPATIAL_PACKED = 2 as const;
export type Fam1PageKind =
  | typeof PAGE_KIND_ROOT
  | typeof PAGE_KIND_SPATIAL
  | typeof PAGE_KIND_SPATIAL_PACKED;

export const MAX_DIRECTORY_BLOB_BYTES = 64 * 1024 * 1024;
export const MAX_FAM1_PAGES = 1_000_000;
export const MAX_PAG1_ENTRIES = 65_536;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const DOMAIN_LEAF = encoder.encode("atlas-v4-leaf\0");
const DOMAIN_PAGE = encoder.encode("atlas-v4-page\0");
const DOMAIN_FAMILY = encoder.encode("atlas-v4-family\0");
const HASH_RE = /^[a-f0-9]{64}$/;

export function codecToCode(codec?: BlockCodec): WireCodecCode {
  if (codec === undefined) return CODEC_RAW;
  if (codec === "gzip") return CODEC_GZIP;
  if (codec === "zstd") return CODEC_ZSTD;
  throw new Error(`Unsupported block codec: ${String(codec)}`);
}

export function codeToCodec(code: number): BlockCodec | undefined {
  if (code === CODEC_RAW) return undefined;
  if (code === CODEC_GZIP) return "gzip";
  if (code === CODEC_ZSTD) return "zstd";
  throw new Error(`Invalid wire codec code: ${code}`);
}

/** Exact UTF-8 byte-order / Unicode codepoint comparator (independent of JS UTF-16 code units). */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  let ia = 0;
  let ib = 0;
  const la = a.length;
  const lb = b.length;
  while (ia < la && ib < lb) {
    const ca = a.codePointAt(ia)!;
    const cb = b.codePointAt(ib)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  return ia < la ? 1 : -1;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (typeof hex !== "string" || !HASH_RE.test(hex))
    throw new Error(`Invalid SHA-256 hex digest: ${hex}`);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  if (bytes.byteLength !== 32)
    throw new Error(`Expected 32-byte SHA-256 digest, got ${bytes.byteLength}`);
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export type Sha256BytesFn = (bytes: Uint8Array) => Promise<Uint8Array>;

let defaultSha256Hex: ((bytes: Uint8Array) => Promise<string>) | undefined;

export function registerSha256Hex(fn: (bytes: Uint8Array) => Promise<string>) {
  defaultSha256Hex = fn;
}

export async function sha256Raw(
  bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      bytes as Uint8Array<ArrayBuffer>,
    );
    return new Uint8Array(digest);
  }
  if (!defaultSha256Hex)
    throw new Error("SHA-256 fallback not initialized");
  return hexToBytes(await defaultSha256Hex(bytes));
}

export interface MerkleLeafInput {
  key: string;
  codec?: BlockCodec;
  /** Uncompressed byte length (defaults to `storedLength` when raw). */
  rawLength?: number;
  /** Stored byte length on disk / wire. */
  storedLength: number;
  /** 64-char lowercase hex SHA-256 of the stored wire bytes. */
  hash: string;
}

/**
 * `leafHash = SHA256("atlas-v4-leaf\0" || key_utf8 || "\0" || codec_u8 ||
 *                    rawLength_u64le || storedLength_u64le || payloadHash_32B)`
 */
export async function computeLeafHash(
  entry: MerkleLeafInput,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyBytes = encoder.encode(entry.key);
  const codec = codecToCode(entry.codec);
  const storedLen = entry.storedLength;
  const rawLen = codec === CODEC_RAW ? storedLen : entry.rawLength;
  if (
    !Number.isSafeInteger(storedLen) ||
    storedLen < 0 ||
    rawLen === undefined ||
    !Number.isSafeInteger(rawLen) ||
    rawLen < 0
  ) {
    throw new Error(`Invalid Merkle leaf lengths for ${entry.key}`);
  }
  const payloadHash = hexToBytes(entry.hash);
  const buf = new Uint8Array(
    DOMAIN_LEAF.byteLength + keyBytes.byteLength + 1 + 1 + 8 + 8 + 32,
  );
  let at = 0;
  buf.set(DOMAIN_LEAF, at);
  at += DOMAIN_LEAF.byteLength;
  buf.set(keyBytes, at);
  at += keyBytes.byteLength;
  buf[at++] = 0;
  buf[at++] = codec;
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(at, BigInt(rawLen), true);
  at += 8;
  dv.setBigUint64(at, BigInt(storedLen), true);
  at += 8;
  buf.set(payloadHash, at);
  return sha256Raw(buf);
}

/**
 * `pageContentHash = SHA256("atlas-v4-page\0" || pageKey_utf8 || "\0" || leafHash_0 || ... || leafHash_k)`
 */
export async function computePageContentHash(
  pageKey: string,
  sortedLeafHashes: readonly Uint8Array[],
): Promise<Uint8Array<ArrayBuffer>> {
  const prefixBytes = encoder.encode(pageKey);
  const buf = new Uint8Array(
    DOMAIN_PAGE.byteLength +
      prefixBytes.byteLength +
      1 +
      sortedLeafHashes.length * 32,
  );
  let at = 0;
  buf.set(DOMAIN_PAGE, at);
  at += DOMAIN_PAGE.byteLength;
  buf.set(prefixBytes, at);
  at += prefixBytes.byteLength;
  buf[at++] = 0;
  for (const h of sortedLeafHashes) {
    if (h.byteLength !== 32)
      throw new Error("Leaf hash must be exactly 32 bytes");
    buf.set(h, at);
    at += 32;
  }
  return sha256Raw(buf);
}

/**
 * `merkleRoot = SHA256("atlas-v4-family\0" || familyId_utf8 || "\0" ||
 *                      schemaId_utf8 || "@" || schemaVersion || "\0" ||
 *                      pageContentHash_0 || ... || pageContentHash_n)`
 */
export async function computeFamilyMerkleRoot(
  familyId: string,
  schemaId: string,
  schemaVersion: number,
  sortedPageContentHashes: readonly Uint8Array[],
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1)
    throw new Error(`Invalid family schema version: ${schemaVersion}`);
  const idBytes = encoder.encode(familyId);
  const schemaBytes = encoder.encode(`${schemaId}@${schemaVersion}`);
  const buf = new Uint8Array(
    DOMAIN_FAMILY.byteLength +
      idBytes.byteLength +
      1 +
      schemaBytes.byteLength +
      1 +
      sortedPageContentHashes.length * 32,
  );
  let at = 0;
  buf.set(DOMAIN_FAMILY, at);
  at += DOMAIN_FAMILY.byteLength;
  buf.set(idBytes, at);
  at += idBytes.byteLength;
  buf[at++] = 0;
  buf.set(schemaBytes, at);
  at += schemaBytes.byteLength;
  buf[at++] = 0;
  for (const h of sortedPageContentHashes) {
    if (h.byteLength !== 32)
      throw new Error("Page content hash must be exactly 32 bytes");
    buf.set(h, at);
    at += 32;
  }
  return sha256Raw(buf);
}

export interface Pag1Entry {
  key: string;
  codec?: BlockCodec;
  storedLength: number;
  rawLength: number;
  features: number;
  z?: number;
  x?: number;
  y?: number;
  hash: string;
}

export interface Pag1Page {
  pageKey: string;
  entries: Pag1Entry[];
}

export interface Fam1PageRef {
  pageKey: string;
  pageKind: Fam1PageKind;
  z?: number;
  px?: number;
  py?: number;
  pageCodec?: BlockCodec;
  blockCount: number;
  pageBlobLength: number;
  pageRawLength: number;
  pageBlobHash: string;
  pageContentHash: string;
}

export interface TilePackDescriptor {
  minZoom: number;
  packSize: 4 | 8;
}

export interface Fam1Root {
  familyId: string;
  schemaId: string;
  schemaVersion: number;
  merkleRoot: string;
  totalBytes: number;
  totalBlocks: number;
  tilePack?: TilePackDescriptor;
  pages: Fam1PageRef[];
}

/** Encode an offset-free `PAG1` binary leaf directory page (before zstd/gzip compression). */
export function encodePag1(page: Pag1Page): Uint8Array<ArrayBuffer> {
  const pageKeyBytes = encoder.encode(page.pageKey);
  if (pageKeyBytes.byteLength > 0xffff)
    throw new Error("PAG1 pageKey exceeds u16 length");
  if (page.entries.length > MAX_PAG1_ENTRIES)
    throw new Error("PAG1 entry count exceeds limit");

  const sorted = [...page.entries].sort((a, b) => compareUtf8(a.key, b.key));
  const encodedKeys: Uint8Array[] = [];
  let totalSize = 4 + 2 + 2 + 2 + pageKeyBytes.byteLength + 4;

  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (i > 0 && e.key === sorted[i - 1]!.key)
      throw new Error(`Duplicate key in PAG1: ${e.key}`);
    const kb = encoder.encode(e.key);
    if (kb.byteLength > 0xffff)
      throw new Error(`PAG1 key exceeds u16 length: ${e.key}`);
    encodedKeys.push(kb);
    const hasZxy = e.z !== undefined || e.x !== undefined || e.y !== undefined;
    if (
      hasZxy &&
      (!Number.isInteger(e.z) ||
        e.z! < 0 ||
        e.z! > 255 ||
        !Number.isInteger(e.x) ||
        e.x! < 0 ||
        e.x! > 0xffffffff ||
        !Number.isInteger(e.y) ||
        e.y! < 0 ||
        e.y! > 0xffffffff)
    ) {
      throw new Error(`Invalid PAG1 z/x/y for ${e.key}`);
    }
    if (
      !Number.isSafeInteger(e.storedLength) ||
      e.storedLength < 0 ||
      !Number.isSafeInteger(e.rawLength) ||
      e.rawLength < 0 ||
      !Number.isInteger(e.features) ||
      e.features < 0 ||
      e.features > 0xffffffff
    ) {
      throw new Error(`Invalid PAG1 entry metadata for ${e.key}`);
    }
    totalSize += 2 + kb.byteLength + 1 + 1 + 8 + 8 + 4 + (hasZxy ? 9 : 0) + 32;
  }

  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  let at = 0;
  out.set(encoder.encode(PAG1_MAGIC), at);
  at += 4;
  dv.setUint16(at, PAG1_VERSION, true);
  at += 2;
  dv.setUint16(at, 0, true); // flags
  at += 2;
  dv.setUint16(at, pageKeyBytes.byteLength, true);
  at += 2;
  out.set(pageKeyBytes, at);
  at += pageKeyBytes.byteLength;
  dv.setUint32(at, sorted.length, true);
  at += 4;

  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    const kb = encodedKeys[i]!;
    const codec = codecToCode(e.codec);
    const hasZxy = e.z !== undefined;
    const rawLen = codec === CODEC_RAW ? e.storedLength : e.rawLength;
    dv.setUint16(at, kb.byteLength, true);
    at += 2;
    out.set(kb, at);
    at += kb.byteLength;
    out[at++] = codec;
    out[at++] = hasZxy ? PAG1_ENTRY_FLAG_HAS_ZXY : 0;
    dv.setBigUint64(at, BigInt(e.storedLength), true);
    at += 8;
    dv.setBigUint64(at, BigInt(rawLen), true);
    at += 8;
    dv.setUint32(at, e.features, true);
    at += 4;
    if (hasZxy) {
      out[at++] = e.z!;
      dv.setUint32(at, e.x!, true);
      at += 4;
      dv.setUint32(at, e.y!, true);
      at += 4;
    }
    out.set(hexToBytes(e.hash), at);
    at += 32;
  }

  return out;
}

/** Decode and strictly validate an uncompressed `PAG1` binary page. */
export function decodePag1(bytes: Uint8Array): Pag1Page {
  if (bytes.byteLength < 14) throw new Error("Truncated PAG1 header");
  if (decoder.decode(bytes.subarray(0, 4)) !== PAG1_MAGIC)
    throw new Error("Invalid PAG1 magic");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const version = dv.getUint16(at, true);
  at += 2;
  if (version !== PAG1_VERSION) throw new Error(`Unsupported PAG1 version: ${version}`);
  const flags = dv.getUint16(at, true);
  at += 2;
  if (flags !== 0) throw new Error(`Unsupported PAG1 flags: ${flags}`);
  const pageKeyLen = dv.getUint16(at, true);
  at += 2;
  if (at + pageKeyLen + 4 > bytes.byteLength)
    throw new Error("Truncated PAG1 pageKey");
  const pageKey = decoder.decode(bytes.subarray(at, at + pageKeyLen));
  at += pageKeyLen;
  const entryCount = dv.getUint32(at, true);
  at += 4;
  if (entryCount > MAX_PAG1_ENTRIES)
    throw new Error("PAG1 entry count exceeds limit");

  const entries: Pag1Entry[] = [];
  for (let i = 0; i < entryCount; i++) {
    if (at + 2 > bytes.byteLength) throw new Error("Truncated PAG1 entry");
    const keyLen = dv.getUint16(at, true);
    at += 2;
    if (at + keyLen + 22 > bytes.byteLength)
      throw new Error("Truncated PAG1 entry body");
    const key = decoder.decode(bytes.subarray(at, at + keyLen));
    at += keyLen;
    if (i > 0 && compareUtf8(entries[i - 1]!.key, key) >= 0)
      throw new Error("PAG1 entries are not in strict UTF-8 sorted order");
    const codecCode = bytes[at++]!;
    const codec = codeToCodec(codecCode);
    const entryFlags = bytes[at++]!;
    if ((entryFlags & ~PAG1_ENTRY_FLAG_HAS_ZXY) !== 0)
      throw new Error(`Unsupported PAG1 entry flags: ${entryFlags}`);
    const storedLength = Number(dv.getBigUint64(at, true));
    at += 8;
    const rawLength = Number(dv.getBigUint64(at, true));
    at += 8;
    if (!Number.isSafeInteger(storedLength) || !Number.isSafeInteger(rawLength))
      throw new Error("PAG1 entry length exceeds safe integer");
    if (codecCode === CODEC_RAW && rawLength !== storedLength)
      throw new Error("PAG1 raw entry rawLength must equal storedLength");
    const features = dv.getUint32(at, true);
    at += 4;
    let z: number | undefined;
    let x: number | undefined;
    let y: number | undefined;
    if ((entryFlags & PAG1_ENTRY_FLAG_HAS_ZXY) !== 0) {
      if (at + 9 > bytes.byteLength) throw new Error("Truncated PAG1 z/x/y");
      z = bytes[at++]!;
      x = dv.getUint32(at, true);
      at += 4;
      y = dv.getUint32(at, true);
      at += 4;
    }
    if (at + 32 > bytes.byteLength) throw new Error("Truncated PAG1 payload hash");
    const hash = bytesToHex(bytes.subarray(at, at + 32));
    at += 32;
    entries.push({
      key,
      ...(codec ? { codec } : {}),
      storedLength,
      rawLength,
      features,
      ...(z !== undefined ? { z, x, y } : {}),
      hash,
    });
  }
  if (at !== bytes.byteLength) throw new Error("Trailing PAG1 bytes");
  return { pageKey, entries };
}

/** Encode an offset-free `FAM1` binary family root node (before zstd/gzip compression). */
export function encodeFam1(root: Fam1Root): Uint8Array<ArrayBuffer> {
  const familyIdBytes = encoder.encode(root.familyId);
  const schemaIdBytes = encoder.encode(root.schemaId);
  if (familyIdBytes.byteLength > 0xffff || schemaIdBytes.byteLength > 0xffff)
    throw new Error("FAM1 identifier exceeds u16 length");
  if (!Number.isInteger(root.schemaVersion) || root.schemaVersion < 1)
    throw new Error("Invalid FAM1 schemaVersion");
  if (
    !Number.isSafeInteger(root.totalBytes) ||
    root.totalBytes < 0 ||
    !Number.isSafeInteger(root.totalBlocks) ||
    root.totalBlocks < 0
  )
    throw new Error("Invalid FAM1 totals");
  if (root.pages.length > MAX_FAM1_PAGES)
    throw new Error("FAM1 page count exceeds limit");
  if (root.tilePack) {
    if (
      !Number.isInteger(root.tilePack.minZoom) ||
      root.tilePack.minZoom < 0 ||
      root.tilePack.minZoom > 24 ||
      (root.tilePack.packSize !== 4 && root.tilePack.packSize !== 8)
    )
      throw new Error("Invalid FAM1 tilePack descriptor");
  }

  const sorted = [...root.pages].sort((a, b) =>
    compareUtf8(a.pageKey, b.pageKey),
  );
  const encodedPageKeys: Uint8Array[] = [];
  let totalSize =
    4 + // magic
    2 + // version
    2 + // flags
    2 +
    familyIdBytes.byteLength +
    2 +
    schemaIdBytes.byteLength +
    4 + // schema_version
    32 + // merkle_root
    8 + // total_bytes
    8 + // total_blocks
    (root.tilePack ? 2 : 0) +
    4; // page_count

  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    if (i > 0 && p.pageKey === sorted[i - 1]!.pageKey)
      throw new Error(`Duplicate pageKey in FAM1: ${p.pageKey}`);
    const pkb = encoder.encode(p.pageKey);
    if (pkb.byteLength > 0xffff)
      throw new Error(`FAM1 pageKey exceeds u16 length: ${p.pageKey}`);
    encodedPageKeys.push(pkb);
    if (
      p.pageKind !== PAGE_KIND_ROOT &&
      p.pageKind !== PAGE_KIND_SPATIAL &&
      p.pageKind !== PAGE_KIND_SPATIAL_PACKED
    )
      throw new Error(`Invalid FAM1 pageKind: ${p.pageKind}`);
    if (p.pageKind !== PAGE_KIND_ROOT) {
      if (
        !Number.isInteger(p.z) ||
        p.z! < 0 ||
        p.z! > 255 ||
        !Number.isInteger(p.px) ||
        p.px! < 0 ||
        p.px! > 0xffffffff ||
        !Number.isInteger(p.py) ||
        p.py! < 0 ||
        p.py! > 0xffffffff
      )
        throw new Error(`Invalid FAM1 spatial coords for ${p.pageKey}`);
    }
    if (
      !Number.isInteger(p.blockCount) ||
      p.blockCount < 0 ||
      p.blockCount > 0xffffffff ||
      !Number.isInteger(p.pageBlobLength) ||
      p.pageBlobLength < 0 ||
      p.pageBlobLength > 0xffffffff ||
      !Number.isInteger(p.pageRawLength) ||
      p.pageRawLength < 0 ||
      p.pageRawLength > 0xffffffff
    )
      throw new Error(`Invalid FAM1 page counts/lengths for ${p.pageKey}`);
    totalSize +=
      2 +
      pkb.byteLength +
      1 +
      (p.pageKind !== PAGE_KIND_ROOT ? 9 : 0) +
      1 +
      4 +
      4 +
      4 +
      32 +
      32;
  }

  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  let at = 0;
  out.set(encoder.encode(FAM1_MAGIC), at);
  at += 4;
  dv.setUint16(at, FAM1_VERSION, true);
  at += 2;
  dv.setUint16(at, root.tilePack ? FAM1_FLAG_HAS_TILE_PACK : 0, true);
  at += 2;
  dv.setUint16(at, familyIdBytes.byteLength, true);
  at += 2;
  out.set(familyIdBytes, at);
  at += familyIdBytes.byteLength;
  dv.setUint16(at, schemaIdBytes.byteLength, true);
  at += 2;
  out.set(schemaIdBytes, at);
  at += schemaIdBytes.byteLength;
  dv.setUint32(at, root.schemaVersion, true);
  at += 4;
  out.set(hexToBytes(root.merkleRoot), at);
  at += 32;
  dv.setBigUint64(at, BigInt(root.totalBytes), true);
  at += 8;
  dv.setBigUint64(at, BigInt(root.totalBlocks), true);
  at += 8;
  if (root.tilePack) {
    out[at++] = root.tilePack.minZoom;
    out[at++] = root.tilePack.packSize;
  }
  dv.setUint32(at, sorted.length, true);
  at += 4;

  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    const pkb = encodedPageKeys[i]!;
    dv.setUint16(at, pkb.byteLength, true);
    at += 2;
    out.set(pkb, at);
    at += pkb.byteLength;
    out[at++] = p.pageKind;
    if (p.pageKind !== PAGE_KIND_ROOT) {
      out[at++] = p.z!;
      dv.setUint32(at, p.px!, true);
      at += 4;
      dv.setUint32(at, p.py!, true);
      at += 4;
    }
    out[at++] = codecToCode(p.pageCodec);
    dv.setUint32(at, p.blockCount, true);
    at += 4;
    dv.setUint32(at, p.pageBlobLength, true);
    at += 4;
    dv.setUint32(at, p.pageRawLength, true);
    at += 4;
    out.set(hexToBytes(p.pageBlobHash), at);
    at += 32;
    out.set(hexToBytes(p.pageContentHash), at);
    at += 32;
  }

  return out;
}

/** Decode and strictly validate an uncompressed `FAM1` binary family root node. */
export function decodeFam1(bytes: Uint8Array): Fam1Root {
  if (bytes.byteLength < 68) throw new Error("Truncated FAM1 header");
  if (decoder.decode(bytes.subarray(0, 4)) !== FAM1_MAGIC)
    throw new Error("Invalid FAM1 magic");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const version = dv.getUint16(at, true);
  at += 2;
  if (version !== FAM1_VERSION)
    throw new Error(`Unsupported FAM1 version: ${version}`);
  const flags = dv.getUint16(at, true);
  at += 2;
  if ((flags & ~FAM1_FLAG_HAS_TILE_PACK) !== 0)
    throw new Error(`Unsupported FAM1 flags: ${flags}`);
  const familyIdLen = dv.getUint16(at, true);
  at += 2;
  if (at + familyIdLen + 2 > bytes.byteLength)
    throw new Error("Truncated FAM1 familyId");
  const familyId = decoder.decode(bytes.subarray(at, at + familyIdLen));
  at += familyIdLen;
  const schemaIdLen = dv.getUint16(at, true);
  at += 2;
  if (at + schemaIdLen + 56 > bytes.byteLength)
    throw new Error("Truncated FAM1 metadata");
  const schemaId = decoder.decode(bytes.subarray(at, at + schemaIdLen));
  at += schemaIdLen;
  const schemaVersion = dv.getUint32(at, true);
  at += 4;
  if (schemaVersion < 1) throw new Error("Invalid FAM1 schemaVersion");
  const merkleRoot = bytesToHex(bytes.subarray(at, at + 32));
  at += 32;
  const totalBytes = Number(dv.getBigUint64(at, true));
  at += 8;
  const totalBlocks = Number(dv.getBigUint64(at, true));
  at += 8;
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(totalBlocks))
    throw new Error("FAM1 totals exceed safe integer");

  let tilePack: TilePackDescriptor | undefined;
  if ((flags & FAM1_FLAG_HAS_TILE_PACK) !== 0) {
    if (at + 2 > bytes.byteLength) throw new Error("Truncated FAM1 tilePack");
    const minZoom = bytes[at++]!;
    const packSize = bytes[at++]!;
    if (minZoom > 24 || (packSize !== 4 && packSize !== 8))
      throw new Error("Invalid FAM1 tilePack");
    tilePack = { minZoom, packSize };
  }

  if (at + 4 > bytes.byteLength) throw new Error("Truncated FAM1 pageCount");
  const pageCount = dv.getUint32(at, true);
  at += 4;
  if (pageCount > MAX_FAM1_PAGES) throw new Error("FAM1 page count exceeds limit");

  const pages: Fam1PageRef[] = [];
  for (let i = 0; i < pageCount; i++) {
    if (at + 2 > bytes.byteLength) throw new Error("Truncated FAM1 page entry");
    const pageKeyLen = dv.getUint16(at, true);
    at += 2;
    if (at + pageKeyLen + 1 > bytes.byteLength)
      throw new Error("Truncated FAM1 pageKey");
    const pageKey = decoder.decode(bytes.subarray(at, at + pageKeyLen));
    at += pageKeyLen;
    if (i > 0 && compareUtf8(pages[i - 1]!.pageKey, pageKey) >= 0)
      throw new Error("FAM1 pages are not in strict UTF-8 sorted order");
    const pageKind = bytes[at++]! as Fam1PageKind;
    if (
      pageKind !== PAGE_KIND_ROOT &&
      pageKind !== PAGE_KIND_SPATIAL &&
      pageKind !== PAGE_KIND_SPATIAL_PACKED
    )
      throw new Error(`Invalid FAM1 pageKind: ${pageKind}`);
    let z: number | undefined;
    let px: number | undefined;
    let py: number | undefined;
    if (pageKind !== PAGE_KIND_ROOT) {
      if (at + 9 > bytes.byteLength)
        throw new Error("Truncated FAM1 spatial page coords");
      z = bytes[at++]!;
      px = dv.getUint32(at, true);
      at += 4;
      py = dv.getUint32(at, true);
      at += 4;
    }
    if (at + 77 > bytes.byteLength)
      throw new Error("Truncated FAM1 page hashes");
    const pageCodec = codeToCodec(bytes[at++]!);
    const blockCount = dv.getUint32(at, true);
    at += 4;
    const pageBlobLength = dv.getUint32(at, true);
    at += 4;
    const pageRawLength = dv.getUint32(at, true);
    at += 4;
    const pageBlobHash = bytesToHex(bytes.subarray(at, at + 32));
    at += 32;
    const pageContentHash = bytesToHex(bytes.subarray(at, at + 32));
    at += 32;
    pages.push({
      pageKey,
      pageKind,
      ...(z !== undefined ? { z, px, py } : {}),
      ...(pageCodec ? { pageCodec } : {}),
      blockCount,
      pageBlobLength,
      pageRawLength,
      pageBlobHash,
      pageContentHash,
    });
  }
  if (at !== bytes.byteLength) throw new Error("Trailing FAM1 bytes");
  return {
    familyId,
    schemaId,
    schemaVersion,
    merkleRoot,
    totalBytes,
    totalBlocks,
    ...(tilePack ? { tilePack } : {}),
    pages,
  };
}

/** Recompute `pageContentHash` from a decoded `PAG1` page and verify it matches `expectedHex`. */
export async function computePag1ContentHash(
  page: Pag1Page,
): Promise<string> {
  const sorted = [...page.entries].sort((a, b) => compareUtf8(a.key, b.key));
  const leaves: Uint8Array[] = [];
  for (const e of sorted) {
    leaves.push(
      await computeLeafHash({
        key: e.key,
        codec: e.codec,
        rawLength: e.rawLength,
        storedLength: e.storedLength,
        hash: e.hash,
      }),
    );
  }
  return bytesToHex(await computePageContentHash(page.pageKey, leaves));
}

/** Verify a decoded `FAM1` root's `merkleRoot` (and optionally against a trusted `expectedRoot`). */
export async function verifyFam1MerkleRoot(
  root: Fam1Root,
  expectedRoot?: string,
): Promise<boolean> {
  const sorted = [...root.pages].sort((a, b) =>
    compareUtf8(a.pageKey, b.pageKey),
  );
  const computed = bytesToHex(
    await computeFamilyMerkleRoot(
      root.familyId,
      root.schemaId,
      root.schemaVersion,
      sorted.map((p) => hexToBytes(p.pageContentHash)),
    ),
  );
  if (computed !== root.merkleRoot) return false;
  if (expectedRoot !== undefined && computed !== expectedRoot) return false;
  return true;
}

/** Compress a `FAM1` or `PAG1` blob using zstd (default, level 6) or gzip. */
export async function compressDirectoryBlob(
  raw: Uint8Array,
  codec: BlockCodec = "zstd",
): Promise<Uint8Array<ArrayBuffer>> {
  if (codec === "zstd") return zstdCompress(raw, DEFAULT_ZSTD_LEVEL);
  return new Uint8Array(
    await new Response(
      new Blob([raw as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
}

/** Decompress a `FAM1` or `PAG1` blob enforcing `maxLength`. */
export async function decompressDirectoryBlob(
  stored: Uint8Array,
  codec: BlockCodec | undefined,
  maxLength = MAX_DIRECTORY_BLOB_BYTES,
  exact = false,
): Promise<Uint8Array<ArrayBuffer>> {
  if (codec === undefined) {
    if (stored.byteLength > maxLength)
      throw new Error("Directory blob exceeds limit");
    if (exact && stored.byteLength !== maxLength)
      throw new Error("Directory blob size mismatch");
    const copy = new Uint8Array(stored.byteLength);
    copy.set(stored);
    return copy;
  }
  if (codec === "zstd") return zstdDecompress(stored, maxLength, exact);
  const stream = new Blob([stored as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxLength) throw new Error("Directory blob exceeds limit");
      chunks.push(value);
    }
  } catch (error) {
    await stream.cancel().catch(() => {});
    throw error;
  }
  if (exact && total !== maxLength)
    throw new Error("Directory blob size mismatch");
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export interface MerkleBlockInput {
  key: string;
  codec?: BlockCodec;
  rawLength?: number;
  length: number;
  hash: string;
  features: number;
  z?: number;
  x?: number;
  y?: number;
}

export interface SpatialAddressLike {
  prefix: string;
  z: number;
  x: number;
  y: number;
  packed?: boolean;
}

export interface BuiltFamilyMerkle {
  familyId: string;
  merkleRoot: string;
  bytes: number;
  blockCount: number;
  directoryRootHash: string;
  directoryRootLength: number;
  directoryRootCodec: BlockCodec;
  tilePack?: TilePackDescriptor;
  fam1Root: Fam1Root;
  fam1Bytes: Uint8Array<ArrayBuffer>;
  /** Compressed PAG1 blobs in exact `fam1Root.pages` order (stored immediately before `fam1Bytes`). */
  pag1Blobs: Uint8Array<ArrayBuffer>[];
  /** Map from spatial pageKey (`index/...`) to `pageContentHash` hex. */
  pageContentHashes: Map<string, string>;
}

/**
 * Build deterministic, offset-free `PAG1` leaf blobs and `FAM1` root blob for one family.
 * Identical logical blocks + family metadata ALWAYS produce byte-identical `merkleRoot`,
 * `PAG1` hashes, and `FAM1` `directoryRootHash` regardless of sibling families or file offsets.
 */
export async function buildFamilyMerkle(options: {
  familyId: string;
  schemaId: string;
  schemaVersion: number;
  blocks: readonly MerkleBlockInput[];
  resolveSpatial: (key: string) => SpatialAddressLike | null;
  pageSize: number;
  codec?: BlockCodec;
  tilePack?: TilePackDescriptor;
}): Promise<BuiltFamilyMerkle> {
  const codec: BlockCodec = options.codec ?? "zstd";
  const spatialGroups = new Map<
    string,
    {
      pageKind: Fam1PageKind;
      z: number;
      px: number;
      py: number;
      entries: Pag1Entry[];
    }
  >();
  const nonSpatial: Pag1Entry[] = [];
  let totalBytes = 0;
  let minPackedZoom = Infinity;

  for (const b of options.blocks) {
    totalBytes += b.length;
    const entry: Pag1Entry = {
      key: b.key,
      ...(b.codec ? { codec: b.codec } : {}),
      storedLength: b.length,
      rawLength: b.codec ? b.rawLength! : b.length,
      features: b.features,
      ...(b.z !== undefined ? { z: b.z, x: b.x, y: b.y } : {}),
      hash: b.hash,
    };
    const addr = options.resolveSpatial(b.key);
    if (!addr) {
      nonSpatial.push(entry);
      continue;
    }
    if (addr.packed && addr.z < minPackedZoom) minPackedZoom = addr.z;
    const px = Math.floor(addr.x / options.pageSize);
    const py = Math.floor(addr.y / options.pageSize);
    const pKey = `index/${addr.prefix}/${addr.z}/${px}/${py}`;
    let group = spatialGroups.get(pKey);
    if (!group) {
      group = {
        pageKind: addr.packed ? PAGE_KIND_SPATIAL_PACKED : PAGE_KIND_SPATIAL,
        z: addr.z,
        px,
        py,
        entries: [],
      };
      spatialGroups.set(pKey, group);
    }
    group.entries.push(entry);
  }

  // Chunk non-spatial blocks into deterministic 256-entry sorted pages.
  nonSpatial.sort((a, b) => compareUtf8(a.key, b.key));
  const allPages: Array<{
    pageKey: string;
    pageKind: Fam1PageKind;
    z?: number;
    px?: number;
    py?: number;
    entries: Pag1Entry[];
  }> = [];

  for (let i = 0; i < nonSpatial.length; i += NON_SPATIAL_PAGE_SIZE) {
    const pageIndex = Math.floor(i / NON_SPATIAL_PAGE_SIZE);
    allPages.push({
      pageKey: `root/${options.familyId}/${pageIndex}`,
      pageKind: PAGE_KIND_ROOT,
      entries: nonSpatial.slice(i, i + NON_SPATIAL_PAGE_SIZE),
    });
  }
  for (const [pageKey, group] of spatialGroups) {
    allPages.push({
      pageKey,
      pageKind: group.pageKind,
      z: group.z,
      px: group.px,
      py: group.py,
      entries: group.entries,
    });
  }
  allPages.sort((a, b) => compareUtf8(a.pageKey, b.pageKey));

  const pageRefs: Fam1PageRef[] = [];
  const pag1Blobs: Uint8Array<ArrayBuffer>[] = [];
  const pageContentHashBytes: Uint8Array[] = [];
  const pageContentHashes = new Map<string, string>();

  for (const page of allPages) {
    page.entries.sort((a, b) => compareUtf8(a.key, b.key));
    const leafHashes: Uint8Array[] = [];
    for (const e of page.entries) {
      leafHashes.push(
        await computeLeafHash({
          key: e.key,
          codec: e.codec,
          rawLength: e.rawLength,
          storedLength: e.storedLength,
          hash: e.hash,
        }),
      );
    }
    const contentHashRaw = await computePageContentHash(
      page.pageKey,
      leafHashes,
    );
    const contentHashHex = bytesToHex(contentHashRaw);
    pageContentHashBytes.push(contentHashRaw);
    pageContentHashes.set(page.pageKey, contentHashHex);

    const rawPag1 = encodePag1({
      pageKey: page.pageKey,
      entries: page.entries,
    });
    const storedPag1 = await compressDirectoryBlob(rawPag1, codec);
    const blobHashHex = bytesToHex(await sha256Raw(storedPag1));

    pag1Blobs.push(storedPag1);
    pageRefs.push({
      pageKey: page.pageKey,
      pageKind: page.pageKind,
      ...(page.z !== undefined ? { z: page.z, px: page.px, py: page.py } : {}),
      pageCodec: codec,
      blockCount: page.entries.length,
      pageBlobLength: storedPag1.byteLength,
      pageRawLength: rawPag1.byteLength,
      pageBlobHash: blobHashHex,
      pageContentHash: contentHashHex,
    });
  }

  const merkleRootRaw = await computeFamilyMerkleRoot(
    options.familyId,
    options.schemaId,
    options.schemaVersion,
    pageContentHashBytes,
  );
  const merkleRoot = bytesToHex(merkleRootRaw);
  const tilePack =
    options.tilePack ??
    (Number.isFinite(minPackedZoom)
      ? { minZoom: minPackedZoom, packSize: 4 as const }
      : undefined);

  const fam1Root: Fam1Root = {
    familyId: options.familyId,
    schemaId: options.schemaId,
    schemaVersion: options.schemaVersion,
    merkleRoot,
    totalBytes,
    totalBlocks: options.blocks.length,
    ...(tilePack ? { tilePack } : {}),
    pages: pageRefs,
  };
  const rawFam1 = encodeFam1(fam1Root);
  const fam1Bytes = await compressDirectoryBlob(rawFam1, codec);
  const directoryRootHash = bytesToHex(await sha256Raw(fam1Bytes));

  return {
    familyId: options.familyId,
    merkleRoot,
    bytes: totalBytes,
    blockCount: options.blocks.length,
    directoryRootHash,
    directoryRootLength: fam1Bytes.byteLength,
    directoryRootCodec: codec,
    ...(tilePack ? { tilePack } : {}),
    fam1Root,
    fam1Bytes,
    pag1Blobs,
    pageContentHashes,
  };
}
