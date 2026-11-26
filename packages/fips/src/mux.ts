import {
  State,
  type ConnectionId,
  type FipsDatagramEndpoint,
  type FipsTcpEndpoint,
} from "@fips/tcp";

/** Multiplexed frame header: [u32 reqId, u8 kind, u32 payloadLen]. */
export const MUX_HEADER_BYTES = 9;
export const MUX_IO_CHUNK_BYTES = 64 * 1024;
/** Slow retransmit/keepalive poll cadence for FipsTcpEndpoint.poll() (minRtoMs is 200 ms). */
export const FIPS_TCP_POLL_INTERVAL_MS = 100;
export const EMPTY_BYTES = new Uint8Array(0);

export function encodeMuxHeader(
  reqId: number,
  kind: number,
  payloadLen: number,
): Uint8Array {
  const header = new Uint8Array(MUX_HEADER_BYTES);
  const view = new DataView(header.buffer);
  view.setUint32(0, reqId >>> 0);
  header[4] = kind & 0xff;
  view.setUint32(5, payloadLen >>> 0);
  return header;
}

export function decodeMuxHeader(header: Uint8Array): {
  reqId: number;
  kind: number;
  payloadLen: number;
} {
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    MUX_HEADER_BYTES,
  );
  return {
    reqId: view.getUint32(0),
    kind: header[4]!,
    payloadLen: view.getUint32(5),
  };
}

/** Race-free event-driven wakeup primitive replacing 10 ms polling loops.
 * Callers record `epoch = current()` before checking TCP state, then `wait(epoch)`
 * so any datagram or write completion arriving in between wakes immediately. */
export class ActivitySignal {
  private epoch = 0;
  private waiters = new Set<() => void>();

  current(): number {
    return this.epoch;
  }

  notify(): void {
    this.epoch++;
    if (!this.waiters.size) return;
    const list = [...this.waiters];
    this.waiters.clear();
    for (const wake of list) wake();
  }

  wait(
    afterEpoch: number,
    signal?: AbortSignal,
    maxWaitMs?: number,
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.epoch !== afterEpoch) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        this.waiters.delete(onWake);
        signal?.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
      };
      const onWake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal!.reason);
      };
      this.waiters.add(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (maxWaitMs !== undefined) {
        timer = setTimeout(onWake, Math.max(1, maxWaitMs));
        if (typeof timer === "object" && "unref" in timer) timer.unref();
      }
    });
  }
}

/** Wraps a FipsDatagramEndpoint so every incoming datagram immediately signals
 * ActivitySignal after FipsTcpEndpoint ingests and flushes it. */
export function createSignalingEndpoint(
  endpoint: FipsDatagramEndpoint,
  onActivity: () => void,
): FipsDatagramEndpoint {
  return {
    registerService(port, handler) {
      return endpoint.registerService(port, async (context) => {
        try {
          await handler(context);
        } finally {
          onActivity();
        }
      });
    },
    sendDatagram(args) {
      return endpoint.sendDatagram(args);
    },
  };
}

export function abortablePromise<T>(
  task: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void task.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    task
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function waitTcpEstablished(
  tcp: FipsTcpEndpoint,
  id: ConnectionId,
  activity: ActivitySignal,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const epoch = activity.current();
    const state = await abortablePromise(tcp.state(id), signal);
    if (state === State.Established) return;
    if (
      state === undefined ||
      (state !== State.SynSent && state !== State.SynReceived)
    )
      throw new Error("TCP/FIPS connection closed during handshake");
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) throw new Error("TCP/FIPS connect timed out");
    await activity.wait(epoch, signal, remaining);
  }
}

export async function writeTcpAll(
  tcp: FipsTcpEndpoint,
  id: ConnectionId,
  data: Uint8Array,
  activity: ActivitySignal,
  signal: AbortSignal,
  deadlineMs?: number,
): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    signal.throwIfAborted();
    if (deadlineMs !== undefined && Date.now() >= deadlineMs)
      throw new Error("TCP/FIPS write timed out");
    const epoch = activity.current();
    const end = Math.min(offset + MUX_IO_CHUNK_BYTES, data.byteLength);
    let accepted: number;
    try {
      accepted = await abortablePromise(
        tcp.write(id, data.subarray(offset, end)),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
    if (accepted > 0) {
      offset += accepted;
      activity.notify();
      continue;
    }
    const state = await abortablePromise(tcp.state(id), signal);
    if (state !== State.Established && state !== State.CloseWait)
      throw new Error("TCP/FIPS connection closed during write");
    const remaining =
      deadlineMs === undefined ? 250 : Math.min(250, deadlineMs - Date.now());
    if (remaining <= 0) throw new Error("TCP/FIPS write timed out");
    await activity.wait(epoch, signal, remaining);
  }
}

