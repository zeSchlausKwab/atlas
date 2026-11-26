import type { LineString, Polygon, Position } from "geojson";
import type { MapFeature, Bounds } from "../../features/src";
import { featureJSON } from "../../features/src/pages";
import type { AtlasReader } from "../../format/src/reader";
import type { Manifest } from "../../format/src";
import type { DataFamily } from "../../format/src/families";
import { rootBlock } from "./automatic";
import {
  acrossPaving,
  insideSegment,
  linesCross,
  meters,
  passage,
  type Point,
} from "./surfaces";

export const FAMILY = "atlas/river-reach";
const PREFIX = "scene/river-reach/";
export const paths = ["walk", "west", "east"] as const;
export type PathId = (typeof paths)[number];
type Role = "water" | "island" | "bridge" | "paving";
export interface ReachRecipe {
  ids: Record<Role, string>;
  bounds: Bounds;
  south: Point;
  north: Point;
  walkFrom: Point;
  walkTo: Point;
}
export interface ReachScene {
  schema: "river-reach-v1";
  source: string;
  anchors: { north: Point; south: Point; walkFrom: Point; walkTo: Point };
  entities: Record<Role, { id: string; name: string }>;
  relations: Array<{ from: string; relation: string; to: string }>;
  walking: { access: string; directAcrossPaving: boolean; meters: number };
  passages: Record<
    "west" | "east",
    {
      meters: number;
      crossedByBridge: boolean;
      depthMeters: null;
      headroomMeters: null;
    }
  >;
}
export interface PreparedReach {
  scene: ReachScene;
  lines: Record<PathId, LineString>;
}
const length = (line: Position[]) =>
  Math.round(
    line.slice(1).reduce((sum, p, i) => sum + meters(line[i], p), 0) * 10,
  ) / 10;

function onePolygon(f: MapFeature): Polygon {
  if (f.geometry.type === "Polygon") return f.geometry;
  if (f.geometry.type === "MultiPolygon" && f.geometry.coordinates.length === 1)
    return { type: "Polygon", coordinates: f.geometry.coordinates[0] };
  throw Error("Expected one source polygon for " + f.id);
}
/** Require the two independently named polygons to share an actual hole ring,
 * allowing a different start vertex or winding in either representation. */
function sameRing(a: Position[], b: Position[]) {
  if (a.length !== b.length || a.length < 4) return false;
  const n = a.length - 1;
  const match = (p: Position, q: Position) => p[0] === q[0] && p[1] === q[1];
  const start = b.findIndex((p) => match(a[0], p));
  return (
    start >= 0 &&
    [1, -1].some((d) =>
      a.slice(0, -1).every((p, i) => match(p, b[(start + i * d + n) % n])),
    )
  );
}

export function prepareReach(
  features: MapFeature[],
  r: ReachRecipe,
  source: string,
): PreparedReach {
  const get = (role: Role) => {
    const f = features.find((f) => f.id === r.ids[role]);
    if (!f || f.properties.geometryPrecision)
      throw Error("Missing source-detail " + role);
    if (
      f.geometry.type !== "LineString" &&
      f.geometry.type !== "Polygon" &&
      f.geometry.type !== "MultiPolygon"
    )
      throw Error("Unexpected source geometry for " + role);
    const positions =
      f.geometry.type === "MultiPolygon"
        ? f.geometry.coordinates.flat(2)
        : f.geometry.type === "Polygon"
          ? f.geometry.coordinates.flat()
          : f.geometry.coordinates;
    if (positions.length > 8192)
      throw Error("Reach source exceeds the pilot vertex budget");
    return f;
  };
  if (
    !/^[a-f0-9]{64}$/.test(source) ||
    !validPoint(r.south) ||
    !validPoint(r.north) ||
    !validPoint(r.walkFrom) ||
    !validPoint(r.walkTo) ||
    r.south[1] >= r.north[1]
  )
    throw Error("Invalid reach revision or anchors");
  const water = get("water"),
    island = get("island"),
    bridge = get("bridge"),
    paving = get("paving");
  const w = onePolygon(water),
    land = onePolygon(island),
    plaza = onePolygon(paving);
  const tags = paving.properties.tags,
    bt = bridge.properties.tags;
  if (
    water.properties.tags.natural !== "water" ||
    island.properties.tags.place !== "island" ||
    !w.coordinates.slice(1).some((hole) => sameRing(hole, land.coordinates[0]))
  )
    throw Error("Island does not match a hole in the mapped water");
  if (
    bridge.geometry.type !== "LineString" ||
    !bt.bridge ||
    bt.bridge === "no" ||
    !(Number(bt.layer) > 0)
  )
    throw Error("Missing above-water bridge evidence");
  if (
    tags.highway !== "pedestrian" ||
    tags.area !== "yes" ||
    !plaza.coordinates[0]
      .slice(1)
      .every((p, i) => insideSegment(land, plaza.coordinates[0][i], p, false))
  )
    throw Error("Missing mapped island pedestrian area");
  const walk = acrossPaving(plaza, r.walkFrom, r.walkTo);
  const west = passage(w, land, r.south, r.north, "west"),
    east = passage(w, land, r.south, r.north, "east");
  const info = (line: Position[]) => ({
    meters: length(line),
    crossedByBridge: linesCross(
      line,
      (bridge.geometry as LineString).coordinates,
    ),
    depthMeters: null,
    headroomMeters: null,
  });
  const passages = { west: info(west), east: info(east) };
  if (!passages.west.crossedByBridge && !passages.east.crossedByBridge)
    throw Error("No derived passage crosses the nominated bridge");
  const entity = (f: MapFeature) => ({ id: f.id, name: f.properties.name });
  const relations = [
    { from: water.id, relation: "surrounds", to: island.id },
    { from: paving.id, relation: "within", to: island.id },
    ...(["west", "east"] as const).flatMap((side) => [
      { from: side, relation: side + "-of", to: island.id },
      { from: side, relation: "within", to: water.id },
      ...(passages[side].crossedByBridge
        ? [{ from: bridge.id, relation: "crosses-above", to: side }]
        : []),
    ]),
  ];
  const scene: ReachScene = {
    schema: "river-reach-v1",
    source,
    anchors: {
      north: r.north,
      south: r.south,
      walkFrom: r.walkFrom,
      walkTo: r.walkTo,
    },
    entities: {
      water: entity(water),
      island: entity(island),
      bridge: entity(bridge),
      paving: entity(paving),
    },
    relations,
    walking: {
      access: tags.foot ?? tags.access ?? "unknown",
      directAcrossPaving: insideSegment(plaza, r.walkFrom, r.walkTo, true),
      meters: length(walk),
    },
    passages,
  };
  const line = (coordinates: Position[]): LineString => ({
    type: "LineString",
    coordinates,
  });
  return {
    scene,
    lines: { walk: line(walk), west: line(west), east: line(east) },
  };
}

