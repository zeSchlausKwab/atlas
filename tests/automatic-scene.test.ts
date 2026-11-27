import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePartitioned } from "../packages/cli/src/partitioned";
import { familyCatalog } from "../packages/format/src/families";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import {
  anchorHilbert,
  findAnchors,
  autoDrawing,
  autoIndex,
} from "../packages/scene/src/automatic";
import { SceneWriter } from "../packages/scene/src/writer";
import { sceneDependencies } from "../packages/scene/src/select";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import type { Manifest } from "../packages/format/src/index";
import { waterRelation } from "../packages/scene/src/auto-build";
import {
  familySelection,
  installedCapabilities,
  blockFamily,
} from "../packages/provisioning/src/families";
import { preparePackage } from "../packages/provisioning/src/prepare";
import type { PackageSelection } from "../packages/provisioning/src/selection";
import { extract } from "../packages/offline/src/index";
import { ChatDataRuntime } from "../packages/chat/src/data";
import type { Polygon } from "geojson";
test("islands require a mapped shared edge or a marker inside a water polygon", () => {
  const water: Polygon = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
        [0, 0],
      ],
      [
        [1, 1],
        [1, 2],
        [2, 2],
        [2, 1],
        [1, 1],
      ],
    ],
  };
  expect(
    waterRelation(
      "island",
      { type: "Polygon", coordinates: [water.coordinates[1]!] },
      water,
    ),
  ).toBe("shares-shoreline-segment");
  expect(
    waterRelation("island", { type: "Point", coordinates: [1.5, 1.5] }, water),
  ).toBeUndefined();
  expect(
    waterRelation("island", { type: "Point", coordinates: [0.5, 0.5] }, water),
  ).toBe("island-marker-in-water-area");
});
test.skipIf(!Bun.which("osmium"))(
  "standalone opt-in PBF preparation, discovery, drawing, cropping and read permissions",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-ai-scene-test-")),
      signal = AbortSignal.timeout(30000);
    const xml = `<osm version="0.6"><node id="1" lat="48" lon="16"/><node id="2" lat="48" lon="16.02"/><node id="3" lat="47.99" lon="16.01"/><node id="4" lat="48.01" lon="16.01"/><node id="5" lat="48.08" lon="16.08"><tag k="place" v="islet"/><tag k="name" v="Distant"/></node><way id="8"><nd ref="1"/><nd ref="2"/><tag k="highway" v="footway"/><tag k="bridge" v="yes"/><tag k="name" v="Footbridge"/></way><way id="9"><nd ref="3"/><nd ref="4"/><tag k="waterway" v="stream"/><tag k="name" v="Brook"/></way></osm>`;
    let r: AtlasReader | undefined,
      c: AtlasReader | undefined,
      restricted: AtlasReader | undefined;
    try {
      await Bun.write(dir + "/test.osm", xml);
      const convert = Bun.spawnSync([
        "osmium",
        "cat",
        dir + "/test.osm",
        "-o",
        dir + "/test.osm.pbf",
      ]);
      expect(convert.exitCode).toBe(0);
      const selection: PackageSelection = {
        name: "AI only",
        snapshot: "0".repeat(64),
        polygon: [
          [15.9, 47.9],
          [16.1, 47.9],
          [16.1, 48.1],
          [15.9, 48.1],
        ],
        minZoom: 0,
        maxZoom: 0,
        layers: [],
        profiles: [],
        featureKinds: [],
        placeNames: false,
        streetNames: false,
        pois: false,
        search: false,
        reverse: false,
        peaks: false,
        paddingCells: 0,
        maxBytes: 64 * 1024 ** 2,
        aiScene: true,
      };
      const file = dir + "/full.atlas";
      // Regression: shared PreparationStore artifacts have no .osm.pbf extension (e.g. ".../artifact").
      const extensionlessInput = dir + "/artifact";
      await Bun.write(extensionlessInput, Bun.file(dir + "/test.osm.pbf"));
      await compilePartitioned({
        selection,
        input: extensionlessInput,
        work: dir + "/work",
        output: file,
        reserveBytes: 0,
        signal,
        progress: () => {},
      });
      const src = new FileSource(Bun.file(file));
      r = await new AtlasReader(src).open();
      const m = r.index.manifest;
      expect(r.bytesByPurpose["ai-scene"]).toBe(0);
      expect(installedCapabilities(m)).toEqual(["ai-scene"]);
      expect(
        familyCatalog(m).find((f) => f.id === "ai-scene")?.blockPrefix,
      ).toBe("ai-scene/");
      expect(blockFamily("ai-scene/shapes/0")).toBe("ai-scene");
      expect(
        familySelection(m, ["search"], "skip", 1e7, 0).aiScene,
      ).toBeUndefined();
      const chat = new ChatDataRuntime([r]),
        found = await chat.invoke(
          "scene_find",
          { kind: "bridge", namedOnly: true, withWater: true },
          signal,
        ),
        a = found.hits[0];
      expect(found.counts).toEqual({ island: 1, bridge: 1 });
      expect(a.id).toBe("way/8");
      expect(a.water[0].id).toBe("way/9");
      const saved = await chat.invoke(
        "scene_sketch",
        { page: a.page, id: a.id, waterIds: ["way/9"] },
        signal,
      );
      expect(
        (await chat.resolve(saved.result)).collection.features.map((f) => f.id),
      ).toEqual(["way/8", "way/9"]);
      await expect(autoDrawing(r, a.page, a.id, ["way/10"])).rejects.toThrow(
        "outside",
      );
      restricted = await new AtlasReader(src, undefined, {
        purposes: ["map", "features"],
      }).open();
      await expect(autoIndex(restricted)).rejects.toThrow(
        "purpose not enabled",
      );
      await preparePackage(
        r,
        {
          ...familySelection(m, ["ai-scene"], "Crop", 1e7, 0),
          polygon: [
            [15.99, 47.98],
            [16.03, 47.98],
            [16.03, 48.02],
            [15.99, 48.02],
          ],
        },
        dir + "/crop.atlas",
        signal,
        () => {},
      );
      c = await new AtlasReader(
        new FileSource(Bun.file(dir + "/crop.atlas")),
      ).open();
      expect((await findAnchors(c, {}, signal)).counts).toEqual({
        bridge: 1,
        island: 0,
      });
      expect(
        (await autoDrawing(c, 0, "way/8", ["way/9"])).features.length,
      ).toBe(2);
      const offline = await extract(r, {
        polygon: c.index.manifest.selection!.polygon,
        layers: [],
        routing: false,
        search: false,
        minZoom: 0,
        maxZoom: 0,
        name: "Portable AI scene",
        aiScene: true,
      });
      const offlineReader = await new AtlasReader(
        new FileSource(offline),
      ).open();
      try {
        expect((await autoIndex(offlineReader)).counts).toEqual({
          bridge: 1,
          island: 0,
        });
      } finally {
        offlineReader.dispose();
      }
    } finally {
      r?.dispose();
      c?.dispose();
      restricted?.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  },
  35000,
);

