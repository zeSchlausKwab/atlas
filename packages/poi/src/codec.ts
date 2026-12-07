/**
 * ATLAS v4 `POI1` rich POI metadata & `KNO1` offline knowledge binary codecs
 * (docs/FORMAT-V4.md §5.2).
 *
 * `POI1` wire layout (before `zstd` level 6 compression):
 *   magic:          4 bytes ASCII "POI1"
 *   version:        u16 LE (= 1)
 *   flags:          u16 LE (= 0; reserved)
 *   record_count:   u32 LE (<= 100_000)
 *   string_count:   u32 LE (<= 262_144; unique UTF-8 strings in strict UTF-8 codepoint order)
 *   strings[string_count]:
 *     len:          u16 LE
 *     utf8:         len bytes (valid UTF-8)
 *   records[record_count] (strict ascending UTF-8 codepoint order of `osmId`):
 *     osm_id_idx:   u32 LE (1-based index into strings)
 *     lon_e7:       i32 LE (round(lon * 1e7), [-1_800_000_000, 1_800_000_000])
 *     lat_e7:       i32 LE (round(lat * 1e7), [-900_000_000, 900_000_000])
 *     field_mask:   u32 LE (bits 0..16; unknown bits rejected)
 *     // For each set bit b in 0..15 in ascending order: u32 LE 1-based string index
 *     //   bit 0:  name
 *     //   bit 1:  category
 *     //   bit 2:  opening_hours
 *     //   bit 3:  website
 *     //   bit 4:  phone
 *     //   bit 5:  email
 *     //   bit 6:  cuisine
 *     //   bit 7:  wheelchair
 *     //   bit 8:  beds
 *     //   bit 9:  capacity
 *     //   bit 10: drinking_water
 *     //   bit 11: fee
 *     //   bit 12: wikipedia
 *     //   bit 13: wikidata
 *     //   bit 14: ele
 *     //   bit 15: address
 *     // If bit 16 (HAS_EXTRA_TAGS) is set:
 *     //   extra_count: u16 LE (1..=256)
 *     //   repeat extra_count times (strict UTF-8 ascending unique key):
 *     //     key_idx:   u32 LE (1-based)
 *     //     val_idx:   u32 LE (1-based)
 *
 * `KNO1` wire layout (before `zstd` level 6 compression):
 *   magic:          4 bytes ASCII "KNO1"
 *   version:        u16 LE (= 1)
 *   flags:          u16 LE (= 0; reserved)
 *   entry_count:    u32 LE (<= 100_000)
 *   entries[entry_count] (strict ascending UTF-8 codepoint order of `qid`, unique):
 *     qid_len:      u16 LE (1..=32)
 *     qid_utf8:     qid_len bytes
 *     lang_count:   u16 LE (1..=64)
 *     langs[lang_count] (strict ascending UTF-8 codepoint order of `lang`, unique):
 *       lang_len:       u8 (1..=16)
 *       lang_utf8:      lang_len bytes
 *       label_len:      u16 LE (0..=512)
 *       label_utf8:     label_len bytes
 *       summary_len:    u16 LE (0..=4096)
 *       summary_utf8:   summary_len bytes
 *       wiki_title_len: u16 LE (0..=512)
 *       wiki_title_utf8: wiki_title_len bytes
 */

import { compareUtf8 } from "../../format/src/merkle";
import { DEFAULT_ZSTD_LEVEL, zstdCompress, zstdDecompress } from "../../format/src/zstd";

export const POI1_MAGIC = "POI1";
export const POI1_VERSION = 1;
export const POI1_MAX_RECORDS = 100_000;
export const POI1_MAX_STRINGS = 262_144;
export const POI1_MAX_EXTRA_TAGS = 256;
export const POI1_MAX_RAW_BYTES = 32 * 1024 * 1024;

export const KNO1_MAGIC = "KNO1";
export const KNO1_VERSION = 1;
export const KNO1_MAX_ENTRIES = 100_000;
export const KNO1_MAX_LANGS = 64;
export const KNO1_MAX_RAW_BYTES = 32 * 1024 * 1024;

export const POI1_STRUCTURED_FIELDS = [
  "name",
  "category",
  "opening_hours",
  "website",
  "phone",
  "email",
  "cuisine",
  "wheelchair",
  "beds",
  "capacity",
  "drinking_water",
  "fee",
  "wikipedia",
  "wikidata",
  "ele",
  "address",
] as const;

export type PoiStructuredField = (typeof POI1_STRUCTURED_FIELDS)[number];

