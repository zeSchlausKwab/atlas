import { RemoteMemberSource } from "../../../packages/format/src/composition";
import {
  RemoteSource,
  type AtlasReader,
} from "../../../packages/format/src/reader";
import type { AuthHeadersProvider } from "../../../packages/format/src/http-source";
import {
  HashtreeSource,
  type HashtreeActiveTransport,
  type TreeOffer,
  type FipsProvider,
} from "../../../packages/hashtree/src/source";
import {
  BlossomRangeSource,
  normalizeBlossomUrl,
  openBestBlossomSource,
} from "../../../packages/hashtree/src/blossom";
import type { MapOffer } from "../../../packages/format/src/catalog";
import type { BlockStore } from "../../../packages/format/src/store";
import { RemoteOperations } from "../../../packages/operations/src/index";

export interface DeliveryChoice {
  transport: "fips" | "http";
  allowHttpFallback: boolean;
}
export const FIPS_DEFAULT: DeliveryChoice = {
  transport: "fips",
  allowHttpFallback: false,
};
export const WEB_DEFAULT: DeliveryChoice = {
  transport: "http",
  allowHttpFallback: false,
};
export const LOCAL_BLOSSOM_STORAGE_KEY = "atlas.localBlossomUrls";

const ACTIVE_TRANSPORT_LABELS: Record<HashtreeActiveTransport, string> = {
  "local-blossom": "Local Blossom",
  blossom: "Blossom",
  http: "HTTPS",
  fips: "FIPS",
};

let loadedRuntime:
  | Promise<typeof import("../../../packages/fips/src/client")>
  | undefined;
const runtime = () =>
  (loadedRuntime ??= import("../../../packages/fips/src/client"));
/** Purge releases the mesh and its queues before readers may reopen. HTTP-only
 * sessions do not load the FIPS runtime just to shut it down. */
export async function closeMapTransport() {
  const pending = loadedRuntime;
  loadedRuntime = undefined;
  if (pending) await (await pending).closeFipsClient();
}

/** Read user-configured local Blossom mirror URLs persisted in localStorage. */
export function getLocalBlossomUrls(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(LOCAL_BLOSSOM_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      try {
        const normalized = normalizeBlossomUrl(entry);
        if (!out.includes(normalized)) out.push(normalized);
      } catch {
        /* Ignore invalid persisted entries rather than breaking startup. */
      }
    }
    return out.slice(0, 8);
  } catch {
    return [];
  }
}

/** Validate, normalize, and persist local Blossom mirror URLs in localStorage. */
export function setLocalBlossomUrls(urls: readonly string[]): string[] {
  if (!Array.isArray(urls)) throw new Error("Invalid Blossom URL list.");
  const normalized: string[] = [];
  for (const raw of urls) {
    if (typeof raw !== "string") throw new Error("Invalid Blossom URL");
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const clean = normalizeBlossomUrl(trimmed);
    if (!normalized.includes(clean)) normalized.push(clean);
  }
  if (normalized.length > 8)
    throw new Error("At most 8 local Blossom URLs are supported.");
  if (typeof localStorage !== "undefined") {
    try {
      if (normalized.length) {
        localStorage.setItem(
          LOCAL_BLOSSOM_STORAGE_KEY,
          JSON.stringify(normalized),
        );
      } else {
        localStorage.removeItem(LOCAL_BLOSSOM_STORAGE_KEY);
      }
    } catch {
      /* Ignore storage quota/privacy restrictions; return validated list. */
    }
  }
  return normalized;
}

/** In-memory private map Bearer tokens keyed strictly by exact HTTP(S) origin.
 * Tokens are NEVER persisted to localStorage or URL query strings, and NEVER
 * attached to any origin other than the exact authorized origin. */
const privateOriginTokens = new Map<string, string>();
const privatePrefixTokens = new Map<
  string,
  Array<{ prefix: string; token: string }>
>();

function parseAuthorizedOrigin(originOrUrl: string): string {
  const base = typeof location !== "undefined" ? location.href : undefined;
  let parsed: URL;
  try {
    parsed = new URL(originOrUrl, base);
  } catch {
    throw new Error("Invalid private map origin.");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin === "null"
  )
    throw new Error("Private map auth tokens require an HTTP(S) origin.");
  return parsed.origin;
}

