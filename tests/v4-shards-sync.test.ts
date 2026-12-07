import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fromHex } from "@hashtree/core";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import {
  MAP_LAYERS,
  TRANSPORT_MODES,
  type Manifest,
} from "../packages/format/src/index";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { TIL3_SUBCLASS, encodeTil3 } from "../packages/format/src/tiles";
import { DEFAULT_ZSTD_LEVEL, zstdCompress } from "../packages/format/src/zstd";
import {
  ROOT_MANIFEST_KIND,
  ROOT_MANIFEST_TAG_T,
  buildRootManifestFromFamilies,
  extractAdvertisedFamiliesFromOfferEvent,
  matchTrustedPeerRoots,
  signRootManifest,
  verifyRootManifestEvent,
  type PeerAdvertisedFamily,
  type RootManifestContent,
} from "../packages/format/src/root-manifest";
import { StreamWriter } from "../packages/cli/src/stream-writer";
import {
  CANONICAL_ROUTING_PADDING_CELLS,
  CANONICAL_SHARD_ZOOM,
  buildCanonicalShardRecipe,
  canonicalZ5Selection,
  isCanonicalZ5ShardId,
  nostrTagToShardId,
  parseShardId,
  parseZ5ShardId,
  shardBounds,
  shardId,
  shardIdToNostrTag,
  shardPolygon,
  shardsForBounds,
} from "../packages/provisioning/src/shards";
import { validateSelectionScope } from "../packages/provisioning/src/selection";
import {
  merkleSyncArchive,
  openV4ArchiveBlobIndex,
  remoteTargetsFromFamilies,
  remoteTargetsFromRootManifest,
} from "../packages/acquisition/src/merkle-sync";
import {
  coveringZ5Tiles,
  parseAnnouncement,
} from "../packages/hashtree/src/discovery";
import { MapDiscovery } from "../apps/server/discovery";
import { FipsHosting } from "../apps/server/fips-hosting";
import { MapAccessStore } from "../apps/server/map-access";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeTil3Block(
  layer: "roads" | "buildings" | "land" | "water",
  z: number,
  x: number,
  y: number,
  seed: number,
): InputBlock {
  const layerClass =
    layer === "land" ? 0 : layer === "water" ? 1 : layer === "buildings" ? 2 : 3;
  const subclass =
    layer === "roads"
      ? TIL3_SUBCLASS.roads.PRIMARY
      : layer === "buildings"
        ? TIL3_SUBCLASS.buildings.RESIDENTIAL
        : layer === "water"
          ? TIL3_SUBCLASS.water.LAKE
          : TIL3_SUBCLASS.land.FOREST;
  const x0 = (seed * 37) % 40000;
  const y0 = (seed * 53) % 40000;
  const raw = encodeTil3([
    {
      layerClass,
      subclass,
      geometry: layer === "roads" ? 2 : 3,
      attrFlags: 0,
      zLayer: 0,
      gradeRank: 1,
      name: `${layer}-feature-${seed}`,
      ref: layer === "roads" ? `B${(seed % 99) + 1}` : undefined,
      ...(layer === "buildings"
        ? { heightDm: 120 + (seed % 50), minHeightDm: 0, heightSource: 1 }
        : {}),
      parts:
        layer === "roads"
          ? [
              [
                [x0, y0],
                [x0 + 1000, y0 + 500],
                [x0 + 2000, y0 + 1200],
              ],
            ]
          : [
              [
                [x0, y0],
                [x0 + 1500, y0],
                [x0 + 1500, y0 + 1500],
                [x0, y0 + 1500],
                [x0, y0],
              ],
            ],
    },
  ]);
  const stored = zstdCompress(raw, DEFAULT_ZSTD_LEVEL);
  return {
    key: `tile/${layer}/${z}/${x}/${y}`,
    bytes: stored,
    codec: "zstd",
    rawLength: raw.byteLength,
    features: 1,
    z,
    x,
    y,
  };
}

