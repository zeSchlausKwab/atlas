import { describe, expect, spyOn, test } from "bun:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { MapOffer } from "../packages/format/src/catalog";
import type { Manifest } from "../packages/format/src/index";
import {
  encodeGeohash,
  geohashBounds,
  coveringGeohashes,
  coveringZ5Tiles,
  capabilitySlugs,
  offerSpatialTags,
  spatialFilterForBounds,
  boundsOverlap,
  type Bounds,
} from "../packages/hashtree/src/spatial-tags";
import {
  MAP_KIND,
  mapAnnouncement,
  parseAnnouncement,
} from "../packages/hashtree/src/announcement";
import {
  publishAnnouncement,
  watchMaps,
  watchMapsFiltered,
  type DiscoveredOfferMeta,
  type DiscoveryWatchHandle,
} from "../packages/hashtree/src/discovery";
import { localRelay } from "./helpers/nostr-relay";

const EPOCH_A = "a".repeat(64);
const EPOCH_B = "b".repeat(64);
const VIENNA_BOUNDS: Bounds = [16.18, 48.03, 16.98, 48.46];
const DACH_BOUNDS: Bounds = [5.86, 45.81, 17.16, 55.06];
const MUNICH_BOUNDS: Bounds = [11.36, 48.06, 11.73, 48.25];
const BUDAPEST_BOUNDS: Bounds = [18.92, 47.35, 19.34, 47.62];
const TOKYO_BOUNDS: Bounds = [139.5, 35.5, 139.95, 35.85];
const WORLD_BOUNDS: Bounds = [-180, -85, 180, 85];

function makeManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    format: "atlas",
    version: 1,
    name: "Test region",
    source: {
      url: "https://download.geofabrik.de/europe/austria-latest.osm.pbf",
      sha256: EPOCH_A,
      attribution: "OpenStreetMap contributors",
      extraction: {
        bounds: VIENNA_BOUNDS,
        strategy: "polygon",
        sourceDate: "2026-11-01",
      },
    },
    bounds: VIENNA_BOUNDS,
    minZoom: 0,
    maxZoom: 16,
    features: 1000,
    peaks: 10,
    places: [],
    capabilities: [
      "vector-rendering",
      "location-search",
      "reverse-street",
      "map-labels",
      "feature-extraction",
      "boundary-rendering",
      "peak-query",
      "ai-scene",
      "transport-routing",
    ],
    limitations: [],
    snapshot: "1".repeat(64),
    tileLayers: ["land", "water", "buildings", "roads"],
    labelZoom: 12,
    featureZoom: 12,
    featureKinds: ["buildings", "roads", "objects", "boundaries"],
    transport: {
      version: 1,
      profiles: {
        driving: {
          prefix: "routing/driving/cells",
          zoom: 14,
          codec: "rcl4",
          count: 10,
          nodes: 100,
          segments: 200,
          turns: 10,
          skippedWays: 0,
          unsupportedRestrictions: 0,
          excludedRestrictionWays: 0,
        },
        cycling: {
          prefix: "routing/cycling/cells",
          zoom: 14,
          codec: "rcl4",
          count: 10,
          nodes: 100,
          segments: 200,
          turns: 10,
          skippedWays: 0,
          unsupportedRestrictions: 0,
          excludedRestrictionWays: 0,
        },
        walking: {
          prefix: "routing/walking/cells",
          zoom: 14,
          codec: "rcl4",
          count: 10,
          nodes: 100,
          segments: 200,
          turns: 10,
          skippedWays: 0,
          unsupportedRestrictions: 0,
          excludedRestrictionWays: 0,
        },
      },
    },
    ...overrides,
  };
}

function makeOffer(
  id: string,
  bounds: Bounds,
  overrides: {
    bytes?: number;
    rootChar?: string;
    manifest?: Partial<Manifest>;
  } = {},
): MapOffer {
  const root = (overrides.rootChar ?? "c").repeat(64);
  const bytes = overrides.bytes ?? 1_048_576;
  const manifest = makeManifest({
    name: id,
    bounds,
    ...overrides.manifest,
  });
  return {
    id,
    url: `htree://${root}`,
    bytes,
    manifest,
    hashtree: {
      version: 1,
      root,
      bytes,
      chunkBytes: 65536,
      providers: [`https://host.example/hashtree/${root}`],
    },
  };
}

