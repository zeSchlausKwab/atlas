import { describe, expect, test } from "bun:test";
import type {
  Feature,
  FeatureCollection,
  GeometryCollection,
  LineString,
  MultiLineString,
  MultiPolygon,
  Point,
  Polygon,
} from "geojson";
import {
  geomArea,
  geomBboxClip,
  geomDifference,
  geomDistance,
  geomIntersect,
  geomIntersects,
  geomNearestPointOnLine,
  geomPointInPolygon,
  geomPointOnFeature,
  geomUnion,
} from "../packages/spatial/src/geom";
import { runCode } from "../packages/chat/src/sandbox";

const rectPoly = (
  w: number,
  s: number,
  e: number,
  n: number,
): Polygon => ({
  type: "Polygon",
  coordinates: [
    [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
      [w, s],
    ],
  ],
});

const rectFeature = (
  w: number,
  s: number,
  e: number,
  n: number,
  properties: Record<string, unknown> = {},
  id?: string,
): Feature<Polygon> => ({
  type: "Feature",
  ...(id !== undefined ? { id } : {}),
  properties,
  geometry: rectPoly(w, s, e, n),
});

const donutPoly = (): Polygon => ({
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [0.02, 0],
      [0.02, 0.02],
      [0, 0.02],
      [0, 0],
    ],
    [
      [0.005, 0.005],
      [0.005, 0.015],
      [0.015, 0.015],
      [0.015, 0.005],
      [0.005, 0.005],
    ],
  ],
});

