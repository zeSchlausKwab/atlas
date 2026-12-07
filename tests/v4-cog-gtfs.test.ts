import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { PNG } from "pngjs";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import {
  rasterDimensions,
  rasterMime,
  rasterTile,
  validateRasters,
  type RasterLayer,
} from "../packages/format/src/raster";
import {
  SENTINEL2_CLOUDLESS_DEFAULTS,
  encodeLosslessWebP,
  importCog,
  importCogBytes,
  parseGeoTiff,
} from "../packages/raster/src/cog-import";
import { importMbtiles, inspectMbtiles } from "../packages/raster/src/mbtiles";
import { packRaster } from "../packages/raster/src/pack";
import {
  TRANSIT_FAMILY_ID,
  decodeTransitIndex,
  decodeTransitRoutes,
  decodeTransitScheduleBucket,
  decodeTransitStopsCell,
  encodeTransitIndex,
  encodeTransitRoutes,
  encodeTransitScheduleBucket,
  encodeTransitStopsCell,
  importGtfs,
  importGtfsBytes,
  importGtfsZipBytes,
  planTransitRoute,
  transitIndexKey,
  transitRoutesKey,
  transitScheduleBucketKey,
  transitStopsCellKey,
  type TransitManifestMetadata,
  type TransitRideLeg,
  type WalkLeg,
} from "../packages/transit/src/index";

// ============================================================================
// Synthetic Binary Fixture Builders (AVIF, WebP VP8/VP8X, GeoTIFF/COG, ZIP)
// ============================================================================

const enc = new TextEncoder();

function makeIsoBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.byteLength, false);
  out.set(enc.encode(type), 4);
  out.set(payload, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function makeSyntheticAvif(
  width: number,
  height: number,
  options: {
    brand?: string;
    includeMdat?: boolean;
    useIdat?: boolean;
    extraThumbnailIspe?: [number, number];
  } = {},
): Uint8Array {
  const brand = options.brand ?? "avif";
  const ftypPayload = concatBytes([
    enc.encode(brand),
    new Uint8Array([0, 0, 0, 0]),
    enc.encode("mif1"),
    enc.encode("miaf"),
  ]);
  const ftyp = makeIsoBox("ftyp", ftypPayload);

  const makeIspe = (w: number, h: number) => {
    const p = new Uint8Array(12);
    const dv = new DataView(p.buffer);
    dv.setUint32(4, w, false);
    dv.setUint32(8, h, false);
    return makeIsoBox("ispe", p);
  };

  const ipcoChildren: Uint8Array[] = [];
  if (options.extraThumbnailIspe) {
    ipcoChildren.push(
      makeIspe(options.extraThumbnailIspe[0], options.extraThumbnailIspe[1]),
    );
  }
  const primaryPropIdx = ipcoChildren.length + 1;
  ipcoChildren.push(makeIspe(width, height));
  const ipco = makeIsoBox("ipco", concatBytes(ipcoChildren));

  // pitm: FullBox v0, primary_item_id = 1
  const pitmPayload = new Uint8Array(6);
  new DataView(pitmPayload.buffer).setUint16(4, 1, false);
  const pitm = makeIsoBox("pitm", pitmPayload);

  // ipma: FullBox v0 flags=0, 1 entry: item_id=1, assoc_count=1, propIndex=primaryPropIdx
  const ipmaPayload = new Uint8Array(12);
  const ipmaDv = new DataView(ipmaPayload.buffer);
  ipmaDv.setUint32(4, 1, false); // entry_count = 1
  ipmaDv.setUint16(8, 1, false); // item_id = 1
  ipmaPayload[10] = 1; // association_count = 1
  ipmaPayload[11] = 0x80 | primaryPropIdx; // essential + 7-bit prop idx
  const ipma = makeIsoBox("ipma", ipmaPayload);

  const iprp = makeIsoBox("iprp", concatBytes([ipco, ipma]));
  const metaChildren = [pitm, iprp];
  if (options.useIdat) {
    metaChildren.push(makeIsoBox("idat", new Uint8Array([0x12, 0x00, 0x0a, 0x0b])));
  }
  const meta = makeIsoBox(
    "meta",
    concatBytes([new Uint8Array(4), ...metaChildren]),
  );

  const boxes = [ftyp, meta];
  if (options.includeMdat !== false && !options.useIdat) {
    boxes.push(makeIsoBox("mdat", new Uint8Array([0x12, 0x00, 0x0a, 0x0b, 0x0c])));
  }
  return concatBytes(boxes);
}

function makeSyntheticVp8Webp(width: number, height: number): Uint8Array {
  // Minimal valid RIFF/WEBP + VP8 keyframe chunk header (10-byte VP8 frame header + 2 payload bytes)
  const vp8Payload = new Uint8Array(12);
  const dv = new DataView(vp8Payload.buffer);
  vp8Payload[0] = 0x10; // bit 0 = 0 (keyframe)
  vp8Payload[3] = 0x9d;
  vp8Payload[4] = 0x01;
  vp8Payload[5] = 0x2a;
  dv.setUint16(6, width & 0x3fff, true);
  dv.setUint16(8, height & 0x3fff, true);

  const riffSize = 4 + 8 + vp8Payload.byteLength;
  const out = new Uint8Array(8 + riffSize);
  const outDv = new DataView(out.buffer);
  out.set(enc.encode("RIFF"), 0);
  outDv.setUint32(4, riffSize, true);
  out.set(enc.encode("WEBP"), 8);
  out.set(enc.encode("VP8 "), 12);
  outDv.setUint32(16, vp8Payload.byteLength, true);
  out.set(vp8Payload, 20);
  return out;
}

function makeSyntheticVp8xWebp(
  width: number,
  height: number,
  includeImageChunk = true,
): Uint8Array {
  const vp8xPayload = new Uint8Array(10);
  vp8xPayload[0] = 0x10; // alpha flag bit 4
  const wm1 = width - 1;
  const hm1 = height - 1;
  vp8xPayload[4] = wm1 & 0xff;
  vp8xPayload[5] = (wm1 >>> 8) & 0xff;
  vp8xPayload[6] = (wm1 >>> 16) & 0xff;
  vp8xPayload[7] = hm1 & 0xff;
  vp8xPayload[8] = (hm1 >>> 8) & 0xff;
  vp8xPayload[9] = (hm1 >>> 16) & 0xff;

  const chunks: Uint8Array[] = [];
  const vp8xChunk = new Uint8Array(8 + vp8xPayload.byteLength);
  vp8xChunk.set(enc.encode("VP8X"), 0);
  new DataView(vp8xChunk.buffer).setUint32(4, vp8xPayload.byteLength, true);
  vp8xChunk.set(vp8xPayload, 8);
  chunks.push(vp8xChunk);

  if (includeImageChunk) {
    const sub = new Uint8Array(8 + 6);
    sub.set(enc.encode("VP8L"), 0);
    new DataView(sub.buffer).setUint32(4, 6, true);
    sub[8] = 0x2f;
    chunks.push(sub);
  }

  const body = concatBytes(chunks);
  const riffSize = 4 + body.byteLength;
  const out = new Uint8Array(8 + riffSize);
  out.set(enc.encode("RIFF"), 0);
  new DataView(out.buffer).setUint32(4, riffSize, true);
  out.set(enc.encode("WEBP"), 8);
  out.set(body, 12);
  return out;
}

interface SyntheticGeoTiffSpec {
  width: number;
  height: number;
  bands: 3 | 4;
  pixels: Uint8Array; // width * height * bands
  pixelScale: [number, number, number];
  tiepoint: [number, number, number, number, number, number];
  epsg: 4326 | 3857 | 32633;
  compression?: 1 | 8;
  predictor?: 1 | 2;
  tiled?: { tileWidth: number; tileHeight: number };
}

function encodeSyntheticGeoTiff(spec: SyntheticGeoTiffSpec): Uint8Array {
  const { width, height, bands, pixels, pixelScale, tiepoint, epsg } = spec;
  const compression = spec.compression ?? 1;
  const predictor = spec.predictor ?? 1;

  const applyPredictor2 = (raw: Uint8Array, rowW: number, rows: number) => {
    const out = raw.slice();
    for (let r = 0; r < rows; r++) {
      const rowOff = r * rowW * bands;
      for (let x = rowW * bands - 1; x >= bands; x--) {
        out[rowOff + x] = (out[rowOff + x]! - out[rowOff + x - bands]!) & 0xff;
      }
    }
    return out;
  };

  const chunks: Uint8Array[] = [];
  if (spec.tiled) {
    const { tileWidth, tileHeight } = spec.tiled;
    const tilesX = Math.ceil(width / tileWidth);
    const tilesY = Math.ceil(height / tileHeight);
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        const tileBuf = new Uint8Array(tileWidth * tileHeight * bands);
        const copyW = Math.min(tileWidth, width - tx * tileWidth);
        const copyH = Math.min(tileHeight, height - ty * tileHeight);
        for (let py = 0; py < copyH; py++) {
          const srcOff = ((ty * tileHeight + py) * width + tx * tileWidth) * bands;
          const dstOff = py * tileWidth * bands;
          tileBuf.set(pixels.subarray(srcOff, srcOff + copyW * bands), dstOff);
        }
        const pre =
          predictor === 2
            ? applyPredictor2(tileBuf, tileWidth, tileHeight)
            : tileBuf;
        chunks.push(compression === 8 ? new Uint8Array(deflateSync(pre)) : pre);
      }
    }
  } else {
    const rowsPerStrip = Math.max(1, Math.min(height, 16));
    for (let y = 0; y < height; y += rowsPerStrip) {
      const rows = Math.min(rowsPerStrip, height - y);
      const raw = pixels.subarray(y * width * bands, (y + rows) * width * bands);
      const pre = predictor === 2 ? applyPredictor2(raw, width, rows) : raw.slice();
      chunks.push(compression === 8 ? new Uint8Array(deflateSync(pre)) : pre);
    }
  }

  // GeoKeyDirectoryTag (34735): header + 2 keys (ModelType + EPSG code).
  const geoKeys =
    epsg === 4326
      ? [1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326]
      : [1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, epsg];

  interface TagEntry {
    tag: number;
    type: number; // 3=SHORT, 4=LONG, 12=DOUBLE
    values: number[];
  }
  const tags: TagEntry[] = [
    { tag: 256, type: 4, values: [width] },
    { tag: 257, type: 4, values: [height] },
    { tag: 258, type: 3, values: Array(bands).fill(8) },
    { tag: 259, type: 3, values: [compression] },
    { tag: 262, type: 3, values: [2] }, // RGB
    { tag: 277, type: 3, values: [bands] },
    { tag: 284, type: 3, values: [1] }, // Chunky
    { tag: 317, type: 3, values: [predictor] },
    { tag: 33550, type: 12, values: [...pixelScale] },
    { tag: 33922, type: 12, values: [...tiepoint] },
    { tag: 34735, type: 3, values: geoKeys },
  ];
  if (spec.tiled) {
    tags.push(
      { tag: 322, type: 4, values: [spec.tiled.tileWidth] },
      { tag: 323, type: 4, values: [spec.tiled.tileHeight] },
      { tag: 324, type: 4, values: new Array(chunks.length).fill(0) }, // offsets placeholder
      { tag: 325, type: 4, values: chunks.map((c) => c.byteLength) },
    );
  } else {
    tags.push(
      { tag: 273, type: 4, values: new Array(chunks.length).fill(0) }, // strip offsets placeholder
      { tag: 278, type: 4, values: [Math.max(1, Math.min(height, 16))] },
      { tag: 279, type: 4, values: chunks.map((c) => c.byteLength) },
    );
  }
  tags.sort((a, b) => a.tag - b.tag);

  const unitSize = (t: number) => (t === 3 ? 2 : t === 4 ? 4 : 8);
  const ifdOffset = 8;
  const ifdSize = 2 + tags.length * 12 + 4;
  let extraCursor = ifdOffset + ifdSize;

  // Measure extra tag data block size first so we know exact chunk offsets.
  const tagDataOffsets = new Map<number, number>();
  for (const t of tags) {
    const bytesLen = t.values.length * unitSize(t.type);
    if (bytesLen > 4) {
      tagDataOffsets.set(t.tag, extraCursor);
      extraCursor += bytesLen + (bytesLen & 1);
    }
  }

  const chunkOffsets: number[] = [];
  for (const c of chunks) {
    chunkOffsets.push(extraCursor);
    extraCursor += c.byteLength;
  }

  // Fill chunk offsets into tag 324 or 273.
  const offsetTag = tags.find((t) => t.tag === (spec.tiled ? 324 : 273))!;
  offsetTag.values = chunkOffsets;

  const out = new Uint8Array(extraCursor);
  const dv = new DataView(out.buffer);
  out[0] = 0x49;
  out[1] = 0x49; // II little-endian
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdOffset, true);

  let pos = ifdOffset;
  dv.setUint16(pos, tags.length, true);
  pos += 2;

  const writeValues = (at: number, type: number, values: number[]) => {
    let p = at;
    for (const v of values) {
      if (type === 3) {
        dv.setUint16(p, v, true);
        p += 2;
      } else if (type === 4) {
        dv.setUint32(p, v, true);
        p += 4;
      } else {
        dv.setFloat64(p, v, true);
        p += 8;
      }
    }
  };

  for (const t of tags) {
    dv.setUint16(pos, t.tag, true);
    dv.setUint16(pos + 2, t.type, true);
    dv.setUint32(pos + 4, t.values.length, true);
    const bytesLen = t.values.length * unitSize(t.type);
    if (bytesLen <= 4) {
      writeValues(pos + 8, t.type, t.values);
    } else {
      const off = tagDataOffsets.get(t.tag)!;
      dv.setUint32(pos + 8, off, true);
      writeValues(off, t.type, t.values);
    }
    pos += 12;
  }
  dv.setUint32(pos, 0, true); // next IFD = 0

  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, chunkOffsets[i]!);
  }
  return out;
}

