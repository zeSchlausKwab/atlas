/**
 * Host-to-host ATLAS v4 Merkle delta-sync mirroring (docs/FORMAT-V4.md §6.3).
 *
 * Compares a local previous `.atlas` v4 archive's `FAM1`/`PAG1` trees and payload
 * block hashes against a remote revision's trusted `FAM1`/`PAG1` trees via a
 * pluggable `fetchBlob(sha256)` transport:
 * - Reuses unchanged `FAM1`, `PAG1`, and payload blocks locally with 0 network bytes.
 * - Fetches ONLY missing/changed blocks from the remote peer.
 * - Strictly verifies every `FAM1`, `PAG1`, and payload block SHA-256 + `merkleRoot`.
 * - Atomically writes and verifies the new immutable `.atlas` v4 archive before rename.
 */

import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { StreamWriter } from "../../cli/src/stream-writer";
import { familyCatalog, type DataFamily, type DataFamilyV4 } from "../../format/src/families";
import {
  FORMAT_VERSION,
  HEADER_SIZE,
  decodeIndex,
  parseHeader,
  sha256,
  type Block,
  type BlockCodec,
  type Manifest,
  type PackageIndex,
  type TilePackDescriptor,
} from "../../format/src/index";
import {
  compareUtf8,
  computePag1ContentHash,
  decodeFam1,
  decodePag1,
  decompressDirectoryBlob,
  verifyFam1MerkleRoot,
  type Fam1Root,
} from "../../format/src/merkle";
import {
  validateRootManifestContent,
  type RootManifestContent,
  type VerifiedRootManifest,
} from "../../format/src/root-manifest";

const HASH_RE = /^[a-f0-9]{64}$/;
const textDecoder = new TextDecoder();

async function readExact(
  handle: FileHandle,
  start: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(length);
  let at = 0;
  while (at < length) {
    const { bytesRead } = await handle.read(out, at, length - at, start + at);
    if (!bytesRead) throw new Error("Unexpected EOF reading local .atlas archive");
    at += bytesRead;
  }
  return out;
}

export interface RemoteFamilyTarget {
  /** Family ID (e.g. `"tile:roads"`, `"routing:driving"`, `"dem:glo30"`). */
  familyId: string;
  /** Trusted deterministic content Merkle root (64 lowercase hex). */
  merkleRoot: string;
  /** Trusted compressed `FAM1` root directory blob hash (64 lowercase hex). */
  directoryRootHash: string;
  /** Expected compressed `FAM1` blob length in bytes (> 0). */
  directoryRootLength: number;
  /** Compression codec of the `FAM1` blob (`"zstd"` | `"gzip"`). */
  directoryRootCodec: BlockCodec;
  /** Optional schema contract verification. */
  schema?: { id: string; version: number };
  /** Optional `TPK1` tile-pack descriptor verification. */
  tilePack?: TilePackDescriptor;
}

export interface BlobFetchContext {
  kind: "fam1" | "pag1" | "block";
  familyId: string;
  key?: string;
  expectedLength?: number;
}

/** Pluggable content-addressed blob transport (FIPS `V3_MSG_GET(sha256)`, HTTP, etc.). */
export type BlobFetcher = (
  sha256Hex: string,
  context: BlobFetchContext,
) => Promise<Uint8Array | null>;

export interface MerkleSyncProgress {
  stage: "indexing-local" | "syncing-family" | "finalizing" | "verifying";
  familyId?: string;
  reusedBlocks: number;
  fetchedBlocks: number;
  reusedBytes: number;
  fetchedBytes: number;
}

