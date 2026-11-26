import { describe, expect, test } from "bun:test";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import { createApiHandler } from "../apps/server/api";
import { OperationSession } from "../apps/web/src/operations";
import { SearchControls } from "../apps/web/src/search";
import { ChatDataRuntime } from "../packages/chat/src/data";
import { buildFeatures } from "../packages/features/src/compile";
import type { Bounds, FeatureQuery } from "../packages/features/src/index";
import type { Manifest, Peak } from "../packages/format/src/index";
import {
  AtlasReader,
  FileSource,
  HttpSource,
} from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import type { Location, Street } from "../packages/geocoding/src/model";
import { AtlasEngine } from "../packages/operations/src/index";

const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

interface ChunkSpec {
  name: string;
  bounds: Bounds;
  locations?: Location[];
  streets?: Street[];
  peaks?: Peak[];
  features?: Feature[];
  capabilities?: string[];
  attribution?: string;
}

async function buildChunk(spec: ChunkSpec) {
  const blocks: InputBlock[] = [
    {
      key: "tile/water/0/0/0",
      z: 0,
      x: 0,
      y: 0,
      bytes: new Uint8Array([84, 73, 76, 49, 0, 0, 0, 0]),
    },
  ];
  const capabilities = new Set<string>(
    spec.capabilities ?? ["vector-rendering"],
  );
  if (capabilities.has("ai-scene")) {
    blocks.push({
      key: "ai-scene/index",
      bytes: encode({ schema: "ai-scene-v1", pages: [] }),
    });
  }
  if (spec.locations !== undefined) {
    capabilities.add("location-search");
    blocks.push({
      key: "search/locations",
      bytes: encode({ schema: "locations-v1", records: spec.locations }),
    });
  }
  if (spec.streets !== undefined) {
    capabilities.add("reverse-street");
    blocks.push({
      key: "search/streets",
      bytes: encode({ schema: "streets-v1", streets: spec.streets }),
    });
  }
  if (spec.peaks !== undefined) {
    capabilities.add("peak-query");
    blocks.push({
      key: "query/peaks",
      bytes: encode(spec.peaks),
    });
  }
  let featureZoom: number | undefined;
  let featureKinds: Manifest["featureKinds"];
  if (spec.features !== undefined) {
    capabilities.add("feature-extraction");
    featureZoom = 12;
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: spec.features,
    };
    const cells = buildFeatures(fc);
    const kinds = new Set<string>();
    for (const [key, list] of cells) {
      kinds.add(key.split("/")[1]!);
      blocks.push({
        key,
        bytes: encode({ schema: "features-v1", features: list }),
      });
    }
    featureKinds = [...kinds] as Manifest["featureKinds"];
  }

  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: spec.name,
    source: {
      url: `fixture://${spec.name.toLowerCase().replaceAll(" ", "-")}`,
      sha256: "a".repeat(64),
      attribution: spec.attribution ?? "Test OSM Contributors",
    },
    bounds: spec.bounds,
    minZoom: 0,
    maxZoom: 16,
    features: spec.features?.length ?? 0,
    peaks: spec.peaks?.length ?? 0,
    places: [],
    tileLayers: ["water"],
    ...(featureZoom !== undefined ? { featureZoom } : {}),
    ...(featureKinds?.length ? { featureKinds } : {}),
    capabilities: [...capabilities],
    limitations: [],
  };

  const bytes = await encodePackage(manifest, blocks, { paged: true });
  const open = () => new AtlasReader(new FileSource(new Blob([bytes]))).open();
  return { bytes, reader: await open(), open };
}

function polygonFeature(
  id: string,
  cls: number,
  name: string,
  tags: Record<string, string>,
  w: number,
  s: number,
  e: number,
  n: number,
): Feature<Polygon> {
  return {
    type: "Feature",
    properties: { id, class: cls, name, tags },
    geometry: {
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
    },
  };
}

