/**
 * Fast offline spatial & Q-ID lookup over `.atlas` v4 `POI1` (`poi/12/<x>/<y>`)
 * and `KNO1` (`knowledge/10/<x>/<y>`) families.
 */

import { project } from "../../format/src/index";
import { compareUtf8 } from "../../format/src/merkle";
import type { AtlasReader } from "../../format/src/reader";
import {
  decodeKno1,
  decodePoi1,
  type KnowledgeEntry,
  type KnowledgeLocalizedText,
  type PoiRecord,
} from "./codec";

export const POI_CELL_ZOOM = 12;
export const KNOWLEDGE_CELL_ZOOM = 10;

const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;

export function lonLatToCell(
  lon: number,
  lat: number,
  zoom: number,
): { x: number; y: number } {
  const n = 2 ** zoom;
  const [u, v] = project(lon, lat);
  return {
    x: Math.max(0, Math.min(n - 1, Math.floor(u * n))),
    y: Math.max(0, Math.min(n - 1, Math.floor(v * n))),
  };
}

export function poiCellKey(x: number, y: number): string {
  return `poi/${POI_CELL_ZOOM}/${x}/${y}`;
}

export function knowledgeCellKey(x: number, y: number): string {
  return `knowledge/${KNOWLEDGE_CELL_ZOOM}/${x}/${y}`;
}

