import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import {
  CANONICAL_Z5_QUICK_PRESETS,
  V4_CAPABILITY_PROFILES,
  buildCogImportCommand,
  buildDemImportCommand,
  buildGtfsImportCommand,
  buildPoiImportCommand,
  describeCanonicalZ5Shard,
  formatArchiveBadge,
  formatDirectFipsStatus,
  formatTilePackBadge,
  formatValidityBadge,
  matchV4CapabilityProfile,
  shellQuote,
  shortHash,
  v4CapabilityProfile,
} from "../apps/host/src/host-v4-helpers";
import { MapDiscovery } from "../apps/server/discovery";
import { FipsHosting } from "../apps/server/fips-hosting";
import { MapAccessStore } from "../apps/server/map-access";
import {
  Preparations,
  inspectArchiveMeta,
} from "../apps/server/preparations";
import { openV4ArchiveBlobIndex } from "../packages/acquisition/src/merkle-sync";
import {
  FORMAT_VERSION,
  LEGACY_FORMAT_VERSION,
  type Manifest,
} from "../packages/format/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import {
  buildRootManifestFromFamilies,
  signRootManifest,
  verifyRootManifestEvent,
} from "../packages/format/src/root-manifest";
import {
  TIL3_SUBCLASS,
  encodeTil3,
  encodeTpk1,
} from "../packages/format/src/tiles";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import {
  DEFAULT_ZSTD_LEVEL,
  zstdCompress,
} from "../packages/format/src/zstd";
import {
  parseZ5ShardId,
  shardBounds,
  shardPolygon,
} from "../packages/provisioning/src/shards";
import { buildBrowserApp } from "../scripts/build-web";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "atlas-v4-host-ui-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeTil3Raw(layer: "roads" | "buildings", seed: number): Uint8Array {
  const layerClass = layer === "buildings" ? 2 : 3;
  const subclass =
    layer === "roads"
      ? TIL3_SUBCLASS.roads.PRIMARY
      : TIL3_SUBCLASS.buildings.RESIDENTIAL;
  const x0 = (seed * 37) % 40000;
  const y0 = (seed * 53) % 40000;
  return encodeTil3([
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
}

function makeTil3Block(
  layer: "roads" | "buildings",
  z: number,
  x: number,
  y: number,
  seed: number,
): InputBlock {
  const raw = makeTil3Raw(layer, seed);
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

function makeTpk1Block(
  layer: "roads" | "buildings",
  z: number,
  px: number,
  py: number,
  seed: number,
): InputBlock {
  const child = makeTil3Raw(layer, seed);
  const packed = encodeTpk1([{ dx: 0, dy: 0, bytes: child }], 4);
  const stored = zstdCompress(packed, DEFAULT_ZSTD_LEVEL);
  return {
    key: `tile/${layer}/${z}/p/${px}/${py}`,
    bytes: stored,
    codec: "zstd",
    rawLength: packed.byteLength,
    features: 1,
    z,
    x: px,
    y: py,
  };
}

function makeShardManifest(
  shard: string,
  overrides: Partial<Omit<Manifest, "snapshot">> = {},
): Omit<Manifest, "snapshot"> {
  const { z, x, y } = parseZ5ShardId(shard);
  const bounds = shardBounds(z, x, y);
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
        bounds,
        strategy: "canonical-z5",
        sourceDate: "2026-12-01",
      },
    },
    bounds,
    minZoom: 5,
    maxZoom: 16,
    features: 0,
    peaks: 0,
    places: [],
    capabilities: ["vector-rendering"],
    limitations: [],
    tileLayers: ["roads", "buildings"],
    tilePack: { minZoom: 14, packSize: 4 },
    ...overrides,
  };
}

