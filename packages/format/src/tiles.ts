import { layerForClass, TILE_EXTENT, type MapLayer } from "./index";
import { validBuildingHeight, type BuildingHeight } from "./heights";
import { compareUtf8 } from "./merkle";
import { isZstdFrame, zstdDecompress } from "./zstd";

export const TIL3_MAGIC = "TIL3";
export const TPK1_MAGIC = "TPK1";

export const TIL3_FLAG_HAS_STRINGS = 1;
export const TIL3_FLAG_HAS_ELEVATION_I16 = 2;
export const TIL3_KNOWN_FLAGS =
  TIL3_FLAG_HAS_STRINGS | TIL3_FLAG_HAS_ELEVATION_I16;

export const TIL3_MAX_FEATURES = 500_000;
export const TIL3_MAX_POINTS = 3_000_000;
export const TIL3_MAX_STRINGS = 65_536;
export const TIL3_ELEVATION_UNKNOWN = -32768;
export const TIL3_HEIGHT_UNKNOWN_DM = -1;
export const TIL3_MAX_HEIGHT_DM = 20_000; // 2000.0 m

export const TIL3_LAYER_CLASS = {
  LAND: 0,
  WATER: 1,
  BUILDINGS: 2,
  ROADS: 3,
  PATHS: 4,
  RAIL: 5,
  PEAKS: 6,
  BOUNDARY: 7,
} as const;

export const TIL3_ATTR = {
  IS_BRIDGE: 1 << 0,
  IS_TUNNEL: 1 << 1,
  IS_ONEWAY: 1 << 2,
  IS_REVERSED_ONEWAY: 1 << 3,
  IS_UNPAVED: 1 << 4,
  IS_PAVED: 1 << 5,
  IS_LIT: 1 << 6,
  IS_INTERMITTENT: 1 << 7,
  IS_TOLL: 1 << 8,
  IS_ACCESS_RESTRICTED: 1 << 9,
  KNOWN_MASK: 0x03ff,
} as const;

/** Canonical TIL3 subclass tables (docs/FORMAT-V4.md §4.3). */
export const TIL3_SUBCLASS = {
  land: {
    GENERIC: 0,
    FOREST: 1,
    PARK: 2,
    GRASS: 3,
    FARMLAND: 4,
    RESIDENTIAL: 5,
    COMMERCIAL: 6,
    INDUSTRIAL: 7,
    ROCK: 8,
    GLACIER: 9,
    SAND: 10,
    WETLAND: 11,
    CEMETERY: 12,
    MILITARY: 13,
    AERODROME: 14,
    LEISURE: 15,
  },
  water: {
    GENERIC: 0,
    OCEAN: 1,
    LAKE: 2,
    RIVERBANK: 3,
    RIVER: 4,
    STREAM: 5,
    DOCK: 6,
    POOL: 7,
  },
  buildings: {
    GENERIC: 0,
    RESIDENTIAL: 1,
    COMMERCIAL: 2,
    INDUSTRIAL: 3,
    RELIGIOUS: 4,
    ALPINE_HUT: 5,
    STATION: 6,
    ROOF: 7,
  },
  roads: {
    GENERIC: 0,
    MOTORWAY: 1,
    TRUNK: 2,
    PRIMARY: 3,
    SECONDARY: 4,
    TERTIARY: 5,
    RESIDENTIAL: 6,
    SERVICE: 7,
    MOTORWAY_LINK: 8,
    FERRY: 9,
  },
  paths: {
    GENERIC: 0,
    CYCLEWAY: 1,
    FOOTWAY: 2,
    TRACK_PAVED: 3,
    TRACK_UNPAVED: 4,
    HIKING: 5,
    ALPINE_PATH: 6,
    STEPS: 7,
    PISTE: 8,
  },
  rail: {
    GENERIC: 0,
    MAIN_RAIL: 1,
    LIGHT_RAIL: 2,
    SUBWAY: 3,
    FUNICULAR: 4,
    CHAIR_LIFT: 5,
    YARD: 6,
  },
  peaks: {
    GENERIC: 0,
    PEAK: 1,
    VOLCANO: 2,
    SADDLE: 3,
    VIEWPOINT: 4,
    ALPINE_HUT_POINT: 5,
  },
  boundary: {
    GENERIC: 0,
    ADMIN_2: 1,
    ADMIN_4: 2,
    ADMIN_6: 3,
    ADMIN_8: 4,
    PROTECTED_AREA: 5,
  },
} as const;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function layerForTil3Class(layerClass: number): MapLayer {
  switch (layerClass) {
    case 0:
      return "land";
    case 1:
      return "water";
    case 2:
      return "buildings";
    case 3:
    case 4:
      return "roads";
    case 5:
      return "railways";
    case 6:
      return "peaks";
    case 7:
      return "land";
    default:
      throw new Error(`Invalid TIL3 layer class: ${layerClass}`);
  }
}

