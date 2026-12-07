/**
 * Standalone `POI1` rich metadata + `KNO1` offline knowledge builder (docs/FORMAT-V4.md §5.2).
 *
 * Reads `atlas-source-sqlite-v5` SQLite databases (transparently inflating both `zstd`
 * and legacy `gzip` blobs in `source_objects` & `features`, plus `locations`), merges
 * optional Wikidata/Wikipedia JSONL summaries, and emits a deterministic standalone
 * `.atlas` v4 archive with `poi-meta` (`poi/12/<x>/<y>`) and optional `knowledge`
 * (`knowledge/10/<x>/<y>`) families.
 */

import { Database } from "bun:sqlite";
import { link, open, rm } from "node:fs/promises";
import type { Geometry } from "geojson";
import { inflateDisplaySource } from "../../cli/src/display-source";
import { StreamWriter } from "../../cli/src/stream-writer";
import { sha256, type DataFamily, type Manifest } from "../../format/src/index";
import { compareUtf8 } from "../../format/src/merkle";
import { encodePackage, type InputBlock } from "../../format/src/writer";
import {
  POI1_MAX_EXTRA_TAGS,
  encodeKno1Zstd,
  encodePoi1Zstd,
  type KnowledgeEntry,
  type KnowledgeLocalizedText,
  type PoiRecord,
} from "./codec";
import {
  KNOWLEDGE_CELL_ZOOM,
  POI_CELL_ZOOM,
  knowledgeCellKey,
  lonLatToCell,
  poiCellKey,
} from "./query";

const PRIMARY_CATEGORY_KEYS = [
  "tourism",
  "amenity",
  "shop",
  "historic",
  "healthcare",
  "leisure",
  "craft",
  "office",
  "emergency",
  "public_transport",
  "railway",
  "natural",
] as const;

const RICH_TRIGGER_KEYS = new Set([
  "opening_hours",
  "website",
  "contact:website",
  "url",
  "phone",
  "contact:phone",
  "phone:mobile",
  "email",
  "contact:email",
  "cuisine",
  "wheelchair",
  "beds",
  "capacity",
  "drinking_water",
  "fee",
  "wikipedia",
  "wikidata",
  "operator",
  "brand",
  "stars",
  "reservation",
  "internet_access",
  "shower",
  "toilets",
  "winter_room",
  "shelter_type",
  "description",
]);

const EXTRA_ALLOW_EXACT = new Set([
  "operator",
  "brand",
  "brand:wikidata",
  "stars",
  "reservation",
  "internet_access",
  "internet_access:fee",
  "shower",
  "toilets",
  "toilets:wheelchair",
  "changing_table",
  "outdoor_seating",
  "takeaway",
  "delivery",
  "smoking",
  "dog",
  "dogs",
  "bicycle_parking",
  "access",
  "seasonal",
  "winter_room",
  "mattress",
  "shelter_type",
  "water_source",
  "heritage",
  "alt_name",
  "short_name",
  "name:en",
  "name:de",
  "name:fr",
  "name:it",
  "description",
  "note",
  "check_date",
]);

const EXTRA_ALLOW_PREFIXES = [
  "diet:",
  "payment:",
  "socket:",
  "contact:",
  "cuisine:",
  "wheelchair:",
];

const STRUCTURED_CONSUMED_KEYS = new Set([
  "name",
  "opening_hours",
  "website",
  "contact:website",
  "url",
  "phone",
  "contact:phone",
  "phone:mobile",
  "email",
  "contact:email",
  "cuisine",
  "wheelchair",
  "beds",
  "capacity",
  "drinking_water",
  "fee",
  "wikipedia",
  "wikidata",
  "ele",
  "addr:street",
  "addr:housenumber",
  "addr:postcode",
  "addr:city",
  "addr:country",
  "addr:place",
]);

