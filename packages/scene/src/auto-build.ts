import type {
  Feature,
  Geometry,
  Polygon,
  MultiPolygon,
  Position,
} from "geojson";
import { geomIntersects } from "../../spatial/src/geom";
import { Database } from "bun:sqlite";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { runCompiler } from "../../provisioning/src/process";
import type { BlockWriter } from "../../cli/src/stream-writer";
import { SceneWriter } from "./writer";
import {
  anchorHilbert,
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

function visitCoords(coords: unknown, box: Box) {
  if (!Array.isArray(coords) || !coords.length) return;
  if (typeof coords[0] === "number") {
    const x = coords[0] as number;
    const y = coords[1] as number;
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (x > box[2]) box[2] = x;
    if (y > box[3]) box[3] = y;
    return;
  }
  for (let i = 0; i < coords.length; i++) visitCoords(coords[i], box);
}

export function extent(g: Geometry): Box {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  if (g.type === "GeometryCollection") {
    for (const sub of g.geometries) {
      const b = extent(sub);
      if (b[0] < box[0]) box[0] = b[0];
      if (b[1] < box[1]) box[1] = b[1];
      if (b[2] > box[2]) box[2] = b[2];
      if (b[3] > box[3]) box[3] = b[3];
    }
  } else {
    visitCoords(g.coordinates, box);
  }
  if (!Number.isFinite(box[0])) throw Error("Empty scene geometry");
  return box;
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
      return geomIntersects(g, w)
        ? "island-marker-in-water-area"
        : undefined;
    if (!isArea(g)) return;
    const islandEdges = new Set(edges(g, true));
    for (const edge of edges(w, false))
      if (islandEdges.has(edge)) return "shares-shoreline-segment";
    return;
  }
  if (g.type === "Point" || !geomIntersects(g, w)) return;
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

/** Bounded LRU cache for parsed water geometries so nearby Hilbert-ordered anchors avoid inner-loop JSON.parse. */
class WaterGeometryCache {
  private map = new Map<number, { geom: Geometry; bytes: number }>();
  private totalBytes = 0;
  constructor(
    private getShape: (rowid: number) => string,
    private maxBytes = 32 * 1024 * 1024,
    private maxEntries = 2048,
  ) {}
  get(rowid: number): Geometry {
    const hit = this.map.get(rowid);
    if (hit) {
      this.map.delete(rowid);
      this.map.set(rowid, hit);
      return hit.geom;
    }
    const raw = this.getShape(rowid);
    const geom = JSON.parse(raw) as Geometry;
    const bytes = raw.length * 2;
    if (bytes <= this.maxBytes) {
      while (
        this.map.size >= this.maxEntries ||
        (this.map.size > 0 && this.totalBytes + bytes > this.maxBytes)
      ) {
        const oldest = this.map.keys().next().value;
        if (oldest === undefined) break;
        this.totalBytes -= this.map.get(oldest)!.bytes;
        this.map.delete(oldest);
      }
      this.map.set(rowid, { geom, bytes });
      this.totalBytes += bytes;
    }
    return geom;
  }
}

export async function writePbfScene(
  input: string,
  work: string,
  polygon: Outline,
  writer: BlockWriter,
  signal: AbortSignal,
  report = (_s: string) => {},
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
        "--input-format=pbf",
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
        "--input-format=pbf",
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
      "PRAGMA journal_mode=OFF; CREATE TABLE item(id TEXT UNIQUE, role TEXT, name TEXT, hilbert INTEGER, rank INTEGER, tags TEXT, shape TEXT, w REAL, s REAL, e REAL, n REAL); BEGIN",
    );
    const put = db.query(
      "INSERT INTO item VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET role=excluded.role,name=excluded.name,hilbert=excluded.hilbert,rank=excluded.rank,tags=excluded.tags,shape=excluded.shape,w=excluded.w,s=excluded.s,e=excluded.e,n=excluded.n WHERE excluded.rank>item.rank",
    );
    const selection = outlineFeature(polygon);
    for await (const line of createInterface({
      input: createReadStream(seq),
      crlfDelay: Infinity,
    })) {
      signal.throwIfAborted();
      if (!line.trim()) continue;
      const clean = line.charCodeAt(0) === 0x1e ? line.slice(1) : line;
      const a = classify(JSON.parse(clean));
      if (!a || !geomIntersects(a.geometry, selection)) continue;
      put.run(
        a.id,
        a.role,
        a.name,
        anchorHilbert(a.bounds),
        isArea(a.geometry) ? 3 : a.geometry.type === "Point" ? 1 : 2,
        JSON.stringify(a.tags),
        JSON.stringify(a.geometry),
        ...a.bounds,
      );
    }
    db.run(
      "COMMIT; CREATE VIRTUAL TABLE water USING rtree(r,w,e,s,n); INSERT INTO water SELECT rowid,w,e,s,n FROM item WHERE role IN ('waterway','water-area'); CREATE INDEX anchor_order ON item(role,hilbert,id)",
    );
    type AnchorRow = {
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
    type WaterRow = {
      rowid: number;
      id: string;
      name: string;
    };
    const nearby = db.query<WaterRow, [number, number, number, number]>(
      "SELECT item.rowid, item.id, item.name FROM water JOIN item ON item.rowid=water.r WHERE water.w<=? AND water.e>=? AND water.s<=? AND water.n>=? ORDER BY (item.name=''), item.id",
    );
    const shapeByRowId = db.query<{ shape: string }, [number]>(
      "SELECT shape FROM item WHERE rowid=?",
    );
    const waterCache = new WaterGeometryCache(
      (rowid) => shapeByRowId.get(rowid)!.shape,
    );
    const sink = new SceneWriter(writer);
    let count = 0;
    for (const a of db
      .query<
        AnchorRow,
        []
      >("SELECT id,name,role,tags,shape,w,s,e,n FROM item WHERE role IN ('bridge','island') ORDER BY role,hilbert,id")
      .iterate()) {
      signal.throwIfAborted();
      const g: Geometry = JSON.parse(a.shape),
        water: WaterEvidence[] = [];
      let matches = 0;
      for (const w of nearby.iterate(a.e, a.w, a.n, a.s)) {
        const geom = waterCache.get(w.rowid),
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
