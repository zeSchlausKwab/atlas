import { describe, test, expect } from "bun:test";
import {
  AtlasGeocoder,
  normalize,
  parseCoordinates,
  type Location,
} from "../packages/geocoding/src/index";
import { buildGeocoding } from "../packages/geocoding/src/compile";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage } from "../packages/format/src/writer";
import {
  HEADER_SIZE,
  type Block,
  type Manifest,
} from "../packages/format/src/index";
import type { BlockStore, SavedIndex } from "../packages/format/src/store";
import { boundaryKey } from "../packages/boundaries/src/index";
import type { FeatureCollection, Feature } from "geojson";

const nodes: Location[] = [
  {
    id: "node/1",
    name: "Vaduz",
    aliases: ["Vadoz"],
    kind: "place",
    category: "town",
    tags: { population: "5700" },
    coordinates: [9.515, 47.139],
  },
  {
    id: "node/2",
    name: "Museum Vaduz",
    aliases: [],
    kind: "poi",
    category: "museum",
    coordinates: [9.519, 47.139],
  },
];
const way = (
  id: number,
  name: string | undefined,
  highway: string,
  y: number,
): Feature => ({
  type: "Feature",
  properties: { id: `way/${id}`, tags: { name, highway } },
  geometry: {
    type: "LineString",
    coordinates: [
      [9.51, y],
      [9.52, y],
    ],
  },
});
const source: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    way(10, "Äußere Straße", "residential", 47.14),
    way(11, undefined, "service", 47.141),
    way(12, "Short path", "footway", 47.14099),
    way(13, "Äußere Straße", "residential", 47.142),
  ],
};
const metadata: Omit<Manifest, "snapshot"> = {
  format: "atlas",
  version: 1,
  name: "Search fixture",
  source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
  bounds: [9.5, 47.13, 9.53, 47.15],
  minZoom: 9,
  maxZoom: 9,
  features: 4,
  peaks: 0,
  places: [],
  capabilities: ["location-search", "reverse-street"],
  limitations: [],
};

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

async function fixture(corrupt = false, store?: BlockStore) {
  const compiled = buildGeocoding(nodes, source);
  const pkg = await encodePackage(metadata, [
    {
      key: "search/locations",
      features: compiled.locations.records.length,
      bytes: new TextEncoder().encode(JSON.stringify(compiled.locations)),
    },
    {
      key: "search/streets",
      features: compiled.streets.streets.length,
      bytes: new TextEncoder().encode(JSON.stringify(compiled.streets)),
    },
  ]);
  if (corrupt) {
    const probe = await new AtlasReader(new FileSource(new Blob([pkg]))).open();
    const streetBlock = probe.blockDescriptor("search/streets")!;
    pkg[HEADER_SIZE + streetBlock.offset + 5] ^= 1;
    probe.dispose();
  }
  const reader = await new AtlasReader(
    new FileSource(new Blob([pkg])),
    undefined,
    store ? { store, sourceId: "test-geocoding" } : {},
  ).open();
  return { reader, geocoder: new AtlasGeocoder(reader), pkg };
}