/** Map a TIL3 `(layerClass, subclass)` to the legacy TIL2 8-class visual index (`0..7`),
 *  or `-1` for `layerClass === 7` (boundary, handled outside legacy TIL2). */
export function legacyClassForTil3(layerClass: number, subclass: number): number {
  switch (layerClass) {
    case 0:
      return 0;
    case 1:
      return 1;
    case 2:
      return 2;
    case 3:
      return subclass >= 1 && subclass <= 4 ? 3 : 4;
    case 4:
      return 5;
    case 5:
      return 6;
    case 6:
      return 7;
    case 7:
      return -1;
    default:
      throw new Error(`Invalid TIL3 layer class: ${layerClass}`);
  }
}

export function zigzagEncode(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

export function zigzagDecode(u: number): number {
  return (u >>> 1) ^ -(u & 1);
}

function writeVarUint32(out: number[], value: number): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function readVarUint32(bytes: Uint8Array, cursor: { pos: number }): number {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (cursor.pos >= bytes.byteLength)
      throw new Error("Truncated TIL3 varint");
    const b = bytes[cursor.pos++]!;
    if (i === 4 && (b & 0xf0) !== 0)
      throw new Error("TIL3 varint u32 overflow");
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  throw new Error("Overlong TIL3 varint");
}

export interface Til3BuildingHeight {
  /** Building top height in decimeters (`-1` = unknown, or `1..=20000`). */
  heightDm: number;
  /** Base height above ground in decimeters (`0..=20000`). */
  minHeightDm: number;
  /** Bits 0-1: top provenance (0..2); bits 2-3: base provenance (0..2). */
  source: number;
}

export function validTil3BuildingHeight(h: Til3BuildingHeight): boolean {
  return (
    Number.isInteger(h.heightDm) &&
    Number.isInteger(h.minHeightDm) &&
    (h.heightDm === TIL3_HEIGHT_UNKNOWN_DM ||
      (h.heightDm >= 1 && h.heightDm <= TIL3_MAX_HEIGHT_DM)) &&
    h.minHeightDm >= 0 &&
    h.minHeightDm <= TIL3_MAX_HEIGHT_DM &&
    (h.heightDm === TIL3_HEIGHT_UNKNOWN_DM || h.minHeightDm < h.heightDm) &&
    Number.isInteger(h.source) &&
    h.source >= 0 &&
    h.source <= 10 &&
    (h.source & 3) <= 2 &&
    ((h.source >> 2) & 3) <= 2 &&
    ((h.source & 3) === 0) === (h.heightDm === TIL3_HEIGHT_UNKNOWN_DM)
  );
}

export function til3HeightToMeters(h: Til3BuildingHeight): BuildingHeight {
  return {
    height: h.heightDm === TIL3_HEIGHT_UNKNOWN_DM ? -1 : h.heightDm / 10,
    minHeight: h.minHeightDm / 10,
    source: h.source,
  };
}

export interface Til3FeatureInput {
  layerClass: number;
  subclass?: number;
  geometry: 1 | 2 | 3;
  attrFlags?: number;
  zLayer?: number;
  gradeRank?: number;
  name?: string;
  ref?: string;
  buildingHeight?: Til3BuildingHeight;
  elevationMeters?: number;
  /** Optional OSM id for canonical sorting `(layerClass, subclass, osmId)`. */
  osmId?: number | bigint;
  parts: ReadonlyArray<Uint16Array | ReadonlyArray<readonly [number, number]>>;
}

export interface DecodedTil3Feature {
  layerClass: number;
  layer: MapLayer;
  subclass: number;
  geometry: 1 | 2 | 3;
  attrFlags: number;
  zLayer: number;
  gradeRank: number;
  name?: string;
  ref?: string;
  buildingHeight?: Til3BuildingHeight;
  elevationMeters?: number;
  /** Decoded tile-space `[0..65535]` coordinate pairs `[x0, y0, x1, y1, ...]` per part. */
  parts: Uint16Array[];
}

export interface DecodedTil3Tile {
  flags: number;
  strings: string[];
  features: DecodedTil3Feature[];
}

function normalizePart(
  part: Uint16Array | ReadonlyArray<readonly [number, number]>,
): Uint16Array {
  if (part instanceof Uint16Array) {
    if (part.length < 2 || (part.length & 1) !== 0)
      throw new Error("Invalid TIL3 part coordinate array");
    return part;
  }
  if (part.length === 0) throw new Error("TIL3 part must have at least 1 point");
  const out = new Uint16Array(part.length * 2);
  for (let i = 0; i < part.length; i++) {
    const [x, y] = part[i]!;
    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      x < 0 ||
      x > TILE_EXTENT ||
      y < 0 ||
      y > TILE_EXTENT
    )
      throw new Error("TIL3 coordinate out of u16 bounds");
    out[i * 2] = x;
    out[i * 2 + 1] = y;
  }
  return out;
}

