import { beforeAll, describe, expect, test } from "bun:test";
import { initSync } from "../packages/routing/pkg/atlas_routing_wasm";
import { PagedRouter, type CellRead } from "../packages/routing/src/paged";
import { RoutingComposition } from "../packages/routing/src/composition";
import { project } from "../packages/format/src/index";
import type { Position } from "../packages/routing/src/index";
import { transportFixture, points as fixturePoints } from "./helpers/transport-fixture";

beforeAll(async () => {
  initSync({
    module: await Bun.file(
      new URL(
        "../packages/routing/pkg/atlas_routing_wasm_bg.wasm",
        import.meta.url,
      ),
    ).arrayBuffer(),
  });
});

function haversine(a: Position, b: Position) {
  const dlat = ((b[1] - a[1]) * Math.PI) / 180;
  const dlon = ((b[0] - a[0]) * Math.PI) / 180;
  const h =
    Math.sin(dlat / 2) ** 2 +
    Math.cos((a[1] * Math.PI) / 180) *
      Math.cos((b[1] * Math.PI) / 180) *
      Math.sin(dlon / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

function cellAt(z: number, p: Position): [number, number] {
  const n = 1 << z;
  const [mx, my] = project(p[0], p[1]);
  return [
    Math.max(0, Math.min(n - 1, Math.floor(mx * n))),
    Math.max(0, Math.min(n - 1, Math.floor(my * n))),
  ];
}

interface RawNode {
  id: number;
  position: Position;
}
interface RawSeg {
  a: number;
  b: number;
  way: number;
  directions: number;
  costs: [number, number];
  ordinal: number;
}
interface RawWayMeta {
  way: number;
  name?: string;
  roadClass: number;
  roundabout?: boolean;
}

function encodeRcl4(
  x: number,
  y: number,
  profile: number,
  nodes: RawNode[],
  segs: RawSeg[],
  meta: RawWayMeta[] = [],
): Uint8Array {
  const encoder = new TextEncoder();
  const strings: Uint8Array[] = [];
  const strMap = new Map<string, number>();
  const metaRows = [...meta]
    .sort((a, b) => a.way - b.way)
    .map((m) => {
      let nameIdx = 0xffffffff;
      if (m.name) {
        let idx = strMap.get(m.name);
        if (idx === undefined) {
          idx = strings.length;
          strMap.set(m.name, idx);
          strings.push(encoder.encode(m.name));
        }
        nameIdx = idx;
      }
      return {
        way: m.way,
        nameIdx,
        roadClass: m.roadClass,
        flags: m.roundabout ? 1 : 0,
      };
    });

  const sortedSegs = [...segs].sort(
    (a, b) => a.way - b.way || a.ordinal - b.ordinal,
  );
  const rte2Len = 20 + nodes.length * 24 + sortedSegs.length * 28;
  const idsLen = sortedSegs.length * 16;
  const hasMeta = metaRows.length > 0;
  const metaLen = hasMeta
    ? 4 +
      strings.reduce((n, b) => n + 2 + b.length, 0) +
      4 +
      metaRows.length * 14
    : 0;
  const out = new Uint8Array(16 + rte2Len + idsLen + 4 + metaLen);
  const v = new DataView(out.buffer);

  out.set(encoder.encode("RCL4"), 0);
  v.setUint32(4, 14, true);
  v.setUint32(8, x, true);
  v.setUint32(12, y, true);

  let p = 16;
  out.set(encoder.encode("RTE2"), p);
  v.setUint32(p + 4, nodes.length, true);
  v.setUint32(p + 8, sortedSegs.length, true);
  v.setUint32(p + 12, 0, true);
  v.setUint32(p + 16, profile, true);
  p += 20;

  for (const n of nodes) {
    v.setBigInt64(p, BigInt(n.id), true);
    v.setFloat64(p + 8, n.position[0], true);
    v.setFloat64(p + 16, n.position[1], true);
    p += 24;
  }
  for (const s of sortedSegs) {
    v.setUint32(p, s.a, true);
    v.setUint32(p + 4, s.b, true);
    v.setBigInt64(p + 8, BigInt(s.way), true);
    v.setUint8(p + 16, s.directions);
    v.setFloat32(p + 20, s.costs[0], true);
    v.setFloat32(p + 24, s.costs[1], true);
    p += 28;
  }
  for (const s of sortedSegs) {
    const id = (BigInt(s.way) << 32n) | BigInt(s.ordinal);
    v.setBigUint64(p, id & 0xffffffffffffffffn, true);
    v.setBigUint64(p + 8, id >> 64n, true);
    p += 16;
  }
  v.setUint32(p, hasMeta ? 1 : 0, true);
  p += 4;
  if (hasMeta) {
    v.setUint32(p, strings.length, true);
    p += 4;
    for (const s of strings) {
      v.setUint16(p, s.length, true);
      out.set(s, p + 2);
      p += 2 + s.length;
    }
    v.setUint32(p, metaRows.length, true);
    p += 4;
    for (const m of metaRows) {
      v.setBigInt64(p, BigInt(m.way), true);
      v.setUint32(p + 8, m.nameIdx, true);
      v.setUint8(p + 12, m.roadClass);
      v.setUint8(p + 13, m.flags);
      p += 14;
    }
  }
  return out;
}

function encodeMld1(params: {
  z: 11 | 8;
  x: number;
  y: number;
  profile: number;
  nodes: Array<{
    id: number;
    position: Position;
    restricted?: boolean;
    entry?: boolean;
    exit?: boolean;
  }>;
  portals: Array<{ nodeIdx: number; way: number; before: number }>;
  shortcuts: Array<{
    from: number;
    to: number;
    first: number;
    seconds: number;
    meters: number;
  }>;
  crossOut: Array<{
    fromIdx: number;
    toId: number;
    toPosition: Position;
    way: number;
    seconds: number;
    meters: number;
    toRestricted?: boolean;
  }>;
  crossIn: Array<{
    toIdx: number;
    fromId: number;
    fromPosition: Position;
    way: number;
    seconds: number;
    meters: number;
    fromRestricted?: boolean;
  }>;
}): Uint8Array {
  const { z, x, y, profile, nodes, portals, shortcuts, crossOut, crossIn } =
    params;
  const len =
    44 +
    nodes.length * 25 +
    portals.length * 20 +
    shortcuts.length * 28 +
    crossOut.length * 53 +
    crossIn.length * 53;
  const out = new Uint8Array(len);
  const v = new DataView(out.buffer);
  out.set(new TextEncoder().encode("MLD1"), 0);
  v.setUint32(4, z, true);
  v.setUint32(8, x, true);
  v.setUint32(12, y, true);
  v.setUint32(16, profile, true);
  v.setUint32(20, nodes.length, true);
  v.setUint32(24, portals.length, true);
  v.setUint32(28, shortcuts.length, true);
  v.setUint32(32, crossOut.length, true);
  v.setUint32(36, crossIn.length, true);
  v.setUint32(40, 0, true);
  let p = 44;
  for (const n of nodes) {
    v.setBigInt64(p, BigInt(n.id), true);
    v.setFloat64(p + 8, n.position[0], true);
    v.setFloat64(p + 16, n.position[1], true);
    v.setUint8(
      p + 24,
      (n.restricted ? 1 : 0) | (n.entry ? 2 : 0) | (n.exit ? 4 : 0),
    );
    p += 25;
  }
  for (const pt of portals) {
    v.setUint32(p, pt.nodeIdx, true);
    v.setBigInt64(p + 4, BigInt(pt.way), true);
    v.setBigInt64(p + 12, BigInt(pt.before), true);
    p += 20;
  }
  for (const sc of shortcuts) {
    v.setUint32(p, sc.from, true);
    v.setUint32(p + 4, sc.to, true);
    v.setUint32(p + 8, sc.first, true);
    v.setFloat64(p + 12, sc.seconds, true);
    v.setFloat64(p + 20, sc.meters, true);
    p += 28;
  }
  for (const e of crossOut) {
    v.setUint32(p, e.fromIdx, true);
    v.setBigInt64(p + 4, BigInt(e.toId), true);
    v.setFloat64(p + 12, e.toPosition[0], true);
    v.setFloat64(p + 20, e.toPosition[1], true);
    v.setBigInt64(p + 28, BigInt(e.way), true);
    v.setFloat64(p + 36, e.seconds, true);
    v.setFloat64(p + 44, e.meters, true);
    v.setUint8(p + 52, e.toRestricted ? 1 : 0);
    p += 53;
  }
  for (const e of crossIn) {
    v.setUint32(p, e.toIdx, true);
    v.setBigInt64(p + 4, BigInt(e.fromId), true);
    v.setFloat64(p + 12, e.fromPosition[0], true);
    v.setFloat64(p + 20, e.fromPosition[1], true);
    v.setBigInt64(p + 28, BigInt(e.way), true);
    v.setFloat64(p + 36, e.seconds, true);
    v.setFloat64(p + 44, e.meters, true);
    v.setUint8(p + 52, e.fromRestricted ? 1 : 0);
    p += 53;
  }
  return out;
}

/** Build a polyline graph across z14 cells with RCL4 street metadata. */
function buildChainCells(
  chain: Position[],
  profile: number,
  speedMps: number,
  ways: Array<{ way: number; name: string; roadClass: number }>,
) {
  const cellSegs = new Map<string, number[]>();
  for (let i = 0; i < chain.length - 1; i++) {
    const a = cellAt(14, chain[i]!);
    const b = cellAt(14, chain[i + 1]!);
    for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) {
      for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++) {
        const key = `routing/driving/cells/14/${x}/${y}`;
        const list = cellSegs.get(key) ?? [];
        list.push(i);
        cellSegs.set(key, list);
      }
    }
  }
  const blocks = new Map<string, Uint8Array>();
  for (const [key, segIndices] of cellSegs) {
    const parts = key.split("/");
    const x = Number(parts[4]);
    const y = Number(parts[5]);
    const nodeIds = [
      ...new Set(segIndices.flatMap((i) => [i, i + 1])),
    ].sort((a, b) => a - b);
    const nodes: RawNode[] = nodeIds.map((idx) => ({
      id: idx + 1,
      position: chain[idx]!,
    }));
    const segs: RawSeg[] = segIndices.map((idx) => {
      const m = haversine(chain[idx]!, chain[idx + 1]!);
      const sec = Math.fround(m / speedMps) + 0.001;
      const w = ways[idx % ways.length]!;
      return {
        a: nodeIds.indexOf(idx),
        b: nodeIds.indexOf(idx + 1),
        way: w.way,
        directions: 3,
        costs: [sec, sec],
        ordinal: idx,
      };
    });
    const usedWays = new Set(segs.map((s) => s.way));
    const meta: RawWayMeta[] = ways
      .filter((w) => usedWays.has(w.way))
      .map((w) => ({ way: w.way, name: w.name, roadClass: w.roadClass }));
    blocks.set(key, encodeRcl4(x, y, profile, nodes, segs, meta));
  }
  return blocks;
}