describe("Deliverable 1: Map Library v4 metadata inspection & badges", () => {
  test("inspectArchiveMeta inspects real v4 TIL3/TPK1, GTF1 validUntil, and legacy v3 archives", async () => {
    const dir = await makeTempDir();

    // 1. Real v4 TIL3 + TPK1 canonical z5/17/11 archive
    const v4Path = join(dir, "vienna-v4.atlas");
    const v4Manifest = makeShardManifest("z5/17/11", {
      name: "Vienna & Wachau v4",
    });
    const v4Bytes = await encodePackage(v4Manifest, [
      makeTil3Block("roads", 12, 2232, 1419, 1),
      makeTpk1Block("roads", 14, 2232, 1419, 2),
      makeTil3Block("buildings", 12, 2232, 1419, 3),
    ]);
    await Bun.write(v4Path, v4Bytes);

    const v4Meta = await inspectArchiveMeta(v4Path);
    expect(v4Meta).toBeDefined();
    expect(v4Meta!.formatVersion).toBe(FORMAT_VERSION);
    expect(v4Meta!.indexCodec).toBe("zstd");
    expect(v4Meta!.tileCodec).toBe("til3");
    expect(v4Meta!.hasTilePack).toBe(true);
    expect(v4Meta!.directNativeFips).toBe(true);
    expect(v4Meta!.shard).toBe("z5/17/11");
    expect(v4Meta!.families.map((f) => f.id)).toEqual([
      "tile:buildings",
      "tile:roads",
    ]);

    const roadsFam = v4Meta!.families.find((f) => f.id === "tile:roads")!;
    expect(roadsFam.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(roadsFam.bytes).toBeGreaterThan(0);
    expect(roadsFam.blockCount).toBe(2);
    expect(roadsFam.tilePack).toEqual({ minZoom: 14, packSize: 4 });

    const badge = formatArchiveBadge(v4Meta);
    expect(badge.isV4).toBe(true);
    expect(badge.text).toBe("v4 · zstd · TIL3/TPK1");
    expect(formatDirectFipsStatus(v4Meta, true)).toEqual({
      text: "Native FIPS · direct SHA-256 (no Hashtree DB)",
      tone: "native",
    });
    expect(formatDirectFipsStatus(v4Meta, false).tone).toBe("paused");
    expect(formatTilePackBadge(roadsFam.tilePack)).toBe("4x4 at z14+");
    expect(shortHash(roadsFam.merkleRoot, 12, 8)).toBe(
      `${roadsFam.merkleRoot.slice(0, 12)}…${roadsFam.merkleRoot.slice(-8)}`,
    );

    // 2. Real v4 GTF1 transit archive with validFrom / validUntil
    const gtfsPath = join(dir, "transit-vienna.atlas");
    const gtfsManifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "Vienna Transit GTFS",
      bounds: [16.18, 48.11, 16.58, 48.33],
      minZoom: 0,
      maxZoom: 16,
      features: 0,
      peaks: 0,
      places: [],
      capabilities: ["transit-routing"],
      limitations: [],
      source: {
        url: "https://data.wien.gv.at/gtfs",
        sha256: "b".repeat(64),
        attribution: "Wiener Linien",
      },
      families: [
        {
          id: "transit:wiener-linien",
          version: 1,
          schema: { id: "atlas/transit", version: 1 },
          encoding: "gtf1-zstd",
          blockPrefix: "transit/wiener-linien/",
          coverage: { bounds: [16.18, 48.11, 16.58, 48.33] },
          provenance: {
            url: "https://data.wien.gv.at/gtfs",
            attribution: "Wiener Linien",
            license: "CC-BY-4.0",
          },
          dependencies: [],
        },
      ],
      transit: {
        feeds: [
          {
            id: "wiener-linien",
            name: "Wiener Linien",
            family: "transit:wiener-linien",
            bounds: [16.18, 48.11, 16.58, 48.33],
            validFrom: "2026-12-01",
            validUntil: "2026-12-31",
            stopCount: 120,
            routeCount: 18,
            tripCount: 400,
            bucketCount: 1,
            transferWalkRadiusMeters: 350,
            source: {
              attribution: "Wiener Linien",
              license: "CC-BY-4.0",
            },
          },
        ],
      },
    };
    const stubPayload = new TextEncoder().encode("GTF1-stub");
    const gtfsBytes = await encodePackage(gtfsManifest, [
      {
        key: "transit/wiener-linien/meta",
        bytes: zstdCompress(stubPayload, DEFAULT_ZSTD_LEVEL),
        codec: "zstd",
        rawLength: stubPayload.byteLength,
      },
    ]);
    await Bun.write(gtfsPath, gtfsBytes);

    const gtfsMeta = await inspectArchiveMeta(gtfsPath);
    expect(gtfsMeta!.formatVersion).toBe(4);
    expect(formatArchiveBadge(gtfsMeta).text).toBe("v4 · zstd · GTF1");
    const transitFam = gtfsMeta!.families.find(
      (f) => f.id === "transit:wiener-linien",
    );
    expect(transitFam).toBeDefined();
    expect(transitFam!.validFrom).toBe("2026-12-01");
    expect(transitFam!.validUntil).toBe("2026-12-31");

    expect(
      formatValidityBadge("2026-12-31", Date.parse("2026-12-07T12:00:00Z")),
    ).toEqual({ text: "Valid until 2026-12-31", state: "valid" });
    expect(
      formatValidityBadge("2026-12-15", Date.parse("2026-12-07T12:00:00Z")),
    ).toEqual({ text: "Expires 2026-12-15", state: "expiring" });
    expect(
      formatValidityBadge("2026-12-01", Date.parse("2026-12-07T12:00:00Z")),
    ).toEqual({ text: "Expired 2026-12-01", state: "expired" });

    // 3. Legacy v3 archive reports v3 & Hashtree DB status
    const v3Path = join(dir, "legacy-v3.atlas");
    const v3Raw = makeTil3Raw("roads", 99);
    const v3Bytes = await encodePackage(
      {
        format: "atlas",
        version: 1,
        name: "Legacy v3",
        bounds: [16.18, 48.11, 16.58, 48.33],
        minZoom: 0,
        maxZoom: 14,
        features: 0,
        peaks: 0,
        places: [],
        capabilities: ["vector-rendering"],
        limitations: [],
        tileLayers: ["roads"],
        source: {
          url: "https://example.org/legacy.pbf",
          sha256: "c".repeat(64),
          attribution: "OpenStreetMap contributors",
        },
      },
      [
        {
          key: "tile/roads/12/2232/1419",
          bytes: v3Raw,
          features: 1,
          z: 12,
          x: 2232,
          y: 1419,
        },
      ],
      { version: LEGACY_FORMAT_VERSION, codec: "gzip" },
    );
    await Bun.write(v3Path, v3Bytes);

    const v3Meta = await inspectArchiveMeta(v3Path);
    expect(v3Meta!.formatVersion).toBe(3);
    expect(v3Meta!.directNativeFips).toBe(false);
    expect(v3Meta!.families).toEqual([]);
    expect(formatArchiveBadge(v3Meta).text).toBe("v3 · legacy");
    expect(formatDirectFipsStatus(v3Meta, true)).toEqual({
      text: "FIPS via Hashtree DB",
      tone: "legacy",
    });
  });

  test("GET /admin/preparations attaches archiveMeta on ready v4 jobs", async () => {
    const dir = await makeTempDir();
    const prepDir = join(dir, "preps");
    const jobId = "11111111-2222-4333-8444-555555555555";
    const archivePath = join(prepDir, `${jobId}.atlas`);

    const v4Bytes = await encodePackage(
      makeShardManifest("z5/17/11", {
        name: "Austria Shard",
        tileLayers: ["roads"],
      }),
      [
        makeTil3Block("roads", 12, 2232, 1419, 10),
        makeTpk1Block("roads", 14, 2232, 1419, 11),
      ],
    );
    const reader = await new AtlasReader(
      new FileSource(new Blob([v4Bytes])),
    ).open();
    const manifest = reader.index.manifest;

    await Bun.write(archivePath, v4Bytes);
    await Bun.write(
      join(prepDir, `${jobId}.json`),
      JSON.stringify({
        id: jobId,
        state: "ready",
        name: manifest.name,
        shard: "z5/17/11",
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:01:00.000Z",
        size: v4Bytes.byteLength,
        served: true,
        manifest,
        selection: {
          snapshot: manifest.snapshot,
          name: manifest.name,
          polygon: shardPolygon(5, 17, 11),
          minZoom: 5,
          maxZoom: 16,
          layers: ["roads"],
          placeNames: false,
          streetNames: false,
          pois: false,
          profiles: [],
          search: false,
          reverse: false,
          peaks: false,
          featureKinds: [],
          paddingCells: 1,
          maxBytes: 100 * 1024 ** 2,
        },
        progress: {
          phase: "verifying",
          message: "Ready",
          completed: 1,
          total: 1,
          readBytes: 0,
          writtenBytes: v4Bytes.byteLength,
        },
      }),
    );

    const preparations = await Preparations.open(
      prepDir,
      undefined,
      undefined,
      () => true,
    );
    try {
      const res = await preparations.handle(
        new Request("http://localhost/admin/preparations"),
      );
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        jobs: Array<{
          id: string;
          shard?: string;
          archiveMeta?: {
            formatVersion: number;
            shard?: string;
            directNativeFips: boolean;
            hasTilePack: boolean;
            families: Array<{ id: string; merkleRoot: string }>;
          };
        }>;
      };
      const job = payload.jobs.find((j) => j.id === jobId)!;
      expect(job.shard).toBe("z5/17/11");
      expect(job.archiveMeta).toBeDefined();
      expect(job.archiveMeta!.formatVersion).toBe(4);
      expect(job.archiveMeta!.directNativeFips).toBe(true);
      expect(job.archiveMeta!.hasTilePack).toBe(true);
      expect(job.archiveMeta!.shard).toBe("z5/17/11");
      expect(job.archiveMeta!.families.map((f) => f.id)).toEqual([
        "tile:roads",
      ]);
    } finally {
      await preparations.close();
      reader.dispose();
    }
  });
});

