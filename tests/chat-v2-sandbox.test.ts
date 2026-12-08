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
  Position,
} from "geojson";
import {
  geomArea,
  geomBbox,
  geomContains,
  geomDistance,
  geomDistanceMeters,
  geomIntersects,
  geomLengthMeters,
  geomNearestPointOnLine,
  geomSimplify,
  geomStitchLines,
  geomWithin,
} from "../packages/spatial/src/index";
import {
  DEFAULT_SANDBOX_LIMITS,
  runCode,
} from "../packages/chat/src/sandbox";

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

const donutPoly = (): Polygon => ({
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [0.2, 0],
      [0.2, 0.2],
      [0, 0.2],
      [0, 0],
    ],
    [
      [0.05, 0.05],
      [0.05, 0.15],
      [0.15, 0.15],
      [0.15, 0.05],
      [0.05, 0.05],
    ],
  ],
});

/**
 * Generates a realistic 120-segment Danube corridor (~324 km from Passau 13.45°E, 48.57°N
 * to Hainburg/Vienna East 16.95°E, 48.15°N) with sinusoidal river meanders, deterministic
 * reversed orientations, out-of-order shuffling, and controlled seam gaps.
 */
function buildDanubeFixture(options?: {
  segmentCount?: number;
  verticesPerSegment?: number;
  seamGaps?: Map<number, number>; // segment boundary index -> gap in metres (eastward shift)
}) {
  const segmentCount = options?.segmentCount ?? 120;
  const verticesPerSegment = options?.verticesPerSegment ?? 12;
  const seamGaps =
    options?.seamGaps ??
    new Map<number, number>([
      [19, 12],
      [57, 28],
      [93, 42],
    ]);

  const startLon = 13.45;
  const endLon = 16.95;
  const baseLat = 48.57;
  const endLat = 48.15;
  const totalSteps = segmentCount * (verticesPerSegment - 1);

  const rawSegments: Position[][] = [];
  let lonOffset = 0;

  for (let s = 0; s < segmentCount; s++) {
    if (s > 0 && seamGaps.has(s - 1)) {
      const gapM = seamGaps.get(s - 1)!;
      const frac = (s * (verticesPerSegment - 1)) / totalSteps;
      const latAtSeam = baseLat + (endLat - baseLat) * frac;
      const metersPerDegLon =
        6_371_008.8 * (Math.PI / 180) * Math.cos((latAtSeam * Math.PI) / 180);
      lonOffset += gapM / metersPerDegLon;
    }

    const coords: Position[] = [];
    for (let v = 0; v < verticesPerSegment; v++) {
      const globalStep = s * (verticesPerSegment - 1) + v;
      const t = globalStep / totalSteps;
      const lon = startLon + (endLon - startLon) * t + lonOffset;
      const lat =
        baseLat +
        (endLat - baseLat) * t +
        0.045 * Math.sin(t * Math.PI * 10) +
        0.015 * Math.cos(t * Math.PI * 23);
      coords.push([lon, lat]);
    }
    rawSegments.push(coords);
  }

  // Deterministically reverse ~half of the OSM ways and shuffle order
  const ways: Array<{
    id: string;
    family: string;
    name: string;
    kind: string;
    category: string;
    tags: Record<string, string>;
    heightMeters: null;
    geometry: LineString;
  }> = [];

  for (let i = 0; i < segmentCount; i++) {
    // Deterministic permutation coprime with 120 (gcd(37, 120) === 1)
    const idx = (i * 37 + 13) % segmentCount;
    const base = rawSegments[idx]!;
    const reversed = idx % 2 === 1;
    const coords = reversed ? [...base].reverse() : [...base];
    ways.push({
      id: `way/${100_000 + idx}`,
      family: "water",
      name: "Donau",
      kind: "waterway",
      category: "river",
      tags: { waterway: "river", name: "Donau", CEMT: "VIb", boat: "yes" },
      heightMeters: null,
      geometry: { type: "LineString", coordinates: coords },
    });
  }

  return { ways, rawSegments };
}

