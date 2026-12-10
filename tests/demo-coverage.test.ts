import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MapOffer } from "../packages/format/src/catalog";
import {
  buildNetworkCoverage,
  cellMatchesFilters,
  extractCanonicalShard,
  formatBytesCompact,
  isPublicHttpsUrl,
  normalizeCapabilities,
  type ObservedProfile,
  type RawObservedOffer,
} from "../apps/demo/src/coverage-data";

const ROOT = resolve(import.meta.dir, "..");
const PUB_A = "60f65c2324b82550bfbc51d346d4499318e02bde1109e9451446f3dbfa696aaa";
const PUB_B = "eb19114743db493d68fb983a13c6e3b94e1fd4a11066b64319d57d5be5c9f012";
const ROOT_1 = "8b2d4fd450516645a9e74f4c8559562ef4b08e35ef54f09062bc67554d94c901";
const ROOT_2 = "d40331727b0f1b5292d4785564d2be73d1bb6cc06d8784d7bb2aa2a7a38ec102";

function makeOffer(
  overrides: Omit<Partial<MapOffer>, "manifest"> & {
    name: string;
    manifest?: Partial<MapOffer["manifest"]> & { shard?: string };
  },
): MapOffer {
  const { name, manifest, ...rest } = overrides;
  return {
    id: rest.id ?? "map-id",
    url: rest.url ?? `htree://${ROOT_1}`,
    bytes: rest.bytes ?? 1024 * 1024 * 1024,
    manifest: {
      format: "atlas",
      version: 1,
      name,
      source: {
        url: "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf",
        sha256: ROOT_1,
        attribution: "© OpenStreetMap contributors · ODbL",
      },
      bounds: [-11.25, 48.92, 0, 55.78],
      minZoom: 5,
      maxZoom: 16,
      features: 1000,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "building-heights", "map-labels"],
      limitations: [],
      tileLayers: ["land", "water", "buildings", "roads", "railways", "peaks"],
      snapshot: ROOT_1,
      ...manifest,
    } as MapOffer["manifest"],
    hashtree: rest.hashtree ?? {
      version: 1,
      root: ROOT_1,
      bytes: rest.bytes ?? 1024 * 1024 * 1024,
      chunkBytes: 65536,
      providers: [`https://atlas.earthly.city/hashtree/${ROOT_1}`],
      fips: [],
    },
  };
}