export interface MerkleSyncOptions {
  /** Optional path to a previous local `.atlas` v4 archive for local block reuse. */
  previousPath?: string;
  /** Destination path for the new immutable `.atlas` v4 archive (atomic rename on completion). */
  outputPath: string;
  /** Target archive outer manifest (`snapshot` is computed during finalization). */
  manifest: Omit<Manifest, "snapshot">;
  /** Target v4 families to mirror and verify. */
  families: readonly RemoteFamilyTarget[];
  /** Pluggable `sha256 -> bytes` remote blob fetcher. */
  fetchBlob: BlobFetcher;
  /** Maximum output archive bytes (defaults to `Number.MAX_SAFE_INTEGER`). */
  maxBytes?: number;
  /** Concurrent remote payload block fetches per batch (1..64, default `8`). */
  concurrency?: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
  /** Optional progress callback. */
  onProgress?: (progress: MerkleSyncProgress) => void;
}

export interface MerkleSyncResult {
  reusedBlocks: number;
  reusedBytes: number;
  fetchedBlocks: number;
  fetchedBytes: number;
  reusedDirectoryBlobs: number;
  reusedDirectoryBytes: number;
  fetchedDirectoryBlobs: number;
  fetchedDirectoryBytes: number;
  totalBlocks: number;
  totalBytes: number;
  snapshot: string;
  families: DataFamilyV4[];
  outputPath: string;
}

interface BlobSlice {
  fileOffset: number;
  length: number;
}

/**
 * Indexed read-only handle over a local `.atlas` v4 archive providing O(1) `sha256`
 * lookup across all `FAM1` roots, `PAG1` leaf directory pages, and payload blocks.
 */
export class V4ArchiveBlobIndex {
  private closed = false;
  private constructor(
    private readonly handle: FileHandle,
    readonly index: PackageIndex,
    readonly familiesById: ReadonlyMap<string, DataFamilyV4>,
    readonly fam1Roots: ReadonlyMap<string, Fam1Root>,
    private readonly blobs: ReadonlyMap<string, BlobSlice>,
  ) {}

  static async open(path: string): Promise<V4ArchiveBlobIndex> {
    const handle = await open(path, "r");
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size < HEADER_SIZE) {
        throw new Error(`Invalid local archive file: ${path}`);
      }
      const headerBytes = await readExact(handle, 0, HEADER_SIZE);
      const header = parseHeader(headerBytes);
      if (header.version !== FORMAT_VERSION) {
        throw new Error(
          `Expected ATLAS v4 archive for Merkle sync, got v${header.version}: ${path}`,
        );
      }
      if (header.fileLength !== st.size) {
        throw new Error(`Truncated or mismatched local v4 archive length: ${path}`);
      }
      const footerBytes = await readExact(
        handle,
        header.indexOffset,
        header.fileLength - header.indexOffset,
      );
      const index = await decodeIndex(header, footerBytes);
      const blobs = new Map<string, BlobSlice>();
      const familiesById = new Map<string, DataFamilyV4>();
      const fam1Roots = new Map<string, Fam1Root>();

      // 1. Index non-spatial root payload blocks.
      for (const b of index.blocks) {
        if (!blobs.has(b.hash)) {
          blobs.set(b.hash, {
            fileOffset: HEADER_SIZE + b.offset,
            length: b.length,
          });
        }
      }

      // 2. Index spatial payload blocks from local compressed directory pages.
      for (const page of index.pages) {
        const storedPage = await readExact(
          handle,
          HEADER_SIZE + page.offset,
          page.length,
        );
        if ((await sha256(storedPage)) !== page.hash) {
          throw new Error(`Local directory page integrity check failed: ${page.key}`);
        }
        const rawPage = await decompressDirectoryBlob(
          storedPage,
          page.codec,
          page.rawLength,
          true,
        );
        const pageBlocks = JSON.parse(textDecoder.decode(rawPage)) as Block[];
        for (const b of pageBlocks) {
          if (!blobs.has(b.hash)) {
            blobs.set(b.hash, {
              fileOffset: HEADER_SIZE + b.offset,
              length: b.length,
            });
          }
        }
      }

