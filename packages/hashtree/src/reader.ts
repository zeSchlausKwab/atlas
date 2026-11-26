import { decodeTreeNode, LinkType, toHex } from '@hashtree/core';
import { RemoteSource } from '../../format/src/remote-source';
import { sha256, type Block } from '../../format/src/index';
import type { BlockStore } from '../../format/src/store';
import { httpUrl, mapReference } from '../../format/src/urls';
import {
  FANOUT,
  MAX_BLOB_BYTES,
  parseTree,
  parseFipsProviders,
  type TreeOffer,
  type FipsProvider,
} from './offer';
import { isVerifiedBlob, markVerifiedBlob } from './verified';

const DEFAULT_MEMORY_BYTES = 16 * 1024 ** 2;
const DEFAULT_READ_CONCURRENCY = 8;

interface ValidatedLink {
  hash: string;
  size: number;
  type: number;
}

interface CachedTreeNode {
  links: ValidatedLink[];
  totalSize: number;
}

type CacheEntry =
  | { kind: 'blob'; bytes: Uint8Array; size: number }
  | { kind: 'node'; node: CachedTreeNode; size: number };

interface PendingBlob {
  promise: Promise<Uint8Array>;
  abort: AbortController;
  waiters: number;
  settled: boolean;
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function parseValidatedTreeNode(bytes: Uint8Array, expectedSize: number): CachedTreeNode {
  const node = decodeTreeNode(bytes);
  if (node.type !== LinkType.File || !node.links.length || node.links.length > FANOUT)
    throw new Error('Unsupported or oversized Hashtree file node');
  let totalSize = 0;
  const links: ValidatedLink[] = [];
  for (const link of node.links) {
    if (
      !(link.hash instanceof Uint8Array) ||
      link.hash.length !== 32 ||
      link.key ||
      link.name !== undefined ||
      ![LinkType.Blob, LinkType.File].includes(link.type) ||
      !Number.isSafeInteger(link.size) ||
      link.size <= 0
    )
      throw new Error('Invalid Hashtree file link');
    totalSize += link.size;
    if (!Number.isSafeInteger(totalSize) || totalSize > expectedSize)
      throw new Error('Hashtree subtree length mismatch');
    links.push({ hash: toHex(link.hash), size: link.size, type: link.type });
  }
  if (totalSize !== expectedSize) throw new Error('Hashtree subtree length mismatch');
  return { links, totalSize };
}

/** Immutable public Hashtree bytes, independent of delivery transport.
 * Provider failures never become a permanent negative cache. Every blob is verified once. */
export class HashtreeReader extends RemoteSource {
  /** Bytes returned by `read()` are cryptographically authenticated via SHA-256 Merkle paths. */
  readonly verifiedReads = true as const;
  readonly tree: TreeOffer;
  networkBytes = 0;
  requests = 0;
  failovers = 0;
  private cache = new Map<string, CacheEntry>();
  private cacheBytes = 0;
  private pending = new Map<string, PendingBlob>();
  private readonly requestContexts = new WeakMap<
    AbortSignal,
    { callerAbort: AbortSignal; timeout: AbortSignal; deadlineMs: number }
  >();
  private readonly readConcurrency: number;

