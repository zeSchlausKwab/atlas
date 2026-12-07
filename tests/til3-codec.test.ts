import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  consumeDisplayTileStream,
  streamNativeDisplayTiles,
  type NativeTileMetadata,
} from "../packages/cli/src/partitioned-tiles";
import { findPrebuiltBinary } from "../packages/provisioning/src/native-binary";
import type { PackageSelection } from "../packages/provisioning/src/selection";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

// Canonical cross-implementation wire vectors (from crates/osm-import/src/til3.rs)
const VECTOR_TIL3_A_HEX =
  "54494c3303000300000003000000020041310a005363686e6565626572670c00576573746175746f6261686e0201034000000001000000000000000000b9001e000504000000e803d007c8010000ac02c701ab020301022500010401000300000001000000030000006400f401c00263e0030006010100000004010002000000000000001c080100000000800040";
const VECTOR_TIL3_B_HEX =
  "54494c3300000100000004060210000004010002000000a00fa00f63a001";
const VECTOR_TPK1_HEX =
  "54504b310442008e0000001e00000054494c3303000300000003000000020041310a005363686e6565626572670c00576573746175746f6261686e0201034000000001000000000000000000b9001e000504000000e803d007c8010000ac02c701ab020301022500010401000300000001000000030000006400f401c00263e0030006010100000004010002000000000000001c08010000000080004054494c3300000100000004060210000004010002000000a00fa00f63a001";
const VECTOR_TPK1_ZSTD6_HEX =
  "28b52ffd20bbb5040002081e298055690cd303d4244318e2515071e076081a4fa86ddbfde838aa7244ebad230e198646df4ada9652a6199f14a568d0c8556306073d5d466fe869270396ece97284e6aa263dbaf9fc08400bf0bbc0d39cf3af3655cb2e8cb25daecd02231726158841a8650f328152acbf6fc2c1b0fee9cfbc7054e361050a004815b23a206231acb85809496e5aae5890a8f23b8e1e5f6e0c";

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

interface DecodedTil3Feature {
  layerClass: number;
  subclass: number;
  geometry: number;
  attrFlags: number;
  zLayer: number;
  gradeRank: number;
  name?: string;
  ref?: string;
  heightDm?: number;
  minHDm?: number;
  hSource?: number;
  eleM?: number;
  parts: Array<Array<[number, number]>>;
}