function normalizeScopePrefix(prefix: string): string {
  const clean = prefix.trim().replace(/\/+$/, "");
  if (!clean.startsWith("/")) return `/${clean}`;
  return clean;
}

export function setPrivateAuthToken(
  origin: string,
  token: string | undefined,
  scopePrefixes?: readonly string[],
) {
  const normalizedOrigin = parseAuthorizedOrigin(origin);
  const trimmed = token?.trim() ?? "";
  if (!trimmed) {
    privateOriginTokens.delete(normalizedOrigin);
    privatePrefixTokens.delete(normalizedOrigin);
    return;
  }
  if (/[\r\n]/.test(trimmed))
    throw new Error("Invalid private map access token.");
  privateOriginTokens.set(normalizedOrigin, trimmed);
  if (scopePrefixes?.length) {
    const existing = privatePrefixTokens.get(normalizedOrigin) ?? [];
    for (const rawPrefix of scopePrefixes) {
      if (!rawPrefix) continue;
      const prefix = normalizeScopePrefix(rawPrefix);
      const idx = existing.findIndex((entry) => entry.prefix === prefix);
      if (idx >= 0) existing[idx] = { prefix, token: trimmed };
      else existing.push({ prefix, token: trimmed });
    }
    existing.sort((a, b) => b.prefix.length - a.prefix.length);
    privatePrefixTokens.set(normalizedOrigin, existing);
  }
}

export function clearPrivateAuthTokens() {
  privateOriginTokens.clear();
  privatePrefixTokens.clear();
}

export function getPrivateAuthHeaders(
  url: string,
): Record<string, string> | undefined {
  if (privateOriginTokens.size === 0 && privatePrefixTokens.size === 0)
    return undefined;
  const base = typeof location !== "undefined" ? location.href : undefined;
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin === "null"
  )
    return undefined;
  const scoped = privatePrefixTokens.get(parsed.origin);
  if (scoped) {
    for (const entry of scoped) {
      if (
        parsed.pathname === entry.prefix ||
        parsed.pathname.startsWith(`${entry.prefix}/`) ||
        parsed.pathname.startsWith(`${entry.prefix}.`)
      ) {
        return { Authorization: `Bearer ${entry.token}` };
      }
    }
  }
  const token = privateOriginTokens.get(parsed.origin);
  if (!token) return undefined;
  return { Authorization: `Bearer ${token}` };
}

const sourcePolicies = new WeakMap<RemoteSource, DeliveryChoice>();
export const sourceDelivery = (source: RemoteSource) =>
  sourcePolicies.get(source) ?? FIPS_DEFAULT;

export function formatTransportError(
  message: string,
  transport: "fips" | "http",
): { text: string; suggestHttps: boolean } {
  const isFipsFetchFailure =
    /Hashtree network fetch failed|TCP\/FIPS blob availability is uncertain|No provider for the selected Hashtree transport|FIPS peer .* unavailable/i.test(
      message,
    );
  if (transport === "fips" && isFipsFetchFailure) {
    return {
      text: "Native FIPS mesh streaming (atlas-peer) is for native apps like Earthly Mobile via npub. Web browsers inspect and stream .atlas maps over classic HTTPS.",
      suggestHttps: true,
    };
  }
  return { text: message, suggestHttps: false };
}

export function deliveryChoice(
  query: URLSearchParams,
  configured?: string,
): DeliveryChoice {
  const transport = query.get("transport") ?? configured ?? "http";
  if (transport !== "fips" && transport !== "http")
    throw new Error("Choose FIPS or HTTP delivery.");
  return {
    transport,
    allowHttpFallback:
      transport === "fips" && query.get("httpFallback") === "1",
  };
}

export function isFipsOnlyOffer(tree: TreeOffer): boolean {
  return (
    !tree.providers.length &&
    !tree.blossom?.length &&
    Boolean(tree.fips?.length)
  );
}