  constructor(
    url: string,
    tree: TreeOffer,
    api: string | undefined,
    private options: {
      store?: BlockStore;
      /** Explicitly enable/disable persisting raw 64 KiB Hashtree chunks to `store`.
       * When omitted, skips persisting raw chunks if `store.cachesAtlasBlocks` is true
       * (avoiding double-caching alongside AtlasReader). */
      persistChunks?: boolean;
      offline?: () => boolean;
      memoryBytes?: number;
      /** Maximum concurrent blob fetches per `read()` Merkle traversal. Defaults to 8. */
      readConcurrency?: number;
      /** Per-blob transport deadline, including time spent in an adapter's queue. Defaults to 10 seconds. */
      requestTimeoutMs?: number;
      /** Replaces all advertised providers; failures and misses never fall back to HTTP. */
      fetchBlob: (hash: string, signal: AbortSignal) => Promise<Uint8Array | null>;
    },
  ) {
    super(url, api);
    if (
      options.requestTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.requestTimeoutMs) || options.requestTimeoutMs <= 0)
    )
      throw new Error('Invalid Hashtree request timeout');
    if (
      options.readConcurrency !== undefined &&
      (!Number.isSafeInteger(options.readConcurrency) || options.readConcurrency <= 0)
    )
      throw new Error('Invalid Hashtree read concurrency');
    this.readConcurrency = options.readConcurrency ?? DEFAULT_READ_CONCURRENCY;
    this.tree = parseTree(tree, tree.bytes, !!options.fetchBlob);
    if (url.startsWith('htree:')) mapReference(url, undefined, this.tree.root);
  }

  addProviders(providers: string[]) {
    this.tree.providers = [
      ...new Set([...this.tree.providers, ...providers.map((p) => httpUrl(p).replace(/\/$/, ''))]),
    ].slice(0, 8);
  }

  addFipsProviders(providers: FipsProvider[]) {
    this.tree.fips = parseFipsProviders([...(this.tree.fips ?? []), ...providers].slice(0, 8));
  }

  clear() {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  private descriptor(hash: string): Block {
    return { key: `hashtree/${hash}`, hash, offset: 0, length: 0, features: 0 };
  }

  private shouldPersistChunks(): boolean {
    if (!this.options.store) return false;
    if (this.options.persistChunks !== undefined) return this.options.persistChunks;
    return !this.options.store.cachesAtlasBlocks;
  }

  private remember(hash: string, entry: CacheEntry) {
    const old = this.cache.get(hash);
    if (old) this.cacheBytes -= old.size;
    this.cache.delete(hash);
    this.cache.set(hash, entry);
    this.cacheBytes += entry.size;
    const limit = this.options.memoryBytes ?? DEFAULT_MEMORY_BYTES;
    while (this.cacheBytes > limit && this.cache.size) {
      const key = this.cache.keys().next().value!;
      this.cacheBytes -= this.cache.get(key)!.size;
      this.cache.delete(key);
    }
  }

  /** Adapters that already count individual provider failures can suppress double counting. */
  protected recordBlobFailure(_error: unknown) {
    this.failovers++;
  }

  protected isCallerAborted(requestSignal: AbortSignal): boolean {
    return this.requestContexts.get(requestSignal)?.callerAbort.aborted === true;
  }

  protected isRequestTimedOut(requestSignal: AbortSignal): boolean {
    const ctx = this.requestContexts.get(requestSignal);
    return !!ctx && ctx.timeout.aborted && !ctx.callerAbort.aborted;
  }

  protected requestDeadlineMs(requestSignal: AbortSignal): number | undefined {
    return this.requestContexts.get(requestSignal)?.deadlineMs;
  }

  private async fetchVerifiedBlob(hash: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    let task = this.pending.get(hash);
    if (!task) {
      const abort = new AbortController();
      const promise = (async () => {
        if (this.shouldPersistChunks()) {
          const saved = await this.options.store!.get('hashtree-v1', this.descriptor(hash));
          abort.signal.throwIfAborted();
          if (saved && saved.length <= MAX_BLOB_BYTES && (await sha256(saved)) === hash) {
            markVerifiedBlob(saved, hash);
            return saved;
          }
        }
        if (this.options.offline?.()) throw new Error(`Missing cached Hashtree blob ${hash}`);
        this.requests++;
        const timeoutMs = this.options.requestTimeoutMs ?? 10000;
        const timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = AbortSignal.any([abort.signal, timeout]);
        this.requestContexts.set(requestSignal, {
          callerAbort: abort.signal,
          timeout,
          deadlineMs: Date.now() + timeoutMs,
        });
        let bytes: Uint8Array;
        try {
          const received = await this.options.fetchBlob(hash, requestSignal);
          requestSignal.throwIfAborted();
          if (!received) throw new Error('Blob unavailable');
          if (received.length > MAX_BLOB_BYTES) throw new Error('Oversized blob');
          this.networkBytes += received.length;
          if (!isVerifiedBlob(received, hash)) {
            if ((await sha256(received)) !== hash) throw new Error('Blob hash mismatch');
            markVerifiedBlob(received, hash);
          }
          requestSignal.throwIfAborted();
          bytes = received;
        } catch (error) {
          // Caller cancellation is not a failed provider attempt. A transport deadline is.
          abort.signal.throwIfAborted();
          this.recordBlobFailure(error);
          throw error;
        }
        if (this.shouldPersistChunks())
          await this.options.store!.put('hashtree-v1', this.descriptor(hash), bytes);
        return bytes;
      })();
      task = { promise, abort, waiters: 0, settled: false };
      this.pending.set(hash, task);
      const current = task;
      void promise
        .finally(() => {
          current.settled = true;
          if (this.pending.get(hash) === current) this.pending.delete(hash);
        })
        .catch(() => {});
    }
    task.waiters++;
    try {
      return await abortable(task.promise, signal);
    } finally {
      task.waiters--;
      if (!task.waiters && !task.settled) {
        task.abort.abort(
          signal?.aborted
            ? signal.reason
            : new DOMException('Hashtree read cancelled', 'AbortError'),
        );
        if (this.pending.get(hash) === task) this.pending.delete(hash);
      }
    }
  }

  private async blob(hash: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const cached = this.cache.get(hash);
    if (cached?.kind === 'blob') {
      this.remember(hash, cached);
      return cached.bytes;
    }
    const bytes = await this.fetchVerifiedBlob(hash, signal);
    this.remember(hash, { kind: 'blob', bytes, size: bytes.length });
    return bytes;
  }

  private async treeNode(
    hash: string,
    expectedSize: number,
    signal?: AbortSignal,
  ): Promise<CachedTreeNode> {
    signal?.throwIfAborted();
    const cached = this.cache.get(hash);
    if (cached?.kind === 'node') {
      this.remember(hash, cached);
      if (cached.node.totalSize !== expectedSize)
        throw new Error('Hashtree subtree length mismatch');
      return cached.node;
    }
    const bytes = await this.fetchVerifiedBlob(hash, signal);
    const node = parseValidatedTreeNode(bytes, expectedSize);
    this.remember(hash, { kind: 'node', node, size: bytes.length });
    return node;
  }

  async read(start: number, end: number, signal?: AbortSignal) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > this.tree.bytes ||
      end - start > 64 * 1024 ** 2
    )
      throw new Error('Invalid Hashtree byte range');
    signal?.throwIfAborted();
    const output = new Uint8Array(end - start);
    if (!output.length) return output;

    // Shared bounded concurrency semaphore for blob fetches across the entire traversal.
    // Acquired only around individual blob/node loads (never held across recursive walks)
    // so multi-level subtrees stay strictly bounded without any deadlock risk.
    const maxConcurrency = this.readConcurrency;
    let activeFetches = 0;
    const waitQueue: Array<{ resolve: () => void; reject: (e: unknown) => void; signal: AbortSignal; onAbort: () => void }> = [];
    const acquireFetchSlot = (s: AbortSignal): Promise<() => void> => {
      if (s.aborted) return Promise.reject(s.reason);
      const release = () => {
        const next = waitQueue.shift();
        if (next) {
          next.signal.removeEventListener('abort', next.onAbort);
          next.resolve();
        } else {
          activeFetches--;
        }
      };
      if (activeFetches < maxConcurrency) {
        activeFetches++;
        return Promise.resolve(release);
      }
      return new Promise<() => void>((resolve, reject) => {
        const waiter = {
          resolve: () => resolve(release),
          reject,
          signal: s,
          onAbort: () => {
            const idx = waitQueue.indexOf(waiter);
            if (idx !== -1) waitQueue.splice(idx, 1);
            reject(s.reason);
          },
        };
        waitQueue.push(waiter);
        s.addEventListener('abort', waiter.onAbort, { once: true });
      });
    };

    const readAbort = new AbortController();
    const walkSignal = signal
      ? AbortSignal.any([signal, readAbort.signal])
      : readAbort.signal;

    let visits = 0;
    const walk = async (
      hash: string,
      size: number,
      at: number,
      type: number,
      depth: number,
    ): Promise<void> => {
      if (at >= end || at + size <= start) return;
      walkSignal.throwIfAborted();
      if (++visits > 10000 || depth > 16) throw new Error('Hashtree traversal budget exceeded');

      if (type === LinkType.Blob) {
        let bytes: Uint8Array;
        const cached = this.cache.get(hash);
        if (cached?.kind === 'blob') {
          this.remember(hash, cached);
          bytes = cached.bytes;
        } else {
          const release = await acquireFetchSlot(walkSignal);
          try {
            bytes = await this.blob(hash, walkSignal);
          } finally {
            release();
          }
        }
        if (bytes.length !== size) throw new Error('Hashtree leaf length mismatch');
        const from = Math.max(start, at),
          to = Math.min(end, at + size);
        output.set(bytes.subarray(from - at, to - at), from - start);
        return;
      }

      let node: CachedTreeNode;
      const cached = this.cache.get(hash);
      if (cached?.kind === 'node') {
        this.remember(hash, cached);
        if (cached.node.totalSize !== size)
          throw new Error('Hashtree subtree length mismatch');
        node = cached.node;
      } else {
        const release = await acquireFetchSlot(walkSignal);
        try {
          node = await this.treeNode(hash, size, walkSignal);
        } finally {
          release();
        }
      }

      const overlapping: Array<{ hash: string; size: number; at: number; type: number }> = [];
      let offset = at;
      for (const link of node.links) {
        const childAt = offset;
        offset += link.size;
        if (childAt >= end || childAt + link.size <= start) continue;
        overlapping.push({ hash: link.hash, size: link.size, at: childAt, type: link.type });
      }
      if (overlapping.length === 0) return;
      if (overlapping.length === 1) {
        const child = overlapping[0]!;
        await walk(child.hash, child.size, child.at, child.type, depth + 1);
        return;
      }

      // Bounded sliding window across sibling links.
      let cursor = 0;
      const workerCount = Math.min(maxConcurrency, overlapping.length);
      let firstError: unknown;
      let hasError = false;
      const workers = Array.from({ length: workerCount }, async () => {
        while (!hasError) {
          const idx = cursor++;
          if (idx >= overlapping.length) break;
          const child = overlapping[idx]!;
          try {
            await walk(child.hash, child.size, child.at, child.type, depth + 1);
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
              if (!readAbort.signal.aborted) readAbort.abort(error);
            }
            return;
          }
        }
      });
      await Promise.all(workers);
      if (hasError) {
        signal?.throwIfAborted();
        throw firstError;
      }
    };

    try {
      await walk(
        this.tree.root,
        this.tree.bytes,
        0,
        this.tree.bytes <= this.tree.chunkBytes ? LinkType.Blob : LinkType.File,
        0,
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
    return output;
  }
}