/**
 * Encode features to the canonical `TIL3` binary tile format (docs/FORMAT-V4.md §4.2–4.3).
 * Sorts features canonically by `(layerClass, subclass, osmId)` by default for cross-builder determinism.
 */
export function encodeTil3(
  features: readonly Til3FeatureInput[],
  options: { sort?: boolean } = {},
): Uint8Array<ArrayBuffer> {
  if (features.length > TIL3_MAX_FEATURES)
    throw new Error("TIL3 feature limit exceeded");

  const indexed = features.map((f, i) => ({ f, i }));
  if (options.sort !== false) {
    indexed.sort((a, b) => {
      if (a.f.layerClass !== b.f.layerClass)
        return a.f.layerClass - b.f.layerClass;
      const sa = a.f.subclass ?? 0;
      const sb = b.f.subclass ?? 0;
      if (sa !== sb) return sa - sb;
      const oa = BigInt(a.f.osmId ?? 0);
      const ob = BigInt(b.f.osmId ?? 0);
      if (oa !== ob) return oa < ob ? -1 : 1;
      return a.i - b.i;
    });
  }
  const ordered = indexed.map((x) => x.f);

  const uniqueStrings = new Set<string>();
  let hasPeaks = false;
  for (const f of ordered) {
    if (f.name && f.name.length > 0) uniqueStrings.add(f.name);
    if (f.ref && f.ref.length > 0) uniqueStrings.add(f.ref);
    if (f.layerClass === TIL3_LAYER_CLASS.PEAKS) hasPeaks = true;
  }
  const strings = [...uniqueStrings].sort(compareUtf8);
  if (strings.length > TIL3_MAX_STRINGS)
    throw new Error("TIL3 string table limit exceeded");
  const stringIndex = new Map<string, number>();
  strings.forEach((s, i) => stringIndex.set(s, i + 1));

  const hasStrings = strings.length > 0;
  const flags =
    (hasStrings ? TIL3_FLAG_HAS_STRINGS : 0) |
    (hasPeaks ? TIL3_FLAG_HAS_ELEVATION_I16 : 0);

  const out: number[] = [];
  const pushU16 = (v: number) => {
    out.push(v & 0xff, (v >>> 8) & 0xff);
  };
  const pushI16 = (v: number) => {
    const u = v & 0xffff;
    out.push(u & 0xff, (u >>> 8) & 0xff);
  };
  const pushU32 = (v: number) => {
    out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  };

  // Header
  out.push(0x54, 0x49, 0x4c, 0x33); // "TIL3"
  pushU16(flags);
  pushU32(ordered.length);

  if (hasStrings) {
    pushU32(strings.length);
    for (const s of strings) {
      const sb = textEncoder.encode(s);
      if (sb.byteLength > 0xffff)
        throw new Error("TIL3 string exceeds u16 length");
      pushU16(sb.byteLength);
      for (let i = 0; i < sb.byteLength; i++) out.push(sb[i]!);
    }
  }

  let totalPoints = 0;
  for (const f of ordered) {
    const lc = f.layerClass;
    const sc = f.subclass ?? 0;
    const geom = f.geometry;
    const attrFlags = f.attrFlags ?? 0;
    const zLayer = f.zLayer ?? 0;
    const gradeRank = f.gradeRank ?? 0;

    if (!Number.isInteger(lc) || lc < 0 || lc > 7)
      throw new Error(`Invalid TIL3 layerClass: ${lc}`);
    if (!Number.isInteger(sc) || sc < 0 || sc > 255)
      throw new Error(`Invalid TIL3 subclass: ${sc}`);
    if (geom !== 1 && geom !== 2 && geom !== 3)
      throw new Error(`Invalid TIL3 geometry: ${geom}`);
    if (
      !Number.isInteger(attrFlags) ||
      attrFlags < 0 ||
      (attrFlags & ~TIL3_ATTR.KNOWN_MASK) !== 0
    )
      throw new Error(`Invalid TIL3 attrFlags: ${attrFlags}`);
    if (!Number.isInteger(zLayer) || zLayer < -5 || zLayer > 5)
      throw new Error(`Invalid TIL3 zLayer: ${zLayer}`);
    if (!Number.isInteger(gradeRank) || gradeRank < 0 || gradeRank > 255)
      throw new Error(`Invalid TIL3 gradeRank: ${gradeRank}`);
    if (f.parts.length > 0xffff)
      throw new Error("TIL3 part count exceeds u16");

    out.push(lc, sc, geom);
    pushU16(attrFlags);
    out.push(zLayer & 0xff);
    out.push(gradeRank);
    pushU16(f.parts.length);

    if (hasStrings) {
      pushU32(f.name ? (stringIndex.get(f.name) ?? 0) : 0);
      pushU32(f.ref ? (stringIndex.get(f.ref) ?? 0) : 0);
    }

    if (lc === TIL3_LAYER_CLASS.BUILDINGS) {
      const h: Til3BuildingHeight = f.buildingHeight ?? {
        heightDm: TIL3_HEIGHT_UNKNOWN_DM,
        minHeightDm: 0,
        source: 0,
      };
      if (!validTil3BuildingHeight(h))
        throw new Error("Invalid TIL3 building height");
      pushI16(h.heightDm);
      pushI16(h.minHeightDm);
      out.push(h.source);
    }

    if (lc === TIL3_LAYER_CLASS.PEAKS && hasPeaks) {
      const ele = f.elevationMeters ?? TIL3_ELEVATION_UNKNOWN;
      if (!Number.isInteger(ele) || ele < -32768 || ele > 32767)
        throw new Error(`Invalid TIL3 elevation: ${ele}`);
      pushI16(ele);
    }

    for (const rawPart of f.parts) {
      const coords = normalizePart(rawPart);
      const ptCount = coords.length >>> 1;
      totalPoints += ptCount;
      if (totalPoints > TIL3_MAX_POINTS)
        throw new Error("TIL3 point limit exceeded");
      pushU32(ptCount);
      let prevX = coords[0]!;
      let prevY = coords[1]!;
      pushU16(prevX);
      pushU16(prevY);
      for (let i = 1; i < ptCount; i++) {
        const x = coords[i * 2]!;
        const y = coords[i * 2 + 1]!;
        writeVarUint32(out, zigzagEncode(x - prevX));
        writeVarUint32(out, zigzagEncode(y - prevY));
        prevX = x;
        prevY = y;
      }
    }
  }

  return new Uint8Array(out);
}