export function effectiveDelivery(
  tree: TreeOffer,
  choice: DeliveryChoice,
): DeliveryChoice {
  if (choice.transport === "http" && isFipsOnlyOffer(tree)) {
    return { transport: "fips", allowHttpFallback: false };
  }
  return { ...choice };
}

export function deliveryLabel(
  tree: TreeOffer,
  choice: DeliveryChoice,
  source?: { activeTransport?: HashtreeActiveTransport } | null,
) {
  if (source?.activeTransport) {
    return ACTIVE_TRANSPORT_LABELS[source.activeTransport];
  }
  const effective = effectiveDelivery(tree, choice);
  if (choice.transport === "http") {
    if (effective.transport === "fips") return "FIPS · FIPS-only offer";
    if (getLocalBlossomUrls().length > 0)
      return "Local Blossom · HTTPS fallback";
    if (tree.blossom?.length) return "Blossom · HTTPS";
    return "HTTPS";
  }
  if (!tree.fips?.length)
    return choice.allowHttpFallback
      ? "HTTP fallback · explicitly allowed"
      : "FIPS unavailable · this offer only advertises HTTP";
  return `FIPS${choice.allowHttpFallback ? " · HTTP fallback allowed" : " · no HTTP fallback"}`;
}

const fetchFipsBlob = async (
  hash: string,
  providers: FipsProvider[],
  signal: AbortSignal,
) => {
  const { getFipsClient } = await runtime();
  signal.throwIfAborted();
  return getFipsClient().fetchBlob(hash, providers, signal);
};

export interface MapSourceOptions {
  store?: BlockStore;
  offline?: () => boolean;
  localBlossomUrls?: string[];
  getHeaders?: AuthHeadersProvider;
  probeTimeoutMs?: number;
  signal?: AbortSignal;
}

/** One transport policy is shared by display, analysis, routing and export reads. */
export function mapSource(
  offer: MapOffer,
  choice: DeliveryChoice = FIPS_DEFAULT,
  options: MapSourceOptions = {},
): HashtreeSource {
  if (!offer.hashtree)
    throw new Error("This map has no published Hashtree revision.");
  const effective = effectiveDelivery(offer.hashtree, choice);
  const localBlossomUrls = options.localBlossomUrls ?? getLocalBlossomUrls();
  const getHeaders: AuthHeadersProvider =
    options.getHeaders ?? ((url) => getPrivateAuthHeaders(url));
  const source = new HashtreeSource(offer.url, offer.hashtree, offer.api, {
    ...options,
    ...effective,
    localBlossomUrls: localBlossomUrls.length ? localBlossomUrls : undefined,
    getHeaders,
    requestTimeoutMs: effective.transport === "fips" ? 20 * 60_000 : 10_000,
    fetchFipsBlob,
  });
  sourcePolicies.set(source, effective);
  return source;
}

/** Open the highest-priority verified source: probes Mode A whole-file Blossom Range
 * when `fileHash` + local/advertised Blossom mirrors are configured, otherwise uses
 * Mode B `HashtreeSource` with local Blossom prioritized first. */
export async function openMapSource(
  offer: MapOffer,
  choice: DeliveryChoice = WEB_DEFAULT,
  options: MapSourceOptions = {},
): Promise<HashtreeSource | BlossomRangeSource> {
  if (!offer.hashtree)
    throw new Error("This map has no published Hashtree revision.");
  const effective = effectiveDelivery(offer.hashtree, choice);
  const localBlossomUrls = options.localBlossomUrls ?? getLocalBlossomUrls();
  const canTryBlossomRange =
    Boolean(offer.hashtree.fileHash) &&
    !options.offline?.() &&
    (localBlossomUrls.length > 0 ||
      (effective.transport === "http" && Boolean(offer.hashtree.blossom?.length)));
  if (!canTryBlossomRange) {
    return mapSource(offer, choice, { ...options, localBlossomUrls });
  }
  const getHeaders: AuthHeadersProvider =
    options.getHeaders ?? ((url) => getPrivateAuthHeaders(url));
  const best = await openBestBlossomSource(offer, {
    ...options,
    ...effective,
    localBlossomUrls: localBlossomUrls.length ? localBlossomUrls : undefined,
    getHeaders,
    requestTimeoutMs: effective.transport === "fips" ? 20 * 60_000 : 10_000,
    probeTimeoutMs: options.probeTimeoutMs ?? 1500,
    fetchFipsBlob,
  });
  sourcePolicies.set(best.source, effective);
  return best.source;
}

