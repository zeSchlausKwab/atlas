import { BudgetCache } from "../../format/src/cache";
import type { AtlasReader } from "../../format/src/reader";
import {
  spatialAddress,
  tileLayer,
  type Block,
  type MapLayer,
} from "../../format/src/index";
import { TilePresentation, type TileView } from "./tile-presentation";
import { unpackDisplayTilePack } from "./til3-decoder";
import {
  OCEAN_SOLID_LEAVES_KEY,
  OceanSolidLeafIndex,
  decodeOceanSolidLeaves,
  type OceanSolidLeaf,
} from "./ocean-leaves";

export interface TileBackend {
  /** Optional off-main-thread preparation (e.g. Web Worker meshing). */
  prepare?(block: Block, bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
  upload(block: Block, bytes: Uint8Array): number;
  remove(key: string): void;
  show(keys: string[]): void;
}

export interface TileRequest {
  /** Invalidates source-coverage filtering without dropping resident meshes. */
  revision?: number;
  range: [number, number, number, number, number];
  layers: MapLayer[];
  bounds: [number, number, number, number];
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: string }).name === "AbortError"
  );
}

/** Coordinates one shared GPU mesh LRU budget across any number of map sources/schedulers. */
export class SharedMeshCache {
  private cache: BudgetCache<string, number>;
  private protectedByOwner = new Map<symbol, Set<string>>();
  private onEvict = new Map<string, () => void>();
  private suppressEvict = false;
  uploads = 0;
  prepareMs = 0;

  constructor(budget = 96 * 1024 * 1024) {
    this.cache = new BudgetCache<string, number>(
      budget,
      (bytes) => bytes,
      (_, key) => {
        const handler = this.onEvict.get(key);
        this.onEvict.delete(key);
        if (!this.suppressEvict) handler?.();
      },
    );
  }

  get stats() {
    return this.cache.stats;
  }

  get memory() {
    return {
      ...this.cache.stats,
      uploads: this.uploads,
      prepareMs: this.prepareMs,
    };
  }

  has(prefixedKey: string) {
    return this.cache.has(prefixedKey);
  }

  touch(prefixedKey: string) {
    this.cache.get(prefixedKey);
  }

  keysWithPrefix(prefix: string): Set<string> {
    const out = new Set<string>();
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) out.add(key.slice(prefix.length));
    }
    return out;
  }

  set(prefixedKey: string, bytes: number, remove: () => void) {
    this.onEvict.set(prefixedKey, remove);
    this.cache.set(prefixedKey, bytes);
  }

  protect(owner: symbol, prefixedKeys: Iterable<string>) {
    this.protectedByOwner.set(owner, new Set(prefixedKeys));
    this.syncProtection();
  }

  releaseOwner(owner: symbol, prefix: string) {
    this.protectedByOwner.delete(owner);
    this.syncProtection();
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  /** Drops GPU accounting after `webglcontextlost`/`webglcontextrestored` without calling `gl.delete*`. */
  resetGpu() {
    this.suppressEvict = true;
    try {
      this.protectedByOwner.clear();
      this.cache.protect([]);
      this.cache.clear();
      this.onEvict.clear();
    } finally {
      this.suppressEvict = false;
    }
  }

  clear() {
    this.protectedByOwner.clear();
    this.cache.protect([]);
    this.cache.clear();
    this.onEvict.clear();
  }

  private syncProtection() {
    const union = new Set<string>();
    for (const set of this.protectedByOwner.values()) {
      for (const k of set) union.add(k);
    }
    this.cache.protect(union);
  }
}

export interface SharedBudgetOption {
  cache: SharedMeshCache;
  prefix: string;
}

/** Owns asynchronous catalog/payload work, center-out prioritization, AbortController
 * cancellation, transition coverage, and GPU lifetime. Visible/fallback meshes are pinned. */
