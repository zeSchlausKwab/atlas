import {
  validateTransportMetadata,
  type RoutingFederation,
} from "./routing-contract";
import {
  validateComposition,
  MEMBER_CHUNK_BYTES,
  type ArchiveComposition,
} from "./composition-schema";
import {
  validateFamilies,
  validateFamiliesV4,
  type DataFamily,
  type DataFamilyV4,
} from "./families";
import { validateRasters, type RasterLayer } from "./raster";
import {
  registerSha256Hex,
  type BlockCodec,
  type TilePackDescriptor,
} from "./merkle";
import { zstdDecompress } from "./zstd";

export type { BlockCodec, TilePackDescriptor } from "./merkle";
export type { DataFamily, DataFamilyV4 } from "./families";

/** ATLAS v4: single-pass compressed footer package with family-rooted Merkle trees and zstd/gzip codecs. */
export const MAGIC = "ATLAS001";
export const FORMAT_VERSION = 4 as const;
export const LEGACY_FORMAT_VERSION = 3 as const;
export type FormatVersion = typeof LEGACY_FORMAT_VERSION | typeof FORMAT_VERSION;
export const HEADER_SIZE = 32;
/** Header flag bit 0: root index footer is gzip-compressed. */
export const HEADER_FLAG_GZIP_INDEX = 1;
/** Header flag bit 1: root index footer is zstd-compressed (v4 default, mutually exclusive with bit 0). */
export const HEADER_FLAG_ZSTD_INDEX = 2;
export const HEADER_KNOWN_FLAGS =
  HEADER_FLAG_GZIP_INDEX | HEADER_FLAG_ZSTD_INDEX;
export const TILE_EXTENT = 65535;
export const MAP_LAYERS = [
  "land",
  "water",
  "buildings",
  "roads",
  "railways",
  "peaks",
] as const;
export type MapLayer = (typeof MAP_LAYERS)[number];
export const LAYER_MASKS: Record<MapLayer, number> = {
  land: 1,
  water: 2,
  buildings: 4,
  roads: 56,
  railways: 64,
  peaks: 128,
};
export function layerForClass(cls: number): MapLayer {
  const layer = [
    "land",
    "water",
    "buildings",
    "roads",
    "roads",
    "roads",
    "railways",
    "peaks",
  ][cls];
  if (!layer) throw new Error("Invalid tile class");
  return layer as MapLayer;
}
export function tileLayer(key: string): MapLayer | undefined {
  const layer = key.split("/")[1];
  return key.startsWith("tile/") && MAP_LAYERS.includes(layer as MapLayer)
    ? (layer as MapLayer)
    : undefined;
}
export function isTilePrefix(prefix: string) {
  return (
    prefix.startsWith("tile/") &&
    MAP_LAYERS.includes(prefix.slice(5) as MapLayer)
  );
}
export function isPackedTilePrefix(prefix: string) {
  return (
    prefix.startsWith("tile/") &&
    prefix.endsWith("/p") &&
    MAP_LAYERS.includes(prefix.slice(5, -2) as MapLayer)
  );
}
export const MAX_METADATA = 64 * 1024 * 1024;
export interface Peak {
  id: string;
  name: string;
  coordinates: [number, number];
  elevation: number | null;
}
export interface Place {
  name: string;
  coordinates: [number, number];
}
export const TRANSPORT_MODES = ["walking", "cycling", "driving"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];
export const ROUTING_CELL_ZOOMS = [14, 11, 8] as const;
export type RoutingCellZoom = (typeof ROUTING_CELL_ZOOMS)[number];
export const ROUTING_CODECS = ["rcl2", "rcl3", "rcl4", "mld1"] as const;
export type RoutingCodec = (typeof ROUTING_CODECS)[number];
export interface TransportProfile {
  prefix: string;
  zoom: RoutingCellZoom;
  /** Optional explicit zoom levels stored under `prefix` (subset of {14, 11, 8}). */
  zooms?: RoutingCellZoom[];
  count: number;
  codec: RoutingCodec;
  /** Optional macro overlay codec (e.g. "mld1") when z14 base cells use "rcl4". */
  overlayCodec?: "mld1";
  nodes: number;
  segments: number;
  turns: number;
  skippedWays: number;
  unsupportedRestrictions: number;
  excludedRestrictionWays: number;
}
export interface TransportMetadata {
  version: 1;
  /** Identity of the compiled graph whose cells are copied unchanged into excerpts. */
  graphSnapshot?: string;
  federation?: RoutingFederation;
  profiles: Partial<Record<TransportMode, TransportProfile>>;
  statistics?: "cell-records";
}
export function isRoutingCell(key: string) {
  return /^routing\/(?:walking|cycling|driving)\/cells\//.test(key);
}
export function routingZoomValid(
  manifest: Manifest,
  prefix: string,
  z: number,
): boolean {
  const profile = Object.values(manifest.transport?.profiles ?? {}).find(
    (p) => p?.prefix === prefix,
  );
  if (!profile) return false;
  if (!ROUTING_CELL_ZOOMS.includes(z as RoutingCellZoom)) return false;
  if (profile.zooms) return profile.zooms.includes(z as RoutingCellZoom);
  if (
    profile.codec === "rcl4" ||
    profile.codec === "mld1" ||
    profile.overlayCodec === "mld1"
  )
    return true;
  return z === profile.zoom;
}
export interface Manifest {
  format: "atlas";
  version: 1;
  name: string;
  source: {
    url: string;
    sha256: string;
    attribution: string;
    inputs?: Array<{ url: string; sha256: string; bytes: number }>;
    extraction?: { bounds: number[]; strategy: string; sourceDate: string };
  };
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  features: number;
  peaks: number;
  places: Place[];
  capabilities: string[];
  limitations: string[];
  snapshot: string;
  transport?: TransportMetadata;
  labelZoom?: number;
  featureZoom?: number;
  /** Version 2 separates bounded attributes and geometry pages within the archive. */
  featureSchema?: 2;
  featureKinds?: (
    | "buildings"
    | "water"
    | "railways"
    | "roads"
    | "land"
    | "boundaries"
    | "objects"
  )[];
  tileLayers?: MapLayer[];
  tilePack?: TilePackDescriptor;
  /** Optional canonical z5 grid shard ID (e.g. "z5/17/11"). */
  shard?: string;
  rasters?: RasterLayer[];
  dem?: unknown;
  transit?: unknown;
  knowledge?: unknown;
  families?: DataFamily[];
  composition?: ArchiveComposition;
  buildingHeights?: {
    tagged: number;
    estimated: number;
    missing: number;
    maxMeters: number;
  };
  areas?: { assembledRelations: number; skippedRelations: number };
  featureCountKind?: "tile-records";
  semantics?: {
    version: 1;
    addresses: "osm-explicit";
    poiTags: boolean;
    administrativeHierarchy: boolean;
  };
  /** Immutable revision lineage; payload families remain self-contained. */
  amendment?: {
    version: 1;
    parentSnapshot: string;
    sourceSnapshot: string;
    builder: string;
    addedFamilies: string[];
    routingPaddingCells: number;
  };
  selection?: {
    polygon: [number, number][];
    parentSnapshot: string;
    boundaryPolicy: string;
    routingPaddingCells?: number;
  };
}
export interface Block {
  key: string;
  offset: number;
  length: number;
  hash: string;
  features: number;
  codec?: BlockCodec;
  rawLength?: number;
  z?: number;
  x?: number;
  y?: number;
}
export const INDEX_PAGE_SIZE = 32;

