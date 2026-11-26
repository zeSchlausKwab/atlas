import { expect, test } from "bun:test";
import {
  cacheCoverage,
  cacheDetailView,
} from "../packages/renderer/src/cache-coverage";
import { ChatActivity } from "../apps/web/src/chat/activity";
import {
  measureStreets,
  streetAnchor,
} from "../packages/chat/src/street-pattern";
import type { LineString } from "geojson";

test("child inspection caps zoom, counts persisted payloads and localizes unknown directory pages", () => {
  const requested: number[] = [];
  const view = cacheDetailView(
    {
      zoom: 1,
      bounds: [0, 0, 0.49, 0.24],
      layers: ["water"],
      complete: true,
      blocks: [],
    },
    3,
    2,
    {
      inspectCachedTiles: (z) => {
        requested.push(z);
        return {
          complete: false,
          blocks: [],
          unknownPrefixes: (x) => (x === 0 ? ["tile/water"] : []),
        };
      },
    },
  );
  const cells = cacheCoverage(view, (k) => k === "tile/water/2/0/0");
  expect(requested).toEqual([2]);
  expect(cells[0]).toMatchObject({ fraction: null, cached: 1, z: 2 });
  expect(cells[1]).toMatchObject({ fraction: 0, total: 0 });
});

test("street study clips a through-road with both ends outside and folds reversed bearings", () => {
  const row = (id: string, coords: number[][], type = "residential") => ({
    id,
    name: id,
    tags: { highway: type },
    geometry: { type: "LineString", coordinates: coords } as LineString,
  });
  const rows = [
    row("way/a", [
      [-0.01, 0],
      [0.01, 0],
    ]),
    row("way/b", [
      [0.01, 0],
      [-0.01, 0],
    ]),
    row(
      "way/foot",
      [
        [0, -0.01],
        [0, 0.01],
      ],
      "footway",
    ),
  ];
  const study = measureStreets(rows, [0, 0], 100, false);
  expect(study.summary.meters).toBe(400);
  expect(study.summary.directionMeters[3]).toBe(400);
  expect(study.summary.alignment).toBe("one prevailing direction");
  expect(
    study.collection.features.find((f) => f.geometry.type === "Point")
      ?.properties?.label,
  ).toContain("90°");
  expect(study.collection.features[0]?.properties?.osmId).toBe("way/a");
  expect(measureStreets(rows, [0, 0], 100, true).summary.meters).toBe(600);
  expect(streetAnchor(rows, [0, 0.0003], "way/a").roadId).toBe("way/a");
  expect(streetAnchor(rows, [0, 0.03], "way/a").roadId).toBeUndefined();
});

test("map activity follows concrete evidence and discards late completions from cleared chats", () => {
  const fits: unknown[] = [];
  const activity = new ChatActivity({
    invalidate: () => {},
    fitPositions: (p) => {
      fits.push(p);
    },
    overlays: { add: () => () => {} } as any,
  });
  const search = activity.start("search", { query: "Square" });
  expect(activity.getSnapshot()[0]!.footprint).toEqual({});
  activity.finish(search, "done", {
    result: "geo-ref",
    matches: [{ id: "way/1", coordinates: [16, 48] }],
    execution: { side: "device", sourceBytes: 99 },
  });
  const analysis = activity.start("street_pattern", {
    result: "geo-ref",
    id: "way/1",
    radiusMeters: 500,
  });
  expect(activity.getSnapshot()[0]!.footprint.bounds?.[0]).toBeLessThan(16);
  activity.focus(analysis);
  expect(fits.length).toBe(1);
  activity.finish(analysis, "cancelled");
  expect(activity.getSnapshot()[0]!.status).toBe("cancelled");
  activity.clear();
  activity.finish(analysis, "done", { bounds: [0, 0, 1, 1] });
  expect(activity.getSnapshot()).toEqual([]);
  activity.destroy();
});


test("address activity retains only confirmed positions and stops accepting progress on cancellation", () => {
  const activity = new ChatActivity({ invalidate() {}, fitPositions() {}, overlays: { add: () => () => {} } as any });
  const id = activity.start("geocode_addresses", {});
  activity.progress(id, "Checking row 1");
  expect(activity.getSnapshot()[0]!.footprint.points).toBeUndefined();
  activity.progress(id, "Matched", { point: [16.36, 48.20] });
  activity.finish(id, "cancelled");
  activity.progress(id, "Late result", { point: [16.4, 48.1] });
  expect(activity.getSnapshot()[0]!.footprint.points).toEqual([[16.36, 48.20]]);
  activity.destroy();
});
