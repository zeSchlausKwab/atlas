import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileHash } from "../../cli/src/source";
import { ensureNativeBinary } from "./native-binary";
import { runCompiler } from "./process";
import type { VerifiedBuildSource } from "./cached-build";
import type { PackageSelection } from "./selection";
import { isWorldSelection } from "./world-selection";
import { PreparationStore } from "./preparation-store";
import type { WorldProfile } from "./world-profile";
import { fileURLToPath } from "node:url";

/** Explicit semantic schema versions for compact-world cache keys.
 * Decouples cache validity from OS osmium patch updates and compiler rebuilds. */
export const WORLD_SELECT_SCHEMA_VERSION = "atlas-world-select-v2";
export const WORLD_SELECT_IMPLEMENTATION = new Bun.CryptoHasher("sha256")
  .update(WORLD_SELECT_SCHEMA_VERSION)
  .digest("hex");
export const WORLD_OSMIUM_SCHEMA_VERSION = "atlas-world-osmium-v1";
export const WORLD_OSMIUM_INPUT_VERSION = new Bun.CryptoHasher("sha256")
  .update(WORLD_OSMIUM_SCHEMA_VERSION)
  .digest("hex");

// A shared superset for the two low-zoom world recipes. Osmium includes relation
// members and way nodes; never use --omit-referenced here. Exact boundary detail
// and original OSM IDs are preserved. Administrative depth is applied later.
export const WORLD_INPUT_FILTERS = [
  "n/place",
  "wr/natural=water",
  "wr/landuse=reservoir",
  "w/waterway",
  "r/waterway=riverbank",
  "wr/boundary=administrative",
] as const;

