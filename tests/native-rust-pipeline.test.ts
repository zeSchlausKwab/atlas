import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import { tileRecords } from "../packages/format/src/tiles";
import { project, type Manifest } from "../packages/format/src/index";
import { encodeTile } from "../packages/cli/src/tile-codec";
import { fetchSource, fileHash } from "../packages/cli/src/source";
import { streamNativeDisplayTiles } from "../packages/cli/src/partitioned-tiles";
import { preparePackage } from "../packages/provisioning/src/prepare";
import {
  PREPARED_INPUT_IMPLEMENTATION,
  PREPARED_INPUT_SCHEMA_VERSION,
} from "../packages/provisioning/src/prepared-input";
import {
  PREPARED_SOURCE_IMPLEMENTATION,
  PREPARED_SOURCE_SCHEMA_VERSION,
  preparedSource,
} from "../packages/provisioning/src/prepared-source";
import {
  WORLD_OSMIUM_INPUT_VERSION,
  WORLD_SELECT_IMPLEMENTATION,
} from "../packages/provisioning/src/world-input";
import {
  ensureNativeBinary,
  findPrebuiltBinary,
} from "../packages/provisioning/src/native-binary";
import { PreparationStore } from "../packages/provisioning/src/preparation-store";
import type { PackageSelection } from "../packages/provisioning/src/selection";
import type geojsonvt from "geojson-vt";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("pre-built native release binaries resolve directly without invoking cargo", async () => {
  for (const bin of [
    "atlas-osm-import",
    "source-store",
    "transport-partitioned",
    "world-select",
    "display-tiles",
  ]) {
    const found = await findPrebuiltBinary(bin);
    expect(found).toBeDefined();
    const messages: string[] = [];
    const resolved = await ensureNativeBinary(bin, {
      progress: (m) => messages.push(m),
    });
    expect(resolved).toBe(found!);
    expect(messages).toEqual([]);
  }
});