export class TileScheduler {
  private ownedCache?: BudgetCache<string, number>;
  private shared?: SharedBudgetOption;
  private ownerToken = Symbol("tile-scheduler");
  private presentation = new TilePresentation();
  private loading = new Map<string, AbortController>();
  private ready = new Map<string, { block: Block; bytes: Uint8Array }>();
  private failed = new Set<string>();
  private wanted = new Set<string>();
  private lastPresented: string[] = [];
  private catalog?: {
    key: string;
    blocks: Block[];
    ancestorKeys: ReadonlySet<string>;
  };
  private catalogPending?: string;
  private catalogFailed?: string;
  private oceanLeaves?: OceanSolidLeafIndex;
  private oceanLeavesState: "idle" | "loading" | "ready" | "absent" | "failed" =
    "idle";
  private oceanLeavesPromise?: Promise<void>;
  private unpackedPacks = new Map<
    string,
    { blocks: Block[]; payloads: Map<string, Uint8Array> }
  >();
  private wantedPacks = new Set<string>();
  private packing = new Map<string, AbortController>();
  private packFailed = new Set<string>();
  private current = "";
  private dead = false;
  uploads = 0;
  prepareMs = 0;

  constructor(
    private reader: Pick<AtlasReader, "tiles" | "tilesCached" | "block"> & {
      coversBlock?: (block: Block) => boolean;
      tilePackSize?: (layer: MapLayer) => 4 | 8;
      hasBlock?: (key: string) => boolean;
      blockDescriptor?: (key: string) => Block | undefined;
      index?: { blocks: ReadonlyArray<{ key: string }> };
    },
    private backend: TileBackend,
    private invalidate: () => void,
    private error: (message: string) => void,
    budget: number | SharedBudgetOption = 96 * 1024 * 1024,
  ) {
    if (typeof budget === "number") {
      this.ownedCache = new BudgetCache(
        budget,
        (bytes) => bytes,
        (_, key) => backend.remove(key),
      );
    } else {
      this.shared = budget;
    }
  }

  get memory() {
    const stats = this.ownedCache ? this.ownedCache.stats : this.shared!.cache.stats;
    return {
      ...stats,
      uploads: this.uploads,
      prepareMs: this.prepareMs,
    };
  }

  has(key: string) {
    return this.ownedCache
      ? this.ownedCache.has(key)
      : this.shared!.cache.has(this.shared!.prefix + key);
  }

  private residentKeys(): Set<string> {
    return this.ownedCache
      ? new Set(this.ownedCache.keys())
      : this.shared!.cache.keysWithPrefix(this.shared!.prefix);
  }

  private protectKeys(keys: string[]) {
    if (this.ownedCache) {
      this.ownedCache.protect(keys);
    } else {
      const p = this.shared!.prefix;
      this.shared!.cache.protect(
        this.ownerToken,
        keys.map((k) => p + k),
      );
    }
  }

  private touchKey(key: string) {
    if (this.ownedCache) this.ownedCache.get(key);
    else this.shared!.cache.touch(this.shared!.prefix + key);
  }

  private storeMesh(key: string, bytes: number) {
    if (this.ownedCache) {
      this.ownedCache.set(key, bytes);
    } else {
      const p = this.shared!.prefix;
      this.shared!.cache.set(p + key, bytes, () => this.backend.remove(key));
    }
  }

  retry() {
    this.failed.clear();
    this.packFailed.clear();
    this.catalogFailed = undefined;
    if (this.oceanLeavesState === "failed") {
      this.oceanLeavesState = "idle";
      this.catalog = undefined;
    }
  }

  /** Lazily begin loading `"ocean/solid-leaves"` (`OSL1`) once if the archive provides it. */
  preloadOceanLeaves() {
    this.ensureOceanLeaves();
  }

  /** Provide a pre-decoded `OceanSolidLeafIndex` (e.g. from a shared reader or test fixture). */
  setOceanSolidLeaves(index: OceanSolidLeafIndex | null) {
    this.oceanLeaves = index ?? undefined;
    this.oceanLeavesState = index ? "ready" : "absent";
    this.oceanLeavesPromise = undefined;
    this.catalog = undefined;
  }

  private hasSolidLeavesBlock(): boolean {
    if (this.reader.hasBlock) {
      return this.reader.hasBlock(OCEAN_SOLID_LEAVES_KEY);
    }
    if (this.reader.blockDescriptor) {
      return this.reader.blockDescriptor(OCEAN_SOLID_LEAVES_KEY) !== undefined;
    }
    return Boolean(
      this.reader.index?.blocks.some((b) => b.key === OCEAN_SOLID_LEAVES_KEY),
    );
  }

