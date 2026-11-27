import { finalizeEvent } from 'nostr-tools/pure';
import { RemoteSource } from '../../format/src/remote-source';
import type { AuthHeadersProvider } from '../../format/src/http-source';
import type { MapOffer } from '../../format/src/catalog';
import {
  HASH,
  isLoopbackBlossomHost,
  normalizeBlossomUrl,
  parseBlossomUrls,
  parseTree,
  type TreeOffer,
} from './offer';
import {
  HashtreeSource,
  type HashtreeActiveTransport,
  type HashtreeSourceOptions,
} from './source';

export { normalizeBlossomUrl, parseBlossomUrls } from './offer';
export type { AuthHeadersProvider } from '../../format/src/http-source';

export const BLOSSOM_AUTH_KIND = 24242 as const;
export type BlossomAuthAction = 'get' | 'upload' | 'list' | 'delete';

const VALID_ACTIONS: ReadonlySet<string> = new Set(['get', 'upload', 'list', 'delete']);
const DEFAULT_EXPIRATION_SECONDS = 300;
const DEFAULT_COALESCE_WINDOW_MS = 2;
const DEFAULT_MAX_GAP_BYTES = 16 * 1024;
const DEFAULT_MAX_SPAN_BYTES = 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_PROBE_BYTES = 64;

export function isLocalBlossomUrl(url: string): boolean {
  const normalized = normalizeBlossomUrl(url);
  const parsed = new URL(normalized);
  return isLoopbackBlossomHost(parsed.hostname);
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/**
 * Create a BUD-01 / BUD-02 Blossom `Authorization` header (`Nostr <base64(kind-24242 event)>`).
 */
export function createBlossomAuthHeader(
  action: BlossomAuthAction,
  secret: Uint8Array,
  options?: {
    hashes?: string[];
    expirationSeconds?: number;
    content?: string;
    now?: number;
  },
): string {
  if (!VALID_ACTIONS.has(action)) throw new Error(`Invalid Blossom auth action: ${action}`);
  if (!(secret instanceof Uint8Array) || secret.length !== 32)
    throw new Error('Blossom auth secret must be a 32-byte Uint8Array');
  const expirationSeconds = options?.expirationSeconds ?? DEFAULT_EXPIRATION_SECONDS;
  if (!Number.isSafeInteger(expirationSeconds) || expirationSeconds <= 0)
    throw new Error('Invalid Blossom auth expiration');
  const now = options?.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now <= 0)
    throw new Error('Invalid Blossom auth timestamp');

  const tags: string[][] = [
    ['t', action],
    ['expiration', String(now + expirationSeconds)],
  ];
  if (options?.hashes?.length) {
    for (const hash of options.hashes) {
      if (typeof hash !== 'string' || !HASH.test(hash))
        throw new Error(`Invalid Blossom blob hash: ${String(hash)}`);
      tags.push(['x', hash]);
    }
  }

  const event = finalizeEvent(
    {
      kind: BLOSSOM_AUTH_KIND,
      created_at: now,
      tags,
      content: options?.content ?? `Blossom ${action}`,
    },
    secret,
  );
  return `Nostr ${encodeBase64Utf8(JSON.stringify(event))}`;
}

/**
 * Build a scoped `AuthHeadersProvider` that attaches BUD-01/BUD-02 kind-24242
 * `Authorization` headers strictly to requests targeting `allowedOrigins` (never unrelated origins).
 */
export function createBlossomAuthProvider(
  secret: Uint8Array,
  options: {
    /** Normalized Blossom server URLs or origins allowed to receive auth headers. */
    allowedServers: string[];
    expirationSeconds?: number;
    content?: string;
  },
): AuthHeadersProvider {
  if (!(secret instanceof Uint8Array) || secret.length !== 32)
    throw new Error('Blossom auth secret must be a 32-byte Uint8Array');
  const allowedPrefixes = options.allowedServers.map((s) => normalizeBlossomUrl(s));
  const allowedOrigins = new Set(allowedPrefixes.map((s) => new URL(s).origin));

  return (url: string, method: string, hash?: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (!allowedOrigins.has(parsed.origin)) return undefined;
    const normalizedTarget = parsed.href.replace(/\/+$/, '');
    const matchedPrefix = allowedPrefixes.some(
      (prefix) => normalizedTarget === prefix || normalizedTarget.startsWith(`${prefix}/`),
    );
    if (!matchedPrefix) return undefined;

    const upper = method.toUpperCase();
    const action: BlossomAuthAction =
      upper === 'PUT' || upper === 'POST'
        ? 'upload'
        : upper === 'DELETE'
          ? 'delete'
          : 'get';
    return {
      Authorization: createBlossomAuthHeader(action, secret, {
        hashes: hash && HASH.test(hash) ? [hash] : undefined,
        expirationSeconds: options.expirationSeconds,
        content: options.content,
      }),
    };
  };
}

