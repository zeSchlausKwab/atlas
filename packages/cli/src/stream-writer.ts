import { Database, type Statement } from "bun:sqlite";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import {
  describeBlock,
  encodeFooter,
  type InputBlock,
} from "../../format/src/writer";
import { familyCatalog, type DataFamilyV4 } from "../../format/src/families";
import {
  HEADER_SIZE,
  INDEX_PAGE_SIZE,
  pageKey,
  spatialAddress,
  type Block,
  type IndexPage,
  type Manifest,
} from "../../format/src/index";
import {
  NON_SPATIAL_PAGE_SIZE,
  PAGE_KIND_ROOT,
  PAGE_KIND_SPATIAL,
  PAGE_KIND_SPATIAL_PACKED,
  bytesToHex,
  compareUtf8,
  computeFamilyMerkleRoot,
  computeLeafHash,
  computePageContentHash,
  encodeFam1,
  encodePag1,
  hexToBytes,
  sha256Raw,
  type Fam1PageRef,
  type Pag1Entry,
} from "../../format/src/merkle";
import { DEFAULT_ZSTD_LEVEL, zstdCompress } from "../../format/src/zstd";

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

/** Single-pass v4 streaming writer: payload starts at offset 32 (HEADER_SIZE),
 * followed by zstd-compressed HTTPS directory pages, contiguous per-family
 * `PAG1` + `FAM1` Merkle blobs, and zstd-compressed root index footer,
 * finishing with a single 32-byte header write at offset 0. */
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
    const compressed =
      input.codec || !compress
        ? input.bytes
        : zstdCompress(input.bytes, DEFAULT_ZSTD_LEVEL);
    const stored: InputBlock =
      !input.codec && compress && compressed.length < input.bytes.length
        ? {
            ...input,
            bytes: compressed,
            codec: "zstd" as const,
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
      // blocks come out of SQLite in UTF-8 binary key order for Merkle hashing.
      const leafHashes: Uint8Array[] = [];
      for (const b of blocks) {
        leafHashes.push(
          await computeLeafHash({
            key: b.key,
            codec: b.codec,
            rawLength: b.rawLength,
            storedLength: b.length,
            hash: b.hash,
          }),
        );
      }
      const merkleHash = bytesToHex(
        await computePageContentHash(page, leafHashes),
      );
      blocks.sort((a, b) => a.offset - b.offset);
      const a = spatialAddress(blocks[0]!.key)!;
      const raw = encoder.encode(JSON.stringify(blocks));
      const bytes = zstdCompress(raw, DEFAULT_ZSTD_LEVEL);
      pages.push({
        ...(await describeBlock(
          { key: page, bytes, codec: "zstd", rawLength: raw.length },
          this.length,
        )),
        z: a.z,
        x: Math.floor(a.x / INDEX_PAGE_SIZE),
        y: Math.floor(a.y / INDEX_PAGE_SIZE),
        count: blocks.length,
        prefix: a.prefix,
        merkleHash,
      });
      await this.append(bytes);
      progress?.("directory", pages.length, pageTotal);
      if (pages.length > 180000 || HEADER_SIZE + this.length > this.maxBytes)
        throw new Error("Archive directory/output budget exceeded");
    }

    // Emit streaming per-family PAG1 + FAM1 Merkle directory blobs (offset-free, zstd L6).
    const familiesV4: DataFamilyV4[] = [];
    const familySpatialPages = this.db.query<
      { page: string },
      [string, string]
    >(
      "SELECT DISTINCT page FROM blocks WHERE page >= ? AND page < ? ORDER BY page",
    );
    const catalog = familyCatalog(manifest);
    for (const fam of catalog) {
      const pageRefs: Fam1PageRef[] = [];
      let totalBytes = 0;
      let totalBlocks = 0;
      let minPackedZoom = Infinity;

      const emitPag1 = async (
        pKey: string,
        pageKind: 0 | 1 | 2,
        entries: Pag1Entry[],
        coords?: { z: number; px: number; py: number },
      ) => {
        entries.sort((a, b) => compareUtf8(a.key, b.key));
        const leaves: Uint8Array[] = [];
        for (const e of entries) {
          leaves.push(
            await computeLeafHash({
              key: e.key,
              codec: e.codec,
              rawLength: e.rawLength,
              storedLength: e.storedLength,
              hash: e.hash,
            }),
          );
        }
        const pageContentHash = bytesToHex(
          await computePageContentHash(pKey, leaves),
        );
        const rawPag1 = encodePag1({ pageKey: pKey, entries });
        const storedPag1 = zstdCompress(rawPag1, DEFAULT_ZSTD_LEVEL);
        if (HEADER_SIZE + this.length + storedPag1.byteLength > this.maxBytes)
          throw new Error("Package exceeds output budget");
        const pageBlobHash = bytesToHex(await sha256Raw(storedPag1));
        await this.append(storedPag1);
        pageRefs.push({
          pageKey: pKey,
          pageKind,
          ...(coords ? coords : {}),
          pageCodec: "zstd",
          blockCount: entries.length,
          pageBlobLength: storedPag1.byteLength,
          pageRawLength: rawPag1.byteLength,
          pageBlobHash,
          pageContentHash,
        });
      };

      // 1. Stream spatial pages ("index/..." always sorts before "root/..." in UTF-8 order).
      const pStart = `index/${fam.blockPrefix}`;
      const pEnd = pStart.slice(0, -1) + "0"; // '/' (0x2f) + 1 === '0' (0x30)
      for (const { page } of familySpatialPages.iterate(pStart, pEnd)) {
        const entries: Pag1Entry[] = [];
        let firstAddr: ReturnType<typeof spatialAddress> = null;
        for (const row of pageQuery.iterate(page)) {
          const b = JSON.parse(row.metadata) as Block;
          if (!firstAddr) firstAddr = spatialAddress(b.key);
          totalBytes += b.length;
          totalBlocks++;
          entries.push({
            key: b.key,
            ...(b.codec ? { codec: b.codec } : {}),
            storedLength: b.length,
            rawLength: b.codec ? b.rawLength! : b.length,
            features: b.features,
            ...(b.z !== undefined ? { z: b.z, x: b.x, y: b.y } : {}),
            hash: b.hash,
          });
        }
        if (!entries.length || !firstAddr) continue;
        if (firstAddr.packed && firstAddr.z < minPackedZoom)
          minPackedZoom = firstAddr.z;
        await emitPag1(
          page,
          firstAddr.packed ? PAGE_KIND_SPATIAL_PACKED : PAGE_KIND_SPATIAL,
          entries,
          {
            z: firstAddr.z,
            px: Math.floor(firstAddr.x / INDEX_PAGE_SIZE),
            py: Math.floor(firstAddr.y / INDEX_PAGE_SIZE),
          },
        );
      }

      // 2. Non-spatial root blocks belonging to this family (chunked at 256, UTF-8 pageKey sorted).
      const famRootBlocks = root
        .filter((b) => b.key.startsWith(fam.blockPrefix))
        .sort((a, b) => compareUtf8(a.key, b.key));
      const rootPages: Array<{ pageKey: string; entries: Pag1Entry[] }> = [];
      for (let i = 0; i < famRootBlocks.length; i += NON_SPATIAL_PAGE_SIZE) {
        const slice = famRootBlocks.slice(i, i + NON_SPATIAL_PAGE_SIZE);
        const pageIdx = Math.floor(i / NON_SPATIAL_PAGE_SIZE);
        const entries: Pag1Entry[] = slice.map((b) => {
          totalBytes += b.length;
          totalBlocks++;
          return {
            key: b.key,
            ...(b.codec ? { codec: b.codec } : {}),
            storedLength: b.length,
            rawLength: b.codec ? b.rawLength! : b.length,
            features: b.features,
            ...(b.z !== undefined ? { z: b.z, x: b.x, y: b.y } : {}),
            hash: b.hash,
          };
        });
        rootPages.push({ pageKey: `root/${fam.id}/${pageIdx}`, entries });
      }
      rootPages.sort((a, b) => compareUtf8(a.pageKey, b.pageKey));
      for (const rp of rootPages) {
        await emitPag1(rp.pageKey, PAGE_KIND_ROOT, rp.entries);
      }

      const merkleRoot = bytesToHex(
        await computeFamilyMerkleRoot(
          fam.id,
          fam.schema.id,
          fam.schema.version,
          pageRefs.map((p) => hexToBytes(p.pageContentHash)),
        ),
      );
      const tilePack =
        fam.id.startsWith("tile:") && Number.isFinite(minPackedZoom)
          ? {
              minZoom:
                manifest.tilePack?.minZoom !== undefined
                  ? Math.min(manifest.tilePack.minZoom, minPackedZoom)
                  : minPackedZoom,
              packSize: manifest.tilePack?.packSize ?? (4 as const),
            }
          : undefined;
      const rawFam1 = encodeFam1({
        familyId: fam.id,
        schemaId: fam.schema.id,
        schemaVersion: fam.schema.version,
        merkleRoot,
        totalBytes,
        totalBlocks,
        ...(tilePack ? { tilePack } : {}),
        pages: pageRefs,
      });
      const fam1Bytes = zstdCompress(rawFam1, DEFAULT_ZSTD_LEVEL);
      if (HEADER_SIZE + this.length + fam1Bytes.byteLength > this.maxBytes)
        throw new Error("Package exceeds output budget");
      const directoryRootOffset = this.length;
      const directoryRootHash = bytesToHex(await sha256Raw(fam1Bytes));
      await this.append(fam1Bytes);

      familiesV4.push({
        ...fam,
        merkleRoot,
        bytes: totalBytes,
        blockCount: totalBlocks,
        directoryRootHash,
        directoryRootOffset,
        directoryRootLength: fam1Bytes.byteLength,
        directoryRootCodec: "zstd",
        ...(tilePack ? { tilePack } : {}),
      });
    }

    root.sort((a, b) => a.offset - b.offset);
    const { header, index, fileLength } = await encodeFooter(
      manifest,
      root,
      pages,
      this.length,
      { families: familiesV4 },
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
