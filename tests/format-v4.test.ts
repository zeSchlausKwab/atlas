import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import {
  FORMAT_VERSION,
  HEADER_FLAG_GZIP_INDEX,
  HEADER_FLAG_ZSTD_INDEX,
  HEADER_SIZE,
  LEGACY_FORMAT_VERSION,
  decodeIndex,
  encodeHeader,
  parseHeader,
  sha256,
  spatialAddress,
  type Block,
  type Manifest,
} from "../packages/format/src/index";
import {
  DEFAULT_ZSTD_LEVEL,
  isZstdFrame,
  zstdCompress,
  zstdDecompress,
  zstdDecompressPure,
} from "../packages/format/src/zstd";
import {
  buildFamilyMerkle,
  bytesToHex,
  computeLeafHash,
  computePag1ContentHash,
  decodeFam1,
  decodePag1,
  verifyFam1MerkleRoot,
} from "../packages/format/src/merkle";
import {
  TIL3_ATTR,
  TIL3_SUBCLASS,
  decodeTil3,
  decodeTpk1,
  encodeTil3,
  encodeTpk1,
  extractTpk1Tile,
  splitTile,
  tileRecords,
  transcodeTil3ToTil2,
} from "../packages/format/src/tiles";
import { encodePackage, gzipBytes } from "../packages/format/src/writer";
import { AtlasReader, FileSource, type ByteSource } from "../packages/format/src/reader";
import { ContentAddressedCache, DecodedCache } from "../packages/format/src/cache";
import { BrowserBlockStore } from "../packages/format/src/store";
import { StreamWriter } from "../packages/cli/src/stream-writer";
import { inflateDisplaySource } from "../packages/cli/src/display-source";
import {
  decodeDisplayTile,
  prepareTileForWebGL2,
  unpackDisplayTilePack,
} from "../packages/renderer/src/til3-decoder";
import { TileScheduler, type TileRequest } from "../packages/renderer/src/tile-scheduler";

const toHex = (b: Uint8Array) =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) =>
  new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

function baseManifest(
  overrides: Partial<Omit<Manifest, "snapshot">> = {},
): Omit<Manifest, "snapshot"> {
  return {
    format: "atlas",
    version: 1,
    name: "ATLAS v4 Fixture",
    source: { url: "fixture", sha256: "a".repeat(64), attribution: "Test" },
    bounds: [9, 47, 17, 49],
    minZoom: 8,
    maxZoom: 16,
    features: 0,
    peaks: 0,
    places: [],
    capabilities: ["vector-rendering"],
    limitations: [],
    tileLayers: ["roads", "buildings"],
    ...overrides,
  };
}

// ============================================================================
// 1. ATLAS001 v4 Header + Dual-Read v3 Compatibility
// ============================================================================
describe("ATLAS001 v4 header & v3 dual-read", () => {
  test("encodes v4 zstd header by default and rejects invalid versions/flags", async () => {
    const h = encodeHeader(HEADER_SIZE + 100, HEADER_SIZE + 250);
    const parsed = parseHeader(h);
    expect(parsed.version).toBe(FORMAT_VERSION);
    expect(parsed.version).toBe(4);
    expect(parsed.flags).toBe(HEADER_FLAG_ZSTD_INDEX);
    expect(parsed.indexOffset).toBe(HEADER_SIZE + 100);
    expect(parsed.fileLength).toBe(HEADER_SIZE + 250);

    // Mutually exclusive gzip + zstd flags rejected
    expect(() =>
      encodeHeader(
        HEADER_SIZE + 100,
        HEADER_SIZE + 250,
        HEADER_FLAG_GZIP_INDEX | HEADER_FLAG_ZSTD_INDEX,
      ),
    ).toThrow("flags");
    const bothFlags = h.slice();
    new DataView(bothFlags.buffer).setUint32(12, 3, true);
    expect(() => parseHeader(bothFlags)).toThrow("flags");

    // Unknown flag bit rejected
    const unknownFlag = h.slice();
    new DataView(unknownFlag.buffer).setUint32(12, 4, true);
    expect(() => parseHeader(unknownFlag)).toThrow("flags");

    // v3 header rejects HEADER_FLAG_ZSTD_INDEX
    expect(() =>
      encodeHeader(
        HEADER_SIZE + 100,
        HEADER_SIZE + 250,
        HEADER_FLAG_ZSTD_INDEX,
        LEGACY_FORMAT_VERSION,
      ),
    ).toThrow("flags");
    const v3WithZstd = h.slice();
    new DataView(v3WithZstd.buffer).setUint32(8, 3, true);
    new DataView(v3WithZstd.buffer).setUint32(12, HEADER_FLAG_ZSTD_INDEX, true);
    expect(() => parseHeader(v3WithZstd)).toThrow("flags");

    // Unsupported versions rejected
    for (const v of [0, 1, 2, 5, 99]) {
      const bad = h.slice();
      new DataView(bad.buffer).setUint32(8, v, true);
      expect(() => parseHeader(bad)).toThrow("version");
    }
  });

  test("AtlasReader dual-reads legacy v3 gzip archives and v4 zstd/gzip/raw archives", async () => {
    const payload = new TextEncoder().encode(
      JSON.stringify([
        { id: "p1", name: "Grossglockner", coordinates: [12.69, 47.07], elevation: 3798 },
      ]),
    );
    const m = baseManifest({
      capabilities: ["peak-query", "vector-rendering"],
      tileLayers: ["roads"],
      peaks: 1,
    });
    const rawTile = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.PRIMARY,
        geometry: 2,
        parts: [[[10, 20], [30, 40]]],
      },
    ]);
    const gzTile = await gzipBytes(rawTile);
    const zstdTile = zstdCompress(rawTile, DEFAULT_ZSTD_LEVEL);

    // Legacy v3 archive (gzip index, gzip page, gzip block)
    const v3Bytes = await encodePackage(
      m,
      [
        { key: "query/peaks", bytes: payload, features: 1 },
        {
          key: "tile/roads/10/548/360",
          bytes: gzTile,
          codec: "gzip",
          rawLength: rawTile.length,
          features: 1,
        },
      ],
      { version: 3, codec: "gzip" },
    );
    const v3Reader = await new AtlasReader(new FileSource(new Blob([v3Bytes]))).open();
    expect(v3Reader.index.header.version).toBe(3);
    expect(v3Reader.index.header.flags).toBe(HEADER_FLAG_GZIP_INDEX);
    expect(v3Reader.index.families).toEqual([]);
    expect((await v3Reader.highestPeak()).peak?.name).toBe("Grossglockner");
    expect(await v3Reader.block("tile/roads/10/548/360")).toEqual(rawTile);
    v3Reader.dispose();

    // v4 archive with zstd index, zstd page, zstd block + FAM1/PAG1
    const v4Bytes = await encodePackage(m, [
      { key: "query/peaks", bytes: payload, features: 1 },
      {
        key: "tile/roads/10/548/360",
        bytes: zstdTile,
        codec: "zstd",
        rawLength: rawTile.length,
        features: 1,
      },
    ]);
    const v4Reader = await new AtlasReader(new FileSource(new Blob([v4Bytes]))).open();
    expect(v4Reader.index.header.version).toBe(4);
    expect(v4Reader.index.header.flags).toBe(HEADER_FLAG_ZSTD_INDEX);
    expect(v4Reader.index.families.length).toBeGreaterThanOrEqual(2);
    expect((await v4Reader.highestPeak()).peak?.name).toBe("Grossglockner");
    expect(await v4Reader.block("tile/roads/10/548/360")).toEqual(rawTile);
    v4Reader.dispose();

    // v4 archive with uncompressed footer
    const v4RawFooter = await encodePackage(
      m,
      [{ key: "query/peaks", bytes: payload, features: 1 }],
      { compressIndex: false },
    );
    const rRaw = await new AtlasReader(new FileSource(new Blob([v4RawFooter]))).open();
    expect(rRaw.index.header.version).toBe(4);
    expect(rRaw.index.header.flags).toBe(0);
    expect((await rRaw.highestPeak()).peak?.name).toBe("Grossglockner");
    rRaw.dispose();
  });
});