describe("Phase 1C: packages/spatial geometry helpers", () => {
  test("geomLengthMeters measures LineString/MultiLineString/Collections in geodesic metres and returns 0 otherwise", () => {
    const degM = (Math.PI / 180) * 6_371_008.8;
    const eqLine: LineString = {
      type: "LineString",
      coordinates: [
        [0, 0],
        [0.5, 0],
        [1, 0],
      ],
    };
    expect(geomLengthMeters(eqLine)).toBeCloseTo(degM, 2);

    const featureLine: Feature<LineString> = {
      type: "Feature",
      properties: { name: "Equator" },
      geometry: eqLine,
    };
    expect(geomLengthMeters(featureLine)).toBeCloseTo(degM, 2);

    const mls: MultiLineString = {
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0],
          [0.5, 0],
        ],
        [
          [1, 0],
          [1.5, 0],
        ],
      ],
    };
    expect(geomLengthMeters(mls)).toBeCloseTo(degM, 2);

    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        featureLine,
        { type: "Feature", properties: {}, geometry: rectPoly(0, 0, 1, 1) },
      ],
    };
    expect(geomLengthMeters(fc)).toBeCloseTo(degM, 2);

    // Non-linear geometries return 0
    expect(geomLengthMeters({ type: "Point", coordinates: [16.37, 48.21] })).toBe(0);
    expect(geomLengthMeters(rectPoly(16, 48, 16.1, 48.1))).toBe(0);
    expect(geomLengthMeters({ type: "LineString", coordinates: [] })).toBe(0);
    expect(geomLengthMeters(null)).toBe(0);
    expect(geomLengthMeters(undefined)).toBe(0);
  });

  test("geomDistanceMeters computes exact shortest spherical distance across positions, lines, polygons, and holes", () => {
    const degM = (Math.PI / 180) * 6_371_008.8;

    // Position vs Position matches geomDistance(..., "meters")
    expect(geomDistanceMeters([16.37, 48.21], [16.47, 48.21])).toBeCloseTo(
      geomDistance([16.37, 48.21], [16.47, 48.21], "meters"),
      6,
    );
    expect(geomDistanceMeters([0, 0], [1, 0])).toBeCloseTo(degM, 2);

    // Point vs LineString matches WASM geomNearestPointOnLine
    const eqLine: LineString = {
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 0],
      ],
    };
    const nearest = geomNearestPointOnLine(eqLine, [0.5, 0.01], "meters");
    expect(geomDistanceMeters([0.5, 0.01], eqLine)).toBeCloseTo(
      nearest.properties.dist,
      3,
    );
    expect(geomDistanceMeters(eqLine, [0.5, 0.01])).toBeCloseTo(
      nearest.properties.dist,
      3,
    );

    // Point inside polygon -> 0; inside polygon hole -> positive distance to hole boundary!
    const donut = donutPoly();
    expect(geomDistanceMeters([0.02, 0.02], donut)).toBe(0);
    expect(geomDistanceMeters([0.1, 0.1], donut)).toBeCloseTo(
      geomDistance([0.1, 0.1], [0.05, 0.1], "meters"),
      1,
    );

    // Intersecting polygons/lines -> 0; disjoint polygons -> exact edge distance
    const polyA = rectPoly(0, 0, 0.1, 0.1);
    const polyOverlap = rectPoly(0.05, 0.05, 0.15, 0.15);
    const polyDisjoint = rectPoly(0.2, 0, 0.3, 0.1);
    expect(geomDistanceMeters(polyA, polyOverlap)).toBe(0);
    expect(geomDistanceMeters(polyA, polyDisjoint)).toBeCloseTo(
      0.1 * degM,
      1,
    );

    // Disjoint parallel lines -> perpendicular distance
    const lineNorth: LineString = {
      type: "LineString",
      coordinates: [
        [0, 0.02],
        [1, 0.02],
      ],
    };
    expect(geomDistanceMeters(eqLine, lineNorth)).toBeCloseTo(0.02 * degM, 1);

    // Polygon inside hole of donut -> positive distance to hole boundary
    const insideHolePoly = rectPoly(0.08, 0.08, 0.12, 0.12);
    expect(geomDistanceMeters(insideHolePoly, donut)).toBeCloseTo(
      0.03 * degM,
      1,
    );

    // Empty geometry -> Infinity
    expect(geomDistanceMeters({ type: "Polygon", coordinates: [] }, polyA)).toBe(
      Infinity,
    );
  });

  test("geomBbox computes [w, s, e, n] across geometries, features, collections, and arrays", () => {
    expect(geomBbox([16.37, 48.21])).toEqual([16.37, 48.21, 16.37, 48.21]);
    expect(geomBbox(rectPoly(13.4, 48.1, 16.9, 48.6))).toEqual([
      13.4, 48.1, 16.9, 48.6,
    ]);
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [14.2, 48.3] },
        },
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [13.4, 48.5],
              [16.9, 48.1],
            ],
          },
        },
      ],
    };
    expect(geomBbox(fc)).toEqual([13.4, 48.1, 16.9, 48.5]);
    expect(geomBbox(fc.features)).toEqual([13.4, 48.1, 16.9, 48.5]);
    expect(geomBbox({ type: "FeatureCollection", features: [] })).toBeNull();
    expect(geomBbox(null)).toBeNull();
  });

  test("geomWithin and geomContains perform fast bbox pre-check and exact containment respecting polygon holes", () => {
    const donut = donutPoly();
    const mp: MultiPolygon = {
      type: "MultiPolygon",
      coordinates: [
        donut.coordinates,
        rectPoly(1.0, 1.0, 1.2, 1.2).coordinates,
      ],
    };

    // Point in solid ring -> true; in hole -> false; outside -> false
    const ptSolid: Point = { type: "Point", coordinates: [0.02, 0.02] };
    const ptHole: Point = { type: "Point", coordinates: [0.1, 0.1] };
    const ptOutside: Point = { type: "Point", coordinates: [0.5, 0.5] };
    const ptSecondPoly: Point = { type: "Point", coordinates: [1.1, 1.1] };

    expect(geomWithin(ptSolid, donut)).toBe(true);
    expect(geomContains(donut, ptSolid)).toBe(true);
    expect(geomWithin(ptHole, donut)).toBe(false);
    expect(geomContains(donut, ptHole)).toBe(false);
    expect(geomWithin(ptOutside, donut)).toBe(false);
    expect(geomWithin(ptSecondPoly, mp)).toBe(true);
    expect(geomContains(mp, ptSecondPoly)).toBe(true);

    // LineString in solid ring vs crossing hole
    const lineInSolid: LineString = {
      type: "LineString",
      coordinates: [
        [0.01, 0.01],
        [0.04, 0.04],
      ],
    };
    const lineCrossingHole: LineString = {
      type: "LineString",
      coordinates: [
        [0.01, 0.1],
        [0.19, 0.1],
      ],
    };
    expect(geomWithin(lineInSolid, donut)).toBe(true);
    expect(geomWithin(lineCrossingHole, donut)).toBe(false);

    // Polygon inside solid ring vs overlapping hole vs strictly inside hole
    expect(geomWithin(rectPoly(0.01, 0.01, 0.04, 0.04), donut)).toBe(true);
    expect(geomWithin(rectPoly(0.02, 0.02, 0.08, 0.08), donut)).toBe(false);
    expect(geomWithin(rectPoly(0.07, 0.07, 0.13, 0.13), donut)).toBe(false);

    // GeometryCollection: true only when ALL parts are within outer
    const gcAllIn: GeometryCollection = {
      type: "GeometryCollection",
      geometries: [ptSolid, lineInSolid],
    };
    const gcPartial: GeometryCollection = {
      type: "GeometryCollection",
      geometries: [ptSolid, ptHole],
    };
    expect(geomWithin(gcAllIn, donut)).toBe(true);
    expect(geomWithin(gcPartial, donut)).toBe(false);
  });

  test("geomStitchLines chains oriented/unoriented segments, handles gaps, bifurcations, and 120+ Danube segments", () => {
    // 1. Simple reversed & shuffled chain with exact endpoints
    const simple = geomStitchLines([
      [
        [16.1, 48.2],
        [16.2, 48.2],
      ],
      [
        [16.1, 48.2],
        [16.0, 48.2],
      ], // reversed
      [
        [16.3, 48.2],
        [16.2, 48.2],
      ], // reversed
    ]);
    expect(simple.segmentsIn).toBe(3);
    expect(simple.chainsOut).toBe(1);
    expect(simple.gaps).toEqual([]);
    expect(simple.maxGapMeters).toBe(0);
    expect(simple.lines[0]).toHaveLength(4);
    expect(simple.totalMeters).toBeCloseTo(
      geomLengthMeters({
        type: "LineString",
        coordinates: [
          [16.0, 48.2],
          [16.3, 48.2],
        ],
      }),
      1,
    );

    // 2. Gap threshold enforcement (20 m bridged at 50 m; 200 m NOT bridged at 50 m)
    const metersPerDegLon =
      6_371_008.8 * (Math.PI / 180) * Math.cos((48.2 * Math.PI) / 180);
    const gap20 = 20 / metersPerDegLon;
    const gap200 = 200 / metersPerDegLon;

    const withSmallGap = geomStitchLines(
      [
        {
          type: "LineString",
          coordinates: [
            [16.0, 48.2],
            [16.1, 48.2],
          ],
        },
        {
          type: "LineString",
          coordinates: [
            [16.1 + gap20, 48.2],
            [16.2, 48.2],
          ],
        },
      ],
      50,
    );
    expect(withSmallGap.chainsOut).toBe(1);
    expect(withSmallGap.gaps).toHaveLength(1);
    expect(withSmallGap.gaps[0]!.meters).toBeCloseTo(20, 0);
    expect(withSmallGap.maxGapMeters).toBeCloseTo(20, 0);

    const withLargeGap = geomStitchLines(
      [
        [
          [16.0, 48.2],
          [16.1, 48.2],
        ],
        [
          [16.1 + gap200, 48.2],
          [16.2, 48.2],
        ],
      ],
      50,
    );
    expect(withLargeGap.chainsOut).toBe(2);
    expect(withLargeGap.gaps).toEqual([]);
    expect(withLargeGap.maxGapMeters).toBe(0);

    // 3. 3-way river bifurcation prefers straight-through main stem
    const branch = geomStitchLines([
      [
        [16.0, 48.2],
        [16.1, 48.2],
      ], // west -> junction
      [
        [16.1, 48.2],
        [16.2, 48.2],
      ], // straight east continuation
      [
        [16.1, 48.2],
        [16.15, 48.25],
      ], // 45-deg side channel
    ]);
    expect(branch.segmentsIn).toBe(3);
    expect(branch.chainsOut).toBe(2);
    // Longest chain is the continuous West->East main stem
    expect(branch.lines[0]).toEqual([
      [16.0, 48.2],
      [16.1, 48.2],
      [16.2, 48.2],
    ]);

    // 4. 4-segment closed ring stitches into 1 closed chain
    const ring = geomStitchLines([
      [
        [0, 0],
        [1, 0],
      ],
      [
        [1, 1],
        [1, 0],
      ],
      [
        [1, 1],
        [0, 1],
      ],
      [
        [0, 0],
        [0, 1],
      ],
    ]);
    expect(ring.chainsOut).toBe(1);
    expect(ring.lines[0]![0]).toEqual(ring.lines[0]!.at(-1)!);

    // 5. Realistic 120-segment Danube benchmark
    const { ways } = buildDanubeFixture();
    const t0 = performance.now();
    const danube = geomStitchLines(
      ways.map((w) => w.geometry),
      50,
    );
    const elapsedMs = performance.now() - t0;

    expect(danube.segmentsIn).toBe(120);
    expect(danube.chainsOut).toBe(1);
    expect(danube.gaps).toHaveLength(3);
    expect(danube.maxGapMeters).toBeCloseTo(42, 0);
    // Passau to Hainburg meandering Danube corridor is ~300-400 km
    expect(danube.totalMeters).toBeGreaterThan(280_000);
    expect(danube.totalMeters).toBeLessThan(450_000);
    expect(elapsedMs).toBeLessThan(50);
  });

  test("geomSimplify applies metric Douglas-Peucker while preserving LineString/Polygon/Multi* structure", () => {
    // 1. Collinear points collapse to endpoints
    const denseLine: LineString = {
      type: "LineString",
      coordinates: Array.from({ length: 50 }, (_, i) => [
        16.0 + i * 0.001,
        48.2,
      ]),
    };
    const flat = geomSimplify(denseLine, 1) as LineString;
    expect(flat.type).toBe("LineString");
    expect(flat.coordinates).toEqual([
      [16.0, 48.2],
      [16.049, 48.2],
    ]);

    // 2. Meandering river simplifies meaningfully at 500 m while keeping endpoints
    const { ways } = buildDanubeFixture({
      segmentCount: 60,
      verticesPerSegment: 10,
      seamGaps: new Map(),
    });
    const stitched = geomStitchLines(ways.map((w) => w.geometry));
    const riverLine: LineString = {
      type: "LineString",
      coordinates: stitched.lines[0]!,
    };
    const simplifiedRiver = geomSimplify(riverLine, 500) as LineString;
    expect(simplifiedRiver.type).toBe("LineString");
    expect(simplifiedRiver.coordinates.length).toBeGreaterThan(10);
    expect(simplifiedRiver.coordinates.length).toBeLessThan(
      riverLine.coordinates.length / 3,
    );
    expect(simplifiedRiver.coordinates[0]).toEqual(riverLine.coordinates[0]);
    expect(simplifiedRiver.coordinates.at(-1)).toEqual(
      riverLine.coordinates.at(-1),
    );

    // 3. Polygon with collinear edge vertices & large hole preserves valid closed rings
    const denseDonut: Polygon = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [0.05, 0],
          [0.1, 0],
          [0.15, 0],
          [0.2, 0],
          [0.2, 0.1],
          [0.2, 0.2],
          [0.1, 0.2],
          [0, 0.2],
          [0, 0.1],
          [0, 0],
        ],
        donutPoly().coordinates[1]!,
      ],
    };
    const simpPoly = geomSimplify(denseDonut, 50) as Polygon;
    expect(simpPoly.type).toBe("Polygon");
    expect(simpPoly.coordinates).toHaveLength(2);
    expect(simpPoly.coordinates[0]).toHaveLength(5);
    expect(simpPoly.coordinates[0]![0]).toEqual(
      simpPoly.coordinates[0]!.at(-1)!,
    );
    expect(geomArea(simpPoly)).toBeCloseTo(geomArea(donutPoly()), 1);

    // 4. Aggressive tolerance on exterior ring still yields valid closed triangle (>= 4 coords)
    const tinySquare = rectPoly(16.37, 48.2, 16.3701, 48.2001);
    const overSimplified = geomSimplify(tinySquare, 50_000) as Polygon;
    expect(overSimplified.type).toBe("Polygon");
    expect(overSimplified.coordinates[0]!.length).toBeGreaterThanOrEqual(4);
    expect(overSimplified.coordinates[0]![0]).toEqual(
      overSimplified.coordinates[0]!.at(-1)!,
    );

    // 5. MultiLineString, MultiPolygon, Feature, Point preserved
    const mls: MultiLineString = {
      type: "MultiLineString",
      coordinates: [denseLine.coordinates, denseLine.coordinates],
    };
    const simpMls = geomSimplify(mls, 5) as MultiLineString;
    expect(simpMls.type).toBe("MultiLineString");
    expect(simpMls.coordinates).toHaveLength(2);
    expect(simpMls.coordinates[0]).toHaveLength(2);

    const mp: MultiPolygon = {
      type: "MultiPolygon",
      coordinates: [denseDonut.coordinates, rectPoly(1, 1, 2, 2).coordinates],
    };
    const simpMp = geomSimplify(
      { type: "Feature", properties: { name: "multi" }, geometry: mp },
      50,
    ) as MultiPolygon;
    expect(simpMp.type).toBe("MultiPolygon");
    expect(simpMp.coordinates).toHaveLength(2);
  });
});

