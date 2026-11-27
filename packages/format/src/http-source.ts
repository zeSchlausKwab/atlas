import { RemoteSource } from "./remote-source";

export type AuthHeadersProvider = (
  url: string,
  method: string,
  hash?: string,
) => HeadersInit | Promise<HeadersInit | undefined> | undefined;

export interface HttpSourceOptions {
  /** Short batching window (ms) for coalescing nearby concurrent reads (0 = microtask only). Defaults to 2 ms. */
  coalesceWindowMs?: number;
  /** Maximum byte gap between adjacent reads to merge into one HTTP 206 request. Defaults to 16 KiB. */
  maxGapBytes?: number;
  /** Maximum total byte span for a single coalesced HTTP 206 request. Defaults to 1 MiB. */
  maxSpanBytes?: number;
  /** Optional per-request auth headers hook (e.g. Bearer or NIP-98). Never leaked across redirects. */
  getHeaders?: AuthHeadersProvider;
}

interface PendingRead {
  start: number;
  end: number;
  signal?: AbortSignal;
  aborted: boolean;
  resolve: (bytes: Uint8Array) => void;
  reject: (error: unknown) => void;
  onAbort?: () => void;
}

const DEFAULT_COALESCE_WINDOW_MS = 2;
const DEFAULT_MAX_GAP_BYTES = 16 * 1024;
const DEFAULT_MAX_SPAN_BYTES = 1024 * 1024;

function isValidEtag(value: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("W/")) return trimmed.length > 2;
  return true;
}

function isWeakEtag(etag: string): boolean {
  return etag.startsWith("W/");
}

export class HttpSource extends RemoteSource {
  private etag?: string;
  private readonly coalesceWindowMs: number;
  private readonly maxGapBytes: number;
  private readonly maxSpanBytes: number;
  private readonly getHeaders?: AuthHeadersProvider;
  private pending: PendingRead[] = [];
  private flushScheduled = false;
  private flushTimer?: ReturnType<typeof setTimeout>;

  constructor(
    url: string,
    apiUrl?: string,
    options: HttpSourceOptions = {},
  ) {
    super(url, apiUrl);
    this.coalesceWindowMs = options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    this.maxGapBytes = options.maxGapBytes ?? DEFAULT_MAX_GAP_BYTES;
    this.maxSpanBytes = options.maxSpanBytes ?? DEFAULT_MAX_SPAN_BYTES;
    this.getHeaders = options.getHeaders;
  }

  read(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start
    )
      return Promise.reject(new Error("Invalid HTTP byte range"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (start === end) return Promise.resolve(new Uint8Array(0));
    if (end - start >= this.maxSpanBytes)
      return this.fetchRange(start, end, signal);

    return new Promise<Uint8Array>((resolve, reject) => {
      const item: PendingRead = {
        start,
        end,
        signal,
        aborted: false,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          item.aborted = true;
          const idx = this.pending.indexOf(item);
          if (idx !== -1) this.pending.splice(idx, 1);
          reject(signal.reason);
        };
        item.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.push(item);
      this.scheduleFlush();
    });
  }

  private scheduleFlush() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const run = () => {
      this.flushScheduled = false;
      this.flushTimer = undefined;
      this.flushPending();
    };
    if (this.coalesceWindowMs <= 0) {
      queueMicrotask(run);
    } else {
      this.flushTimer = setTimeout(run, this.coalesceWindowMs);
      if (typeof this.flushTimer === "object" && "unref" in this.flushTimer)
        this.flushTimer.unref();
    }
  }