/** Root selection runs before dependency expansion. No planet source database is built. */
export async function prepareCompactWorldInput(
  source: VerifiedBuildSource,
  store: PreparationStore,
  profile: WorldProfile,
  signal: AbortSignal,
  progress: (message: string) => void,
  pinnedInputId?: string,
) {
  if (pinnedInputId !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(pinnedInputId))
      throw new Error("Invalid compact input pin");
    // An explicit pin selects the old recipe as an input, not as the output of
    // today's selector. Keep its original implementation identity and verify
    // the complete artifact while holding the normal store lease.
    const entry = (await store.list()).find(
      (item) => item.id === pinnedInputId,
    );
    const recipe = entry?.receipt?.recipe;
    if (
      !recipe ||
      recipe.stage !== "osm-world-input" ||
      recipe.version !== 2 ||
      recipe.source !== source.sha256 ||
      recipe.inputs.pbf !== source.sha256 ||
      recipe.retention.profile !== "compact-world-v1" ||
      Object.keys(recipe.parameters).length !== Object.keys(profile).length ||
      Object.entries(profile).some(
        ([key, value]) => recipe.parameters[key] !== value,
      )
    )
      throw new Error(
        "Pinned compact input is unavailable or does not match this PBF and world profile",
      );
    progress(`Using explicitly pinned compact input ${pinnedInputId}`);
    return store.acquire(
      recipe,
      async () => {
        throw new Error(
          "Pinned compact input is unavailable; choose an existing verified input or remove the pin to select again",
        );
      },
      signal,
      progress,
    );
  }
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const osmium = Bun.which("osmium");
  if (!osmium)
    throw new Error("Compact world preparation requires osmium-tool");
  const executable = await ensureNativeBinary("world-select", {
    signal,
    progress,
  });
  const implementation = WORLD_SELECT_IMPLEMENTATION;
  return store.acquire(
    {
      stage: "osm-world-input",
      version: 2,
      source: source.sha256,
      implementation,
      inputs: {
        pbf: source.sha256,
        osmium: WORLD_OSMIUM_INPUT_VERSION,
      },
      parameters: { ...profile },
      retention: {
        profile: "compact-world-v1",
        dependencies:
          "geometry inner/outer/empty roles and label/admin_centre nodes; subarea trees excluded",
        geometry: "source detail until native source simplification",
      },
    },
    async (path, work, running) => {
      // Selection/extraction is restartable. Never reuse partially written ID lists.
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { recursive: true });
      const before = await stat(source.path);
      await runCompiler(
        [executable, source.path, work, JSON.stringify(profile)],
        root,
        running,
        progress,
      );
      const nodesWays = join(work, "geometry.osm.pbf"),
        relations = join(work, "relations.osm.pbf"),
        partial = join(work, "world.osm.pbf");
      if ((await stat(join(work, "roots.ids"))).size) {
        progress("Resolving only selected world geometry references");
        try {
          await runCompiler(
            [
              osmium,
              "getid",
              source.path,
              "--input-format=pbf",
              "--id-file",
              join(work, "roots.ids"),
              "--add-referenced",
              "--progress",
              "--overwrite",
              "-o",
              nodesWays,
            ],
            root,
            running,
            progress,
          );
        } catch (error) {
          running.throwIfAborted();
          throw new Error(
            "Could not resolve selected world references. Confirm that the PBF contains the complete selected relations, ways and nodes; a regional extract can contain incomplete country relations. " +
              String(error),
            { cause: error },
          );
        }
      } else {
        await Bun.write(join(work, "empty.osm"), '<osm version="0.6"/>');
        await runCompiler(
          [osmium, "cat", join(work, "empty.osm"), "-o", nodesWays],
          root,
          running,
          progress,
        );
      }
      // Dependency traversal can discover an earlier relation ID; restore OSM order.
      await runCompiler(
        [
          osmium,
          "sort",
          join(work, "relations.osm"),
          "--overwrite",
          "-o",
          relations,
        ],
        root,
        running,
        progress,
      );
      await runCompiler(
        [osmium, "merge", nodesWays, relations, "--overwrite", "-o", partial],
        root,
        running,
        progress,
      );
      await runCompiler(
        [osmium, "check-refs", "--check-relations", partial],
        root,
        running,
        progress,
      );
      const after = await stat(source.path);
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ino !== after.ino
      )
        throw new Error("Source PBF changed during compact world selection");
      running.throwIfAborted();
      await rename(partial, path);
      progress(
        `Compact world input ready: ${((await stat(path)).size / 1024 ** 2).toFixed(2)} MiB; original PBF unchanged`,
      );
    },
    signal,
    progress,
  );
}
export function usesWorldInput(s: PackageSelection) {
  return (
    !s.aiScene &&
    isWorldSelection(s.polygon) &&
    s.maxZoom <= 6 &&
    s.layers.every((l) => l === "water") &&
    s.featureKinds.every((k) => k === "boundaries") &&
    !s.profiles.length &&
    !s.search &&
    !s.reverse &&
    !s.peaks &&
    !s.streetNames &&
    !s.pois
  );
}
export async function prepareWorldInput(
  source: VerifiedBuildSource,
  cache: string,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const identity = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify({
        version: 1,
        source: source.sha256,
        filters: WORLD_INPUT_FILTERS,
      }),
    )
    .digest("hex");
  const directory = join(cache, identity),
    path = join(directory, "world.osm.pbf"),
    receipt = join(directory, "receipt.json"),
    partial = join(directory, "world.part.osm.pbf");
  await mkdir(directory, { recursive: true });
  // Host preparations are serialized. An exclusive lock also rejects accidental
  // parallel CLI writers; a crashed worker's lock is recoverable by its PID.
  const lock = join(directory, "writer.json");
  if (await Bun.file(lock).exists()) {
    const owner = (await Bun.file(lock).json()) as { pid: number };
    if (!Number.isInteger(owner.pid) || owner.pid <= 0)
      throw new Error("Invalid world-input writer lock");
    let alive = true;
    try {
      process.kill(owner.pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      else throw e;
    }
    if (alive)
      throw new Error("Another worker is preparing this shared world input");
    await rm(lock);
  }
  const { open } = await import("node:fs/promises");
  const handle = await open(lock, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid }));
    if (await Bun.file(receipt).exists()) {
      const saved = (await Bun.file(receipt).json()) as {
        identity: string;
        bytes: number;
        sha256: string;
      };
      progress("Verifying shared world input: boundaries, places and water");
      if (
        saved.identity !== identity ||
        (await stat(path)).size !== saved.bytes ||
        (await fileHash(path, undefined, signal)) !== saved.sha256
      )
        throw new Error(
          "Shared world input changed; remove this derived cache before retrying",
        );
      return path;
    }
    progress(
      "Filtering the planet to boundaries, places and water (retaining referenced geometry)",
    );
    await runCompiler(
      [
        "osmium",
        "tags-filter",
        "--input-format=pbf",
        source.path,
        ...WORLD_INPUT_FILTERS,
        "--overwrite",
        "--progress",
        "-o",
        partial,
      ],
      directory,
      signal,
      progress,
    );
    await runCompiler(
      ["osmium", "check-refs", partial],
      directory,
      signal,
      progress,
    );
    const sha256 = await fileHash(partial, undefined, signal),
      bytes = (await stat(partial)).size;
    signal.throwIfAborted();
    await rename(partial, path);
    await Bun.write(
      receipt + ".part",
      JSON.stringify({
        identity,
        bytes,
        sha256,
        source: source.sha256,
        filters: WORLD_INPUT_FILTERS,
      }),
    );
    await rename(receipt + ".part", receipt);
    progress(`Shared world input ready: ${(bytes / 1024 ** 3).toFixed(2)} GiB`);
    return path;
  } finally {
    await handle.close();
    await rm(partial, { force: true });
    await rm(lock, { force: true });
  }
}
