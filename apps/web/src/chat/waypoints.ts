import { objectSchema } from "../../../../packages/operations/src/registry";
import type { Feature, FeatureCollection, Point } from "geojson";
import type { Location } from "../../../../packages/geocoding/src/model";
import { meters } from "../../../../packages/geocoding/src/model";
import type {
  Position,
  RouteResult,
} from "../../../../packages/routing/src/index";
import type { ChatSheet } from "./spreadsheet";

export type SpatialUpdate = { point: Position } | { line: Position[] };
export type WaypointProgress = (message: string, update?: SpatialUpdate) => void;

export interface AddressInput {
  key?: string;
  address: string;
  houseNumber?: string;
  postcode?: string;
  city?: string;
  row?: number;
}
export type AddressColumns = Partial<
  Record<Exclude<keyof AddressInput, "row">, string>
> & { address: string };
export function addressesFromSheet(
  sheet: ChatSheet,
  columns: AddressColumns,
): AddressInput[] {
  const mapping = Object.entries(columns).map(([field, header]) => {
    const index = sheet.columns.indexOf(header);
    if (index < 0) throw Error("Unknown worksheet column: " + header);
    return { field, index };
  });
  return sheet.rows.map(({ number, values }) => {
    const item: AddressInput = { row: number, address: "" };
    for (const { field, index } of mapping)
      item[field as keyof AddressColumns] = values[index] ?? "";
    return item;
  });
}

// Keep house-number separators: 4/2 and 4-2 can denote different addresses.
const canonical = (s = "") =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll("ß", "ss")
    .replace(/[.,\s]+/gu, " ")
    .trim();
type Candidate = Pick<Location, "id" | "kind" | "coordinates"> & {
  address?: Location["address"] | null;
};
type Search = (
  query: string,
) => Promise<{ matches: Candidate[]; truncated: boolean }>;

export async function geocodeAddresses(
  items: AddressInput[],
  tolerance: number,
  search: Search,
  signal: AbortSignal,
  progress: WaypointProgress,
  batchId: string = crypto.randomUUID(),
) {
  if (!items.length || items.length > 500)
    throw Error("Choose 1–500 address records.");
  const collection: FeatureCollection<Point> = {
    type: "FeatureCollection",
    features: [],
  };
  const exceptions: {
    key: string;
    row?: number;
    address: string;
    reason: string;
  }[] = [];
  const cache = new Map<string, Awaited<ReturnType<Search>>>();
  for (const [index, item] of items.entries()) {
    signal.throwIfAborted();
    const street = [item.address, item.houseNumber]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/gu, " ")
      .trim();
    const key = item.key?.trim() || String(item.row ?? index + 1);
    const receipt = { key, row: item.row, address: street };
    if (
      item.houseNumber !== undefined &&
      !item.houseNumber.trim() &&
      !/\p{N}/u.test(street)
    ) {
      exceptions.push({ ...receipt, reason: "Missing house number" });
      continue;
    }
    const query = [street, item.postcode, item.city]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (
      !item.address.trim() ||
      !street ||
      query.length < 2 ||
      query.length > 120
    ) {
      exceptions.push({ ...receipt, reason: "Incomplete or overlong address" });
      continue;
    }
    progress("Looking up address " + (index + 1) + " of " + items.length);
    const cacheKey = canonical(query);
    let found = cache.get(cacheKey);
    if (!found) {
      found = await search(query);
      signal.throwIfAborted();
      cache.set(cacheKey, found);
    }
    const hits = found.matches.filter(
      ({ address: a }) =>
        a?.houseNumber &&
        canonical([a.street ?? a.place, a.houseNumber].join(" ")) ===
          canonical(street) &&
        (!item.postcode ||
          canonical(a.postcode) === canonical(item.postcode)) &&
        (!item.city || canonical(a.city) === canonical(item.city)),
    );
    if (found.truncated || !hits.length) {
      exceptions.push({
        ...receipt,
        reason: found.truncated
          ? "Incomplete candidate list"
          : "No exact address match",
      });
      continue;
    }
    const identity = (h: Candidate) => [
      h.address?.country,
      h.address?.postcode,
      h.address?.city,
    ];
    // Missing context on a record is common. Conflicting known values denote different sites.
    const conflict = [0, 1, 2].some(
      (i) =>
        new Set(hits.map((h) => canonical(identity(h)[i])).filter(Boolean))
          .size > 1,
    );
    let spread = 0;
    for (let i = 0; i < hits.length; i++)
      for (let j = 0; j < i; j++)
        spread = Math.max(
          spread,
          meters(hits[i]!.coordinates, hits[j]!.coordinates),
        );
    if (conflict || spread > tolerance) {
      exceptions.push({
        ...receipt,
        reason: "Multiple locations for this address",
      });
      continue;
    }
    // Prefer an explicit address point, then a stable source ID. Never invent a midpoint.
    const candidate = hits.sort(
      (a, b) =>
        Number(b.kind === "address") - Number(a.kind === "address") ||
        a.id.localeCompare(b.id),
    )[0]!;
    progress(`Matched ${collection.features.length + 1} · ${index + 1}/${items.length} addresses checked`, { point: candidate.coordinates });
    collection.features.push({
      type: "Feature",
      id: batchId + ":" + (item.row ?? index + 1),
      geometry: { type: "Point", coordinates: candidate.coordinates },
      properties: {
        ...receipt,
        postcode: candidate.address?.postcode,
        city: candidate.address?.city,
        sourceId: candidate.id,
        candidateCount: hits.length,
        spreadMeters: Math.round(spread),
      },
    });
  }
  return {
    collection,
    inputCount: items.length,
    matched: collection.features.length,
    exceptions,
    siteToleranceMeters: tolerance,
  };
}

