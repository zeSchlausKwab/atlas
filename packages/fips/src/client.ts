import {
  FipsNode,
  generateIdentity,
  type Transport,
  type PeerEvent,
  type TransportAddress,
} from "@fips/core";
import { WebSocketTransport } from "@fips/transport-websocket";
import { fromHex, toHex } from "@hashtree/core";
import type { FipsProvider } from "../../hashtree/src/source";
import {
  TCP_BLOB_SERVICE_PORT,
  TcpBlobTransport,
} from "./vendor/tcpBlobTransport";
import {
  abortable,
  FipsRpcEndpoint,
  type FipsRpcRequest,
  type FipsRpcResponse,
} from "./rpc";
export { FIPS_RPC_TIMEOUT_MS } from "./rpc";

/** Includes waiting for transfer slots; per-attempt budgets remain 30 seconds. */
export const FIPS_REQUEST_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_MAX_CONCURRENT_TRANSFERS = 8;
const DEFAULT_MAX_CONCURRENT_RPC = 8;

const discardStore = {
  get: async () => null,
  put: async () => false,
  has: async () => false,
  delete: async () => false,
};

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid FIPS service port");
  return port;
}

class Queue {
  active = 0;
  private waiting: Array<{
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    abort: () => void;
  }> = [];
  private closed = false;
  constructor(private limit = DEFAULT_MAX_CONCURRENT_TRANSFERS) {}
  acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.closed) return Promise.reject(new Error("FIPS client closed"));
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.release());
    }
    if (this.waiting.length >= 128)
      return Promise.reject(
        new Error("FIPS transfer queue is full; retry missing data"),
      );
    return new Promise((resolve, reject) => {
      const job = {
        resolve,
        reject,
        signal,
        abort: () => {
          this.waiting = this.waiting.filter((j) => j !== job);
          reject(signal?.reason);
        },
      };
      this.waiting.push(job);
      signal?.addEventListener("abort", job.abort, { once: true });
    });
  }
  private release() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiting.shift();
      if (next) {
        next.signal?.removeEventListener("abort", next.abort);
        next.resolve(this.release());
      } else this.active--;
    };
  }
  close() {
    this.closed = true;
    for (const job of this.waiting.splice(0)) {
      job.signal?.removeEventListener("abort", job.abort);
      job.reject(new Error("FIPS client closed"));
    }
  }
  get queued() {
    return this.waiting.length;
  }
}

type Connection = {
  node: FipsNode;
  blobsByPort: Map<number, TcpBlobTransport>;
  rpcsByPort: Map<number, FipsRpcEndpoint>;
  websocket?: WebSocketTransport;
  peerId: string;
  peers: Set<string>;
};

export class FipsClient {
  private connections = new Map<string, Promise<Connection>>();
  private resolvedConnections = new Set<Connection>();
  private queue: Queue;
  private rpcQueue: Queue;
  private inflight = new Map<
    string,
    {
      promise: Promise<Uint8Array | null>;
      abort: AbortController;
      waiters: number;
      settled: boolean;
    }
  >();
  private lifetime = new AbortController();
  private counters = {
    retries: 0,
    requests: 0,
    bytesReceived: 0,
    failovers: 0,
    rpcRequests: 0,
  };

  constructor(
    private options: {
      transports?: (seedUrls: string[]) => Transport[];
      timeoutMs?: number;
      bootstrap?: TransportAddress[];
      maxConcurrentTransfers?: number;
      maxConcurrentRpc?: number;
    } = {},
  ) {
    this.queue = new Queue(
      options.maxConcurrentTransfers ?? DEFAULT_MAX_CONCURRENT_TRANSFERS,
    );
    this.rpcQueue = new Queue(
      options.maxConcurrentRpc ?? DEFAULT_MAX_CONCURRENT_RPC,
    );
  }

  private seedKey(seedUrls: readonly string[]) {
    return JSON.stringify([...new Set(seedUrls)].sort());
  }

  private async connection(seedUrls: readonly string[]) {
    this.lifetime.signal.throwIfAborted();
    const seeds = [...new Set(seedUrls)].sort();
    const key = JSON.stringify(seeds);
    let promise = this.connections.get(key);
    if (!promise) {
      if (this.connections.size >= 8)
        throw new Error("Too many independent FIPS seed groups");
      promise = (async () => {
        const identity = await generateIdentity();
        const custom = this.options.transports?.(seeds);
        const websocket = custom
          ? undefined
          : new WebSocketTransport({ seedUrls: seeds });
        const node = new FipsNode({
          identity,
          transports: custom ?? [websocket!],
          forwarding: false,
          routingMode: "reply_learned",
        });
        const peers = new Set<string>();
        node.on("peer", (raw) => {
          const event = raw as PeerEvent;
          if (event.state === "connected") peers.add(event.remotePubkey);
          else if (event.state === "disconnected")
            peers.delete(event.remotePubkey);
        });
        try {
          await node.start();
          for (const address of this.options.bootstrap ?? [])
            await node.connect(address);
          this.lifetime.signal.throwIfAborted();
        } catch (error) {
          await node.stop().catch(() => {});
          throw error;
        }
        const conn: Connection = {
          node,
          blobsByPort: new Map(),
          rpcsByPort: new Map(),
          websocket,
          peerId: toHex(identity.publicKey),
          peers,
        };
        this.resolvedConnections.add(conn);
        return conn;
      })();
      this.connections.set(key, promise);
      promise.catch(() => this.connections.delete(key));
    }
    return promise;
  }

