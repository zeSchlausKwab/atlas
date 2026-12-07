import { familyCatalog, type DataFamilyV4 } from "./families";
import {
  FORMAT_VERSION,
  HEADER_FLAG_GZIP_INDEX,
  HEADER_FLAG_ZSTD_INDEX,
  HEADER_SIZE,
  INDEX_PAGE_SIZE,
  MAX_METADATA,
  encodeHeader,
  pageKey,
  sha256,
  spatialAddress,
  type Block,
  type BlockCodec,
  type FormatVersion,
  type IndexPage,
  type Manifest,
} from "./index";
import {
  buildFamilyMerkle,
  bytesToHex,
  compareUtf8,
  computeLeafHash,
  computePageContentHash,
} from "./merkle";
import { DEFAULT_ZSTD_LEVEL, zstdCompress } from "./zstd";

export interface InputBlock {
  key: string;
  bytes: Uint8Array;
  features?: number;
  z?: number;
  x?: number;
  y?: number;
  /** Bytes are already compressed. Hashes cover the stored representation. */
  codec?: BlockCodec;
  rawLength?: number;
}

const encoder = new TextEncoder();

export async function gzipBytes(
  raw: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(
    await new Response(
      new Blob([raw as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
}

export async function compressBytes(
  raw: Uint8Array,
  codec: BlockCodec = "zstd",
): Promise<Uint8Array<ArrayBuffer>> {
  if (codec === "zstd") return zstdCompress(raw, DEFAULT_ZSTD_LEVEL);
  return gzipBytes(raw);
}

export async function describeBlock(
  input: InputBlock,
  offset: number,
): Promise<Block> {
  const addr =
    input.z === undefined && input.key.startsWith("tile/")
      ? spatialAddress(input.key)
      : null;
  const z = input.z ?? addr?.z;
  const x = input.x ?? addr?.x;
  const y = input.y ?? addr?.y;
  return {
    key: input.key,
    offset,
    length: input.bytes.length,
    hash: await sha256(input.bytes),
    features: input.features ?? 0,
    ...(input.codec ? { codec: input.codec, rawLength: input.rawLength } : {}),
    ...(z === undefined ? {} : { z, x, y }),
  };
}

export interface EncodedFooter {
  header: Uint8Array<ArrayBuffer>;
  index: Uint8Array<ArrayBuffer>;
  snapshot: string;
  indexOffset: number;
  fileLength: number;
}

export interface FooterOptions {
  compress?: boolean;
  /** Footer compression codec (`"zstd"` default in v4, `"gzip"` in v3). */
  indexCodec?: BlockCodec;
  /** Target container version (`4` default; `3` for legacy compatibility fixtures). */
  version?: FormatVersion;
  /** Authoritative v4 family Merkle descriptors (`FAM1` roots). */
  families?: DataFamilyV4[];
}

/** Encode a v4 (or v3) compressed root index footer and matching 32-byte file header. */
export async function encodeFooter(
  manifest: Omit<Manifest, "snapshot">,
  blocks: Block[],
  pages: IndexPage[],
  payloadAndPagesLength: number,
  options: FooterOptions = {},
): Promise<EncodedFooter> {
  if (new Set(blocks.map((b) => b.key)).size !== blocks.length)
    throw new Error("Duplicate block");
  const version: FormatVersion = options.version ?? FORMAT_VERSION;
  // Known descriptors follow the final manifest; optional extension descriptors survive.
  if (manifest.families)
    manifest = { ...manifest, families: familyCatalog(manifest) };
  const families = version === FORMAT_VERSION ? (options.families ?? []) : undefined;
  const snapshot = await sha256(
    encoder.encode(
      JSON.stringify({
        manifest,
        ...(families !== undefined ? { families } : {}),
        pages,
        blocks: blocks.map(({ key, hash, codec, rawLength }) => ({
          key,
          hash,
          ...(codec ? { codec, rawLength } : {}),
        })),
      }),
    ),
  );
  const rootPayload =
    version === FORMAT_VERSION
      ? { manifest: { ...manifest, snapshot }, families: families ?? [], blocks, pages }
      : { manifest: { ...manifest, snapshot }, blocks, pages };
  const rawIndex = encoder.encode(JSON.stringify(rootPayload));
  if (rawIndex.length > MAX_METADATA)
    throw new Error("Prototype metadata limit exceeded");
  const compress = options.compress !== false;
  const indexCodec: BlockCodec =
    options.indexCodec ?? (version === FORMAT_VERSION ? "zstd" : "gzip");
  if (version === 3 && compress && indexCodec === "zstd")
    throw new Error("ATLAS v3 does not support zstd index footers");
  const index = compress
    ? await compressBytes(rawIndex, indexCodec)
    : (rawIndex as Uint8Array<ArrayBuffer>);
  if (index.length > MAX_METADATA)
    throw new Error("Prototype metadata limit exceeded");
  const flags = !compress
    ? 0
    : indexCodec === "zstd"
      ? HEADER_FLAG_ZSTD_INDEX
      : HEADER_FLAG_GZIP_INDEX;
  const indexOffset = HEADER_SIZE + payloadAndPagesLength;
  const fileLength = indexOffset + index.length;
  const header = encodeHeader(indexOffset, fileLength, flags, version);
  return { header, index, snapshot, indexOffset, fileLength };
}

export interface PagedFooterOptions {
  compress?: boolean;
  codec?: BlockCodec;
  version?: FormatVersion;
}

/** Partition spatial blocks into compressed directory leaves, emit deterministic
 *  v4 `PAG1` + `FAM1` family Merkle blobs, and encode the root footer + header. */
export async function encodePagedFooter(
  manifest: Omit<Manifest, "snapshot">,
  blocks: Block[],
  payloadLength: number,
  options: PagedFooterOptions = {},
) {
  if (new Set(blocks.map((b) => b.key)).size !== blocks.length)
    throw new Error("Duplicate block");
  const version: FormatVersion = options.version ?? FORMAT_VERSION;
  const dirCodec: BlockCodec =
    options.codec ?? (version === FORMAT_VERSION ? "zstd" : "gzip");
  if (version === 3 && dirCodec === "zstd")
    throw new Error("ATLAS v3 does not support zstd directory pages");

  const groups = new Map<string, Block[]>();
  const root: Block[] = [];
  for (const b of blocks) {
    const a = spatialAddress(b.key);
    if (!a) {
      root.push(b);
      continue;
    }
    const key = pageKey(
      a.prefix,
      a.z,
      Math.floor(a.x / INDEX_PAGE_SIZE),
      Math.floor(a.y / INDEX_PAGE_SIZE),
    );
    const group = groups.get(key) ?? [];
    group.push(b);
    groups.set(key, group);
  }

  const sortedPageKeys = [...groups.keys()].sort(compareUtf8);
  const pages: Uint8Array<ArrayBuffer>[] = [];
  const descriptors: IndexPage[] = [];
  let offset = payloadLength;
  for (const key of sortedPageKeys) {
    const entries = [...groups.get(key)!].sort((a, b) => a.offset - b.offset);
    const raw = encoder.encode(JSON.stringify(entries));
    const bytes = await compressBytes(raw, dirCodec);
    const a = spatialAddress(entries[0]!.key)!;
    const z = a.z;
    const x = Math.floor(a.x / INDEX_PAGE_SIZE);
    const y = Math.floor(a.y / INDEX_PAGE_SIZE);
    let merkleHash: string | undefined;
    if (version === FORMAT_VERSION) {
      const sortedEntries = [...entries].sort((l, r) =>
        compareUtf8(l.key, r.key),
      );
      const leaves = await Promise.all(
        sortedEntries.map((e) =>
          computeLeafHash({
            key: e.key,
            codec: e.codec,
            rawLength: e.rawLength,
            storedLength: e.length,
            hash: e.hash,
          }),
        ),
      );
      merkleHash = bytesToHex(await computePageContentHash(key, leaves));
    }
    descriptors.push({
      ...(await describeBlock(
        { key, bytes, codec: dirCodec, rawLength: raw.length },
        offset,
      )),
      z,
      x,
      y,
      count: entries.length,
      prefix: a.prefix,
      ...(merkleHash ? { merkleHash } : {}),
    });
    pages.push(bytes);
    offset += bytes.length;
  }

  const merkleBlobs: Uint8Array<ArrayBuffer>[] = [];
  const familiesV4: DataFamilyV4[] = [];
  if (version === FORMAT_VERSION) {
    const catalog = familyCatalog(manifest);
    for (const fam of catalog) {
      const famBlocks = blocks.filter((b) => b.key.startsWith(fam.blockPrefix));
      const hasPacked = famBlocks.some((b) => spatialAddress(b.key)?.packed);
      const minPackedZoom = hasPacked
        ? Math.min(
            ...famBlocks
              .map((b) => spatialAddress(b.key))
              .filter((a) => a?.packed)
              .map((a) => a!.z),
          )
        : undefined;
      const tilePack =
        fam.id.startsWith("tile:") && hasPacked
          ? {
              minZoom:
                manifest.tilePack?.minZoom !== undefined
                  ? Math.min(manifest.tilePack.minZoom, minPackedZoom!)
                  : minPackedZoom!,
              packSize: manifest.tilePack?.packSize ?? (4 as const),
            }
          : undefined;
      const built = await buildFamilyMerkle({
        familyId: fam.id,
        schemaId: fam.schema.id,
        schemaVersion: fam.schema.version,
        blocks: famBlocks,
        resolveSpatial: spatialAddress,
        pageSize: INDEX_PAGE_SIZE,
        codec: dirCodec,
        tilePack,
      });
      // Write PAG1 blobs contiguously in exact FAM1.pages order right before FAM1.
      for (const pag of built.pag1Blobs) {
        merkleBlobs.push(pag);
        offset += pag.byteLength;
      }
      const directoryRootOffset = offset;
      merkleBlobs.push(built.fam1Bytes);
      offset += built.fam1Bytes.byteLength;

      familiesV4.push({
        ...fam,
        merkleRoot: built.merkleRoot,
        bytes: built.bytes,
        blockCount: built.blockCount,
        directoryRootHash: built.directoryRootHash,
        directoryRootOffset,
        directoryRootLength: built.directoryRootLength,
        directoryRootCodec: built.directoryRootCodec,
        ...(built.tilePack ? { tilePack: built.tilePack } : {}),
      });
    }
  }

  const footer = await encodeFooter(manifest, root, descriptors, offset, {
    compress: options.compress,
    indexCodec: dirCodec,
    version,
    families: familiesV4,
  });
  // `pages` contains all directory-region blobs in exact disk order:
  // HTTPS spatial IndexPages followed by per-family PAG1 + FAM1 Merkle blobs,
  // so callers (encodePackage, DiskWriter, offline export) append them verbatim before `index`.
  return {
    ...footer,
    pages: [...pages, ...merkleBlobs],
    descriptors,
    merkleBlobs,
    families: familiesV4,
  };
}

/** Encode a complete in-memory ATLAS v4 (or v3) package:
 *  [32-byte header][payload][HTTPS directory pages][v4 PAG1+FAM1 blobs][compressed root index]. */
export async function encodePackage(
  manifest: Omit<Manifest, "snapshot">,
  inputs: InputBlock[],
  options?: {
    paged?: boolean;
    compressIndex?: boolean;
    codec?: BlockCodec;
    version?: FormatVersion;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  let offset = 0;
  const blocks: Block[] = [];
  for (const input of inputs) {
    blocks.push(await describeBlock(input, offset));
    offset += input.bytes.length;
  }
  const { header, pages, index, fileLength } = await encodePagedFooter(
    manifest,
    blocks,
    offset,
    {
      compress: options?.compressIndex,
      codec: options?.codec,
      version: options?.version,
    },
  );
  const output = new Uint8Array(fileLength);
  output.set(header, 0);
  inputs.forEach((input, i) =>
    output.set(input.bytes, HEADER_SIZE + blocks[i]!.offset),
  );
  let cursor = HEADER_SIZE + offset;
  for (const page of pages) {
    output.set(page, cursor);
    cursor += page.length;
  }
  output.set(index, cursor);
  return output;
}
