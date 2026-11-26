import {
  FipsTcpEndpoint,
  type ConnectionId,
  type FipsDatagramEndpoint,
} from "@fips/tcp";
import {
  ActivitySignal,
  EMPTY_BYTES,
  FIPS_TCP_POLL_INTERVAL_MS,
  MuxStream,
  abortablePromise,
  createSignalingEndpoint,
  waitTcpEstablished,
} from "./mux";

/** Atlas application protocol over authenticated FIPS/TCP, independent of NAP domains. */
export const FIPS_RPC_PORT = 39019;
export const FIPS_RPC_TIMEOUT_MS = 10 * 60_000;
const MAX_REQUEST = 2 * 1024 * 1024;
const MAX_JSON = 64 * 1024 ** 2;
const MAX_BINARY = 256 * 1024 ** 2;
const MAX_FRAME_RESPONSE = 4 + MAX_REQUEST + MAX_BINARY;
const MAX_SERVER_ACTIVE_RPCS = 16;
const CONNECT_TIMEOUT_MS = 30_000;

const RPC_KIND_REQUEST = 1;
const RPC_KIND_RESPONSE_JSON = 2;
const RPC_KIND_RESPONSE_BYTES = 3;
const RPC_KIND_CANCEL = 5;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface FipsRpcRequest {
  root: string;
  path: string;
  method: "GET" | "POST";
  body?: unknown;
}
export interface FipsRpcResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  bytes?: Uint8Array;
}
export type FipsRpcHandler = (
  request: FipsRpcRequest,
  peerId: string,
  signal: AbortSignal,
) => Promise<FipsRpcResponse>;

export function validateRpcRequest(value: unknown): FipsRpcRequest {
  const v = value as FipsRpcRequest;
  if (
    !v ||
    !/^[a-f0-9]{64}$/.test(v.root) ||
    !["GET", "POST"].includes(v.method) ||
    typeof v.path !== "string" ||
    !/^\/?(?:members\/m[0-9]{1,3}\/)?[a-z][a-z0-9_.-]{0,100}$/.test(v.path)
  )
    throw new Error("Invalid Atlas FIPS operation request");
  return {
    root: v.root,
    path: v.path.replace(/^\//, ""),
    method: v.method,
    ...(v.body === undefined ? {} : { body: v.body }),
  };
}

function headers(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid FIPS response headers");
  const result: Record<string, string> = {};
  for (const [name, v] of Object.entries(value)) {
    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(name) ||
      typeof v !== "string" ||
      v.length > 4096 ||
      /[\r\n]/.test(v)
    )
      throw new Error("Invalid FIPS response header");
    result[name] = v;
  }
  return result;
}

export function abortable<T>(
  task: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return abortablePromise(task, signal);
}

function encodeRpcResponsePayload(
  meta: { status: number; headers: Record<string, string> },
  body: Uint8Array,
): Uint8Array {
  const metaBytes = encoder.encode(JSON.stringify(meta));
  if (metaBytes.length > MAX_REQUEST)
    throw new Error("Atlas FIPS frame exceeds its size limit");
  const out = new Uint8Array(4 + metaBytes.length + body.length);
  new DataView(out.buffer).setUint32(0, metaBytes.length);
  out.set(metaBytes, 4);
  out.set(body, 4 + metaBytes.length);
  return out;
}

function decodeRpcResponsePayload(
  kind: number,
  payload: Uint8Array,
): FipsRpcResponse {
  if (payload.byteLength < 4) throw new Error("Invalid Atlas FIPS response");
  const metaLen = new DataView(
    payload.buffer,
    payload.byteOffset,
    4,
  ).getUint32(0);
  if (
    !metaLen ||
    metaLen > MAX_REQUEST ||
    4 + metaLen > payload.byteLength
  )
    throw new Error("Invalid Atlas FIPS response");
  const meta = JSON.parse(
    decoder.decode(payload.subarray(4, 4 + metaLen)),
  ) as { status?: unknown; headers?: unknown };
  if (
    !meta ||
    typeof meta !== "object" ||
    !Number.isInteger(meta.status) ||
    (meta.status as number) < 200 ||
    (meta.status as number) > 599
  )
    throw new Error("Invalid Atlas FIPS response");
  const bodySlice = payload.subarray(4 + metaLen);
  const responseHeaders = headers(meta.headers);
  if (kind === RPC_KIND_RESPONSE_BYTES) {
    if (bodySlice.byteLength > MAX_BINARY)
      throw new Error("Atlas FIPS frame exceeds its size limit");
    return {
      status: meta.status as number,
      headers: responseHeaders,
      bytes: bodySlice.slice(),
    };
  }
  if (kind === RPC_KIND_RESPONSE_JSON) {
    if (bodySlice.byteLength > MAX_JSON)
      throw new Error("Atlas FIPS frame exceeds its size limit");
    return {
      status: meta.status as number,
      headers: responseHeaders,
      body: JSON.parse(decoder.decode(bodySlice)),
    };
  }
  throw new Error("Invalid Atlas FIPS response");
}