/** Structured zoom lookup table for fixed-zoom spatial block families (breaks upward imports from format). */
export const SPATIAL_PREFIX_ZOOMS: Readonly<Record<string, number>> = {
  "features/attributes": 16,
  "features/geometry": 16,
  "search/records": 16,
  "search/postings": 16,
  "search/location-pages": 16,
  "search/street-pages": 16,
  "search/terms": 8,
  "search/streets-data": 14,
  "search/locations-data": 14,
  "labels/settlements": 8,
  "query/peaks-data": 8,
  "boundary-display": 16,
  "boundaries/records": 16,
  "boundaries/geometry": 16,
  "objects/geometry": 26,
  "objects/topology": 26,
  "objects/records": 26,
  "objects/spatial": 26,
  "objects/ids": 26,
  "objects/lookup": 26,
  "objects/tag-values": 26,
  "objects/tag-index": 26,
  "objects/tag-pages": 26,
};

export function fixedPrefixZoom(prefix: string): number | undefined {
  return Object.hasOwn(SPATIAL_PREFIX_ZOOMS, prefix)
    ? SPATIAL_PREFIX_ZOOMS[prefix]
    : undefined;
}

export interface SpatialAddress {
  prefix: string;
  z: number;
  x: number;
  y: number;
  packed?: true;
}

