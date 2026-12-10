import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MapOffer } from "../packages/format/src/catalog";
import {
  buildGatheredSlots,
  planViewportGathering,
  type GatheredOfferInput,
  type GathererMountState,
} from "../packages/hashtree/src/shard-gatherer";
import { DEFAULT_CATALOG_URLS } from "../apps/demo/src/coverage-data";

const ROOT = resolve(import.meta.dir, "..");
const ROOT_A = "8b2d4fd450516645a9e74f4c8559562ef4b08e35ef54f09062bc67554d94c901";
const ROOT_B = "d40331727b0f1b5292d4785564d2be73d1bb6cc06d8784d7bb2aa2a7a38ec102";
const ROOT_C = "cdab2535eb4504db2a799024905667c0cea265829177cf0afe1122b707d86f53";

const PUB_1 = "1111111111111111111111111111111111111111111111111111111111111111";
const PUB_2 = "2222222222222222222222222222222222222222222222222222222222222222";
const PUB_3 = "3333333333333333333333333333333333333333333333333333333333333333";

function makeOffer(params: {
  id: string;
  name: string;
  root: string;
  bounds: [number, number, number, number];
  minZoom?: number;
  maxZoom?: number;
  bytes?: number;
  capabilities?: string[];
  providers?: string[];
  blossom?: string[];
  fips?: Array<{ peerId: string; seedUrls: string[] }>;
}): MapOffer {
  return {
    id: params.id,
    url: `htree://${params.root}`,
    bytes: params.bytes ?? 1024 * 1024 * 100,
    manifest: {
      format: "atlas",
      version: 1,
      name: params.name,
      source: {
        url: "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf",
        sha256: params.root,
        attribution: "© OpenStreetMap contributors · ODbL",
      },
      bounds: params.bounds,
      minZoom: params.minZoom ?? 5,
      maxZoom: params.maxZoom ?? 16,
      features: 100,
      peaks: 0,
      places: [],
      capabilities: params.capabilities ?? [
        "vector-rendering",
        "building-heights",
      ],
      limitations: [],
      tileLayers: ["land", "water", "buildings", "roads"],
      snapshot: params.root,
    },
    hashtree: {
      version: 1,
      root: params.root,
      bytes: params.bytes ?? 1024 * 1024 * 100,
      chunkBytes: 65536,
      providers: params.providers ?? [],
      ...(params.blossom ? { blossom: params.blossom } : {}),
      ...(params.fips ? { fips: params.fips } : {}),
    },
  };
}

