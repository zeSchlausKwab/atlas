import { describe, expect, test } from "bun:test";
import {
  extractShardFromLocal,
  isAlreadyOnTarget,
  matchesSelection,
  sanitizeUploadFilename,
  type LocalReadyMap,
} from "../scripts/sync-to-host";

function sampleMap(overrides: Partial<LocalReadyMap> = {}): LocalReadyMap {
  return {
    id: "69cc746e-2517-4dc0-8bec-3c3018590130",
    name: "z5/17/11 — Austria & Vienna (Geometry)",
    shard: "z5/17/11",
    path: "/tmp/a.atlas",
    filename: "z5-17-11-austria-vienna-geometry.atlas",
    bytes: 7_497_973_760,
    modified: 1_796_800_000_000,
    contentRoot: "2e2364db8869989b09999aac24052e210d0e6f1533b2cb8d12d11eee32dc0974",
    isGeometryShard: true,
    isOverviewOrOcean: false,
    ...overrides,
  };
}

describe("scripts/sync-to-host helpers", () => {
  test("extractShardFromLocal and sanitizeUploadFilename normalize shard names", () => {
    expect(
      extractShardFromLocal("z5/17/11 — Austria & Vienna (Geometry)"),
    ).toBe("z5/17/11");
    expect(extractShardFromLocal("Compact World Overview (z0–6)")).toBeUndefined();
    expect(
      sanitizeUploadFilename("Compact World Overview (z0–6)", "id-1"),
    ).toBe("compact-world-overview-z0-6.atlas");
  });

  test("matchesSelection handles --select, --all-geometry, and --all", () => {
    const world = sampleMap({
      name: "Compact World Overview (z0–6)",
      shard: undefined,
      isGeometryShard: false,
      isOverviewOrOcean: true,
    });
    const austria = sampleMap();
    const fullStack = sampleMap({
      name: "Danube NE — Vienna, Wachau, Linz & Bratislava",
      shard: undefined,
      isGeometryShard: false,
      isOverviewOrOcean: false,
    });

    expect(
      matchesSelection(austria, {
        selectTokens: ["Compact World", "z5/17/11"],
        allGeometry: false,
        all: false,
      }),
    ).toBe(true);
    expect(
      matchesSelection(world, {
        selectTokens: ["Compact World", "z5/17/11"],
        allGeometry: false,
        all: false,
      }),
    ).toBe(true);
    expect(
      matchesSelection(fullStack, {
        selectTokens: ["Compact World", "z5/17/11"],
        allGeometry: false,
        all: false,
      }),
    ).toBe(false);
    expect(
      matchesSelection(fullStack, {
        selectTokens: [],
        allGeometry: true,
        all: false,
      }),
    ).toBe(false);
    expect(
      matchesSelection(austria, {
        selectTokens: [],
        allGeometry: true,
        all: false,
      }),
    ).toBe(true);
    expect(
      matchesSelection(world, {
        selectTokens: [],
        allGeometry: true,
        all: false,
      }),
    ).toBe(true);
  });

  test("isAlreadyOnTarget deduplicates by contentRoot, shard+bytes, and name+bytes", () => {
    const local = sampleMap();
    expect(
      isAlreadyOnTarget(local, [
        {
          id: "other",
          hashtree: { root: local.contentRoot },
        },
      ]),
    ).toBe(true);
    expect(
      isAlreadyOnTarget(
        sampleMap({ contentRoot: undefined }),
        [
          {
            id: "other",
            bytes: local.bytes,
            manifest: { shard: "z5/17/11" },
          },
        ],
      ),
    ).toBe(true);
    expect(
      isAlreadyOnTarget(
        sampleMap({ contentRoot: undefined }),
        [
          {
            id: "other",
            bytes: local.bytes - 10,
            manifest: { shard: "z5/17/11" },
          },
        ],
      ),
    ).toBe(false);
  });
});
