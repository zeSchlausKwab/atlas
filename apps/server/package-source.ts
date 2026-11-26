import { open, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import {
  HEADER_SIZE,
  MAGIC,
  decodeIndex,
  parseHeader,
} from "../../packages/format/src/index";
import type { ByteSource } from "../../packages/format/src/reader";

const MAGIC_BYTES = new TextEncoder().encode(MAGIC);
const STREAM_CHUNK_BYTES = 64 * 1024;

function fileIdentityTag(stat: BigIntStats): string {
  return `${stat.size.toString(16)}-${stat.mtimeNs.toString(16)}-${stat.ino.toString(16)}`;
}

async function readExact(
  handle: FileHandle,
  start: number,
  length: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let at = 0;
  while (at < length) {
    const { bytesRead } = await handle.read(bytes, at, length - at, start + at);
    if (!bytesRead) throw new Error("Truncated package file");
    at += bytesRead;
  }
  return bytes;
}

/** Derive an O(1) strong ETag from a v3 manifest snapshot + file identity, with
 * an O(1) file-identity fallback for non-Atlas fixtures (never full-file hashing). */
async function deriveEtag(
  handle: FileHandle,
  stat: BigIntStats,
): Promise<{ etag: string; snapshot?: string }> {
  const size = Number(stat.size);
  const identity = fileIdentityTag(stat);
  if (size >= HEADER_SIZE) {
    try {
      const headerBytes = await readExact(handle, 0, HEADER_SIZE);
      let isAtlas = true;
      for (let i = 0; i < MAGIC_BYTES.length; i++) {
        if (headerBytes[i] !== MAGIC_BYTES[i]) {
          isAtlas = false;
          break;
        }
      }
      if (isAtlas) {
        const header = parseHeader(headerBytes);
        if (header.fileLength === size) {
          const indexBytes = await readExact(
            handle,
            header.indexOffset,
            header.fileLength - header.indexOffset,
          );
          const index = await decodeIndex(header, indexBytes);
          const snapshot = index.manifest.snapshot;
          return { etag: `"v3-${snapshot}-${identity}"`, snapshot };
        }
      }
    } catch {
      // Fall back to file-identity ETag if the file is a raw test fixture or non-v3 blob.
    }
  }
  return { etag: `"f-${stat.dev.toString(16)}-${identity}"` };
}

/** A pinned inode: atomic path replacement does not change this server's snapshot. */
export class PackageSource implements ByteSource {
  private closed = false;
  private inflightStat?: Promise<void>;
  private constructor(
    private handle: FileHandle,
    private original: BigIntStats,
    readonly etag: string,
    readonly snapshot?: string,
  ) {}
  get size() {
    return Number(this.original.size);
  }
  get statMetadata(): Readonly<{
    size: bigint;
    mtimeNs: bigint;
    ino: bigint;
    dev: bigint;
  }> {
    return {
      size: this.original.size,
      mtimeNs: this.original.mtimeNs,
      ino: this.original.ino,
      dev: this.original.dev,
    };
  }
  static async open(path: string) {
    const handle = await open(path, "r");
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("Invalid package file");
      const { etag, snapshot } = await deriveEtag(handle, stat);
      const source = new PackageSource(handle, stat, etag, snapshot);
      await source.assertUnchanged();
      return source;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  async assertUnchanged(): Promise<void> {
    if (this.closed) throw new Error("Package source closed");
    if (this.inflightStat) return this.inflightStat;
    const task = (async () => {
      const stat = await this.handle.stat({ bigint: true });
      if (
        stat.size !== this.original.size ||
        stat.mtimeNs !== this.original.mtimeNs
      )
        throw new Error(
          "Package was modified in place; restart the server. Publish updates by atomic rename.",
        );
    })();
    this.inflightStat = task;
    try {
      await task;
    } finally {
      if (this.inflightStat === task) this.inflightStat = undefined;
    }
  }
  private validateRange(start: number, end: number) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > this.size
    )
      throw new Error("Invalid package range");
  }
  /** Zero-fstat chunk read against the pinned file descriptor. Only checks fstat on unexpected short read. */
  private async readPinned(start: number, end: number): Promise<Uint8Array> {
    if (this.closed) throw new Error("Package source closed");
    const bytes = new Uint8Array(end - start);
    let at = 0;
    while (at < bytes.length) {
      const { bytesRead } = await this.handle.read(
        bytes,
        at,
        bytes.length - at,
        start + at,
      );
      if (!bytesRead) {
        await this.assertUnchanged();
        throw new Error("Truncated package file");
      }
      at += bytesRead;
    }
    return bytes;
  }
  async read(start: number, end: number) {
    this.validateRange(start, end);
    await this.assertUnchanged();
    return this.readPinned(start, end);
  }
  slice(start = 0, end = this.size) {
    this.validateRange(start, end);
    let at = start;
    let checked = false;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            if (!checked) {
              checked = true;
              await this.assertUnchanged();
            }
            if (at >= end) {
              controller.close();
              return;
            }
            const next = Math.min(end, at + STREAM_CHUNK_BYTES);
            controller.enqueue(await this.readPinned(at, next));
            at = next;
          } catch (error) {
            controller.error(error);
          }
        },
      },
      { highWaterMark: 1 },
    );
  }
  async close() {
    if (!this.closed) {
      this.closed = true;
      await this.handle.close();
    }
  }
}
