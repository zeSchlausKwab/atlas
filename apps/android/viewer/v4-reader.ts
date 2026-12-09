/**
 * Pure ATLAS v4 hash-addressed catalog reader for native FIPS / WebView clients.
 *
 * Consumes signed catalog offers (`formatVersion: 4` with `manifest` + `families`)
 * directly by SHA-256 (`FAM1` → `PAG1` → payload blocks), with zero v3 Hashtree
 * nodes, zero archive byte offsets, and full Merkle verification.
 */
import {
  BudgetCache,
  DecodedCache,
  type DEFAULT_DECODED_BUDGETS,
} from "../../../packages/format/src/cache";
import {
  INDEX_PAGE_SIZE,
  MAP_LAYERS,
  sha256,
  spatialAddress,
  tileLayer,
  type Block,
  type BlockCodec,
  type DataFamilyV4,
  type Manifest,
  type MapLayer,
  type PackageIndex,
} from "../../../packages/format/src/index";
import {
  PAGE_KIND_ROOT,
  computePag1ContentHash,
  decodeFam1,
  decodePag1,
  decompressDirectoryBlob,
  verifyFam1MerkleRoot,
  type Fam1PageRef,
  type Fam1Root,
  type Pag1Entry,
} from "../../../packages/format/src/merkle";
import {
  decompress,
  purposeOf,
  type AtlasReader,
  type DataPurpose,
  type ReadEvent,
  type TransferPurpose,
} from "../../../packages/format/src/reader";
import { extractTpk1Tile } from "../../../packages/format/src/tiles";

export interface V4CatalogFamily {
  id: string;
  schema: { id: string; version: number };
  merkleRoot: string;
  directoryRootHash: string;
  directoryRootLength: number;
  directoryRootCodec: BlockCodec;
  blockPrefix: string;
  encoding: string;
  coverage: {
    bounds: [number, number, number, number];
    minZoom?: number;
    maxZoom?: number;
  };
  bytes: number;
  blockCount: number;
  tilePack?: { minZoom: number; packSize: 4 | 8 };
}

export interface V4CatalogOffer {
  id: string;
  formatVersion: 4;
  url: string;
  bytes: number;
  manifest: Manifest;
  families: V4CatalogFamily[];
}

export type V4BlobFetcher = (
  hash: string,
  signal: AbortSignal,
) => Promise<Uint8Array>;

export interface V4CatalogReaderOptions {
  purposes?: readonly DataPurpose[];
  decodedCache?: DecodedCache;
  cacheBudgets?: Partial<typeof DEFAULT_DECODED_BUDGETS>;
  directoryBudget?: number;
  /** Skip redundant payload SHA-256 checks when native transport already verified hashes. */
  skipHashCheck?: boolean;
  onRead?: (event: ReadEvent) => void;
}

const PAGE_COORD_STRIDE = 0x4000000;
const SPATIAL_PAGE_KEY_RE = /^index\/(.+)\/(\d+)\/(\d+)\/(\d+)$/;

interface SpatialRefBucket {
  byCoord: Map<number, Fam1PageRef>;
  list: Fam1PageRef[];
}

interface ParsedFam1 {
  root: Fam1Root;
  rootPages: Fam1PageRef[];
  spatialIndex: Map<string, SpatialRefBucket>;
}

function parseFam1Index(root: Fam1Root): ParsedFam1 {
  const rootPages: Fam1PageRef[] = [];
  const spatialIndex = new Map<string, SpatialRefBucket>();
  for (const ref of root.pages) {
    if (ref.pageKind === PAGE_KIND_ROOT) {
      rootPages.push(ref);
      continue;
    }
    const match = SPATIAL_PAGE_KEY_RE.exec(ref.pageKey);
    if (!match) continue;
    const prefix = match[1]!;
    const z = ref.z ?? Number(match[2]);
    const px = ref.px ?? Number(match[3]);
    const py = ref.py ?? Number(match[4]);
    const bucketKey = `${prefix}\0${z}`;
    let bucket = spatialIndex.get(bucketKey);
    if (!bucket) {
      bucket = { byCoord: new Map(), list: [] };
      spatialIndex.set(bucketKey, bucket);
    }
    bucket.byCoord.set(py * PAGE_COORD_STRIDE + px, ref);
    bucket.list.push(ref);
  }
  return { root, rootPages, spatialIndex };
}

