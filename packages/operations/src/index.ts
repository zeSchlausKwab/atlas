import { objectTools } from "../../objects/src/tools";
import { boundaryTools } from "../../boundaries/src/tools";
import { AtlasWorkspace } from "../../workspace/src/index";
import { workspaceTools } from "../../workspace/src/tools";
import { OperationRegistry } from "./registry";
import { builtins } from "./builtins";
import { operationCatalog } from "../../format/src/capabilities";
import { AtlasReader } from "../../format/src/reader";
import type { AuthHeadersProvider } from "../../format/src/http-source";
export type { AuthHeadersProvider } from "../../format/src/http-source";
import type { Peak } from "../../format/src/index";
import { peakSummary, selectedPeaks } from "../../format/src/peaks";
import {
  AtlasRouter,
  type MatrixOptions,
  type Position,
  type TransportMode,
} from "../../routing/src/index";
import {
  AtlasGeocoder,
  meters,
  normalize,
  parseHouseNumber,
  rankLocations,
  REVERSE_LIMIT_METERS,
  validPosition,
  type Location,
  type NormalizedLocation,
  type ReverseBoundaryMatch,
  type ReverseLocationMatch,
  type ReverseOptions,
  type ReverseResult,
  type SearchFilter,
  type SearchResult,
} from "../../geocoding/src/index";
import {
  AtlasFeatures,
  validateFeatureQuery,
  type Bounds,
  type FeatureQuery,
  type FeatureResult,
  type MapFeature,
} from "../../features/src/index";
import { extract, type Selection } from "../../offline/src/index";
import type { Operation, OperationInputs, OperationResults } from "./contract";
export type { Operation, OperationInputs, OperationResults } from "./contract";
export interface Execution {
  side: "device" | "server";
  operation: string;
  computeMs: number;
  sourceBytes: number;
  responseBytes: number;
}
export interface PeakOptions {
  bounds?: Bounds;
  signal?: AbortSignal;
}

const DEDUP_METERS = 5;
const BBOX_DEDUP_DEGREES = 5e-5;
const MAX_FEATURE_SCAN = 100000;
const textDecoder = new TextDecoder();

function fastCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function boundsOverlap(a: Bounds, b: Bounds): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function pointNearBounds(
  point: Position,
  bounds: Bounds,
  dx: number,
  dy: number,
): boolean {
  return (
    point[0] >= bounds[0] - dx &&
    point[0] <= bounds[2] + dx &&
    point[1] >= bounds[1] - dy &&
    point[1] <= bounds[3] + dy
  );
}

function isFatalFederatedError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (error.message.includes("Integrity check failed")) return true;
  if (error.message.includes("Invalid ")) return true;
  if (error.message.includes("Duplicate search identity")) return true;
  if (error.message.includes("Package changed")) return true;
  return false;
}

function decodeSearchCursor(cursor: string): number {
  const match = /^v3:(\d+)$/.exec(cursor);
  if (!match) throw new Error("Invalid search cursor");
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Invalid search cursor");
  return offset;
}

function locationRichness(record: Location): number {
  return (
    Object.keys(record.tags ?? {}).length * 2 +
    record.aliases.length +
    (record.address ? 3 : 0) +
    (record.context ? 1 : 0)
  );
}

function featureRichness(feature: MapFeature): number {
  return (
    Object.keys(feature.properties.tags).length * 2 +
    (feature.properties.name ? 1 : 0) +
    (feature.properties.geometryPrecision ? 1 : 0)
  );
}

function bboxClose(a: Bounds, b: Bounds): boolean {
  return (
    Math.abs(a[0] - b[0]) <= BBOX_DEDUP_DEGREES &&
    Math.abs(a[1] - b[1]) <= BBOX_DEDUP_DEGREES &&
    Math.abs(a[2] - b[2]) <= BBOX_DEDUP_DEGREES &&
    Math.abs(a[3] - b[3]) <= BBOX_DEDUP_DEGREES
  );
}

function sameTags(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) if (a[key] !== b[key]) return false;
  return true;
}

function pickCloserLocation(
  current: ReverseLocationMatch | null,
  candidate: ReverseLocationMatch | null | undefined,
): ReverseLocationMatch | null {
  if (!candidate) return current;
  if (
    !current ||
    candidate.distanceMeters < current.distanceMeters ||
    (candidate.distanceMeters === current.distanceMeters &&
      candidate.id < current.id)
  )
    return candidate;
  return current;
}

