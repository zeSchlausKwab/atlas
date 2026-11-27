import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { unproject, type Manifest } from "../packages/format/src/index";
import { validatePolygon } from "../packages/offline/src/geometry";
import {
  capabilityScale,
  densityWeightAt,
  densityWeightForBounds,
  estimateChunkBytes,
  isLandCell,
} from "../packages/coverage/src/density-grid";
import {
  CONTRIBUTION_COLORS,
  CONTRIBUTION_DISK_RESERVE,
  planContribution,
  snapBoundsToZ11,
  type BuildAction,
  type ContributionSource,
  type LocalPbfInfo,
  type MirrorAction,
} from "../packages/coverage/src/contribute";

const GIB = 1024 ** 3;
const EPOCH_CURRENT = "a".repeat(64);
const EPOCH_OLD = "b".repeat(64);

function fullManifest(
  name: string,
  bounds: [number, number, number, number],
  opts: {
    epoch?: string;
    sourceDate?: string;
    snapshot?: string;
    partialCapabilities?: boolean;
    noRouting?: boolean;
  } = {},
): Manifest {
  const epoch = opts.epoch ?? EPOCH_CURRENT;
  const capabilities = opts.partialCapabilities
    ? ["vector-rendering", "map-labels"]
    : [
        "vector-rendering",
        "map-labels",
        ...(opts.noRouting ? [] : ["transport-routing"]),
        "location-search",
        "reverse-street",
        "ai-scene",
        "peak-query",
        "feature-extraction",
      ];
  return {
    format: "atlas",
    version: 1,
    name,
    snapshot: opts.snapshot ?? epoch,
    source: {
      url: "https://download.geofabrik.de/europe-261120.osm.pbf",
      sha256: epoch,
      attribution: "OpenStreetMap",
      extraction: {
        bounds: [...bounds],
        strategy: "complete-ways",
        sourceDate: opts.sourceDate ?? "2026-11-20",
      },
    },
    bounds,
    minZoom: 0,
    maxZoom: 16,
    features: 1000,
    peaks: 10,
    places: [],
    capabilities,
    tileLayers: ["land", "water", "buildings", "roads", "railways", "peaks"],
    featureKinds: opts.partialCapabilities
      ? undefined
      : ["buildings", "water", "railways", "roads", "land", "boundaries", "objects"],
    limitations: [],
    ...(opts.partialCapabilities || opts.noRouting
      ? {}
      : {
          transport: {
            version: 1,
            federation: {
              version: 1,
              namespace: "openstreetmap",
              sourceRevision: epoch,
              contract: "atlas-osm-transport-v1",
              segmentIdentity: "osm-way-segment-v1",
              completeBounds: [...bounds],
            },
            profiles: {
              driving: {
                prefix: "routing/driving/cells",
                zoom: 14,
                codec: "rcl4",
                overlayCodec: "mld1",
                count: 100,
                nodes: 1000,
                segments: 2000,
                turns: 50,
                skippedWays: 0,
                unsupportedRestrictions: 0,
                excludedRestrictionWays: 0,
              },
              cycling: {
                prefix: "routing/cycling/cells",
                zoom: 14,
                codec: "rcl4",
                overlayCodec: "mld1",
                count: 100,
                nodes: 1000,
                segments: 2000,
                turns: 50,
                skippedWays: 0,
                unsupportedRestrictions: 0,
                excludedRestrictionWays: 0,
              },
              walking: {
                prefix: "routing/walking/cells",
                zoom: 14,
                codec: "rcl4",
                overlayCodec: "mld1",
                count: 100,
                nodes: 1000,
                segments: 2000,
                turns: 50,
                skippedWays: 0,
                unsupportedRestrictions: 0,
                excludedRestrictionWays: 0,
              },
            },
          },
        }),
  };
}

function makeSource(
  id: string,
  name: string,
  bounds: [number, number, number, number],
  opts: {
    location?: "local" | "remote";
    verified?: boolean;
    bytes?: number;
    root?: string;
    publisher?: string;
    trust?: "local" | "trusted" | "community";
    epoch?: string;
    sourceDate?: string;
    partialCapabilities?: boolean;
    noRouting?: boolean;
    canMirror?: boolean;
  } = {},
): ContributionSource {
  const epoch = opts.epoch ?? EPOCH_CURRENT;
  return {
    id,
    manifest: fullManifest(name, bounds, {
      epoch,
      sourceDate: opts.sourceDate,
      snapshot: opts.root ?? id.padEnd(64, "0").slice(0, 64),
      partialCapabilities: opts.partialCapabilities,
      noRouting: opts.noRouting,
    }),
    location: opts.location ?? "remote",
    verified: opts.verified ?? true,
    bytes: opts.bytes ?? 6 * GIB,
    root: opts.root ?? id.padEnd(64, "0").slice(0, 64),
    publisher: opts.publisher,
    trust: opts.trust ?? (opts.location === "local" ? "local" : "trusted"),
    sourceSha256: epoch,
    sourceDate: opts.sourceDate ?? "2026-11-20",
    canMirror: opts.canMirror,
  };
}

