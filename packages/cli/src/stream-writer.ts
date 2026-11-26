import { Database, type Statement } from "bun:sqlite";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import {
  describeBlock,
  encodeFooter,
  type InputBlock,
} from "../../format/src/writer";
import {
  HEADER_SIZE,
  INDEX_PAGE_SIZE,
  pageKey,
  spatialAddress,
  type Block,
  type IndexPage,
  type Manifest,
} from "../../format/src/index";

export interface BlockWriter {
  add(input: InputBlock): Promise<void>;
}

async function writeAll(file: FileHandle, bytes: Uint8Array, at: number) {
  for (let n = 0; n < bytes.length; ) {
    const written = (await file.write(bytes, n, bytes.length - n, at + n))
      .bytesWritten;
    if (!written) throw new Error("Archive write made no progress");
    n += written;
  }
}

/** Single-pass v3 streaming writer: payload starts at offset 32 (HEADER_SIZE),
 * followed by gzipped directory pages and gzipped root index footer, finishing
 * with a single 32-byte header write at offset 0 (zero 64 MiB reserve, zero rewrite). */
export class StreamWriter implements BlockWriter {
  private db!: Database;
  private insertBlock!: Statement;
  private file!: FileHandle;
  private length = 0;
  private count = 0;
  private pending = new Uint8Array(4 * 1024 ** 2);
  private pendingLength = 0;
  private async flush() {
    if (!this.pendingLength) return;
    await writeAll(
      this.file,
      this.pending.subarray(0, this.pendingLength),
      HEADER_SIZE + this.length - this.pendingLength,
    );
    this.pendingLength = 0;
  }
  private async append(bytes: Uint8Array) {
    if (this.pendingLength + bytes.length > this.pending.length)
      await this.flush();
    if (bytes.length >= this.pending.length)
      await writeAll(this.file, bytes, HEADER_SIZE + this.length);
    else {
      this.pending.set(bytes, this.pendingLength);
      this.pendingLength += bytes.length;
    }
    this.length += bytes.length;
  }
  constructor(
    readonly output: string,
    readonly maxBytes: number,
    readonly directoryPath = output + ".directory.part",
  ) {}
  get bytesWritten() {
    return this.length;
  }
  hasPrefix(prefix: string) {
    return !!this.db
      .query("SELECT 1 FROM blocks WHERE substr(key,1,?)=? LIMIT 1")
      .get(prefix.length, prefix);
  }
  has(key: string) {
    return !!this.db.query("SELECT 1 FROM blocks WHERE key=?").get(key);
  }
  featureCount(prefix: string) {
    return this.db
      .query<
        { n: number },
        [string]
      >("SELECT coalesce(sum(json_extract(metadata,'$.features')),0) AS n FROM blocks WHERE key LIKE ?")
      .get(prefix + "%")!.n;
  }
  get blockCount() {
    return this.count;
  }
  async open() {
    await rm(this.directoryPath, { force: true });
    this.db = new Database(this.directoryPath);
    this.db
      .run(`PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA temp_store=FILE; PRAGMA cache_size=-16384;
      CREATE TABLE blocks(key TEXT PRIMARY KEY, page TEXT NOT NULL, metadata TEXT NOT NULL) WITHOUT ROWID;
      CREATE INDEX by_page ON blocks(page,key); BEGIN;`);
    this.insertBlock = this.db.query("INSERT INTO blocks VALUES(?,?,?)");
    this.file = await open(this.output + ".payload.part", "w+");
    return this;
  }
  async add(
    input: InputBlock,
    {
      compress = true,
      expectedHash,
    }: { compress?: boolean; expectedHash?: string } = {},
  ) {
    const zipped =
      input.codec || !compress
        ? input.bytes
        : Bun.gzipSync(input.bytes as Uint8Array<ArrayBuffer>);
    const stored =
      zipped.length < input.bytes.length
        ? {
            ...input,
            bytes: zipped,
            codec: "gzip" as const,
            rawLength: input.bytes.length,
          }
        : input;
    if (HEADER_SIZE + this.length + stored.bytes.length > this.maxBytes)
      throw new Error("Package exceeds output budget");
    const a = spatialAddress(input.key);
    const b = await describeBlock(
      a && input.key.startsWith("tile/")
        ? { ...stored, z: a.z, x: a.x, y: a.y }
        : stored,
      this.length,
    );
    if (expectedHash !== undefined && b.hash !== expectedHash)
      throw new Error(`Integrity check failed while copying: ${input.key}`);
    const page = a
      ? pageKey(
          a.prefix,
          a.z,
          Math.floor(a.x / INDEX_PAGE_SIZE),
          Math.floor(a.y / INDEX_PAGE_SIZE),
        )
      : "";
    this.insertBlock.run(b.key, page, JSON.stringify(b));
    await this.append(stored.bytes);
    if (++this.count % 10000 === 0) this.db.run("COMMIT; BEGIN;");
  }
  async finish(
    manifest: Omit<Manifest, "snapshot">,
    beforeCopy?: (bytes: number) => Promise<void>,
    progress?: (
      stage: "directory" | "payload",
      completed: number,
      total: number,
    ) => void,
  ) {
    this.db.run("COMMIT");
    const pages: IndexPage[] = [],
      root: Block[] = [];
    for (const row of this.db
      .query<
        { metadata: string },
        []
      >("SELECT metadata FROM blocks WHERE page='' ORDER BY key")
      .iterate()) {
      root.push(JSON.parse(row.metadata));
      if (root.length > 100000)
        throw new Error("Too many unpaged archive records");
    }
    const groups = this.db.query<{ page: string }, []>(
      "SELECT DISTINCT page FROM blocks WHERE page<>'' ORDER BY page",
    );
    const pageTotal = progress
      ? this.db
          .query<
            { n: number },
            []
          >("SELECT count(DISTINCT page) AS n FROM blocks WHERE page<>''")
          .get()!.n
      : 0;
    progress?.("directory", 0, pageTotal);
    const pageQuery = this.db.query<{ metadata: string }, [string]>(
      "SELECT metadata FROM blocks WHERE page=? ORDER BY key",
    );
    const encoder = new TextEncoder();
    for (const { page } of groups.iterate()) {
      const blocks: Block[] = [];
      for (const row of pageQuery.iterate(page)) {
        blocks.push(JSON.parse(row.metadata));
        if (blocks.length > INDEX_PAGE_SIZE ** 2)
          throw new Error("Directory leaf exceeds its grid");
      }
      blocks.sort((a, b) => a.offset - b.offset);
      const a = spatialAddress(blocks[0]!.key)!;
      const raw = encoder.encode(JSON.stringify(blocks));
      const bytes = Bun.gzipSync(raw);
      pages.push({
        ...(await describeBlock(
          { key: page, bytes, codec: "gzip", rawLength: raw.length },
          this.length,
        )),
        z: a.z,
        x: Math.floor(a.x / INDEX_PAGE_SIZE),
        y: Math.floor(a.y / INDEX_PAGE_SIZE),
        count: blocks.length,
        prefix: a.prefix,
      });
      await this.append(bytes);
      progress?.("directory", pages.length, pageTotal);
      if (pages.length > 180000 || HEADER_SIZE + this.length > this.maxBytes)
        throw new Error("Archive directory/output budget exceeded");
    }
    root.sort((a, b) => a.offset - b.offset);
    const { header, index, fileLength } = await encodeFooter(
      manifest,
      root,
      pages,
      this.length,
    );
    if (fileLength > this.maxBytes)
      throw new Error("Package exceeds output budget");
    await beforeCopy?.(fileLength);
    await this.append(index);
    await this.flush();
    await writeAll(this.file, header, 0);
    await this.file.truncate(fileLength);
    await this.file.sync();
    await this.file.close();
    progress?.("payload", fileLength, fileLength);
    await rename(this.output + ".payload.part", this.output);
    this.db.close();
    await rm(this.directoryPath);
    return fileLength;
  }
  async abort() {
    await this.file?.close().catch(() => {});
    this.db?.close();
    await rm(this.directoryPath, { force: true });
    for (const suffix of [".part", ".payload.part"])
      await rm(this.output + suffix, { force: true });
  }
}