describe("packages/spatial/src/geom (Rust/WASM backed)", () => {
  test("geomArea handles polygons, holes, winding, collections, and empty geometries", () => {
    const outer = rectPoly(0, 0, 0.02, 0.02);
    const hole = rectPoly(0.005, 0.005, 0.015, 0.015);
    const donut = donutPoly();

    const outerArea = geomArea(outer);
    const holeArea = geomArea(hole);
    const donutArea = geomArea(donut);
    expect(outerArea).toBeGreaterThan(4_900_000);
    expect(donutArea).toBeCloseTo(outerArea - holeArea, 2);

    // Winding independence (reversed exterior ring)
    const cwOuter: Polygon = {
      type: "Polygon",
      coordinates: [[...outer.coordinates[0]!].reverse()],
    };
    expect(geomArea(cwOuter)).toBeCloseTo(outerArea, 2);

    // Feature, FeatureCollection, MultiPolygon, GeometryCollection
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        rectFeature(0, 0, 0.01, 0.01),
        rectFeature(0.02, 0, 0.03, 0.01),
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    };
    expect(geomArea(fc)).toBeCloseTo(2 * geomArea(rectPoly(0, 0, 0.01, 0.01)), 2);

    const mp: MultiPolygon = {
      type: "MultiPolygon",
      coordinates: [
        rectPoly(0, 0, 0.01, 0.01).coordinates,
        rectPoly(0.02, 0, 0.03, 0.01).coordinates,
      ],
    };
    expect(geomArea(mp)).toBeCloseTo(geomArea(fc), 2);

    const gc: GeometryCollection = {
      type: "GeometryCollection",
      geometries: [
        rectPoly(0, 0, 0.01, 0.01),
        { type: "LineString", coordinates: [[0, 0], [1, 1]] },
      ],
    };
    expect(geomArea(gc)).toBeCloseTo(geomArea(rectPoly(0, 0, 0.01, 0.01)), 2);

    // Empty / degenerate / non-polygon inputs return 0 without throwing (Geofabrik catalog case)
    expect(geomArea({ type: "MultiPolygon", coordinates: [] })).toBe(0);
    expect(geomArea({ type: "Polygon", coordinates: [] })).toBe(0);
    expect(geomArea({ type: "FeatureCollection", features: [] })).toBe(0);
    expect(geomArea({ type: "Point", coordinates: [16.37, 48.2] })).toBe(0);
    expect(geomArea(null)).toBe(0);
    expect(geomArea(undefined)).toBe(0);
  });

  test("geomIntersects handles polygons, holes, lines, points, GeometryCollections, and empty coords", () => {
    const a = rectFeature(0, 0, 1, 1);
    const overlap = rectFeature(0.5, 0.5, 1.5, 1.5);
    const touching = rectFeature(1, 0, 2, 1);
    const disjoint = rectFeature(2, 2, 3, 3);

    expect(geomIntersects(a, overlap)).toBe(true);
    expect(geomIntersects(a, touching)).toBe(true);
    expect(geomIntersects(a, disjoint)).toBe(false);

    // Polygon with hole
    const donut = donutPoly();
    const insideHole = rectPoly(0.007, 0.007, 0.013, 0.013);
    const crossLine: LineString = {
      type: "LineString",
      coordinates: [
        [-0.01, 0.01],
        [0.03, 0.01],
      ],
    };
    expect(geomIntersects(donut, insideHole)).toBe(false);
    expect(geomIntersects(donut, { type: "Point", coordinates: [0.01, 0.01] })).toBe(false);
    expect(geomIntersects(donut, { type: "Point", coordinates: [0.005, 0.01] })).toBe(true);
    expect(geomIntersects(donut, crossLine)).toBe(true);

    // GeometryCollection flattening
    const gc: GeometryCollection = {
      type: "GeometryCollection",
      geometries: [
        { type: "Point", coordinates: [10, 10] },
        { type: "LineString", coordinates: [[0.5, -1], [0.5, 2]] },
      ],
    };
    expect(geomIntersects(gc, a)).toBe(true);
    expect(geomIntersects(gc, disjoint)).toBe(false);

    // Empty / null
    expect(geomIntersects({ type: "MultiPolygon", coordinates: [] }, a)).toBe(false);
    expect(geomIntersects({ type: "GeometryCollection", geometries: [] }, a)).toBe(false);
    expect(geomIntersects(null, a)).toBe(false);
  });

  test("geomPointInPolygon supports inclusive boundary and strict ignoreBoundary with holes", () => {
    const donut = donutPoly();
    const ptFeat = (lon: number, lat: number): Feature<Point> => ({
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [lon, lat] },
    });

    // Strict interior
    expect(geomPointInPolygon([0.002, 0.002], donut)).toBe(true);
    expect(geomPointInPolygon([0.002, 0.002], donut, { ignoreBoundary: true })).toBe(true);
    expect(geomPointInPolygon(ptFeat(0.002, 0.002), donut)).toBe(true);

    // Exterior edge & corner vertex
    expect(geomPointInPolygon([0, 0.01], donut)).toBe(true);
    expect(geomPointInPolygon([0, 0.01], donut, { ignoreBoundary: true })).toBe(false);
    expect(geomPointInPolygon([0, 0], donut)).toBe(true);
    expect(geomPointInPolygon([0, 0], donut, { ignoreBoundary: true })).toBe(false);

    // Hole boundary
    expect(geomPointInPolygon([0.005, 0.01], donut)).toBe(true);
    expect(geomPointInPolygon([0.005, 0.01], donut, { ignoreBoundary: true })).toBe(false);

    // Strictly inside hole & strictly outside
    expect(geomPointInPolygon([0.01, 0.01], donut)).toBe(false);
    expect(geomPointInPolygon([0.01, 0.01], donut, { ignoreBoundary: true })).toBe(false);
    expect(geomPointInPolygon([0.05, 0.05], donut)).toBe(false);

    // MultiPolygon
    const mp: MultiPolygon = {
      type: "MultiPolygon",
      coordinates: [
        rectPoly(0, 0, 1, 1).coordinates,
        rectPoly(5, 5, 6, 6).coordinates,
      ],
    };
    expect(geomPointInPolygon({ type: "Point", coordinates: [5.5, 5.5] }, mp)).toBe(true);
    expect(geomPointInPolygon([5, 5.5], mp, { ignoreBoundary: true })).toBe(false);
  });

  test("geomDifference subtracts single/multiple polygons and preserves tiny [0..1] Web Mercator precision", () => {
    const whole = rectFeature(0, 0, 10, 10);
    const left = rectFeature(0, 0, 5, 10);
    const right = rectFeature(5, 0, 10, 10);

    // Full cover -> null
    expect(geomDifference(whole, left, right)).toBeNull();
    expect(geomDifference(whole, whole)).toBeNull();

    // Partial difference -> half the area
    const rem = geomDifference(whole, left)!;
    expect(rem).not.toBeNull();
    expect(geomArea(rem) / geomArea(whole)).toBeCloseTo(0.5, 6);

    // Disjoint subtractor leaves polygon intact
    const intact = geomDifference(whole, rectFeature(20, 20, 30, 30))!;
    expect(geomArea(intact)).toBeCloseTo(geomArea(whole), 2);

    // Tiny [0..1] Web Mercator unit-square polygons (Vienna chunk scale)
    const viennaOuter = rectFeature(0.544, 0.346, 0.547, 0.348);
    const viennaInner = rectFeature(0.545, 0.3465, 0.546, 0.3475);
    const clipped = geomDifference(viennaOuter, viennaInner)!;
    expect(clipped).not.toBeNull();
    expect(clipped.geometry.type).toBe("Polygon");
    if (clipped.geometry.type === "Polygon") {
      expect(clipped.geometry.coordinates.length).toBe(2); // outer + hole
    }
    expect(geomPointInPolygon([0.5445, 0.347], clipped)).toBe(true);
    expect(geomPointInPolygon([0.5455, 0.347], clipped)).toBe(false);
    expect(geomDifference(viennaOuter, viennaOuter)).toBeNull();

    // z14 single-tile Mercator scale (~6.1e-5)
    const n = 16384;
    const cellPair = rectFeature(8900 / n, 5700 / n, 8902 / n, 5702 / n);
    const cellRight = rectFeature(8901 / n, 5700 / n, 8902 / n, 5702 / n);
    const cellLeft = geomDifference(cellPair, cellRight)!;
    expect(cellLeft).not.toBeNull();
    expect(geomPointInPolygon([8900.5 / n, 5701 / n], cellLeft)).toBe(true);
    expect(geomPointInPolygon([8901.5 / n, 5701 / n], cellLeft)).toBe(false);
  });

  test("geomIntersect and geomUnion perform exact overlays and balanced dissolve", () => {
    const a = rectFeature(0, 0, 2, 2);
    const b = rectFeature(1, 0, 3, 2);
    const c = rectFeature(5, 5, 6, 6);
    const touch = rectFeature(2, 0, 4, 2);

    const inter = geomIntersect(a, b)!;
    expect(inter).not.toBeNull();
    expect(geomArea(inter)).toBeCloseTo(geomArea(rectPoly(1, 0, 2, 2)), 2);
    expect(geomIntersect(a, c)).toBeNull();
    expect(geomIntersect(a, touch)).toBeNull();

    // Exact bounding-box clamping: non-binary-exact coords (9.2, 47.2) never drift outside source bounds
    const srcBounds = rectFeature(9.0, 47.0, 9.2, 47.2);
    const reqBox = rectFeature(9.0, 47.0, 9.2, 47.2);
    const exactClip = geomIntersect(reqBox, srcBounds)!;
    expect(exactClip).not.toBeNull();
    const rings =
      exactClip.geometry.type === "Polygon"
        ? exactClip.geometry.coordinates
        : exactClip.geometry.coordinates.flat();
    for (const [x, y] of rings.flat()) {
      expect(x).toBeGreaterThanOrEqual(9.0);
      expect(x).toBeLessThanOrEqual(9.2);
      expect(y).toBeGreaterThanOrEqual(47.0);
      expect(y).toBeLessThanOrEqual(47.2);
    }

    // Union of 25 overlapping grid squares
    const squares: Feature<Polygon>[] = [];
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        squares.push(
          rectFeature(x * 0.002, y * 0.002, x * 0.002 + 0.003, y * 0.002 + 0.003),
        );
      }
    }
    const dissolved = geomUnion(...squares)!;
    expect(dissolved).not.toBeNull();
    expect(dissolved.geometry.type).toBe("Polygon");
    expect(geomArea(dissolved)).toBeCloseTo(geomArea(rectPoly(0, 0, 0.011, 0.011)), 1);

    // Disjoint union -> MultiPolygon
    const disjointUnion = geomUnion(a, c)!;
    expect(disjointUnion.geometry.type).toBe("MultiPolygon");
    expect(geomArea(disjointUnion)).toBeCloseTo(geomArea(a) + geomArea(c), 2);
    expect(geomUnion(null, undefined)).toBeNull();
  });

  test("geomBboxClip clips polygons, lines, and points cleanly while preserving properties and id", () => {
    const worldBounds: [number, number, number, number] = [-180, -85, 180, 85];
    const south = rectFeature(0, -90, 20, -80, { NE_ID: 43, name: "South" }, "south-1");
    const clipped = geomBboxClip(south, worldBounds)!;
    expect(clipped).not.toBeNull();
    expect(clipped.id).toBe("south-1");
    expect(clipped.properties).toEqual({ NE_ID: 43, name: "South" });
    expect(geomArea(clipped)).toBeCloseTo(geomArea(rectPoly(0, -85, 20, -80)), 2);

    // Completely outside -> null
    const deepSouth = rectFeature(0, -90, 20, -86, { name: "Pole" });
    expect(geomBboxClip(deepSouth, worldBounds)).toBeNull();

    // Completely inside -> preserved with properties
    const insideBox = rectFeature(10, 45, 15, 50, { name: "Alps" }, "alps");
    const insideClipped = geomBboxClip(insideBox, worldBounds)!;
    expect(insideClipped.id).toBe("alps");
    expect(insideClipped.properties).toEqual({ name: "Alps" });
    expect(geomArea(insideClipped)).toBeCloseTo(geomArea(insideBox), 2);

    // LineString clipping
    const line: Feature<LineString> = {
      type: "Feature",
      id: "l1",
      properties: { kind: "road" },
      geometry: {
        type: "LineString",
        coordinates: [
          [-5, 5],
          [15, 5],
        ],
      },
    };
    const clippedLine = geomBboxClip(line, [0, 0, 10, 10])!;
    expect(clippedLine).not.toBeNull();
    expect(clippedLine.id).toBe("l1");
    expect(clippedLine.geometry.type).toBe("LineString");
    if (clippedLine.geometry.type === "LineString") {
      expect(clippedLine.geometry.coordinates[0]![0]).toBeCloseTo(0, 6);
      expect(clippedLine.geometry.coordinates.at(-1)![0]).toBeCloseTo(10, 6);
    }

    // MultiLineString and Point clipping
    const mls: Feature<MultiLineString> = {
      type: "Feature",
      properties: {},
      geometry: {
        type: "MultiLineString",
        coordinates: [
          [[-5, 5], [5, 5]],
          [[20, 20], [30, 30]],
        ],
      },
    };
    expect(geomBboxClip(mls, [0, 0, 10, 10])).not.toBeNull();
    expect(
      geomBboxClip(
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [5, 5] } },
        [0, 0, 10, 10],
      ),
    ).not.toBeNull();
    expect(
      geomBboxClip(
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [25, 25] } },
        [0, 0, 10, 10],
      ),
    ).toBeNull();
  });

  test("geomDistance, geomPointOnFeature, and geomNearestPointOnLine match spherical formulas", () => {
    // 1° along equator with R = 6371008.8 m
    const degM = (Math.PI / 180) * 6_371_008.8;
    expect(geomDistance([0, 0], [1, 0], "meters")).toBeCloseTo(degM, 3);
    expect(geomDistance([0, 0], [1, 0], "kilometers")).toBeCloseTo(degM / 1000, 6);
    expect(geomDistance([0, 0], [1, 0])).toBeCloseTo(degM / 1000, 6);
    expect(
      geomDistance(
        { type: "Point", coordinates: [16.37, 48.2] },
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [16.37, 48.2] } },
        "meters",
      ),
    ).toBe(0);

    // Representative point of donut lies inside the polygon (outside the hole)
    const donut = donutPoly();
    const rep = geomPointOnFeature(donut)!;
    expect(rep).not.toBeNull();
    expect(geomPointInPolygon(rep, donut)).toBe(true);

    // Nearest point on line
    const line: LineString = {
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 0],
      ],
    };
    const nearest = geomNearestPointOnLine(line, [0.5, 0.01], "meters");
    expect(nearest.geometry.coordinates[0]).toBeCloseTo(0.5, 6);
    expect(nearest.geometry.coordinates[1]).toBeCloseTo(0, 6);
    expect(nearest.properties.dist).toBeCloseTo(degM * 0.01, 1);
  });

  test("QuickJS chat sandbox exposes geo.area and geo.intersects via spatial WASM", async () => {
    const polyA = rectFeature(16.37, 48.2, 16.38, 48.21);
    const polyB = rectFeature(16.375, 48.205, 16.385, 48.215);
    const polyC = rectFeature(17.0, 48.0, 17.1, 48.1);

    const out = await runCode(
      `return {
        areaA: geo.area(data.a),
        hitAB: geo.intersects(data.a, data.b),
        hitAC: geo.intersects(data.a, data.c),
      };`,
      { a: polyA, b: polyB, c: polyC },
    );

    const res = out.value as { areaA: number; hitAB: boolean; hitAC: boolean };
    expect(res.areaA).toBeCloseTo(geomArea(polyA), 2);
    expect(res.areaA).toBeGreaterThan(800_000);
    expect(res.hitAB).toBe(true);
    expect(res.hitAC).toBe(false);
  });
});