function cleanVal(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function geometryRepresentativePoint(geom: Geometry | null | undefined): [number, number] | null {
  if (!geom) return null;
  if (geom.type === "Point") {
    const [lon, lat] = geom.coordinates;
    if (Number.isFinite(lon) && Number.isFinite(lat)) return [lon!, lat!];
    return null;
  }
  let minLon = Infinity,
    maxLon = -Infinity,
    minLat = Infinity,
    maxLat = -Infinity;
  const visit = (coords: unknown): void => {
    if (!Array.isArray(coords) || coords.length === 0) return;
    if (typeof coords[0] === "number" && typeof coords[1] === "number") {
      const lon = coords[0];
      const lat = coords[1];
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      return;
    }
    for (const child of coords) visit(child);
  };
  if (geom.type === "GeometryCollection") {
    for (const g of geom.geometries) {
      const pt = geometryRepresentativePoint(g);
      if (pt) return pt;
    }
    return null;
  }
  visit(geom.coordinates);
  if (!Number.isFinite(minLon)) return null;
  return [(minLon + maxLon) / 2, (minLat + maxLat) / 2];
}

function formatAddress(tags: Record<string, string>): string | undefined {
  const street = cleanVal(tags["addr:street"]) ?? cleanVal(tags["addr:place"]);
  const num = cleanVal(tags["addr:housenumber"]);
  const postcode = cleanVal(tags["addr:postcode"]);
  const city = cleanVal(tags["addr:city"]);
  const parts: string[] = [];
  if (street && num) parts.push(`${street} ${num}`);
  else if (street) parts.push(street);
  else if (num) parts.push(num);
  if (postcode && city) parts.push(`${postcode} ${city}`);
  else if (city) parts.push(city);
  else if (postcode) parts.push(postcode);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function extractCategory(tags: Record<string, string>): string | undefined {
  for (const key of PRIMARY_CATEGORY_KEYS) {
    const v = cleanVal(tags[key]);
    if (!v) continue;
    // Skip generic natural/landform tags unless meaningful POI
    if (key === "natural" && !["peak", "volcano", "saddle", "spring", "cave_entrance", "hot_spring"].includes(v)) {
      continue;
    }
    if (key === "railway" && !["station", "halt", "tram_stop", "subway_entrance"].includes(v)) {
      continue;
    }
    return v;
  }
  return undefined;
}

/** Extract a structured `PoiRecord` from an OSM id, coordinate, and raw OSM tags (returns `null` if not a rich POI). */
export function extractPoiRecordFromTags(
  osmId: string,
  lon: number,
  lat: number,
  tags: Record<string, string>,
): PoiRecord | null {
  if (!osmId || !Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;

  const category = extractCategory(tags);
  const name = cleanVal(tags.name);
  const hasRichTag = Object.keys(tags).some(
    (k) => RICH_TRIGGER_KEYS.has(k) && cleanVal(tags[k]) !== undefined,
  );
  if (!hasRichTag && !(category && name)) return null;

  const website =
    cleanVal(tags.website) ?? cleanVal(tags["contact:website"]) ?? cleanVal(tags.url);
  const phone =
    cleanVal(tags.phone) ??
    cleanVal(tags["contact:phone"]) ??
    cleanVal(tags["phone:mobile"]);
  const email = cleanVal(tags.email) ?? cleanVal(tags["contact:email"]);
  const drinkingWater =
    cleanVal(tags.drinking_water) ??
    (tags.amenity === "drinking_water" ? "yes" : undefined);

  const extra: Record<string, string> = {};
  const sortedKeys = Object.keys(tags).sort(compareUtf8);
  let extraCount = 0;
  for (const k of sortedKeys) {
    if (STRUCTURED_CONSUMED_KEYS.has(k)) continue;
    if (extraCount >= POI1_MAX_EXTRA_TAGS) break;
    const allowed =
      EXTRA_ALLOW_EXACT.has(k) ||
      EXTRA_ALLOW_PREFIXES.some((p) => k.startsWith(p));
    if (!allowed) continue;
    const val = cleanVal(tags[k]);
    if (!val) continue;
    extra[k] = val;
    extraCount++;
  }

  const record: PoiRecord = {
    osmId,
    lon,
    lat,
    ...(name ? { name } : {}),
    ...(category ? { category } : {}),
    ...(cleanVal(tags.opening_hours) ? { opening_hours: cleanVal(tags.opening_hours) } : {}),
    ...(website ? { website } : {}),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(cleanVal(tags.cuisine) ? { cuisine: cleanVal(tags.cuisine) } : {}),
    ...(cleanVal(tags.wheelchair) ? { wheelchair: cleanVal(tags.wheelchair) } : {}),
    ...(cleanVal(tags.beds) ? { beds: cleanVal(tags.beds) } : {}),
    ...(cleanVal(tags.capacity) ? { capacity: cleanVal(tags.capacity) } : {}),
    ...(drinkingWater ? { drinking_water: drinkingWater } : {}),
    ...(cleanVal(tags.fee) ? { fee: cleanVal(tags.fee) } : {}),
    ...(cleanVal(tags.wikipedia) ? { wikipedia: cleanVal(tags.wikipedia) } : {}),
    ...(cleanVal(tags.wikidata) ? { wikidata: cleanVal(tags.wikidata) } : {}),
    ...(cleanVal(tags.ele) ? { ele: cleanVal(tags.ele) } : {}),
    ...(formatAddress(tags) ? { address: formatAddress(tags) } : {}),
    ...(extraCount > 0 ? { extra } : {}),
  };
  return record;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query<{ n: number }, [string]>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?",
    )
    .get(name);
  return (row?.n ?? 0) > 0;
}

/**
 * Extract deduplicated `PoiRecord`s from an `atlas-source-sqlite-v5` SQLite database,
 * transparently reading both `zstd` and legacy `gzip` blobs from `source_objects` and `features`,
 * as well as JSON rows in `locations`.
 */
export function extractPoisFromSourceSqlite(
  sqlitePath: string,
  bounds?: readonly [number, number, number, number],
): PoiRecord[] {
  const db = new Database(sqlitePath, { readonly: true });
  const dec = new TextDecoder();
  const byId = new Map<string, { lon: number; lat: number; tags: Record<string, string> }>();

  const inBounds = (lon: number, lat: number): boolean => {
    if (!bounds) return true;
    return lon >= bounds[0] && lon <= bounds[2] && lat >= bounds[1] && lat <= bounds[3];
  };

  const mergeCandidate = (
    osmId: string,
    lon: number,
    lat: number,
    tags: Record<string, string>,
  ) => {
    if (!osmId || !Number.isFinite(lon) || !Number.isFinite(lat) || !inBounds(lon, lat)) {
      return;
    }
    const existing = byId.get(osmId);
    if (!existing) {
      byId.set(osmId, { lon, lat, tags: { ...tags } });
    } else {
      // Merge tags deterministically (new non-empty tags fill gaps)
      for (const [k, v] of Object.entries(tags)) {
        if (v && !existing.tags[k]) existing.tags[k] = v;
      }
    }
  };

  try {
    // 1. Rich source_objects table (zstd or gzip blobs) — richest full tag set!
    if (tableExists(db, "source_objects")) {
      const q = db.query<{ id: string; data: Uint8Array }, []>(
        "SELECT id, data FROM source_objects ORDER BY id",
      );
      for (const row of q.iterate()) {
        const raw = inflateDisplaySource(row.data, row.id);
        const obj = JSON.parse(dec.decode(raw)) as {
          id?: string;
          tags?: Record<string, string>;
          geometry?: Geometry | null;
        };
        if (!obj.tags || typeof obj.tags !== "object") continue;
        const pt = geometryRepresentativePoint(obj.geometry);
        if (!pt) continue;
        mergeCandidate(obj.id ?? row.id, pt[0], pt[1], obj.tags);
      }
    }

    // 2. Display features table (zstd or gzip GeoJSON Feature blobs)
    if (tableExists(db, "features")) {
      const q = db.query<{ id: string; data: Uint8Array }, []>(
        "SELECT id, data FROM features ORDER BY id",
      );
      for (const row of q.iterate()) {
        const raw = inflateDisplaySource(row.data, row.id);
        const feat = JSON.parse(dec.decode(raw)) as {
          geometry?: Geometry | null;
          properties?: { id?: string; tags?: Record<string, string> };
        };
        const tags = feat.properties?.tags;
        if (!tags || typeof tags !== "object") continue;
        const pt = geometryRepresentativePoint(feat.geometry);
        if (!pt) continue;
        mergeCandidate(feat.properties?.id ?? row.id, pt[0], pt[1], tags);
      }
    }

    // 3. Locations table (plain JSON rows for POI/place/peak nodes)
    if (tableExists(db, "locations")) {
      const q = db.query<{ x: number; y: number; json: string }, []>(
        "SELECT x, y, json FROM locations ORDER BY id",
      );
      for (const row of q.iterate()) {
        const loc = JSON.parse(row.json) as {
          id?: string;
          coordinates?: [number, number];
          tags?: Record<string, string>;
        };
        if (!loc.id || !loc.tags) continue;
        const lon = loc.coordinates?.[0] ?? row.x;
        const lat = loc.coordinates?.[1] ?? row.y;
        mergeCandidate(loc.id, lon, lat, loc.tags);
      }
    }
  } finally {
    db.close();
  }

  const out: PoiRecord[] = [];
  for (const [osmId, item] of byId) {
    const rec = extractPoiRecordFromTags(osmId, item.lon, item.lat, item.tags);
    if (rec) out.push(rec);
  }
  out.sort((a, b) => compareUtf8(a.osmId, b.osmId));
  return out;
}

// ============================================================================
// Wikidata / Wikipedia JSONL Parsing
// ============================================================================

export interface ParsedWikidataSummary {
  entry: KnowledgeEntry;
  /** Optional explicit coordinate if present in JSONL (used when no POI references this Q-ID). */
  coordinates?: [number, number];
}

/**
 * Parse newline-delimited Wikidata/Wikipedia JSONL summaries.
 * Supports both:
 *  - `{ qid: "Q694757", languages: [{ lang, label, summary, wikipediaTitle? }], lon?, lat? }`
 *  - `{ id: "Q694757", labels: { en: "..." }, summaries: { en: "..." }, sitelinks?: { enwiki: "..." }, lon?, lat? }`
 */
export function parseWikidataJsonl(jsonlText: string): ParsedWikidataSummary[] {
  const byQid = new Map<string, ParsedWikidataSummary>();
  const lines = jsonlText.split(/\r?\n/);

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const trimmed = lines[lineNo]!.trim();
    if (!trimmed) continue;
    const raw = JSON.parse(trimmed) as {
      qid?: string;
      id?: string;
      languages?: KnowledgeLocalizedText[];
      labels?: Record<string, string>;
      summaries?: Record<string, string>;
      descriptions?: Record<string, string>;
      sitelinks?: Record<string, string>;
      lon?: number;
      lat?: number;
      coordinates?: [number, number];
    };
    const qid = cleanVal(raw.qid) ?? cleanVal(raw.id);
    if (!qid) {
      throw new Error(`Wikidata JSONL line ${lineNo + 1} missing qid/id`);
    }

    const langMap = new Map<string, KnowledgeLocalizedText>();
    if (Array.isArray(raw.languages)) {
      for (const l of raw.languages) {
        if (!l?.lang) continue;
        langMap.set(l.lang, {
          lang: l.lang,
          label: l.label ?? "",
          summary: l.summary ?? "",
          ...(l.wikipediaTitle ? { wikipediaTitle: l.wikipediaTitle } : {}),
        });
      }
    } else {
      const summaries = raw.summaries ?? raw.descriptions ?? {};
      const labels = raw.labels ?? {};
      const sitelinks = raw.sitelinks ?? {};
      const langs = new Set<string>([
        ...Object.keys(labels),
        ...Object.keys(summaries),
      ]);
      for (const lang of langs) {
        const wikiTitle = sitelinks[`${lang}wiki`] ?? sitelinks[lang];
        langMap.set(lang, {
          lang,
          label: labels[lang] ?? "",
          summary: summaries[lang] ?? "",
          ...(wikiTitle ? { wikipediaTitle: wikiTitle } : {}),
        });
      }
    }

    if (langMap.size === 0) continue;
    const languages = [...langMap.values()].sort((a, b) =>
      compareUtf8(a.lang, b.lang),
    );
    let coordinates: [number, number] | undefined;
    if (
      Array.isArray(raw.coordinates) &&
      raw.coordinates.length === 2 &&
      Number.isFinite(raw.coordinates[0]) &&
      Number.isFinite(raw.coordinates[1])
    ) {
      coordinates = [raw.coordinates[0]!, raw.coordinates[1]!];
    } else if (Number.isFinite(raw.lon) && Number.isFinite(raw.lat)) {
      coordinates = [raw.lon!, raw.lat!];
    }

    byQid.set(qid, { entry: { qid, languages }, coordinates });
  }

  return [...byQid.values()].sort((a, b) => compareUtf8(a.entry.qid, b.entry.qid));
}

// ============================================================================
// Standalone `.atlas` v4 POI1 + KNO1 Builder
// ============================================================================

export interface PoiBuildOptions {
  /** Path to an `atlas-source-sqlite-v5` SQLite database. */
  sourceSqlitePath?: string;
  /** Optional direct in-memory `PoiRecord[]` (combined with SQLite if both provided). */
  pois?: readonly PoiRecord[];
  /** Optional path to a Wikidata/Wikipedia JSONL summaries file. */
  wikidataJsonlPath?: string;
  /** Optional in-memory Wikidata JSONL string. */
  wikidataJsonlText?: string;
  /** Optional direct in-memory `KnowledgeEntry[]` (with optional coordinates). */
  knowledgeEntries?: ReadonlyArray<KnowledgeEntry & { coordinates?: [number, number] }>;
  /** Optional clip bounds `[west, south, east, north]`. */
  bounds?: [number, number, number, number];
  /** Archive display name. */
  name?: string;
  sourceUrl?: string;
  attribution?: string;
  license?: string;
  knowledgeAttribution?: string;
  knowledgeSourceUrl?: string;
  /** Optional canonical z5 shard tag (e.g. `"z5/17/11"`). */
  shard?: string;
  signal?: AbortSignal;
}

export interface PoiBuildResult {
  poiCount: number;
  poiCellCount: number;
  knowledgeCount: number;
  knowledgeCellCount: number;
  bounds: [number, number, number, number];
  bytes: number;
  poiMerkleRoot: string;
  poiDirectoryRootHash: string;
  knowledgeMerkleRoot?: string;
  knowledgeDirectoryRootHash?: string;
  outputPath?: string;
}

async function buildPoiBlocksAndManifest(options: PoiBuildOptions): Promise<{
  manifest: Omit<Manifest, "snapshot">;
  blocks: InputBlock[];
  poiCount: number;
  poiCellCount: number;
  knowledgeCount: number;
  knowledgeCellCount: number;
  bounds: [number, number, number, number];
}> {
  const poiById = new Map<string, PoiRecord>();
  if (options.sourceSqlitePath) {
    for (const rec of extractPoisFromSourceSqlite(
      options.sourceSqlitePath,
      options.bounds,
    )) {
      poiById.set(rec.osmId, rec);
    }
  }
  for (const rec of options.pois ?? []) {
    if (
      options.bounds &&
      (rec.lon < options.bounds[0] ||
        rec.lon > options.bounds[2] ||
        rec.lat < options.bounds[1] ||
        rec.lat > options.bounds[3])
    ) {
      continue;
    }
    poiById.set(rec.osmId, rec);
  }

  const allPois = [...poiById.values()].sort((a, b) =>
    compareUtf8(a.osmId, b.osmId),
  );

  // Load knowledge summaries from file, text, and/or in-memory list
  const knowledgeByQid = new Map<string, ParsedWikidataSummary>();
  if (options.wikidataJsonlPath) {
    const text = await Bun.file(options.wikidataJsonlPath).text();
    for (const item of parseWikidataJsonl(text)) {
      knowledgeByQid.set(item.entry.qid, item);
    }
  }
  if (options.wikidataJsonlText) {
    for (const item of parseWikidataJsonl(options.wikidataJsonlText)) {
      knowledgeByQid.set(item.entry.qid, item);
    }
  }
  for (const entry of options.knowledgeEntries ?? []) {
    knowledgeByQid.set(entry.qid, {
      entry: { qid: entry.qid, languages: entry.languages },
      coordinates: entry.coordinates,
    });
  }

  if (allPois.length === 0 && knowledgeByQid.size === 0) {
    throw new Error("No POI or knowledge records to pack");
  }

  // Group POIs into z12 cells and track z10 cells referenced by each Q-ID
  const poiCells = new Map<string, PoiRecord[]>();
  const knowledgeCells = new Map<string, Map<string, KnowledgeEntry>>();
  let minLon = Infinity,
    minLat = Infinity,
    maxLon = -Infinity,
    maxLat = -Infinity;

  const trackCoord = (lon: number, lat: number) => {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  };

  for (const poi of allPois) {
    trackCoord(poi.lon, poi.lat);
    const { x, y } = lonLatToCell(poi.lon, poi.lat, POI_CELL_ZOOM);
    const key = poiCellKey(x, y);
    let bucket = poiCells.get(key);
    if (!bucket) {
      bucket = [];
      poiCells.set(key, bucket);
    }
    bucket.push(poi);

    if (poi.wikidata) {
      const kItem = knowledgeByQid.get(poi.wikidata);
      if (kItem) {
        const kc = lonLatToCell(poi.lon, poi.lat, KNOWLEDGE_CELL_ZOOM);
        const kKey = knowledgeCellKey(kc.x, kc.y);
        let kBucket = knowledgeCells.get(kKey);
        if (!kBucket) {
          kBucket = new Map();
          knowledgeCells.set(kKey, kBucket);
        }
        kBucket.set(kItem.entry.qid, kItem.entry);
      }
    }
  }

  // Also place any standalone knowledge entries that carry explicit coordinates
  for (const kItem of knowledgeByQid.values()) {
    if (!kItem.coordinates) continue;
    const [lon, lat] = kItem.coordinates;
    if (
      options.bounds &&
      (lon < options.bounds[0] ||
        lon > options.bounds[2] ||
        lat < options.bounds[1] ||
        lat > options.bounds[3])
    ) {
      continue;
    }
    trackCoord(lon, lat);
    const kc = lonLatToCell(lon, lat, KNOWLEDGE_CELL_ZOOM);
    const kKey = knowledgeCellKey(kc.x, kc.y);
    let kBucket = knowledgeCells.get(kKey);
    if (!kBucket) {
      kBucket = new Map();
      knowledgeCells.set(kKey, kBucket);
    }
    kBucket.set(kItem.entry.qid, kItem.entry);
  }

  let bounds: [number, number, number, number];
  if (options.bounds) {
    bounds = [...options.bounds];
  } else {
    // Ensure strictly non-degenerate WGS84 bounds (`w < e && s < n`) for validateFamilies
    const pad = 1e-4;
    const w = Math.max(-180, minLon === maxLon ? minLon - pad : minLon);
    const e = Math.min(180, minLon === maxLon ? maxLon + pad : maxLon);
    const s = Math.max(-85.05112878, minLat === maxLat ? minLat - pad : minLat);
    const n = Math.min(85.05112878, minLat === maxLat ? maxLat + pad : maxLat);
    bounds = [w, s, e, n];
  }

  const blocks: InputBlock[] = [];
  const poiIdentities: string[] = [];
  const knoIdentities: string[] = [];
  const allLangs = new Set<string>();
  const uniqueKnowledgeQids = new Set<string>();

  for (const key of [...poiCells.keys()].sort(compareUtf8)) {
    options.signal?.throwIfAborted();
    const records = poiCells.get(key)!;
    const { raw, compressed } = encodePoi1Zstd(records);
    const hash = await sha256(compressed);
    poiIdentities.push(`${key}:${hash}`);
    blocks.push({
      key,
      bytes: compressed,
      codec: "zstd",
      rawLength: raw.byteLength,
      features: records.length,
    });
  }

  for (const key of [...knowledgeCells.keys()].sort(compareUtf8)) {
    options.signal?.throwIfAborted();
    const entries = [...knowledgeCells.get(key)!.values()];
    for (const e of entries) {
      uniqueKnowledgeQids.add(e.qid);
      for (const l of e.languages) allLangs.add(l.lang);
    }
    const { raw, compressed } = encodeKno1Zstd(entries);
    const hash = await sha256(compressed);
    knoIdentities.push(`${key}:${hash}`);
    blocks.push({
      key,
      bytes: compressed,
      codec: "zstd",
      rawLength: raw.byteLength,
      features: entries.length,
    });
  }

  // Sort all blocks canonically by UTF-8 key order for full archive determinism
  blocks.sort((a, b) => compareUtf8(a.key, b.key));

  const sourceUrl = options.sourceUrl ?? "https://www.openstreetmap.org/";
  const attribution = options.attribution ?? "© OpenStreetMap contributors";
  const poiFingerprint = await sha256(
    new TextEncoder().encode(poiIdentities.join("\n")),
  );
  const knoFingerprint = await sha256(
    new TextEncoder().encode(knoIdentities.join("\n")),
  );

  const families: DataFamily[] = [];
  const capabilities: string[] = [];

  if (poiCells.size > 0) {
    capabilities.push("poi-metadata");
    families.push({
      id: "poi-meta",
      version: 1,
      schema: { id: "atlas/poi-meta", version: 1 },
      encoding: "poi1",
      blockPrefix: "poi/",
      coverage: { bounds, minZoom: POI_CELL_ZOOM, maxZoom: POI_CELL_ZOOM },
      provenance: {
        url: sourceUrl,
        attribution,
        fingerprint: poiFingerprint,
        ...(options.license ? { license: options.license } : {}),
      },
      dependencies: [],
    });
  }

  if (knowledgeCells.size > 0) {
    capabilities.push("offline-knowledge");
    families.push({
      id: "knowledge",
      version: 1,
      schema: { id: "atlas/knowledge", version: 1 },
      encoding: "kno1",
      blockPrefix: "knowledge/",
      coverage: {
        bounds,
        minZoom: KNOWLEDGE_CELL_ZOOM,
        maxZoom: KNOWLEDGE_CELL_ZOOM,
      },
      provenance: {
        url: options.knowledgeSourceUrl ?? "https://www.wikidata.org/",
        attribution:
          options.knowledgeAttribution ??
          "Wikidata (CC0) & Wikipedia contributors (CC BY-SA 4.0)",
        fingerprint: knoFingerprint,
      },
      dependencies: [],
    });
  }

  const combinedSourceSha = await sha256(
    new TextEncoder().encode([...poiIdentities, ...knoIdentities].sort(compareUtf8).join("\n")),
  );

  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: options.name ?? "POI Metadata & Offline Knowledge",
    source: {
      url: sourceUrl,
      sha256: combinedSourceSha,
      attribution,
    },
    bounds,
    minZoom: knowledgeCells.size > 0 ? KNOWLEDGE_CELL_ZOOM : POI_CELL_ZOOM,
    maxZoom: POI_CELL_ZOOM,
    features: allPois.length,
    peaks: 0,
    places: [],
    tileLayers: [],
    capabilities,
    limitations: [
      "Structured non-rendering POI metadata (POI1) and concise offline Wikidata/Wikipedia abstracts (KNO1).",
    ],
    ...(options.shard ? { shard: options.shard } : {}),
    knowledge: {
      version: 1,
      poiZoom: POI_CELL_ZOOM,
      knowledgeZoom: KNOWLEDGE_CELL_ZOOM,
      poiCount: allPois.length,
      poiCells: poiCells.size,
      knowledgeCount: uniqueKnowledgeQids.size,
      knowledgeCells: knowledgeCells.size,
      languages: [...allLangs].sort(compareUtf8),
    },
    families,
  };

  return {
    manifest,
    blocks,
    poiCount: allPois.length,
    poiCellCount: poiCells.size,
    knowledgeCount: uniqueKnowledgeQids.size,
    knowledgeCellCount: knowledgeCells.size,
    bounds,
  };
}

