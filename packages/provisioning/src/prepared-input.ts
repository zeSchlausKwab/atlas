import { rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { runCompiler } from "./process";
import {
  PreparationStore,
  preparationIdentity,
  type PreparationRecipe,
} from "./preparation-store";
import type { VerifiedBuildSource } from "./cached-build";

/** Explicit semantic schema version for osmium smart-extract cache keys.
 * Bump only when extraction semantics or filter rules change — never on OS patch updates. */
export const PREPARED_INPUT_SCHEMA_VERSION = "atlas-osm-extract-smart-v1";
export const PREPARED_INPUT_IMPLEMENTATION = new Bun.CryptoHasher("sha256")
  .update(PREPARED_INPUT_SCHEMA_VERSION)
  .digest("hex");

type Bounds = [number, number, number, number];
function covers(outer: Bounds, inner: Bounds) {
  return (
    outer[0] <= inner[0] &&
    outer[1] <= inner[1] &&
    outer[2] >= inner[2] &&
    outer[3] >= inner[3]
  );
}
function validBounds(b: unknown): b is Bounds {
  return (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every(Number.isFinite) &&
    b[0] >= -180 &&
    b[2] <= 180 &&
    b[1] >= -85 &&
    b[3] <= 85 &&
    b[0] < b[2] &&
    b[1] < b[3]
  );
}
/** A pinned, covering extract can feed several selections and capability sets.
 * World thematic inputs have another stage and can never satisfy this request.
 */
export async function preparedInput(o: {
  store: PreparationStore;
  source: VerifiedBuildSource;
  bounds: Bounds;
  pin: string;
  signal: AbortSignal;
  progress: (message: string) => void;
}) {
  const executable = Bun.which("osmium");
  if (!executable)
    throw new Error("osmium is required to prepare a PBF source");
  if (!validBounds(o.bounds)) throw new Error("Invalid extraction bounds");
  const implementation = PREPARED_INPUT_IMPLEMENTATION;
  const recipe: PreparationRecipe = {
    stage: "osm-extract",
    version: 1,
    source: o.source.sha256,
    implementation,
    inputs: { pbf: o.source.sha256 },
    parameters: {
      bounds: o.bounds,
      strategy: "smart",
      types: "multipolygon,restriction,boundary",
    },
    retention: {
      objects:
        "all source types and tags inside extract; referenced geometry retained",
      completeness:
        "source-extract-only; external connectivity and relation members may be incomplete",
    },
  };
  const compatible = (r: PreparationRecipe) =>
    r.stage === recipe.stage &&
    r.version === recipe.version &&
    r.source === recipe.source &&
    r.implementation === implementation &&
    r.inputs.pbf === recipe.inputs.pbf &&
    r.parameters.strategy === "smart" &&
    r.parameters.types === recipe.parameters.types &&
    validBounds(r.parameters.bounds) &&
    covers(r.parameters.bounds, o.bounds);
  let selected = recipe;
  if (await Bun.file(o.pin).exists()) {
    selected = await Bun.file(o.pin).json();
    preparationIdentity(selected);
    if (!compatible(selected))
      throw new Error(
        "Pinned shared extraction belongs to another source, bounds or extractor; start a new preparation",
      );
  } else {
    const candidates = (await o.store.list()).flatMap((e) =>
      e.receipt && compatible(e.receipt.recipe) ? [e.receipt] : [],
    );
    candidates.sort((a, b) => a.bytes - b.bytes || a.id.localeCompare(b.id));
    selected = candidates[0]?.recipe ?? recipe;
    // Pin the choice before work, so later cache additions cannot change a resume's source.
    await Bun.write(o.pin + ".part", JSON.stringify(selected));
    await rename(o.pin + ".part", o.pin);
  }
  return o.store.acquire(
    selected,
    async (path, work, signal) => {
      const before = await stat(o.source.path);
      const partial = join(work, "area.part.osm.pbf");
      try {
        await runCompiler(
          [
            executable,
            "extract",
            "--input-format=pbf",
            o.source.path,
            `--bbox=${(selected.parameters.bounds as number[]).join(",")}`,
            "--strategy=smart",
            "-S",
            "types=multipolygon,restriction,boundary",
            "--set-bounds",
            "--overwrite",
            "--progress",
            "-o",
            partial,
          ],
          work,
          signal,
          o.progress,
        );
        await runCompiler(
          [executable, "check-refs", partial],
          work,
          signal,
          o.progress,
        );
        const after = await stat(o.source.path);
        if (
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ino !== after.ino
        )
          throw new Error("Source PBF changed during shared extraction");
        signal.throwIfAborted();
        await rename(partial, path);
      } finally {
        await rm(partial, { force: true });
      }
    },
    o.signal,
    o.progress,
  );
}
