import type { Geometry, FeatureCollection } from "geojson";
import type { AtlasReader } from "../../format/src/reader";
import type { Manifest } from "../../format/src/index";
import { validateDrawing } from "../../spatial/src/drawing";

export const AI_SCENE = "ai-scene";
export const ROOT = "ai-scene/index";
export type Box = [number, number, number, number];
export type Role = "bridge" | "island";
export type Shape = { id: string; name: string; pack: number };
export interface WaterEvidence extends Shape {
  relation:
    | "intersects-waterway"
    | "intersects-water-area"
    | "shares-shoreline-segment"
    | "island-marker-in-water-area";
}
export interface Anchor extends Shape {
  role: Role;
  bounds: Box;
  tags: Record<string, string>;
  water: WaterEvidence[];
  matches: number;
}
export interface SceneIndex {
  version: 1;
  counts: Record<Role, number>;
  pages: { role: Role; bounds: Box; first: string; last: string }[];
}
export const pageKey = (n: number) => "ai-scene/anchors/" + n;
export const packKey = (n: number) => "ai-scene/shapes/" + n;
export const normalized = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
export const overlaps = (a: Box, b: Box) =>
  a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
export const hasAutoScene = (m: Manifest) => m.capabilities.includes(AI_SCENE);
const validBox = (v: unknown): v is Box =>
  Array.isArray(v) &&
  v.length === 4 &&
  v.every(Number.isFinite) &&
  v[0] >= -180 &&
  v[2] <= 180 &&
  v[1] >= -90 &&
  v[3] <= 90 &&
  v[0] <= v[2] &&
  v[1] <= v[3];
const idOK = (id: unknown) =>
  typeof id === "string" && /^(node|way|relation)\/[0-9]+$/.test(id);
const numberOK = (n: unknown) =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const roleOK = (v: unknown) => v === "bridge" || v === "island";
const shapeOK = (s: Shape) =>
  s && idOK(s.id) && typeof s.name === "string" && numberOK(s.pack);