export async function routeWaypoints(
  points: FeatureCollection,
  closed: boolean,
  route: (a: Position, b: Position) => Promise<RouteResult>,
  signal: AbortSignal,
  progress: WaypointProgress,
  order?: number[],
) {
  if (order) {
    if (
      order.some(
        (i) => !Number.isInteger(i) || i < 0 || i >= points.features.length,
      )
    )
      throw Error(
        "Waypoint order contains a position outside the source result.",
      );
    points = {
      type: "FeatureCollection",
      features: order.map((i) => points.features[i]!),
    };
  }
  if (
    points.features.length < 2 ||
    points.features.length > 100 ||
    !points.features.every(
      (f) =>
        f.geometry.type === "Point" &&
        f.geometry.coordinates.length >= 2 &&
        Number.isFinite(f.geometry.coordinates[0]) &&
        Math.abs(f.geometry.coordinates[0]!) <= 180 &&
        Number.isFinite(f.geometry.coordinates[1]) &&
        Math.abs(f.geometry.coordinates[1]!) <= 85.05113,
    )
  )
    throw Error("Use an ordered result of 2–100 geographic point features.");
  const stops = points.features as Feature<Point>[];
  const lines: Feature[] = [];
  const missing: { from: number; to: number; reason: string }[] = [];
  let routedMeters = 0,
    estimatedSeconds: number | null = 0,
    routedLegs = 0,
    maxSnapMeters = 0;
  const legCount = closed ? stops.length : stops.length - 1;
  for (let i = 0; i < legCount; i++) {
    signal.throwIfAborted();
    const next = (i + 1) % stops.length;
    const a = stops[i]!.geometry.coordinates as Position,
      b = stops[next]!.geometry.coordinates as Position;
    progress("Routing leg " + (i + 1) + " of " + legCount);
    if (a[0] === b[0] && a[1] === b[1]) {
      routedLegs++;
      continue;
    }
    const leg = await route(a, b);
    signal.throwIfAborted();
    if (leg.status !== "found") {
      missing.push({ from: i + 1, to: next + 1, reason: leg.status });
      continue;
    }
    routedLegs++;
    routedMeters += leg.meters;
    estimatedSeconds =
      estimatedSeconds === null || leg.seconds === undefined
        ? null
        : estimatedSeconds + leg.seconds;
    maxSnapMeters = Math.max(
      maxSnapMeters,
      leg.start.distanceMeters,
      leg.end.distanceMeters,
    );
    progress(`Measured ${routedLegs}/${legCount} legs · ${(routedMeters / 1000).toFixed(1)} km`, { line: leg.coordinates });
    lines.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: leg.coordinates },
      properties: {
        from: i + 1,
        to: next + 1,
        meters: leg.meters,
        seconds: leg.seconds,
      },
    });
  }
  const collection: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      ...lines,
      ...stops.map((f, i) => ({
        ...f,
        properties: { ...f.properties, visit: i + 1 },
      })),
    ],
  };
  return {
    collection,
    status: missing.length ? "partial" : "complete",
    stops: stops.length,
    closed,
    routedLegs,
    missing,
    routedMeters: Math.round(routedMeters),
    estimatedSeconds:
      estimatedSeconds === null ? null : Math.round(estimatedSeconds),
    maxSnapMeters: Math.round(maxSnapMeters),
  };
}

const text = { type: "string", minLength: 1, maxLength: 120 };
const fields = {
  key: text,
  address: text,
  houseNumber: text,
  city: text,
  postcode: text,
};
export const waypointSpecs: Array<[string, string, Record<string, unknown>]> = [
  [
    "geocode_addresses",
    "Resolve postal addresses to mapped points without routing or drawing. For a worksheet, pass sheet and columns mapping key, address, houseNumber, postcode and city to the available original headers. For addresses provided directly in conversation, supply records. Address may be a street plus house number, or just the street with houseNumber separately. Every row is accounted for. Returns a point result with properties key, row, address, city, postcode, sourceId, candidateCount, spreadMeters and a list of unresolved rows. Exact postal matches within siteToleranceMeters (default 30 m) can share a site; use 0 for identical coordinates only. Keep the default for an unspecified tolerance; changing acceptance criteria is a different analysis. A missing postcode or city does not conflict with a known value; a uniquely matched record supplies these fields in its point properties. Exceptions stay separate from verified points.",
    objectSchema(
      {
        records: {
          type: "array",
          items: objectSchema(fields, ["address"]),
          minItems: 1,
          maxItems: 500,
        },
        sheet: text,
        columns: objectSchema(fields, ["address"]),
        siteToleranceMeters: { type: "number", minimum: 0, maximum: 100 },
      },
      [],
    ),
  ],
  [
    "route_waypoints",
    "Measure the network path through an ordered GeoJSON Point result (2–100 points). Use feature order, or pass order as a list of zero-based feature positions in the source result to select and sequence verified coordinates. Supply the travel profile and close=true to return to the first point. Returns a result containing successful road lines and original points with a 1-based visit property, measured totals, and any missing legs. Distinct co-located records can be retained. Does not sort, schedule or draw.",
    objectSchema(
      {
        result: text,
        profile: { enum: ["walking", "cycling", "driving"] },
        close: { type: "boolean" },
        order: {
          type: "array",
          items: { type: "integer", minimum: 0 },
          minItems: 2,
          maxItems: 100,
        },
      },
      ["result", "profile", "close"],
    ),
  ],
];