function mergeAdminBoundaries(
  lists: Array<ReverseBoundaryMatch[] | undefined>,
): ReverseBoundaryMatch[] {
  const byId = new Map<string, ReverseBoundaryMatch>();
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      const existing = byId.get(item.id);
      if (
        !existing ||
        Object.keys(item.tags).length > Object.keys(existing.tags).length
      )
        byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) => {
    const la = Number(a.adminLevel);
    const lb = Number(b.adminLevel);
    const aNum = Number.isFinite(la) && la > 0;
    const bNum = Number.isFinite(lb) && lb > 0;
    if (aNum && bNum && la !== lb) return lb - la;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return fastCompare(a.id, b.id);
  });
}

function dedupPeaks(
  items: Array<{ readerIndex: number; peak: Peak }>,
): Peak[] {
  const entries: Array<{ readerIndex: number; peak: Peak; normName: string }> =
    [];
  const byId = new Map<string, number>();
  const byKey = new Map<string, number[]>();

  for (const { readerIndex, peak } of items) {
    const existingIdx = byId.get(peak.id);
    if (existingIdx !== undefined) {
      const current = entries[existingIdx]!;
      if (current.peak.elevation === null && peak.elevation !== null)
        current.peak = peak;
      continue;
    }
    const normName = normalize(peak.name);
    const key = `${normName}\0${peak.elevation === null ? "null" : peak.elevation}`;
    const bucket = byKey.get(key);
    let duplicateIdx: number | undefined;
    if (bucket && normName) {
      for (const idx of bucket) {
        const entry = entries[idx]!;
        if (
          entry.readerIndex !== readerIndex &&
          meters(entry.peak.coordinates, peak.coordinates) <= DEDUP_METERS
        ) {
          duplicateIdx = idx;
          break;
        }
      }
    }
    if (duplicateIdx !== undefined) {
      byId.set(peak.id, duplicateIdx);
      continue;
    }
    const idx = entries.length;
    entries.push({ readerIndex, peak, normName });
    byId.set(peak.id, idx);
    if (normName) {
      if (bucket) bucket.push(idx);
      else byKey.set(key, [idx]);
    }
  }
  return entries.map((e) => e.peak);
}

function betterPeak(a: Peak | null, b: Peak | null): Peak | null {
  if (!b || b.elevation === null) return a;
  if (!a || a.elevation === null) return b;
  if (b.elevation > a.elevation) return b;
  if (b.elevation === a.elevation && b.id < a.id) return b;
  return a;
}

class FederatedFeatures extends AtlasFeatures {
  private readonly perReader: Map<AtlasReader, AtlasFeatures>;
  constructor(
    reader: AtlasReader,
    private readonly readers: readonly AtlasReader[],
  ) {
    super(reader);
    this.perReader = new Map(
      readers.map((r) => [r, new AtlasFeatures(r)]),
    );
  }

  private selectCovering(q: FeatureQuery): AtlasReader[] {
    const capable = this.readers.filter((r) =>
      r.index.manifest.capabilities.includes("feature-extraction"),
    );
    if (!capable.length)
      throw new Error(
        "This package has no selectable source geometry. Generate it with --features.",
      );
    const withKind = capable.filter(
      (r) =>
        !r.index.manifest.featureKinds ||
        r.index.manifest.featureKinds.includes(q.kind),
    );
    if (!withKind.length)
      throw new Error(
        `This package does not contain ${q.kind} source features.`,
      );
    const permitted = withKind.filter(
      (r) => !r.options.purposes || r.options.purposes.includes("features"),
    );
    if (!permitted.length)
      throw new Error("Data purpose not enabled: features");
    return permitted.filter((r) =>
      boundsOverlap(r.index.manifest.bounds, q.bounds),
    );
  }

