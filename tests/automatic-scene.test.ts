import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePartitioned } from "../packages/cli/src/partitioned";
import { familyCatalog } from "../packages/format/src/families";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import {
  findAnchors,
  autoDrawing,
  autoIndex,
} from "../packages/scene/src/automatic";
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
      await compilePartitioned({
        selection,
        input: dir + "/test.osm.pbf",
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
