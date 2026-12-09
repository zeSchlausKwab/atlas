import {
  getCachedSearchBlock,
  readSearchCell,
  setCachedSearchBlock,
} from "./cell-pages";
import { project } from "../../format/src/index";
import {
  decodePostingPage,
  fuzzyQueryGrams,
  ordinalKey,
  termBucket,
  termKey,
  queryGrams,
  RECORDS_PER_PAGE,
  POSTINGS_PER_PAGE,
  STREET_ZOOM,
  MAX_SEARCH_PAGE,
  MAX_CANDIDATES,
  type SearchCatalog,
  type Term,
} from "./paging";
import { AtlasReader } from "../../format/src/reader";
import {
  boundaryLocation,
  boundaryRecords,
  containingBoundaries,
  hasBoundaries,
} from "../../boundaries/src/index";
import {
  type Location,
  type Street,
  type Position,
  type LocationBlock,
  type StreetBlock,
  type ParsedHouseNumber,
  houseNumberMatchesToken,
  meters,
  normalize,
  parseHouseNumber,
  streetIdentity,
  validPosition,
  nearestOnLine,
  REVERSE_LIMIT_METERS,
} from "./model";
export * from "./model";

export interface SearchResult {
  matches: Location[];
  total: number;
  nextCursor?: string | null;
  fuzzy?: boolean;
  broad?: boolean;
  snapshot: string;
  cached: boolean;
  scope: string;
}

export interface ReverseLocationMatch extends Location {
  distanceMeters: number;
}

export interface ReverseBoundaryMatch {
  id: string;
  name: string;
  adminLevel?: string;
  tags: Record<string, string>;
}

export interface ReverseOptions {
  limitMeters?: number;
  signal?: AbortSignal;
}

export interface ReverseResult {
  match: (Street & { nearest: Position; distanceMeters: number }) | null;
  address?: ReverseLocationMatch | null;
  poi?: ReverseLocationMatch | null;
  building?: ReverseLocationMatch | null;
  adminBoundaries?: ReverseBoundaryMatch[];
  requested: Position;
  limitMeters: number;
  snapshot: string;
  cached: boolean;
  scope: string;
}

export interface SearchFilter {
  tag?: { key: string; value: string };
  kinds?: Location["kind"][];
  bounds?: [number, number, number, number];
  /** Proximity bias point [lon, lat]. */
  proximity?: Position;
  /** Current map viewport [west, south, east, north] for in-view ranking boost. */
  viewport?: [number, number, number, number];
  /** Prefix autocomplete mode (prioritizes prefix matches). */
  autocomplete?: boolean;
  /** Opaque pagination cursor from SearchResult.nextCursor. */
  cursor?: string;
  /** Enable fuzzy/typo tolerance fallback when exact matching yields few/no results (default: true). */
  fuzzy?: boolean;
  /** AbortSignal for request cancellation. */
  signal?: AbortSignal;
}

export interface NormalizedLocation {
  record: Location;
  names: string[];
  context: string;
  parsedAddress?: ParsedHouseNumber;
}

export interface IndexedStreet {
  street: Street;
  bounds: [number, number, number, number];
}

const SCOPE = "Retained OSM data in this source extract";
const decoder = new TextDecoder();
const IO_CONCURRENCY = 8;
/** Cap on distinct record pages loaded during exact paged search before falling back to broad-place resolution. */
const MAX_EXACT_RECORD_PAGES = 800;

const decodedLocationCache = new WeakMap<Uint8Array, Location[]>();
const normalizedLocationCache = new WeakMap<Uint8Array, NormalizedLocation[]>();
const parsedStreetCache = new WeakMap<Uint8Array, IndexedStreet[]>();
const parsedTermCache = new WeakMap<Uint8Array, Map<string, Term>>();
const parsedPostingCache = new WeakMap<Uint8Array, Uint32Array>();

function aliasesValid(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every((s) => typeof s === "string" && s.length <= 1000)
  );
}
function baseValid(r: unknown): r is Location | Street {
  if (!r || typeof r !== "object") return false;
  const v = r as Location;
  return (
    typeof v.id === "string" &&
    /^(node|way|relation)\/\d+$/.test(v.id) &&
    typeof v.category === "string" &&
    aliasesValid(v.aliases)
  );
}
export function decodeLocations(bytes: Uint8Array): Location[] {
  const cached = decodedLocationCache.get(bytes);
  if (cached) return cached;
  const preParsed = getCachedSearchBlock(bytes);
  const data = (
    preParsed?.schema === "locations-v1"
      ? preParsed
      : JSON.parse(decoder.decode(bytes))
  ) as LocationBlock;
  if (
    data?.schema !== "locations-v1" ||
    !Array.isArray(data.records) ||
    data.records.length > 1000000 ||
    !data.records.every(
      (r) =>
        baseValid(r) &&
        typeof r.name === "string" &&
        r.name.length > 0 &&
        r.name.length <= 1000 &&
        ["place", "street", "poi", "peak", "address"].includes(r.kind) &&
        (r.tags === undefined ||
          (r.tags !== null &&
            typeof r.tags === "object" &&
            !Array.isArray(r.tags) &&
            Object.entries(r.tags).every(
              ([k, v]) =>
                k.length <= 256 && typeof v === "string" && v.length <= 10000,
            ))) &&
        (r.address === undefined ||
          (r.address !== null &&
            typeof r.address === "object" &&
            r.address.source === "osm-explicit" &&
            typeof r.address.houseNumber === "string" &&
            r.address.houseNumber.length > 0 &&
            r.address.houseNumber.length <= 1000 &&
            ["street", "place", "city", "postcode", "country"].every((key) => {
              const value = r.address![key as keyof typeof r.address];
              return (
                value === undefined ||
                (typeof value === "string" && value.length <= 1000)
              );
            }))) &&
        validPosition(r.coordinates) &&
        (r.context === undefined || typeof r.context === "string"),
    )
  )
    throw new Error("Invalid location search block");
  if (new Set(data.records.map((r) => r.id)).size !== data.records.length)
    throw new Error("Duplicate search identity");
  setCachedSearchBlock(bytes, data);
  decodedLocationCache.set(bytes, data.records);
  return data.records;
}

/** Name normalization is only needed for text search, not spatial workspace scans. Cached per decoded block. */
export function locations(bytes: Uint8Array): NormalizedLocation[] {
  const cached = normalizedLocationCache.get(bytes);
  if (cached) return cached;
  const result = decodeLocations(bytes).map((record) => ({
    record,
    names: [record.name, ...record.aliases].map(normalize),
    context: normalize(record.context ?? ""),
    ...(record.address
      ? { parsedAddress: parseHouseNumber(record.address.houseNumber) }
      : {}),
  }));
  normalizedLocationCache.set(bytes, result);
  return result;
}

