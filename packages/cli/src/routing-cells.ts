import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DiskWriter } from "./disk-writer";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export interface PartitionedCellsSummary {
  zoom: 14;
  count: number;
  codec: "rcl2";
}
export async function addRoutingCells(
  writer: DiskWriter,
  bytes: Uint8Array,
  prefix = "routing/cells",
): Promise<PartitionedCellsSummary | undefined> {
  const temp = await mkdtemp(join(tmpdir(), "atlas-routing-input-"));
  try {
    const source = join(temp, "graph.rte");
    await Bun.write(source, bytes);
    return await addRoutingCellFile(writer, source, prefix);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
/** The native compiler already wrote the graph. Partition it in place instead
 * of reading a GiB-sized graph into JS and writing a duplicate scratch file. */
export async function addRoutingCellFile(
  writer: DiskWriter,
  source: string,
  prefix = "routing/cells",
): Promise<PartitionedCellsSummary | undefined> {
  const temp = await mkdtemp(join(tmpdir(), "atlas-routing-"));
  try {
    const out = join(temp, "cells");
    const build = Bun.spawn(
      [
        "cargo",
        "build",
        "--release",
        "-p",
        "atlas-routing",
        "--bin",
        "partition-routing",
      ],
      { cwd: ROOT, stdout: "inherit", stderr: "inherit" },
    );
    if (await build.exited) throw new Error("Routing partitioner build failed");
    const process = Bun.spawn(
      [join(ROOT, "target/release/partition-routing"), source, out],
      { stdout: "inherit", stderr: "inherit" },
    );
    if (await process.exited) throw new Error("Routing partition failed");
    const files = (await readdir(out)).sort();
    for (const file of files) {
      const [x, y] = file.replace(".rcl", "").split("-").map(Number);
      const data = new Uint8Array(
        await Bun.file(join(out, file)).arrayBuffer(),
      );
      await writer.add({
        key: `${prefix}/14/${x}/${y}`,
        bytes: data,
        features: new DataView(data.buffer).getUint32(24, true),
      });
    }
    return files.length
      ? { zoom: 14, count: files.length, codec: "rcl2" }
      : undefined;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
export async function partitionPackageRouting(
  _input: string,
  _output: string,
  _maxBytes: number,
  _progress = console.log,
): Promise<never> {
  throw new Error(
    "Legacy walking-v1 routing partitioning is removed in ATLAS v3; use `cli transport` instead.",
  );
}
