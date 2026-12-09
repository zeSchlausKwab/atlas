import { describe, expect, test } from "bun:test";
import {
  HEADER_SIZE,
  decodeIndex,
  parseHeader,
  sha256,
  type Manifest,
} from "../packages/format/src/index";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import {
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  encodeTil3,
  encodeTpk1,
} from "../packages/format/src/tiles";
import { decodeFam1, decompressDirectoryBlob } from "../packages/format/src/merkle";
import {
  OCEAN_SOLID_LEAVES_KEY,
  decodeOceanSolidLeaves,
  encodeOceanSolidLeaves,
} from "../packages/renderer/src/ocean-leaves";
import { CoveredTiles } from "../packages/renderer/src/composition-plan";
import {
  V4CatalogReader,
  type V4CatalogOffer,
} from "../apps/android/viewer/v4-reader";

/** Simulate `atlas-peer` HostStore: index all FAM1, PAG1, and payload blobs by SHA-256 directly from a v4 `.atlas`. */
async function indexV4ArchiveToBlobStore(archive: Uint8Array): Promise<{
  offer: V4CatalogOffer;
  blobs: Map<string, Uint8Array>;
}> {
  const header = parseHeader(archive.subarray(0, HEADER_SIZE));
  const index = await decodeIndex(
    header,
    archive.subarray(header.indexOffset, header.fileLength),
  );
  const blobs = new Map<string, Uint8Array>();

  // Index payload blocks (root + paged)
  const addBlock = (offset: number, length: number, hash: string) => {
    blobs.set(
      hash,
      archive.slice(HEADER_SIZE + offset, HEADER_SIZE + offset + length),
    );
  };
  for (const b of index.blocks) addBlock(b.offset, b.length, b.hash);
  for (const page of index.pages) {
    const pageStored = archive.subarray(
      HEADER_SIZE + page.offset,
      HEADER_SIZE + page.offset + page.length,
    );
    const pageRaw = await decompressDirectoryBlob(
      pageStored,
      page.codec ?? "zstd",
    );
    const pageBlocks = JSON.parse(new TextDecoder().decode(pageRaw)) as Array<{
      offset: number;
      length: number;
      hash: string;
    }>;
    for (const b of pageBlocks) addBlock(b.offset, b.length, b.hash);
  }

  // Index FAM1 and PAG1 blobs for every family
  for (const fam of index.families) {
    const famStored = archive.slice(
      HEADER_SIZE + fam.directoryRootOffset,
      HEADER_SIZE + fam.directoryRootOffset + fam.directoryRootLength,
    );
    expect(await sha256(famStored)).toBe(fam.directoryRootHash);
    blobs.set(fam.directoryRootHash, famStored);

    const famRaw = await decompressDirectoryBlob(
      famStored,
      fam.directoryRootCodec,
    );
    const famRoot = decodeFam1(famRaw);
    const totalPag = famRoot.pages.reduce((s, p) => s + p.pageBlobLength, 0);
    let cursor = fam.directoryRootOffset - totalPag;
    for (const p of famRoot.pages) {
      const pagStored = archive.slice(
        HEADER_SIZE + cursor,
        HEADER_SIZE + cursor + p.pageBlobLength,
      );
      expect(await sha256(pagStored)).toBe(p.pageBlobHash);
      blobs.set(p.pageBlobHash, pagStored);
      cursor += p.pageBlobLength;
    }
  }

  const offer: V4CatalogOffer = {
    id: "test-v4-ocean",
    formatVersion: 4,
    url: `atlas-v4://${index.manifest.snapshot}`,
    bytes: archive.byteLength,
    manifest: index.manifest,
    families: index.families.map((f) => ({
      id: f.id,
      schema: f.schema,
      merkleRoot: f.merkleRoot,
      directoryRootHash: f.directoryRootHash,
      directoryRootLength: f.directoryRootLength,
      directoryRootCodec: f.directoryRootCodec,
      blockPrefix: f.blockPrefix,
      encoding: f.encoding,
      coverage: f.coverage,
      bytes: f.bytes,
      blockCount: f.blockCount,
      ...(f.tilePack ? { tilePack: f.tilePack } : {}),
    })),
  };
  return { offer, blobs };
}

function makeWaterTile(): Uint8Array {
  return encodeTil3([
    {
      layerClass: TIL3_LAYER_CLASS.WATER,
      subclass: TIL3_SUBCLASS.water.OCEAN,
      geometry: 3,
      parts: [
        [
          [0, 0],
          [65535, 0],
          [65535, 65535],
          [0, 65535],
          [0, 0],
        ],
      ],
    },
  ]);
}

