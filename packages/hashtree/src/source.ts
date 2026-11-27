import { sha256 } from '../../format/src/index';
import type { AuthHeadersProvider } from '../../format/src/http-source';
import { HashtreeReader } from './reader';
import {
  MAX_BLOB_BYTES,
  parseBlossomUrls,
  parseTree,
  type TreeOffer,
  type FipsProvider,
} from './offer';
import type { BlockStore } from '../../format/src/store';
import { isVerifiedBlob, markVerifiedBlob } from './verified';
export * from './offer';
export type { AuthHeadersProvider } from '../../format/src/http-source';

const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 60_000;
const FIPS_FALLBACK_FAILURE_THRESHOLD = 2;

export type HashtreeActiveTransport = 'local-blossom' | 'blossom' | 'http' | 'fips';

export interface HashtreeSourceOptions {
  store?: BlockStore;
  persistChunks?: boolean;
  offline?: () => boolean;
  memoryBytes?: number;
  readConcurrency?: number;
  /** Per-blob transport deadline, including time spent in an adapter's queue. Defaults to 10 seconds. */
  requestTimeoutMs?: number;
  /** Initial exponential backoff (ms) for an unhealthy provider. Defaults to 1000 ms. */
  providerBackoffMs?: number;
  /** Maximum exponential backoff (ms) for an unhealthy provider. Defaults to 60000 ms. */
  providerMaxBackoffMs?: number;
  /** Injectable clock for deterministic backoff testing. */
  now?: () => number;
  /** FIPS is preferred whenever advertised. HTTP is used only if explicitly selected,
   * allowed as fallback, or the offer is an older HTTP-only publication. */
  transport?: 'fips' | 'http';
  allowHttpFallback?: boolean;
  /** Local/on-device Blossom base URLs tried FIRST before advertised FIPS/Blossom/HTTP providers. */
  localBlossomUrls?: string[];
  /** Optional per-request auth headers hook (e.g. Bearer, NIP-98, or BUD-01 kind-24242). */
  getHeaders?: AuthHeadersProvider;
  fetchFipsBlob?: (
    hash: string,
    providers: FipsProvider[],
    signal: AbortSignal,
  ) => Promise<Uint8Array | null>;
  /** Replaces all advertised providers; failures and misses never fall back to HTTP. */
  fetchBlob?: (hash: string, signal: AbortSignal) => Promise<Uint8Array | null>;
}

interface ProviderHealth {
  failures: number;
  backoffUntil: number;
}

/** Each failed provider attempt has already been counted by the standalone adapter. */
class ProviderFailures extends TypeError {}

