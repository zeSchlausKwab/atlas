/** Weighted LRU. A caller may pin its active working set; any overage is explicit.
 * Weights are bytes for buffers, conservative estimates for JS objects. */
export class BudgetCache<K, V> {
  private items = new Map<K, { value: V; bytes: number }>();
  private protectedKeys = new Set<K>();
  bytes = 0;
  evictions = 0;
  constructor(
    readonly budget: number,
    private weight: (value: V, key: K) => number,
    private dispose?: (value: V, key: K) => void,
  ) {
    if (!Number.isSafeInteger(budget) || budget < 0)
      throw new Error("Invalid cache budget");
  }
  get size() {
    return this.items.size;
  }
  get stats() {
    return {
      bytes: this.bytes,
      budget: this.budget,
      entries: this.size,
      evictions: this.evictions,
      overage: Math.max(0, this.bytes - this.budget),
    };
  }
  has(key: K) {
    return this.items.has(key);
  }
  get(key: K): V | undefined {
    const entry = this.items.get(key);
    if (!entry) return;
    this.items.delete(key);
    this.items.set(key, entry);
    return entry.value;
  }
  set(key: K, value: V) {
    const bytes = this.weight(value, key);
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new Error("Invalid cache weight");
    this.delete(key);
    if (bytes > this.budget && !this.protectedKeys.has(key)) {
      this.dispose?.(value, key);
      this.evictions++;
      return this;
    }
    this.items.set(key, { value, bytes });
    this.bytes += bytes;
    this.trim();
    return this;
  }
  delete(key: K) {
    const entry = this.items.get(key);
    if (!entry) return false;
    this.items.delete(key);
    this.bytes -= entry.bytes;
    this.dispose?.(entry.value, key);
    return true;
  }
  protect(keys: Iterable<K>) {
    this.protectedKeys = new Set(keys);
    this.trim();
  }
  private trim() {
    for (const key of this.items.keys()) {
      if (this.bytes <= this.budget) break;
      if (!this.protectedKeys.has(key)) {
        this.delete(key);
        this.evictions++;
      }
    }
  }
  clear() {
    for (const key of this.items.keys()) this.delete(key);
  }
  *entries(): IterableIterator<[K, V]> {
    for (const [k, v] of this.items) yield [k, v.value];
  }
  *values(): IterableIterator<V> {
    for (const v of this.items.values()) yield v.value;
  }
  keys() {
    return this.items.keys();
  }
  [Symbol.iterator]() {
    return this.entries();
  }
}

export const DEFAULT_DECODED_BUDGETS = {
  map: 32 * 1024 * 1024,
  labels: 8 * 1024 * 1024,
  routing: 16 * 1024 * 1024,
  semantic: 16 * 1024 * 1024,
  directory: 1024 * 1024,
};
export type CacheDomain = keyof typeof DEFAULT_DECODED_BUDGETS;

export function cacheDomainForKey(key: string): CacheDomain {
  if (
    key.startsWith("tile/") ||
    key.startsWith("raster/") ||
    key.startsWith("dem/") ||
    key.startsWith("boundary-display/")
  )
    return "map";
  if (key.startsWith("labels/")) return "labels";
  if (key.startsWith("routing/") || key.startsWith("transit/"))
    return "routing";
  if (
    key.startsWith("index/") ||
    key.startsWith("fam1/") ||
    key.startsWith("pag1/")
  )
    return "directory";
  return "semantic";
}

/** Content-addressed `sha256`-keyed LRU cache for decoded or wire payloads shared across revisions. */
export class ContentAddressedCache {
  private readonly lru: BudgetCache<string, Uint8Array>;
  constructor(budget = 64 * 1024 * 1024) {
    this.lru = new BudgetCache<string, Uint8Array>(
      budget,
      (bytes) => bytes.byteLength,
    );
  }
  get stats() {
    return this.lru.stats;
  }
  get size() {
    return this.lru.size;
  }
  has(hash: string) {
    return this.lru.has(hash);
  }
  get(hash: string) {
    return this.lru.get(hash);
  }
  set(hash: string, bytes: Uint8Array) {
    this.lru.set(hash, bytes);
    return this;
  }
  delete(hash: string) {
    return this.lru.delete(hash);
  }
  clear() {
    this.lru.clear();
  }
  entries() {
    return this.lru.entries();
  }
  [Symbol.iterator]() {
    return this.lru.entries();
  }
}

/** Independent budgets keep a routing/search operation from evicting the map.
 *  Supports content-addressed `sha256` keying so identical blocks reuse across revisions. */
export class DecodedCache {
  private groups: Record<CacheDomain, BudgetCache<string, Uint8Array>>;
  private keyToStore = new Map<string, { domain: CacheDomain; storeKey: string }>();
  private storeToKeys = new Map<string, Set<string>>();

  constructor(budgets: Partial<typeof DEFAULT_DECODED_BUDGETS> = {}) {
    const limits = { ...DEFAULT_DECODED_BUDGETS, ...budgets };
    this.groups = Object.fromEntries(
      Object.entries(limits).map(([k, v]) => [
        k,
        new BudgetCache<string, Uint8Array>(
          v,
          (bytes) => bytes.byteLength,
          (_, storeKey) => this.unlinkStoreKey(k as CacheDomain, storeKey),
        ),
      ]),
    ) as typeof this.groups;
  }

