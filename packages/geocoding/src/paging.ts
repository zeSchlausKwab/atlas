import { fixedPrefixZoom } from "../../format/src/index";

/** Search v3 paging: compact binary delta-varint postings (PST3) + per-page max-ID skip headers. */
export const RECORDS_PER_PAGE = 256;
export const POSTINGS_PER_PAGE = 4096;
export const STREET_ZOOM = 14;
export const MAX_SEARCH_PAGE = 4 * 1024 * 1024;
export const MAX_CANDIDATES = 50000;
export const POSTING_MAGIC = "PST3";
export const POSTING_HEADER_BYTES = 12;

export interface SearchCatalog {
  schema: "locations-paged-v1";
  format?: "v3";
  names?: true;
  records: number;
  pages: number;
}
export interface StreetCatalog {
  schema: "streets-paged-v1";
  streets: number;
  zoom: 14;
}
export interface Term {
  term: string;
  count: number;
  start: number;
  pages: number;
  /** Maximum record ID stored in each posting page [start .. start + pages - 1] for O(log P) page skipping. */
  maxIds?: number[];
}

export function ordinalKey(
  kind: "records" | "postings" | "location-pages" | "street-pages",
  page: number,
) {
  if (!Number.isSafeInteger(page) || page < 0 || page >= 2 ** 32)
    throw new Error("Search page ordinal overflow");
  const leaf = Math.floor(page / 1024),
    slot = page % 1024;
  return `search/${kind}/16/${(leaf % 2048) * 32 + Math.floor(slot / 32)}/${Math.floor(leaf / 2048) * 32 + (slot % 32)}`;
}
export function termBucket(term: string) {
  let hash = 2166136261;
  for (let i = 0; i < term.length; i++)
    hash = Math.imul(hash ^ term.charCodeAt(i), 16777619);
  return (hash >>> 0) % 65536;
}
export function termKey(bucket: number) {
  return `search/terms/8/${bucket >> 8}/${bucket & 255}`;
}

/** Extract 2-grams and 3-grams within word tokens (drops 1-char and whitespace grams). */
export function grams(text: string): Set<string> {
  const result = new Set<string>();
  const tokens = text.split(" ");
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    const len = token.length;
    if (len < 2) continue;
    for (let i = 0; i + 2 <= len; i++) result.add(token.slice(i, i + 2));
    for (let i = 0; i + 3 <= len; i++) result.add(token.slice(i, i + 3));
  }
  return result;
}

/** Query grams: 3-grams for tokens >= 3 chars, 2-gram for 2-char tokens, skipping 1-char tokens. */
export function queryGrams(query: string): string[] {
  const result = new Set<string>();
  const tokens = query.split(" ");
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    if (token.length < 2) continue;
    const n = token.length >= 3 ? 3 : 2;
    for (let i = 0; i + n <= token.length; i++)
      result.add(token.slice(i, i + n));
  }
  return [...result];
}

/** Relaxed grams for fuzzy/typo fallback: emits both 3-grams and 2-grams for query tokens. */
export function fuzzyQueryGrams(query: string): string[] {
  return [...grams(query)];
}

/** Encode strictly increasing uint32 record IDs as compact PST3 delta-varint with 12-byte skip header. */
export function encodePostingPage(
  ids: readonly number[],
): Uint8Array<ArrayBuffer> {
  const count = ids.length;
  if (count < 1 || count > POSTINGS_PER_PAGE)
    throw new Error("Invalid search posting page length");
  // Worst case: 5 bytes per uint32 LEB128 varint + 12-byte header.
  const buf = new Uint8Array(POSTING_HEADER_BYTES + count * 5);
  buf[0] = 0x50; // 'P'
  buf[1] = 0x53; // 'S'
  buf[2] = 0x54; // 'T'
  buf[3] = 0x33; // '3'
  const view = new DataView(buf.buffer);
  view.setUint32(4, count, true);
  let pos = POSTING_HEADER_BYTES;
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const id = ids[i]!;
    if (
      !Number.isInteger(id) ||
      id < 0 ||
      id >= 0x1_0000_0000 ||
      (i > 0 && id <= prev)
    )
      throw new Error("Search postings must have strictly increasing uint32 IDs");
    let delta = i === 0 ? id : id - prev;
    while (delta >= 0x80) {
      buf[pos++] = (delta & 0x7f) | 0x80;
      delta >>>= 7;
    }
    buf[pos++] = delta;
    prev = id;
  }
  view.setUint32(8, prev, true); // per-page maxId skip header
  return buf.slice(0, pos);
}

/** Read only the 12-byte PST3 header without decoding the varint payload. */
export function readPostingHeader(bytes: Uint8Array): {
  count: number;
  maxId: number;
} {
  if (
    bytes.byteLength < POSTING_HEADER_BYTES ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x53 ||
    bytes[2] !== 0x54 ||
    bytes[3] !== 0x33
  )
    throw new Error("Invalid search postings");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    count: view.getUint32(4, true),
    maxId: view.getUint32(8, true),
  };
}

/** Decode and strictly validate a PST3 delta-varint posting page. */
export function decodePostingPage(
  bytes: Uint8Array,
  expectedCount: number,
  recordCount: number,
  expectedMaxId?: number,
  minIdExclusive = -1,
): Uint32Array {
  const { count, maxId } = readPostingHeader(bytes);
  if (
    count !== expectedCount ||
    count < 1 ||
    count > POSTINGS_PER_PAGE ||
    (expectedMaxId !== undefined && maxId !== expectedMaxId)
  )
    throw new Error("Invalid search postings");
  const ids = new Uint32Array(count);
  let pos = POSTING_HEADER_BYTES;
  const end = bytes.byteLength;
  let id = 0;
  for (let i = 0; i < count; i++) {
    let delta = 0;
    let shift = 0;
    let byte = 0;
    do {
      if (pos >= end || shift > 28)
        throw new Error("Invalid search postings");
      byte = bytes[pos++]!;
      if (shift === 28 && byte > 0x0f)
        throw new Error("Invalid search postings");
      delta = (delta | ((byte & 0x7f) << shift)) >>> 0;
      shift += 7;
    } while (byte >= 0x80);
    if (i > 0 && delta === 0)
      throw new Error("Invalid search record reference");
    id = i === 0 ? delta : id + delta;
    if (id <= minIdExclusive || id >= recordCount || id >= 0x1_0000_0000)
      throw new Error("Invalid search record reference");
    ids[i] = id;
  }
  if (pos !== end || id !== maxId) throw new Error("Invalid search postings");
  return ids;
}

export function pagedZoom(prefix: string): number | undefined {
  return fixedPrefixZoom(prefix);
}