function shardFixtureManifest(
  shard: string,
  overrides: Partial<Omit<Manifest, "snapshot">> = {},
): Omit<Manifest, "snapshot"> {
  const { z, x, y } = parseZ5ShardId(shard);
  return {
    format: "atlas",
    version: 1,
    name: `Shard ${shard}`,
    shard,
    source: {
      url: "https://planet.openstreetmap.org/pbf/planet-2026-12-01.osm.pbf",
      sha256: "a".repeat(64),
      attribution: "OpenStreetMap contributors",
      extraction: {
        bounds: shardBounds(z, x, y),
        strategy: "canonical-z5",
        sourceDate: "2026-12-01",
      },
    },
    bounds: shardBounds(z, x, y),
    minZoom: 5,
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
// 1. Canonical z5 Shard Grid Math & Deterministic Recipe Builder
// ============================================================================
describe("Canonical z5 shard grid & recipe builder", () => {
  test("shardId, parseShardId, parseZ5ShardId, and Nostr tag conversions enforce strict formatting", () => {
    expect(shardId(5, 17, 11)).toBe("z5/17/11");
    expect(parseShardId("z5/17/11")).toEqual({ z: 5, x: 17, y: 11 });
    expect(parseZ5ShardId("z5/0/31")).toEqual({ z: 5, x: 0, y: 31 });
    expect(isCanonicalZ5ShardId("z5/17/11")).toBe(true);
    expect(isCanonicalZ5ShardId("z5/0/0")).toBe(true);
    expect(isCanonicalZ5ShardId("z5/31/31")).toBe(true);

    expect(shardIdToNostrTag("z5/17/11")).toBe("atlas-z5-17-11");
    expect(nostrTagToShardId("atlas-z5-17-11")).toBe("z5/17/11");
    expect(nostrTagToShardId("atlas-z5-32-11")).toBeNull();
    expect(nostrTagToShardId("atlas-z5-01-11")).toBeNull();

    for (const bad of [
      "z5/32/0",
      "z5/0/32",
      "z5/-1/0",
      "z05/17/11",
      "z5/01/11",
      "z4/1/1",
      "5/17/11",
      "z5/17/11/extra",
      "",
    ]) {
      expect(isCanonicalZ5ShardId(bad)).toBe(false);
      expect(() => parseZ5ShardId(bad)).toThrow();
    }
    expect(() => shardId(5, 32, 0)).toThrow();
    expect(() => shardId(25, 0, 0)).toThrow();
  });

  test("shardBounds & shardsForBounds roundtrip cleanly without boundary spillover and match coveringZ5Tiles", () => {
    const viennaCell = shardBounds(5, 17, 11);
    expect(viennaCell[0]).toBeCloseTo(11.25, 10);
    expect(viennaCell[2]).toBeCloseTo(22.5, 10);
    expect(viennaCell[1]).toBeCloseTo(40.979898069620134, 10);
    expect(viennaCell[3]).toBeCloseTo(48.92249926375824, 10);

    // Every single corner/edge/interior z5 cell round-trips to ONLY itself.
    for (const [x, y] of [
      [0, 0],
      [31, 0],
      [0, 31],
      [31, 31],
      [16, 16],
      [17, 11],
    ] as const) {
      expect(shardsForBounds(shardBounds(5, x, y))).toEqual([shardId(5, x, y)]);
    }

    // Vienna bbox -> single canonical z5 shard
    expect(shardsForBounds([16.18, 48.11, 16.58, 48.33])).toEqual(["z5/17/11"]);

    // DACH bbox -> exact 2x2 z5 grid in deterministic (x asc, y asc) order
    expect(shardsForBounds([5.9, 45.8, 17.2, 55.1])).toEqual([
      "z5/16/10",
      "z5/16/11",
      "z5/17/10",
      "z5/17/11",
    ]);

    // Antimeridian crossing bbox -> wraps across x=31 and x=0 cleanly
    expect(shardsForBounds([175, -20, -175, 20])).toEqual([
      "z5/0/14",
      "z5/0/15",
      "z5/0/16",
      "z5/0/17",
      "z5/31/14",
      "z5/31/15",
      "z5/31/16",
      "z5/31/17",
    ]);

    // Parity with packages/hashtree/src/spatial-tags.ts coveringZ5Tiles
    for (const bbox of [
      [16.18, 48.11, 16.58, 48.33] as [number, number, number, number],
      [5.9, 45.8, 17.2, 55.1] as [number, number, number, number],
      [175, -20, -175, 20] as [number, number, number, number],
      [0, 0, 0, 0] as [number, number, number, number],
    ]) {
      const fromShards = shardsForBounds(bbox).map(shardIdToNostrTag).sort();
      const fromSpatial = coveringZ5Tiles(bbox)!;
      expect(fromShards).toEqual(fromSpatial);
    }
  });

  test("canonical z5 PackageSelection recipe enforces paddingCells=1, canonical order, and valid polar polygons", () => {
    const snap = "b".repeat(64);
    const r1 = buildCanonicalShardRecipe({
      shard: "z5/17/11",
      snapshot: snap,
      layers: ["roads", "land", "roads", "buildings"],
      profiles: ["driving", "walking"],
      rasters: ["sentinel2", "aerial-at"],
    });
    const r2 = buildCanonicalShardRecipe({
      shard: { x: 17, y: 11 },
      snapshot: snap,
      layers: ["buildings", "roads", "land"],
      profiles: ["walking", "driving"],
      rasters: ["aerial-at", "sentinel2"],
    });

    expect(r1.shard).toBe("z5/17/11");
    expect(r1.selection.paddingCells).toBe(CANONICAL_ROUTING_PADDING_CELLS);
    expect(r1.selection.paddingCells).toBe(1);
    expect(r1.selection.minZoom).toBe(CANONICAL_SHARD_ZOOM);
    expect(r1.selection.maxZoom).toBe(16);
    expect(r1.selection.layers).toEqual(["land", "buildings", "roads"]);
    expect(r1.selection.profiles).toEqual(["walking", "driving"]);
    expect(r1.selection.rasters).toEqual(["aerial-at", "sentinel2"]);
    expect(r1).toEqual(r2);

    // Rejects non-canonical routing padding
    expect(() =>
      canonicalZ5Selection({
        shard: "z5/17/11",
        snapshot: snap,
        paddingCells: 0,
      }),
    ).toThrow("paddingCells=1");
    expect(() =>
      canonicalZ5Selection({
        shard: "z5/17/11",
        snapshot: snap,
        paddingCells: 2,
      }),
    ).toThrow("paddingCells=1");

    // Passes validateSelectionScope even for extreme polar z5 cells (y=0, y=31)
    for (const polar of ["z5/0/0", "z5/31/31", "z5/17/11"]) {
      const sel = canonicalZ5Selection({ shard: polar, snapshot: snap });
      expect(() =>
        validateSelectionScope(sel, {
          snapshot: snap,
          bounds: [-180, -85.0512, 180, 85.0512],
          minZoom: 0,
          maxZoom: 16,
          available: {
            layers: [...MAP_LAYERS],
            profiles: [...TRANSPORT_MODES],
            featureKinds: [],
            labels: true,
            search: true,
            reverse: true,
            peaks: true,
          },
        }),
      ).not.toThrow();
    }
    expect(shardPolygon(5, 0, 0).every(([, lat]) => Math.abs(lat) <= 85)).toBe(
      true,
    );
  });
});

// ============================================================================
// 2. Cross-Builder z5 Determinism Proof
// ============================================================================
describe("Canonical z5 cross-builder Merkle determinism", () => {
  test("two independent builds with different names, timestamps, sibling families, and writers produce byte-identical merkleRoot, FAM1, and PAG1 hashes", async () => {
    const dir = await makeTempDir("/tmp/atlas-v4-det-");
    const roadsBlocks: InputBlock[] = [];
    const buildingsBlocks: InputBlock[] = [];
    for (let i = 0; i < 16; i++) {
      roadsBlocks.push(makeTil3Block("roads", 10, 544 + (i % 4), 352 + Math.floor(i / 4), i + 1));
      buildingsBlocks.push(
        makeTil3Block("buildings", 12, 2176 + i, 1408 + (i % 3), i + 100),
      );
    }
    const extraWater: InputBlock[] = [
      makeTil3Block("water", 10, 545, 353, 900),
      makeTil3Block("water", 10, 546, 354, 901),
    ];
    const extraLand: InputBlock[] = [
      makeTil3Block("land", 10, 544, 352, 950),
    ];
    const peaksPayload = new TextEncoder().encode(
      JSON.stringify([
        { id: "p1", name: "Schneeberg", coordinates: [15.804, 47.767], elevation: 2076 },
      ]),
    );
    const peaksBlock: InputBlock = {
      key: "query/peaks",
      bytes: zstdCompress(peaksPayload, DEFAULT_ZSTD_LEVEL),
      codec: "zstd",
      rawLength: peaksPayload.byteLength,
      features: 1,
    };

    // Builder A (Hoster A — display-only roads+buildings, timestamp 1, name A, encodePackage)
    const manifestA = shardFixtureManifest("z5/17/11", {
      name: "Hoster A Display Shard",
      source: {
        url: "https://hoster-a.example/planet.pbf",
        sha256: "a".repeat(64),
        attribution: "Hoster A OSM",
        extraction: {
          bounds: shardBounds(5, 17, 11),
          strategy: "canonical-z5",
          sourceDate: "2026-12-01T00:00:00Z",
        },
      },
      tileLayers: ["roads", "buildings"],
    });
    const bytesA = await encodePackage(manifestA, [
      ...roadsBlocks,
      ...buildingsBlocks,
    ]);

    // Builder B (Hoster B — full sibling families + reversed block insertion order + different name/date, StreamWriter)
    const manifestB = shardFixtureManifest("z5/17/11", {
      name: "Hoster B Full Stack Austria Cell",
      source: {
        url: "https://hoster-b.example/mirror/planet.pbf",
        sha256: "a".repeat(64),
        attribution: "Hoster B OSM",
        extraction: {
          bounds: shardBounds(5, 17, 11),
          strategy: "canonical-z5",
          sourceDate: "2026-12-07T19:45:00Z",
        },
      },
      capabilities: ["vector-rendering", "peak-query"],
      tileLayers: ["land", "water", "buildings", "roads"],
      peaks: 1,
    });
    const pathB = join(dir, "hoster-b.atlas");
    const writer = await new StreamWriter(pathB, 64 * 1024 * 1024).open();
    // Insert sibling families first & reverse order of shared blocks to force completely different byte offsets!
    for (const blk of [
      ...extraLand,
      ...extraWater,
      peaksBlock,
      ...[...buildingsBlocks].reverse(),
      ...[...roadsBlocks].reverse(),
    ]) {
      await writer.add(blk, { compress: false });
    }
    await writer.finish(manifestB);
    const bytesB = new Uint8Array(await readFile(pathB));

    const readerA = await new AtlasReader(new FileSource(new Blob([bytesA]))).open();
    const readerB = await new AtlasReader(new FileSource(new Blob([bytesB]))).open();
    try {
      // Archives are completely different files (different size, snapshot, sibling families, offsets)
      expect(readerA.index.manifest.snapshot).not.toBe(
        readerB.index.manifest.snapshot,
      );
      expect(bytesA.byteLength).not.toBe(bytesB.byteLength);

      for (const famId of ["tile:roads", "tile:buildings"] as const) {
        const famA = readerA.family(famId)!;
        const famB = readerB.family(famId)!;
        expect(famA).toBeDefined();
        expect(famB).toBeDefined();
        // Byte offsets inside each file differ!
        expect(famA.directoryRootOffset).not.toBe(famB.directoryRootOffset);
        // Yet merkleRoot AND FAM1 compressed blob hash are 100% IDENTICAL!
        expect(famA.merkleRoot).toBe(famB.merkleRoot);
        expect(famA.directoryRootHash).toBe(famB.directoryRootHash);
        expect(famA.directoryRootLength).toBe(famB.directoryRootLength);
        expect(famA.bytes).toBe(famB.bytes);
        expect(famA.blockCount).toBe(famB.blockCount);

        // And every PAG1 pageBlobHash + pageContentHash inside FAM1 is 100% IDENTICAL!
        const rootA = await readerA.readFamilyRoot(famId);
        const rootB = await readerB.readFamilyRoot(famId);
        expect(rootA).toEqual(rootB);
        for (let i = 0; i < rootA.pages.length; i++) {
          const pagA = await readerA.readFamilyPage(famId, i, rootA);
          const pagB = await readerB.readFamilyPage(famId, i, rootB);
          expect(pagA).toEqual(pagB);
        }
      }
    } finally {
      readerA.dispose();
      readerB.dispose();
    }
  });
});

// ============================================================================
// 3. Signed kind:30065 Root Manifest Sign / Verify / Tamper Resistance
// ============================================================================
describe("Signed kind:30065 snapshot root manifests", () => {
  test("verifies the exact published cross-language TS<->Rust kind:30065 test vector", () => {
    const secret = fromHex("01".repeat(32));
    const pubkey = getPublicKey(secret);
    expect(pubkey).toBe(
      "1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f",
    );
    const vectorEvent = {
      kind: 30065,
      created_at: 1796601600,
      tags: [
        ["d", "atlas-manifest/europe/2026-12"],
        ["t", "atlas-manifest"],
        ["collection", "europe"],
        ["revision", "2026-12"],
        ["v", "4"],
        ["base-world-root", "aa".repeat(32)],
      ],
      content:
        '{"version":4,"collection":"europe","revision":"2026-12","createdAt":1796601600,"baseWorldRoot":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","shards":{"z5/16/11":{"dem:glo30":{"merkleRoot":"7777777777777777777777777777777777777777777777777777777777777777","directoryRootHash":"8888888888888888888888888888888888888888888888888888888888888888","directoryRootLength":320,"directoryRootCodec":"zstd","bytes":9876543,"blockCount":512,"schema":{"id":"atlas/dem","version":1}}},"z5/17/11":{"routing:driving":{"merkleRoot":"3333333333333333333333333333333333333333333333333333333333333333","directoryRootHash":"4444444444444444444444444444444444444444444444444444444444444444","directoryRootLength":256,"directoryRootCodec":"zstd","bytes":4567890,"blockCount":1024,"schema":{"id":"atlas/routing","version":4},"blockPrefix":"routing/driving/","encoding":"rcl4"},"tile:roads":{"merkleRoot":"1111111111111111111111111111111111111111111111111111111111111111","directoryRootHash":"2222222222222222222222222222222222222222222222222222222222222222","directoryRootLength":512,"directoryRootCodec":"zstd","bytes":12345678,"blockCount":4096,"schema":{"id":"atlas/tile","version":1},"blockPrefix":"tile/roads/","encoding":"atlas-vector","tilePack":{"minZoom":14,"packSize":4}},"transit:gtfs":{"merkleRoot":"5555555555555555555555555555555555555555555555555555555555555555","directoryRootHash":"6666666666666666666666666666666666666666666666666666666666666666","directoryRootLength":192,"directoryRootCodec":"zstd","bytes":987654,"blockCount":128,"schema":{"id":"atlas/transit","version":1},"validFrom":"2026-12-01T00:00:00Z","validUntil":"2027-01-31T23:59:59Z"}}}}',
      pubkey:
        "1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f",
      id: "a4575d764446a20be631ec92aaf7bc02f6904bba1537fbae27f6116701d13309",
      sig: "02da5205a55aec982f79266bb1844619f1f45193904467d0b332e85a79551376363facc4a1df1b89496cec14796fa108ad282655e88372325e1429e0b0e88579",
    };

    const verified = verifyRootManifestEvent(vectorEvent, {
      trustedPubkeys: [pubkey],
      now: 1796601600,
    });
    expect(verified.dTag).toBe("atlas-manifest/europe/2026-12");
    expect(verified.manifest.collection).toBe("europe");
    expect(verified.manifest.revision).toBe("2026-12");
    expect(verified.manifest.baseWorldRoot).toBe("aa".repeat(32));
    expect(verified.manifest.shards["z5/17/11"]!["tile:roads"]!.tilePack).toEqual({
      minZoom: 14,
      packSize: 4,
    });
    expect(verified.manifest.shards["z5/17/11"]!["transit:gtfs"]!.validUntil).toBe(
      "2027-01-31T23:59:59Z",
    );
  });

  test("signs, verifies, and strictly rejects tampering, untrusted publishers, and expiry", async () => {
    const curatorKey = generateSecretKey();
    const curatorPubkey = getPublicKey(curatorKey);
    const strangerKey = generateSecretKey();
    const strangerPubkey = getPublicKey(strangerKey);

    const bytes = await encodePackage(shardFixtureManifest("z5/17/11"), [
      makeTil3Block("roads", 10, 544, 352, 1),
      makeTil3Block("buildings", 10, 544, 352, 2),
    ]);
    const reader = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
    const families = reader.index.families;
    reader.dispose();

    const now = 1_796_601_600;
    const content = buildRootManifestFromFamilies({
      collection: "dach",
      revision: "2026-12",
      createdAt: now,
      baseWorldRoot: "cc".repeat(32),
      entries: [{ shard: "z5/17/11", families }],
    });

    const signed = signRootManifest(content, curatorKey, {
      createdAt: now,
      expiration: now + 86400 * 30,
    });
    expect(signed.kind).toBe(ROOT_MANIFEST_KIND);
    expect(signed.tags).toContainEqual(["d", "atlas-manifest/dach/2026-12"]);
    expect(signed.tags).toContainEqual(["t", ROOT_MANIFEST_TAG_T]);

    const verified = verifyRootManifestEvent(signed, {
      trustedPubkeys: [curatorPubkey],
      now: now + 60,
    });
    expect(verified.pubkey).toBe(curatorPubkey);
    expect(verified.expiration).toBe(now + 86400 * 30);

    // 1. Untrusted publisher rejected even with valid BIP-340 signature
    expect(() =>
      verifyRootManifestEvent(signed, {
        trustedPubkeys: [strangerPubkey],
        now,
      }),
    ).toThrow("Untrusted");

    // 2. Tampered merkleRoot inside content fails BIP-340 signature
    const tamperedContent = JSON.parse(JSON.stringify(signed));
    tamperedContent.content = tamperedContent.content.replace(
      families[0]!.merkleRoot,
      "f".repeat(64),
    );
    expect(() =>
      verifyRootManifestEvent(tamperedContent, {
        trustedPubkeys: [curatorPubkey],
        now,
      }),
    ).toThrow("Invalid signed root manifest");

    // 3. Tampered tag fails BIP-340 signature
    const tamperedTag = JSON.parse(JSON.stringify(signed));
    tamperedTag.tags[0][1] = "atlas-manifest/evil/2026-12";
    expect(() =>
      verifyRootManifestEvent(tamperedTag, {
        trustedPubkeys: [curatorPubkey],
        now,
      }),
    ).toThrow("Invalid signed root manifest");

    // 4. Expired manifest rejected after expiration, accepted with ignoreExpiration
    expect(() =>
      verifyRootManifestEvent(signed, {
        trustedPubkeys: [curatorPubkey],
        now: now + 86400 * 30 + 1,
      }),
    ).toThrow("Expired");
    expect(
      verifyRootManifestEvent(signed, {
        trustedPubkeys: [curatorPubkey],
        now: now + 86400 * 30 + 1,
        ignoreExpiration: true,
      }).dTag,
    ).toBe("atlas-manifest/dach/2026-12");

    // 5. Future timestamp beyond skew rejected
    expect(() =>
      verifyRootManifestEvent(signed, {
        trustedPubkeys: [curatorPubkey],
        now: now - 600,
      }),
    ).toThrow("future");

    // 6. Invalid z5 shard key rejected at sign time
    expect(() =>
      signRootManifest(
        {
          ...content,
          shards: { "z4/8/5": content.shards["z5/17/11"]! },
        },
        curatorKey,
      ),
    ).toThrow("Invalid canonical z5 shard key");
  });
});

// ============================================================================
// 4. Trustless Peer Striping Matcher
// ============================================================================
describe("Trustless FIPS peer striping matcher", () => {
  test("pools untrusted peers matching trusted merkleRoots, rejects spoofed roots/directory hashes, and honors viewport & validity windows", () => {
    const trustedKey = generateSecretKey();
    const manifest: RootManifestContent = {
      version: 4,
      collection: "europe",
      revision: "2026-12",
      createdAt: 1_796_601_600,
      shards: {
        "z5/17/11": {
          "tile:roads": {
            merkleRoot: "11".repeat(32),
            directoryRootHash: "22".repeat(32),
            directoryRootLength: 500,
            directoryRootCodec: "zstd",
            bytes: 10_000_000,
            blockCount: 2000,
            schema: { id: "atlas/tile", version: 1 },
          },
          "routing:driving": {
            merkleRoot: "33".repeat(32),
            directoryRootHash: "44".repeat(32),
            directoryRootLength: 300,
            directoryRootCodec: "zstd",
            bytes: 4_000_000,
            blockCount: 800,
            schema: { id: "atlas/routing", version: 4 },
          },
          "transit:gtfs": {
            merkleRoot: "55".repeat(32),
            directoryRootHash: "66".repeat(32),
            directoryRootLength: 200,
            directoryRootCodec: "zstd",
            bytes: 900_000,
            blockCount: 120,
            schema: { id: "atlas/transit", version: 1 },
            validFrom: "2026-12-01T00:00:00Z",
            validUntil: "2026-12-31T23:59:59Z",
          },
        },
        "z5/16/11": {
          "tile:roads": {
            merkleRoot: "99".repeat(32),
            directoryRootHash: "88".repeat(32),
            directoryRootLength: 480,
            directoryRootCodec: "zstd",
            bytes: 8_000_000,
            blockCount: 1600,
            schema: { id: "atlas/tile", version: 1 },
          },
        },
      },
    };
    const verified = verifyRootManifestEvent(
      signRootManifest(manifest, trustedKey),
      { trustedPubkeys: [getPublicKey(trustedKey)], now: 1_796_601_600 },
    );

    const untrustedPeerA = "02" + "a".repeat(64);
    const untrustedPeerB = "03" + "b".repeat(64);
    const untrustedPeerC = "02" + "c".repeat(64);
    const evilPeer1 = "03" + "e".repeat(64);
    const evilPeer2 = "02" + "f".repeat(64);

    const ads: PeerAdvertisedFamily[] = [
      // Peer A (display-only) serves tile:roads for both shards
      {
        peerId: untrustedPeerA,
        shard: "z5/17/11",
        familyId: "tile:roads",
        merkleRoot: "11".repeat(32),
        directoryRootHash: "22".repeat(32),
      },
      // Duplicate ad from Peer A should deduplicate cleanly
      {
        peerId: untrustedPeerA,
        shard: "z5/17/11",
        familyId: "tile:roads",
        merkleRoot: "11".repeat(32),
      },
      {
        peerId: untrustedPeerA,
        shard: "z5/16/11",
        familyId: "tile:roads",
        merkleRoot: "99".repeat(32),
      },
      // Peer B (full-stack) omits shard hint — matched purely by (familyId, merkleRoot)!
      {
        peerId: untrustedPeerB,
        familyId: "tile:roads",
        merkleRoot: "11".repeat(32),
        directoryRootHash: "22".repeat(32),
      },
      {
        peerId: untrustedPeerB,
        familyId: "routing:driving",
        merkleRoot: "33".repeat(32),
        directoryRootHash: "44".repeat(32),
      },
      // Peer C serves transit:gtfs
      {
        peerId: untrustedPeerC,
        shard: "z5/17/11",
        familyId: "transit:gtfs",
        merkleRoot: "55".repeat(32),
        directoryRootHash: "66".repeat(32),
      },
      // Evil1 advertises forged merkleRoot
      {
        peerId: evilPeer1,
        shard: "z5/17/11",
        familyId: "tile:roads",
        merkleRoot: "00".repeat(32),
      },
      // Evil2 advertises right merkleRoot but forged FAM1 directoryRootHash
      {
        peerId: evilPeer2,
        shard: "z5/17/11",
        familyId: "tile:roads",
        merkleRoot: "11".repeat(32),
        directoryRootHash: "ff".repeat(32),
      },
    ];

    // Match within Vienna viewport on 2026-12-15 (inside GTFS validity window)
    const viennaShards = shardsForBounds([16.18, 48.11, 16.58, 48.33]);
    const active = matchTrustedPeerRoots(verified, ads, {
      shards: viennaShards,
      asOf: "2026-12-15T12:00:00Z",
    });

    expect(viennaShards).toEqual(["z5/17/11"]);
    // tile:roads striped across BOTH untrusted Peer A and untrusted Peer B!
    expect(
      active.byShardFamily["z5/17/11#tile:roads"]!.peers.map((p) => p.peerId),
    ).toEqual([untrustedPeerA, untrustedPeerB]);
    expect(
      active.byShardFamily["z5/17/11#routing:driving"]!.peers.map(
        (p) => p.peerId,
      ),
    ).toEqual([untrustedPeerB]);
    expect(
      active.byShardFamily["z5/17/11#transit:gtfs"]!.peers.map((p) => p.peerId),
    ).toEqual([untrustedPeerC]);
    // z5/16/11 excluded by viewport filter
    expect(active.byShardFamily["z5/16/11#tile:roads"]).toBeUndefined();

    // Evil peers strictly rejected with explicit reasons
    expect(
      active.rejected.find((r) => r.advertisement.peerId === evilPeer1)?.reason,
    ).toBe("unknown-root");
    expect(
      active.rejected.find((r) => r.advertisement.peerId === evilPeer2)?.reason,
    ).toBe("directory-root-mismatch");

    // On 2027-01-05 (after GTFS validUntil), transit:gtfs is rejected as expired while roads/routing stay active
    const afterExpiry = matchTrustedPeerRoots(verified, ads, {
      shards: viennaShards,
      asOf: "2027-01-05T00:00:00Z",
    });
    expect(afterExpiry.byShardFamily["z5/17/11#transit:gtfs"]).toBeUndefined();
    expect(
      afterExpiry.rejected.find(
        (r) => r.advertisement.peerId === untrustedPeerC,
      )?.reason,
    ).toBe("expired-family");
    expect(
      afterExpiry.byShardFamily["z5/17/11#tile:roads"]!.peers,
    ).toHaveLength(2);
  });
});

// ============================================================================
// 5. Host-to-Host Merkle Delta-Sync Mirroring (~90% Local Block Reuse)
// ============================================================================
describe("Host-to-host Merkle delta-sync mirroring", () => {
  test("reuses 90% of unchanged blocks locally with 0 network bytes on a 10% monthly revision diff", async () => {
    const dir = await makeTempDir("/tmp/atlas-v4-sync-");
    const month1Path = join(dir, "z5-17-11-2026-11.atlas");
    const month2RemotePath = join(dir, "remote-z5-17-11-2026-12.atlas");
    const month2LocalPath = join(dir, "local-mirror-2026-12.atlas");

    // 100 total blocks: 80 roads tiles across 3 spatial 32x32 pages + 20 buildings tiles
    const month1Blocks: InputBlock[] = [];
    const month2Blocks: InputBlock[] = [];

    for (let i = 0; i < 80; i++) {
      // Spread across multiple 32x32 directory pages (px=68, 69, 70) so untouched PAG1 pages also reuse!
      const x = 2176 + (i % 32) + Math.floor(i / 32) * 32;
      const y = 1408 + (i % 8);
      const b1 = makeTil3Block("roads", 12, x, y, i + 1);
      month1Blocks.push(b1);
      // Modify exactly 10 tiles (10% of total 100 blocks) in page 0 (i = 0..9)
      const b2 =
        i < 10 ? makeTil3Block("roads", 12, x, y, 10_000 + i) : b1;
      month2Blocks.push(b2);
    }
    for (let i = 0; i < 20; i++) {
      // Unchanged sibling family (100% reused: FAM1, PAG1, and all 20 blocks -> 0 network bytes!)
      const b = makeTil3Block("buildings", 12, 2176 + i, 1408, 500 + i);
      month1Blocks.push(b);
      month2Blocks.push(b);
    }

    const m1Manifest = shardFixtureManifest("z5/17/11", {
      name: "Vienna z5/17/11 · 2026-11",
    });
    const m2Manifest = shardFixtureManifest("z5/17/11", {
      name: "Vienna z5/17/11 · 2026-12",
      source: {
        url: "https://planet.openstreetmap.org/pbf/planet-2026-12-01.osm.pbf",
        sha256: "b".repeat(64),
        attribution: "OpenStreetMap contributors",
        extraction: {
          bounds: shardBounds(5, 17, 11),
          strategy: "canonical-z5",
          sourceDate: "2026-12-01",
        },
      },
    });

    await Bun.write(month1Path, await encodePackage(m1Manifest, month1Blocks));
    await Bun.write(
      month2RemotePath,
      await encodePackage(m2Manifest, month2Blocks),
    );

    const remoteStore = await openV4ArchiveBlobIndex(month2RemotePath);
    const fetchedHashes: Array<{ hash: string; kind: string; bytes: number }> = [];
    try {
      const curatorKey = generateSecretKey();
      const rootManifest = buildRootManifestFromFamilies({
        collection: "europe",
        revision: "2026-12",
        createdAt: 1_796_601_600,
        entries: [
          { shard: "z5/17/11", families: remoteStore.index.families },
        ],
      });
      const verifiedManifest = verifyRootManifestEvent(
        signRootManifest(rootManifest, curatorKey),
        { trustedPubkeys: [getPublicKey(curatorKey)], now: 1_796_601_600 },
      );

      const targets = remoteTargetsFromRootManifest(verifiedManifest, "z5/17/11");
      const result = await merkleSyncArchive({
        previousPath: month1Path,
        outputPath: month2LocalPath,
        manifest: m2Manifest,
        families: targets,
        fetchBlob: async (hash, ctx) => {
          const bytes = await remoteStore.readBlob(hash);
          if (bytes) {
            fetchedHashes.push({
              hash,
              kind: ctx.kind,
              bytes: bytes.byteLength,
            });
          }
          return bytes;
        },
      });

      // Exact 90% block reuse (90 local reused, 10 remote fetched)!
      expect(result.reusedBlocks).toBe(90);
      expect(result.fetchedBlocks).toBe(10);
      expect(result.totalBlocks).toBe(100);
      expect(result.outputPath).toBe(month2LocalPath);
      const reuseRatio = result.reusedBytes / result.totalBytes;
      expect(reuseRatio).toBeGreaterThan(0.88);
      expect(reuseRatio).toBeLessThan(0.92);

      // Network payload calls MUST equal exactly the 10 changed blocks!
      const blockFetches = fetchedHashes.filter((f) => f.kind === "block");
      expect(blockFetches).toHaveLength(10);
      expect(blockFetches.reduce((s, f) => s + f.bytes, 0)).toBe(
        result.fetchedBytes,
      );

      // Unchanged tile:buildings FAM1 + PAG1 AND untouched tile:roads PAG1 pages reused locally!
      expect(result.reusedDirectoryBlobs).toBeGreaterThanOrEqual(4);
      // Only changed tile:roads FAM1 + its 1 changed PAG1 page fetched over network!
      expect(result.fetchedDirectoryBlobs).toBe(2);

      // Open mirrored output and verify bit-identical Merkle roots & readable payloads
      const syncedBytes = new Uint8Array(await readFile(month2LocalPath));
      const syncedReader = await new AtlasReader(
        new FileSource(new Blob([syncedBytes])),
      ).open();
      try {
        for (const remoteFam of remoteStore.index.families) {
          const localFam = syncedReader.family(remoteFam.id)!;
          expect(localFam.merkleRoot).toBe(remoteFam.merkleRoot);
          expect(localFam.directoryRootHash).toBe(remoteFam.directoryRootHash);
          expect(localFam.blockCount).toBe(remoteFam.blockCount);
          expect(localFam.bytes).toBe(remoteFam.bytes);
        }
        // Verify both a modified block (i=0) and a locally reused block (i=50) decode cleanly
        const modKey = month2Blocks[0]!.key;
        const reusedKey = month2Blocks[50]!.key;
        expect((await syncedReader.block(modKey)).byteLength).toBe(
          month2Blocks[0]!.rawLength!,
        );
        expect((await syncedReader.block(reusedKey)).byteLength).toBe(
          month2Blocks[50]!.rawLength!,
        );
      } finally {
        syncedReader.dispose();
      }
    } finally {
      await remoteStore.close();
    }
  });

  test("strictly rejects tampered remote blocks and leaves outputPath untouched; supports atomic in-place upgrade", async () => {
    const dir = await makeTempDir("/tmp/atlas-v4-sync-tamper-");
    const prevPath = join(dir, "shard.atlas");
    const remotePath = join(dir, "remote.atlas");
    const outPath = join(dir, "bad-out.atlas");

    const b1 = makeTil3Block("roads", 10, 544, 352, 1);
    const b2Old = makeTil3Block("roads", 10, 545, 352, 2);
    const b2New = makeTil3Block("roads", 10, 545, 352, 999);
    const m = shardFixtureManifest("z5/17/11", { tileLayers: ["roads"] });

    await Bun.write(prevPath, await encodePackage(m, [b1, b2Old]));
    await Bun.write(remotePath, await encodePackage(m, [b1, b2New]));

    const remoteStore = await openV4ArchiveBlobIndex(remotePath);
    const targets = remoteTargetsFromFamilies(remoteStore.index.families);
    try {
      // Tamper with the fetched remote block byte -> MUST fail SHA-256 verification!
      await expect(
        merkleSyncArchive({
          previousPath: prevPath,
          outputPath: outPath,
          manifest: m,
          families: targets,
          fetchBlob: async (hash, ctx) => {
            const bytes = await remoteStore.readBlob(hash);
            if (!bytes) return null;
            if (ctx.kind === "block") {
              const corrupted = bytes.slice();
              corrupted[0] = (corrupted[0]! ^ 0xff) & 0xff;
              return corrupted;
            }
            return bytes;
          },
        }),
      ).rejects.toThrow("SHA-256 verification failed");
      expect(await Bun.file(outPath).exists()).toBe(false);

      // Tamper with remote FAM1 / PAG1 directory blobs -> MUST fail SHA-256 verification!
      for (const tamperKind of ["fam1", "pag1"] as const) {
        await expect(
          merkleSyncArchive({
            previousPath: prevPath,
            outputPath: outPath,
            manifest: m,
            families: targets,
            fetchBlob: async (hash, ctx) => {
              const bytes = await remoteStore.readBlob(hash);
              if (!bytes) return null;
              if (ctx.kind === tamperKind) {
                const corrupted = bytes.slice();
                corrupted[corrupted.length - 1] =
                  (corrupted[corrupted.length - 1]! ^ 0x01) & 0xff;
                return corrupted;
              }
              return bytes;
            },
          }),
        ).rejects.toThrow("SHA-256 verification failed");
        expect(await Bun.file(outPath).exists()).toBe(false);
      }

      // Cold mirror (no previousPath) fetches all blocks and produces matching roots
      const coldPath = join(dir, "cold.atlas");
      const cold = await merkleSyncArchive({
        outputPath: coldPath,
        manifest: m,
        families: targets,
        fetchBlob: remoteStore.toBlobFetcher(),
      });
      expect(cold.reusedBlocks).toBe(0);
      expect(cold.fetchedBlocks).toBe(2);
      expect(cold.families[0]!.merkleRoot).toBe(
        remoteStore.index.families[0]!.merkleRoot,
      );

      // Atomic in-place upgrade (previousPath === outputPath) succeeds cleanly
      const inPlace = await merkleSyncArchive({
        previousPath: prevPath,
        outputPath: prevPath,
        manifest: m,
        families: targets,
        fetchBlob: remoteStore.toBlobFetcher(),
      });
      expect(inPlace.reusedBlocks).toBe(1);
      expect(inPlace.fetchedBlocks).toBe(1);
      expect(inPlace.families[0]!.merkleRoot).toBe(
        remoteStore.index.families[0]!.merkleRoot,
      );
    } finally {
      await remoteStore.close();
    }
  });
});

// ============================================================================
// 6. Server Discovery & FIPS Hosting v4 family-root + kind:30065 Support
// ============================================================================
describe("Server MapDiscovery & FipsHosting v4 family-root and kind:30065 root manifests", () => {
  test("advertises v4 family-root tags on kind:30064 offers, serves v4 blobs, publishes kind:30065 manifests, persists across restarts, and isolates private maps", async () => {
    const dir = await makeTempDir("/tmp/atlas-v4-discovery-");
    const peerId = "02" + "4".repeat(64);
    const provider = {
      peerId,
      seedUrls: ["wss://seed.example/fips"],
      servicePort: 39018,
      rpcPort: 39019,
    };

    const id17 = "11111111-1111-4111-8111-111111111117";
    const id16 = "22222222-2222-4222-8222-222222222216";
    const idPrivate = "33333333-3333-4333-8333-333333333399";

    const bytes17 = await encodePackage(shardFixtureManifest("z5/17/11"), [
      makeTil3Block("roads", 10, 544, 352, 11),
      makeTil3Block("buildings", 10, 544, 352, 12),
    ]);
    const bytes16 = await encodePackage(
      shardFixtureManifest("z5/16/11", { tileLayers: ["roads"] }),
      [makeTil3Block("roads", 10, 512, 352, 21)],
    );
    const bytesPriv = await encodePackage(
      shardFixtureManifest("z5/18/11", { tileLayers: ["roads"] }),
      [makeTil3Block("roads", 10, 576, 352, 31)],
    );

    const path17 = join(dir, `${id17}.atlas`);
    const path16 = join(dir, `${id16}.atlas`);
    const pathPriv = join(dir, `${idPrivate}.atlas`);
    await Promise.all([
      Bun.write(path17, bytes17),
      Bun.write(path16, bytes16),
      Bun.write(pathPriv, bytesPriv),
    ]);

    const r17 = await new AtlasReader(new FileSource(new Blob([bytes17]))).open();
    const r16 = await new AtlasReader(new FileSource(new Blob([bytes16]))).open();
    const rPriv = await new AtlasReader(new FileSource(new Blob([bytesPriv]))).open();

    const maps = [
      {
        id: id17,
        path: path17,
        offer: {
          id: id17,
          url: `/maps/${id17}.atlas`,
          api: `/maps/${id17}/api`,
          bytes: bytes17.byteLength,
          manifest: r17.index.manifest,
        },
      },
      {
        id: id16,
        path: path16,
        offer: {
          id: id16,
          url: `/maps/${id16}.atlas`,
          api: `/maps/${id16}/api`,
          bytes: bytes16.byteLength,
          manifest: r16.index.manifest,
        },
      },
      {
        id: idPrivate,
        path: pathPriv,
        offer: {
          id: idPrivate,
          url: `/maps/${idPrivate}.atlas`,
          api: `/maps/${idPrivate}/api`,
          bytes: bytesPriv.byteLength,
          manifest: rPriv.index.manifest,
        },
      },
    ];

    const mapAccess = await MapAccessStore.open(
      join(dir, "map-access.json"),
      join(dir, "map-access.secret"),
    );
    await mapAccess.setVisibility(idPrivate, "private");

    let discovery = await MapDiscovery.open(
      join(dir, "discovery"),
      () => true,
      () => maps,
      { mapAccess },
    );
    const hosting = await FipsHosting.open({
      directory: join(dir, "fips"),
      origin: "http://localhost",
      discovery,
      access: () => true,
      mapAccess,
      rpc: async () => ({ status: 200, body: {} }),
      defaults: {
        enabled: true,
        httpEnabled: false,
        seedUrls: provider.seedUrls,
        relayUrls: [],
      },
      start: async () => ({
        peerId,
        status: () => ({
          peerId,
          connectedPeers: ["seed"],
          requests: 0,
          bytesServed: 0,
        }),
        stop: async () => {},
      }),
    });

    try {
      for (const m of maps) {
        await discovery.publish(m.id, "http://localhost");
        await discovery.settled();
      }

      // 1. Public v4 kind:30064 offers include deterministic family-root tags AND pass legacy parseAnnouncement
      const ev17 = discovery.jobs.get(id17)!.event!;
      expect(parseAnnouncement(ev17).offer.id).toBe(id17);
      const roads17 = r17.family("tile:roads")!;
      const buildings17 = r17.family("tile:buildings")!;
      expect(ev17.tags).toContainEqual([
        "family-root",
        "tile:roads",
        roads17.merkleRoot,
        roads17.directoryRootHash,
      ]);
      expect(ev17.tags).toContainEqual([
        "family-root",
        "tile:buildings",
        buildings17.merkleRoot,
        buildings17.directoryRootHash,
      ]);
      expect(ev17.tags).toContainEqual(["t", "atlas-z5-17-11"]);

      // 2. Direct v4 FAM1 blob serving by SHA-256 via MapDiscovery.getBlob
      const servedFam1 = await discovery.getBlob(roads17.directoryRootHash);
      expect(servedFam1).not.toBeNull();
      expect(servedFam1!.byteLength).toBe(roads17.directoryRootLength);
      // Private v4 map's FAM1 is denied to anonymous peers
      const privFam = rPriv.family("tile:roads")!;
      expect(await discovery.getBlob(privFam.directoryRootHash)).toBeNull();

      // 3. Publish signed kind:30065 root manifest via FipsHosting admin endpoint
      const pubRes = (await hosting.handle(
        new Request("http://localhost/admin/fips/root-manifest", {
          method: "POST",
          headers: {
            Origin: "http://localhost",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            collection: "europe",
            revision: "2026-12",
            baseWorldRoot: "dd".repeat(32),
          }),
        }),
      ))!;
      expect(pubRes.status).toBe(201);
      const pubBody = (await pubRes.json()) as {
        event: Parameters<typeof verifyRootManifestEvent>[0];
        manifest: RootManifestContent;
      };
      const verified = verifyRootManifestEvent(pubBody.event, {
        trustedPubkeys: [discovery.pubkey],
      });
      expect(verified.dTag).toBe("atlas-manifest/europe/2026-12");
      expect(Object.keys(verified.manifest.shards)).toEqual([
        "z5/16/11",
        "z5/17/11",
      ]);
      // Private shard z5/18/11 MUST NOT leak into public root manifest!
      expect(verified.manifest.shards["z5/18/11"]).toBeUndefined();

      // Explicitly attempting to include private mapId MUST fail!
      await expect(
        discovery.publishRootManifest({
          collection: "leak",
          revision: "2026-12",
          mapIds: [idPrivate],
        }),
      ).rejects.toThrow("Private maps");

      // 4. End-to-end trustless matching: extract family-root ads from kind:30064 offers -> match against kind:30065!
      const offerEvents = [
        discovery.jobs.get(id17)!.event!,
        discovery.jobs.get(id16)!.event!,
      ];
      const extractedAds = offerEvents.flatMap((ev) =>
        extractAdvertisedFamiliesFromOfferEvent(ev),
      );
      const matched = matchTrustedPeerRoots(verified, extractedAds);
      expect(matched.rejected).toHaveLength(0);
      expect(
        matched.byShardFamily["z5/17/11#tile:roads"]!.peers[0]!.peerId,
      ).toBe(peerId);
      expect(
        matched.byShardFamily["z5/17/11#tile:buildings"]!.peers[0]!.peerId,
      ).toBe(peerId);
      expect(
        matched.byShardFamily["z5/16/11#tile:roads"]!.peers[0]!.peerId,
      ).toBe(peerId);

      // 5. Exposed via /discovery, /root-manifests, and FipsHosting.status()
      const discJson = (await (
        await discovery.handle(new Request("http://localhost/discovery"))
      )!.json()) as { rootManifests: unknown[] };
      expect(discJson.rootManifests).toHaveLength(1);

      const rmJson = (await (
        await discovery.handle(new Request("http://localhost/root-manifests"))
      )!.json()) as { pubkey: string; manifests: unknown[] };
      expect(rmJson.pubkey).toBe(discovery.pubkey);
      expect(rmJson.manifests).toHaveLength(1);

      const status = hosting.status();
      expect(status.discovery.rootManifests).toHaveLength(1);
      expect(status.discovery.rootManifests[0]!.d).toBe(
        "atlas-manifest/europe/2026-12",
      );
      expect(
        status.maps.find((m) => m.id === id17)?.families?.map((f) => f.id),
      ).toEqual(["tile:buildings", "tile:roads"]);

      // 5b. Host read-only /nostr WebSocket relay serves kind:30065 manifests cleanly separated from views
      const sentFrames: unknown[][] = [];
      const mockWs = {
        data: { subscriptions: new Map(), remoteAddress: "127.0.0.1" },
        send: (msg: string) => sentFrames.push(JSON.parse(msg)),
        close: () => {},
      } as unknown as Parameters<typeof discovery.websocket.open>[0];
      discovery.websocket.open(mockWs);
      discovery.websocket.message(
        mockWs,
        JSON.stringify([
          "REQ",
          "sub-manifests",
          { kinds: [ROOT_MANIFEST_KIND], "#t": [ROOT_MANIFEST_TAG_T] },
        ]),
      );
      discovery.websocket.message(
        mockWs,
        JSON.stringify([
          "REQ",
          "sub-views",
          { kinds: [ROOT_MANIFEST_KIND], "#t": ["atlas-view"] },
        ]),
      );
      discovery.websocket.close(mockWs);
      const manifestEvents = sentFrames.filter(
        (f) => f[0] === "EVENT" && f[1] === "sub-manifests",
      );
      const viewEvents = sentFrames.filter(
        (f) => f[0] === "EVENT" && f[1] === "sub-views",
      );
      expect(manifestEvents).toHaveLength(1);
      expect(viewEvents).toHaveLength(0);
      expect(
        verifyRootManifestEvent(manifestEvents[0]![2], {
          trustedPubkeys: [discovery.pubkey],
        }).dTag,
      ).toBe("atlas-manifest/europe/2026-12");

      // 6. Persists across restart cleanly
      const savedPubkey = discovery.pubkey;
      await hosting.close();
      await discovery.close();

      discovery = await MapDiscovery.open(
        join(dir, "discovery"),
        () => true,
        () => maps,
        { mapAccess },
      );
      expect(discovery.pubkey).toBe(savedPubkey);
      expect(discovery.publishedRootManifests()).toHaveLength(1);
      expect(
        verifyRootManifestEvent(
          discovery.rootManifest("europe", "2026-12"),
          { trustedPubkeys: [savedPubkey] },
        ).manifest.shards["z5/17/11"]!["tile:roads"]!.merkleRoot,
      ).toBe(roads17.merkleRoot);
    } finally {
      await hosting.close();
      await discovery.close();
      r17.dispose();
      r16.dispose();
      rPriv.dispose();
    }
  });
});