      // 3. Index and verify every FAM1 root + contiguous PAG1 leaf directory blobs.
      for (const fam of index.families) {
        familiesById.set(fam.id, fam);
        const fam1Offset = HEADER_SIZE + fam.directoryRootOffset;
        const fam1Stored = await readExact(
          handle,
          fam1Offset,
          fam.directoryRootLength,
        );
        if ((await sha256(fam1Stored)) !== fam.directoryRootHash) {
          throw new Error(`Local FAM1 integrity check failed: ${fam.id}`);
        }
        const rawFam1 = await decompressDirectoryBlob(
          fam1Stored,
          fam.directoryRootCodec,
        );
        const fam1 = decodeFam1(rawFam1);
        if (
          fam1.familyId !== fam.id ||
          !(await verifyFam1MerkleRoot(fam1, fam.merkleRoot))
        ) {
          throw new Error(`Local FAM1 Merkle root verification failed: ${fam.id}`);
        }
        fam1Roots.set(fam.id, fam1);
        blobs.set(fam.directoryRootHash, {
          fileOffset: fam1Offset,
          length: fam.directoryRootLength,
        });

        const totalPagBytes = fam1.pages.reduce(
          (sum, p) => sum + p.pageBlobLength,
          0,
        );
        let relOffset = fam.directoryRootOffset - totalPagBytes;
        if (relOffset < 0) {
          throw new Error(`Invalid local PAG1 offset layout for ${fam.id}`);
        }
        for (const p of fam1.pages) {
          blobs.set(p.pageBlobHash, {
            fileOffset: HEADER_SIZE + relOffset,
            length: p.pageBlobLength,
          });
          relOffset += p.pageBlobLength;
        }
      }

      return new V4ArchiveBlobIndex(handle, index, familiesById, fam1Roots, blobs);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  get blobCount(): number {
    return this.blobs.size;
  }

  has(sha256Hex: string): boolean {
    return this.blobs.has(sha256Hex);
  }

  sizeOf(sha256Hex: string): number | undefined {
    return this.blobs.get(sha256Hex)?.length;
  }

  /** Read raw stored blob bytes by SHA-256 without hashing (for serving). */
  async readBlob(sha256Hex: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (this.closed) throw new Error("V4ArchiveBlobIndex is closed");
    const slice = this.blobs.get(sha256Hex);
    if (!slice) return null;
    return readExact(this.handle, slice.fileOffset, slice.length);
  }

  /** Read a local blob by SHA-256 and strictly verify length + SHA-256 before reuse. */
  async readVerified(
    sha256Hex: string,
    expectedLength: number,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    if (this.closed) throw new Error("V4ArchiveBlobIndex is closed");
    const slice = this.blobs.get(sha256Hex);
    if (!slice || slice.length !== expectedLength) return null;
    const bytes = await readExact(this.handle, slice.fileOffset, slice.length);
    if ((await sha256(bytes)) !== sha256Hex) return null;
    return bytes;
  }

  /** Expose this archive directly as a `BlobFetcher` (useful for tests & local mirrors). */
  toBlobFetcher(): BlobFetcher {
    return (hash) => this.readBlob(hash);
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.handle.close();
    }
  }
}

/** Open a local `.atlas` v4 archive as a content-addressed `V4ArchiveBlobIndex`. */
export function openV4ArchiveBlobIndex(path: string): Promise<V4ArchiveBlobIndex> {
  return V4ArchiveBlobIndex.open(path);
}

/** Convert a shard's entries from a verified `kind:30065` Root Manifest into `RemoteFamilyTarget[]`. */
export function remoteTargetsFromRootManifest(
  manifestInput: RootManifestContent | VerifiedRootManifest,
  shard: string,
  familyIds?: readonly string[],
): RemoteFamilyTarget[] {
  const manifest = validateRootManifestContent(
    "manifest" in manifestInput ? manifestInput.manifest : manifestInput,
  );
  const shardMap = manifest.shards[shard];
  if (!shardMap) {
    throw new Error(`Shard ${shard} not found in root manifest ${manifest.collection}/${manifest.revision}`);
  }
  const wanted = familyIds ? [...familyIds] : Object.keys(shardMap);
  wanted.sort(compareUtf8);
  return wanted.map((familyId) => {
    const entry = shardMap[familyId];
    if (!entry) {
      throw new Error(`Family ${familyId} not found in shard ${shard}`);
    }
    return {
      familyId,
      merkleRoot: entry.merkleRoot,
      directoryRootHash: entry.directoryRootHash,
      directoryRootLength: entry.directoryRootLength,
      directoryRootCodec: entry.directoryRootCodec,
      schema: { ...entry.schema },
      ...(entry.tilePack ? { tilePack: { ...entry.tilePack } } : {}),
    };
  });
}

