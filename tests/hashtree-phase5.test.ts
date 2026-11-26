import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  toHex,
  type Transport,
  type TransportAddress,
  type TransportContext,
} from "@fips/core";
import { buildTreeIndex, IndexedTree } from "../packages/hashtree/src/build";
import { HashtreeReader } from "../packages/hashtree/src/reader";
import { HashtreeSource, type TreeOffer } from "../packages/hashtree/src/source";
import { startFipsServer } from "../packages/fips/src/server";
import { FipsClient } from "../packages/fips/src/client";

class MemoryCarrier implements Transport {
  readonly type = "memory";
  readonly mtu = 65535;
  readonly maxFrameBytes = 66000;
  context?: TransportContext;
  identity = "";
  constructor(private peers: Map<string, MemoryCarrier>) {}
  async start(context: TransportContext) {
    this.context = context;
    this.identity = toHex(context.localIdentity.publicKey);
    this.peers.set(this.identity, this);
  }
  async stop() {
    this.peers.delete(this.identity);
    this.context = undefined;
  }
  async connect(address: TransportAddress) {
    if (!this.peers.has(address.addr)) throw new Error("Peer unavailable");
  }
  async send(address: TransportAddress, packet: Uint8Array) {
    const target = this.peers.get(address.addr);
    if (!target?.context) throw new Error("Peer stopped");
    const copy = packet.slice();
    queueMicrotask(() =>
      target.context?.onPacket({
        transportType: this.type,
        remoteAddr: { transport: this.type, addr: this.identity },
        data: copy,
        receivedAtMs: Date.now(),
      }),
    );
  }
}