interface PendingRpc {
  resolve: (response: FipsRpcResponse) => void;
  reject: (error: unknown) => void;
}

interface ClientRpcSession {
  mux: MuxStream;
  pending: Map<number, PendingRpc>;
}

interface ServerRpcSession {
  mux: MuxStream;
  active: Map<number, AbortController>;
}

/** Persistent multiplexed RPC endpoint over authenticated FIPS/TCP. No HTTP is involved. */
export class FipsRpcEndpoint {
  private readonly tcp: FipsTcpEndpoint;
  private readonly activity = new ActivitySignal();
  private readonly lifetime = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly clientSessions = new Map<string, Promise<ClientRpcSession>>();
  private readonly liveClientSessions = new Set<ClientRpcSession>();
  private readonly serverSessions = new Set<ServerRpcSession>();
  private polling = false;
  private accepting = false;
  private activeServerRpcs = 0;
  private connectionsOpenedCount = 0;
  private closed?: Promise<void>;

  constructor(
    endpoint: FipsDatagramEndpoint,
    private readonly handler?: FipsRpcHandler,
    port = FIPS_RPC_PORT,
    private readonly timeoutMs = FIPS_RPC_TIMEOUT_MS,
  ) {
    const signaling = createSignalingEndpoint(endpoint, () => {
      this.activity.notify();
      if (!this.lifetime.signal.aborted) void this.acceptIncoming().catch(() => {});
    });
    this.tcp = new FipsTcpEndpoint(signaling, port, {
      sendBuffer: 1024 * 1024,
      receiveBuffer: 0xffff,
      maxConnections: 24,
      maxConnectionsPerPeer: 6,
    });
    this.timer = setInterval(() => {
      void this.pollTick().catch(() => {});
    }, FIPS_TCP_POLL_INTERVAL_MS);
    if (typeof this.timer === "object" && "unref" in this.timer)
      this.timer.unref();
  }

  stats() {
    return {
      tcpConnectionsOpened: this.connectionsOpenedCount,
      activeClientStreams: this.liveClientSessions.size,
      activeServerStreams: this.serverSessions.size,
      activeServerRpcs: this.activeServerRpcs,
    };
  }

  private async pollTick() {
    if (this.polling || this.lifetime.signal.aborted) return;
    this.polling = true;
    try {
      await this.tcp.poll();
      this.activity.notify();
      await this.acceptIncoming();
    } catch {
      /* Closed connections are retried by their caller, never an unhandled pump rejection. */
    } finally {
      this.polling = false;
    }
  }

  private async acceptIncoming() {
    if (this.accepting || this.lifetime.signal.aborted) return;
    this.accepting = true;
    try {
      for (;;) {
        const id = await this.tcp.accept();
        if (id === undefined || this.lifetime.signal.aborted) break;
        if (!this.handler) {
          await this.tcp.abort(id).catch(() => {});
          continue;
        }
        void this.attachServerConnection(id).catch(() =>
          this.tcp.abort(id).catch(() => {}),
        );
      }
    } finally {
      this.accepting = false;
    }
  }

