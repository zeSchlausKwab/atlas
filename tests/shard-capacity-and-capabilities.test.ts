import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import {
  GEOFABRIK_SOURCE_CATALOG,
  sourceBoundsForKind,
  sourceCoversContinent,
  type GeofabrikContinentKind,
} from "../packages/provisioning/src/source-cache";
import {
  BUILD_DISK_FLOOR,
  NO_SIZE_LIMIT,
  StorageWarning,
  batchPreparationSpace,
  checkStorageEstimate,
  estimateSelectionShardBytes,
  estimateShardAllowance,
  hostPreparationSpace,
} from "../packages/provisioning/src/capacity";
import { estimatePreparation } from "../packages/provisioning/src/estimate";
import { buildCanonicalShardRecipe } from "../packages/provisioning/src/shards";
import {
  CONTINENT_IDS,
  Z5_LAND_CELL_MAP,
  type ContinentId,
  type CoverageFamilyFilter,
} from "../packages/provisioning/src/z5-land-mask";
import { adminAccess } from "../apps/server/admin-access";
import { ArchiveUploads } from "../apps/server/archive-uploads";
import {
  Federation,
  matchesCoverageFamily,
  templateForCoverageFamily,
} from "../apps/server/federation";
import {
  Preparations,
  jobSatisfiesBatchTemplate,
} from "../apps/server/preparations";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const SNAP = "a".repeat(64);

async function seedVerifiedPbf(
  sourcesDir: string,
  opts: {
    id: string;
    kind: "planet" | GeofabrikContinentKind;
    name: string;
    url: string;
    payload: string;
    declaredBytes?: number;
  },
) {
  await mkdir(sourcesDir, { recursive: true });
  const bytes = new TextEncoder().encode(opts.payload);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const md5 = createHash("md5").update(bytes).digest("hex");
  const pbfPath = join(sourcesDir, `${opts.id}.osm.pbf`);
  await writeFile(pbfPath, bytes);
  const meta = {
    id: opts.id,
    kind: opts.kind,
    name: opts.name,
    url: opts.url,
    bytes: bytes.length,
    etag: `"etag-${opts.id.slice(0, 8)}"`,
    lastModified: "Tue, 08 Dec 2026 00:00:00 GMT",
    md5,
    inspectedAt: new Date().toISOString(),
    sha256,
  };
  await writeFile(
    join(sourcesDir, `${opts.id}.json`),
    JSON.stringify({
      ...meta,
      state: "ready",
      completed: bytes.length,
      updatedAt: new Date().toISOString(),
      message: "Verified",
    }),
  );
  await writeFile(
    join(sourcesDir, `${opts.id}.osm.pbf.source.json`),
    JSON.stringify({
      ...meta,
      verifiedAt: new Date().toISOString(),
    }),
  );
  return { ...meta, path: pbfPath };
}

function fakeDisk(availableGib: number) {
  return async () => ({
    availableBytes: Math.round(availableGib * GIB),
    totalBytes: Math.round(200 * GIB),
    checkedAt: new Date().toISOString(),
  });
}

