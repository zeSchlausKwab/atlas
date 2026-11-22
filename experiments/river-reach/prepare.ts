/** Opt-in amendment for this reach. Publish a new file only when its inputs and
 * feature identities still match what was inspected. Never replace an input. */
import { link, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import { copyArchiveBlocks } from "../../packages/cli/src/archive-copy";
import { StreamWriter } from "../../packages/cli/src/stream-writer";
import {
  FAMILY,
  prepareReach,
  reachBlocks,
  reachFamily,
} from "../../packages/scene/src/reach";
import { recipe } from "./fixture";
import { AtlasFeatures, type MapFeature } from "../../packages/features/src";

export async function amendReach(input: string, output: string) {
  const file = Bun.file(input),
    reader = await new AtlasReader(new FileSource(file)).open();
  try {
    const manifest = reader.index.manifest;
    if (manifest.families?.some((f) => f.id === FAMILY))
      throw Error("This archive already has the reach layer");
    const [w, s, e, n] = recipe.bounds,
      b = manifest.bounds;
    if (b[0] > w || b[1] > s || b[2] < e || b[3] < n)
      throw Error("The archive does not cover the pilot reach");
    const selected = new Set(Object.values(recipe.ids)),
      rows: MapFeature[] = [],
      features = new AtlasFeatures(reader);
    for (const kind of ["roads", "water", "land"] as const)
      for await (const f of features.scan({ kind, bounds: recipe.bounds }))
        if (selected.has(f.id)) rows.push(f);
    const result = prepareReach(rows, recipe, manifest.source.sha256);
    const temp = await mkdtemp(join(dirname(output), ".river-reach-"));
    try {
      const staged = join(temp, "archive"),
        writer = await new StreamWriter(
          staged,
          file.size + 16 * 1024 ** 2,
        ).open();
      try {
        const copied = await copyArchiveBlocks(
          input,
          writer,
          new AbortController().signal,
        );
        if (copied.manifest.snapshot !== manifest.snapshot)
          throw Error("Base snapshot changed during preparation");
        for (const block of reachBlocks(result)) await writer.add(block);
        const { snapshot, ...base } = manifest;
        await writer.finish({
          ...base,
          families: [
            ...(base.families ?? []),
            reachFamily(base, recipe.bounds),
          ],
        });
      } catch (error) {
        await writer.abort();
        throw error;
      }
      await link(staged, output);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  } finally {
    reader.dispose();
  }
}
if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output)
    throw Error(
      "Usage: bun experiments/river-reach/prepare.ts INPUT.atlas NEW.atlas",
    );
  await amendReach(input, output);
}