  private getClientSession(peerId: string): Promise<ClientRpcSession> {
    const existing = this.clientSessions.get(peerId);
    if (existing) return existing;
    const promise = (async () => {
      this.lifetime.signal.throwIfAborted();
      const id = await abortable(this.tcp.connect(peerId), this.lifetime.signal);
      if (this.lifetime.signal.aborted) {
        void this.tcp.abort(id).catch(() => {});
        throw this.lifetime.signal.reason;
      }
      this.connectionsOpenedCount++;
      try {
        await waitTcpEstablished(
          this.tcp,
          id,
          this.activity,
          Date.now() + Math.min(this.timeoutMs, CONNECT_TIMEOUT_MS),
          this.lifetime.signal,
        );
      } catch (error) {
        void this.tcp.abort(id).catch(() => {});
        throw error;
      }
      const pending = new Map<number, PendingRpc>();
      let session!: ClientRpcSession;
      const mux = new MuxStream({
        tcp: this.tcp,
        id,
        peerId,
        activity: this.activity,
        lifetime: this.lifetime.signal,
        maxFramePayload: MAX_FRAME_RESPONSE,
        shouldDiscard: (reqId) => !pending.has(reqId),
        onFrame: (reqId, kind, payload) => {
          const entry = pending.get(reqId);
          if (!entry) return;
          pending.delete(reqId);
          try {
            entry.resolve(decodeRpcResponsePayload(kind, payload));
          } catch (error) {
            entry.reject(error);
          }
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

  async request(
    peerId: string,
    request: FipsRpcRequest,
    signal?: AbortSignal,
  ): Promise<FipsRpcResponse> {
    const v = validateRpcRequest(request);
    if (!/^(02|03)[a-f0-9]{64}$/.test(peerId))
      throw new Error("Invalid FIPS provider identity");
    const encoded = encoder.encode(JSON.stringify(v));
    if (encoded.length > MAX_REQUEST)
      throw new Error("FIPS operation request is too large");
    const combined = AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(this.timeoutMs),
      ...(signal ? [signal] : []),
    ]);
    combined.throwIfAborted();

    const session = await abortable(this.getClientSession(peerId), combined);
    combined.throwIfAborted();
    if (session.mux.closed)
      throw new Error("FIPS operation stream closed before request");

    const reqId = session.mux.nextReqId();
    return new Promise<FipsRpcResponse>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        combined.removeEventListener("abort", onAbort);
      };
      const finishResolve = (res: FipsRpcResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        if (session.pending.delete(reqId) && !session.mux.closed) {
          void session.mux
            .sendFrame(reqId, RPC_KIND_CANCEL, EMPTY_BYTES, { priority: true })
            .catch(() => {});
        }
        finishReject(combined.reason);
      };
      combined.addEventListener("abort", onAbort, { once: true });
      session.pending.set(reqId, {
        resolve: finishResolve,
        reject: finishReject,
      });
      void session.mux
        .sendFrame(reqId, RPC_KIND_REQUEST, encoded, { signal: combined })
        .catch((error) => {
          session.pending.delete(reqId);
          finishReject(error);
        });
    });
  }

  private async attachServerConnection(id: ConnectionId) {
    const peer = await this.tcp.peer(id);
    if (!peer || !this.handler) {
      await this.tcp.abort(id).catch(() => {});
      return;
    }
    const active = new Map<number, AbortController>();
    let session!: ServerRpcSession;
    const mux = new MuxStream({
      tcp: this.tcp,
      id,
      peerId: peer,
      activity: this.activity,
      lifetime: this.lifetime.signal,
      maxFramePayload: MAX_REQUEST,
      onFrame: (reqId, kind, payload) => {
        if (kind === RPC_KIND_CANCEL) {
          const ctrl = active.get(reqId);
          if (ctrl) {
            ctrl.abort(new Error("FIPS operation cancelled by client"));
            active.delete(reqId);
          }
          return;
        }
        if (kind !== RPC_KIND_REQUEST) {
          mux.close(true);
          return;
        }
        if (active.has(reqId) || this.activeServerRpcs >= MAX_SERVER_ACTIVE_RPCS) {
          const busy = encodeRpcResponsePayload(
            { status: 503, headers: {} },
            encoder.encode(
              JSON.stringify({ error: "FIPS server operation queue is full" }),
            ),
          );
          void mux.sendFrame(reqId, RPC_KIND_RESPONSE_JSON, busy).catch(() => {});
          return;
        }
        let parsed: FipsRpcRequest;
        try {
          parsed = validateRpcRequest(JSON.parse(decoder.decode(payload)));
        } catch (error) {
          const bad = encodeRpcResponsePayload(
            { status: 400, headers: {} },
            encoder.encode(
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
            ),
          );
          void mux.sendFrame(reqId, RPC_KIND_RESPONSE_JSON, bad).catch(() => {});
          return;
        }
        const reqAbort = new AbortController();
        const timeout = setTimeout(
          () => reqAbort.abort(new Error("FIPS operation timed out")),
          this.timeoutMs,
        );
        if (typeof timeout === "object" && "unref" in timeout) timeout.unref();
        active.set(reqId, reqAbort);
        this.activeServerRpcs++;
        const reqSignal = AbortSignal.any([
          this.lifetime.signal,
          mux.signal,
          reqAbort.signal,
        ]);
        void (async () => {
          try {
            let response: FipsRpcResponse;
            try {
              response = await abortable(
                this.handler!(parsed, peer, reqSignal),
                reqSignal,
              );
            } catch (error) {
              reqSignal.throwIfAborted();
              response = {
                status: 500,
                body: {
                  error: error instanceof Error ? error.message : String(error),
                },
              };
            }
            reqSignal.throwIfAborted();
            let bodyBytes =
              response.bytes ??
              encoder.encode(JSON.stringify(response.body ?? null));
            let responseKind = response.bytes
              ? RPC_KIND_RESPONSE_BYTES
              : RPC_KIND_RESPONSE_JSON;
            if (bodyBytes.length > (response.bytes ? MAX_BINARY : MAX_JSON)) {
              response = {
                status: 413,
                body: {
                  error:
                    "Operation response exceeds the FIPS transfer limit; narrow the selection",
                },
              };
              bodyBytes = encoder.encode(JSON.stringify(response.body));
              responseKind = RPC_KIND_RESPONSE_JSON;
            }
            const framePayload = encodeRpcResponsePayload(
              { status: response.status, headers: headers(response.headers) },
              bodyBytes,
            );
            await mux.sendFrame(reqId, responseKind, framePayload, {
              signal: reqSignal,
            });
          } catch {
            /* Cancelled or disconnected stream. */
          } finally {
            clearTimeout(timeout);
            if (active.get(reqId) === reqAbort) active.delete(reqId);
            this.activeServerRpcs--;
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

  close() {
    if (this.closed) return this.closed;
    const reason = new Error("Atlas FIPS operations closed");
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
    this.closed = Promise.all(
      streams.map((mux) => {
        mux.close(true);
        return this.tcp.abort(mux.id).catch(() => {});
      }),
    ).then(() => this.tcp.dispose());
    return this.closed;
  }
}