export function spatialAddress(key: string): SpatialAddress | null {
  const packedTile =
    /^tile\/(land|water|buildings|roads|railways|peaks)\/(\d+)\/p\/(\d+)\/(\d+)$/.exec(
      key,
    );
  if (packedTile)
    return {
      prefix: `tile/${packedTile[1]}/p`,
      z: Number(packedTile[2]),
      x: Number(packedTile[3]),
      y: Number(packedTile[4]),
      packed: true,
    };
  const label =
    /^labels\/(\d+)\/(\d+)\/(\d+)\/(roads|pois)\/(13|14|15|16|17)$/.exec(key);
  if (label)
    return {
      prefix: `labels/${label[4]}/${label[5]}`,
      z: Number(label[1]),
      x: Number(label[2]),
      y: Number(label[3]),
    };
  const m =
    /^(tile\/(?:land|water|buildings|roads|railways|peaks)|members\/m[0-9]{1,3}|raster\/[a-z][a-z0-9_-]{0,63}|features\/(?:buildings|water|railways|roads|land|attributes|geometry)|boundary-display|boundaries\/(?:records|geometry)|objects\/(?:geometry|topology|records|spatial|ids|lookup|tag-values|tag-index|tag-pages)|search\/(?:records|postings|terms|streets-data|locations-data|location-pages|street-pages)|labels\/settlements|query\/peaks-data|routing\/(?:walking|cycling|driving)\/cells)\/(\d+)\/(\d+)\/(\d+)$/.exec(
      key,
    );
  return m
    ? { prefix: m[1]!, z: Number(m[2]), x: Number(m[3]), y: Number(m[4]) }
    : null;
}
export function pageKey(prefix: string, z: number, x: number, y: number) {
  return `index/${prefix}/${z}/${x}/${y}`;
}
export interface IndexPage extends Block {
  prefix: string;
  z: number;
  x: number;
  y: number;
  count: number;
  /** Content-only Merkle digest (`pageContentHash`) excluding file offsets (v4). */
  merkleHash?: string;
}
export interface Header {
  version: FormatVersion;
  flags: number;
  indexOffset: number;
  fileLength: number;
}
export interface PackageIndex {
  header: Header;
  manifest: Manifest;
  /** Authoritative v4 family descriptors with deterministic Merkle roots & FAM1 locations (empty for v3). */
  families: DataFamilyV4[];
  /** Root non-spatial block descriptors. Use reader.tiles() or reader.allBlocks() for spatial blocks. */
  blocks: Block[];
  pages: IndexPage[];
  /** Display blocks; a spatial tile can have multiple independently stored layers. */
  tileCount: number;
  blockCount: number;
}
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function encodeHeader(
  indexOffset: number,
  fileLength: number,
  flags = HEADER_FLAG_ZSTD_INDEX,
  version: FormatVersion = FORMAT_VERSION,
): Uint8Array<ArrayBuffer> {
  if (version !== LEGACY_FORMAT_VERSION && version !== FORMAT_VERSION)
    throw new Error("Unsupported ATLAS version");
  if (
    (flags & ~HEADER_KNOWN_FLAGS) !== 0 ||
    (flags & HEADER_KNOWN_FLAGS) === HEADER_KNOWN_FLAGS ||
    (version === LEGACY_FORMAT_VERSION &&
      (flags & HEADER_FLAG_ZSTD_INDEX) !== 0)
  )
    throw new Error("Unsupported ATLAS header flags");
  if (
    !Number.isSafeInteger(indexOffset) ||
    !Number.isSafeInteger(fileLength) ||
    indexOffset < HEADER_SIZE ||
    fileLength <= indexOffset ||
    fileLength - indexOffset > MAX_METADATA
  )
    throw new Error("Invalid ATLAS header bounds");
  const header = new Uint8Array(HEADER_SIZE);
  const view = new DataView(header.buffer);
  header.set(encoder.encode(MAGIC), 0);
  view.setUint32(8, version, true);
  view.setUint32(12, flags, true);
  view.setBigUint64(16, BigInt(indexOffset), true);
  view.setBigUint64(24, BigInt(fileLength), true);
  return header;
}

export function parseHeader(bytes: Uint8Array): Header {
  if (
    bytes.byteLength !== HEADER_SIZE ||
    decoder.decode(bytes.subarray(0, 8)) !== MAGIC
  )
    throw new Error("Not an ATLAS package");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);
  if (version !== LEGACY_FORMAT_VERSION && version !== FORMAT_VERSION)
    throw new Error("Unsupported ATLAS version");
  const flags = view.getUint32(12, true);
  if (
    (flags & ~HEADER_KNOWN_FLAGS) !== 0 ||
    (flags & HEADER_KNOWN_FLAGS) === HEADER_KNOWN_FLAGS ||
    (version === LEGACY_FORMAT_VERSION &&
      (flags & HEADER_FLAG_ZSTD_INDEX) !== 0)
  )
    throw new Error("Unsupported ATLAS header flags");
  const indexOffset = Number(view.getBigUint64(16, true));
  const fileLength = Number(view.getBigUint64(24, true));
  if (
    !Number.isSafeInteger(indexOffset) ||
    !Number.isSafeInteger(fileLength) ||
    indexOffset < HEADER_SIZE ||
    fileLength <= indexOffset ||
    fileLength - indexOffset > MAX_METADATA
  )
    throw new Error("Invalid ATLAS header bounds");
  return {
    version,
    flags,
    indexOffset,
    fileLength,
  };
}

