import type { Geometry, FeatureCollection } from "geojson";
import type { AtlasReader } from "../../format/src/reader";
import type { Block, Manifest, PackageIndex } from "../../format/src/index";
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
export interface ScenePageMeta {
  role: Role;
  bounds: Box;
  named: number;
  water: number;
}
export interface SceneIndex {
  version: 3;
  counts: Record<Role, number>;
  pages: ScenePageMeta[];
  /** Sorted compact name-prefix index: [normalized prefix (1..3 chars), sorted page numbers]. */
  prefixes: Array<[string, number[]]>;
}
export const pageKey = (n: number) => "ai-scene/anchors/" + n;
export const packKey = (n: number) => "ai-scene/shapes/" + n;
export const normalized = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
export const overlaps = (a: Box, b: Box) =>
  a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
export const hasAutoScene = (m: Manifest) => m.capabilities.includes(AI_SCENE);

/** 16-bit per axis 2D Hilbert curve index (32-bit unsigned) for tight spatial page locality. */
export function hilbertKey(lon: number, lat: number): number {
  let x = Math.max(
    0,
    Math.min(65535, Math.floor(((lon + 180) / 360) * 65536)),
  );
  let y = Math.max(0, Math.min(65535, Math.floor(((lat + 90) / 180) * 65536)));
  let d = 0;
  for (let s = 32768; s > 0; s >>= 1) {
    const rx = (x & s) > 0 ? 1 : 0;
    const ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        x = 65535 - x;
        y = 65535 - y;
      }
      const t = x;
      x = y;
      y = t;
    }
  }
  return d;
}

export function anchorHilbert(bounds: Box): number {
  return hilbertKey((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2);
}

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

const decoder = new TextDecoder();
const blockMaps = new WeakMap<PackageIndex, Map<string, Block>>();
// Use verified byte buffers as cache keys so AtlasReader governs permissions and eviction.
const parsedIndex = new WeakMap<Uint8Array, SceneIndex>();
const parsedAnchors = new WeakMap<Uint8Array, Anchor[]>();
const parsedShapes = new WeakMap<Uint8Array, Record<string, Geometry>>();

/** O(1) root descriptor lookup (eliminates O(N) r.index.blocks.find() scans). */
export function rootBlock(r: AtlasReader, key: string): Block | undefined {
  const direct = r.blockDescriptor?.(key);
  if (direct) return direct;
  let map = blockMaps.get(r.index);
  if (!map) {
    map = new Map(r.index.blocks.map((b) => [b.key, b]));
    blockMaps.set(r.index, map);
  }
  return map.get(key);
}

async function sceneBytes(r: AtlasReader, key: string, limit: number) {
  if (!hasAutoScene(r.index.manifest))
    throw Error("This archive has no automatic AI scene.");
  const b = rootBlock(r, key);
  if (!b || Math.max(b.length, b.rawLength ?? 0) > limit)
    throw Error("Missing or oversized AI scene block: " + key);
  return r.block(key);
}

export async function autoIndex(r: AtlasReader): Promise<SceneIndex> {
  const bytes = await sceneBytes(r, ROOT, 8 * 1024 ** 2);
  const cached = parsedIndex.get(bytes);
  if (cached) return cached;
  const i = JSON.parse(decoder.decode(bytes));
  if (
    !i ||
    i.version !== 3 ||
    !numberOK(i.counts?.bridge) ||
    !numberOK(i.counts?.island) ||
    !Array.isArray(i.pages) ||
    !i.pages.every(
      (p: any) =>
        p &&
        roleOK(p.role) &&
        validBox(p.bounds) &&
        numberOK(p.named) &&
        p.named <= 32 &&
        numberOK(p.water) &&
        p.water <= 32,
    ) ||
    !Array.isArray(i.prefixes) ||
    !i.prefixes.every((entry: any, idx: number) => {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        entry[0].length < 1 ||
        entry[0].length > 3 ||
        (idx > 0 && i.prefixes[idx - 1][0] >= entry[0]) ||
        !Array.isArray(entry[1]) ||
        entry[1].length === 0
      )
        return false;
      for (let j = 0; j < entry[1].length; j++) {
        const p = entry[1][j];
        if (
          !numberOK(p) ||
          p >= i.pages.length ||
          (j > 0 && p <= entry[1][j - 1])
        )
          return false;
      }
      return true;
    })
  )
    throw Error("Invalid AI scene directory");
  parsedIndex.set(bytes, i as SceneIndex);
  return i as SceneIndex;
}

export async function anchorPage(
  r: AtlasReader,
  page: number,
): Promise<Anchor[]> {
  if (!numberOK(page)) throw Error("Invalid AI scene page");
  const bytes = await sceneBytes(r, pageKey(page), 1024 ** 2);
  const cached = parsedAnchors.get(bytes);
  if (cached) return cached;
  const rows = JSON.parse(decoder.decode(bytes));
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
  parsedAnchors.set(bytes, rows as Anchor[]);
  return rows as Anchor[];
}

export async function readShape(r: AtlasReader, ref: Shape): Promise<Geometry> {
  const bytes = await sceneBytes(r, packKey(ref.pack), 16 * 1024 ** 2);
  let pack = parsedShapes.get(bytes);
  if (!pack) {
    const data = JSON.parse(decoder.decode(bytes));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw Error("Invalid AI scene geometry pack");
    pack = data as Record<string, Geometry>;
    parsedShapes.set(bytes, pack);
  }
  if (!Object.hasOwn(pack, ref.id))
    throw Error("Geometry missing for " + ref.id);
  return pack[ref.id]!;
}

/** O(log P) lookup of pages that contain at least one anchor matching the normalized name prefix. */
function candidatePagesForPrefix(
  prefixes: SceneIndex["prefixes"],
  term: string,
): Set<number> {
  const pages = new Set<number>();
  if (!prefixes.length) return pages;
  const key = term.length >= 3 ? term.slice(0, 3) : term;
  // Binary search for first entry with entry[0] >= key.
  let lo = 0,
    hi = prefixes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixes[mid]![0] < key) lo = mid + 1;
    else hi = mid;
  }
  if (term.length >= 3) {
    if (lo < prefixes.length && prefixes[lo]![0] === key) {
      for (const p of prefixes[lo]![1]) pages.add(p);
    }
    return pages;
  }
  // 1- or 2-char prefix: union all entries whose key starts with `term`.
  for (let i = lo; i < prefixes.length; i++) {
    const [prefix, list] = prefixes[i]!;
    if (!prefix.startsWith(term)) break;
    for (const p of list) pages.add(p);
  }
  return pages;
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
  const namePages = term ? candidatePagesForPrefix(i.prefixes, term) : null;
  const hits = [];
  for (let page = Math.floor(start / 32); page < i.pages.length; page++) {
    signal.throwIfAborted();
    const p = i.pages[page]!;
    if (
      (q.kind && q.kind !== p.role) ||
      (q.bounds && !overlaps(q.bounds, p.bounds)) ||
      (q.namedOnly && p.named === 0) ||
      (q.withWater && p.water === 0) ||
      (namePages && !namePages.has(page))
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
        (term && !normalized(a.name).startsWith(term)) ||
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