/** Decode and strictly validate a `TIL3` binary tile payload (docs/FORMAT-V4.md §4.2–4.3). */
export function decodeTil3(bytes: Uint8Array): DecodedTil3Tile {
  if (bytes.byteLength < 10) throw new Error("Truncated TIL3 header");
  if (textDecoder.decode(bytes.subarray(0, 4)) !== TIL3_MAGIC)
    throw new Error("Invalid TIL3 magic");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = dv.getUint16(4, true);
  if ((flags & ~TIL3_KNOWN_FLAGS) !== 0)
    throw new Error(`Unsupported TIL3 flags: ${flags}`);
  const hasStrings = (flags & TIL3_FLAG_HAS_STRINGS) !== 0;
  const hasElevation = (flags & TIL3_FLAG_HAS_ELEVATION_I16) !== 0;
  const featureCount = dv.getUint32(6, true);
  if (featureCount > TIL3_MAX_FEATURES)
    throw new Error("Tile feature limit exceeded");

  const cursor = { pos: 10 };
  const strings: string[] = [];
  if (hasStrings) {
    if (cursor.pos + 4 > bytes.byteLength)
      throw new Error("Truncated TIL3 string table");
    const stringCount = dv.getUint32(cursor.pos, true);
    cursor.pos += 4;
    if (stringCount > TIL3_MAX_STRINGS)
      throw new Error("TIL3 string table limit exceeded");
    for (let i = 0; i < stringCount; i++) {
      if (cursor.pos + 2 > bytes.byteLength)
        throw new Error("Truncated TIL3 string length");
      const len = dv.getUint16(cursor.pos, true);
      cursor.pos += 2;
      if (cursor.pos + len > bytes.byteLength)
        throw new Error("Truncated TIL3 string body");
      strings.push(textDecoder.decode(bytes.subarray(cursor.pos, cursor.pos + len)));
      cursor.pos += len;
    }
  }

  const features: DecodedTil3Feature[] = [];
  let totalPoints = 0;
  for (let i = 0; i < featureCount; i++) {
    if (cursor.pos + 9 > bytes.byteLength)
      throw new Error("Truncated TIL3 feature header");
    const layerClass = bytes[cursor.pos++]!;
    if (layerClass > 7) throw new Error(`Invalid TIL3 layerClass: ${layerClass}`);
    const subclass = bytes[cursor.pos++]!;
    const geometry = bytes[cursor.pos++]!;
    if (geometry < 1 || geometry > 3)
      throw new Error(`Invalid TIL3 geometry: ${geometry}`);
    const attrFlags = dv.getUint16(cursor.pos, true);
    cursor.pos += 2;
    if ((attrFlags & ~TIL3_ATTR.KNOWN_MASK) !== 0)
      throw new Error(`Unsupported TIL3 attrFlags: ${attrFlags}`);
    const zLayer = dv.getInt8(cursor.pos++);
    if (zLayer < -5 || zLayer > 5)
      throw new Error(`Invalid TIL3 zLayer: ${zLayer}`);
    const gradeRank = bytes[cursor.pos++]!;
    const partCount = dv.getUint16(cursor.pos, true);
    cursor.pos += 2;

    let name: string | undefined;
    let ref: string | undefined;
    if (hasStrings) {
      if (cursor.pos + 8 > bytes.byteLength)
        throw new Error("Truncated TIL3 feature string indices");
      const nameIdx = dv.getUint32(cursor.pos, true);
      const refIdx = dv.getUint32(cursor.pos + 4, true);
      cursor.pos += 8;
      if (nameIdx > strings.length || refIdx > strings.length)
        throw new Error("TIL3 string index out of bounds");
      if (nameIdx > 0) name = strings[nameIdx - 1];
      if (refIdx > 0) ref = strings[refIdx - 1];
    }

    let buildingHeight: Til3BuildingHeight | undefined;
    if (layerClass === TIL3_LAYER_CLASS.BUILDINGS) {
      if (cursor.pos + 5 > bytes.byteLength)
        throw new Error("Truncated TIL3 building height");
      buildingHeight = {
        heightDm: dv.getInt16(cursor.pos, true),
        minHeightDm: dv.getInt16(cursor.pos + 2, true),
        source: bytes[cursor.pos + 4]!,
      };
      cursor.pos += 5;
      if (!validTil3BuildingHeight(buildingHeight))
        throw new Error("Invalid TIL3 building height");
    }

    let elevationMeters: number | undefined;
    if (layerClass === TIL3_LAYER_CLASS.PEAKS && hasElevation) {
      if (cursor.pos + 2 > bytes.byteLength)
        throw new Error("Truncated TIL3 peak elevation");
      const ele = dv.getInt16(cursor.pos, true);
      cursor.pos += 2;
      if (ele !== TIL3_ELEVATION_UNKNOWN) elevationMeters = ele;
    }

    const parts: Uint16Array[] = [];
    for (let p = 0; p < partCount; p++) {
      if (cursor.pos + 4 > bytes.byteLength)
        throw new Error("Truncated TIL3 part header");
      const ptCount = dv.getUint32(cursor.pos, true);
      if (ptCount === 0) throw new Error("TIL3 part must not be empty");
      cursor.pos += 4;
      totalPoints += ptCount;
      if (totalPoints > TIL3_MAX_POINTS)
        throw new Error("Invalid tile point count");
      if (cursor.pos + 4 > bytes.byteLength)
        throw new Error("Truncated TIL3 part origin");
      let x = dv.getUint16(cursor.pos, true);
      let y = dv.getUint16(cursor.pos + 2, true);
      cursor.pos += 4;
      const coords = new Uint16Array(ptCount * 2);
      coords[0] = x;
      coords[1] = y;
      for (let j = 1; j < ptCount; j++) {
        x += zigzagDecode(readVarUint32(bytes, cursor));
        y += zigzagDecode(readVarUint32(bytes, cursor));
        if (x < 0 || x > TILE_EXTENT || y < 0 || y > TILE_EXTENT)
          throw new Error("TIL3 delta coordinate out of bounds");
        coords[j * 2] = x;
        coords[j * 2 + 1] = y;
      }
      parts.push(coords);
    }

    features.push({
      layerClass,
      layer: layerForTil3Class(layerClass),
      subclass,
      geometry: geometry as 1 | 2 | 3,
      attrFlags,
      zLayer,
      gradeRank,
      ...(name !== undefined ? { name } : {}),
      ...(ref !== undefined ? { ref } : {}),
      ...(buildingHeight ? { buildingHeight } : {}),
      ...(elevationMeters !== undefined ? { elevationMeters } : {}),
      parts,
    });
  }

  if (cursor.pos !== bytes.byteLength) throw new Error("Trailing tile bytes");
  return { flags, strings, features };
}

