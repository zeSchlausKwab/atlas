import { UploadRateLimiter } from './uploadRateLimiter.js';
import {
  FipsTcpEndpoint,
  State,
  type ConnectionId,
  type FipsDatagramEndpoint,
} from '@fips/tcp';
import {
  BLOB_DEFAULT_HTL,
  BLOB_MAX_HTL,
  sha256,
  toHex,
  type Hash,
  type Store,
} from '@hashtree/core';
import {
  ActivitySignal,
  EMPTY_BYTES,
  FIPS_TCP_POLL_INTERVAL_MS,
  MUX_IO_CHUNK_BYTES,
  MuxStream,
  abortablePromise,
  createSignalingEndpoint,
  waitTcpEstablished,
  writeTcpAll,
} from '../mux';
import { markVerifiedBlob } from '../../../hashtree/src/verified';

export const TCP_BLOB_SERVICE_PORT = 39_018;
export const TCP_BLOB_VERSION = 2;
export const TCP_BLOB_DEFAULT_HTL = BLOB_DEFAULT_HTL;
export const TCP_BLOB_MAX_HTL = BLOB_MAX_HTL;
export const TCP_BLOB_MAX_BYTES = 16 * 1024 * 1024;

const BLOB_KIND_GET = 1;
const BLOB_KIND_FOUND = 2;
const BLOB_KIND_MISSING = 3;
const BLOB_KIND_ERROR = 4;
const BLOB_KIND_CANCEL = 5;
const GET_PAYLOAD_BYTES = 33; // [u8 htl, 32-byte hash]
const MAX_ERROR_BYTES = 4096;
const MAX_SERVER_CONCURRENT_PER_CONN = 64;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export interface TcpBlobTransportOptions {
  endpoint: FipsDatagramEndpoint;
  localStore: Store;
  /** FSP/TCP service port. Defaults to TCP_BLOB_SERVICE_PORT (39018). */
  servicePort?: number;
  /** Optional inbound-only loader after authenticating and admitting the requesting peer.
   * HTL 0 permits local content only; do not forward upstream. */
  serveBlob?: (hash: Hash, peerId: string, signal: AbortSignal, htl: number) => Promise<Uint8Array | null>;
  /** Whether the server re-hashes served blobs before writing. Defaults to true for localStore,
   * can be disabled for immutable verified archives (clients always verify SHA-256). */
  verifyServedBlobs?: boolean;
  timeoutMs?: number;
  /** Global inbound response bandwidth; null or zero leaves uploads unlimited. */
  getUploadLimitBytesPerSecond?: () => number | null;
  /** Authorize the authenticated FIPS identity before serving a blob request. */
  allowIncomingPeer?: (peerId: string) => boolean | Promise<boolean>;
}

interface PendingClientBlob {
  hash: Hash;
  hashHex: string;
  resolve: (bytes: Uint8Array | null) => void;
  reject: (error: unknown) => void;
}

interface ClientBlobSession {
  mux: MuxStream;
  pending: Map<number, PendingClientBlob>;
}

interface ServerBlobSession {
  mux: MuxStream;
  active: Map<number, AbortController>;
}

/** Persistent multiplexed hash-verified Hashtree blob transport over FIPS/TCP.
 * Reuses one kept-alive TCP stream per peer with framed [u32 reqId, u8 kind, u32 payloadLen, payload]
 * requests, responses, and per-request CANCEL frames, driven by immediate datagram wakeups. */
export class TcpBlobTransport {
  private readonly tcp: FipsTcpEndpoint;
  private readonly timeoutMs: number;
  private readonly verifyServedBlobs: boolean;
  private readonly activity = new ActivitySignal();
  private readonly timer: ReturnType<typeof setInterval>;
  private polling = false;
  private accepting = false;
  private readonly lifetime = new AbortController();
  private readonly clientSessions = new Map<string, Promise<ClientBlobSession>>();
  private readonly liveClientSessions = new Set<ClientBlobSession>();
  private readonly serverSessions = new Set<ServerBlobSession>();
  private readonly uploadRateLimiter: UploadRateLimiter;
  private closing?: Promise<void>;
  private connectionsOpenedCount = 0;
  private cancelledCount = 0;