function makeZip(
  files: Record<string, string | Uint8Array>,
  options: { prefix?: string; deflate?: boolean } = {},
): Uint8Array {
  const prefix = options.prefix ?? "";
  const useDeflate = options.deflate !== false;
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  for (const [name, content] of entries) {
    const raw = typeof content === "string" ? enc.encode(content) : content;
    const comp = useDeflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const method = useDeflate ? 8 : 0;
    const nameBytes = enc.encode(prefix + name);

    const local = new Uint8Array(30 + nameBytes.byteLength + comp.byteLength);
    const ldv = new DataView(local.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(8, method, true);
    ldv.setUint32(18, comp.byteLength, true);
    ldv.setUint32(22, raw.byteLength, true);
    ldv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(comp, 30 + nameBytes.byteLength);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(20, comp.byteLength, true);
    cdv.setUint32(24, raw.byteLength, true);
    cdv.setUint16(28, nameBytes.byteLength, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.byteLength;
  }

  const cdBytes = concatBytes(cdParts);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdBytes.byteLength, true);
  edv.setUint32(16, offset, true);

  return concatBytes([...localParts, cdBytes, eocd]);
}

function makeSyntheticGtfsFeed(): Record<string, string> {
  // Multi-line Vienna-inspired transit graph:
  // - U1 (Subway): S1 (Stephansplatz) -> S2 (Karlsplatz) -> S3 (Taubstummengasse) -> S4 (Hauptbahnhof)
  // - 13A (Slow direct bus): S1 (Stephansplatz) -> S5 (Neubaugasse) -> S6 (Westbahnhof)
  // - U3 (Fast subway, 120m walk from S2 to S2B!): S2B (Karlsplatz Ost) -> S7 (Volkstheater) -> S6 (Westbahnhof)
  // - S45 (Suburban rail): S6 (Westbahnhof) -> S8 (Ottakring) -> S9 (Heiligenstadt)
  return {
    "agency.txt": [
      "agency_id,agency_name,agency_url,agency_timezone",
      "WL,Wiener Linien,https://www.wienerlinien.at,Europe/Vienna",
      "OEBB,ÖBB Nahverkehr,https://www.oebb.at,Europe/Vienna",
    ].join("\n"),
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon,parent_station,wheelchair_boarding,location_type",
      "S1,Stephansplatz,48.208200,16.373800,,1,0",
      "S2,Karlsplatz U1,48.200400,16.369000,ST_KP,1,0",
      "S2B,Karlsplatz Ost U3,48.200400,16.370600,ST_KP,1,0",
      "S3,Taubstummengasse,48.193900,16.370300,,1,0",
      "S4,Hauptbahnhof,48.185100,16.376500,,1,0",
      "S5,Neubaugasse,48.198600,16.351000,,2,0",
      "S6,Westbahnhof,48.196500,16.337800,,1,0",
      "S7,Volkstheater,48.205200,16.358000,,1,0",
      "S8,Ottakring,48.211600,16.311200,,1,0",
      "S9,Heiligenstadt,48.248500,16.365600,,1,0",
    ].join("\n"),
    "routes.txt": [
      "route_id,agency_id,route_short_name,route_long_name,route_type,route_color,route_text_color",
      "R_U1,WL,U1,Oberlaa - Leopoldau,1,E30613,FFFFFF",
      "R_13A,WL,13A,Skodagasse - Hauptbahnhof,3,005DA8,FFFFFF",
      "R_U3,WL,U3,Ottakring - Simmering,1,F39200,FFFFFF",
      "R_S45,OEBB,S45,Hütteldorf - Handelskai,2,7AB51D,FFFFFF",
    ].join("\n"),
    "calendar.txt": [
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "WKDAY,1,1,1,1,1,0,0,20260501,20260630",
    ].join("\n"),
    "calendar_dates.txt": [
      "service_id,date,exception_type",
      // Exclude WKDAY on Thu 2026-05-14 (Ascension Day holiday)
      "WKDAY,20260514,2",
      // Add WKDAY on Sat 2026-05-16 (special Saturday service)
      "WKDAY,20260516,1",
      // Add HOLIDAY-only service on 2026-05-14
      "HOLIDAY,20260514,1",
    ].join("\n"),
    "trips.txt": [
      "route_id,service_id,trip_id,trip_headsign,direction_id,wheelchair_accessible,bikes_allowed",
      "R_U1,WKDAY,T_U1_0805,Oberlaa,0,1,1",
      "R_U1,WKDAY,T_U1_0820,Oberlaa,0,1,1",
      "R_13A,WKDAY,T_13A_0806,Westbahnhof Direct,0,1,0",
      "R_13A,HOLIDAY,T_13A_HOL_0810,Westbahnhof Holiday,0,1,0",
      "R_U3,WKDAY,T_U3_0814,Westbahnhof Express,0,1,1",
      "R_U3,WKDAY,T_U3_0830,Westbahnhof Express,0,1,1",
      "R_S45,WKDAY,T_S45_0824,Heiligenstadt,0,1,1",
      "R_S45,WKDAY,T_S45_0855,Heiligenstadt,0,1,1",
    ].join("\n"),
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      // U1 08:05: S1(08:05) -> S2(08:09) -> S3(08:12) -> S4(08:16)
      "T_U1_0805,08:05:00,08:05:00,S1,1",
      "T_U1_0805,08:09:00,08:09:30,S2,2",
      "T_U1_0805,08:12:00,08:12:30,S3,3",
      "T_U1_0805,08:16:00,08:16:00,S4,4",
      // U1 08:20
      "T_U1_0820,08:20:00,08:20:00,S1,1",
      "T_U1_0820,08:24:00,08:24:30,S2,2",
      "T_U1_0820,08:27:00,08:27:30,S3,3",
      "T_U1_0820,08:31:00,08:31:00,S4,4",
      // 13A slow direct bus: S1(08:06) -> S5(08:25) -> S6(08:42)
      "T_13A_0806,08:06:00,08:06:00,S1,1",
      "T_13A_0806,08:25:00,08:25:30,S5,2",
      "T_13A_0806,08:42:00,08:42:00,S6,3",
      // 13A Holiday service: S1(08:10) -> S5(08:28) -> S6(08:46)
      "T_13A_HOL_0810,08:10:00,08:10:00,S1,1",
      "T_13A_HOL_0810,08:28:00,08:28:30,S5,2",
      "T_13A_HOL_0810,08:46:00,08:46:00,S6,3",
      // U3 fast metro from S2B (120m footpath from S2!): S2B(08:14) -> S7(08:17) -> S6(08:21)
      "T_U3_0814,08:14:00,08:14:00,S2B,1",
      "T_U3_0814,08:17:00,08:17:30,S7,2",
      "T_U3_0814,08:21:00,08:21:00,S6,3",
      // U3 08:30
      "T_U3_0830,08:30:00,08:30:00,S2B,1",
      "T_U3_0830,08:33:00,08:33:30,S7,2",
      "T_U3_0830,08:37:00,08:37:00,S6,3",
      // S45 suburban rail: S6(08:24) -> S8(08:30) -> S9(08:40)
      "T_S45_0824,08:24:00,08:24:00,S6,1",
      "T_S45_0824,08:30:00,08:30:30,S8,2",
      "T_S45_0824,08:40:00,08:40:00,S9,3",
      // S45 later train reachable via direct 13A! S6(08:55) -> S8(09:01) -> S9(09:11)
      "T_S45_0855,08:55:00,08:55:00,S6,1",
      "T_S45_0855,09:01:00,09:01:30,S8,2",
      "T_S45_0855,09:11:00,09:11:00,S9,3",
    ].join("\n"),
    "transfers.txt": [
      "from_stop_id,to_stop_id,transfer_type,min_transfer_time",
      "S2,S2B,2,120",
      "S2B,S2,2,120",
    ].join("\n"),
  };
}