function refsForRange(
  parsed: ParsedFam1,
  prefix: string,
  z: number,
  xmin: number,
  xmax: number,
  ymin: number,
  ymax: number,
): Fam1PageRef[] {
  const bucket = parsed.spatialIndex.get(`${prefix}\0${z}`);
  if (!bucket) return [];
  const px0 = Math.floor(xmin / INDEX_PAGE_SIZE);
  const px1 = Math.floor(xmax / INDEX_PAGE_SIZE);
  const py0 = Math.floor(ymin / INDEX_PAGE_SIZE);
  const py1 = Math.floor(ymax / INDEX_PAGE_SIZE);
  if (px1 < px0 || py1 < py0) return [];
  const span = (px1 - px0 + 1) * (py1 - py0 + 1);
  if (span <= bucket.list.length) {
    const out: Fam1PageRef[] = [];
    for (let py = py0; py <= py1; py++) {
      const row = py * PAGE_COORD_STRIDE;
      for (let px = px0; px <= px1; px++) {
        const ref = bucket.byCoord.get(row + px);
        if (ref) out.push(ref);
      }
    }
    return out;
  }
  return bucket.list.filter(
    (ref) =>
      (ref.px ?? -1) >= px0 &&
      (ref.px ?? -1) <= px1 &&
      (ref.py ?? -1) >= py0 &&
      (ref.py ?? -1) <= py1,
  );
}

function pag1EntryToBlock(entry: Pag1Entry): Block {
  return {
    key: entry.key,
    offset: 0,
    length: entry.storedLength,
    ...(entry.codec ? { codec: entry.codec, rawLength: entry.rawLength } : {}),
    hash: entry.hash,
    features: entry.features,
    ...(entry.z !== undefined
      ? { z: entry.z, x: entry.x, y: entry.y }
      : {}),
  };
}

