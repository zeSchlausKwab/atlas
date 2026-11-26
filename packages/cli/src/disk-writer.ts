import { open, rename, rm, type FileHandle } from "node:fs/promises";
import {
  describeBlock,
  encodePagedFooter,
  type InputBlock,
} from "../../format/src/writer";
import {
  HEADER_SIZE,
  spatialAddress,
  type Block,
  type Manifest,
} from "../../format/src/index";

async function writeAll(file: FileHandle, bytes: Uint8Array, at: number) {
  for (let n = 0; n < bytes.length; ) {
    const written = (await file.write(bytes, n, bytes.length - n, at + n))
      .bytesWritten;
    if (!written) throw new Error("Archive write made no progress");
    n += written;
  }
}

/** Single-pass v3 disk writer: writes payload directly from offset 32, appends directory pages + compressed footer,
 * writes the 32-byte header at offset 0, and publishes by atomic rename after the budget check. */
export class DiskWriter {
  readonly blocks: Block[] = [];
  private length = 0;
  private file!: FileHandle;
  private keys = new Set<string>();
  constructor(
    readonly output: string,
    readonly maxBytes: number,
  ) {}
  get bytesWritten() {
    return this.length;
  }
  async abort() {
    await this.file?.close().catch(() => {});
    await rm(`${this.output}.payload.part`, { force: true });
    await rm(`${this.output}.part`, { force: true });
  }
  async open() {
    this.file = await open(`${this.output}.part`, "w+");
    return this;
  }
  async add(input: InputBlock) {
    if (this.keys.has(input.key))
      throw new Error(`Duplicate block ${input.key}`);
    this.keys.add(input.key);
    const zipped = input.codec
      ? input.bytes
      : Bun.gzipSync(input.bytes as Uint8Array<ArrayBuffer>);
    const stored: InputBlock =
      zipped.length < input.bytes.length
        ? {
            ...input,
            bytes: zipped,
            codec: "gzip",
            rawLength: input.bytes.length,
          }
        : input;
    if (HEADER_SIZE + this.length + stored.bytes.length > this.maxBytes)
      throw new Error("Package exceeds --max-bytes budget");
    const a = spatialAddress(input.key);
    this.blocks.push(
      await describeBlock(
        a && input.key.startsWith("tile/")
          ? { ...stored, z: a.z, x: a.x, y: a.y }
          : stored,
        this.length,
      ),
    );
    await writeAll(this.file, stored.bytes, HEADER_SIZE + this.length);
    this.length += stored.bytes.length;
  }
  async finish(manifest: Omit<Manifest, "snapshot">) {
    try {
      const { header, pages, index, fileLength } = await encodePagedFooter(
        manifest,
        this.blocks,
        this.length,
      );
      if (fileLength > this.maxBytes)
        throw new Error("Package exceeds --max-bytes budget");
      let at = HEADER_SIZE + this.length;
      for (const page of pages) {
        await writeAll(this.file, page, at);
        at += page.length;
      }
      await writeAll(this.file, index, at);
      await writeAll(this.file, header, 0);
      await this.file.truncate(fileLength);
      await this.file.sync();
      await this.file.close();
      await rename(`${this.output}.part`, this.output);
      return fileLength;
    } catch (error) {
      await this.abort();
      throw error;
    }
  }
}
