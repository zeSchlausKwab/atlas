import type { FeatureCollection } from "geojson";
import {
  containingBoundaries,
  hasBoundaries,
} from "../../boundaries/src/index";
import type { AtlasReader } from "../../format/src/reader";
import {
  AtlasGeocoder,
  rankLocations,
  type ReverseBoundaryMatch,
  type ReverseLocationMatch,
} from "../../geocoding/src/index";
import {
  meters,
  normalize,
  parseHouseNumber,
  REVERSE_LIMIT_METERS,
  validPosition,
  type Location,
} from "../../geocoding/src/model";
import type { GeometryResults } from "./geometry";
import { placeGeometry } from "./places";

const DEDUP_METERS = 5;

function isFatalSearchError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (error.message.includes("Integrity check failed")) return true;
  if (error.message.includes("Invalid ")) return true;
  if (error.message.includes("Duplicate search identity")) return true;
  if (error.message.includes("Package changed")) return true;
  return false;
}

function locationRichness(record: Location): number {
  return (
    Object.keys(record.tags ?? {}).length * 2 +
    record.aliases.length +
    (record.address ? 3 : 0) +
    (record.context ? 1 : 0)
  );
}

function fastCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

export interface SearchInput {
  query: string;
  limit?: number;
  tag?: { key: string; value: string };
}

export async function searchCandidates(
  readers: AtlasReader[],
  geocoders: AtlasGeocoder[],
  input: SearchInput,
  signal: AbortSignal,
) {
  const capableIndices: number[] = [];
  const activeIndices: number[] = [];
  const omitted: string[] = [];

  for (let i = 0; i < readers.length; i++) {
    const reader = readers[i]!;
    const m = reader.index.manifest;
    if (!m.capabilities.includes("location-search")) {
      omitted.push(m.snapshot);
      continue;
    }
    capableIndices.push(i);
    if (reader.options.purposes && !reader.options.purposes.includes("search")) {
      omitted.push(m.snapshot);
      continue;
    }
    activeIndices.push(i);
  }
  if (!capableIndices.length)
    throw new Error("Selected maps have no search data");
  if (!activeIndices.length)
    throw new Error("Data purpose not enabled: search");

  signal.throwIfAborted();
  const limit = input.limit ?? 8;
  const perSourceLimit =
    activeIndices.length > 1 ? Math.min(30, Math.max(limit, 15)) : limit;
  const filterOpt = {
    ...(input.tag ? { tag: input.tag } : {}),
    signal,
  };
  const outcomes = await Promise.allSettled(
    activeIndices.map(async (i) => {
      signal.throwIfAborted();
      const found = await geocoders[i]!.search(
        input.query,
        perSourceLimit,
        filterOpt,
      );
      return {
        readerIndex: i,
        snapshot: readers[i]!.index.manifest.snapshot,
        found,
      };
    }),
  );
  signal.throwIfAborted();

  const perSource: Array<{
    readerIndex: number;
    snapshot: string;
    found: Awaited<ReturnType<AtlasGeocoder["search"]>>;
  }> = [];
  const omittedReasons: Array<{ snapshot: string; reason: string }> = [];
  let firstError: unknown;
  for (let idx = 0; idx < outcomes.length; idx++) {
    const outcome = outcomes[idx]!;
    const readerIndex = activeIndices[idx]!;
    if (outcome.status === "fulfilled") {
      perSource.push(outcome.value);
    } else {
      if (isFatalSearchError(outcome.reason, signal)) throw outcome.reason;
      const snapshot = readers[readerIndex]!.index.manifest.snapshot;
      omitted.push(snapshot);
      omittedReasons.push({
        snapshot,
        reason:
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
      });
      if (firstError === undefined) firstError = outcome.reason;
    }
  }
  if (!perSource.length) throw firstError;

  const searched = perSource.map((s) => s.snapshot);
  const deduped: Array<{
    record: Location;
    readerIndex: number;
    isFuzzy: boolean;
    sourceRank: number;
  }> = [];
  const byId = new Map<string, number>();
  const bySpatialKey = new Map<string, number[]>();
  const sourceMatchCounts: Array<{
    snapshot: string;
    total: number;
    returned: number;
  }> = [];

  for (const { readerIndex, snapshot, found } of perSource) {
    sourceMatchCounts.push({
      snapshot,
      total: found.total,
      returned: found.matches.length,
    });
    const isFuzzy = found.fuzzy === true;
    for (let rank = 0; rank < found.matches.length; rank++) {
      const r = found.matches[rank]!;
      const existingIdx = byId.get(r.id);
      if (existingIdx !== undefined) {
        const entry = deduped[existingIdx]!;
        if (locationRichness(r) > locationRichness(entry.record))
          entry.record = r;
        if (!isFuzzy) entry.isFuzzy = false;
        entry.sourceRank = Math.min(entry.sourceRank, rank);
        continue;
      }
      const normName = normalize(r.name);
      const house = normalize(r.address?.houseNumber ?? "");
      const spatialKey = `${r.kind}\0${normName}\0${r.category}\0${house}`;
      const bucket = bySpatialKey.get(spatialKey);
      let duplicateIdx: number | undefined;
      if (bucket) {
        for (const idx of bucket) {
          const entry = deduped[idx]!;
          if (
            entry.readerIndex !== readerIndex &&
            meters(entry.record.coordinates, r.coordinates) <= DEDUP_METERS
          ) {
            duplicateIdx = idx;
            break;
          }
        }
      }
      if (duplicateIdx !== undefined) {
        const entry = deduped[duplicateIdx]!;
        if (locationRichness(r) > locationRichness(entry.record))
          entry.record = r;
        if (!isFuzzy) entry.isFuzzy = false;
        entry.sourceRank = Math.min(entry.sourceRank, rank);
        byId.set(r.id, duplicateIdx);
        continue;
      }
      const idx = deduped.length;
      deduped.push({ record: r, readerIndex, isFuzzy, sourceRank: rank });
      byId.set(r.id, idx);
      if (bucket) bucket.push(idx);
      else bySpatialKey.set(spatialKey, [idx]);
    }
  }

  // Rank the union, rather than filling the final page from the first map.
  const q = normalize(input.query);
  const exact = rankLocations(
    deduped.map(({ record }) => ({
      record,
      names: [record.name, ...record.aliases].map(normalize),
      context: normalize(record.context ?? ""),
      ...(record.address
        ? { parsedAddress: parseHouseNumber(record.address.houseNumber) }
        : {}),
    })),
    q,
    input.tag ? { tag: input.tag } : undefined,
  );
  const rankedRecords =
    exact.length > 0
      ? exact.map((e) => e.record)
      : deduped
          .filter((e) => e.isFuzzy)
          .sort(
            (a, b) =>
              a.sourceRank - b.sourceRank ||
              fastCompare(normalize(a.record.name), normalize(b.record.name)) ||
              fastCompare(a.record.name, b.record.name) ||
              fastCompare(a.record.id, b.record.id),
          )
          .map((e) => e.record);

  const rows = rankedRecords.slice(0, limit).map((r) => ({
    id: r.id,
    name: r.name,
    coordinates: r.coordinates,
    kind: r.kind,
    category: r.category,
    address: r.address ?? null,
    context: r.context ?? null,
    tags: r.tags ?? {},
  }));

  return {
    rows,
    searched,
    omitted,
    omittedReasons,
    sourceMatchCounts,
    truncated:
      rankedRecords.length > rows.length ||
      sourceMatchCounts.some((s) => s.total > s.returned) ||
      perSource.some((s) => s.found.broad === true),
  };
}