  private get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  constructor(private readonly options: TcpBlobTransportOptions) {
    this.timeoutMs = options.timeoutMs ?? 5_500;
    this.verifyServedBlobs = options.verifyServedBlobs ?? true;
    this.uploadRateLimiter = new UploadRateLimiter({
      bytesPerSecond: options.getUploadLimitBytesPerSecond?.(),
    });
    const servicePort = options.servicePort ?? TCP_BLOB_SERVICE_PORT;
    const signaling = createSignalingEndpoint(options.endpoint, () => {
      this.activity.notify();
      if (!this.closed) void this.acceptIncoming().catch(() => {});
    });
    this.tcp = new FipsTcpEndpoint(signaling, servicePort, {
      sendBuffer: 1024 * 1024,
      receiveBuffer: 0xffff,
    });
    // Slow retransmit/keepalive timer for FipsTcpEndpoint.poll().
    // Normal I/O wakes immediately on incoming datagrams without waiting for this interval.
    this.timer = setInterval(() => {
      void this.pollTick().catch(() => {});
    }, FIPS_TCP_POLL_INTERVAL_MS);
    if (typeof this.timer === 'object' && 'unref' in this.timer)
      this.timer.unref();
  }

  stats() {
    return {
      tcpConnectionsOpened: this.connectionsOpenedCount,
      activeClientStreams: this.liveClientSessions.size,
      activeServerStreams: this.serverSessions.size,
      cancelledRequests: this.cancelledCount,
    };
  }

