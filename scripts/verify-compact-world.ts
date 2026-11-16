/** Local, bounded rehearsal on a regional PBF. It does not claim world coverage. */
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { fileHash } from "../packages/cli/src/source";
import { compilePartitioned } from "../packages/cli/src/partitioned";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { boundaryCatalog } from "../packages/boundaries/src/index";
import {
  prepareCompactWorldInput,
  prepareWorldInput,
} from "../packages/provisioning/src/world-input";
import { PreparationStore } from "../packages/provisioning/src/preparation-store";
import { worldProfile } from "../packages/provisioning/src/world-profile";
import type { VerifiedBuildSource } from "../packages/provisioning/src/cached-build";
import type { PackageSelection } from "../packages/provisioning/src/selection";
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    input: { type: "string", default: "data/liechtenstein.osm.pbf" },
    keep: { type: "boolean" },
  },
});
const input = resolve(values.input!),
  root = await mkdtemp("/tmp/atlas-compact-proof-"),
  signal = new AbortController().signal;
const hash = await fileHash(input),
  source = { path: input, sha256: hash } as VerifiedBuildSource;
const cache = join(root, "store"),
  store = new PreparationStore(cache);
const selection: PackageSelection = {
  snapshot: "rehearsal",
  name: "Compact world rehearsal",
  polygon: [
    [-180, -85],
    [180, -85],
    [180, 85],
    [-180, 85],
  ],
  minZoom: 0,
  maxZoom: 6,
  layers: ["water"],
  placeNames: true,
  streetNames: false,
  pois: false,
  profiles: [],
  search: false,
  reverse: false,
  peaks: false,
  featureKinds: ["boundaries"],
  boundaryMaxAdminLevel: 2,
  paddingCells: 0,
  maxBytes: Number.MAX_SAFE_INTEGER,
};
async function bytes(path: string): Promise<number> {
  try {
    const s = await stat(path);
    return s.isDirectory()
      ? (
          await Promise.all(
            (await readdir(path)).map((f) => bytes(join(path, f))),
          )
        ).reduce((a, b) => a + b, 0)
      : s.size;
  } catch {
    return 0;
  }
}
async function run(name: string, compact: boolean, depth: number) {
  const s = {
      ...selection,
      compactWorld: compact,
      boundaryMaxAdminLevel: depth,
    },
    started = performance.now(),
    p = worldProfile(s);
  const lease = p
    ? await prepareCompactWorldInput(source, store, p, signal, () => {})
    : undefined;
  const path =
    lease?.path ??
    (await prepareWorldInput(
      source,
      join(root, "legacy-input"),
      signal,
      () => {},
    ));
  const filteredBytes = (await stat(path)).size,
    output = join(root, name + ".atlas");
  const messages: string[] = [];
  try {
    await compilePartitioned({
      input: path,
      output,
      work: join(root, name),
      selection: s,
      preparationStore: cache,
      reserveBytes: 0,
      workers: 1,
      progress: (m) => {
        if (m.startsWith("Reusing shared")) messages.push(m);
      },
      source: {
        url: "local-rehearsal",
        sha256: hash,
        attribution: "OpenStreetMap contributors",
      },
    });
    const entries = (await store.list()).filter(
      (e) =>
        e.receipt?.recipe.stage === "osm-source" &&
        JSON.stringify(e.receipt.recipe.parameters.worldProfile) ===
          JSON.stringify(p),
    );
    assert.equal(entries.length, 1);
    const entry = entries[0]!.receipt!,
      db = new Database(join(cache, entry.id, "artifact"), { readonly: true });
    const stats = JSON.parse(
      db
        .query<
          { json: string },
          []
        >("SELECT json FROM metadata WHERE key='stats'")
        .get()!.json,
    );
    const count = db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM features")
      .get()!.n;
    db.close();
    const reader = await new AtlasReader(
      new FileSource(Bun.file(output)),
    ).open();
    try {
      return {
        name,
        seconds: +((performance.now() - started) / 1000).toFixed(3),
        filteredBytes,
        sourceStoreBytes: entry.bytes,
        sourceFeatures: count,
        sourceStats: stats,
        outputBytes: (await stat(output)).size,
        boundaries: (await boundaryCatalog(reader)).count,
        inputReused: lease?.reused ?? false,
        reused: messages,
      };
    } finally {
      reader.dispose();
    }
  } finally {
    lease?.release();
  }
}
try {
  const legacy = await run("source-detail", false, 2),
    legacyInfo = await run("source-detail-info", false, 10),
    overview = await run("compact-overview", true, 2),
    info = await run("compact-info", true, 10),
    warm = await run("compact-overview-warm", true, 2);
  assert.equal(overview.boundaries, legacy.boundaries);
  assert.equal(info.boundaries, legacyInfo.boundaries);
  assert(overview.sourceStats.storedPoints < overview.sourceStats.inputPoints);
  assert(
    warm.inputReused &&
      warm.reused.some((m) => m.startsWith("Reusing shared osm-source")),
  );
  assert.equal(await fileHash(input), hash);
  console.log(
    JSON.stringify(
      {
        verified: true,
        inputBytes: (await stat(input)).size,
        inputSha256: hash,
        scope:
          "Regional PBF rehearsal; not a planet benchmark. Ocean source excluded. Times include compilation checks and hash verification; peak scratch/RSS not measured.",
        legacy,
        legacyInfo,
        overview,
        info,
        warm,
        totalRetainedBytes: await bytes(root),
        retainedDirectory: values.keep ? root : undefined,
      },
      null,
      2,
    ),
  );
} finally {
  if (!values.keep) await rm(root, { recursive: true, force: true });
}