describe("geohash encoding, decoding, and covering cells", () => {
  test("encodes known coordinates and round-trips bounds accurately", () => {
    expect(encodeGeohash(48.2082, 16.3738, 2)).toBe("u2");
    expect(encodeGeohash(48.2082, 16.3738, 3)).toBe("u2e");
    expect(encodeGeohash(48.2082, 16.3738, 5)).toBe("u2edk");
    expect(encodeGeohash(0, 0, 2)).toBe("s0");
    expect(encodeGeohash(0, 0, 3)).toBe("s00");
    expect(encodeGeohash(-90, -180, 3)).toBe("000");
    expect(encodeGeohash(90, 180, 3)).toBe("zzz");

    expect(geohashBounds("u2")).toEqual([11.25, 45, 22.5, 50.625]);
    expect(geohashBounds("u2e")).toEqual([15.46875, 47.8125, 16.875, 49.21875]);

    for (const hash of ["00", "s0", "u2", "zz", "u2e", "u2edk", "xn7"]) {
      const [w, s, e, n] = geohashBounds(hash);
      expect(w).toBeLessThan(e);
      expect(s).toBeLessThan(n);
      expect(encodeGeohash((s + n) / 2, (w + e) / 2, hash.length)).toBe(hash);
    }

    expect(() => encodeGeohash(NaN, 0, 3)).toThrow();
    expect(() => encodeGeohash(48, 16, 0)).toThrow();
    expect(() => encodeGeohash(48, 16, 13)).toThrow();
    expect(() => geohashBounds("")).toThrow();
    expect(() => geohashBounds("U2E")).toThrow();
    expect(() => geohashBounds("u2a")).toThrow(); // 'a' is excluded from geohash base32
  });

  test("computes exact covering geohashes for Vienna, DACH, exact cell bounds, and polygons", () => {
    expect(coveringGeohashes(VIENNA_BOUNDS, 2)).toEqual(["u2"]);
    expect(coveringGeohashes(VIENNA_BOUNDS, 3)).toEqual(["u2e", "u2s"]);

    // Exact geohash cell boundary must not bleed into neighboring cells.
    expect(coveringGeohashes(geohashBounds("u2e"), 3)).toEqual(["u2e"]);
    expect(coveringGeohashes(geohashBounds("u2"), 2)).toEqual(["u2"]);

    // DACH covers 4 p2 cells and exceeds the default 24-cell cap at precision 3.
    expect(coveringGeohashes(DACH_BOUNDS, 2)).toEqual(["u0", "u1", "u2", "u3"]);
    expect(coveringGeohashes(DACH_BOUNDS, 3)).toBeNull();
    const dachP3Unbounded = coveringGeohashes(DACH_BOUNDS, 3, undefined, 200);
    expect(dachP3Unbounded).not.toBeNull();
    expect(dachP3Unbounded!).toContain("u2e");
    expect(dachP3Unbounded!.length).toBeGreaterThan(24);

    // Polygon refinement excludes bbox corners that do not intersect the polygon:
    // Full bbox [5, 46, 17, 54] covers 4 p2 cells (u0, u1, u2, u3) and 4 z5 tiles
    // (16-10, 16-11, 17-10, 17-11), while this L-polygon omits the NE corner (u3 / 17-10).
    const lShape: [number, number][] = [
      [5.0, 46.0],
      [17.0, 46.0],
      [17.0, 48.5],
      [9.0, 48.5],
      [9.0, 54.0],
      [5.0, 54.0],
    ];
    expect(coveringGeohashes([5.0, 46.0, 17.0, 54.0], 2)).toEqual([
      "u0",
      "u1",
      "u2",
      "u3",
    ]);
    expect(coveringGeohashes([5.0, 46.0, 17.0, 54.0], 2, lShape)).toEqual([
      "u0",
      "u1",
      "u2",
    ]);
    expect(coveringZ5Tiles([5.0, 46.0, 17.0, 54.0])).toEqual([
      "atlas-z5-16-10",
      "atlas-z5-16-11",
      "atlas-z5-17-10",
      "atlas-z5-17-11",
    ]);
    expect(coveringZ5Tiles([5.0, 46.0, 17.0, 54.0], lShape)).toEqual([
      "atlas-z5-16-10",
      "atlas-z5-16-11",
      "atlas-z5-17-11",
    ]);
  });

  test("handles antimeridian, polar regions, and global overview cap", () => {
    const antimeridian: Bounds = [175, -15, -175, 15];
    const antiP2 = coveringGeohashes(antimeridian, 2);
    expect(antiP2).not.toBeNull();
    // Covers cells on both east (+175..180) and west (-180..-175) sides of 180°.
    const antiBounds = antiP2!.map(geohashBounds);
    expect(antiBounds.some(([w, , e]) => w >= 168 && e <= 180)).toBe(true);
    expect(antiBounds.some(([w, , e]) => w >= -180 && e <= -168)).toBe(true);
    // Unwrapped equivalent produces the exact same geohash set.
    expect(coveringGeohashes([175, -15, 185, 15], 2)).toEqual(antiP2);

    const antiZ5 = coveringZ5Tiles(antimeridian);
    expect(antiZ5).not.toBeNull();
    expect(antiZ5!.some((t) => t.startsWith("atlas-z5-31-"))).toBe(true);
    expect(antiZ5!.some((t) => t.startsWith("atlas-z5-0-"))).toBe(true);
    expect(coveringZ5Tiles([175, -15, 185, 15])).toEqual(antiZ5);

    // Antimeridian overlap test.
    expect(boundsOverlap(antimeridian, [178, -5, 179, 5])).toBe(true);
    expect(boundsOverlap(antimeridian, [-179, -5, -178, 5])).toBe(true);
    expect(boundsOverlap(antimeridian, [10, -5, 20, 5])).toBe(false);

    // North and South poles stay strictly in bounds.
    const northPoleP2 = coveringGeohashes([0, 86, 10, 90], 2);
    expect(northPoleP2).not.toBeNull();
    expect(northPoleP2!.length).toBe(1);
    expect(geohashBounds(northPoleP2![0]!)[3]).toBe(90);

    const southPoleP2 = coveringGeohashes([0, -90, 10, -86], 2);
    expect(southPoleP2).not.toBeNull();
    expect(southPoleP2!.length).toBe(1);
    expect(geohashBounds(southPoleP2![0]!)[1]).toBe(-90);

    expect(coveringZ5Tiles([0, 86, 10, 90])).toEqual(["atlas-z5-16-0"]);
    expect(coveringZ5Tiles([0, -90, 10, -86])).toEqual(["atlas-z5-16-31"]);

    // Global world overview exceeds both caps -> returns null.
    expect(coveringGeohashes(WORLD_BOUNDS, 2)).toBeNull();
    expect(coveringGeohashes(WORLD_BOUNDS, 3)).toBeNull();
    expect(coveringZ5Tiles(WORLD_BOUNDS)).toBeNull();
  });

  test("computes z5 tiles and spatial filter bounds accurately", () => {
    expect(coveringZ5Tiles(VIENNA_BOUNDS)).toEqual(["atlas-z5-17-11"]);
    expect(coveringZ5Tiles(DACH_BOUNDS)).toEqual([
      "atlas-z5-16-10",
      "atlas-z5-16-11",
      "atlas-z5-17-10",
      "atlas-z5-17-11",
    ]);

    const viennaAuto = spatialFilterForBounds(VIENNA_BOUNDS);
    expect(viennaAuto.geohashes).toEqual(["u2", "u2e", "u2s"]);
    expect(viennaAuto.z5Tiles).toEqual(["atlas-z5-17-11"]);
    expect(viennaAuto.global).toBe(false);

    const viennaP2 = spatialFilterForBounds(VIENNA_BOUNDS, { precision: 2 });
    expect(viennaP2.geohashes).toEqual(["u2"]);

    const viennaP3 = spatialFilterForBounds(VIENNA_BOUNDS, { precision: 3 });
    expect(viennaP3.geohashes).toEqual(["u2e", "u2s"]);

    const viennaWithGlobal = spatialFilterForBounds(VIENNA_BOUNDS, {
      includeGlobal: true,
    });
    expect(viennaWithGlobal.global).toBe(true);
    expect(viennaWithGlobal.tTags).toEqual(["atlas-z5-17-11", "atlas-global"]);

    const globalFilter = spatialFilterForBounds(WORLD_BOUNDS);
    expect(globalFilter.geohashes).toEqual([]);
    expect(globalFilter.z5Tiles).toEqual([]);
    expect(globalFilter.global).toBe(true);
    expect(globalFilter.tTags).toEqual(["atlas-global"]);
  });

  test("derives deterministic capability slugs and full offer spatial tags", () => {
    const fullManifest = makeManifest({
      capabilities: [
        "vector-rendering",
        "transport-routing",
        "location-search",
        "map-labels",
        "feature-extraction",
        "boundary-rendering",
        "peak-query",
        "ai-scene",
        "raster-rendering",
      ],
      rasters: [
        {
          id: "ortho",
          name: "Ortho",
          version: 1,
          kind: "imagery",
          crs: "EPSG:3857",
          matrix: "xyz",
          encoding: "png",
          tileSize: 256,
          bounds: VIENNA_BOUNDS,
          minZoom: 10,
          maxZoom: 14,
          source: {
            url: "https://example.test/ortho",
            attribution: "Test",
            license: "CC-BY-4.0",
          },
        },
      ],
    });
    expect(capabilitySlugs(fullManifest)).toEqual([
      "vector",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search",
      "labels",
      "features",
      "objects",
      "boundaries",
      "peaks",
      "ai-scene",
      "raster",
    ]);

    const objectsOnly = makeManifest({
      capabilities: ["feature-extraction"],
      tileLayers: [],
      labelZoom: undefined,
      featureKinds: ["objects"],
      transport: undefined,
    });
    expect(capabilitySlugs(objectsOnly)).toEqual(["objects"]);

    const viennaOffer = makeOffer("vienna", [16.180004, 48.030006, 16.98, 48.46]);
    const tags = offerSpatialTags(viennaOffer);
    expect(tags).toContainEqual(["g", "u2"]);
    expect(tags).toContainEqual(["g", "u2e"]);
    expect(tags).toContainEqual(["g", "u2s"]);
    expect(tags).toContainEqual(["t", "atlas-z5-17-11"]);
    expect(tags).not.toContainEqual(["t", "atlas-global"]);
    expect(tags).toContainEqual(["epoch", EPOCH_A]);
    expect(tags).toContainEqual(["source-date", "2026-11-01"]);
    expect(tags).toContainEqual(["cap", "vector"]);
    expect(tags).toContainEqual(["cap", "routing:driving"]);
    expect(tags).toContainEqual(["bbox", "16.18,48.03001,16.98,48.46"]);
    expect(tags).toContainEqual(["bytes", String(viennaOffer.bytes)]);

    const worldOffer = makeOffer("world", WORLD_BOUNDS, { rootChar: "d" });
    const worldTags = offerSpatialTags(worldOffer);
    expect(worldTags).toContainEqual(["t", "atlas-global"]);
    expect(worldTags.filter((t) => t[0] === "g")).toEqual([]);
    expect(worldTags.filter((t) => t[0] === "t" && t[1]!.startsWith("atlas-z5-"))).toEqual([]);
  });
});

