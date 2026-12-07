import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { StreamWriter } from "../packages/cli/src/stream-writer";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import {
  FORMAT_VERSION,
  HEADER_FLAG_ZSTD_INDEX,
  HEADER_SIZE,
  type Manifest,
} from "../packages/format/src/index";
const m: Omit<Manifest, "snapshot"> = {
  format: "atlas",
  version: 1,
  name: "stream fixture",
  source: { url: "test", sha256: "0".repeat(64), attribution: "test" },
  bounds: [-180, -85, 180, 85],
  minZoom: 6,
  maxZoom: 6,
  features: 0,
  peaks: 0,
  places: [],
  capabilities: ["vector-rendering"],
  limitations: [],
  tileLayers: ["water"],
};
test("single-pass v3 writer preserves all blocks across multiple leaves without rewrite and rejects duplicates", async () => {
  const dir = await mkdtemp("/tmp/atlas-writer-");
  const writer = await new StreamWriter(
    dir + "/map.atlas",
    10 * 1024 ** 2,
  ).open();
  try {
    const bytes = new Uint8Array(8);
    bytes.set(new TextEncoder().encode("TIL2"));
    for (let x = 0; x < 64; x++)
      await writer.add({ key: `tile/water/6/${x}/1`, bytes });
    await expect(
      writer.add({ key: "tile/water/6/0/1", bytes }),
    ).rejects.toThrow();
    const progress: { stage: string; done: number; total: number }[] = [];
    const finalSize = await writer.finish(m, undefined, (stage, done, total) =>
      progress.push({ stage, done, total }),
    );
    expect(
      progress.filter((p) => p.stage === "directory").map((p) => p.done),
    ).toEqual([0, 1, 2]);
    const payload = progress.filter((p) => p.stage === "payload");
    expect(payload.length).toBe(1);
    expect(payload[0]!.done).toBe(finalSize);
    expect(payload[0]!.total).toBe(finalSize);
    const r = await new AtlasReader(
      new FileSource(Bun.file(dir + "/map.atlas")),
    ).open();
    expect(r.index.header.version).toBe(FORMAT_VERSION);
    expect(r.index.header.flags).toBe(HEADER_FLAG_ZSTD_INDEX);
    expect(r.index.header.fileLength).toBe(finalSize);
    expect(r.index.pages.length).toBe(2);
    const lastPage = r.index.pages.at(-1)!;
    expect(r.index.header.indexOffset).toBeGreaterThanOrEqual(
      HEADER_SIZE + lastPage.offset + lastPage.length,
    );
    expect((await r.allBlocks()).length).toBe(64);
    expect(await r.block("tile/water/6/63/1")).toEqual(bytes);
    r.dispose();
  } finally {
    await writer.abort();
    await rm(dir, { recursive: true, force: true });
  }
});

test("large single-pass streaming archive preserves multi-chunk payload integrity and protects failed replacement", async () => {
  const { randomFillSync } = await import("node:crypto");
  const dir = await mkdtemp("/tmp/atlas-writer-large-");
  const path = dir + "/map.atlas";
  const writer = await new StreamWriter(path, 100 * 1024 ** 2).open();
  const hashes: string[] = [];
  try {
    // 72 MiB payload (> old 64 MiB reserve) written single-pass directly from offset 32.
    for (let x = 0; x < 9; x++) {
      const bytes = randomFillSync(new Uint8Array(8 * 1024 ** 2));
      hashes.push(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
      await writer.add({ key: `tile/water/6/${x}/1`, bytes });
    }
    await writer.finish(m);
    const reader = await new AtlasReader(new FileSource(Bun.file(path))).open();
    for (let x = 0; x < 9; x++)
      expect(
        new Bun.CryptoHasher("sha256")
          .update(await reader.block(`tile/water/6/${x}/1`))
          .digest("hex"),
      ).toBe(hashes[x]);
    const snapshot = reader.index.manifest.snapshot;
    reader.dispose();
    const replacement = await new StreamWriter(path, 1).open();
    await expect(
      replacement.add({ key: "query/test", bytes: new Uint8Array(100) }),
    ).rejects.toThrow("budget");
    await replacement.abort();
    const old = await new AtlasReader(new FileSource(Bun.file(path))).open();
    expect(old.index.manifest.snapshot).toBe(snapshot);
    old.dispose();
  } finally {
    await writer.abort();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("archive payloads and SQLite directory can use separate disks", async () => {
  const { mkdir } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/atlas-writer-split-");
  await mkdir(dir + "/ssd");
  await mkdir(dir + "/nas");
  const output = dir + "/nas/map.atlas",
    db = dir + "/ssd/directory.sqlite";
  const writer = await new StreamWriter(output, 1024 ** 2, db).open();
  try {
    const bytes = new TextEncoder().encode("query fixture");
    await writer.add({ key: "query/test", bytes });
    expect(await Bun.file(db).exists()).toBe(true);
    expect(await Bun.file(output + ".directory.part").exists()).toBe(false);
    expect(await Bun.file(output + ".payload.part").exists()).toBe(true);
    await writer.finish(m);
    const reader = await new AtlasReader(
      new FileSource(Bun.file(output)),
    ).open();
    expect(await reader.block("query/test")).toEqual(bytes);
    reader.dispose();
    expect(await Bun.file(db).exists()).toBe(false);
    const aborted = await new StreamWriter(
      output + ".new",
      1024 ** 2,
      db,
    ).open();
    await aborted.abort();
    expect(await Bun.file(db).exists()).toBe(false);
    expect(await Bun.file(output + ".new.payload.part").exists()).toBe(false);
  } finally {
    await writer.abort();
    await rm(dir, { recursive: true, force: true });
  }
});