describe("1. Geofabrik Catalog Bounds & Continent Coverage Helpers", () => {
  test("every Geofabrik catalog entry defines valid geographic bounds and sourceBoundsForKind returns expected ranges", () => {
    const expectedKinds: GeofabrikContinentKind[] = [
      "europe",
      "north-america",
      "south-america",
      "central-america",
      "africa",
      "asia",
      "australia-oceania",
      "dach",
    ];
    for (const kind of expectedKinds) {
      const entry = GEOFABRIK_SOURCE_CATALOG[kind];
      expect(entry).toBeDefined();
      expect(entry.bounds).toHaveLength(4);
      const [w, s, e, n] = entry.bounds;
      expect(w).toBeGreaterThanOrEqual(-180);
      expect(e).toBeLessThanOrEqual(180);
      expect(w).toBeLessThan(e);
      expect(s).toBeGreaterThanOrEqual(-85);
      expect(n).toBeLessThanOrEqual(85);
      expect(s).toBeLessThan(n);

      const resolved = sourceBoundsForKind(kind);
      expect(resolved).toEqual(entry.bounds);
      // Returned array is a fresh copy, not mutable internal state.
      resolved![0] = 999;
      expect(GEOFABRIK_SOURCE_CATALOG[kind].bounds[0]).toBe(w);
    }

    expect(sourceBoundsForKind("planet")).toEqual([-180, -85, 180, 85]);
    expect(sourceBoundsForKind("regional")).toBeUndefined();
  });

  test("sourceCoversContinent accurately maps planet, continent extracts, sub-extracts, and regional bounds", () => {
    for (const c of CONTINENT_IDS) {
      expect(sourceCoversContinent("planet", c)).toBe(true);
      expect(sourceCoversContinent("regional", c)).toBe(false);
    }

    const matrix: Array<[GeofabrikContinentKind, ContinentId]> = [
      ["europe", "europe"],
      ["dach", "europe"],
      ["north-america", "north-america"],
      ["central-america", "north-america"],
      ["south-america", "south-america"],
      ["africa", "africa"],
      ["asia", "asia"],
      ["australia-oceania", "oceania"],
    ];
    for (const [kind, covered] of matrix) {
      for (const continent of CONTINENT_IDS) {
        expect(sourceCoversContinent(kind, continent)).toBe(
          continent === covered,
        );
      }
    }

    // Regional PBF with explicit bounds matches overlapping continent only.
    expect(sourceCoversContinent("regional", "europe", [10, 46, 17, 49])).toBe(
      true,
    );
    expect(sourceCoversContinent("regional", "asia", [-125, 32, -70, 49])).toBe(
      false,
    );
    expect(
      sourceCoversContinent("regional", "north-america", [-125, 32, -70, 49]),
    ).toBe(true);
  });
});

