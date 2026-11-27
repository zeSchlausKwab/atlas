import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import {
  CellWalkingRouter,
  initSync,
} from "../packages/routing/pkg/atlas_routing_wasm";
import {
  decodeStepBin,
  PagedRouter,
  type CellRead,
  type RoutingProgress,
} from "../packages/routing/src/paged";
import {
  AtlasRouter,
  validateMatrix,
  type Position,
} from "../packages/routing/src/index";
import { RoutingComposition } from "../packages/routing/src/composition";
import {
  AtlasReader,
  FileSource,
  HttpSource,
} from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import {
  project,
  TRANSPORT_MODES,
  type Manifest,
} from "../packages/format/src/index";
import { operationCatalog } from "../packages/format/src/capabilities";
import {
  AtlasEngine,
  RemoteOperations,
} from "../packages/operations/src/index";
import { createApiHandler } from "../apps/server/api";
import { OperationSession } from "../apps/web/src/operations";
import { preparePackage } from "../packages/provisioning/src/prepare";
import type { PackageSelection } from "../packages/provisioning/src/selection";
import { transportFixture, points } from "./helpers/transport-fixture";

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

function encodeRcl4(
  x: number,
  y: number,
  profile: number,
  nodes: Array<{ id: number; position: Position }>,
  segs: Array<{
    a: number;
    b: number;
    way: number;
    directions: number;
    costs: [number, number];
    ordinal: number;
  }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const sortedSegs = [...segs].sort(
    (a, b) => a.way - b.way || a.ordinal - b.ordinal,
  );
  const rte2Len = 20 + nodes.length * 24 + sortedSegs.length * 28;
  const idsLen = sortedSegs.length * 16;
  const out = new Uint8Array(16 + rte2Len + idsLen + 4);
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
  v.setUint32(p, 0, true);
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

describe("compact binary Step ABI (step_bin)", () => {
  test("step_bin & step_bin_limit match JSON step across Running, NeedBlocks, Complete, Reachable, and BudgetExceeded", async () => {
    const f = await transportFixture();
    try {
      const cells = new Map(f.inputs.map((b) => [b.key, b.bytes]));
      const prefix = "routing/walking/cells";
      const kernel = CellWalkingRouter.with_limits(16 * 1024 * 1024, 50_000);
      try {
        kernel.set_profile(0);
        kernel.set_mld_enabled(false);
        kernel.begin(...points[0]!, ...points[2]!);

        // First call returns NeedBlocks (tag 1) with mandatory == cells.length
        const needBuf = kernel.step_bin_limit(1);
        expect(needBuf[0]).toBe(1);
        const needStep = decodeStepBin(needBuf, prefix);
        expect(needStep.status).toBe("need-blocks");
        if (needStep.status !== "need-blocks") throw new Error("expected need");
        expect(needStep.mandatory).toBe(needStep.cells.length);
        expect(needStep.visited).toBe(0);

        // Verify JSON step_limit produces identical keys & mandatory
        const needJson = JSON.parse(kernel.step_limit(1)) as {
          status: string;
          keys: string[];
          mandatory: number;
          visited: number;
        };
        expect(needJson.status).toBe("need-blocks");
        expect(needJson.mandatory).toBe(needStep.mandatory);
        expect(
          needJson.keys.map((k) => k.replace("routing/cells", prefix)),
        ).toEqual(needStep.cells.map((c) => c.key));

        // Load needed cells, then step with limit=1 to observe Running (tag 0) and Complete (tag 3)
        for (const c of needStep.cells) {
          const b = cells.get(c.key);
          if (b) kernel.load(b);
          else kernel.empty_at(c.z, c.x, c.y);
        }

        let sawRunning = false;
        let finalRoute: any;
        for (let iter = 0; iter < 100; iter++) {
          const buf = kernel.step_bin_limit(1);
          const decoded = decodeStepBin(buf, prefix);
          if (decoded.status === "running") {
            expect(buf.byteLength).toBe(5);
            sawRunning = true;
          } else if (decoded.status === "need-blocks") {
            for (const c of decoded.cells) {
              const b = cells.get(c.key);
              if (b) kernel.load(b);
              else kernel.empty_at(c.z, c.x, c.y);
            }
          } else if (decoded.status === "complete") {
            expect(buf[0]).toBe(3);
            finalRoute = decoded.result;
            break;
          }
        }
        expect(sawRunning).toBe(true);
        expect(finalRoute?.status).toBe("found");
        expect(finalRoute.seconds).toBeCloseTo(240, 4);

        // Isochrone produces Reachable (tag 4)
        kernel.begin_isochrone(...points[0]!, new Float64Array([60, 180]));
        let reachable: any;
        for (let iter = 0; iter < 50; iter++) {
          const buf = kernel.step_bin();
          const decoded = decodeStepBin(buf, prefix);
          if (decoded.status === "need-blocks") {
            for (const c of decoded.cells) {
              const b = cells.get(c.key);
              if (b) kernel.load(b);
              else kernel.empty_at(c.z, c.x, c.y);
            }
          } else if (decoded.status === "reachable") {
            expect(buf[0]).toBe(4);
            reachable = decoded.result;
            break;
          }
        }
        expect(reachable?.status).toBe("reachable");
        expect(reachable.contours.features).toHaveLength(2);
      } finally {
        kernel.free();
      }

      // BudgetExceeded (tag 2) binary decoding check
      const budgetBuf = new Uint8Array(5);
      budgetBuf[0] = 2;
      new DataView(budgetBuf.buffer).setUint32(1, 9876, true);
      expect(decodeStepBin(budgetBuf, prefix)).toEqual({
        status: "budget-exceeded",
        visited: 9876,
      });
    } finally {
      f.router.destroy();
      f.reader.dispose();
    }
  });

  test("PagedRouter pause & resume on missing-data works end-to-end with step_bin", async () => {
    const f = await transportFixture();
    try {
      const cells = new Map(f.inputs.map((b) => [b.key, b.bytes]));
      const prefix = "routing/walking/cells";
      let blockMissing = true;
      const missingKey = [...cells.keys()].find((k) => k.startsWith(prefix))!;

      const router = new PagedRouter(
        f.reader.index.manifest.snapshot,
        async (key): Promise<CellRead> => {
          if (blockMissing && key === missingKey) {
            return {
              missing: true,
              reason: "Temporarily offline",
              fetchedBytes: 0,
            };
          }
          const bytes = cells.get(key);
          return bytes
            ? { bytes, fetchedBytes: bytes.byteLength }
            : { empty: true, fetchedBytes: 0 };
        },
        () => {},
        async () => {},
      );
      try {
        const paused = await router.route(
          points[0]!,
          points[2]!,
          "walking",
          prefix,
        );
        expect(paused.status).toBe("missing-data");
        if (paused.status === "missing-data") {
          expect(paused.missing).toContain(missingKey);
        }

        blockMissing = false;
        const resumed = await router.route(
          points[0]!,
          points[2]!,
          "walking",
          prefix,
        );
        expect(resumed.status).toBe("found");
        if (resumed.status === "found") {
          expect(resumed.seconds).toBeCloseTo(240, 4);
        }
      } finally {
        router.destroy();
      }
    } finally {
      f.router.destroy();
      f.reader.dispose();
    }
  });
});

describe("Travel-Time & Distance Matrix API", () => {
  test("validateMatrix enforces point counts, bounds, and pair limits", () => {
    expect(() => validateMatrix([], [[16, 48]])).toThrow("Origins");
    expect(() => validateMatrix([[16, 48]], [])).toThrow("Destinations");
    expect(() => validateMatrix([[200, 48]], [[16, 48]])).toThrow("Origins");
    expect(() => validateMatrix([[16, 48]], [[16, Number.NaN]])).toThrow(
      "Destinations",
    );
    const fiftyOne: Position[] = Array.from({ length: 51 }, (_, i) => [
      16 + i * 0.001,
      48,
    ]);
    expect(() => validateMatrix(fiftyOne, [[16, 48]])).toThrow("Origins");
    expect(() => validateMatrix([[16, 48]], fiftyOne)).toThrow("Destinations");
    const forty: Position[] = Array.from({ length: 40 }, (_, i) => [
      16 + i * 0.001,
      48,
    ]);
    const thirty: Position[] = Array.from({ length: 30 }, (_, i) => [
      16 + i * 0.001,
      48.01,
    ]);
    expect(() => validateMatrix(forty, thirty, 1000)).toThrow("maximum of 1000");
    expect(() => validateMatrix(forty, thirty, 2500)).not.toThrow();
  });

  test("PagedRouter.matrix and AtlasRouter.matrix match route() with warm cache reuse, one-way asymmetry, and diagonal 0s", async () => {
    const f = await transportFixture();
    try {
      const cells = new Map(f.inputs.map((b) => [b.key, b.bytes]));
      const readCounts = new Map<string, number>();
      const progressEvents: RoutingProgress[] = [];

      const paged = new PagedRouter(
        f.reader.index.manifest.snapshot,
        async (key): Promise<CellRead> => {
          readCounts.set(key, (readCounts.get(key) ?? 0) + 1);
          const bytes = cells.get(key);
          if (!bytes) return { empty: true, noOverlay: true, fetchedBytes: 0 };
          return { bytes, fetchedBytes: bytes.byteLength };
        },
        (p) => progressEvents.push(p),
        async () => {},
      );
      try {
        // Walking (bidirectional) 3x3 matrix
        const walkMatrix = await paged.matrix(
          points,
          points,
          "walking",
          "routing/walking/cells",
        );
        expect(walkMatrix.status).toBe("ok");
        expect(walkMatrix.profile).toBe("walking");
        expect(walkMatrix.durations).toHaveLength(3);
        expect(walkMatrix.distances).toHaveLength(3);
        expect(walkMatrix.origins.every((s) => s !== null)).toBe(true);
        expect(walkMatrix.destinations.every((s) => s !== null)).toBe(true);
        expect(progressEvents.at(-1)?.phase).toBe("complete");

        // Compare every pair against full route()
        for (let i = 0; i < points.length; i++) {
          for (let j = 0; j < points.length; j++) {
            const single = await f.router.route(points[i]!, points[j]!, "walking");
            expect(single.status).toBe("found");
            if (single.status !== "found") throw new Error("expected found");
            expect(walkMatrix.durations[i]![j]).toBeCloseTo(single.seconds!, 6);
            expect(walkMatrix.distances[i]![j]).toBeCloseTo(single.meters, 6);
            if (i === j) {
              expect(walkMatrix.durations[i]![j]).toBe(0);
              expect(walkMatrix.distances[i]![j]).toBe(0);
              expect(walkMatrix.entries[i]![j]).toMatchObject({
                status: "found",
                seconds: 0,
                meters: 0,
                visited: 0,
              });
            }
          }
        }

        // Verify warm cache reuse: each walking cell was read at most ONCE across all 9 pairs!
        for (const [key, count] of readCounts) {
          if (key.includes("/14/")) expect(count).toBe(1);
        }

        // Second call on same warm router reuses WASM cache completely (0 fetches!)
        const readsBefore = [...readCounts.values()].reduce((a, b) => a + b, 0);
        const warm = await paged.matrix(
          points,
          points,
          "walking",
          "routing/walking/cells",
        );
        const readsAfter = [...readCounts.values()].reduce((a, b) => a + b, 0);
        expect(warm.status).toBe("ok");
        expect(warm.graphCached).toBe(true);
        expect(warm.graphBytes).toBe(0);
        expect(readsAfter).toBe(readsBefore);

        // Driving (one-way in transportFixture: directions = 1, only forward allowed!)
        const driveMatrix = await f.router.matrix(points, points, "driving");
        expect(driveMatrix.status).toBe("ok");
        expect(driveMatrix.durations[0]![2]).toBeCloseTo(40, 4);
        expect(driveMatrix.durations[0]![1]).toBeCloseTo(20, 4);
        expect(driveMatrix.durations[1]![1]).toBe(0);
        // Reverse on one-way street is unreachable -> no-route & null duration/distance
        expect(driveMatrix.durations[2]![0]).toBeNull();
        expect(driveMatrix.distances[2]![0]).toBeNull();
        expect(driveMatrix.entries[2]![0]?.status).toBe("no-route");
      } finally {
        paged.destroy();
      }
    } finally {
      f.router.destroy();
      f.reader.dispose();
    }
  });

  test("MLD summary-only matrix skips intermediate z14 child cells while matching full route()", async () => {
    // Build a 4-macro-cell east-west driving chain spanning z11 cells A -> B -> C -> D
    // so intermediate z11 cells B and C lie completely outside endpoint_z11.
    const chain: Position[] = [];
    for (let i = 0; i <= 40; i++) {
      chain.push([16.0 + i * 0.015, 48.0]);
    }
    const speedMps = 20; // 72 km/h
    const cellSegs = new Map<string, number[]>();
    for (let i = 0; i < chain.length - 1; i++) {
      const a = cellAt(14, chain[i]!);
      const b = cellAt(14, chain[i + 1]!);
      for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) {
        const key = `routing/driving/cells/14/${x}/${a[1]}`;
        cellSegs.set(key, [...(cellSegs.get(key) ?? []), i]);
      }
    }
    const blocks = new Map<string, Uint8Array>();
    for (const [key, segIndices] of cellSegs) {
      const parts = key.split("/");
      const x = Number(parts[4]);
      const y = Number(parts[5]);
      const nodeIndices = [
        ...new Set(segIndices.flatMap((i) => [i, i + 1])),
      ].sort((a, b) => a - b);
      const localIdx = new Map(nodeIndices.map((gi, li) => [gi, li]));
      const nodes = nodeIndices.map((gi) => ({
        id: 1000 + gi,
        position: chain[gi]!,
      }));
      const segs = segIndices.map((si) => {
        const secs = haversine(chain[si]!, chain[si + 1]!) / speedMps;
        return {
          a: localIdx.get(si)!,
          b: localIdx.get(si + 1)!,
          way: 500,
          directions: 3,
          costs: [secs, secs] as [number, number],
          ordinal: si,
        };
      });
      blocks.set(key, encodeRcl4(x, y, 2, nodes, segs));
    }

    // Build MLD1 z11 overlay blocks for every intermediate z11 macro-cell
    const byZ11 = new Map<string, { x: number; y: number; indices: number[] }>();
    for (let i = 0; i < chain.length; i++) {
      const [mx, my] = cellAt(11, chain[i]!);
      const k = `${mx}/${my}`;
      const bucket = byZ11.get(k) ?? { x: mx, y: my, indices: [] };
      bucket.indices.push(i);
      byZ11.set(k, bucket);
    }
    expect(byZ11.size).toBeGreaterThanOrEqual(3);

    for (const { x, y, indices } of byZ11.values()) {
      const first = indices[0]!;
      const last = indices[indices.length - 1]!;
      if (first === last) continue;
      const bNodes = [
        {
          id: 1000 + first,
          position: chain[first]!,
          entry: first > 0,
          exit: first > 0,
        },
        {
          id: 1000 + last,
          position: chain[last]!,
          entry: last < chain.length - 1,
          exit: last < chain.length - 1,
        },
      ];
      let metersTotal = 0;
      for (let i = first; i < last; i++) {
        metersTotal += haversine(chain[i]!, chain[i + 1]!);
      }
      const secsTotal = metersTotal / speedMps;
      const crossOut: Parameters<typeof encodeMld1>[0]["crossOut"] = [];
      const crossIn: Parameters<typeof encodeMld1>[0]["crossIn"] = [];
      if (first > 0) {
        const d = haversine(chain[first]!, chain[first - 1]!);
        crossOut.push({
          fromIdx: 0,
          toId: 1000 + first - 1,
          toPosition: chain[first - 1]!,
          way: 500,
          seconds: d / speedMps,
          meters: d,
        });
        crossIn.push({
          toIdx: 0,
          fromId: 1000 + first - 1,
          fromPosition: chain[first - 1]!,
          way: 500,
          seconds: d / speedMps,
          meters: d,
        });
      }
      if (last < chain.length - 1) {
        const d = haversine(chain[last]!, chain[last + 1]!);
        crossOut.push({
          fromIdx: 1,
          toId: 1000 + last + 1,
          toPosition: chain[last + 1]!,
          way: 500,
          seconds: d / speedMps,
          meters: d,
        });
        crossIn.push({
          toIdx: 1,
          fromId: 1000 + last + 1,
          fromPosition: chain[last + 1]!,
          way: 500,
          seconds: d / speedMps,
          meters: d,
        });
      }
      blocks.set(
        `routing/driving/cells/11/${x}/${y}`,
        encodeMld1({
          z: 11,
          x,
          y,
          profile: 2,
          nodes: bNodes,
          portals: [
            { nodeIdx: 0, way: 0, before: 0 },
            { nodeIdx: 1, way: 0, before: 0 },
          ],
          shortcuts: [
            {
              from: 0,
              to: 1,
              first: 0,
              seconds: secsTotal,
              meters: metersTotal,
            },
            {
              from: 1,
              to: 0,
              first: 1,
              seconds: secsTotal,
              meters: metersTotal,
            },
          ],
          crossOut,
          crossIn,
        }),
      );
    }

    const start = chain[0]!;
    const end = chain[chain.length - 1]!;
    const makeRouter = (fetched: Set<string>) =>
      new PagedRouter(
        "mld-matrix-snap",
        async (key): Promise<CellRead> => {
          const bytes = blocks.get(key);
          if (!bytes) return { empty: true, fetchedBytes: 0 };
          fetched.add(key);
          return { bytes, fetchedBytes: bytes.byteLength };
        },
        () => {},
        async () => {},
      );

    const routeFetched = new Set<string>();
    const routeRouter = makeRouter(routeFetched);
    const matrixFetched = new Set<string>();
    const matrixRouter = makeRouter(matrixFetched);
    try {
      const full = await routeRouter.route(
        start,
        end,
        "driving",
        "routing/driving/cells",
      );
      const mat = await matrixRouter.matrix(
        [start, end],
        [start, end],
        "driving",
        "routing/driving/cells",
      );
      expect(full.status).toBe("found");
      expect(mat.status).toBe("ok");
      if (full.status !== "found") throw new Error("expected found");
      expect(mat.durations[0]![1]).toBeCloseTo(full.seconds!, 4);
      expect(mat.distances[0]![1]).toBeCloseTo(full.meters, 2);
      expect(mat.durations[1]![0]).toBeCloseTo(full.seconds!, 4);
      expect(mat.distances[1]![0]).toBeCloseTo(full.meters, 2);

      const routeZ14 = [...routeFetched].filter((k) => k.includes("/14/")).length;
      const matrixZ14 = [...matrixFetched].filter((k) =>
        k.includes("/14/"),
      ).length;
      const matrixZ11 = [...matrixFetched].filter((k) =>
        k.includes("/11/"),
      ).length;
      expect(matrixZ11).toBeGreaterThan(0);
      expect(matrixZ14).toBeLessThan(routeZ14);
    } finally {
      routeRouter.destroy();
      matrixRouter.destroy();
    }
  });

  test("handles unsnappable coordinates, missing-data entries, budget-exceeded, and AbortSignal cancellation", async () => {
    const f = await transportFixture();
    try {
      const cells = new Map(f.inputs.map((b) => [b.key, b.bytes]));
      const prefix = "routing/walking/cells";
      const unsnappable: Position = [16.0, 48.05]; // ~5.5 km north of road
      const outsideCoverage: Position = [16.5, 48.5];
      const [ox, oy] = cellAt(14, outsideCoverage);
      const outsideKey = `${prefix}/14/${ox}/${oy}`;

      // 1. Unsnappable origin & destination
      const resUnsnap = await f.router.matrix(
        [points[0]!, unsnappable],
        [points[2]!, unsnappable],
        "walking",
      );
      expect(resUnsnap.status).toBe("ok");
      expect(resUnsnap.durations[0]![0]).toBeCloseTo(240, 4);
      expect(resUnsnap.durations[0]![1]).toBeNull();
      expect(resUnsnap.entries[0]![1]).toMatchObject({
        status: "unsnappable",
        endpoint: "end",
      });
      expect(resUnsnap.durations[1]![0]).toBeNull();
      expect(resUnsnap.entries[1]![0]).toMatchObject({
        status: "unsnappable",
        endpoint: "start",
      });
      expect(resUnsnap.origins[0]).not.toBeNull();
      expect(resUnsnap.origins[1]).toBeNull();
      expect(resUnsnap.destinations[0]).not.toBeNull();
      expect(resUnsnap.destinations[1]).toBeNull();

      // 2. Missing-data entries preserve valid pairs & collect deduplicated missing keys
      const paged = new PagedRouter(
        f.reader.index.manifest.snapshot,
        async (key): Promise<CellRead> => {
          if (key === outsideKey) {
            return {
              missing: true,
              reason: "Outside routing coverage",
              fetchedBytes: 0,
            };
          }
          const bytes = cells.get(key);
          return bytes
            ? { bytes, fetchedBytes: bytes.byteLength }
            : { empty: true, noOverlay: true, fetchedBytes: 0 };
        },
        () => {},
        async () => {},
      );
      try {
        const resMissing = await paged.matrix(
          [points[0]!, points[1]!],
          [points[2]!, outsideCoverage],
          "walking",
          prefix,
        );
        expect(resMissing.status).toBe("missing-data");
        expect(resMissing.missing).toEqual([outsideKey]);
        expect(resMissing.reason).toBe("Outside routing coverage");
        expect(resMissing.durations[0]![0]).toBeCloseTo(240, 4);
        expect(resMissing.durations[1]![0]).toBeCloseTo(120, 4);
        expect(resMissing.durations[0]![1]).toBeNull();
        expect(resMissing.durations[1]![1]).toBeNull();
        expect(resMissing.entries[0]![1]?.status).toBe("missing-data");
        expect(resMissing.entries[1]![1]?.status).toBe("missing-data");

        // 3. Pre-aborted AbortSignal rejects immediately without losing warm cache
        const residentBefore = paged.residentCells;
        expect(residentBefore).toBeGreaterThan(0);
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(
          paged.matrix(points, points, "walking", prefix, {
            signal: preAborted.signal,
          }),
        ).rejects.toThrow(/abort|cancel/i);
        expect(paged.residentCells).toBe(residentBefore);

        // 4. Mid-matrix AbortSignal cancels cooperatively & keeps cache warm
        const midAbort = new AbortController();
        let reads = 0;
        const slowPaged = new PagedRouter(
          f.reader.index.manifest.snapshot,
          async (key): Promise<CellRead> => {
            reads++;
            if (reads === 1) midAbort.abort();
            await new Promise((r) => setTimeout(r, 2));
            const bytes = cells.get(key);
            return bytes
              ? { bytes, fetchedBytes: bytes.byteLength }
              : { empty: true, noOverlay: true, fetchedBytes: 0 };
          },
          () => {},
          async () => {},
        );
        try {
          await expect(
            slowPaged.matrix(points, points, "walking", prefix, {
              signal: midAbort.signal,
            }),
          ).rejects.toThrow(/abort|cancel/i);
          expect(reads).toBeGreaterThanOrEqual(1);
          // Subsequent matrix on the same router still succeeds cleanly!
          const recovered = await slowPaged.matrix(
            [points[0]!],
            [points[1]!],
            "walking",
            prefix,
          );
          expect(recovered.status).toBe("ok");
          expect(recovered.durations[0]![0]).toBeCloseTo(120, 4);
        } finally {
          slowPaged.destroy();
        }

        // 5. Budget-exceeded returns status: "budget-exceeded" with null entry
        // Build two disconnected 26x26 grids (676 nodes each = 1352 total) in one z14 cell so
        // bidirectional A* expands both components past searchStates: 1000.
        const gridW = 26;
        const gridH = 26;
        const gNodes: Array<{ id: number; position: Position }> = [];
        const gSegs: Array<{
          a: number;
          b: number;
          way: number;
          directions: number;
          costs: [number, number];
          ordinal: number;
        }> = [];
        let ord = 0;
        const addGrid = (baseLon: number, wayBase: number) => {
          const offset = gNodes.length;
          for (let r = 0; r < gridH; r++) {
            for (let c = 0; c < gridW; c++) {
              gNodes.push({
                id: offset + r * gridW + c + 1,
                position: [baseLon + c * 0.0001, 48.001 + r * 0.0001],
              });
            }
          }
          for (let r = 0; r < gridH; r++) {
            for (let c = 0; c < gridW; c++) {
              const idx = offset + r * gridW + c;
              if (c + 1 < gridW) {
                gSegs.push({
                  a: idx,
                  b: idx + 1,
                  way: wayBase,
                  directions: 3,
                  costs: [20, 20],
                  ordinal: ord++,
                });
              }
              if (r + 1 < gridH) {
                gSegs.push({
                  a: idx,
                  b: idx + gridW,
                  way: wayBase + 1,
                  directions: 3,
                  costs: [20, 20],
                  ordinal: ord++,
                });
              }
            }
          }
          return offset;
        };
        const gridA = addGrid(16.001, 700);
        const gridB = addGrid(16.004, 710);
        const [gx, gy] = cellAt(14, gNodes[gridA]!.position);
        expect(cellAt(14, gNodes[gNodes.length - 1]!.position)).toEqual([
          gx,
          gy,
        ]);
        const gridBlock = encodeRcl4(gx, gy, 0, gNodes, gSegs);
        const gridKey = `routing/walking/cells/14/${gx}/${gy}`;
        const tightRouter = new PagedRouter(
          "budget-snap",
          async (key): Promise<CellRead> =>
            key === gridKey
              ? { bytes: gridBlock, fetchedBytes: gridBlock.byteLength }
              : { empty: true, noOverlay: true, fetchedBytes: 0 },
          () => {},
          async () => {},
          { searchStates: 1000 },
        );
        try {
          const budRes = await tightRouter.matrix(
            [gNodes[gridA]!.position],
            [gNodes[gridB]!.position],
            "walking",
            "routing/walking/cells",
          );
          expect(budRes.status).toBe("budget-exceeded");
          expect(budRes.durations[0]![0]).toBeNull();
          expect(budRes.distances[0]![0]).toBeNull();
          expect(budRes.entries[0]![0]).toEqual({ status: "budget-exceeded" });
        } finally {
          tightRouter.destroy();
        }
      } finally {
        paged.destroy();
      }
    } finally {
      f.router.destroy();
      f.reader.dispose();
    }
  });

  test("AtlasEngine, RemoteOperations, HTTP /api/matrix, and OperationSession (device + composed + server)", async () => {
    const f = await transportFixture();
    const dir = await mkdtemp("/tmp/atlas-matrix-comp-");
    const engine = new AtlasEngine(f.reader, async () => {});
    const api = createApiHandler(engine);
    const serverRequests: Array<{ path: string; body?: any }> = [];

    const fullBytes = await encodePackage(
      {
        ...f.manifest,
        transport: {
          ...f.manifest.transport!,
          graphSnapshot: "c".repeat(64),
        },
      },
      f.inputs,
      { paged: true },
    );
    const fullReader = await new AtlasReader(
      new FileSource(new Blob([fullBytes])),
    ).open();
    const serverEngine = new AtlasEngine(fullReader, async () => {});
    const serverApi = createApiHandler(serverEngine);

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/api/")) {
          const body =
            request.method === "POST" ? await request.clone().json() : undefined;
          serverRequests.push({ path, body });
          return serverApi(request);
        }
        const range = /^bytes=(\d+)-(\d+)$/.exec(
          request.headers.get("range") ?? "",
        );
        if (path !== "/map.atlas" || !range) {
          return new Response(null, { status: 404 });
        }
        const start = +range[1]!;
        const end = +range[2]!;
        return new Response(fullBytes.slice(start, end + 1), {
          status: 206,
          headers: {
            ETag: '"matrix-fixture"',
            "Content-Range": `bytes ${start}-${end}/${fullBytes.length}`,
          },
        });
      },
    });

    try {
      // 1. Capabilities catalog advertises matrix
      const capsRes = await api(new Request("http://localhost/api/capabilities"));
      expect(capsRes.status).toBe(200);
      const caps = await capsRes.json();
      expect(caps.operations.matrix).toEqual(
        operationCatalog(f.reader.index.manifest).operations.matrix,
      );
      expect(caps.operations.matrix.available).toBe(true);
      expect(caps.operations.matrix.parameters).toEqual({
        profiles: ["walking", "cycling", "driving"],
        maxOrigins: 50,
        maxDestinations: 50,
        maxPairs: 1000,
      });

      // 2. AtlasEngine.matrix vs RemoteOperations.matrix over real HTTP /api/matrix
      const remote = new RemoteOperations(
        new URL("/api", server.url).href,
        fullReader.index.manifest.snapshot,
      );
      const local = await serverEngine.matrix(points, points, "cycling");
      const viaRemote = await remote.matrix(points, points, "cycling");
      expect(local.status).toBe("ok");
      expect(viaRemote.result.status).toBe("ok");
      expect(viaRemote.execution.side).toBe("server");
      expect(viaRemote.execution.responseBytes).toBeGreaterThan(0);
      expect(viaRemote.result.durations).toEqual(local.durations);
      expect(viaRemote.result.distances).toEqual(local.distances);
      expect(viaRemote.result.origins).toEqual(local.origins);
      expect(viaRemote.result.destinations).toEqual(local.destinations);
      expect(serverRequests.at(-1)?.path).toBe("/api/matrix");

      // 3. HTTP /api/matrix rejects bad snapshot (409) & invalid inputs / >1000 pairs (400) before reading data
      const reqBefore = fullReader.requests;
      const postMatrix = (body: unknown) =>
        serverApi(
          new Request("http://localhost/api/matrix", {
            method: "POST",
            body: JSON.stringify(body),
          }),
        );
      expect(
        (
          await postMatrix({
            snapshot: "0".repeat(64),
            input: { origins: [points[0]!], destinations: [points[1]!] },
          })
        ).status,
      ).toBe(409);
      const forty: Position[] = Array.from({ length: 40 }, () => points[0]!);
      const thirty: Position[] = Array.from({ length: 30 }, () => points[1]!);
      expect(
        (
          await postMatrix({
            snapshot: fullReader.index.manifest.snapshot,
            input: { origins: forty, destinations: thirty },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await postMatrix({
            snapshot: fullReader.index.manifest.snapshot,
            input: { origins: [], destinations: [points[0]!] },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await postMatrix({
            snapshot: fullReader.index.manifest.snapshot,
            input: { origins: [[999, 48]], destinations: [points[0]!] },
          })
        ).status,
      ).toBe(400);
      expect(fullReader.requests).toBe(reqBefore);

      // 4. OperationSession.matrix in server mode & device mode (including multi-chunk RoutingComposition!)
      const httpReader = await new AtlasReader(
        new HttpSource(
          new URL("/map.atlas", server.url).href,
          new URL("/api", server.url).href,
        ),
      ).open();

      // Build two split chunks covering west half and east half of the corridor
      const makeSelection = (
        name: string,
        box: [number, number, number, number],
      ): PackageSelection => ({
        snapshot: fullReader.index.manifest.snapshot,
        name,
        polygon: [
          [box[0], box[1]],
          [box[2], box[1]],
          [box[2], box[3]],
          [box[0], box[3]],
        ],
        minZoom: 0,
        maxZoom: 0,
        layers: [],
        featureKinds: [],
        placeNames: false,
        streetNames: false,
        pois: false,
        search: false,
        reverse: false,
        peaks: false,
        profiles: [...TRANSPORT_MODES],
        paddingCells: 0,
        maxBytes: 1024 * 1024,
      });
      const westPath = `${dir}/west.atlas`;
      const eastPath = `${dir}/east.atlas`;
      await preparePackage(
        fullReader,
        makeSelection("West", [15.995, 47.995, 16.0025, 48.005]),
        westPath,
        new AbortController().signal,
        () => {},
      );
      await preparePackage(
        fullReader,
        makeSelection("East", [16.0015, 47.995, 16.005, 48.005]),
        eastPath,
        new AbortController().signal,
        () => {},
      );
      const westReader = await new AtlasReader(
        new FileSource(Bun.file(westPath)),
      ).open();
      const eastReader = await new AtlasReader(
        new FileSource(Bun.file(eastPath)),
      ).open();

      // Verify RoutingComposition + PagedRouter.matrix directly
      const comp = new RoutingComposition([
        { id: "west", reader: westReader },
        { id: "east", reader: eastReader },
      ]);
      const compRouter = new PagedRouter(
        comp.snapshot,
        (k) => comp.read(k),
        () => {},
        async () => {},
      );
      const compMat = await compRouter.matrix(
        points,
        points,
        "walking",
        comp.prefix("walking"),
      );
      expect(compMat.status).toBe("ok");
      expect(compMat.durations[0]![2]).toBeCloseTo(240, 4);
      expect(compMat.durations[2]![0]).toBeCloseTo(240, 4);
      compRouter.destroy();

      // Verify OperationSession.matrix across composed chunks (device) & over HTTP (server)
      const session = new OperationSession(httpReader, () => {}, [
        { id: "west", reader: westReader },
        { id: "east", reader: eastReader },
      ]);
      try {
        session.profile = "walking";
        expect(session.matrixAvailable).toBe(true);
        const deviceRes = await session.matrix(points, points);
        expect(deviceRes.status).toBe("ok");
        expect(deviceRes.execution.side).toBe("device");
        expect(deviceRes.durations[0]![2]).toBeCloseTo(240, 4);

        session.configure("server", ["routing"]);
        expect(session.matrixAvailable).toBe(true);
        const serverRes = await session.matrix(points, points);
        expect(serverRes.status).toBe("ok");
        expect(serverRes.execution.side).toBe("server");
        expect(serverRes.durations).toEqual(deviceRes.durations);
        expect(serverRes.distances).toEqual(deviceRes.distances);
        expect(httpReader.bytesByPurpose.routing).toBe(0);
      } finally {
        session.destroy();
        westReader.dispose();
        eastReader.dispose();
        httpReader.dispose();
      }
    } finally {
      engine.destroy();
      serverEngine.destroy();
      fullReader.dispose();
      f.router.destroy();
      f.reader.dispose();
      server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
