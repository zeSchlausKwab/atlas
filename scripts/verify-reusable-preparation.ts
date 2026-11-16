import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import {
  importCachedPbf,
  type VerifiedBuildSource,
} from "../packages/provisioning/src/cached-build";
import { PreparationStore } from "../packages/provisioning/src/preparation-store";
import { fileHash } from "../packages/cli/src/source";
import { compilePartitioned } from "../packages/cli/src/partitioned";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import type { PackageSelection } from "../packages/provisioning/src/selection";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    input: { type: "string", default: "data/liechtenstein.osm.pbf" },
    bounds: { type: "string", default: "9.47,47.05,9.65,47.28" },
    keep: { type: "boolean" },
  },
});
const bounds = values.bounds!.split(",").map(Number);
if (
  bounds.length !== 4 ||
  !bounds.every(Number.isFinite) ||
  bounds[0]! >= bounds[2]! ||
  bounds[1]! >= bounds[3]!
)
  throw new Error("Use --bounds west,south,east,north for the supplied PBF");
const root = await mkdtemp("/tmp/atlas-reusable-proof-");
const originalSetting = process.env.ATLAS_PREPARATION_STORE;
process.env.ATLAS_PREPARATION_STORE = join(root, "store");
const input = resolve(values.input!),
  info = await stat(input);
const source: VerifiedBuildSource = {
  path: input,
  sha256: await fileHash(input),
  bytes: info.size,
  mtimeMs: info.mtimeMs,
  id: "rehearsal",
  name: "Local verification source",
  kind: "regional",
  url: new URL(`file://${input}`).href,
  lastModified: info.mtime.toISOString(),
  etag: "",
  md5: "",
  inspectedAt: new Date().toISOString(),
};
const polygon = (b: number[]): PackageSelection["polygon"] => [
  [b[0]!, b[1]!],
  [b[2]!, b[1]!],
  [b[2]!, b[3]!],
  [b[0]!, b[3]!],
];
const selection: PackageSelection = {
  snapshot: "geofabrik",
  name: "Reusable source proof",
  polygon: polygon(bounds),
  minZoom: 0,
  maxZoom: 6,
  layers: ["land", "water", "roads"],
  placeNames: true,
  streetNames: false,
  pois: false,
  profiles: [],
  search: true,
  reverse: true,
  peaks: true,
  featureKinds: ["objects", "boundaries"],
  paddingCells: 0,
  maxBytes: 1024 ** 3,
};
const messages: string[] = [];
const run = async (name: string, s: PackageSelection) => {
  const started = performance.now();
  const path = await importCachedPbf(
    source,
    s,
    join(root, name),
    new AbortController().signal,
    (p) => {
      if (p.message.startsWith("Reusing shared")) messages.push(p.message);
    },
  );
  return {
    path,
    seconds: (performance.now() - started) / 1000,
    bytes: (await stat(path)).size,
  };
};
try {
  const cold = await run("cold", selection);
  const dx = (bounds[2]! - bounds[0]!) / 4,
    dy = (bounds[3]! - bounds[1]!) / 4;
  const smaller = {
    ...selection,
    name: "Smaller map, different capabilities",
    maxZoom: 4,
    layers: ["water"] as PackageSelection["layers"],
    search: false,
    reverse: false,
    polygon: polygon([
      bounds[0]! + dx,
      bounds[1]! + dy,
      bounds[2]! - dx,
      bounds[3]! - dy,
    ]),
  };
  const warm = await run("warm", smaller);
  assert(messages.some((m) => m.startsWith("Reusing shared osm-extract")));
  assert(messages.some((m) => m.startsWith("Reusing shared osm-source")));
  const entries = (
    await new PreparationStore(process.env.ATLAS_PREPARATION_STORE!).list()
  ).flatMap((e) => (e.receipt ? [e.receipt] : []));
  assert.equal(
    entries.filter((e) => e.recipe.stage === "osm-source").length,
    1,
  );
  const extract = entries.find((e) => e.recipe.stage === "osm-extract")!;
  const referencePath = join(root, "reference.atlas");
  await compilePartitioned({
    input: join(process.env.ATLAS_PREPARATION_STORE!, extract.id, "artifact"),
    output: referencePath,
    work: join(root, "reference"),
    selection: smaller,
    progress: () => {},
    reserveBytes: 0,
  });
  const blocks = async (path: string) => {
    const reader = await new AtlasReader(new FileSource(Bun.file(path))).open();
    const result: Record<string, string> = {};
    try {
      for await (const block of reader.iterateBlocks())
        result[block.key] = block.hash;
    } finally {
      reader.dispose();
    }
    return result;
  };
  assert.deepEqual(await blocks(warm.path), await blocks(referencePath));
  console.log(
    JSON.stringify(
      {
        verified: true,
        inputBytes: info.size,
        cold,
        warm,
        reuse: messages,
        sharedBytes: entries.reduce((n, e) => n + e.bytes, 0),
        sourceStages: 1,
        freshCompilationParity: true,
        retainedDirectory: values.keep ? root : undefined,
      },
      null,
      2,
    ),
  );
} finally {
  if (originalSetting === undefined) delete process.env.ATLAS_PREPARATION_STORE;
  else process.env.ATLAS_PREPARATION_STORE = originalSetting;
  if (!values.keep) await rm(root, { recursive: true, force: true });
}
