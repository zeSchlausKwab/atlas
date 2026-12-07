import { PinnedBlockStore } from "./pinned-store";
import { isRoutingCell } from "./index";
import type { Block } from "./index";

export interface SavedIndex {
  header: Uint8Array;
  index: Uint8Array;
}
export interface BlockStore {
  available: boolean;
  /** Optional capability hint: true when this store already caches verified Atlas
   * blocks so transport layers (e.g. HashtreeReader) skip duplicating raw 64 KiB chunks. */
  readonly cachesAtlasBlocks?: boolean;
  getIndex(id: string): Promise<SavedIndex | undefined>;
  putIndex(id: string, value: SavedIndex): Promise<void>;
  get(snapshot: string, block: Block): Promise<Uint8Array | undefined>;
  put(snapshot: string, block: Block, bytes: Uint8Array): Promise<void>;
  keys(snapshot: string): Promise<string[]>;
  /** Direct content-addressed lookup by 64-hex SHA-256 (independent of snapshot/offset). */
  getByHash?(hash: string): Promise<Uint8Array | undefined>;
  /** Direct content-addressed write by 64-hex SHA-256 (for FAM1/PAG1/block reuse across revisions). */
  putByHash?(
    hash: string,
    key: string,
    bytes: Uint8Array,
    snapshot?: string,
  ): Promise<void>;
  /** Drain any queued background writes and pending LRU timestamp touches. */
  flush?(): Promise<void>;
}
export interface BrowserBlockStoreOptions {
  /** Persist raw `hashtree/*` chunks in IndexedDB. Defaults to `false` because
   * `AtlasReader` already persists verified Atlas blocks in the same store. */
  persistHashtreeChunks?: boolean;
  /** Debounce delay in ms for background LRU timestamp updates. Defaults to 250 ms. */
  touchDebounceMs?: number;
}
interface MetaEntry {
  id: string;
  hash?: string;
  snapshot: string;
  key: string;
  bytes: number;
  used: number;
}
interface WriteEntry {
  id: string;
  hash: string;
  snapshot: string;
  key: string;
  bytes: Uint8Array;
  used: number;
}
const MAX_BATCH_ENTRIES = 32;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_TOUCHES = 64;
const DEFAULT_TOUCH_DEBOUNCE_MS = 250;
const DB_NAME = "atlas-blocks-v1";
const DB_VERSION = 2;

const eligible = (key: string, persistHashtreeChunks: boolean) =>
  (persistHashtreeChunks && key.startsWith("hashtree/")) ||
  key.startsWith("tile/") ||
  key.startsWith("raster/") ||
  key.startsWith("dem/") ||
  key.startsWith("poi/") ||
  key.startsWith("knowledge/") ||
  key.startsWith("transit/") ||
  key.startsWith("fam1/") ||
  key.startsWith("pag1/") ||
  key.startsWith("labels/") ||
  key.startsWith("search/") ||
  key.startsWith("features/") ||
  key.startsWith("scene/river-reach/") ||
  key.startsWith("scene/regional/") ||
  key.startsWith("boundaries/") ||
  key.startsWith("boundary-display/") ||
  key.startsWith("objects/") ||
  key.startsWith("query/") ||
  key.startsWith("index/") ||
  isRoutingCell(key);

const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const done = (tx: IDBTransaction) => {
  const completion = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () =>
      reject(
        tx.error ??
          new DOMException("IndexedDB transaction aborted", "AbortError"),
      );
  });
  void completion.catch(() => {});
  return completion;
};

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const message = String((error as { message?: unknown }).message ?? "");
  return name === "QuotaExceededError" || /quota/i.test(message);
}

function isTransientError(error: unknown): boolean {
  if (isQuotaError(error)) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return (
    name === "AbortError" ||
    name === "TransactionInactiveError" ||
    name === "UnknownError" ||
    name === "InvalidStateError"
  );
}

/** Content-addressed, hash-checked immutable blocks (`sha256:<hash>`). 128 MiB LRU
 * across all revisions so unchanged blocks reuse across monthly updates with zero
 * network transfer, while preserving seamless read fallback for legacy v3 entries. */
export class BrowserBlockStore implements BlockStore {
  available = true;
  readonly cachesAtlasBlocks: boolean;
  private readonly persistHashtreeChunks: boolean;
  private readonly touchDebounceMs: number;
  private pins = new PinnedBlockStore();
  private queue: Promise<unknown> = Promise.resolve();
  private db: Promise<IDBDatabase>;
  private listeners = new Set<() => void>();
  private totalBytes: number | null = null;
  private pendingWrites = new Map<string, WriteEntry>();
  private inFlightWrites = new Map<string, WriteEntry>();
  private drainScheduled = false;
  private pendingTouches = new Map<string, number>();
  private touchTimer?: ReturnType<typeof setTimeout>;
  private epoch = 0;