describe("2. Calibrated z5 Shard & Batch Storage Allowances (Fixes 733.57 GiB Bug)", () => {
  test("single 3.76 GiB geometry shard from 18.2 GiB North America PBF gets ~22.5 GiB allowance (not 733.57 GiB)", () => {
    const recipe = buildCanonicalShardRecipe({
      shard: "z5/8/11", // Great Lakes: 3,850 MiB = 3.76 GiB geometry
      snapshot: SNAP,
      profile: "display",
    });
    const outputBytes = estimateSelectionShardBytes("z5/8/11", recipe.selection);
    expect(outputBytes / GIB).toBeCloseTo(3.76, 2);

    const single = estimateShardAllowance("z5/8/11", recipe.selection);
    expect(single.scratchFactor).toBe(1.8);
    expect(single.outputBytes).toBe(outputBytes);
    expect(single.scratchBytes / GIB).toBeCloseTo(3.76 * 1.8, 1);
    expect(single.reserveBytes).toBe(BUILD_DISK_FLOOR);

    const needed = hostPreparationSpace(NO_SIZE_LIMIT, {
      cached: true,
      partitioned: true,
      selection: recipe.selection,
      estimateSource: {
        kind: "regional",
        bytes: Math.round(18.2 * GIB),
        bounds: sourceBoundsForKind("north-america"),
      },
    });
    const neededGib = needed / GIB;
    expect(neededGib).toBeGreaterThan(22.0);
    expect(neededGib).toBeLessThan(23.0);
    expect(needed).toBe(single.estimatedBytes);

    // Download source adds download bytes on top.
    const withDownload = hostPreparationSpace(NO_SIZE_LIMIT, {
      cached: false,
      selection: recipe.selection,
      estimateSource: {
        kind: "regional",
        bytes: 2 * GIB,
        bounds: sourceBoundsForKind("north-america"),
        download: true,
      },
    });
    expect(withDownload).toBe(single.estimatedBytes + 2 * GIB);

    // Capability tier scaling: geometry < geometry-driving < nav-driving < nav-full < full-stack.
    const tiers = (
      ["display", "driving", "driving-nav", "navigation", "full"] as const
    ).map((profile) => {
      const r = buildCanonicalShardRecipe({
        shard: "z5/8/11",
        snapshot: SNAP,
        profile,
      });
      return estimateShardAllowance("z5/8/11", r.selection);
    });
    expect(tiers[0]!.scratchFactor).toBe(1.8);
    expect(tiers[1]!.scratchFactor).toBe(2.4);
    expect(tiers[2]!.scratchFactor).toBe(2.4);
    expect(tiers[3]!.scratchFactor).toBe(2.4);
    expect(tiers[4]!.scratchFactor).toBe(2.8);
    for (let i = 1; i < tiers.length; i++) {
      expect(tiers[i]!.outputBytes).toBeGreaterThan(tiers[i - 1]!.outputBytes);
      expect(tiers[i]!.estimatedBytes).toBeGreaterThan(
        tiers[i - 1]!.estimatedBytes,
      );
    }

    // Small rural shard enforces the 2 GiB minimum scratch floor.
    const ruralRecipe = buildCanonicalShardRecipe({
      shard: "z5/27/18", // 130 MiB
      snapshot: SNAP,
      profile: "display",
    });
    const ruralAllowance = estimateShardAllowance(
      "z5/27/18",
      ruralRecipe.selection,
    );
    expect(ruralAllowance.scratchBytes).toBe(2 * GIB);

    // Non-z5 regional crop ALSO benefits from Geofabrik bounds (dramatically smaller than unbounded fallback).
    const nycCrop = {
      ...recipe.selection,
      shard: undefined,
      polygon: [
        [-74.3, 40.5],
        [-73.7, 40.5],
        [-73.7, 40.9],
        [-74.3, 40.9],
      ] as [number, number][],
    };
    const unbounded = estimatePreparation(nycCrop, {
      kind: "regional",
      bytes: Math.round(18.2 * GIB),
    });
    const bounded = estimatePreparation(nycCrop, {
      kind: "regional",
      bytes: Math.round(18.2 * GIB),
      bounds: sourceBoundsForKind("north-america"),
    });
    expect(bounded.output.high).toBeLessThan(unbounded.output.high / 10);
    expect(bounded.temporary.high).toBeLessThan(unbounded.temporary.high / 10);
  });

  test("6-shard Donate batch (~19.9 GiB) with autoPruneScratch=true gets ~38–40 GiB allowance and passes on 104.6 GiB free", () => {
    // 6 dense North America + adjacent geometry shards totaling ~19.9 GiB (max shard 3.76 GiB).
    const sixShards = [
      { outputBytes: Math.round(3.76 * GIB), scratchBytes: Math.round(3.76 * 1.8 * GIB) },
      { outputBytes: Math.round(3.59 * GIB), scratchBytes: Math.round(3.59 * 1.8 * GIB) },
      { outputBytes: Math.round(3.37 * GIB), scratchBytes: Math.round(3.37 * 1.8 * GIB) },
      { outputBytes: Math.round(3.34 * GIB), scratchBytes: Math.round(3.34 * 1.8 * GIB) },
      { outputBytes: Math.round(2.96 * GIB), scratchBytes: Math.round(2.96 * 1.8 * GIB) },
      { outputBytes: Math.round(2.88 * GIB), scratchBytes: Math.round(2.88 * 1.8 * GIB) },
    ];
    const pruned = batchPreparationSpace(sixShards, true);
    expect(pruned.shardCount).toBe(6);
    expect(pruned.outputBytes / GIB).toBeCloseTo(19.9, 1);
    expect(pruned.scratchBytes / GIB).toBeCloseTo(3.76 * 1.8, 1);
    expect(pruned.reserveBytes).toBe(BUILD_DISK_FLOOR);
    const estGib = pruned.estimatedBytes / GIB;
    expect(estGib).toBeGreaterThanOrEqual(38.0);
    expect(estGib).toBeLessThanOrEqual(40.0);

    // Passes on 104.6 GiB free without throwing!
    expect(() =>
      checkStorageEstimate(pruned.estimatedBytes, Math.round(104.6 * GIB), false, pruned),
    ).not.toThrow();

    // Without autoPruneScratch, scratch sums across all 6 shards.
    const unpruned = batchPreparationSpace(sixShards, false);
    expect(unpruned.scratchBytes).toBeGreaterThan(pruned.scratchBytes * 4);
    expect(unpruned.estimatedBytes).toBeGreaterThan(pruned.estimatedBytes);

    // When disk is insufficient, StorageWarning carries full breakdown fields cleanly.
    let caught: unknown;
    try {
      checkStorageEstimate(pruned.estimatedBytes, Math.round(30 * GIB), false, pruned);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StorageWarning);
    const warn = (caught as StorageWarning).storageWarning;
    expect(warn.estimatedBytes).toBe(pruned.estimatedBytes);
    expect(warn.availableBytes).toBe(Math.round(30 * GIB));
    expect(warn.outputBytes).toBe(pruned.outputBytes);
    expect(warn.scratchBytes).toBe(pruned.scratchBytes);
    expect(warn.reserveBytes).toBe(BUILD_DISK_FLOOR);
    expect(warn.shardCount).toBe(6);

    // Backwards-compatible 2-arg call omits optional breakdown fields.
    let legacy: unknown;
    try {
      checkStorageEstimate(200, 100);
    } catch (e) {
      legacy = e;
    }
    expect(legacy).toBeInstanceOf(StorageWarning);
    expect((legacy as StorageWarning).storageWarning).toEqual({
      estimatedBytes: 200,
      availableBytes: 100,
    });
  });
});

