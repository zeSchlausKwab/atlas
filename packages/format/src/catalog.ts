import { validateTransportMetadata } from "./routing-contract";
import { validateRasters } from "./raster";
import { MAP_LAYERS, type Manifest } from "./index";
import { httpUrl, mapReference } from "./urls";
export { httpUrl, mapReference } from "./urls";

const HASH = /^[a-f0-9]{64}$/;
const MAX_TREE_BLOB_BYTES = 2 * 1024 * 1024;

export interface FipsProvider {
  /** Compressed transport public key; distinct from the Nostr publisher key. */
  peerId: string;
  seedUrls: string[];
  /** Standard Hashtree TCP/FIPS service when omitted. */
  servicePort?: number;
  /** Absent means that this provider does not advertise server operations. */
  rpcPort?: number;
}

export interface TreeOffer {
  version: 1;
  root: string;
  bytes: number;
  chunkBytes: number;
  providers: string[];
  fips?: FipsProvider[];
  /** Whole-file SHA-256 of the `.atlas` archive (64 lowercase hex), for Blossom Mode A Range reads. */
  fileHash?: string;
  /** Advertised Blossom BUD-01 base URLs (up to 8 normalized URLs). */
  blossom?: string[];
}

function normalizeBlossomBaseUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid Blossom URL");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) throw new Error("Invalid Blossom URL");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error("Invalid Blossom URL");
  }
  if (u.username || u.password || u.hash || u.search || !u.hostname)
    throw new Error("Invalid Blossom URL");
  if (u.protocol === "http:") {
    const host = u.hostname.toLowerCase();
    if (
      host !== "127.0.0.1" &&
      host !== "localhost" &&
      host !== "[::1]" &&
      host !== "::1"
    )
      throw new Error(
        "Blossom HTTP URLs are only allowed on loopback (127.0.0.1, localhost, [::1])",
      );
  } else if (u.protocol !== "https:") {
    throw new Error("Invalid Blossom URL");
  }
  return u.href.replace(/\/+$/, "");
}

function parseBlossomProviders(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8)
    throw new Error("Invalid Blossom providers");
  return [...new Set(value.map((entry) => normalizeBlossomBaseUrl(entry)))];
}

function parseFipsProviders(value: unknown): FipsProvider[] {
  if (!Array.isArray(value) || value.length > 8)
    throw new Error("Invalid FIPS providers");
  const port = (v: unknown): number => {
    if (!Number.isInteger(v) || Number(v) < 1 || Number(v) > 65535)
      throw new Error("Invalid FIPS service port");
    return v as number;
  };
  const providers: FipsProvider[] = [];
  for (const raw of value) {
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.peerId !== "string" ||
      !/^(02|03)[a-f0-9]{64}$/.test(raw.peerId) ||
      !Array.isArray(raw.seedUrls) ||
      !raw.seedUrls.length ||
      raw.seedUrls.length > 8
    )
      throw new Error("Invalid FIPS provider");
    const seedUrls = [
      ...new Set<string>(
        raw.seedUrls.map((seed: unknown) => {
          if (typeof seed !== "string" || seed.length > 2048)
            throw new Error("Invalid FIPS seed URL");
          const u = new URL(seed);
          if (
            !["ws:", "wss:"].includes(u.protocol) ||
            u.username ||
            u.password ||
            u.hash
          )
            throw new Error("Invalid FIPS seed URL");
          return u.href;
        }),
      ),
    ];
    const provider: FipsProvider = {
      peerId: raw.peerId,
      seedUrls,
      servicePort: raw.servicePort === undefined ? 39018 : port(raw.servicePort),
      ...(raw.rpcPort !== undefined ? { rpcPort: port(raw.rpcPort) } : {}),
    };
    const existing = providers.find(
      (p) =>
        p.peerId === provider.peerId &&
        p.servicePort === provider.servicePort &&
        p.rpcPort === provider.rpcPort,
    );
    if (existing) {
      existing.seedUrls = [...new Set([...existing.seedUrls, ...seedUrls])].slice(
        0,
        8,
      );
    } else providers.push(provider);
  }
  return providers;
}

