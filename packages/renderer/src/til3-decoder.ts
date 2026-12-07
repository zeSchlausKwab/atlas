/**
 * Display tile decoder and WebGL2 adapter supporting `TIL1`, `TIL2`, `TIL3`,
 * and `TPK1` (`4×4` / `8×8` tile-packs) while exposing all rich `TIL3` fields
 * (subclass, bridge/tunnel/oneway/surface/lit/toll flags, z-layer, grade rank,
 * decimeter heights, peak elevation, and inline name/ref labels).
 */

import type { MapLayer } from "../../format/src/index";
import type { BuildingHeight } from "../../format/src/heights";
import {
  TIL3_ATTR,
  TIL3_FLAG_HAS_STRINGS,
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  decodeTil3,
  decodeTpk1,
  legacyClassForTil3,
  til3HeightToMeters,
  tileMagic,
  tileRecords,
  transcodeTil3ToTil2,
  type DecodedTil3Feature,
} from "../../format/src/tiles";
import { TILE_EXTENT } from "../../format/src/index";
import { isZstdFrame, zstdDecompress } from "../../format/src/zstd";

export interface DecodedDisplayAttributes {
  bridge: boolean;
  tunnel: boolean;
  oneway: boolean;
  reversedOneway: boolean;
  unpaved: boolean;
  paved: boolean;
  lit: boolean;
  intermittent: boolean;
  toll: boolean;
  accessRestricted: boolean;
}

export interface DecodedDisplayFeature {
  /** Legacy 8-class visual index (`0..7`), or `-1` for TIL3 `boundary` (class 7). */
  visualClass: number;
  /** Native TIL3 layer class (`0..7`), or legacy class for TIL1/TIL2. */
  layerClass: number;
  layer: MapLayer;
  /** TIL3 subclass enum (`0` for TIL1/TIL2 or generic). */
  subclass: number;
  geometry: 1 | 2 | 3;
  attrFlags: number;
  attributes: DecodedDisplayAttributes;
  zLayer: number;
  gradeRank: number;
  name?: string;
  ref?: string;
  height?: BuildingHeight;
  elevationMeters?: number;
  /** Tile-space `[0..65535]` coordinate arrays `[x0, y0, x1, y1, ...]` per part. */
  parts: Uint16Array[];
}

export interface DecodedDisplayTile {
  codec: "TIL1" | "TIL2" | "TIL3";
  strings: string[];
  features: DecodedDisplayFeature[];
}

export interface UnpackedDisplayTile {
  key: string;
  layer: MapLayer;
  z: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
  bytes: Uint8Array;
}

export function decodeDisplayAttributes(
  attrFlags: number,
): DecodedDisplayAttributes {
  return {
    bridge: (attrFlags & TIL3_ATTR.IS_BRIDGE) !== 0,
    tunnel: (attrFlags & TIL3_ATTR.IS_TUNNEL) !== 0,
    oneway: (attrFlags & TIL3_ATTR.IS_ONEWAY) !== 0,
    reversedOneway: (attrFlags & TIL3_ATTR.IS_REVERSED_ONEWAY) !== 0,
    unpaved: (attrFlags & TIL3_ATTR.IS_UNPAVED) !== 0,
    paved: (attrFlags & TIL3_ATTR.IS_PAVED) !== 0,
    lit: (attrFlags & TIL3_ATTR.IS_LIT) !== 0,
    intermittent: (attrFlags & TIL3_ATTR.IS_INTERMITTENT) !== 0,
    toll: (attrFlags & TIL3_ATTR.IS_TOLL) !== 0,
    accessRestricted: (attrFlags & TIL3_ATTR.IS_ACCESS_RESTRICTED) !== 0,
  };
}

function fromTil3Feature(f: DecodedTil3Feature): DecodedDisplayFeature {
  return {
    visualClass: legacyClassForTil3(f.layerClass, f.subclass),
    layerClass: f.layerClass,
    layer: f.layer,
    subclass: f.subclass,
    geometry: f.geometry,
    attrFlags: f.attrFlags,
    attributes: decodeDisplayAttributes(f.attrFlags),
    zLayer: f.zLayer,
    gradeRank: f.gradeRank,
    ...(f.name !== undefined ? { name: f.name } : {}),
    ...(f.ref !== undefined ? { ref: f.ref } : {}),
    ...(f.buildingHeight ? { height: til3HeightToMeters(f.buildingHeight) } : {}),
    ...(f.elevationMeters !== undefined
      ? { elevationMeters: f.elevationMeters }
      : {}),
    parts: f.parts,
  };
}

/** Decode any display tile payload (`TIL1`, `TIL2`, or `TIL3`, optionally zstd-wrapped)
 *  into a unified feature list preserving legacy visual classes and exposing rich TIL3 fields. */