test("semantic version cache keys are stable digests independent of binary file bytes", async () => {
  const hex64 = /^[a-f0-9]{64}$/;
  expect(PREPARED_INPUT_SCHEMA_VERSION.length).toBeGreaterThan(0);
  expect(PREPARED_SOURCE_SCHEMA_VERSION.length).toBeGreaterThan(0);
  expect(PREPARED_INPUT_IMPLEMENTATION).toMatch(hex64);
  expect(PREPARED_SOURCE_IMPLEMENTATION).toMatch(hex64);
  expect(WORLD_SELECT_IMPLEMENTATION).toMatch(hex64);
  expect(WORLD_OSMIUM_INPUT_VERSION).toMatch(hex64);

  // Verify preparedSource reuses cache even if the executable path changes (simulating binary rebuild/patch).
  const dir = await mkdtemp("/tmp/atlas-semver-cache-");
  try {
    const store = new PreparationStore(join(dir, "cache"));
    const sourceBin = (await findPrebuiltBinary("source-store"))!;
    const xml = join(dir, "mini.osm");
    const pbf = join(dir, "mini.osm.pbf");
    await Bun.write(
      xml,
      `<osm version="0.6">
        <node id="1" lat="48.0" lon="16.0"><tag k="natural" v="peak"/><tag k="ele" v="500"/><tag k="name" v="Peak"/></node>
      </osm>`,
    );
    expect(await Bun.spawn(["osmium", "cat", xml, "-o", pbf]).exited).toBe(0);
    const hash = await fileHash(pbf);

    const first = await preparedSource({
      store,
      input: pbf,
      inputHash: hash,
      sourceHash: hash,
      executable: sourceBin,
      objects: false,
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(first.reused).toBe(false);
    expect(first.receipt.recipe.implementation).toBe(
      PREPARED_SOURCE_IMPLEMENTATION,
    );
    // Verify feature_classes index was created and WAL was folded cleanly.
    const db = new Database(first.path, { readonly: true });
    const indexes = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='index'",
      )
      .all()
      .map((r) => r.name);
    expect(indexes).toContain("feature_classes");
    expect(indexes).toContain("feature_cells");
    db.close();
    expect(await Bun.file(first.path + "-wal").exists()).toBe(false);
    first.release();

    // Pass a different executable path: cache MUST still hit because implementation uses semantic version!
    const fakeDifferentBin = join(dir, "rebuilt-source-store");
    await Bun.write(fakeDifferentBin, "completely different binary bytes");
    const second = await preparedSource({
      store,
      input: pbf,
      inputHash: hash,
      sourceHash: hash,
      executable: fakeDifferentBin,
      objects: false,
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);
    second.release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("native Rust display-tiles streams valid TIL2 blocks, aggregates heights, and matches across worker counts", async () => {
  const dir = await mkdtemp("/tmp/atlas-native-tiler-");
  try {
    const dbPath = join(dir, "source.sqlite");
    const db = new Database(dbPath);
    db.run(
      "CREATE TABLE features(id TEXT PRIMARY KEY, class INTEGER, data BLOB, cell INTEGER); CREATE INDEX feature_cells ON features(cell);",
    );
    const insert = db.query("INSERT INTO features VALUES(?,?,?,?)");
    const pack = (obj: unknown) =>
      Bun.gzipSync(new TextEncoder().encode(JSON.stringify(obj)));
    db.transaction(() => {
      // Land polygon with a hole
      insert.run(
        "relation/1",
        0,
        pack({
          type: "Feature",
          properties: { id: "relation/1", class: 0, tags: { landuse: "forest" } },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.5, 47.1],
                [9.56, 47.1],
                [9.56, 47.16],
                [9.5, 47.16],
                [9.5, 47.1],
              ],
              [
                [9.52, 47.12],
                [9.54, 47.12],
                [9.54, 47.14],
                [9.52, 47.14],
                [9.52, 47.12],
              ],
            ],
          },
        }),
        100,
      );
      // Water polygon
      insert.run(
        "way/2",
        1,
        pack({
          type: "Feature",
          properties: { id: "way/2", class: 1, tags: { natural: "water" } },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.51, 47.11],
                [9.515, 47.11],
                [9.515, 47.115],
                [9.51, 47.115],
                [9.51, 47.11],
              ],
            ],
          },
        }),
        101,
      );
      // Buildings: 1 tagged height, 1 level-estimated, 1 missing height
      insert.run(
        "way/3",
        2,
        pack({
          type: "Feature",
          properties: {
            id: "way/3",
            class: 2,
            tags: { building: "yes", height: "24 m", min_height: "4 m" },
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.521, 47.121],
                [9.522, 47.121],
                [9.522, 47.122],
                [9.521, 47.122],
                [9.521, 47.121],
              ],
            ],
          },
        }),
        102,
      );
      insert.run(
        "way/4",
        2,
        pack({
          type: "Feature",
          properties: {
            id: "way/4",
            class: 2,
            tags: { building: "yes", "building:levels": "5" },
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.523, 47.121],
                [9.524, 47.121],
                [9.524, 47.122],
                [9.523, 47.122],
                [9.523, 47.121],
              ],
            ],
          },
        }),
        102,
      );
      insert.run(
        "way/5",
        2,
        pack({
          type: "Feature",
          properties: { id: "way/5", class: 2, tags: { building: "yes" } },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [9.525, 47.121],
                [9.526, 47.121],
                [9.526, 47.122],
                [9.525, 47.122],
                [9.525, 47.121],
              ],
            ],
          },
        }),
        102,
      );
      // Major road + railway + peak
      insert.run(
        "way/6",
        4,
        pack({
          type: "Feature",
          properties: { id: "way/6", class: 4, tags: { highway: "motorway" } },
          geometry: {
            type: "LineString",
            coordinates: [
              [9.49, 47.12],
              [9.57, 47.12],
            ],
          },
        }),
        103,
      );
      insert.run(
        "way/7",
        6,
        pack({
          type: "Feature",
          properties: { id: "way/7", class: 6, tags: { railway: "rail" } },
          geometry: {
            type: "LineString",
            coordinates: [
              [9.5, 47.1],
              [9.55, 47.15],
            ],
          },
        }),
        104,
      );
      insert.run(
        "node/8",
        7,
        pack({
          type: "Feature",
          properties: { id: "node/8", class: 7, name: "Summit", elevation: 2100 },
          geometry: { type: "Point", coordinates: [9.53, 47.13] },
        }),
        105,
      );
    })();
    db.close();

    const selection: PackageSelection = {
      snapshot: "0".repeat(64),
      name: "Native tiler fixture",
      polygon: [
        [9.49, 47.09],
        [9.57, 47.09],
        [9.57, 47.17],
        [9.49, 47.17],
      ],
      minZoom: 10,
      maxZoom: 14,
      layers: ["land", "water", "buildings", "roads", "railways", "peaks"],
      profiles: [],
      placeNames: false,
      streetNames: false,
      pois: false,
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: [],
      paddingCells: 0,
      maxBytes: 64 * 1024 ** 2,
    };

    const runWith = async (workers: number) => {
      const blocks = new Map<string, Uint8Array>();
      const meta = await streamNativeDisplayTiles({
        sourcePath: dbPath,
        selection,
        workDir: dir,
        workers,
        signal: new AbortController().signal,
        progress: () => {},
        writer: {
          add: async (b) => {
            blocks.set(b.key, new Uint8Array(b.bytes));
          },
        },
      });
      return { blocks, meta };
    };

    const single = await runWith(1);
    const parallel = await runWith(4);

    // Exact deterministic parity across thread counts!
    expect(parallel.meta).toEqual(single.meta);
    expect([...parallel.blocks.keys()]).toEqual([...single.blocks.keys()]);
    for (const [k, v] of single.blocks) {
      expect(parallel.blocks.get(k)).toEqual(v);
    }

    // Building height aggregation check
    expect(single.meta.buildingHeights).toEqual({
      tagged: 1,
      estimated: 1,
      missing: 1,
      maxMeters: 24,
    });

    // Every emitted tile must decode cleanly via tileRecords (TIL2 validation)
    const layersSeen = new Set<string>();
    for (const [key, bytes] of single.blocks) {
      const layer = key.split("/")[1]!;
      layersSeen.add(layer);
      const recs = [...tileRecords(bytes)];
      expect(recs.length).toBeGreaterThan(0);
      if (layer === "buildings") {
        expect(Number(key.split("/")[2])).toBeGreaterThanOrEqual(13);
        expect(recs.some((r) => r.height?.height === 24 && r.height?.minHeight === 4)).toBe(true);
        expect(recs.some((r) => r.height?.height === 15 && r.height?.source === 2)).toBe(true);
      }
      if (layer === "peaks") {
        expect(Number(key.split("/")[2])).toBeGreaterThanOrEqual(12);
        expect(recs[0]!.kind).toBe(1);
      }
    }
    expect(layersSeen).toEqual(
      new Set(["land", "water", "buildings", "roads", "railways", "peaks"]),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("cli fetch streams to disk via fetchSource and verifies sha256 without arrayBuffer OOM", async () => {
  const dir = await mkdtemp("/tmp/atlas-fetch-stream-");
  const payload = new Uint8Array(256 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 255;
  const expectedHash = new Bun.CryptoHasher("sha256")
    .update(payload)
    .digest("hex");

  const server = Bun.serve({
    port: 0,
    fetch() {
      // Stream in multiple chunks
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let off = 0; off < payload.length; off += 16384) {
              controller.enqueue(payload.subarray(off, off + 16384));
            }
            controller.close();
          },
        }),
        { headers: { "content-length": String(payload.length) } },
      );
    },
  });

  try {
    const out = join(dir, "extract.osm.pbf");
    const url = `http://127.0.0.1:${server.port}/extract.osm.pbf`;

    // Bad checksum must fail and clean up .part
    await expect(
      fetchSource(url, out, Number.MAX_SAFE_INTEGER, "0".repeat(64)),
    ).rejects.toThrow("checksum mismatch");
    expect(await Bun.file(out).exists()).toBe(false);
    expect(await Bun.file(out + ".part").exists()).toBe(false);

    // Valid CLI fetch invocation streams to disk
    const proc = Bun.spawn(
      [
        process.execPath,
        join(ROOT, "packages/cli/src/index.ts"),
        "fetch",
        "--url",
        url,
        "--out",
        out,
        "--sha256",
        expectedHash,
        "--format",
        "json",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    const result = JSON.parse(stdout.slice(stdout.indexOf("{")));
    expect(result.sha256).toBe(expectedHash);
    expect(result.bytes).toBe(payload.length);
    expect((await stat(out)).size).toBe(payload.length);

    // Second fetch reuses cached file via streaming fileHash
    const cached = await fetchSource(
      url,
      out,
      Number.MAX_SAFE_INTEGER,
      expectedHash,
    );
    expect(cached.cached).toBe(true);
    expect(cached.sha256).toBe(expectedHash);
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

test("cli generate --partitioned works on a local PBF without requiring --selection", async () => {
  if (!Bun.which("osmium")) return;
  const dir = await mkdtemp("/tmp/atlas-cli-part-noselect-");
  try {
    const xml = join(dir, "local.osm");
    const pbf = join(dir, "local.osm.pbf");
    const out = join(dir, "local.atlas");
    await Bun.write(
      xml,
      `<osm version="0.6">
        <node id="1" lat="47.1400" lon="9.5200"><tag k="place" v="town"/><tag k="name" v="Vaduz"/></node>
        <node id="2" lat="47.1410" lon="9.5200"/>
        <node id="3" lat="47.1410" lon="9.5210"/>
        <node id="4" lat="47.1400" lon="9.5210"/>
        <node id="5" lat="47.1420" lon="9.5220"><tag k="natural" v="peak"/><tag k="ele" v="1200"/><tag k="name" v="MiniPeak"/></node>
        <way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/><tag k="building" v="yes"/><tag k="height" v="12 m"/></way>
        <way id="11"><nd ref="1"/><nd ref="5"/><tag k="highway" v="residential"/><tag k="name" v="Main St"/></way>
      </osm>`,
    );
    expect(await Bun.spawn(["osmium", "cat", xml, "-o", pbf]).exited).toBe(0);

    const proc = Bun.spawn(
      [
        process.execPath,
        join(ROOT, "packages/cli/src/index.ts"),
        "generate",
        "--input",
        pbf,
        "--output",
        out,
        "--partitioned",
        "--min-zoom",
        "12",
        "--max-zoom",
        "14",
        "--bounds",
        "9.51,47.13,9.53,47.15",
        "--workers",
        "2",
      ],
      { stdout: "pipe", stderr: "pipe", env: process.env },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(`CLI failed (${code}):\n${stdout}\n${stderr}`);
    }
    // Verify cargo was NOT invoked (pre-built binaries used!)
    expect(stdout + stderr).not.toContain("building atlas-osm-import");

    const reader = await new AtlasReader(new FileSource(Bun.file(out))).open();
    try {
      const m = reader.index.manifest;
      expect(m.capabilities).toContain("vector-rendering");
      expect(m.capabilities).toContain("building-heights");
      expect(m.capabilities).toContain("transport-routing");
      expect(m.buildingHeights).toEqual({
        tagged: 1,
        estimated: 0,
        missing: 0,
        maxMeters: 12,
      });
      const blocks = await reader.allBlocks();
      expect(blocks.some((b) => b.key.startsWith("tile/buildings/13/"))).toBe(true);
      expect(blocks.some((b) => b.key.startsWith("tile/roads/12/"))).toBe(true);
      expect(blocks.some((b) => b.key.startsWith("routing/walking/cells/14/"))).toBe(true);
      expect(blocks.some((b) => b.key.startsWith("routing/cycling/cells/14/"))).toBe(true);
      expect(blocks.some((b) => b.key.startsWith("routing/driving/cells/14/"))).toBe(true);
    } finally {
      reader.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 45000);

test("preparePackage copies unmodified compressed display tiles and routing cells raw without re-gzipping", async () => {
  const dir = await mkdtemp("/tmp/atlas-prepare-rawcopy-");
  try {
    const [px, py] = project(16.0, 48.0);
    const tx = Math.floor(px * (1 << 13));
    const ty = Math.floor(py * (1 << 13));
    const rx = Math.floor(px * (1 << 14));
    const ry = Math.floor(py * (1 << 14));

    const ring = [
      [1000, 1000],
      [5000, 1000],
      [5000, 5000],
      [1000, 5000],
      [1000, 1000],
    ];
    const landTile = encodeTile([
      {
        type: 3,
        geometry: [ring] as unknown as geojsonvt.Feature["geometry"],
        tags: { class: 0 },
      },
    ]);
    const buildingTile = encodeTile([
      {
        type: 3,
        geometry: [ring] as unknown as geojsonvt.Feature["geometry"],
        tags: { class: 2, tags: { height: "16 m" } },
      },
    ]);
    // Minimal RCL2 header: "RCL2" + padding up to 32 bytes with nodes=7, segments=9, turns=2
    const fakeRcl = new Uint8Array(64);
    fakeRcl.set(new TextEncoder().encode("RCL2"));
    const rv = new DataView(fakeRcl.buffer);
    rv.setUint32(20, 7, true);
    rv.setUint32(24, 9, true);
    rv.setUint32(28, 2, true);

    const inputs: InputBlock[] = [
      { key: `tile/land/13/${tx}/${ty}`, z: 13, x: tx, y: ty, features: 1, bytes: landTile },
      { key: `tile/buildings/13/${tx}/${ty}`, z: 13, x: tx, y: ty, features: 1, bytes: buildingTile },
      { key: `routing/walking/cells/14/${rx}/${ry}`, features: 9, bytes: fakeRcl },
    ];
    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "Raw copy fixture",
      source: { url: "fixture", sha256: "a".repeat(64), attribution: "test" },
      bounds: [15.9, 47.9, 16.1, 48.1],
      minZoom: 13,
      maxZoom: 13,
      features: 2,
      tileLayers: ["land", "buildings"],
      buildingHeights: { tagged: 1, estimated: 0, missing: 0, maxMeters: 16 },
      peaks: 0,
      places: [],
      transport: {
        version: 1,
        profiles: {
          walking: {
            prefix: "routing/walking/cells",
            zoom: 14,
            count: 1,
            codec: "rcl2",
            nodes: 7,
            segments: 9,
            turns: 2,
            skippedWays: 0,
            unsupportedRestrictions: 0,
            excludedRestrictionWays: 0,
          },
        },
      },
      capabilities: ["vector-rendering", "building-heights", "transport-routing"],
      limitations: [],
    };
    const srcBytes = await encodePackage(manifest, inputs, { paged: true });
    const srcReader = await new AtlasReader(
      new FileSource(new Blob([srcBytes as Uint8Array<ArrayBuffer>])),
    ).open();

    // Spy on reader.block(): unmodified tiles and routing cells must NEVER trigger reader.block()!
    const blockCalls: string[] = [];
    const origBlock = srcReader.block.bind(srcReader);
    srcReader.block = async (key: string) => {
      blockCalls.push(key);
      return origBlock(key);
    };

    const outPath = join(dir, "excerpt.atlas");
    const selection: PackageSelection = {
      snapshot: srcReader.index.manifest.snapshot,
      name: "Raw copy excerpt",
      polygon: [
        [15.95, 47.95],
        [16.05, 47.95],
        [16.05, 48.05],
        [15.95, 48.05],
      ],
      minZoom: 13,
      maxZoom: 13,
      layers: ["land", "buildings"],
      profiles: ["walking"],
      placeNames: false,
      streetNames: false,
      pois: false,
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: [],
      paddingCells: 0,
      maxBytes: 16 * 1024 ** 2,
    };

    await preparePackage(
      srcReader,
      selection,
      outPath,
      new AbortController().signal,
      () => {},
    );
    expect(blockCalls).toEqual([]);

    const dstReader = await new AtlasReader(
      new FileSource(Bun.file(outPath)),
    ).open();
    try {
      const srcBlocks = new Map(
        (await srcReader.allBlocks()).map((b) => [b.key, b]),
      );
      const dstBlocks = new Map(
        (await dstReader.allBlocks()).map((b) => [b.key, b]),
      );
      expect(dstBlocks.size).toBe(3);
      for (const [key, srcBlock] of srcBlocks) {
        const dstBlock = dstBlocks.get(key)!;
        // Identical compressed representation: hash, length, codec, rawLength preserved bit-for-bit!
        expect(dstBlock.hash).toBe(srcBlock.hash);
        expect(dstBlock.length).toBe(srcBlock.length);
        expect(dstBlock.codec).toBe(srcBlock.codec);
        expect(dstBlock.rawLength).toBe(srcBlock.rawLength);
      }
      expect(dstReader.index.manifest.buildingHeights).toEqual({
        tagged: 1,
        estimated: 0,
        missing: 0,
        maxMeters: 16,
      });
      expect(dstReader.index.manifest.transport?.profiles.walking).toMatchObject({
        count: 1,
        nodes: 7,
        segments: 9,
        turns: 2,
      });
    } finally {
      srcReader.dispose();
      dstReader.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