/** Convert `DataFamilyV4[]` descriptors (e.g. from a remote archive footer) into `RemoteFamilyTarget[]`. */
export function remoteTargetsFromFamilies(
  families: readonly DataFamilyV4[],
): RemoteFamilyTarget[] {
  return [...families]
    .sort((a, b) => compareUtf8(a.id, b.id))
    .map((f) => ({
      familyId: f.id,
      merkleRoot: f.merkleRoot,
      directoryRootHash: f.directoryRootHash,
      directoryRootLength: f.directoryRootLength,
      directoryRootCodec: f.directoryRootCodec,
      schema: { id: f.schema.id, version: f.schema.version },
      ...(f.tilePack ? { tilePack: { ...f.tilePack } } : {}),
    }));
}

function validateRemoteTargets(
  targets: readonly RemoteFamilyTarget[],
  catalogById: ReadonlyMap<string, DataFamily>,
): RemoteFamilyTarget[] {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error("Merkle sync requires at least one remote target family");
  }
  const seen = new Set<string>();
  const out: RemoteFamilyTarget[] = [];
  for (const t of targets) {
    if (
      !t ||
      typeof t.familyId !== "string" ||
      !t.familyId ||
      seen.has(t.familyId) ||
      typeof t.merkleRoot !== "string" ||
      !HASH_RE.test(t.merkleRoot) ||
      typeof t.directoryRootHash !== "string" ||
      !HASH_RE.test(t.directoryRootHash) ||
      !Number.isSafeInteger(t.directoryRootLength) ||
      t.directoryRootLength <= 0 ||
      (t.directoryRootCodec !== "zstd" && t.directoryRootCodec !== "gzip")
    ) {
      throw new Error(`Invalid remote family target: ${String(t?.familyId)}`);
    }
    const famDesc = catalogById.get(t.familyId);
    if (!famDesc) {
      throw new Error(
        `Target family ${t.familyId} is not declared by the target manifest`,
      );
    }
    if (
      t.schema &&
      (t.schema.id !== famDesc.schema.id ||
        t.schema.version !== famDesc.schema.version)
    ) {
      throw new Error(
        `Target family ${t.familyId} schema mismatch against manifest`,
      );
    }
    seen.add(t.familyId);
    out.push(t);
  }
  return out.sort((a, b) => compareUtf8(a.familyId, b.familyId));
}

async function fetchVerifiedBlob(
  fetchBlob: BlobFetcher,
  expectedHash: string,
  expectedLength: number,
  context: BlobFetchContext,
): Promise<Uint8Array> {
  const bytes = await fetchBlob(expectedHash, context);
  if (!bytes) {
    throw new Error(
      `Remote peer missing ${context.kind} blob ${expectedHash} (${context.key ?? context.familyId})`,
    );
  }
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `Remote ${context.kind} length mismatch for ${context.key ?? context.familyId}: expected ${expectedLength}, got ${bytes.byteLength}`,
    );
  }
  const actualHash = await sha256(bytes);
  if (actualHash !== expectedHash) {
    throw new Error(
      `Remote ${context.kind} SHA-256 verification failed for ${context.key ?? context.familyId}: expected ${expectedHash}, got ${actualHash}`,
    );
  }
  return bytes;
}