export function streets(bytes: Uint8Array): IndexedStreet[] {
  const cached = parsedStreetCache.get(bytes);
  if (cached) return cached;
  const preParsed = getCachedSearchBlock(bytes);
  const data = (
    preParsed?.schema === "streets-v1"
      ? preParsed
      : JSON.parse(decoder.decode(bytes))
  ) as StreetBlock;
  let points = 0;
  if (
    data?.schema !== "streets-v1" ||
    !Array.isArray(data.streets) ||
    data.streets.length > 1000000 ||
    !data.streets.every(
      (r) =>
        baseValid(r) &&
        (r.name === null || typeof r.name === "string") &&
        Array.isArray(r.coordinates) &&
        r.coordinates.length >= 2 &&
        (points += r.coordinates.length) <= 10000000 &&
        r.coordinates.every(validPosition),
    )
  )
    throw new Error("Invalid reverse street block");
  setCachedSearchBlock(bytes, data);
  const indexed = data.streets.map((street) => {
    const bounds: [number, number, number, number] = [
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
    ];
    for (const [x, y] of street.coordinates) {
      bounds[0] = Math.min(bounds[0], x);
      bounds[1] = Math.min(bounds[1], y);
      bounds[2] = Math.max(bounds[2], x);
      bounds[3] = Math.max(bounds[3], y);
    }
    return { street, bounds };
  });
  parsedStreetCache.set(bytes, indexed);
  return indexed;
}

function encodeCursor(offset: number): string {
  return `v3:${offset}`;
}

function decodeCursor(cursor: string): number {
  const match = /^v3:(\d+)$/.exec(cursor);
  if (!match) throw new Error("Invalid search cursor");
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Invalid search cursor");
  return offset;
}

const PLACE_PROMINENCE: Record<string, number> = {
  country: 0.95,
  state: 0.88,
  region: 0.85,
  city: 0.82,
  town: 0.65,
  borough: 0.56,
  suburb: 0.54,
  district: 0.52,
  village: 0.48,
  quarter: 0.44,
  neighbourhood: 0.42,
  hamlet: 0.35,
};

function parseNumericTag(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[,\s_]/g, "");
  const m = /^\d+(?:\.\d+)?/.exec(cleaned);
  return m ? Number(m[0]) : 0;
}

/** Prominence score in [0, 1] derived from explicit population, place hierarchy, kind, and elevation/wikidata tags. */
function prominenceScore(record: Location): number {
  let base =
    record.kind === "place"
      ? (PLACE_PROMINENCE[record.category] ?? 0.45)
      : record.kind === "peak"
        ? 0.38
        : record.kind === "street"
          ? 0.3
          : record.kind === "poi"
            ? 0.26
            : 0.2;
  const pop = parseNumericTag(record.tags?.population);
  if (pop > 0) {
    const popScore = Math.min(0.98, Math.log10(pop + 1) / 7.5);
    base = Math.max(base, popScore) + Math.min(base, popScore) * 0.05;
  }
  if (record.kind === "peak") {
    const ele = parseNumericTag(record.tags?.ele);
    if (ele > 0) base = Math.min(0.8, base + Math.min(0.3, ele / 15000));
  }
  if (record.tags?.wikidata || record.tags?.wikipedia) {
    base = Math.min(0.99, base + 0.08);
  }
  return Math.min(1, base);
}

/** Bounded Damerau-Levenshtein edit distance (returns maxDist + 1 if distance exceeds maxDist). */
function damerauLevenshtein(a: string, b: string, maxDist: number): number {
  const m = a.length,
    n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (m === 0) return n <= maxDist ? n : maxDist + 1;
  if (n === 0) return m <= maxDist ? m : maxDist + 1;
  const cols = n + 1;
  const d = new Uint8Array((m + 1) * cols);
  for (let i = 0; i <= m; i++) d[i * cols] = i;
  for (let j = 0; j <= n; j++) d[j] = j;
  for (let i = 1; i <= m; i++) {
    let rowMin = maxDist + 1;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
      let val = d[(i - 1) * cols + j]! + 1;
      const ins = d[i * cols + (j - 1)]! + 1;
      const sub = d[(i - 1) * cols + (j - 1)]! + cost;
      if (ins < val) val = ins;
      if (sub < val) val = sub;
      if (
        i > 1 &&
        j > 1 &&
        ai === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        const trans = d[(i - 2) * cols + (j - 2)]! + cost;
        if (trans < val) val = trans;
      }
      d[i * cols + j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  const result = d[m * cols + n]!;
  return result <= maxDist ? result : maxDist + 1;
}

function allowedEditDistance(len: number): number {
  if (len <= 2) return 0;
  if (len <= 4) return 1;
  if (len <= 8) return 2;
  return 3;
}

function fastCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchesLocationFilter(record: Location, filter?: SearchFilter): boolean {
  if (!filter) return true;
  if (filter.tag && record.tags?.[filter.tag.key] !== filter.tag.value)
    return false;
  if (filter.kinds?.length && !filter.kinds.includes(record.kind)) return false;
  if (filter.bounds) {
    const [w, s, e, n] = filter.bounds;
    const [lon, lat] = record.coordinates;
    if (lon < w || lon > e || lat < s || lat > n) return false;
  }
  return true;
}

function rankSort(
  entries: Array<{
    record: Location;
    score: number;
    normName: string;
    boost: number;
  }>,
) {
  return entries.sort(
    (a, b) =>
      a.score - b.score ||
      b.boost - a.boost ||
      fastCompare(a.normName, b.normName) ||
      fastCompare(a.record.name, b.record.name) ||
      fastCompare(a.record.id, b.record.id),
  );
}

function computeRankBoost(
  record: Location,
  filter?: SearchFilter,
): number {
  let boost = prominenceScore(record) * 0.4;
  let prox = filter?.proximity;
  if (filter?.viewport) {
    const [w, s, e, n] = filter.viewport;
    const [lon, lat] = record.coordinates;
    if (lon >= w && lon <= e && lat >= s && lat <= n) boost += 0.45;
    if (!prox) prox = [(w + e) / 2, (s + n) / 2];
  }
  if (prox) {
    const d = meters(prox, record.coordinates);
    boost += (0.35 / (1 + d / 25000));
  }
  return boost;
}

const NUMBER_TOKEN = /^\d+[\p{L}]?$/u;

export function rankLocations(
  entries: NormalizedLocation[],
  q: string,
  filter?: SearchFilter,
) {
  const tokens = q.split(" ").filter(Boolean);
  const autocomplete = filter?.autocomplete === true;
  const ranked: Array<{
    record: Location;
    score: number;
    normName: string;
    boost: number;
  }> = [];

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]!;
    const { record, names, context } = entry;
    if (!matchesLocationFilter(record, filter)) continue;
    const parsedAddr =
      entry.parsedAddress ??
      (record.address ? parseHouseNumber(record.address.houseNumber) : undefined);

    // Address numbers must match as exact tokens or parsed house-number range/sub-unit ("12" != "123").
    const allWords = `${names.join(" ")} ${context}`.split(" ");
    if (record.address) {
      let numberMismatch = false;
      for (const t of tokens) {
        if (NUMBER_TOKEN.test(t)) {
          if (
            !allWords.includes(t) &&
            !(parsedAddr && houseNumberMatchesToken(parsedAddr, t))
          ) {
            numberMismatch = true;
            break;
          }
        }
      }
      if (numberMismatch) continue;
    }

    const tokenMatchesWordPrefix = (words: string[], t: string) =>
      words.some((w) => w.startsWith(t)) ||
      (!!parsedAddr &&
        NUMBER_TOKEN.test(t) &&
        houseNumberMatchesToken(parsedAddr, t));

    const tokenInText = (text: string, t: string) =>
      text.includes(t) ||
      (!!parsedAddr &&
        NUMBER_TOKEN.test(t) &&
        houseNumberMatchesToken(parsedAddr, t));

    let score = Infinity;
    for (let ni = 0; ni < names.length; ni++) {
      const name = names[ni]!;
      const words = name.split(" ");
      const aliasPenalty = autocomplete && ni > 0 ? 0.1 : 0;
      if (name === q) {
        score = Math.min(score, 0 + aliasPenalty);
      } else if (name.startsWith(q)) {
        score = Math.min(score, 1 + aliasPenalty);
      } else if (tokens.every((t) => tokenMatchesWordPrefix(words, t))) {
        score = Math.min(score, 2 + aliasPenalty);
      } else if (tokens.every((t) => tokenInText(name, t))) {
        score = Math.min(score, 3 + aliasPenalty);
      } else if (
        tokens.some((t) => tokenInText(name, t)) &&
        tokens.every((t) => tokenInText(`${name} ${context}`, t))
      ) {
        score = Math.min(score, 4 + aliasPenalty);
      }
    }
    if (Number.isFinite(score)) {
      ranked.push({
        record,
        score,
        normName: names[0] ?? "",
        boost: computeRankBoost(record, filter),
      });
    }
  }
  return rankSort(ranked);
}