export function decodeDisplayTile(input: Uint8Array): DecodedDisplayTile {
  const bytes = isZstdFrame(input)
    ? zstdDecompress(input, 64 * 1024 * 1024)
    : input;
  const magic = tileMagic(bytes);
  if (magic === "TIL3") {
    const til3 = decodeTil3(bytes);
    return {
      codec: "TIL3",
      strings: til3.strings,
      features: til3.features.map(fromTil3Feature),
    };
  }
  if (magic !== "TIL1" && magic !== "TIL2") {
    throw new Error(`Unsupported display tile codec: ${magic ?? "<unknown>"}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const features: DecodedDisplayFeature[] = [];
  const emptyAttrs = decodeDisplayAttributes(0);
  for (const r of tileRecords(bytes)) {
    const parts: Uint16Array[] = [];
    let at = r.geometryOffset;
    for (let p = 0; p < r.parts; p++) {
      const n = dv.getUint32(at, true);
      at += 4;
      const coords = new Uint16Array(n * 2);
      for (let i = 0; i < n; i++) {
        coords[i * 2] = dv.getUint16(at, true);
        coords[i * 2 + 1] = dv.getUint16(at + 2, true);
        at += 4;
      }
      parts.push(coords);
    }
    features.push({
      visualClass: r.class,
      layerClass: r.class,
      layer: r.layer,
      subclass: 0,
      geometry: r.kind as 1 | 2 | 3,
      attrFlags: 0,
      attributes: emptyAttrs,
      zLayer: 0,
      gradeRank: 0,
      ...(r.height ? { height: r.height } : {}),
      parts,
    });
  }
  return { codec: magic, strings: [], features };
}

/** Unpack a `TPK1` (`4×4` or `8×8`) tile pack into individual `(z, x, y)` tile payloads. */
export function unpackDisplayTilePack(
  input: Uint8Array,
  layer: MapLayer,
  z: number,
  packX: number,
  packY: number,
): UnpackedDisplayTile[] {
  const bytes = isZstdFrame(input)
    ? zstdDecompress(input, 64 * 1024 * 1024)
    : input;
  const pack = decodeTpk1(bytes);
  const s = pack.packSize;
  const out: UnpackedDisplayTile[] = [];
  for (const [slot, tileBytes] of pack.tiles) {
    const dy = Math.floor(slot / s);
    const dx = slot - dy * s;
    const x = packX * s + dx;
    const y = packY * s + dy;
    out.push({
      key: `tile/${layer}/${z}/${x}/${y}`,
      layer,
      z,
      x,
      y,
      dx,
      dy,
      bytes: tileBytes,
    });
  }
  return out;
}

export interface InlineRoadShield {
  ref: string;
  subclass: number;
  /** Normalized Web Mercator world coordinates `[0..1, 0..1]`. */
  world: [number, number];
  minZoom: number;
  priority: number;
}

export interface InlinePeakLabel {
  name: string;
  elevationMeters?: number;
  /** Formatted label caption, e.g. `"Schneeberg 2076 m"` or `"Kahlenberg"`. */
  caption: string;
  subclass: number;
  gradeRank: number;
  /** Normalized Web Mercator world coordinates `[0..1, 0..1]`. */
  world: [number, number];
  minZoom: number;
}

export interface ExtractedTil3Labels {
  shields: InlineRoadShield[];
  peaks: InlinePeakLabel[];
}

function normalizeRoadShieldRef(raw: string): string | null {
  for (const part of raw.split(/[;,/]/)) {
    const cleaned = part.trim().replace(/\s+/g, " ");
    if (cleaned.length >= 1 && cleaned.length <= 10) return cleaned;
  }
  return null;
}

function polylineMidpointWorld(
  parts: readonly Uint16Array[],
  z: number,
  x: number,
  y: number,
): [number, number] | null {
  let bestPart: Uint16Array | null = null;
  let bestLen = -1;
  for (const part of parts) {
    if (part.length < 4) continue;
    let len = 0;
    for (let i = 2; i < part.length; i += 2) {
      len += Math.hypot(part[i]! - part[i - 2]!, part[i + 1]! - part[i - 1]!);
    }
    if (len > bestLen) {
      bestLen = len;
      bestPart = part;
    }
  }
  if (!bestPart) return null;
  const target = bestLen / 2;
  let acc = 0;
  let tx = bestPart[0]!;
  let ty = bestPart[1]!;
  for (let i = 2; i < bestPart.length; i += 2) {
    const ax = bestPart[i - 2]!,
      ay = bestPart[i - 1]!,
      bx = bestPart[i]!,
      by = bestPart[i + 1]!;
    const seg = Math.hypot(bx - ax, by - ay);
    if (acc + seg >= target && seg > 0) {
      const t = (target - acc) / seg;
      tx = ax + (bx - ax) * t;
      ty = ay + (by - ay) * t;
      break;
    }
    acc += seg;
    tx = bx;
    ty = by;
  }
  const n = 2 ** z;
  return [(x + tx / TILE_EXTENT) / n, (y + ty / TILE_EXTENT) / n];
}

/** Fast extraction of inline `TIL3` motorway/primary `ref` shields and peak/hut/viewpoint
 *  names + elevations. Performs an O(1) header flag check and skips tiles without strings. */
export function extractTil3InlineLabels(
  input: Uint8Array,
  z: number,
  x: number,
  y: number,
): ExtractedTil3Labels {
  const bytes = isZstdFrame(input)
    ? zstdDecompress(input, 64 * 1024 * 1024)
    : input;
  if (bytes.byteLength < 10 || tileMagic(bytes) !== "TIL3") {
    return { shields: [], peaks: [] };
  }
  const flags = bytes[4]! | (bytes[5]! << 8);
  if ((flags & TIL3_FLAG_HAS_STRINGS) === 0) {
    return { shields: [], peaks: [] };
  }
  const til3 = decodeTil3(bytes);
  const shields: InlineRoadShield[] = [];
  const peaks: InlinePeakLabel[] = [];
  const n = 2 ** z;

  for (const f of til3.features) {
    if (
      f.layerClass === TIL3_LAYER_CLASS.ROADS &&
      f.geometry === 2 &&
      f.ref
    ) {
      let minZoom = 0;
      let priority = 0;
      if (f.subclass === TIL3_SUBCLASS.roads.MOTORWAY) {
        minZoom = 7;
        priority = 1;
      } else if (f.subclass === TIL3_SUBCLASS.roads.TRUNK) {
        minZoom = 8;
        priority = 2;
      } else if (f.subclass === TIL3_SUBCLASS.roads.PRIMARY) {
        minZoom = 10;
        priority = 3;
      } else if (f.subclass === TIL3_SUBCLASS.roads.SECONDARY) {
        minZoom = 12;
        priority = 4;
      } else if (f.subclass === TIL3_SUBCLASS.roads.MOTORWAY_LINK) {
        minZoom = 13;
        priority = 5;
      } else {
        continue;
      }
      const ref = normalizeRoadShieldRef(f.ref);
      if (!ref) continue;
      const world = polylineMidpointWorld(f.parts, z, x, y);
      if (!world) continue;
      shields.push({ ref, subclass: f.subclass, world, minZoom, priority });
    } else if (
      f.layerClass === TIL3_LAYER_CLASS.PEAKS &&
      f.geometry === 1 &&
      f.name &&
      f.parts[0] &&
      f.parts[0].length >= 2
    ) {
      const tx = f.parts[0][0]!;
      const ty = f.parts[0][1]!;
      const world: [number, number] = [
        (x + tx / TILE_EXTENT) / n,
        (y + ty / TILE_EXTENT) / n,
      ];
      const ele = f.elevationMeters;
      const caption = ele !== undefined ? `${f.name} ${ele} m` : f.name;
      const minZoom =
        ele !== undefined && ele >= 2000
          ? 9
          : ele !== undefined && ele >= 1200
            ? 10.5
            : f.subclass === TIL3_SUBCLASS.peaks.ALPINE_HUT_POINT
              ? 12
              : f.gradeRank > 0 && f.gradeRank <= 2
                ? 10
                : 11.5;
      peaks.push({
        name: f.name,
        ...(ele !== undefined ? { elevationMeters: ele } : {}),
        caption,
        subclass: f.subclass,
        gradeRank: f.gradeRank,
        world,
        minZoom,
      });
    }
  }
  return { shields, peaks };
}

/** Decompress zstd framing (if present) and pass native `TIL1`/`TIL2`/`TIL3` bytes straight
 *  to the Rust/WASM `mesh_tile` entrypoint with zero lossy `TIL3 -> TIL2` transcoding. */
export function prepareNativeTileForWebGL2(input: Uint8Array): Uint8Array {
  return isZstdFrame(input)
    ? zstdDecompress(input, 64 * 1024 * 1024)
    : input;
}

/** Legacy adapter that transcodes `TIL3 -> TIL2` (retained for backward-compatible callers/tests). */
export function prepareTileForWebGL2(input: Uint8Array): Uint8Array {
  const bytes = prepareNativeTileForWebGL2(input);
  if (tileMagic(bytes) === "TIL3") {
    return transcodeTil3ToTil2(bytes);
  }
  return bytes;
}