// ============================================================================
// 2. Zstandard Codec (Bun + Browser-Safe Pure-TS RFC 8878 Decoder)
// ============================================================================
describe("Zstandard codec (Bun + pure-TS browser decoder)", () => {
  test("pure-TS RFC 8878 decoder matches Bun zstd across levels and payload shapes", () => {
    const enc = new TextEncoder();
    const payloads: Uint8Array<ArrayBuffer>[] = [
      new Uint8Array(0),
      Uint8Array.of(0x7f),
      new Uint8Array(40_000).fill(0x55), // RLE block
      enc.encode("ATLAS v4 zstd test payload with repeated tokens tokens tokens"),
      enc.encode(
        JSON.stringify(
          Array.from({ length: 500 }, (_, i) => ({
            key: `tile/roads/14/p/${2000 + i}/${1400 + (i % 17)}`,
            hash: i.toString(16).padStart(64, "0"),
          })),
        ),
      ),
      new Uint8Array(260_000).map((_, i) =>
        i % 900 < 600 ? (i & 31) + 48 : (i * 1103515245) & 0xff,
      ),
      crypto.getRandomValues(new Uint8Array(12_000)),
    ];
    for (const level of [1, 3, 6, 12, 19]) {
      for (const raw of payloads) {
        const comp = zstdCompress(raw, level);
        expect(isZstdFrame(comp)).toBe(true);
        expect(zstdDecompressPure(comp, raw.length, true)).toEqual(raw);
        expect(zstdDecompress(comp, raw.length, true)).toEqual(raw);
      }
    }
  });

  test("enforces max output size cap, exact size, and XXH64 content checksum", () => {
    const raw = new Uint8Array(4096).fill(65);
    const comp = zstdCompress(raw, 6);
    expect(() => zstdDecompressPure(comp, 1024)).toThrow("exceeds limit");
    expect(() => zstdDecompress(comp, 1024)).toThrow("exceeds limit");
    expect(() => zstdDecompressPure(comp, 4095, true)).toThrow();
    expect(() => zstdDecompress(comp, 4095, true)).toThrow();

    // Valid zstd frame with content checksum (empty payload: XXH64("", 0) low32 = 0x51d8e999)
    const goodChecksum = new Uint8Array([
      0x28, 0xb5, 0x2f, 0xfd, 0x24, 0x00, 0x01, 0x00, 0x00, 0x99, 0xe9, 0xd8,
      0x51,
    ]);
    expect(zstdDecompressPure(goodChecksum, 64)).toEqual(new Uint8Array(0));
    const badChecksum = goodChecksum.slice();
    badChecksum[badChecksum.length - 1]! ^= 1;
    expect(() => zstdDecompressPure(badChecksum, 64)).toThrow("checksum");
  });

  test("inflateDisplaySource transparently inflates both zstd and gzip feature blobs", () => {
    const sample = new TextEncoder().encode('{"type":"Feature","properties":{}}');
    expect(inflateDisplaySource(zstdCompress(sample, 6), "way/1")).toEqual(
      sample,
    );
    expect(
      new Uint8Array(inflateDisplaySource(Bun.gzipSync(sample), "way/2")),
    ).toEqual(sample);
  });
});