  private async collect(
    q: FeatureQuery,
    signal?: AbortSignal,
  ): Promise<{ features: MapFeature[]; attributions: string[] }> {
    validateFeatureQuery(q);
    signal?.throwIfAborted();
    const covering = this.selectCovering(q);
    if (!covering.length) {
      return {
        features: [],
        attributions: [this.reader.index.manifest.source.attribution],
      };
    }

    const outcomes = await Promise.allSettled(
      covering.map(async (r, readerIndex) => {
        signal?.throwIfAborted();
        const list: MapFeature[] = [];
        for await (const f of this.perReader.get(r)!.scan(q, signal))
          list.push(f);
        return {
          readerIndex,
          attribution: r.index.manifest.source.attribution,
          list,
        };
      }),
    );

    const fulfilled: Array<{
      readerIndex: number;
      attribution: string;
      list: MapFeature[];
    }> = [];
    let firstError: unknown;
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") {
        fulfilled.push(outcome.value);
      } else {
        if (isFatalFederatedError(outcome.reason, signal)) throw outcome.reason;
        if (firstError === undefined) firstError = outcome.reason;
      }
    }
    if (!fulfilled.length) throw firstError;

    const deduped: Array<{ readerIndex: number; feature: MapFeature }> = [];
    const byId = new Map<string, number>();
    const bySpatialKey = new Map<string, number[]>();

    for (const { readerIndex, list } of fulfilled) {
      for (const f of list) {
        const existingIdx = byId.get(f.id);
        if (existingIdx !== undefined) {
          if (featureRichness(f) > featureRichness(deduped[existingIdx]!.feature))
            deduped[existingIdx]!.feature = f;
          continue;
        }
        const normName = normalize(f.properties.name);
        const spatialKey = normName
          ? `${f.properties.kind}\0${f.geometry.type}\0${normName}`
          : "";
        let duplicateIdx: number | undefined;
        if (spatialKey) {
          const bucket = bySpatialKey.get(spatialKey);
          if (bucket) {
            for (const idx of bucket) {
              const entry = deduped[idx]!;
              if (
                entry.readerIndex !== readerIndex &&
                bboxClose(entry.feature.bbox, f.bbox) &&
                sameTags(entry.feature.properties.tags, f.properties.tags)
              ) {
                duplicateIdx = idx;
                break;
              }
            }
          }
        }
        if (duplicateIdx !== undefined) {
          if (
            featureRichness(f) >
            featureRichness(deduped[duplicateIdx]!.feature)
          )
            deduped[duplicateIdx]!.feature = f;
          byId.set(f.id, duplicateIdx);
          continue;
        }
        if (deduped.length >= MAX_FEATURE_SCAN)
          throw new Error(
            "Feature scan exceeds 100,000 objects; select a smaller area.",
          );
        const idx = deduped.length;
        deduped.push({ readerIndex, feature: f });
        byId.set(f.id, idx);
        if (spatialKey) {
          const bucket = bySpatialKey.get(spatialKey);
          if (bucket) bucket.push(idx);
          else bySpatialKey.set(spatialKey, [idx]);
        }
      }
    }

    const attributions = [
      ...new Set(fulfilled.map((f) => f.attribution).filter(Boolean)),
    ];
    return {
      features: deduped.map((e) => e.feature),
      attributions: attributions.length
        ? attributions
        : [this.reader.index.manifest.source.attribution],
    };
  }

  override async *scan(
    q: FeatureQuery,
    signal?: AbortSignal,
  ): AsyncGenerator<MapFeature> {
    const { features } = await this.collect(q, signal);
    for (const f of features) {
      signal?.throwIfAborted();
      yield f;
    }
  }

  override async query(
    q: FeatureQuery,
    signal?: AbortSignal,
  ): Promise<FeatureResult> {
    const { features, attributions } = await this.collect(q, signal);
    const all = features.sort((a, b) => a.id.localeCompare(b.id));
    const limit = q.limit ?? 200;
    return {
      type: "FeatureCollection",
      features: all.slice(0, limit),
      matched: all.length,
      truncated: all.length > limit,
      snapshot: this.reader.index.manifest.snapshot,
      attribution: attributions.join("; "),
    };
  }
}