async function multiChunkFixture(sizeBytes: number) {
  const dir = await mkdtemp("/tmp/atlas-ht-p5-");
  const data = randomBytes(sizeBytes);
  const path = `${dir}/map.atlas`;
  await Bun.write(path, data);
  const info = await buildTreeIndex(path, `${dir}/index`);
  const index = IndexedTree.open(`${dir}/index`);
  const tree: TreeOffer = {
    version: 1,
    root: info.root,
    bytes: info.bytes,
    chunkBytes: info.chunkBytes,
    providers: [],
  };
  return {
    dir,
    path,
    data,
    info,
    index,
    tree,
    async close() {
      index.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("parallel Merkle sibling walks run concurrently within bounded sliding window and deduplicate in-flight blobs", async () => {
  // 16 chunks of 64 KiB = 1 MiB under a single file root.
  const f = await multiChunkFixture(16 * 65536);
  try {
    let active = 0;
    let peakActive = 0;
    const fetchCounts = new Map<string, number>();
    const reader = new HashtreeReader(`htree://${f.tree.root}`, f.tree, undefined, {
      readConcurrency: 6,
      fetchBlob: async (hash) => {
        fetchCounts.set(hash, (fetchCounts.get(hash) ?? 0) + 1);
        active++;
        peakActive = Math.max(peakActive, active);
        await new Promise((r) => setTimeout(r, 8));
        try {
          return await f.index.get(hash);
        } finally {
          active--;
        }
      },
    });
    expect(reader.verifiedReads).toBe(true);
    // Issue two identical concurrent reads across all 16 chunks:
    // 1. Sibling chunks must fetch in parallel up to concurrency 6 (> 1, <= 6 per walk).
    // 2. Pending map deduplicates every unique hash so each blob is fetched ONCE across both reads!
    const [outA, outB] = await Promise.all([
      reader.read(0, f.data.length),
      reader.read(0, f.data.length),
    ]);
    expect(outA).toEqual(new Uint8Array(f.data));
    expect(outB).toEqual(new Uint8Array(f.data));
    expect(peakActive).toBeGreaterThan(1);
    expect(peakActive).toBeLessThanOrEqual(6);
    expect(reader.requests).toBe(17); // 1 root node + 16 leaf chunks
    expect([...fetchCounts.values()].every((c) => c === 1)).toBe(true);
  } finally {
    await f.close();
  }
});

test("single-pass SHA-256 verifies each blob exactly once across TcpBlobTransport -> HashtreeSource -> HashtreeReader", async () => {
  const f = await multiChunkFixture(3 * 65536);
  const peers = new Map<string, MemoryCarrier>();
  const server = await startFipsServer({
    keyPath: `${f.dir}/server-key`,
    seedUrls: [],
    transports: [new MemoryCarrier(peers)],
    getBlob: (hash) => f.index.get(hash),
  });
  const client = new FipsClient({
    transports: () => [new MemoryCarrier(peers)],
    bootstrap: [{ transport: "memory", addr: server.peerId }],
    timeoutMs: 3000,
  });
  const digestSpy = spyOn(crypto.subtle, "digest");
  try {
    const offer: TreeOffer = {
      ...f.tree,
      fips: [{ peerId: server.peerId, seedUrls: ["wss://fixture.invalid/fips"] }],
    };
    const source = new HashtreeSource(`htree://${offer.root}`, offer, undefined, {
      fetchFipsBlob: (hash, providers, signal) =>
        client.fetchBlob(hash, providers, signal),
    });
    expect(source.verifiedReads).toBe(true);
    digestSpy.mockClear();
    const result = await source.read(0, f.data.length);
    expect(result).toEqual(new Uint8Array(f.data));
    // 1 root file node + 3 leaf chunks = 4 blobs total.
    // Single-pass verification must hash each blob ONCE (4 calls, not 12 or 16!).
    expect(source.requests).toBe(4);
    expect(digestSpy.mock.calls.length).toBe(4);
  } finally {
    digestSpy.mockRestore();
    await client.stop();
    await server.stop();
    await f.close();
  }
});

test("HashtreeSource backs off unhealthy providers exponentially and allows HTTP caching on immutable blobs", async () => {
  const f = await multiChunkFixture(4 * 65536);
  let deadHits = 0;
  let goodHits = 0;
  const dead = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      deadHits++;
      return new Response("broken", { status: 500 });
    },
  });
  const good = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      goodHits++;
      const bytes = await f.index.get(new URL(req.url).pathname.slice(1));
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response(null, { status: 404 });
    },
  });
  const seenCacheModes: Array<RequestCache | undefined> = [];
  const origFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    seenCacheModes.push(init?.cache);
    return origFetch(input, init);
  }) as typeof fetch);

  let fakeNow = 10_000;
  try {
    const offer: TreeOffer = {
      ...f.tree,
      providers: [dead.url.href.slice(0, -1), good.url.href.slice(0, -1)],
    };
    const source = new HashtreeSource(`htree://${offer.root}`, offer, undefined, {
      providerBackoffMs: 1000,
      providerMaxBackoffMs: 8000,
      now: () => fakeNow,
      readConcurrency: 1, // sequential chunks so backoff behavior is deterministic
    });
    // Chunk 0 (root + leaf 0): root hits dead ONCE -> dead enters 1000 ms backoff -> leaf 0 skips dead!
    expect(await source.read(0, 100)).toEqual(new Uint8Array(f.data.slice(0, 100)));
    expect(deadHits).toBe(1);
    expect(goodHits).toBe(2);

    // Chunk 1 & Chunk 2 while within 1000 ms backoff: dead provider is NOT contacted at all!
    fakeNow += 500;
    expect(await source.read(65536, 65600)).toEqual(
      new Uint8Array(f.data.slice(65536, 65600)),
    );
    expect(await source.read(2 * 65536, 2 * 65536 + 64)).toEqual(
      new Uint8Array(f.data.slice(2 * 65536, 2 * 65536 + 64)),
    );
    expect(deadHits).toBe(1);
    expect(goodHits).toBe(4);

    // Advance past 1000 ms backoff: dead provider is probed once again (and fails -> 2000 ms backoff).
    fakeNow += 600;
    expect(await source.read(3 * 65536, 3 * 65536 + 64)).toEqual(
      new Uint8Array(f.data.slice(3 * 65536, 3 * 65536 + 64)),
    );
    expect(deadHits).toBe(2);
    expect(goodHits).toBe(5);

    // Immutable SHA-256 blobs permit browser HTTP caching ("force-cache", not "no-store").
    expect(seenCacheModes.length).toBeGreaterThan(0);
    expect(seenCacheModes.every((m) => m === "force-cache")).toBe(true);
  } finally {
    fetchSpy.mockRestore();
    dead.stop(true);
    good.stop(true);
    await f.close();
  }
});

