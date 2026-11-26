import { afterEach, expect, test } from "bun:test";
import { BrowserBlockStore } from "../packages/format/src/store";
import { HashtreeReader } from "../packages/hashtree/src/reader";
import { sha256, type Block } from "../packages/format/src/index";

/** Minimal spec-faithful in-memory IndexedDB mock supporting v1->v2 upgrades,
 * indexes, cursors, readonly/readwrite telemetry, deferred commits, and fault injection. */
function installMockIndexedDB(options: {
  initialVersion?: number;
  initialStores?: Record<string, Map<string, unknown>>;
  writeDelayMs?: number;
  failNextWriteWith?: () => DOMException | null;
} = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const dbs = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        { data: Map<string, unknown>; indexes: Map<string, string> }
      >;
    }
  >();

  if (options.initialVersion && options.initialStores) {
    const stores = new Map<
      string,
      { data: Map<string, unknown>; indexes: Map<string, string> }
    >();
    for (const [name, map] of Object.entries(options.initialStores)) {
      stores.set(name, { data: new Map(map), indexes: new Map() });
    }
    dbs.set("atlas-blocks-v1", { version: options.initialVersion, stores });
  }

  const stats = {
    transactions: [] as Array<{ db: string; stores: string[]; mode: string }>,
    getAllCalls: [] as Array<{ store: string; index?: string }>,
    cursorCalls: [] as Array<{ store: string; index?: string }>,
    openedVersion: 0,
    upgraded: false,
  };

  function makeReq<T>() {
    const req: any = {
      result: undefined as T,
      error: null,
      onsuccess: null as null | ((e: any) => void),
      onerror: null as null | ((e: any) => void),
      onupgradeneeded: null as null | ((e: any) => void),
      transaction: null as any,
    };
    return req;
  }

  function createObjectStoreHandle(
    dbState: {
      stores: Map<
        string,
        { data: Map<string, unknown>; indexes: Map<string, string> }
      >;
    },
    name: string,
    tx: any,
    mode: string,
    stage: Map<string, Map<string, unknown>>,
  ) {
    const storeState = dbState.stores.get(name)!;
    const view = () => stage.get(name) ?? storeState.data;
    const schedule = (fn: () => void) => {
      tx._pending++;
      queueMicrotask(() => {
        try {
          fn();
        } finally {
          tx._pending--;
          tx._maybeComplete();
        }
      });
    };
    const makeCursor = (
      entries: Array<[string, any]>,
      indexName?: string,
    ) => {
      stats.cursorCalls.push({ store: name, index: indexName });
      const req = makeReq<any>();
      let idx = 0;
      const emit = () => {
        schedule(() => {
          if (tx._aborted) return;
          if (idx >= entries.length) {
            req.result = null;
            req.onsuccess?.({ target: req });
            return;
          }
          const [primaryKey, value] = entries[idx]!;
          req.result = {
            primaryKey,
            key: indexName ? value?.[storeState.indexes.get(indexName)!] : primaryKey,
            value,
            continue() {
              idx++;
              emit();
            },
          };
          req.onsuccess?.({ target: req });
        });
      };
      emit();
      return req;
    };
    const handle: any = {
      indexNames: {
        contains: (idxName: string) => storeState.indexes.has(idxName),
      },
      createIndex(idxName: string, keyPath: string) {
        storeState.indexes.set(idxName, keyPath);
      },
      get(key: string) {
        const req = makeReq();
        schedule(() => {
          if (tx._aborted) return;
          req.result = view().get(key);
          req.onsuccess?.({ target: req });
        });
        return req;
      },
      getAll(query?: unknown) {
        stats.getAllCalls.push({ store: name });
        const req = makeReq();
        schedule(() => {
          if (tx._aborted) return;
          req.result = [...view().values()].filter((v) =>
            query === undefined ? true : v === query,
          );
          req.onsuccess?.({ target: req });
        });
        return req;
      },
      put(value: unknown, key?: string) {
        if (mode !== "readwrite") throw new Error("ReadOnlyError");
        const req = makeReq();
        const k = key ?? String((value as any)?.id ?? "");
        schedule(() => {
          if (tx._aborted) return;
          view().set(k, value);
          req.result = k;
          req.onsuccess?.({ target: req });
        });
        return req;
      },
      delete(key: string) {
        if (mode !== "readwrite") throw new Error("ReadOnlyError");
        const req = makeReq();
        schedule(() => {
          if (tx._aborted) return;
          view().delete(key);
          req.onsuccess?.({ target: req });
        });
        return req;
      },
      clear() {
        if (mode !== "readwrite") throw new Error("ReadOnlyError");
        const req = makeReq();
        schedule(() => {
          if (tx._aborted) return;
          view().clear();
          req.onsuccess?.({ target: req });
        });
        return req;
      },
      openCursor() {
        return makeCursor([...view().entries()]);
      },
      index(idxName: string) {
        const keyPath = storeState.indexes.get(idxName);
        if (!keyPath) throw new Error(`Missing index ${idxName}`);
        return {
          getAll(query?: unknown) {
            stats.getAllCalls.push({ store: name, index: idxName });
            const req = makeReq();
            schedule(() => {
              if (tx._aborted) return;
              const vals = [...view().values()].filter((v: any) =>
                query === undefined ? true : v?.[keyPath] === query,
              );
              req.result = vals;
              req.onsuccess?.({ target: req });
            });
            return req;
          },
          count(query: unknown) {
            const req = makeReq();
            schedule(() => {
              if (tx._aborted) return;
              req.result = [...view().values()].filter(
                (v: any) => v?.[keyPath] === query,
              ).length;
              req.onsuccess?.({ target: req });
            });
            return req;
          },
          openCursor() {
            const sorted = [...view().entries()].sort(
              ([, a]: any, [, b]: any) =>
                (a?.[keyPath] ?? 0) - (b?.[keyPath] ?? 0),
            );
            return makeCursor(sorted, idxName);
          },
        };
      },
    };
    return handle;
  }

  const fakeIdb = {
    open(name: string, version = 1) {
      const req = makeReq<any>();
      queueMicrotask(() => {
        let dbState = dbs.get(name);
        if (!dbState) {
          dbState = { version: 0, stores: new Map() };
          dbs.set(name, dbState);
        }
        const dbObj: any = {
          name,
          version,
          objectStoreNames: {
            contains: (s: string) => dbState!.stores.has(s),
          },
          createObjectStore(s: string) {
            dbState!.stores.set(s, { data: new Map(), indexes: new Map() });
            return createObjectStoreHandle(
              dbState!,
              s,
              { _pending: 0, _aborted: false, _maybeComplete() {} },
              "readwrite",
              new Map(),
            );
          },
          close() {},
          transaction(storeNames: string | string[], mode = "readonly") {
            const list = Array.isArray(storeNames) ? storeNames : [storeNames];
            stats.transactions.push({ db: name, stores: list, mode });
            const stage = new Map<string, Map<string, unknown>>();
            if (mode === "readwrite") {
              for (const s of list)
                stage.set(s, new Map(dbState!.stores.get(s)!.data));
            }
            const tx: any = {
              error: null,
              oncomplete: null as null | (() => void),
              onerror: null as null | (() => void),
              onabort: null as null | (() => void),
              _pending: 0,
              _aborted: false,
              _done: false,
              _maybeComplete() {
                if (this._done || this._pending > 0) return;
                this._done = true;
                const finish = () => {
                  if (mode === "readwrite" && name === "atlas-blocks-v1") {
                    const fault = options.failNextWriteWith?.() ?? null;
                    if (fault) {
                      this._aborted = true;
                      this.error = fault;
                      this.onabort?.();
                      return;
                    }
                    for (const [s, data] of stage)
                      dbState!.stores.get(s)!.data = data;
                  } else if (mode === "readwrite") {
                    for (const [s, data] of stage)
                      dbState!.stores.get(s)!.data = data;
                  }
                  this.oncomplete?.();
                };
                if (
                  mode === "readwrite" &&
                  name === "atlas-blocks-v1" &&
                  (options.writeDelayMs ?? 0) > 0
                ) {
                  setTimeout(finish, options.writeDelayMs);
                } else {
                  queueMicrotask(finish);
                }
              },
              objectStore(s: string) {
                return createObjectStoreHandle(dbState!, s, tx, mode, stage);
              },
            };
            queueMicrotask(() => tx._maybeComplete());
            return tx;
          },
        };
        if (dbState.version < version) {
          stats.upgraded = true;
          const upgradeTx = {
            _pending: 0,
            _aborted: false,
            _maybeComplete() {},
            objectStore: (s: string) =>
              createObjectStoreHandle(
                dbState!,
                s,
                upgradeTx,
                "readwrite",
                new Map(),
              ),
          };
          req.result = dbObj;
          req.transaction = upgradeTx;
          req.onupgradeneeded?.({ oldVersion: dbState.version, newVersion: version });
          dbState.version = version;
        }
        stats.openedVersion = version;
        req.result = dbObj;
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: fakeIdb,
  });

  return {
    stats,
    dbs,
    restore() {
      if (previous) Object.defineProperty(globalThis, "indexedDB", previous);
      else Reflect.deleteProperty(globalThis, "indexedDB");
    },
  };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

function block(key: string, length: number, hash = "a".repeat(64)): Block {
  return { key, hash, offset: 0, length, features: 1 };
}

test("BrowserBlockStore put() is non-blocking write-behind, reads use readonly tx, and flush()/clear() drain cleanly", async () => {
  const idb = installMockIndexedDB({ writeDelayMs: 40 });
  cleanup = idb.restore;
  const store = new BrowserBlockStore(1024, { touchDebounceMs: 20 });
  const b1 = block("tile/roads/8/1/1", 100);
  const data1 = new Uint8Array(100).fill(7);

  // put() must return immediately without blocking on the 40 ms IndexedDB write!
  const started = performance.now();
  await store.put("snap-1", b1, data1);
  expect(performance.now() - started).toBeLessThan(20);
  // Buffered writes are immediately readable before IDB commit finishes.
  expect(await store.get("snap-1", b1)).toEqual(data1);
  expect(await store.keys("snap-1")).toEqual([b1.key]);

  await store.flush();
  const txCountBeforeRead = idb.stats.transactions.length;
  // Post-flush get() must use a readonly transaction on "data" only (no readwrite lock contention!).
  const readBack = await store.get("snap-1", b1);
  expect(readBack).toEqual(data1);
  const readTxs = idb.stats.transactions
    .slice(txCountBeforeRead)
    .filter((t) => t.db === "atlas-blocks-v1" && t.stores.includes("data"));
  expect(readTxs).toHaveLength(1);
  expect(readTxs[0]).toEqual({
    db: "atlas-blocks-v1",
    stores: ["data"],
    mode: "readonly",
  });

  // No meta.getAll() scan on put() — incremental accounting + indexed lookup!
  expect(
    idb.stats.getAllCalls.filter((c) => c.store === "meta" && !c.index),
  ).toHaveLength(0);
  // keys() uses the "snapshot" index!
  await store.keys("snap-1");
  expect(
    idb.stats.getAllCalls.some(
      (c) => c.store === "meta" && c.index === "snapshot",
    ),
  ).toBe(true);

  // clear() drains and purges everything cleanly.
  await store.clear();
  expect(await store.get("snap-1", b1)).toBeUndefined();
  expect(await store.keys("snap-1")).toEqual([]);
});

test("BrowserBlockStore upgrades cleanly from v1 to v2, evicts LRU via used index, and respects background LRU touches", async () => {
  const existingData = new Map<string, unknown>([
    ["snap:tile/0:h0", new Uint8Array(400).fill(1)],
    ["snap:tile/1:h1", new Uint8Array(400).fill(2)],
  ]);
  const existingMeta = new Map<string, unknown>([
    [
      "snap:tile/0:h0",
      { id: "snap:tile/0:h0", snapshot: "snap", key: "tile/0", bytes: 400, used: 1000 },
    ],
    [
      "snap:tile/1:h1",
      { id: "snap:tile/1:h1", snapshot: "snap", key: "tile/1", bytes: 400, used: 2000 },
    ],
  ]);
  const idb = installMockIndexedDB({
    initialVersion: 1,
    initialStores: { data: existingData, meta: existingMeta, indexes: new Map() },
  });
  cleanup = idb.restore;

  const store = new BrowserBlockStore(900, { touchDebounceMs: 5 });
  const b0 = block("tile/0", 400, "h0");
  const b1 = block("tile/1", 400, "h1");
  const b2 = block("tile/2", 400, "h2");

  // Touch b0 via readonly get() -> background debounced touch updates b0's `used` timestamp!
  expect(await store.get("snap", b0)).toEqual(new Uint8Array(400).fill(1));
  await store.flush();

  // Insert b2 (400 bytes -> total would be 1200 > 900). b1 (older `used`) must be evicted, NOT b0!
  await store.put("snap", b2, new Uint8Array(400).fill(3));
  await store.flush();

  expect(idb.stats.openedVersion).toBe(2);
  expect(idb.stats.upgraded).toBe(true);
  expect(
    idb.stats.cursorCalls.some((c) => c.store === "meta" && c.index === "used"),
  ).toBe(true);
  expect(
    idb.stats.getAllCalls.filter((c) => c.store === "meta" && !c.index),
  ).toHaveLength(0);
  expect(await store.get("snap", b0)).toEqual(new Uint8Array(400).fill(1));
  expect(await store.get("snap", b2)).toEqual(new Uint8Array(400).fill(3));
  expect(await store.get("snap", b1)).toBeUndefined();
});

test("BrowserBlockStore recovers from transient QuotaExceededError and AbortError without disabling itself", async () => {
  let faults: Array<DOMException | null> = [
    null, // initial seed write 1 succeeds
    null, // initial seed write 2 succeeds
    new DOMException("Disk quota exceeded", "QuotaExceededError"), // fails write 3
    null, // eviction tx succeeds
    null, // retry write 3 succeeds
    new DOMException("Transaction aborted", "AbortError"), // fails write 4 once
    null, // retry write 4 succeeds
  ];
  const idb = installMockIndexedDB({
    failNextWriteWith: () => faults.shift() ?? null,
  });
  cleanup = idb.restore;

  const store = new BrowserBlockStore(10_000, { touchDebounceMs: 50 });
  const b1 = block("tile/a", 200, "h1");
  const b2 = block("tile/b", 200, "h2");
  const b3 = block("tile/c", 200, "h3");
  const b4 = block("tile/d", 200, "h4");

  await store.put("s", b1, new Uint8Array(200).fill(1));
  await store.flush();
  await store.put("s", b2, new Uint8Array(200).fill(2));
  await store.flush();

  // Write 3 hits QuotaExceededError -> evicts older entries and retries cleanly.
  await store.put("s", b3, new Uint8Array(200).fill(3));
  await store.flush();
  expect(store.available).toBe(true);
  expect(await store.get("s", b3)).toEqual(new Uint8Array(200).fill(3));

  // Write 4 hits transient AbortError -> retries cleanly and keeps store available.
  await store.put("s", b4, new Uint8Array(200).fill(4));
  await store.flush();
  expect(store.available).toBe(true);
  expect(await store.get("s", b4)).toEqual(new Uint8Array(200).fill(4));
});

test("HashtreeReader skips double-caching raw 64 KiB chunks into BrowserBlockStore by default", async () => {
  const idb = installMockIndexedDB();
  cleanup = idb.restore;
  const store = new BrowserBlockStore(1024 * 1024);
  expect(store.cachesAtlasBlocks).toBe(true);

  const leaf = new Uint8Array(1024).fill(9);
  const root = await sha256(leaf);
  const reader = new HashtreeReader(
    `htree://${root}`,
    {
      version: 1,
      root,
      bytes: leaf.length,
      chunkBytes: 65536,
      providers: [],
    },
    undefined,
    {
      store,
      fetchBlob: async () => leaf,
    },
  );
  expect(await reader.read(0, leaf.length)).toEqual(leaf);
  await store.flush();
  // Raw hashtree/* chunks were NOT duplicated into IndexedDB.
  expect(await store.keys("hashtree-v1")).toEqual([]);
});