  constructor(
    readonly limit = 128 * 1024 * 1024,
    options: BrowserBlockStoreOptions = {},
  ) {
    this.persistHashtreeChunks = options.persistHashtreeChunks ?? false;
    this.cachesAtlasBlocks = !this.persistHashtreeChunks;
    this.touchDebounceMs = options.touchDebounceMs ?? DEFAULT_TOUCH_DEBOUNCE_MS;
    this.db = this.openDatabase();
  }

  private openDatabase(): Promise<IDBDatabase> {
    const dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        const tx = r.transaction!;
        if (!db.objectStoreNames.contains("data")) db.createObjectStore("data");
        const meta = db.objectStoreNames.contains("meta")
          ? tx.objectStore("meta")
          : db.createObjectStore("meta");
        if (!meta.indexNames.contains("used")) meta.createIndex("used", "used");
        if (!meta.indexNames.contains("snapshot"))
          meta.createIndex("snapshot", "snapshot");
        if (!db.objectStoreNames.contains("indexes"))
          db.createObjectStore("indexes");
      };
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      r.onerror = () => reject(r.error);
    });
    dbPromise.catch(() => {
      this.available = false;
    });
    return dbPromise;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed() {
    for (const listener of this.listeners) listener();
  }

  private cancelTouchTimer() {
    if (this.touchTimer !== undefined) {
      clearTimeout(this.touchTimer);
      this.touchTimer = undefined;
    }
  }

  /** Wait until all queued background writes and pending LRU touches have persisted. */
  async flush(): Promise<void> {
    for (;;) {
      this.cancelTouchTimer();
      const hadTouches = this.pendingTouches.size > 0;
      if (hadTouches) this.enqueueTouchFlush();
      const hadWrites = this.pendingWrites.size > 0;
      if (hadWrites) this.scheduleDrain();
      await this.queue;
      if (!this.pendingWrites.size && !this.pendingTouches.size) break;
    }
  }

  /** Drain queued writes, then atomically clear every snapshot and saved index.
   * Callers must dispose readers/workers first so they cannot enqueue new writes.
   * Unlike best-effort caching, a failed purge must be reported to the caller. */
  async clear() {
    this.epoch++;
    this.cancelTouchTimer();
    this.pendingTouches.clear();
    this.pendingWrites.clear();
    const job = this.queue.then(async () => {
      const db = await this.db;
      const tx = db.transaction(["data", "meta", "indexes"], "readwrite");
      const end = done(tx);
      for (const name of ["data", "meta", "indexes"])
        tx.objectStore(name).clear();
      await end;
      this.totalBytes = 0;
      this.available = true;
      this.changed();
    });
    this.queue = job.catch(() => {});
    await job;
    await this.pins.clear();
  }

  private async safe<T>(
    fn: (db: IDBDatabase) => Promise<T>,
  ): Promise<T | undefined> {
    if (!this.available) return;
    let db: IDBDatabase;
    try {
      db = await this.db;
    } catch {
      this.available = false;
      return;
    }
    try {
      return await fn(db);
    } catch (error) {
      // Transient transaction failures (quota, abort, closed tab hiccup) must not
      // permanently disable the persistent cache.
      if (!isTransientError(error)) this.available = false;
      return;
    }
  }

  private async ensureTotalBytes(db: IDBDatabase): Promise<number> {
    if (this.totalBytes !== null) return this.totalBytes;
    const tx = db.transaction("meta", "readonly");
    const store = tx.objectStore("meta");
    let total = 0;
    await new Promise<void>((resolve, reject) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const entry = cursor.value as MetaEntry | undefined;
        if (entry && typeof entry.bytes === "number" && entry.bytes > 0)
          total += entry.bytes;
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    this.totalBytes = total;
    return total;
  }

  private async evictBytes(
    db: IDBDatabase,
    targetBytes: number,
  ): Promise<number> {
    if (targetBytes <= 0) return 0;
    const tx = db.transaction(["data", "meta"], "readwrite");
    const end = done(tx);
    const meta = tx.objectStore("meta");
    const data = tx.objectStore("data");
    let freed = 0;
    await new Promise<void>((resolve, reject) => {
      const cursorReq = meta.index("used").openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || freed >= targetBytes) {
          resolve();
          return;
        }
        const entry = cursor.value as MetaEntry;
        const primaryKey = cursor.primaryKey;
        meta.delete(primaryKey);
        data.delete(primaryKey);
        freed += typeof entry?.bytes === "number" ? entry.bytes : 0;
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    await end;
    if (this.totalBytes !== null)
      this.totalBytes = Math.max(0, this.totalBytes - freed);
    return freed;
  }

  async getIndex(id: string) {
    return this.safe((db) =>
      request<SavedIndex | undefined>(
        db.transaction("indexes", "readonly").objectStore("indexes").get(id),
      ),
    );
  }

  async putIndex(id: string, value: SavedIndex) {
    await this.safe(async (db) => {
      const write = async () => {
        const tx = db.transaction("indexes", "readwrite"),
          end = done(tx);
        tx.objectStore("indexes").put(value, id);
        await end;
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await write();
          return;
        } catch (error) {
          if (isQuotaError(error) && attempt < 2) {
            this.totalBytes = null;
            const est = value.header.byteLength + value.index.byteLength;
            const freed = await this.evictBytes(
              db,
              Math.max(est * 2, 256 * 1024),
            ).catch(() => 0);
            if (freed > 0) continue;
          }
          if (isTransientError(error) && attempt === 0) continue;
          throw error;
        }
      }
    });
  }

  /** Content-addressed primary key: independent of snapshot and file byte offset. */
  private contentId(hash: string) {
    return `sha256:${hash}`;
  }

  /** Legacy v3 key retained solely as a read fallback for pre-existing IndexedDB rows. */
  private legacyId(snapshot: string, b: Block) {
    return `${snapshot}:${b.key}:${b.hash}`;
  }

  async getByHash(hash: string): Promise<Uint8Array | undefined> {
    const id = this.contentId(hash);
    const buffered = this.pendingWrites.get(id) ?? this.inFlightWrites.get(id);
    if (buffered) {
      buffered.used = Date.now();
      return buffered.bytes;
    }
    const bytes = await this.safe((db) =>
      request<Uint8Array | undefined>(
        db.transaction("data", "readonly").objectStore("data").get(id),
      ),
    );
    if (bytes) this.scheduleTouch(id);
    return bytes;
  }

  async putByHash(
    hash: string,
    key: string,
    bytes: Uint8Array,
    snapshot = "",
  ): Promise<void> {
    if (
      !this.available ||
      !eligible(key, this.persistHashtreeChunks) ||
      bytes.length > this.limit
    )
      return;
    const id = this.contentId(hash);
    this.pendingWrites.set(id, {
      id,
      hash,
      snapshot,
      key,
      bytes,
      used: Date.now(),
    });
    this.scheduleDrain();
  }

  async get(snapshot: string, b: Block) {
    const pinned = await this.pins.get(snapshot, b).catch(() => undefined);
    if (pinned) return pinned;
    if (!eligible(b.key, this.persistHashtreeChunks)) return;
    const id = this.contentId(b.hash);
    const buffered = this.pendingWrites.get(id) ?? this.inFlightWrites.get(id);
    if (buffered) {
      buffered.used = Date.now();
      return buffered.bytes;
    }
    const legacy = this.legacyId(snapshot, b);
    const hit = await this.safe(async (db) => {
      const store = db.transaction("data", "readonly").objectStore("data");
      const contentBytes = await request<Uint8Array | undefined>(store.get(id));
      if (contentBytes) return { id, bytes: contentBytes };
      const legacyBytes = await request<Uint8Array | undefined>(
        store.get(legacy),
      );
      if (legacyBytes) return { id: legacy, bytes: legacyBytes };
      return undefined;
    });
    if (hit) {
      this.scheduleTouch(hit.id);
      return hit.bytes;
    }
    return undefined;
  }

  private scheduleTouch(id: string) {
    this.pendingTouches.set(id, Date.now());
    if (this.pendingTouches.size >= MAX_PENDING_TOUCHES) {
      this.cancelTouchTimer();
      this.enqueueTouchFlush();
      return;
    }
    if (this.touchTimer === undefined) {
      this.touchTimer = setTimeout(() => {
        this.touchTimer = undefined;
        this.enqueueTouchFlush();
      }, this.touchDebounceMs);
      if (typeof this.touchTimer === "object" && "unref" in this.touchTimer)
        this.touchTimer.unref();
    }
  }

  private enqueueTouchFlush() {
    if (!this.pendingTouches.size) return;
    const touches = new Map(this.pendingTouches);
    this.pendingTouches.clear();
    const runEpoch = this.epoch;
    const job = this.queue.then(() => {
      if (runEpoch !== this.epoch || !touches.size) return;
      return this.safe(async (db) => {
        const tx = db.transaction("meta", "readwrite");
        const end = done(tx);
        const meta = tx.objectStore("meta");
        const entries = [...touches.entries()];
        const existing = await Promise.all(
          entries.map(([id]) => request<MetaEntry | undefined>(meta.get(id))),
        );
        for (let i = 0; i < entries.length; i++) {
          const [id, used] = entries[i]!;
          const current = existing[i];
          if (current && current.used < used) meta.put({ ...current, used }, id);
        }
        await end;
      });
    });
    this.queue = job.catch(() => {});
  }

  /** Enqueue a non-blocking content-addressed write-behind persistence operation. */
  async put(snapshot: string, b: Block, bytes: Uint8Array) {
    return this.putByHash(b.hash, b.key, bytes, snapshot);
  }

  private scheduleDrain() {
    if (this.drainScheduled || !this.pendingWrites.size) return;
    this.drainScheduled = true;
    const runEpoch = this.epoch;
    const job = this.queue.then(async () => {
      this.drainScheduled = false;
      if (runEpoch !== this.epoch || !this.pendingWrites.size) return;
      const batch: WriteEntry[] = [];
      let batchBytes = 0;
      const maxBatchBytes = Math.min(MAX_BATCH_BYTES, this.limit);
      for (const [id, entry] of this.pendingWrites) {
        if (
          batch.length > 0 &&
          (batch.length >= MAX_BATCH_ENTRIES ||
            batchBytes + entry.bytes.length > maxBatchBytes)
        )
          break;
        this.pendingWrites.delete(id);
        this.inFlightWrites.set(id, entry);
        batch.push(entry);
        batchBytes += entry.bytes.length;
      }
      try {
        await this.persistBatch(batch, runEpoch);
      } finally {
        for (const entry of batch) {
          if (this.inFlightWrites.get(entry.id) === entry)
            this.inFlightWrites.delete(entry.id);
        }
        if (runEpoch === this.epoch && this.pendingWrites.size > 0)
          this.scheduleDrain();
      }
    });
    this.queue = job.catch(() => {});
  }

  private async persistBatch(batch: WriteEntry[], runEpoch: number) {
    if (!batch.length || runEpoch !== this.epoch) return;
    const batchBytes = batch.reduce((n, e) => n + e.bytes.length, 0);
    await this.safe(async (db) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (runEpoch !== this.epoch) return;
        const currentTotal = await this.ensureTotalBytes(db);
        if (runEpoch !== this.epoch) return;
        try {
          const tx = db.transaction(["data", "meta"], "readwrite");
          const end = done(tx);
          const dataStore = tx.objectStore("data");
          const metaStore = tx.objectStore("meta");
          const existingList = await Promise.all(
            batch.map((entry) =>
              request<MetaEntry | undefined>(metaStore.get(entry.id)),
            ),
          );
          let nextTotal = currentTotal;
          for (let i = 0; i < batch.length; i++) {
            const prev = existingList[i];
            if (prev && typeof prev.bytes === "number") nextTotal -= prev.bytes;
            nextTotal += batch[i]!.bytes.length;
          }
          if (nextTotal > this.limit) {
            const batchIds = new Set(batch.map((e) => e.id));
            await new Promise<void>((resolve, reject) => {
              const cursorReq = metaStore.index("used").openCursor();
              cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor || nextTotal <= this.limit) {
                  resolve();
                  return;
                }
                const entry = cursor.value as MetaEntry;
                if (!batchIds.has(entry.id)) {
                  const pk = cursor.primaryKey;
                  metaStore.delete(pk);
                  dataStore.delete(pk);
                  nextTotal -=
                    typeof entry.bytes === "number" ? entry.bytes : 0;
                }
                cursor.continue();
              };
              cursorReq.onerror = () => reject(cursorReq.error);
            });
          }
          for (const entry of batch) {
            dataStore.put(entry.bytes, entry.id);
            metaStore.put(
              {
                id: entry.id,
                hash: entry.hash,
                snapshot: entry.snapshot,
                key: entry.key,
                bytes: entry.bytes.length,
                used: entry.used,
              } satisfies MetaEntry,
              entry.id,
            );
          }
          await end;
          if (runEpoch === this.epoch) {
            this.totalBytes = Math.max(0, nextTotal);
            this.changed();
          }
          return;
        } catch (error) {
          this.totalBytes = null;
          if (isQuotaError(error) && attempt < 2) {
            const target = Math.max(
              batchBytes * 2,
              Math.floor(currentTotal * 0.25),
              65536,
            );
            const freed = await this.evictBytes(db, target).catch(() => 0);
            if (freed > 0) continue;
          }
          if (isTransientError(error) && attempt === 0) continue;
          throw error;
        }
      }
    });
  }

  async keys(snapshot: string) {
    const pinned = await this.pins.keys(snapshot).catch(() => []);
    const buffered: string[] = [];
    for (const entry of this.pendingWrites.values())
      if (entry.snapshot === snapshot) buffered.push(entry.key);
    for (const entry of this.inFlightWrites.values())
      if (entry.snapshot === snapshot) buffered.push(entry.key);
    const cached =
      (await this.safe(async (db) => {
        const entries = await request<MetaEntry[]>(
          db
            .transaction("meta", "readonly")
            .objectStore("meta")
            .index("snapshot")
            .getAll(snapshot),
        );
        return entries.map((e) => e.key);
      })) ?? [];
    return [...new Set([...pinned, ...buffered, ...cached])];
  }
}