describe("Deliverable 2: Preparation v4 capability profiles & canonical z5 shards", () => {
  test("capability presets cover Geometry-only, Nav+Search (no raw objects), and Full Stack", () => {
    expect(V4_CAPABILITY_PROFILES.map((p) => p.id)).toEqual([
      "geometry-labels",
      "nav-search",
      "full-stack",
    ]);

    const geom = v4CapabilityProfile("geometry-labels")!;
    expect(geom.fields).not.toBe("all");
    expect(geom.fields).toContain("layer-roads");
    expect(geom.fields).toContain("places");
    expect(geom.fields).toContain("pois");
    expect(geom.fields).not.toContain("profile-walking");
    expect(geom.fields).not.toContain("feature-objects");

    const nav = v4CapabilityProfile("nav-search")!;
    expect(nav.fields).not.toBe("all");
    expect(nav.fields).toContain("layer-roads");
    expect(nav.fields).toContain("places");
    expect(nav.fields).toContain("profile-walking");
    expect(nav.fields).toContain("profile-cycling");
    expect(nav.fields).toContain("profile-driving");
    expect(nav.fields).toContain("search");
    expect(nav.fields).toContain("reverse");
    expect(nav.fields).not.toContain("feature-objects");

    const full = v4CapabilityProfile("full-stack")!;
    expect(full.fields).toBe("all");

    const allEnabled = new Set([
      "layer-land",
      "layer-water",
      "layer-roads",
      "layer-railways",
      "layer-buildings",
      "layer-peaks",
      "ocean",
      "places",
      "streets",
      "pois",
      "profile-walking",
      "profile-cycling",
      "profile-driving",
      "search",
      "reverse",
      "query-peaks",
      "ai-scene",
      "feature-objects",
      "feature-boundaries",
    ]);
    expect(
      matchV4CapabilityProfile(
        new Set(geom.fields as readonly string[]),
        allEnabled,
      ),
    ).toBe("geometry-labels");
    expect(
      matchV4CapabilityProfile(
        new Set(nav.fields as readonly string[]),
        allEnabled,
      ),
    ).toBe("nav-search");
    expect(matchV4CapabilityProfile(allEnabled, allEnabled)).toBe("full-stack");
    expect(
      matchV4CapabilityProfile(new Set(["layer-roads"]), allEnabled),
    ).toBeNull();
  });

  test("canonical z5 shard presets & preview enforce strict z5/x/y bounds and paddingCells: 1", () => {
    expect(CANONICAL_Z5_QUICK_PRESETS.map((p) => p.shard)).toEqual([
      "z5/17/11",
      "z5/16/11",
      "z5/17/10",
      "z5/16/10",
    ]);

    const info = describeCanonicalZ5Shard("z5/17/11")!;
    expect(info).not.toBeNull();
    expect(info.x).toBe(17);
    expect(info.y).toBe(11);
    expect(info.bounds).toEqual(shardBounds(5, 17, 11));
    expect(info.polygon).toHaveLength(4);
    expect(info.paddingCells).toBe(1);
    expect(info.minZoom).toBe(5);
    expect(info.maxZoom).toBe(16);
    expect(info.nostrTag).toBe("atlas-z5-17-11");
    expect(info.contractText).toContain("paddingCells: 1");
    expect(info.contractText).toContain("TPK1 4×4 @ z14+");

    expect(describeCanonicalZ5Shard("z4/1/1")).toBeNull();
    expect(describeCanonicalZ5Shard("z5/32/11")).toBeNull();
    expect(describeCanonicalZ5Shard("z5/01/11")).toBeNull();
    expect(describeCanonicalZ5Shard("not-a-shard")).toBeNull();
  });

  test("Preparations.create strictly validates canonical z5 shard IDs and paddingCells=1", async () => {
    const dir = await makeTempDir();
    const baseArchivePath = join(dir, "base.atlas");
    const baseBytes = await encodePackage(
      makeShardManifest("z5/17/11", { name: "Base Europe" }),
      [makeTil3Block("roads", 12, 2232, 1419, 1)],
    );
    await Bun.write(baseArchivePath, baseBytes);
    const reader = await new AtlasReader(
      new FileSource(new Blob([baseBytes])),
    ).open();

    const preparations = await Preparations.open(
      join(dir, "preps"),
      baseArchivePath,
      reader.index.manifest,
      () => true,
    );
    try {
      const baseSelection = {
        snapshot: reader.index.manifest.snapshot,
        name: "Bad shard test",
        polygon: shardPolygon(5, 17, 11),
        minZoom: 5,
        maxZoom: 16,
        layers: ["roads"],
        placeNames: false,
        streetNames: false,
        pois: false,
        profiles: [],
        search: false,
        reverse: false,
        peaks: false,
        featureKinds: [],
        paddingCells: 1,
        maxBytes: 100 * 1024 ** 2,
      };

      // Invalid shard format is rejected
      await expect(
        preparations.create({ ...baseSelection, shard: "z4/17/11" }),
      ).rejects.toThrow(/z5\/<x>\/<y>/);

      // Valid z5 shard with paddingCells !== 1 is rejected
      await expect(
        preparations.create({
          ...baseSelection,
          shard: "z5/17/11",
          paddingCells: 0,
        }),
      ).rejects.toThrow(/paddingCells=1/);
      await expect(
        preparations.create({
          ...baseSelection,
          shard: "z5/17/11",
          paddingCells: 2,
        }),
      ).rejects.toThrow(/paddingCells=1/);
    } finally {
      await preparations.close();
      reader.dispose();
    }
  });
});

