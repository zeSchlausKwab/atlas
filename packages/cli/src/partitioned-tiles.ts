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
const MAX_ACK_WINDOW_BYTES = 16 * 1024 * 1024;
const MAX_ACK_CREDITS = 16;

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

/** Consume a native display-tiles framed stream with explicit producer ACK flow control.
 * Acknowledgments are only emitted after preceding tile/batch callbacks finish so Bun's
 * child-process stdout pipe cannot accumulate gigabytes of unconsumed frames in JS memory. */
export async function consumeDisplayTileStream(options: {
  chunks: AsyncIterable<Uint8Array>;
  signal: AbortSignal;
  onTile: (key: string, bytes: Uint8Array, features: number) => Promise<void> | void;
  onBatch?: (batch: { cursor: number; scanned: number }) => Promise<void> | void;
  acknowledge?: () => Promise<void>;
  requireAck?: boolean;
  truncated?: (detail: {
    position: number;
    lastKey: string;
    tiles: number;
  }) => Promise<Error> | Error;
}): Promise<NativeTileMetadata> {
  const iterator = options.chunks[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  let buffer: Uint8Array = new Uint8Array(0);
  let offset = 0;
  let position = 0;
  let lastKey = "start";
  let tiles = 0;

  const makeTruncated = async () => {
    if (options.truncated) {
      return await options.truncated({ position, lastKey, tiles });
    }
    return new Error(
      `Truncated native display tile stream at byte ${position} after ${lastKey} (${tiles} tiles)`,
    );
  };

  async function take(n: number, eof = false): Promise<Uint8Array | null> {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      options.signal.throwIfAborted();
      if (offset === buffer.length) {
        const next = await iterator.next();
        if (next.done) {
          if (eof && at === 0) return null;
          throw await makeTruncated();
        }
        buffer = next.value;
        offset = 0;
      }
      const len = Math.min(n - at, buffer.length - offset);
      out.set(buffer.subarray(offset, offset + len), at);
      offset += len;
      at += len;
      position += len;
    }
    return out;
  }

  let protocol = false;
  let windowBytes = MAX_ACK_WINDOW_BYTES;
  let pending = 0;
  let metadata: NativeTileMetadata | undefined;

  while (true) {
    const header = await take(8, true);
    if (!header) break;
    const view = new DataView(header.buffer);
    const kl = view.getUint32(0, true);
    const len = view.getUint32(4, true);
    if (!kl || kl > 256 || len > MAX_TILE_FRAME_BYTES) {
      throw new Error(
        `Invalid display tile frame at byte ${position - 8} after ${lastKey}: key ${kl} bytes, payload ${len} bytes`,
      );
    }
    const key = decoder.decode((await take(kl))!);
    lastKey = key;

    if (options.requireAck && !protocol && key !== "protocol") {
      throw new Error(
        "Native display tiler lacks acknowledged output; rebuild display-tiles",
      );
    }
    if (
      (key === "protocol" && len > 1024) ||
      (key === "metadata" && len > 64 * 1024)
    ) {
      throw new Error(`Oversized display tile ${key} frame`);
    }

    const body = (await take(len))!;

    if (key === "protocol") {
      const p = JSON.parse(decoder.decode(body)) as {
        version?: number;
        windowBytes?: number;
        credits?: number;
      };
      const valid =
        p.version === 1 &&
        Number.isInteger(p.windowBytes) &&
        p.windowBytes! >= 1 &&
        p.windowBytes! <= MAX_ACK_WINDOW_BYTES &&
        Number.isInteger(p.credits) &&
        p.credits! >= 1 &&
        p.credits! <= MAX_ACK_CREDITS;
      if (protocol || !valid) {
        throw new Error("Unsupported display tile output protocol");
      }
      windowBytes = p.windowBytes!;
      protocol = true;
      continue;
    }

    if (key === "ack") {
      if (len || !protocol || !pending || metadata) {
        throw new Error("Invalid display tile output acknowledgment request");
      }
      options.signal.throwIfAborted();
      await options.acknowledge?.();
      pending = 0;
      continue;
    }

    if (key === "metadata") {
      if (metadata || (protocol && pending)) {
        throw new Error("Invalid display tile output metadata order");
      }
      metadata = JSON.parse(decoder.decode(body)) as NativeTileMetadata;
      continue;
    }

    if (metadata) {
      throw new Error(`Unexpected display tile frame after metadata: ${key}`);
    }

    const frameBytes = 8 + kl + len;
    if (protocol && pending && pending + frameBytes > windowBytes) {
      throw new Error(
        "Native display tiler exceeded its acknowledged output window",
      );
    }

    if (key === "batch") {
      const batch = JSON.parse(decoder.decode(body)) as {
        cursor: number;
        scanned: number;
      };
      if (protocol) pending += frameBytes;
      await options.onBatch?.(batch);
      options.signal.throwIfAborted();
      continue;
    }

    if (!key.startsWith("tile/") || body.length < 8) {
      throw new Error(`Invalid native display tile frame: ${key}`);
    }
    const features = new DataView(
      body.buffer,
      body.byteOffset,
      body.byteLength,
    ).getUint32(4, true);
    if (protocol) pending += frameBytes;
    tiles += 1;
    await options.onTile(key, body, features);
  }

  if ((options.requireAck && !protocol) || !metadata || (protocol && pending)) {
    throw await makeTruncated();
  }
  return metadata;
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
    env: {
      ...process.env,
      TMPDIR: tmpDir,
      ATLAS_DISPLAY_OUTPUT_ACK: "1",
    },
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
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
  // Pipe errors are reported by the awaited write callback, including cancellation.
  child.stdin!.on("error", () => {});

  try {
    const metadata = await consumeDisplayTileStream({
      chunks: child.stdout!,
      signal: options.signal,
      onTile: options.onTile,
      onBatch: options.onBatch,
      requireAck: true,
      acknowledge: () =>
        new Promise<void>((resolve, reject) => {
          child.stdin!.write(Uint8Array.of(1), (error) =>
            error ? reject(error) : resolve(),
          );
        }),
      truncated: async ({ position, lastKey, tiles }) => {
        const exit = await exited;
        options.signal.throwIfAborted();
        if (exit.code !== 0) {
          return await diagnostics.failure("Native display tiler");
        }
        return new Error(
          `Truncated native display tile stream at byte ${position} after ${lastKey} (${tiles} tiles)`,
        );
      },
    });

    const [{ code }] = await Promise.all([exited, stderr]);
    options.signal.throwIfAborted();
    if (code !== 0)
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