describe("V4CatalogReader (pure ATLAS v4 hash-addressed reader)", () => {
  test("reads TIL3, TPK1 z14, OSL1 ocean/solid-leaves, and labels/places via FAM1 -> PAG1 -> payload", async () => {
    const waterTileZ4 = makeWaterTile();
    const waterTileZ14 = makeWaterTile();
    const tpk1 = encodeTpk1(
      [{ dx: 2, dy: 3, bytes: waterTileZ14 }],
      4,
    );
    const osl1 = encodeOceanSolidLeaves([{ z: 4, x: 7, y: 5 }]);
    const placesJson = new TextEncoder().encode(
      JSON.stringify([
        {
          name: "La Rochelle",
          kind: "city",
          coordinates: [-1.15, 46.16],
          population: 77000,
        },
      ]),
    );

    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "Test Ocean + Labels v4",
      source: {
        url: "fixture://ocean",
        sha256: "0".repeat(64),
        attribution: "© OpenStreetMap contributors · ODbL",
      },
      bounds: [-10, 40, 10, 52],
      minZoom: 0,
      maxZoom: 14,
      features: 2,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "ocean-basemap", "map-labels"],
      limitations: [],
      tileLayers: ["water"],
      labelZoom: 12,
      tilePack: { minZoom: 14, packSize: 4 },
    };

    const blocks: InputBlock[] = [
      {
        key: "tile/water/4/7/5",
        bytes: waterTileZ4,
        features: 1,
        z: 4,
        x: 7,
        y: 5,
      },
      {
        key: "tile/water/14/p/2000/1400",
        bytes: tpk1,
        features: 1,
        z: 14,
        x: 2000,
        y: 1400,
      },
      {
        key: OCEAN_SOLID_LEAVES_KEY,
        bytes: osl1,
        features: 1,
      },
      {
        key: "labels/places",
        bytes: placesJson,
        features: 1,
      },
    ];

    const archive = await encodePackage(manifest, blocks, {
      version: 4,
      codec: "zstd",
    });
    const { offer, blobs } = await indexV4ArchiveToBlobStore(archive);

    const fetchedHashes: string[] = [];
    const reader = new V4CatalogReader(
      offer,
      async (hash, signal) => {
        signal.throwIfAborted();
        fetchedHashes.push(hash);
        const bytes = blobs.get(hash);
        if (!bytes) throw new Error(`Missing blob ${hash}`);
        return bytes;
      },
      { purposes: ["map", "labels"] },
    );

    // 0 bytes fetched at construction time.
    expect(fetchedHashes.length).toBe(0);
    expect(reader.hasBlock(OCEAN_SOLID_LEAVES_KEY)).toBe(true);
    expect(reader.hasBlock("labels/places")).toBe(true);
    expect(reader.tilePackSize("water")).toBe(4);

    // CoveredTiles delegates hasBlock() cleanly for TileScheduler OSL1 preloading.
    const covered = new CoveredTiles(reader.asAtlasReader());
    expect(covered.hasBlock(OCEAN_SOLID_LEAVES_KEY)).toBe(true);

    // tilesCached reports incomplete before FAM1/PAG1 are fetched.
    const before = reader.tilesCached(4, 7, 7, 5, 5, ["water"]);
    expect(before.complete).toBe(false);
    expect(before.blocks).toEqual([]);

    // tiles() fetches FAM1 + PAG1 and returns matching TIL3 descriptor.
    const z4Blocks = await reader.tiles(4, 7, 7, 5, 5, ["water"]);
    expect(z4Blocks.map((b) => b.key)).toEqual(["tile/water/4/7/5"]);
    const after = reader.tilesCached(4, 7, 7, 5, 5, ["water"]);
    expect(after.complete).toBe(true);
    expect(after.blocks.map((b) => b.key)).toEqual(["tile/water/4/7/5"]);

    // Fetch and verify decompressed TIL3 payload.
    const decodedZ4 = await reader.block("tile/water/4/7/5");
    expect(decodedZ4).toEqual(waterTileZ4);

    // Packed z14 TPK1 lookup returns packed block AND individual block() unpacks transparently.
    const z14Blocks = await reader.tiles(14, 8002, 8002, 5603, 5603, ["water"]);
    expect(z14Blocks.map((b) => b.key)).toEqual(["tile/water/14/p/2000/1400"]);
    const unpackedZ14 = await reader.block("tile/water/14/8002/5603");
    expect(unpackedZ14).toEqual(waterTileZ14);

    // OSL1 solid leaves block loads via ocean family root PAG1.
    const decodedOsl = decodeOceanSolidLeaves(
      await reader.block(OCEAN_SOLID_LEAVES_KEY),
    );
    expect(decodedOsl).toEqual([{ z: 4, x: 7, y: 5 }]);

    // labels/places loads via labels family root PAG1.
    const decodedPlaces = JSON.parse(
      new TextDecoder().decode(await reader.block("labels/places")),
    );
    expect(decodedPlaces[0].name).toBe("La Rochelle");

    // Second read of same block hits DecodedCache without re-fetching.
    const prevRequests = reader.requests;
    const cachedZ4 = await reader.block("tile/water/4/7/5");
    expect(cachedZ4).toEqual(waterTileZ4);
    expect(reader.requests).toBe(prevRequests);
    expect(reader.cacheHits).toBeGreaterThan(0);

    reader.dispose();
  });

  test("rejects tampered FAM1 or payload blobs", async () => {
    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "Tamper Test",
      source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
      bounds: [0, 0, 1, 1],
      minZoom: 0,
      maxZoom: 4,
      features: 1,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering"],
      limitations: [],
      tileLayers: ["water"],
    };
    const archive = await encodePackage(
      manifest,
      [{ key: "tile/water/2/2/1", bytes: makeWaterTile(), features: 1, z: 2, x: 2, y: 1 }],
      { version: 4, codec: "zstd" },
    );
    const { offer, blobs } = await indexV4ArchiveToBlobStore(archive);

    // Corrupt one byte of FAM1 blob -> must fail SHA-256 integrity check.
    const famHash = offer.families[0]!.directoryRootHash;
    const tampered = new Uint8Array(blobs.get(famHash)!);
    tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
    blobs.set(famHash, tampered);

    const reader = new V4CatalogReader(offer, async (h) => blobs.get(h)!);
    await expect(reader.tiles(2, 2, 2, 1, 1, ["water"])).rejects.toThrow(
      /Integrity check failed/,
    );
    reader.dispose();
  });
});