test("AI scene v3 orders pages spatially via Hilbert curve, skips non-matching pages via prefix index, and only records intersecting page dependencies", async () => {
  const blocks: InputBlock[] = [];
  const sw = new SceneWriter({
    add: async (b) => {
      blocks.push(b);
    },
  });
  // Create 32 bridges in Western cluster (lon 1..2) and 32 bridges in Eastern cluster (lon 16..17),
  // with interleaved alphabetical names ("A..", "Z..") so Hilbert ordering keeps each page spatially tight.
  const rawAnchors: Array<{
    id: string;
    name: string;
    lon: number;
    lat: number;
    hilbert: number;
  }> = [];
  for (let i = 0; i < 32; i++) {
    const lon = 1 + i * 0.01;
    const lat = 47 + i * 0.005;
    rawAnchors.push({
      id: `way/${100 + i}`,
      name: i === 5 ? "Zeta West Bridge" : `Bridge West ${i}`,
      lon,
      lat,
      hilbert: anchorHilbert([lon, lat, lon + 0.001, lat + 0.001]),
    });
  }
  for (let i = 0; i < 32; i++) {
    const lon = 16 + i * 0.01;
    const lat = 48 + i * 0.005;
    rawAnchors.push({
      id: `way/${200 + i}`,
      name: i === 5 ? "Alpha East Bridge" : `Bridge East ${i}`,
      lon,
      lat,
      hilbert: anchorHilbert([lon, lat, lon + 0.001, lat + 0.001]),
    });
  }
  rawAnchors.sort((a, b) => a.hilbert - b.hilbert || (a.id < b.id ? -1 : 1));
  for (const item of rawAnchors) {
    const geom = {
      type: "LineString" as const,
      coordinates: [
        [item.lon, item.lat],
        [item.lon + 0.001, item.lat + 0.001],
      ],
    };
    const pack = await sw.shape(item.id, () => geom);
    await sw.anchor({
      id: item.id,
      name: item.name,
      role: "bridge",
      bounds: [item.lon, item.lat, item.lon + 0.001, item.lat + 0.001],
      tags: { bridge: "yes" },
      pack,
      water: [],
      matches: 0,
    });
  }
  const idx = await sw.finish();
  expect(idx.version).toBe(3);
  expect(idx.pages).toHaveLength(2);
  // Spatial Hilbert pages stay tight (< 1 degree longitude span each, instead of spanning 1..17).
  for (const page of idx.pages) {
    expect(page.bounds[2] - page.bounds[0]).toBeLessThan(1.5);
  }

  const m: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: "Scene v3",
    source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
    bounds: [0, 46, 18, 49],
    minZoom: 0,
    maxZoom: 0,
    features: 0,
    peaks: 0,
    places: [],
    capabilities: ["ai-scene"],
    limitations: [],
  };
  const pkg = await encodePackage(m, blocks);
  const fetched: string[] = [];
  const reader = await new AtlasReader(
    new FileSource(new Blob([pkg])),
    (e) => {
      if (!e.cached) fetched.push(e.key);
    },
  ).open();
  try {
    const sig = new AbortController().signal;
    // Name-prefix query "alp" fetches ONLY the page containing "Alpha East Bridge" (1 anchor page, not 2).
    const found = await findAnchors(reader, { query: "alp" }, sig);
    expect(found.hits.map((h) => h.name)).toEqual(["Alpha East Bridge"]);
    expect(fetched.filter((k) => k.startsWith("ai-scene/anchors/"))).toHaveLength(
      1,
    );

    // 1-char prefix "z" matches "Zeta West Bridge"
    const foundZ = await findAnchors(reader, { query: "z" }, sig);
    expect(foundZ.hits.map((h) => h.name)).toEqual(["Zeta West Bridge"]);

    // Missing prefix fetches 0 anchor pages
    fetched.length = 0;
    const miss = await findAnchors(reader, { query: "nonexistent" }, sig);
    expect(miss.hits).toHaveLength(0);
    expect(fetched.filter((k) => k.startsWith("ai-scene/anchors/"))).toHaveLength(
      0,
    );

    // select.ts bug fix: a polygon whose bbox overlaps a page's bbox (e.g. a gap corner inside
    // [1..1.32, 47..47.16] where no bridge actually lies) must NOT record that pageKey or shape pack!
    const emptyCorner: [number, number][] = [
      [1.25, 47.0],
      [1.3, 47.0],
      [1.3, 47.02],
      [1.25, 47.02],
    ];
    const deps = await sceneDependencies(reader, emptyCorner, sig);
    expect(deps.map((b) => b.key)).toEqual(["ai-scene/index"]);
  } finally {
    reader.dispose();
  }
});