describe("Deliverable 3: kind:30065 Root Manifests, family-root ads & Merkle Delta-Sync planner", () => {
  test("publishes kind:30065 root manifest, surfaces v4 status, and computes accurate Merkle delta-sync plans", async () => {
    const dir = await makeTempDir();
    const mapId = "vienna-z5-17-11";
    const archivePath = join(dir, `${mapId}.atlas`);

    const v4Bytes = await encodePackage(
      makeShardManifest("z5/17/11", { name: "Vienna & Wachau z5/17/11" }),
      [
        makeTil3Block("roads", 12, 2232, 1419, 100),
        makeTpk1Block("roads", 14, 2232, 1419, 101),
        makeTil3Block("buildings", 12, 2232, 1419, 200),
      ],
    );
    await Bun.write(archivePath, v4Bytes);

    const reader = await new AtlasReader(
      new FileSource(new Blob([v4Bytes])),
    ).open();
    const maps = [
      {
        id: mapId,
        path: archivePath,
        offer: {
          id: mapId,
          url: `/maps/${mapId}.atlas`,
          api: `/maps/${mapId}/api`,
          bytes: v4Bytes.byteLength,
          manifest: reader.index.manifest,
        },
      },
    ];
    const mapAccess = await MapAccessStore.open(
      join(dir, "map-access.json"),
      join(dir, "map-access.secret"),
    );

    const peerId = "02" + "c".repeat(64);
    const discovery = await MapDiscovery.open(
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
        httpEnabled: true,
        seedUrls: ["wss://seed.example.test"],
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
      await discovery.publish(mapId, "http://localhost");
      await discovery.settled();

      // 1. /admin/discovery exposes v4IndexStats + v4NativeFips + family-root tags
      const adminDiscRes = (await discovery.handle(
        new Request("http://localhost/admin/discovery"),
      ))!;
      expect(adminDiscRes.status).toBe(200);
      const adminDisc = (await adminDiscRes.json()) as {
        v4IndexStats: { indexedMaps: number; totalBlobs: number };
        jobs: Array<{
          id: string;
          v4NativeFips: boolean;
          event?: { tags: string[][] };
        }>;
      };
      expect(adminDisc.v4IndexStats.indexedMaps).toBe(1);
      expect(adminDisc.v4IndexStats.totalBlobs).toBeGreaterThan(0);
      const discJob = adminDisc.jobs.find((j) => j.id === mapId)!;
      expect(discJob.v4NativeFips).toBe(true);
      const familyRootTags = discJob.event!.tags.filter(
        (t) => t[0] === "family-root",
      );
      expect(familyRootTags.map((t) => t[1]).sort()).toEqual([
        "tile:buildings",
        "tile:roads",
      ]);

      // 2. /admin/root-manifests exposes enriched shards for the UI selector
      const adminRmRes = (await discovery.handle(
        new Request("http://localhost/admin/root-manifests"),
      ))!;
      expect(adminRmRes.status).toBe(200);
      const adminRm = (await adminRmRes.json()) as {
        shards: Array<{
          id: string;
          name?: string;
          shard?: string;
          bytes?: number;
          directNativeFips?: boolean;
          families: Array<{
            id: string;
            tilePack?: { minZoom: number; packSize: 4 | 8 };
          }>;
        }>;
      };
      expect(adminRm.shards).toHaveLength(1);
      expect(adminRm.shards[0]!.name).toBe("Vienna & Wachau z5/17/11");
      expect(adminRm.shards[0]!.shard).toBe("z5/17/11");
      expect(adminRm.shards[0]!.bytes).toBe(v4Bytes.byteLength);
      expect(adminRm.shards[0]!.directNativeFips).toBe(true);

      // 3. Publish signed kind:30065 root manifest via POST /admin/fips/root-manifest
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
            mapIds: [mapId],
            baseWorldRoot: "ee".repeat(32),
          }),
        }),
      ))!;
      expect(pubRes.status).toBe(201);

      // FipsHosting.status() surfaces enriched v4 map & rootManifest metadata
      const status = hosting.status();
      expect(status.discovery.v4IndexStats.indexedMaps).toBe(1);
      expect(status.discovery.rootManifests).toHaveLength(1);
      expect(status.discovery.rootManifests[0]!.shardCount).toBe(1);
      expect(status.discovery.rootManifests[0]!.familyCount).toBe(2);
      expect(status.discovery.rootManifests[0]!.shards).toEqual(["z5/17/11"]);
      expect(status.discovery.rootManifests[0]!.baseWorldRoot).toBe(
        "ee".repeat(32),
      );
      expect(status.maps[0]!.formatVersion).toBe(4);
      expect(status.maps[0]!.directNativeFips).toBe(true);
      expect(
        status.maps[0]!.families?.find((f) => f.id === "tile:roads")?.tilePack,
      ).toEqual({ minZoom: 14, packSize: 4 });

      // 4. POST /admin/fips/merkle-sync-plan against identical published manifest -> 100% unchanged (0 B fetch)
      const samePlanRes = (await hosting.handle(
        new Request("http://localhost/admin/fips/merkle-sync-plan", {
          method: "POST",
          headers: {
            Origin: "http://localhost",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            manifestKey: "europe/2026-12",
            shard: "z5/17/11",
            previousMapId: mapId,
          }),
        }),
      ))!;
      expect(samePlanRes.status).toBe(200);
      const samePlan = (await samePlanRes.json()) as {
        shard: string;
        localBlobCount: number;
        summary: {
          unchangedFamilies: number;
          deltaFamilies: number;
          newFamilies: number;
          totalRemoteBytes: number;
          guaranteedZeroTransferBytes: number;
        };
        families: Array<{ familyId: string; status: string }>;
      };
      expect(samePlan.shard).toBe("z5/17/11");
      expect(samePlan.localBlobCount).toBeGreaterThan(0);
      expect(samePlan.summary.unchangedFamilies).toBe(2);
      expect(samePlan.summary.deltaFamilies).toBe(0);
      expect(samePlan.summary.newFamilies).toBe(0);
      expect(samePlan.summary.guaranteedZeroTransferBytes).toBe(
        samePlan.summary.totalRemoteBytes,
      );

      // 5. POST /admin/fips/merkle-sync-plan against a newer signed remote kind:30065 revision
      //    where tile:roads changed, tile:buildings is unchanged, and dem:glo30 is newly added!
      const month2Path = join(dir, "remote-month2.atlas");
      const demStub = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const month2Bytes = await encodePackage(
        makeShardManifest("z5/17/11", {
          name: "Vienna Month 2",
          families: [
            {
              id: "dem:glo30",
              version: 1,
              schema: { id: "atlas/dem", version: 1 },
              encoding: "dem1-zstd",
              blockPrefix: "dem/glo30/",
              coverage: {
                bounds: shardBounds(5, 17, 11),
                minZoom: 0,
                maxZoom: 12,
              },
              provenance: {
                url: "https://copernicus.eu/glo30",
                attribution: "Copernicus GLO-30",
                license: "Copernicus-DEM",
              },
              dependencies: [],
            },
          ],
        }),
        [
          makeTil3Block("roads", 12, 2232, 1419, 999), // changed
          makeTpk1Block("roads", 14, 2232, 1419, 101), // unchanged
          makeTil3Block("buildings", 12, 2232, 1419, 200), // unchanged
          {
            key: "dem/glo30/10/558/354",
            bytes: zstdCompress(demStub, DEFAULT_ZSTD_LEVEL),
            codec: "zstd",
            rawLength: demStub.byteLength,
            z: 10,
            x: 558,
            y: 354,
          },
        ],
      );
      await Bun.write(month2Path, month2Bytes);
      const remoteIndex = await openV4ArchiveBlobIndex(month2Path);
      try {
        const curatorKey = generateSecretKey();
        const remoteManifest = buildRootManifestFromFamilies({
          collection: "europe",
          revision: "2027-01",
          createdAt: Math.floor(Date.now() / 1000),
          entries: [{ shard: "z5/17/11", families: remoteIndex.index.families }],
        });
        const signedRemote = signRootManifest(remoteManifest, curatorKey);
        expect(
          verifyRootManifestEvent(signedRemote, {
            trustedPubkeys: [getPublicKey(curatorKey)],
          }).manifest.revision,
        ).toBe("2027-01");

        const deltaRes = (await hosting.handle(
          new Request("http://localhost/admin/fips/merkle-sync-plan", {
            method: "POST",
            headers: {
              Origin: "http://localhost",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              manifestEvent: signedRemote,
              shard: "z5/17/11",
              previousMapId: mapId,
            }),
          }),
        ))!;
        expect(deltaRes.status).toBe(200);
        const deltaPlan = (await deltaRes.json()) as {
          revision: string;
          summary: {
            unchangedFamilies: number;
            deltaFamilies: number;
            newFamilies: number;
          };
          families: Array<{ familyId: string; status: string }>;
        };
        expect(deltaPlan.revision).toBe("2027-01");
        expect(deltaPlan.summary.unchangedFamilies).toBe(1);
        expect(deltaPlan.summary.deltaFamilies).toBe(1);
        expect(deltaPlan.summary.newFamilies).toBe(1);
        const statusByFam = Object.fromEntries(
          deltaPlan.families.map((f) => [f.familyId, f.status]),
        );
        expect(statusByFam).toEqual({
          "dem:glo30": "new",
          "tile:buildings": "unchanged",
          "tile:roads": "delta",
        });
      } finally {
        await remoteIndex.close();
      }

      // 6. Cross-origin POST /admin/fips/merkle-sync-plan is rejected with 403
      const csrfRes = (await hosting.handle(
        new Request("http://localhost/admin/fips/merkle-sync-plan", {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            manifestKey: "europe/2026-12",
            shard: "z5/17/11",
          }),
        }),
      ))!;
      expect(csrfRes.status).toBe(403);
    } finally {
      await hosting.close();
      await discovery.close();
      reader.dispose();
    }
  });
});