interface QueuedFrame {
  header: Uint8Array;
  payload: Uint8Array;
  priority: boolean;
  started: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export interface MuxStreamOptions {
  tcp: FipsTcpEndpoint;
  id: ConnectionId;
  peerId: string;
  activity: ActivitySignal;
  lifetime: AbortSignal;
  maxFramePayload: number;
  onFrame: (reqId: number, kind: number, payload: Uint8Array) => void;
  /** Optional fast path to drop payloads for already-cancelled request IDs without buffering. */
  shouldDiscard?: (reqId: number, kind: number) => boolean;
  onClose: (error: Error) => void;
  /** Custom chunk writer (e.g. for upload rate limiting). */
  writeBytes?: (data: Uint8Array, signal: AbortSignal) => Promise<void>;
}

/** Persistent full-duplex multiplexed frame stream over one FipsTcpEndpoint connection.
 * Serializes outgoing frame writes (with priority lane for CANCEL frames) while running
 * a continuous event-driven reader loop so neither side blocks the other. */
export class MuxStream {
  readonly id: ConnectionId;
  readonly peerId: string;
  private readonly tcp: FipsTcpEndpoint;
  private readonly activity: ActivitySignal;
  private readonly maxFramePayload: number;
  private readonly onFrame: MuxStreamOptions["onFrame"];
  private readonly shouldDiscard?: MuxStreamOptions["shouldDiscard"];
  private readonly onClose: MuxStreamOptions["onClose"];
  private readonly writeBytesFn: (
    data: Uint8Array,
    signal: AbortSignal,
  ) => Promise<void>;
  private readonly streamAbort = new AbortController();
  private readonly combinedSignal: AbortSignal;
  private readonly writeQueue: QueuedFrame[] = [];
  private writing = false;
  private closedFlag = false;
  private readonly chunks: Uint8Array[] = [];
  private chunkOffset = 0;
  private bufferedBytes = 0;
  private nextId = 1;

  constructor(options: MuxStreamOptions) {
    this.id = options.id;
    this.peerId = options.peerId;
    this.tcp = options.tcp;
    this.activity = options.activity;
    this.maxFramePayload = options.maxFramePayload;
    this.onFrame = options.onFrame;
    this.shouldDiscard = options.shouldDiscard;
    this.onClose = options.onClose;
    this.combinedSignal = AbortSignal.any([
      options.lifetime,
      this.streamAbort.signal,
    ]);
    this.writeBytesFn =
      options.writeBytes ??
      ((data, signal) =>
        writeTcpAll(this.tcp, this.id, data, this.activity, signal));
  }

  get closed(): boolean {
    return this.closedFlag || this.combinedSignal.aborted;
  }

  get signal(): AbortSignal {
    return this.combinedSignal;
  }

  nextReqId(): number {
    const id = this.nextId;
    this.nextId = id >= 0xffff_fffe ? 1 : id + 1;
    return id;
  }

  startReader(): void {
    void this.readerLoop();
  }

  sendFrame(
    reqId: number,
    kind: number,
    payload: Uint8Array = EMPTY_BYTES,
    options: { priority?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (this.closed) return Promise.reject(new Error("TCP/FIPS stream closed"));
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    const header = encodeMuxHeader(reqId, kind, payload.byteLength);
    const priority = options.priority ?? false;
    return new Promise<void>((resolve, reject) => {
      const item: QueuedFrame = {
        header,
        payload,
        priority,
        started: false,
        signal: options.signal,
        resolve,
        reject,
      };
      if (options.signal) {
        const sig = options.signal;
        const onAbort = () => {
          if (item.started) return;
          const idx = this.writeQueue.indexOf(item);
          if (idx !== -1) this.writeQueue.splice(idx, 1);
          reject(sig.reason);
        };
        item.onAbort = onAbort;
        sig.addEventListener("abort", onAbort, { once: true });
      }
      if (priority) {
        let insertAt = 0;
        while (
          insertAt < this.writeQueue.length &&
          this.writeQueue[insertAt]!.priority
        )
          insertAt++;
        this.writeQueue.splice(insertAt, 0, item);
      } else {
        this.writeQueue.push(item);
      }
      if (!this.writing) void this.pumpWriter();
    });
  }

  private async pumpWriter(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.writeQueue.length > 0 && !this.closed) {
        const item = this.writeQueue.shift()!;
        if (item.signal && item.onAbort) {
          item.signal.removeEventListener("abort", item.onAbort);
          item.onAbort = undefined;
        }
        if (item.signal?.aborted) {
          item.reject(item.signal.reason);
          continue;
        }
        item.started = true;
        try {
          if (item.payload.byteLength === 0) {
            await this.writeBytesFn(item.header, this.combinedSignal);
          } else if (
            item.header.byteLength + item.payload.byteLength <=
            MUX_IO_CHUNK_BYTES
          ) {
            // Coalesce header + payload into one write to avoid tiny standalone header segments.
            const combined = new Uint8Array(
              item.header.byteLength + item.payload.byteLength,
            );
            combined.set(item.header, 0);
            combined.set(item.payload, item.header.byteLength);
            await this.writeBytesFn(combined, this.combinedSignal);
          } else {
            await this.writeBytesFn(item.header, this.combinedSignal);
            await this.writeBytesFn(item.payload, this.combinedSignal);
          }
          item.resolve();
        } catch (error) {
          item.reject(error);
          this.closeWithError(
            error instanceof Error ? error : new Error(String(error)),
            true,
          );
          return;
        }
      }
    } finally {
      this.writing = false;
    }
  }