describe("3. Capability Classification & Template Mapping across all 5 Tiers", () => {
  test("matchesCoverageFamily accurately distinguishes geometry, geometry-driving, nav-driving, routing, nav-full, strict full-stack, and terrain", () => {
    const geomOnly = ["tile:land", "tile:roads", "labels"];
    const geomDriving = ["tile:land", "tile:roads", "routing:driving"];
    const geomGenericRouting = ["tile:roads", "routing"];
    const navDriving = ["tile:roads", "routing:driving", "search"];
    const navFull = [
      "tile:roads",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search:places",
    ];
    const drivingWithAiNotFull = [
      "tile:roads",
      "routing:driving",
      "search",
      "ai-scene",
      "objects",
    ];
    const fullStackObjects = [
      "tile:roads",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search",
      "objects",
    ];
    const fullStackAi = [
      "tile:roads",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search",
      "ai:scene",
    ];
    const fullStackBoundaries = [
      "tile:roads",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search",
      "boundaries",
    ];
    const fullStackFeatures = [
      "tile:roads",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search",
      "features:roads",
    ];
    const terrainOnly = ["dem:terrain"];

    const check = (
      fams: string[],
      expected: Record<CoverageFamilyFilter, boolean>,
    ) => {
      for (const [filter, want] of Object.entries(expected) as Array<
        [CoverageFamilyFilter, boolean]
      >) {
        expect(matchesCoverageFamily(fams, filter)).toBe(want);
      }
    };

    check(geomOnly, {
      all: true,
      geometry: true,
      "geometry-driving": false,
      "nav-driving": false,
      routing: false,
      "nav-full": false,
      "full-stack": false,
      terrain: false,
    });
    check(geomDriving, {
      all: true,
      geometry: true,
      "geometry-driving": true,
      "nav-driving": false,
      routing: true,
      "nav-full": false,
      "full-stack": false,
      terrain: false,
    });
    check(geomGenericRouting, {
      all: true,
      geometry: true,
      "geometry-driving": true,
      "nav-driving": false,
      routing: true,
      "nav-full": false,
      "full-stack": false,
      terrain: false,
    });
    check(navDriving, {
      all: true,
      geometry: true,
      "geometry-driving": true,
      "nav-driving": true,
      routing: true,
      "nav-full": false,
      "full-stack": false,
      terrain: false,
    });
    check(navFull, {
      all: true,
      geometry: true,
      "geometry-driving": true,
      "nav-driving": true,
      routing: true,
      "nav-full": true,
      "full-stack": false,
      terrain: false,
    });
    // Strict full-stack REQUIRES all 3 routing modes (driving-only + ai-scene is NOT full-stack!).
    check(drivingWithAiNotFull, {
      all: true,
      geometry: true,
      "geometry-driving": true,
      "nav-driving": true,
      routing: true,
      "nav-full": false,
      "full-stack": false,
      terrain: false,
    });
    for (const fs of [
      fullStackObjects,
      fullStackAi,
      fullStackBoundaries,
      fullStackFeatures,
    ]) {
      check(fs, {
        all: true,
        geometry: true,
        "geometry-driving": true,
        "nav-driving": true,
        routing: true,
        "nav-full": true,
        "full-stack": true,
        terrain: false,
      });
    }
    check(terrainOnly, {
      all: true,
      geometry: false,
      "geometry-driving": false,
      "nav-driving": false,
      routing: false,
      "nav-full": false,
      "full-stack": false,
      terrain: true,
    });
  });

  test("templateForCoverageFamily maps all 5 capability profiles cleanly", () => {
    expect(templateForCoverageFamily("geometry")).toBe("world-geometry");
    expect(templateForCoverageFamily("geometry-driving")).toBe(
      "world-geometry-driving",
    );
    expect(templateForCoverageFamily("nav-driving")).toBe("world-nav-driving");
    expect(templateForCoverageFamily("nav-full")).toBe("regional-nav");
    expect(templateForCoverageFamily("routing")).toBe("regional-nav");
    expect(templateForCoverageFamily("full-stack")).toBe("regional-full");
    expect(templateForCoverageFamily("all")).toBe("world-geometry");
  });
});

