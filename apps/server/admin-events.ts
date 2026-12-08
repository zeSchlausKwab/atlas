import {
  ADMIN_DENIED,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";

export type AdminEventTopic =
  | "preparations"
  | "sources"
  | "uploads"
  | "discovery"
  | "federation"
  | "policy"
  | "identity"
  | "fips"
  | "https"
  | "storage";

export interface AdminEventPayload {
  topic: AdminEventTopic;
  reason?: string;
  id?: string;
  at: string;
}

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
  close: () => void;
}

const encoder = new TextEncoder();

/** Server-Sent Events hub pushing admin state updates to connected Host Console clients. */
export class AdminEventBus {
  private clients = new Set<SseClient>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private pendingThrottled = new Map<
    AdminEventTopic,
    { timer: ReturnType<typeof setTimeout>; payload: AdminEventPayload }
  >();
  private lastSent = new Map<AdminEventTopic, number>();
  private seq = 0;
  private closed = false;

  constructor(
    private readonly access: AdminAccess,
    private readonly options: {
      maxClients?: number;
      heartbeatMs?: number;
      throttleMs?: number;
    } = {},
  ) {
    const heartbeatMs = options.heartbeatMs ?? 25_000;
    if (heartbeatMs > 0) {
      this.heartbeat = setInterval(() => {
        this.broadcastRaw(": keepalive\n\n");
      }, heartbeatMs);
      this.heartbeat.unref?.();
    }
  }

  get clientCount() {
    return this.clients.size;
  }

  /** Publish an event. Set `immediate = true` for state transitions; high-frequency progress ticks coalesce. */
  emit(
    topic: AdminEventTopic,
    detail: { reason?: string; id?: string; immediate?: boolean } = {},
  ) {
    if (this.closed || !this.clients.size) return;
    const payload: AdminEventPayload = {
      topic,
      reason: detail.reason,
      id: detail.id,
      at: new Date().toISOString(),
    };
    const throttleMs = this.options.throttleMs ?? 200;
    const now = Date.now();
    const elapsed = now - (this.lastSent.get(topic) ?? 0);
    if (detail.immediate || throttleMs <= 0 || elapsed >= throttleMs) {
      const pending = this.pendingThrottled.get(topic);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingThrottled.delete(topic);
      }
      this.sendEvent(payload);
      return;
    }
    const existing = this.pendingThrottled.get(topic);
    if (existing) {
      existing.payload = payload;
      return;
    }
    const timer = setTimeout(() => {
      const item = this.pendingThrottled.get(topic);
      this.pendingThrottled.delete(topic);
      if (item && !this.closed) this.sendEvent(item.payload);
    }, Math.max(10, throttleMs - elapsed));
    timer.unref?.();
    this.pendingThrottled.set(topic, { timer, payload });
  }

  private sendEvent(payload: AdminEventPayload) {
    this.lastSent.set(payload.topic, Date.now());
    const id = ++this.seq;
    const frame = `id: ${id}\nevent: ${payload.topic}\ndata: ${JSON.stringify(payload)}\n\n`;
    this.broadcastRaw(frame);
  }

  private broadcastRaw(chunk: string) {
    if (!this.clients.size) return;
    const bytes = encoder.encode(chunk);
    for (const client of [...this.clients]) {
      if (client.closed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.controller.enqueue(bytes);
      } catch {
        client.close();
      }
    }
  }

  handle(request: Request, remoteAddress?: string): Response {
    if (!this.access(request, remoteAddress))
      return unauthorizedResponse(
        this.access,
        request,
        remoteAddress,
        ADMIN_DENIED,
        true,
      );
    if (request.method !== "GET")
      return Response.json(
        { error: "Method not allowed" },
        { status: 405, headers: { Allow: "GET" } },
      );
    if (this.closed)
      return Response.json(
        { error: "Server is shutting down" },
        { status: 503 },
      );
    const maxClients = this.options.maxClients ?? 32;
    if (this.clients.size >= maxClients)
      return Response.json(
        { error: "Too many active admin event streams" },
        { status: 429 },
      );

    let client: SseClient | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const current: SseClient = {
          controller,
          closed: false,
          close: () => {
            if (current.closed) return;
            current.closed = true;
            this.clients.delete(current);
            try {
              controller.close();
            } catch {}
          },
        };
        client = current;
        this.clients.add(current);
        controller.enqueue(
          encoder.encode(
            `retry: 2000\nevent: connected\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`,
          ),
        );
        if (request.signal.aborted) {
          current.close();
        } else {
          request.signal.addEventListener("abort", () => current.close(), {
            once: true,
          });
        }
      },
      cancel: () => {
        client?.close();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  close() {
    this.closed = true;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    for (const pending of this.pendingThrottled.values())
      clearTimeout(pending.timer);
    this.pendingThrottled.clear();
    for (const client of [...this.clients]) client.close();
    this.clients.clear();
  }
}