export type BlossomRangeUnavailableReason =
  | 'not-found'
  | 'range-not-supported'
  | 'invalid-content-range'
  | 'size-mismatch'
  | 'unauthorized'
  | 'network-error'
  | 'http-error';

export class BlossomRangeUnavailableError extends Error {
  readonly code = 'BLOSSOM_RANGE_UNAVAILABLE' as const;
  constructor(
    message: string,
    readonly reason: BlossomRangeUnavailableReason,
    readonly status?: number,
    readonly serverUrl?: string,
  ) {
    super(message);
    this.name = 'BlossomRangeUnavailableError';
  }
}

export interface BlossomRangeSourceOptions {
  /** Expected total file length in bytes (e.g. offer.bytes). Validated against Content-Range total. */
  expectedBytes?: number;
  /** Short batching window (ms) for coalescing nearby concurrent reads (0 = microtask only). Defaults to 2 ms. */
  coalesceWindowMs?: number;
  /** Maximum byte gap between adjacent reads to merge into one HTTP 206 request. Defaults to 16 KiB. */
  maxGapBytes?: number;
  /** Maximum total byte span for a single coalesced HTTP 206 request. Defaults to 1 MiB. */
  maxSpanBytes?: number;
  /** Per-request timeout in ms. Defaults to 10000 ms. */
  requestTimeoutMs?: number;
  /** Optional per-request auth headers hook (BUD-01 kind-24242, Bearer, etc.). */
  getHeaders?: AuthHeadersProvider;
  /** Explicit transport classification override for UI badges. */
  transport?: 'local-blossom' | 'blossom';
  /** Optional API URL carried on RemoteSource. */
  apiUrl?: string;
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

async function readExactBytes(
  response: Response,
  expectedLength: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== expectedLength)
      throw new Error(`Truncated or oversized range response (${bytes.length} !== ${expectedLength})`);
    return bytes;
  }
  const reader = response.body.getReader();
  const output = new Uint8Array(expectedLength);
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.length > expectedLength)
        throw new Error('Oversized range response');
      output.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (offset !== expectedLength) throw new Error('Truncated range response');
  return output;
}

/**
 * Mode A Blossom whole-file Range reader (`GET <blossom>/<fileHash>` with HTTP 206 coalescing).
 * Sets `verifiedReads = false` so `AtlasReader` verifies every block's SHA-256 against the index.
 */
export class BlossomRangeSource extends RemoteSource {
  /** Whole-file range reads are unverified at transport level; AtlasReader checks per-block SHA-256. */
  readonly verifiedReads = false as const;
  readonly serverUrl: string;
  readonly activeTransport: 'local-blossom' | 'blossom';
  requests = 0;
  networkBytes = 0;

  private readonly expectedBytes?: number;
  private observedTotalBytes?: number;
  private readonly coalesceWindowMs: number;
  private readonly maxGapBytes: number;
  private readonly maxSpanBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly getHeaders?: AuthHeadersProvider;
  private pending: PendingRead[] = [];
  private flushScheduled = false;
  private flushTimer?: ReturnType<typeof setTimeout>;