export async function runSearchTool(
  readers: AtlasReader[],
  geocoders: AtlasGeocoder[],
  results: GeometryResults,
  input: SearchInput,
  signal: AbortSignal,
) {
  const {
    rows,
    searched,
    omitted,
    omittedReasons,
    sourceMatchCounts,
    truncated,
  } = await searchCandidates(readers, geocoders, input, signal);
  const fc: FeatureCollection = {
    type: "FeatureCollection",
    features: rows.map((r) => ({
      type: "Feature",
      id: r.id as string,
      geometry: { type: "Point", coordinates: r.coordinates as number[] },
      properties: { ...r, coordinates: undefined },
    })),
  };
  return {
    ...results.save(fc, {
      operation: "search",
      query: input.query,
      tag: input.tag ?? null,
      snapshots: searched,
      scope: "retained-source-data",
      omittedSources: omitted,
      ...(omittedReasons.length ? { omittedReasons } : {}),
    }),
    matches: rows,
    sourceMatchCounts,
    truncated,
    note: "Candidates ranked across all selected maps, independent of the viewport. Points and their bounds are not place boundaries. Use place_geometry for retained footprints. Candidates may be truncated by source indexes.",
  };
}

export async function runReverseTool(
  readers: AtlasReader[],
  geocoders: AtlasGeocoder[],
  point: [number, number],
  signal: AbortSignal,
  limitMeters: number = REVERSE_LIMIT_METERS,
) {
  signal.throwIfAborted();
  if (!validPosition(point))
    throw new Error("Invalid longitude/latitude coordinate");
  if (!Number.isFinite(limitMeters) || limitMeters <= 0 || limitMeters > 10000)
    throw new Error("Invalid reverse lookup radius");

  const capableIndices: number[] = [];
  const activeIndices: number[] = [];
  for (let i = 0; i < readers.length; i++) {
    const reader = readers[i]!;
    if (!reader.index.manifest.capabilities.includes("reverse-street"))
      continue;
    capableIndices.push(i);
    if (reader.options.purposes && !reader.options.purposes.includes("search"))
      continue;
    activeIndices.push(i);
  }
  if (!capableIndices.length)
    throw new Error("Selected maps have no reverse-street data");
  if (!activeIndices.length)
    throw new Error("Data purpose not enabled: search");

  const angular = limitMeters / 6371000;
  const dy = (angular * 180) / Math.PI;
  const cosLat = Math.max(0.01, Math.cos((point[1] * Math.PI) / 180));
  const dx =
    (Math.asin(Math.min(1, Math.sin(angular) / cosLat)) * 180) / Math.PI;
  const coveringIndices = activeIndices.filter((i) => {
    const b = readers[i]!.index.manifest.bounds;
    return (
      point[0] >= b[0] - dx &&
      point[0] <= b[2] + dx &&
      point[1] >= b[1] - dy &&
      point[1] <= b[3] + dy
    );
  });

  if (!coveringIndices.length) {
    return {
      match: null,
      snapshots: activeIndices.map((i) => readers[i]!.index.manifest.snapshot),
      limitMeters,
      scope: "nearest retained street; not a house-number geocoder",
    };
  }

  signal.throwIfAborted();
  const outcomes = await Promise.allSettled(
    coveringIndices.map(async (i) => {
      signal.throwIfAborted();
      const response = await geocoders[i]!.reverse(point, {
        limitMeters,
        signal,
      });
      return {
        snapshot: readers[i]!.index.manifest.snapshot,
        response,
      };
    }),
  );
  signal.throwIfAborted();

  const fulfilled: Array<{
    snapshot: string;
    response: Awaited<ReturnType<AtlasGeocoder["reverse"]>>;
  }> = [];
  let firstError: unknown;
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      fulfilled.push(outcome.value);
    } else {
      if (isFatalSearchError(outcome.reason, signal)) throw outcome.reason;
      if (firstError === undefined) firstError = outcome.reason;
    }
  }
  if (!fulfilled.length) throw firstError;

  let nearest: {
    id: string;
    name: string | null;
    coordinates: [number, number];
    distanceMeters: number;
  } | null = null;
  let address: ReverseLocationMatch | null = null;
  let poi: ReverseLocationMatch | null = null;
  let building: ReverseLocationMatch | null = null;
  for (const { response } of fulfilled) {
    const { match } = response;
    if (
      match &&
      (!nearest ||
        match.distanceMeters < nearest.distanceMeters ||
        (match.distanceMeters === nearest.distanceMeters &&
          match.id < nearest.id))
    ) {
      nearest = {
        id: match.id,
        name: match.name,
        coordinates: match.nearest,
        distanceMeters: match.distanceMeters,
      };
    }
    address = pickCloserLocation(address, response.address);
    poi = pickCloserLocation(poi, response.poi);
    building = pickCloserLocation(building, response.building);
  }
  const adminBoundaries = mergeAdminBoundaries(
    fulfilled.map((f) => f.response.adminBoundaries),
  );
  return {
    match: nearest,
    ...(address ? { address } : {}),
    ...(poi ? { poi } : {}),
    ...(building ? { building } : {}),
    ...(adminBoundaries.length ? { adminBoundaries } : {}),
    snapshots: fulfilled.map((f) => f.snapshot),
    limitMeters,
    scope: "nearest retained street; not a house-number geocoder",
  };
}

