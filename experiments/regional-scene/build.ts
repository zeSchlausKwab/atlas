import { mkdtemp, rename, rm } from "node:fs/promises";
import { fileHash } from "../../packages/cli/src/source";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import geojsonvt from "geojson-vt";
import { booleanIntersects } from "@turf/boolean-intersects";
import { nearestPointOnLine } from "@turf/nearest-point-on-line";
import { pointOnFeature } from "@turf/point-on-feature";
import { areas, bounds, osmId, selected } from "./selection";
import { recipe } from "../river-reach/fixture";
import {
  prepareReach,
  reachBlocks,
  reachFamily,
} from "../../packages/scene/src/reach";
import { meters } from "../../packages/scene/src/surfaces";
import {
  prefix,
  regionFamily,
  type SceneEntity,
  type SceneFact,
  type ScenePage,
} from "../../packages/scene/src/regional";
import { encodePlaces } from "../../packages/labels/src/places";
import { buildFeatures } from "../../packages/features/src/compile";
import type { MapFeature } from "../../packages/features/src";
import { PagedFeatureWriter } from "../../packages/features/src/paged-build";
import {
  encodePackage,
  type InputBlock,
} from "../../packages/format/src/writer";
import { splitTile } from "../../packages/format/src/tiles";
import { encodeTile } from "../../packages/cli/src/tile-codec";
import {
  project,
  TILE_EXTENT,
  type Manifest,
  type Place,
} from "../../packages/format/src";