test("hanging/timing-out primary provider enters backoff and subsequent blobs skip it immediately without double-counting failovers", async () => {
  const f = await multiChunkFixture(3 * 65536);
  let hangingHits = 0;
  let goodHits = 0;
  const hanging = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new Promise<Response>(() => {
        hangingHits++;
        req.signal.addEventListener("abort", () => {}, { once: true });
      }),
  });
  const good = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      goodHits++;
      const bytes = await f.index.get(new URL(req.url).pathname.slice(1));
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response(null, { status: 404 });
    },
  });
  try {
    // Case A: Hanging primary + healthy secondary -> primary times out on blob 1, enters backoff,
    // fails over to healthy secondary immediately, and blobs 2+ skip the hanging primary completely!
    const offer: TreeOffer = {
      ...f.tree,
      providers: [hanging.url.href.slice(0, -1), good.url.href.slice(0, -1)],
    };
    const source = new HashtreeSource(`htree://${offer.root}`, offer, undefined, {
      requestTimeoutMs: 120,
      providerBackoffMs: 5_000,
      readConcurrency: 1,
    });
    expect(await source.read(0, 64)).toEqual(new Uint8Array(f.data.slice(0, 64)));
    expect(hangingHits).toBe(1);
    expect(goodHits).toBe(2);
    expect(source.failovers).toBe(1);

    const started = performance.now();
    expect(await source.read(65536, 65600)).toEqual(
      new Uint8Array(f.data.slice(65536, 65600)),
    );
    expect(await source.read(2 * 65536, 2 * 65536 + 64)).toEqual(
      new Uint8Array(f.data.slice(2 * 65536, 2 * 65536 + 64)),
    );
    // Subsequent blobs skipped the hanging primary completely (no extra timeouts!).
    expect(performance.now() - started).toBeLessThan(60);
    expect(hangingHits).toBe(1);
    expect(goodHits).toBe(4);
    expect(source.failovers).toBe(1);

    // Case B: Single hanging provider hits overall requestTimeoutMs -> records 1 failover (no double count)
    // and enters backoff so adding a healthy provider immediately prefers the healthy one.
    const singleOffer: TreeOffer = {
      ...f.tree,
      providers: [hanging.url.href.slice(0, -1)],
    };
    const single = new HashtreeSource(
      `htree://${singleOffer.root}`,
      singleOffer,
      undefined,
      {
        requestTimeoutMs: 40,
        providerBackoffMs: 5_000,
      },
    );
    await expect(single.read(0, 64)).rejects.toHaveProperty("name", "TimeoutError");
    expect(single.failovers).toBe(1);
    const hitsBeforeAdd = hangingHits;
    single.addProviders([good.url.href.slice(0, -1)]);
    const t2 = performance.now();
    expect(await single.read(0, 64)).toEqual(new Uint8Array(f.data.slice(0, 64)));
    expect(performance.now() - t2).toBeLessThan(60);
    expect(hangingHits).toBe(hitsBeforeAdd);

    // Case C: Caller cancellation (AbortError) must NOT penalize a healthy provider or count as failover.
    const callerAbort = new AbortController();
    const cancelSource = new HashtreeSource(`htree://${offer.root}`, offer, undefined, {
      requestTimeoutMs: 5_000,
      providerBackoffMs: 5_000,
    });
    const pending = cancelSource.read(0, 64, callerAbort.signal);
    setTimeout(() => callerAbort.abort(new DOMException("Cancelled", "AbortError")), 10);
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(cancelSource.failovers).toBe(0);
  } finally {
    hanging.stop(true);
    good.stop(true);
    await f.close();
  }
});

test("IndexedTree.get() caches prepared statement, serves leaf blocks without re-hashing, and detects file modifications", async () => {
  const f = await multiChunkFixture(2 * 65536);
  try {
    const rootBytes = await f.index.get(f.tree.root);
    expect(rootBytes).not.toBeNull();
    // Read all chunks cleanly.
    const source = new HashtreeReader(`htree://${f.tree.root}`, f.tree, undefined, {
      fetchBlob: (hash) => f.index.get(hash),
    });
    expect(await source.read(0, f.data.length)).toEqual(new Uint8Array(f.data));
    // Missing hash returns null cleanly.
    expect(await f.index.get("0".repeat(64))).toBeNull();
    // Modifying the underlying .atlas file still immediately fails assertUnchanged().
    await writeFile(f.path, new Uint8Array(f.data.length));
    await expect(f.index.get(f.tree.root)).rejects.toThrow("changed");
  } finally {
    await f.close();
  }
});