async function createOverlappingChunks() {
  // Chunk A (west): [16.00, 48.00, 16.06, 48.05]
  // Chunk B (east): [16.04, 48.00, 16.10, 48.05]
  // Overlap strip:  [16.04, 48.00, 16.06, 48.05]
  const west = await buildChunk({
    name: "Chunk West",
    bounds: [16.0, 48.0, 16.06, 48.05],
    capabilities: ["vector-rendering", "ai-scene"],
    locations: [
      {
        id: "node/100",
        name: "Seam Cathedral",
        aliases: [],
        kind: "poi",
        category: "place_of_worship",
        coordinates: [16.05, 48.025],
        context: "Westside",
        tags: { amenity: "place_of_worship" },
      },
      {
        id: "node/101",
        name: "Overlap Bakery",
        aliases: [],
        kind: "poi",
        category: "bakery",
        coordinates: [16.051, 48.026],
        tags: { shop: "bakery" },
      },
      {
        id: "node/201",
        name: "West Market",
        aliases: ["Westmarkt"],
        kind: "poi",
        category: "marketplace",
        coordinates: [16.01, 48.02],
        tags: { amenity: "marketplace" },
      },
      {
        id: "node/301",
        name: "Cafe Central",
        aliases: [],
        kind: "poi",
        category: "cafe",
        coordinates: [16.012, 48.022],
        tags: { amenity: "cafe" },
      },
      {
        id: "node/401",
        name: "Prater Alley Cafe",
        aliases: [],
        kind: "poi",
        category: "cafe",
        coordinates: [16.015, 48.025],
        tags: { amenity: "cafe" },
      },
    ],
    streets: [
      {
        id: "way/10",
        name: "Weststrasse",
        aliases: [],
        category: "residential",
        coordinates: [
          [16.008, 48.02],
          [16.014, 48.02],
        ],
      },
      {
        id: "way/15",
        name: "Border West Way",
        aliases: [],
        category: "residential",
        coordinates: [
          [16.036, 48.02],
          [16.036, 48.03],
        ],
      },
    ],
    peaks: [
      {
        id: "node/501",
        name: "West Ridge",
        coordinates: [16.01, 48.03],
        elevation: 1180,
      },
      {
        id: "node/502",
        name: "Seam Summit",
        coordinates: [16.05, 48.03],
        elevation: 1450,
      },
      {
        id: "node/503",
        name: "Twin Knob",
        coordinates: [16.052, 48.031],
        elevation: 1320,
      },
      {
        id: "node/504",
        name: "Unnamed Seam Knoll",
        coordinates: [16.051, 48.032],
        elevation: null,
      },
    ],
    features: [
      polygonFeature(
        "way/7",
        1,
        "Seam Lake",
        { natural: "water", water: "lake" },
        16.045,
        48.015,
        16.055,
        48.025,
      ),
      polygonFeature(
        "way/10",
        1,
        "West Pond",
        { natural: "water", water: "pond" },
        16.01,
        48.01,
        16.015,
        48.015,
      ),
    ],
  });

  const east = await buildChunk({
    name: "Chunk East",
    bounds: [16.04, 48.0, 16.1, 48.05],
    capabilities: ["vector-rendering", "ai-scene"],
    locations: [
      {
        // Same OSM ID as west, richer metadata + different context
        id: "node/100",
        name: "Seam Cathedral",
        aliases: ["Dom"],
        kind: "poi",
        category: "place_of_worship",
        coordinates: [16.05, 48.025],
        context: "Eastside",
        tags: { amenity: "place_of_worship", wikidata: "Q12345" },
      },
      {
        // Distinct ID, identical (kind, name, category) ~1.8 m away -> deduplicated
        id: "node/901",
        name: "Overlap Bakery",
        aliases: [],
        kind: "poi",
        category: "bakery",
        coordinates: [16.05102, 48.02601],
        tags: { shop: "bakery", organic: "yes" },
      },
      {
        id: "node/202",
        name: "East Station",
        aliases: ["Ostbahnhof"],
        kind: "poi",
        category: "station",
        coordinates: [16.09, 48.02],
        tags: { railway: "station" },
      },
      {
        // Same name/category as west Cafe Central, but ~5.8 km away -> must NOT be deduplicated
        id: "node/302",
        name: "Cafe Central",
        aliases: [],
        kind: "poi",
        category: "cafe",
        coordinates: [16.09, 48.022],
        tags: { amenity: "cafe" },
      },
      {
        // Exact match for "Prater" should outrank west's "Prater Alley Cafe"
        id: "node/402",
        name: "Prater",
        aliases: [],
        kind: "place",
        category: "suburb",
        coordinates: [16.085, 48.025],
        tags: { place: "suburb" },
      },
    ],
    streets: [
      {
        id: "way/20",
        name: "Oststrasse",
        aliases: [],
        category: "residential",
        coordinates: [
          [16.086, 48.02],
          [16.094, 48.02],
        ],
      },
      {
        // Just inside Chunk East's west border at lon 16.0405 (~37 m from lon 16.0400)
        id: "way/25",
        name: "Seam East Street",
        aliases: [],
        category: "secondary",
        coordinates: [
          [16.0405, 48.02],
          [16.0405, 48.03],
        ],
      },
    ],
    peaks: [
      {
        id: "node/502",
        name: "Seam Summit",
        coordinates: [16.05, 48.03],
        elevation: 1450,
      },
      {
        // Different ID, identical name & elevation ~1.5 m away -> deduplicated
        id: "node/953",
        name: "Twin Knob",
        coordinates: [16.05201, 48.03101],
        elevation: 1320,
      },
      {
        id: "node/504",
        name: "Unnamed Seam Knoll",
        coordinates: [16.051, 48.032],
        elevation: null,
      },
      {
        id: "node/601",
        name: "East Alpine Peak",
        coordinates: [16.09, 48.03],
        elevation: 2150,
      },
      {
        id: "node/602",
        name: "East Unmeasured Peak",
        coordinates: [16.088, 48.035],
        elevation: null,
      },
    ],
    features: [
      polygonFeature(
        "way/7",
        1,
        "Seam Lake",
        { natural: "water", water: "lake" },
        16.045,
        48.015,
        16.055,
        48.025,
      ),
      polygonFeature(
        "way/20",
        1,
        "East Reservoir",
        { natural: "water", water: "reservoir" },
        16.08,
        48.01,
        16.085,
        48.015,
      ),
    ],
  });

  return { west, east };
}