/** Self-contained Hashtree offer validation (no upward import into packages/hashtree). */
export function parseTreeOffer(
  value: unknown,
  bytes: number,
  allowNoProviders = false,
): TreeOffer {
  const v = value as TreeOffer;
  if (
    !v ||
    v.version !== 1 ||
    !HASH.test(v.root) ||
    v.bytes !== bytes ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    !Number.isInteger(v.chunkBytes) ||
    v.chunkBytes < 16384 ||
    v.chunkBytes > MAX_TREE_BLOB_BYTES ||
    !Array.isArray(v.providers) ||
    v.providers.length > 8
  )
    throw new Error("Invalid Hashtree offer");
  if (
    v.fileHash !== undefined &&
    (typeof v.fileHash !== "string" || !HASH.test(v.fileHash))
  )
    throw new Error("Invalid Hashtree fileHash");
  const fips = v.fips === undefined ? undefined : parseFipsProviders(v.fips);
  const blossom =
    v.blossom === undefined ? undefined : parseBlossomProviders(v.blossom);
  if (
    !allowNoProviders &&
    !v.providers.length &&
    !fips?.length &&
    !blossom?.length
  )
    throw new Error("Invalid Hashtree offer");
  return {
    version: 1,
    root: v.root,
    bytes,
    chunkBytes: v.chunkBytes,
    providers: [
      ...new Set(v.providers.map((p) => httpUrl(p).replace(/\/$/, ""))),
    ],
    ...(fips?.length ? { fips } : {}),
    ...(v.fileHash !== undefined ? { fileHash: v.fileHash } : {}),
    ...(blossom?.length ? { blossom } : {}),
  };
}

export interface MapOffer {
  id: string;
  url: string;
  api?: string;
  bytes: number;
  manifest: Manifest;
  hashtree?: TreeOffer;
}

/** Offers are discovery hints. The reader validates the actual package, and its
 * snapshot must agree before a catalog offer can participate in a composition. */
export function parseCatalog(value: unknown, base: string): MapOffer[] {
  const maps = (value as { maps?: unknown })?.maps;
  if (!Array.isArray(maps) || maps.length > 1000)
    throw new Error("Invalid Atlas catalog");
  const seen = new Set<string>();
  return maps.map((m) => {
    const f = m?.manifest;
    if (
      !m ||
      typeof m.id !== "string" ||
      typeof m.url !== "string" ||
      (m.api !== undefined && typeof m.api !== "string") ||
      !Number.isSafeInteger(m.bytes) ||
      m.bytes <= 0 ||
      !f ||
      typeof f.name !== "string" ||
      !/^[a-f0-9]{64}$/.test(f.snapshot) ||
      !Array.isArray(f.bounds) ||
      f.bounds.length !== 4 ||
      !f.bounds.every(Number.isFinite) ||
      f.bounds[0] >= f.bounds[2] ||
      f.bounds[1] >= f.bounds[3] ||
      f.bounds[0] < -180 ||
      f.bounds[2] > 180 ||
      f.bounds[1] < -90 ||
      f.bounds[3] > 90 ||
      !Number.isInteger(f.minZoom) ||
      !Number.isInteger(f.maxZoom) ||
      f.minZoom < 0 ||
      f.maxZoom > 18 ||
      f.minZoom > f.maxZoom ||
      !Array.isArray(f.capabilities) ||
      !f.capabilities.every((s: unknown) => typeof s === "string") ||
      (f.tileLayers !== undefined &&
        (!Array.isArray(f.tileLayers) ||
          !f.tileLayers.every((s: unknown) => MAP_LAYERS.includes(s as never))))
    )
      throw new Error("Invalid map offer in catalog");
    validateRasters(f.rasters);
    validateTransportMetadata(f.transport, f.capabilities);
    const hashtree = m.hashtree
      ? parseTreeOffer(m.hashtree, m.bytes)
      : undefined;
    const url = mapReference(m.url, base, hashtree?.root);
    if (url.startsWith("htree:") && !hashtree)
      throw new Error(
        "Content-addressed map offers require a Hashtree descriptor",
      );
    if (seen.has(url)) throw new Error("Duplicate map URL in catalog");
    seen.add(url);
    return {
      id: m.id,
      url,
      ...(m.api !== undefined ? { api: httpUrl(m.api, base) } : {}),
      bytes: m.bytes,
      manifest: f,
      ...(hashtree ? { hashtree } : {}),
    };
  });
}
