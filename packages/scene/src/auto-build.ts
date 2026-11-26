import type {
  Feature,
  Geometry,
  Polygon,
  MultiPolygon,
  Position,
} from "geojson";
import booleanIntersects from "@turf/boolean-intersects";
import { Database } from "bun:sqlite";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { runCompiler } from "../../provisioning/src/process";
import { drawingBounds } from "../../spatial/src/drawing";
import type { BlockWriter } from "../../cli/src/stream-writer";
import { SceneWriter } from "./writer";
import {
  normalized,
  type Box,
  type Role,
  type WaterEvidence,
} from "./automatic";
type Source = {
  id: string;
  name: string;
  role: Role | "water-area" | "waterway";
  geometry: Geometry;
  tags: Record<string, string>;
  bounds: Box;
};
export type Outline = [number, number][];
export const outlineFeature = (poly: Outline): Polygon => ({
  type: "Polygon",
  coordinates: [[...poly, poly[0]!]],
});
export function extent(g: Geometry): Box {
  return drawingBounds({
    type: "FeatureCollection",
    features: [{ type: "Feature", geometry: g, properties: {} }],
  })!;
}
const isArea = (g: Geometry): g is Polygon | MultiPolygon =>
  g.type === "Polygon" || g.type === "MultiPolygon";
const waterway = new Set([
  "river",
  "stream",
  "canal",
  "ditch",
  "drain",
  "tidal_channel",
]);
function edgeKey(a: Position, b: Position) {
  const x = a.join(","),
    y = b.join(",");
  return x < y ? x + ";" + y : y + ";" + x;
}
function* edges(g: Polygon | MultiPolygon, exteriorOnly: boolean) {
  for (const rings of g.type === "Polygon" ? [g.coordinates] : g.coordinates) {
    for (const ring of exteriorOnly ? rings.slice(0, 1) : rings) {
      for (let i = 1; i < ring.length; i++)
        yield edgeKey(ring[i - 1]!, ring[i]!);
    }
  }
}
export function waterRelation(
  role: Role,
  g: Geometry,
  w: Geometry,
): WaterEvidence["relation"] | undefined {
  if (role === "island") {
    if (!isArea(w)) return;
    if (g.type === "Point")
      return booleanIntersects(g, w)
        ? "island-marker-in-water-area"
        : undefined;
    if (!isArea(g)) return;
    const islandEdges = new Set(edges(g, true));
    for (const edge of edges(w, false))
      if (islandEdges.has(edge)) return "shares-shoreline-segment";
    return;
  }
  if (g.type === "Point" || !booleanIntersects(g, w)) return;
  return isArea(w) ? "intersects-water-area" : "intersects-waterway";
}
export function classify(f: Feature): Source | undefined {
  const p = f.properties,
    g = f.geometry;
  if (
    !p ||
    !g ||
    ![
      "LineString",
      "MultiLineString",
      "Point",
      "Polygon",
      "MultiPolygon",
    ].includes(g.type)
  )
    return;
  const key = String(f.id);
  if (!/^[nwa]\d+$/.test(key)) throw Error("Expected an Osmium type_id");
  const n = Number(key.slice(1));
  if (!Number.isSafeInteger(n) || n <= 0) throw Error("Invalid OSM identity");
  const id =
    key[0] === "n"
      ? "node/" + n
      : key[0] === "w"
        ? "way/" + n
        : (n % 2 ? "relation/" : "way/") + Math.floor(n / 2);
  const role =
    p.place === "island" || p.place === "islet"
      ? "island"
      : p.man_made === "bridge" ||
          (p.bridge && !["no", "false", "0"].includes(p.bridge))
        ? "bridge"
        : isArea(g) && (p.natural === "water" || p.waterway === "riverbank")
          ? "water-area"
          : (g.type === "LineString" || g.type === "MultiLineString") &&
              waterway.has(p.waterway)
            ? "waterway"
            : undefined;
  if (!role) return;
  const tags = Object.fromEntries(
    [
      "place",
      "bridge",
      "bridge:structure",
      "highway",
      "railway",
      "foot",
      "bicycle",
      "access",
      "layer",
      "man_made",
      "waterway",
      "water",
      "natural",
    ]
      .filter((k) => typeof p[k] === "string")
      .map((k) => [k, p[k]]),
  );
  return {
    id,
    role,
    name: p.name || p["bridge:name"] || p.ref || "",
    tags,
    geometry: g,
    bounds: extent(g),
  };
}