/** Build a deterministic standalone `.atlas` v4 `POI1` + `KNO1` archive in memory. */
export async function buildPoiAtlasBytes(options: PoiBuildOptions): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  result: PoiBuildResult;
}> {
  const built = await buildPoiBlocksAndManifest(options);
  const bytes = await encodePackage(built.manifest, built.blocks);

  const { parseHeader, decodeIndex } = await import("../../format/src/index");
  const header = parseHeader(bytes.subarray(0, 32));
  const index = await decodeIndex(
    header,
    bytes.subarray(header.indexOffset, header.fileLength),
  );
  const poiFam = index.families.find((f) => f.id === "poi-meta");
  const knoFam = index.families.find((f) => f.id === "knowledge");

  return {
    bytes,
    result: {
      poiCount: built.poiCount,
      poiCellCount: built.poiCellCount,
      knowledgeCount: built.knowledgeCount,
      knowledgeCellCount: built.knowledgeCellCount,
      bounds: built.bounds,
      bytes: bytes.byteLength,
      poiMerkleRoot: poiFam?.merkleRoot ?? "",
      poiDirectoryRootHash: poiFam?.directoryRootHash ?? "",
      ...(knoFam
        ? {
            knowledgeMerkleRoot: knoFam.merkleRoot,
            knowledgeDirectoryRootHash: knoFam.directoryRootHash,
          }
        : {}),
    },
  };
}