  private unlinkStoreKey(d: CacheDomain, storeKey: string) {
    const composite = `${d}\0${storeKey}`;
    const keys = this.storeToKeys.get(composite);
    if (!keys) return;
    for (const logicalKey of keys) {
      const mapping = this.keyToStore.get(logicalKey);
      if (mapping && mapping.domain === d && mapping.storeKey === storeKey) {
        this.keyToStore.delete(logicalKey);
      }
    }
    this.storeToKeys.delete(composite);
  }

  private linkKey(d: CacheDomain, logicalKey: string, storeKey: string) {
    const prev = this.keyToStore.get(logicalKey);
    if (prev && (prev.domain !== d || prev.storeKey !== storeKey)) {
      const prevComp = `${prev.domain}\0${prev.storeKey}`;
      const set = this.storeToKeys.get(prevComp);
      if (set) {
        set.delete(logicalKey);
        if (set.size === 0) this.storeToKeys.delete(prevComp);
      }
    }
    this.keyToStore.set(logicalKey, { domain: d, storeKey });
    const composite = `${d}\0${storeKey}`;
    let set = this.storeToKeys.get(composite);
    if (!set) {
      set = new Set();
      this.storeToKeys.set(composite, set);
    }
    set.add(logicalKey);
  }

  get stats() {
    return Object.fromEntries(
      Object.entries(this.groups).map(([k, c]) => [k, c.stats]),
    ) as Record<CacheDomain, BudgetCache<string, Uint8Array>["stats"]>;
  }
  get size() {
    return Object.values(this.groups).reduce((n, c) => n + c.size, 0);
  }
  getByHash(hash: string, domainHint?: CacheDomain): Uint8Array | undefined {
    if (domainHint) return this.groups[domainHint].get(hash);
    for (const c of Object.values(this.groups)) {
      const hit = c.get(hash);
      if (hit) return hit;
    }
    return undefined;
  }
  hasHash(hash: string, domainHint?: CacheDomain): boolean {
    if (domainHint) return this.groups[domainHint].has(hash);
    for (const c of Object.values(this.groups)) {
      if (c.has(hash)) return true;
    }
    return false;
  }
  get(key: string, hash?: string): Uint8Array | undefined {
    const d = cacheDomainForKey(key);
    if (hash !== undefined) {
      const hit = this.groups[d].get(hash);
      if (hit) this.linkKey(d, key, hash);
      return hit;
    }
    const mapped = this.keyToStore.get(key);
    if (mapped) return this.groups[mapped.domain].get(mapped.storeKey);
    return this.groups[d].get(key);
  }
  hasKey(key: string): boolean {
    const mapped = this.keyToStore.get(key);
    if (mapped) return this.groups[mapped.domain].has(mapped.storeKey);
    return this.groups[cacheDomainForKey(key)].has(key);
  }
  has(key: string, hash?: string): boolean {
    const d = cacheDomainForKey(key);
    if (hash !== undefined) return this.groups[d].has(hash);
    const mapped = this.keyToStore.get(key);
    if (mapped) return this.groups[mapped.domain].has(mapped.storeKey);
    return this.groups[d].has(key);
  }
  set(key: string, bytes: Uint8Array, hash?: string) {
    const d = cacheDomainForKey(key);
    const storeKey = hash ?? key;
    this.groups[d].set(storeKey, bytes);
    if (this.groups[d].has(storeKey)) {
      this.linkKey(d, key, storeKey);
    }
  }
  delete(key: string, hash?: string) {
    const d = cacheDomainForKey(key);
    if (hash && this.groups[d].delete(hash)) return true;
    const mapped = this.keyToStore.get(key);
    if (mapped) return this.groups[mapped.domain].delete(mapped.storeKey);
    return this.groups[d].delete(key);
  }
  clear() {
    for (const c of Object.values(this.groups)) c.clear();
    this.keyToStore.clear();
    this.storeToKeys.clear();
  }
  copyTo(target: DecodedCache) {
    for (const [d, c] of Object.entries(this.groups) as [
      CacheDomain,
      BudgetCache<string, Uint8Array>,
    ][]) {
      for (const [storeKey, bytes] of c) {
        target.groups[d].set(storeKey, bytes);
      }
    }
    for (const [logicalKey, { domain: d, storeKey }] of this.keyToStore) {
      if (target.groups[d].has(storeKey)) {
        target.linkKey(d, logicalKey, storeKey);
      }
    }
  }
  *[Symbol.iterator](): IterableIterator<[string, Uint8Array]> {
    const yielded = new Set<string>();
    for (const [logicalKey, { domain: d, storeKey }] of this.keyToStore) {
      const bytes = this.groups[d].get(storeKey);
      if (bytes) {
        yielded.add(`${d}\0${storeKey}`);
        yield [logicalKey, bytes];
      }
    }
    for (const [d, c] of Object.entries(this.groups)) {
      for (const [k, bytes] of c) {
        if (!yielded.has(`${d}\0${k}`)) yield [k, bytes];
      }
    }
  }
}