function rankLocationsFuzzy(
  entries: NormalizedLocation[],
  q: string,
  excludeIds: Set<string>,
  filter?: SearchFilter,
) {
  const tokens = q.split(" ").filter(Boolean);
  if (!tokens.length) return [];
  const ranked: Array<{
    record: Location;
    score: number;
    normName: string;
    boost: number;
  }> = [];

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]!;
    const { record, names, context } = entry;
    if (excludeIds.has(record.id) || !matchesLocationFilter(record, filter))
      continue;
    const parsedAddr =
      entry.parsedAddress ??
      (record.address ? parseHouseNumber(record.address.houseNumber) : undefined);

    // Numeric tokens (e.g. house numbers) must always match strictly even in fuzzy mode ("13" != "123").
    const allCandWords = `${names.join(" ")} ${context}`.split(" ");
    let numericMismatch = false;
    for (const token of tokens) {
      if (NUMBER_TOKEN.test(token)) {
        const ok =
          allCandWords.includes(token) ||
          (!!parsedAddr && houseNumberMatchesToken(parsedAddr, token));
        if (!ok) {
          numericMismatch = true;
          break;
        }
      }
    }
    if (numericMismatch) continue;

    let bestRatio = Infinity;
    for (const name of names) {
      // Direct whole-name edit distance for single-token / short multi-word typos
      const fullMax = allowedEditDistance(q.length);
      if (fullMax > 0) {
        const fullDist = damerauLevenshtein(q, name, fullMax);
        if (fullDist <= fullMax) {
          const ratio = fullDist / Math.max(q.length, name.length, 1);
          if (ratio < bestRatio) bestRatio = ratio;
        }
      }
      // Per-token fuzzy match against words of name + context
      const candWords = `${name} ${context}`.split(" ").filter(Boolean);
      const nameWords = name.split(" ").filter(Boolean);
      let totalDist = 0;
      let totalLen = 0;
      let allMatched = true;
      let anyInName = false;

      for (const token of tokens) {
        if (NUMBER_TOKEN.test(token)) {
          // Numbers must still match strictly (no fuzzy matching "12" to "13").
          const ok =
            candWords.includes(token) ||
            (!!parsedAddr && houseNumberMatchesToken(parsedAddr, token));
          if (!ok) {
            allMatched = false;
            break;
          }
          if (
            nameWords.includes(token) ||
            (!!parsedAddr && houseNumberMatchesToken(parsedAddr, token))
          )
            anyInName = true;
          totalLen += token.length;
          continue;
        }
        const maxD = allowedEditDistance(token.length);
        let tokenBest = maxD + 1;
        let matchedInName = false;
        for (let wi = 0; wi < candWords.length; wi++) {
          const w = candWords[wi]!;
          let d: number;
          if (w.startsWith(token)) d = 0;
          else if (maxD === 0) d = w === token ? 0 : 1;
          else {
            d = damerauLevenshtein(token, w, maxD);
            // Also allow prefix-typo match for autocomplete / longer words
            if (d > maxD && w.length > token.length + 1) {
              const pd = damerauLevenshtein(
                token,
                w.slice(0, token.length + 1),
                maxD,
              );
              if (pd < d) d = pd;
            }
          }
          if (d < tokenBest) {
            tokenBest = d;
            matchedInName = wi < nameWords.length;
            if (d === 0 && matchedInName) break;
          }
        }
        if (tokenBest > maxD) {
          allMatched = false;
          break;
        }
        if (matchedInName) anyInName = true;
        totalDist += tokenBest;
        totalLen += token.length;
      }
      if (allMatched && anyInName) {
        const ratio = totalDist / Math.max(totalLen, 1);
        if (ratio < bestRatio) bestRatio = ratio;
      }
    }
    if (Number.isFinite(bestRatio)) {
      ranked.push({
        record,
        // Score in [5, 6] so fuzzy results always rank strictly after exact/substring matches (0..4).
        score: 5 + Math.min(0.99, bestRatio),
        normName: names[0] ?? "",
        boost: computeRankBoost(record, filter),
      });
    }
  }
  return rankSort(ranked);
}

