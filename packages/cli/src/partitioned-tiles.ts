import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { compilerWorkers } from "../../compiler/src/settings";
import { measuredProgress } from "../../provisioning/src/compiler-progress";
import { ensureNativeBinary } from "../../provisioning/src/native-binary";
import type { PackageSelection } from "../../provisioning/src/selection";
import { BlockSpool } from "./block-spool";
import { nativeDiagnostics } from "./native-diagnostics";
import type { BlockWriter } from "./stream-writer";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAX_TILE_FRAME_BYTES = 64 * 1024 * 1024;

export interface BuildingHeightStats {
  tagged: number;
  estimated: number;
  missing: number;
  maxMeters: number;
}

export interface NativeTileMetadata {
  buildingHeights: BuildingHeightStats;
  scanned: number;
  cursor: number;
  tiles: number;
  features: number;
}

async function runNativeDisplayTiler(options: {
  sourcePath: string;
  selection: PackageSelection;
  workDir: string;
  mode: "stream" | "batches";
  startCursor: number;
  workers: number;
  countBuildingHeights: boolean;
  signal: AbortSignal;
  progress: (message: string) => void;
  onTile: (key: string, bytes: Uint8Array, features: number) => Promise<void> | void;
  onBatch?: (batch: { cursor: number; scanned: number }) => Promise<void> | void;
}): Promise<NativeTileMetadata> {
  options.signal.throwIfAborted();
  const binary = await ensureNativeBinary("display-tiles", {
    signal: options.signal,
    progress: options.progress,
  });
  const tmpDir = await mkdtemp(join(options.workDir, "display-tiles-"));
  const configPath = join(tmpDir, "config.json");
  await Bun.write(
    configPath,
    JSON.stringify({
      polygon: options.selection.polygon,
      minZoom: options.selection.minZoom,
      maxZoom: options.selection.maxZoom,
      layers: options.selection.layers,
      workers: options.workers,
      startCursor: options.startCursor,
      mode: options.mode,
      scratchDir: tmpDir,
      countBuildingHeights: options.countBuildingHeights,
    }),
  );

  const child = spawn(binary, [options.sourcePath, configPath], {
    cwd: ROOT,
    env: { ...process.env, TMPDIR: tmpDir },
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const kill = () => {
    try {
      if (child.pid && process.platform !== "win32")
        process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  };
  options.signal.addEventListener("abort", kill, { once: true });
  if (options.signal.aborted) kill();

  const diagnostics = nativeDiagnostics(child, options.progress);
  const { exited, stderr } = diagnostics;
  const decoder = new TextDecoder();

  try {
    const iterator = child.stdout![Symbol.asyncIterator]();
    let buffer: Uint8Array = new Uint8Array(0);
    let offset = 0;

    async function take(n: number, eof = false): Promise<Uint8Array | null> {
      const out = new Uint8Array(n);
      let at = 0;
      while (at < n) {
        options.signal.throwIfAborted();
        if (offset === buffer.length) {
          const next = await iterator.next();
          if (next.done) {
            if (eof && at === 0) return null;
            const exit = await exited;
            options.signal.throwIfAborted();
            if (exit.code !== 0)
              throw await diagnostics.failure("Native display tiler");
            throw new Error("Truncated native display tile stream");
          }
          buffer = next.value;
          offset = 0;
        }
        const len = Math.min(n - at, buffer.length - offset);
        out.set(buffer.subarray(offset, offset + len), at);
        offset += len;
        at += len;
      }
      return out;
    }

    let metadata: NativeTileMetadata | undefined;
    while (true) {
      const header = await take(8, true);
      if (!header) break;
      const view = new DataView(header.buffer);
      const kl = view.getUint32(0, true);
      const len = view.getUint32(4, true);
      if (!kl || kl > 256 || len > MAX_TILE_FRAME_BYTES)
        throw new Error(
          `Invalid display tile frame: key ${kl} bytes, payload ${len} bytes`,
        );
      const key = decoder.decode((await take(kl))!);
      const body = (await take(len))!;
      if (key === "batch") {
        const batch = JSON.parse(decoder.decode(body)) as {
          cursor: number;
          scanned: number;
        };
        await options.onBatch?.(batch);
        options.signal.throwIfAborted();
        continue;
      }
      if (key === "metadata") {
        metadata = JSON.parse(decoder.decode(body)) as NativeTileMetadata;
        continue;
      }
      if (!key.startsWith("tile/") || body.length < 8)
        throw new Error(`Invalid native display tile frame: ${key}`);
      const features = new DataView(
        body.buffer,
        body.byteOffset,
        body.byteLength,
      ).getUint32(4, true);
      await options.onTile(key, body, features);
    }

    const [{ code }] = await Promise.all([exited, stderr]);
    options.signal.throwIfAborted();
    if (code !== 0 || !metadata)
      throw await diagnostics.failure("Native display tiler");
    return metadata;
  } finally {
    options.signal.removeEventListener("abort", kill);
    kill();
    await stderr.catch(() => {});
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/** Stream complete TIL2 display tiles directly from the native Rust tiler into
 * StreamWriter without BlockSpool, temp JSON, or double-gzipping. */
export async function streamNativeDisplayTiles(options: {
  sourcePath: string;
  selection: PackageSelection;
  writer: BlockWriter;
  workDir: string;
  signal: AbortSignal;
  progress: (message: string) => void;
  workers?: number;
}): Promise<NativeTileMetadata> {
  const workers = compilerWorkers(options.workers ?? 1);
  return runNativeDisplayTiler({
    sourcePath: options.sourcePath,
    selection: options.selection,
    workDir: options.workDir,
    mode: "stream",
    startCursor: 0,
    workers,
    countBuildingHeights: options.selection.layers.includes("buildings"),
    signal: options.signal,
    progress: options.progress,
    onTile: async (key, bytes, features) => {
      if (features > 0) await options.writer.add({ key, bytes, features });
    },
  });
}

/** Resumable batch-fragment tiling backed by the native Rust display tiler.
 * Supports both disk-backed and in-memory SQLite sources with durable (cell, rowid) cursors. */
export async function partitionTiles(
  source: Database,
  spool: BlockSpool,
  selection: PackageSelection,
  signal: AbortSignal,
  progress: (message: string) => void,
  workers = 1,
): Promise<NativeTileMetadata> {
  const resolvedWorkers = compilerWorkers(workers);
  const startCursor = spool.cursor,
    stride = 2 ** 32;
  const total = source
    .query<{ n: number }, []>("SELECT count(*) AS n FROM features")
    .get()!.n;
  const scannedStart = startCursor
    ? source
        .query<
          { n: number },
          [number, number, number]
        >("SELECT count(*) AS n FROM features WHERE cell<? OR (cell=? AND rowid<=?)")
        .get(
          Math.floor(startCursor / stride),
          Math.floor(startCursor / stride),
          startCursor % stride,
        )!.n
    : 0;
  const report = measuredProgress(
    progress,
    "display-geometry",
    `Generating display tiles (${resolvedWorkers} workers; source objects)`,
    total,
    "objects",
    scannedStart,
  );

  const workDir = dirname(spool.path);
  let tempSource: string | undefined;
  let sourcePath = source.filename;
  if (!sourcePath || sourcePath === ":memory:") {
    tempSource = join(
      workDir,
      `memory-source-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
    );
    await Bun.write(tempSource, source.serialize());
    sourcePath = tempSource;
  }

  let inTx = false;
  const ensureTx = () => {
    if (!inTx) {
      spool.begin();
      inTx = true;
    }
  };
  try {
    const metadata = await runNativeDisplayTiler({
      sourcePath,
      selection,
      workDir,
      mode: "batches",
      startCursor,
      workers: resolvedWorkers,
      countBuildingHeights: selection.layers.includes("buildings"),
      signal,
      progress,
      onTile: (key, bytes) => {
        ensureTx();
        spool.add(key, bytes);
      },
      onBatch: (batch) => {
        ensureTx();
        spool.checkpoint(batch.cursor);
        inTx = false;
        report(batch.scanned, true);
      },
    });
    if (inTx) {
      spool.checkpoint(metadata.cursor);
      inTx = false;
    }
    report(metadata.scanned);
    return metadata;
  } catch (error) {
    if (inTx) {
      try {
        spool.db.run("ROLLBACK");
      } catch {}
    }
    throw error;
  } finally {
    if (tempSource) await rm(tempSource, { force: true });
  }
}