  private flushPending() {
    const items = this.pending.filter((item) => !item.aborted);
    this.pending = [];
    if (!items.length) return;
    // Remove queue-phase abort listeners; group execution installs its own.
    for (const item of items) {
      if (item.signal && item.onAbort) {
        item.signal.removeEventListener("abort", item.onAbort);
        item.onAbort = undefined;
      }
    }
    items.sort((a, b) => a.start - b.start || a.end - b.end);

    const groups: Array<{ start: number; end: number; items: PendingRead[] }> = [];
    for (const item of items) {
      const last = groups[groups.length - 1];
      if (
        last &&
        item.start - last.end <= this.maxGapBytes &&
        Math.max(last.end, item.end) - last.start <= this.maxSpanBytes
      ) {
        last.end = Math.max(last.end, item.end);
        last.items.push(item);
      } else {
        groups.push({ start: item.start, end: item.end, items: [item] });
      }
    }

    for (const group of groups) void this.dispatchGroup(group);
  }

  private async dispatchGroup(group: {
    start: number;
    end: number;
    items: PendingRead[];
  }) {
    const groupAbort = new AbortController();
    const cleanups: Array<() => void> = [];
    let active = 0;

    for (const item of group.items) {
      if (item.signal?.aborted) {
        item.aborted = true;
        item.reject(item.signal.reason);
        continue;
      }
      active++;
      if (item.signal) {
        const signal = item.signal;
        const onAbort = () => {
          if (item.aborted) return;
          item.aborted = true;
          item.reject(signal.reason);
          if (--active === 0) groupAbort.abort(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener("abort", onAbort));
      }
    }

    if (active === 0) {
      for (const fn of cleanups) fn();
      return;
    }

    try {
      const bytes = await this.fetchRange(
        group.start,
        group.end,
        groupAbort.signal,
      );
      for (const item of group.items) {
        if (item.aborted) continue;
        item.aborted = true;
        const from = item.start - group.start;
        const to = item.end - group.start;
        // Slice into an independent buffer so a small read does not retain a 1 MiB merged slab
        // and duplicate concurrent reads for the exact same range never alias the same ArrayBuffer.
        item.resolve(
          group.items.length === 1 && from === 0 && to === bytes.length
            ? bytes
            : bytes.slice(from, to),
        );
      }
    } catch (error) {
      for (const item of group.items) {
        if (item.aborted) continue;
        item.aborted = true;
        item.reject(error);
      }
    } finally {
      for (const fn of cleanups) fn();
    }
  }

  private async fetchRange(
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const headers = new Headers();
    let hasAuthHeaders = false;
    if (this.getHeaders) {
      const extra = await this.getHeaders(this.url, "GET");
      signal?.throwIfAborted();
      if (extra) {
        new Headers(extra).forEach((value, key) => {
          hasAuthHeaders = true;
          headers.set(key, value);
        });
      }
    }
    headers.set("Range", `bytes=${start}-${end - 1}`);
    // RFC 9110: If-Match performs strong comparison and rejects weak ETags (W/...).
    // Send If-Match for strong ETags, and always verify exact ETag consistency on every response.
    if (this.etag && !isWeakEtag(this.etag)) headers.set("If-Match", this.etag);
    const response = await fetch(this.url, {
      headers,
      cache: "no-store",
      ...(hasAuthHeaders ? { redirect: "error" as const } : {}),
      signal,
    });
    if (response.status === 412)
      throw new Error(
        "Package changed on the server. Reopen it to use the new snapshot.",
      );
    if (response.status !== 206)
      throw new Error(
        `Range server returned HTTP ${response.status}; expected 206`,
      );
    const rawEtag = response.headers.get("etag");
    if (!isValidEtag(rawEtag))
      throw new Error("Range server must provide an ETag");
    const etag = rawEtag.trim();
    if (this.etag && etag !== this.etag)
      throw new Error(
        "Package changed on the server. Reopen it to use the new snapshot.",
      );
    this.etag = etag;
    const range = response.headers.get("content-range");
    if (!range?.startsWith(`bytes ${start}-${end - 1}/`))
      throw new Error("Server returned the wrong byte range");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== end - start)
      throw new Error("Truncated range response");
    return bytes;
  }
}
