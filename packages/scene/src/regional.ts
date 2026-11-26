import type { Feature, FeatureCollection, Position } from "geojson";
import type { Manifest } from "../../format/src";
import type { AtlasReader } from "../../format/src/reader";
import type { DataFamily } from "../../format/src/families";
import { validateDrawing } from "../../spatial/src/drawing";
import { rootBlock } from "./automatic";
import { readPath, readScene, type PathId } from "./reach";

export const regionalFamily = "atlas/regional-scene";
export const prefix = "scene/regional/";
const keyPattern = /^[a-z][a-z0-9-]{0,47}$/;
const sourceId = /^(node|way|relation)\/[0-9]+$/;
export interface SceneEntity {
  id: string;
  name: string;
  role: string;
  anchor: Position;
}
export interface SceneFact {
  from: string;
  relation: string;
  to: string;
  meters?: number;
}
export interface ScenePage {
  area: string;
  entities: SceneEntity[];
  facts: SceneFact[];
  unknowns: string[];
}
export interface RegionIndex {
  areas: { id: string; name: string; description: string }[];
  facts: SceneFact[];
}
export function regionFamily(
  m: Pick<Manifest, "source" | "bounds">,
): DataFamily {
  return {
    id: regionalFamily,
    version: 1,
    schema: { id: regionalFamily, version: 1 },
    encoding: "json",
    blockPrefix: prefix,
    coverage: { bounds: m.bounds },
    provenance: {
      url: m.source.url,
      fingerprint: m.source.sha256,
      attribution: m.source.attribution,
    },
    dependencies: [],
  };
}
export function hasRegion(m: Manifest) {
  return (
    m.families?.some(
      (f) =>
        f.id === regionalFamily &&
        f.schema.id === regionalFamily &&
        f.schema.version === 1 &&
        f.blockPrefix === prefix &&
        f.provenance.fingerprint === m.source.sha256,
    ) ?? false
  );
}
async function load(reader: AtlasReader, key: string, max: number) {
  if (!hasRegion(reader.index.manifest))
    throw Error("This map has no compatible regional scene.");
  const entry = rootBlock(reader, prefix + key);
  if (!entry || Math.max(entry.length, entry.rawLength ?? 0) > max)
    throw Error("Missing or oversized regional scene block");
  return JSON.parse(new TextDecoder().decode(await reader.block(entry.key)));
}
function checkFacts(value: unknown): value is SceneFact[] {
  return (
    Array.isArray(value) &&
    value.length <= 128 &&
    value.every(
      (f) =>
        f &&
        [f.from, f.relation, f.to].every(
          (s) => typeof s === "string" && s.length <= 120,
        ) &&
        (f.meters === undefined ||
          (Number.isFinite(f.meters) && f.meters >= 0)),
    )
  );
}
export async function readRegionIndex(
  reader: AtlasReader,
): Promise<RegionIndex> {
  const index = await load(reader, "index", 32768);
  if (
    !Array.isArray(index.areas) ||
    index.areas.length > 64 ||
    !index.areas.every(
      (a: RegionIndex["areas"][number]) =>
        a &&
        typeof a.id === "string" &&
        keyPattern.test(a.id) &&
        typeof a.name === "string" &&
        typeof a.description === "string",
    ) ||
    !checkFacts(index.facts)
  )
    throw Error("Invalid scene index");
  return index;
}
export async function readRegionPage(
  reader: AtlasReader,
  area: string,
): Promise<ScenePage> {
  const index = await readRegionIndex(reader);
  if (!index.areas.some((a) => a.id === area))
    throw Error("Unknown scene area");
  const p = await load(reader, "area/" + area, 65536);
  if (
    p.area !== area ||
    !Array.isArray(p.entities) ||
    p.entities.length > 64 ||
    !p.entities.every(
      (e: SceneEntity) =>
        e &&
        sourceId.test(e.id) &&
        typeof e.name === "string" &&
        typeof e.role === "string" &&
        Array.isArray(e.anchor) &&
        e.anchor.length === 2 &&
        e.anchor.every(Number.isFinite) &&
        Math.abs(e.anchor[0]) <= 180 &&
        Math.abs(e.anchor[1]) <= 85,
    ) ||
    !checkFacts(p.facts) ||
    !Array.isArray(p.unknowns) ||
    !p.unknowns.every((s: unknown) => typeof s === "string")
  )
    throw Error("Invalid scene page");
  return p;
}
export async function sceneSummary(reader: AtlasReader, area?: string) {
  if (!area) return readRegionIndex(reader);
  const page = await readRegionPage(reader, area);
  if (
    area !== "vienna" ||
    !reader.index.manifest.families?.some((f) => f.id === "atlas/river-reach")
  )
    return page;
  const reach = await readScene(reader);
  return {
    ...page,
    reach: {
      ...reach,
      drawingIds: ["walk", "west", "east"],
      interpretation:
        "Walk is a point-walker scenario on the customer paving. West and east are computed alternatives through mapped water. Current, clearance, depth and observed traffic are unknown.",
    },
  };
}
export async function sceneDrawing(
  reader: AtlasReader,
  area: string,
  ids: string[],
): Promise<FeatureCollection> {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 12 ||
    new Set(ids).size !== ids.length
  )
    throw Error("Choose 1–12 distinct scene IDs");
  const page = await readRegionPage(reader, area);
  const features: Feature[] = [];
  for (const id of ids) {
    if (area === "vienna" && ["walk", "west", "east"].includes(id)) {
      features.push({
        type: "Feature",
        geometry: await readPath(reader, id as PathId),
        properties: {
          id,
          name: id,
          role: "computed scenario",
          observed: false,
        },
      });
      continue;
    }
    const entity = page.entities.find((e) => e.id === id);
    if (!entity) throw Error("Unknown scene drawing ID in " + area + ": " + id);
    const geometry = await load(reader, "geometry/" + id, 1024 * 1024);
    features.push({
      type: "Feature",
      geometry,
      properties: { id, name: entity.name, role: entity.role },
    });
  }
  const fc: FeatureCollection = { type: "FeatureCollection", features };
  validateDrawing(fc);
  return fc;
}