  private async fillBuffer(): Promise<boolean> {
    while (!this.closed) {
      const epoch = this.activity.current();
      let chunk: Uint8Array;
      try {
        chunk = await abortablePromise(
          this.tcp.read(this.id, MUX_IO_CHUNK_BYTES),
          this.combinedSignal,
        );
      } catch {
        return false;
      }
      if (chunk.byteLength > 0) {
        this.chunks.push(chunk);
        this.bufferedBytes += chunk.byteLength;
        this.activity.notify();
        return true;
      }
      try {
        if (
          await abortablePromise(
            this.tcp.isReadClosed(this.id),
            this.combinedSignal,
          )
        )
          return false;
        const st = await abortablePromise(
          this.tcp.state(this.id),
          this.combinedSignal,
        );
        if (st === undefined) return false;
        await this.activity.wait(epoch, this.combinedSignal, 250);
      } catch {
        return false;
      }
    }
    return false;
  }

  private async readBytes(
    size: number,
    allowCleanEof: boolean,
  ): Promise<Uint8Array | null> {
    while (this.bufferedBytes < size) {
      const gotMore = await this.fillBuffer();
      if (!gotMore) {
        if (allowCleanEof && this.bufferedBytes === 0) return null;
        throw new Error("TCP/FIPS stream closed mid-frame");
      }
    }
    if (size === 0) return EMPTY_BYTES;
    const head = this.chunks[0]!;
    const availableInHead = head.byteLength - this.chunkOffset;
    if (availableInHead >= size) {
      const slice = head.slice(this.chunkOffset, this.chunkOffset + size);
      this.chunkOffset += size;
      this.bufferedBytes -= size;
      if (this.chunkOffset === head.byteLength) {
        this.chunks.shift();
        this.chunkOffset = 0;
      }
      return slice;
    }
    const out = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      const cur = this.chunks[0]!;
      const take = Math.min(size - written, cur.byteLength - this.chunkOffset);
      out.set(cur.subarray(this.chunkOffset, this.chunkOffset + take), written);
      written += take;
      this.chunkOffset += take;
      this.bufferedBytes -= take;
      if (this.chunkOffset === cur.byteLength) {
        this.chunks.shift();
        this.chunkOffset = 0;
      }
    }
    return out;
  }

  private async discardBytes(size: number): Promise<void> {
    let remaining = size;
    while (remaining > 0) {
      if (this.bufferedBytes === 0) {
        const gotMore = await this.fillBuffer();
        if (!gotMore) throw new Error("TCP/FIPS stream closed mid-frame");
      }
      const cur = this.chunks[0]!;
      const take = Math.min(remaining, cur.byteLength - this.chunkOffset);
      remaining -= take;
      this.chunkOffset += take;
      this.bufferedBytes -= take;
      if (this.chunkOffset === cur.byteLength) {
        this.chunks.shift();
        this.chunkOffset = 0;
      }
    }
  }

  private async readerLoop(): Promise<void> {
    let closeError: Error | undefined;
    try {
      while (!this.closed) {
        const header = await this.readBytes(MUX_HEADER_BYTES, true);
        if (header === null) break;
        const { reqId, kind, payloadLen } = decodeMuxHeader(header);
        if (payloadLen > this.maxFramePayload)
          throw new Error("TCP/FIPS frame exceeds size limit");
        if (this.shouldDiscard?.(reqId, kind)) {
          await this.discardBytes(payloadLen);
          continue;
        }
        const payload =
          payloadLen === 0
            ? EMPTY_BYTES
            : (await this.readBytes(payloadLen, false))!;
        this.onFrame(reqId, kind, payload);
      }
    } catch (error) {
      closeError = error instanceof Error ? error : new Error(String(error));
    } finally {
      this.closeWithError(
        closeError ?? new Error("TCP/FIPS stream closed"),
        Boolean(closeError),
      );
    }
  }

  close(abort = false): void {
    this.closeWithError(new Error("TCP/FIPS stream closed"), abort);
  }

  private closeWithError(error: Error, abortTcp: boolean): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.streamAbort.abort(error);
    for (const item of this.writeQueue.splice(0)) {
      if (item.signal && item.onAbort) {
        item.signal.removeEventListener("abort", item.onAbort);
        item.onAbort = undefined;
      }
      item.reject(error);
    }
    this.onClose(error);
    if (abortTcp) void this.tcp.abort(this.id).catch(() => undefined);
    else void this.tcp.close(this.id).catch(() => undefined);
  }
}