// ============================================================================
// 3. Deterministic Offset-Free Family-Rooted Merkle Trees (FAM1 + PAG1)
// ============================================================================
describe("Family-rooted Merkle trees (FAM1/PAG1) & offset independence", () => {
  test("matches canonical locked FAM1/PAG1/leafHash/merkleRoot test vectors byte-for-byte", async () => {
    const raw1 = new TextEncoder().encode("TIL3_SAMPLE_Z10");
    const raw2 = new TextEncoder().encode("TPK1_SAMPLE_Z14_RAW");
    const stored2 = zstdCompress(raw2, 6);
    const hash1 = await sha256(raw1);
    const hash2 = await sha256(stored2);

    expect(
      bytesToHex(
        await computeLeafHash({
          key: "tile/roads/10/558/355",
          storedLength: raw1.length,
          hash: hash1,
        }),
      ),
    ).toBe("c3e3b2a982a12d036577b47f761807d073b9efd9668cf387f754fd1487a35d77");
    expect(
      bytesToHex(
        await computeLeafHash({
          key: "tile/roads/14/p/2232/1420",
          codec: "zstd",
          rawLength: raw2.length,
          storedLength: stored2.length,
          hash: hash2,
        }),
      ),
    ).toBe("18a80eb675001b72fc9e6f6d885a2ac19defe03ee4ae31d4c6899e003e1953ab");

    const built = await buildFamilyMerkle({
      familyId: "tile:roads",
      schemaId: "atlas/tile",
      schemaVersion: 1,
      blocks: [
        {
          key: "tile/roads/10/558/355",
          length: raw1.length,
          hash: hash1,
          features: 3,
          z: 10,
          x: 558,
          y: 355,
        },
        {
          key: "tile/roads/14/p/2232/1420",
          codec: "zstd",
          rawLength: raw2.length,
          length: stored2.length,
          hash: hash2,
          features: 7,
          z: 14,
          x: 2232,
          y: 1420,
        },
      ],
      resolveSpatial: spatialAddress,
      pageSize: 32,
      codec: "zstd",
    });

    expect(built.merkleRoot).toBe(
      "173cc7216cf69f3bda3b3e02f5ae83a617053e48b312e636a81c1bec0ac03ade",
    );
    expect(built.directoryRootHash).toBe(
      "2ecd4b4650f34f9bc6b25ba4387104bf3c7968e5bc19f56f938f6d984a4b91a3",
    );
    const decodedFam = decodeFam1(zstdDecompressPure(built.fam1Bytes, 65536));
    expect(await verifyFam1MerkleRoot(decodedFam, built.merkleRoot)).toBe(true);
    for (let i = 0; i < decodedFam.pages.length; i++) {
      const ref = decodedFam.pages[i]!;
      const pagRaw = zstdDecompressPure(
        built.pag1Blobs[i]!,
        ref.pageRawLength,
        true,
      );
      const pag = decodePag1(pagRaw);
      expect(await computePag1ContentHash(pag)).toBe(ref.pageContentHash);
    }
  });

  test("two archives with different sibling families, names, and offsets yield identical merkleRoot, FAM1, and PAG1 hashes", async () => {
    const roadTile1 = zstdCompress(
      encodeTil3([
        {
          layerClass: 3,
          subclass: TIL3_SUBCLASS.roads.MOTORWAY,
          geometry: 2,
          attrFlags: TIL3_ATTR.IS_BRIDGE | TIL3_ATTR.IS_ONEWAY,
          zLayer: 1,
          name: "Westautobahn",
          ref: "A1",
          parts: [[[100, 200], [500, 600]]],
        },
      ]),
      6,
    );
    const roadTile2 = zstdCompress(
      encodeTil3([
        {
          layerClass: 4,
          subclass: TIL3_SUBCLASS.paths.ALPINE_PATH,
          geometry: 2,
          attrFlags: TIL3_ATTR.IS_UNPAVED,
          gradeRank: 5,
          parts: [[[1000, 1000], [1050, 980]]],
        },
      ]),
      6,
    );
    const sharedRoads = [
      {
        key: "tile/roads/10/558/355",
        bytes: roadTile1,
        codec: "zstd" as const,
        rawLength: zstdDecompress(roadTile1, 65536).length,
        features: 1,
      },
      {
        key: "tile/roads/11/1116/710",
        bytes: roadTile2,
        codec: "zstd" as const,
        rawLength: zstdDecompress(roadTile2, 65536).length,
        features: 1,
      },
    ];

    // Hoster A: display-only archive with only tile:roads
    const archiveA = await encodePackage(
      baseManifest({
        name: "Hoster A Display Only",
        tileLayers: ["roads"],
        capabilities: ["vector-rendering"],
      }),
      sharedRoads,
    );

    // Hoster B: full-stack archive with huge extra sibling families BEFORE tile:roads (shifts every byte offset!)
    const archiveB = await encodePackage(
      baseManifest({
        name: "Hoster B Full Stack",
        tileLayers: ["water", "roads", "buildings"],
        capabilities: ["vector-rendering", "peak-query"],
        peaks: 1,
      }),
      [
        {
          key: "query/peaks",
          bytes: new TextEncoder().encode(
            JSON.stringify([
              { id: "n1", name: "Peak", coordinates: [14, 47], elevation: 2500 },
            ]),
          ),
          features: 1,
        },
        {
          key: "tile/water/10/558/355",
          bytes: new Uint8Array(4096).fill(0x22),
          features: 1,
        },
        // Add shared roads in reverse order too — Merkle tree MUST be insertion-order independent!
        sharedRoads[1]!,
        sharedRoads[0]!,
        {
          key: "tile/buildings/13/4464/2840",
          bytes: new Uint8Array(2048).fill(0x33),
          features: 1,
        },
      ],
    );

    const readerA = await new AtlasReader(new FileSource(new Blob([archiveA]))).open();
    const readerB = await new AtlasReader(new FileSource(new Blob([archiveB]))).open();
    try {
      const famA = readerA.family("tile:roads")!;
      const famB = readerB.family("tile:roads")!;
      expect(famA).toBeDefined();
      expect(famB).toBeDefined();
      // Physical offsets MUST differ because of sibling families, yet Merkle + wire roots MUST be byte-identical!
      expect(famA.directoryRootOffset).not.toBe(famB.directoryRootOffset);
      expect(famA.merkleRoot).toBe(famB.merkleRoot);
      expect(famA.directoryRootHash).toBe(famB.directoryRootHash);
      expect(famA.directoryRootLength).toBe(famB.directoryRootLength);
      expect(famA.bytes).toBe(famB.bytes);
      expect(famA.blockCount).toBe(famB.blockCount);

      const rootA = await readerA.readFamilyRoot("tile:roads");
      const rootB = await readerB.readFamilyRoot("tile:roads");
      expect(rootA).toEqual(rootB);
      expect(rootA.pages.length).toBe(2);
      for (let i = 0; i < rootA.pages.length; i++) {
        const pagA = await readerA.readFamilyPage("tile:roads", i, rootA);
        const pagB = await readerB.readFamilyPage("tile:roads", i, rootB);
        expect(pagA).toEqual(pagB);
      }

      // Tampering with 1 bit in FAM1 or PAG1 fails integrity check explicitly!
      const badFam = archiveA.slice();
      badFam[HEADER_SIZE + famA.directoryRootOffset + 2] ^= 1;
      const badFamReader = await new AtlasReader(
        new FileSource(new Blob([badFam])),
      ).open();
      await expect(badFamReader.readFamilyRoot("tile:roads")).rejects.toThrow(
        "FAM1 integrity",
      );
      badFamReader.dispose();

      const totalPagBytes = rootA.pages.reduce(
        (n, p) => n + p.pageBlobLength,
        0,
      );
      const badPag = archiveA.slice();
      badPag[HEADER_SIZE + famA.directoryRootOffset - totalPagBytes + 2] ^= 1;
      const badPagReader = await new AtlasReader(
        new FileSource(new Blob([badPag])),
      ).open();
      await expect(
        badPagReader.readFamilyPage("tile:roads", 0, rootA),
      ).rejects.toThrow("PAG1 integrity");
      badPagReader.dispose();
    } finally {
      readerA.dispose();
      readerB.dispose();
    }
  });

  test("StreamWriter emits byte-identical merkleRoot, FAM1, and PAG1 hashes as encodePackage", async () => {
    const dir = await mkdtemp("/tmp/atlas-v4-parity-");
    const m = baseManifest({
      tileLayers: ["roads"],
      capabilities: ["vector-rendering", "peak-query"],
      peaks: 1,
    });
    const t0 = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.SECONDARY,
        geometry: 2,
        parts: [[[10, 10], [200, 200]]],
      },
    ]);
    const t0z = zstdCompress(t0, 6);
    const peaksBytes = new TextEncoder().encode("[]");
    const inputs = [
      { key: "query/peaks", bytes: peaksBytes, features: 0 },
      {
        key: "tile/roads/10/558/355",
        bytes: t0z,
        codec: "zstd" as const,
        rawLength: t0.length,
        features: 1,
      },
    ];
    try {
      const memBytes = await encodePackage(m, inputs);
      const outPath = dir + "/stream.atlas";
      const sw = await new StreamWriter(outPath, 10 * 1024 * 1024).open();
      for (const inp of inputs) {
        await sw.add(inp, { compress: false });
      }
      await sw.finish(m);

      const memReader = await new AtlasReader(
        new FileSource(new Blob([memBytes])),
      ).open();
      const streamReader = await new AtlasReader(
        new FileSource(Bun.file(outPath)),
      ).open();

      expect(streamReader.index.header.version).toBe(4);
      expect(streamReader.index.header.flags).toBe(HEADER_FLAG_ZSTD_INDEX);
      expect(streamReader.index.families.length).toBe(
        memReader.index.families.length,
      );
      for (const fam of memReader.index.families) {
        const sFam = streamReader.family(fam.id)!;
        expect(sFam.merkleRoot).toBe(fam.merkleRoot);
        expect(sFam.directoryRootHash).toBe(fam.directoryRootHash);
        expect(sFam.bytes).toBe(fam.bytes);
        expect(sFam.blockCount).toBe(fam.blockCount);
        const r1 = await memReader.readFamilyRoot(fam.id);
        const r2 = await streamReader.readFamilyRoot(fam.id);
        expect(r2).toEqual(r1);
      }
      memReader.dispose();
      streamReader.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 4. Content-Addressed sha256-Keyed Client Cache Across Revisions
// ============================================================================
describe("Content-addressed sha256-keyed LRU cache reuse across revisions", () => {
  test("shared DecodedCache and content-addressed store reuse unchanged blocks across revisions with zero transfer", async () => {
    const tiles = Array.from({ length: 10 }, (_, i) => {
      const raw = encodeTil3([
        {
          layerClass: 3,
          subclass: TIL3_SUBCLASS.roads.RESIDENTIAL,
          geometry: 2,
          name: `Street ${i}`,
          parts: [[[i * 100, 100], [i * 100 + 50, 200]]],
        },
      ]);
      const comp = zstdCompress(raw, 6);
      return {
        key: `tile/roads/12/2230/${1420 + i}`,
        raw,
        bytes: comp,
        codec: "zstd" as const,
        rawLength: raw.length,
        features: 1,
      };
    });

    const m1 = baseManifest({ name: "Rev 1 (2026-10)", tileLayers: ["roads"] });
    const rev1Bytes = await encodePackage(m1, tiles);

    // Revision 2: 9 of 10 tiles unchanged (different file offsets because of new prefix block + modified tile #0!)
    const modRaw = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.PRIMARY,
        geometry: 2,
        name: "Modified Street 0",
        parts: [[[10, 10], [900, 900]]],
      },
    ]);
    const modComp = zstdCompress(modRaw, 6);
    const m2 = baseManifest({
      name: "Rev 2 (2026-11)",
      tileLayers: ["roads"],
      capabilities: ["vector-rendering", "peak-query"],
      peaks: 0,
    });
    const rev2Bytes = await encodePackage(m2, [
      { key: "query/peaks", bytes: new TextEncoder().encode("[]"), features: 0 },
      {
        key: tiles[0]!.key,
        bytes: modComp,
        codec: "zstd" as const,
        rawLength: modRaw.length,
        features: 1,
      },
      ...tiles.slice(1),
    ]);

    // 4a. Shared RAM DecodedCache reuse across revisions
    const sharedRam = new DecodedCache();
    const r1 = await new AtlasReader(new FileSource(new Blob([rev1Bytes])), undefined, {
      decodedCache: sharedRam,
    }).open();
    for (const t of tiles) {
      expect(await r1.block(t.key)).toEqual(t.raw);
    }
    const rev1Snap = r1.index.manifest.snapshot;
    r1.dispose(); // Must NOT wipe sharedRam!
    expect(sharedRam.size).toBeGreaterThanOrEqual(10);

    const rev2TransferredKeys: string[] = [];
    const r2 = await new AtlasReader(
      new FileSource(new Blob([rev2Bytes])),
      (e) => {
        if (!e.cached && e.key.startsWith("tile/")) rev2TransferredKeys.push(e.key);
      },
      { decodedCache: sharedRam },
    ).open();
    expect(r2.index.manifest.snapshot).not.toBe(rev1Snap);
    for (let i = 0; i < tiles.length; i++) {
      const got = await r2.block(tiles[i]!.key);
      expect(got).toEqual(i === 0 ? modRaw : tiles[i]!.raw);
    }
    // ONLY the 1 modified tile transferred over the wire; 9 unchanged tiles were instant sha256 RAM hits!
    expect(rev2TransferredKeys).toEqual([tiles[0]!.key]);
    r2.dispose();

    // 4b. Content-addressed persistent BlockStore reuse (cold RAM cache, warm sha256 store!)
    const hashStore = new Map<string, Uint8Array>();
    const contentStore = {
      available: true,
      getIndex: async () => undefined,
      putIndex: async () => {},
      get: async (_snap: string, b: Block) => hashStore.get(b.hash),
      put: async (_snap: string, b: Block, bytes: Uint8Array) => {
        hashStore.set(b.hash, bytes);
      },
      keys: async () => [],
    };
    const p1 = await new AtlasReader(
      new FileSource(new Blob([rev1Bytes])),
      undefined,
      { store: contentStore },
    ).open();
    for (const t of tiles) await p1.block(t.key);
    p1.dispose();

    const p2NetTiles: string[] = [];
    const p2 = await new AtlasReader(
      new FileSource(new Blob([rev2Bytes])),
      (e) => {
        if (!e.cached && e.key.startsWith("tile/")) p2NetTiles.push(e.key);
      },
      { store: contentStore },
    ).open();
    for (let i = 0; i < tiles.length; i++) {
      expect(await p2.block(tiles[i]!.key)).toEqual(
        i === 0 ? modRaw : tiles[i]!.raw,
      );
    }
    expect(p2NetTiles).toEqual([tiles[0]!.key]);
    p2.dispose();

    // 4c. Standalone ContentAddressedCache LRU eviction check
    const cac = new ContentAddressedCache(10);
    cac.set("a".repeat(64), new Uint8Array(6));
    cac.set("b".repeat(64), new Uint8Array(4));
    expect(cac.get("a".repeat(64))?.length).toBe(6);
    cac.set("c".repeat(64), new Uint8Array(4)); // Evicts b, keeps a & c
    expect(cac.has("a".repeat(64))).toBe(true);
    expect(cac.has("b".repeat(64))).toBe(false);
    expect(cac.has("c".repeat(64))).toBe(true);
  });

  test("chunks non-spatial family root blocks at 256 entries in strict UTF-8 pageKey order", async () => {
    const blocks = await Promise.all(
      Array.from({ length: 600 }, async (_, i) => {
        const bytes = new TextEncoder().encode(`item-${i}`);
        return {
          key: `query/item-${String(i).padStart(4, "0")}`,
          length: bytes.length,
          hash: await sha256(bytes),
          features: 1,
        };
      }),
    );
    const built = await buildFamilyMerkle({
      familyId: "query",
      schemaId: "atlas/query",
      schemaVersion: 1,
      blocks,
      resolveSpatial: spatialAddress,
      pageSize: 32,
      codec: "zstd",
    });
    expect(built.blockCount).toBe(600);
    expect(built.fam1Root.pages.map((p) => p.pageKey)).toEqual([
      "root/query/0",
      "root/query/1",
      "root/query/2",
    ]);
    expect(built.fam1Root.pages.map((p) => p.blockCount)).toEqual([256, 256, 88]);
    expect(await verifyFam1MerkleRoot(built.fam1Root, built.merkleRoot)).toBe(true);
  });
});