/** Lower-bound binary search on a sorted array/TypedArray starting at `lo`. */
function lowerBound(
  arr: ArrayLike<number>,
  target: number,
  lo = 0,
): number {
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      if (signal?.aborted) {
        if (!failed) {
          failed = true;
          firstError = signal.reason ?? new Error("Aborted");
        }
        return;
      }
      const idx = next++;
      if (idx >= items.length) return;
      try {
        results[idx] = await fn(items[idx]!);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
  return results;
}

export class AtlasGeocoder {
  private catalog?: SearchCatalog;
  private pagedStreets = false;
  private names?: NormalizedLocation[];
  private roads?: IndexedStreet[];
  private placeAnchors?: Array<{ name: string; norm: string; coordinates: Position }>;
  private pendingNames?: Promise<void>;
  private pendingRoads?: Promise<void>;
  constructor(readonly reader: AtlasReader) {}

  private async load(
    key: "search/locations" | "search/streets",
    capability: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (!this.reader.index.manifest.capabilities.includes(capability))
      throw new Error(
        "This package has no geocoding data. Rebuild it with the current generator.",
      );
    try {
      return await this.reader.block(key);
    } catch (error) {
      // Check persistent BlockStore via reader.block() instead of failing early on in-memory cache miss.
      if (
        this.reader.offline &&
        error instanceof Error &&
        error.message.startsWith("Not cached:")
      )
        throw new Error(
          `${key === "search/locations" ? "Location index" : "Street geometry"} is not cached. Turn off Cache only and try again.`,
        );
      throw error;
    }
  }

  private async ensureLocations(signal?: AbortSignal) {
    if (this.names || this.catalog) return;
    this.pendingNames ??= this.load("search/locations", "location-search", signal)
      .then((bytes) => {
        const root = JSON.parse(decoder.decode(bytes));
        if (root.schema === "locations-paged-v1") {
          if (
            !Number.isSafeInteger(root.records) ||
            root.records < 0 ||
            root.records > 2 ** 32 ||
            root.pages !== Math.ceil(root.records / RECORDS_PER_PAGE)
          )
            throw new Error("Invalid paged search catalog");
          this.catalog = root;
        } else this.names = locations(bytes);
      })
      .finally(() => {
        this.pendingNames = undefined;
      });
    await this.pendingNames;
  }

  /** Prefix autocomplete convenience wrapper. */
  autocomplete(
    prefix: string,
    limit = 8,
    filter?: Omit<SearchFilter, "autocomplete">,
  ): Promise<SearchResult> {
    return this.search(prefix, limit, { ...filter, autocomplete: true });
  }

  async search(
    query: string,
    limit = 8,
    filter?: SearchFilter,
  ): Promise<SearchResult> {
    filter?.signal?.throwIfAborted();
    const q = normalize(query),
      snapshot = this.reader.index.manifest.snapshot,
      cached = !!this.names || this.reader.cache.has("search/locations");
    if (!Number.isInteger(limit) || limit < 1 || limit > 30)
      throw new Error("Search limit must be 1–30");
    if (q.length < 2 || q.length > 120)
      throw new Error("Enter between 2 and 120 searchable characters.");
    const offset = filter?.cursor ? decodeCursor(filter.cursor) : 0;
    await this.ensureLocations(filter?.signal);
    filter?.signal?.throwIfAborted();
    if (this.catalog) return this.searchPaged(q, limit, offset, filter);
    const exact = rankLocations(this.names!, q, filter);
    let combined = exact;
    let usedFuzzy = false;
    if (
      filter?.fuzzy !== false &&
      q.length >= 3 &&
      (exact.length === 0 ||
        (filter?.fuzzy === true && exact.length < offset + limit))
    ) {
      const seen = new Set(exact.map((r) => r.record.id));
      const fuzzy = rankLocationsFuzzy(this.names!, q, seen, filter);
      if (fuzzy.length) {
        combined = [...exact, ...fuzzy];
        usedFuzzy = true;
      }
    }
    const page = combined.slice(offset, offset + limit).map((r) => r.record);
    return {
      matches: page,
      total: combined.length,
      nextCursor:
        offset + limit < combined.length ? encodeCursor(offset + limit) : null,
      ...(usedFuzzy ? { fuzzy: true } : {}),
      snapshot,
      cached,
      scope: SCOPE,
    };
  }

  private async loadPlaceAnchors(
    signal?: AbortSignal,
  ): Promise<Array<{ name: string; norm: string; coordinates: Position }>> {
    if (this.placeAnchors) return this.placeAnchors;
    const out: Array<{ name: string; norm: string; coordinates: Position }> = [];
    const seen = new Set<string>();
    const push = (name: unknown, coordinates: unknown) => {
      if (
        typeof name !== "string" ||
        !name.trim() ||
        !Array.isArray(coordinates) ||
        coordinates.length !== 2 ||
        !validPosition(coordinates as Position)
      )
        return;
      const norm = normalize(name);
      if (!norm) return;
      const key = `${norm}:${(coordinates[0] as number).toFixed(4)},${(coordinates[1] as number).toFixed(4)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name, norm, coordinates: coordinates as Position });
    };
    for (const p of this.reader.index.manifest.places ?? []) {
      push(p.name, p.coordinates);
    }
    const labelsAllowed =
      !this.reader.options.purposes ||
      this.reader.options.purposes.includes("labels");
    if (
      labelsAllowed &&
      this.reader.index.blocks.some((b) => b.key === "labels/places")
    ) {
      try {
        signal?.throwIfAborted();
        const bytes = await this.reader.block("labels/places");
        const parsed = JSON.parse(decoder.decode(bytes));
        const list =
          parsed?.schema === "places-paged-v1" && Array.isArray(parsed.overview)
            ? parsed.overview
            : parsed?.schema === "places-v1" && Array.isArray(parsed.places)
              ? parsed.places
              : [];
        for (const p of list) push(p?.name, p?.coordinates);
      } catch (error) {
        if (
          this.reader.offline &&
          error instanceof Error &&
          error.message.startsWith("Not cached:")
        ) {
          // Offline without cached place labels: keep manifest places only.
        } else if (
          !(error instanceof Error && error.name === "AbortError")
        ) {
          // Malformed or restricted optional place labels never break search.
        } else {
          throw error;
        }
      }
    }
    this.placeAnchors = out;
    return out;
  }

  private async searchBroadFallback(
    q: string,
    limit: number,
    offset: number,
    filter: SearchFilter | undefined,
    beforeRequests: number,
  ): Promise<SearchResult | null> {
    const signal = filter?.signal;
    signal?.throwIfAborted();
    const byId = new Map<string, NormalizedLocation>();
    const addEntry = (entry: NormalizedLocation) => {
      if (!byId.has(entry.record.id)) byId.set(entry.record.id, entry);
    };

    // 1. Retained administrative boundaries (when available and features purpose enabled).
    const boundaryMatches: NormalizedLocation[] = [];
    if (
      hasBoundaries(this.reader) &&
      (!this.reader.options.purposes ||
        this.reader.options.purposes.includes("features"))
    ) {
      try {
        for await (const row of boundaryRecords(
          this.reader,
          filter?.bounds,
          signal,
        )) {
          const record = boundaryLocation(row);
          const entry: NormalizedLocation = {
            record,
            names: [record.name, ...record.aliases].map(normalize),
            context: normalize(record.context ?? ""),
          };
          boundaryMatches.push(entry);
          addEntry(entry);
        }
      } catch (error) {
        if (
          this.reader.offline &&
          error instanceof Error &&
          error.message.startsWith("Not cached:")
        ) {
          // Continue to place-cell probe if offline without cached boundaries.
        } else {
          throw error;
        }
      }
    }

    // 2. Probe spatial search/locations-data cells for matching settlement anchors
    //    (e.g. place=city|town|village nodes carrying population/wikidata/wikipedia tags).
    const anchors = await this.loadPlaceAnchors(signal);
    const matchesAnchor = (norm: string) =>
      norm === q || norm.startsWith(q) || norm.includes(q);
    const n = 2 ** STREET_ZOOM;
    const cellProbes = new Map<
      string,
      { cx: number; cy: number; queryBox?: [number, number, number, number] }
    >();
    const addProbe = (
      coords: Position,
      tightBox: boolean,
    ) => {
      if (cellProbes.size >= 8) return;
      if (
        filter?.bounds &&
        (coords[0] < filter.bounds[0] ||
          coords[0] > filter.bounds[2] ||
          coords[1] < filter.bounds[1] ||
          coords[1] > filter.bounds[3])
      )
        return;
      const [px, py] = project(coords[0], coords[1]);
      const cx = Math.max(0, Math.min(n - 1, Math.floor(px * n)));
      const cy = Math.max(0, Math.min(n - 1, Math.floor(py * n)));
      const key = `${cx}/${cy}`;
      const existing = cellProbes.get(key);
      if (!existing) {
        cellProbes.set(key, {
          cx,
          cy,
          ...(tightBox
            ? {
                queryBox: [
                  Math.max(-180, coords[0] - 0.004),
                  Math.max(-85, coords[1] - 0.004),
                  Math.min(180, coords[0] + 0.004),
                  Math.min(85, coords[1] + 0.004),
                ] as [number, number, number, number],
              }
            : {}),
        });
      } else if (!tightBox) {
        existing.queryBox = undefined;
      }
    };

    const matchingAnchors = anchors
      .filter((a) => matchesAnchor(a.norm))
      .sort((a, b) => Number(b.norm === q) - Number(a.norm === q));
    for (const a of matchingAnchors) addProbe(a.coordinates, true);

    if (boundaryMatches.length && cellProbes.size < 8) {
      const topBoundaries = rankLocations(boundaryMatches, q, filter).slice(0, 4);
      for (const b of topBoundaries) {
        if (!b.record.tags?.population) {
          addProbe(b.record.coordinates, false);
        }
      }
    }

    if (cellProbes.size > 0) {
      await mapConcurrent(
        [...cellProbes.values()],
        IO_CONCURRENCY,
        async ({ cx, cy, queryBox }) => {
          signal?.throwIfAborted();
          try {
            const cells = await this.reader.spatial(
              "search/locations-data",
              STREET_ZOOM,
              cx,
              cx,
              cy,
              cy,
            );
            for (const cell of cells) {
              for await (const bytes of readSearchCell(
                this.reader,
                cell.key,
                "locations",
                queryBox,
                signal,
              )) {
                for (const entry of locations(bytes)) {
                  if (entry.record.kind === "place") addEntry(entry);
                }
              }
            }
          } catch (error) {
            if (
              this.reader.offline &&
              error instanceof Error &&
              error.message.startsWith("Not cached:")
            ) {
              return;
            }
            if (error instanceof Error && error.name === "AbortError") throw error;
            // Ignore missing/unindexed spatial cells during fallback.
          }
        },
        signal,
      );
    }

    const ranked = rankLocations([...byId.values()], q, filter);
    if (!ranked.length) return null;
    const page = ranked.slice(offset, offset + limit).map((r) => r.record);
    return {
      matches: page,
      total: ranked.length,
      nextCursor:
        offset + limit < ranked.length ? encodeCursor(offset + limit) : null,
      broad: true,
      snapshot: this.reader.index.manifest.snapshot,
      cached: beforeRequests === this.reader.requests,
      scope: SCOPE,
    };
  }

  private async searchPaged(
    q: string,
    limit: number,
    offset: number,
    filter?: SearchFilter,
  ): Promise<SearchResult> {
    const signal = filter?.signal;
    signal?.throwIfAborted();
    const before = this.reader.requests;
    const recordCount = this.catalog!.records;
    let readBytes = 0;

    const readBounded = async (key: string): Promise<Uint8Array> => {
      signal?.throwIfAborted();
      const bytes = await this.reader.block(key);
      signal?.throwIfAborted();
      readBytes += bytes.length;
      if (bytes.length > MAX_SEARCH_PAGE || readBytes > 64 * 1024 * 1024)
        throw new Error(
          "Search read budget reached. Add a more specific name or place.",
        );
      return bytes;
    };

    const loadTermBucket = async (
      bucket: number,
    ): Promise<Map<string, Term> | null> => {
      const x = bucket >> 8,
        y = bucket & 255;
      const blocks = await this.reader.spatial("search/terms", 8, x, x, y, y);
      signal?.throwIfAborted();
      if (!blocks.length) return null;
      const bytes = await readBounded(termKey(bucket));
      const cached = parsedTermCache.get(bytes);
      if (cached) return cached;
      const data = JSON.parse(decoder.decode(bytes));
      if (
        data.schema !== "terms-v3" ||
        !Array.isArray(data.terms) ||
        data.terms.length > 10000
      )
        throw new Error("Invalid search term catalog");
      const map = new Map<string, Term>();
      for (const t of data.terms as Term[]) {
        const isNamePrefixed = t.term.startsWith("n:");
        const rawLen = isNamePrefixed ? t.term.length - 2 : t.term.length;
        const maxIdsValid =
          Array.isArray(t.maxIds) &&
          t.maxIds.length === t.pages &&
          t.maxIds.every(
            (id, idx) =>
              Number.isInteger(id) &&
              id >= 0 &&
              id < recordCount &&
              (idx === 0 || id > t.maxIds![idx - 1]!),
          );
        if (
          typeof t.term !== "string" ||
          rawLen < 2 ||
          rawLen > 3 ||
          termBucket(t.term) !== bucket ||
          !Number.isSafeInteger(t.count) ||
          t.count <= 0 ||
          t.count > recordCount ||
          !Number.isSafeInteger(t.start) ||
          t.start < 0 ||
          t.start + t.pages > 2 ** 32 ||
          t.pages !== Math.ceil(t.count / POSTINGS_PER_PAGE) ||
          !maxIdsValid
        )
          throw new Error("Invalid search term catalog");
        map.set(t.term, t);
      }
      parsedTermCache.set(bytes, map);
      return map;
    };

    const loadPostingPage = async (
      term: Term,
      pageIndex: number,
    ): Promise<Uint32Array> => {
      const bytes = await readBounded(
        ordinalKey("postings", term.start + pageIndex),
      );
      const cached = parsedPostingCache.get(bytes);
      if (cached) return cached;
      const expectedCount = Math.min(
        POSTINGS_PER_PAGE,
        term.count - pageIndex * POSTINGS_PER_PAGE,
      );
      const expectedMaxId = term.maxIds?.[pageIndex];
      const minIdExclusive =
        pageIndex > 0 ? (term.maxIds?.[pageIndex - 1] ?? -1) : -1;
      const decoded = decodePostingPage(
        bytes,
        expectedCount,
        recordCount,
        expectedMaxId,
        minIdExclusive,
      );
      parsedPostingCache.set(bytes, decoded);
      return decoded;
    };

    const loadRecordPages = async (
      candidates: Map<number, number[]>,
    ): Promise<NormalizedLocation[]> => {
      const pageEntries = [...candidates.entries()];
      const fetched = await mapConcurrent(
        pageEntries,
        IO_CONCURRENCY,
        async ([page, slots]) => {
          const bytes = await readBounded(ordinalKey("records", page));
          const records = locations(bytes);
          if (
            records.length !==
            Math.min(RECORDS_PER_PAGE, recordCount - page * RECORDS_PER_PAGE)
          )
            throw new Error("Search record page length mismatch");
          return slots.map((slot) => records[slot]!);
        },
        signal,
      );
      const out: NormalizedLocation[] = [];
      for (const batch of fetched) out.push(...batch);
      return out;
    };

    const bucketCache = new Map<number, Map<string, Term> | null>();
    const fetchBuckets = async (gramsList: string[]) => {
      const missingBuckets = [
        ...new Set(gramsList.map(termBucket)),
      ].filter((b) => !bucketCache.has(b));
      if (missingBuckets.length) {
        const loaded = await mapConcurrent(
          missingBuckets,
          IO_CONCURRENCY,
          loadTermBucket,
          signal,
        );
        for (let i = 0; i < missingBuckets.length; i++)
          bucketCache.set(missingBuckets[i]!, loaded[i]!);
      }
    };

    const namePrefix = this.catalog!.names && !q.includes(" ") ? "n:" : "";
    const exactGrams = queryGrams(q).map((g) => namePrefix + g);

    // Phase 1: Parallel term bucket lookup + skip-header posting intersection.
    let exactRanked: ReturnType<typeof rankLocations> = [];
    const exactEvaluatedIds = new Set<number>();

    if (exactGrams.length) {
      await fetchBuckets(exactGrams);
      const terms = new Map<string, Term>();
      let allFound = true;
      for (const gram of exactGrams) {
        const bucketMap = bucketCache.get(termBucket(gram));
        const term = bucketMap?.get(gram);
        if (!term) {
          allFound = false;
          break;
        }
        terms.set(gram, term);
      }

      if (allFound && terms.size > 0) {
        const selected = [
          ...new Map(
            [...terms.values()].map((t) => [
              `${t.start}/${t.count}/${t.pages}`,
              t,
            ]),
          ).values(),
        ].sort((a, b) => a.count - b.count);

        // Prefetch single-page terms in parallel; multi-page terms defer to maxIds skip-seeking.
        const singlePageStreams = selected.filter((t) => t.pages === 1);
        const prefetched = new Map<Term, Uint32Array>();
        if (singlePageStreams.length > 1) {
          const decoded = await mapConcurrent(
            singlePageStreams,
            IO_CONCURRENCY,
            (t) => loadPostingPage(t, 0),
            signal,
          );
          for (let i = 0; i < singlePageStreams.length; i++)
            prefetched.set(singlePageStreams[i]!, decoded[i]!);
        }

        const cursor = (term: Term) => {
          let page = 0;
          let ids: Uint32Array | null = null;
          let pos = 0;
          const initial = prefetched.get(term);
          if (initial) {
            ids = initial;
            page = 1;
          }
          return {
            value: -1,
            async seek(target: number): Promise<number> {
              if (this.value === target) return target;
              if (ids !== null && pos < ids.length) {
                if (ids[ids.length - 1]! >= target) {
                  pos = lowerBound(ids, target, pos);
                  return (this.value = ids[pos]!);
                }
                ids = null;
                pos = 0;
              }
              // Skip entire posting pages via per-page maxIds without fetching or decoding them.
              if (term.maxIds && page < term.pages) {
                page = lowerBound(term.maxIds, target, page);
              }
              while (page < term.pages) {
                signal?.throwIfAborted();
                const decoded = await loadPostingPage(term, page++);
                if (decoded[decoded.length - 1]! < target) continue;
                ids = decoded;
                pos = lowerBound(decoded, target, 0);
                return (this.value = decoded[pos]!);
              }
              return (this.value = Infinity);
            },
          };
        };

        const candidates = new Map<number, number[]>();
        let count = 0;
        let broadOverflow: "candidates" | "pages" | "budget" | null = null;
        const add = (id: number) => {
          if (++count > MAX_CANDIDATES) return false;
          exactEvaluatedIds.add(id);
          const page = Math.floor(id / RECORDS_PER_PAGE);
          let slots = candidates.get(page);
          if (!slots) candidates.set(page, (slots = []));
          slots.push(id % RECORDS_PER_PAGE);
          return true;
        };

        const streams = selected.map(cursor);
        let target = 0;
        try {
          outer: while (true) {
            let matched = true;
            for (const stream of streams) {
              const value = await stream.seek(target);
              if (!Number.isFinite(value)) break outer;
              if (value > target) {
                target = value;
                matched = false;
                break;
              }
            }
            if (matched) {
              if (!add(target)) {
                broadOverflow = "candidates";
                break outer;
              }
              target++;
            }
          }
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("Search read budget reached.")
          ) {
            broadOverflow = "budget";
          } else {
            throw error;
          }
        }

        if (!broadOverflow && candidates.size > MAX_EXACT_RECORD_PAGES) {
          broadOverflow = "pages";
        }

        if (broadOverflow) {
          const fallback = await this.searchBroadFallback(
            q,
            limit,
            offset,
            filter,
            before,
          );
          if (fallback) return fallback;
          if (broadOverflow === "candidates")
            throw new Error(
              "This search is too broad. Add a more specific name or place.",
            );
          throw new Error(
            "Search read budget reached. Add a more specific name or place.",
          );
        }

        if (candidates.size > 0) {
          try {
            const matchedEntries = await loadRecordPages(candidates);
            exactRanked = rankLocations(matchedEntries, q, filter);
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.startsWith("Search read budget reached.")
            ) {
              const fallback = await this.searchBroadFallback(
                q,
                limit,
                offset,
                filter,
                before,
              );
              if (fallback) return fallback;
            }
            throw error;
          }
        }
      }
    }

    // Phase 2: Fuzzy / typo tolerance fallback via relaxed trigram/bigram overlap + edit-distance reranking.
    let combined = exactRanked;
    let usedFuzzy = false;
    if (
      filter?.fuzzy !== false &&
      q.length >= 3 &&
      (exactRanked.length === 0 ||
        (filter?.fuzzy === true && exactRanked.length < offset + limit))
    ) {
      const rawFuzzyGrams = fuzzyQueryGrams(q);
      // Prefer name-scoped grams when single word and names index exists, else full grams.
      const fuzzyGrams = rawFuzzyGrams.map((g) => namePrefix + g);
      if (fuzzyGrams.length) {
        await fetchBuckets(fuzzyGrams);
        const foundTerms: Term[] = [];
        const seenStarts = new Set<string>();
        for (const gram of fuzzyGrams) {
          const t = bucketCache.get(termBucket(gram))?.get(gram);
          if (!t) continue;
          const id = `${t.start}/${t.count}/${t.pages}`;
          if (!seenStarts.has(id)) {
            seenStarts.add(id);
            foundTerms.push(t);
          }
        }
        // Keep rarest grams within a bounded fuzzy posting budget so typo lookup stays fast.
        foundTerms.sort((a, b) => a.count - b.count);
        const usable = foundTerms.slice(0, 16);
        const pageFetches: Array<{ term: Term; pageIndex: number }> = [];
        const MAX_FUZZY_POSTING_PAGES = 32;
        for (const t of usable) {
          const takePages = Math.min(t.pages, 4);
          if (pageFetches.length + takePages > MAX_FUZZY_POSTING_PAGES) break;
          for (let p = 0; p < takePages; p++)
            pageFetches.push({ term: t, pageIndex: p });
        }
        if (pageFetches.length) {
          const decodedPages = await mapConcurrent(
            pageFetches,
            IO_CONCURRENCY,
            ({ term, pageIndex }) => loadPostingPage(term, pageIndex),
            signal,
          );
          const overlap = new Map<number, number>();
          for (const ids of decodedPages) {
            for (let i = 0; i < ids.length; i++) {
              const rid = ids[i]!;
              if (exactEvaluatedIds.has(rid)) continue;
              overlap.set(rid, (overlap.get(rid) ?? 0) + 1);
            }
          }
          const minOverlap =
            usable.length <= 2 ? 1 : Math.max(2, Math.ceil(usable.length * 0.35));
          const topIds = [...overlap.entries()]
            .filter(([, hits]) => hits >= minOverlap)
            .sort((a, b) => b[1] - a[1] || a[0] - b[0])
            .slice(0, 256)
            .map(([rid]) => rid);
          if (topIds.length) {
            const fuzzyCandidates = new Map<number, number[]>();
            for (const rid of topIds) {
              const page = Math.floor(rid / RECORDS_PER_PAGE);
              if (fuzzyCandidates.size >= 48 && !fuzzyCandidates.has(page))
                continue;
              let slots = fuzzyCandidates.get(page);
              if (!slots) fuzzyCandidates.set(page, (slots = []));
              slots.push(rid % RECORDS_PER_PAGE);
            }
            const fuzzyEntries = await loadRecordPages(fuzzyCandidates);
            const excludeRecordIds = new Set(
              exactRanked.map((r) => r.record.id),
            );
            const fuzzyRanked = rankLocationsFuzzy(
              fuzzyEntries,
              q,
              excludeRecordIds,
              filter,
            );
            if (fuzzyRanked.length) {
              combined = [...exactRanked, ...fuzzyRanked];
              usedFuzzy = true;
            }
          }
        }
      }
    }

    const page = combined.slice(offset, offset + limit).map((r) => r.record);
    return {
      matches: page,
      total: combined.length,
      nextCursor:
        offset + limit < combined.length ? encodeCursor(offset + limit) : null,
      ...(usedFuzzy ? { fuzzy: true } : {}),
      snapshot: this.reader.index.manifest.snapshot,
      cached: before === this.reader.requests,
      scope: SCOPE,
    };
  }

  private async reverseLocations(
    point: Position,
    limitMeters: number,
    dx: number,
    dy: number,
    signal?: AbortSignal,
  ): Promise<{
    address: ReverseLocationMatch | null;
    poi: ReverseLocationMatch | null;
    building: ReverseLocationMatch | null;
  }> {
    const empty = { address: null, poi: null, building: null };
    const manifest = this.reader.index.manifest;
    if (!manifest.capabilities.includes("location-search")) return empty;
    if (
      this.reader.options.purposes &&
      !this.reader.options.purposes.includes("search")
    )
      return empty;
    try {
      await this.ensureLocations(signal);
    } catch (error) {
      if (this.reader.offline) return empty;
      throw error;
    }
    const queryBox: [number, number, number, number] = [
      point[0] - dx,
      point[1] - dy,
      point[0] + dx,
      point[1] + dy,
    ];
    let records: Location[] = [];
    if (this.catalog) {
      const n = 2 ** STREET_ZOOM,
        a = project(
          Math.max(-180, point[0] - dx),
          Math.min(85, point[1] + dy),
        ),
        b = project(
          Math.min(180, point[0] + dx),
          Math.max(-85, point[1] - dy),
        );
      let cells;
      try {
        cells = await this.reader.spatial(
          "search/locations-data",
          STREET_ZOOM,
          Math.max(0, Math.floor(a[0] * n)),
          Math.min(n - 1, Math.floor(b[0] * n)),
          Math.max(0, Math.floor(a[1] * n)),
          Math.min(n - 1, Math.floor(b[1] * n)),
        );
      } catch (error) {
        if (this.reader.offline) return empty;
        throw error;
      }
      const seen = new Set<string>();
      const batches = await mapConcurrent(
        cells,
        IO_CONCURRENCY,
        async (cell) => {
          const list: Location[] = [];
          try {
            for await (const bytes of readSearchCell(
              this.reader,
              cell.key,
              "locations",
              queryBox,
              signal,
            )) {
              for (const rec of decodeLocations(bytes)) list.push(rec);
            }
          } catch (error) {
            if (this.reader.offline) return list;
            throw error;
          }
          return list;
        },
        signal,
      );
      for (const batch of batches) {
        for (const rec of batch) {
          if (!seen.has(rec.id)) {
            seen.add(rec.id);
            records.push(rec);
          }
        }
      }
    } else if (this.names) {
      records = this.names.map((e) => e.record);
    }

    let address: ReverseLocationMatch | null = null;
    let poi: ReverseLocationMatch | null = null;
    let building: ReverseLocationMatch | null = null;

    for (const r of records) {
      const [lon, lat] = r.coordinates;
      if (
        lon < queryBox[0] ||
        lon > queryBox[2] ||
        lat < queryBox[1] ||
        lat > queryBox[3]
      )
        continue;
      const d = meters(point, r.coordinates);
      if (d > limitMeters) continue;
      if (
        (r.kind === "address" || r.address !== undefined) &&
        (!address ||
          d < address.distanceMeters ||
          (d === address.distanceMeters && r.id < address.id))
      )
        address = { ...r, distanceMeters: d };
      if (
        (r.category === "building" ||
          (r.tags?.building !== undefined && r.tags.building !== "no")) &&
        (!building ||
          d < building.distanceMeters ||
          (d === building.distanceMeters && r.id < building.id))
      )
        building = { ...r, distanceMeters: d };
      if (
        r.kind === "poi" &&
        (!poi ||
          d < poi.distanceMeters ||
          (d === poi.distanceMeters && r.id < poi.id))
      )
        poi = { ...r, distanceMeters: d };
    }
    return { address, poi, building };
  }

  private async reverseBoundaries(
    point: Position,
    signal?: AbortSignal,
  ): Promise<ReverseBoundaryMatch[]> {
    if (!hasBoundaries(this.reader)) return [];
    if (
      this.reader.options.purposes &&
      !this.reader.options.purposes.includes("features")
    )
      return [];
    try {
      const result = await containingBoundaries(this.reader, point, signal);
      return result.features
        .map((f) => ({
          id: f.id,
          name: f.properties.name,
          ...(f.properties.tags.admin_level
            ? { adminLevel: f.properties.tags.admin_level }
            : {}),
          tags: f.properties.tags,
        }))
        .sort((a, b) => {
          const la = Number(a.adminLevel);
          const lb = Number(b.adminLevel);
          const aNum = Number.isFinite(la) && la > 0;
          const bNum = Number.isFinite(lb) && lb > 0;
          if (aNum && bNum && la !== lb) return lb - la;
          if (aNum !== bNum) return aNum ? -1 : 1;
          return fastCompare(a.id, b.id);
        });
    } catch (error) {
      if (this.reader.offline) return [];
      throw error;
    }
  }

  async reverse(
    point: Position,
    options?: ReverseOptions,
  ): Promise<ReverseResult> {
    options?.signal?.throwIfAborted();
    if (!validPosition(point))
      throw new Error("Invalid longitude/latitude coordinate");
    const limitMeters = options?.limitMeters ?? REVERSE_LIMIT_METERS;
    if (!Number.isFinite(limitMeters) || limitMeters <= 0 || limitMeters > 10000)
      throw new Error("Invalid reverse lookup radius");
    const cached = !!this.roads || this.reader.cache.has("search/streets");
    if (!this.roads && !this.pagedStreets) {
      this.pendingRoads ??= this.load(
        "search/streets",
        "reverse-street",
        options?.signal,
      )
        .then((bytes) => {
          const root = JSON.parse(decoder.decode(bytes));
          if (root.schema === "streets-paged-v1") {
            if (
              root.zoom !== STREET_ZOOM ||
              !Number.isSafeInteger(root.streets) ||
              root.streets < 0
            )
              throw new Error("Invalid paged street catalog");
            this.pagedStreets = true;
          } else this.roads = streets(bytes);
        })
        .finally(() => {
          this.pendingRoads = undefined;
        });
      await this.pendingRoads;
    }
    options?.signal?.throwIfAborted();
    // Bounding-box prefilter for the spherical cap, then exact local segment tests.
    const angular = limitMeters / 6371000,
      dy = (angular * 180) / Math.PI;
    const dx =
      (Math.asin(Math.sin(angular) / Math.cos((point[1] * Math.PI) / 180)) *
        180) /
      Math.PI;
    const before = this.reader.requests;
    const streetTask = (async (): Promise<IndexedStreet[]> => {
      if (!this.pagedStreets) return this.roads!;
      const n = 2 ** STREET_ZOOM,
        a = project(
          Math.max(-180, point[0] - dx),
          Math.min(85, point[1] + dy),
        ),
        b = project(
          Math.min(180, point[0] + dx),
          Math.max(-85, point[1] - dy),
        );
      const cells = await this.reader.spatial(
        "search/streets-data",
        STREET_ZOOM,
        Math.max(0, Math.floor(a[0] * n)),
        Math.min(n - 1, Math.floor(b[0] * n)),
        Math.max(0, Math.floor(a[1] * n)),
        Math.min(n - 1, Math.floor(b[1] * n)),
      );
      const queryBox: [number, number, number, number] = [
        point[0] - dx,
        point[1] - dy,
        point[0] + dx,
        point[1] + dy,
      ];
      const cellBatches = await mapConcurrent(
        cells,
        IO_CONCURRENCY,
        async (cell) => {
          const items: IndexedStreet[] = [];
          for await (const bytes of readSearchCell(
            this.reader,
            cell.key,
            "streets",
            queryBox,
            options?.signal,
          ))
            items.push(...streets(bytes));
          return items;
        },
        options?.signal,
      );
      const deduped: IndexedStreet[] = [];
      const seen = new Set<string>();
      for (const batch of cellBatches) {
        for (const r of batch) {
          const identity = streetIdentity(r.street);
          if (!seen.has(identity)) {
            seen.add(identity);
            deduped.push(r);
          }
        }
      }
      deduped.sort((x, y) => fastCompare(x.street.id, y.street.id));
      return deduped;
    })();

    const [roads, nearbyLocations, adminBoundaries] = await Promise.all([
      streetTask,
      this.reverseLocations(point, limitMeters, dx, dy, options?.signal),
      this.reverseBoundaries(point, options?.signal),
    ]);

    let match: ReverseResult["match"] = null;
    for (const {
      street,
      bounds: [w, s, e, n],
    } of roads) {
      if (
        e < point[0] - dx ||
        w > point[0] + dx ||
        n < point[1] - dy ||
        s > point[1] + dy
      )
        continue;
      const near = nearestOnLine(point, street.coordinates);
      if (
        near.distanceMeters <= limitMeters &&
        (!match || near.distanceMeters < match.distanceMeters)
      )
        match = {
          ...street,
          nearest: near.coordinates,
          distanceMeters: near.distanceMeters,
        };
    }
    return {
      match,
      address: nearbyLocations.address,
      poi: nearbyLocations.poi,
      building: nearbyLocations.building,
      adminBoundaries,
      requested: point,
      limitMeters,
      snapshot: this.reader.index.manifest.snapshot,
      cached: this.pagedStreets
        ? cached && before === this.reader.requests
        : cached && before === this.reader.requests,
      scope: SCOPE,
    };
  }
}