const EUROPE_PBF: LocalPbfInfo = {
  id: "pbf-europe",
  kind: "europe",
  name: "OSM Europe (2026-11-20)",
  sha256: EPOCH_CURRENT,
  bytes: 31 * GIB,
  sourceDate: "2026-11-20",
};

describe("density-grid landmass & empirical byte estimation", () => {
  test("source stays compact (< 6 KiB)", () => {
    const size = statSync("packages/coverage/src/density-grid.ts").size;
    expect(size).toBeLessThan(6144);
  });

  test("calibrates empirically against Eastern Austria (~2.1 GiB) and DACH (~45-55 GiB)", () => {
    const easternAustria = estimateChunkBytes([15.3, 47.6, 16.8, 48.6], "full") / GIB;
    expect(easternAustria).toBeGreaterThan(1.8);
    expect(easternAustria).toBeLessThan(2.4);

    const dach = estimateChunkBytes([6.0, 46.5, 15.5, 50.5], "full") / GIB;
    expect(dach).toBeGreaterThanOrEqual(45);
    expect(dach).toBeLessThanOrEqual(55);

    const nav = estimateChunkBytes([6.0, 46.5, 15.5, 50.5], "navigation");
    const display = estimateChunkBytes([6.0, 46.5, 15.5, 50.5], "display");
    const routing = estimateChunkBytes([6.0, 46.5, 15.5, 50.5], "routing");
    const full = estimateChunkBytes([6.0, 46.5, 15.5, 50.5], "full");
    expect(nav / full).toBeCloseTo(0.55, 2);
    expect(display / full).toBeCloseTo(0.35, 2);
    expect(routing / full).toBeCloseTo(0.25, 2);

    expect(capabilityScale(["tile:roads", "routing:driving"])).toBeGreaterThan(0.1);
    expect(capabilityScale([])).toBe(0);
  });

  test("distinguishes ultra-dense metros, developed regions, sparse deserts, and oceans", () => {
    // Ultra-dense metros (DACH, Benelux, Japan, US Northeast)
    expect(densityWeightAt(16.37, 48.21)).toBe(1.0); // Vienna
    expect(densityWeightAt(4.9, 52.37)).toBe(1.0); // Amsterdam
    expect(densityWeightAt(139.69, 35.69)).toBe(1.0); // Tokyo
    expect(densityWeightAt(-74.0, 40.71)).toBe(1.0); // NYC

    // Sparse deserts & tundra
    expect(densityWeightAt(5.0, 23.0)).toBeLessThanOrEqual(0.25); // Sahara
    expect(densityWeightAt(132.0, -24.0)).toBeLessThanOrEqual(0.25); // Outback
    expect(densityWeightAt(105.0, 65.0)).toBeLessThanOrEqual(0.25); // Siberia
    expect(densityWeightAt(5.0, 23.0)).toBeGreaterThan(0);

    // Dense > sparse for equal-area boxes
    const dachDensity = densityWeightForBounds([8, 47, 13, 50]);
    const saharaDensity = densityWeightForBounds([5, 20, 10, 23]);
    expect(dachDensity).toBeGreaterThan(saharaDensity * 3);

    // Ocean & polar exclusion
    expect(isLandCell([-42, 20, -30, 32])).toBe(false); // Mid-Atlantic
    expect(isLandCell([-155, -10, -135, 10])).toBe(false); // Mid-Pacific
    expect(isLandCell([70, -25, 80, -15])).toBe(false); // Indian Ocean
    expect(isLandCell([0, -65, 20, -58])).toBe(false); // Southern Ocean
    expect(isLandCell([0, 78, 20, 84])).toBe(false); // High Arctic
    expect(estimateChunkBytes([-42, 20, -30, 32], "full")).toBe(0);

    // Inhabited islands & continents are land
    expect(isLandCell([-158.5, 21.0, -157.5, 21.8])).toBe(true); // Honolulu
    expect(isLandCell([-22.5, 63.8, -21.0, 64.5])).toBe(true); // Reykjavik
    expect(isLandCell([15.3, 47.6, 16.9, 48.5])).toBe(true); // Eastern Austria
  });
});