  async get(
    hash: Hash,
    peerIds: readonly string[],
    htl = TCP_BLOB_DEFAULT_HTL,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> {
    const combined = signal
      ? AbortSignal.any([this.lifetime.signal, signal])
      : this.lifetime.signal;
    combined.throwIfAborted();
    checkHtl(htl);
    const hashHex = toHex(hash);
    const local = await abortablePromise(this.verifiedGet(hash, hashHex), combined);
    if (local) return local;
    const peers = [...new Set(peerIds.map((peer) => peer.trim()).filter(Boolean))];
    if (peers.length === 0) throw new Error('no TCP/FIPS blob providers are available');

    let failures: unknown[] = [];
    for (let sessionAttempt = 0; sessionAttempt < 2; sessionAttempt += 1) {
      combined.throwIfAborted();
      const raceAbort = new AbortController();
      const attemptSignal = AbortSignal.any([combined, raceAbort.signal]);
      const attemptTimeoutMs = Math.max(250, Math.floor(this.timeoutMs / 2));
      const pending = new Map<number, Promise<readonly [number, ProviderResult]>>();
      for (const [index, peer] of peers.entries()) {
        pending.set(
          index,
          (async () => {
            try {
              const data = await this.fetchFromPeer(
                peer,
                hash,
                hashHex,
                attemptTimeoutMs,
                htl,
                attemptSignal,
              );
              const result: ProviderResult =
                data === null
                  ? { kind: 'missing' as const }
                  : { kind: 'found' as const, data };
              return [index, result] as const;
            } catch (error) {
              return [index, { kind: 'failed' as const, error }] as const;
            }
          })(),
        );
      }
      const results: ProviderResult[] = [];
      try {
        while (pending.size > 0) {
          combined.throwIfAborted();
          const [index, result] = await abortablePromise(
            Promise.race(pending.values()),
            combined,
          );
          pending.delete(index);
          if (result.kind === 'found') {
            raceAbort.abort(new DOMException('Blob already received from peer', 'AbortError'));
            return result.data;
          }
          results.push(result);
        }
      } catch (error) {
        raceAbort.abort(error);
        throw error;
      } finally {
        if (!raceAbort.signal.aborted) raceAbort.abort();
      }
      combined.throwIfAborted();
      failures = results.flatMap((result) =>
        result.kind === 'failed' ? [result.error] : [],
      );
      if (failures.length === 0) return null;
    }
    throw new AggregateError(failures, 'TCP/FIPS blob availability is uncertain');
  }

  /** A valid authenticated response proves the peer implements the blob service. */
  async probe(peerId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const combined = signal
        ? AbortSignal.any([this.lifetime.signal, signal])
        : this.lifetime.signal;
      const zero = new Uint8Array(32) as Hash;
      await this.fetchFromPeer(
        peerId,
        zero,
        toHex(zero),
        Math.min(this.timeoutMs, 1_000),
        0,
        combined,
      );
      return true;
    } catch {
      return false;
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const reason = new Error('TCP/FIPS transport is closed');
    this.lifetime.abort(reason);
    clearInterval(this.timer);
    this.activity.notify();
    const streams: MuxStream[] = [];
    for (const s of this.liveClientSessions) streams.push(s.mux);
    for (const s of this.serverSessions) {
      for (const ctrl of s.active.values()) ctrl.abort(reason);
      s.active.clear();
      streams.push(s.mux);
    }
    this.liveClientSessions.clear();
    this.serverSessions.clear();
    this.clientSessions.clear();
    this.closing = Promise.all(
      streams.map((mux) => {
        mux.close(true);
        return this.tcp.abort(mux.id).catch(() => undefined);
      }),
    ).then(() => this.tcp.dispose());
    return this.closing;
  }

  private getClientSession(
    peerId: string,
    connectTimeoutMs: number,
  ): Promise<ClientBlobSession> {
    const existing = this.clientSessions.get(peerId);
    if (existing) return existing;
    const promise = (async () => {
      this.lifetime.signal.throwIfAborted();
      const id = await abortablePromise(
        this.tcp.connect(peerId),
        this.lifetime.signal,
      );
      if (this.closed) {
        void this.tcp.abort(id).catch(() => undefined);
        throw this.lifetime.signal.reason;
      }
      this.connectionsOpenedCount++;
      const deadline = Date.now() + connectTimeoutMs;
      try {
        await waitTcpEstablished(
          this.tcp,
          id,
          this.activity,
          deadline,
          this.lifetime.signal,
        );
      } catch (error) {
        void this.tcp.abort(id).catch(() => undefined);
        throw error;
      }
      const pending = new Map<number, PendingClientBlob>();
      let session!: ClientBlobSession;
      const mux = new MuxStream({
        tcp: this.tcp,
        id,
        peerId,
        activity: this.activity,
        lifetime: this.lifetime.signal,
        maxFramePayload: TCP_BLOB_MAX_BYTES,
        shouldDiscard: (reqId) => !pending.has(reqId),
        onFrame: (reqId, kind, payload) => {
          const entry = pending.get(reqId);
          if (!entry) return;
          pending.delete(reqId);
          if (kind === BLOB_KIND_MISSING) {
            entry.resolve(null);
            return;
          }
          if (kind === BLOB_KIND_ERROR) {
            const msg = textDecoder.decode(payload.subarray(0, MAX_ERROR_BYTES));
            entry.reject(new Error(msg || 'TCP/FIPS blob provider error'));
            return;
          }
          if (kind !== BLOB_KIND_FOUND) {
            entry.reject(new Error('invalid TCP/FIPS blob response'));
            return;
          }
          if (payload.byteLength > TCP_BLOB_MAX_BYTES) {
            entry.reject(new Error('TCP/FIPS blob exceeds size limit'));
            return;
          }
          void (async () => {
            try {
              const digest = await sha256(payload);
              if (!bytesEqual(digest, entry.hash)) {
                entry.reject(new Error('TCP/FIPS blob hash mismatch'));
                return;
              }
              markVerifiedBlob(payload, entry.hashHex);
              void this.options.localStore
                .put(entry.hash, payload.slice())
                .catch(() => false);
              entry.resolve(payload);
            } catch (error) {
              entry.reject(error);
            }
          })();
        },
        onClose: (error) => {
          this.liveClientSessions.delete(session);
          if (this.clientSessions.get(peerId) === promise)
            this.clientSessions.delete(peerId);
          for (const entry of pending.values()) entry.reject(error);
          pending.clear();
        },
      });
      session = { mux, pending };
      this.liveClientSessions.add(session);
      mux.startReader();
      return session;
    })();
    this.clientSessions.set(peerId, promise);
    promise.catch(() => {
      if (this.clientSessions.get(peerId) === promise)
        this.clientSessions.delete(peerId);
    });
    return promise;
  }

  private async fetchFromPeer(
    peerId: string,
    hash: Hash,
    hashHex: string,
    attemptTimeoutMs: number,
    htl: number,
    signal: AbortSignal,
  ): Promise<Uint8Array | null> {
    signal.throwIfAborted();
    const session = await abortablePromise(
      this.getClientSession(peerId, attemptTimeoutMs),
      signal,
    );
    signal.throwIfAborted();
    if (session.mux.closed)
      throw new Error('TCP/FIPS stream closed before request');

    const reqId = session.mux.nextReqId();
    const payload = new Uint8Array(GET_PAYLOAD_BYTES);
    payload[0] = htl;
    payload.set(hash, 1);

    return new Promise<Uint8Array | null>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const finishResolve = (value: Uint8Array | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const cancelRemote = () => {
        if (session.pending.delete(reqId)) {
          this.cancelledCount++;
          if (!session.mux.closed) {
            void session.mux
              .sendFrame(reqId, BLOB_KIND_CANCEL, EMPTY_BYTES, { priority: true })
              .catch(() => undefined);
          }
        }
      };
      const onAbort = () => {
        cancelRemote();
        finishReject(signal.reason);
      };
      const timer = setTimeout(() => {
        cancelRemote();
        finishReject(new Error('TCP/FIPS read timed out'));
      }, attemptTimeoutMs);
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();

      signal.addEventListener('abort', onAbort, { once: true });
      session.pending.set(reqId, {
        hash,
        hashHex,
        resolve: finishResolve,
        reject: finishReject,
      });

      void session.mux
        .sendFrame(reqId, BLOB_KIND_GET, payload, { signal })
        .catch((error) => {
          session.pending.delete(reqId);
          finishReject(error);
        });
    });
  }