  private ensureOceanLeaves(): Promise<void> | undefined {
    if (this.oceanLeavesState !== "idle") return this.oceanLeavesPromise;
    if (!this.hasSolidLeavesBlock()) {
      this.oceanLeavesState = "absent";
      return undefined;
    }
    this.oceanLeavesState = "loading";
    const task = (async () => {
      try {
        const raw = await this.reader.block(OCEAN_SOLID_LEAVES_KEY);
        if (this.dead) return;
        this.oceanLeaves = new OceanSolidLeafIndex(decodeOceanSolidLeaves(raw));
        this.oceanLeavesState = "ready";
        this.catalog = undefined;
      } catch (e) {
        if (this.dead) return;
        this.oceanLeavesState = "failed";
        this.error(String(e));
      } finally {
        this.oceanLeavesPromise = undefined;
        if (!this.dead) this.invalidate();
      }
    })();
    this.oceanLeavesPromise = task;
    return task;
  }

  private wantedAncestors(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ): OceanSolidLeaf[] {
    if (!this.oceanLeaves || this.oceanLeaves.size === 0) return [];
    const raw = this.oceanLeaves.ancestorsForRange(z, xmin, xmax, ymin, ymax);
    if (!this.reader.coversBlock || !raw.length) return raw;
    return raw.filter((a) =>
      this.reader.coversBlock!({
        key: `tile/water/${a.z}/${a.x}/${a.y}`,
        z: a.z,
        x: a.x,
        y: a.y,
        offset: 0,
        length: 0,
        hash: "",
        features: 0,
      }),
    );
  }

  /** Resets GPU residency state after WebGL context loss/restoration so live tiles re-upload cleanly. */
  resetGpu() {
    for (const controller of this.loading.values()) controller.abort();
    this.loading.clear();
    for (const controller of this.packing.values()) controller.abort();
    this.packing.clear();
    this.ready.clear();
    this.failed.clear();
    this.packFailed.clear();
    this.presentation = new TilePresentation();
    this.lastPresented = [];
    if (this.ownedCache) {
      // Recreate cache without invoking backend.remove on invalidated GL handles.
      const budget = this.ownedCache.stats.budget;
      this.ownedCache = new BudgetCache(
        budget,
        (bytes) => bytes,
        (_, key) => this.backend.remove(key),
      );
    }
  }

