import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { PagedSearchBuilder } from "../packages/geocoding/src/paged-build";
import {
  AtlasGeocoder,
  type Location,
  type Street,
} from "../packages/geocoding/src/index";
import { selectedSearch } from "../packages/geocoding/src/selection";
import { StreamWriter } from "../packages/cli/src/stream-writer";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage } from "../packages/format/src/writer";
import type { Block, Manifest } from "../packages/format/src/index";
import type { BlockStore, SavedIndex } from "../packages/format/src/store";

const m: Omit<Manifest, "snapshot"> = {
  format: "atlas",
  version: 1,
  name: "paged search",
  source: { url: "test", sha256: "0".repeat(64), attribution: "test" },
  bounds: [-180, -85, 180, 85],
  minZoom: 0,
  maxZoom: 16,
  features: 0,
  peaks: 0,
  places: [],
  capabilities: ["location-search", "reverse-street"],
  limitations: [],
};
const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

class MemoryBlockStore implements BlockStore {
  available = true;
  private indexes = new Map<string, SavedIndex>();
  private blocks = new Map<string, Uint8Array>();
  async getIndex(id: string) {
    return this.indexes.get(id);
  }
  async putIndex(id: string, value: SavedIndex) {
    this.indexes.set(id, value);
  }
  async get(snapshot: string, block: Block) {
    return this.blocks.get(`${snapshot}:${block.key}`);
  }
  async put(snapshot: string, block: Block, bytes: Uint8Array) {
    this.blocks.set(`${snapshot}:${block.key}`, bytes);
  }
  async keys(snapshot: string) {
    const prefix = `${snapshot}:`;
    return [...this.blocks.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
  }
}

test("paged search preserves ranking, aliases, substrings, context, fuzzy typos, house ranges, and nearest streets with selective reads", async () => {
  const dir = await mkdtemp("/tmp/atlas-search-");
  const builder = new PagedSearchBuilder(dir + "/search.sqlite");
  const writer = await new StreamWriter(
    dir + "/map.atlas",
    20 * 1024 ** 2,
  ).open();
  try {
    const records: Location[] = Array.from(
      { length: 1200 },
      (_, i): Location => ({
        id: `node/${i + 1}`,
        name: `Museum ${i}`,
        aliases: [],
        kind: "poi",
        category: "museum",
        tags: i === 1199 ? { leisure: "park" } : { tourism: "museum" },
        coordinates: [i % 2 ? 16 : 8, 48],
      }),
    );
    records.push(
      {
        id: "node/5000",
        name: "Äußere Straße",
        aliases: ["Outer Road"],
        kind: "street",
        category: "street",
        coordinates: [16.02, 48],
        context: "near Wien",
      },
      {
        id: "node/5001",
        name: "Wien",
        aliases: ["Vienna"],
        kind: "place",
        category: "city",
        tags: { population: "1980000" },
        coordinates: [16.03, 48],
      },
      {
        id: "node/5002",
        name: "Ringstrasse 12-16",
        aliases: [],
        kind: "address",
        category: "address",
        address: {
          houseNumber: "12-16",
          street: "Ringstrasse",
          source: "osm-explicit",
        },
        coordinates: [16.025, 48],
      },
    );
    const streets: Street[] = [
      {
        id: "way/1",
        name: null,
        aliases: [],
        category: "service",
        coordinates: [
          [16, 48],
          [16.01, 48],
        ],
      },
      {
        id: "way/2",
        name: "Far road",
        aliases: [],
        category: "residential",
        coordinates: [
          [8, 48],
          [8.01, 48],
        ],
      },
    ];
    for (const r of [...records].reverse()) builder.addLocation(r);
    for (const s of streets) builder.addStreet(s);
    await builder.finish(writer);
    await writer.finish(m);
    const reads: string[] = [];
    const reader = await new AtlasReader(
      new FileSource(Bun.file(dir + "/map.atlas")),
      (e) => {
        reads.push(e.key);
      },
    ).open();
    const paged = new AtlasGeocoder(reader);
    const ref = await new AtlasReader(
      new FileSource(
        new Blob([
          await encodePackage(m, [
            {
              key: "search/locations",
              bytes: encode({ schema: "locations-v1", records }),
            },
            {
              key: "search/streets",
              bytes: encode({ schema: "streets-v1", streets }),
            },
          ]),
        ]),
      ),
    ).open();
    const legacy = new AtlasGeocoder(ref);
    for (const q of [
      "aussere",
      "ssere",
      "strasse wien",
      "outer road",
      "wien",
      "vienna",
      "museum 12",
      "m 123",
      "ringstrasse 14",
      "xxxxx",
    ]) {
      const a = await paged.search(q),
        b = await legacy.search(q);
      expect(a.matches).toEqual(b.matches);
      expect(a.total).toBe(b.total);
    }
    // Paged fuzzy typo fallback matches "Vienna" from "Viena"
    const fuzzyRes = await paged.search("Viena");
    expect(fuzzyRes.fuzzy).toBe(true);
    expect(fuzzyRes.matches[0]?.name).toBe("Wien");

    // Paged house-number range matches intermediate number 14
    expect((await paged.search("Ringstrasse 14")).matches[0]?.id).toBe(
      "node/5002",
    );

    const filteredPaged = await paged.search("museum", 1, {
      tag: { key: "leisure", value: "park" },
    });
    const filteredLegacy = await legacy.search("museum", 1, {
      tag: { key: "leisure", value: "park" },
    });
    expect(filteredPaged.matches).toEqual(filteredLegacy.matches);
    expect(filteredPaged.matches[0]?.id).toBe("node/1200");
    expect(filteredPaged.total).toBe(1);
    expect(reads.some((k) => k.startsWith("search/streets"))).toBe(false);
    expect(reads.some((k) => k.startsWith("search/locations-data"))).toBe(
      false,
    );
    reads.length = 0;
    const revPaged = await paged.reverse([16.005, 48.0001]);
    const revLegacy = await legacy.reverse([16.005, 48.0001]);
    expect(revPaged.match).toEqual(revLegacy.match);
    expect(
      reads.filter((k) => k.startsWith("search/streets-data")).length,
    ).toBeLessThan(3);
    reader.offline = true;
    expect((await paged.search("strasse wien")).matches[0]?.name).toBe(
      "Äußere Straße",
    );
    reader.cache.clear();
    await expect(paged.search("strasse wien")).rejects.toThrow("Not cached");
    reader.offline = false;
    expect((await paged.search("strasse wien")).matches).toEqual(
      (await legacy.search("strasse wien")).matches,
    );

    // Offline paged search succeeds via persistent BlockStore even with empty in-memory cache
    const store = new MemoryBlockStore();
    const warmReader = await new AtlasReader(
      new FileSource(Bun.file(dir + "/map.atlas")),
      undefined,
      { store, sourceId: "paged-offline" },
    ).open();
    await new AtlasGeocoder(warmReader).search("strasse wien");
    warmReader.dispose();
    const coldOffline = await new AtlasReader(
      new FileSource(Bun.file(dir + "/map.atlas")),
      undefined,
      { store, sourceId: "paged-offline" },
    ).open();
    coldOffline.offline = true;
    expect(coldOffline.cache.size).toBe(0);
    expect(
      (await new AtlasGeocoder(coldOffline).search("strasse wien")).matches[0]
        ?.name,
    ).toBe("Äußere Straße");
    coldOffline.dispose();

    reader.dispose();
    ref.dispose();
  } finally {
    await builder.dispose();
    await writer.abort();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("PST3 posting skip headers let cursor.seek() skip intermediate pages without fetching them", async () => {
  const {
    encodePostingPage,
    termKey,
    termBucket,
    ordinalKey,
    POSTINGS_PER_PAGE,
  } = await import("../packages/geocoding/src/paging");
  const blocks: { key: string; bytes: Uint8Array }[] = [],
    groups = new Map<number, any[]>();
  let page = 0;
  for (const [terms, start] of [
    [["alp", "lph", "pha"], 0],
    [["ome", "meg", "ega"], 49999],
  ] as [string[], number][]) {
    const begin = page,
      count = 50001;
    const maxIds: number[] = [];
    for (let i = 0; i < count; i += POSTINGS_PER_PAGE) {
      const ids = Array.from(
        { length: Math.min(POSTINGS_PER_PAGE, count - i) },
        (_, j) => start + i + j,
      );
      blocks.push({
        key: ordinalKey("postings", page++),
        bytes: encodePostingPage(ids),
      });
      maxIds.push(ids[ids.length - 1]!);
    }
    for (const term of terms) {
      const bucket = termBucket(term),
        values = groups.get(bucket) ?? [];
      values.push({ term, count, start: begin, pages: page - begin, maxIds });
      groups.set(bucket, values);
    }
  }
  for (const [bucket, terms] of groups)
    blocks.push({
      key: termKey(bucket),
      bytes: encode({ schema: "terms-v3", terms }),
    });
  const recordPage = Math.floor(49999 / 256),
    records: Location[] = Array.from({ length: 256 }, (_, i) => ({
      id: `node/${recordPage * 256 + i}`,
      name: [49999, 50000].includes(recordPage * 256 + i)
        ? "Alpha Omega"
        : "Other",
      aliases: [],
      kind: "poi",
      category: "museum",
      coordinates: [16, 48],
    }));
  blocks.push(
    {
      key: ordinalKey("records", recordPage),
      bytes: encode({ schema: "locations-v1", records }),
    },
    {
      key: "search/locations",
      bytes: encode({
        schema: "locations-paged-v1",
        format: "v3",
        records: 100001,
        pages: Math.ceil(100001 / 256),
      }),
    },
  );
  const fetchedPostings = new Set<string>();
  const reader = await new AtlasReader(
    new FileSource(
      new Blob([
        await encodePackage(
          { ...m, capabilities: ["location-search"] },
          blocks,
        ),
      ]),
    ),
    (e) => {
      if (!e.cached && e.key.startsWith("search/postings/"))
        fetchedPostings.add(e.key);
    },
  ).open();
  const geocoder = new AtlasGeocoder(reader);
  expect((await geocoder.search("alpha omega")).total).toBe(2);
  // Out of 26 posting pages (13 for alpha + 13 for omega), skip headers avoid pages 1..11 of alpha!
  expect(fetchedPostings.size).toBeLessThanOrEqual(4);
  await expect(geocoder.search("alpha")).rejects.toThrow("too broad");
  reader.dispose();
});

test("single-word search intersects grams even below the candidate-count ceiling", async () => {
  const { encodePostingPage, termKey, termBucket, ordinalKey } = await import(
    "../packages/geocoding/src/paging"
  );
  const blocks: { key: string; bytes: Uint8Array }[] = [];
  // Each individual gram has false positives on different record pages. Only
  // record zero contains the complete name. Unrelated pages need not be read.
  for (const [i, term] of ["n:lon", "n:ond", "n:ndo", "n:don"].entries()) {
    const ids = [0, (i + 1) * 256];
    blocks.push({
      key: termKey(termBucket(term)),
      bytes: encode({
        schema: "terms-v3",
        terms: [{ term, count: 2, start: i, pages: 1, maxIds: [ids[1]!] }],
      }),
    });
    blocks.push({
      key: ordinalKey("postings", i),
      bytes: encodePostingPage(ids),
    });
  }
  blocks.push({
    key: "search/locations",
    bytes: encode({
      schema: "locations-paged-v1",
      format: "v3",
      names: true,
      records: 1280,
      pages: 5,
    }),
  });
  blocks.push({
    key: ordinalKey("records", 0),
    bytes: encode({
      schema: "locations-v1",
      records: Array.from({ length: 256 }, (_, i) => ({
        id: `node/${i}`,
        name: i === 0 ? "London" : "Other",
        aliases: [],
        kind: "place",
        category: "city",
        coordinates: [0, 52],
      })),
    }),
  });
  const reader = await new AtlasReader(
    new FileSource(
      new Blob([
        await encodePackage({ ...m, capabilities: ["location-search"] }, blocks),
      ]),
    ),
  ).open();
  try {
    const result = await new AtlasGeocoder(reader).search("London");
    expect(result.matches.map((r) => r.name)).toEqual(["London"]);
    expect(result.total).toBe(1);
  } finally {
    reader.dispose();
  }
});

test("selectedSearch handles dense paged search cells via readSearchCell", async () => {
  const dir = await mkdtemp("/tmp/atlas-selected-search-");
  const builder = new PagedSearchBuilder(dir + "/search.sqlite");
  const writer = await new StreamWriter(
    dir + "/map.atlas",
    32 * 1024 ** 2,
  ).open();
  try {
    for (let i = 0; i < 300; i++) {
      builder.addLocation({
        id: `node/${i + 1}`,
        name: `Dense ${i + 1}`,
        aliases: [],
        kind: "address",
        category: "address",
        coordinates: [16.38, 48.208],
        tags: { note: "x".repeat(2500) },
      });
      builder.addStreet({
        id: `way/${i + 1}`,
        name: `Dense Street ${i + 1}`,
        aliases: [],
        category: "residential",
        coordinates: [
          [16.379, 48.208 + i * 0.000001],
          [16.381, 48.208 + i * 0.000001],
        ],
      });
    }
    await builder.finish(writer);
    await writer.finish(m);
    const reader = await new AtlasReader(
      new FileSource(Bun.file(dir + "/map.atlas")),
    ).open();
    try {
      const poly: [number, number][] = [
        [16.375, 48.205],
        [16.385, 48.205],
        [16.385, 48.212],
        [16.375, 48.212],
      ];
      const locs = await selectedSearch(reader, poly, "locations");
      expect(locs.records).toHaveLength(300);
      const strs = await selectedSearch(reader, poly, "streets");
      expect(strs.streets).toHaveLength(300);
    } finally {
      reader.dispose();
    }
  } finally {
    await builder.dispose();
    await writer.abort();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

test("broad city search exceeding MAX_CANDIDATES falls back to retained administrative boundaries instead of failing", async () => {
  const {
    encodePostingPage,
    termKey,
    termBucket,
    ordinalKey,
    POSTINGS_PER_PAGE,
  } = await import("../packages/geocoding/src/paging");
  const { BoundaryWriter } = await import("../packages/boundaries/src/build");
  const blocks: { key: string; bytes: Uint8Array }[] = [];
  const groups = new Map<number, any[]>();
  let page = 0;
  // Simulate a city name ("wien") whose name trigrams match >50,000 addresses
  const count = 50005;
  const begin = page;
  const maxIds: number[] = [];
  for (let i = 0; i < count; i += POSTINGS_PER_PAGE) {
    const ids = Array.from(
      { length: Math.min(POSTINGS_PER_PAGE, count - i) },
      (_, j) => i + j,
    );
    blocks.push({
      key: ordinalKey("postings", page++),
      bytes: encodePostingPage(ids),
    });
    maxIds.push(ids[ids.length - 1]!);
  }
  for (const term of ["n:wie", "n:ien"]) {
    const bucket = termBucket(term);
    const values = groups.get(bucket) ?? [];
    values.push({ term, count, start: begin, pages: page - begin, maxIds });
    groups.set(bucket, values);
  }
  for (const [bucket, terms] of groups)
    blocks.push({
      key: termKey(bucket),
      bytes: encode({ schema: "terms-v3", terms }),
    });
  blocks.push({
    key: "search/locations",
    bytes: encode({
      schema: "locations-paged-v1",
      format: "v3",
      names: true,
      records: count,
      pages: Math.ceil(count / 256),
    }),
  });
  const bw = new BoundaryWriter({
    add: async (b) => {
      blocks.push(b);
    },
  });
  await bw.add({
    type: "Feature",
    id: "relation/109166",
    properties: {
      id: "relation/109166",
      name: "Wien",
      tags: {
        type: "boundary",
        boundary: "administrative",
        admin_level: "4",
        name: "Wien",
        "name:en": "Vienna",
      },
    },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [16.2, 48.1],
          [16.5, 48.1],
          [16.5, 48.3],
          [16.2, 48.3],
          [16.2, 48.1],
        ],
      ],
    },
  });
  await bw.finish();

  const reader = await new AtlasReader(
    new FileSource(
      new Blob([
        await encodePackage(
          {
            ...m,
            featureZoom: 12,
            featureKinds: ["boundaries"],
            capabilities: [
              "location-search",
              "feature-extraction",
              "administrative-boundaries",
            ],
          },
          blocks,
        ),
      ]),
    ),
  ).open();
  try {
    const geocoder = new AtlasGeocoder(reader);
    const res = await geocoder.search("Wien");
    expect(res.broad).toBe(true);
    expect(res.matches[0]?.id).toBe("relation/109166");
    expect(res.matches[0]?.name).toBe("Wien");
    expect(res.matches[0]?.kind).toBe("place");
  } finally {
    reader.dispose();
  }
});

test("broad paged city search probes place anchor spatial cell and ranks populated place=city node above admin boundary (even without features purpose)", async () => {
  const {
    encodePostingPage,
    termKey,
    termBucket,
    ordinalKey,
    STREET_ZOOM,
    POSTINGS_PER_PAGE,
    MAX_CANDIDATES,
  } = await import("../packages/geocoding/src/paging");
  const { project } = await import("../packages/format/src/index");
  const { BoundaryWriter } = await import("../packages/boundaries/src/build");
  const count = MAX_CANDIDATES + 500;
  const blocks: { key: string; bytes: Uint8Array }[] = [];
  const groups = new Map<number, any[]>();
  let page = 0;
  for (const term of ["n:lin", "n:inz"]) {
    const begin = page;
    const maxIds: number[] = [];
    for (let i = 0; i < count; i += POSTINGS_PER_PAGE) {
      const ids = Array.from(
        { length: Math.min(POSTINGS_PER_PAGE, count - i) },
        (_, j) => i + j,
      );
      blocks.push({
        key: ordinalKey("postings", page++),
        bytes: encodePostingPage(ids),
      });
      maxIds.push(ids[ids.length - 1]!);
    }
    const bucket = termBucket(term);
    const values = groups.get(bucket) ?? [];
    values.push({ term, count, start: begin, pages: page - begin, maxIds });
    groups.set(bucket, values);
  }
  for (const [bucket, terms] of groups) {
    blocks.push({
      key: termKey(bucket),
      bytes: encode({ schema: "terms-v3", terms }),
    });
  }
  const linzCoords: [number, number] = [14.2862, 48.3059];
  const [px, py] = project(linzCoords[0], linzCoords[1]);
  const n = 2 ** STREET_ZOOM;
  const cx = Math.floor(px * n);
  const cy = Math.floor(py * n);
  blocks.push(
    {
      key: "search/locations",
      bytes: encode({
        schema: "locations-paged-v1",
        format: "v3",
        names: true,
        records: count,
        pages: Math.ceil(count / 256),
      }),
    },
    {
      key: "labels/places",
      bytes: encode({
        schema: "places-paged-v1",
        zoom: 8,
        overview: [{ name: "Linz", coordinates: linzCoords }],
      }),
    },
    {
      key: `search/locations-data/${STREET_ZOOM}/${cx}/${cy}`,
      bytes: encode({
        schema: "locations-v1",
        records: [
          {
            id: "node/25181326",
            name: "Linz",
            aliases: ["Linec"],
            kind: "place",
            category: "city",
            coordinates: linzCoords,
            tags: {
              place: "city",
              population: "207812",
              "population:date": "2021-01-01",
              wikidata: "Q41329",
              wikipedia: "de:Linz",
            },
          },
          {
            id: "node/999",
            name: "Linzer Bäckerei",
            aliases: [],
            kind: "poi",
            category: "bakery",
            coordinates: linzCoords,
          },
        ],
      }),
    },
  );
  const bw = new BoundaryWriter({
    add: async (b) => {
      blocks.push(b);
    },
  });
  await bw.add({
    type: "Feature",
    id: "relation/86708",
    properties: {
      id: "relation/86708",
      name: "Linz",
      tags: {
        type: "boundary",
        boundary: "administrative",
        admin_level: "6",
        name: "Linz",
        wikidata: "Q41329",
      },
    },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [14.24, 48.21],
          [14.41, 48.21],
          [14.41, 48.38],
          [14.24, 48.38],
          [14.24, 48.21],
        ],
      ],
    },
  });
  await bw.finish();

  const bytes = await encodePackage(
    {
      ...m,
      bounds: [14.0, 48.0, 15.0, 49.0],
      labelZoom: 12,
      featureZoom: 12,
      featureKinds: ["boundaries"],
      capabilities: [
        "location-search",
        "map-labels",
        "feature-extraction",
        "administrative-boundaries",
      ],
    },
    blocks,
  );
  // 1. With full purposes: populated place=city node ranks #1, admin boundary #2.
  const fullReader = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
  try {
    const res = await new AtlasGeocoder(fullReader).search("Linz", 5);
    expect(res.broad).toBe(true);
    expect(res.matches[0]?.id).toBe("node/25181326");
    expect(res.matches[0]?.category).toBe("city");
    expect(res.matches[0]?.tags?.population).toBe("207812");
    expect(res.matches[0]?.tags?.wikidata).toBe("Q41329");
    expect(res.matches[1]?.id).toBe("relation/86708");
  } finally {
    fullReader.dispose();
  }
  // 2. Even with features purpose disabled (like Explore search-only mode): still finds Linz city node!
  const searchOnlyReader = await new AtlasReader(
    new FileSource(new Blob([bytes])),
    undefined,
    { purposes: ["search", "labels"] },
  ).open();
  try {
    const res = await new AtlasGeocoder(searchOnlyReader).search("Linz", 5);
    expect(res.broad).toBe(true);
    expect(res.matches[0]?.id).toBe("node/25181326");
    expect(res.matches[0]?.tags?.population).toBe("207812");
  } finally {
    searchOnlyReader.dispose();
  }
});