describe("snapBoundsToZ11 alignment & seam overlap padding", () => {
  test("snaps cleanly to exact 2048×2048 Web Mercator z11 grid and is idempotent", () => {
    const input: [number, number, number, number] = [15.3, 47.6, 16.98, 48.48];
    const snapped = snapBoundsToZ11(input);

    const { x0, x1, y0, y1 } = snapped.z11Bounds;
    expect(Number.isInteger(x0) && Number.isInteger(x1)).toBe(true);
    expect(Number.isInteger(y0) && Number.isInteger(y1)).toBe(true);
    expect(x0).toBeLessThanOrEqual(x1);
    expect(y0).toBeLessThanOrEqual(y1);

    const expectedSW = unproject(x0 / 2048, (y1 + 1) / 2048);
    const expectedNE = unproject((x1 + 1) / 2048, y0 / 2048);
    expect(snapped.bounds[0]).toBeCloseTo(expectedSW[0], 10);
    expect(snapped.bounds[1]).toBeCloseTo(expectedSW[1], 10);
    expect(snapped.bounds[2]).toBeCloseTo(expectedNE[0], 10);
    expect(snapped.bounds[3]).toBeCloseTo(expectedNE[1], 10);

    // Fully contains original bounds
    expect(snapped.bounds[0]).toBeLessThanOrEqual(input[0] + 1e-9);
    expect(snapped.bounds[1]).toBeLessThanOrEqual(input[1] + 1e-9);
    expect(snapped.bounds[2]).toBeGreaterThanOrEqual(input[2] - 1e-9);
    expect(snapped.bounds[3]).toBeGreaterThanOrEqual(input[3] - 1e-9);

    // Idempotent on re-snap
    const resnapped = snapBoundsToZ11(snapped.bounds);
    expect(resnapped.z11Bounds).toEqual(snapped.z11Bounds);

    // Valid Atlas 4-corner polygon
    expect(snapped.polygon).toHaveLength(4);
    expect(() => validatePolygon(snapped.polygon)).not.toThrow();
    expect(snapped.paddingCells).toBe(1);
    expect(snapped.adjacentNeighbors).toBe(0);
  });

  test("sets paddingCells = 2 when adjacent to existing routing chunks, 1 when isolated", () => {
    const base = snapBoundsToZ11([15.3, 47.6, 16.98, 48.48]);
    // Neighbor touching exact west boundary
    const westNeighbor: [number, number, number, number] = [
      unproject((base.z11Bounds.x0 - 4) / 2048, (base.z11Bounds.y1 + 1) / 2048)[0],
      base.bounds[1],
      base.bounds[0],
      base.bounds[3],
    ];
    const adjacent = snapBoundsToZ11(base.bounds, [westNeighbor]);
    expect(adjacent.paddingCells).toBe(2);
    expect(adjacent.adjacentNeighbors).toBe(1);

    // Distant neighbor in France (far west)
    const distant = snapBoundsToZ11(base.bounds, [[0.0, 45.0, 4.0, 49.0]]);
    expect(distant.paddingCells).toBe(1);
    expect(distant.adjacentNeighbors).toBe(0);

    expect(() => snapBoundsToZ11([10, 48, 8, 49])).toThrow("Invalid bounds");
  });
});