  private blobTransport(conn: Connection, port: number): TcpBlobTransport {
    const validPort = validatePort(port);
    let transport = conn.blobsByPort.get(validPort);
    if (!transport) {
      transport = new TcpBlobTransport({
        endpoint: conn.node,
        servicePort: validPort,
        timeoutMs: this.options.timeoutMs ?? 30000,
        localStore: discardStore,
        allowIncomingPeer: () => false,
      });
      conn.blobsByPort.set(validPort, transport);
    }
    return transport;
  }

  private rpcEndpoint(conn: Connection, port: number): FipsRpcEndpoint {
    const validPort = validatePort(port);
    let rpc = conn.rpcsByPort.get(validPort);
    if (!rpc) {
      rpc = new FipsRpcEndpoint(conn.node, undefined, validPort);
      conn.rpcsByPort.set(validPort, rpc);
    }
    return rpc;
  }

  async fetchBlob(
    hash: string,
    providers: readonly FipsProvider[],
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> {
    if (!/^[a-f0-9]{64}$/.test(hash) || !providers.length)
      throw new Error("Missing FIPS blob identity or providers");
    const combined = AbortSignal.any([
      this.lifetime.signal,
      ...(signal ? [signal] : []),
    ]);
    combined.throwIfAborted();
    const key = hash + JSON.stringify(providers);
    let task = this.inflight.get(key);
    if (!task) {
      const abort = new AbortController();
      const taskSignal = AbortSignal.any([this.lifetime.signal, abort.signal]);
      // Keep shared work only while at least one caller still wants it. Abandoned
      // reads immediately cancel on the multiplexed stream and release their slot.
      const promise = (async () => {
        const release = await this.queue.acquire(taskSignal);
        try {
          return await this.raceProviders(hash, providers, taskSignal);
        } finally {
          release();
        }
      })();
      task = { promise, abort, waiters: 0, settled: false };
      this.inflight.set(key, task);
      const current = task;
      void promise
        .finally(() => {
          current.settled = true;
          if (this.inflight.get(key) === current) this.inflight.delete(key);
        })
        .catch(() => {});
    }
    task.waiters++;
    try {
      return await abortable(task.promise, combined);
    } finally {
      task.waiters--;
      if (!task.waiters && !task.settled) {
        task.abort.abort(
          signal?.aborted
            ? signal.reason
            : new DOMException("Map read is no longer requested", "AbortError"),
        );
        if (this.inflight.get(key) === task) this.inflight.delete(key);
      }
    }
  }

  /** Group providers by (seedGroup, servicePort) and race all peers concurrently. */
  private async raceProviders(
    hash: string,
    providers: readonly FipsProvider[],
    signal: AbortSignal,
  ): Promise<Uint8Array | null> {
    signal.throwIfAborted();
    const groups = new Map<
      string,
      { seedUrls: string[]; servicePort: number; peerIds: string[] }
    >();
    for (const provider of providers) {
      const servicePort = validatePort(
        provider.servicePort ?? TCP_BLOB_SERVICE_PORT,
      );
      const groupKey = `${this.seedKey(provider.seedUrls)}:${servicePort}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          seedUrls: [...new Set(provider.seedUrls)].sort(),
          servicePort,
          peerIds: [],
        };
        groups.set(groupKey, group);
      }
      if (!group.peerIds.includes(provider.peerId))
        group.peerIds.push(provider.peerId);
    }

    const groupList = [...groups.values()];
    if (groupList.length === 1) {
      const g = groupList[0]!;
      const conn = await abortable(this.connection(g.seedUrls), signal);
      signal.throwIfAborted();
      const blobs = this.blobTransport(conn, g.servicePort);
      this.counters.requests++;
      try {
        const bytes = await this.readFromGroup(blobs, hash, g.peerIds, signal);
        if (bytes === null) return null;
        if (bytes.length > 2 * 1024 ** 2)
          throw new Error("Oversized Atlas blob");
        this.counters.bytesReceived += bytes.length;
        return bytes;
      } catch (error) {
        signal.throwIfAborted();
        this.counters.failovers++;
        throw error;
      }
    }

    // Multiple independent seed groups or service ports: race all groups concurrently.
    const raceAbort = new AbortController();
    const raceSignal = AbortSignal.any([signal, raceAbort.signal]);
    type GroupOutcome =
      | { kind: "found"; bytes: Uint8Array }
      | { kind: "missing" }
      | { kind: "failed"; error: unknown };
    const pending = new Map<number, Promise<readonly [number, GroupOutcome]>>();
    for (const [index, g] of groupList.entries()) {
      pending.set(
        index,
        (async () => {
          try {
            const conn = await abortable(
              this.connection(g.seedUrls),
              raceSignal,
            );
            raceSignal.throwIfAborted();
            const blobs = this.blobTransport(conn, g.servicePort);
            this.counters.requests++;
            const bytes = await this.readFromGroup(
              blobs,
              hash,
              g.peerIds,
              raceSignal,
            );
            if (bytes === null) return [index, { kind: "missing" }] as const;
            if (bytes.length > 2 * 1024 ** 2)
              throw new Error("Oversized Atlas blob");
            return [index, { kind: "found", bytes }] as const;
          } catch (error) {
            return [index, { kind: "failed", error }] as const;
          }
        })(),
      );
    }

    const errors: unknown[] = [];
    let missing = 0;
    try {
      while (pending.size > 0) {
        signal.throwIfAborted();
        const [index, outcome] = await abortable(
          Promise.race(pending.values()),
          signal,
        );
        pending.delete(index);
        if (outcome.kind === "found") {
          raceAbort.abort(
            new DOMException("Blob won by faster provider group", "AbortError"),
          );
          this.counters.bytesReceived += outcome.bytes.length;
          return outcome.bytes;
        }
        if (outcome.kind === "missing") {
          missing++;
        } else if (!signal.aborted) {
          errors.push(outcome.error);
          this.counters.failovers++;
        }
      }
    } catch (error) {
      raceAbort.abort(error);
      throw error;
    } finally {
      if (!raceAbort.signal.aborted) raceAbort.abort();
    }
    signal.throwIfAborted();
    if (missing === groupList.length) return null;
    throw new AggregateError(errors, "All FIPS providers failed for this blob");
  }

  private async readFromGroup(
    blobs: TcpBlobTransport,
    hash: string,
    peerIds: readonly string[],
    signal: AbortSignal,
  ) {
    const hashBytes = fromHex(hash);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const bytes = await blobs.get(hashBytes, peerIds, 0, signal);
        signal.throwIfAborted();
        return bytes;
      } catch (error) {
        if (attempt >= 1 || !isRetryableFipsError(error) || signal.aborted)
          throw error;
        this.counters.retries++;
        await abortable(
          new Promise<void>((resolve) => setTimeout(resolve, 750)),
          signal,
        );
      }
    }
  }

  async request(
    provider: FipsProvider,
    request: FipsRpcRequest,
    signal?: AbortSignal,
  ): Promise<FipsRpcResponse> {
    if (provider.rpcPort === undefined)
      throw new Error(
        "This FIPS provider does not advertise server operations",
      );
    const rpcPort = validatePort(provider.rpcPort);
    const combined = AbortSignal.any([
      this.lifetime.signal,
      ...(signal ? [signal] : []),
    ]);
    const release = await this.rpcQueue.acquire(combined);
    try {
      const conn = await abortable(
        this.connection(provider.seedUrls),
        combined,
      );
      const rpc = this.rpcEndpoint(conn, rpcPort);
      this.counters.rpcRequests++;
      return await rpc.request(provider.peerId, request, combined);
    } finally {
      release();
    }
  }

  status() {
    let tcpConnectionsOpened = 0;
    let activeBlobStreams = 0;
    let activeRpcStreams = 0;
    for (const c of this.resolvedConnections) {
      for (const b of c.blobsByPort.values()) {
        const s = b.stats();
        tcpConnectionsOpened += s.tcpConnectionsOpened;
        activeBlobStreams += s.activeClientStreams;
      }
      for (const r of c.rpcsByPort.values()) {
        const s = r.stats();
        tcpConnectionsOpened += s.tcpConnectionsOpened;
        activeRpcStreams += s.activeClientStreams;
      }
    }
    return {
      ...this.counters,
      activeTransfers: this.queue.active,
      queuedTransfers: this.queue.queued,
      connections: this.connections.size,
      tcpConnectionsOpened,
      activeBlobStreams,
      activeRpcStreams,
    };
  }

  async stop() {
    this.lifetime.abort(new Error("FIPS client closed"));
    this.queue.close();
    this.rpcQueue.close();
    await Promise.all(
      [...this.connections.values()].map(async (task) => {
        const c = await task.catch(() => undefined);
        if (c) {
          await Promise.all([
            ...[...c.blobsByPort.values()].map((b) => b.close()),
            ...[...c.rpcsByPort.values()].map((r) => r.close()),
          ]);
          await c.node.stop();
        }
      }),
    );
    this.connections.clear();
    this.resolvedConnections.clear();
  }
}

let singleton: FipsClient | undefined;
export function getFipsClient() {
  return (singleton ??= new FipsClient());
}
export async function closeFipsClient() {
  const current = singleton;
  singleton = undefined;
  await current?.stop();
}

/** Only transient TCP failures are retried, never authenticated missing/corrupt data. */
export function isRetryableFipsError(error: unknown): boolean {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(isRetryableFipsError);
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" ||
      /TCP\/FIPS (?:connect|read|write) timed out/.test(error.message))
  );
}