// ============================================================================
// 5. TIL3 + TPK1 Wire Parity with Rust (docs/FORMAT-V4.md §4.2-4.4)
// ============================================================================
describe("TIL3 & TPK1 binary codec + Rust wire parity", () => {
  // Exact hex vectors from crates/osm-import/src/til3.rs (#234)
  const RUST_TIL3_A =
    "54494c3303000300000003000000020041310a005363686e6565626572670c00576573746175746f6261686e0201034000000001000000000000000000b9001e000504000000e803d007c8010000ac02c701ab020301022500010401000300000001000000030000006400f401c00263e0030006010100000004010002000000000000001c080100000000800040";
  const RUST_TIL3_B =
    "54494c3300000100000004060210000004010002000000a00fa00f63a001";
  const RUST_TPK1 = "54504b310442008e0000001e000000" + RUST_TIL3_A + RUST_TIL3_B;
  const RUST_TPK1_ZSTD6 =
    "28b52ffd20bbb5040002081e298055690cd303d4244318e2515071e076081a4fa86ddbfde838aa7244ebad230e198646df4ada9652a6199f14a568d0c8556306073d5d466fe869270396ece97284e6aa263dbaf9fc08400bf0bbc0d39cf3af3655cb2e8cb25daecd02231726158841a8650f328152acbf6fc2c1b0fee9cfbc7054e361050a004815b23a206231acb85809496e5aae5890a8f23b8e1e5f6e0c";

  test("matches Rust crates/osm-import/src/til3.rs TIL3, TPK1, and zstd(L6) vectors byte-for-byte", () => {
    // Provide features out of order to verify canonical (layerClass, subclass, osmId) sorting!
    const til3A = encodeTil3([
      {
        layerClass: 6,
        subclass: 1,
        geometry: 1,
        gradeRank: 4,
        name: "Schneeberg",
        elevationMeters: 2076,
        osmId: 99,
        parts: [[[32768, 16384]]],
      },
      {
        layerClass: 3,
        subclass: 1,
        geometry: 2,
        attrFlags:
          TIL3_ATTR.IS_BRIDGE | TIL3_ATTR.IS_ONEWAY | TIL3_ATTR.IS_PAVED,
        zLayer: 1,
        gradeRank: 4,
        name: "Westautobahn",
        ref: "A1",
        osmId: 42,
        parts: [[[100, 500], [260, 450], [500, 450]]],
      },
      {
        layerClass: 2,
        subclass: 1,
        geometry: 3,
        attrFlags: TIL3_ATTR.IS_LIT,
        zLayer: 0,
        gradeRank: 0,
        buildingHeight: { heightDm: 185, minHeightDm: 30, source: 5 },
        osmId: 10,
        parts: [[[1000, 2000], [1100, 2000], [1100, 2150], [1000, 2000]]],
      },
    ]);
    const til3B = encodeTil3([
      {
        layerClass: 4,
        subclass: 6,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_UNPAVED,
        zLayer: 0,
        gradeRank: 4,
        parts: [[[4000, 4000], [3950, 4080]]],
      },
    ]);
    const tpk1 = encodeTpk1(
      [
        { dx: 2, dy: 1, bytes: til3B },
        { dx: 1, dy: 0, bytes: til3A },
      ],
      4,
    );
    const zstd6 = zstdCompress(tpk1, 6);

    expect(toHex(til3A)).toBe(RUST_TIL3_A);
    expect(toHex(til3B)).toBe(RUST_TIL3_B);
    expect(toHex(tpk1)).toBe(RUST_TPK1);
    expect(toHex(zstd6)).toBe(RUST_TPK1_ZSTD6);

    // Pure-TS browser zstd decode of Rust's zstd(L6) frame
    const rawPack = zstdDecompressPure(fromHex(RUST_TPK1_ZSTD6), 1024);
    expect(toHex(rawPack)).toBe(RUST_TPK1);
    const pack = decodeTpk1(rawPack);
    expect(pack.packSize).toBe(4);
    expect(pack.presenceMask).toBe(0x0042n);
    expect(extractTpk1Tile(rawPack, 1, 0)).toEqual(til3A);
    expect(extractTpk1Tile(rawPack, 2, 1)).toEqual(til3B);
    expect(extractTpk1Tile(rawPack, 0, 0)).toBeUndefined();

    const decA = decodeTil3(til3A);
    expect(decA.strings).toEqual(["A1", "Schneeberg", "Westautobahn"]);
    expect(decA.features).toHaveLength(3);
    expect(decA.features[0]!.buildingHeight).toEqual({
      heightDm: 185,
      minHeightDm: 30,
      source: 5,
    });
    expect(decA.features[1]!.name).toBe("Westautobahn");
    expect(decA.features[1]!.ref).toBe("A1");
    expect(decA.features[2]!.elevationMeters).toBe(2076);

    // splitTile + tileRecords work on TIL3 and zstd-wrapped TPK1 too
    const split = splitTile(til3A);
    expect(split.map((s) => s.layer)).toEqual(["buildings", "roads", "peaks"]);
    expect([...tileRecords(fromHex(RUST_TPK1_ZSTD6))]).toHaveLength(4);
  });

  test("rejects malformed TIL3/TPK1 payloads and supports 8x8 packs", () => {
    // Unknown flags / trailing bytes
    const valid = fromHex(RUST_TIL3_B);
    const badFlags = valid.slice();
    badFlags[4] = 0x80;
    expect(() => decodeTil3(badFlags)).toThrow("flags");
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    expect(() => decodeTil3(trailing)).toThrow("Trailing");

    // Zero presence mask rejected in TPK1
    expect(() => decodeTpk1(new Uint8Array([0x54, 0x50, 0x4b, 0x31, 4, 0, 0]))).toThrow(
      "zero",
    );

    // 8x8 TPK1 pack with high bit (dx=7, dy=7 -> bit 63)
    const pack8 = encodeTpk1(
      [
        { dx: 0, dy: 0, bytes: valid },
        { dx: 7, dy: 7, bytes: valid },
      ],
      8,
    );
    const dec8 = decodeTpk1(pack8);
    expect(dec8.packSize).toBe(8);
    expect(dec8.presenceMask).toBe((1n << 63n) | 1n);
    expect(extractTpk1Tile(pack8, 7, 7)).toEqual(valid);

    // Negative zLayer (tunnel) and negative / unknown peak elevation round-trip losslessly
    const edgeTil3 = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.TRUNK,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_TUNNEL,
        zLayer: -3,
        parts: [[[60000, 60000], [100, 100]]], // large negative zigzag deltas
      },
      {
        layerClass: 6,
        subclass: TIL3_SUBCLASS.peaks.SADDLE,
        geometry: 1,
        elevationMeters: -430,
        osmId: 1,
        parts: [[[1000, 2000]]],
      },
      {
        layerClass: 6,
        subclass: TIL3_SUBCLASS.peaks.VIEWPOINT,
        geometry: 1,
        osmId: 2,
        parts: [[[3000, 4000]]],
      },
    ]);
    const decEdge = decodeTil3(edgeTil3);
    expect(decEdge.features[0]!.zLayer).toBe(-3);
    expect(Array.from(decEdge.features[0]!.parts[0]!)).toEqual([60000, 60000, 100, 100]);
    expect(decEdge.features[1]!.elevationMeters).toBe(-430);
    expect(decEdge.features[2]!.elevationMeters).toBeUndefined();
    expect(encodeTil3(decEdge.features, { sort: false })).toEqual(edgeTil3);
  });

  test("AtlasReader transparently serves individual z14-16 tiles from TPK1 4x4 packs with 1 fetch per square", async () => {
    const t00 = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.TERTIARY,
        geometry: 2,
        name: "Tile 0,0",
        parts: [[[10, 10], [20, 20]]],
      },
    ]);
    const t32 = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.RESIDENTIAL,
        geometry: 2,
        name: "Tile 3,2",
        parts: [[[30, 30], [40, 40]]],
      },
    ]);
    const packRaw = encodeTpk1(
      [
        { dx: 0, dy: 0, bytes: t00 },
        { dx: 3, dy: 2, bytes: t32 },
      ],
      4,
    );
    const packZstd = zstdCompress(packRaw, 6);
    const m = baseManifest({
      tileLayers: ["roads"],
      tilePack: { minZoom: 14, packSize: 4 },
    });
    const pkg = await encodePackage(m, [
      {
        key: "tile/roads/14/p/2155/1435",
        bytes: packZstd,
        codec: "zstd",
        rawLength: packRaw.length,
        features: 2,
      },
    ]);

    const reads: string[] = [];
    const reader = await new AtlasReader(
      new FileSource(new Blob([pkg])),
      (e) => {
        if (!e.cached) reads.push(e.key);
      },
    ).open();
    try {
      const fam = reader.family("tile:roads")!;
      expect(fam.tilePack).toEqual({ minZoom: 14, packSize: 4 });
      const famRoot = await reader.readFamilyRoot("tile:roads");
      expect(famRoot.tilePack).toEqual({ minZoom: 14, packSize: 4 });
      expect(famRoot.pages[0]!.pageKind).toBe(2); // PAGE_KIND_SPATIAL_PACKED

      // Querying z14 tile coords resolves the covering TPK1 pack
      const listed = await reader.tiles(14, 8620, 8623, 5740, 5743, ["roads"]);
      expect(listed.map((b) => b.key)).toEqual(["tile/roads/14/p/2155/1435"]);

      // Transparent single-tile reads unpack from the cached 4x4 pack (only ONE pack fetch!)
      const got00 = await reader.block("tile/roads/14/8620/5740");
      const got32 = await reader.block("tile/roads/14/8623/5742");
      expect(got00).toEqual(t00);
      expect(got32).toEqual(t32);
      expect(reads.filter((k) => k.startsWith("tile/"))).toEqual([
        "tile/roads/14/p/2155/1435",
      ]);

      // Absent slot in presence_mask fails explicitly
      await expect(reader.block("tile/roads/14/8621/5741")).rejects.toThrow(
        "not present",
      );
    } finally {
      reader.dispose();
    }
  });
});

