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
import type { InputBlock } from "../../format/src/writer";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAX_TILE_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_ACK_WINDOW_BYTES = 16 * 1024 * 1024;
const MAX_ACK_CREDITS = 16;

export type DisplayTileFormat = "til2" | "til3";
export type DisplayTileCompress = "zstd" | "none";
export interface DisplayTilePackConfig {
  minZoom: number;
  packSize: 4 | 8;
}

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
  tileFormat?: DisplayTileFormat;
  codec?: DisplayTileCompress;
  tilePack?: DisplayTilePackConfig | null;
}

function popcountBigInt(v: bigint): number {
  let n = v;
  let c = 0;
  while (n !== 0n) {
    n &= n - 1n;
    c += 1;
  }
  return c;
}

function parseTileFramePayload(
  key: string,
  body: Uint8Array,
): {
  bytes: Uint8Array;
  features: number;
  codec?: "zstd";
  rawLength?: number;
} {
  if (body.length < 8) {
    throw new Error(`Invalid native display tile frame: ${key}`);
  }
  const m0 = body[0]!,
    m1 = body[1]!,
    m2 = body[2]!,
    m3 = body[3]!;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);

  // "ZST1" pre-compressed envelope: [ZST1:4][features:u32][rawLength:u32][zstdBytes...]
  if (m0 === 0x5a && m1 === 0x53 && m2 === 0x54 && m3 === 0x31) {
    if (body.length < 16) {
      throw new Error(`Truncated ZST1 display tile frame: ${key}`);
    }
    const features = view.getUint32(4, true);
    const rawLength = view.getUint32(8, true);
    const payload = body.subarray(12);
    if (
      payload[0] !== 0x28 ||
      payload[1] !== 0xb5 ||
      payload[2] !== 0x2f ||
      payload[3] !== 0xfd
    ) {
      throw new Error(`Invalid zstd magic inside ZST1 frame: ${key}`);
    }
    return { bytes: payload, features, codec: "zstd", rawLength };
  }

  // "TIL1" / "TIL2": [magic:4][features:u32][...]
  if (
    m0 === 0x54 &&
    m1 === 0x49 &&
    m2 === 0x4c &&
    (m3 === 0x31 || m3 === 0x32)
  ) {
    return { bytes: body, features: view.getUint32(4, true) };
  }

  // "TIL3": [TIL3:4][flags:u16][features:u32][...]
  if (m0 === 0x54 && m1 === 0x49 && m2 === 0x4c && m3 === 0x33) {
    if (body.length < 10) {
      throw new Error(`Truncated TIL3 display tile frame: ${key}`);
    }
    const flags = view.getUint16(4, true);
    if ((flags & ~0x0003) !== 0) {
      throw new Error(`Unsupported TIL3 flags in frame: ${key}`);
    }
    return { bytes: body, features: view.getUint32(6, true) };
  }

  // "TPK1": [TPK1:4][pack_size:u8][mask:u16|u64][lengths:u32*N][payloads...]
  if (m0 === 0x54 && m1 === 0x50 && m2 === 0x4b && m3 === 0x31) {
    const packSize = body[4]!;
    if (packSize !== 4 && packSize !== 8) {
      throw new Error(`Unsupported TPK1 packSize ${packSize} in frame: ${key}`);
    }
    const maskBytes = packSize === 4 ? 2 : 8;
    if (body.length < 5 + maskBytes) {
      throw new Error(`Truncated TPK1 header: ${key}`);
    }
    const mask =
      packSize === 4
        ? BigInt(view.getUint16(5, true))
        : view.getBigUint64(5, true);
    if (mask === 0n) {
      throw new Error(`Empty TPK1 presence_mask: ${key}`);
    }
    const tileCount = popcountBigInt(mask);
    let pos = 5 + maskBytes;
    if (pos + tileCount * 4 > body.length) {
      throw new Error(`Truncated TPK1 lengths: ${key}`);
    }
    const lengths: number[] = [];
    for (let i = 0; i < tileCount; i++) {
      lengths.push(view.getUint32(pos, true));
      pos += 4;
    }
    let features = 0;
    for (const len of lengths) {
      if (pos + len > body.length) {
        throw new Error(`Truncated TPK1 payload: ${key}`);
      }
      const tileSlice = body.subarray(pos, pos + len);
      const parsed = parseTileFramePayload(key, tileSlice);
      if (parsed.codec) {
        throw new Error(`Nested compressed frame inside TPK1: ${key}`);
      }
      features += parsed.features;
      pos += len;
    }
    if (pos !== body.length) {
      throw new Error(`Trailing bytes in TPK1 frame: ${key}`);
    }
    return { bytes: body, features };
  }

  throw new Error(`Unsupported display tile magic in frame: ${key}`);
}

