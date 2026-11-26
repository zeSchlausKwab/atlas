import { expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Polygon } from "geojson";
import { HEADER_SIZE } from "../packages/format/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { prepareReach, readScene, readPath } from "../packages/scene/src/reach";
import {
  flowLines,
  walkStatus,
  waterTimes,
} from "../packages/scene/src/operations";
import { insideSegment } from "../packages/scene/src/surfaces";
import {
  buildPilot,
  openArchive,
  lookups,
  recipe,
} from "../experiments/river-reach/fixture";
import { amendReach } from "../experiments/river-reach/prepare";

test("continuous segments cannot jump an unsampled sliver of land", () => {
  const p: Polygon = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
        [0, 0],
      ],
      [
        [0.6, 0.4],
        [0.601, 0.4],
        [0.601, 0.6],
        [0.6, 0.6],
        [0.6, 0.4],
      ],
    ],
  };
  expect(insideSegment(p, [0.2, 0.5], [0.9, 0.5], false)).toBe(false);
  expect(insideSegment(p, [0.2, 0.2], [0.9, 0.2], false)).toBe(true);
});
const withOsm = test.skipIf(!Bun.which("osmium"));
let plain: Uint8Array<ArrayBuffer>,
  extra: Uint8Array<ArrayBuffer>,
  classic: AtlasReader,
  prepared: AtlasReader;
beforeAll(async () => {
  if (!Bun.which("osmium")) return;
  plain = await buildPilot(false);
  extra = await buildPilot(true);
  classic = await openArchive(plain);
  prepared = await openArchive(extra);
});
afterAll(() => {
  classic?.dispose();
  prepared?.dispose();
});

withOsm(
  "opt-in pass preserves source and display block hashes; ordinary lookup never requests scene data",
  async () => {
    const old = await classic.allBlocks(),
      now = await prepared.allBlocks();
    const baseHashes = Object.fromEntries(old.map((b) => [b.key, b.hash]));
    expect(
      Object.fromEntries(
        now
          .filter((b) => !b.key.startsWith("scene/"))
          .map((b) => [b.key, b.hash]),
      ),
    ).toEqual(baseHashes);
    expect(old.some((b) => b.key.startsWith("tile/water/"))).toBe(true);
    expect(now.filter((b) => b.key.startsWith("scene/"))).toHaveLength(4);
    await expect(readScene(classic)).rejects.toThrow("unavailable");
    const keys: string[] = [];
    const r = await new AtlasReader(new FileSource(new Blob([extra])), (e) =>
      keys.push(e.key),
    ).open();
    expect(await lookups(r)).toHaveLength(4);
    expect(keys.some((k) => k.startsWith("scene/"))).toBe(false);
    keys.length = 0;
    await readScene(r);
    expect(keys).toEqual(["scene/river-reach/scene"]);
    r.dispose();
  },
);
withOsm(
  "paving and water candidates are grounded in OSM geometry; scenarios change the result",
  async () => {
    const rows = await lookups(classic),
      result = prepareReach(rows, recipe, classic.index.manifest.source.sha256);
    const s = await readScene(prepared);
    expect(s).toEqual(result.scene);
    const sourcePolygon = (id: string): Polygon => {
      const g = rows.find((r) => r.id === id)!.geometry;
      if (g.type !== "MultiPolygon") throw Error("Expected osmium area");
      return { type: "Polygon", coordinates: g.coordinates[0] };
    };
    for (const id of ["walk", "west", "east"] as const) {
      const line = await readPath(prepared, id);
      expect(line).toEqual(result.lines[id]);
      const coords = line.coordinates,
        poly = sourcePolygon(
          id === "walk" ? recipe.ids.paving : recipe.ids.water,
        );
      expect(
        coords
          .slice(1)
          .every((p, i) => insideSegment(poly, coords[i], p, id === "walk")),
      ).toBe(true);
    }
    expect(s.walking.directAcrossPaving).toBe(false);
    expect(walkStatus(s, true, true)).toBe("available");
    expect(walkStatus(s, false, true)).toBe("restricted");
    expect(walkStatus(s, true, false)).toBe("closed");
    expect(s.passages.west.crossedByBridge).toBe(true);
    expect(s.passages.east.crossedByBridge).toBe(false);
    expect(s.passages.west.depthMeters).toBeNull();
    expect(s.passages.west.headroomMeters).toBeNull();
    const a = waterTimes(s, 1.8, { west: 0.5, east: -0.5 }),
      b = waterTimes(s, 1.8, { west: -0.5, east: 0.5 });
    expect(a.west!).toBeLessThan(a.east!);
    expect(b.east!).toBeLessThan(b.west!);
    expect(waterTimes(s, 1, { west: -1, east: 0 }).west).toBeNull();
    const first = flowLines(result.lines, { east: 40, west: 80 }),
      second = flowLines(result.lines, { east: 40, west: 160 });
    expect(second.map((f) => f.geometry)).toEqual(first.map((f) => f.geometry));
    expect(second.map((f) => f.properties!["stroke-width"])).toEqual([8, 2]);
    expect(second[0].properties!.schematic).toBe(true);
    expect(() => flowLines(result.lines, { east: -1, west: 0 })).toThrow();
    expect(() =>
      prepareReach(
        rows.filter((r) => r.id !== recipe.ids.bridge),
        recipe,
        s.source,
      ),
    ).toThrow("bridge");
  },
);
withOsm(
  "relationships follow changed geometry rather than the nominated feature IDs",
  async () => {
    const rows = await lookups(classic);
    const moved = rows.map((f) =>
      f.id === recipe.ids.bridge
        ? {
            ...f,
            geometry: {
              type: "LineString" as const,
              coordinates: [
                [16.4329, 48.2295],
                [16.4355, 48.2295],
              ],
            },
          }
        : f,
    );
    const changed = prepareReach(
      moved,
      { ...recipe, walkTo: [16.43125, 48.227195] },
      "b".repeat(64),
    ).scene;
    expect(changed.walking.directAcrossPaving).toBe(true);
    expect(changed.passages.west.crossedByBridge).toBe(false);
    expect(changed.passages.east.crossedByBridge).toBe(true);
    expect(changed.relations).toContainEqual({
      from: recipe.ids.bridge,
      relation: "crosses-above",
      to: "east",
    });
  },
);
withOsm(
  "map-only grants cannot read the layer; damaged scene bytes fail hash verification",
  async () => {
    const r = await new AtlasReader(
      new FileSource(new Blob([extra])),
      undefined,
      { purposes: ["map"] },
    ).open();
    await expect(readScene(r)).rejects.toThrow("purpose not enabled");
    r.dispose();
    const damaged = extra.slice();
    const block = prepared.index.blocks.find(
      (b) => b.key === "scene/river-reach/scene",
    )!;
    damaged[HEADER_SIZE + block.offset] ^= 1;
    const bad = await openArchive(damaged);
    await expect(readScene(bad)).rejects.toThrow("Integrity check");
    bad.dispose();
  },
);
withOsm(
  "opt-in amendment of a saved archive preserves the input and refuses to overwrite an output",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-reach-test-"));
    try {
      const input = join(dir, "base.atlas"),
        output = join(dir, "derived.atlas");
      await Bun.write(input, plain);
      await amendReach(input, output);
      const amended = await new AtlasReader(
        new FileSource(Bun.file(output)),
      ).open();
      expect(await readScene(amended)).toEqual(await readScene(prepared));
      amended.dispose();
      await expect(amendReach(input, output)).rejects.toThrow("EEXIST");
      expect(await Bun.file(input).bytes()).toEqual(plain);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