describe("Local geocoding", () => {
  test("compiler groups named street fragments by nearby settlement and excludes paths", () => {
    const first = buildGeocoding(nodes, source),
      second = buildGeocoding(nodes, source);
    expect(first).toEqual(second);
    expect(
      first.locations.records.filter((r) => r.kind === "street"),
    ).toHaveLength(1);
    expect(first.streets.streets).toHaveLength(3);
    expect(first.streets.streets.some((s) => s.name === null)).toBe(true);
    expect(nodes[1]!.context).toBeUndefined();
  });
  test("search ranks exact names, aliases, accents and context without loading street geometry", async () => {
    const { reader, geocoder } = await fixture();
    const result = await geocoder.search("vaduz");
    expect(result.matches[0]?.name).toBe("Vaduz");
    expect(result.snapshot).toBe(reader.index.manifest.snapshot);
    expect((await geocoder.search("vadoz")).matches[0]?.name).toBe("Vaduz");
    expect(
      (await geocoder.search("aussere strasse vaduz")).matches[0]?.name,
    ).toBe("Äußere Straße");
    expect((await geocoder.search("absent name")).total).toBe(0);
    expect(reader.requests).toBe(3);
    expect(reader.cache.has("search/streets")).toBe(false);
  });
  test("reverse projects along a segment and returns structured nearby POI, address, building and admin boundaries", async () => {
    const { geocoder } = await fixture();
    const result = await geocoder.reverse([9.515, 47.14005]);
    expect(result.match?.name).toBe("Äußere Straße");
    expect(result.match?.nearest[0]).toBeCloseTo(9.515, 6);
    expect(result.match?.nearest[1]).toBeCloseTo(47.14, 6);
    expect(result.match?.distanceMeters).toBeGreaterThan(5);
    expect(result.match?.distanceMeters).toBeLessThan(6);
    expect(result.poi?.name).toBe("Museum Vaduz");
    expect(result.poi?.distanceMeters).toBeLessThan(400);

    // Rich reverse with explicit address, building, POI, and containing administrative boundary
    const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const boundaryGeomKey = boundaryKey("geometry", 0);
    const boundaryRecKey = boundaryKey("records", 0);
    const poly = [
      [
        [9.5, 47.13],
        [9.53, 47.13],
        [9.53, 47.15],
        [9.5, 47.15],
        [9.5, 47.13],
      ],
    ];
    const richLocations: Location[] = [
      {
        id: "node/100",
        name: "Städtle 12",
        aliases: [],
        kind: "address",
        category: "address",
        address: {
          houseNumber: "12",
          street: "Städtle",
          city: "Vaduz",
          source: "osm-explicit",
        },
        coordinates: [9.5151, 47.1401],
      },
      {
        id: "way/200",
        name: "Rathaus Vaduz",
        aliases: [],
        kind: "poi",
        category: "building",
        tags: { building: "civic", amenity: "townhall" },
        coordinates: [9.5152, 47.1401],
      },
    ];
    const richPkg = await encodePackage(
      {
        ...metadata,
        capabilities: [
          "location-search",
          "reverse-street",
          "administrative-boundaries",
        ],
      },
      [
        {
          key: "search/locations",
          bytes: encode({ schema: "locations-v1", records: richLocations }),
        },
        {
          key: "search/streets",
          bytes: encode(buildGeocoding(nodes, source).streets),
        },
        {
          key: "boundaries/index",
          bytes: encode({
            schema: "boundaries-v1",
            count: 1,
            pages: [
              {
                key: boundaryRecKey,
                bbox: [9.5, 47.13, 9.53, 47.15],
                count: 1,
              },
            ],
          }),
        },
        {
          key: boundaryRecKey,
          bytes: encode({
            schema: "boundary-records-v1",
            records: [
              {
                id: "relation/1155956",
                name: "Vaduz",
                tags: {
                  boundary: "administrative",
                  admin_level: "8",
                  name: "Vaduz",
                },
                bbox: [9.5, 47.13, 9.53, 47.15],
                coordinates: [9.515, 47.14],
                relatedIds: [],
                geometry: boundaryGeomKey,
              },
            ],
          }),
        },
        {
          key: boundaryGeomKey,
          bytes: encode({
            schema: "features-v1",
            features: [
              {
                type: "Feature",
                id: "relation/1155956",
                bbox: [9.5, 47.13, 9.53, 47.15],
                properties: {
                  id: "relation/1155956",
                  name: "Vaduz",
                  kind: "boundaries",
                  tags: {
                    boundary: "administrative",
                    admin_level: "8",
                    name: "Vaduz",
                  },
                },
                geometry: { type: "Polygon", coordinates: poly },
              },
            ],
          }),
        },
      ],
    );
    const richReader = await new AtlasReader(
      new FileSource(new Blob([richPkg])),
    ).open();
    const rich = await new AtlasGeocoder(richReader).reverse([9.515, 47.14005]);
    expect(rich.match?.name).toBe("Äußere Straße");
    expect(rich.address?.address?.houseNumber).toBe("12");
    expect(rich.building?.name).toBe("Rathaus Vaduz");
    expect(rich.poi?.name).toBe("Rathaus Vaduz");
    expect(rich.adminBoundaries).toHaveLength(1);
    expect(rich.adminBoundaries?.[0]?.name).toBe("Vaduz");
    expect(rich.adminBoundaries?.[0]?.adminLevel).toBe("8");
    richReader.dispose();
  });
  test("nearest unnamed street is not silently replaced by a farther named street", async () => {
    const { geocoder } = await fixture();
    const result = await geocoder.reverse([9.515, 47.14096]);
    expect(result.match?.id).toBe("way/11");
    expect(result.match?.name).toBeNull();
    expect((await geocoder.reverse([8, 48])).match).toBeNull();
  });
  test("search and reverse have independent offline availability and recover from persistent BlockStore", async () => {
    const store = new MemoryBlockStore();
    const { reader, geocoder, pkg } = await fixture(false, store);
    reader.offline = true;
    await expect(geocoder.search("Vaduz")).rejects.toThrow("not cached");
    expect(reader.requests).toBe(2);
    reader.offline = false;
    await geocoder.search("Vaduz");
    reader.offline = true;
    reader.cache.clear();
    expect((await geocoder.search("Vaduz")).cached).toBe(true);
    await expect(geocoder.reverse([9.515, 47.14])).rejects.toThrow(
      "not cached",
    );
    reader.offline = false;
    await geocoder.reverse([9.515, 47.14]);
    reader.offline = true;
    reader.cache.clear();
    expect((await geocoder.reverse([9.515, 47.14])).cached).toBe(true);
    expect(reader.requests).toBe(4);

    // Brand-new reader with empty in-memory cache succeeds offline via persistent BlockStore!
    const coldOffline = await new AtlasReader(
      new FileSource(new Blob([pkg])),
      undefined,
      { store, sourceId: "test-geocoding" },
    ).open();
    coldOffline.offline = true;
    expect(coldOffline.cache.size).toBe(0);
    const coldGeocoder = new AtlasGeocoder(coldOffline);
    expect((await coldGeocoder.search("Vaduz")).matches[0]?.name).toBe("Vaduz");
    expect((await coldGeocoder.reverse([9.515, 47.14005])).match?.name).toBe(
      "Äußere Straße",
    );
    coldOffline.dispose();
    reader.dispose();
  });
  test("concurrent searches deduplicate reads and corrupted geometry fails integrity", async () => {
    const { reader, geocoder } = await fixture();
    await Promise.all([geocoder.search("vaduz"), geocoder.search("strasse")]);
    expect(reader.requests).toBe(3);
    const bad = await fixture(true);
    await expect(bad.geocoder.reverse([9.515, 47.14])).rejects.toThrow(
      "Integrity",
    );
  });
  test("fuzzy typo tolerance, prominence/viewport/proximity ranking, autocomplete, cursor pagination, AbortSignal and house-number ranges", async () => {
    const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const records: Location[] = [
      {
        id: "node/1",
        name: "Springfield",
        aliases: [],
        kind: "place",
        category: "village",
        tags: { population: "400" },
        coordinates: [10.0, 47.0],
      },
      {
        id: "node/2",
        name: "Springfield",
        aliases: [],
        kind: "place",
        category: "city",
        tags: { population: "500000" },
        coordinates: [14.0, 48.0],
      },
      {
        id: "node/3",
        name: "Springfield Park",
        aliases: [],
        kind: "poi",
        category: "park",
        coordinates: [10.01, 47.01],
      },
      {
        id: "node/4",
        name: "Hauptstrasse 12-14",
        aliases: [],
        kind: "address",
        category: "address",
        address: {
          houseNumber: "12-14",
          street: "Hauptstrasse",
          source: "osm-explicit",
        },
        coordinates: [10.02, 47.02],
      },
      {
        id: "node/5",
        name: "Hauptstrasse 12/3",
        aliases: [],
        kind: "address",
        category: "address",
        address: {
          houseNumber: "12/3",
          street: "Hauptstrasse",
          source: "osm-explicit",
        },
        coordinates: [10.03, 47.02],
      },
      {
        id: "node/6",
        name: "Hauptstrasse 123",
        aliases: [],
        kind: "address",
        category: "address",
        address: {
          houseNumber: "123",
          street: "Hauptstrasse",
          source: "osm-explicit",
        },
        coordinates: [10.04, 47.02],
      },
    ];
    const pkg = await encodePackage(
      { ...metadata, capabilities: ["location-search"] },
      [
        {
          key: "search/locations",
          bytes: encode({ schema: "locations-v1", records }),
        },
      ],
    );
    const reader = await new AtlasReader(new FileSource(new Blob([pkg]))).open();
    const geocoder = new AtlasGeocoder(reader);

    // Prominence / population ranking: large city beats small village with identical name
    const byPop = await geocoder.search("Springfield");
    expect(byPop.matches[0]?.id).toBe("node/2");
    expect(byPop.matches[1]?.id).toBe("node/1");

    // Viewport + proximity bias promotes in-view village above distant city
    const inView = await geocoder.search("Springfield", 8, {
      viewport: [9.9, 46.9, 10.1, 47.1],
      proximity: [10.0, 47.0],
    });
    expect(inView.matches[0]?.id).toBe("node/1");

    // Fuzzy typo tolerance (transposition & missing char)
    const typo = await geocoder.search("Sprnigfield");
    expect(typo.fuzzy).toBe(true);
    expect(typo.matches[0]?.name).toBe("Springfield");
    expect((await geocoder.search("Sprnigfield", 8, { fuzzy: false })).total).toBe(
      0,
    );

    // Prefix autocomplete + cursor pagination
    const page1 = await geocoder.autocomplete("Spr", 2);
    expect(page1.matches).toHaveLength(2);
    expect(page1.total).toBe(3);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await geocoder.autocomplete("Spr", 2, {
      cursor: page1.nextCursor!,
    });
    expect(page2.matches).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    await expect(
      geocoder.search("Spr", 2, { cursor: "bad" }),
    ).rejects.toThrow("cursor");

    // House-number range (12-14) and sub-unit (12/3) parsing without matching 123
    const range13 = await geocoder.search("Hauptstrasse 13");
    expect(range13.matches.map((r) => r.id)).toEqual(["node/4"]);
    const range15 = await geocoder.search("Hauptstrasse 15", 8, { fuzzy: false });
    expect(range15.matches).toHaveLength(0);
    const unit12_3 = await geocoder.search("Hauptstrasse 12/3");
    expect(unit12_3.matches.map((r) => r.id)).toEqual(["node/5"]);
    const num12 = await geocoder.search("Hauptstrasse 12");
    expect(num12.matches.map((r) => r.id).sort()).toEqual(["node/4", "node/5"]);
    expect(num12.matches.some((r) => r.id === "node/6")).toBe(false);

    // AbortSignal cancellation
    const abort = new AbortController();
    abort.abort();
    await expect(
      geocoder.search("Springfield", 8, { signal: abort.signal }),
    ).rejects.toThrow();
    reader.dispose();
  });
  test("coordinate order and invalid inputs are explicit", async () => {
    expect(parseCoordinates("47.13929, 9.52280")).toEqual([9.5228, 47.13929]);
    expect(normalize("Äußere Straße")).toBe("aussere strasse");
    for (const bad of ["", "NaN, 9", "47,", "86, 9", "47, 181", "47 9"])
      expect(() => parseCoordinates(bad)).toThrow();
    const { geocoder, reader } = await fixture();
    await expect(geocoder.reverse([NaN, 47])).rejects.toThrow("Invalid");
    await expect(geocoder.search(" ")).rejects.toThrow("2 and 120");
    expect(reader.requests).toBe(2);
  });
});