export const POI1_FIELD_BIT: Readonly<Record<PoiStructuredField, number>> = {
  name: 0,
  category: 1,
  opening_hours: 2,
  website: 3,
  phone: 4,
  email: 5,
  cuisine: 6,
  wheelchair: 7,
  beds: 8,
  capacity: 9,
  drinking_water: 10,
  fee: 11,
  wikipedia: 12,
  wikidata: 13,
  ele: 14,
  address: 15,
};

export const POI1_BIT_EXTRA_TAGS = 16;
export const POI1_KNOWN_FIELD_MASK = (1 << 17) - 1; // 0x1ffff

export interface PoiRecord {
  osmId: string;
  lon: number;
  lat: number;
  name?: string;
  category?: string;
  opening_hours?: string;
  website?: string;
  phone?: string;
  email?: string;
  cuisine?: string;
  wheelchair?: string;
  beds?: string;
  capacity?: string;
  drinking_water?: string;
  fee?: string;
  wikipedia?: string;
  wikidata?: string;
  ele?: string;
  address?: string;
  extra?: Record<string, string>;
}

export interface KnowledgeLocalizedText {
  lang: string;
  label: string;
  summary: string;
  wikipediaTitle?: string;
}

export interface KnowledgeEntry {
  qid: string;
  languages: KnowledgeLocalizedText[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const COORD_SCALE = 1e7;

function quantizeCoord(val: number, limit: number, label: string): number {
  if (!Number.isFinite(val) || val < -limit || val > limit) {
    throw new Error(`Invalid POI1 ${label}: ${val}`);
  }
  const scaled = Math.round(val * COORD_SCALE);
  const maxInt = Math.round(limit * COORD_SCALE);
  return Math.max(-maxInt, Math.min(maxInt, scaled));
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.length > 0 ? value : undefined;
}

/** Encode a list of POI records into canonical deterministic `POI1` wire bytes. */
export function encodePoi1(records: readonly PoiRecord[]): Uint8Array<ArrayBuffer> {
  if (records.length > POI1_MAX_RECORDS) {
    throw new Error(`POI1 record count exceeds limit: ${records.length}`);
  }

  const sorted = [...records].sort((a, b) => compareUtf8(a.osmId, b.osmId));
  const stringSet = new Set<string>();

  type NormalizedRecord = {
    osmId: string;
    lonE7: number;
    latE7: number;
    fieldMask: number;
    fieldValues: string[];
    extraPairs: Array<[string, string]>;
  };

  const normalized: NormalizedRecord[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]!;
    if (!r.osmId) throw new Error("POI1 osmId must be non-empty");
    if (i > 0 && r.osmId === sorted[i - 1]!.osmId) {
      throw new Error(`Duplicate POI1 osmId: ${r.osmId}`);
    }
    const lonE7 = quantizeCoord(r.lon, 180, "longitude");
    const latE7 = quantizeCoord(r.lat, 90, "latitude");
    stringSet.add(r.osmId);

    let fieldMask = 0;
    const fieldValues: string[] = [];
    for (let bit = 0; bit < POI1_STRUCTURED_FIELDS.length; bit++) {
      const field = POI1_STRUCTURED_FIELDS[bit]!;
      const val = nonEmpty(r[field]);
      if (val !== undefined) {
        fieldMask |= 1 << bit;
        fieldValues.push(val);
        stringSet.add(val);
      }
    }

    const extraPairs: Array<[string, string]> = [];
    if (r.extra) {
      const keys = Object.keys(r.extra).sort(compareUtf8);
      for (const k of keys) {
        const v = r.extra[k];
        if (!k || v === undefined || v.length === 0) continue;
        extraPairs.push([k, v]);
        stringSet.add(k);
        stringSet.add(v);
      }
      if (extraPairs.length > POI1_MAX_EXTRA_TAGS) {
        throw new Error(`POI1 extra tag count exceeds limit for ${r.osmId}`);
      }
      if (extraPairs.length > 0) {
        fieldMask |= 1 << POI1_BIT_EXTRA_TAGS;
      }
    }

    normalized.push({ osmId: r.osmId, lonE7, latE7, fieldMask, fieldValues, extraPairs });
  }

  const strings = [...stringSet].sort(compareUtf8);
  if (strings.length > POI1_MAX_STRINGS) {
    throw new Error(`POI1 string count exceeds limit: ${strings.length}`);
  }
  const stringIndex = new Map<string, number>();
  const encodedStrings: Uint8Array[] = [];
  let totalBytes = 4 + 2 + 2 + 4 + 4; // header

  for (let i = 0; i < strings.length; i++) {
    const s = strings[i]!;
    const b = encoder.encode(s);
    if (b.byteLength > 0xffff) {
      throw new Error(`POI1 string exceeds u16 byte length: ${s.slice(0, 64)}`);
    }
    stringIndex.set(s, i + 1); // 1-based
    encodedStrings.push(b);
    totalBytes += 2 + b.byteLength;
  }

  for (const nr of normalized) {
    totalBytes += 4 + 4 + 4 + 4; // osm_id_idx + lon_e7 + lat_e7 + field_mask
    totalBytes += nr.fieldValues.length * 4;
    if (nr.extraPairs.length > 0) {
      totalBytes += 2 + nr.extraPairs.length * 8;
    }
  }

  if (totalBytes > POI1_MAX_RAW_BYTES) {
    throw new Error(`POI1 raw payload exceeds limit: ${totalBytes}`);
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  let at = 0;
  out.set(encoder.encode(POI1_MAGIC), at);
  at += 4;
  dv.setUint16(at, POI1_VERSION, true);
  at += 2;
  dv.setUint16(at, 0, true); // flags
  at += 2;
  dv.setUint32(at, normalized.length, true);
  at += 4;
  dv.setUint32(at, strings.length, true);
  at += 4;

  for (const sb of encodedStrings) {
    dv.setUint16(at, sb.byteLength, true);
    at += 2;
    out.set(sb, at);
    at += sb.byteLength;
  }

  for (const nr of normalized) {
    dv.setUint32(at, stringIndex.get(nr.osmId)!, true);
    at += 4;
    dv.setInt32(at, nr.lonE7, true);
    at += 4;
    dv.setInt32(at, nr.latE7, true);
    at += 4;
    dv.setUint32(at, nr.fieldMask, true);
    at += 4;
    for (const val of nr.fieldValues) {
      dv.setUint32(at, stringIndex.get(val)!, true);
      at += 4;
    }
    if (nr.extraPairs.length > 0) {
      dv.setUint16(at, nr.extraPairs.length, true);
      at += 2;
      for (const [k, v] of nr.extraPairs) {
        dv.setUint32(at, stringIndex.get(k)!, true);
        at += 4;
        dv.setUint32(at, stringIndex.get(v)!, true);
        at += 4;
      }
    }
  }

  return out;
}

/** Encode POI records and compress with `zstd` level 6. */
export function encodePoi1Zstd(records: readonly PoiRecord[]): {
  raw: Uint8Array<ArrayBuffer>;
  compressed: Uint8Array<ArrayBuffer>;
} {
  const raw = encodePoi1(records);
  return { raw, compressed: zstdCompress(raw, DEFAULT_ZSTD_LEVEL) };
}

/** Strictly decode and validate uncompressed `POI1` wire bytes. */
export function decodePoi1(bytes: Uint8Array): PoiRecord[] {
  if (bytes.byteLength < 16) throw new Error("Truncated POI1 header");
  if (decoder.decode(bytes.subarray(0, 4)) !== POI1_MAGIC) {
    throw new Error("Invalid POI1 magic");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const version = dv.getUint16(at, true);
  at += 2;
  if (version !== POI1_VERSION) {
    throw new Error(`Unsupported POI1 version: ${version}`);
  }
  const flags = dv.getUint16(at, true);
  at += 2;
  if (flags !== 0) {
    throw new Error(`Unsupported POI1 flags: ${flags}`);
  }
  const recordCount = dv.getUint32(at, true);
  at += 4;
  if (recordCount > POI1_MAX_RECORDS) {
    throw new Error(`POI1 record count exceeds limit: ${recordCount}`);
  }
  const stringCount = dv.getUint32(at, true);
  at += 4;
  if (stringCount > POI1_MAX_STRINGS) {
    throw new Error(`POI1 string count exceeds limit: ${stringCount}`);
  }

  const strings: string[] = [];
  for (let i = 0; i < stringCount; i++) {
    if (at + 2 > bytes.byteLength) throw new Error("Truncated POI1 string length");
    const len = dv.getUint16(at, true);
    at += 2;
    if (at + len > bytes.byteLength) throw new Error("Truncated POI1 string body");
    const s = decoder.decode(bytes.subarray(at, at + len));
    at += len;
    if (i > 0 && compareUtf8(strings[i - 1]!, s) >= 0) {
      throw new Error("POI1 string table is not in strict UTF-8 sorted order");
    }
    strings.push(s);
  }

  const readStringIdx = (): string => {
    if (at + 4 > bytes.byteLength) throw new Error("Truncated POI1 string index");
    const idx = dv.getUint32(at, true);
    at += 4;
    if (idx === 0 || idx > stringCount) {
      throw new Error(`Out-of-bounds POI1 string index: ${idx}`);
    }
    return strings[idx - 1]!;
  };

  const records: PoiRecord[] = [];
  for (let i = 0; i < recordCount; i++) {
    const osmId = readStringIdx();
    if (!osmId) throw new Error("Empty POI1 osmId");
    if (i > 0 && compareUtf8(records[i - 1]!.osmId, osmId) >= 0) {
      throw new Error("POI1 records are not in strict UTF-8 sorted osmId order");
    }
    if (at + 12 > bytes.byteLength) throw new Error("Truncated POI1 record header");
    const lonE7 = dv.getInt32(at, true);
    at += 4;
    const latE7 = dv.getInt32(at, true);
    at += 4;
    if (
      lonE7 < -1_800_000_000 ||
      lonE7 > 1_800_000_000 ||
      latE7 < -900_000_000 ||
      latE7 > 900_000_000
    ) {
      throw new Error("POI1 coordinates out of WGS84 bounds");
    }
    const fieldMask = dv.getUint32(at, true);
    at += 4;
    if ((fieldMask & ~POI1_KNOWN_FIELD_MASK) !== 0) {
      throw new Error(`Unsupported POI1 field_mask bits: 0x${fieldMask.toString(16)}`);
    }

    const rec: PoiRecord = {
      osmId,
      lon: lonE7 / COORD_SCALE,
      lat: latE7 / COORD_SCALE,
    };

    for (let bit = 0; bit < POI1_STRUCTURED_FIELDS.length; bit++) {
      if ((fieldMask & (1 << bit)) !== 0) {
        const field = POI1_STRUCTURED_FIELDS[bit]!;
        rec[field] = readStringIdx();
      }
    }

    if ((fieldMask & (1 << POI1_BIT_EXTRA_TAGS)) !== 0) {
      if (at + 2 > bytes.byteLength) throw new Error("Truncated POI1 extra tag count");
      const extraCount = dv.getUint16(at, true);
      at += 2;
      if (extraCount === 0 || extraCount > POI1_MAX_EXTRA_TAGS) {
        throw new Error(`Invalid POI1 extra tag count: ${extraCount}`);
      }
      const extra: Record<string, string> = {};
      let prevKey: string | undefined;
      for (let j = 0; j < extraCount; j++) {
        const k = readStringIdx();
        const v = readStringIdx();
        if (prevKey !== undefined && compareUtf8(prevKey, k) >= 0) {
          throw new Error("POI1 extra tags are not in strict UTF-8 sorted key order");
        }
        prevKey = k;
        extra[k] = v;
      }
      rec.extra = extra;
    }

    records.push(rec);
  }

  if (at !== bytes.byteLength) {
    throw new Error(`Trailing POI1 bytes: ${bytes.byteLength - at}`);
  }
  return records;
}

/** Decompress a `zstd`-compressed `POI1` block and strictly decode it. */
export function decodePoi1Zstd(compressed: Uint8Array): PoiRecord[] {
  const raw = zstdDecompress(compressed, POI1_MAX_RAW_BYTES);
  return decodePoi1(raw);
}

// ============================================================================
// KNO1: Offline Wikidata / Wikipedia Knowledge Pages
// ============================================================================

/** Encode Wikidata Q-ID multilingual abstracts into canonical deterministic `KNO1` bytes. */
export function encodeKno1(entries: readonly KnowledgeEntry[]): Uint8Array<ArrayBuffer> {
  if (entries.length > KNO1_MAX_ENTRIES) {
    throw new Error(`KNO1 entry count exceeds limit: ${entries.length}`);
  }

  const sortedEntries = [...entries].sort((a, b) => compareUtf8(a.qid, b.qid));
  type EncodedLang = {
    lang: Uint8Array;
    label: Uint8Array;
    summary: Uint8Array;
    wikiTitle: Uint8Array;
  };
  type EncodedEntry = {
    qid: Uint8Array;
    langs: EncodedLang[];
  };

  const encoded: EncodedEntry[] = [];
  let totalBytes = 4 + 2 + 2 + 4; // header

  for (let i = 0; i < sortedEntries.length; i++) {
    const e = sortedEntries[i]!;
    if (!e.qid) throw new Error("KNO1 qid must be non-empty");
    if (i > 0 && e.qid === sortedEntries[i - 1]!.qid) {
      throw new Error(`Duplicate KNO1 qid: ${e.qid}`);
    }
    const qidBytes = encoder.encode(e.qid);
    if (qidBytes.byteLength === 0 || qidBytes.byteLength > 32) {
      throw new Error(`Invalid KNO1 qid length: ${e.qid}`);
    }
    if (e.languages.length === 0 || e.languages.length > KNO1_MAX_LANGS) {
      throw new Error(`Invalid KNO1 language count for ${e.qid}: ${e.languages.length}`);
    }

    const sortedLangs = [...e.languages].sort((a, b) => compareUtf8(a.lang, b.lang));
    const encLangs: EncodedLang[] = [];
    totalBytes += 2 + qidBytes.byteLength + 2;

    for (let j = 0; j < sortedLangs.length; j++) {
      const l = sortedLangs[j]!;
      if (!l.lang) throw new Error(`Empty KNO1 language code in ${e.qid}`);
      if (j > 0 && l.lang === sortedLangs[j - 1]!.lang) {
        throw new Error(`Duplicate KNO1 language ${l.lang} in ${e.qid}`);
      }
      const langB = encoder.encode(l.lang);
      const labelB = encoder.encode(l.label);
      const summaryB = encoder.encode(l.summary);
      const wikiTitleB = encoder.encode(l.wikipediaTitle ?? "");
      if (langB.byteLength === 0 || langB.byteLength > 16) {
        throw new Error(`Invalid KNO1 lang length: ${l.lang}`);
      }
      if (labelB.byteLength > 512) {
        throw new Error(`KNO1 label exceeds 512 bytes for ${e.qid}:${l.lang}`);
      }
      if (summaryB.byteLength > 4096) {
        throw new Error(`KNO1 summary exceeds 4096 bytes for ${e.qid}:${l.lang}`);
      }
      if (wikiTitleB.byteLength > 512) {
        throw new Error(`KNO1 wikipediaTitle exceeds 512 bytes for ${e.qid}:${l.lang}`);
      }
      encLangs.push({
        lang: langB,
        label: labelB,
        summary: summaryB,
        wikiTitle: wikiTitleB,
      });
      totalBytes +=
        1 +
        langB.byteLength +
        2 +
        labelB.byteLength +
        2 +
        summaryB.byteLength +
        2 +
        wikiTitleB.byteLength;
    }

    encoded.push({ qid: qidBytes, langs: encLangs });
  }

  if (totalBytes > KNO1_MAX_RAW_BYTES) {
    throw new Error(`KNO1 raw payload exceeds limit: ${totalBytes}`);
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  let at = 0;
  out.set(encoder.encode(KNO1_MAGIC), at);
  at += 4;
  dv.setUint16(at, KNO1_VERSION, true);
  at += 2;
  dv.setUint16(at, 0, true); // flags
  at += 2;
  dv.setUint32(at, encoded.length, true);
  at += 4;

  for (const e of encoded) {
    dv.setUint16(at, e.qid.byteLength, true);
    at += 2;
    out.set(e.qid, at);
    at += e.qid.byteLength;
    dv.setUint16(at, e.langs.length, true);
    at += 2;
    for (const l of e.langs) {
      out[at++] = l.lang.byteLength;
      out.set(l.lang, at);
      at += l.lang.byteLength;
      dv.setUint16(at, l.label.byteLength, true);
      at += 2;
      out.set(l.label, at);
      at += l.label.byteLength;
      dv.setUint16(at, l.summary.byteLength, true);
      at += 2;
      out.set(l.summary, at);
      at += l.summary.byteLength;
      dv.setUint16(at, l.wikiTitle.byteLength, true);
      at += 2;
      out.set(l.wikiTitle, at);
      at += l.wikiTitle.byteLength;
    }
  }

  return out;
}

/** Encode knowledge entries and compress with `zstd` level 6. */
export function encodeKno1Zstd(entries: readonly KnowledgeEntry[]): {
  raw: Uint8Array<ArrayBuffer>;
  compressed: Uint8Array<ArrayBuffer>;
} {
  const raw = encodeKno1(entries);
  return { raw, compressed: zstdCompress(raw, DEFAULT_ZSTD_LEVEL) };
}

/** Strictly decode and validate uncompressed `KNO1` wire bytes. */
export function decodeKno1(bytes: Uint8Array): KnowledgeEntry[] {
  if (bytes.byteLength < 12) throw new Error("Truncated KNO1 header");
  if (decoder.decode(bytes.subarray(0, 4)) !== KNO1_MAGIC) {
    throw new Error("Invalid KNO1 magic");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const version = dv.getUint16(at, true);
  at += 2;
  if (version !== KNO1_VERSION) {
    throw new Error(`Unsupported KNO1 version: ${version}`);
  }
  const flags = dv.getUint16(at, true);
  at += 2;
  if (flags !== 0) {
    throw new Error(`Unsupported KNO1 flags: ${flags}`);
  }
  const entryCount = dv.getUint32(at, true);
  at += 4;
  if (entryCount > KNO1_MAX_ENTRIES) {
    throw new Error(`KNO1 entry count exceeds limit: ${entryCount}`);
  }

  const entries: KnowledgeEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    if (at + 2 > bytes.byteLength) throw new Error("Truncated KNO1 qid length");
    const qidLen = dv.getUint16(at, true);
    at += 2;
    if (qidLen === 0 || qidLen > 32) {
      throw new Error(`Invalid KNO1 qid length: ${qidLen}`);
    }
    if (at + qidLen + 2 > bytes.byteLength) throw new Error("Truncated KNO1 entry");
    const qid = decoder.decode(bytes.subarray(at, at + qidLen));
    at += qidLen;
    if (i > 0 && compareUtf8(entries[i - 1]!.qid, qid) >= 0) {
      throw new Error("KNO1 entries are not in strict UTF-8 sorted qid order");
    }
    const langCount = dv.getUint16(at, true);
    at += 2;
    if (langCount === 0 || langCount > KNO1_MAX_LANGS) {
      throw new Error(`Invalid KNO1 language count: ${langCount}`);
    }

    const languages: KnowledgeLocalizedText[] = [];
    for (let j = 0; j < langCount; j++) {
      if (at + 1 > bytes.byteLength) throw new Error("Truncated KNO1 lang length");
      const langLen = bytes[at++]!;
      if (langLen === 0 || langLen > 16) {
        throw new Error(`Invalid KNO1 lang length: ${langLen}`);
      }
      if (at + langLen + 2 > bytes.byteLength) throw new Error("Truncated KNO1 lang");
      const lang = decoder.decode(bytes.subarray(at, at + langLen));
      at += langLen;
      if (j > 0 && compareUtf8(languages[j - 1]!.lang, lang) >= 0) {
        throw new Error("KNO1 languages are not in strict UTF-8 sorted order");
      }

      const labelLen = dv.getUint16(at, true);
      at += 2;
      if (labelLen > 512) throw new Error(`KNO1 label length exceeds cap: ${labelLen}`);
      if (at + labelLen + 2 > bytes.byteLength) throw new Error("Truncated KNO1 label");
      const label = decoder.decode(bytes.subarray(at, at + labelLen));
      at += labelLen;

      const summaryLen = dv.getUint16(at, true);
      at += 2;
      if (summaryLen > 4096) {
        throw new Error(`KNO1 summary length exceeds cap: ${summaryLen}`);
      }
      if (at + summaryLen + 2 > bytes.byteLength) {
        throw new Error("Truncated KNO1 summary");
      }
      const summary = decoder.decode(bytes.subarray(at, at + summaryLen));
      at += summaryLen;

      const wikiLen = dv.getUint16(at, true);
      at += 2;
      if (wikiLen > 512) {
        throw new Error(`KNO1 wikipediaTitle length exceeds cap: ${wikiLen}`);
      }
      if (at + wikiLen > bytes.byteLength) {
        throw new Error("Truncated KNO1 wikipediaTitle");
      }
      const wikiTitle =
        wikiLen > 0 ? decoder.decode(bytes.subarray(at, at + wikiLen)) : undefined;
      at += wikiLen;

      languages.push({
        lang,
        label,
        summary,
        ...(wikiTitle !== undefined ? { wikipediaTitle: wikiTitle } : {}),
      });
    }

    entries.push({ qid, languages });
  }

  if (at !== bytes.byteLength) {
    throw new Error(`Trailing KNO1 bytes: ${bytes.byteLength - at}`);
  }
  return entries;
}

/** Decompress a `zstd`-compressed `KNO1` block and strictly decode it. */
export function decodeKno1Zstd(compressed: Uint8Array): KnowledgeEntry[] {
  const raw = zstdDecompress(compressed, KNO1_MAX_RAW_BYTES);
  return decodeKno1(raw);
}