/** Decompress a v3/v4 root index footer (zstd or gzip), enforcing MAX_METADATA. */
export async function decodeIndex(
  header: Header,
  bytes: Uint8Array,
): Promise<PackageIndex> {
  if (bytes.byteLength !== header.fileLength - header.indexOffset)
    throw new Error("Truncated ATLAS index");
  if ((header.flags & HEADER_FLAG_ZSTD_INDEX) !== 0) {
    const raw = zstdDecompress(bytes, MAX_METADATA);
    return parseIndex(header, raw);
  }
  if ((header.flags & HEADER_FLAG_GZIP_INDEX) === 0)
    return parseIndex(header, bytes);
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_METADATA)
        throw new Error("ATLAS root index exceeds metadata limit");
      chunks.push(value);
    }
  } catch (error) {
    await stream.cancel().catch(() => {});
    throw error;
  }
  const raw = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    raw.set(chunk, at);
    at += chunk.byteLength;
  }
  return parseIndex(header, raw);
}

/** Parse uncompressed root index JSON bytes ({ manifest, families?, blocks, pages }). */
export function parseIndex(header: Header, bytes: Uint8Array): PackageIndex {
  if (
    header.version !== LEGACY_FORMAT_VERSION &&
    header.version !== FORMAT_VERSION
  )
    throw new Error("Unsupported ATLAS version");
  if (
    (header.flags & HEADER_KNOWN_FLAGS) === 0 &&
    bytes.byteLength !== header.fileLength - header.indexOffset
  )
    throw new Error("Truncated ATLAS index");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_METADATA)
    throw new Error("Invalid ATLAS index bounds");
  const root = JSON.parse(decoder.decode(bytes)) as {
    manifest?: Manifest;
    families?: DataFamilyV4[];
    blocks?: Block[];
    pages?: IndexPage[];
  };
  if (!root || typeof root !== "object")
    throw new Error("Invalid ATLAS root index");
  const manifest = root.manifest as Manifest;
  const blocks = root.blocks as Block[];
  const pages = root.pages as IndexPage[];
  if (!Array.isArray(pages)) throw new Error("Invalid ATLAS directory pages");
  if (
    !manifest ||
    manifest.format !== "atlas" ||
    manifest.version !== 1 ||
    typeof manifest.name !== "string" ||
    !Array.isArray(manifest.bounds) ||
    manifest.bounds.length !== 4 ||
    !manifest.bounds.every(Number.isFinite) ||
    !Number.isInteger(manifest.minZoom) ||
    !Number.isInteger(manifest.maxZoom) ||
    manifest.minZoom < 0 ||
    manifest.maxZoom > 18 ||
    manifest.minZoom > manifest.maxZoom ||
    !Array.isArray(manifest.places) ||
    !Array.isArray(manifest.capabilities) ||
    !Array.isArray(blocks)
  )
    throw new Error("Invalid ATLAS manifest");
  if (
    typeof manifest.snapshot !== "string" ||
    !/^[a-f0-9]{64}$/.test(manifest.snapshot) ||
    !Number.isSafeInteger(manifest.features) ||
    manifest.features < 0 ||
    !Number.isSafeInteger(manifest.peaks) ||
    manifest.peaks < 0 ||
    !manifest.capabilities.every((c) => typeof c === "string") ||
    !manifest.places.every(
      (p) =>
        p &&
        typeof p.name === "string" &&
        Array.isArray(p.coordinates) &&
        p.coordinates.length === 2 &&
        p.coordinates.every(Number.isFinite),
    ) ||
    manifest.bounds[0] >= manifest.bounds[2] ||
    manifest.bounds[1] >= manifest.bounds[3] ||
    manifest.bounds[0] < -180 ||
    manifest.bounds[2] > 180 ||
    manifest.bounds[1] < -90 ||
    manifest.bounds[3] > 90
  )
    throw new Error("Invalid ATLAS metadata");
  if (
    (manifest as { routing?: unknown }).routing !== undefined ||
    manifest.capabilities.includes("walking-routing") ||
    manifest.capabilities.includes("paged-walking-routing")
  )
    throw new Error("Legacy walking routing is not supported in ATLAS v3");
  if (
    manifest.tileLayers !== undefined &&
    (!Array.isArray(manifest.tileLayers) ||
      manifest.tileLayers.some((l) => !MAP_LAYERS.includes(l)) ||
      new Set(manifest.tileLayers).size !== manifest.tileLayers.length)
  )
    throw new Error("Invalid map layer catalog");
  validateComposition(manifest.composition);
  if (
    manifest.capabilities.includes("map-composition") !== !!manifest.composition
  )
    throw new Error("Composition capability mismatch");
  validateRasters(manifest.rasters);
  validateFamilies(manifest.families);
  if (
    manifest.capabilities.includes("raster-rendering") !==
    !!manifest.rasters?.length
  )
    throw new Error("Raster capability mismatch");
  if (manifest.buildingHeights) {
    const h = manifest.buildingHeights;
    if (
      ![h.tagged, h.estimated, h.missing].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      !Number.isFinite(h.maxMeters) ||
      h.maxMeters < 0 ||
      h.maxMeters > 2000
    )
      throw new Error("Invalid building height metadata");
  }
  if (manifest.capabilities.includes("map-labels") && manifest.labelZoom !== 12)
    throw new Error("Invalid label grid");
  if (
    manifest.capabilities.includes("feature-extraction") &&
    manifest.featureZoom !== 12
  )
    throw new Error("Invalid feature grid");
  if (
    manifest.featureSchema !== undefined &&
    (manifest.featureSchema !== 2 ||
      !manifest.capabilities.includes("feature-extraction"))
  )
    throw new Error("Invalid feature schema");
  if (manifest.amendment) {
    const a = manifest.amendment;
    if (
      a.version !== 1 ||
      !/^[a-f0-9]{64}$/.test(a.parentSnapshot) ||
      !/^[a-f0-9]{64}$/.test(a.sourceSnapshot) ||
      typeof a.builder !== "string" ||
      !a.builder ||
      !Array.isArray(a.addedFamilies) ||
      !a.addedFamilies.length ||
      a.addedFamilies.some((f) => typeof f !== "string" || !f) ||
      !Number.isInteger(a.routingPaddingCells) ||
      a.routingPaddingCells < 0 ||
      a.routingPaddingCells > 4
    )
      throw new Error("Invalid amendment provenance");
  }
  if (manifest.selection) {
    const s = manifest.selection;
    if (
      !Array.isArray(s.polygon) ||
      s.polygon.length < 3 ||
      s.polygon.length > 128 ||
      !s.polygon.every(
        (p) =>
          Array.isArray(p) &&
          p.length === 2 &&
          p.every(Number.isFinite) &&
          Math.abs(p[0]) <= 180 &&
          Math.abs(p[1]) <= 85,
      ) ||
      typeof s.parentSnapshot !== "string" ||
      !/^[a-f0-9]{64}$/.test(s.parentSnapshot) ||
      typeof s.boundaryPolicy !== "string"
    )
      throw new Error("Invalid selection metadata");
  }
  if (
    manifest.featureKinds &&
    (!Array.isArray(manifest.featureKinds) ||
      new Set(manifest.featureKinds).size !== manifest.featureKinds.length ||
      manifest.featureKinds.some(
        (k) =>
          ![
            "buildings",
            "water",
            "railways",
            "roads",
            "land",
            "boundaries",
            "objects",
          ].includes(k),
      ))
  )
    throw new Error("Invalid feature category metadata");
  if (
    manifest.selection?.routingPaddingCells !== undefined &&
    (!Number.isInteger(manifest.selection.routingPaddingCells) ||
      manifest.selection.routingPaddingCells < 0 ||
      manifest.selection.routingPaddingCells > 4)
  )
    throw new Error("Invalid routing selection padding");
  validateTransportMetadata(manifest.transport, manifest.capabilities);
  for (const [capability, key] of [
    ["location-search", "search/locations"],
    ["administrative-boundaries", "boundaries/index"],
    ["boundary-rendering", "boundary-display/index"],
    ["ai-scene", "ai-scene/index"],
    ["source-objects", "objects/index"],
    ["reverse-street", "search/streets"],
  ]) {
    if (
      manifest.capabilities.includes(capability!) &&
      !blocks.some((b) => b.key === key)
    )
      throw new Error(`Missing geocoding block: ${key}`);
  }
  validateBlocks(header, manifest, blocks);
  validateBlocks(header, manifest, pages);
  const pageKeys = new Set<string>();
  for (const p of pages) {
    const validPrefixZoom =
      typeof p.prefix === "string" &&
      (isTilePrefix(p.prefix)
        ? p.z >= manifest.minZoom &&
          p.z <= manifest.maxZoom &&
          !!manifest.tileLayers?.includes(p.prefix.slice(5) as MapLayer)
        : isPackedTilePrefix(p.prefix)
          ? p.z >= manifest.minZoom &&
            p.z <= manifest.maxZoom &&
            !!manifest.tileLayers?.includes(p.prefix.slice(5, -2) as MapLayer)
          : p.prefix.startsWith("raster/")
            ? !!manifest.rasters?.some(
                (r) =>
                  p.prefix === `raster/${r.id}` &&
                  p.z >= r.minZoom &&
                  p.z <= r.maxZoom,
              )
            : p.prefix.startsWith("members/")
              ? p.z === 26 &&
                !!manifest.composition?.members.some(
                  (m) => p.prefix === `members/${m.id}`,
                )
              : isRoutingCell(`${p.prefix}/`)
                ? routingZoomValid(manifest, p.prefix, p.z)
                : /^labels\/(roads|pois)\/(13|14|15|16|17)$/.test(p.prefix)
                  ? p.z === manifest.labelZoom
                  : fixedPrefixZoom(p.prefix) !== undefined
                    ? p.z === fixedPrefixZoom(p.prefix)
                    : /^features\/(buildings|water|railways|roads|land)$/.test(
                        p.prefix,
                      ) && p.z === manifest.featureZoom);
    const validPageCodec =
      p.codec === "gzip" ||
      (header.version === FORMAT_VERSION && p.codec === "zstd");
    if (
      ![p.z, p.x, p.y, p.count].every(Number.isInteger) ||
      !validPrefixZoom ||
      p.x < 0 ||
      p.y < 0 ||
      p.x >= Math.ceil(2 ** p.z / INDEX_PAGE_SIZE) ||
      p.y >= Math.ceil(2 ** p.z / INDEX_PAGE_SIZE) ||
      p.count < 1 ||
      p.count > INDEX_PAGE_SIZE ** 2 ||
      p.rawLength! > MAX_METADATA ||
      !validPageCodec ||
      (p.merkleHash !== undefined && !/^[a-f0-9]{64}$/.test(p.merkleHash)) ||
      p.key !== pageKey(p.prefix, p.z, p.x, p.y) ||
      pageKeys.has(p.key)
    )
      throw new Error("Invalid ATLAS directory page");
    pageKeys.add(p.key);
  }
  const pagesEnd = pages.length
    ? pages[pages.length - 1]!.offset + pages[pages.length - 1]!.length
    : blocks.length
      ? blocks[blocks.length - 1]!.offset + blocks[blocks.length - 1]!.length
      : 0;
  let families: DataFamilyV4[] = [];
  if (header.version === FORMAT_VERSION && root.families !== undefined) {
    validateFamiliesV4(
      root.families,
      pagesEnd,
      header.indexOffset - HEADER_SIZE,
    );
    families = root.families;
  }
  const payloadBound = pages[0]?.offset ?? header.indexOffset - HEADER_SIZE;
  if (
    blocks.some(
      (b) =>
        (spatialAddress(b.key) !== null && !/^labels\/\d+\//.test(b.key)) ||
        b.key.startsWith("index/") ||
        b.offset + b.length > payloadBound,
    )
  )
    throw new Error("Invalid ATLAS root directory");
  for (const mode of TRANSPORT_MODES) {
    const prefix = `routing/${mode}/cells`;
    const count = pages
      .filter((p) => p.prefix === prefix)
      .reduce((n, p) => n + p.count, 0);
    if (count !== (manifest.transport?.profiles[mode]?.count ?? 0))
      throw new Error("Transport cell directory mismatch");
  }
  const tileCount = pages
    .filter((p) => isTilePrefix(p.prefix) || isPackedTilePrefix(p.prefix))
    .reduce((n, p) => n + p.count, 0);
  return {
    header,
    manifest,
    families,
    blocks,
    pages,
    tileCount,
    blockCount: blocks.length + pages.reduce((n, p) => n + p.count, 0),
  };
}

