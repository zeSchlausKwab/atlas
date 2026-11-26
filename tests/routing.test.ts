import { beforeAll, describe, expect, test } from "bun:test";
import { initSync } from "../packages/routing/pkg/atlas_routing_wasm";
import { AtlasRouter } from "../packages/routing/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import { project, type Manifest } from "../packages/format/src/index";
// Exercise the actual built WASM ABI, not a JavaScript replacement for the algorithm.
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
const WALK_SPEED = 4.8 / 3.6;
function haversine(a: [number, number], b: [number, number]) {
  const r = 6371000,
    dLat = ((b[1] - a[1]) * Math.PI) / 180,
    dLon = ((b[0] - a[0]) * Math.PI) / 180;
  const lat1 = (a[1] * Math.PI) / 180,
    lat2 = (b[1] * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}
async function fixture(directions = 3, malformed = false) {
  const coords: [number, number][] = [
    [9, 47],
    [9.01, 47],
    [9.02, 47],
  ];
  const groups = new Map<string, number[]>();
  for (let i = 0; i < 2; i++) {
    const a = project(...coords[i]!).map((v) => Math.floor(v * 16384)),
      b = project(...coords[i + 1]!).map((v) => Math.floor(v * 16384));
    for (let x = Math.min(a[0]!, b[0]!); x <= Math.max(a[0]!, b[0]!); x++)
      for (let y = Math.min(a[1]!, b[1]!); y <= Math.max(a[1]!, b[1]!); y++) {
        const k = `routing/walking/cells/14/${x}/${y}`;
        groups.set(k, [...(groups.get(k) ?? []), i]);
      }
  }
  const inputs: InputBlock[] = [];
  for (const [key, ids] of groups) {
    const nodes = [...new Set(ids.flatMap((i) => [i, i + 1]))].sort(
      (a, b) => a - b,
    );
    const rte = new Uint8Array(20 + nodes.length * 24 + ids.length * 28),
      rv = new DataView(rte.buffer);
    rte.set(new TextEncoder().encode("RTE2"));
    rv.setUint32(4, nodes.length, true);
    rv.setUint32(8, ids.length, true);
    rv.setUint32(12, 0, true);
    rv.setUint32(16, 0, true);
    nodes.forEach((nid, idx) => {
      const p = 20 + idx * 24;
      rv.setBigInt64(p, BigInt(nid + 100), true);
      rv.setFloat64(p + 8, coords[nid]![0], true);
      rv.setFloat64(p + 16, coords[nid]![1], true);
    });
    ids.forEach((sid, idx) => {
      const p = 20 + nodes.length * 24 + idx * 28;
      const secs = haversine(coords[sid]!, coords[sid + 1]!) / WALK_SPEED;
      rv.setUint32(p, nodes.indexOf(sid), true);
      rv.setUint32(p + 4, nodes.indexOf(sid + 1), true);
      rv.setBigInt64(p + 8, BigInt(sid + 200), true);
      rv.setUint8(p + 16, sid === 0 ? directions : 3);
      rv.setFloat32(p + 20, secs, true);
      rv.setFloat32(p + 24, secs, true);
    });
    if (malformed) rv.setUint32(20 + nodes.length * 24, 999, true);
    const bytes = new Uint8Array(16 + rte.length + ids.length * 4),
      v = new DataView(bytes.buffer),
      parts = key.split("/");
    bytes.set(new TextEncoder().encode("RCL2"));
    v.setUint32(4, 14, true);
    v.setUint32(8, Number(parts[4]), true);
    v.setUint32(12, Number(parts[5]), true);
    bytes.set(rte, 16);
    ids.forEach((sid, idx) =>
      v.setUint32(16 + rte.length + idx * 4, sid, true),
    );
    inputs.push({ key, features: ids.length, bytes });
  }
  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: "Routing fixture",
    source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
    bounds: [8.99, 46.99, 9.03, 47.01],
    minZoom: 9,
    maxZoom: 9,
    features: 2,
    peaks: 0,
    places: [],
    capabilities: ["transport-routing"],
    limitations: [],
    transport: {
      version: 1,
      profiles: {
        walking: {
          prefix: "routing/walking/cells",
          zoom: 14,
          count: inputs.length,
          codec: "rcl2",
          nodes: 3,
          segments: 2,
          turns: 0,
          skippedWays: 0,
          unsupportedRestrictions: 0,
          excludedRestrictionWays: 0,
        },
      },
    },
  };
  const pkg = await encodePackage(manifest, inputs, { paged: true });
  const reader = await new AtlasReader(new FileSource(new Blob([pkg]))).open();
  return { reader, router: new AtlasRouter(reader, async () => {}), pkg };
}
describe("Package → verified block → Rust/WASM route", () => {
  test("lazy load and cached offline routing are independent of display tiles", async () => {
    const { reader, router } = await fixture();
    try {
      expect(reader.requests).toBe(2);
      expect(reader.cache.size).toBe(0);
      const route = await router.route([9.002, 47], [9.018, 47]);
      expect(route.status).toBe("found");
      expect(reader.requests).toBeGreaterThan(2);
      if (route.status !== "found") throw new Error("Expected route");
      expect(route.meters).toBeGreaterThan(1200);
      expect(route.meters).toBeLessThan(1230);
      expect(route.coordinates).toEqual([
        [9.002, 47],
        [9.01, 47],
        [9.018, 47],
      ]);
      expect(route.snapshot).toBe(reader.index.manifest.snapshot);
      const afterLoad = reader.requests;
      reader.cache.clear(); // The decoded WASM cell cache owns its data after byte-cache eviction.
      reader.offline = true;
      const reverse = await router.route([9.018, 47], [9.002, 47]);
      expect(reverse.status).toBe("found");
      expect(reverse.graphBytes).toBe(0);
      expect(reader.requests).toBe(afterLoad);
    } finally {
      router.destroy();
    }
  });
  test("a cold offline graph reports missing data, and retry succeeds when online", async () => {
    const { reader, router } = await fixture();
    try {
      reader.offline = true;
      expect((await router.route([9, 47], [9.02, 47])).status).toBe(
        "missing-data",
      );
      expect(reader.requests).toBe(2);
      reader.offline = false;
      expect((await router.route([9, 47], [9.02, 47])).status).toBe("found");
    } finally {
      router.destroy();
    }
  });
  test("unreachable and too-far endpoints are distinct from unavailable bytes", async () => {
    const { router } = await fixture(1);
    try {
      expect((await router.route([9.018, 47], [9.002, 47])).status).toBe(
        "no-route",
      );
      expect((await router.route([8, 48], [9.002, 47])).status).toBe(
        "unsnappable",
      );
      await expect(router.route([NaN, 47], [9.002, 47])).rejects.toBeDefined();
    } finally {
      router.destroy();
    }
  });
  test("hashed but structurally invalid graph fails before routing", async () => {
    const { router } = await fixture(3, true);
    try {
      await expect(router.route([9, 47], [9.02, 47])).rejects.toBeDefined();
    } finally {
      router.destroy();
    }
  });
  test("concurrent requests work cleanly; disposed routers cannot route", async () => {
    const { router } = await fixture();
    const results = await Promise.all([
      router.route([9, 47], [9.02, 47]),
      router.route([9.02, 47], [9, 47]),
    ]);
    expect(results.every((r) => r.status === "found")).toBe(true);
    router.destroy();
    await expect(router.route([9, 47], [9.02, 47])).rejects.toThrow("disposed");
  });
});