function decodeTil3(bytes: Uint8Array): {
  flags: number;
  strings: string[];
  features: DecodedTil3Feature[];
} {
  if (bytes.length < 10) throw new Error("Truncated TIL3");
  if (textDecoder.decode(bytes.subarray(0, 4)) !== "TIL3") {
    throw new Error("Invalid TIL3 magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint16(4, true);
  if ((flags & ~0x0003) !== 0) throw new Error("Unsupported TIL3 flags");
  const featureCount = view.getUint32(6, true);
  if (featureCount > 500_000) throw new Error("Feature limit exceeded");
  let pos = 10;

  const hasStrings = (flags & 1) !== 0;
  const hasElevation = (flags & 2) !== 0;
  const strings: string[] = [];
  if (hasStrings) {
    const stringCount = view.getUint32(pos, true);
    pos += 4;
    if (stringCount > 65_536) throw new Error("String limit exceeded");
    for (let i = 0; i < stringCount; i++) {
      const len = view.getUint16(pos, true);
      pos += 2;
      strings.push(textDecoder.decode(bytes.subarray(pos, pos + len)));
      pos += len;
    }
  }

  const readUleb128 = (): number => {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      if (pos >= bytes.length) throw new Error("Truncated varint");
      const b = bytes[pos++]!;
      if (shift === 28 && (b & 0xf0) !== 0) throw new Error("Varint overflow");
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new Error("Varint too long");
  };
  const unzigzag = (u: number): number => (u >>> 1) ^ -(u & 1);

  const features: DecodedTil3Feature[] = [];
  let totalPoints = 0;
  for (let i = 0; i < featureCount; i++) {
    const layerClass = bytes[pos++]!;
    const subclass = bytes[pos++]!;
    const geometry = bytes[pos++]!;
    if (layerClass > 7) throw new Error("Invalid layerClass");
    if (geometry < 1 || geometry > 3) throw new Error("Invalid geometry");
    const attrFlags = view.getUint16(pos, true);
    pos += 2;
    if ((attrFlags & ~0x03ff) !== 0) throw new Error("Invalid attrFlags");
    const zLayer = view.getInt8(pos++);
    if (zLayer < -5 || zLayer > 5) throw new Error("Invalid zLayer");
    const gradeRank = bytes[pos++]!;
    const partCount = view.getUint16(pos, true);
    pos += 2;

    let name: string | undefined;
    let ref: string | undefined;
    if (hasStrings) {
      const nameIdx = view.getUint32(pos, true);
      const refIdx = view.getUint32(pos + 4, true);
      pos += 8;
      if (nameIdx > strings.length || refIdx > strings.length) {
        throw new Error("String index out of bounds");
      }
      if (nameIdx > 0) name = strings[nameIdx - 1];
      if (refIdx > 0) ref = strings[refIdx - 1];
    }

    let heightDm: number | undefined;
    let minHDm: number | undefined;
    let hSource: number | undefined;
    if (layerClass === 2) {
      heightDm = view.getInt16(pos, true);
      minHDm = view.getInt16(pos + 2, true);
      hSource = bytes[pos + 4]!;
      pos += 5;
      if ((hSource & 3) === 0 ? heightDm !== -1 : heightDm < 1 || heightDm > 20000) {
        throw new Error("Invalid building height");
      }
    }

    let eleM: number | undefined;
    if (layerClass === 6 && hasElevation) {
      const rawEle = view.getInt16(pos, true);
      pos += 2;
      if (rawEle !== -32768) eleM = rawEle;
    }

    const parts: Array<Array<[number, number]>> = [];
    for (let p = 0; p < partCount; p++) {
      const count = view.getUint32(pos, true);
      pos += 4;
      if (count === 0) throw new Error("Empty part");
      totalPoints += count;
      if (totalPoints > 3_000_000) throw new Error("Point limit exceeded");
      let x = view.getUint16(pos, true);
      let y = view.getUint16(pos + 2, true);
      pos += 4;
      const pts: Array<[number, number]> = [[x, y]];
      for (let k = 1; k < count; k++) {
        x += unzigzag(readUleb128());
        y += unzigzag(readUleb128());
        if (x < 0 || x > 65535 || y < 0 || y > 65535) {
          throw new Error("Delta coordinate out of range");
        }
        pts.push([x, y]);
      }
      parts.push(pts);
    }

    features.push({
      layerClass,
      subclass,
      geometry,
      attrFlags,
      zLayer,
      gradeRank,
      name,
      ref,
      heightDm,
      minHDm,
      hSource,
      eleM,
      parts,
    });
  }
  if (pos !== bytes.length) throw new Error("Trailing TIL3 bytes");
  return { flags, strings, features };
}

function decodeTpk1(bytes: Uint8Array): {
  packSize: number;
  presenceMask: bigint;
  tiles: Array<{ dx: number; dy: number; payload: Uint8Array }>;
} {
  if (bytes.length < 7 || textDecoder.decode(bytes.subarray(0, 4)) !== "TPK1") {
    throw new Error("Invalid TPK1 magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packSize = bytes[4]!;
  if (packSize !== 4 && packSize !== 8) throw new Error("Invalid TPK1 packSize");
  const mask =
    packSize === 4 ? BigInt(view.getUint16(5, true)) : view.getBigUint64(5, true);
  if (mask === 0n) throw new Error("Empty TPK1 mask");
  let pos = packSize === 4 ? 7 : 13;

  const presentBits: number[] = [];
  for (let bit = 0; bit < packSize * packSize; bit++) {
    if (((mask >> BigInt(bit)) & 1n) !== 0n) presentBits.push(bit);
  }
  const lengths: number[] = [];
  for (let i = 0; i < presentBits.length; i++) {
    lengths.push(view.getUint32(pos, true));
    pos += 4;
  }
  const tiles: Array<{ dx: number; dy: number; payload: Uint8Array }> = [];
  for (let i = 0; i < presentBits.length; i++) {
    const bit = presentBits[i]!;
    const len = lengths[i]!;
    const payload = bytes.subarray(pos, pos + len);
    pos += len;
    tiles.push({
      dx: bit % packSize,
      dy: Math.floor(bit / packSize),
      payload,
    });
  }
  if (pos !== bytes.length) throw new Error("Trailing TPK1 bytes");
  return { packSize, presenceMask: mask, tiles };
}

function makeFrame(key: string, body: Uint8Array = new Uint8Array()): Uint8Array {
  const k = textEncoder.encode(key);
  const out = new Uint8Array(8 + k.length + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, k.length, true);
  v.setUint32(4, body.length, true);
  out.set(k, 8);
  out.set(body, 8 + k.length);
  return out;
}

function makeZst1(features: number, raw: Uint8Array): Uint8Array {
  const zstdBytes = Bun.zstdCompressSync(raw as Uint8Array<ArrayBuffer>, {
    level: 6,
  });
  const out = new Uint8Array(12 + zstdBytes.length);
  out.set(textEncoder.encode("ZST1"), 0);
  const v = new DataView(out.buffer);
  v.setUint32(4, features, true);
  v.setUint32(8, raw.length, true);
  out.set(zstdBytes, 12);
  return out;
}

test("canonical TIL3, TPK1, and zstd(L6) hex vectors decode cleanly and match Rust byte-for-byte", () => {
  const til3A = fromHex(VECTOR_TIL3_A_HEX);
  const til3B = fromHex(VECTOR_TIL3_B_HEX);
  const tpk1 = fromHex(VECTOR_TPK1_HEX);
  const rustZstd = fromHex(VECTOR_TPK1_ZSTD6_HEX);

  // Bun zstd level 6 MUST be byte-for-byte identical to Rust zstd::bulk::compress(..., 6)
  const bunZstd = Bun.zstdCompressSync(tpk1 as Uint8Array<ArrayBuffer>, {
    level: 6,
  });
  expect(toHex(bunZstd)).toBe(VECTOR_TPK1_ZSTD6_HEX);
  expect(toHex(Bun.zstdDecompressSync(rustZstd))).toBe(VECTOR_TPK1_HEX);

  const decA = decodeTil3(til3A);
  expect(decA.flags).toBe(3);
  expect(decA.strings).toEqual(["A1", "Schneeberg", "Westautobahn"]);
  expect(decA.features).toHaveLength(3);
  expect(decA.features[0]).toMatchObject({
    layerClass: 2,
    subclass: 1,
    geometry: 3,
    attrFlags: 0x0040,
    zLayer: 0,
    gradeRank: 0,
    heightDm: 185,
    minHDm: 30,
    hSource: 5,
    parts: [[[1000, 2000], [1100, 2000], [1100, 2150], [1000, 2000]]],
  });
  expect(decA.features[1]).toMatchObject({
    layerClass: 3,
    subclass: 1,
    geometry: 2,
    attrFlags: 0x0025,
    zLayer: 1,
    gradeRank: 4,
    name: "Westautobahn",
    ref: "A1",
    parts: [[[100, 500], [260, 450], [500, 450]]],
  });
  expect(decA.features[2]).toMatchObject({
    layerClass: 6,
    subclass: 1,
    geometry: 1,
    attrFlags: 0,
    zLayer: 0,
    gradeRank: 4,
    name: "Schneeberg",
    eleM: 2076,
    parts: [[[32768, 16384]]],
  });

  const decB = decodeTil3(til3B);
  expect(decB.flags).toBe(0);
  expect(decB.strings).toEqual([]);
  expect(decB.features).toHaveLength(1);
  expect(decB.features[0]).toMatchObject({
    layerClass: 4,
    subclass: 6,
    geometry: 2,
    attrFlags: 0x0010,
    zLayer: 0,
    gradeRank: 4,
    parts: [[[4000, 4000], [3950, 4080]]],
  });

  const pack = decodeTpk1(tpk1);
  expect(pack.packSize).toBe(4);
  expect(pack.presenceMask).toBe(0x0042n);
  expect(pack.tiles).toHaveLength(2);
  expect(pack.tiles[0]!.dx).toBe(1);
  expect(pack.tiles[0]!.dy).toBe(0);
  expect(toHex(pack.tiles[0]!.payload)).toBe(VECTOR_TIL3_A_HEX);
  expect(pack.tiles[1]!.dx).toBe(2);
  expect(pack.tiles[1]!.dy).toBe(1);
  expect(toHex(pack.tiles[1]!.payload)).toBe(VECTOR_TIL3_B_HEX);
});

test("consumeDisplayTileStream parses raw TIL3, raw TPK1, and ZST1 zstd frames inside ACK window", async () => {
  const til3A = fromHex(VECTOR_TIL3_A_HEX);
  const tpk1 = fromHex(VECTOR_TPK1_HEX);
  const zst1Tpk1 = makeZst1(4, tpk1);
  const sampleMeta: NativeTileMetadata = {
    buildingHeights: { tagged: 1, estimated: 0, missing: 0, maxMeters: 18.5 },
    scanned: 4,
    cursor: 10,
    tiles: 3,
    features: 11,
    tileFormat: "til3",
    codec: "zstd",
    tilePack: { minZoom: 14, packSize: 4 },
  };

  const frames = [
    makeFrame(
      "protocol",
      textEncoder.encode(
        JSON.stringify({ version: 1, windowBytes: 1024 * 1024, credits: 4 }),
      ),
    ),
    makeFrame("tile/roads/12/2225/1420", til3A),
    makeFrame("tile/roads/14/p/2225/1420", tpk1),
    makeFrame("tile/peaks/14/p/2225/1420", zst1Tpk1),
    makeFrame("ack"),
    makeFrame("metadata", textEncoder.encode(JSON.stringify(sampleMeta))),
  ];

  async function* splitChunks() {
    for (const f of frames) {
      yield f.subarray(0, 7);
      yield f.subarray(7);
    }
  }

  const received: Array<{
    key: string;
    features: number;
    codec?: "zstd";
    rawLength?: number;
    bytes: Uint8Array;
  }> = [];
  let acks = 0;

  const meta = await consumeDisplayTileStream({
    chunks: splitChunks(),
    signal: new AbortController().signal,
    requireAck: true,
    onTile: (key, bytes, features, codec, rawLength) => {
      received.push({ key, features, codec, rawLength, bytes });
    },
    acknowledge: async () => {
      acks += 1;
    },
  });

  expect(meta).toEqual(sampleMeta);
  expect(acks).toBe(1);
  expect(received).toHaveLength(3);
  expect(received[0]).toMatchObject({
    key: "tile/roads/12/2225/1420",
    features: 3,
    codec: undefined,
    rawLength: undefined,
  });
  expect(received[1]).toMatchObject({
    key: "tile/roads/14/p/2225/1420",
    features: 4,
    codec: undefined,
    rawLength: undefined,
  });
  expect(received[2]).toMatchObject({
    key: "tile/peaks/14/p/2225/1420",
    features: 4,
    codec: "zstd",
    rawLength: tpk1.length,
  });
  expect(toHex(Bun.zstdDecompressSync(received[2]!.bytes))).toBe(VECTOR_TPK1_HEX);
});

test("native display-tiles emits deterministic zstd TIL3 + TPK1 4x4 packs across workers with mixed gzip/zstd source blobs", async () => {
  const dir = await mkdtemp("/tmp/atlas-til3-tiler-");
  try {
    const dbPath = join(dir, "source.sqlite");
    const db = new Database(dbPath);
    db.run(
      "CREATE TABLE features(id TEXT PRIMARY KEY, class INTEGER, data BLOB, cell INTEGER); CREATE INDEX feature_cells ON features(cell);",
    );
    const insert = db.query("INSERT INTO features VALUES(?,?,?,?)");
    const packZstd = (obj: unknown) =>
      Bun.zstdCompressSync(textEncoder.encode(JSON.stringify(obj)), { level: 3 });
    const packGzip = (obj: unknown) =>
      Bun.gzipSync(textEncoder.encode(JSON.stringify(obj)));

    db.transaction(() => {
      insert.run(
        "relation/1",
        0,
        packZstd({
          type: "Feature",
          properties: {
            id: "relation/1",
            class: 0,
            tags: { landuse: "forest", name: "Bregenzerwald" },
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.5, 47.1],
                [9.56, 47.1],
                [9.56, 47.16],
                [9.5, 47.16],
                [9.5, 47.1],
              ],
            ],
          },
        }),
        100,
      );
      insert.run(
        "way/2",
        1,
        packGzip({
          type: "Feature",
          properties: {
            id: "way/2",
            class: 1,
            tags: { natural: "water", water: "lake", name: "Alpsee" },
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.51, 47.11],
                [9.52, 47.11],
                [9.52, 47.12],
                [9.51, 47.12],
                [9.51, 47.11],
              ],
            ],
          },
        }),
        101,
      );
      insert.run(
        "way/3",
        2,
        packZstd({
          type: "Feature",
          properties: {
            id: "way/3",
            class: 2,
            tags: {
              building: "apartments",
              height: "24.5 m",
              min_height: "3 m",
            },
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.521, 47.121],
                [9.522, 47.121],
                [9.522, 47.122],
                [9.521, 47.122],
                [9.521, 47.121],
              ],
            ],
          },
        }),
        102,
      );
      insert.run(
        "way/4",
        4,
        packZstd({
          type: "Feature",
          properties: {
            id: "way/4",
            class: 4,
            tags: {
              highway: "motorway",
              bridge: "yes",
              layer: "1",
              surface: "asphalt",
              lanes: "4",
              ref: "A14",
              name: "Rheintalautobahn",
            },
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [9.49, 47.12],
              [9.57, 47.12],
            ],
          },
        }),
        103,
      );
      insert.run(
        "way/5",
        5,
        packGzip({
          type: "Feature",
          properties: {
            id: "way/5",
            class: 5,
            tags: {
              highway: "path",
              sac_scale: "alpine_hiking",
              surface: "rock",
              ref: "02",
            },
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [9.51, 47.13],
              [9.55, 47.14],
            ],
          },
        }),
        104,
      );
      insert.run(
        "way/6",
        6,
        packZstd({
          type: "Feature",
          properties: {
            id: "way/6",
            class: 6,
            tags: { aerialway: "cable_car", name: "Karrenseilbahn" },
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [9.51, 47.11],
              [9.54, 47.15],
            ],
          },
        }),
        105,
      );
      insert.run(
        "node/7",
        7,
        packZstd({
          type: "Feature",
          properties: {
            id: "node/7",
            class: 7,
            name: "Säntis",
            elevation: 2502,
            tags: { natural: "peak", ele: "2502 m", name: "Säntis" },
          },
          geometry: { type: "Point", coordinates: [9.53, 47.13] },
        }),
        106,
      );
    })();
    db.close();

    const selection: PackageSelection = {
      snapshot: "0".repeat(64),
      name: "TIL3 native tiler fixture",
      polygon: [
        [9.49, 47.09],
        [9.57, 47.09],
        [9.57, 47.17],
        [9.49, 47.17],
      ],
      minZoom: 12,
      maxZoom: 14,
      layers: ["land", "water", "buildings", "roads", "railways", "peaks"],
      profiles: [],
      placeNames: false,
      streetNames: false,
      pois: false,
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: [],
      paddingCells: 0,
      maxBytes: 64 * 1024 ** 2,
    };

    const runWith = async (workers: number) => {
      const blocks = new Map<
        string,
        { bytes: Uint8Array; features: number; codec?: string; rawLength?: number }
      >();
      const progressLines: string[] = [];
      const meta = await streamNativeDisplayTiles({
        sourcePath: dbPath,
        selection,
        workDir: dir,
        workers,
        signal: new AbortController().signal,
        progress: (m) => progressLines.push(m),
        writer: {
          add: async (b) => {
            blocks.set(b.key, {
              bytes: new Uint8Array(b.bytes),
              features: b.features ?? 0,
              codec: b.codec,
              rawLength: b.rawLength,
            });
          },
        },
      });
      return { blocks, meta, progressLines };
    };

    const single = await runWith(1);
    const parallel = await runWith(4);

    // Exact deterministic byte-for-byte parity across worker counts!
    expect(parallel.meta).toEqual(single.meta);
    expect([...parallel.blocks.keys()]).toEqual([...single.blocks.keys()]);
    for (const [k, v] of single.blocks) {
      expect(parallel.blocks.get(k)).toEqual(v);
    }

    // Verify display-packing progress reporting survived intact
    expect(
      single.progressLines.some((l) => l.includes('"stage":"display-packing"')),
    ).toBe(true);

    expect(single.meta.tileFormat).toBe("til3");
    expect(single.meta.codec).toBe("zstd");
    expect(single.meta.tilePack).toEqual({ minZoom: 14, packSize: 4 });
    expect(single.meta.buildingHeights).toEqual({
      tagged: 1,
      estimated: 0,
      missing: 0,
      maxMeters: 24.5,
    });

    let sawZ13Til3 = false;
    let sawZ14Tpk1 = false;
    let sawMotorwayBridge = false;
    let sawAlpinePath = false;
    let sawPeak = false;
    let sawBuilding = false;
    let sawCableCar = false;

    const inspectTil3 = (raw: Uint8Array) => {
      const dec = decodeTil3(raw);
      expect(dec.features.length).toBeGreaterThan(0);
      // Verify canonical (layerClass, subclass) monotonic ordering inside tile
      for (let i = 1; i < dec.features.length; i++) {
        const prev = dec.features[i - 1]!;
        const cur = dec.features[i]!;
        expect(
          prev.layerClass < cur.layerClass ||
            (prev.layerClass === cur.layerClass && prev.subclass <= cur.subclass),
        ).toBe(true);
      }
      for (const f of dec.features) {
        if (f.layerClass === 3 && f.subclass === 1) {
          expect(f.zLayer).toBe(1);
          expect(f.gradeRank).toBe(4);
          expect(f.attrFlags & 1).toBe(1); // bridge
          expect(f.attrFlags & 32).toBe(32); // paved
          expect(f.name).toBe("Rheintalautobahn");
          expect(f.ref).toBe("A14");
          sawMotorwayBridge = true;
        }
        if (f.layerClass === 4 && f.subclass === 6) {
          expect(f.gradeRank).toBe(4);
          expect(f.attrFlags & 16).toBe(16); // unpaved
          expect(f.ref).toBe("02");
          sawAlpinePath = true;
        }
        if (f.layerClass === 6 && f.subclass === 1) {
          expect(f.eleM).toBe(2502);
          expect(f.name).toBe("Säntis");
          sawPeak = true;
        }
        if (f.layerClass === 2) {
          expect(f.heightDm).toBe(245);
          expect(f.minHDm).toBe(30);
          expect(f.hSource).toBe(5);
          sawBuilding = true;
        }
        if (f.layerClass === 5 && f.subclass === 4) {
          expect(f.name).toBe("Karrenseilbahn");
          sawCableCar = true;
        }
      }
    };

    for (const [key, block] of single.blocks) {
      expect(block.codec).toBe("zstd");
      expect(block.rawLength).toBeDefined();
      const raw = Bun.zstdDecompressSync(block.bytes);
      expect(raw.length).toBe(block.rawLength!);
      if (key.includes("/p/")) {
        expect(key).toMatch(/^tile\/[a-z]+\/14\/p\/\d+\/\d+$/);
        const pack = decodeTpk1(raw);
        expect(pack.packSize).toBe(4);
        let sumFeats = 0;
        for (const t of pack.tiles) {
          const dec = decodeTil3(t.payload);
          sumFeats += dec.features.length;
          inspectTil3(t.payload);
        }
        expect(sumFeats).toBe(block.features);
        sawZ14Tpk1 = true;
      } else {
        const dec = decodeTil3(raw);
        expect(dec.features.length).toBe(block.features);
        inspectTil3(raw);
        if (key.includes("/13/")) sawZ13Til3 = true;
      }
    }

    expect(sawZ13Til3).toBe(true);
    expect(sawZ14Tpk1).toBe(true);
    expect(sawMotorwayBridge).toBe(true);
    expect(sawAlpinePath).toBe(true);
    expect(sawPeak).toBe(true);
    expect(sawBuilding).toBe(true);
    expect(sawCableCar).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("source-store writes zstd SQLite blobs with TIL3 metadata and feeds display-tiles cleanly", async () => {
  if (!Bun.which("osmium")) return;
  const sourceBin = await findPrebuiltBinary("source-store");
  expect(sourceBin).toBeDefined();

  const dir = await mkdtemp("/tmp/atlas-source-zstd-til3-");
  try {
    const xml = join(dir, "sample.osm");
    const pbf = join(dir, "sample.osm.pbf");
    const sqlite = join(dir, "source.sqlite");
    await Bun.write(
      xml,
      `<osm version="0.6">
        <node id="1" lat="47.140" lon="9.520"><tag k="natural" v="peak"/><tag k="ele" v="2076 m"/><tag k="name" v="Schneeberg"/></node>
        <node id="2" lat="47.142" lon="9.522"><tag k="tourism" v="alpine_hut"/><tag k="name" v="Fischerhütte"/><tag k="ele" v="2049"/></node>
        <node id="3" lat="47.140" lon="9.525"/>
        <node id="4" lat="47.145" lon="9.525"/>
        <node id="5" lat="47.145" lon="9.530"/>
        <node id="6" lat="47.140" lon="9.530"/>
        <way id="10"><nd ref="3"/><nd ref="4"/><nd ref="5"/><nd ref="6"/><nd ref="3"/><tag k="natural" v="glacier"/><tag k="name" v="Pasterze"/></way>
        <way id="11"><nd ref="3"/><nd ref="5"/><tag k="highway" v="motorway"/><tag k="bridge" v="yes"/><tag k="layer" v="1"/><tag k="ref" v="A1"/><tag k="name" v="Westautobahn"/></way>
        <way id="12"><nd ref="4"/><nd ref="6"/><tag k="highway" v="path"/><tag k="sac_scale" v="demanding_alpine_hiking"/><tag k="surface" v="rock"/></way>
      </osm>`,
    );
    expect(await Bun.spawn(["osmium", "cat", xml, "-o", pbf]).exited).toBe(0);

    const proc = Bun.spawn([sourceBin!, pbf, sqlite], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    expect(stderr).toContain("atlas-source-sqlite-v5");

    const db = new Database(sqlite, { readonly: true });
    try {
      const stats = JSON.parse(
        db
          .query<{ json: string }, []>(
            "SELECT json FROM metadata WHERE key='stats'",
          )
          .get()!.json,
      );
      expect(stats.schema).toBe("atlas-source-sqlite-v5");
      expect(stats.blobCodec).toBe("zstd");

      const rows = db
        .query<{ id: string; class: number; data: Uint8Array }, []>(
          "SELECT id, class, data FROM features ORDER BY id",
        )
        .all();
      expect(rows.length).toBeGreaterThanOrEqual(5);
      for (const row of rows) {
        // Every blob written by source-store MUST be zstd-compressed (28 b5 2f fd)
        expect(Array.from(row.data.subarray(0, 4))).toEqual([
          0x28, 0xb5, 0x2f, 0xfd,
        ]);
        const feat = JSON.parse(
          textDecoder.decode(Bun.zstdDecompressSync(row.data)),
        );
        expect(feat.properties.til3).toBeDefined();
      }
    } finally {
      db.close();
    }

    // Feed that zstd source-store straight into streamNativeDisplayTiles -> TPK1 + TIL3 + zstd
    const blocks = new Map<string, Uint8Array>();
    const meta = await streamNativeDisplayTiles({
      sourcePath: sqlite,
      selection: {
        snapshot: "0".repeat(64),
        name: "Source-to-TIL3 E2E",
        polygon: [
          [9.51, 47.13],
          [9.54, 47.13],
          [9.54, 47.15],
          [9.51, 47.15],
        ],
        minZoom: 12,
        maxZoom: 14,
        layers: ["land", "water", "buildings", "roads", "railways", "peaks"],
        profiles: [],
        placeNames: false,
        streetNames: false,
        pois: false,
        search: false,
        reverse: false,
        peaks: false,
        featureKinds: [],
        paddingCells: 0,
        maxBytes: 32 * 1024 ** 2,
      },
      workDir: dir,
      workers: 2,
      signal: new AbortController().signal,
      progress: () => {},
      writer: {
        add: async (b) => {
          blocks.set(b.key, new Uint8Array(b.bytes));
        },
      },
    });
    expect(meta.tiles).toBeGreaterThan(0);
    expect([...blocks.keys()].some((k) => k.includes("/14/p/"))).toBe(true);

    let sawGlacier = false;
    let sawAlpineHut = false;
    let sawSacT5 = false;
    for (const [key, zbytes] of blocks) {
      const raw = Bun.zstdDecompressSync(zbytes);
      const payloads = key.includes("/p/")
        ? decodeTpk1(raw).tiles.map((t) => t.payload)
        : [raw];
      for (const p of payloads) {
        for (const f of decodeTil3(p).features) {
          if (f.layerClass === 0 && f.subclass === 9) sawGlacier = true;
          if (f.layerClass === 6 && f.subclass === 5 && f.eleM === 2049)
            sawAlpineHut = true;
          if (f.layerClass === 4 && f.subclass === 6 && f.gradeRank === 5)
            sawSacT5 = true;
        }
      }
    }
    expect(sawGlacier).toBe(true);
    expect(sawAlpineHut).toBe(true);
    expect(sawSacT5).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