async function boundedResponse(response: Response, signal?: AbortSignal) {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Blob HTTP ${response.status}`);
  }
  if (Number(response.headers.get('content-length')) > MAX_BLOB_BYTES) {
    await response.body.cancel().catch(() => {});
    throw new Error('Oversized blob');
  }
  const reader = response.body.getReader(),
    parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const r = await reader.read();
      if (r.done) break;
      length += r.value.length;
      if (length > MAX_BLOB_BYTES) throw new Error('Oversized blob');
      parts.push(r.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return bytes;
}

/** Standalone HTTP/Blossom/FIPS adapters; opaque napplets import HashtreeReader instead. */
export class HashtreeSource extends HashtreeReader {
  /** Most recent transport that successfully delivered a verified blob. */
  activeTransport?: HashtreeActiveTransport;
  private readonly localBlossomUrls: string[];
  private readonly localBlossomHealth = new Map<string, ProviderHealth>();
  private readonly blossomHealth = new Map<string, ProviderHealth>();
  private readonly httpHealth = new Map<string, ProviderHealth>();
  private readonly fipsHealth: ProviderHealth = { failures: 0, backoffUntil: 0 };
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private readonly getHeaders?: AuthHeadersProvider;

  constructor(
    url: string,
    tree: TreeOffer,
    api?: string,
    options: HashtreeSourceOptions = {},
  ) {
    if (options.transport !== undefined && !['fips', 'http'].includes(options.transport))
      throw new Error('Invalid Hashtree transport selection');
    const normalizedLocalBlossom =
      options.localBlossomUrls === undefined
        ? []
        : parseBlossomUrls(options.localBlossomUrls);
    // Only an explicitly supplied transport or local Blossom mirror can bypass
    // the advertised-provider requirement on the offer itself.
    super(
      url,
      parseTree(tree, tree.bytes, !!options.fetchBlob || normalizedLocalBlossom.length > 0),
      api,
      {
        ...options,
        fetchBlob:
          options.fetchBlob ??
          (async (hash, signal) => this.fetchFromProviders(hash, signal, options)),
      },
    );
    this.localBlossomUrls = normalizedLocalBlossom;
    this.backoffBaseMs = options.providerBackoffMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.providerMaxBackoffMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.now = options.now ?? Date.now;
    this.getHeaders = options.getHeaders;
  }

  addBlossomProviders(urls: string[]) {
    const normalized = parseBlossomUrls(urls);
    this.tree.blossom = [...new Set([...(this.tree.blossom ?? []), ...normalized])].slice(0, 8);
  }

  private getProviderHealth(
    healthMap: Map<string, ProviderHealth>,
    provider: string,
  ): ProviderHealth {
    let state = healthMap.get(provider);
    if (!state) {
      state = { failures: 0, backoffUntil: 0 };
      healthMap.set(provider, state);
    }
    return state;
  }

  private markMapSuccess(healthMap: Map<string, ProviderHealth>, provider: string) {
    const state = healthMap.get(provider);
    if (state) {
      state.failures = 0;
      state.backoffUntil = 0;
    }
  }

  private markMapFailure(healthMap: Map<string, ProviderHealth>, provider: string) {
    const state = this.getProviderHealth(healthMap, provider);
    state.failures++;
    const delay = Math.min(
      this.backoffMaxMs,
      this.backoffBaseMs * 2 ** (state.failures - 1),
    );
    state.backoffUntil = this.now() + delay;
  }

  private partitionProviders(
    providers: readonly string[],
    healthMap: Map<string, ProviderHealth>,
    now: number,
  ): { healthy: string[]; cooling: string[] } {
    const healthy: string[] = [];
    const cooling: string[] = [];
    for (const provider of providers) {
      const health = healthMap.get(provider);
      if (!health || health.backoffUntil <= now) healthy.push(provider);
      else cooling.push(provider);
    }
    cooling.sort(
      (a, b) =>
        (healthMap.get(a)?.backoffUntil ?? 0) -
        (healthMap.get(b)?.backoffUntil ?? 0),
    );
    return { healthy, cooling };
  }

  private markFipsSuccess() {
    this.fipsHealth.failures = 0;
    this.fipsHealth.backoffUntil = 0;
  }

  private markFipsFailure() {
    this.fipsHealth.failures++;
    if (this.fipsHealth.failures >= FIPS_FALLBACK_FAILURE_THRESHOLD) {
      const exponent = this.fipsHealth.failures - FIPS_FALLBACK_FAILURE_THRESHOLD;
      const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** exponent);
      this.fipsHealth.backoffUntil = this.now() + delay;
    }
  }

  private async fetchViaFips(
    hash: string,
    signal: AbortSignal,
    fetchFipsBlob?: (
      hash: string,
      providers: FipsProvider[],
      signal: AbortSignal,
    ) => Promise<Uint8Array | null>,
  ): Promise<Uint8Array> {
    if (!fetchFipsBlob || !this.tree.fips?.length)
      throw new Error('FIPS transport is unavailable for this map');
    const bytes = await fetchFipsBlob(hash, this.tree.fips, signal);
    if (!bytes) throw new Error('Blob unavailable');
    if (bytes.length > MAX_BLOB_BYTES) throw new Error('Oversized blob');
    if (!isVerifiedBlob(bytes, hash)) {
      if ((await sha256(bytes)) !== hash) throw new Error('Blob hash mismatch');
      markVerifiedBlob(bytes, hash);
    }
    this.markFipsSuccess();
    this.activeTransport = 'fips';
    return bytes;
  }

  private async fetchViaUrlProvider(
    provider: string,
    hash: string,
    signal: AbortSignal,
    healthMap: Map<string, ProviderHealth>,
    transport: 'local-blossom' | 'blossom' | 'http',
  ): Promise<Uint8Array> {
    const targetUrl = `${provider}/${hash}`;
    const extra = this.getHeaders
      ? await this.getHeaders(targetUrl, 'GET', hash)
      : undefined;
    signal.throwIfAborted();
    let headers: Headers | undefined;
    let hasExtraHeaders = false;
    if (extra) {
      headers = new Headers(extra);
      headers.forEach(() => {
        hasExtraHeaders = true;
      });
    }
    const bytes = await boundedResponse(
      await fetch(targetUrl, {
        signal,
        ...(hasExtraHeaders ? { headers } : {}),
        cache: hasExtraHeaders ? 'no-store' : 'force-cache',
        credentials: 'omit',
        redirect: 'error',
      }),
      signal,
    );
    if ((await sha256(bytes)) !== hash) throw new Error('Blob hash mismatch');
    markVerifiedBlob(bytes, hash);
    this.markMapSuccess(healthMap, provider);
    this.activeTransport = transport;
    return bytes;
  }

  private async fetchFromProviders(
    hash: string,
    signal: AbortSignal,
    options: {
      transport?: 'fips' | 'http';
      allowHttpFallback?: boolean;
      fetchFipsBlob?: (
        hash: string,
        providers: FipsProvider[],
        signal: AbortSignal,
      ) => Promise<Uint8Array | null>;
    },
  ): Promise<Uint8Array> {
    const preferFips =
      options.transport === 'fips' ||
      (options.transport !== 'http' && !!this.tree.fips?.length);
    const errors: string[] = [];
    const now = this.now();

    const localSet = new Set(this.localBlossomUrls);
    const localPartition = this.partitionProviders(
      this.localBlossomUrls,
      this.localBlossomHealth,
      now,
    );

    const canUseRemoteHttp = !preferFips || !!options.allowHttpFallback;
    const advertisedBlossom = canUseRemoteHttp
      ? (this.tree.blossom ?? []).filter((u) => !localSet.has(u))
      : [];
    const blossomSet = new Set(advertisedBlossom);
    const advertisedHttp = canUseRemoteHttp
      ? this.tree.providers.filter((u) => !localSet.has(u) && !blossomSet.has(u))
      : [];

    const blossomPartition = this.partitionProviders(
      advertisedBlossom,
      this.blossomHealth,
      now,
    );
    const httpPartition = this.partitionProviders(
      advertisedHttp,
      this.httpHealth,
      now,
    );

    let triedFips = false;
    const hasHealthyRemoteHttp =
      blossomPartition.healthy.length > 0 || httpPartition.healthy.length > 0;
    const fipsCooling =
      preferFips &&
      canUseRemoteHttp &&
      hasHealthyRemoteHttp &&
      this.fipsHealth.backoffUntil > now;

    const totalAttempts =
      localPartition.healthy.length +
      (preferFips && !fipsCooling ? 1 : 0) +
      blossomPartition.healthy.length +
      httpPartition.healthy.length +
      blossomPartition.cooling.length +
      httpPartition.cooling.length +
      (preferFips && fipsCooling ? 1 : 0) +
      localPartition.cooling.length;
    let remainingAttempts = totalAttempts;

    const runAttempt = async <T>(
      fn: (attemptSignal: AbortSignal) => Promise<T>,
      onFailure: () => void,
    ): Promise<{ ok: true; value: T } | { ok: false }> => {
      const candidatesLeft = remainingAttempts--;
      const deadlineMs = this.requestDeadlineMs(signal);
      let attemptTimer: ReturnType<typeof setTimeout> | undefined;
      let attemptAbort: AbortController | undefined;
      let attemptSignal = signal;
      // When fallback providers remain, cap an individual hanging attempt to a fair slice
      // of the remaining request budget so a blackhole primary enters backoff and fails over
      // instead of consuming the entire deadline.
      if (candidatesLeft > 1 && deadlineMs !== undefined) {
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        const sliceMs = Math.max(1, Math.floor(remainingMs / candidatesLeft));
        attemptAbort = new AbortController();
        attemptTimer = setTimeout(
          () =>
            attemptAbort!.abort(
              new DOMException('Hashtree provider attempt timed out', 'TimeoutError'),
            ),
          sliceMs,
        );
        if (typeof attemptTimer === 'object' && 'unref' in attemptTimer)
          attemptTimer.unref();
        attemptSignal = AbortSignal.any([signal, attemptAbort.signal]);
      }
      try {
        const value = await fn(attemptSignal);
        return { ok: true, value };
      } catch (error) {
        if (this.isCallerAborted(signal)) throw signal.reason;
        if (signal.aborted) {
          // Transport requestTimeoutMs fired: penalize the stalled provider so subsequent
          // blobs back off, without double-counting failovers (HashtreeReader counts it).
          if (this.isRequestTimedOut(signal)) onFailure();
          throw signal.reason;
        }
        onFailure();
        errors.push(String(error));
        this.failovers++;
        return { ok: false };
      } finally {
        if (attemptTimer !== undefined) clearTimeout(attemptTimer);
      }
    };

    // 1. Local/on-device Blossom mirrors are always tried FIRST when healthy.
    for (const provider of localPartition.healthy) {
      const outcome = await runAttempt(
        (attemptSignal) =>
          this.fetchViaUrlProvider(
            provider,
            hash,
            attemptSignal,
            this.localBlossomHealth,
            'local-blossom',
          ),
        () => this.markMapFailure(this.localBlossomHealth, provider),
      );
      if (outcome.ok) return outcome.value;
    }

    // 2. Advertised FIPS transport when preferred and healthy.
    if (preferFips && !fipsCooling) {
      triedFips = true;
      const outcome = await runAttempt(
        (attemptSignal) =>
          this.fetchViaFips(hash, attemptSignal, options.fetchFipsBlob),
        () => this.markFipsFailure(),
      );
      if (outcome.ok) return outcome.value;
    }

    // 3. Advertised Blossom & HTTP providers (healthy first, then cooling).
    if (canUseRemoteHttp) {
      for (const provider of blossomPartition.healthy) {
        const outcome = await runAttempt(
          (attemptSignal) =>
            this.fetchViaUrlProvider(
              provider,
              hash,
              attemptSignal,
              this.blossomHealth,
              'blossom',
            ),
          () => this.markMapFailure(this.blossomHealth, provider),
        );
        if (outcome.ok) return outcome.value;
      }
      for (const provider of httpPartition.healthy) {
        const outcome = await runAttempt(
          (attemptSignal) =>
            this.fetchViaUrlProvider(
              provider,
              hash,
              attemptSignal,
              this.httpHealth,
              'http',
            ),
          () => this.markMapFailure(this.httpHealth, provider),
        );
        if (outcome.ok) return outcome.value;
      }
      for (const provider of blossomPartition.cooling) {
        const outcome = await runAttempt(
          (attemptSignal) =>
            this.fetchViaUrlProvider(
              provider,
              hash,
              attemptSignal,
              this.blossomHealth,
              'blossom',
            ),
          () => this.markMapFailure(this.blossomHealth, provider),
        );
        if (outcome.ok) return outcome.value;
      }
      // All healthy HTTP providers failed (or none were healthy): try cooling HTTP
      // providers so transient failures never become a permanent negative cache.
      for (const provider of httpPartition.cooling) {
        const outcome = await runAttempt(
          (attemptSignal) =>
            this.fetchViaUrlProvider(
              provider,
              hash,
              attemptSignal,
              this.httpHealth,
              'http',
            ),
          () => this.markMapFailure(this.httpHealth, provider),
        );
        if (outcome.ok) return outcome.value;
      }
    }

    // 4. If FIPS was skipped due to backoff and every HTTP/Blossom fallback also failed, probe FIPS once.
    if (preferFips && !triedFips) {
      const outcome = await runAttempt(
        (attemptSignal) =>
          this.fetchViaFips(hash, attemptSignal, options.fetchFipsBlob),
        () => this.markFipsFailure(),
      );
      if (outcome.ok) return outcome.value;
    }

    // 5. Finally retry cooling local Blossom mirrors so transient local outages never stick.
    for (const provider of localPartition.cooling) {
      const outcome = await runAttempt(
        (attemptSignal) =>
          this.fetchViaUrlProvider(
            provider,
            hash,
            attemptSignal,
            this.localBlossomHealth,
            'local-blossom',
          ),
        () => this.markMapFailure(this.localBlossomHealth, provider),
      );
      if (outcome.ok) return outcome.value;
    }

    throw new ProviderFailures(
      `Hashtree network fetch failed (${errors.join('; ') || 'No provider for the selected Hashtree transport'})`,
    );
  }

  protected override recordBlobFailure(error: unknown) {
    if (!(error instanceof ProviderFailures)) super.recordBlobFailure(error);
  }
}