/** Consume a native display-tiles framed stream with explicit producer ACK flow control.
 * Supports TIL2, TIL3, TPK1 (4x4 / 8x8), and ZST1 (zstd L6) frames without relaxing
 * the bounded 4x4 MiB sliding credit-window protocol. */
export async function consumeDisplayTileStream(options: {
  chunks: AsyncIterable<Uint8Array>;
  signal: AbortSignal;
  onTile: (
    key: string,
    bytes: Uint8Array,
    features: number,
    codec?: "zstd",
    rawLength?: number,
  ) => Promise<void> | void;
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
    const parsed = parseTileFramePayload(key, body);
    if (protocol) pending += frameBytes;
    tiles += 1;
    await options.onTile(
      key,
      parsed.bytes,
      parsed.features,
      parsed.codec,
      parsed.rawLength,
    );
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
  tileFormat?: DisplayTileFormat;
  tilePack?: DisplayTilePackConfig | false;
  compress?: DisplayTileCompress;
  signal: AbortSignal;
  progress: (message: string) => void;
  onTile: (
    key: string,
    bytes: Uint8Array,
    features: number,
    codec?: "zstd",
    rawLength?: number,
  ) => Promise<void> | void;
  onBatch?: (batch: { cursor: number; scanned: number }) => Promise<void> | void;
}): Promise<NativeTileMetadata> {
  options.signal.throwIfAborted();
  const binary = await ensureNativeBinary("display-tiles", {
    signal: options.signal,
    progress: options.progress,
  });
  const tmpDir = await mkdtemp(join(options.workDir, "display-tiles-"));
  const configPath = join(tmpDir, "config.json");
  const config: Record<string, unknown> = {
    polygon: options.selection.polygon,
    minZoom: options.selection.minZoom,
    maxZoom: options.selection.maxZoom,
    layers: options.selection.layers,
    workers: options.workers,
    startCursor: options.startCursor,
    mode: options.mode,
    scratchDir: tmpDir,
    countBuildingHeights: options.countBuildingHeights,
  };
  if (options.tileFormat !== undefined) config.tileFormat = options.tileFormat;
  if (options.tilePack === false) {
    config.tilePackSize = 0;
  } else if (options.tilePack !== undefined) {
    config.tilePackMinZoom = options.tilePack.minZoom;
    config.tilePackSize = options.tilePack.packSize;
  }
  if (options.compress !== undefined) config.compress = options.compress;
  await Bun.write(configPath, JSON.stringify(config));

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

/** Stream complete display tiles (`TIL3` + `TPK1` 4x4 packs at z14-16 + `zstd` L6 by default)
 * directly from the native Rust tiler into StreamWriter without BlockSpool or temp JSON. */
export async function streamNativeDisplayTiles(options: {
  sourcePath: string;
  selection: PackageSelection;
  writer: BlockWriter;
  workDir: string;
  signal: AbortSignal;
  progress: (message: string) => void;
  workers?: number;
  tileFormat?: DisplayTileFormat;
  tilePack?: DisplayTilePackConfig | false;
  compress?: DisplayTileCompress;
}): Promise<NativeTileMetadata> {
  const workers = compilerWorkers(options.workers ?? 1);
  const tileFormat: DisplayTileFormat = options.tileFormat ?? "til3";
  const tilePack: DisplayTilePackConfig | false =
    options.tilePack !== undefined
      ? options.tilePack
      : tileFormat === "til3"
        ? { minZoom: 14, packSize: 4 }
        : false;
  const compress: DisplayTileCompress =
    options.compress ?? (tileFormat === "til3" ? "zstd" : "none");
  return runNativeDisplayTiler({
    sourcePath: options.sourcePath,
    selection: options.selection,
    workDir: options.workDir,
    mode: "stream",
    startCursor: 0,
    workers,
    countBuildingHeights: options.selection.layers.includes("buildings"),
    tileFormat,
    tilePack,
    compress,
    signal: options.signal,
    progress: options.progress,
    onTile: async (key, bytes, features, codec, rawLength) => {
      if (features > 0) {
        const block: InputBlock = codec
          ? {
              key,
              bytes,
              features,
              codec: codec as InputBlock["codec"],
              rawLength,
            }
          : { key, bytes, features };
        await options.writer.add(block);
      }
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
      tileFormat: "til2",
      tilePack: false,
      compress: "none",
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