describe("Deliverable 4: Optional v4 Family Importers CLI command builders", () => {
  test("builds accurate, properly shell-quoted CLI commands for DEM1, POI1/KNO1, COG, and GTF1", () => {
    expect(shellQuote("data/simple-file.tif")).toBe("data/simple-file.tif");
    expect(shellQuote("data/my 'alps' tile.tif")).toBe(
      "'data/my '\\''alps'\\'' tile.tif'",
    );

    const demCmd = buildDemImportCommand({
      input: "data/alps glo30.tif",
      output: "data/terrain.atlas",
      id: "glo30",
      maxZoom: "12",
      shard: "z5/17/11",
    });
    expect(demCmd).toBe(
      "bun scripts/import-dem.ts --input 'data/alps glo30.tif' --output data/terrain.atlas --id glo30 --max-zoom 12 --shard z5/17/11",
    );

    const poiCmd = buildPoiImportCommand({
      source: "data/source.sqlite",
      wikidata: "data/wikidata.jsonl",
      output: "data/poi.atlas",
      shard: "z5/16/11",
    });
    expect(poiCmd).toBe(
      "bun scripts/import-poi.ts --source data/source.sqlite --wikidata data/wikidata.jsonl --output data/poi.atlas --shard z5/16/11",
    );

    const cogPresetCmd = buildCogImportCommand({
      preset: "sentinel2",
      input: "data/s2.tif",
      output: "data/s2.atlas",
      encoding: "webp",
    });
    expect(cogPresetCmd).toBe(
      "bun scripts/import-cog.ts --preset sentinel2 --input data/s2.tif --output data/s2.atlas",
    );

    const cogCustomCmd = buildCogImportCommand({
      preset: "custom",
      input: "data/ortho.tif",
      output: "data/ortho.atlas",
      encoding: "png",
      attribution: "BEV Austria",
      license: "CC-BY-4.0",
    });
    expect(cogCustomCmd).toBe(
      "bun scripts/import-cog.ts --input data/ortho.tif --output data/ortho.atlas --encoding png --attribution 'BEV Austria' --license CC-BY-4.0",
    );

    const gtfsCmd = buildGtfsImportCommand({
      input: "data/wl.zip",
      output: "data/wl.atlas",
      feed: "wiener-linien",
      attribution: "Wiener Linien",
      license: "CC-BY-4.0",
      validUntil: "2026-12-31",
    });
    expect(gtfsCmd).toBe(
      "bun scripts/import-gtfs.ts --input data/wl.zip --output data/wl.atlas --feed wiener-linien --attribution 'Wiener Linien' --license CC-BY-4.0 --valid-until 2026-12-31",
    );
  });
});