function haversineMeters(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function cellRangeForBounds(
  bounds: readonly [number, number, number, number],
  zoom: number,
): { xMin: number; xMax: number; yMin: number; yMax: number } {
  const n = 2 ** zoom;
  const [uMin, vMin] = project(bounds[0], bounds[3]);
  const [uMax, vMax] = project(bounds[2], bounds[1]);
  const xMin = Math.max(0, Math.min(n - 1, Math.floor(uMin * n)));
  const xMax = Math.max(xMin, Math.min(n - 1, Math.floor(uMax * n)));
  const yMin = Math.max(0, Math.min(n - 1, Math.floor(vMin * n)));
  const yMax = Math.max(yMin, Math.min(n - 1, Math.floor(vMax * n)));
  return { xMin, xMax, yMin, yMax };
}

function boundsAroundPoint(
  lon: number,
  lat: number,
  radiusMeters: number,
): [number, number, number, number] {
  const dLat = (radiusMeters / EARTH_RADIUS_M) * (180 / Math.PI);
  const cosLat = Math.max(0.01, Math.cos(lat * DEG_TO_RAD));
  const dLon = dLat / cosLat;
  return [
    Math.max(-180, lon - dLon),
    Math.max(-85.05112878, lat - dLat),
    Math.min(180, lon + dLon),
    Math.min(85.05112878, lat + dLat),
  ];
}

/** Read and decode one `POI1` z12 cell from an `AtlasReader` (returns `[]` if absent). */
export async function readPoiCell(
  reader: AtlasReader,
  x: number,
  y: number,
  cellCache?: Map<string, PoiRecord[]>,
): Promise<PoiRecord[]> {
  const key = poiCellKey(x, y);
  const cached = cellCache?.get(key);
  if (cached) return cached;
  if (!reader.blockDescriptor(key)) {
    cellCache?.set(key, []);
    return [];
  }
  const raw = await reader.block(key);
  const records = decodePoi1(raw);
  cellCache?.set(key, records);
  return records;
}

/** Read and decode one `KNO1` z10 cell from an `AtlasReader` (returns `[]` if absent). */
export async function readKnowledgeCell(
  reader: AtlasReader,
  x: number,
  y: number,
  cellCache?: Map<string, KnowledgeEntry[]>,
): Promise<KnowledgeEntry[]> {
  const key = knowledgeCellKey(x, y);
  const cached = cellCache?.get(key);
  if (cached) return cached;
  if (!reader.blockDescriptor(key)) {
    cellCache?.set(key, []);
    return [];
  }
  const raw = await reader.block(key);
  const entries = decodeKno1(raw);
  cellCache?.set(key, entries);
  return entries;
}

export interface PoiLookupQuery {
  /** Exact canonical OSM id (e.g. `"node/123"`). */
  osmId?: string;
  /** Exact Wikidata Q-ID filter (e.g. `"Q694757"`). */
  wikidata?: string;
  /** Exact category filter (e.g. `"alpine_hut"`, `"cafe"`). */
  category?: string;
  /** Case-insensitive substring filter over name, category, cuisine, address. */
  text?: string;
  /** Reference point `[lon, lat]` for O(1) cell lookup or radius search. */
  near?: readonly [number, number];
  /** Search radius in meters around `near` (default 500 when `near` is given without `osmId`). */
  radiusMeters?: number;
  /** Explicit WGS84 bounding box `[west, south, east, north]`. */
  bounds?: readonly [number, number, number, number];
  /** Maximum results to return. */
  limit?: number;
  /** Optional per-session cache of decoded z12 cells. */
  cellCache?: Map<string, PoiRecord[]>;
}

export interface PoiLookupHit {
  record: PoiRecord;
  cellKey: string;
  distanceMeters?: number;
}

function matchesPoiFilter(record: PoiRecord, query: PoiLookupQuery): boolean {
  if (query.osmId !== undefined && record.osmId !== query.osmId) return false;
  if (query.wikidata !== undefined && record.wikidata !== query.wikidata) return false;
  if (query.category !== undefined && record.category !== query.category) return false;
  if (query.bounds) {
    const [w, s, e, n] = query.bounds;
    if (record.lon < w || record.lon > e || record.lat < s || record.lat > n) {
      return false;
    }
  }
  if (query.text) {
    const needle = query.text.toLowerCase();
    const hay = [
      record.name,
      record.category,
      record.cuisine,
      record.address,
      record.extra?.alt_name,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

/**
 * Fast offline POI lookup over `poi/12/<x>/<y>` blocks.
 * When `near` or `bounds` is supplied, reads only the intersecting `z12` cells.
 */
export async function lookupPoi(
  reader: AtlasReader,
  query: PoiLookupQuery,
): Promise<PoiLookupHit[]> {
  const hits: PoiLookupHit[] = [];
  const limit = query.limit ?? Infinity;

  const inspectCell = async (key: string): Promise<boolean> => {
    let records = query.cellCache?.get(key);
    if (!records) {
      if (!reader.blockDescriptor(key)) return false;
      records = decodePoi1(await reader.block(key));
      query.cellCache?.set(key, records);
    }
    for (const record of records) {
      if (!matchesPoiFilter(record, query)) continue;
      let distanceMeters: number | undefined;
      if (query.near) {
        distanceMeters = haversineMeters(
          query.near[0],
          query.near[1],
          record.lon,
          record.lat,
        );
        if (
          query.osmId === undefined &&
          query.radiusMeters !== undefined &&
          distanceMeters > query.radiusMeters
        ) {
          continue;
        }
      }
      hits.push({
        record,
        cellKey: key,
        ...(distanceMeters !== undefined ? { distanceMeters } : {}),
      });
      if (query.osmId !== undefined && hits.length >= 1) return true;
    }
    return false;
  };

  if (query.bounds || query.near) {
    const searchBounds =
      query.bounds ??
      boundsAroundPoint(
        query.near![0],
        query.near![1],
        query.radiusMeters ?? (query.osmId !== undefined ? 50 : 500),
      );
    const { xMin, xMax, yMin, yMax } = cellRangeForBounds(
      searchBounds,
      POI_CELL_ZOOM,
    );
    let done = false;
    for (let x = xMin; x <= xMax && !done; x++) {
      for (let y = yMin; y <= yMax && !done; y++) {
        done = await inspectCell(poiCellKey(x, y));
      }
    }
    // If osmId was sought near a point with small radius and not found, fall back to full scan
    if (query.osmId !== undefined && hits.length === 0) {
      for await (const block of reader.iterateBlocks(`poi/${POI_CELL_ZOOM}/`)) {
        if (await inspectCell(block.key)) break;
      }
    }
  } else {
    for await (const block of reader.iterateBlocks(`poi/${POI_CELL_ZOOM}/`)) {
      if (await inspectCell(block.key)) break;
    }
  }

  if (query.near) {
    hits.sort(
      (a, b) =>
        (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) ||
        a.record.osmId.localeCompare(b.record.osmId),
    );
  }
  return hits.length > limit ? hits.slice(0, limit) : hits;
}

/** Convenience lookup returning a single `PoiRecord` by exact `osmId` (or `null`). */
export async function lookupPoiById(
  reader: AtlasReader,
  osmId: string,
  near?: readonly [number, number],
  cellCache?: Map<string, PoiRecord[]>,
): Promise<PoiRecord | null> {
  const hits = await lookupPoi(reader, { osmId, near, cellCache, limit: 1 });
  return hits[0]?.record ?? null;
}

export interface KnowledgeLookupOptions {
  /** Optional `[lon, lat]` hint for O(1) `knowledge/10/<x>/<y>` cell lookup. */
  near?: readonly [number, number];
  /** Preferred language codes in priority order (default `["en", "de"]`). */
  preferredLangs?: readonly string[];
  /** Optional per-session cache of decoded z10 knowledge cells. */
  cellCache?: Map<string, KnowledgeEntry[]>;
}

export interface KnowledgeLookupResult {
  entry: KnowledgeEntry;
  best?: KnowledgeLocalizedText;
  cellKey: string;
}

export function pickBestLanguage(
  entry: KnowledgeEntry,
  preferredLangs: readonly string[] = ["en", "de"],
): KnowledgeLocalizedText | undefined {
  for (const lang of preferredLangs) {
    const found = entry.languages.find((l) => l.lang === lang);
    if (found) return found;
  }
  return entry.languages[0];
}

/**
 * Fast offline Wikidata knowledge lookup by Q-ID (e.g. `"Q694757"`).
 * Uses `options.near` for O(1) `knowledge/10/<x>/<y>` lookup, falling back to scanning
 * `knowledge/10/` pages when `near` is omitted or the Q-ID lives in a neighbor cell.
 */
export async function lookupKnowledge(
  reader: AtlasReader,
  qid: string,
  options: KnowledgeLookupOptions = {},
): Promise<KnowledgeLookupResult | null> {
  if (!qid) return null;
  const preferredLangs = options.preferredLangs ?? ["en", "de"];

  const searchCell = async (key: string): Promise<KnowledgeLookupResult | null> => {
    let entries = options.cellCache?.get(key);
    if (!entries) {
      if (!reader.blockDescriptor(key)) return null;
      entries = decodeKno1(await reader.block(key));
      options.cellCache?.set(key, entries);
    }
    // Binary search since KNO1 entries are strictly UTF-8 sorted by qid
    let lo = 0;
    let hi = entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cur = entries[mid]!;
      if (cur.qid === qid) {
        return {
          entry: cur,
          best: pickBestLanguage(cur, preferredLangs),
          cellKey: key,
        };
      }
      if (compareUtf8(cur.qid, qid) < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  };

  if (options.near) {
    const { x, y } = lonLatToCell(
      options.near[0],
      options.near[1],
      KNOWLEDGE_CELL_ZOOM,
    );
    const direct = await searchCell(knowledgeCellKey(x, y));
    if (direct) return direct;
  }

  for await (const block of reader.iterateBlocks(
    `knowledge/${KNOWLEDGE_CELL_ZOOM}/`,
  )) {
    const found = await searchCell(block.key);
    if (found) return found;
  }
  return null;
}

/** One-call offline detail sheet lookup: fetches POI metadata + linked Wikidata abstract. */
export async function lookupPoiWithKnowledge(
  reader: AtlasReader,
  osmId: string,
  options: {
    near?: readonly [number, number];
    preferredLangs?: readonly string[];
    poiCache?: Map<string, PoiRecord[]>;
    knowledgeCache?: Map<string, KnowledgeEntry[]>;
  } = {},
): Promise<{
  poi: PoiRecord;
  knowledge: KnowledgeLookupResult | null;
} | null> {
  const poi = await lookupPoiById(reader, osmId, options.near, options.poiCache);
  if (!poi) return null;
  const knowledge = poi.wikidata
    ? await lookupKnowledge(reader, poi.wikidata, {
        near: [poi.lon, poi.lat],
        preferredLangs: options.preferredLangs,
        cellCache: options.knowledgeCache,
      })
    : null;
  return { poi, knowledge };
}
