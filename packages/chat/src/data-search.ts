import type { FeatureCollection } from "geojson";
import type { AtlasReader } from "../../format/src/reader";
import { AtlasGeocoder, rankLocations } from "../../geocoding/src/index";
import { normalize, type Location } from "../../geocoding/src/model";
import type { GeometryResults } from "./geometry";
import { placeGeometry } from "./places";
import { canonical } from "./recipes";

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
  const searched: string[] = [];
  const omitted: string[] = [];
  const activeIndices: number[] = [];

  for (let i = 0; i < readers.length; i++) {
    const m = readers[i]!.index.manifest;
    if (!m.capabilities.includes("location-search")) {
      omitted.push(m.snapshot);
      continue;
    }
    searched.push(m.snapshot);
    activeIndices.push(i);
  }
  if (!searched.length) throw new Error("Selected maps have no search data");

  signal.throwIfAborted();
  const limit = input.limit ?? 8;
  const tagOpt = input.tag ? { tag: input.tag } : undefined;
  const perSource = await Promise.all(
    activeIndices.map(async (i) => {
      signal.throwIfAborted();
      const found = await geocoders[i]!.search(input.query, limit, tagOpt);
      return {
        snapshot: readers[i]!.index.manifest.snapshot,
        found,
      };
    }),
  );
  signal.throwIfAborted();

  const matches = new Map<string, Location>();
  const sourceMatchCounts: Array<{
    snapshot: string;
    total: number;
    returned: number;
  }> = [];

  for (const { snapshot, found } of perSource) {
    sourceMatchCounts.push({
      snapshot,
      total: found.total,
      returned: found.matches.length,
    });
    for (const r of found.matches) {
      const old = matches.get(r.id);
      if (old && canonical(old) !== canonical(r))
        throw new Error("Overlapping search sources disagree on " + r.id);
      matches.set(r.id, r);
    }
  }

  // Rank the union, rather than filling the final page from the first map.
  const rows = rankLocations(
    [...matches.values()].map((record) => ({
      record,
      names: [record.name, ...record.aliases].map(normalize),
      context: normalize(record.context ?? ""),
    })),
    normalize(input.query),
  )
    .slice(0, limit)
    .map(({ record: r }) => ({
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
    sourceMatchCounts,
    truncated:
      matches.size > rows.length ||
      sourceMatchCounts.some((s) => s.total > s.returned),
  };
}

export async function runSearchTool(
  readers: AtlasReader[],
  geocoders: AtlasGeocoder[],
  results: GeometryResults,
  input: SearchInput,
  signal: AbortSignal,
) {
  const { rows, searched, omitted, sourceMatchCounts, truncated } =
    await searchCandidates(readers, geocoders, input, signal);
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
) {
  const activeIndices: number[] = [];
  const snapshots: string[] = [];
  for (let i = 0; i < readers.length; i++) {
    if (!readers[i]!.index.manifest.capabilities.includes("reverse-street"))
      continue;
    snapshots.push(readers[i]!.index.manifest.snapshot);
    activeIndices.push(i);
  }
  if (!snapshots.length)
    throw new Error("Selected maps have no reverse-street data");

  signal.throwIfAborted();
  const responses = await Promise.all(
    activeIndices.map(async (i) => {
      signal.throwIfAborted();
      return geocoders[i]!.reverse(point);
    }),
  );
  signal.throwIfAborted();

  let nearest: {
    id: string;
    name: string | null;
    coordinates: [number, number];
    distanceMeters: number;
  } | null = null;
  for (const { match } of responses) {
    if (
      match &&
      (!nearest || match.distanceMeters < nearest.distanceMeters)
    ) {
      nearest = {
        id: match.id,
        name: match.name,
        coordinates: match.nearest,
        distanceMeters: match.distanceMeters,
      };
    }
  }
  return {
    match: nearest,
    snapshots,
    limitMeters: 1000,
    scope: "nearest retained street; not a house-number geocoder",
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
