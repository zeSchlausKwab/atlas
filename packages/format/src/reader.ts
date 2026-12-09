import { peakSummary } from "./peaks";
import {
  BudgetCache,
  DecodedCache,
  type DEFAULT_DECODED_BUDGETS,
} from "./cache";
import type { BlockStore } from "./store";
import {
  HEADER_SIZE,
  INDEX_PAGE_SIZE,
  MAP_LAYERS,
  decodeIndex,
  parseHeader,
  sha256,
  spatialAddress,
  tileLayer,
  validateBlocks,
  type Block,
  type BlockCodec,
  type DataFamilyV4,
  type IndexPage,
  type MapLayer,
  type PackageIndex,
  type Peak,
} from "./index";
import {
  computePag1ContentHash,
  decodeFam1,
  decodePag1,
  decompressDirectoryBlob,
  verifyFam1MerkleRoot,
  type Fam1Root,
  type Pag1Page,
} from "./merkle";
import { extractTpk1Tile } from "./tiles";
import { zstdDecompress } from "./zstd";

export type DataPurpose =
  | "map"
  | "labels"
  | "routing"
  | "search"
  | "queries"
  | "source"
  | "ai-scene"
  | "features";
export type TransferPurpose =
  | DataPurpose
  | "directory"
  | "placeNames"
  | "streetNames"
  | "pois";