// ============================================================================
// 6. Renderer TIL3 + TPK1 Decoding & TileScheduler Integration
// ============================================================================
describe("Renderer TIL3 + TPK1 decoder and TileScheduler pack expansion", () => {
  test("decodeDisplayTile preserves legacy visualClass while exposing rich TIL3 fields and transcodes cleanly to TIL2", () => {
    const til3 = encodeTil3([
      {
        layerClass: 0,
        subclass: TIL3_SUBCLASS.land.GLACIER,
        geometry: 3,
        parts: [[[0, 0], [100, 0], [100, 100], [0, 0]]],
      },
      {
        layerClass: 2,
        subclass: TIL3_SUBCLASS.buildings.ALPINE_HUT,
        geometry: 3,
        attrFlags: TIL3_ATTR.IS_LIT,
        name: "Fischerhütte",
        buildingHeight: { heightDm: 125, minHeightDm: 0, source: 1 },
        parts: [[[10, 10], [20, 10], [20, 20], [10, 10]]],
      },
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.MOTORWAY,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_BRIDGE | TIL3_ATTR.IS_TOLL | TIL3_ATTR.IS_ONEWAY,
        zLayer: 2,
        gradeRank: 5,
        name: "Südautobahn",
        ref: "A2",
        parts: [[[0, 100], [65535, 100]]],
      },
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.RESIDENTIAL,
        geometry: 2,
        parts: [[[0, 200], [500, 200]]],
      },
      {
        layerClass: 4,
        subclass: TIL3_SUBCLASS.paths.ALPINE_PATH,
        geometry: 2,
        attrFlags: TIL3_ATTR.IS_UNPAVED,
        gradeRank: 4,
        parts: [[[100, 300], [200, 350]]],
      },
      {
        layerClass: 5,
        subclass: TIL3_SUBCLASS.rail.FUNICULAR,
        geometry: 2,
        parts: [[[10, 400], [90, 400]]],
      },
      {
        layerClass: 6,
        subclass: TIL3_SUBCLASS.peaks.PEAK,
        geometry: 1,
        name: "Klosterwappen",
        elevationMeters: 2076,
        parts: [[[500, 500]]],
      },
    ]);

    const decoded = decodeDisplayTile(til3);
    expect(decoded.codec).toBe("TIL3");
    expect(decoded.features.map((f) => f.visualClass)).toEqual([0, 2, 3, 4, 5, 6, 7]);
    expect(decoded.features[0]!.subclass).toBe(TIL3_SUBCLASS.land.GLACIER);
    expect(decoded.features[1]!.height).toEqual({ height: 12.5, minHeight: 0, source: 1 });
    expect(decoded.features[2]!.attributes.bridge).toBe(true);
    expect(decoded.features[2]!.attributes.toll).toBe(true);
    expect(decoded.features[2]!.attributes.oneway).toBe(true);
    expect(decoded.features[2]!.zLayer).toBe(2);
    expect(decoded.features[2]!.ref).toBe("A2");
    expect(decoded.features[4]!.attributes.unpaved).toBe(true);
    expect(decoded.features[6]!.elevationMeters).toBe(2076);

    // Transcode TIL3 -> TIL2 for legacy WebGL2 WASM mesher preserves exact classes & heights
    const til2 = prepareTileForWebGL2(til3);
    const recs = [...tileRecords(til2)];
    expect(recs.map((r) => r.class)).toEqual([0, 2, 3, 4, 5, 6, 7]);
    expect(recs[1]!.height).toEqual({ height: 12.5, minHeight: 0, source: 1 });

    // decodeDisplayTile also accepts TIL2 directly
    const decodedTil2 = decodeDisplayTile(til2);
    expect(decodedTil2.codec).toBe("TIL2");
    expect(decodedTil2.features.map((f) => f.visualClass)).toEqual([0, 2, 3, 4, 5, 6, 7]);
  });

  test("TileScheduler unpacks TPK1 4x4 packs once and uploads individual TIL3 child tiles at exact (z,x,y)", async () => {
    const t0 = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.PRIMARY,
        geometry: 2,
        parts: [[[10, 10], [200, 200]]],
      },
    ]);
    const t1 = encodeTil3([
      {
        layerClass: 3,
        subclass: TIL3_SUBCLASS.roads.SECONDARY,
        geometry: 2,
        parts: [[[20, 20], [300, 300]]],
      },
    ]);
    const packRaw = encodeTpk1(
      [
        { dx: 0, dy: 0, bytes: t0 },
        { dx: 1, dy: 0, bytes: t1 },
      ],
      4,
    );
    const unpackedCheck = unpackDisplayTilePack(packRaw, "roads", 14, 10, 20);
    expect(unpackedCheck.map((t) => t.key)).toEqual([
      "tile/roads/14/40/80",
      "tile/roads/14/41/80",
    ]);

    const packBlock: Block = {
      key: "tile/roads/14/p/10/20",
      z: 14,
      x: 10,
      y: 20,
      offset: 0,
      length: packRaw.length,
      hash: await sha256(packRaw),
      features: 2,
    };
    const packFetches: string[] = [];
    const reader = {
      tilesCached: () => ({ complete: true, blocks: [packBlock] }),
      tiles: async () => [packBlock],
      block: async (key: string) => {
        packFetches.push(key);
        if (key === packBlock.key) return packRaw;
        throw new Error(`Unexpected read: ${key}`);
      },
    } as unknown as AtlasReader;

    const uploaded: Array<{ key: string; z: number; x: number; y: number; bytes: Uint8Array }> = [];
    let shown: string[] = [];
    const scheduler = new TileScheduler(
      reader,
      {
        prepare: async (_b, raw) => prepareTileForWebGL2(raw),
        upload: (b, bytes) => {
          uploaded.push({ key: b.key, z: b.z!, x: b.x!, y: b.y!, bytes });
          return bytes.length;
        },
        remove: () => {},
        show: (keys) => {
          shown = keys;
        },
      },
      () => {},
      (e) => {
        throw new Error(e);
      },
    );

    const n = 2 ** 14;
    const req: TileRequest = {
      range: [14, 40, 41, 80, 80],
      layers: ["roads"],
      bounds: [40 / n, 80 / n, 42 / n, 81 / n],
    };
    for (let i = 0; i < 6; i++) {
      scheduler.update(req);
      await new Promise((r) => setTimeout(r, 0));
    }

    expect(packFetches).toEqual(["tile/roads/14/p/10/20"]);
    expect(uploaded.map((u) => `${u.key}@${u.z}/${u.x}/${u.y}`).sort()).toEqual([
      "tile/roads/14/40/80@14/40/80",
      "tile/roads/14/41/80@14/41/80",
    ]);
    expect(shown.sort()).toEqual([
      "tile/roads/14/40/80",
      "tile/roads/14/41/80",
    ]);
    // Every uploaded payload was cleanly normalized to TIL2 for WebGL2 WASM
    for (const u of uploaded) {
      expect([...tileRecords(u.bytes)]).toHaveLength(1);
    }
    scheduler.destroy();
  });
});

