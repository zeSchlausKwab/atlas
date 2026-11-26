import { link, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import { StreamWriter } from "../../packages/cli/src/stream-writer";
import { copyArchiveBlocks } from "../../packages/cli/src/archive-copy";
import { fileHash } from "../../packages/cli/src/source";
import { writePbfScene } from "../../packages/scene/src/auto-build";

const [base, pbf, output, flag, rasterId, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  (flag !== undefined && (flag !== "--omit-raster" || !rasterId))
)
  throw Error("Optional argument: --omit-raster <raster ID>");
if (!base || !pbf || !output)
  throw Error(
    "Usage: bun add-ai-scene.ts original.atlas original-compiler-input.osm.pbf new.atlas",
  );
const reader = await new AtlasReader(new FileSource(Bun.file(base))).open();
const { snapshot, ...manifest } = reader.index.manifest;
reader.dispose();
if (
  !manifest.selection ||
  manifest.selection.parentSnapshot !== (await fileHash(pbf))
)
  throw Error(
    "Supply the exact PBF recorded as this archive’s compiler input.",
  );
if (manifest.capabilities.includes("ai-scene"))
  throw Error("This archive already has an AI scene.");
if (rasterId && !manifest.rasters?.some((r) => r.id === rasterId))
  throw Error("Selected raster is absent from this archive.");
const rasters = manifest.rasters?.filter((r) => r.id !== rasterId);
const temp = await mkdtemp(join(dirname(resolve(output)), ".atlas-scene-")),
  path = join(temp, "result.atlas");
const signal = new AbortController().signal;
try {
  const writer = await new StreamWriter(path, Number.MAX_SAFE_INTEGER).open();
  try {
    const counts = await writePbfScene(
      pbf,
      temp,
      manifest.selection.polygon,
      writer,
      signal,
      console.log,
    );
    const copied = await copyArchiveBlocks(
      base,
      writer,
      signal,
      undefined,
      (b) => !rasterId || !b.key.startsWith("raster/" + rasterId + "/"),
    );
    if (copied.manifest.snapshot !== snapshot)
      throw Error("The original archive changed during preparation.");
    await writer.finish({
      ...manifest,
      rasters,
      families: manifest.families ?? [],
      capabilities: [
        ...manifest.capabilities.filter(
          (c) => c !== "raster-rendering" || rasters?.length,
        ),
        "ai-scene",
      ],
      amendment: {
        version: 1,
        parentSnapshot: snapshot,
        sourceSnapshot: manifest.selection.parentSnapshot,
        builder: "atlas-pbf-ai-scene-v1",
        addedFamilies: ["ai-scene"],
        routingPaddingCells: manifest.selection.routingPaddingCells ?? 0,
      },
    });
    const verified = await new AtlasReader(
      new FileSource(Bun.file(path)),
    ).open();
    console.log(
      JSON.stringify({
        base: snapshot,
        snapshot: verified.index.manifest.snapshot,
        counts: counts.counts,
        bytes: Bun.file(path).size,
      }),
    );
    verified.dispose();
    await link(path, resolve(output));
  } catch (err) {
    await writer.abort();
    throw err;
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