describe("GlobalShardGatherer — Multi-Origin Discovery, Merging & Failover", () => {
  test("merges identical SHA-256 roots across multiple contributors & Blossom mirrors while stripping LAN URLs", () => {
    const inputs: GatheredOfferInput[] = [
      {
        pubkeyHex: PUB_1,
        publisherName: "Node Alpha (EU)",
        shard: "z5/15/10",
        createdAt: 1700000100,
        sourceDate: "2026-12-01",
        httpsProviders: [
          `https://alpha.maps.example/hashtree/${ROOT_A}`,
          `http://192.168.1.5:3100/hashtree/${ROOT_A}`,
        ],
        blossomUrls: ["https://blossom.alpha.example"],
        offer: makeOffer({
          id: "uk-alpha",
          name: "z5/15/10 Britain",
          root: ROOT_A,
          bounds: [-11.25, 48.92, 0, 55.78],
          providers: [`https://alpha.maps.example/hashtree/${ROOT_A}`],
        }),
      },
      {
        pubkeyHex: PUB_2,
        publisherName: "Node Beta (US)",
        shard: "z5/15/10",
        createdAt: 1700000200,
        sourceDate: "2026-12-01",
        httpsProviders: [`https://beta.maps.example/hashtree/${ROOT_A}`],
        blossomUrls: ["https://cdn.blossom.example"],
        offer: makeOffer({
          id: "uk-beta",
          name: "z5/15/10 Britain",
          root: ROOT_A,
          bounds: [-11.25, 48.92, 0, 55.78],
          providers: [`https://beta.maps.example/hashtree/${ROOT_A}`],
          fips: [{ peerId: `02${PUB_2}`, seedUrls: ["wss://fips1.iris.to/fips"] }],
        }),
      },
    ];

    const slots = buildGatheredSlots(inputs);
    expect(slots).toHaveLength(1);
    const slot = slots[0]!;
    expect(slot.slotId).toBe("shard:z5/15/10");
    expect(slot.candidates).toHaveLength(1);

    const cand = slot.candidates[0]!;
    expect(cand.publishers).toHaveLength(2);
    expect(cand.httpsProviders).toEqual([
      `https://beta.maps.example/hashtree/${ROOT_A}`,
      `https://alpha.maps.example/hashtree/${ROOT_A}`,
    ]);
    expect(cand.blossomUrls).toEqual([
      "https://cdn.blossom.example",
      "https://blossom.alpha.example",
    ]);
    expect(cand.offer.hashtree?.providers).toEqual(cand.httpsProviders);
    expect(cand.offer.hashtree?.blossom).toEqual(cand.blossomUrls);
    expect(cand.httpsOrigins).toEqual([
      "beta.maps.example",
      "alpha.maps.example",
      "cdn.blossom.example",
      "blossom.alpha.example",
    ]);
  });

  test("ranks distinct snapshots per cell and fails over immediately when primary is in cooldown", () => {
    const inputs: GatheredOfferInput[] = [
      // Candidate 1: 2 HTTPS mirrors + routing + search -> highest score
      {
        pubkeyHex: PUB_1,
        publisherName: "Mirror One",
        shard: "z5/18/13",
        createdAt: 1700000300,
        sourceDate: "2026-12-08",
        httpsProviders: [
          `https://one.maps.example/hashtree/${ROOT_A}`,
          `https://mirror.maps.example/hashtree/${ROOT_A}`,
        ],
        offer: makeOffer({
          id: "cairo-1",
          name: "z5/18/13 Cairo Full",
          root: ROOT_A,
          bounds: [22.5, 21.94, 33.75, 31.95],
          capabilities: [
            "vector-rendering",
            "building-heights",
            "transport-routing",
            "location-search",
          ],
        }),
      },
      // Candidate 2: alternate snapshot (different SHA-256 root)
      {
        pubkeyHex: PUB_2,
        publisherName: "Backup Two",
        shard: "z5/18/13",
        createdAt: 1700000100,
        sourceDate: "2026-12-01",
        httpsProviders: [`https://two.maps.example/hashtree/${ROOT_B}`],
        offer: makeOffer({
          id: "cairo-2",
          name: "z5/18/13 Cairo Geom",
          root: ROOT_B,
          bounds: [22.5, 21.94, 33.75, 31.95],
        }),
      },
    ];

    const slots = buildGatheredSlots(inputs);
    expect(slots[0]!.candidates).toHaveLength(2);
    const primary = slots[0]!.candidates[0]!;
    const backup = slots[0]!.candidates[1]!;
    expect(primary.rootHash).toBe(ROOT_A);
    expect(backup.rootHash).toBe(ROOT_B);

    // Normal plan selects primary
    const plan1 = planViewportGathering(
      slots,
      new Map(),
      new Set(),
      { bounds: [28, 28, 33, 31], zoom: 11 },
      { nowMs: 10_000 },
    );
    expect(plan1.toOpen).toHaveLength(1);
    expect(plan1.toOpen[0]!.candidate.id).toBe(primary.id);

    // Primary times out -> enters cooldown -> backup immediately selected with 0 delay!
    const plan2 = planViewportGathering(
      slots,
      new Map(),
      new Set(),
      { bounds: [28, 28, 33, 31], zoom: 11 },
      {
        nowMs: 10_500,
        cooldownUntil: new Map([[primary.id, 25_000]]),
      },
    );
    expect(plan2.toOpen).toHaveLength(1);
    expect(plan2.toOpen[0]!.candidate.id).toBe(backup.id);
  });

  test("prioritizes ocean basemaps + center-first shards, respects concurrency cap, and LRU-evicts distant shards", () => {
    const slots = buildGatheredSlots([
      {
        pubkeyHex: PUB_1,
        publisherName: "Node A",
        createdAt: 100,
        httpsProviders: [`https://a.example/hashtree/${ROOT_C}`],
        offer: makeOffer({
          id: "eu-ocean",
          name: "Europe Ocean",
          root: ROOT_C,
          bounds: [-25, 34, 45, 72],
          minZoom: 0,
          maxZoom: 14,
          capabilities: ["vector-rendering", "ocean-basemap"],
        }),
      },
      {
        pubkeyHex: PUB_1,
        publisherName: "Node A",
        shard: "z5/15/10",
        createdAt: 100,
        httpsProviders: [`https://a.example/hashtree/${ROOT_A}`],
        offer: makeOffer({
          id: "uk",
          name: "z5/15/10 Britain",
          root: ROOT_A,
          bounds: [-11.25, 48.92, 0, 55.78],
        }),
      },
      {
        pubkeyHex: PUB_1,
        publisherName: "Node A",
        shard: "z5/16/10",
        createdAt: 100,
        httpsProviders: [`https://a.example/hashtree/${ROOT_B}`],
        offer: makeOffer({
          id: "benelux",
          name: "z5/16/10 Benelux",
          root: ROOT_B,
          bounds: [0, 48.92, 11.25, 55.78],
        }),
      },
      // Distant Australia shard already mounted long ago -> should be LRU-evicted
      {
        pubkeyHex: PUB_1,
        publisherName: "Node A",
        shard: "z5/28/19",
        createdAt: 100,
        httpsProviders: [`https://a.example/hashtree/${ROOT_A}`],
        offer: makeOffer({
          id: "melb",
          name: "z5/28/19 Melbourne",
          root: ROOT_A,
          bounds: [135, -40.98, 146.25, -31.95],
        }),
      },
    ]);

    const melbSlot = slots.find((s) => s.slotId === "shard:z5/28/19")!;
    const mounted = new Map<string, GathererMountState>([
      [
        melbSlot.slotId,
        {
          slotId: melbSlot.slotId,
          candidateId: melbSlot.candidates[0]!.id,
          lastVisibleAt: 1000,
          role: "shard",
        },
      ],
    ]);

    // Viewport centered on London (-0.1, 51.5), maxActiveRemote = 2, maxConcurrentOpens = 2
    const plan = planViewportGathering(
      slots,
      mounted,
      new Set(),
      { bounds: [-4, 50, 4, 53], zoom: 9 },
      { maxActiveRemote: 2, maxConcurrentOpens: 2, nowMs: 5000 },
    );

    // Ocean basemap opens first, then closer shard (Britain vs Benelux)
    expect(plan.toOpen.map((o) => o.slot.slotId)).toEqual([
      "ocean:-25,34,45,72",
      "shard:z5/15/10",
    ]);
    // Distant Melbourne shard evicted to keep mounted count <= 2
    expect(plan.toEvict).toEqual(["shard:z5/28/19"]);
  });

  test("supports contributor muting and optional FIPS WebSocket peer opt-in", () => {
    const slots = buildGatheredSlots([
      {
        pubkeyHex: PUB_3,
        publisherName: "Home NAT Node",
        shard: "z5/17/11",
        createdAt: 200,
        httpsProviders: [],
        offer: makeOffer({
          id: "vienna-fips",
          name: "z5/17/11 Vienna",
          root: ROOT_B,
          bounds: [11.25, 40.98, 22.5, 48.92],
          fips: [{ peerId: `02${PUB_3}`, seedUrls: ["wss://fips1.iris.to/fips"] }],
        }),
      },
    ]);

    // Default (allowFipsWs: false): FIPS-only NAT shard is not opened in plain HTTPS mode
    const planHttpsOnly = planViewportGathering(
      slots,
      new Map(),
      new Set(),
      { bounds: [15, 47, 17, 49], zoom: 10 },
      { allowFipsWs: false },
    );
    expect(planHttpsOnly.toOpen).toHaveLength(0);

    // With allowFipsWs: true -> FIPS-WS peer is gathered!
    const planWithFips = planViewportGathering(
      slots,
      new Map(),
      new Set(),
      { bounds: [15, 47, 17, 49], zoom: 10 },
      { allowFipsWs: true },
    );
    expect(planWithFips.toOpen).toHaveLength(1);
    expect(planWithFips.toOpen[0]!.slot.slotId).toBe("shard:z5/17/11");

    // Muting PUB_3 marks an already-mounted slot for replacement/unmount
    const mounted = new Map<string, GathererMountState>([
      [
        "shard:z5/17/11",
        {
          slotId: "shard:z5/17/11",
          candidateId: slots[0]!.candidates[0]!.id,
          lastVisibleAt: 5000,
          role: "shard",
        },
      ],
    ]);
    const planMuted = planViewportGathering(
      slots,
      mounted,
      new Set(),
      { bounds: [15, 47, 17, 49], zoom: 10 },
      { allowFipsWs: true, mutedPublishers: new Set([PUB_3]) },
    );
    expect(planMuted.toReplace).toEqual(["shard:z5/17/11"]);
  });

  test("demo page has zero hardcoded HTTP map servers", () => {
    expect(DEFAULT_CATALOG_URLS).toEqual([]);
    const html = readFileSync(resolve(ROOT, "apps/demo/index.html"), "utf8");
    const demoTs = readFileSync(
      resolve(ROOT, "apps/demo/src/demo.ts"),
      "utf8",
    );
    const liveMapTs = readFileSync(
      resolve(ROOT, "apps/demo/src/live-map.ts"),
      "utf8",
    );
    expect(html).not.toContain("atlas.earthly.city");
    expect(demoTs).not.toContain("atlas.earthly.city");
    expect(liveMapTs).not.toContain("atlas.earthly.city");
  });
});