describe("Phase 1C: QuickJS + WASM run_code sandbox upgrade", () => {
  test("DEFAULT_SANDBOX_LIMITS bumps default timeoutMs to 15_000 while honoring custom timeouts", async () => {
    expect(DEFAULT_SANDBOX_LIMITS.timeoutMs).toBe(15_000);
    expect(DEFAULT_SANDBOX_LIMITS.memoryLimitBytes).toBe(64 * 1024 * 1024);
    expect(DEFAULT_SANDBOX_LIMITS.maxStackSizeBytes).toBe(512 * 1024);

    // Custom short timeout still interrupts runaway loops cleanly
    const t0 = performance.now();
    await expect(
      runCode("while (true) {}", {}, { timeoutMs: 35 }),
    ).rejects.toThrow("timed out after 35 ms");
    expect(performance.now() - t0).toBeLessThan(1500);
  });

  test("normalizes workspace and GeoJSON rows in data.results[id].rows to unified shape before freezing, leaving non-result data untouched", async () => {
    const workspaceRow = {
      id: "way/1001",
      family: "water",
      name: "Donau",
      kind: "waterway",
      category: "river",
      tags: { waterway: "river", CEMT: "VIb" },
      heightMeters: null,
      heightSource: "unknown",
      geometry: {
        type: "LineString",
        coordinates: [
          [16.3, 48.2],
          [16.4, 48.2],
        ],
      },
    };
    const locationRow = {
      id: "node/2002",
      family: "locations",
      name: "Linz",
      kind: "place",
      category: "city",
      coordinates: [14.2858, 48.3069],
      tags: { place: "city", population: "210000" },
      heightMeters: null,
      heightSource: "unknown",
    };
    const geojsonFeature: Feature<Polygon> = {
      type: "Feature",
      id: "relation/16239",
      geometry: rectPoly(13.0, 47.0, 17.0, 49.0),
      properties: {
        name: "Österreich",
        kind: "boundary",
        category: "administrative",
        tags: { boundary: "administrative", admin_level: "2" },
        areaKm2: 83879,
      },
    };

    // Match tool-handlers.ts which constructs results via Object.create(null)
    const results: Record<string, unknown> = Object.create(null);
    results["ws-1"] = { rows: [workspaceRow, locationRow], meta: { result: "ws-1" } };
    results["geo-1"] = {
      rows: [geojsonFeature],
      collection: { type: "FeatureCollection", features: [geojsonFeature] },
      meta: { operation: "boundary_lookup" },
    };
    const input = {
      results,
      sheets: {
        s1: {
          columns: ["City", "Km"],
          rows: [{ number: 1, values: ["Wien", 1929] }],
        },
      },
    };

    const res = await runCode(
      `
      const ws = data.results["ws-1"].rows[0];
      const loc = data.results["ws-1"].rows[1];
      const gf = data.results["geo-1"].rows[0];
      const sheetRow = data.sheets.s1.rows[0];
      return {
        // Workspace row exposes BOTH flat and properties
        wsFlat: { id: ws.id, name: ws.name, family: ws.family, kind: ws.kind, category: ws.category, cemt: ws.tags.CEMT, heightMeters: ws.heightMeters, geomType: ws.geometry.type },
        wsProps: { id: ws.properties.id, name: ws.properties.name, family: ws.properties.family, kind: ws.properties.kind, category: ws.properties.category, cemt: ws.properties.tags.CEMT, heightMeters: ws.properties.heightMeters },
        // Location row synthesizes Point geometry from coordinates
        locGeom: loc.geometry,
        locBoth: [loc.name, loc.properties.name],
        // GeoJSON feature row exposes BOTH properties and flat top-level fields
        gfFlat: { type: gf.type, id: gf.id, name: gf.name, family: gf.family, kind: gf.kind, category: gf.category, admin: gf.tags.admin_level, heightMeters: gf.heightMeters, areaKm2: gf.areaKm2, geomType: gf.geometry.type },
        gfProps: { name: gf.properties.name, kind: gf.properties.kind, category: gf.properties.category, admin: gf.properties.tags.admin_level, areaKm2: gf.properties.areaKm2 },
        // Deeply frozen after normalization
        frozen: {
          ws: Object.isFrozen(ws),
          wsProps: Object.isFrozen(ws.properties),
          wsTags: Object.isFrozen(ws.tags),
          gf: Object.isFrozen(gf),
          gfProps: Object.isFrozen(gf.properties),
        },
        // Non-result sheet rows remain untouched
        sheetUntouched: { keys: Object.keys(sheetRow), hasProperties: "properties" in sheetRow },
      };
    `,
      input,
    );

    expect(res.value).toEqual({
      wsFlat: {
        id: "way/1001",
        name: "Donau",
        family: "water",
        kind: "waterway",
        category: "river",
        cemt: "VIb",
        heightMeters: null,
        geomType: "LineString",
      },
      wsProps: {
        id: "way/1001",
        name: "Donau",
        family: "water",
        kind: "waterway",
        category: "river",
        cemt: "VIb",
        heightMeters: null,
      },
      locGeom: { type: "Point", coordinates: [14.2858, 48.3069] },
      locBoth: ["Linz", "Linz"],
      gfFlat: {
        type: "Feature",
        id: "relation/16239",
        name: "Österreich",
        family: null,
        kind: "boundary",
        category: "administrative",
        admin: "2",
        heightMeters: null,
        areaKm2: 83879,
        geomType: "Polygon",
      },
      gfProps: {
        name: "Österreich",
        kind: "boundary",
        category: "administrative",
        admin: "2",
        areaKm2: 83879,
      },
      frozen: {
        ws: true,
        wsProps: true,
        wsTags: true,
        gf: true,
        gfProps: true,
      },
      sheetUntouched: {
        keys: ["number", "values"],
        hasProperties: false,
      },
    });

    // Caller's original objects must NOT be mutated
    expect("properties" in workspaceRow).toBe(false);
    expect("name" in geojsonFeature).toBe(false);

    // Normalized rows remain immutable inside QuickJS
    await expect(
      runCode(`data.results["ws-1"].rows[0].properties.name = "Mutated";`, input),
    ).rejects.toThrow();
  });

  test("exposes frozen geo.* helpers (length, distance, bbox, within, contains, stitch, simplify, area, intersects) without leaking temp globals", async () => {
    const donut = donutPoly();
    const res = await runCode(
      `
      const line = { type: "LineString", coordinates: [[0, 0], [0.1, 0], [0.2, 0]] };
      const ptIn = [0.02, 0.02];
      const ptHole = [0.1, 0.1];
      const ptOut = [0.5, 0.5];
      const simplified = geo.simplify(line, 5);
      const stitched = geo.stitch([[[0, 0], [0.1, 0]], [[0.2, 0], [0.1, 0]]]);
      return {
        geoFrozen: Object.isFrozen(geo),
        geoKeys: Object.keys(geo).sort(),
        leakedGlobals: Object.keys(globalThis).filter(k => k.startsWith("__")),
        area: geo.area(data.donut),
        intersects: geo.intersects(line, data.donut),
        length: geo.length(line),
        distPtPt: geo.distance([0, 0], [0.1, 0]),
        distInPoly: geo.distance(ptIn, data.donut),
        distInHole: geo.distance(ptHole, data.donut),
        bbox: geo.bbox([data.donut, { type: "Point", coordinates: [0.5, 0.4] }]),
        withinSolid: geo.within(ptIn, data.donut),
        withinHole: geo.within(ptHole, data.donut),
        withinOut: geo.within(ptOut, data.donut),
        containsSolid: geo.contains(data.donut, ptIn),
        containsHole: geo.contains(data.donut, ptHole),
        simplifiedCoords: simplified.coordinates,
        stitchedChains: stitched.chainsOut,
        stitchedPoints: stitched.lines[0].length,
      };
    `,
      { donut },
    );

    const v = res.value as any;
    expect(v.geoFrozen).toBe(true);
    expect(v.geoKeys).toEqual([
      "area",
      "bbox",
      "contains",
      "distance",
      "intersects",
      "length",
      "simplify",
      "stitch",
      "within",
    ]);
    expect(v.leakedGlobals).toEqual([]);
    expect(v.area).toBeCloseTo(geomArea(donut), 1);
    expect(v.intersects).toBe(true);
    expect(v.length).toBeCloseTo(
      geomLengthMeters({
        type: "LineString",
        coordinates: [
          [0, 0],
          [0.2, 0],
        ],
      }),
      1,
    );
    expect(v.distPtPt).toBeCloseTo(geomDistance([0, 0], [0.1, 0], "meters"), 2);
    expect(v.distInPoly).toBe(0);
    expect(v.distInHole).toBeGreaterThan(5000);
    expect(v.bbox).toEqual([0, 0, 0.5, 0.4]);
    expect(v.withinSolid).toBe(true);
    expect(v.withinHole).toBe(false);
    expect(v.withinOut).toBe(false);
    expect(v.containsSolid).toBe(true);
    expect(v.containsHole).toBe(false);
    expect(v.simplifiedCoords).toEqual([
      [0, 0],
      [0.2, 0],
    ]);
    expect(v.stitchedChains).toBe(1);
    expect(v.stitchedPoints).toBe(3);
  });

  test("120-segment Danube stitch + simplify + emit inside QuickJS runs in < 100 ms end-to-end", async () => {
    const { ways } = buildDanubeFixture({
      segmentCount: 120,
      verticesPerSegment: 12,
      seamGaps: new Map([
        [24, 15],
        [60, 32],
        [99, 45],
      ]),
    });
    const austriaBox = rectPoly(13.0, 47.5, 17.2, 49.0);

    // Warm QuickJS & spatial WASM first (matches warm browser worker in production)
    await runCode("return 1;", {});

    const t0 = performance.now();
    const out = await runCode(
      `
      const rows = data.results.danube.rows;
      // Verify unified access works directly on rows AND geo.* accepts rows directly
      const navigable = rows.filter(r => r.name === "Donau" && r.properties.tags.CEMT === "VIb");
      const stitched = geo.stitch(navigable, 50);
      const corridor = { type: "LineString", coordinates: stitched.lines[0] };
      const simplified = geo.simplify(corridor, 150);
      const insideAustria = geo.within(corridor, data.results.country.rows[0]);
      const bounds = geo.bbox(corridor);
      emit({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          id: "danube-corridor",
          geometry: simplified,
          properties: { name: "Donau (Passau–Hainburg)", lengthKm: Math.round(stitched.totalMeters / 1000) }
        }]
      });
      return {
        segmentsIn: stitched.segmentsIn,
        chainsOut: stitched.chainsOut,
        totalMeters: stitched.totalMeters,
        maxGapMeters: stitched.maxGapMeters,
        gapCount: stitched.gaps.length,
        rawVertices: corridor.coordinates.length,
        simplifiedVertices: simplified.coordinates.length,
        insideAustria,
        bounds,
      };
    `,
      {
        results: {
          danube: { rows: ways, meta: { result: "danube" } },
          country: {
            rows: [
              {
                type: "Feature",
                id: "at",
                geometry: austriaBox,
                properties: { name: "Austria" },
              },
            ],
            meta: { result: "country" },
          },
        },
      },
    );
    const elapsedMs = performance.now() - t0;

    const summary = out.value as {
      segmentsIn: number;
      chainsOut: number;
      totalMeters: number;
      maxGapMeters: number;
      gapCount: number;
      rawVertices: number;
      simplifiedVertices: number;
      insideAustria: boolean;
      bounds: [number, number, number, number];
    };

    expect(summary.segmentsIn).toBe(120);
    expect(summary.chainsOut).toBe(1);
    expect(summary.gapCount).toBe(3);
    expect(summary.maxGapMeters).toBeCloseTo(45, 0);
    expect(summary.totalMeters).toBeGreaterThan(280_000);
    expect(summary.insideAustria).toBe(true);
    expect(summary.simplifiedVertices).toBeLessThan(summary.rawVertices / 2);
    expect(summary.bounds[0]).toBeCloseTo(13.45, 2);
    expect(summary.bounds[2]).toBeGreaterThan(16.9);
    expect(out.collection?.features).toHaveLength(1);
    expect(out.collection?.features[0]?.geometry.type).toBe("LineString");
    expect(elapsedMs).toBeLessThan(100);
  });

  test("repeated geo.within checks against a high-vertex country multipolygon with hole run rapidly without timing out", async () => {
    // Build a 1,000-vertex polygonal ring (simulating a detailed country boundary) with an interior enclave hole
    const outerRing: Position[] = [];
    const nOuter = 1000;
    for (let i = 0; i < nOuter; i++) {
      const a = (i / nOuter) * Math.PI * 2;
      outerRing.push([15.0 + 2.0 * Math.cos(a), 48.0 + 1.0 * Math.sin(a)]);
    }
    outerRing.push([...outerRing[0]!]);

    const holeRing: Position[] = [];
    const nHole = 120;
    for (let i = 0; i < nHole; i++) {
      const a = (i / nHole) * Math.PI * 2;
      holeRing.push([15.0 + 0.3 * Math.cos(a), 48.0 + 0.15 * Math.sin(a)]);
    }
    holeRing.push([...holeRing[0]!]);

    const country: MultiPolygon = {
      type: "MultiPolygon",
      coordinates: [[outerRing, holeRing]],
    };

    const points: Position[] = [];
    for (let i = 0; i < 200; i++) {
      const lon = 12.5 + (i % 20) * 0.26;
      const lat = 46.8 + Math.floor(i / 20) * 0.25;
      points.push([lon, lat]);
    }
    // Add explicit interior, hole, and exterior points
    points.push([16.0, 48.0], [15.0, 48.0], [19.0, 50.0]);

    const t0 = performance.now();
    const out = await runCode(
      `
      let inside = 0;
      for (const p of data.points) {
        if (geo.within(p, data.country)) inside++;
      }
      return {
        inside,
        solidHit: geo.within([16.0, 48.0], data.country),
        holeHit: geo.within([15.0, 48.0], data.country),
        outsideHit: geo.within([19.0, 50.0], data.country),
      };
    `,
      { country, points },
    );
    const elapsedMs = performance.now() - t0;

    const v = out.value as {
      inside: number;
      solidHit: boolean;
      holeHit: boolean;
      outsideHit: boolean;
    };
    expect(v.solidHit).toBe(true);
    expect(v.holeHit).toBe(false);
    expect(v.outsideHit).toBe(false);
    expect(v.inside).toBeGreaterThan(50);
    expect(elapsedMs).toBeLessThan(1500);
  });
});