/** Transcode a `TIL3` binary tile into legacy `TIL2` format while preserving exact
 *  visual class mapping, geometry precision, and building heights for existing WebGL2 WASM meshers. */
export function transcodeTil3ToTil2(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const tile = decodeTil3(bytes);
  const kept: Array<{
    cls: number;
    geom: number;
    height?: BuildingHeight;
    parts: Uint16Array[];
  }> = [];
  let totalBytes = 8; // "TIL2" + u32 count
  for (const f of tile.features) {
    const cls = legacyClassForTil3(f.layerClass, f.subclass);
    if (cls < 0) continue; // layer_class 7 (boundary) is outside legacy 8-class TIL2
    const height =
      cls === 2
        ? til3HeightToMeters(
            f.buildingHeight ?? {
              heightDm: TIL3_HEIGHT_UNKNOWN_DM,
              minHeightDm: 0,
              source: 0,
            },
          )
        : undefined;
    totalBytes += 4 + (cls === 2 ? 9 : 0);
    for (const p of f.parts) {
      totalBytes += 4 + (p.length >>> 1) * 4;
    }
    kept.push({ cls, geom: f.geometry, height, parts: f.parts });
  }
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out.set([0x54, 0x49, 0x4c, 0x32], 0); // "TIL2"
  dv.setUint32(4, kept.length, true);
  let at = 8;
  for (const f of kept) {
    out[at++] = f.cls;
    out[at++] = f.geom;
    dv.setUint16(at, f.parts.length, true);
    at += 2;
    if (f.cls === 2 && f.height) {
      dv.setFloat32(at, f.height.height, true);
      dv.setFloat32(at + 4, f.height.minHeight, true);
      out[at + 8] = f.height.source;
      at += 9;
    }
    for (const p of f.parts) {
      const ptCount = p.length >>> 1;
      dv.setUint32(at, ptCount, true);
      at += 4;
      for (let i = 0; i < ptCount; i++) {
        dv.setUint16(at, p[i * 2]!, true);
        dv.setUint16(at + 2, p[i * 2 + 1]!, true);
        at += 4;
      }
    }
  }
  return out;
}