const relations = new Set([
  "intersects-waterway",
  "intersects-water-area",
  "shares-shoreline-segment",
  "island-marker-in-water-area",
]);
// Use the verified byte buffer as the cache key. AtlasReader checks the grant on
// every access and governs the lifetime of its decoded block cache.
const parsedShapes = new WeakMap<Uint8Array, Record<string, Geometry>>();
async function sceneBytes(r: AtlasReader, key: string, limit: number) {
  if (!hasAutoScene(r.index.manifest))
    throw Error("This archive has no automatic AI scene.");
  const b = r.index.blocks.find((b) => b.key === key);
  if (!b || Math.max(b.length, b.rawLength ?? 0) > limit)
    throw Error("Missing or oversized AI scene block: " + key);
  return r.block(key);
}
async function json(r: AtlasReader, key: string, limit: number) {
  return JSON.parse(new TextDecoder().decode(await sceneBytes(r, key, limit)));
}
export async function autoIndex(r: AtlasReader): Promise<SceneIndex> {
  const i = await json(r, ROOT, 8 * 1024 ** 2);
  if (
    i.version !== 1 ||
    !numberOK(i.counts?.bridge) ||
    !numberOK(i.counts?.island) ||
    !Array.isArray(i.pages) ||
    !i.pages.every(
      (p: any) =>
        p &&
        roleOK(p.role) &&
        validBox(p.bounds) &&
        typeof p.first === "string" &&
        typeof p.last === "string",
    )
  )
    throw Error("Invalid AI scene directory");
  return i;
}
export async function anchorPage(
  r: AtlasReader,
  page: number,
): Promise<Anchor[]> {
  if (!numberOK(page)) throw Error("Invalid AI scene page");
  const rows = await json(r, pageKey(page), 1024 ** 2);
  if (
    !Array.isArray(rows) ||
    rows.length > 32 ||
    !rows.every(
      (a: Anchor) =>
        shapeOK(a) &&
        roleOK(a.role) &&
        validBox(a.bounds) &&
        a.tags &&
        typeof a.tags === "object" &&
        Object.values(a.tags).every((v) => typeof v === "string") &&
        numberOK(a.matches) &&
        Array.isArray(a.water) &&
        a.water.length <= 16 &&
        a.matches >= a.water.length &&
        a.water.every((w) => shapeOK(w) && relations.has(w.relation)),
    )
  )
    throw Error("Invalid AI scene anchors");
  return rows;
}
export async function readShape(r: AtlasReader, ref: Shape): Promise<Geometry> {
  const bytes = await sceneBytes(r, packKey(ref.pack), 16 * 1024 ** 2);
  let pack = parsedShapes.get(bytes);
  if (!pack) {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw Error("Invalid AI scene geometry pack");
    pack = data as Record<string, Geometry>;
    parsedShapes.set(bytes, pack);
  }
  if (!Object.hasOwn(pack, ref.id))
    throw Error("Geometry missing for " + ref.id);
  return pack[ref.id];
}
export type SceneQuery = {
  query?: string;
  kind?: Role;
  bounds?: Box;
  cursor?: number;
  limit?: number;
  withWater?: boolean;
  namedOnly?: boolean;
};
export async function findAnchors(
  r: AtlasReader,
  q: SceneQuery,
  signal: AbortSignal,
) {
  const i = await autoIndex(r),
    term = normalized(q.query ?? ""),
    start = q.cursor ?? 0,
    limit = q.limit ?? 4;
  if (
    !numberOK(start) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 8 ||
    (q.kind && !roleOK(q.kind)) ||
    (q.bounds && !validBox(q.bounds))
  )
    throw Error("Invalid scene search");
  const hits = [];
  for (let page = Math.floor(start / 32); page < i.pages.length; page++) {
    signal.throwIfAborted();
    const p = i.pages[page]!;
    if (
      (q.kind && q.kind !== p.role) ||
      (q.bounds && !overlaps(q.bounds, p.bounds)) ||
      (q.namedOnly && !p.last) ||
      (term && (p.last < term || p.first > term + "\uffff"))
    )
      continue;
    const rows = await anchorPage(r, page);
    for (
      let slot = Math.max(0, start - page * 32);
      slot < rows.length;
      slot++
    ) {
      const a = rows[slot]!;
      if (
        (q.namedOnly && !a.name) ||
        !normalized(a.name).startsWith(term) ||
        (q.bounds && !overlaps(q.bounds, a.bounds)) ||
        (q.withWater && !a.matches)
      )
        continue;
      const { pack, water, ...anchor } = a;
      hits.push({ ...anchor, page, water: water.map(({ pack, ...w }) => w) });
      if (hits.length === limit)
        return { counts: i.counts, hits, nextCursor: page * 32 + slot + 1 };
    }
  }
  return { counts: i.counts, hits, nextCursor: null };
}
export const sceneScope =
  "Relationships use tagged OSM features and whole source geometry. An intersection is in plan view. Separate OSM segments can describe one structure. Clearance, depth, flow and permission require separate evidence.";
export async function autoDrawing(
  r: AtlasReader,
  page: number,
  id: string,
  waterIds: string[] = [],
): Promise<FeatureCollection> {
  const a = (await anchorPage(r, page)).find((a) => a.id === id);
  if (
    !a ||
    !Array.isArray(waterIds) ||
    waterIds.length > 4 ||
    new Set(waterIds).size !== waterIds.length
  )
    throw Error(
      "Choose an anchor returned by scene_find and up to four distinct related water IDs.",
    );
  const refs: [Shape, string][] = [[a, a.role]];
  for (const id of waterIds) {
    const w = a.water.find((w) => w.id === id);
    if (!w) throw Error("Water ID is outside this anchor’s evidence");
    refs.push([w, w.relation]);
  }
  const fc: FeatureCollection = { type: "FeatureCollection", features: [] };
  for (const [ref, role] of refs)
    fc.features.push({
      type: "Feature",
      id: ref.id,
      properties: { id: ref.id, name: ref.name, role },
      geometry: await readShape(r, ref),
    });
  validateDrawing(fc);
  return fc;
}