// ============================================================================
// 1. WebP & AVIF Magic, Dimensions, MIME, and Schema Validation
// ============================================================================

describe("WebP & AVIF raster validation and packaging", () => {
  test("rasterMime and validateRasters accept png, jpeg, webp, avif and reject invalid encodings", () => {
    expect(rasterMime("png")).toBe("image/png");
    expect(rasterMime("jpeg")).toBe("image/jpeg");
    expect(rasterMime("webp")).toBe("image/webp");
    expect(rasterMime("avif")).toBe("image/avif");

    const webpLayer: RasterLayer = {
      id: "sentinel2",
      name: "Sentinel-2 Cloudless",
      version: 1,
      kind: "imagery",
      crs: "EPSG:3857",
      matrix: "xyz",
      encoding: "webp",
      tileSize: 256,
      minZoom: 0,
      maxZoom: 13,
      bounds: [15.5, 47.5, 17.0, 48.8],
      source: {
        url: "cog:s2.tif",
        attribution: SENTINEL2_CLOUDLESS_DEFAULTS.attribution,
        license: SENTINEL2_CLOUDLESS_DEFAULTS.license,
        sha256: "a".repeat(64),
      },
      cog: {
        filename: "s2.tif",
        crs: "EPSG:3857",
        width: 1024,
        height: 1024,
        bands: 3,
        resampling: "area-overviews-and-bilinear",
        pixelScale: [10, 10],
        tiepoint: [0, 0, 0, 1700000, 6100000, 0],
      },
    };
    const avifLayer: RasterLayer = {
      ...webpLayer,
      id: "ortho_avif",
      encoding: "avif",
      tileSize: 512,
      cog: undefined,
    };

    expect(() => validateRasters([webpLayer, avifLayer])).not.toThrow();
    expect(() =>
      validateRasters([{ ...webpLayer, encoding: "bmp" as "webp" }]),
    ).toThrow("Invalid raster layer descriptor");
    expect(() =>
      validateRasters([
        {
          ...webpLayer,
          cog: { ...webpLayer.cog!, bands: 9 },
        },
      ]),
    ).toThrow("Invalid GeoTIFF/COG provenance");
  });

  test("WebP magic & dimension validation handles VP8L, VP8, and VP8X and rejects corrupt payloads", () => {
    const rgba256 = new Uint8Array(256 * 256 * 4);
    for (let i = 0; i < rgba256.length; i += 4) {
      rgba256[i] = (i >>> 2) & 255;
      rgba256[i + 1] = (i >>> 10) & 255;
      rgba256[i + 2] = 180;
      rgba256[i + 3] = 255;
    }
    const vp8l = encodeLosslessWebP(rgba256, 256, 256);
    expect(rasterDimensions(vp8l, "webp")).toEqual([256, 256]);
    expect(() =>
      rasterTile(vp8l, { encoding: "webp", tileSize: 256 }),
    ).not.toThrow();
    expect(() =>
      rasterTile(vp8l, { encoding: "webp", tileSize: 512 }),
    ).toThrow("dimensions");

    const vp8 = makeSyntheticVp8Webp(512, 512);
    expect(rasterDimensions(vp8, "webp")).toEqual([512, 512]);
    expect(() =>
      rasterTile(vp8, { encoding: "webp", tileSize: 512 }),
    ).not.toThrow();

    const vp8x = makeSyntheticVp8xWebp(256, 256, true);
    expect(rasterDimensions(vp8x, "webp")).toEqual([256, 256]);

    // Corrupt / truncated / wrong magic cases must all throw:
    expect(() => rasterDimensions(vp8l.slice(0, 12), "webp")).toThrow();
    expect(() => rasterDimensions(vp8l.slice(0, -10), "webp")).toThrow();
    const badStart = vp8.slice();
    badStart[23] = 0x00;
    expect(() => rasterDimensions(badStart, "webp")).toThrow("start code");
    const nonKeyframe = vp8.slice();
    nonKeyframe[20] |= 1;
    expect(() => rasterDimensions(nonKeyframe, "webp")).toThrow("non-keyframe");
    const badVp8lSig = vp8l.slice();
    badVp8lSig[20] = 0x00;
    expect(() => rasterDimensions(badVp8lSig, "webp")).toThrow("VP8L");
    expect(() =>
      rasterDimensions(makeSyntheticVp8xWebp(256, 256, false), "webp"),
    ).toThrow("missing image bitstream");
    // Cross-format rejection: PNG bytes rejected as WebP
    const png = PNG.sync.write(new PNG({ width: 256, height: 256 }));
    expect(() => rasterDimensions(new Uint8Array(png), "webp")).toThrow();
  });

  test("AVIF ISO-BMFF ftyp/ispe/mdat validation accepts avif/avis and rejects bad brands or missing media", () => {
    const avif256 = makeSyntheticAvif(256, 256, {
      brand: "avif",
      extraThumbnailIspe: [64, 64],
    });
    expect(rasterDimensions(avif256, "avif")).toEqual([256, 256]);
    expect(() =>
      rasterTile(avif256, { encoding: "avif", tileSize: 256 }),
    ).not.toThrow();
    expect(() =>
      rasterTile(avif256, { encoding: "avif", tileSize: 512 }),
    ).toThrow("dimensions");

    const avis512 = makeSyntheticAvif(512, 512, { brand: "avis", useIdat: true });
    expect(rasterDimensions(avis512, "avif")).toEqual([512, 512]);

    // Reject wrong ISO-BMFF brand (mp42/heic), missing mdat/idat, truncated, and non-AVIF bytes:
    expect(() =>
      rasterDimensions(makeSyntheticAvif(256, 256, { brand: "mp42" }), "avif"),
    ).toThrow("AVIF brand");
    expect(() =>
      rasterDimensions(makeSyntheticAvif(256, 256, { brand: "heic" }), "avif"),
    ).toThrow("AVIF brand");
    expect(() =>
      rasterDimensions(
        makeSyntheticAvif(256, 256, { includeMdat: false }),
        "avif",
      ),
    ).toThrow();
    expect(() => rasterDimensions(avif256.slice(0, 12), "avif")).toThrow();
    expect(() =>
      rasterDimensions(makeSyntheticVp8Webp(256, 256), "avif"),
    ).toThrow();
  });

  test("packRaster and importMbtiles accept WebP and AVIF tile sets into .atlas v4", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-webp-avif-"));
    try {
      const rgba = new Uint8Array(256 * 256 * 4);
      rgba.fill(200);
      const webpTile = encodeLosslessWebP(rgba, 256, 256);
      const avifTile = makeSyntheticAvif(256, 256);

      // 1. XYZ WebP packRaster
      await mkdir(join(dir, "xyz-webp/1/1"), { recursive: true });
      await Bun.write(join(dir, "xyz-webp/1/1/0.webp"), webpTile);
      const webpLayer: RasterLayer = {
        id: "sat_webp",
        name: "Sat WebP",
        version: 1,
        kind: "imagery",
        crs: "EPSG:3857",
        matrix: "xyz",
        encoding: "webp",
        tileSize: 256,
        minZoom: 1,
        maxZoom: 1,
        bounds: [0, 0, 180, 85],
        source: {
          url: "fixture:webp",
          attribution: "Test",
          license: "CC0",
        },
      };
      const packedWebp = await packRaster(
        join(dir, "xyz-webp"),
        webpLayer,
        join(dir, "sat-webp.atlas"),
      );
      expect(packedWebp.tiles).toBe(1);
      const wr = await new AtlasReader(
        new FileSource(Bun.file(join(dir, "sat-webp.atlas"))),
      ).open();
      expect(wr.index.header.version).toBe(4);
      expect(await wr.block("raster/sat_webp/1/1/0")).toEqual(webpTile);
      const fam = await wr.readFamilyRoot("raster:sat_webp");
      expect(fam.totalBlocks).toBe(1);
      wr.dispose();

      // 2. MBTiles AVIF import
      const mbPath = join(dir, "ortho.mbtiles");
      const db = new Database(mbPath);
      db.run("CREATE TABLE metadata(name TEXT,value TEXT)");
      db.run(
        "CREATE TABLE tiles(zoom_level INTEGER,tile_column INTEGER,tile_row INTEGER,tile_data BLOB)",
      );
      for (const [k, v] of Object.entries({
        name: "AVIF Ortho",
        format: "avif",
        bounds: "0,0,90,60",
        attribution: "Test Ortho",
        license: "CC-BY-4.0",
      })) {
        db.query("INSERT INTO metadata VALUES (?,?)").run(k, v);
      }
      db.query("INSERT INTO tiles VALUES (1,1,1,?)").run(avifTile);
      db.close();

      const plan = await inspectMbtiles(mbPath, { id: "ortho" });
      expect(plan.layer.encoding).toBe("avif");
      await importMbtiles(mbPath, join(dir, "ortho.atlas"), { id: "ortho" });
      const ar = await new AtlasReader(
        new FileSource(Bun.file(join(dir, "ortho.atlas"))),
      ).open();
      expect(ar.index.manifest.rasters?.[0]?.encoding).toBe("avif");
      // TMS row 1 at z=1 flips to XYZ row 0.
      expect(await ar.block("raster/ortho/1/1/0")).toEqual(avifTile);
      ar.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 2. Synthetic RGB/RGBA GeoTIFF / COG -> .atlas v4 Pyramid & Determinism
// ============================================================================

describe("GeoTIFF / COG satellite raster pipeline", () => {
  function makeQuadrantPixels(w: number, h: number, bands: 3 | 4): Uint8Array {
    // NW = red (220,30,30), NE = green (30,200,40), SW = blue (30,60,220), SE = yellow (230,210,30)
    const buf = new Uint8Array(w * h * bands);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const north = y < h / 2;
        const west = x < w / 2;
        const off = (y * w + x) * bands;
        if (north && west) {
          buf[off] = 220;
          buf[off + 1] = 30;
          buf[off + 2] = 30;
        } else if (north && !west) {
          buf[off] = 30;
          buf[off + 1] = 200;
          buf[off + 2] = 40;
        } else if (!north && west) {
          buf[off] = 30;
          buf[off + 1] = 60;
          buf[off + 2] = 220;
        } else {
          buf[off] = 230;
          buf[off + 1] = 210;
          buf[off + 2] = 30;
        }
        if (bands === 4) buf[off + 3] = 255;
      }
    }
    return buf;
  }

  test("parseGeoTiff decodes uncompressed strips (EPSG:4326) and deflate+predictor COG tiles (EPSG:3857)", () => {
    const w = 64;
    const h = 64;
    const rgb = makeQuadrantPixels(w, h, 3);
    const stripTiff = encodeSyntheticGeoTiff({
      width: w,
      height: h,
      bands: 3,
      pixels: rgb,
      pixelScale: [0.01, 0.01, 0],
      tiepoint: [0, 0, 0, 16.0, 48.64, 0],
      epsg: 4326,
      compression: 1,
    });
    const parsedStrip = parseGeoTiff(stripTiff);
    expect(parsedStrip.width).toBe(64);
    expect(parsedStrip.height).toBe(64);
    expect(parsedStrip.crs).toBe("EPSG:4326");
    expect(parsedStrip.tiled).toBe(false);
    expect(parsedStrip.bounds[0]).toBeCloseTo(16.0, 5);
    expect(parsedStrip.bounds[2]).toBeCloseTo(16.64, 5);
    expect(parsedStrip.bounds[1]).toBeCloseTo(48.0, 5);
    expect(parsedStrip.bounds[3]).toBeCloseTo(48.64, 5);
    // NW pixel (0,0) = red, SE pixel (63,63) = yellow
    expect([...parsedStrip.rgba.subarray(0, 4)]).toEqual([220, 30, 30, 255]);
    const seOff = (63 * 64 + 63) * 4;
    expect([...parsedStrip.rgba.subarray(seOff, seOff + 4)]).toEqual([
      230, 210, 30, 255,
    ]);

    // Deflate + Horizontal Predictor=2 + Tiled COG in EPSG:3857
    const rgba = makeQuadrantPixels(w, h, 4);
    const cogTiff = encodeSyntheticGeoTiff({
      width: w,
      height: h,
      bands: 4,
      pixels: rgba,
      pixelScale: [1000, 1000, 0],
      tiepoint: [0, 0, 0, 1780000, 6164000, 0],
      epsg: 3857,
      compression: 8,
      predictor: 2,
      tiled: { tileWidth: 32, tileHeight: 32 },
    });
    const parsedCog = parseGeoTiff(cogTiff);
    expect(parsedCog.crs).toBe("EPSG:3857");
    expect(parsedCog.tiled).toBe(true);
    expect(parsedCog.compression).toBe(8);
    expect(parsedCog.rgba).toEqual(rgba);

    // Sentinel-2 style UTM Zone 33N (EPSG:32633) COG over Vienna (~600000E, ~5340000N)
    const utmTiff = encodeSyntheticGeoTiff({
      width: 32,
      height: 32,
      bands: 3,
      pixels: makeQuadrantPixels(32, 32, 3),
      pixelScale: [100, 100, 0],
      tiepoint: [0, 0, 0, 600000, 5343200, 0],
      epsg: 32633,
      compression: 8,
      tiled: { tileWidth: 16, tileHeight: 16 },
    });
    const parsedUtm = parseGeoTiff(utmTiff);
    expect(parsedUtm.crs).toBe("EPSG:32633");
    expect(parsedUtm.bounds[0]).toBeGreaterThan(16.2);
    expect(parsedUtm.bounds[2]).toBeLessThan(16.6);
    expect(parsedUtm.bounds[1]).toBeGreaterThan(48.1);
    expect(parsedUtm.bounds[3]).toBeLessThan(48.3);
  });

  test("GeoTIFF/COG -> .atlas v4 WebP & PNG pyramid round-trip, Merkle verification, and byte-identical determinism", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-cog-"));
    try {
      const w = 128;
      const h = 128;
      const rgb = makeQuadrantPixels(w, h, 3);
      // Cover a clean Mercator patch around Vienna (~16..16.64E, ~48..48.64N)
      const cogBytes = encodeSyntheticGeoTiff({
        width: w,
        height: h,
        bands: 3,
        pixels: rgb,
        pixelScale: [0.005, 0.005, 0],
        tiepoint: [0, 0, 0, 16.0, 48.64, 0],
        epsg: 4326,
        compression: 8,
        predictor: 2,
        tiled: { tileWidth: 64, tileHeight: 64 },
      });

      const subA = join(dir, "build-a");
      const subB = join(dir, "build-b");
      await mkdir(subA, { recursive: true });
      await mkdir(subB, { recursive: true });
      const inA = join(subA, "vienna-s2.tif");
      const inB = join(subB, "vienna-s2.tif");
      await Bun.write(inA, cogBytes);
      await Bun.write(inB, cogBytes);

      const opts = {
        id: "sentinel2",
        name: "Vienna Sentinel-2",
        encoding: "webp" as const,
        tileSize: 256 as const,
        minZoom: 0,
        maxZoom: 8,
        attribution: SENTINEL2_CLOUDLESS_DEFAULTS.attribution,
        license: SENTINEL2_CLOUDLESS_DEFAULTS.license,
      };

      const outA = join(subA, "s2.atlas");
      const outB = join(subB, "s2.atlas");
      const resA = await importCog(inA, outA, opts);
      const resB = await importCog(inB, outB, opts);

      expect(resA.tiles).toBeGreaterThanOrEqual(9); // z0..z8 each has >= 1 tile
      expect(resA.layer.encoding).toBe("webp");
      expect(resA.layer.source.attribution).toBe(
        SENTINEL2_CLOUDLESS_DEFAULTS.attribution,
      );
      expect(resA.layer.source.license).toBe("CC-BY-4.0");
      expect(resA.layer.cog?.crs).toBe("EPSG:4326");

      // Determinism proof across independent builds in separate directories:
      const bytesA = new Uint8Array(await Bun.file(outA).arrayBuffer());
      const bytesB = new Uint8Array(await Bun.file(outB).arrayBuffer());
      expect(bytesA).toEqual(bytesB);

      const readerA = await new AtlasReader(
        new FileSource(Bun.file(outA)),
      ).open();
      const readerB = await new AtlasReader(
        new FileSource(Bun.file(outB)),
      ).open();
      try {
        expect(readerA.index.header.version).toBe(4);
        const famA = readerA.family("raster:sentinel2");
        const famB = readerB.family("raster:sentinel2");
        expect(famA).toBeDefined();
        expect(famA!.merkleRoot).toBe(famB!.merkleRoot);
        expect(famA!.directoryRootHash).toBe(famB!.directoryRootHash);
        expect(famA!.blockCount).toBe(resA.tiles);
        expect(readerA.index.manifest.snapshot).toBe(
          readerB.index.manifest.snapshot,
        );

        // Cryptographically verify FAM1 root and every PAG1 page!
        const fam1 = await readerA.readFamilyRoot("raster:sentinel2");
        expect(fam1.merkleRoot).toBe(famA!.merkleRoot);
        expect(fam1.pages.length).toBeGreaterThan(0);
        for (let i = 0; i < fam1.pages.length; i++) {
          const pag1 = await readerA.readFamilyPage("raster:sentinel2", i, fam1);
          expect(pag1.entries.length).toBeGreaterThan(0);
        }

        // Verify stored z0 tile is valid 256x256 WebP
        const z0Tile = await readerA.block("raster/sentinel2/0/0/0");
        expect(rasterDimensions(z0Tile, "webp")).toEqual([256, 256]);
      } finally {
        readerA.dispose();
        readerB.dispose();
      }

      // Also verify PNG encoding & pixel quadrant accuracy via importCogBytes!
      const pngPkg = await importCogBytes(cogBytes, {
        ...opts,
        id: "sentinel2_png",
        encoding: "png",
        minZoom: 8,
        maxZoom: 8,
        sourceFilename: "vienna-s2.tif",
      });
      const pngReader = await new AtlasReader(
        new FileSource(new Blob([pngPkg.bytes])),
      ).open();
      try {
        const blocks = await pngReader.allBlocks();
        expect(blocks.length).toBeGreaterThan(0);
        let sawRed = false;
        let sawGreen = false;
        let sawBlue = false;
        let sawYellow = false;
        for (const b of blocks) {
          const rawPng = await pngReader.block(b.key);
          const decoded = PNG.sync.read(Buffer.from(rawPng));
          expect(decoded.width).toBe(256);
          expect(decoded.height).toBe(256);
          for (let i = 0; i < decoded.data.length; i += 4) {
            if (decoded.data[i + 3]! < 200) continue;
            const r = decoded.data[i]!;
            const g = decoded.data[i + 1]!;
            const bl = decoded.data[i + 2]!;
            if (r > 180 && g < 80 && bl < 80) sawRed = true;
            if (r < 80 && g > 160 && bl < 80) sawGreen = true;
            if (r < 80 && g < 100 && bl > 180) sawBlue = true;
            if (r > 180 && g > 170 && bl < 80) sawYellow = true;
          }
        }
        expect([sawRed, sawGreen, sawBlue, sawYellow]).toEqual([
          true,
          true,
          true,
          true,
        ]);
      } finally {
        pngReader.dispose();
      }

      // Also test pluggable custom AVIF encoder hook!
      const avifPkg = await importCogBytes(cogBytes, {
        ...opts,
        id: "sentinel2_avif",
        encoding: "avif",
        minZoom: 0,
        maxZoom: 1,
        sourceFilename: "vienna-s2.tif",
        encodeTile: (_rgba, tw, th) => makeSyntheticAvif(tw, th),
      });
      const avifReader = await new AtlasReader(
        new FileSource(new Blob([avifPkg.bytes])),
      ).open();
      expect(avifReader.index.manifest.rasters?.[0]?.encoding).toBe("avif");
      expect(
        rasterDimensions(
          await avifReader.block("raster/sentinel2_avif/0/0/0"),
          "avif",
        ),
      ).toEqual([256, 256]);
      avifReader.dispose();

      // Verify CLI script works end-to-end with --preset sentinel2!
      const cliOut = join(dir, "cli-s2.atlas");
      const cli = Bun.spawnSync(
        [
          "bun",
          "scripts/import-cog.ts",
          "--preset",
          "sentinel2",
          "--input",
          inA,
          "--output",
          cliOut,
          "--max-zoom",
          "4",
          "--format",
          "json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(cli.exitCode).toBe(0);
      const cliJson = JSON.parse(new TextDecoder().decode(cli.stdout));
      expect(cliJson.layer.id).toBe("sentinel2");
      expect(cliJson.layer.encoding).toBe("webp");
      expect(cliJson.tiles).toBeGreaterThanOrEqual(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 3. GTF1 Codec, GTFS Directory/ZIP Import & Determinism
// ============================================================================

describe("GTF1 codec, GTFS importer, and determinism", () => {
  test("GTF1 binary blocks round-trip strictly and reject corrupt/trailing bytes", () => {
    const idxRaw = encodeTransitIndex({
      feedId: "vienna",
      feedName: "Vienna Transit",
      validFrom: "2026-05-01",
      validUntil: "2026-06-30",
      bounds: [16.2, 48.1, 16.5, 48.3],
      counts: {
        stops: 2,
        routes: 1,
        patterns: 1,
        trips: 1,
        stopTimes: 2,
        services: 1,
        transfers: 1,
        stopCells: 1,
        buckets: 1,
      },
      stopCellZoom: 12,
      stopCells: [{ x: 2234, y: 1419, stopCount: 2 }],
      stopToCellIdx: Uint32Array.from([0, 0]),
      services: [
        {
          serviceId: "WKDAY",
          daysMask: 0x1f,
          startDate: 20260501,
          endDate: 20260630,
          addedDates: [20260516],
          removedDates: [20260514],
        },
      ],
      transfers: [
        {
          fromStopIdx: 0,
          toStopIdx: 1,
          walkSeconds: 90,
          distanceMeters: 110,
          transferType: 2,
        },
      ],
      buckets: [
        {
          bucketId: "b0000",
          patternCount: 1,
          tripCount: 1,
          stopIndices: [0, 1],
        },
      ],
    });
    expect(decodeTransitIndex(idxRaw).validUntil).toBe("2026-06-30");
    expect(() =>
      decodeTransitIndex(concatBytes([idxRaw, new Uint8Array([0])])),
    ).toThrow("Trailing bytes");
    const badMagic = idxRaw.slice();
    badMagic[0] = 0x58;
    expect(() => decodeTransitIndex(badMagic)).toThrow("Invalid GTF1 magic");

    const stopsRaw = encodeTransitStopsCell({
      z: 12,
      x: 2234,
      y: 1419,
      stops: [
        {
          stopIdx: 0,
          stopId: "S1",
          name: "Stephansplatz",
          lat: 48.2082,
          lon: 16.3738,
          parentStation: "",
          wheelchairBoarding: 1,
          locationType: 0,
        },
      ],
    });
    const decStops = decodeTransitStopsCell(stopsRaw);
    expect(decStops.stops[0]!.name).toBe("Stephansplatz");
    expect(decStops.stops[0]!.lat).toBeCloseTo(48.2082, 6);

    const routesRaw = encodeTransitRoutes({
      agencies: [
        {
          agencyId: "WL",
          name: "Wiener Linien",
          url: "https://wl.at",
          timezone: "Europe/Vienna",
        },
      ],
      routes: [
        {
          routeIdx: 0,
          routeId: "R_U1",
          agencyIdx: 0,
          shortName: "U1",
          longName: "Oberlaa - Leopoldau",
          routeType: 1,
          color: "E30613",
          textColor: "FFFFFF",
        },
      ],
    });
    const decRoutes = decodeTransitRoutes(routesRaw);
    expect(decRoutes.routes[0]!.color).toBe("E30613");
    expect(decRoutes.agencies[0]!.name).toBe("Wiener Linien");

    const schedRaw = encodeTransitScheduleBucket({
      bucketId: "b0000",
      patterns: [
        {
          patternIdx: 0,
          routeIdx: 0,
          directionId: 0,
          headsign: "Oberlaa",
          stopIndices: Uint32Array.from([0, 1]),
          trips: [
            {
              tripId: "T1",
              serviceIdx: 0,
              headsign: "Oberlaa",
              wheelchairAccessible: 1,
              bikesAllowed: 1,
            },
          ],
          arrivalTimes: Int32Array.from([28800, 29100]),
          departureTimes: Int32Array.from([28800, 29100]),
        },
      ],
    });
    const decSched = decodeTransitScheduleBucket(schedRaw);
    expect(decSched.patterns[0]!.trips[0]!.tripId).toBe("T1");
    expect([...decSched.patterns[0]!.arrivalTimes]).toEqual([28800, 29100]);
  });

  test("GTFS directory vs ZIP import produces identical GTF1 v4 merkleRoot, validFrom/validUntil metadata, and verified FAM1/PAG1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-gtfs-"));
    try {
      const feedFiles = makeSyntheticGtfsFeed();
      const feedDir = join(dir, "vienna-gtfs-dir");
      await mkdir(feedDir, { recursive: true });
      for (const [name, content] of Object.entries(feedFiles)) {
        await Bun.write(join(feedDir, name), content);
      }

      // Build a real Deflate-compressed .zip with a nested subfolder prefix!
      const zipPath = join(dir, "vienna-gtfs.zip");
      const zipBytes = makeZip(feedFiles, {
        prefix: "wiener-linien/",
        deflate: true,
      });
      await Bun.write(zipPath, zipBytes);

      const opts = {
        feedId: "vienna",
        feedName: "Vienna Public Transit",
        attribution: "Wiener Linien & ÖBB",
        license: "CC-BY-4.0",
        sourceUrl: "gtfs:vienna-2026-05",
      };

      const outFromDir = join(dir, "from-dir.atlas");
      const outFromZip = join(dir, "from-zip.atlas");
      const resDir = await importGtfs(feedDir, outFromDir, opts);
      const resZip = await importGtfs(zipPath, outFromZip, opts);

      expect(resDir.validFrom).toBe("2026-05-01");
      expect(resDir.validUntil).toBe("2026-06-30");
      expect(resDir.counts.stops).toBe(10);
      expect(resDir.counts.routes).toBe(4);
      expect(resDir.counts.trips).toBe(8);
      expect(resDir.sourceSha256).toBe(resZip.sourceSha256);

      // Exact byte-for-byte determinism between directory import and compressed ZIP import!
      const bytesDir = new Uint8Array(await Bun.file(outFromDir).arrayBuffer());
      const bytesZip = new Uint8Array(await Bun.file(outFromZip).arrayBuffer());
      expect(bytesDir).toEqual(bytesZip);

      // Also compare with in-memory importGtfsZipBytes!
      const memZip = await importGtfsZipBytes(zipBytes, opts);

      const rDir = await new AtlasReader(
        new FileSource(Bun.file(outFromDir)),
      ).open();
      const rMem = await new AtlasReader(
        new FileSource(new Blob([memZip.bytes])),
      ).open();
      try {
        expect(rDir.index.header.version).toBe(4);
        const famDir = rDir.family(TRANSIT_FAMILY_ID);
        const famMem = rMem.family(TRANSIT_FAMILY_ID);
        expect(famDir).toBeDefined();
        expect(famDir!.encoding).toBe("gtf1");
        expect(famDir!.blockPrefix).toBe("transit/");
        expect(famDir!.merkleRoot).toBe(famMem!.merkleRoot);
        expect(famDir!.directoryRootHash).toBe(famMem!.directoryRootHash);

        // Verify validFrom / validUntil in family provenance, manifest.transit, AND transit/<feed>/index block!
        const prov = famDir!.provenance as {
          validFrom?: string;
          validUntil?: string;
        };
        expect(prov.validFrom).toBe("2026-05-01");
        expect(prov.validUntil).toBe("2026-06-30");

        const transitMeta = rDir.index.manifest
          .transit as TransitManifestMetadata;
        expect(transitMeta.codec).toBe("gtf1");
        expect(transitMeta.feeds[0]!.validFrom).toBe("2026-05-01");
        expect(transitMeta.feeds[0]!.validUntil).toBe("2026-06-30");

        // Verify zstd L6 blocks exist at exact FORMAT-V4 §5.4 keys!
        const keys = rDir.index.blocks.map((b) => b.key);
        expect(keys).toContain(transitIndexKey("vienna"));
        expect(keys).toContain(transitRoutesKey("vienna"));
        expect(keys).toContain(transitScheduleBucketKey("vienna", "b0000"));
        expect(
          keys.some((k) => /^transit\/vienna\/stops\/12\/\d+\/\d+$/.test(k)),
        ).toBe(true);
        for (const b of rDir.index.blocks) {
          expect(b.codec).toBe("zstd");
        }

        // Cryptographically verify FAM1 root & PAG1 pages!
        const fam1 = await rDir.readFamilyRoot(TRANSIT_FAMILY_ID);
        expect(fam1.merkleRoot).toBe(famDir!.merkleRoot);
        const pag0 = await rDir.readFamilyPage(TRANSIT_FAMILY_ID, 0, fam1);
        expect(pag0.entries.length).toBe(rDir.index.blocks.length);

        const decodedIdx = decodeTransitIndex(
          await rDir.block(transitIndexKey("vienna")),
        );
        expect(decodedIdx.validFrom).toBe("2026-05-01");
        expect(decodedIdx.validUntil).toBe("2026-06-30");
        expect(decodedIdx.stopCells.length).toBeGreaterThan(0);
        const firstCell = decodedIdx.stopCells[0]!;
        const cellDecoded = decodeTransitStopsCell(
          await rDir.block(
            transitStopsCellKey("vienna", firstCell.x, firstCell.y),
          ),
        );
        expect(cellDecoded.stops.length).toBe(firstCell.stopCount);
      } finally {
        rDir.dispose();
        rMem.dispose();
      }

      // Verify CLI script works end-to-end on the .zip archive!
      const cliOut = join(dir, "cli-gtfs.atlas");
      const cli = Bun.spawnSync(
        [
          "bun",
          "scripts/import-gtfs.ts",
          "--input",
          zipPath,
          "--output",
          cliOut,
          "--feed",
          "vienna",
          "--attribution",
          "Wiener Linien",
          "--license",
          "CC-BY-4.0",
          "--format",
          "json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(cli.exitCode).toBe(0);
      const cliJson = JSON.parse(new TextDecoder().decode(cli.stdout));
      expect(cliJson.feedId).toBe("vienna");
      expect(cliJson.validFrom).toBe("2026-05-01");
      expect(cliJson.validUntil).toBe("2026-06-30");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 4. Offline Multi-Transfer RAPTOR Routing, Calendar Exclusion & Feed Expiry
// ============================================================================

describe("Offline RAPTOR multimodal timetable routing", () => {
  async function openSyntheticTransitArchive() {
    const pkg = await importGtfsBytes(makeSyntheticGtfsFeed(), {
      feedId: "vienna",
      feedName: "Vienna Public Transit",
      attribution: "Wiener Linien & ÖBB",
      license: "CC-BY-4.0",
    });
    return new AtlasReader(new FileSource(new Blob([pkg.bytes]))).open();
  }

  test("computes exact Pareto-optimal itineraries (1-transfer fast U1+footpath+U3 vs 0-transfer direct 13A)", async () => {
    const reader = await openSyntheticTransitArchive();
    try {
      // Origin ~90m east of S1 (Stephansplatz); Destination ~90m west of S6 (Westbahnhof).
      const res = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.375, 48.2082],
        to: [16.3366, 48.1965],
        date: "2026-05-12", // Regular Tuesday
        departureSeconds: 8 * 3600, // 08:00:00
        maxTransfers: 3,
        maxWalkMeters: 500,
        walkSpeedMps: 1.4,
      });

      expect(res.feed).toBe("vienna");
      expect(res.validFrom).toBe("2026-05-01");
      expect(res.validUntil).toBe("2026-06-30");
      expect(res.feedExpired).toBe(false);

      // Expect 2 Pareto-optimal itineraries:
      // 1) Faster 1-transfer U1 -> walking transfer S2..S2B -> U3 (arrives ~08:22)
      // 2) Slower 0-transfer direct Bus 13A (arrives ~08:43)
      expect(res.itineraries.length).toBe(2);

      const fast = res.itineraries[0]!;
      const direct = res.itineraries[1]!;

      // Strict Pareto dominance check: fast arrives earlier, direct has fewer transfers.
      expect(fast.arrivalSeconds).toBeLessThan(direct.arrivalSeconds);
      expect(fast.transfers).toBe(1);
      expect(direct.transfers).toBe(0);

      // Inspect fast itinerary legs: Walk -> U1 -> Walk(S2->S2B) -> U3 -> Walk
      const fastTransit = fast.legs.filter(
        (l): l is TransitRideLeg => l.mode === "transit",
      );
      const fastWalks = fast.legs.filter(
        (l): l is WalkLeg => l.mode === "walk",
      );
      expect(fastTransit.map((l) => l.routeShortName)).toEqual(["U1", "U3"]);
      expect(fastTransit[0]!.headsign).toBe("Oberlaa");
      expect(fastTransit[1]!.headsign).toBe("Westbahnhof Express");
      expect(fastTransit[1]!.intermediateStops.map((s) => s.name)).toEqual([
        "Volkstheater",
      ]);
      // Must include origin walk, inter-stop Karlsplatz footpath transfer, and destination walk
      expect(fastWalks.length).toBe(3);
      expect(fastWalks[1]!.fromStopId).toBe("S2");
      expect(fastWalks[1]!.toStopId).toBe("S2B");
      expect(fastWalks[1]!.durationSeconds).toBeGreaterThanOrEqual(120);

      // Inspect direct itinerary: Walk -> Bus 13A -> Walk
      const directTransit = direct.legs.filter(
        (l): l is TransitRideLeg => l.mode === "transit",
      );
      expect(directTransit.map((l) => l.routeShortName)).toEqual(["13A"]);
      expect(directTransit[0]!.headsign).toBe("Westbahnhof Direct");
      expect(directTransit[0]!.intermediateStops.map((s) => s.name)).toEqual([
        "Neubaugasse",
      ]);

      // Monotonic timing invariant across every consecutive leg in every itinerary:
      for (const itin of res.itineraries) {
        expect(itin.departureSeconds).toBeGreaterThanOrEqual(8 * 3600);
        for (let i = 0; i + 1 < itin.legs.length; i++) {
          expect(itin.legs[i]!.arrivalSeconds).toBeLessThanOrEqual(
            itin.legs[i + 1]!.departureSeconds,
          );
        }
      }
    } finally {
      reader.dispose();
    }
  });

  test("plans multi-transfer 3-leg journeys (U1 -> footpath -> U3 -> S45) and enforces maxTransfers", async () => {
    const reader = await openSyntheticTransitArchive();
    try {
      // Stephansplatz (S1) -> Heiligenstadt (S9)
      const res = await planTransitRoute(reader, {
        from: [16.3738, 48.2082],
        to: [16.3656, 48.2485],
        date: "2026-05-12",
        departureSeconds: 8 * 3600,
        maxTransfers: 3,
      });

      // Pareto front:
      // 1) 2 transfers: U1 -> footpath(S2->S2B) -> U3 -> S45(08:24) arriving 08:40
      // 2) 1 transfer:  13A(08:06) -> S45(08:55) arriving 09:11
      expect(res.itineraries.length).toBe(2);
      const fastest = res.itineraries[0]!;
      const fewerTransfers = res.itineraries[1]!;

      expect(fastest.transfers).toBe(2);
      expect(fastest.arrivalSeconds).toBe(8 * 3600 + 40 * 60); // 08:40:00
      const fastRoutes = fastest.legs
        .filter((l): l is TransitRideLeg => l.mode === "transit")
        .map((l) => l.routeShortName);
      expect(fastRoutes).toEqual(["U1", "U3", "S45"]);
      const s45Leg = fastest.legs.find(
        (l): l is TransitRideLeg =>
          l.mode === "transit" && l.routeShortName === "S45",
      )!;
      expect(s45Leg.intermediateStops.map((s) => s.name)).toEqual(["Ottakring"]);

      expect(fewerTransfers.transfers).toBe(1);
      expect(fewerTransfers.arrivalSeconds).toBe(9 * 3600 + 11 * 60); // 09:11:00
      expect(
        fewerTransfers.legs
          .filter((l): l is TransitRideLeg => l.mode === "transit")
          .map((l) => l.routeShortName),
      ).toEqual(["13A", "S45"]);

      // Limiting maxTransfers=1 drops the 2-transfer option and keeps only 13A -> S45!
      const capped = await planTransitRoute(reader, {
        from: [16.3738, 48.2082],
        to: [16.3656, 48.2485],
        date: "2026-05-12",
        departureSeconds: 8 * 3600,
        maxTransfers: 1,
      });
      expect(capped.itineraries.length).toBe(1);
      expect(capped.itineraries[0]!.transfers).toBe(1);
    } finally {
      reader.dispose();
    }
  });

  test("honors calendar_dates.txt exclusions (exception_type=2), additions (exception_type=1), and feed expiry metadata", async () => {
    const reader = await openSyntheticTransitArchive();
    try {
      // 1. 2026-05-14 is Thursday, but WKDAY is REMOVED (exception_type=2); only HOLIDAY 13A runs!
      const holiday = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3378, 48.1965],
        date: "2026-05-14",
        departureSeconds: 8 * 3600,
      });
      expect(holiday.feedExpired).toBe(false);
      expect(holiday.itineraries.length).toBe(1);
      const holTransit = holiday.itineraries[0]!.legs.filter(
        (l): l is TransitRideLeg => l.mode === "transit",
      );
      expect(holTransit.map((l) => l.tripId)).toEqual(["T_13A_HOL_0810"]);
      expect(holTransit[0]!.headsign).toBe("Westbahnhof Holiday");

      // And S1 -> S9 has NO route on holiday because S45 (WKDAY) is excluded!
      const holidayToS9 = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3656, 48.2485],
        date: "2026-05-14",
        departureSeconds: 8 * 3600,
      });
      expect(holidayToS9.itineraries).toEqual([]);

      // 2. 2026-05-16 is Saturday, normally off for WKDAY, but ADDED via exception_type=1!
      const addedSat = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3378, 48.1965],
        date: "2026-05-16",
        departureSeconds: 8 * 3600,
      });
      expect(addedSat.feedExpired).toBe(false);
      expect(addedSat.itineraries.length).toBe(2);
      expect(
        addedSat.itineraries[0]!.legs
          .filter((l): l is TransitRideLeg => l.mode === "transit")
          .map((l) => l.routeShortName),
      ).toEqual(["U1", "U3"]);

      // 3. 2026-05-17 is Sunday (no active services, but still inside validFrom..validUntil)
      const sunday = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3378, 48.1965],
        date: "2026-05-17",
        departureSeconds: 8 * 3600,
      });
      expect(sunday.feedExpired).toBe(false);
      expect(sunday.itineraries).toEqual([]);

      // 4. Expired feed dates (after validUntil & before validFrom) report feedExpired=true!
      const afterExpiry = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3378, 48.1965],
        date: "2026-08-15",
        departureSeconds: 8 * 3600,
      });
      expect(afterExpiry.feedExpired).toBe(true);
      expect(afterExpiry.validFrom).toBe("2026-05-01");
      expect(afterExpiry.validUntil).toBe("2026-06-30");
      expect(afterExpiry.itineraries).toEqual([]);

      const beforeStart = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3378, 48.1965],
        date: "2026-04-01",
        departureSeconds: 8 * 3600,
      });
      expect(beforeStart.feedExpired).toBe(true);
      expect(beforeStart.itineraries).toEqual([]);
    } finally {
      reader.dispose();
    }
  });

  test("splits schedules across multiple buckets and respects transfer_type=3 blocked footpaths", async () => {
    const feed = makeSyntheticGtfsFeed();
    // Block the Karlsplatz S2 -> S2B walking transfer explicitly with transfer_type=3!
    feed["transfers.txt"] = [
      "from_stop_id,to_stop_id,transfer_type,min_transfer_time",
      "S2,S2B,3,",
      "S2B,S2,3,",
    ].join("\n");

    const pkg = await importGtfsBytes(feed, {
      feedId: "vienna",
      feedName: "Vienna Split Buckets",
      attribution: "Wiener Linien",
      license: "CC-BY-4.0",
      maxTripsPerBucket: 2,
    });
    const reader = await new AtlasReader(
      new FileSource(new Blob([pkg.bytes])),
      undefined,
      { purposes: ["routing"] },
    ).open();
    try {
      const bucketBlocks = reader.index.blocks.filter((b) =>
        b.key.startsWith("transit/vienna/schedules/"),
      );
      expect(bucketBlocks.length).toBeGreaterThanOrEqual(3);

      // Because S2 -> S2B is blocked (transfer_type=3), U1 -> U3 is impossible;
      // only the direct 0-transfer 13A bus reaches Westbahnhof!
      const res = await planTransitRoute(reader, {
        feed: "vienna",
        from: [16.3738, 48.2082],
        to: [16.3378, 48.1965],
        date: "2026-05-12",
        departureSeconds: 8 * 3600,
      });
      expect(res.itineraries.length).toBe(1);
      expect(res.itineraries[0]!.transfers).toBe(0);
      expect(
        res.itineraries[0]!.legs
          .filter((l): l is TransitRideLeg => l.mode === "transit")
          .map((l) => l.routeShortName),
      ).toEqual(["13A"]);
    } finally {
      reader.dispose();
    }
  });
});
