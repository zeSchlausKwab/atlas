import { familyCatalog } from "./families";
import {
  HEADER_FLAG_GZIP_INDEX,
  HEADER_SIZE,
  INDEX_PAGE_SIZE,
  MAX_METADATA,
  encodeHeader,
  pageKey,
  sha256,
  spatialAddress,
  type Block,
  type IndexPage,
  type Manifest,
} from "./index";

export interface InputBlock {
  key: string;
  bytes: Uint8Array;
  features?: number;
  z?: number;
  x?: number;
  y?: number;
  /** Bytes are already compressed. Hashes cover the stored representation. */
  codec?: "gzip";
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

export async function describeBlock(
  input: InputBlock,
  offset: number,
): Promise<Block> {
  return {
    key: input.key,
    offset,
    length: input.bytes.length,
    hash: await sha256(input.bytes),
    features: input.features ?? 0,
    ...(input.codec ? { codec: input.codec, rawLength: input.rawLength } : {}),
    ...(input.z === undefined ? {} : { z: input.z, x: input.x, y: input.y }),
  };
}

export interface EncodedFooter {
  header: Uint8Array<ArrayBuffer>;
  index: Uint8Array<ArrayBuffer>;
  snapshot: string;
  indexOffset: number;
  fileLength: number;
}

/** Encode a v3 compressed root index footer and matching 32-byte file header. */
export async function encodeFooter(
  manifest: Omit<Manifest, "snapshot">,
  blocks: Block[],
  pages: IndexPage[],
  payloadAndPagesLength: number,
  options: { compress?: boolean } = {},
): Promise<EncodedFooter> {
  if (new Set(blocks.map((b) => b.key)).size !== blocks.length)
    throw new Error("Duplicate block");
  // Known descriptors follow the final manifest; optional extension descriptors survive.
  if (manifest.families)
    manifest = { ...manifest, families: familyCatalog(manifest) };
  const snapshot = await sha256(
    encoder.encode(
      JSON.stringify({
        manifest,
        pages,
        blocks: blocks.map(({ key, hash, codec, rawLength }) => ({
          key,
          hash,
          ...(codec ? { codec, rawLength } : {}),
        })),
      }),
    ),
  );
  const rawIndex = encoder.encode(
    JSON.stringify({ manifest: { ...manifest, snapshot }, blocks, pages }),
  );
  if (rawIndex.length > MAX_METADATA)
    throw new Error("Prototype metadata limit exceeded");
  const compress = options.compress !== false;
  const index = compress
    ? await gzipBytes(rawIndex)
    : (rawIndex as Uint8Array<ArrayBuffer>);
  if (index.length > MAX_METADATA)
    throw new Error("Prototype metadata limit exceeded");
  const flags = compress ? HEADER_FLAG_GZIP_INDEX : 0;
  const indexOffset = HEADER_SIZE + payloadAndPagesLength;
  const fileLength = indexOffset + index.length;
  const header = encodeHeader(indexOffset, fileLength, flags);
  return { header, index, snapshot, indexOffset, fileLength };
}

/** Partition spatial blocks into gzipped directory leaves and encode the v3 footer + header. */
export async function encodePagedFooter(
  manifest: Omit<Manifest, "snapshot">,
  blocks: Block[],
  payloadLength: number,
  options: { compress?: boolean } = {},
) {
  if (new Set(blocks.map((b) => b.key)).size !== blocks.length)
    throw new Error("Duplicate block");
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
  const pages: Uint8Array<ArrayBuffer>[] = [];
  const descriptors: IndexPage[] = [];
  let offset = payloadLength;
  for (const [key, entries] of groups) {
    const raw = encoder.encode(JSON.stringify(entries));
    const bytes = await gzipBytes(raw);
    const a = spatialAddress(entries[0]!.key)!;
    const z = a.z;
    const x = Math.floor(a.x / INDEX_PAGE_SIZE);
    const y = Math.floor(a.y / INDEX_PAGE_SIZE);
    descriptors.push({
      ...(await describeBlock(
        { key, bytes, codec: "gzip", rawLength: raw.length },
        offset,
      )),
      z,
      x,
      y,
      count: entries.length,
      prefix: a.prefix,
    });
    pages.push(bytes);
    offset += bytes.length;
  }
  const footer = await encodeFooter(
    manifest,
    root,
    descriptors,
    offset,
    options,
  );
  return { ...footer, pages, descriptors };
}

/** Encode a complete in-memory ATLAS v3 package (32-byte header, payload, directory pages, compressed root index). */
export async function encodePackage(
  manifest: Omit<Manifest, "snapshot">,
  inputs: InputBlock[],
  _options?: { paged?: boolean; compressIndex?: boolean },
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
    { compress: _options?.compressIndex },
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