export type FipsRequest = (
  provider: FipsProvider,
  request: {
    root: string;
    path: string;
    method: "GET" | "POST";
    body?: unknown;
  },
  signal: AbortSignal,
) => Promise<{
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  bytes?: Uint8Array;
}>;
/** Each RPC stays on one provider. Replaying a call elsewhere could repeat
 * stateful workspace work, including when its response was lost in transit. */
export function fipsOperationRequest(tree: TreeOffer, request?: FipsRequest) {
  // Workspace/result handles belong to this host, not every mirror of the root.
  const selected = tree.fips?.find((p) => p.rpcPort !== undefined);
  const provider = selected ? structuredClone(selected) : undefined;
  const root = tree.root;
  return async (path: string, init: RequestInit = {}): Promise<Response> => {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(10 * 60_000)])
      : AbortSignal.timeout(10 * 60_000);
    signal.throwIfAborted();
    const method = init.method ?? "GET";
    if (method !== "GET" && method !== "POST")
      throw new Error("Unsupported FIPS operation method");
    if (!provider)
      throw new Error(
        "This provider does not advertise server tools over FIPS. Use This device.",
      );
    if (
      !tree.fips?.some(
        (p) => p.peerId === provider.peerId && p.rpcPort === provider.rpcPort,
      )
    )
      throw new Error(
        "The server tools provider was withdrawn. Reopen the map to start a new server workspace.",
      );
    const invoke =
      request ??
      (async (...args: Parameters<FipsRequest>) => {
        const { getFipsClient } = await runtime();
        args[2].throwIfAborted();
        return getFipsClient().request(...args);
      });
    const result = await invoke(
      provider,
      {
        root,
        path,
        method,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      },
      signal,
    );
    signal.throwIfAborted();
    const headers = new Headers(result.headers);
    if (!headers.has("Content-Type"))
      headers.set(
        "Content-Type",
        result.bytes ? "application/octet-stream" : "application/json",
      );
    return new Response(
      result.bytes
        ? new Uint8Array(result.bytes)
        : JSON.stringify(result.body ?? null),
      { status: result.status, headers },
    );
  };
}
export function remoteForSource(
  source: HashtreeSource | BlossomRangeSource,
  snapshot: string,
  choice: DeliveryChoice,
  prefix = "",
) {
  if (
    source instanceof HashtreeSource &&
    choice.transport === "fips" &&
    source.tree.fips?.some((p) => p.rpcPort !== undefined)
  ) {
    const request = fipsOperationRequest(source.tree);
    return new RemoteOperations(source.url, snapshot, (path, init) =>
      request(prefix + path, init),
    );
  }
  if (choice.transport === "http" && source.apiUrl)
    return new RemoteOperations(source.apiUrl + prefix, snapshot, {
      getHeaders: (url) => getPrivateAuthHeaders(url),
    });
  // HTTP fallback is a data-read permission, not consent to execute remote tools elsewhere.
  return undefined;
}

/** The same operation endpoint for tool panels and Chat. */
export function remoteForReader(reader: AtlasReader) {
  const source = reader.source,
    snapshot = reader.index.manifest.snapshot;
  if (source instanceof HashtreeSource || source instanceof BlossomRangeSource)
    return remoteForSource(source, snapshot, sourceDelivery(source));
  if (
    source instanceof RemoteMemberSource &&
    (source.parent.source instanceof HashtreeSource ||
      source.parent.source instanceof BlossomRangeSource)
  )
    return remoteForSource(
      source.parent.source,
      snapshot,
      sourceDelivery(source.parent.source),
      `/members/${source.member.id}`,
    );
  if (source instanceof RemoteSource && /^https?:/.test(source.url))
    return new RemoteOperations(
      source.apiUrl ?? source.url.replace(/\.atlas(?:\?.*)?$/, "/api"),
      snapshot,
      { getHeaders: (url) => getPrivateAuthHeaders(url) },
    );
  return undefined;
}