/** Runtime-independent operations. The host supplies WASM initialization and a byte source. */
export class AtlasEngine {
  get capabilities() {
    const base = operationCatalog(this.reader.index.manifest);
    if (this.readers.length === 1 && this.readers[0] === this.reader)
      return base;
    const catalogs = this.readers.map((r) =>
      operationCatalog(r.index.manifest),
    );
    return {
      ...base,
      operations: {
        ...base.operations,
        search: {
          ...base.operations.search,
          available: catalogs.some((c) => c.operations.search.available),
        },
        reverse: {
          ...base.operations.reverse,
          available: catalogs.some((c) => c.operations.reverse.available),
        },
        peak: {
          ...base.operations.peak,
          available: catalogs.some((c) => c.operations.peak.available),
        },
        features: {
          ...base.operations.features,
          available: catalogs.some((c) => c.operations.features.available),
        },
      },
    };
  }
  readonly readers: readonly AtlasReader[];
  readonly cleanups = new Set<() => void>();
  readonly registry: OperationRegistry;
  readonly workspace: AtlasWorkspace;
  readonly router: AtlasRouter;
  readonly geocoder: AtlasGeocoder;
  readonly features: AtlasFeatures;
  private readonly geocoders: Map<AtlasReader, AtlasGeocoder>;
  constructor(
    readonly reader: AtlasReader,
    initialize?: () => Promise<unknown>,
    workspaceSources: readonly AtlasReader[] = [reader],
  ) {
    this.readers = workspaceSources.length
      ? [...new Set(workspaceSources)]
      : [reader];
    this.workspace = new AtlasWorkspace(this.readers);
    this.router = new AtlasRouter(reader, initialize);
    this.geocoder = new AtlasGeocoder(reader);
    this.geocoders = new Map(
      this.readers.map((r) => [
        r,
        r === reader ? this.geocoder : new AtlasGeocoder(r),
      ]),
    );
    this.features =
      this.readers.length === 1 && this.readers[0] === reader
        ? new AtlasFeatures(reader)
        : new FederatedFeatures(reader, this.readers);
    this.registry = new OperationRegistry(reader.index.manifest, {
      scanFeatures: (q, signal) => this.features.scan(q, signal),
    });
    for (const plugin of [
      ...builtins(this),
      ...workspaceTools(this.workspace),
      ...boundaryTools(this.readers),
      ...objectTools(this.readers),
    ])
      this.registry.register(plugin, "atlas-core-1");
  }
  private geocoderFor(r: AtlasReader): AtlasGeocoder {
    return this.geocoders.get(r) ?? new AtlasGeocoder(r);
  }
  route(start: Position, end: Position, profile: TransportMode = "walking") {
    return this.router.route(start, end, profile);
  }
  isochrone(
    start: Position,
    bands: number[],
    profile: TransportMode = "walking",
  ) {
    return this.router.isochrone(start, bands, profile);
  }
  matrix(
    origins: Position[],
    destinations: Position[],
    profile: TransportMode = "walking",
    options?: MatrixOptions,
  ) {
    return this.router.matrix(origins, destinations, profile, options);
  }
  async search(
    query: string,
    limitOrOptions?: number | (SearchFilter & { limit?: number }),
    filter?: SearchFilter,
  ): Promise<SearchResult> {
    const limit =
      typeof limitOrOptions === "number"
        ? limitOrOptions
        : limitOrOptions?.limit;
    const searchFilter: SearchFilter | undefined =
      typeof limitOrOptions === "object" && limitOrOptions !== null
        ? limitOrOptions
        : filter;

    if (this.readers.length === 1 && this.readers[0] === this.reader)
      return this.geocoder.search(query, limit, searchFilter);

    searchFilter?.signal?.throwIfAborted();
    const effectiveLimit = limit ?? 8;
    if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > 30)
      throw new Error("Search limit must be 1–30");
    const q = normalize(query);
    if (q.length < 2 || q.length > 120)
      throw new Error("Enter between 2 and 120 searchable characters.");
    const offset = searchFilter?.cursor
      ? decodeSearchCursor(searchFilter.cursor)
      : 0;

    const capable = this.readers.filter((r) =>
      r.index.manifest.capabilities.includes("location-search"),
    );
    if (!capable.length)
      throw new Error(
        "This package has no geocoding data. Rebuild it with the current generator.",
      );
    const eligible = capable.filter(
      (r) => !r.options.purposes || r.options.purposes.includes("search"),
    );
    if (!eligible.length)
      throw new Error("Data purpose not enabled: search");

    if (eligible.length === 1) {
      const single = await this.geocoderFor(eligible[0]!).search(
        query,
        effectiveLimit,
        searchFilter,
      );
      return {
        ...single,
        snapshot: this.reader.index.manifest.snapshot,
      };
    }

    const perReaderLimit = Math.min(30, Math.max(effectiveLimit + offset, 20));
    const perReaderFilter: SearchFilter | undefined = searchFilter
      ? { ...searchFilter, cursor: undefined }
      : undefined;