describe("announcement round-trip, legacy compatibility, and epoch validation", () => {
  test("mapAnnouncement and parseAnnouncement round-trip spatial and metadata tags", () => {
    const key = generateSecretKey();
    const offer = makeOffer("vienna-east", VIENNA_BOUNDS);
    const now = Math.floor(Date.now() / 1000);
    const event = mapAnnouncement(offer, key, now);
    const parsed = parseAnnouncement(event, now);

    expect(parsed.offer).toEqual(offer);
    expect(parsed.meta).toEqual({
      geohashes: ["u2", "u2e", "u2s"],
      z5Tiles: ["atlas-z5-17-11"],
      global: false,
      epoch: EPOCH_A,
      sourceDate: "2026-11-01",
      capabilities: [
        "vector",
        "routing:driving",
        "routing:cycling",
        "routing:walking",
        "search",
        "labels",
        "features",
        "objects",
        "boundaries",
        "peaks",
        "ai-scene",
      ],
    });
  });

  test("parseAnnouncement stays backwards-compatible with legacy untagged MAP_KIND=30064 events", () => {
    const key = generateSecretKey();
    const offer = makeOffer("legacy-vienna", VIENNA_BOUNDS);
    const now = Math.floor(Date.now() / 1000);
    const legacyEvent = finalizeEvent(
      {
        kind: MAP_KIND,
        created_at: now,
        tags: [
          ["d", `atlas/${offer.id}`],
          ["l", "hashtree"],
          ["t", "atlas-map"],
          ["hash", offer.hashtree!.root],
          ["expiration", String(now + 7 * 86400)],
        ],
        content: JSON.stringify({
          version: 1,
          map: { ...offer, manifest: { ...offer.manifest, places: [] } },
        }),
      },
      key,
    );
    const parsed = parseAnnouncement(legacyEvent, now);
    expect(parsed.offer.id).toBe("legacy-vienna");
    expect(parsed.meta).toEqual({
      geohashes: [],
      z5Tiles: [],
      global: false,
      capabilities: [],
    });
  });

  test("parseAnnouncement rejects mismatched or malformed epoch, source-date, and bytes tags", () => {
    const key = generateSecretKey();
    const offer = makeOffer("vienna-checked", VIENNA_BOUNDS);
    const now = Math.floor(Date.now() / 1000);
    const baseTags = [
      ["d", `atlas/${offer.id}`],
      ["l", "hashtree"],
      ["t", "atlas-map"],
      ["hash", offer.hashtree!.root],
      ["expiration", String(now + 7 * 86400)],
    ];
    const signWith = (extraTags: string[][]) =>
      finalizeEvent(
        {
          kind: MAP_KIND,
          created_at: now,
          tags: [...baseTags, ...extraTags],
          content: JSON.stringify({
            version: 1,
            map: { ...offer, manifest: { ...offer.manifest, places: [] } },
          }),
        },
        key,
      );

    expect(() =>
      parseAnnouncement(signWith([["epoch", EPOCH_B]]), now),
    ).toThrow("epoch mismatch");
    expect(() =>
      parseAnnouncement(signWith([["epoch", "not-a-sha256"]]), now),
    ).toThrow("Invalid epoch tag");
    expect(() =>
      parseAnnouncement(
        signWith([
          ["epoch", EPOCH_A],
          ["epoch", EPOCH_A],
        ]),
        now,
      ),
    ).toThrow("Invalid epoch tag");
    expect(() =>
      parseAnnouncement(signWith([["source-date", "2020-01-01"]]), now),
    ).toThrow("source-date mismatch");
    expect(() =>
      parseAnnouncement(signWith([["bytes", "999"]]), now),
    ).toThrow("bytes tag mismatch");
  });
});