  update(request: TileRequest) {
    const { range, layers, bounds } = request;
    const [z, xmin, xmax, ymin, ymax] = range;
    const wantWater = layers.includes("water");
    if (wantWater && this.oceanLeavesState === "idle") {
      this.ensureOceanLeaves();
    }
    const leavesLoading = wantWater && this.oceanLeavesState === "loading";
    const key = `${request.revision ?? 0}/${range.join("/")}/${layers.join(",")}`;
    this.current = key;
    let known: {
      complete: boolean;
      blocks: Block[];
      ancestorKeys: ReadonlySet<string>;
    };
    if (this.catalog?.key === key) {
      known = {
        complete: true,
        blocks: this.catalog.blocks,
        ancestorKeys: this.catalog.ancestorKeys,
      };
    } else {
      const baseKnown = this.reader.tilesCached(...range, layers);
      let complete = baseKnown.complete && !leavesLoading;
      const blocks = [...baseKnown.blocks];
      const ancestorKeys = new Set<string>();
      if (
        wantWater &&
        this.oceanLeavesState === "ready" &&
        this.oceanLeaves &&
        this.oceanLeaves.size > 0
      ) {
        const ancestors = this.wantedAncestors(z, xmin, xmax, ymin, ymax);
        if (ancestors.length) {
          const seen = new Set(blocks.map((b) => b.key));
          for (const a of ancestors) {
            const expectedKey = `tile/water/${a.z}/${a.x}/${a.y}`;
            ancestorKeys.add(expectedKey);
            const r = this.reader.tilesCached(a.z, a.x, a.x, a.y, a.y, [
              "water",
            ]);
            if (!r.complete) complete = false;
            for (const b of r.blocks) {
              const addr = spatialAddress(b.key);
              if (
                (b.key === expectedKey ||
                  (addr?.packed && addr.z === a.z)) &&
                !seen.has(b.key)
              ) {
                seen.add(b.key);
                blocks.push(b);
              }
            }
          }
        }
      }
      known = { complete, blocks, ancestorKeys };
    }
    if (!known.complete && !this.catalogPending && this.catalogFailed !== key) {
      this.catalogPending = key;
      void (async () => {
        const [baseBlocks] = await Promise.all([
          this.reader.tiles(...range, layers),
          wantWater && this.oceanLeavesPromise
            ? this.oceanLeavesPromise
            : Promise.resolve(),
        ]);
        if (this.dead || this.current !== key) return;
        const combined: Block[] = [...baseBlocks];
        const seen = new Set(combined.map((b) => b.key));
        const ancestorKeys = new Set<string>();
        if (
          wantWater &&
          this.oceanLeavesState === "ready" &&
          this.oceanLeaves &&
          this.oceanLeaves.size > 0
        ) {
          const ancestors = this.wantedAncestors(z, xmin, xmax, ymin, ymax);
          for (const a of ancestors) {
            ancestorKeys.add(`tile/water/${a.z}/${a.x}/${a.y}`);
          }
          for (let i = 0; i < ancestors.length; i += 8) {
            const batch = ancestors.slice(i, i + 8);
            const results = await Promise.all(
              batch.map((a) =>
                this.reader.tiles(a.z, a.x, a.x, a.y, a.y, ["water"]),
              ),
            );
            if (this.dead || this.current !== key) return;
            for (let j = 0; j < batch.length; j++) {
              const a = batch[j]!;
              const expectedKey = `tile/water/${a.z}/${a.x}/${a.y}`;
              for (const b of results[j]!) {
                const addr = spatialAddress(b.key);
                if (
                  (b.key === expectedKey ||
                    (addr?.packed && addr.z === a.z)) &&
                  !seen.has(b.key)
                ) {
                  seen.add(b.key);
                  combined.push(b);
                }
              }
            }
          }
        }
        if (!this.dead && this.current === key) {
          this.catalog = { key, blocks: combined, ancestorKeys };
        }
      })()
        .catch((e) => {
          if (!this.dead && this.current === key) {
            this.catalogFailed = key;
            this.error(String(e));
          }
        })
        .finally(() => {
          this.catalogPending = undefined;
          if (!this.dead) this.invalidate();
        });
    }
    // Expand any TPK1 spatial tile-packs (`tile/<layer>/<z>/p/<px>/<py>`) into their
    // present individual `(z, x, y)` tiles, fetching each pack at most once.
    const worldCenterX = (bounds[0] + bounds[2]) / 2;
    const worldCenterY = (bounds[1] + bounds[3]) / 2;
    const expandedBlocks: Block[] = [];
    const seenExpanded = new Set<string>();
    const wantedPacks = new Set<string>();
    const packPayloads = new Map<string, Uint8Array>();
    const missingPacks: Array<{
      block: Block;
      layer: MapLayer;
      z: number;
      px: number;
      py: number;
      dist2: number;
    }> = [];
    let packsComplete = true;
    for (const b of known.blocks) {
      const addr = spatialAddress(b.key);
      if (!addr?.packed) {
        if (!seenExpanded.has(b.key)) {
          seenExpanded.add(b.key);
          expandedBlocks.push(b);
        }
        continue;
      }
      wantedPacks.add(b.key);
      const unpacked = this.unpackedPacks.get(b.key);
      if (unpacked) {
        // Refresh LRU order so actively viewed packs stay hot.
        this.unpackedPacks.delete(b.key);
        this.unpackedPacks.set(b.key, unpacked);
        for (const child of unpacked.blocks) {
          const inTargetRange =
            child.z === z
              ? child.x! >= xmin &&
                child.x! <= xmax &&
                child.y! >= ymin &&
                child.y! <= ymax
              : known.ancestorKeys.has(child.key);
          if (
            inTargetRange &&
            !seenExpanded.has(child.key) &&
            (!this.reader.coversBlock || this.reader.coversBlock(child))
          ) {
            seenExpanded.add(child.key);
            expandedBlocks.push(child);
            const payload = unpacked.payloads.get(child.key);
            if (payload) packPayloads.set(child.key, payload);
          }
        }
        continue;
      }
      packsComplete = false;
      if (!this.packing.has(b.key) && !this.packFailed.has(b.key)) {
        const layer = tileLayer(b.key);
        if (layer) {
          const s = this.reader.tilePackSize?.(layer) ?? 4;
          const packN = 2 ** addr.z;
          const dx = ((addr.x + 0.5) * s) / packN - worldCenterX;
          const dy = ((addr.y + 0.5) * s) / packN - worldCenterY;
          missingPacks.push({
            block: b,
            layer,
            z: addr.z,
            px: addr.x,
            py: addr.y,
            dist2: dx * dx + dy * dy,
          });
        }
      }
    }
    this.wantedPacks = wantedPacks;
    for (const [k, controller] of this.packing) {
      if (!wantedPacks.has(k)) {
        controller.abort();
        this.packing.delete(k);
      }
    }
    for (const k of this.packFailed) {
      if (!wantedPacks.has(k)) this.packFailed.delete(k);
    }
    // Trim idle unpacked packs while always protecting active viewport packs from eviction.
    if (this.unpackedPacks.size > 64) {
      for (const k of this.unpackedPacks.keys()) {
        if (this.unpackedPacks.size <= 64) break;
        if (!this.wantedPacks.has(k)) this.unpackedPacks.delete(k);
      }
    }
    // Fetch missing packs center-out with bounded concurrency so pitched views never stampede.
    if (missingPacks.length) {
      missingPacks.sort((a, b) => a.dist2 - b.dist2);
      for (const item of missingPacks) {
        if (this.packing.size >= 16) break;
        const b = item.block;
        const controller = new AbortController();
        this.packing.set(b.key, controller);
        void (async () => {
          const rawPack = await this.reader.block(b.key);
          if (this.dead || controller.signal.aborted) return;
          const tiles = unpackDisplayTilePack(
            rawPack,
            item.layer,
            item.z,
            item.px,
            item.py,
          );
          const children: Block[] = [];
          const payloads = new Map<string, Uint8Array>();
          for (const t of tiles) {
            children.push({
              ...b,
              key: t.key,
              z: t.z,
              x: t.x,
              y: t.y,
              length: t.bytes.byteLength,
            });
            payloads.set(t.key, t.bytes);
          }
          this.unpackedPacks.delete(b.key);
          this.unpackedPacks.set(b.key, { blocks: children, payloads });
          if (this.unpackedPacks.size > 64) {
            for (const k of this.unpackedPacks.keys()) {
              if (this.unpackedPacks.size <= 64) break;
              if (!this.wantedPacks.has(k)) this.unpackedPacks.delete(k);
            }
          }
        })()
          .catch((e) => {
            if (controller.signal.aborted || isAbortError(e)) return;
            if (!this.dead) {
              this.packFailed.add(b.key);
              this.error(String(e));
            }
          })
          .finally(() => {
            if (this.packing.get(b.key) === controller)
              this.packing.delete(b.key);
            if (!this.dead) this.invalidate();
          });
      }
    }

    const view: TileView = {
      complete: known.complete && packsComplete,
      blocks: expandedBlocks,
      zoom: range[0],
      layers,
      bounds,
    };
    this.wanted = new Set(expandedBlocks.map((b) => b.key));
    for (const k of this.failed) if (!this.wanted.has(k)) this.failed.delete(k);
    for (const k of this.ready.keys()) if (!this.wanted.has(k)) this.ready.delete(k);
    // Cancel in-flight fetches/meshing for tiles that moved outside the viewport.
    for (const [k, controller] of this.loading) {
      if (!this.wanted.has(k)) {
        controller.abort();
        this.loading.delete(k);
      }
    }
    // Protect wanted tiles and currently-presented fallbacks before uploading ready meshes
    // so uploads never evict active fallback coverage mid-transition.
    this.protectKeys([...this.wanted, ...this.lastPresented]);

    // Upload a bounded batch per frame; meshing runs off-thread when backend.prepare is set.
    const start = performance.now();
    for (const [k, job] of this.ready) {
      this.ready.delete(k);
      try {
        const bytes = this.backend.upload(job.block, job.bytes);
        this.storeMesh(k, bytes);
        this.uploads++;
        if (this.shared) this.shared.cache.uploads++;
      } catch (e) {
        this.failed.add(k);
        this.error(String(e));
      }
      if (performance.now() - start >= 4) break;
    }
    const elapsed = performance.now() - start;
    this.prepareMs += elapsed;
    if (this.shared) this.shared.cache.prepareMs += elapsed;
    if (this.ready.size > 0) this.invalidate();

    // Select visible presentation after uploads so newly uploaded meshes show on the same frame.
    const presented = this.presentation.select(view, this.residentKeys());
    this.lastPresented = presented.map((b) => b.key);
    this.protectKeys([...this.wanted, ...this.lastPresented]);
    for (const k of this.wanted) this.touchKey(k);
    for (const b of presented) this.touchKey(b.key);
    this.backend.show(this.lastPresented);

    // Prioritize center-of-viewport tiles first so the user's focal area loads fastest.
    // Compare in normalized world space so adaptive ancestor leaves (a.z < z) rank accurately.
    const prioritized = [...expandedBlocks].sort((a, b) => {
      const an = 2 ** (a.z ?? z);
      const bn = 2 ** (b.z ?? z);
      const da =
        (((a.x ?? 0) + 0.5) / an - worldCenterX) ** 2 +
        (((a.y ?? 0) + 0.5) / an - worldCenterY) ** 2;
      const db =
        (((b.x ?? 0) + 0.5) / bn - worldCenterX) ** 2 +
        (((b.y ?? 0) + 0.5) / bn - worldCenterY) ** 2;
      return da - db;
    });

    for (const block of prioritized) {
      if (this.loading.size + this.ready.size >= 8) break;
      if (
        this.has(block.key) ||
        this.loading.has(block.key) ||
        this.ready.has(block.key) ||
        this.failed.has(block.key)
      )
        continue;
      const controller = new AbortController();
      this.loading.set(block.key, controller);
      const preUnpacked = packPayloads.get(block.key);
      void (async () => {
        const raw = preUnpacked ?? (await this.reader.block(block.key));
        if (this.dead || controller.signal.aborted || !this.wanted.has(block.key)) return;
        const payload = this.backend.prepare
          ? await this.backend.prepare(block, raw, controller.signal)
          : raw;
        if (this.dead || controller.signal.aborted || !this.wanted.has(block.key)) return;
        this.ready.set(block.key, { block, bytes: payload });
      })()
        .catch((e) => {
          if (controller.signal.aborted || isAbortError(e)) return;
          if (!this.dead && this.wanted.has(block.key)) {
            this.failed.add(block.key);
            this.error(String(e));
          }
        })
        .finally(() => {
          if (this.loading.get(block.key) === controller) this.loading.delete(block.key);
          if (!this.dead) this.invalidate();
        });
    }

    return {
      view,
      presented,
      wanted: this.wanted.size,
      tiles: [...this.wanted].filter((k) => this.has(k)).length,
      missing:
        [...this.wanted].filter((k) => !this.has(k)).length +
        (known.complete && packsComplete ? 0 : 1),
      loading:
        this.loading.size +
        this.packing.size +
        this.ready.size +
        (this.catalogPending ? 1 : 0) +
        (leavesLoading ? 1 : 0),
    };
  }

  destroy() {
    this.dead = true;
    for (const controller of this.loading.values()) controller.abort();
    this.loading.clear();
    for (const controller of this.packing.values()) controller.abort();
    this.packing.clear();
    this.unpackedPacks.clear();
    this.wantedPacks.clear();
    this.packFailed.clear();
    this.ready.clear();
    this.lastPresented = [];
    this.catalog = undefined;
    this.oceanLeaves = undefined;
    this.oceanLeavesPromise = undefined;
    if (this.ownedCache) this.ownedCache.clear();
    else this.shared?.cache.releaseOwner(this.ownerToken, this.shared.prefix);
  }
}