/**
 * V2 one-shot point inspection (upgraded reverse): queries nearest street, address, POI,
 * building, and containing administrative boundaries across all covering maps in parallel.
 */
export async function runInspectLocationTool(
  readers: AtlasReader[],
  geocoders: AtlasGeocoder[],
  input: { point: [number, number]; limitMeters?: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const point = input.point;
  const limitMeters = input.limitMeters ?? REVERSE_LIMIT_METERS;
  if (!validPosition(point))
    throw new Error("Invalid longitude/latitude coordinate");
  if (!Number.isFinite(limitMeters) || limitMeters <= 0 || limitMeters > 10000)
    throw new Error("Invalid inspect_location radius");

  const reverseActive = new Set<number>();
  let anyReverseCapable = false;
  let anyBoundaryCapable = false;
  const boundaryExtraIndices: number[] = [];

  for (let i = 0; i < readers.length; i++) {
    const reader = readers[i]!;
    const caps = reader.index.manifest.capabilities;
    const hasRev = caps.includes("reverse-street");
    const hasBnd = hasBoundaries(reader);
    if (hasRev) anyReverseCapable = true;
    if (hasBnd) anyBoundaryCapable = true;

    const searchAllowed =
      !reader.options.purposes || reader.options.purposes.includes("search");
    const featuresAllowed =
      !reader.options.purposes || reader.options.purposes.includes("features");

    if (hasRev && searchAllowed) {
      reverseActive.add(i);
    } else if (hasBnd && featuresAllowed) {
      const b = reader.index.manifest.bounds;
      if (
        point[0] >= b[0] &&
        point[0] <= b[2] &&
        point[1] >= b[1] &&
        point[1] <= b[3]
      ) {
        boundaryExtraIndices.push(i);
      }
    }
  }

  if (!anyReverseCapable && !anyBoundaryCapable)
    throw new Error(
      "Selected maps have neither reverse-street nor administrative boundary data",
    );
  if (reverseActive.size === 0 && boundaryExtraIndices.length === 0) {
    // Either purposes are disabled or the point falls outside boundary-only maps.
    const anyBoundaryEnabled = readers.some(
      (r) =>
        hasBoundaries(r) &&
        (!r.options.purposes || r.options.purposes.includes("features")),
    );
    if (!anyBoundaryEnabled) {
      throw new Error(
        anyReverseCapable
          ? "Data purpose not enabled: search"
          : "Data purpose not enabled: features",
      );
    }
    return {
      point,
      street: null,
      match: null,
      address: null,
      poi: null,
      building: null,
      adminBoundaries: [],
      snapshots: readers
        .filter((r) => hasBoundaries(r))
        .map((r) => r.index.manifest.snapshot),
      limitMeters,
      scope:
        "nearest retained street, address, POI, building, and containing administrative boundaries",
    };
  }

  const [revResult, extraBoundaryResults] = await Promise.all([
    reverseActive.size > 0
      ? runReverseTool(readers, geocoders, point, signal, limitMeters)
      : Promise.resolve(null),
    Promise.allSettled(
      boundaryExtraIndices.map(async (i) => {
        signal.throwIfAborted();
        const reader = readers[i]!;
        const found = await containingBoundaries(reader, point, signal);
        return {
          snapshot: reader.index.manifest.snapshot,
          boundaries: found.features.map(
            (f): ReverseBoundaryMatch => ({
              id: f.id,
              name: f.properties.name,
              ...(f.properties.tags.admin_level
                ? { adminLevel: f.properties.tags.admin_level }
                : {}),
              tags: f.properties.tags,
            }),
          ),
        };
      }),
    ),
  ]);
  signal.throwIfAborted();

  const extraLists: Array<ReverseBoundaryMatch[] | undefined> = [];
  const snapshots = new Set<string>(revResult?.snapshots ?? []);
  for (const outcome of extraBoundaryResults) {
    if (outcome.status === "fulfilled") {
      snapshots.add(outcome.value.snapshot);
      extraLists.push(outcome.value.boundaries);
    } else if (isFatalSearchError(outcome.reason, signal)) {
      throw outcome.reason;
    }
  }

  const adminBoundaries = mergeAdminBoundaries([
    revResult?.adminBoundaries,
    ...extraLists,
  ]);
  const street = revResult?.match ?? null;
  return {
    point,
    street,
    match: street,
    address: revResult?.address ?? null,
    poi: revResult?.poi ?? null,
    building: revResult?.building ?? null,
    adminBoundaries,
    snapshots: [...snapshots],
    limitMeters,
    scope:
      "nearest retained street, address, POI, building, and containing administrative boundaries",
  };
}

export async function runPlaceGeometryTool(
  readers: AtlasReader[],
  results: GeometryResults,
  input: {
    result: string;
    id: string;
    family?: "land" | "water" | "buildings" | "boundaries";
  },
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const saved = results.get(input.result);
  if (!["search", "boundary_search"].includes(String(saved.meta.operation)))
    throw new Error("Pass a search result reference to place_geometry");
  const chosen = saved.collection.features.find((f) => f.id === input.id);
  if (!chosen || chosen.geometry.type !== "Point")
    throw new Error("Choose an ID returned by this search");
  const located = await placeGeometry(
    readers,
    chosen,
    input.family ?? "land",
    signal,
    progress,
  );
  return {
    ...results.save(located.collection, {
      operation: "place_geometry",
      input: saved.meta,
      sourceId: input.id,
      scope: "retained-source-data",
      ...located.meta,
    }),
    ...located.meta,
  };
}