export function reachFamily(
  m: Pick<Manifest, "source">,
  bounds: Bounds,
): DataFamily {
  return {
    id: FAMILY,
    version: 1,
    schema: { id: FAMILY, version: 1 },
    encoding: "json",
    blockPrefix: PREFIX,
    coverage: { bounds },
    provenance: {
      url: m.source.url,
      attribution: m.source.attribution,
      fingerprint: m.source.sha256,
    },
    dependencies: [{ id: "features", fingerprint: m.source.sha256 }],
  };
}
export function reachBlocks({ scene, lines }: PreparedReach) {
  return [
    { key: PREFIX + "scene", bytes: featureJSON(scene) },
    ...paths.map((id) => ({ key: PREFIX + id, bytes: featureJSON(lines[id]) })),
  ];
}
function checkFamily(reader: AtlasReader) {
  const m = reader.index.manifest;
  const family = m.families?.find((f) => f.id === FAMILY);
  if (
    !family ||
    family.schema.id !== FAMILY ||
    family.schema.version !== 1 ||
    family.blockPrefix !== PREFIX ||
    family.provenance.fingerprint !== m.source.sha256 ||
    !family.dependencies.some(
      (d) => d.id === "features" && d.fingerprint === m.source.sha256,
    )
  )
    throw Error("Compatible river-reach scene unavailable");
}
async function jsonBlock(reader: AtlasReader, key: string) {
  checkFamily(reader);
  const keyName = PREFIX + key,
    block = rootBlock(reader, keyName);
  if (
    !block ||
    (block.rawLength ?? block.length) > 64 * 1024 ||
    block.length > 64 * 1024
  )
    throw Error("Missing or oversized river scene block");
  return JSON.parse(new TextDecoder().decode(await reader.block(keyName)));
}
function validPoint(p: unknown): p is Point {
  return (
    Array.isArray(p) &&
    p.length === 2 &&
    p.every(Number.isFinite) &&
    Math.abs(p[0]) <= 180 &&
    Math.abs(p[1]) <= 85
  );
}
export async function readScene(reader: AtlasReader): Promise<ReachScene> {
  const s = await jsonBlock(reader, "scene");
  if (
    s?.schema !== "river-reach-v1" ||
    s.source !== reader.index.manifest.source.sha256 ||
    !["north", "south", "walkFrom", "walkTo"].every((k) =>
      validPoint(s.anchors?.[k]),
    ) ||
    !["water", "island", "bridge", "paving"].every(
      (k) =>
        /^(way|relation)\/\d+$/.test(s.entities?.[k]?.id) &&
        typeof s.entities[k].name === "string",
    ) ||
    !Array.isArray(s.relations) ||
    s.relations.length > 64 ||
    !s.relations.every(
      (r: any) =>
        r && [r.from, r.to, r.relation].every((x) => typeof x === "string"),
    ) ||
    typeof s.walking?.access !== "string" ||
    typeof s.walking?.directAcrossPaving !== "boolean" ||
    !(s.walking.meters > 0 && Number.isFinite(s.walking.meters)) ||
    !["west", "east"].every((k) => {
      const p = s.passages?.[k];
      return (
        p &&
        Number.isFinite(p.meters) &&
        p.meters > 0 &&
        typeof p.crossedByBridge === "boolean" &&
        p.depthMeters === null &&
        p.headroomMeters === null
      );
    })
  )
    throw Error("Invalid river scene");
  return s;
}
export async function readPath(
  reader: AtlasReader,
  id: PathId,
): Promise<LineString> {
  if (!paths.includes(id)) throw Error("Unknown reach path");
  const g = await jsonBlock(reader, id);
  if (
    g?.type !== "LineString" ||
    !Array.isArray(g.coordinates) ||
    g.coordinates.length < 2 ||
    g.coordinates.length > 4096 ||
    !g.coordinates.every(validPoint)
  )
    throw Error("Invalid reach path");
  return g;
}
