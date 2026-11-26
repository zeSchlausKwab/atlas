import { expect, test } from "bun:test";
import type { FeatureCollection, Point } from "geojson";
import {
  addressesFromSheet,
  geocodeAddresses,
  routeWaypoints,
  waypointSpecs,
} from "../apps/web/src/chat/waypoints";
import { parseSpreadsheet } from "../apps/web/src/chat/parse-spreadsheet";
import type { Position, RouteResult } from "../packages/routing/src/index";
const quiet = () => {};
const signal = new AbortController().signal;
const candidate = (
  id: string,
  lon: number,
  postcode = "1060",
  number = "4/2",
) => ({
  id,
  kind: "address" as const,
  coordinates: [lon, 48.2] as Position,
  address: {
    street: "Teststraße",
    houseNumber: number,
    city: "Wien",
    postcode,
    source: "osm-explicit" as const,
  },
});
test("independent postal lookup preserves keys, duplicates and exceptions and exposes site uncertainty", async () => {
  let calls = 0;
  const item = {
    address: " TESTSTRASSE ",
    houseNumber: "4/2",
    postcode: "1060",
    city: "Wien",
    key: "ID-A",
  };
  const run = (long: number, max: number) =>
    geocodeAddresses(
      [
        item,
        { ...item, key: "ID-B" },
        { ...item, key: "ID-C", houseNumber: "4-2" },
      ],
      max,
      async () => {
        calls++;
        return {
          matches: [candidate("z", 16.35), candidate("a", long)],
          truncated: false,
        };
      },
      signal,
      quiet,
    );
  const a = await run(16.3501, 30);
  expect(calls).toBe(2);
  expect(a.matched).toBe(2);
  expect(a.collection.features.map((f) => f.properties?.key)).toEqual([
    "ID-A",
    "ID-B",
  ]);
  expect(a.collection.features[0]?.properties).toMatchObject({
    sourceId: "a",
    candidateCount: 2,
    spreadMeters: 7,
  });
  expect(a.exceptions).toMatchObject([
    { key: "ID-C", reason: "No exact address match" },
  ]);
  expect((await run(16.351, 30)).matched).toBe(0);
  expect((await run(16.3501, 0)).matched).toBe(0);
  for (const [matches, truncated] of [
    [[candidate("wrong", 16.35, "1090")], false],
    [[candidate("incomplete", 16.35)], true],
  ] as const) {
    const r = await geocodeAddresses(
      [item],
      30,
      async () => ({ matches: [...matches], truncated }),
      signal,
      quiet,
    );
    expect(r.matched).toBe(0);
  }
});
test("batch routing honors supplied point order, repeated coordinates, open ends, gaps and cancellation", async () => {
  const coords: Position[] = [
    [16.32, 48.2],
    [16.35, 48.21],
    [16.35, 48.21],
    [16.31, 48.22],
  ];
  const points: FeatureCollection<Point> = {
    type: "FeatureCollection",
    features: coords.map((coordinates, i) => ({
      type: "Feature",
      properties: { key: ["k", "z", "a", "r"][i] },
      geometry: { type: "Point", coordinates },
    })),
  };
  const legs: Position[][] = [];
  const route = async (a: Position, b: Position): Promise<RouteResult> => {
    legs.push([a, b]);
    const base = {
      snapshot: "s",
      computeMs: 0,
      graphCached: true,
      graphBytes: 0,
    };
    if (a === coords[2]) return { ...base, status: "budget-exceeded" };
    return {
      ...base,
      status: "found",
      coordinates: [a, b],
      meters: 100,
      seconds: 15,
      visited: 2,
      wayIds: [],
      start: { coordinates: a, distanceMeters: 6, wayId: "1" },
      end: { coordinates: b, distanceMeters: 7, wayId: "2" },
    };
  };
  const r = await routeWaypoints(points, true, route, signal, quiet);
  expect(legs).toEqual([
    [coords[0], coords[1]],
    [coords[2], coords[3]],
    [coords[3], coords[0]],
  ]);
  expect(r).toMatchObject({
    routedLegs: 3,
    estimatedSeconds: 30,
    routedMeters: 200,
    maxSnapMeters: 7,
    missing: [{ from: 3, to: 4 }],
  });
  expect(
    r.collection.features
      .filter((f) => f.geometry.type === "Point")
      .map((f) => f.properties?.key),
  ).toEqual(["k", "z", "a", "r"]);
  expect(
    (await routeWaypoints(points, false, route, signal, quiet)).routedMeters,
  ).toBe(100);
  legs.length = 0;
  const custom = await routeWaypoints(
    points,
    false,
    route,
    signal,
    quiet,
    [3, 0, 1],
  );
  expect(legs).toEqual([
    [coords[3], coords[0]],
    [coords[0], coords[1]],
  ]);
  expect(custom.routedLegs).toBe(2);
  await expect(
    routeWaypoints(points, false, route, signal, quiet, [0, 7]),
  ).rejects.toThrow("outside");
  await expect(
    routeWaypoints(points, true, route, AbortSignal.abort(), quiet),
  ).rejects.toThrow();
  await expect(
    routeWaypoints(
      { type: "FeatureCollection", features: [] },
      true,
      route,
      signal,
      quiet,
    ),
  ).rejects.toThrow("2–100");
});
test("messy demonstration files agree and carry only address inputs and business fields", async () => {
  const tables = await Promise.all(
    ["xlsx", "csv"].map(async (ext) => {
      const file = "examples/delivery/vienna-dispatch-messy." + ext;
      return parseSpreadsheet(
        file,
        new Uint8Array(await Bun.file(file).arrayBuffer()),
      ).table!;
    }),
  );
  expect(tables[0]!.rows).toEqual(tables[1]!.rows);
  const sheet = tables[0]!;
  expect(sheet.columns).toEqual([
    "Bezirk / PLZ",
    "Stiege · Hinweis",
    "Beleg",
    "Haus-Nr.",
    "Sendungen",
    "Straßenangabe",
    "Ort",
  ]);
  const records = addressesFromSheet(sheet, {
    address: "Straßenangabe",
    houseNumber: "Haus-Nr.",
    city: "Ort",
    postcode: "Bezirk / PLZ",
    key: "Beleg",
  });
  expect(new Set(records.map((r) => r.key)).size).toBe(36);
  expect(records.filter((r) => !r.houseNumber)).toHaveLength(1);
  expect(records.filter((r) => r.postcode === "9999")).toHaveLength(1);
  expect(records[0]!.key).not.toBe("DFPMNB");
  expect(() => addressesFromSheet(sheet, { address: "invented" })).toThrow(
    "Unknown worksheet column",
  );
  expect(waypointSpecs.map((x) => x[0])).toEqual([
    "geocode_addresses",
    "route_waypoints",
  ]);
});
