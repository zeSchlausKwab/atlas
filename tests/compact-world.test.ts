import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileHash } from "../packages/cli/src/source";
import { prepareCompactWorldInput } from "../packages/provisioning/src/world-input";
import {
  PreparationStore,
  type PreparationRecipe,
} from "../packages/provisioning/src/preparation-store";
import { preparedSource } from "../packages/provisioning/src/prepared-source";
import {
  worldProfile,
  type WorldProfile,
} from "../packages/provisioning/src/world-profile";
import { estimatePreparation } from "../packages/provisioning/src/estimate";
import { preparationPreset } from "../packages/provisioning/src/presets";
import { compilePartitioned } from "../packages/cli/src/partitioned";
import { inflateDisplaySource } from "../packages/cli/src/display-source";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { findBoundary } from "../packages/boundaries/src/index";
import type { VerifiedBuildSource } from "../packages/provisioning/src/cached-build";
import type { PackageSelection } from "../packages/provisioning/src/selection";
const s: PackageSelection = {
  snapshot: "fixture",
  name: "Compact world",
  polygon: [
    [-180, -85],
    [180, -85],
    [180, 85],
    [-180, 85],
  ],
  minZoom: 0,
  maxZoom: 6,
  layers: ["water"],
  featureKinds: ["boundaries"],
  boundaryMaxAdminLevel: 2,
  profiles: [],
  placeNames: true,
  streetNames: false,
  pois: false,
  search: false,
  reverse: false,
  peaks: false,
  paddingCells: 0,
  maxBytes: 100 * 1024 ** 2,
  compactWorld: true,
};
const profile = worldProfile(s)!;
test("explicit compact input pins verify content and exact provenance without invoking a newer selector", async () => {
  const root = await mkdtemp("/tmp/atlas-compact-pin-test-");
  try {
    const store = new PreparationStore(root);
    const source = { sha256: "a".repeat(64) } as VerifiedBuildSource;
    const signal = new AbortController().signal;
    const recipe: PreparationRecipe = {
      stage: "osm-world-input",
      version: 2,
      source: source.sha256,
      implementation: "b".repeat(64),
      inputs: { pbf: source.sha256, osmium: "c".repeat(64) },
      parameters: { ...profile },
      retention: { profile: "compact-world-v1" },
    };
    let builds = 0;
    const saved = await store.acquire(recipe, async (path) => {
      builds++;
      await Bun.write(path, "verified fixture bytes");
    });
    saved.release();
    const pin = (id: string, p = profile, src = source) =>
      prepareCompactWorldInput(src, store, p, signal, () => {}, id);
    const reused = await pin(saved.receipt.id);
    expect(reused.reused).toBe(true);
    expect(reused.receipt).toEqual(saved.receipt);
    expect(builds).toBe(1);
    reused.release();
    await expect(
      pin(saved.receipt.id, { ...profile, maxAdminLevel: 10 }),
    ).rejects.toThrow("does not match");
    await expect(
      pin(saved.receipt.id, profile, { ...source, sha256: "d".repeat(64) }),
    ).rejects.toThrow("does not match");
    await expect(pin("e".repeat(64))).rejects.toThrow("unavailable");
    await expect(pin("../receipt")).rejects.toThrow("Invalid");
    for (const change of [
      { stage: "osm-source" },
      { version: 1 },
      { inputs: { pbf: "d".repeat(64) } },
      { parameters: { ...profile, extra: true } },
      { retention: { profile: "full" } },
    ]) {
      const other = await store.acquire(
        { ...recipe, ...change },
        async (path) => {
          await Bun.write(path, "other bytes");
        },
      );
      other.release();
      await expect(pin(other.receipt.id)).rejects.toThrow("does not match");
    }
    await Bun.write(saved.path, "corrupt fixture bytes!");
    await expect(pin(saved.receipt.id)).rejects.toThrow("changed on disk");
    await store.remove(saved.receipt.id);
    await expect(pin(saved.receipt.id)).rejects.toThrow("unavailable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
const executable = resolve("target/release/source-store");
const native = !!Bun.which("osmium") && (await Bun.file(executable).exists());
async function run(args: string[]) {
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code) throw new Error(err);
  return out;
}
test("compact world presets are explicit; depth and reduced geometry affect planning without removing the source scan", () => {
  expect(preparationPreset("world-overview")!.compactWorld).toBe(true);
  expect(preparationPreset("world-admin")!.compactWorld).toBe(true);
  expect(worldProfile({ ...s, compactWorld: undefined })).toBeUndefined();
  for (const change of [
    { maxZoom: 7 },
    { profiles: ["walking"] },
    { featureKinds: ["objects"] },
    { search: true },
  ])
    expect(() => worldProfile({ ...s, ...change } as PackageSelection)).toThrow(
      "Compact world",
    );
  const source = { kind: "planet" as const, bytes: 90 * 1024 ** 3 };
  const overview = estimatePreparation(s, source),
    info = estimatePreparation({ ...s, boundaryMaxAdminLevel: 10 }, source),
    legacy = estimatePreparation({ ...s, compactWorld: false }, source);
  expect(overview.temporary.high).toBeLessThan(legacy.temporary.high / 2);
  expect(overview.output.high).toBeLessThan(legacy.output.high);
  expect(info.temporary.high).toBeGreaterThan(overview.temporary.high);
  expect(overview.sourceReadBytes).toBe(source.bytes);
  expect(overview.notes.join(" ")).toContain("uncalibrated");
});
test.skipIf(!native)(
  "early selection preserves nested geometry, excludes subareas and minor classes, generalizes before storage, and verifies reuse",
  async () => {
    const root = await mkdtemp("/tmp/atlas-compact-world-test-");
    try {
      const xml = join(root, "source.osm"),
        pbf = join(root, "source.osm.pbf");
      const nodes = Array.from({ length: 720 }, (_, i) => {
        const a = (i * Math.PI * 2) / 720;
        return `<node id="${i + 1}" lon="${16 + Math.cos(a) * 0.1}" lat="${48 + Math.sin(a) * 0.1}"/>`;
      }).join("");
      await Bun.write(
        xml,
        `<osm version="0.6">${nodes}
  <node id="1001" lon="16" lat="48"><tag k="place" v="city"/><tag k="name" v="City &amp; town"/></node>
  <node id="1002" lon="16.01" lat="48.01"><tag k="place" v="hamlet"/><tag k="name" v="Hamlet"/></node>
  <node id="1003" lon="16" lat="48.00001"/><node id="1004" lon="16.00001" lat="48.00001"/><node id="1005" lon="16.00001" lat="48"/>
  <way id="10">${Array.from({ length: 720 }, (_, i) => `<nd ref="${i + 1}"/>`).join("")}<nd ref="1"/></way>
  <way id="11"><nd ref="1001"/><nd ref="1003"/><nd ref="1004"/><nd ref="1005"/><nd ref="1001"/></way>
  <way id="12"><nd ref="1001"/><nd ref="1003"/><nd ref="1004"/><nd ref="1005"/><nd ref="1001"/><tag k="natural" v="water"/><tag k="water" v="pond"/></way>
  <way id="13"><nd ref="1001"/><nd ref="1003"/><nd ref="1004"/><nd ref="1005"/><nd ref="1001"/><tag k="natural" v="water"/><tag k="water" v="lake"/></way>
  <way id="14"><nd ref="1001"/><nd ref="1002"/><tag k="highway" v="residential"/></way>
  <relation id="20"><member type="way" ref="10" role="outer"/><member type="way" ref="11" role="inner"/><tag k="type" v="multipolygon"/></relation>
  <relation id="21"><member type="relation" ref="20" role="outer"/><member type="relation" ref="22" role="subarea"/><member type="node" ref="1001" role="admin_centre"/><tag k="type" v="boundary"/><tag k="boundary" v="administrative"/><tag k="admin_level" v="2"/><tag k="name" v="Country &amp; islands"/><tag k="custom:future" v="kept"/></relation>
  <relation id="22"><member type="way" ref="11" role="outer"/><tag k="type" v="boundary"/><tag k="boundary" v="administrative"/><tag k="admin_level" v="8"/><tag k="name" v="Tiny municipality"/></relation>
  </osm>`,
      );
      await run(["osmium", "cat", xml, "-o", pbf]);
      const hash = await fileHash(pbf),
        source = { path: pbf, sha256: hash } as VerifiedBuildSource;
      const store = new PreparationStore(join(root, "cache")),
        signal = new AbortController().signal;
      const select = (p: WorldProfile) =>
        prepareCompactWorldInput(source, store, p, signal, () => {});
      const first = await select(profile),
        mtime = (await stat(first.path)).mtimeMs;
      const opl = await run([
        "osmium",
        "cat",
        first.path,
        "-F",
        "pbf",
        "-f",
        "opl",
      ]);
      expect(opl).toContain("r20 ");
      expect(opl).toContain("r21 ");
      expect(opl).toContain("n1001 ");
      for (const id of ["r22 ", "n1002 ", "w12 ", "w14 "])
        expect(opl).not.toContain(id);
      expect(opl).not.toContain("@subarea");
      const options = {
        store,
        input: first.path,
        inputHash: first.receipt.sha256,
        sourceHash: hash,
        executable,
        objects: false,
        signal,
        progress: () => {},
      };
      const prepared = await preparedSource({
        ...options,
        worldProfile: profile,
      });
      const db = new Database(prepared.path, { readonly: true });
      const stats = JSON.parse(
        db
          .query<
            { json: string },
            []
          >("SELECT json FROM metadata WHERE key='stats'")
          .get()!.json,
      );
      expect(stats.storedPoints).toBeLessThan(stats.inputPoints / 4);
      expect(stats.omittedOverviewFeatures).toBeGreaterThan(0);
      const rows = db
        .query<
          { id: string; data: Uint8Array },
          []
        >("SELECT id,data FROM features")
        .all();
      expect(rows.map((r) => r.id)).toEqual(["relation/21"]);
      const feature = JSON.parse(
        new TextDecoder().decode(
          inflateDisplaySource(rows[0]!.data, rows[0]!.id),
        ),
      );
      expect(feature.geometry.coordinates[0]).toHaveLength(2);
      expect(feature.properties.tags["custom:future"]).toBe("kept");
      expect(feature.properties.geometryPrecision.schema).toBe(
        "generalized-geometry-v1",
      );
      expect(
        db
          .query<{ n: number }, []>("SELECT count(*) AS n FROM locations")
          .get()!.n,
      ).toBe(1);
      expect(
        db.query<{ n: number }, []>("PRAGMA freelist_count").get(),
      ).toBeTruthy();
      db.close();
      prepared.release();
      first.release();
      const warm = await select(profile);
      expect(warm.reused).toBe(true);
      expect((await stat(warm.path)).mtimeMs).toBe(mtime);
      warm.release();
      const info = await select({ ...profile, maxAdminLevel: 10 });
      expect(info.path).not.toBe(first.path);
      expect(
        await run(["osmium", "cat", info.path, "-F", "pbf", "-f", "opl"]),
      ).toContain("r22 ");
      info.release();
      const full = await preparedSource(options);
      expect(full.path).not.toBe(prepared.path);
      full.release();
      const output = join(root, "map.atlas");
      await compilePartitioned({
        input: first.path,
        output,
        work: join(root, "build"),
        selection: s,
        source: { url: "fixture", sha256: hash, attribution: "Synthetic" },
        reserveBytes: 0,
        workers: 1,
        progress: () => {},
      });
      const reader = await new AtlasReader(
        new FileSource(Bun.file(output)),
      ).open();
      try {
        expect(
          (await findBoundary(reader, "relation/21"))!.properties
            .geometryPrecision,
        ).toEqual(feature.properties.geometryPrecision);
        expect(reader.index.manifest.source.sha256).toBe(hash);
        expect(reader.index.manifest.capabilities).not.toContain(
          "transport-routing",
        );
        expect(reader.index.manifest.limitations.join(" ")).toContain(
          "generalized",
        );
        expect(
          (await reader.allBlocks()).some((b) =>
            b.key.startsWith("boundary-display/"),
          ),
        ).toBe(true);
      } finally {
        reader.dispose();
      }
      expect(await fileHash(pbf)).toBe(hash);
      await Bun.write(first.path, "corrupt");
      await expect(select(profile)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);