describe("4. Preparations.createBatch: Upfront Admission, Upgrade-Aware Shards & Continent-Matched PBFs", () => {
  test("6-shard NA batch passes upfront on 104.6 GiB free, blocks atomically on 25 GiB free, allows upgrading geometry -> full-stack, and rejects wrong-continent PBFs", async () => {
    const dir = await mkdtemp("/tmp/atlas-shard-cap-prep-");
    const sourcesDir = join(dir, "sources");
    const hostedDir = join(dir, "hosted");
    await mkdir(hostedDir, { recursive: true });
    const access = adminAccess();
    const stubWorker = join(dir, "stub-worker.ts");
    await writeFile(
      stubWorker,
      `process.on("message", (msg: any) => { if (msg?.type === "cancel") process.exit(0); });\nsetTimeout(() => process.exit(0), 15_000);\n`,
    );

    try {
      const naPbf = await seedVerifiedPbf(sourcesDir, {
        id: "11111111111111111111111111111111",
        kind: "north-america",
        name: "OSM North America",
        url: "https://download.geofabrik.de/north-america/north-america-261208.osm.pbf",
        payload: "north-america-pbf-fixture",
      });

      let simulatedFreeGib = 104.6;
      const preparations = await Preparations.open(
        hostedDir,
        undefined,
        undefined,
        access,
        {
          workerPath: stubWorker,
          readStorage: async () => ({
            availableBytes: Math.round(simulatedFreeGib * GIB),
            totalBytes: Math.round(200 * GIB),
            checkedAt: new Date().toISOString(),
          }),
        },
      );

      try {
        // 1. Wrong-continent shard (Tokyo, Asia) with ONLY North America PBF cached MUST throw a clear error!
        await expect(
          preparations.createBatch({
            template: "world-geometry",
            shards: ["z5/28/12"],
          }),
        ).rejects.toThrow(/Asia.*Planet PBF/i);
        expect(preparations.jobs.size).toBe(0);

        // 2. Low-disk upfront admission throws StorageWarning with full breakdown and leaves ZERO partial jobs queued!
        const sixNaShards = [
          "z5/8/11", // Great Lakes (3850 MiB)
          "z5/9/12", // US Mid-Atlantic (3680 MiB)
          "z5/9/11", // US Northeast (3450 MiB)
          "z5/5/12", // California (3420 MiB)
          "z5/8/12", // US Southeast (2860 MiB)
          "z5/5/11", // Pacific Northwest (2150 MiB)
        ];
        simulatedFreeGib = 25.0;
        let lowDiskErr: unknown;
        try {
          await preparations.createBatch({
            template: "world-geometry",
            shards: sixNaShards,
            autoPruneScratch: true,
          });
        } catch (e) {
          lowDiskErr = e;
        }
        expect(lowDiskErr).toBeInstanceOf(StorageWarning);
        const warn = (lowDiskErr as StorageWarning).storageWarning;
        expect(warn.shardCount).toBe(6);
        expect(warn.reserveBytes).toBe(BUILD_DISK_FLOOR);
        expect(warn.outputBytes).toBeGreaterThan(18 * GIB);
        expect(warn.scratchBytes).toBeGreaterThan(6 * GIB);
        expect(warn.estimatedBytes / GIB).toBeGreaterThan(36);
        expect(warn.estimatedBytes / GIB).toBeLessThan(40);
        // Atomicity: ZERO jobs were half-queued when upfront admission rejected!
        expect(preparations.jobs.size).toBe(0);

        // 3. On 104.6 GiB free (Earthly VPS disk), the exact same 6-shard batch succeeds WITHOUT allowStorageRisk!
        simulatedFreeGib = 104.6;
        const batch6 = await preparations.createBatch({
          template: "world-geometry",
          shards: sixNaShards,
          autoPruneScratch: true,
        });
        expect(batch6.queuedCount).toBe(6);
        expect(batch6.skippedShards).toEqual([]);
        expect(batch6.jobs.every((j) => j.cachedSource?.id === naPbf.id)).toBe(
          true,
        );

        // 4. Re-requesting the SAME template (`world-geometry`) skips existing shard z5/8/11.
        const dupGeom = await preparations.createBatch({
          template: "world-geometry",
          shards: ["z5/8/11"],
        });
        expect(dupGeom.queuedCount).toBe(0);
        expect(dupGeom.skippedShards).toEqual(["z5/8/11"]);

        // 5. Upgrade-aware existingShards: upgrading z5/8/11 from geometry -> driving / nav / full-stack is NOT skipped!
        expect(
          jobSatisfiesBatchTemplate(batch6.jobs[0]!, "world-geometry"),
        ).toBe(true);
        expect(
          jobSatisfiesBatchTemplate(batch6.jobs[0]!, "world-geometry-driving"),
        ).toBe(false);
        expect(
          jobSatisfiesBatchTemplate(batch6.jobs[0]!, "world-nav-driving"),
        ).toBe(false);
        expect(
          jobSatisfiesBatchTemplate(batch6.jobs[0]!, "regional-nav"),
        ).toBe(false);
        expect(
          jobSatisfiesBatchTemplate(batch6.jobs[0]!, "regional-full"),
        ).toBe(false);

        const upgradeFull = await preparations.createBatch({
          template: "regional-full",
          shards: ["z5/8/11"],
          allowStorageRisk: true,
        });
        expect(upgradeFull.queuedCount).toBe(1);
        expect(upgradeFull.skippedShards).toEqual([]);
        expect(upgradeFull.jobs[0]!.selection.aiScene).toBe(true);
        expect(upgradeFull.jobs[0]!.selection.profiles).toEqual([
          "walking",
          "cycling",
          "driving",
        ]);
        expect(upgradeFull.jobs[0]!.selection.featureKinds.length).toBeGreaterThan(
          0,
        );

        // Once regional-full is queued, re-requesting regional-full or regional-nav for z5/8/11 skips cleanly!
        const dupFull = await preparations.createBatch({
          template: "regional-full",
          shards: ["z5/8/11"],
        });
        expect(dupFull.queuedCount).toBe(0);
        expect(dupFull.skippedShards).toEqual(["z5/8/11"]);

        const lowerNav = await preparations.createBatch({
          template: "regional-nav",
          shards: ["z5/8/11"],
        });
        expect(lowerNav.queuedCount).toBe(0);
        expect(lowerNav.skippedShards).toEqual(["z5/8/11"]);

        // 6. Multi-continent batch resolves a different matching continent PBF per item when Planet is absent!
        const euPbf = await seedVerifiedPbf(sourcesDir, {
          id: "22222222222222222222222222222222",
          kind: "europe",
          name: "OSM Europe",
          url: "https://download.geofabrik.de/europe/europe-261208.osm.pbf",
          payload: "europe-pbf-fixture",
        });
        const multiContinent = await preparations.createBatch({
          template: "world-geometry",
          shards: ["z5/7/12", "z5/15/10"], // Dallas (NA) + London (Europe)
          autoPruneScratch: true,
        });
        expect(multiContinent.queuedCount).toBe(2);
        const byShard = new Map(
          multiContinent.jobs.map((j) => [j.shard!, j.cachedSource?.id]),
        );
        expect(byShard.get("z5/7/12")).toBe(naPbf.id);
        expect(byShard.get("z5/15/10")).toBe(euPbf.id);
      } finally {
        await preparations.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("5. Federation Continent-Aware Coverage, Auto-Planner & 5-Tier Contribution Execution", () => {
  test("North America PBF sets canCompileForContinent only for NA, never plans Japan compiles, and passes per-item capability families to queueShardBuilds", async () => {
    const dir = await mkdtemp("/tmp/atlas-shard-cap-fed-");
    const access = adminAccess();
    const queuedCalls: Array<{ shards: string[]; family: CoverageFamilyFilter }> =
      [];
    const localPubkey = getPublicKey(generateSecretKey());

    try {
      const preparations = await Preparations.open(
        join(dir, "hosted"),
        undefined,
        undefined,
        access,
        { readStorage: fakeDisk(104.6) },
      );
      const uploads = await ArchiveUploads.open(
        join(dir, "imports"),
        preparations,
        access,
      );
      const federation = await Federation.open(
        join(dir, "federation"),
        access,
        () => [],
        uploads,
        {
          storageDir: dir,
          localIdentity: () => ({
            npub: "npub1testlocal",
            pubkeyHex: localPubkey,
            name: "Earthly VPS",
          }),
          localPbfs: () => [
            {
              id: "na-pbf-1",
              kind: "north-america",
              name: "OSM North America",
              sha256: "b".repeat(64),
              bytes: Math.round(18.2 * GIB),
              bounds: sourceBoundsForKind("north-america"),
            },
          ],
          queueShardBuilds: async (req) => {
            queuedCalls.push({ shards: [...req.shards], family: req.family });
            return {
              queuedIds: req.shards.map((s) => `job-${req.family}-${s}`),
              skipped: [],
            };
          },
        },
      );

      try {
        // Mark z5/8/11 (NA) as locally hosted with geometry only.
        federation.setObservedRemoteShards([
          {
            shard: "z5/8/11",
            pubkeyHex: localPubkey,
            name: "Earthly VPS",
            families: ["tile:land", "tile:roads", "labels"],
            bytes: Math.round(3.76 * GIB),
            canMirror: false,
          },
        ]);

        // Geometry view: NA z5/8/11 is localHosted=true, canCompile=false, canCompileForContinent=true!
        const geomCov = await federation.networkCoverage("geometry");
        const naHosted = geomCov.cells.find((c) => c.shard === "z5/8/11")!;
        const naOpen = geomCov.cells.find((c) => c.shard === "z5/9/12")!;
        const tokyo = geomCov.cells.find((c) => c.shard === "z5/28/12")!;

        expect(naHosted.localHosted).toBe(true);
        expect(naHosted.canCompile).toBe(false);
        expect(naHosted.canCompileForContinent).toBe(true);
        expect(naHosted.estimatedGeometryDrivingBytes).toBeGreaterThan(
          naHosted.estimatedGeometryBytes,
        );
        expect(naHosted.estimatedNavDrivingBytes).toBeGreaterThan(
          naHosted.estimatedGeometryDrivingBytes,
        );
        expect(naHosted.estimatedNavFullBytes).toBeGreaterThan(
          naHosted.estimatedNavDrivingBytes,
        );
        expect(naHosted.estimatedFullStackBytes).toBeGreaterThan(
          naHosted.estimatedNavFullBytes,
        );

        expect(naOpen.localHosted).toBe(false);
        expect(naOpen.canCompile).toBe(true);
        expect(naOpen.canCompileForContinent).toBe(true);

        // Tokyo (Asia) MUST NOT be compilable with only a North America PBF!
        expect(tokyo.canCompile).toBe(false);
        expect(tokyo.canCompileForContinent).toBe(false);

        // Full-stack view: local geometry-only z5/8/11 does NOT count as localHosted for full-stack!
        const fullCov = await federation.networkCoverage("full-stack");
        const naHostedFull = fullCov.cells.find((c) => c.shard === "z5/8/11")!;
        expect(naHostedFull.localHosted).toBe(false);
        expect(naHostedFull.canCompile).toBe(true);
        expect(naHostedFull.canCompileForContinent).toBe(true);

        // Plan for Asia with only NA PBF -> 0 compile items (never queues Japan compiles!).
        const asiaPlan = await federation.planNetworkContribution({
          budgetGb: 25,
          strategy: "fill-gaps",
          continent: "asia",
          family: "geometry",
        });
        expect(asiaPlan.items).toHaveLength(0);
        expect(asiaPlan.compileCount).toBe(0);

        // Worldwide plan with nav-driving -> ONLY proposes North America compile cells, preserving family!
        const worldNavPlan = await federation.planNetworkContribution({
          budgetGb: 20,
          strategy: "fill-gaps",
          family: "nav-driving",
        });
        expect(worldNavPlan.family).toBe("nav-driving");
        expect(worldNavPlan.items.length).toBeGreaterThan(0);
        expect(
          worldNavPlan.items.every(
            (i) =>
              i.continent === "north-america" &&
              i.action === "compile" &&
              i.family === "nav-driving" &&
              i.estimatedBytes ===
                Z5_LAND_CELL_MAP.get(i.shard)?.estimatedNavDrivingBytes,
          ),
        ).toBe(true);

        // Execute multi-family compile items (all 5 tiers) -> passes exact family per group!
        const execResult = await federation.executeNetworkContribution({
          items: [
            { shard: "z5/9/12", action: "compile", family: "geometry" },
            { shard: "z5/9/11", action: "compile", family: "geometry-driving" },
            { shard: "z5/5/12", action: "compile", family: "nav-driving" },
            { shard: "z5/8/12", action: "compile", family: "nav-full" },
            { shard: "z5/8/11", action: "compile", family: "full-stack" },
          ],
          autoPruneScratch: true,
          autoUpdateManifest: true,
        });
        expect(execResult.ok).toBe(true);
        expect(execResult.queuedBuilds).toHaveLength(5);
        expect(queuedCalls).toEqual([
          { shards: ["z5/9/12"], family: "geometry" },
          { shards: ["z5/9/11"], family: "geometry-driving" },
          { shards: ["z5/5/12"], family: "nav-driving" },
          { shards: ["z5/8/12"], family: "nav-full" },
          { shards: ["z5/8/11"], family: "full-stack" },
        ]);
      } finally {
        await federation.close();
        await preparations.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("end-to-end Federation -> Preparations wiring executes 20 GB NA Donate plan on 104.6 GiB free and upgrades hosted geometry shard to full-stack", async () => {
    const dir = await mkdtemp("/tmp/atlas-shard-e2e-");
    const sourcesDir = join(dir, "sources");
    const hostedDir = join(dir, "hosted");
    await mkdir(hostedDir, { recursive: true });
    const access = adminAccess();
    const stubWorker = join(dir, "stub-worker.ts");
    await writeFile(
      stubWorker,
      `process.on("message", (msg: any) => { if (msg?.type === "cancel") process.exit(0); });\nsetTimeout(() => process.exit(0), 15_000);\n`,
    );

    try {
      const naPbf = await seedVerifiedPbf(sourcesDir, {
        id: "33333333333333333333333333333333",
        kind: "north-america",
        name: "OSM North America",
        url: "https://download.geofabrik.de/north-america/north-america-261208.osm.pbf",
        payload: "na-pbf-e2e-bytes",
      });
      const preparations = await Preparations.open(
        hostedDir,
        undefined,
        undefined,
        access,
        { workerPath: stubWorker, readStorage: fakeDisk(104.6) },
      );
      const uploads = await ArchiveUploads.open(
        join(dir, "imports"),
        preparations,
        access,
      );
      const federation = await Federation.open(
        join(dir, "federation"),
        access,
        () => [],
        uploads,
        {
          storageDir: dir,
          localPbfs: () => [
            {
              id: naPbf.id,
              kind: naPbf.kind,
              name: naPbf.name,
              sha256: naPbf.sha256,
              bytes: Math.round(18.2 * GIB),
              bounds: sourceBoundsForKind(naPbf.kind),
            },
          ],
          queueShardBuilds: async (req) => {
            const batch = await preparations.createBatch({
              template: templateForCoverageFamily(req.family),
              shards: req.shards,
              cachedSourceId: req.cachedSourceId,
              autoPruneScratch: req.autoPruneScratch,
              autoUpdateManifest: req.autoUpdateManifest,
              allowStorageRisk: req.allowStorageRisk,
            });
            return {
              queuedIds: batch.jobs.map((j) => j.id),
              skipped: batch.skippedShards,
            };
          },
        },
      );

      try {
        // 1. Plan 20 GB NA geometry Donate bundle -> execute WITHOUT allowStorageRisk on 104.6 GiB free!
        const plan = await federation.planNetworkContribution({
          budgetGb: 20,
          strategy: "fill-gaps",
          continent: "north-america",
          family: "geometry",
        });
        expect(plan.items.length).toBeGreaterThanOrEqual(5);
        expect(plan.totalEstimatedBytes).toBeLessThanOrEqual(20 * GIB);
        const exec = await federation.executeNetworkContribution({
          items: plan.items,
          autoPruneScratch: true,
          autoUpdateManifest: true,
        });
        expect(exec.ok).toBe(true);
        expect(exec.queuedBuilds).toHaveLength(plan.items.length);
        expect(exec.skipped).toEqual([]);

        // 2. Upgrade the first queued geometry shard to full-stack -> NOT skipped!
        const firstShard = plan.items[0]!.shard;
        const upgradeExec = await federation.executeNetworkContribution({
          items: [{ shard: firstShard, action: "compile", family: "full-stack" }],
          autoPruneScratch: true,
          autoUpdateManifest: true,
        });
        expect(upgradeExec.ok).toBe(true);
        expect(upgradeExec.queuedBuilds).toHaveLength(1);
        expect(upgradeExec.skipped).toEqual([]);
        const upgradedJob = preparations.jobs.get(upgradeExec.queuedBuilds[0]!)!;
        expect(upgradedJob.shard).toBe(firstShard);
        expect(upgradedJob.batchMeta?.template).toBe("regional-full");
        expect(upgradedJob.selection.aiScene).toBe(true);
        expect(upgradedJob.selection.profiles).toEqual([
          "walking",
          "cycling",
          "driving",
        ]);
      } finally {
        await federation.close();
        await preparations.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