describe("watchMapsFiltered trusted & community spatial discovery", () => {
  test("validates trusted and community filter guardrails", async () => {
    const relay = localRelay();
    const abort = new AbortController();
    try {
      await expect(
        watchMapsFiltered(relay.url, {}, () => {}, abort.signal),
      ).rejects.toThrow("1–16");
      await expect(
        watchMapsFiltered(
          relay.url,
          { mode: "trusted", authors: [] },
          () => {},
          abort.signal,
        ),
      ).rejects.toThrow("1–16");
      await expect(
        watchMapsFiltered(
          relay.url,
          { mode: "community" },
          () => {},
          abort.signal,
        ),
      ).rejects.toThrow("spatial/capability filter");
      await expect(
        watchMapsFiltered(
          relay.url,
          { mode: "community", limit: 201 },
          () => {},
          abort.signal,
        ),
      ).rejects.toThrow("limit");
    } finally {
      abort.abort();
      relay.close();
    }
  });

  test("trusted mode filters by authors, geohash, z5 tile, epoch, and capability while preserving watchMaps", async () => {
    const relay = localRelay();
    const trustedKey = generateSecretKey();
    const untrustedKey = generateSecretKey();
    const trustedPub = getPublicKey(trustedKey);
    const now = Math.floor(Date.now() / 1000);

    const viennaA = makeOffer("vienna-a", VIENNA_BOUNDS, {
      rootChar: "1",
      manifest: {
        source: {
          url: "https://example.test/a.pbf",
          sha256: EPOCH_A,
          attribution: "OSM",
        },
      },
    });
    const viennaB = makeOffer("vienna-b", VIENNA_BOUNDS, {
      rootChar: "2",
      manifest: {
        source: {
          url: "https://example.test/b.pbf",
          sha256: EPOCH_B,
          attribution: "OSM",
        },
        transport: undefined,
        capabilities: ["vector-rendering"],
        featureKinds: undefined,
        featureZoom: undefined,
        labelZoom: undefined,
      },
    });
    const tokyoA = makeOffer("tokyo-a", TOKYO_BOUNDS, { rootChar: "3" });
    const rogueVienna = makeOffer("rogue-vienna", VIENNA_BOUNDS, { rootChar: "4" });

    const abort = new AbortController();
    let handle: DiscoveryWatchHandle | undefined;
    let stopLegacy: (() => void) | undefined;
    try {
      for (const ev of [
        mapAnnouncement(viennaA, trustedKey, now - 4),
        mapAnnouncement(viennaB, trustedKey, now - 3),
        mapAnnouncement(tokyoA, trustedKey, now - 2),
        mapAnnouncement(rogueVienna, untrustedKey, now - 1),
      ]) {
        await publishAnnouncement(relay.url, ev);
      }

      const received: Array<{ id: string; meta: DiscoveredOfferMeta }> = [];
      const ready = Promise.withResolvers<void>();
      handle = await watchMapsFiltered(
        relay.url,
        {
          mode: "trusted",
          authors: [trustedPub],
          bounds: VIENNA_BOUNDS,
          epoch: EPOCH_A,
          capabilities: ["routing:driving"],
        },
        (offer, _event, meta) => received.push({ id: offer.id, meta }),
        abort.signal,
        () => {},
        undefined,
        { ready: ready.resolve },
      );
      await ready.promise;

      expect(received.map((r) => r.id)).toEqual(["vienna-a"]);
      expect(received[0]!.meta.trust).toBe("trusted");
      expect(received[0]!.meta.epoch).toBe(EPOCH_A);

      // Existing watchMaps() remains 100% backwards-compatible and receives all 3 trusted offers.
      const legacyIds: string[] = [];
      const legacyReady = Promise.withResolvers<void>();
      stopLegacy = await watchMaps(
        relay.url,
        [trustedPub],
        (offer) => legacyIds.push(offer.id),
        abort.signal,
        () => {},
        undefined,
        { ready: legacyReady.resolve },
      );
      await legacyReady.promise;
      expect(legacyIds.sort()).toEqual(["tokyo-a", "vienna-a", "vienna-b"]);
    } finally {
      handle?.close();
      stopLegacy?.();
      abort.abort();
      relay.close();
    }
  });

  test("community mode discovers viewport maps, distinguishes trusted vs community, toggles global, and pans via updateBounds", async () => {
    const relay = localRelay();
    const trustedKey = generateSecretKey();
    const communityKey = generateSecretKey();
    const trustedPub = getPublicKey(trustedKey);
    const now = Math.floor(Date.now() / 1000);

    const vienna = makeOffer("vienna", VIENNA_BOUNDS, { rootChar: "1" });
    const dach = makeOffer("dach", DACH_BOUNDS, { rootChar: "2" });
    // Budapest shares p2 geohash "u2" with Vienna, but its bbox does not overlap Vienna.
    const budapest = makeOffer("budapest", BUDAPEST_BOUNDS, { rootChar: "3" });
    const munich = makeOffer("munich", MUNICH_BOUNDS, { rootChar: "4" });
    const tokyo = makeOffer("tokyo", TOKYO_BOUNDS, { rootChar: "5" });
    const world = makeOffer("world-overview", WORLD_BOUNDS, { rootChar: "6" });

    const abort = new AbortController();
    let handleNoGlobal: DiscoveryWatchHandle | undefined;
    let handleWithGlobal: DiscoveryWatchHandle | undefined;
    try {
      for (const ev of [
        mapAnnouncement(vienna, trustedKey, now - 6),
        mapAnnouncement(dach, communityKey, now - 5),
        mapAnnouncement(budapest, communityKey, now - 4),
        mapAnnouncement(munich, communityKey, now - 3),
        mapAnnouncement(tokyo, communityKey, now - 2),
        mapAnnouncement(world, communityKey, now - 1),
      ]) {
        await publishAnnouncement(relay.url, ev);
      }

      // 1) Vienna viewport WITHOUT includeGlobal: sees Vienna (trusted) + DACH (community);
      // excludes Budapest (same p2 u2, disjoint bbox), Munich, Tokyo, and World Overview.
      const seen1: Array<{ id: string; trust: string }> = [];
      const ready1 = Promise.withResolvers<void>();
      handleNoGlobal = await watchMapsFiltered(
        relay.url,
        {
          mode: "community",
          authors: [trustedPub],
          bounds: VIENNA_BOUNDS,
          includeGlobal: false,
        },
        (offer, _event, meta) => seen1.push({ id: offer.id, trust: meta.trust }),
        abort.signal,
        () => {},
        undefined,
        { ready: ready1.resolve },
      );
      await ready1.promise;
      expect(seen1.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: "dach", trust: "community" },
        { id: "vienna", trust: "trusted" },
      ]);

      // 2) Live viewport pan via updateBounds -> Munich:
      // receives Munich (community), does NOT re-emit already-seen DACH.
      const pannedReady = Promise.withResolvers<void>();
      handleNoGlobal.updateBounds(MUNICH_BOUNDS, { ready: pannedReady.resolve });
      await pannedReady.promise;
      expect(seen1.filter((x) => x.id === "dach")).toHaveLength(1);
      expect(seen1.some((x) => x.id === "munich" && x.trust === "community")).toBe(
        true,
      );
      expect(seen1.some((x) => x.id === "tokyo")).toBe(false);

      // 3) Vienna viewport WITH includeGlobal: true includes World Overview as well.
      const seen2: Array<{ id: string; global: boolean }> = [];
      const ready2 = Promise.withResolvers<void>();
      handleWithGlobal = await watchMapsFiltered(
        relay.url,
        {
          mode: "community",
          bounds: VIENNA_BOUNDS,
          includeGlobal: true,
        },
        (offer, _event, meta) => seen2.push({ id: offer.id, global: meta.global }),
        abort.signal,
        () => {},
        undefined,
        { ready: ready2.resolve },
      );
      await ready2.promise;
      expect(seen2.map((x) => x.id).sort()).toEqual([
        "dach",
        "vienna",
        "world-overview",
      ]);
      expect(seen2.find((x) => x.id === "world-overview")?.global).toBe(true);
    } finally {
      handleNoGlobal?.close();
      handleWithGlobal?.close();
      abort.abort();
      relay.close();
    }
  });

  test("community mode enforces maxEvents cap on unique (pubkey, d) while allowing revisions and clean teardown", async () => {
    const relay = localRelay();
    const key = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const abort = new AbortController();

    const originalSend = WebSocket.prototype.send;
    let lateSends = 0;
    const sendSpy = spyOn(WebSocket.prototype, "send").mockImplementation(
      function (this: WebSocket, data) {
        if (this.readyState !== WebSocket.OPEN) lateSends++;
        return originalSend.call(this, data);
      },
    );

    let handle: DiscoveryWatchHandle | undefined;
    try {
      for (let i = 0; i < 8; i++) {
        const offer = makeOffer(`vienna-${i}`, VIENNA_BOUNDS, {
          rootChar: i.toString(16),
        });
        await publishAnnouncement(relay.url, mapAnnouncement(offer, key, now - 20 + i));
      }

      const accepted: string[] = [];
      const ready = Promise.withResolvers<void>();
      handle = await watchMapsFiltered(
        relay.url,
        {
          mode: "community",
          bounds: VIENNA_BOUNDS,
          maxEvents: 3,
        },
        (offer) => accepted.push(offer.id),
        abort.signal,
        () => {},
        undefined,
        { ready: ready.resolve },
      );
      await ready.promise;
      expect(new Set(accepted).size).toBe(3);
      expect(accepted).toHaveLength(3);

      // A newer revision for an already-accepted (pubkey, d) key must still be accepted.
      const updatedId = accepted[0]!;
      const updated = Promise.withResolvers<void>();
      const updatedOffer = makeOffer(updatedId, VIENNA_BOUNDS, {
        rootChar: "f",
        bytes: 2_097_152,
      });
      await publishAnnouncement(relay.url, mapAnnouncement(updatedOffer, key, now));
      // Allow live delivery tick.
      await new Promise((r) => setTimeout(r, 40));
      updated.resolve();
      await updated.promise;
      expect(accepted.filter((id) => id === updatedId)).toHaveLength(2);

      // Panning to Tokyo evicts capped Vienna entries so Tokyo maps can be discovered.
      const tokyoOffer = makeOffer("tokyo-after-pan", TOKYO_BOUNDS, {
        rootChar: "e",
      });
      await publishAnnouncement(relay.url, mapAnnouncement(tokyoOffer, key, now));
      const panReady = Promise.withResolvers<void>();
      handle.updateBounds(TOKYO_BOUNDS, { ready: panReady.resolve });
      await panReady.promise;
      expect(accepted).toContain("tokyo-after-pan");

      handle.close();
      handle.close();
      await Promise.resolve();
      await Promise.resolve();
      expect(lateSends).toBe(0);
    } finally {
      handle?.close();
      abort.abort();
      sendSpy.mockRestore();
      relay.close();
    }
  });

  test("community mode supports explicit z5Tiles, geohashes, and bounded limit-only queries", async () => {
    const relay = localRelay();
    const key = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const abort = new AbortController();

    const vienna = makeOffer("vienna-z5", VIENNA_BOUNDS, { rootChar: "a" });
    const tokyo = makeOffer("tokyo-z5", TOKYO_BOUNDS, { rootChar: "b" });

    let hZ5: DiscoveryWatchHandle | undefined;
    let hGeo: DiscoveryWatchHandle | undefined;
    let hLimit: DiscoveryWatchHandle | undefined;
    try {
      await publishAnnouncement(relay.url, mapAnnouncement(vienna, key, now - 2));
      await publishAnnouncement(relay.url, mapAnnouncement(tokyo, key, now - 1));

      const z5Ids: string[] = [];
      const z5Ready = Promise.withResolvers<void>();
      hZ5 = await watchMapsFiltered(
        relay.url,
        { mode: "community", z5Tiles: ["atlas-z5-17-11"] },
        (offer) => z5Ids.push(offer.id),
        abort.signal,
        () => {},
        undefined,
        { ready: z5Ready.resolve },
      );
      await z5Ready.promise;
      expect(z5Ids).toEqual(["vienna-z5"]);

      const geoIds: string[] = [];
      const geoReady = Promise.withResolvers<void>();
      hGeo = await watchMapsFiltered(
        relay.url,
        { mode: "community", geohashes: ["xn7"] },
        (offer) => geoIds.push(offer.id),
        abort.signal,
        () => {},
        undefined,
        { ready: geoReady.resolve },
      );
      await geoReady.promise;
      expect(geoIds).toEqual(["tokyo-z5"]);

      const limitIds: string[] = [];
      const limitReady = Promise.withResolvers<void>();
      hLimit = await watchMapsFiltered(
        relay.url,
        { mode: "community", limit: 25 },
        (offer) => limitIds.push(offer.id),
        abort.signal,
        () => {},
        undefined,
        { ready: limitReady.resolve },
      );
      await limitReady.promise;
      expect(limitIds.sort()).toEqual(["tokyo-z5", "vienna-z5"]);
    } finally {
      hZ5?.close();
      hGeo?.close();
      hLimit?.close();
      abort.abort();
      relay.close();
    }
  });
});