describe("Deliverable 5: Host Console HTML structure, accessibility & bundle hygiene", () => {
  test("apps/host/index.html exposes all v4 panels and keeps <summary> free of nested headings", async () => {
    const html = await readFile(
      join(import.meta.dir, "..", "apps/host/index.html"),
      "utf8",
    );

    for (const requiredId of [
      'id="panel-maps"',
      'id="panel-create"',
      'id="panel-network"',
      'id="panel-server"',
      'id="create-template-grid"',
      'id="create-continent-box"',
      'id="create-area-box"',
      'id="create-shard-input"',
      'id="create-shard-shortcuts"',
      'id="create-map-preview"',
      'id="create-mirror-box"',
      'id="create-optional-panel"',
      'id="opt-importers-grid"',
      'id="net-heatmap-container"',
      'id="net-planner-form"',
      'id="srv-identity-card"',
      'id="srv-fips-card"',
      'id="srv-https-card"',
      'id="srv-announcements-card"',
      'id="srv-publish-manifest-btn"',
      'id="srv-announcements-list"',
      'id="srv-storage-card"',
      'id="hc-activity-drawer"',
      'id="hc-configure-drawer"',
      'id="hc-sources-drawer"',
    ]) {
      expect(html).toContain(requiredId);
    }

    // Verify no <details><summary> anywhere in Host Console v4 places headings inside <summary>
    const allSummaries = [
      ...html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi),
    ];
    expect(allSummaries.length).toBeGreaterThanOrEqual(4);
    for (const match of allSummaries) {
      expect(match[1]).not.toMatch(/<h[1-6]\b/i);
    }
  });

  test("built host browser bundle dist/host/host.js contains zero static node: or bun: leaks", async () => {
    const outDir = await buildBrowserApp("host");
    const bundlePath = join(outDir, "host.js");
    const bundle = await readFile(bundlePath, "utf8");
    expect(bundle.length).toBeGreaterThan(10_000);
    expect(bundle).not.toMatch(/\bfrom\s*["'](node:|bun:)/);
    expect(bundle).not.toMatch(/\brequire\s*\(\s*["'](node:|bun:)/);
    expect(bundle).not.toMatch(/\bimport\s*\(\s*["'](node:|bun:)/);
  });
});