/** Build and atomically write a standalone `.atlas` v4 `POI1` + `KNO1` archive to disk. */
export async function importPoiToAtlas(
  options: PoiBuildOptions & { output: string; maxBytes?: number },
): Promise<PoiBuildResult> {
  const { output, maxBytes = 16 * 1024 ** 3 } = options;
  if (await Bun.file(output).exists()) {
    throw new Error(`Output already exists: ${output}`);
  }
  const lock = await open(output + ".lock", "wx");
  const staging = output + ".poi.part";
  let writer: StreamWriter | undefined;
  try {
    const built = await buildPoiBlocksAndManifest(options);
    writer = await new StreamWriter(staging, maxBytes).open();
    for (const block of built.blocks) {
      options.signal?.throwIfAborted();
      await writer.add(block, { compress: false });
    }
    const size = await writer.finish(built.manifest);
    options.signal?.throwIfAborted();
    await link(staging, output);

    const { AtlasReader, FileSource } = await import("../../format/src/reader");
    const reader = await new AtlasReader(new FileSource(Bun.file(output))).open();
    try {
      const poiFam = reader.family("poi-meta");
      const knoFam = reader.family("knowledge");
      return {
        poiCount: built.poiCount,
        poiCellCount: built.poiCellCount,
        knowledgeCount: built.knowledgeCount,
        knowledgeCellCount: built.knowledgeCellCount,
        bounds: built.bounds,
        bytes: size,
        poiMerkleRoot: poiFam?.merkleRoot ?? "",
        poiDirectoryRootHash: poiFam?.directoryRootHash ?? "",
        ...(knoFam
          ? {
              knowledgeMerkleRoot: knoFam.merkleRoot,
              knowledgeDirectoryRootHash: knoFam.directoryRootHash,
            }
          : {}),
        outputPath: output,
      };
    } finally {
      reader.dispose();
    }
  } catch (e) {
    await writer?.abort();
    throw e;
  } finally {
    await rm(staging, { force: true });
    await lock.close();
    await rm(output + ".lock", { force: true });
  }
}