describe("Phase 3: MLD/CRP, RCL4, Maneuvers, Waypoints, Isodistance & Cancellation", () => {
  test("turn-by-turn maneuvers, RCL4 street names, multi-stop waypoints, and configurable snap limits", async () => {
    // L-shaped route going East on "Main St", then North on "Oak Ave", then East on "Park Way".
    const chain: Position[] = [
      [16.0, 48.0],
      [16.004, 48.0], // East (~298m)
      [16.004, 48.003], // North (~334m) -> left turn!
      [16.008, 48.003], // East (~298m) -> right turn!
    ];
    const ways = [
      { way: 101, name: "Main St", roadClass: 3 }, // Primary
      { way: 102, name: "Oak Ave", roadClass: 4 }, // Secondary
      { way: 103, name: "Park Way", roadClass: 6 }, // Residential
    ];
    const blocks = buildChainCells(chain, 2, 13.88, ways);
    let readCount = 0;
    const router = new PagedRouter(
      "rcl4-snap",
      async (key) => {
        readCount++;
        const bytes = blocks.get(key);
        return bytes
          ? { bytes, fetchedBytes: bytes.byteLength }
          : { empty: true, fetchedBytes: 0 };
      },
      () => {},
      async () => {},
    );

    try {
      // 1. Single route with maneuvers + RCL4 street metadata
      const res = await router.route(
        chain[0]!,
        chain[3]!,
        "driving",
        "routing/driving/cells",
      );
      expect(res.status).toBe("found");
      if (res.status !== "found") throw new Error("expected route");
      expect(res.maneuvers).toBeDefined();
      const types = res.maneuvers!.map((m) => m.type);
      expect(types).toEqual(["depart", "left", "right", "arrive"]);
      expect(res.maneuvers![0]!.streetName).toBe("Main St");
      expect(res.maneuvers![0]!.roadClass).toBe("primary");
      expect(res.maneuvers![1]!.streetName).toBe("Oak Ave");
      expect(res.maneuvers![1]!.roadClass).toBe("secondary");
      expect(res.maneuvers![1]!.bearingDelta).toBeLessThan(-55);
      expect(res.maneuvers![2]!.streetName).toBe("Park Way");
      expect(res.maneuvers![2]!.bearingDelta).toBeGreaterThan(55);
      const sumMeters = res.maneuvers!.reduce((s, m) => s + m.meters, 0);
      expect(sumMeters).toBeCloseTo(res.meters, 3);

      // 2. Multi-stop waypoints reusing warm cell cache (0 additional reads!)
      const readsBefore = readCount;
      const multi = await router.routeWaypoints(
        [chain[0]!, chain[1]!, chain[2]!, chain[3]!],
        "driving",
        "routing/driving/cells",
      );
      expect(multi.status).toBe("found");
      if (multi.status !== "found") throw new Error("expected multi-stop");
      expect(multi.legs?.length).toBe(3);
      expect(multi.meters).toBeCloseTo(res.meters, 3);
      expect(multi.coordinates).toEqual(res.coordinates);
      expect(multi.graphBytes).toBe(0);
      expect(readCount).toBe(readsBefore);

      // 3. Configurable snapLimitMeters: point ~400m south of chain[0]
      const offsetStart: Position = [16.0, 47.9964];
      const tooFar = await router.route(
        offsetStart,
        chain[3]!,
        "driving",
        "routing/driving/cells",
      );
      expect(tooFar.status).toBe("unsnappable");
      if (tooFar.status === "unsnappable") {
        expect(tooFar.limitMeters).toBe(150);
      }

      const snapped = await router.route(
        offsetStart,
        chain[3]!,
        "driving",
        "routing/driving/cells",
        { snapLimitMeters: 600 },
      );
      expect(snapped.status).toBe("found");
      if (snapped.status === "found") {
        expect(snapped.start.distanceMeters).toBeGreaterThan(350);
        expect(snapped.start.distanceMeters).toBeLessThan(450);
      }

      // Invalid snap limit rejected before search
      expect(() =>
        router.route(chain[0]!, chain[3]!, "driving", "routing/driving/cells", {
          snapLimitMeters: 2500,
        }),
      ).toThrow("Snap limit");
    } finally {
      router.destroy();
    }
  });

  test("MLD1 macro-cell overlay ascends to z11, batches parallel cell fetches, and matches flat Dijkstra", async () => {
    // 7-node east-west highway spanning 3 distinct z11 macro-cells:
    // nodes 1-2 strictly inside m11_west, nodes 3-4-5 inside m11_mid, nodes 6-7 strictly inside m11_east.
    const chain: Position[] = [
      [16.0, 48.0],
      [16.05, 48.0],
      [16.2, 48.0],
      [16.25, 48.0],
      [16.3, 48.0],
      [16.42, 48.0],
      [16.45, 48.0],
    ];
    const m11 = chain.map((p) => cellAt(11, p));
    expect(m11[0]![0]).toBe(m11[1]![0]);
    expect(m11[1]![0]).toBeLessThan(m11[2]![0]);
    expect(m11[2]![0]).toBe(m11[3]![0]);
    expect(m11[3]![0]).toBe(m11[4]![0]);
    expect(m11[4]![0]).toBeLessThan(m11[5]![0]);
    expect(m11[5]![0]).toBe(m11[6]![0]);

    const speed = 25.0; // m/s
    const ways = [{ way: 500, name: "Autobahn A1", roadClass: 1 }];
    const baseBlocks = buildChainCells(chain, 2, speed, ways);

    // Exact segment durations matching encodeRcl4's float32 cost rounding.
    const segCost = (i: number) => {
      const m = haversine(chain[i]!, chain[i + 1]!);
      return { m, s: Math.fround(Math.fround(m / speed) + 0.001) };
    };
    const e12 = segCost(1); // node 2 -> node 3 (crosses into m11_mid)
    const e23 = segCost(2); // node 3 -> node 4 (internal m11_mid)
    const e34 = segCost(3); // node 4 -> node 5 (internal m11_mid)
    const e45 = segCost(4); // node 5 -> node 6 (crosses out of m11_mid)

    // Build exact z11 MLD1 cell for the middle macro-cell (nodes 3 and 5 are boundary nodes).
    const midAddr = m11[2]!;
    const mldKey = `routing/driving/cells/11/${midAddr[0]}/${midAddr[1]}`;
    const mldBytes = encodeMld1({
      z: 11,
      x: midAddr[0],
      y: midAddr[1],
      profile: 2,
      nodes: [
        { id: 3, position: chain[2]!, entry: true, exit: true },
        { id: 5, position: chain[4]!, entry: true, exit: true },
      ],
      portals: [
        { nodeIdx: 0, way: 0, before: 0 },
        { nodeIdx: 1, way: 0, before: 0 },
      ],
      shortcuts: [
        {
          from: 0,
          to: 1,
          first: 0,
          seconds: e23.s + e34.s,
          meters: e23.m + e34.m,
        },
        {
          from: 1,
          to: 0,
          first: 1,
          seconds: e23.s + e34.s,
          meters: e23.m + e34.m,
        },
      ],
      crossOut: [
        {
          fromIdx: 0,
          toId: 2,
          toPosition: chain[1]!,
          way: 500,
          seconds: e12.s,
          meters: e12.m,
        },
        {
          fromIdx: 1,
          toId: 6,
          toPosition: chain[5]!,
          way: 500,
          seconds: e45.s,
          meters: e45.m,
        },
      ],
      crossIn: [
        {
          toIdx: 0,
          fromId: 2,
          fromPosition: chain[1]!,
          way: 500,
          seconds: e12.s,
          meters: e12.m,
        },
        {
          toIdx: 1,
          fromId: 6,
          fromPosition: chain[5]!,
          way: 500,
          seconds: e45.s,
          meters: e45.m,
        },
      ],
    });

    const allBlocks = new Map(baseBlocks);
    allBlocks.set(mldKey, mldBytes);

    let inFlight = 0;
    let maxConcurrent = 0;
    const requestedKeys: string[] = [];
    const mldRouter = new PagedRouter(
      "mld-snap",
      async (key) => {
        requestedKeys.push(key);
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await Bun.sleep(2);
        inFlight--;
        const bytes = allBlocks.get(key);
        return bytes
          ? { bytes, fetchedBytes: bytes.byteLength }
          : { empty: true, fetchedBytes: 0 };
      },
      () => {},
      async () => {},
    );
    const flatRouter = new PagedRouter(
      "flat-snap",
      async (key) => {
        const bytes = baseBlocks.get(key);
        return bytes
          ? { bytes, fetchedBytes: bytes.byteLength }
          : { empty: true, noOverlay: true, fetchedBytes: 0 };
      },
      () => {},
      async () => {},
    );

    try {
      const [mldRes, flatRes] = await Promise.all([
        mldRouter.route(chain[0]!, chain[6]!, "driving", "routing/driving/cells"),
        flatRouter.route(chain[0]!, chain[6]!, "driving", "routing/driving/cells"),
      ]);
      expect(mldRes.status).toBe("found");
      expect(flatRes.status).toBe("found");
      if (mldRes.status !== "found" || flatRes.status !== "found")
        throw new Error("expected routes");
      expect(mldRes.seconds!).toBeCloseTo(flatRes.seconds!, 5);
      expect(mldRes.meters).toBeCloseTo(flatRes.meters, 2);
      expect(mldRes.coordinates).toEqual(flatRes.coordinates);
      expect(requestedKeys).toContain(mldKey);
      expect(maxConcurrent).toBeGreaterThan(1);
    } finally {
      mldRouter.destroy();
      flatRouter.destroy();
    }
  });

  test("AbortSignal cancellation preserves the 96 MiB WASM cell cache and profile switches stay warm", async () => {
    const f = await transportFixture();
    let reads = 0;
    let delayNext = false;
    const router = new PagedRouter(
      f.reader.index.manifest.snapshot,
      async (key): Promise<CellRead> => {
        reads++;
        if (delayNext) await Bun.sleep(40);
        const bytes = await f.reader.block(key).catch(() => undefined);
        return bytes
          ? { bytes, fetchedBytes: bytes.byteLength }
          : { empty: true, noOverlay: true, fetchedBytes: 0 };
      },
      () => {},
      async () => {},
    );

    try {
      // 1. Warm up walking profile cells
      const walk1 = await router.route(
        fixturePoints[0]!,
        fixturePoints[2]!,
        "walking",
        "routing/walking/cells",
      );
      expect(walk1.status).toBe("found");
      const warmWalkCells = router.residentCells;
      expect(warmWalkCells).toBeGreaterThan(0);

      // 2. Start driving route and abort it mid-flight
      delayNext = true;
      const ac = new AbortController();
      const pending = router.route(
        fixturePoints[0]!,
        fixturePoints[2]!,
        "driving",
        "routing/driving/cells",
        { signal: ac.signal },
      );
      setTimeout(() => ac.abort(), 10);
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      delayNext = false;

      // 3. Cache is STILL warm after AbortSignal cancellation!
      expect(router.residentCells).toBeGreaterThanOrEqual(warmWalkCells);

      // 4. Re-running walking profile after driving + cancel needs ZERO cell reads!
      const readsBefore = reads;
      const walk2 = await router.route(
        fixturePoints[0]!,
        fixturePoints[2]!,
        "walking",
        "routing/walking/cells",
      );
      expect(walk2.status).toBe("found");
      expect(walk2.graphBytes).toBe(0);
      expect(reads).toBe(readsBefore);
    } finally {
      router.destroy();
      f.router.destroy();
    }
  });

  test("marching-squares isochrones and distance-based isodistance bands work through WASM", async () => {
    const f = await transportFixture();
    try {
      const dist = await f.router.isochrone(
        fixturePoints[0]!,
        [80, 160, 260],
        "walking",
        { unit: "meters" },
      );
      expect(dist.status).toBe("reachable");
      if (dist.status !== "reachable") throw new Error("expected reachable");
      expect(dist.unit).toBe("meters");
      expect(dist.contours.features.map((ft) => ft.properties.meters)).toEqual([
        80, 160, 260,
      ]);
      const areas = dist.contours.features.map((ft) => ft.properties.areaKm2);
      expect(areas[0]!).toBeGreaterThan(0);
      expect(areas[0]!).toBeLessThanOrEqual(areas[1]!);
      expect(areas[1]!).toBeLessThanOrEqual(areas[2]!);
    } finally {
      f.router.destroy();
    }
  });

  test("RoutingComposition checks overlapping sources in parallel", async () => {
    const f1 = await transportFixture();
    const f2 = await transportFixture();
    const r1 = await f1.open();
    const r2 = await f2.open();
    let inFlight = 0;
    let maxParallel = 0;
    for (const r of [r1, r2]) {
      const orig = r.spatial.bind(r);
      r.spatial = async (...args) => {
        inFlight++;
        maxParallel = Math.max(maxParallel, inFlight);
        await Bun.sleep(10);
        try {
          return await orig(...args);
        } finally {
          inFlight--;
        }
      };
    }
    try {
      const comp = new RoutingComposition([
        { id: "a", reader: r1 },
        { id: "b", reader: r2 },
      ]);
      const key = f1.inputs[0]!.key;
      const res = await comp.read(key);
      expect(res.bytes).toBeDefined();
      expect(maxParallel).toBe(2);
    } finally {
      r1.dispose();
      r2.dispose();
      f1.router.destroy();
      f2.router.destroy();
    }
  });
});