function compareKeys(a: Block, b: Block): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export class V4CatalogReader {
  readonly index: PackageIndex;
  readonly options: V4CatalogReaderOptions & { store?: undefined };
  offline = false;
  bytesRead = 0;
  requests = 0;
  cacheHits = 0;
  readonly bytesByPurpose: Record<TransferPurpose, number> = {
    directory: 0,
    map: 0,
    labels: 0,
    placeNames: 0,
    streetNames: 0,
    pois: 0,
    routing: 0,
    search: 0,
    queries: 0,
    source: 0,
    features: 0,
    "ai-scene": 0,
  };
  readonly bytesByLayer: Record<MapLayer | "combined", number> = {
    land: 0,
    water: 0,
    buildings: 0,
    roads: 0,
    railways: 0,
    peaks: 0,
    combined: 0,
  };
  readonly cache: DecodedCache;
  private readonly sharedCache: boolean;
  private readonly familiesById = new Map<string, DataFamilyV4>();
  private readonly familiesByPrefixDesc: DataFamilyV4[];
  private readonly famRoots = new Map<string, ParsedFam1>();
  private readonly famRequests = new Map<string, Promise<ParsedFam1>>();
  private readonly pages: BudgetCache<string, Block[]>;
  private readonly pageRequests = new Map<string, Promise<Block[]>>();
  private readonly byKey = new Map<string, Block>();
  private readonly pending = new Map<string, Promise<Uint8Array>>();
  private disposed = false;
  private readonly abort = new AbortController();

  constructor(
    readonly offer: V4CatalogOffer,
    private readonly fetchBlob: V4BlobFetcher,
    options: V4CatalogReaderOptions = {},
  ) {
    if (offer.formatVersion !== 4)
      throw new Error(`Expected ATLAS v4 offer, got ${String(offer.formatVersion)}`);
    this.options = options;
    this.sharedCache = !!options.decodedCache;
    this.cache = options.decodedCache ?? new DecodedCache(options.cacheBudgets);
    this.pages = new BudgetCache(
      options.directoryBudget ?? 8 * 1024 * 1024,
      (blocks) =>
        blocks.reduce(
          (n, b) => n + 192 + b.key.length * 2 + b.hash.length * 2,
          0,
        ),
      (blocks) => {
        for (const b of blocks) this.byKey.delete(b.key);
      },
    );
    const provenance = {
      url: offer.manifest.source?.url ?? offer.url,
      attribution:
        offer.manifest.source?.attribution ??
        "© OpenStreetMap contributors · ODbL",
      fingerprint: offer.manifest.source?.sha256 ?? offer.manifest.snapshot,
    };
    const families: DataFamilyV4[] = offer.families.map((f) => ({
      id: f.id,
      version: 1,
      schema: { id: f.schema.id, version: f.schema.version },
      encoding: f.encoding,
      blockPrefix: f.blockPrefix,
      coverage: {
        bounds: [...f.coverage.bounds],
        ...(f.coverage.minZoom !== undefined
          ? { minZoom: f.coverage.minZoom }
          : {}),
        ...(f.coverage.maxZoom !== undefined
          ? { maxZoom: f.coverage.maxZoom }
          : {}),
      },
      provenance,
      dependencies: [],
      merkleRoot: f.merkleRoot,
      directoryRootOffset: 0,
      directoryRootLength: f.directoryRootLength,
      directoryRootHash: f.directoryRootHash,
      directoryRootCodec: f.directoryRootCodec,
      bytes: f.bytes,
      blockCount: f.blockCount,
      ...(f.tilePack ? { tilePack: { ...f.tilePack } } : {}),
    }));
    for (const f of families) this.familiesById.set(f.id, f);
    this.familiesByPrefixDesc = [...families].sort(
      (a, b) => b.blockPrefix.length - a.blockPrefix.length,
    );
    const manifest: Manifest = {
      ...offer.manifest,
      capabilities: offer.manifest.capabilities ?? [],
    };
    const blockCount = families.reduce((sum, f) => sum + f.blockCount, 0);
    const tileCount = families
      .filter((f) => f.id.startsWith("tile:"))
      .reduce((sum, f) => sum + f.blockCount, 0);
    this.index = {
      header: {
        version: 4,
        flags: 2,
        indexOffset: 0,
        fileLength: offer.bytes,
      },
      manifest,
      blocks: [],
      pages: [],
      families,
      tileCount,
      blockCount,
    };
  }

  asAtlasReader(): AtlasReader {
    return this as unknown as AtlasReader;
  }

  private active() {
    if (this.disposed) throw new Error("Map session closed");
  }

  dispose() {
    this.disposed = true;
    this.abort.abort();
    if (!this.sharedCache) this.cache.clear();
    this.famRoots.clear();
    this.famRequests.clear();
    this.pages.clear();
    this.pageRequests.clear();
    this.byKey.clear();
    this.pending.clear();
  }

  get memory() {
    return { decoded: this.cache.stats, directory: this.pages.stats };
  }

  family(id: string): DataFamilyV4 | undefined {
    return this.familiesById.get(id);
  }

  tilePackSize(layer: MapLayer): 4 | 8 {
    return (
      this.famRoots.get(`tile:${layer}`)?.root.tilePack?.packSize ??
      this.family(`tile:${layer}`)?.tilePack?.packSize ??
      this.index.manifest.tilePack?.packSize ??
      4
    );
  }

  blockDescriptor(key: string): Block | undefined {
    return this.byKey.get(key);
  }

  hasBlock(key: string): boolean {
    if (this.byKey.has(key)) return true;
    if (key === "ocean/solid-leaves") return Boolean(this.family("ocean"));
    if (key === "labels/places")
      return (
        Boolean(this.family("labels")) &&
        this.index.manifest.capabilities.includes("map-labels")
      );
    if (key === "boundary-display/index")
      return Boolean(this.family("boundary-display"));
    return false;
  }

  private familyForKey(key: string): DataFamilyV4 | undefined {
    return this.familiesByPrefixDesc.find((f) => key.startsWith(f.blockPrefix));
  }

  private familyForPrefix(prefix: string): DataFamilyV4 | undefined {
    const probe = prefix.endsWith("/") ? prefix : `${prefix}/`;
    return this.familiesByPrefixDesc.find((f) => probe.startsWith(f.blockPrefix));
  }

  private recordTransfer(key: string, bytes: number) {
    this.requests++;
    this.bytesRead += bytes;
    this.bytesByPurpose[purposeOf(key)] += bytes;
    if (key.startsWith("tile/"))
      this.bytesByLayer[tileLayer(key) ?? "combined"] += bytes;
    this.options.onRead?.({ key, start: 0, end: bytes, bytes, cached: false });
  }

  private async fetchVerifiedBlob(
    key: string,
    expectedHash: string,
    expectedLength: number,
    forceVerify: boolean,
  ): Promise<Uint8Array> {
    this.active();
    const bytes = await this.fetchBlob(expectedHash, this.abort.signal);
    this.active();
    this.recordTransfer(key, bytes.byteLength);
    if (bytes.byteLength !== expectedLength) {
      throw new Error(
        `Blob length mismatch for ${key}: expected ${expectedLength}, got ${bytes.byteLength}`,
      );
    }
    if (forceVerify || !this.options.skipHashCheck) {
      if ((await sha256(bytes)) !== expectedHash) {
        throw new Error(`Integrity check failed: ${key}`);
      }
    }
    return bytes;
  }

  private async loadFamilyRoot(fam: DataFamilyV4): Promise<ParsedFam1> {
    this.active();
    const existing = this.famRoots.get(fam.id);
    if (existing) return existing;
    const inflight = this.famRequests.get(fam.id);
    if (inflight) return inflight;
    const task = (async () => {
      const stored = await this.fetchVerifiedBlob(
        `fam1/${fam.id}`,
        fam.directoryRootHash,
        fam.directoryRootLength,
        true,
      );
      const raw = await decompressDirectoryBlob(stored, fam.directoryRootCodec);
      const root = decodeFam1(raw);
      if (
        root.familyId !== fam.id ||
        !(await verifyFam1MerkleRoot(root, fam.merkleRoot))
      ) {
        throw new Error(`FAM1 Merkle root verification failed: ${fam.id}`);
      }
      this.active();
      const parsed = parseFam1Index(root);
      this.famRoots.set(fam.id, parsed);
      return parsed;
    })();
    this.famRequests.set(fam.id, task);
    try {
      return await task;
    } finally {
      this.famRequests.delete(fam.id);
    }
  }

  private pageCacheKey(famId: string, pageKey: string): string {
    return `${famId}\0${pageKey}`;
  }

  private async loadFamilyPage(
    fam: DataFamilyV4,
    ref: Fam1PageRef,
  ): Promise<Block[]> {
    this.active();
    const cacheKey = this.pageCacheKey(fam.id, ref.pageKey);
    const cached = this.pages.get(cacheKey);
    if (cached) return cached;
    const inflight = this.pageRequests.get(cacheKey);
    if (inflight) return inflight;
    const task = (async () => {
      const stored = await this.fetchVerifiedBlob(
        `pag1/${ref.pageKey}`,
        ref.pageBlobHash,
        ref.pageBlobLength,
        true,
      );
      const raw = await decompressDirectoryBlob(
        stored,
        ref.pageCodec,
        ref.pageRawLength,
        true,
      );
      const page = decodePag1(raw);
      if (page.pageKey !== ref.pageKey) {
        throw new Error(`PAG1 pageKey mismatch: ${ref.pageKey}`);
      }
      if ((await computePag1ContentHash(page)) !== ref.pageContentHash) {
        throw new Error(`PAG1 Merkle hash mismatch: ${ref.pageKey}`);
      }
      this.active();
      const blocks = page.entries.map(pag1EntryToBlock);
      for (const b of blocks) this.byKey.set(b.key, b);
      this.pages.set(cacheKey, blocks);
      return blocks;
    })();
    this.pageRequests.set(cacheKey, task);
    try {
      return await task;
    } finally {
      this.pageRequests.delete(cacheKey);
    }
  }

  private activeTileLayers(layers: readonly MapLayer[]): MapLayer[] {
    if (!layers.length) return [];
    const declared = this.index.manifest.tileLayers;
    return layers.filter(
      (l) =>
        (!declared || declared.includes(l)) &&
        this.familiesById.has(`tile:${l}`),
    );
  }

  private spatialCached(
    prefixes: string[],
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ): Block[] {
    const result: Block[] = [];
    if ((xmax - xmin + 1) * (ymax - ymin + 1) * prefixes.length <= 65536) {
      for (const prefix of prefixes) {
        const isPacked = prefix.endsWith("/p");
        const base = isPacked ? prefix.slice(0, -2) : prefix;
        for (let x = xmin; x <= xmax; x++) {
          for (let y = ymin; y <= ymax; y++) {
            const key = isPacked
              ? `${base}/${z}/p/${x}/${y}`
              : `${prefix}/${z}/${x}/${y}`;
            const b = this.byKey.get(key);
            if (b) result.push(b);
          }
        }
      }
    } else {
      for (const b of this.byKey.values()) {
        const a = spatialAddress(b.key);
        if (
          a &&
          prefixes.includes(a.prefix) &&
          a.z === z &&
          a.x >= xmin &&
          a.x <= xmax &&
          a.y >= ymin &&
          a.y <= ymax
        ) {
          result.push(b);
        }
      }
    }
    return result.sort(compareKeys);
  }

  tilesCached(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    layers: readonly MapLayer[] = MAP_LAYERS,
  ) {
    const active = this.activeTileLayers(layers);
    let complete = true;
    const unpackedPrefixes: string[] = [];
    const blocks: Block[] = [];
    for (const layer of active) {
      const famId = `tile:${layer}`;
      const prefix = `tile/${layer}`;
      unpackedPrefixes.push(prefix);
      const parsed = this.famRoots.get(famId);
      if (!parsed) {
        complete = false;
        continue;
      }
      for (const ref of refsForRange(parsed, prefix, z, xmin, xmax, ymin, ymax)) {
        if (this.pages.get(this.pageCacheKey(famId, ref.pageKey)) === undefined) {
          complete = false;
        }
      }
      const packedPrefix = `${prefix}/p`;
      if (parsed.spatialIndex.has(`${packedPrefix}\0${z}`)) {
        const s = this.tilePackSize(layer);
        const px0 = Math.floor(xmin / s);
        const px1 = Math.floor(xmax / s);
        const py0 = Math.floor(ymin / s);
        const py1 = Math.floor(ymax / s);
        for (const ref of refsForRange(
          parsed,
          packedPrefix,
          z,
          px0,
          px1,
          py0,
          py1,
        )) {
          if (
            this.pages.get(this.pageCacheKey(famId, ref.pageKey)) === undefined
          ) {
            complete = false;
          }
        }
        blocks.push(...this.spatialCached([packedPrefix], z, px0, px1, py0, py1));
      }
    }
    if (unpackedPrefixes.length) {
      blocks.push(
        ...this.spatialCached(unpackedPrefixes, z, xmin, xmax, ymin, ymax),
      );
    }
    blocks.sort(compareKeys);
    return { complete, blocks };
  }

  inspectCachedTiles(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    layers: readonly MapLayer[],
  ) {
    const active = this.activeTileLayers(layers);
    const { complete, blocks } = this.tilesCached(
      z,
      xmin,
      xmax,
      ymin,
      ymax,
      active,
    );
    return {
      complete,
      blocks,
      packSize: (layer?: MapLayer) =>
        layer ? this.tilePackSize(layer) : (4 as const),
      unknownPrefixes: () =>
        complete ? [] : active.map((l) => `tile/${l}`),
    };
  }

  async tiles(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    layers: readonly MapLayer[] = MAP_LAYERS,
  ): Promise<Block[]> {
    this.active();
    const active = this.activeTileLayers(layers);
    if (!active.length) return [];
    const famEntries = await Promise.all(
      active.map(async (layer) => {
        const fam = this.family(`tile:${layer}`)!;
        const parsed = await this.loadFamilyRoot(fam);
        return { layer, fam, parsed };
      }),
    );
    const pageJobs: Array<{
      fam: DataFamilyV4;
      ref: Fam1PageRef;
      prefix: string;
      x0: number;
      x1: number;
      y0: number;
      y1: number;
    }> = [];
    for (const { layer, fam, parsed } of famEntries) {
      const prefix = `tile/${layer}`;
      for (const ref of refsForRange(parsed, prefix, z, xmin, xmax, ymin, ymax)) {
        pageJobs.push({
          fam,
          ref,
          prefix,
          x0: xmin,
          x1: xmax,
          y0: ymin,
          y1: ymax,
        });
      }
      const packedPrefix = `${prefix}/p`;
      if (parsed.spatialIndex.has(`${packedPrefix}\0${z}`)) {
        const s = this.tilePackSize(layer);
        const px0 = Math.floor(xmin / s);
        const px1 = Math.floor(xmax / s);
        const py0 = Math.floor(ymin / s);
        const py1 = Math.floor(ymax / s);
        for (const ref of refsForRange(
          parsed,
          packedPrefix,
          z,
          px0,
          px1,
          py0,
          py1,
        )) {
          pageJobs.push({
            fam,
            ref,
            prefix: packedPrefix,
            x0: px0,
            x1: px1,
            y0: py0,
            y1: py1,
          });
        }
      }
    }
    const result: Block[] = [];
    for (let i = 0; i < pageJobs.length; i += 8) {
      const slice = pageJobs.slice(i, i + 8);
      const outcomes = await Promise.allSettled(
        slice.map((job) => this.loadFamilyPage(job.fam, job.ref)),
      );
      for (let j = 0; j < outcomes.length; j++) {
        const outcome = outcomes[j]!;
        if (outcome.status === "rejected") throw outcome.reason;
        const job = slice[j]!;
        for (const b of outcome.value) {
          const a = spatialAddress(b.key);
          if (
            a &&
            a.prefix === job.prefix &&
            a.z === z &&
            a.x >= job.x0 &&
            a.x <= job.x1 &&
            a.y >= job.y0 &&
            a.y <= job.y1
          ) {
            result.push(b);
          }
        }
      }
    }
    return result.sort(compareKeys);
  }

  async spatial(
    prefix: string,
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ): Promise<Block[]> {
    this.active();
    const fam = this.familyForPrefix(prefix);
    if (!fam) return [];
    const parsed = await this.loadFamilyRoot(fam);
    const refs = refsForRange(parsed, prefix, z, xmin, xmax, ymin, ymax);
    const result: Block[] = [];
    for (let i = 0; i < refs.length; i += 8) {
      const slice = refs.slice(i, i + 8);
      const outcomes = await Promise.allSettled(
        slice.map((ref) => this.loadFamilyPage(fam, ref)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
        for (const b of outcome.value) {
          const a = spatialAddress(b.key);
          if (
            a &&
            a.prefix === prefix &&
            a.z === z &&
            a.x >= xmin &&
            a.x <= xmax &&
            a.y >= ymin &&
            a.y <= ymax
          ) {
            result.push(b);
          }
        }
      }
    }
    return result.sort(compareKeys);
  }

  async block(key: string): Promise<Uint8Array> {
    this.active();
    const kind = purposeOf(key);
    const purpose =
      kind === "streetNames" || kind === "pois" || kind === "placeNames"
        ? "labels"
        : kind;
    if (
      this.options.purposes &&
      purpose !== "directory" &&
      !this.options.purposes.includes(purpose)
    ) {
      throw new Error(`Data purpose not enabled: ${purpose}`);
    }
    if (!this.byKey.has(key) && !this.sharedCache) {
      const bytes = this.cache.get(key);
      if (bytes) {
        this.cacheHits++;
        this.options.onRead?.({ key, start: 0, end: 0, bytes: 0, cached: true });
        return bytes;
      }
    }
    let block = this.byKey.get(key);
    const address = spatialAddress(key);
    if (!block) {
      const fam = this.familyForKey(key);
      if (fam) {
        const parsed = await this.loadFamilyRoot(fam);
        if (address) {
          const refs = refsForRange(
            parsed,
            address.prefix,
            address.z,
            address.x,
            address.x,
            address.y,
            address.y,
          );
          for (const ref of refs) {
            const loaded = await this.loadFamilyPage(fam, ref);
            const hit = loaded.find((b) => b.key === key);
            if (hit) {
              block = hit;
              break;
            }
          }
          // Transparent TPK1 fallback for individual tile keys packed in a 4x4/8x8 pack.
          if (!block && !address.packed && address.prefix.startsWith("tile/")) {
            const layer = tileLayer(key);
            const packedPrefix = layer ? `tile/${layer}/p` : undefined;
            if (
              layer &&
              packedPrefix &&
              parsed.spatialIndex.has(`${packedPrefix}\0${address.z}`)
            ) {
              const s = this.tilePackSize(layer);
              const px = Math.floor(address.x / s);
              const py = Math.floor(address.y / s);
              const packKey = `tile/${layer}/${address.z}/p/${px}/${py}`;
              let packBlock = this.byKey.get(packKey);
              if (!packBlock) {
                const packRefs = refsForRange(
                  parsed,
                  packedPrefix,
                  address.z,
                  px,
                  px,
                  py,
                  py,
                );
                for (const ref of packRefs) {
                  const loaded = await this.loadFamilyPage(fam, ref);
                  const hit = loaded.find((b) => b.key === packKey);
                  if (hit) {
                    packBlock = hit;
                    break;
                  }
                }
              }
              if (packBlock) {
                const packBytes = await this.readBlock(packBlock);
                const tileBytes = extractTpk1Tile(
                  packBytes,
                  address.x - px * s,
                  address.y - py * s,
                );
                if (tileBytes) return tileBytes;
              }
            }
          }
        } else {
          for (const ref of parsed.rootPages) {
            const loaded = await this.loadFamilyPage(fam, ref);
            const hit = loaded.find((b) => b.key === key);
            if (hit) {
              block = hit;
              break;
            }
          }
        }
      }
    }
    if (!block) throw new Error(`Block not present in this package: ${key}`);
    return this.readBlock(block);
  }

  private async readBlock(block: Block): Promise<Uint8Array> {
    this.active();
    const key = block.key;
    const cached = this.cache.get(key, block.hash);
    if (cached) {
      this.cacheHits++;
      this.options.onRead?.({
        key,
        start: 0,
        end: block.length,
        bytes: 0,
        cached: true,
      });
      return cached;
    }
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const task = (async () => {
      if (this.offline) throw new Error(`Not cached: ${key}`);
      const stored = await this.fetchVerifiedBlob(
        key,
        block.hash,
        block.length,
        false,
      );
      const decoded =
        block.codec === "gzip" || block.codec === "zstd"
          ? await decompress(stored, block.rawLength!, block.codec)
          : stored;
      this.active();
      this.cache.set(key, decoded, block.hash);
      return decoded;
    })();
    this.pending.set(key, task);
    try {
      return await task;
    } finally {
      this.pending.delete(key);
    }
  }
}