export function purposeOf(key: string): TransferPurpose {
  if (
    key === "header" ||
    key === "index" ||
    key.startsWith("index/") ||
    key.startsWith("fam1/") ||
    key.startsWith("pag1/")
  )
    return "directory";
  if (
    key.startsWith("tile/") ||
    key.startsWith("ocean/") ||
    key.startsWith("raster/") ||
    key.startsWith("dem/") ||
    key.startsWith("boundary-display/")
  )
    return "map";
  if (
    key.startsWith("boundaries/") ||
    key.startsWith("objects/") ||
    key.startsWith("scene/river-reach/") ||
    key.startsWith("scene/regional/")
  )
    return "features";
  if (key.startsWith("features/") && key !== "features/geojson")
    return "features";
  if (key === "labels/places" || key.startsWith("labels/settlements/"))
    return "placeNames";
  if (key.startsWith("labels/"))
    return key.includes("/roads/")
      ? "streetNames"
      : key.includes("/pois/")
        ? "pois"
        : "labels";
  if (key.startsWith("ai-scene/")) return "ai-scene";
  if (key.startsWith("routing/") || key.startsWith("transit/"))
    return "routing";
  if (key.startsWith("search/")) return "search";
  if (key.startsWith("query/") || key.startsWith("poi/") || key.startsWith("knowledge/"))
    return "queries";
  return "source";
}
export interface ReadEvent {
  key: string;
  start: number;
  end: number;
  bytes: number;
  cached: boolean;
}
export interface ByteSource {
  read(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** True when bytes returned by read() are already cryptographically verified (e.g. Hashtree Merkle proof). */
  readonly verifiedReads?: boolean;
}
export { HttpSource } from "./http-source";
export { RemoteSource } from "./remote-source";
export class FileSource implements ByteSource {
  constructor(readonly file: Blob) {}
  async read(start: number, end: number) {
    if (end > this.file.size) throw new Error("Truncated local package");
    return new Uint8Array(await this.file.slice(start, end).arrayBuffer());
  }
}

const PAGE_COORD_STRIDE = 0x4000000; // 2^26, safely > ceil(2^26 / INDEX_PAGE_SIZE)
interface SpatialPageBucket {
  byCoord: Map<number, IndexPage>;
  list: IndexPage[];
}
type SpatialPageIndex = Map<string, SpatialPageBucket>;

function buildPageIndex(pages: readonly IndexPage[]): SpatialPageIndex {
  const index: SpatialPageIndex = new Map();
  for (const page of pages) {
    const bucketKey = `${page.prefix}\0${page.z}`;
    let bucket = index.get(bucketKey);
    if (!bucket) {
      bucket = { byCoord: new Map(), list: [] };
      index.set(bucketKey, bucket);
    }
    bucket.byCoord.set(page.y * PAGE_COORD_STRIDE + page.x, page);
    bucket.list.push(page);
  }
  return index;
}

export class AtlasReader {
  private _index!: PackageIndex;
  get index(): PackageIndex {
    return this._index;
  }
  set index(value: PackageIndex) {
    this._index = value;
    this.pages.clear();
    this.pageIndex = value?.pages ? buildPageIndex(value.pages) : new Map();
    this.byKey = value?.blocks
      ? new Map(value.blocks.map((b) => [b.key, b]))
      : new Map();
  }
  offline = false;
  bytesRead = 0;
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
  requests = 0;
  cacheHits = 0;
  readonly cache: DecodedCache;
  private readonly sharedCache: boolean;
  private disposed = false;
  private abort = new AbortController();
  private active() {
    if (this.disposed) throw new Error("Map session closed");
  }
  /** Invalidate late reads before clearing persistent storage. */
  dispose() {
    this.disposed = true;
    this.abort.abort();
    if (!this.sharedCache) this.cache.clear();
    this.pages.clear();
    this.byKey.clear();
  }
  private pending = new Map<string, Promise<Uint8Array>>();
  private pages: BudgetCache<string, Block[]>;
  private pageRequests = new Map<string, Promise<Block[]>>();
  private pageIndex: SpatialPageIndex = new Map();
  private byKey = new Map<string, Block>();
  constructor(
    readonly source: ByteSource,
    readonly onRead?: (event: ReadEvent) => void,
    readonly options: {
      purposes?: readonly DataPurpose[];
      store?: BlockStore;
      sourceId?: string;
      /** Optional shared content-addressed `DecodedCache` reused across revisions. */
      decodedCache?: DecodedCache;
      cacheBudgets?: Partial<typeof DEFAULT_DECODED_BUDGETS>;
      /** Estimated retained descriptor bytes, excluding the immutable root. */
      directoryBudget?: number;
      /** Called before cached or fetched block decoding; scoped consumers enforce resource budgets here. */
      beforeBlock?: (block: Block) => void;
      /** Observe completed source transfers, including independent scoped forks. Cache hits do not transfer bytes. */
      onTransfer?: (event: ReadEvent) => void;
      /** Skip per-block SHA-256 verification when explicitly requested (or set false to force checks even on verifiedReads sources). */
      skipHashCheck?: boolean;
      /** Optional per-read trust hook returning true when the bytes are already cryptographically verified. */
      isReadVerified?: (block: Block, fromStore: boolean) => boolean;
    } = {},
  ) {
    this.sharedCache = !!options.decodedCache;
    this.cache = options.decodedCache ?? new DecodedCache(options.cacheBudgets);
    this.pages = new BudgetCache(
      options.directoryBudget ?? 16 * 1024 * 1024,
      (blocks) =>
        blocks.reduce(
          (n, b) => n + 192 + b.key.length * 2 + b.hash.length * 2,
          0,
        ),
      (blocks) => {
        for (const b of blocks) this.byKey.delete(b.key);
      },
    );
  }
  /** An independent session pinned to this verified immutable index; changing its policy never changes the map reader. */
  fork(options: AtlasReader["options"] = {}, source: ByteSource = this.source) {
    this.active();
    const reader = new AtlasReader(source, undefined, {
      ...this.options,
      ...options,
    });
    // Share the immutable opened index and spatial page index directly (no O(N) structuredClone).
    reader._index = this._index;
    if (this.pageIndex.size === 0 && this._index?.pages?.length) {
      this.pageIndex = buildPageIndex(this._index.pages);
    }
    reader.pageIndex = this.pageIndex;
    reader.byKey = new Map((this._index?.blocks ?? []).map((b) => [b.key, b]));
    for (const [key, blocks] of this.pages) {
      for (const b of blocks) reader.byKey.set(b.key, b);
      reader.pages.set(key, blocks);
    }
    if (!options.decodedCache && !this.sharedCache) {
      this.cache.copyTo(reader.cache);
    }
    reader.offline = this.offline;
    return reader;
  }
  get memory() {
    return { decoded: this.cache.stats, directory: this.pages.stats };
  }
  /** O(1) lookup for root or currently-loaded spatial block descriptors. */
  blockDescriptor(key: string): Block | undefined {
    return this.byKey.get(key);
  }
  /** Look up a v4 family descriptor by ID (e.g. `"tile:roads"`). */
  family(id: string): DataFamilyV4 | undefined {
    return this.index?.families.find((f) => f.id === id);
  }
  /** Pack granularity (`4` or `8`) for a display tile layer (defaults to `4`). */
  tilePackSize(layer: MapLayer): 4 | 8 {
    return (
      this.family(`tile:${layer}`)?.tilePack?.packSize ??
      this.index?.manifest.tilePack?.packSize ??
      4
    );
  }
  async open() {
    this.active();
    let headerBytes: Uint8Array, indexBytes: Uint8Array;
    try {
      headerBytes = await this.readRange("header", 0, HEADER_SIZE);
      const header = parseHeader(headerBytes);
      indexBytes = await this.readRange(
        "index",
        header.indexOffset,
        header.fileLength,
      );
    } catch (error) {
      // Only transport failures permit using a previously validated snapshot.
      if (!(error instanceof TypeError) || !this.options.sourceId) throw error;
      const saved = await this.options.store?.getIndex(this.options.sourceId);
      if (!saved) throw error;
      headerBytes = saved.header;
      indexBytes = saved.index;
      this.offline = true;
    }
    this.active();
    this.index = await decodeIndex(parseHeader(headerBytes), indexBytes);
    this.active();
    if (this.options.sourceId)
      await this.options.store?.putIndex(this.options.sourceId, {
        header: headerBytes,
        index: indexBytes,
      });
    return this;
  }
  private async readRange(key: string, start: number, end: number) {
    this.active();
    const bytes = await this.source.read(start, end, this.abort.signal);
    this.active();
    this.requests++;
    this.bytesRead += bytes.length;
    this.bytesByPurpose[purposeOf(key)] += bytes.length;
    if (key.startsWith("tile/"))
      this.bytesByLayer[tileLayer(key) ?? "combined"] += bytes.length;
    const event = { key, start, end, bytes: bytes.length, cached: false };
    this.onRead?.(event);
    this.options.onTransfer?.(event);
    return bytes;
  }
  /** Read and cryptographically verify a v4 family's `FAM1` Merkle root blob. */
  async readFamilyRoot(familyId: string): Promise<Fam1Root> {
    this.active();
    const fam = this.family(familyId);
    if (!fam) throw new Error(`Family not present in archive: ${familyId}`);
    const key = `fam1/${familyId}`;
    const start = HEADER_SIZE + fam.directoryRootOffset;
    const end = start + fam.directoryRootLength;
    const stored =
      (await this.options.store?.getByHash?.(fam.directoryRootHash)) ??
      (await this.readRange(key, start, end));
    if ((await sha256(stored)) !== fam.directoryRootHash)
      throw new Error(`FAM1 integrity check failed: ${familyId}`);
    const raw = await decompressDirectoryBlob(stored, fam.directoryRootCodec);
    const root = decodeFam1(raw);
    if (
      root.familyId !== fam.id ||
      !(await verifyFam1MerkleRoot(root, fam.merkleRoot))
    )
      throw new Error(`FAM1 Merkle root verification failed: ${familyId}`);
    await this.options.store?.putByHash?.(
      fam.directoryRootHash,
      key,
      stored,
      this.index.manifest.snapshot,
    );
    return root;
  }
  /** Read and cryptographically verify a v4 `PAG1` leaf directory blob from a family. */
  async readFamilyPage(
    familyId: string,
    pageIndexOrKey: number | string,
    cachedRoot?: Fam1Root,
  ): Promise<Pag1Page> {
    this.active();
    const fam = this.family(familyId);
    if (!fam) throw new Error(`Family not present in archive: ${familyId}`);
    const root = cachedRoot ?? (await this.readFamilyRoot(familyId));
    const idx =
      typeof pageIndexOrKey === "number"
        ? pageIndexOrKey
        : root.pages.findIndex((p) => p.pageKey === pageIndexOrKey);
    const ref = root.pages[idx];
    if (!ref)
      throw new Error(`PAG1 page not found in ${familyId}: ${pageIndexOrKey}`);
    const totalPagBytes = root.pages.reduce(
      (sum, p) => sum + p.pageBlobLength,
      0,
    );
    let offsetInPag = 0;
    for (let i = 0; i < idx; i++) offsetInPag += root.pages[i]!.pageBlobLength;
    const relOffset = fam.directoryRootOffset - totalPagBytes + offsetInPag;
    if (relOffset < 0) throw new Error("Invalid PAG1 offset layout");
    const key = `pag1/${ref.pageKey}`;
    const start = HEADER_SIZE + relOffset;
    const end = start + ref.pageBlobLength;
    const stored =
      (await this.options.store?.getByHash?.(ref.pageBlobHash)) ??
      (await this.readRange(key, start, end));
    if ((await sha256(stored)) !== ref.pageBlobHash)
      throw new Error(`PAG1 integrity check failed: ${ref.pageKey}`);
    const raw = await decompressDirectoryBlob(
      stored,
      ref.pageCodec,
      ref.pageRawLength,
      true,
    );
    const page = decodePag1(raw);
    if (page.pageKey !== ref.pageKey)
      throw new Error(`PAG1 pageKey mismatch: ${ref.pageKey}`);
    if ((await computePag1ContentHash(page)) !== ref.pageContentHash)
      throw new Error(`PAG1 Merkle hash mismatch: ${ref.pageKey}`);
    await this.options.store?.putByHash?.(
      ref.pageBlobHash,
      key,
      stored,
      this.index.manifest.snapshot,
    );
    return page;
  }
  private pagesFor(
    prefix: string,
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ): IndexPage[] {
    const bucket = this.pageIndex.get(`${prefix}\0${z}`);
    if (!bucket) return [];
    const px0 = Math.floor(xmin / INDEX_PAGE_SIZE);
    const px1 = Math.floor(xmax / INDEX_PAGE_SIZE);
    const py0 = Math.floor(ymin / INDEX_PAGE_SIZE);
    const py1 = Math.floor(ymax / INDEX_PAGE_SIZE);
    if (px1 < px0 || py1 < py0) return [];
    const span = (px1 - px0 + 1) * (py1 - py0 + 1);
    if (span <= bucket.list.length) {
      const result: IndexPage[] = [];
      for (let py = py0; py <= py1; py++) {
        const row = py * PAGE_COORD_STRIDE;
        for (let px = px0; px <= px1; px++) {
          const p = bucket.byCoord.get(row + px);
          if (p) result.push(p);
        }
      }
      return result;
    }
    return bucket.list.filter(
      (p) => p.x >= px0 && p.x <= px1 && p.y >= py0 && p.y <= py1,
    );
  }
  private async loadPage(page: IndexPage): Promise<Block[]> {
    const cached = this.pages.get(page.key);
    if (cached) return cached;
    if (this.pageRequests.has(page.key))
      return this.pageRequests.get(page.key)!;
    const task = (async () => {
      const bytes = await this.readBlock(page);
      const blocks = JSON.parse(new TextDecoder().decode(bytes)) as Block[];
      validateBlocks(this.index.header, this.index.manifest, blocks);
      if (
        blocks.length !== page.count ||
        blocks.some((b) => {
          const a = spatialAddress(b.key);
          return (
            !a ||
            a.prefix !== page.prefix ||
            a.z !== page.z ||
            Math.floor(a.x / INDEX_PAGE_SIZE) !== page.x ||
            Math.floor(a.y / INDEX_PAGE_SIZE) !== page.y ||
            b.offset + b.length > this.index.pages[0]!.offset
          );
        })
      )
        throw new Error("Invalid directory page contents");
      this.active();
      for (const b of blocks) this.byKey.set(b.key, b);
      this.pages.set(page.key, blocks);
      this.cache.delete(page.key, page.hash); // Retain parsed descriptors, not a duplicate JSON buffer.
      return blocks;
    })();
    this.pageRequests.set(page.key, task);
    try {
      return await task;
    } finally {
      this.pageRequests.delete(page.key);
    }
  }
  private tilePrefixes(layers: readonly MapLayer[]) {
    if (!layers.length || !this.index.manifest.tileLayers?.length) return [];
    return layers
      .filter((l) => this.index.manifest.tileLayers!.includes(l))
      .map((l) => `tile/${l}`);
  }
  tilesCached(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    layers: readonly MapLayer[] = MAP_LAYERS,
  ) {
    const prefixes = this.tilePrefixes(layers);
    let complete = prefixes.every((prefix) =>
      this.pagesFor(prefix, z, xmin, xmax, ymin, ymax).every(
        (p) => this.pages.get(p.key) !== undefined,
      ),
    );
    const blocks = this.spatialCached(prefixes, z, xmin, xmax, ymin, ymax);
    for (const prefix of prefixes) {
      const packedPrefix = `${prefix}/p`;
      if (!this.pageIndex.has(`${packedPrefix}\0${z}`)) continue;
      const s = this.tilePackSize(prefix.slice(5) as MapLayer);
      const px0 = Math.floor(xmin / s);
      const px1 = Math.floor(xmax / s);
      const py0 = Math.floor(ymin / s);
      const py1 = Math.floor(ymax / s);
      if (
        !this.pagesFor(packedPrefix, z, px0, px1, py0, py1).every(
          (p) => this.pages.get(p.key) !== undefined,
        )
      ) {
        complete = false;
      }
      blocks.push(...this.spatialCached([packedPrefix], z, px0, px1, py0, py1));
    }
    blocks.sort((a, b) => a.offset - b.offset);
    return { complete, blocks };
  }
  /** Read-only view of known tile descriptors and directory gaps for the cache overlay. */
  inspectCachedTiles(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    layers: readonly MapLayer[],
  ) {
    const prefixes = this.tilePrefixes(layers);
    const missing = new Map<string, string[]>();
    const missingPacked = new Map<string, string[]>();
    const packedScales: Array<{ prefix: string; s: 4 | 8 }> = [];
    for (const prefix of prefixes) {
      for (const p of this.pagesFor(prefix, z, xmin, xmax, ymin, ymax)) {
        if (this.pages.has(p.key)) continue;
        const address = p.x + "/" + p.y;
        const group = missing.get(address) ?? [];
        group.push(prefix);
        missing.set(address, group);
      }
      const packedPrefix = `${prefix}/p`;
      if (!this.pageIndex.has(`${packedPrefix}\0${z}`)) continue;
      const s = this.tilePackSize(prefix.slice(5) as MapLayer);
      packedScales.push({ prefix, s });
      const px0 = Math.floor(xmin / s);
      const px1 = Math.floor(xmax / s);
      const py0 = Math.floor(ymin / s);
      const py1 = Math.floor(ymax / s);
      for (const p of this.pagesFor(packedPrefix, z, px0, px1, py0, py1)) {
        if (this.pages.has(p.key)) continue;
        const address = `${s}/${p.x}/${p.y}`;
        const group = missingPacked.get(address) ?? [];
        group.push(prefix);
        missingPacked.set(address, group);
      }
    }
    const blocks = this.spatialCached(prefixes, z, xmin, xmax, ymin, ymax);
    for (const { prefix, s } of packedScales) {
      blocks.push(
        ...this.spatialCached(
          [`${prefix}/p`],
          z,
          Math.floor(xmin / s),
          Math.floor(xmax / s),
          Math.floor(ymin / s),
          Math.floor(ymax / s),
        ),
      );
    }
    blocks.sort((a, b) => a.offset - b.offset);
    return {
      complete: missing.size === 0 && missingPacked.size === 0,
      blocks,
      packSize: (layer?: MapLayer) =>
        layer ? this.tilePackSize(layer) : (4 as const),
      unknownPrefixes: (x: number, y: number) => {
        const direct =
          missing.get(
            Math.floor(x / INDEX_PAGE_SIZE) +
              "/" +
              Math.floor(y / INDEX_PAGE_SIZE),
          ) ?? [];
        if (missingPacked.size === 0) return direct;
        const out = [...direct];
        for (const s of [4, 8] as const) {
          const px = Math.floor(Math.floor(x / s) / INDEX_PAGE_SIZE);
          const py = Math.floor(Math.floor(y / s) / INDEX_PAGE_SIZE);
          const packed = missingPacked.get(`${s}/${px}/${py}`);
          if (packed) out.push(...packed);
        }
        return out;
      },
    };
  }
  async tiles(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    layers: readonly MapLayer[] = MAP_LAYERS,
  ) {
    const prefixes = this.tilePrefixes(layers);
    const result = await this.query(prefixes, z, xmin, xmax, ymin, ymax);
    const packedTasks: Array<Promise<Block[]>> = [];
    for (const prefix of prefixes) {
      const packedPrefix = `${prefix}/p`;
      if (!this.pageIndex.has(`${packedPrefix}\0${z}`)) continue;
      const s = this.tilePackSize(prefix.slice(5) as MapLayer);
      packedTasks.push(
        this.query(
          [packedPrefix],
          z,
          Math.floor(xmin / s),
          Math.floor(xmax / s),
          Math.floor(ymin / s),
          Math.floor(ymax / s),
        ),
      );
    }
    if (packedTasks.length) {
      const outcomes = await Promise.allSettled(packedTasks);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
        result.push(...outcome.value);
      }
    }
    return result.sort((a, b) => a.offset - b.offset);
  }
  async spatial(
    prefix: string,
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ) {
    return this.query([prefix], z, xmin, xmax, ymin, ymax);
  }
  private async query(
    prefixes: string[],
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ) {
    const matches = (b: Block) => {
      const a = spatialAddress(b.key);
      return (
        a &&
        prefixes.includes(a.prefix) &&
        a.z === z &&
        a.x >= xmin &&
        a.x <= xmax &&
        a.y >= ymin &&
        a.y <= ymax
      );
    };
    const result = this.index.blocks.filter(matches);
    const pages = prefixes.flatMap((p) =>
      this.pagesFor(p, z, xmin, xmax, ymin, ymax),
    );
    // Collect owned results before LRU eviction. A broad query must not silently
    // lose its first pages when its descriptor working set exceeds the budget.
    for (let i = 0; i < pages.length; i += 8) {
      const batch = await Promise.allSettled(
        pages.slice(i, i + 8).map((p) => this.loadPage(p)),
      );
      // Drain the batch before releasing a scoped reader on cancellation/failure.
      // Promise.all would leave sibling reads racing the next preparation.
      for (const outcome of batch) {
        if (outcome.status === "rejected") throw outcome.reason;
        result.push(...outcome.value.filter(matches));
      }
    }
    return result.sort((a, b) => a.offset - b.offset);
  }
  /** Small viewport queries cost only their own addresses, not all visited tiles. */
  private spatialCached(
    prefixes: string[],
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ) {
    const result: Block[] = [];
    if ((xmax - xmin + 1) * (ymax - ymin + 1) * prefixes.length <= 65536) {
      for (const prefix of prefixes) {
        const isPacked = prefix.endsWith("/p");
        const base = isPacked ? prefix.slice(0, -2) : prefix;
        for (let x = xmin; x <= xmax; x++)
          for (let y = ymin; y <= ymax; y++) {
            const key = isPacked
              ? `${base}/${z}/p/${x}/${y}`
              : `${prefix}/${z}/${x}/${y}`;
            const b = this.byKey.get(key);
            if (b) result.push(b);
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
        )
          result.push(b);
      }
    }
    return result.sort((a, b) => a.offset - b.offset);
  }