  constructor(
    serverUrl: string,
    readonly fileHash: string,
    options: BlossomRangeSourceOptions = {},
  ) {
    const normalizedServer = normalizeBlossomUrl(serverUrl);
    if (typeof fileHash !== 'string' || !HASH.test(fileHash))
      throw new Error('Invalid Blossom fileHash');
    if (
      options.expectedBytes !== undefined &&
      (!Number.isSafeInteger(options.expectedBytes) || options.expectedBytes <= 0)
    )
      throw new Error('Invalid Blossom expectedBytes');
    if (
      options.requestTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.requestTimeoutMs) || options.requestTimeoutMs <= 0)
    )
      throw new Error('Invalid Blossom request timeout');

    super(`${normalizedServer}/${fileHash}`, options.apiUrl);
    this.serverUrl = normalizedServer;
    this.activeTransport =
      options.transport ??
      (isLocalBlossomUrl(normalizedServer) ? 'local-blossom' : 'blossom');
    this.expectedBytes = options.expectedBytes;
    this.coalesceWindowMs = options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    this.maxGapBytes = options.maxGapBytes ?? DEFAULT_MAX_GAP_BYTES;
    this.maxSpanBytes = options.maxSpanBytes ?? DEFAULT_MAX_SPAN_BYTES;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.getHeaders = options.getHeaders;
  }

  /**
   * Probe whether the Blossom server hosts `fileHash` and honors HTTP 206 Range requests.
   * Throws `BlossomRangeUnavailableError` on 404, 200 (no Range support), size mismatch, or network error.
   */
  async probe(
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<{ totalBytes?: number; firstBytes: Uint8Array }> {
    signal?.throwIfAborted();
    const probeLen = Math.min(DEFAULT_PROBE_BYTES, this.expectedBytes ?? DEFAULT_PROBE_BYTES);
    const effectiveTimeout = timeoutMs ?? Math.min(DEFAULT_PROBE_TIMEOUT_MS, this.requestTimeoutMs);
    const firstBytes = await this.fetchRange(0, probeLen, signal, effectiveTimeout);
    return { totalBytes: this.observedTotalBytes, firstBytes };
  }

  read(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      (this.expectedBytes !== undefined && end > this.expectedBytes)
    )
      return Promise.reject(new Error('Invalid Blossom byte range'));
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
        signal.addEventListener('abort', onAbort, { once: true });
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
      if (typeof this.flushTimer === 'object' && 'unref' in this.flushTimer)
        this.flushTimer.unref();
    }
  }

  private flushPending() {
    const items = this.pending.filter((item) => !item.aborted);
    this.pending = [];
    if (!items.length) return;
    for (const item of items) {
      if (item.signal && item.onAbort) {
        item.signal.removeEventListener('abort', item.onAbort);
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
        signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener('abort', onAbort));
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
    timeoutOverrideMs?: number,
  ): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(timeoutOverrideMs ?? this.requestTimeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const headers = new Headers();
    if (this.getHeaders) {
      const extra = await this.getHeaders(this.url, 'GET', this.fileHash);
      signal?.throwIfAborted();
      if (extra) {
        new Headers(extra).forEach((value, key) => {
          headers.set(key, value);
        });
      }
    }
    headers.set('Range', `bytes=${start}-${end - 1}`);

    let response: Response;
    try {
      response = await fetch(this.url, {
        method: 'GET',
        headers,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new BlossomRangeUnavailableError(
        `Blossom range request failed: ${error instanceof Error ? error.message : String(error)}`,
        'network-error',
        undefined,
        this.serverUrl,
      );
    }

    if (response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 200) {
        throw new BlossomRangeUnavailableError(
          `Blossom server ignored Range request (HTTP 200) for ${this.fileHash}`,
          'range-not-supported',
          200,
          this.serverUrl,
        );
      }
      if (response.status === 404 || response.status === 410) {
        throw new BlossomRangeUnavailableError(
          `Blossom blob not found (HTTP ${response.status}) for ${this.fileHash}`,
          'not-found',
          response.status,
          this.serverUrl,
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new BlossomRangeUnavailableError(
          `Blossom server denied access (HTTP ${response.status}) for ${this.fileHash}`,
          'unauthorized',
          response.status,
          this.serverUrl,
        );
      }
      throw new BlossomRangeUnavailableError(
        `Blossom range server returned HTTP ${response.status}; expected 206`,
        'http-error',
        response.status,
        this.serverUrl,
      );
    }

    const contentRange = response.headers.get('content-range')?.trim() ?? '';
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
    if (!match || Number(match[1]) !== start || Number(match[2]) !== end - 1) {
      await response.body?.cancel().catch(() => {});
      throw new BlossomRangeUnavailableError(
        `Blossom server returned invalid Content-Range: ${contentRange || '(missing)'}`,
        'invalid-content-range',
        206,
        this.serverUrl,
      );
    }

    if (match[3] !== '*') {
      const total = Number(match[3]);
      if (!Number.isSafeInteger(total) || total < end) {
        await response.body?.cancel().catch(() => {});
        throw new BlossomRangeUnavailableError(
          `Blossom server returned invalid Content-Range total: ${match[3]}`,
          'invalid-content-range',
          206,
          this.serverUrl,
        );
      }
      if (this.expectedBytes !== undefined && total !== this.expectedBytes) {
        await response.body?.cancel().catch(() => {});
        throw new BlossomRangeUnavailableError(
          `Blossom blob size ${total} does not match expected ${this.expectedBytes}`,
          'size-mismatch',
          206,
          this.serverUrl,
        );
      }
      if (this.observedTotalBytes !== undefined && total !== this.observedTotalBytes) {
        await response.body?.cancel().catch(() => {});
        throw new BlossomRangeUnavailableError(
          'Blossom blob size changed between requests',
          'size-mismatch',
          206,
          this.serverUrl,
        );
      }
      this.observedTotalBytes = total;
    }

    let bytes: Uint8Array;
    try {
      bytes = await readExactBytes(response, end - start, requestSignal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new BlossomRangeUnavailableError(
        `Blossom range read failed: ${error instanceof Error ? error.message : String(error)}`,
        'network-error',
        206,
        this.serverUrl,
      );
    }

    this.requests++;
    this.networkBytes += bytes.length;
    return bytes;
  }
}

export interface OpenBestBlossomSourceOptions extends HashtreeSourceOptions {
  /** Also attempt Mode A whole-file Range on advertised `offer.hashtree.blossom` mirrors when not in FIPS-first mode. Defaults to true. */
  allowRemoteBlossomRange?: boolean;
  /** Coalescing options forwarded to BlossomRangeSource when Mode A is selected. */
  coalesceWindowMs?: number;
  maxGapBytes?: number;
  maxSpanBytes?: number;
  /** Timeout (ms) for each Mode A Range probe. Defaults to 3000 ms (or requestTimeoutMs if smaller). */
  probeTimeoutMs?: number;
  /** Optional abort signal for the Mode A probe phase. */
  signal?: AbortSignal;
}

export interface BestBlossomSourceResult {
  source: BlossomRangeSource | HashtreeSource;
  mode: 'blossom-range' | 'hashtree';
  transport: HashtreeActiveTransport;
  /** Present when Mode A whole-file Range succeeded. */
  serverUrl?: string;
}

/**
 * Open the highest-priority verified byte source for a map offer:
 * - **Mode A**: If `offer.hashtree.fileHash` is set, probes local Blossom servers (and optionally
 *   advertised Blossom mirrors) for HTTP `206 Partial Content` Range support on `<blossom>/<fileHash>`.
 * - **Mode B**: If no Blossom server serves whole-file Ranges (404, 200 without 206, offline, or
 *   no `fileHash`), seamlessly falls back to `HashtreeSource` with `localBlossomUrls` prioritized
 *   ahead of remote Blossom / HTTP / FIPS providers.
 */
export async function openBestBlossomSource(
  offer:
    | MapOffer
    | (Pick<MapOffer, 'url' | 'api' | 'bytes'> & { hashtree: TreeOffer }),
  options: OpenBestBlossomSourceOptions = {},
): Promise<BestBlossomSourceResult> {
  if (!offer.hashtree)
    throw new Error('Map offer requires a Hashtree descriptor');

  const localBlossomUrls =
    options.localBlossomUrls === undefined
      ? []
      : parseBlossomUrls(options.localBlossomUrls);
  const tree = parseTree(
    offer.hashtree,
    offer.bytes,
    !!options.fetchBlob || localBlossomUrls.length > 0,
  );

  const preferFips =
    options.transport === 'fips' ||
    (options.transport !== 'http' && !!tree.fips?.length);

  if (tree.fileHash && !options.offline?.() && !options.fetchBlob) {
    const candidates: Array<{
      serverUrl: string;
      transport: 'local-blossom' | 'blossom';
    }> = localBlossomUrls.map((serverUrl) => ({
      serverUrl,
      transport: 'local-blossom',
    }));
    const seen = new Set(localBlossomUrls);
    if (
      options.allowRemoteBlossomRange !== false &&
      (!preferFips || !!options.allowHttpFallback) &&
      tree.blossom?.length
    ) {
      for (const serverUrl of tree.blossom) {
        if (seen.has(serverUrl)) continue;
        seen.add(serverUrl);
        candidates.push({
          serverUrl,
          transport: isLocalBlossomUrl(serverUrl) ? 'local-blossom' : 'blossom',
        });
      }
    }

    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      const rangeSource = new BlossomRangeSource(candidate.serverUrl, tree.fileHash, {
        expectedBytes: tree.bytes,
        apiUrl: offer.api,
        getHeaders: options.getHeaders,
        coalesceWindowMs: options.coalesceWindowMs,
        maxGapBytes: options.maxGapBytes,
        maxSpanBytes: options.maxSpanBytes,
        requestTimeoutMs: options.requestTimeoutMs,
        transport: candidate.transport,
      });
      try {
        await rangeSource.probe(options.signal, options.probeTimeoutMs);
        return {
          source: rangeSource,
          mode: 'blossom-range',
          transport: rangeSource.activeTransport,
          serverUrl: candidate.serverUrl,
        };
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        if (error instanceof BlossomRangeUnavailableError) continue;
        throw error;
      }
    }
  }

  const source = new HashtreeSource(offer.url, tree, offer.api, {
    ...options,
    localBlossomUrls: localBlossomUrls.length ? localBlossomUrls : undefined,
  });
  const transport: HashtreeActiveTransport = localBlossomUrls.length
    ? 'local-blossom'
    : preferFips
      ? 'fips'
      : tree.blossom?.length
        ? 'blossom'
        : 'http';

  return {
    source,
    mode: 'hashtree',
    transport,
  };
}