describe("Demo Page Coverage Monitor Engine", () => {
  test("isPublicHttpsUrl accepts public HTTPS endpoints and rejects LAN/HTTP URLs", () => {
    expect(isPublicHttpsUrl("https://atlas.earthly.city/hashtree/abc")).toBe(
      true,
    );
    expect(isPublicHttpsUrl("http://atlas.earthly.city/hashtree/abc")).toBe(
      false,
    );
    expect(isPublicHttpsUrl("https://localhost:3100/map")).toBe(false);
    expect(isPublicHttpsUrl("https://127.0.0.1/map")).toBe(false);
    expect(isPublicHttpsUrl("https://192.168.0.179:3100/map")).toBe(false);
    expect(isPublicHttpsUrl("https://10.0.0.5/map")).toBe(false);
    expect(isPublicHttpsUrl("https://172.16.4.2/map")).toBe(false);
    expect(isPublicHttpsUrl("https://home.local/map")).toBe(false);
    expect(isPublicHttpsUrl("not a url")).toBe(false);
  });

  test("extractCanonicalShard reads manifest.shard, z5 tags, and legacy map titles", () => {
    const withShard = makeOffer({
      name: "Melbourne",
      manifest: {
        bounds: [135, -40.98, 146.25, -31.95],
        capabilities: ["vector-rendering"],
        shard: "z5/28/19",
      },
    });
    expect(extractCanonicalShard(withShard)).toBe("z5/28/19");

    const legacyTitle = makeOffer({
      name: "z5/15/10 — Britain & Ireland (Geometry)",
    });
    expect(extractCanonicalShard(legacyTitle)).toBe("z5/15/10");

    const viaTag = makeOffer({ name: "Austria" });
    expect(
      extractCanonicalShard(viaTag, {
        geohashes: [],
        z5Tiles: ["atlas-z5-17-11"],
        global: false,
        capabilities: [],
      }),
    ).toBe("z5/17/11");
  });

  test("normalizeCapabilities maps raw manifest and Nostr cap tags accurately", () => {
    const fullStack = makeOffer({
      name: "z5/17/11 Vienna",
      manifest: {
        format: "atlas",
        version: 1,
        name: "z5/17/11 Vienna",
        bounds: [11.25, 40.98, 22.5, 48.92],
        minZoom: 5,
        maxZoom: 16,
        features: 100,
        peaks: 42,
        places: [],
        capabilities: [
          "vector-rendering",
          "building-heights",
          "transport-routing",
          "location-search",
          "administrative-boundaries",
          "ai-scene",
        ],
        snapshot: ROOT_1,
      },
    });
    expect(normalizeCapabilities(fullStack)).toEqual([
      "geometry",
      "buildings-3d",
      "routing",
      "search",
      "boundaries",
      "ai-scene",
      "pois",
    ]);
  });

  test("buildNetworkCoverage differentiates HTTPS, Native FIPS, Dual-Stack, GiB totals & root matching", () => {
    const GIB = 1024 * 1024 * 1024;
    const profiles = new Map<string, ObservedProfile>([
      [
        PUB_A,
        {
          pubkeyHex: PUB_A,
          npub: "npub1vrm9cgeyhqj4p0au28f5d4zfjvvwq277zyy7j3g5gmeah7nfd24qg4ajly",
          name: "Earthly Atlas Node",
          region: "eu-central",
        },
      ],
      [
        PUB_B,
        {
          pubkeyHex: PUB_B,
          npub: "npub1avx3z36rmgfws000000000000000000000000000000000000000000000",
          name: "Home NixOS Node",
        },
      ],
    ]);

    const rawOffers: RawObservedOffer[] = [
      // z5/15/10 on Node A: Dual-Stack (HTTPS + Direct FIPS UDP), 4 GiB, ROOT_1
      {
        pubkeyHex: PUB_A,
        createdAt: 1700000100,
        via: "relay:relay.earthly.city",
        offer: makeOffer({
          id: "britain-a",
          name: "z5/15/10 — Britain & Ireland (Geometry)",
          bytes: 4 * GIB,
          hashtree: {
            version: 1,
            root: ROOT_1,
            bytes: 4 * GIB,
            chunkBytes: 65536,
            providers: [`https://atlas.earthly.city/hashtree/${ROOT_1}`],
            fips: [{ peerId: `02${PUB_A}`, seedUrls: ["wss://fips1.iris.to/fips"] }],
          },
        }),
        meta: {
          geohashes: [],
          z5Tiles: ["atlas-z5-15-10"],
          global: false,
          capabilities: ["geometry"],
          nativePeer:
            "npub1vrm9cgeyhqj4p0au28f5d4zfjvvwq277zyy7j3g5gmeah7nfd24qg4ajly",
          fipsAddr: "udp://159.198.47.154:39020",
        },
      },
      // z5/15/10 on Node B: Native FIPS only (NAT), same 4 GiB + identical ROOT_1!
      {
        pubkeyHex: PUB_B,
        createdAt: 1700000100,
        via: "relay:relay.primal.net",
        offer: makeOffer({
          id: "britain-b",
          name: "z5/15/10 — Britain & Ireland (Geometry)",
          bytes: 4 * GIB,
          hashtree: {
            version: 1,
            root: ROOT_1,
            bytes: 4 * GIB,
            chunkBytes: 65536,
            providers: ["http://192.168.0.179:3100/hashtree/" + ROOT_1], // LAN-only -> NOT public HTTPS!
            fips: [],
          },
        }),
        meta: {
          geohashes: [],
          z5Tiles: ["atlas-z5-15-10"],
          global: false,
          capabilities: ["geometry"],
          nativePeer:
            "npub144w9g5cx3s3m8u4hkq7xljdv77drm5fugqjyeepj4sa3wamvaqdqwnnycv",
        },
      },
      // z5/17/11 on Node B: Native FIPS only + Routing + Search, 7 GiB
      {
        pubkeyHex: PUB_B,
        createdAt: 1700000200,
        via: "relay:relay.primal.net",
        offer: makeOffer({
          id: "vienna-b",
          name: "z5/17/11 — Austria & Vienna",
          bytes: 7 * GIB,
          manifest: {
            format: "atlas",
            version: 1,
            name: "z5/17/11 — Austria & Vienna",
            bounds: [11.25, 40.98, 22.5, 48.92],
            minZoom: 5,
            maxZoom: 16,
            features: 5000,
            peaks: 120,
            places: [],
            capabilities: [
              "vector-rendering",
              "building-heights",
              "transport-routing",
              "location-search",
            ],
            snapshot: ROOT_2,
          },
          hashtree: {
            version: 1,
            root: ROOT_2,
            bytes: 7 * GIB,
            chunkBytes: 65536,
            providers: [],
            fips: [],
          },
        }),
        meta: {
          geohashes: [],
          z5Tiles: ["atlas-z5-17-11"],
          global: false,
          capabilities: ["routing", "search"],
          nativePeer:
            "npub144w9g5cx3s3m8u4hkq7xljdv77drm5fugqjyeepj4sa3wamvaqdqwnnycv",
        },
      },
      // z5/28/19 on Node A: Public HTTPS only (no FIPS), 1 GiB
      {
        pubkeyHex: PUB_A,
        createdAt: 1700000300,
        via: "catalog:atlas.earthly.city",
        offer: makeOffer({
          id: "melbourne-a",
          name: "z5/28/19 — Melbourne",
          bytes: 1 * GIB,
          hashtree: {
            version: 1,
            root: ROOT_2,
            bytes: 1 * GIB,
            chunkBytes: 65536,
            providers: [`https://atlas.earthly.city/hashtree/${ROOT_2}`],
            fips: [],
          },
        }),
      },
    ];

    const snap = buildNetworkCoverage(rawOffers, profiles, []);

    expect(snap.totals.totalInhabitedCells).toBe(281);
    expect(snap.totals.coveredCells).toBe(3);
    expect(snap.totals.dualStackCells).toBe(1); // z5/15/10
    expect(snap.totals.httpsOnlyCells).toBe(1); // z5/28/19
    expect(snap.totals.fipsOnlyCells).toBe(1); // z5/17/11
    expect(snap.totals.httpsCoveredCells).toBe(2);
    expect(snap.totals.fipsCoveredCells).toBe(2);

    // Unique bytes = 4 GiB (z5/15/10) + 7 GiB (z5/17/11) + 1 GiB (z5/28/19) = 12 GiB
    expect(snap.totals.uniqueBytes).toBe(12 * GIB);
    // Replicated bytes = 4 + 4 + 7 + 1 = 16 GiB
    expect(snap.totals.replicatedBytes).toBe(16 * GIB);
    // Public HTTPS hosted = 4 (britain-a) + 1 (melbourne-a) = 5 GiB
    expect(snap.totals.publicHttpsHostedBytes).toBe(5 * GIB);
    // Native FIPS hosted = 4 (britain-a) + 4 (britain-b) + 7 (vienna-b) = 15 GiB
    expect(snap.totals.nativeFipsHostedBytes).toBe(15 * GIB);

    const britain = snap.cellByShard.get("z5/15/10")!;
    expect(britain.hosterCount).toBe(2);
    expect(britain.tier).toBe("growing");
    expect(britain.transport).toBe("dual-stack");
    expect(britain.identicalRootMatch).toBe(true);
    expect(britain.hasDirectFipsUdp).toBe(true);

    const vienna = snap.cellByShard.get("z5/17/11")!;
    expect(vienna.transport).toBe("fips-only");
    expect(cellMatchesFilters(vienna, "fips", "routing")).toBe(true);
    expect(cellMatchesFilters(vienna, "https", "routing")).toBe(false);
    expect(cellMatchesFilters(britain, "dual-stack", "geometry")).toBe(true);

    expect(snap.contributors).toHaveLength(2);
    expect(snap.contributors[0]!.name).toBe("Home NixOS Node"); // 11 GiB > 5 GiB
    expect(snap.contributors[0]!.transport).toBe("fips-only");
    expect(snap.contributors[1]!.name).toBe("Earthly Atlas Node");
    expect(snap.contributors[1]!.transport).toBe("dual-stack");
    expect(formatBytesCompact(4 * GIB)).toBe("4.00 GiB");
  });

  test("apps/demo/index.html & demo.css satisfy subpath safety, color-scheme, and motion accessibility", () => {
    const html = readFileSync(resolve(ROOT, "apps/demo/index.html"), "utf8");
    const css = readFileSync(resolve(ROOT, "apps/demo/demo.css"), "utf8");

    // Subpath-safe relative paths
    expect(html).toContain('href="./demo.css"');
    expect(html).toContain('src="./demo.js"');
    expect(html).toContain('href="./app/"');
    expect(html).toContain('src="./media/phone-fips-world.jpg"');

    // Modern dark-mode & FOUC prevention
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(css).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="dark"])',
    );
    expect(css).toContain("light-dark(");

    // Accessibility & motion controls
    expect(html).toContain('class="skip-link" href="#main-content"');
    expect(html).toContain('id="main-content" tabindex="-1"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("data-motion-toggle");
    // Motion toggle label changes between Pause/Play -> must NOT have aria-pressed
    expect(html).not.toMatch(/data-motion-toggle[^>]*aria-pressed/);
    expect(css).toContain("@media (prefers-reduced-motion: no-preference)");
    expect(css).toContain("@container (min-width: 900px)");
  });
});