  private async pollTick(): Promise<void> {
    if (this.closed || this.polling) return;
    this.polling = true;
    try {
      await this.tcp.poll();
      this.activity.notify();
      await this.acceptIncoming();
    } finally {
      this.polling = false;
    }
  }

  private async acceptIncoming(): Promise<void> {
    if (this.closed || this.accepting) return;
    this.accepting = true;
    try {
      while (!this.closed) {
        const connection = await this.tcp.accept();
        if (connection === undefined || this.closed) break;
        void this.attachServerConnection(connection).catch(() => {
          if (!this.closed)
            return this.tcp.abort(connection).catch(() => undefined);
        });
      }
    } finally {
      this.accepting = false;
    }
  }

  private async attachServerConnection(connection: ConnectionId): Promise<void> {
    const peerId = await this.tcp.peer(connection);
    if (
      !peerId ||
      (this.options.allowIncomingPeer &&
        !(await this.options.allowIncomingPeer(peerId)))
    ) {
      await this.tcp.abort(connection).catch(() => undefined);
      return;
    }
    const active = new Map<number, AbortController>();
    let session!: ServerBlobSession;
    const mux = new MuxStream({
      tcp: this.tcp,
      id: connection,
      peerId,
      activity: this.activity,
      lifetime: this.lifetime.signal,
      maxFramePayload: GET_PAYLOAD_BYTES,
      writeBytes: (data, signal) => this.writeServerBytes(connection, data, signal),
      onFrame: (reqId, kind, payload) => {
        if (kind === BLOB_KIND_CANCEL) {
          const ctrl = active.get(reqId);
          if (ctrl) {
            ctrl.abort(new Error('TCP/FIPS blob request cancelled by peer'));
            active.delete(reqId);
          }
          return;
        }
        if (kind !== BLOB_KIND_GET || payload.byteLength !== GET_PAYLOAD_BYTES) {
          mux.close(true);
          return;
        }
        const htl = payload[0]!;
        if (!Number.isInteger(htl) || htl < 0 || htl > TCP_BLOB_MAX_HTL) {
          mux.close(true);
          return;
        }
        if (
          active.has(reqId) ||
          active.size >= MAX_SERVER_CONCURRENT_PER_CONN
        ) {
          void mux
            .sendFrame(
              reqId,
              BLOB_KIND_ERROR,
              textEncoder.encode('TCP/FIPS server request limit exceeded'),
            )
            .catch(() => undefined);
          return;
        }
        const hash = payload.slice(1) as Hash;
        const reqAbort = new AbortController();
        const timeout = setTimeout(
          () => reqAbort.abort(new Error('TCP/FIPS serving timed out')),
          this.timeoutMs,
        );
        if (typeof timeout === 'object' && 'unref' in timeout) timeout.unref();
        active.set(reqId, reqAbort);
        const reqSignal = AbortSignal.any([
          this.lifetime.signal,
          mux.signal,
          reqAbort.signal,
        ]);
        void (async () => {
          try {
            const data = await abortablePromise(
              this.options.serveBlob
                ? this.options.serveBlob(hash, peerId, reqSignal, htl)
                : this.options.localStore.get(hash),
              reqSignal,
            );
            reqSignal.throwIfAborted();
            if (
              data &&
              this.verifyServedBlobs &&
              !bytesEqual(await sha256(data), hash)
            )
              throw new Error('local blob hash mismatch');
            reqSignal.throwIfAborted();
            if (data) {
              if (data.byteLength > TCP_BLOB_MAX_BYTES)
                throw new Error('TCP/FIPS blob exceeds size limit');
              await mux.sendFrame(reqId, BLOB_KIND_FOUND, data, {
                signal: reqSignal,
              });
            } else {
              await mux.sendFrame(reqId, BLOB_KIND_MISSING, EMPTY_BYTES, {
                signal: reqSignal,
              });
            }
          } catch (error) {
            if (!reqSignal.aborted && !mux.closed) {
              const message =
                error instanceof Error ? error.message : String(error);
              await mux
                .sendFrame(
                  reqId,
                  BLOB_KIND_ERROR,
                  textEncoder.encode(message).subarray(0, MAX_ERROR_BYTES),
                )
                .catch(() => undefined);
            }
          } finally {
            clearTimeout(timeout);
            if (active.get(reqId) === reqAbort) active.delete(reqId);
          }
        })();
      },
      onClose: (error) => {
        this.serverSessions.delete(session);
        for (const ctrl of active.values()) ctrl.abort(error);
        active.clear();
      },
    });
    session = { mux, active };
    this.serverSessions.add(session);
    mux.startReader();
  }