/**
 * Mirror a remote ATLAS v4 archive revision by delta-syncing `FAM1`/`PAG1` trees
 * against an optional previous local `.atlas` v4 archive.
 *
 * All unchanged `sha256` payload blocks (and unchanged `FAM1`/`PAG1` directory blobs)
 * are copied from the local file with 0 network bytes. Every block is strictly
 * SHA-256 verified, every `FAM1`/`PAG1` tree is verified against the trusted
 * `merkleRoot`, and the resulting immutable `.atlas` v4 file is verified and
 * atomically renamed to `outputPath`.
 */
export async function merkleSyncArchive(
  options: MerkleSyncOptions,
): Promise<MerkleSyncResult> {
  options.signal?.throwIfAborted();
  if (typeof options.outputPath !== "string" || !options.outputPath.trim()) {
    throw new Error("Merkle sync requires a valid outputPath");
  }
  const maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  const concurrency = options.concurrency ?? 8;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error("Merkle sync concurrency must be an integer 1..64");
  }

  const catalog = familyCatalog(options.manifest);
  const catalogById = new Map<string, DataFamily>(catalog.map((f) => [f.id, f]));
  const targets = validateRemoteTargets(options.families, catalogById);

  let localStore: V4ArchiveBlobIndex | undefined;
  if (options.previousPath !== undefined) {
    options.onProgress?.({
      stage: "indexing-local",
      reusedBlocks: 0,
      fetchedBlocks: 0,
      reusedBytes: 0,
      fetchedBytes: 0,
    });
    localStore = await V4ArchiveBlobIndex.open(options.previousPath);
  }

  await mkdir(dirname(options.outputPath), { recursive: true });
  const stagingPath = `${options.outputPath}.sync-${crypto.randomUUID()}.part`;
  const writer = await new StreamWriter(stagingPath, maxBytes).open();

  let reusedBlocks = 0;
  let reusedBytes = 0;
  let fetchedBlocks = 0;
  let fetchedBytes = 0;
  let reusedDirectoryBlobs = 0;
  let reusedDirectoryBytes = 0;
  let fetchedDirectoryBlobs = 0;
  let fetchedDirectoryBytes = 0;

  const writtenKeys = new Set<string>();
  const expectedTotals = new Map<string, { blocks: number; bytes: number }>();
  let writerFinished = false;

  try {
    for (const target of targets) {
      options.signal?.throwIfAborted();
      const famDesc = catalogById.get(target.familyId)!;
      options.onProgress?.({
        stage: "syncing-family",
        familyId: target.familyId,
        reusedBlocks,
        fetchedBlocks,
        reusedBytes,
        fetchedBytes,
      });

      // 1. Obtain & cryptographically verify FAM1 root blob (local reuse if hash matches).
      let fam1Bytes: Uint8Array | null =
        (await localStore?.readVerified(
          target.directoryRootHash,
          target.directoryRootLength,
        )) ?? null;
      if (fam1Bytes) {
        reusedDirectoryBlobs++;
        reusedDirectoryBytes += fam1Bytes.byteLength;
      } else {
        fam1Bytes = await fetchVerifiedBlob(
          options.fetchBlob,
          target.directoryRootHash,
          target.directoryRootLength,
          {
            kind: "fam1",
            familyId: target.familyId,
            expectedLength: target.directoryRootLength,
          },
        );
        fetchedDirectoryBlobs++;
        fetchedDirectoryBytes += fam1Bytes.byteLength;
      }

      const rawFam1 = await decompressDirectoryBlob(
        fam1Bytes,
        target.directoryRootCodec,
      );
      const fam1 = decodeFam1(rawFam1);
      if (fam1.familyId !== target.familyId) {
        throw new Error(
          `FAM1 familyId mismatch: expected ${target.familyId}, got ${fam1.familyId}`,
        );
      }
      if (
        fam1.schemaId !== famDesc.schema.id ||
        fam1.schemaVersion !== famDesc.schema.version
      ) {
        throw new Error(
          `FAM1 schema mismatch for ${target.familyId}: expected ${famDesc.schema.id}@${famDesc.schema.version}, got ${fam1.schemaId}@${fam1.schemaVersion}`,
        );
      }
      if (
        target.tilePack &&
        (fam1.tilePack?.minZoom !== target.tilePack.minZoom ||
          fam1.tilePack?.packSize !== target.tilePack.packSize)
      ) {
        throw new Error(`FAM1 tilePack mismatch for ${target.familyId}`);
      }
      if (!(await verifyFam1MerkleRoot(fam1, target.merkleRoot))) {
        throw new Error(
          `FAM1 Merkle root verification failed for ${target.familyId} (expected ${target.merkleRoot})`,
        );
      }

      let familyBlocks = 0;
      let familyBytes = 0;

      // 2. Traverse every PAG1 leaf directory page (reusing unchanged pages locally).
      for (const pageRef of fam1.pages) {
        options.signal?.throwIfAborted();
        let pag1Bytes: Uint8Array | null =
          (await localStore?.readVerified(
            pageRef.pageBlobHash,
            pageRef.pageBlobLength,
          )) ?? null;
        if (pag1Bytes) {
          reusedDirectoryBlobs++;
          reusedDirectoryBytes += pag1Bytes.byteLength;
        } else {
          pag1Bytes = await fetchVerifiedBlob(
            options.fetchBlob,
            pageRef.pageBlobHash,
            pageRef.pageBlobLength,
            {
              kind: "pag1",
              familyId: target.familyId,
              key: pageRef.pageKey,
              expectedLength: pageRef.pageBlobLength,
            },
          );
          fetchedDirectoryBlobs++;
          fetchedDirectoryBytes += pag1Bytes.byteLength;
        }

        const rawPag1 = await decompressDirectoryBlob(
          pag1Bytes,
          pageRef.pageCodec,
          pageRef.pageRawLength,
          true,
        );
        const pag1 = decodePag1(rawPag1);
        if (pag1.pageKey !== pageRef.pageKey) {
          throw new Error(
            `PAG1 pageKey mismatch in ${target.familyId}: expected ${pageRef.pageKey}, got ${pag1.pageKey}`,
          );
        }
        if (pag1.entries.length !== pageRef.blockCount) {
          throw new Error(
            `PAG1 entry count mismatch for ${pageRef.pageKey}: expected ${pageRef.blockCount}, got ${pag1.entries.length}`,
          );
        }
        const computedPageHash = await computePag1ContentHash(pag1);
        if (computedPageHash !== pageRef.pageContentHash) {
          throw new Error(
            `PAG1 content Merkle hash mismatch for ${pageRef.pageKey}: expected ${pageRef.pageContentHash}, got ${computedPageHash}`,
          );
        }

        // Validate every entry belongs strictly to this family before reading/fetching.
        for (const entry of pag1.entries) {
          if (!entry.key.startsWith(famDesc.blockPrefix)) {
            throw new Error(
              `PAG1 block ${entry.key} escapes family prefix ${famDesc.blockPrefix}`,
            );
          }
          if (writtenKeys.has(entry.key)) {
            throw new Error(`Duplicate block key across synced pages: ${entry.key}`);
          }
          writtenKeys.add(entry.key);
        }

        // 3. Copy unchanged payload blocks locally (0 network bytes) & fetch only changed blocks.
        for (let i = 0; i < pag1.entries.length; i += concurrency) {
          options.signal?.throwIfAborted();
          const batch = pag1.entries.slice(i, i + concurrency);
          const resolved = await Promise.all(
            batch.map(async (entry) => {
              const localBytes =
                (await localStore?.readVerified(
                  entry.hash,
                  entry.storedLength,
                )) ?? null;
              if (localBytes) {
                return { entry, bytes: localBytes as Uint8Array, reused: true };
              }
              const remoteBytes = await fetchVerifiedBlob(
                options.fetchBlob,
                entry.hash,
                entry.storedLength,
                {
                  kind: "block",
                  familyId: target.familyId,
                  key: entry.key,
                  expectedLength: entry.storedLength,
                },
              );
              return { entry, bytes: remoteBytes, reused: false };
            }),
          );

          for (const { entry, bytes, reused } of resolved) {
            await writer.add(
              {
                key: entry.key,
                bytes,
                features: entry.features,
                ...(entry.codec
                  ? { codec: entry.codec, rawLength: entry.rawLength }
                  : {}),
                ...(entry.z !== undefined
                  ? { z: entry.z, x: entry.x, y: entry.y }
                  : {}),
              },
              { compress: false, expectedHash: entry.hash },
            );
            familyBlocks++;
            familyBytes += bytes.byteLength;
            if (reused) {
              reusedBlocks++;
              reusedBytes += bytes.byteLength;
            } else {
              fetchedBlocks++;
              fetchedBytes += bytes.byteLength;
            }
          }
        }
      }

      if (familyBlocks !== fam1.totalBlocks || familyBytes !== fam1.totalBytes) {
        throw new Error(
          `Synced totals mismatch for ${target.familyId}: expected ${fam1.totalBlocks} blocks / ${fam1.totalBytes} bytes, got ${familyBlocks} / ${familyBytes}`,
        );
      }
      expectedTotals.set(target.familyId, {
        blocks: familyBlocks,
        bytes: familyBytes,
      });
    }

    // 4. Finalize the new immutable v4 archive to stagingPath.
    options.onProgress?.({
      stage: "finalizing",
      reusedBlocks,
      fetchedBlocks,
      reusedBytes,
      fetchedBytes,
    });
    await writer.finish(options.manifest);
    writerFinished = true;

    // 5. Re-open staging archive and cryptographically verify every synced family root before atomic rename.
    options.onProgress?.({
      stage: "verifying",
      reusedBlocks,
      fetchedBlocks,
      reusedBytes,
      fetchedBytes,
    });
    const verified = await V4ArchiveBlobIndex.open(stagingPath);
    let writtenSnapshot: string;
    let writtenFamilies: DataFamilyV4[];
    try {
      for (const target of targets) {
        const fam = verified.familiesById.get(target.familyId);
        if (!fam) {
          throw new Error(
            `Written archive missing synced family ${target.familyId}`,
          );
        }
        if (fam.merkleRoot !== target.merkleRoot) {
          throw new Error(
            `Written archive merkleRoot mismatch for ${target.familyId}: expected ${target.merkleRoot}, got ${fam.merkleRoot}`,
          );
        }
        if (
          target.directoryRootCodec === "zstd" &&
          fam.directoryRootHash !== target.directoryRootHash
        ) {
          throw new Error(
            `Written archive directoryRootHash mismatch for ${target.familyId}: expected ${target.directoryRootHash}, got ${fam.directoryRootHash}`,
          );
        }
        const totals = expectedTotals.get(target.familyId)!;
        if (fam.blockCount !== totals.blocks || fam.bytes !== totals.bytes) {
          throw new Error(
            `Written archive family counts mismatch for ${target.familyId}`,
          );
        }
      }
      writtenSnapshot = verified.index.manifest.snapshot;
      writtenFamilies = verified.index.families;
    } finally {
      await verified.close();
    }

    // Close local handle before atomic rename (safe even when previousPath === outputPath).
    if (localStore) {
      await localStore.close();
      localStore = undefined;
    }

    await rename(stagingPath, options.outputPath);

    return {
      reusedBlocks,
      reusedBytes,
      fetchedBlocks,
      fetchedBytes,
      reusedDirectoryBlobs,
      reusedDirectoryBytes,
      fetchedDirectoryBlobs,
      fetchedDirectoryBytes,
      totalBlocks: reusedBlocks + fetchedBlocks,
      totalBytes: reusedBytes + fetchedBytes,
      snapshot: writtenSnapshot,
      families: writtenFamilies,
      outputPath: options.outputPath,
    };
  } catch (error) {
    if (!writerFinished) {
      await writer.abort().catch(() => {});
    }
    await rm(stagingPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    if (localStore) {
      await localStore.close().catch(() => {});
    }
  }
}