// ============================================================================
// TPK1 Spatial Tile-Pack Codec (docs/FORMAT-V4.md §4.4)
// ============================================================================

export interface Tpk1TileSlot {
  dx: number;
  dy: number;
  bytes: Uint8Array;
}

export interface DecodedTpk1 {
  packSize: 4 | 8;
  presenceMask: bigint;
  /** Map from row-major slot index (`dy * packSize + dx`) to uncompressed tile bytes. */
  tiles: Map<number, Uint8Array>;
}

/** Encode a `TPK1` `4×4` or `8×8` spatial tile pack (uncompressed; compress block with zstd L6). */
export function encodeTpk1(
  slots: readonly Tpk1TileSlot[],
  packSize: 4 | 8 = 4,
): Uint8Array<ArrayBuffer> {
  if (packSize !== 4 && packSize !== 8)
    throw new Error(`Invalid TPK1 packSize: ${packSize}`);
  if (slots.length === 0)
    throw new Error("TPK1 pack must contain at least one tile");

  const bySlot = new Map<number, Uint8Array>();
  let mask = 0n;
  for (const s of slots) {
    if (
      !Number.isInteger(s.dx) ||
      !Number.isInteger(s.dy) ||
      s.dx < 0 ||
      s.dx >= packSize ||
      s.dy < 0 ||
      s.dy >= packSize
    ) {
      throw new Error(`TPK1 slot out of bounds: (${s.dx}, ${s.dy})`);
    }
    const bit = s.dy * packSize + s.dx;
    if (bySlot.has(bit)) throw new Error(`Duplicate TPK1 slot: ${bit}`);
    if (s.bytes.byteLength > 0xffffffff)
      throw new Error("TPK1 tile payload exceeds u32");
    bySlot.set(bit, s.bytes);
    mask |= 1n << BigInt(bit);
  }

  const ordered = [...bySlot.entries()].sort((a, b) => a[0] - b[0]);
  const maskBytes = packSize === 4 ? 2 : 8;
  let totalSize = 4 + 1 + maskBytes + ordered.length * 4;
  for (const [, b] of ordered) totalSize += b.byteLength;

  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  out.set([0x54, 0x50, 0x4b, 0x31], 0); // "TPK1"
  out[4] = packSize;
  let at = 5;
  if (packSize === 4) {
    dv.setUint16(at, Number(mask), true);
    at += 2;
  } else {
    dv.setBigUint64(at, mask, true);
    at += 8;
  }
  for (const [, b] of ordered) {
    dv.setUint32(at, b.byteLength, true);
    at += 4;
  }
  for (const [, b] of ordered) {
    out.set(b, at);
    at += b.byteLength;
  }
  return out;
}