    const outcomes = await Promise.allSettled(
      eligible.map(async (r, readerIndex) => {
        searchFilter?.signal?.throwIfAborted();
        const result = await this.geocoderFor(r).search(
          query,
          perReaderLimit,
          perReaderFilter,
        );
        return { readerIndex, result };
      }),
    );

    const fulfilled: Array<{ readerIndex: number; result: SearchResult }> = [];
    let firstError: unknown;
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") {
        fulfilled.push(outcome.value);
      } else {
        if (isFatalFederatedError(outcome.reason, searchFilter?.signal))
          throw outcome.reason;
        if (firstError === undefined) firstError = outcome.reason;
      }
    }
    if (!fulfilled.length) throw firstError;

    const deduped: Array<{
      record: Location;
      readerIndex: number;
      isFuzzy: boolean;
      sourceRank: number;
    }> = [];
    const byId = new Map<string, number>();
    const bySpatialKey = new Map<string, number[]>();

    for (const { readerIndex, result } of fulfilled) {
      const isFuzzy = result.fuzzy === true;
      for (let rank = 0; rank < result.matches.length; rank++) {
        const record = result.matches[rank]!;
        const existingIdx = byId.get(record.id);
        if (existingIdx !== undefined) {
          const entry = deduped[existingIdx]!;
          if (locationRichness(record) > locationRichness(entry.record))
            entry.record = record;
          if (!isFuzzy) entry.isFuzzy = false;
          entry.sourceRank = Math.min(entry.sourceRank, rank);
          continue;
        }
        const normName = normalize(record.name);
        const house = normalize(record.address?.houseNumber ?? "");
        const spatialKey = `${record.kind}\0${normName}\0${record.category}\0${house}`;
        const bucket = bySpatialKey.get(spatialKey);
        let duplicateIdx: number | undefined;
        if (bucket) {
          for (const idx of bucket) {
            const entry = deduped[idx]!;
            if (
              entry.readerIndex !== readerIndex &&
              meters(entry.record.coordinates, record.coordinates) <=
                DEDUP_METERS
            ) {
              duplicateIdx = idx;
              break;
            }
          }
        }
        if (duplicateIdx !== undefined) {
          const entry = deduped[duplicateIdx]!;
          if (locationRichness(record) > locationRichness(entry.record))
            entry.record = record;
          if (!isFuzzy) entry.isFuzzy = false;
          entry.sourceRank = Math.min(entry.sourceRank, rank);
          byId.set(record.id, duplicateIdx);
          continue;
        }
        const idx = deduped.length;
        deduped.push({ record, readerIndex, isFuzzy, sourceRank: rank });
        byId.set(record.id, idx);
        if (bucket) bucket.push(idx);
        else bySpatialKey.set(spatialKey, [idx]);
      }
    }

    const normalizedEntries: NormalizedLocation[] = deduped.map((e) => ({
      record: e.record,
      names: [e.record.name, ...e.record.aliases].map(normalize),
      context: normalize(e.record.context ?? ""),
      ...(e.record.address
        ? { parsedAddress: parseHouseNumber(e.record.address.houseNumber) }
        : {}),
    }));
    const exact = rankLocations(normalizedEntries, q, perReaderFilter);
    const exactIds = new Set(exact.map((r) => r.record.id));
    const fuzzyRemaining = deduped
      .filter((e) => !exactIds.has(e.record.id) && e.isFuzzy)
      .sort(
        (a, b) =>
          a.sourceRank - b.sourceRank ||
          fastCompare(normalize(a.record.name), normalize(b.record.name)) ||
          fastCompare(a.record.name, b.record.name) ||
          fastCompare(a.record.id, b.record.id),
      );
    const includeFuzzy =
      searchFilter?.fuzzy !== false &&
      q.length >= 3 &&
      fuzzyRemaining.length > 0 &&
      (exact.length === 0 ||
        (searchFilter?.fuzzy === true && exact.length < offset + effectiveLimit));
    const combinedRecords = includeFuzzy
      ? [...exact.map((r) => r.record), ...fuzzyRemaining.map((e) => e.record)]
      : exact.map((r) => r.record);
    const extraUnfetched = fulfilled.reduce(
      (sum, { result }) =>
        sum +
        (!includeFuzzy && result.fuzzy
          ? 0
          : Math.max(0, result.total - result.matches.length)),
      0,
    );
    const total = combinedRecords.length + extraUnfetched;
    const matches = combinedRecords.slice(offset, offset + effectiveLimit);
    return {
      matches,
      total,
      nextCursor:
        offset + effectiveLimit < combinedRecords.length
          ? `v3:${offset + effectiveLimit}`
          : null,
      ...(includeFuzzy ? { fuzzy: true } : {}),
      snapshot: this.reader.index.manifest.snapshot,
      cached: fulfilled.every(({ result }) => result.cached),
      scope:
        fulfilled.length > 1
          ? `Retained OSM data across ${fulfilled.length} selected extracts`
          : "Retained OSM data in this source extract",
    };
  }
  async reverse(
    point: Position,
    options?: ReverseOptions,
  ): Promise<ReverseResult> {
    if (this.readers.length === 1 && this.readers[0] === this.reader)
      return this.geocoder.reverse(point, options);

    options?.signal?.throwIfAborted();
    if (!validPosition(point))
      throw new Error("Invalid longitude/latitude coordinate");
    const limitMeters = options?.limitMeters ?? REVERSE_LIMIT_METERS;
    if (!Number.isFinite(limitMeters) || limitMeters <= 0 || limitMeters > 10000)
      throw new Error("Invalid reverse lookup radius");

    const capable = this.readers.filter((r) =>
      r.index.manifest.capabilities.includes("reverse-street"),
    );
    if (!capable.length)
      throw new Error(
        "This package has no geocoding data. Rebuild it with the current generator.",
      );
    const eligible = capable.filter(
      (r) => !r.options.purposes || r.options.purposes.includes("search"),
    );
    if (!eligible.length)
      throw new Error("Data purpose not enabled: search");

    const angular = limitMeters / 6371000;
    const dy = (angular * 180) / Math.PI;
    const cosLat = Math.max(0.01, Math.cos((point[1] * Math.PI) / 180));
    const dx =
      (Math.asin(Math.min(1, Math.sin(angular) / cosLat)) * 180) / Math.PI;
    const covering = eligible.filter((r) =>
      pointNearBounds(point, r.index.manifest.bounds, dx, dy),
    );
    if (!covering.length) {
      return {
        match: null,
        address: null,
        poi: null,
        building: null,
        adminBoundaries: [],
        requested: point,
        limitMeters,
        snapshot: this.reader.index.manifest.snapshot,
        cached: true,
        scope:
          eligible.length > 1
            ? `Retained OSM data across ${eligible.length} selected extracts`
            : "Retained OSM data in this source extract",
      };
    }

    const outcomes = await Promise.allSettled(
      covering.map(async (r) => {
        options?.signal?.throwIfAborted();
        return this.geocoderFor(r).reverse(point, options);
      }),
    );

    const fulfilled: ReverseResult[] = [];
    let firstError: unknown;
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") {
        fulfilled.push(outcome.value);
      } else {
        if (isFatalFederatedError(outcome.reason, options?.signal))
          throw outcome.reason;
        if (firstError === undefined) firstError = outcome.reason;
      }
    }
    if (!fulfilled.length) throw firstError;

    let match: ReverseResult["match"] = null;
    let address: ReverseLocationMatch | null = null;
    let poi: ReverseLocationMatch | null = null;
    let building: ReverseLocationMatch | null = null;
    for (const res of fulfilled) {
      if (
        res.match &&
        (!match ||
          res.match.distanceMeters < match.distanceMeters ||
          (res.match.distanceMeters === match.distanceMeters &&
            res.match.id < match.id))
      ) {
        match = res.match;
      }
      address = pickCloserLocation(address, res.address);
      poi = pickCloserLocation(poi, res.poi);
      building = pickCloserLocation(building, res.building);
    }

    return {
      match,
      address,
      poi,
      building,
      adminBoundaries: mergeAdminBoundaries(
        fulfilled.map((r) => r.adminBoundaries),
      ),
      requested: point,
      limitMeters,
      snapshot: this.reader.index.manifest.snapshot,
      cached: fulfilled.every((r) => r.cached),
      scope:
        fulfilled.length > 1
          ? `Retained OSM data across ${fulfilled.length} selected extracts`
          : "Retained OSM data in this source extract",
    };
  }
  async peak(
    options?: PeakOptions,
  ): Promise<Awaited<ReturnType<AtlasReader["highestPeak"]>>> {
    if (
      !options?.bounds &&
      this.readers.length === 1 &&
      this.readers[0] === this.reader
    )
      return this.reader.highestPeak();

    options?.signal?.throwIfAborted();
    const capable = this.readers.filter((r) =>
      r.index.manifest.capabilities.includes("peak-query"),
    );
    if (!capable.length)
      throw new Error("peak is not available in this package.");
    const eligible = capable.filter(
      (r) => !r.options.purposes || r.options.purposes.includes("queries"),
    );
    if (!eligible.length)
      throw new Error("Data purpose not enabled: queries");
    const targetReaders = options?.bounds
      ? eligible.filter((r) =>
          boundsOverlap(r.index.manifest.bounds, options.bounds!),
        )
      : eligible;
    if (!targetReaders.length) {
      return {
        peak: null,
        known: 0,
        unknown: 0,
        snapshot: this.reader.index.manifest.snapshot,
        scope:
          eligible.length > 1
            ? `Recorded peaks across ${eligible.length} selected extracts; known numeric elevations only`
            : "Recorded peaks in this source extract; known numeric elevations only",
      };
    }

    if (options?.bounds) {
      const [w, s, e, n] = options.bounds;
      const polygon: [number, number][] = [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
      ];
      const outcomes = await Promise.allSettled(
        targetReaders.map(async (r, readerIndex) => {
          options.signal?.throwIfAborted();
          const peaks = await selectedPeaks(r, polygon);
          return { readerIndex, peaks };
        }),
      );
      const collected: Array<{ readerIndex: number; peak: Peak }> = [];
      let succeeded = 0;
      let firstError: unknown;
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          succeeded++;
          for (const peak of outcome.value.peaks)
            collected.push({ readerIndex: outcome.value.readerIndex, peak });
        } else {
          if (isFatalFederatedError(outcome.reason, options.signal))
            throw outcome.reason;
          if (firstError === undefined) firstError = outcome.reason;
        }
      }
      if (!succeeded) throw firstError;
      const unique = dedupPeaks(collected);
      let best: Peak | null = null;
      let known = 0;
      let unknown = 0;
      for (const p of unique) {
        if (p.elevation !== null) {
          known++;
          best = betterPeak(best, p);
        } else {
          unknown++;
        }
      }
      return {
        peak: best,
        known,
        unknown,
        snapshot: this.reader.index.manifest.snapshot,
        scope:
          succeeded > 1
            ? `Recorded peaks across ${succeeded} selected extracts; known numeric elevations only`
            : "Recorded peaks in this source extract; known numeric elevations only",
      };
    }

    const outcomes = await Promise.allSettled(
      targetReaders.map(async (r, readerIndex) => {
        options?.signal?.throwIfAborted();
        const raw = JSON.parse(textDecoder.decode(await r.block("query/peaks")));
        const summary = peakSummary(raw);
        return {
          readerIndex,
          peaks: Array.isArray(raw) ? (raw as Peak[]) : null,
          summary,
        };
      }),
    );

    const unpagedItems: Array<{ readerIndex: number; peak: Peak }> = [];
    const pagedSummaries: Array<{
      peak: Peak | null;
      known: number;
      unknown: number;
    }> = [];
    let succeeded = 0;
    let firstError: unknown;
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") {
        succeeded++;
        if (outcome.value.peaks) {
          for (const peak of outcome.value.peaks)
            unpagedItems.push({ readerIndex: outcome.value.readerIndex, peak });
        } else {
          pagedSummaries.push(outcome.value.summary);
        }
      } else {
        if (isFatalFederatedError(outcome.reason, options?.signal))
          throw outcome.reason;
        if (firstError === undefined) firstError = outcome.reason;
      }
    }
    if (!succeeded) throw firstError;

    const uniqueUnpaged = dedupPeaks(unpagedItems);
    let best: Peak | null = null;
    let known = 0;
    let unknown = 0;
    for (const p of uniqueUnpaged) {
      if (p.elevation !== null) {
        known++;
        best = betterPeak(best, p);
      } else {
        unknown++;
      }
    }
    for (const s of pagedSummaries) {
      best = betterPeak(best, s.peak);
      known += s.known;
      unknown += s.unknown;
    }

    return {
      peak: best,
      known,
      unknown,
      snapshot: this.reader.index.manifest.snapshot,
      scope:
        succeeded > 1
          ? `Recorded peaks across ${succeeded} selected extracts; known numeric elevations only`
          : "Recorded peaks in this source extract; known numeric elevations only",
    };
  }
  query(q: FeatureQuery, signal?: AbortSignal) {
    return this.features.query(q, signal);
  }
  offline(s: Selection, progress?: (message: string) => void) {
    return extract(this.reader, s, progress);
  }
  destroy() {
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.clear();
    this.router.destroy();
    this.workspace.clear();
  }
}
export interface RemoteOperationsOptions {
  /** Optional per-request auth headers hook (e.g. Bearer or NIP-98). Never leaked across redirects. */
  getHeaders?: AuthHeadersProvider;
}
export class RemoteOperations {
  private adapter?: (path: string, init?: RequestInit) => Promise<Response>;
  private getHeaders?: AuthHeadersProvider;
  constructor(
    readonly url: string,
    readonly snapshot: string,
    adapterOrOptions?:
      | ((path: string, init?: RequestInit) => Promise<Response>)
      | RemoteOperationsOptions,
    options?: RemoteOperationsOptions | AuthHeadersProvider,
  ) {
    if (typeof adapterOrOptions === "function") {
      this.adapter = adapterOrOptions;
      this.getHeaders =
        typeof options === "function" ? options : options?.getHeaders;
    } else if (adapterOrOptions) {
      this.getHeaders = adapterOrOptions.getHeaders;
    } else if (options) {
      this.getHeaders =
        typeof options === "function" ? options : options.getHeaders;
    }
  }
  async request(path: string, init?: RequestInit): Promise<Response> {
    const targetUrl = `${this.url}${path}`;
    const method = (init?.method ?? "GET").toUpperCase();
    let mergedInit = init;
    if (this.getHeaders) {
      const extra = await this.getHeaders(targetUrl, method);
      init?.signal?.throwIfAborted();
      if (extra) {
        const headers = new Headers(init?.headers);
        let hasExtra = false;
        new Headers(extra).forEach((value, key) => {
          hasExtra = true;
          if (!headers.has(key)) headers.set(key, value);
        });
        if (hasExtra) {
          mergedInit = {
            ...init,
            headers,
            ...(this.adapter ? {} : { redirect: "error" as const }),
          };
        }
      }
    }
    return this.adapter
      ? this.adapter(path, mergedInit)
      : fetch(targetUrl, mergedInit);
  }
  async call<K extends Operation>(
    operation: K,
    input: OperationInputs[K],
    signal?: AbortSignal,
  ): Promise<{ result: OperationResults[K]; execution: Execution }> {
    const response = await this.request(`/${operation}`, {
      signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot: this.snapshot, input }),
    });
    if (!response.ok) {
      const error = await response
        .json()
        .catch(() => ({ error: `Server returned ${response.status}` }));
      throw new Error(error.error ?? `Server returned ${response.status}`);
    }
    if (response.headers.get("X-Atlas-Snapshot") !== this.snapshot)
      throw new Error(
        "Server returned a different map snapshot. Reopen the package.",
      );
    if (operation === "offline") {
      const blob = await response.blob();
      return {
        result: blob as OperationResults[K],
        execution: {
          side: "server",
          operation,
          computeMs: Number(response.headers.get("X-Atlas-Compute-Ms")),
          sourceBytes: Number(response.headers.get("X-Atlas-Source-Bytes")),
          responseBytes: blob.size,
        },
      };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const data = JSON.parse(new TextDecoder().decode(bytes)) as {
      result: OperationResults[K];
      execution: Execution;
    };
    if ((data.result as { snapshot?: string })?.snapshot !== this.snapshot)
      throw new Error("Operation result snapshot mismatch");
    return {
      ...data,
      execution: { ...data.execution, responseBytes: bytes.length },
    };
  }
  matrix(
    origins: Position[],
    destinations: Position[],
    profile: TransportMode = "walking",
    options?: { snapLimitMeters?: number; signal?: AbortSignal },
  ) {
    return this.call(
      "matrix",
      {
        origins,
        destinations,
        profile,
        ...(options?.snapLimitMeters !== undefined
          ? { snapLimitMeters: options.snapLimitMeters }
          : {}),
      },
      options?.signal,
    );
  }
}