  private async writeServerBytes(
    connection: ConnectionId,
    data: Uint8Array,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.options.getUploadLimitBytesPerSecond) {
      await writeTcpAll(this.tcp, connection, data, this.activity, signal);
      return;
    }
    let offset = 0;
    while (offset < data.byteLength) {
      signal.throwIfAborted();
      this.uploadRateLimiter.setBytesPerSecond(
        this.options.getUploadLimitBytesPerSecond(),
      );
      const capacity = this.uploadRateLimiter.getBytesPerSecond();
      const end = Math.min(
        offset + Math.min(MUX_IO_CHUNK_BYTES, capacity || MUX_IO_CHUNK_BYTES),
        data.byteLength,
      );
      const size = end - offset;
      const reservation = this.uploadRateLimiter.reserve(size);
      if (!reservation.allowed) {
        await sleepMs(reservation.delayMs, signal);
        continue;
      }
      const epoch = this.activity.current();
      let accepted = 0;
      try {
        accepted = await abortablePromise(
          this.tcp.write(connection, data.subarray(offset, end)),
          signal,
        );
      } finally {
        this.uploadRateLimiter.refund(size - accepted);
      }
      if (accepted > 0) {
        offset += accepted;
        this.activity.notify();
        continue;
      }
      const state = await abortablePromise(this.tcp.state(connection), signal);
      if (state !== State.Established && state !== State.CloseWait)
        throw new Error('TCP/FIPS connection closed during write');
      await this.activity.wait(epoch, signal, 250);
    }
  }

  private async verifiedGet(hash: Hash, hashHex: string): Promise<Uint8Array | null> {
    const data = await this.options.localStore.get(hash);
    if (!data) return null;
    if (!bytesEqual(await sha256(data), hash)) throw new Error('local blob hash mismatch');
    markVerifiedBlob(data, hashHex);
    return data;
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  return left.every((byte, index) => byte === right[index]);
}

type ProviderResult =
  | { kind: 'found'; data: Uint8Array }
  | { kind: 'missing' }
  | { kind: 'failed'; error: unknown };

function checkHtl(htl: number): void {
  if (!Number.isInteger(htl) || htl < 0 || htl > TCP_BLOB_MAX_HTL) {
    throw new Error('TCP/FIPS blob HTL is invalid');
  }
}

function sleepMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(1, ms));
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