export async function writePbfScene(
  input: string,
  work: string,
  polygon: Outline,
  writer: BlockWriter,
  signal: AbortSignal,
  report = (s: string) => {},
) {
  const dir = await mkdtemp(join(work, "ai-scene-")),
    themes = join(dir, "themes.osm.pbf"),
    seq = join(dir, "features.geojsonseq");
  const db = new Database(join(dir, "candidates.sqlite"));
  try {
    report("Selecting bridges, islands and hydrography from OSM");
    await runCompiler(
      [
        "osmium",
        "tags-filter",
        resolve(input),
        "nwr/bridge",
        "nwr/man_made=bridge",
        "nwr/place=island,islet",
        "wr/natural=water",
        "wr/waterway=river,stream,canal,ditch,drain,tidal_channel,riverbank",
        "-o",
        themes,
      ],
      dir,
      signal,
    );
    await runCompiler(
      [
        "osmium",
        "export",
        themes,
        "-u",
        "type_id",
        "-f",
        "geojsonseq",
        "-o",
        seq,
      ],
      dir,
      signal,
    );
    db.run(
      "PRAGMA journal_mode=OFF; CREATE TABLE item(id TEXT UNIQUE, role TEXT, name TEXT, sort TEXT, rank INTEGER, tags TEXT, shape TEXT, w REAL, s REAL, e REAL, n REAL); BEGIN",
    );
    const put = db.query(
      "INSERT INTO item VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET role=excluded.role,name=excluded.name,sort=excluded.sort,rank=excluded.rank,tags=excluded.tags,shape=excluded.shape,w=excluded.w,s=excluded.s,e=excluded.e,n=excluded.n WHERE excluded.rank>item.rank",
    );
    const selection = outlineFeature(polygon);
    for await (const line of createInterface({
      input: createReadStream(seq),
      crlfDelay: Infinity,
    })) {
      signal.throwIfAborted();
      if (!line.trim()) continue;
      const a = classify(JSON.parse(line.replace(/^\x1e/, "")));
      if (!a || !booleanIntersects(a.geometry, selection)) continue;
      put.run(
        a.id,
        a.role,
        a.name,
        normalized(a.name),
        isArea(a.geometry) ? 3 : a.geometry.type === "Point" ? 1 : 2,
        JSON.stringify(a.tags),
        JSON.stringify(a.geometry),
        ...a.bounds,
      );
    }
    db.run(
      "COMMIT; CREATE VIRTUAL TABLE water USING rtree(r,w,e,s,n); INSERT INTO water SELECT rowid,w,e,s,n FROM item WHERE role IN ('waterway','water-area'); CREATE INDEX anchor_order ON item(role,sort,id)",
    );
    type Row = {
      id: string;
      name: string;
      role: Role;
      tags: string;
      shape: string;
      w: number;
      s: number;
      e: number;
      n: number;
    };
    const nearby = db.query<Row, [number, number, number, number]>(
      "SELECT item.* FROM water JOIN item ON item.rowid=water.r WHERE water.w<=? AND water.e>=? AND water.s<=? AND water.n>=? ORDER BY (item.name=''), item.id",
    );
    const sink = new SceneWriter(writer);
    let count = 0;
    for (const a of db
      .query<
        Row,
        []
      >("SELECT * FROM item WHERE role IN ('bridge','island') ORDER BY role,sort,id")
      .iterate()) {
      signal.throwIfAborted();
      const g: Geometry = JSON.parse(a.shape),
        water: WaterEvidence[] = [];
      let matches = 0;
      for (const w of nearby.iterate(a.e, a.w, a.n, a.s)) {
        const geom: Geometry = JSON.parse(w.shape),
          relation = waterRelation(a.role, g, geom);
        if (!relation) continue;
        matches++;
        if (water.length < 16)
          water.push({
            id: w.id,
            name: w.name,
            relation,
            pack: await sink.shape(w.id, () => geom),
          });
      }
      await sink.anchor({
        id: a.id,
        name: a.name,
        role: a.role,
        tags: JSON.parse(a.tags),
        bounds: [a.w, a.s, a.e, a.n],
        pack: await sink.shape(a.id, () => g),
        water,
        matches,
      });
      if (++count % 1000 === 0)
        report("Preparing AI scene · " + count + " bridge and island objects");
    }
    return await sink.finish();
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}