describe("planContribution volunteer planner", () => {
  // Synthetic Central/Eastern Europe network in scope [6, 45, 22, 53] (16°×8° -> z6, or zoomed <=12°×12° -> z7)
  // Let's test a 12°×8° regional scope [6, 45, 18, 53] (uses crisp z7 grid ~5x5 cells!)
  const scope: [number, number, number, number] = [6, 45, 18, 53];

  const networkSources = (): ContributionSource[] => [
    // 1. Resilient region [6, 49, 11.5, 53]: 2 independent publishers hosting the same verified current-epoch archive
    makeSource("res-a", "Rhineland & Ruhr", [6, 49, 11.5, 53], {
      location: "remote",
      publisher: "pub-alpha",
      root: "1".repeat(64),
      bytes: 12 * GIB,
    }),
    makeSource("res-b", "Rhineland & Ruhr", [6, 49, 11.5, 53], {
      location: "remote",
      publisher: "pub-beta",
      root: "1".repeat(64),
      bytes: 12 * GIB,
    }),

    // 2. Fragile 1-host remote chunk [6, 45, 11.5, 49] (published TWICE by same publisher to test host dedup!)
    makeSource("frag-1", "Switzerland & Swabia", [6, 45, 11.5, 49], {
      location: "remote",
      publisher: "pub-gamma",
      root: "2".repeat(64),
      bytes: 10 * GIB,
    }),
    makeSource("frag-1-dup", "Switzerland & Swabia", [6, 45, 11.5, 49], {
      location: "remote",
      publisher: "pub-gamma",
      root: "2".repeat(64),
      bytes: 10 * GIB,
    }),

    // 3. Second fragile 1-host remote chunk [11.5, 45, 14.5, 49]
    makeSource("frag-2", "Bavaria & Tyrol", [11.5, 45, 14.5, 49], {
      location: "remote",
      publisher: "pub-delta",
      root: "3".repeat(64),
      bytes: 9 * GIB,
    }),

    // 4. Stale older-epoch chunk [11.5, 49, 14.5, 53] (should NOT be mirrored; classified stale)
    makeSource("stale-1", "Saxony & Bohemia (old)", [11.5, 49, 14.5, 53], {
      location: "remote",
      publisher: "pub-epsilon",
      root: "4".repeat(64),
      epoch: EPOCH_OLD,
      sourceDate: "2025-05-01",
      bytes: 8 * GIB,
    }),

    // 5. Local chunk [14.5, 45, 16.5, 47] (already hosted locally; must NOT be mirrored)
    makeSource("local-1", "Styria & Slovenia", [14.5, 45, 16.5, 47], {
      location: "local",
      root: "5".repeat(64),
      bytes: 4 * GIB,
    }),

    // 6. Unverified remote chunk over hole [14.5, 49, 18, 53] (must be ignored!)
    makeSource("unverified-1", "Silesia (unverified)", [14.5, 49, 18, 53], {
      location: "remote",
      verified: false,
      publisher: "pub-untrusted",
      root: "6".repeat(64),
      bytes: 7 * GIB,
    }),
    // Note: [14.5, 47, 18, 53] remains uncovered ("hole")!
  ];

  test("90 GB balanced plan classifies holes/fragile/stale/resilient, deduplicates hosts, and packs mirrors + z11 builds", () => {
    const plan = planContribution(
      {
        budgetBytes: 90 * GIB,
        freeDiskBytes: 250 * GIB,
        strategy: "balanced",
        preset: "full",
        scopeBounds: scope,
        targetEpoch: EPOCH_CURRENT,
      },
      networkSources(),
      [EUROPE_PBF],
    );

    expect(plan.version).toBe(1);
    expect(plan.effectiveBudgetBytes).toBe(90 * GIB);
    expect(plan.targetEpoch).toBe(EPOCH_CURRENT);

    // Every classification category is present and accounted for
    expect(plan.summary.totalLandCells).toBeGreaterThan(10);
    expect(plan.summary.holeCells).toBeGreaterThan(0);
    expect(plan.summary.fragileCells).toBeGreaterThan(0);
    expect(plan.summary.staleCells).toBeGreaterThan(0);
    expect(plan.summary.resilientCells).toBeGreaterThan(0);
    expect(
      plan.summary.holeCells +
        plan.summary.fragileCells +
        plan.summary.staleCells +
        plan.summary.resilientCells,
    ).toBe(plan.summary.totalLandCells);

    // Budget safety
    expect(plan.summary.allocatedBytes).toBeLessThanOrEqual(plan.effectiveBudgetBytes);
    expect(plan.summary.allocatedBytes).toBe(
      plan.summary.mirrorBytes + plan.summary.estimatedBuildBytes,
    );
    expect(plan.summary.mirrorBytes).toBeLessThanOrEqual(Math.floor(90 * GIB * 0.35));

    const mirrors = plan.actions.filter((a): a is MirrorAction => a.kind === "mirror");
    const builds = plan.actions.filter((a): a is BuildAction => a.kind === "build");
    expect(mirrors.length).toBeGreaterThanOrEqual(2);
    expect(builds.length).toBeGreaterThanOrEqual(1);

    // Mirrors target ONLY verified remote 1-host chunks on targetEpoch (deduped, no local/resilient/stale/unverified)
    const mirrorIds = mirrors.map((m) => m.sourceId);
    expect(mirrorIds).toContain("frag-1");
    expect(mirrorIds).toContain("frag-2");
    expect(mirrorIds).not.toContain("frag-1-dup");
    expect(mirrorIds).not.toContain("res-a");
    expect(mirrorIds).not.toContain("res-b");
    expect(mirrorIds).not.toContain("stale-1");
    expect(mirrorIds).not.toContain("local-1");
    expect(mirrorIds).not.toContain("unverified-1");
    for (const m of mirrors) {
      expect(m.currentHosts).toBe(1);
      expect(m.newHosts).toBe(2);
    }

    // Builds are z11-aligned, <= 25 GiB each, matched to Europe PBF, and have seam padding = 2 near existing routing chunks
    for (const b of builds) {
      expect(b.estimatedBytes).toBeLessThanOrEqual(25 * GIB);
      expect(b.estimatedScratchBytes).toBeGreaterThan(b.estimatedBytes);
      expect(b.readyToBuild).toBe(true);
      expect(b.matchedPbfId).toBe(EUROPE_PBF.id);
      expect(b.matchedPbfName).toBe(EUROPE_PBF.name);
      expect(b.blockingNote).toBeUndefined();
      expect(() => validatePolygon(b.polygon)).not.toThrow();
      // Exact z11 alignment idempotence
      expect(snapBoundsToZ11(b.bounds).z11Bounds).toEqual(b.z11Bounds);
    }
    expect(builds.some((b) => b.paddingCells === 2)).toBe(true);

    // GeoJSON heatmap carries vibrant palette colors and closed rings
    expect(plan.heatmap.type).toBe("FeatureCollection");
    const cellFeats = plan.heatmap.features.filter((f) => f.properties?.kind === "cell");
    const mirrorFeats = plan.heatmap.features.filter((f) => f.properties?.kind === "proposed-mirror");
    const buildFeats = plan.heatmap.features.filter((f) => f.properties?.kind === "proposed-build");
    expect(cellFeats).toHaveLength(plan.summary.totalLandCells);
    expect(mirrorFeats).toHaveLength(mirrors.length);
    expect(buildFeats).toHaveLength(builds.length);

    for (const f of plan.heatmap.features) {
      const coords = (f.geometry as { coordinates: number[][][] }).coordinates[0]!;
      expect(coords).toHaveLength(5);
      expect(coords[0]).toEqual(coords[4]);
      const kind = f.properties?.kind as string;
      if (kind === "cell") {
        const st = f.properties?.status as keyof typeof CONTRIBUTION_COLORS;
        expect(f.properties?.color).toBe(CONTRIBUTION_COLORS[st]);
      } else if (kind === "proposed-mirror") {
        expect(f.properties?.color).toBe("#0d9db8");
      } else if (kind === "proposed-build") {
        expect(f.properties?.color).toBe("#1d6ef2");
      }
    }
  });

  test("mirror-fragile allocates up to 100% budget to mirrors; fill-gaps & upgrade-stale target holes vs stale", () => {
    const sources = [
      ...networkSources(),
      makeSource("frag-3", "Piedmont & Lombardy", [6, 44, 11, 46], {
        location: "remote",
        publisher: "pub-zeta",
        root: "7".repeat(64),
        bytes: 18 * GIB,
      }),
    ];

    const mirrorOnly = planContribution(
      {
        budgetBytes: 40 * GIB,
        strategy: "mirror-fragile",
        preset: "full",
        scopeBounds: [6, 44, 18, 53],
        targetEpoch: EPOCH_CURRENT,
      },
      sources,
      [EUROPE_PBF],
    );
    expect(mirrorOnly.summary.buildCount).toBe(0);
    expect(mirrorOnly.summary.mirrorCount).toBe(3);
    expect(mirrorOnly.summary.mirrorBytes).toBe(37 * GIB); // > 35% of 40 GiB!
    expect(mirrorOnly.summary.allocatedBytes).toBe(37 * GIB);

    const fillGaps = planContribution(
      {
        budgetBytes: 50 * GIB,
        strategy: "fill-gaps",
        preset: "navigation",
        scopeBounds: scope,
        targetEpoch: EPOCH_CURRENT,
      },
      networkSources(),
      [EUROPE_PBF],
    );
    expect(fillGaps.summary.mirrorCount).toBe(0);
    expect(fillGaps.summary.buildCount).toBeGreaterThan(0);

    const upgradeStale = planContribution(
      {
        budgetBytes: 50 * GIB,
        strategy: "upgrade-stale",
        preset: "full",
        scopeBounds: scope,
        targetEpoch: EPOCH_CURRENT,
      },
      networkSources(),
      [EUROPE_PBF],
    );
    expect(upgradeStale.summary.mirrorCount).toBe(0);
    expect(upgradeStale.summary.buildCount).toBeGreaterThan(0);
    // Upgrade-stale builds overlap the stale Saxony/Bohemia band [11.5, 49, 14.5, 53]
    const firstBuild = upgradeStale.actions[0] as BuildAction;
    expect(firstBuild.kind).toBe("build");
    expect(firstBuild.bounds[0]).toBeLessThan(14.5);
    expect(firstBuild.bounds[2]).toBeGreaterThan(11.5);
    expect(firstBuild.bounds[3]).toBeGreaterThan(49);
    const proposedStaleFeat = upgradeStale.heatmap.features.find(
      (f) => f.properties?.kind === "proposed-build",
    );
    expect(proposedStaleFeat?.properties?.status).toBe("stale");
  });

  test("clamps budget safely to preserve >= 20 GiB disk headroom", () => {
    expect(CONTRIBUTION_DISK_RESERVE).toBeGreaterThanOrEqual(20 * GIB);

    const clamped = planContribution(
      {
        budgetBytes: 90 * GIB,
        freeDiskBytes: 50 * GIB,
        strategy: "balanced",
        preset: "full",
        scopeBounds: scope,
        targetEpoch: EPOCH_CURRENT,
      },
      networkSources(),
      [EUROPE_PBF],
    );
    expect(clamped.effectiveBudgetBytes).toBe(50 * GIB - CONTRIBUTION_DISK_RESERVE);
    expect(clamped.summary.allocatedBytes).toBeLessThanOrEqual(clamped.effectiveBudgetBytes);
    expect(clamped.notes.some((n) => n.includes("clamped"))).toBe(true);

    // Disk below reserve yields 0 effective budget and 0 actions
    const exhausted = planContribution(
      {
        budgetBytes: 50 * GIB,
        freeDiskBytes: 15 * GIB,
        strategy: "balanced",
        preset: "full",
        scopeBounds: scope,
        targetEpoch: EPOCH_CURRENT,
      },
      networkSources(),
      [EUROPE_PBF],
    );
    expect(exhausted.effectiveBudgetBytes).toBe(0);
    expect(exhausted.actions).toHaveLength(0);
    expect(exhausted.summary.allocatedBytes).toBe(0);
    expect(exhausted.summary.totalLandCells).toBeGreaterThan(0);
  });

  test("zero-local-PBF fallback allocates up to 100% to mirrors and flags blocked build gaps", () => {
    const sources = [
      ...networkSources(),
      makeSource("frag-3", "Northern Italy", [6, 44, 11.5, 46], {
        location: "remote",
        publisher: "pub-eta",
        root: "8".repeat(64),
        bytes: 16 * GIB,
      }),
    ];

    const plan = planContribution(
      {
        budgetBytes: 40 * GIB,
        strategy: "balanced",
        preset: "full",
        scopeBounds: [6, 44, 18, 53],
        targetEpoch: EPOCH_CURRENT,
      },
      sources,
      [], // No local PBFs!
    );

    const mirrors = plan.actions.filter((a): a is MirrorAction => a.kind === "mirror");
    const builds = plan.actions.filter((a): a is BuildAction => a.kind === "build");

    // Mirrors can consume > 35% (up to 100%) when no local PBF exists
    expect(mirrors.length).toBe(3);
    expect(plan.summary.mirrorBytes).toBe(35 * GIB);
    expect(plan.summary.mirrorBytes).toBeGreaterThan(40 * GIB * 0.35);
    expect(plan.summary.allocatedBytes).toBeLessThanOrEqual(plan.effectiveBudgetBytes);

    // Top gap Build actions are STILL emitted, marked readyToBuild: false with clear blockingNote
    expect(builds.length).toBeGreaterThan(0);
    for (const b of builds) {
      expect(b.readyToBuild).toBe(false);
      expect(b.matchedPbfId).toBeUndefined();
      expect(b.blockingNote).toBeDefined();
      expect(b.blockingNote).toMatch(/Europe PBF|Planet PBF/);
    }

    // Europe-only PBF cannot build North America gaps
    const naPlan = planContribution(
      {
        budgetBytes: 50 * GIB,
        strategy: "fill-gaps",
        preset: "display",
        scopeBounds: [-80, 38, -70, 44],
      },
      [],
      [EUROPE_PBF],
    );
    const naBuilds = naPlan.actions.filter((a): a is BuildAction => a.kind === "build");
    expect(naBuilds.length).toBeGreaterThan(0);
    expect(naBuilds.every((b) => !b.readyToBuild && b.blockingNote?.includes("Planet PBF"))).toBe(
      true,
    );
  });

  test("excludes oceans/polar regions and completes global z6 planning in < 50 ms", () => {
    const oceanPlan = planContribution(
      {
        budgetBytes: 90 * GIB,
        strategy: "balanced",
        preset: "full",
        scopeBounds: [-45, 20, -25, 35], // Mid-Atlantic Ocean
      },
      [],
      [EUROPE_PBF],
    );
    expect(oceanPlan.summary.totalLandCells).toBe(0);
    expect(oceanPlan.actions).toHaveLength(0);
    expect(oceanPlan.heatmap.features).toHaveLength(0);

    const t0 = performance.now();
    const globalPlan = planContribution(
      {
        budgetBytes: 90 * GIB,
        strategy: "balanced",
        preset: "full",
      },
      networkSources(),
      [
        {
          id: "pbf-planet",
          kind: "planet",
          name: "OSM Planet",
          sha256: EPOCH_CURRENT,
          bytes: 80 * GIB,
          sourceDate: "2026-11-20",
        },
      ],
    );
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(50);
    expect(globalPlan.summary.totalLandCells).toBeGreaterThan(400);
    expect(globalPlan.summary.totalLandCells).toBeLessThan(1200);
    expect(globalPlan.summary.allocatedBytes).toBeLessThanOrEqual(90 * GIB);
    expect(globalPlan.actions.length).toBeGreaterThan(0);
    // Every proposed build is over land, never ocean
    for (const a of globalPlan.actions) {
      if (a.kind === "build") {
        expect(isLandCell(a.bounds)).toBe(true);
      }
    }
  });

  test("handles missing-capability stale cells, independent-root resilience, same-host multi-chunk dedup, and scopePolygon", () => {
    // 1. Current-epoch display-only archive is classified stale when full capabilities requested
    const partial = makeSource("partial-1", "Display-only Austria", [12, 46, 17, 49], {
      location: "remote",
      publisher: "pub-disp",
      root: "9".repeat(64),
      partialCapabilities: true,
      bytes: 2 * GIB,
    });
    // 2. Two independent builds (different roots, different publishers) over the same region -> resilient & not mirrored
    const indA = makeSource("ind-a", "Bavaria West A", [8, 47, 11.5, 49.5], {
      location: "remote",
      publisher: "pub-ind-a",
      root: "c".repeat(64),
      bytes: 7 * GIB,
    });
    const indB = makeSource("ind-b", "Bavaria West B", [8, 47, 11.5, 49.5], {
      location: "remote",
      publisher: "pub-ind-b",
      root: "d".repeat(64),
      bytes: 7 * GIB,
    });
    // 3. Same publisher publishing two overlapping chunks (different roots) -> still 1 host (fragile), NOT resilient!
    const sameHost1 = makeSource("sh-1", "Bohemia North", [12, 49.5, 16, 52], {
      location: "remote",
      publisher: "pub-same",
      root: "e".repeat(64),
      bytes: 5 * GIB,
    });
    const sameHost2 = makeSource("sh-2", "Bohemia North Copy", [12, 49.5, 16, 52], {
      location: "remote",
      publisher: "pub-same",
      root: "f".repeat(64),
      bytes: 5 * GIB,
    });

    const plan = planContribution(
      {
        budgetBytes: 60 * GIB,
        strategy: "balanced",
        preset: "full",
        scopePolygon: [
          [8, 46],
          [17, 46],
          [17, 52],
          [8, 52],
        ],
        targetEpoch: EPOCH_CURRENT,
      },
      [partial, indA, indB, sameHost1, sameHost2],
      [EUROPE_PBF],
    );

    expect(plan.summary.staleCells).toBeGreaterThan(0);
    expect(plan.summary.resilientCells).toBeGreaterThan(0);
    expect(plan.summary.fragileCells).toBeGreaterThan(0);

    const mirrorIds = plan.actions
      .filter((a): a is MirrorAction => a.kind === "mirror")
      .map((m) => m.sourceId);
    // Independent-root resilient region must NOT be mirrored
    expect(mirrorIds).not.toContain("ind-a");
    expect(mirrorIds).not.toContain("ind-b");
    // Same-host duplicate overlap stays fragile (1 host) and gets mirrored
    expect(mirrorIds.some((id) => id === "sh-1" || id === "sh-2")).toBe(true);
  });

  test("regional PBF on wider Europe scope prioritizes & clips ready builds, and non-overlapping PBF unlocks 100% mirror budget", () => {
    const AUSTRIA_PBF: LocalPbfInfo = {
      id: "pbf-austria",
      kind: "regional",
      name: "OSM Austria",
      sha256: EPOCH_CURRENT,
      bytes: 1.4 * GIB,
      bounds: [9.5, 46.3, 17.2, 49.1],
      sourceDate: "2026-11-20",
    };

    // 1. Regional Austria PBF under wide Europe scope (smaller than z6 cells, must not be starved by blocked UK/DE builds!)
    const euPlan = planContribution(
      {
        budgetBytes: 40 * GIB,
        strategy: "fill-gaps",
        preset: "full",
        scopeBounds: [-10, 36, 25, 58],
      },
      [],
      [AUSTRIA_PBF],
    );
    const euBuilds = euPlan.actions.filter((a): a is BuildAction => a.kind === "build");
    const readyEuBuilds = euBuilds.filter((b) => b.readyToBuild);
    expect(readyEuBuilds.length).toBeGreaterThan(0);
    expect(euPlan.summary.allocatedBytes).toBeGreaterThan(0);
    expect(euPlan.summary.allocatedBytes).toBeLessThanOrEqual(40 * GIB);
    // Top action is ready to build, matched to Austria PBF, strictly inside Austria PBF bounds, and z11-aligned
    expect(euBuilds[0]!.readyToBuild).toBe(true);
    for (const b of readyEuBuilds) {
      expect(b.matchedPbfId).toBe(AUSTRIA_PBF.id);
      expect(b.bounds[0]).toBeGreaterThanOrEqual(AUSTRIA_PBF.bounds![0] - 1e-6);
      expect(b.bounds[1]).toBeGreaterThanOrEqual(AUSTRIA_PBF.bounds![1] - 1e-6);
      expect(b.bounds[2]).toBeLessThanOrEqual(AUSTRIA_PBF.bounds![2] + 1e-6);
      expect(b.bounds[3]).toBeLessThanOrEqual(AUSTRIA_PBF.bounds![3] + 1e-6);
      expect(snapBoundsToZ11(b.bounds).z11Bounds).toEqual(b.z11Bounds);
    }

    // 2. Europe PBF under global scope still builds ready Europe chunks (not starved by US/Japan)
    const globalWithEuPbf = planContribution(
      {
        budgetBytes: 50 * GIB,
        strategy: "fill-gaps",
        preset: "full",
      },
      [],
      [EUROPE_PBF],
    );
    const readyGlobal = globalWithEuPbf.actions.filter(
      (a): a is BuildAction => a.kind === "build" && a.readyToBuild,
    );
    expect(readyGlobal.length).toBeGreaterThan(0);
    expect(globalWithEuPbf.summary.allocatedBytes).toBeGreaterThan(20 * GIB);
    expect(readyGlobal.every((b) => b.matchedPbfId === EUROPE_PBF.id)).toBe(true);

    // 3. Host with only EUROPE_PBF running balanced plan over North America allocates up to 100% to fragile NA mirrors
    const naFragile1 = makeSource("na-1", "US Northeast", [-76, 39, -71, 43], {
      location: "remote",
      publisher: "pub-na-1",
      root: "1a".repeat(32),
      bytes: 18 * GIB,
    });
    const naFragile2 = makeSource("na-2", "Mid-Atlantic US", [-80, 36, -75, 40], {
      location: "remote",
      publisher: "pub-na-2",
      root: "2b".repeat(32),
      bytes: 16 * GIB,
    });
    const naBalanced = planContribution(
      {
        budgetBytes: 40 * GIB,
        strategy: "balanced",
        preset: "full",
        scopeBounds: [-82, 35, -68, 45],
        targetEpoch: EPOCH_CURRENT,
      },
      [naFragile1, naFragile2],
      [EUROPE_PBF],
    );
    expect(naBalanced.summary.mirrorCount).toBe(2);
    expect(naBalanced.summary.mirrorBytes).toBe(34 * GIB); // 85% > 35% cap!
    expect(naBalanced.summary.allocatedBytes).toBe(34 * GIB);
    const naBlockedBuilds = naBalanced.actions.filter(
      (a): a is BuildAction => a.kind === "build",
    );
    expect(naBlockedBuilds.length).toBeGreaterThan(0);
    expect(naBlockedBuilds.every((b) => !b.readyToBuild && !!b.blockingNote)).toBe(true);
  });
});