describe("Cross-chunk Search, Reverse, Peaks, Features & Chat", () => {
  test("AtlasEngine.search spans both chunks, deduplicates overlaps, preserves ranking & pagination, and degrades gracefully offline", async () => {
    const { west, east } = await createOverlappingChunks();
    const engine = new AtlasEngine(west.reader, undefined, [
      west.reader,
      east.reader,
    ]);
    try {
      // Unique west & east matches both discoverable
      const westOnly = await engine.search("West Market");
      expect(westOnly.matches.map((m) => m.id)).toEqual(["node/201"]);
      expect(westOnly.total).toBe(1);

      const eastOnly = await engine.search("East Station");
      expect(eastOnly.matches.map((m) => m.id)).toEqual(["node/202"]);
      expect(eastOnly.total).toBe(1);

      // Same OSM ID overlap deduplicates and retains richer tags
      const cathedral = await engine.search("Seam Cathedral");
      expect(cathedral.total).toBe(1);
      expect(cathedral.matches).toHaveLength(1);
      expect(cathedral.matches[0]!.id).toBe("node/100");
      expect(cathedral.matches[0]!.tags?.wikidata).toBe("Q12345");

      // Distinct IDs with identical (kind, name, category) within 5 m deduplicate cleanly
      const bakery = await engine.search("Overlap Bakery");
      expect(bakery.total).toBe(1);
      expect(bakery.matches).toHaveLength(1);
      expect(bakery.matches[0]!.tags?.organic).toBe("yes");

      // Distinct POIs with identical name > 5 m apart are BOTH preserved
      const cafes = await engine.search("Cafe Central");
      expect(cafes.total).toBe(2);
      expect(cafes.matches.map((m) => m.id).sort()).toEqual([
        "node/301",
        "node/302",
      ]);

      // Exact match from east outranks prefix/substring match from west
      const prater = await engine.search("Prater");
      expect(prater.total).toBe(2);
      expect(prater.matches.map((m) => m.name)).toEqual([
        "Prater",
        "Prater Alley Cafe",
      ]);

      // Limit & deterministic cursor pagination across merged results
      const page1 = await engine.search("Prater", { limit: 1 });
      expect(page1.matches.map((m) => m.name)).toEqual(["Prater"]);
      expect(page1.total).toBe(2);
      expect(page1.nextCursor).toBe("v3:1");
      const page2 = await engine.search("Prater", {
        limit: 1,
        cursor: page1.nextCursor!,
      });
      expect(page2.matches.map((m) => m.name)).toEqual(["Prater Alley Cafe"]);
      expect(page2.nextCursor).toBeNull();

      // Typo query triggers fuzzy fallback across chunks cleanly
      const typo = await engine.search("Ostbahnhfo");
      expect(typo.fuzzy).toBe(true);
      expect(typo.matches[0]?.id).toBe("node/202");

      // Offline degradation: one cold offline chunk degrades gracefully; both cold offline fails cleanly
      const coldWest = await west.open();
      const coldEast = await east.open();
      const offlineEngine = new AtlasEngine(coldWest, undefined, [
        coldWest,
        coldEast,
      ]);
      try {
        coldWest.offline = true;
        const partial = await offlineEngine.search("East Station");
        expect(partial.matches.map((m) => m.id)).toEqual(["node/202"]);
      } finally {
        offlineEngine.destroy();
        coldWest.dispose();
        coldEast.dispose();
      }

      const bothColdWest = await west.open();
      const bothColdEast = await east.open();
      const bothOfflineEngine = new AtlasEngine(bothColdWest, undefined, [
        bothColdWest,
        bothColdEast,
      ]);
      try {
        bothColdWest.offline = true;
        bothColdEast.offline = true;
        await expect(bothOfflineEngine.search("East Station")).rejects.toThrow(
          "not cached",
        );
        await expect(
          bothOfflineEngine.reverse([16.05, 48.025]),
        ).rejects.toThrow("not cached");
        await expect(bothOfflineEngine.peak()).rejects.toThrow("Not cached");
      } finally {
        bothOfflineEngine.destroy();
        bothColdWest.dispose();
        bothColdEast.dispose();
      }

      // Exact match in one chunk suppresses fuzzy-only matches from another chunk
      const fuzzyPeer = await buildChunk({
        name: "Fuzzy Noise Peer",
        bounds: [16.04, 48.0, 16.1, 48.05],
        locations: [
          {
            id: "node/888",
            name: "West Markes",
            aliases: [],
            kind: "poi",
            category: "marketplace",
            coordinates: [16.08, 48.02],
          },
        ],
      });
      const exactVsFuzzy = new AtlasEngine(west.reader, undefined, [
        west.reader,
        fuzzyPeer.reader,
      ]);
      try {
        const res = await exactVsFuzzy.search("West Market");
        expect(res.fuzzy).toBeUndefined();
        expect(res.matches.map((m) => m.id)).toEqual(["node/201"]);
        expect(res.total).toBe(1);
      } finally {
        exactVsFuzzy.destroy();
        fuzzyPeer.reader.dispose();
      }
    } finally {
      engine.destroy();
      west.reader.dispose();
      east.reader.dispose();
    }
  });

  test("AtlasEngine.reverse queries only covering chunks and selects nearest street across the seam", async () => {
    const { west, east } = await createOverlappingChunks();
    const engine = new AtlasEngine(west.reader, undefined, [
      west.reader,
      east.reader,
    ]);
    try {
      // Point deep in west: east must remain completely cold
      const eastReqBefore = east.reader.requests;
      const westRev = await engine.reverse([16.01, 48.0201]);
      expect(westRev.match?.name).toBe("Weststrasse");
      expect(east.reader.requests).toBe(eastReqBefore);

      // Point deep in east: west must not get additional requests
      const westReqBefore = west.reader.requests;
      const eastRev = await engine.reverse([16.09, 48.0201]);
      expect(eastRev.match?.name).toBe("Oststrasse");
      expect(west.reader.requests).toBe(westReqBefore);

      // Point at lon 16.0395 (outside Chunk East's west edge 16.0400, but within 1 km):
      // Seam East Street at 16.0405 (~74 m) beats Border West Way at 16.0360 (~260 m)!
      const seamRev = await engine.reverse([16.0395, 48.025]);
      expect(seamRev.match?.name).toBe("Seam East Street");
      expect(seamRev.match!.distanceMeters).toBeLessThan(100);

      // Point far outside both chunks returns null with zero new reads
      const reqBefore = west.reader.requests + east.reader.requests;
      const farRev = await engine.reverse([10.0, 46.0]);
      expect(farRev.match).toBeNull();
      expect(west.reader.requests + east.reader.requests).toBe(reqBefore);
    } finally {
      engine.destroy();
      west.reader.dispose();
      east.reader.dispose();
    }
  });

  test("AtlasEngine.peak and features aggregate and deduplicate across covering chunks", async () => {
    const { west, east } = await createOverlappingChunks();
    const engine = new AtlasEngine(west.reader, undefined, [
      west.reader,
      east.reader,
    ]);
    try {
      // Peaks across both chunks:
      // Unique known: West Ridge (1180), Seam Summit (1450), Twin Knob (1320), East Alpine Peak (2150) => 4
      // Unique unknown: Unnamed Seam Knoll, East Unmeasured Peak => 2
      const peakRes = await engine.peak();
      expect(peakRes.peak?.id).toBe("node/601");
      expect(peakRes.peak?.name).toBe("East Alpine Peak");
      expect(peakRes.peak?.elevation).toBe(2150);
      expect(peakRes.known).toBe(4);
      expect(peakRes.unknown).toBe(2);

      // Bounded peak query restricted to west excludes East Alpine Peak
      const westPeak = await engine.peak({ bounds: [16.0, 48.0, 16.03, 48.05] });
      expect(westPeak.peak?.id).toBe("node/501");
      expect(westPeak.known).toBe(1);
      expect(westPeak.unknown).toBe(0);

      // Features spanning both chunks: Seam Lake (way/7) deduplicated + West Pond (way/10) + East Reservoir (way/20)
      const qAll: FeatureQuery = {
        kind: "water",
        bounds: [16.0, 48.0, 16.1, 48.05],
      };
      const allFeatures = await engine.query(qAll);
      expect(allFeatures.matched).toBe(3);
      expect(allFeatures.features.map((f) => f.id)).toEqual([
        "way/10",
        "way/20",
        "way/7",
      ]);

      // Built-in features tool through OperationRegistry also fans out across both chunks
      const descriptor = engine.registry.describe("features")!;
      const viaRegistry = (await engine.registry.invoke(
        descriptor,
        qAll,
      )) as typeof allFeatures;
      expect(viaRegistry.matched).toBe(3);

      // Feature query strictly inside west keeps east cold
      const coldWest = await west.open();
      const coldEast = await east.open();
      const coldEngine = new AtlasEngine(coldWest, undefined, [
        coldWest,
        coldEast,
      ]);
      try {
        const eastBefore = coldEast.requests;
        const westOnly = await coldEngine.query({
          kind: "water",
          bounds: [16.005, 48.005, 16.02, 48.02],
        });
        expect(westOnly.matched).toBe(1);
        expect(westOnly.features[0]!.id).toBe("way/10");
        expect(coldEast.requests).toBe(eastBefore);
      } finally {
        coldEngine.destroy();
        coldWest.dispose();
        coldEast.dispose();
      }
    } finally {
      engine.destroy();
      west.reader.dispose();
      east.reader.dispose();
    }
  });

  test("OperationSession enables purposes across sources, accounts total bytes, works when primary lacks capability, and preserves server single-map scoping", async () => {
    const { west, east } = await createOverlappingChunks();
    const barePrimary = await buildChunk({
      name: "Bare Display Primary",
      bounds: [16.0, 48.0, 16.06, 48.05],
      capabilities: ["vector-rendering"],
    });

    // Expose west over HTTP so we can test server mode single-map scoping too
    const serverReader = await west.open();
    const serverEngine = new AtlasEngine(serverReader, async () => {});
    const api = createApiHandler(serverEngine);
    const serverCalls: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/west/api/")) {
          serverCalls.push(path);
          return api(request);
        }
        const range = /^bytes=(\d+)-(\d+)$/.exec(
          request.headers.get("range") ?? "",
        );
        if (path !== "/west.atlas" || !range)
          return new Response(null, { status: 404 });
        const start = +range[1]!;
        const end = +range[2]!;
        return new Response(west.bytes.slice(start, end + 1), {
          status: 206,
          headers: {
            ETag: '"west"',
            "Content-Range": `bytes ${start}-${end}/${west.bytes.length}`,
          },
        });
      },
    });

    const httpWest = await new AtlasReader(
      new HttpSource(
        new URL("/west.atlas", server.url).href,
        new URL("/west/api", server.url).href,
      ),
    ).open();

    // 1) Multi-chunk session with HTTP primary (west) + peer (east)
    const executions: Array<{ operation: string; side: string; sourceBytes: number }> = [];
    const session = new OperationSession(
      httpWest,
      (e) => executions.push(e),
      [
        { id: "west", reader: httpWest },
        { id: "east", reader: east.reader },
      ],
    );

    // 2) Session where primary lacks search/reverse/peak/features, while peer east has all of them
    const peerOnlySession = new OperationSession(
      barePrimary.reader,
      () => {},
      [
        { id: "bare", reader: barePrimary.reader },
        { id: "east", reader: await east.open() },
      ],
    );

    try {
      // Configure device mode: peer east gets search, queries, features, ai-scene purposes!
      session.configure("device", [
        "routing",
        "search",
        "queries",
        "features",
        "ai-scene",
      ]);
      expect(east.reader.options.purposes).toContain("search");
      expect(east.reader.options.purposes).toContain("queries");
      expect(east.reader.options.purposes).toContain("features");
      expect(east.reader.options.purposes).toContain("ai-scene");

      // Device search reads from BOTH httpWest and east, and execution.sourceBytes sums both
      const beforeBoth = httpWest.bytesRead + east.reader.bytesRead;
      const devSearch = await session.search("Cafe Central");
      expect(devSearch.matches).toHaveLength(2);
      expect(devSearch.execution.side).toBe("device");
      expect(devSearch.execution.sourceBytes).toBe(
        httpWest.bytesRead + east.reader.bytesRead - beforeBoth,
      );
      expect(devSearch.execution.sourceBytes).toBeGreaterThan(0);

      // Device peak & features also span both chunks
      const devPeak = await session.peak();
      expect(devPeak.peak?.name).toBe("East Alpine Peak");
      const devFeatures = await session.query({
        kind: "water",
        bounds: [16.0, 48.0, 16.1, 48.05],
      });
      expect(devFeatures.matched).toBe(3);

      // Server mode: strictly scoped to primary (west) server API; peer purposes restricted!
      session.configure("server", [
        "routing",
        "search",
        "queries",
        "features",
        "ai-scene",
      ]);
      expect(session.mode).toBe("server");
      expect(east.reader.options.purposes).toEqual(["map", "labels"]);
      const eastBytesBeforeServer = east.reader.bytesRead;
      const srvSearch = await session.search("Cafe Central");
      expect(srvSearch.execution.side).toBe("server");
      expect(srvSearch.matches.map((m) => m.id)).toEqual(["node/301"]); // west only!
      expect(east.reader.bytesRead).toBe(eastBytesBeforeServer);
      const srvPeak = await session.peak();
      expect(srvPeak.execution.side).toBe("server");
      expect(srvPeak.peak?.name).toBe("Seam Summit"); // west's highest peak only!
      expect(serverCalls).toEqual(["/west/api/search", "/west/api/peak"]);

      // Disabling purposes blocks search/reverse/peak/features across ALL sources
      session.configure("device", ["routing"]);
      expect(east.reader.options.purposes).not.toContain("search");
      expect(east.reader.options.purposes).not.toContain("queries");
      expect(east.reader.options.purposes).not.toContain("features");
      expect(() => session.search("Cafe")).toThrow("disabled");
      expect(() => session.reverse([16.05, 48.02])).toThrow("disabled");
      expect(() => session.peak()).toThrow("disabled");
      expect(() =>
        session.query({ kind: "water", bounds: [16.0, 48.0, 16.05, 48.05] }),
      ).toThrow("disabled");

      // Primary lacking capabilities still succeeds in device mode via peer chunk & tracks peer bytes!
      peerOnlySession.configure("device", ["search", "queries", "features"]);
      expect(peerOnlySession.searchAvailable).toBe(true);
      expect(peerOnlySession.reverseAvailable).toBe(true);
      expect(peerOnlySession.peakAvailable).toBe(true);
      expect(peerOnlySession.featuresAvailable).toBe(true);

      const peerSearch = await peerOnlySession.search("East Station");
      expect(peerSearch.matches.map((m) => m.id)).toEqual(["node/202"]);
      expect(peerSearch.execution.sourceBytes).toBeGreaterThan(0);

      const peerRev = await peerOnlySession.reverse([16.09, 48.0201]);
      expect(peerRev.match?.name).toBe("Oststrasse");

      const peerPeak = await peerOnlySession.peak();
      expect(peerPeak.peak?.name).toBe("East Alpine Peak");

      const peerFeat = await peerOnlySession.query({
        kind: "water",
        bounds: [16.07, 48.0, 16.1, 48.04],
      });
      expect(peerFeat.matched).toBe(1);

      // In server mode, peer CANNOT supply capabilities missing from Tool source
      peerOnlySession.mode = "server";
      expect(peerOnlySession.searchAvailable).toBe(false);
      expect(peerOnlySession.reverseAvailable).toBe(false);
      expect(peerOnlySession.peakAvailable).toBe(false);
      expect(peerOnlySession.featuresAvailable).toBe(false);
      expect(() => peerOnlySession.search("East Station")).toThrow(
        "not available",
      );
      expect(() => peerOnlySession.reverse([16.09, 48.02])).toThrow(
        "not available",
      );
      expect(() => peerOnlySession.peak()).toThrow("not available");
      expect(() =>
        peerOnlySession.query({
          kind: "water",
          bounds: [16.07, 48.0, 16.1, 48.04],
        }),
      ).toThrow("not available");
    } finally {
      for (const s of peerOnlySession.sources ?? []) s.reader.dispose();
      peerOnlySession.destroy();
      session.destroy();
      httpWest.dispose();
      west.reader.dispose();
      east.reader.dispose();
      serverEngine.destroy();
      serverReader.dispose();
      server.stop(true);
    }
  });

  test("single-source AtlasEngine behavior remains completely unchanged", async () => {
    const { west } = await createOverlappingChunks();
    const engine = new AtlasEngine(west.reader);
    try {
      const search = await engine.search("West Market");
      expect(search.matches.map((m) => m.id)).toEqual(["node/201"]);
      expect(search.scope).toBe("Retained OSM data in this source extract");
      expect(search.snapshot).toBe(west.reader.index.manifest.snapshot);

      const reverse = await engine.reverse([16.01, 48.0201]);
      expect(reverse.match?.name).toBe("Weststrasse");
      expect(reverse.scope).toBe("Retained OSM data in this source extract");

      const peak = await engine.peak();
      expect(peak.peak?.name).toBe("Seam Summit");
      expect(peak.known).toBe(3);
      expect(peak.unknown).toBe(1);

      const features = await engine.query({
        kind: "water",
        bounds: [16.0, 48.0, 16.06, 48.05],
      });
      expect(features.matched).toBe(2);
    } finally {
      engine.destroy();
      west.reader.dispose();
    }
  });

  test("ChatDataRuntime search and reverse deduplicate overlapping chunks with differing context, skip non-covering chunks, and tolerate offline peers", async () => {
    const { west, east } = await createOverlappingChunks();
    const runtime = new ChatDataRuntime([west.reader, east.reader]);
    const sig = () => new AbortController().signal;
    try {
      // Overlapping record with differing context ("Westside" vs "Eastside") deduplicates cleanly without throwing
      const cathedral = await runtime.invoke(
        "search",
        { query: "Seam Cathedral" },
        sig(),
      );
      expect(cathedral.matches).toHaveLength(1);
      expect(cathedral.matches[0].id).toBe("node/100");
      expect(cathedral.matches[0].tags.wikidata).toBe("Q12345");

      // Spatial duplicate within 5 m across chunks deduplicates cleanly
      const bakery = await runtime.invoke(
        "search",
        { query: "Overlap Bakery" },
        sig(),
      );
      expect(bakery.matches).toHaveLength(1);

      // Union ranking places exact east match ahead of west substring match
      const prater = await runtime.invoke(
        "search",
        { query: "Prater", limit: 2 },
        sig(),
      );
      expect(prater.matches.map((m: any) => m.name)).toEqual([
        "Prater",
        "Prater Alley Cafe",
      ]);

      // Reverse skips out-of-bounds east chunk and resolves seam street across border
      const eastReqBefore = east.reader.requests;
      const westRev = await runtime.invoke(
        "reverse",
        { point: [16.01, 48.0201] },
        sig(),
      );
      expect(westRev.match?.name).toBe("Weststrasse");
      expect(east.reader.requests).toBe(eastReqBefore);

      const seamRev = await runtime.invoke(
        "reverse",
        { point: [16.0395, 48.025] },
        sig(),
      );
      expect(seamRev.match?.name).toBe("Seam East Street");

      // Offline tolerance in ChatDataRuntime search
      const coldWest = await west.open();
      const coldEast = await east.open();
      const offlineRuntime = new ChatDataRuntime([coldWest, coldEast]);
      try {
        coldWest.offline = true;
        const partial = await offlineRuntime.invoke(
          "search",
          { query: "East Station" },
          sig(),
        );
        expect(partial.matches.map((m: any) => m.id)).toEqual(["node/202"]);
      } finally {
        offlineRuntime.clear();
        coldWest.dispose();
        coldEast.dispose();
      }
    } finally {
      runtime.clear();
      west.reader.dispose();
      east.reader.dispose();
    }
  });

  test("SearchControls checks multi-chunk capabilities and updates status copy for composed vs single/server mode", async () => {
    const { west, east } = await createOverlappingChunks();
    const barePrimary = await buildChunk({
      name: "Display Only",
      bounds: [16.0, 48.0, 16.06, 48.05],
      capabilities: ["vector-rendering"],
    });

    // Minimal DOM harness for SearchControls
    const elements = new Map<string, any>();
    const makeEl = (id: string) => {
      const listeners = new Map<string, Array<(e: any) => void>>();
      const node: any = {
        id,
        value: "",
        disabled: false,
        hidden: false,
        textContent: "",
        dataset: {} as Record<string, string>,
        children: [] as any[],
        attributes: {} as Record<string, string>,
        addEventListener(type: string, fn: (e: any) => void, opts?: any) {
          if (opts?.signal?.aborted) return;
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const fn of listeners.get(type) ?? [])
            fn({ preventDefault() {} });
        },
        replaceChildren(...kids: any[]) {
          node.children = kids;
        },
        append(...kids: any[]) {
          node.children.push(...kids);
        },
        setAttribute(k: string, v: string) {
          node.attributes[k] = v;
        },
      };
      elements.set(id, node);
      return node;
    };
    for (const id of [
      "location-form",
      "reverse-form",
      "reverse-pick",
      "search-clear",
      "location-query",
      "reverse-coordinates",
      "search-route-start",
      "search-route-end",
      "location-submit",
      "reverse-submit",
      "search-status",
      "location-results",
      "search-detail",
      "search-route-actions",
    ])
      makeEl(id);

    const prevDocument = globalThis.document;
    const prevMatchMedia = globalThis.matchMedia;
    (globalThis as any).document = {
      getElementById: (id: string) => elements.get(id),
      createElement: () => makeEl("dynamic"),
    };
    (globalThis as any).matchMedia = () => ({ matches: false });

    const fakeMap: any = {
      clearLocation() {},
      endPicking() {},
      focusLocation() {},
      canvas: { focus() {}, scrollIntoView() {} },
    };
    const fakeRouting: any = { useLocation() {} };

    const sessionMulti = new OperationSession(
      west.reader,
      () => {},
      [
        { id: "west", reader: west.reader },
        { id: "east", reader: east.reader },
      ],
    );
    const sessionPeerOnly = new OperationSession(
      barePrimary.reader,
      () => {},
      [
        { id: "bare", reader: barePrimary.reader },
        { id: "east", reader: await east.open() },
      ],
    );

    try {
      // Multi-chunk composed search copy ("across 2 selected maps")
      const controls = new SearchControls(
        west.reader,
        fakeMap,
        fakeRouting,
        sessionMulti,
      );
      expect(elements.get("location-query").disabled).toBe(false);
      expect(elements.get("search-status").textContent).toBe(
        "Search across 2 selected maps.",
      );

      elements.get("location-query").value = "Cafe Central";
      elements.get("location-form").dispatch("submit");
      // Wait for async search handler to complete
      await new Promise((r) => setTimeout(r, 30));
      expect(elements.get("search-status").textContent).toContain(
        "2 of 2 matches across 2 selected maps.",
      );

      // Disabling search updates state & copy
      sessionMulti.configure("device", ["routing"]);
      controls.refresh();
      expect(elements.get("location-query").disabled).toBe(true);
      expect(elements.get("reverse-coordinates").disabled).toBe(true);
      expect(elements.get("search-status").textContent).toBe(
        "Search is disabled in Map → Layers & data.",
      );
      controls.destroy();

      // Primary lacking search still enables SearchControls when peer chunk provides it
      const peerControls = new SearchControls(
        barePrimary.reader,
        fakeMap,
        fakeRouting,
        sessionPeerOnly,
      );
      expect(elements.get("location-query").disabled).toBe(false);
      expect(elements.get("reverse-coordinates").disabled).toBe(false);
      expect(elements.get("search-status").textContent).toBe(
        "Search inside this map’s extract.",
      );

      // Switching to server mode scopes capabilities back to bare primary -> disabled
      sessionPeerOnly.mode = "server";
      peerControls.refresh();
      expect(elements.get("location-query").disabled).toBe(true);
      expect(elements.get("reverse-coordinates").disabled).toBe(true);
      peerControls.destroy();
    } finally {
      if (prevDocument === undefined) delete (globalThis as any).document;
      else globalThis.document = prevDocument;
      if (prevMatchMedia === undefined) delete (globalThis as any).matchMedia;
      else globalThis.matchMedia = prevMatchMedia;
      for (const s of sessionPeerOnly.sources ?? []) s.reader.dispose();
      sessionPeerOnly.destroy();
      sessionMulti.destroy();
      west.reader.dispose();
      east.reader.dispose();
    }
  });
});