const encoder = new TextEncoder();
function osmium(args: string[]) {
  const p = Bun.spawnSync(["osmium", ...args], {
    stdout: "ignore",
    stderr: "pipe",
  });
  if (p.exitCode !== 0)
    throw Error("osmium " + args[0] + ": " + p.stderr.toString());
}
type SourceFeature = Feature<Geometry, Record<string, string>>;
function displayClass(f: SourceFeature) {
  const p = f.properties,
    isArea = f.geometry.type.endsWith("Polygon"),
    isLine = f.geometry.type === "LineString";
  if (
    isArea &&
    (p.place === "island" ||
      p.place === "islet" ||
      p.wetland === "reedbed" ||
      p.leisure === "marina")
  )
    return 0;
  if (
    (isArea && p.natural === "water") ||
    (isLine && ["river", "canal"].includes(p.waterway))
  )
    return 1;
  if (
    (isArea && p.man_made === "bridge") ||
    (isLine &&
      (p.highway === "motorway" ||
        p.highway === "trunk" ||
        (p.highway && p.bridge && p.bridge !== "no")))
  )
    return 3;
  if (isLine && p.railway === "rail" && !p.service) return 6;
  return undefined;
}
export async function buildRegion(
  input: string,
  output: string,
  withScene = true,
) {
  if (!output.endsWith(".atlas") || resolve(input) === resolve(output))
    throw Error("Choose a separate .atlas output file.");
  const source = JSON.parse(
    await Bun.file(input + ".source.json").text(),
  ) as Manifest["source"];
  if (source.sha256 !== (await fileHash(input)))
    throw Error("Source PBF fingerprint mismatch");
  const scratch = await mkdtemp(join(tmpdir(), "atlas-regional-scene-"));
  try {
    const region = join(scratch, "region.pbf"),
      themes = join(scratch, "themes.pbf"),
      exported = join(scratch, "themes.geojsonseq");
    osmium([
      "extract",
      "-s",
      "smart",
      "-b",
      bounds.join(","),
      input,
      "-o",
      region,
    ]);
    osmium([
      "tags-filter",
      region,
      "nw/place=city,town",
      "w/highway=motorway,trunk",
      "w/railway=rail",
      "w/waterway=river,canal",
      "wr/natural=water",
      "wr/wetland=reedbed",
      "wr/place=island,islet",
      "wr/man_made=bridge",
      "w/bridge",
      "wr/leisure=marina",
      "w/highway=pedestrian",
      "-o",
      themes,
    ]);
    osmium([
      "export",
      themes,
      "-u",
      "type_id",
      "-f",
      "geojsonseq",
      "-o",
      exported,
    ]);
    const base: FeatureCollection = { type: "FeatureCollection", features: [] },
      retained = new Map<string, SourceFeature>();
    const places: Place[] = [];
    for (const line of (await Bun.file(exported).text()).split("\n")) {
      if (!line.trim()) continue;
      const f = JSON.parse(line.replace(/^\x1e/, "")) as SourceFeature,
        id = String(f.id);
      if (selected[id]) retained.set(id, f);
      if (
        f.geometry.type === "Point" &&
        ["city", "town"].includes(f.properties.place) &&
        f.properties.name
      ) {
        const [x, y] = f.geometry.coordinates;
        if (
          x >= bounds[0] &&
          x <= bounds[2] &&
          y >= bounds[1] &&
          y <= bounds[3]
        )
          places.push({ name: f.properties.name, coordinates: [x, y] });
      }
      const cls = displayClass(f);
      if (cls !== undefined)
        base.features.push({
          type: "Feature",
          geometry: f.geometry,
          properties: { class: cls },
        });
    }
    for (const id of Object.keys(selected))
      if (!retained.has(id)) throw Error("Missing scene source " + id);
    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "Vienna · Bratislava · Neusiedler See / Fertő",
      source: {
        ...source,
        attribution: "© OpenStreetMap contributors · ODbL 1.0",
      },
      bounds,
      minZoom: 7,
      maxZoom: 13,
      features: base.features.length,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "map-labels", "feature-extraction"],
      tileLayers: ["land", "water", "roads", "railways"],
      featureKinds: ["land", "water", "roads"],
      featureZoom: 12,
      featureSchema: 2,
      labelZoom: 12,
      limitations: [
        "Thematic water, reed, island, major road, bridge and rail map. Feature lookups cover the selected landmarks. Permission, depth, vessel traffic and measured flow are outside this source.",
      ],
    };
    const blocks: InputBlock[] = [];
    function add(block: InputBlock) {
      const gz = Bun.gzipSync(new Uint8Array(block.bytes));
      blocks.push(
        gz.length < block.bytes.length
          ? {
              ...block,
              bytes: gz,
              rawLength: block.bytes.length,
              codec: "gzip",
            }
          : block,
      );
    }
    const json = (key: string, value: unknown) =>
      add({ key, bytes: encoder.encode(JSON.stringify(value)) });
    const index = geojsonvt(base, {
      maxZoom: 13,
      extent: TILE_EXTENT,
      buffer: 0,
      tolerance: TILE_EXTENT / 512,
    });
    const nw = project(bounds[0], bounds[3]),
      se = project(bounds[2], bounds[1]);
    for (let z = 7; z <= 13; z++) {
      const n = 2 ** z;
      for (let x = Math.floor(nw[0] * n); x <= Math.floor(se[0] * n); x++)
        for (let y = Math.floor(nw[1] * n); y <= Math.floor(se[1] * n); y++) {
          const tile = index.getTile(z, x, y);
          if (!tile?.features.length) continue;
          for (const part of splitTile(encodeTile(tile.features)))
            add({
              key: `tile/${part.layer}/${z}/${x}/${y}`,
              x,
              y,
              z,
              features: part.features,
              bytes: part.bytes,
            });
        }
    }
    // Small overview labels are read independently of the scene.
    places.sort(
      (a, b) =>
        Number(["Wien", "Bratislava"].includes(b.name)) -
          Number(["Wien", "Bratislava"].includes(a.name)) ||
        a.name.localeCompare(b.name, "en"),
    );
    add({ key: "labels/places", bytes: encodePlaces(places) });
    const lookup: FeatureCollection = {
      type: "FeatureCollection",
      features: [],
    };
    for (const [key, f] of retained) {
      const cls = key === "a416041830" ? 3 : displayClass(f);
      if (cls !== undefined)
        lookup.features.push({
          ...f,
          properties: {
            id: osmId(key),
            name: f.properties.name ?? "",
            class: cls,
            tags: f.properties,
          },
        });
    }
    const rows = new Map<string, MapFeature>();
    const writer = new PagedFeatureWriter({ add: async (b) => add(b) });
    for (const [key, cell] of buildFeatures(lookup)) {
      await writer.cell(key, cell);
      for (const r of cell) rows.set(r.id, r);
    }
    if (withScene) {
      const detailed = prepareReach([...rows.values()], recipe, source.sha256);
      manifest.families = [
        regionFamily(manifest),
        reachFamily(manifest, recipe.bounds),
      ];
      for (const b of reachBlocks(detailed)) add(b);
      const entities = new Map<string, SceneEntity>();
      for (const [key, f] of retained) {
        const [, role] = selected[key],
          id = osmId(key);
        const anchor = pointOnFeature(f).geometry.coordinates;
        entities.set(key, {
          id,
          name: f.properties.name || role,
          role,
          anchor,
        });
        json(prefix + "geometry/" + id, f.geometry);
      }
      const entity = (k: string) => entities.get(k)!;
      const lake = retained.get("a56133")!.geometry;
      if (lake.type !== "MultiPolygon") throw Error("Expected lake surface");
      const waterEdges = lake.coordinates.flat();
      const edgeFact = (subject: SceneEntity): SceneFact => {
        const distance = Math.min(
          ...waterEdges.map(
            (coordinates) =>
              nearestPointOnLine(
                { type: "LineString", coordinates },
                subject.anchor,
                { units: "meters" },
              ).properties.dist,
          ),
        );
        return {
          from: subject.id,
          relation: "anchor-to-nearest-mapped-lake-edge",
          to: osmId("a56133"),
          meters: Math.round(distance),
        };
      };
      const rootFacts: SceneFact[] = [
        {
          from: osmId("n17328659"),
          relation: "straight-line-between-city-nodes",
          to: osmId("n530544342"),
          meters: Math.round(
            meters(entity("n17328659").anchor, entity("n530544342").anchor),
          ),
        },
        edgeFact(entity("n17328659")),
        edgeFact(entity("n530544342")),
      ];
      json(prefix + "index", { areas, facts: rootFacts });
      for (const area of areas) {
        const keys = Object.keys(selected).filter(
          (k) => selected[k][0] === area.id,
        );
        const page: ScenePage = {
          area: area.id,
          entities: keys.map(entity),
          facts: [],
          unknowns: [
            "Permission to travel, present conditions and usable clearance are unverified.",
          ],
        };
        if (area.id === "bratislava") {
          for (const b of keys.filter(
            (k) => selected[k][1] === "bridge footprint",
          )) {
            const before = page.facts.length;
            for (const river of keys.filter(
              (k) => selected[k][1] === "river centerline",
            )) {
              if (booleanIntersects(retained.get(b)!, retained.get(river)!))
                page.facts.push({
                  from: osmId(b),
                  relation: "bridge-footprint-intersects-river-centerline",
                  to: osmId(river),
                });
            }
            if (page.facts.length === before)
              throw Error("No mapped river crossing for " + b);
          }
        } else if (area.id === "lake") {
          page.facts = keys
            .filter((k) => k !== "a56133")
            .map((k) => edgeFact(entity(k)));
          page.unknowns.push(
            "Reedbed polygons describe mapped vegetation. Proximity to mapped water does not establish a passable channel.",
          );
        } else page.facts = detailed.scene.relations;
        json(prefix + "area/" + area.id, page);
      }
    }
    const bytes = await encodePackage(manifest, blocks, { paged: true });
    const tmp = output + "." + crypto.randomUUID() + ".tmp";
    try {
      await Bun.write(tmp, bytes);
      const verified = await new AtlasReader(
        new FileSource(Bun.file(tmp)),
      ).open();
      verified.dispose();
      await rename(tmp, output);
    } finally {
      await rm(tmp, { force: true });
    }
    return {
      bytes: bytes.length,
      displayFeatures: base.features.length,
      labels: places.length,
      entities: retained.size,
      scene: withScene,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  const [input, output, flag] = process.argv.slice(2);
  if (!input || !output || (flag && flag !== "--without-scene"))
    throw Error(
      "Usage: build.ts SOURCE.osm.pbf OUTPUT.atlas [--without-scene]",
    );
  console.log(await buildRegion(resolve(input), resolve(output), !flag));
}