/** Decode and strictly validate a `TPK1` spatial tile pack. */
export function decodeTpk1(bytes: Uint8Array): DecodedTpk1 {
  if (bytes.byteLength < 7) throw new Error("Truncated TPK1 header");
  if (textDecoder.decode(bytes.subarray(0, 4)) !== TPK1_MAGIC)
    throw new Error("Invalid TPK1 magic");
  const packSize = bytes[4]!;
  if (packSize !== 4 && packSize !== 8)
    throw new Error(`Invalid TPK1 packSize: ${packSize}`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 5;
  let mask: bigint;
  if (packSize === 4) {
    if (bytes.byteLength < 7) throw new Error("Truncated TPK1 mask");
    mask = BigInt(dv.getUint16(at, true));
    at += 2;
  } else {
    if (bytes.byteLength < 13) throw new Error("Truncated TPK1 mask");
    mask = dv.getBigUint64(at, true);
    at += 8;
  }
  if (mask === 0n) throw new Error("TPK1 presence mask must not be zero");

  const slotCount = packSize * packSize;
  const presentSlots: number[] = [];
  for (let i = 0; i < slotCount; i++) {
    if ((mask & (1n << BigInt(i))) !== 0n) presentSlots.push(i);
  }
  if (at + presentSlots.length * 4 > bytes.byteLength)
    throw new Error("Truncated TPK1 lengths table");
  const lengths: number[] = [];
  for (let i = 0; i < presentSlots.length; i++) {
    lengths.push(dv.getUint32(at, true));
    at += 4;
  }
  const tiles = new Map<number, Uint8Array>();
  for (let i = 0; i < presentSlots.length; i++) {
    const len = lengths[i]!;
    if (at + len > bytes.byteLength)
      throw new Error("Truncated TPK1 tile payload");
    tiles.set(presentSlots[i]!, bytes.subarray(at, at + len));
    at += len;
  }
  if (at !== bytes.byteLength) throw new Error("Trailing TPK1 bytes");
  return { packSize, presenceMask: mask, tiles };
}

/** Fast extraction of one `(dx, dy)` slot from an uncompressed `TPK1` buffer. */
export function extractTpk1Tile(
  bytes: Uint8Array,
  dx: number,
  dy: number,
): Uint8Array | undefined {
  const pack = decodeTpk1(bytes);
  if (dx < 0 || dx >= pack.packSize || dy < 0 || dy >= pack.packSize)
    return undefined;
  return pack.tiles.get(dy * pack.packSize + dx);
}

/** Quick magic sniffer for tile payloads (`TIL1`, `TIL2`, `TIL3`, `TPK1`). */
export function tileMagic(
  bytes: Uint8Array,
): "TIL1" | "TIL2" | "TIL3" | "TPK1" | undefined {
  if (bytes.byteLength < 4) return undefined;
  const m = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  if (m === "TIL1" || m === "TIL2" || m === "TIL3" || m === "TPK1") return m;
  return undefined;
}

// ============================================================================
// Legacy TIL1 / TIL2 Record Iterator & Multi-Codec Tile Splitter
// ============================================================================

/** Validate TIL1/TIL2/TIL3/TPK1 codecs while exposing records for split/export/audit. */
export function* tileRecords(bytes: Uint8Array): Generator<{
  start: number;
  end: number;
  class: number;
  layer: MapLayer;
  kind: number;
  parts: number;
  pointCount: number;
  geometryOffset: number;
  height?: BuildingHeight;
  subclass?: number;
  attrFlags?: number;
  zLayer?: number;
  gradeRank?: number;
  name?: string;
  ref?: string;
  elevationMeters?: number;
}> {
  if (isZstdFrame(bytes)) {
    bytes = zstdDecompress(bytes, 64 * 1024 * 1024);
  }
  const m = tileMagic(bytes);
  if (m === "TPK1") {
    const pack = decodeTpk1(bytes);
    for (const tileBytes of pack.tiles.values()) {
      yield* tileRecords(tileBytes);
    }
    return;
  }
  if (m === "TIL3") {
    const tile = decodeTil3(bytes);
    for (const f of tile.features) {
      let pointCount = 0;
      for (const p of f.parts) pointCount += p.length >>> 1;
      const legacyCls = legacyClassForTil3(f.layerClass, f.subclass);
      yield {
        start: 0,
        end: bytes.byteLength,
        class: legacyCls >= 0 ? legacyCls : 0,
        layer: f.layer,
        kind: f.geometry,
        parts: f.parts.length,
        pointCount,
        geometryOffset: 0,
        height: f.buildingHeight
          ? til3HeightToMeters(f.buildingHeight)
          : undefined,
        subclass: f.subclass,
        attrFlags: f.attrFlags,
        zLayer: f.zLayer,
        gradeRank: f.gradeRank,
        name: f.name,
        ref: f.ref,
        elevationMeters: f.elevationMeters,
      };
    }
    return;
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    magic = new TextDecoder().decode(bytes.subarray(0, 4));
  if (bytes.length < 8 || !["TIL1", "TIL2"].includes(magic))
    throw new Error("Invalid tile magic");
  const count = v.getUint32(4, true);
  if (count > 500000) throw new Error("Tile feature limit exceeded");
  let cursor = 8,
    points = 0;
  for (let i = 0; i < count; i++) {
    const start = cursor;
    if (cursor + 4 > bytes.length) throw new Error("Truncated tile feature");
    const cls = v.getUint8(cursor),
      layer = layerForClass(cls),
      kind = v.getUint8(cursor + 1),
      parts = v.getUint16(cursor + 2, true);
    cursor += 4;
    if (kind < 1 || kind > 3) throw new Error("Invalid tile geometry");
    let height: BuildingHeight | undefined;
    if (magic === "TIL2" && cls === 2) {
      if (cursor + 9 > bytes.length)
        throw new Error("Truncated building height");
      height = {
        height: v.getFloat32(cursor, true),
        minHeight: v.getFloat32(cursor + 4, true),
        source: v.getUint8(cursor + 8),
      };
      cursor += 9;
      if (!validBuildingHeight(height))
        throw new Error("Invalid building height");
    }
    const geometryOffset = cursor;
    let pointCount = 0;
    for (let p = 0; p < parts; p++) {
      if (cursor + 4 > bytes.length) throw new Error("Truncated tile part");
      const n = v.getUint32(cursor, true);
      points += n;
      pointCount += n;
      cursor += 4 + n * 4;
      if (points > 3000000 || cursor > bytes.length)
        throw new Error("Invalid tile point count");
    }
    yield {
      start,
      end: cursor,
      class: cls,
      layer,
      kind,
      parts,
      pointCount,
      geometryOffset,
      height,
    };
  }
  if (cursor !== bytes.length) throw new Error("Trailing tile bytes");
}

/** Splitting never changes coordinate precision, height attributes, winding or holes.
 *  Supports TIL1, TIL2, and TIL3 payloads. */
export function splitTile(bytes: Uint8Array) {
  if (tileMagic(bytes) === "TIL3") {
    const tile = decodeTil3(bytes);
    const groups = new Map<MapLayer, DecodedTil3Feature[]>();
    for (const f of tile.features) {
      const list = groups.get(f.layer) ?? [];
      list.push(f);
      groups.set(f.layer, list);
    }
    return [...groups].map(([layer, features]) => ({
      layer,
      features: features.length,
      bytes: encodeTil3(features, { sort: false }),
    }));
  }
  const groups = new Map<MapLayer, Uint8Array[]>();
  for (const r of tileRecords(bytes)) {
    const records = groups.get(r.layer) ?? [];
    records.push(bytes.subarray(r.start, r.end));
    groups.set(r.layer, records);
  }
  return [...groups].map(([layer, records]) => {
    const output = new Uint8Array(
      8 + records.reduce((n, r) => n + r.length, 0),
    );
    output.set(bytes.subarray(0, 4));
    new DataView(output.buffer).setUint32(4, records.length, true);
    let offset = 8;
    for (const record of records) {
      output.set(record, offset);
      offset += record.length;
    }
    return { layer, features: records.length, bytes: output };
  });
}