  /** Explicit full-catalog operation for auditing, never needed to display a view. */
  async *iterateBlocks(prefix = ""): AsyncGenerator<Block> {
    for (const b of this.index.blocks) if (b.key.startsWith(prefix)) yield b;
    for (const page of this.index.pages) {
      const family = `${page.prefix}/`;
      if (prefix && !family.startsWith(prefix) && !prefix.startsWith(family))
        continue;
      for (const b of await this.loadPage(page))
        if (b.key.startsWith(prefix)) yield b;
    }
  }
  async allBlocks() {
    const result = [...this.index.blocks];
    for (const page of this.index.pages)
      result.push(...(await this.loadPage(page)));
    return result.sort((a, b) => a.offset - b.offset);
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
    )
      throw new Error(`Data purpose not enabled: ${purpose}`);
    // A verified decoded block remains usable even after its directory page was
    // evicted. In particular, cache-only mode must not refetch that page.
    // Never bypass expected-hash verification when using a cross-revision shared cache.
    if (!this.byKey.has(key) && !this.sharedCache) {
      const bytes = this.cache.get(key);
      if (bytes) {
        this.cacheHits++;
        this.onRead?.({ key, start: 0, end: 0, bytes: 0, cached: true });
        return bytes;
      }
    }
    const address = spatialAddress(key);
    let block = this.byKey.get(key);
    if (!block && address) {
      const a = address;
      block = (await this.spatial(a.prefix, a.z, a.x, a.x, a.y, a.y)).find(
        (b) => b.key === key,
      );
    }
    // Transparent TPK1 fallback when an individual tile key lives inside a 4x4 / 8x8 tile-pack.
    if (
      !block &&
      address &&
      !address.packed &&
      address.prefix.startsWith("tile/")
    ) {
      const layer = tileLayer(key);
      if (layer && this.pageIndex.has(`tile/${layer}/p\0${address.z}`)) {
        const s = this.tilePackSize(layer);
        const px = Math.floor(address.x / s);
        const py = Math.floor(address.y / s);
        const packKey = `tile/${layer}/${address.z}/p/${px}/${py}`;
        const packBlock =
          this.byKey.get(packKey) ??
          (
            await this.spatial(`tile/${layer}/p`, address.z, px, px, py, py)
          ).find((b) => b.key === packKey);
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
    if (!block) throw new Error(`Block not present in this package: ${key}`);
    return this.readBlock(block);
  }
  private async readBlock(block: Block): Promise<Uint8Array> {
    this.active();
    this.options.beforeBlock?.(block);
    const key = block.key;
    const start = HEADER_SIZE + block.offset;
    const keyLinked = this.cache.hasKey(key);
    const cached = this.cache.get(key, block.hash);
    if (
      cached &&
      (keyLinked ||
        this.offline ||
        !this.options.store ||
        !!this.options.store.getByHash)
    ) {
      this.cacheHits++;
      this.onRead?.({
        key,
        start,
        end: start + block.length,
        bytes: 0,
        cached: true,
      });
      return cached;
    }
    if (this.pending.has(key)) return this.pending.get(key)!;
    const request = (async () => {
      const stored = await this.options.store?.get(
        this.index.manifest.snapshot,
        block,
      );
      this.active();
      if (!stored && this.offline) throw new Error(`Not cached: ${key}`);
      const bytes =
        stored ?? (await this.readRange(key, start, start + block.length));
      if (stored) {
        this.cacheHits++;
        this.onRead?.({
          key,
          start,
          end: start + block.length,
          bytes: 0,
          cached: true,
        });
      }
      const skipHash =
        this.options.skipHashCheck === false
          ? false
          : this.options.skipHashCheck === true ||
            (!stored && this.source.verifiedReads === true) ||
            this.options.isReadVerified?.(block, !!stored) === true;
      if (!skipHash && (await sha256(bytes)) !== block.hash)
        throw new Error(`Integrity check failed: ${key}`);
      const decoded =
        block.codec === "gzip" || block.codec === "zstd"
          ? await decompress(bytes, block.rawLength!, block.codec)
          : bytes;
      this.active();
      if (!stored)
        await this.options.store?.put(
          this.index.manifest.snapshot,
          block,
          bytes,
        );
      this.active();
      this.cache.set(key, decoded, block.hash);
      return decoded;
    })();
    this.pending.set(key, request);
    try {
      return await request;
    } finally {
      this.pending.delete(key);
    }
  }
  async highestPeak(): Promise<{
    peak: Peak | null;
    known: number;
    unknown: number;
    snapshot: string;
    scope: string;
  }> {
    const result = peakSummary(
      JSON.parse(new TextDecoder().decode(await this.block("query/peaks"))),
    );
    return {
      ...result,
      snapshot: this.index.manifest.snapshot,
      scope:
        "Recorded peaks in this source extract; known numeric elevations only",
    };
  }
}

/** Enforce the declared decoded size while decompressing (gzip or zstd), before caching the result. */
export async function decompress(
  bytes: Uint8Array,
  length: number,
  codec: BlockCodec = "gzip",
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(length) || length < 0 || length > 768 * 1024 * 1024)
    throw new Error("Invalid decoded block size");
  if (codec === "zstd") {
    return zstdDecompress(bytes, length, true);
  }
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const output = new Uint8Array(length);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      if (offset + value.length > length)
        throw new Error("Decoded block exceeds declared size");
      output.set(value, offset);
      offset += value.length;
    }
    if (offset !== length) throw new Error("Decoded block size mismatch");
    return output;
  } catch (error) {
    await stream.cancel().catch(() => {});
    throw error;
  }
}