export function validateBlocks(
  header: Header,
  manifest: Manifest,
  blocks: Block[],
) {
  if (!Array.isArray(blocks)) throw new Error("Invalid ATLAS block directory");
  const maxOffset = header.indexOffset - HEADER_SIZE;
  const keys = new Set<string>();
  let end = 0;
  for (const block of blocks) {
    const validCodec =
      block.codec === undefined ||
      block.codec === "gzip" ||
      (header.version === FORMAT_VERSION && block.codec === "zstd");
    if (
      !validCodec ||
      (block.codec !== undefined &&
        (!Number.isSafeInteger(block.rawLength) ||
          block.rawLength! < 0 ||
          block.rawLength! > 768 * 1024 * 1024)) ||
      (block.codec === undefined && block.rawLength !== undefined) ||
      typeof block.key !== "string" ||
      keys.has(block.key) ||
      !Number.isSafeInteger(block.offset) ||
      !Number.isSafeInteger(block.length) ||
      block.offset < end ||
      block.length < 0 ||
      block.offset + block.length > maxOffset ||
      !/^[a-f0-9]{64}$/.test(block.hash)
    )
      throw new Error("Invalid ATLAS block directory");
    if (
      block.key.startsWith("labels/") &&
      block.key !== "labels/places" &&
      !block.key.startsWith("labels/settlements/")
    ) {
      const match =
        /^labels\/(\d+)\/(\d+)\/(\d+)(?:\/(roads|pois)\/(13|14|15|16|17))?$/.exec(
          block.key,
        );
      if (
        !match ||
        Number(match[1]) !== manifest.labelZoom ||
        Number(match[2]) >= 2 ** manifest.labelZoom! ||
        Number(match[3]) >= 2 ** manifest.labelZoom!
      )
        throw new Error("Invalid label address");
    }
    if (
      block.key.startsWith("labels/settlements/") ||
      block.key.startsWith("query/peaks-data/")
    ) {
      const a = spatialAddress(block.key);
      if (
        !a ||
        a.z !== fixedPrefixZoom(a.prefix) ||
        a.x >= 256 ||
        a.y >= 256 ||
        (block.rawLength ?? block.length) > 4 * 1024 * 1024
      )
        throw new Error("Invalid geographic semantic page");
    }
    if (
      block.key.startsWith("boundaries/") &&
      block.key !== "boundaries/index"
    ) {
      const a = spatialAddress(block.key);
      if (
        !a ||
        a.z !== fixedPrefixZoom(a.prefix) ||
        a.x >= 65536 ||
        a.y >= 65536 ||
        block.key !== `${a.prefix}/16/${a.x}/${a.y}` ||
        (a.prefix === "boundaries/records" &&
          (block.rawLength ?? block.length) > 1024 ** 2)
      )
        throw new Error("Invalid boundary block address or size");
    }
    if (
      block.key.startsWith("boundary-display/") &&
      block.key !== "boundary-display/index"
    ) {
      const a = spatialAddress(block.key);
      if (
        !a ||
        a.z !== fixedPrefixZoom(a.prefix) ||
        a.x >= 65536 ||
        a.y >= 65536 ||
        (block.rawLength ?? block.length) > 1024 ** 2
      )
        throw new Error("Invalid administrative display block");
    }
    if (block.key.startsWith("members/")) {
      const a = spatialAddress(block.key),
        member = manifest.composition?.members.find(
          (m) => a?.prefix === `members/${m.id}`,
        );
      if (
        !a ||
        !member ||
        a.z !== 26 ||
        a.y !== 0 ||
        a.x < 0 ||
        a.x >= Math.ceil(member.bytes / MEMBER_CHUNK_BYTES) ||
        block.codec ||
        block.length !==
          Math.min(MEMBER_CHUNK_BYTES, member.bytes - a.x * MEMBER_CHUNK_BYTES)
      )
        throw new Error("Invalid embedded member block");
    }
    if (block.key.startsWith("objects/") && block.key !== "objects/index") {
      const a = spatialAddress(block.key);
      if (
        !a ||
        a.z !== fixedPrefixZoom(a.prefix) ||
        a.x >= 2 ** 26 ||
        a.y >= 2 ** 26 ||
        (block.rawLength ?? block.length) > 4 * 1024 ** 2
      )
        throw new Error("Invalid source-object block address or size");
    }
    if (block.key.startsWith("features/") && block.key !== "features/geojson") {
      const a = spatialAddress(block.key);
      if (
        !a ||
        a.z !== (fixedPrefixZoom(a.prefix) ?? manifest.featureZoom) ||
        ((a.prefix === "features/attributes" ||
          a.prefix === "features/geometry") &&
          (manifest.featureSchema !== 2 ||
            (block.rawLength ?? block.length) > 4 * 1024 ** 2)) ||
        a.x < 0 ||
        a.y < 0 ||
        a.x >= 2 ** a.z ||
        a.y >= 2 ** a.z
      )
        throw new Error("Invalid feature address");
    }
    if (
      block.key.startsWith("search/") &&
      !["search/locations", "search/streets"].includes(block.key)
    ) {
      const a = spatialAddress(block.key);
      if (
        !a ||
        a.z !== fixedPrefixZoom(a.prefix) ||
        a.x >= 2 ** a.z ||
        a.y >= 2 ** a.z ||
        block.key !== `${a.prefix}/${a.z}/${a.x}/${a.y}` ||
        (block.rawLength ?? block.length) > 4 * 1024 * 1024
      )
        throw new Error("Invalid search page address or size");
    }
    if (isRoutingCell(block.key)) {
      const a = spatialAddress(block.key);
      const mode = block.key.split("/")[1] as TransportMode;
      const codec = manifest.transport?.profiles[mode]?.codec;
      if (
        !a ||
        !routingZoomValid(manifest, a.prefix, a.z) ||
        a.x >= 2 ** a.z ||
        a.y >= 2 ** a.z ||
        block.key !== `${a.prefix}/${a.z}/${a.x}/${a.y}` ||
        (block.rawLength ?? block.length) >
          (codec === "rcl2" ? 16 : 20) * 1024 * 1024
      )
        throw new Error("Invalid routing cell address or size");
    }
    if (block.key.startsWith("raster/")) {
      const a = spatialAddress(block.key),
        r = manifest.rasters?.find((r) => a?.prefix === `raster/${r.id}`);
      if (
        !a ||
        !r ||
        a.z < r.minZoom ||
        a.z > r.maxZoom ||
        a.x >= 2 ** a.z ||
        a.y >= 2 ** a.z ||
        block.key !== `${a.prefix}/${a.z}/${a.x}/${a.y}` ||
        (block.rawLength ?? block.length) > 8 * 1024 ** 2
      )
        throw new Error("Invalid raster tile address or size");
    }
    if (block.key.startsWith("tile/")) {
      const layer = tileLayer(block.key);
      const addr = spatialAddress(block.key);
      const isPacked = !!addr?.packed;
      const maxCoord = isPacked ? Math.ceil(2 ** block.z! / 4) : 2 ** block.z!;
      const expectedKey = isPacked
        ? `tile/${layer}/${block.z}/p/${block.x}/${block.y}`
        : `tile/${layer}/${block.z}/${block.x}/${block.y}`;
      if (
        ![block.z, block.x, block.y].every(Number.isInteger) ||
        block.z! < manifest.minZoom ||
        block.z! > manifest.maxZoom ||
        block.x! < 0 ||
        block.y! < 0 ||
        block.x! >= maxCoord ||
        block.y! >= maxCoord ||
        !layer ||
        !manifest.tileLayers?.includes(layer) ||
        block.key !== expectedKey
      )
        throw new Error("Invalid tile address");
    }
    keys.add(block.key);
    end = block.offset + block.length;
  }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure-JS FIPS 180-4 SHA-256 fallback for plain LAN HTTP origins where `crypto.subtle` is unavailable. */
export function sha256Fallback(bytes: Uint8Array): string {
  const len = bytes.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) & ~63) >>> 0;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a,
    h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4,
      f = h5,
      g = h6,
      h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, "0"))
    .join("");
}