// ============================================================================
// 7. BrowserBlockStore Content-Addressed Reuse Across Snapshots
// ============================================================================
describe("BrowserBlockStore content-addressed sha256 persistence", () => {
  let restoreIdb: (() => void) | undefined;
  afterEach(() => {
    restoreIdb?.();
    restoreIdb = undefined;
  });

  test("reuses cached blocks across two different snapshots by sha256 hash", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    const stores = new Map<string, Map<string, unknown>>([
      ["data", new Map()],
      ["meta", new Map()],
      ["indexes", new Map()],
    ]);
    const makeReq = <T>(val: T) => {
      const req: any = { result: val, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    };
    const makeStore = (name: string) => ({
      indexNames: { contains: () => true },
      createIndex() {},
      get: (k: string) => makeReq(stores.get(name)!.get(k)),
      put: (v: unknown, k: string) => {
        stores.get(name)!.set(k, v);
        return makeReq(k);
      },
      delete: (k: string) => {
        stores.get(name)!.delete(k);
        return makeReq(undefined);
      },
      clear: () => {
        stores.get(name)!.clear();
        return makeReq(undefined);
      },
      openCursor: () => {
        const entries = [...stores.get(name)!.entries()];
        let idx = 0;
        const req: any = { result: null, onsuccess: null, onerror: null };
        const step = () =>
          queueMicrotask(() => {
            if (idx >= entries.length) {
              req.result = null;
              req.onsuccess?.({ target: req });
              return;
            }
            const [primaryKey, value] = entries[idx]!;
            req.result = {
              primaryKey,
              value,
              continue: () => {
                idx++;
                step();
              },
            };
            req.onsuccess?.({ target: req });
          });
        step();
        return req;
      },
      index: () => ({
        getAll: () => makeReq([...stores.get(name)!.values()]),
        openCursor: () => makeReq(null),
      }),
    });
    const dbObj: any = {
      objectStoreNames: { contains: (s: string) => stores.has(s) },
      createObjectStore: (s: string) => makeStore(s),
      close() {},
      transaction: (_names: string | string[]) => {
        const tx: any = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (s: string) => makeStore(s),
        };
        setTimeout(() => tx.oncomplete?.(), 0);
        return tx;
      },
    };
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: {
        open: () => {
          const req: any = { result: dbObj, onsuccess: null, onupgradeneeded: null };
          queueMicrotask(() => req.onsuccess?.({ target: req }));
          return req;
        },
      },
    });
    restoreIdb = () => {
      if (previous) Object.defineProperty(globalThis, "indexedDB", previous);
      else Reflect.deleteProperty(globalThis, "indexedDB");
    };

    const store = new BrowserBlockStore(1024 * 1024, { touchDebounceMs: 5 });
    const bytes = zstdCompress(new TextEncoder().encode("immutable tile"), 6);
    const hash = await sha256(bytes);
    const blockRev1: Block = {
      key: "tile/roads/10/1/2",
      offset: 100,
      length: bytes.length,
      hash,
      features: 1,
      codec: "zstd",
      rawLength: 14,
    };
    const blockRev2: Block = {
      ...blockRev1,
      offset: 987654, // Shifted offset in next monthly revision!
    };

    await store.put("snapshot-2026-10", blockRev1, bytes);
    await store.flush();

    // Lookup under completely different snapshot and offset hits by sha256!
    expect(await store.get("snapshot-2026-11", blockRev2)).toEqual(bytes);
    expect(await store.getByHash(hash)).toEqual(bytes);
  });
});