import { installRandomUuidPolyfill, randomUuid } from "./uuid";
export { installRandomUuidPolyfill, randomUuid };
installRandomUuidPolyfill();

export async function sha256(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      bytes as Uint8Array<ArrayBuffer>,
    );
    return Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  }
  return sha256Fallback(bytes);
}
registerSha256Hex(sha256);
export function project(lon: number, lat: number): [number, number] {
  const radians =
    (Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI) / 180;
  return [
    (lon + 180) / 360,
    (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2,
  ];
}
export function unproject(x: number, y: number): [number, number] {
  return [
    x * 360 - 180,
    (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI,
  ];
}

export {
  DEFAULT_CANONICAL_COMPILER_PIN,
  MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES,
  SNAPSHOT_ANNOUNCEMENT_D_PREFIX,
  SNAPSHOT_ANNOUNCEMENT_KIND,
  SNAPSHOT_ANNOUNCEMENT_TAG_T,
  SNAPSHOT_ANNOUNCEMENT_V4_TAG_T,
  SNAPSHOT_ANNOUNCEMENT_VERSION,
  canonicalSnapshotDTag,
  normalizeSnapshotAnnouncement,
  serializeSnapshotAnnouncement,
  signSnapshotAnnouncement,
  verifySnapshotAnnouncement,
  type CanonicalCompilerPin,
  type CanonicalOceanSource,
  type CanonicalPbfSource,
  type SnapshotAnnouncementContent,
  type VerifiedSnapshotAnnouncement,
  type VerifySnapshotAnnouncementOptions,
} from "./snapshot-announcement";
