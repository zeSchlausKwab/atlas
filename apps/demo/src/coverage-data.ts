import { nip19 } from "nostr-tools";
import { Relay } from "nostr-tools/relay";
import { verifyEvent, type Event as NostrEvent } from "nostr-tools/pure";
import { parseCatalog, type MapOffer } from "../../../packages/format/src/catalog";
import {
  MAP_KIND,
  parseAnnouncement,
  type AnnouncementMeta,
} from "../../../packages/hashtree/src/announcement";
import {
  CONTINENTS,
  Z5_INHABITED_CELLS,
  Z5_LAND_CELL_MAP,
  z5LandMaskSummary,
  type ContinentId,
  type Z5LandCell,
} from "../../../packages/provisioning/src/z5-land-mask";
import type { GatheredOfferInput } from "../../../packages/hashtree/src/shard-gatherer";

/** Pure Nostr-first discovery: zero hardcoded HTTP map servers by default. */
export const DEFAULT_CATALOG_URLS: readonly string[] = [];

export const DEFAULT_NOSTR_RELAYS = [
  "wss://relay.primal.net/",
  "wss://relay.snort.social/",
  "wss://relay.earthly.city/",
] as const;

export type TransportKind = "dual-stack" | "https-only" | "fips-only";
export type TransportFilter = "all" | "https" | "fips" | "dual-stack";

export type CapabilityId =
  | "geometry"
  | "buildings-3d"
  | "routing"
  | "search"
  | "ocean"
  | "boundaries"
  | "ai-scene"
  | "terrain"
  | "pois";

export type CapabilityFilter = "all" | CapabilityId;

export interface CapabilityMeta {
  id: CapabilityId;
  label: string;
  short: string;
  description: string;
}

export const CAPABILITIES: readonly CapabilityMeta[] = [
  {
    id: "geometry",
    label: "Geometry (TIL3)",
    short: "TIL3",
    description: "Vector display tiles (roads, land, water, railways)",
  },
  {
    id: "buildings-3d",
    label: "3D Buildings",
    short: "3D",
    description: "Extruded building footprints with heights",
  },
  {
    id: "routing",
    label: "Routing (RCL4)",
    short: "RCL4",
    description: "Offline turn-by-turn transport routing graphs",
  },
  {
    id: "search",
    label: "Search / Geocode",
    short: "Search",
    description: "Offline address, street, and place geocoding",
  },
  {
    id: "ocean",
    label: "Ocean (OSL1)",
    short: "OSL1",
    description: "Adaptive ocean fill & crisp coastlines",
  },
  {
    id: "boundaries",
    label: "Boundaries",
    short: "Admin",
    description: "Administrative borders & hierarchy",
  },
  {
    id: "ai-scene",
    label: "AI Scene",
    short: "AI",
    description: "Structured spatial feature & AI scene indices",
  },
  {
    id: "terrain",
    label: "Terrain (DEM1)",
    short: "DEM1",
    description: "Digital elevation / contour terrain blocks",
  },
  {
    id: "pois",
    label: "POIs & Peaks",
    short: "POI",
    description: "Points of interest, summits, and gazetteer records",
  },
] as const;

export interface ObservedProfile {
  pubkeyHex: string;
  npub: string;
  name?: string;
  description?: string;
  website?: string;
  region?: string;
  image?: string;
}

export interface RawObservedOffer {
  /** Publisher Nostr pubkey (64-char hex). */
  pubkeyHex: string;
  /** Event/source timestamp in unix seconds. */
  createdAt: number;
  /** Validated Atlas MapOffer. */
  offer: MapOffer;
  /** Optional Nostr announcement metadata. */
  meta?: AnnouncementMeta;
  /** Source feed label (e.g. `"catalog:atlas.earthly.city"` or `"relay:wss://..."`). */
  via: string;
  /** Optional raw family-root tags from `kind:30064`. */
  familyRootCount?: number;
}

export interface NormalizedOffer {
  key: string;
  mapId: string;
  name: string;
  shard?: string;
  isGlobalBasemap: boolean;
  pubkeyHex: string;
  npub: string;
  bytes: number;
  rootHash?: string;
  snapshot: string;
  minZoom: number;
  maxZoom: number;
  sourceDate?: string;
  hasHttps: boolean;
  httpsProviders: string[];
  hasFips: boolean;
  hasDirectFipsUdp: boolean;
  nativePeerNpub?: string;
  fipsAddr?: string;
  transport: TransportKind;
  capabilities: CapabilityId[];
  rawCapabilities: string[];
  familyRootCount: number;
  createdAt: number;
  via: string[];
  offer: MapOffer;
}

export interface CellHosterEntry {
  pubkeyHex: string;
  npub: string;
  name: string;
  region?: string;
  website?: string;
  mapId: string;
  mapName: string;
  bytes: number;
  rootHash?: string;
  snapshot: string;
  minZoom: number;
  maxZoom: number;
  sourceDate?: string;
  hasHttps: boolean;
  httpsProviders: string[];
  hasFips: boolean;
  hasDirectFipsUdp: boolean;
  nativePeerNpub?: string;
  fipsAddr?: string;
  transport: TransportKind;
  capabilities: CapabilityId[];
  familyRootCount: number;
  offer: MapOffer;
}

export interface CoverageCellState {
  cell: Z5LandCell;
  hosters: CellHosterEntry[];
  hosterCount: number;
  tier: "gap" | "fragile" | "growing" | "healthy";
  hasHttps: boolean;
  hasFips: boolean;
  hasDirectFipsUdp: boolean;
  transport: TransportKind | "gap";
  capabilities: CapabilityId[];
  uniqueBytes: number;
  replicatedBytes: number;
  identicalRootMatch: boolean;
  sourceDates: string[];
}

export interface ContributorSummary {
  pubkeyHex: string;
  npub: string;
  name: string;
  description?: string;
  website?: string;
  region?: string;
  shardCount: number;
  basemapCount: number;
  totalMaps: number;
  hostedBytes: number;
  httpsBytes: number;
  fipsBytes: number;
  hasHttps: boolean;
  hasFips: boolean;
  hasDirectFipsUdp: boolean;
  transport: TransportKind;
  nativePeerNpubs: string[];
  fipsAddrs: string[];
  httpsOrigins: string[];
  capabilities: CapabilityId[];
  continents: ContinentId[];
}

export interface ContinentCoverageSummary {
  id: ContinentId;
  label: string;
  totalCells: number;
  coveredCells: number;
  httpsCells: number;
  fipsCells: number;
  dualStackCells: number;
  uniqueBytes: number;
  estimatedGeometryBytes: number;
}

export interface FeedStatus {
  id: string;
  label: string;
  kind: "catalog" | "relay";
  state: "ok" | "error" | "timeout";
  latencyMs: number;
  offersCount: number;
  error?: string;
}

export interface NetworkCoverageSnapshot {
  updatedAt: string;
  feeds: FeedStatus[];
  cells: CoverageCellState[];
  cellByShard: Map<string, CoverageCellState>;
  basemaps: NormalizedOffer[];
  regionalPackages: NormalizedOffer[];
  contributors: ContributorSummary[];
  continents: ContinentCoverageSummary[];
  /** All HTTPS-streamable offers (canonical z5 + basemaps) ready for browser CompositionMap. */
  streamableHttpsOffers: NormalizedOffer[];
  /** Every deduplicated offer across ALL contributors for multi-origin GlobalShardGatherer. */
  gatheredInputs: GatheredOfferInput[];
  totals: {
    totalInhabitedCells: number;
    coveredCells: number;
    uncoveredCells: number;
    coveragePercent: number;
    fragileCells: number;
    growingCells: number;
    healthyCells: number;
    httpsCoveredCells: number;
    fipsCoveredCells: number;
    dualStackCells: number;
    httpsOnlyCells: number;
    fipsOnlyCells: number;
    /** Unique deduplicated map payload across covered z5 cells + basemaps. */
    uniqueBytes: number;
    /** Sum of all hosted bytes across every contributor node. */
    replicatedBytes: number;
    /** Unique bytes accessible over Public HTTPS. */
    publicHttpsUniqueBytes: number;
    /** Total hosted bytes exposed over Public HTTPS. */
    publicHttpsHostedBytes: number;
    /** Unique bytes accessible over Native FIPS. */
    nativeFipsUniqueBytes: number;
    /** Total hosted bytes exposed over Native FIPS. */
    nativeFipsHostedBytes: number;
    /** Estimated global inhabited z5 geometry baseline (~190 GiB). */
    estimatedPlanetGeometryBytes: number;
    contributorCount: number;
    totalOffers: number;
    capabilityCellCounts: Record<CapabilityId, number>;
  };
}

const Z5_IN_TEXT_RE = /\bz5\/(\d{1,2})\/(\d{1,2})\b/i;
const Z5_TAG_RE = /^atlas-z5-(\d{1,2})-(\d{1,2})$/i;

export function safeNpub(pubkeyHex: string): string {
  try {
    if (/^[0-9a-f]{64}$/i.test(pubkeyHex)) {
      return nip19.npubEncode(pubkeyHex.toLowerCase());
    }
  } catch {
    /* ignore */
  }
  return pubkeyHex;
}

export function shortNpub(npub: string): string {
  if (npub.length <= 18) return npub;
  return `${npub.slice(0, 11)}…${npub.slice(-6)}`;
}

/** True iff URL is a public browser-reachable `https://` endpoint (not LAN/loopback). */
export function isPublicHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host === "::1" ||
      host === "[::1]"
    ) {
      return false;
    }
    const m172 = /^172\.(\d{1,3})\./.exec(host);
    if (m172) {
      const second = Number(m172[1]);
      if (second >= 16 && second <= 31) return false;
    }
    return host.includes(".");
  } catch {
    return false;
  }
}

/** Extract canonical `z5/<x>/<y>` shard ID from manifest, tags, or map title. */
export function extractCanonicalShard(
  offer: MapOffer,
  meta?: AnnouncementMeta,
): string | undefined {
  const manifestShard = (offer.manifest as { shard?: unknown }).shard;
  if (typeof manifestShard === "string" && Z5_LAND_CELL_MAP.has(manifestShard)) {
    return manifestShard;
  }
  if (meta?.z5Tiles && meta.z5Tiles.length === 1) {
    const m = Z5_TAG_RE.exec(meta.z5Tiles[0]!);
    if (m) {
      const candidate = `z5/${Number(m[1])}/${Number(m[2])}`;
      if (Z5_LAND_CELL_MAP.has(candidate)) return candidate;
    }
  }
  const nameMatch = Z5_IN_TEXT_RE.exec(offer.manifest.name ?? "");
  if (nameMatch) {
    const candidate = `z5/${Number(nameMatch[1])}/${Number(nameMatch[2])}`;
    if (Z5_LAND_CELL_MAP.has(candidate)) return candidate;
  }
  const idMatch = Z5_IN_TEXT_RE.exec(offer.id ?? "");
  if (idMatch) {
    const candidate = `z5/${Number(idMatch[1])}/${Number(idMatch[2])}`;
    if (Z5_LAND_CELL_MAP.has(candidate)) return candidate;
  }
  return undefined;
}

/** Normalize Atlas manifest + Nostr `cap` strings into clean capability IDs. */
export function normalizeCapabilities(
  offer: MapOffer,
  meta?: AnnouncementMeta,
): CapabilityId[] {
  const raw = new Set<string>();
  for (const c of offer.manifest.capabilities ?? []) raw.add(c.toLowerCase());
  for (const c of meta?.capabilities ?? []) raw.add(c.toLowerCase());

  const out = new Set<CapabilityId>();
  const hasAny = (...needles: string[]) =>
    [...raw].some((c) => needles.some((n) => c === n || c.startsWith(`${n}:`)));

  if (
    hasAny("vector-rendering", "geometry", "tiles", "tile") ||
    (offer.manifest.tileLayers?.length ?? 0) > 0
  ) {
    out.add("geometry");
  }
  if (
    hasAny("building-heights", "tile:buildings", "buildings-3d") ||
    Boolean(offer.manifest.buildingHeights)
  ) {
    out.add("buildings-3d");
  }
  if (
    hasAny("transport-routing", "routing", "route", "rcl4") ||
    (((offer.manifest as { routing?: { modes?: unknown[] } }).routing?.modes
      ?.length ?? 0) > 0)
  ) {
    out.add("routing");
  }
  if (
    hasAny("location-search", "reverse-street", "search", "geocoding", "geocode")
  ) {
    out.add("search");
  }
  if (hasAny("ocean-basemap", "ocean-fill", "ocean", "osl1")) {
    out.add("ocean");
  }
  if (
    hasAny(
      "administrative-boundaries",
      "boundary-rendering",
      "boundaries",
      "admin-boundaries",
    )
  ) {
    out.add("boundaries");
  }
  if (
    hasAny("ai-scene", "feature-extraction", "spatial-analysis", "query") ||
    (offer.manifest.featureKinds?.length ?? 0) > 0
  ) {
    out.add("ai-scene");
  }
  if (hasAny("terrain", "dem", "dem1", "elevation", "contours")) {
    out.add("terrain");
  }
  if (
    hasAny("peak-query", "poi-query", "pois", "knowledge", "tile:peaks") ||
    (offer.manifest.peaks ?? 0) > 0
  ) {
    out.add("pois");
  }

  return CAPABILITIES.map((c) => c.id).filter((id) => out.has(id));
}

export function classifyTransport(
  hasHttps: boolean,
  hasFips: boolean,
): TransportKind {
  if (hasHttps && hasFips) return "dual-stack";
  if (hasHttps) return "https-only";
  return "fips-only";
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unit]}`;
}

export function formatGib(bytes: number, decimals = 1): string {
  const gib = bytes / (1024 * 1024 * 1024);
  return `${gib.toFixed(decimals)} GiB`;
}

/**
 * Pure aggregation engine: merges raw observations from HTTPS catalogs and
 * Schnorr-verified Nostr `kind:30064` announcements into a rich network snapshot.
 */
export function buildNetworkCoverage(
  rawOffers: readonly RawObservedOffer[],
  profiles: ReadonlyMap<string, ObservedProfile>,
  feeds: readonly FeedStatus[],
  updatedAt = new Date().toISOString(),
): NetworkCoverageSnapshot {
  // 1. Deduplicate by (pubkeyHex, mapId || shard || rootHash) keeping freshest
  //    metadata while merging transport endpoints across catalog + relays!
  const merged = new Map<string, NormalizedOffer>();

  for (const raw of rawOffers) {
    const pubkeyHex = raw.pubkeyHex.toLowerCase();
    const npub = safeNpub(pubkeyHex);
    const offer = raw.offer;
    const shard = extractCanonicalShard(offer, raw.meta);
    const isGlobalBasemap =
      !shard &&
      (Boolean(raw.meta?.global) ||
        offer.manifest.capabilities.includes("ocean-basemap") ||
        offer.manifest.capabilities.includes("bundled-overview") ||
        offer.manifest.maxZoom <= 6);

    const rootHash = offer.hashtree?.root;
    const dedupeKey = `${pubkeyHex}::${shard ?? offer.id ?? rootHash ?? offer.manifest.name}`;

    const httpsProviders = [
      ...new Set(
        (offer.hashtree?.providers ?? []).filter((p) => isPublicHttpsUrl(p)),
      ),
    ];
    const blossomProviders = [
      ...new Set(
        (offer.hashtree?.blossom ?? []).filter((p) => isPublicHttpsUrl(p)),
      ),
    ];
    if (
      httpsProviders.length === 0 &&
      blossomProviders.length === 0 &&
      isPublicHttpsUrl(offer.url)
    ) {
      httpsProviders.push(offer.url);
    }
    const hasHttps = httpsProviders.length > 0 || blossomProviders.length > 0;
    const hasDirectFipsUdp = Boolean(raw.meta?.fipsAddr);
    const hasFips = Boolean(
      raw.meta?.nativePeer ||
        raw.meta?.fipsAddr ||
        (offer.hashtree?.fips && offer.hashtree.fips.length > 0),
    );
    const capabilities = normalizeCapabilities(offer, raw.meta);
    const rawCaps = [
      ...new Set([
        ...(offer.manifest.capabilities ?? []),
        ...(raw.meta?.capabilities ?? []),
      ]),
    ];

    const existing = merged.get(dedupeKey);
    if (!existing) {
      merged.set(dedupeKey, {
        key: dedupeKey,
        mapId: offer.id,
        name: offer.manifest.name || shard || offer.id,
        shard,
        isGlobalBasemap,
        pubkeyHex,
        npub,
        bytes: offer.bytes || offer.hashtree?.bytes || 0,
        rootHash,
        snapshot: offer.manifest.snapshot,
        minZoom: offer.manifest.minZoom,
        maxZoom: offer.manifest.maxZoom,
        sourceDate:
          raw.meta?.sourceDate ?? offer.manifest.source?.extraction?.sourceDate,
        hasHttps,
        httpsProviders,
        hasFips,
        hasDirectFipsUdp,
        nativePeerNpub: raw.meta?.nativePeer,
        fipsAddr: raw.meta?.fipsAddr,
        transport: classifyTransport(hasHttps, hasFips),
        capabilities,
        rawCapabilities: rawCaps,
        familyRootCount: raw.familyRootCount ?? 0,
        createdAt: raw.createdAt,
        via: [raw.via],
        offer,
      });
    } else {
      // Merge fresher offer while keeping combined transport endpoints & relays
      const useIncoming = raw.createdAt >= existing.createdAt;
      const combinedHttps = [
        ...new Set([...existing.httpsProviders, ...httpsProviders]),
      ];
      const combinedHasHttps = combinedHttps.length > 0;
      const combinedHasFips = existing.hasFips || hasFips;
      const combinedDirectUdp = existing.hasDirectFipsUdp || hasDirectFipsUdp;
      const combinedCaps = CAPABILITIES.map((c) => c.id).filter(
        (id) =>
          existing.capabilities.includes(id) || capabilities.includes(id),
      );
      const base = useIncoming ? offer : existing.offer;
      merged.set(dedupeKey, {
        ...existing,
        mapId: useIncoming ? offer.id : existing.mapId,
        name: (useIncoming ? offer.manifest.name : existing.name) || existing.name,
        bytes: Math.max(
          existing.bytes,
          offer.bytes || offer.hashtree?.bytes || 0,
        ),
        rootHash: (useIncoming ? rootHash : existing.rootHash) ?? existing.rootHash ?? rootHash,
        snapshot: useIncoming ? offer.manifest.snapshot : existing.snapshot,
        minZoom: Math.min(existing.minZoom, offer.manifest.minZoom),
        maxZoom: Math.max(existing.maxZoom, offer.manifest.maxZoom),
        sourceDate:
          (useIncoming ? raw.meta?.sourceDate ?? offer.manifest.source?.extraction?.sourceDate : existing.sourceDate) ??
          existing.sourceDate,
        hasHttps: combinedHasHttps,
        httpsProviders: combinedHttps,
        hasFips: combinedHasFips,
        hasDirectFipsUdp: combinedDirectUdp,
        nativePeerNpub: raw.meta?.nativePeer ?? existing.nativePeerNpub,
        fipsAddr: raw.meta?.fipsAddr ?? existing.fipsAddr,
        transport: classifyTransport(combinedHasHttps, combinedHasFips),
        capabilities: combinedCaps,
        rawCapabilities: [...new Set([...existing.rawCapabilities, ...rawCaps])],
        familyRootCount: Math.max(
          existing.familyRootCount,
          raw.familyRootCount ?? 0,
        ),
        createdAt: Math.max(existing.createdAt, raw.createdAt),
        via: [...new Set([...existing.via, raw.via])],
        offer: base,
      });
    }
  }

  const allOffers = [...merged.values()];

  // 2. Group canonical z5 offers by shard, global/ocean basemaps, and custom regional packages
  const offersByShard = new Map<string, NormalizedOffer[]>();
  const basemaps: NormalizedOffer[] = [];
  const regionalPackages: NormalizedOffer[] = [];
  for (const item of allOffers) {
    if (item.shard) {
      const list = offersByShard.get(item.shard) ?? [];
      list.push(item);
      offersByShard.set(item.shard, list);
    } else if (item.isGlobalBasemap) {
      basemaps.push(item);
    } else {
      regionalPackages.push(item);
    }
  }
  basemaps.sort((a, b) => a.bytes - b.bytes);
  regionalPackages.sort((a, b) => b.bytes - a.bytes);

  // 3. Build 281 canonical cells
  const cellByShard = new Map<string, CoverageCellState>();
  const cells: CoverageCellState[] = [];
  const capabilityCellCounts: Record<CapabilityId, number> = {
    geometry: 0,
    "buildings-3d": 0,
    routing: 0,
    search: 0,
    ocean: 0,
    boundaries: 0,
    "ai-scene": 0,
    terrain: 0,
    pois: 0,
  };

  let coveredCells = 0;
  let fragileCells = 0;
  let growingCells = 0;
  let healthyCells = 0;
  let httpsCoveredCells = 0;
  let fipsCoveredCells = 0;
  let dualStackCells = 0;
  let httpsOnlyCells = 0;
  let fipsOnlyCells = 0;
  let uniqueShardBytes = 0;
  let publicHttpsUniqueBytes = 0;
  let nativeFipsUniqueBytes = 0;

  const continentBuckets = new Map<ContinentId, ContinentCoverageSummary>();
  for (const c of CONTINENTS) {
    continentBuckets.set(c.id, {
      id: c.id,
      label: c.label,
      totalCells: 0,
      coveredCells: 0,
      httpsCells: 0,
      fipsCells: 0,
      dualStackCells: 0,
      uniqueBytes: 0,
      estimatedGeometryBytes: 0,
    });
  }

  for (const cell of Z5_INHABITED_CELLS) {
    const continentBucket = continentBuckets.get(cell.continent)!;
    continentBucket.totalCells++;
    continentBucket.estimatedGeometryBytes += cell.estimatedGeometryBytes;

    const shardOffers = offersByShard.get(cell.shard) ?? [];
    const hosters: CellHosterEntry[] = shardOffers
      .map((item) => {
        const profile = profiles.get(item.pubkeyHex);
        return {
          pubkeyHex: item.pubkeyHex,
          npub: item.npub,
          name: profile?.name?.trim() || `Atlas Node ${shortNpub(item.npub)}`,
          region: profile?.region,
          website: profile?.website,
          mapId: item.mapId,
          mapName: item.name,
          bytes: item.bytes,
          rootHash: item.rootHash,
          snapshot: item.snapshot,
          minZoom: item.minZoom,
          maxZoom: item.maxZoom,
          sourceDate: item.sourceDate,
          hasHttps: item.hasHttps,
          httpsProviders: item.httpsProviders,
          hasFips: item.hasFips,
          hasDirectFipsUdp: item.hasDirectFipsUdp,
          nativePeerNpub: item.nativePeerNpub,
          fipsAddr: item.fipsAddr,
          transport: item.transport,
          capabilities: item.capabilities,
          familyRootCount: item.familyRootCount,
          offer: item.offer,
        };
      })
      .sort((a, b) => {
        // Dual-stack & HTTPS hosters first, then largest archive
        const score = (h: CellHosterEntry) =>
          (h.hasHttps ? 2 : 0) + (h.hasFips ? 1 : 0);
        return score(b) - score(a) || b.bytes - a.bytes;
      });

    const hosterCount = hosters.length;
    const tier: CoverageCellState["tier"] =
      hosterCount === 0
        ? "gap"
        : hosterCount === 1
          ? "fragile"
          : hosterCount === 2
            ? "growing"
            : "healthy";

    const hasHttps = hosters.some((h) => h.hasHttps);
    const hasFips = hosters.some((h) => h.hasFips);
    const hasDirectFipsUdp = hosters.some((h) => h.hasDirectFipsUdp);
    const transport: CoverageCellState["transport"] =
      hosterCount === 0 ? "gap" : classifyTransport(hasHttps, hasFips);

    const caps = CAPABILITIES.map((c) => c.id).filter((id) =>
      hosters.some((h) => h.capabilities.includes(id)),
    );

    const uniqueBytes = hosters.reduce((max, h) => Math.max(max, h.bytes), 0);
    const replicatedBytes = hosters.reduce((sum, h) => sum + h.bytes, 0);
    const roots = new Set(hosters.map((h) => h.rootHash).filter(Boolean));
    const identicalRootMatch = hosters.length >= 2 && roots.size === 1;
    const sourceDates = [
      ...new Set(hosters.map((h) => h.sourceDate).filter((s): s is string => Boolean(s))),
    ].sort();

    if (hosterCount > 0) {
      coveredCells++;
      continentBucket.coveredCells++;
      continentBucket.uniqueBytes += uniqueBytes;
      uniqueShardBytes += uniqueBytes;

      if (tier === "fragile") fragileCells++;
      else if (tier === "growing") growingCells++;
      else if (tier === "healthy") healthyCells++;

      if (hasHttps) {
        httpsCoveredCells++;
        continentBucket.httpsCells++;
        const maxHttps = hosters
          .filter((h) => h.hasHttps)
          .reduce((m, h) => Math.max(m, h.bytes), 0);
        publicHttpsUniqueBytes += maxHttps;
      }
      if (hasFips) {
        fipsCoveredCells++;
        continentBucket.fipsCells++;
        const maxFips = hosters
          .filter((h) => h.hasFips)
          .reduce((m, h) => Math.max(m, h.bytes), 0);
        nativeFipsUniqueBytes += maxFips;
      }
      if (transport === "dual-stack") {
        dualStackCells++;
        continentBucket.dualStackCells++;
      } else if (transport === "https-only") {
        httpsOnlyCells++;
      } else if (transport === "fips-only") {
        fipsOnlyCells++;
      }
      for (const cap of caps) {
        capabilityCellCounts[cap]++;
      }
    }

    const state: CoverageCellState = {
      cell,
      hosters,
      hosterCount,
      tier,
      hasHttps,
      hasFips,
      hasDirectFipsUdp,
      transport,
      capabilities: caps,
      uniqueBytes,
      replicatedBytes,
      identicalRootMatch,
      sourceDates,
    };
    cells.push(state);
    cellByShard.set(cell.shard, state);
  }

  // Include non-z5 basemaps & regional packages in unique & transport bytes (deduplicated by rootHash or name)
  const seenExtraKey = new Set<string>();
  let extraUniqueBytes = 0;
  for (const extra of [...basemaps, ...regionalPackages]) {
    const k = extra.rootHash ?? extra.name;
    if (!seenExtraKey.has(k)) {
      seenExtraKey.add(k);
      extraUniqueBytes += extra.bytes;
      if (extra.hasHttps) publicHttpsUniqueBytes += extra.bytes;
      if (extra.hasFips) nativeFipsUniqueBytes += extra.bytes;
    }
  }

  // 4. Build per-contributor directory
  const byContributor = new Map<string, NormalizedOffer[]>();
  for (const item of allOffers) {
    const list = byContributor.get(item.pubkeyHex) ?? [];
    list.push(item);
    byContributor.set(item.pubkeyHex, list);
  }

  const contributors: ContributorSummary[] = [];
  let totalReplicatedBytes = 0;
  let publicHttpsHostedBytes = 0;
  let nativeFipsHostedBytes = 0;

  for (const [pubkeyHex, items] of byContributor) {
    const profile = profiles.get(pubkeyHex);
    const npub = safeNpub(pubkeyHex);
    const hostedBytes = items.reduce((sum, i) => sum + i.bytes, 0);
    const httpsBytes = items
      .filter((i) => i.hasHttps)
      .reduce((sum, i) => sum + i.bytes, 0);
    const fipsBytes = items
      .filter((i) => i.hasFips)
      .reduce((sum, i) => sum + i.bytes, 0);
    totalReplicatedBytes += hostedBytes;
    publicHttpsHostedBytes += httpsBytes;
    nativeFipsHostedBytes += fipsBytes;

    const hasHttps = items.some((i) => i.hasHttps);
    const hasFips = items.some((i) => i.hasFips);
    const hasDirectFipsUdp = items.some((i) => i.hasDirectFipsUdp);
    const shardItems = items.filter((i) => Boolean(i.shard));
    const basemapItems = items.filter((i) => i.isGlobalBasemap);

    const httpsOrigins = [
      ...new Set(
        items.flatMap((i) =>
          i.httpsProviders.map((u) => {
            try {
              return new URL(u).origin;
            } catch {
              return u;
            }
          }),
        ),
      ),
    ];

    const continentsSet = new Set<ContinentId>();
    for (const s of shardItems) {
      const cell = s.shard ? Z5_LAND_CELL_MAP.get(s.shard) : undefined;
      if (cell) continentsSet.add(cell.continent);
    }

    contributors.push({
      pubkeyHex,
      npub,
      name: profile?.name?.trim() || `Atlas Node ${shortNpub(npub)}`,
      description: profile?.description,
      website: profile?.website,
      region: profile?.region,
      shardCount: shardItems.length,
      basemapCount: basemapItems.length,
      totalMaps: items.length,
      hostedBytes,
      httpsBytes,
      fipsBytes,
      hasHttps,
      hasFips,
      hasDirectFipsUdp,
      transport: classifyTransport(hasHttps, hasFips),
      nativePeerNpubs: [
        ...new Set(
          items
            .map((i) => i.nativePeerNpub)
            .filter((s): s is string => Boolean(s)),
        ),
      ],
      fipsAddrs: [
        ...new Set(
          items.map((i) => i.fipsAddr).filter((s): s is string => Boolean(s)),
        ),
      ],
      httpsOrigins,
      capabilities: CAPABILITIES.map((c) => c.id).filter((id) =>
        items.some((i) => i.capabilities.includes(id)),
      ),
      continents: CONTINENTS.map((c) => c.id).filter((id) =>
        continentsSet.has(id),
      ),
    });
  }
  contributors.sort((a, b) => b.hostedBytes - a.hostedBytes);

  // Deduplicate HTTPS-streamable offers across pubkeys by shard/name (prefer newest/largest)
  const streamableBySlot = new Map<string, NormalizedOffer>();
  for (const item of allOffers) {
    if (!item.hasHttps) continue;
    const slot = item.shard ?? item.rootHash ?? item.mapId;
    const prev = streamableBySlot.get(slot);
    if (!prev || item.bytes > prev.bytes) {
      streamableBySlot.set(slot, item);
    }
  }

  // Feed ALL discovered offers (across every contributor & transport) to GlobalShardGatherer
  const gatheredInputs: GatheredOfferInput[] = allOffers.map((item) => {
    const profile = profiles.get(item.pubkeyHex);
    const blossomUrls = [
      ...new Set(
        (item.offer.hashtree?.blossom ?? []).filter((u) => isPublicHttpsUrl(u)),
      ),
    ];
    return {
      pubkeyHex: item.pubkeyHex,
      publisherName:
        profile?.name?.trim() || `Atlas Node ${shortNpub(item.npub)}`,
      offer: item.offer,
      shard: item.shard,
      createdAt: item.createdAt,
      sourceDate: item.sourceDate,
      httpsProviders: item.httpsProviders,
      blossomUrls,
      nativePeer: item.nativePeerNpub,
      fipsAddr: item.fipsAddr,
    };
  });

  const maskSummary = z5LandMaskSummary();

  return {
    updatedAt,
    feeds: [...feeds],
    cells,
    cellByShard,
    basemaps,
    regionalPackages,
    contributors,
    continents: CONTINENTS.map((c) => continentBuckets.get(c.id)!),
    streamableHttpsOffers: [...streamableBySlot.values()],
    gatheredInputs,
    totals: {
      totalInhabitedCells: Z5_INHABITED_CELLS.length,
      coveredCells,
      uncoveredCells: Z5_INHABITED_CELLS.length - coveredCells,
      coveragePercent: Number(
        ((coveredCells / Z5_INHABITED_CELLS.length) * 100).toFixed(1),
      ),
      fragileCells,
      growingCells,
      healthyCells,
      httpsCoveredCells,
      fipsCoveredCells,
      dualStackCells,
      httpsOnlyCells,
      fipsOnlyCells,
      uniqueBytes: uniqueShardBytes + extraUniqueBytes,
      replicatedBytes: totalReplicatedBytes,
      publicHttpsUniqueBytes,
      publicHttpsHostedBytes,
      nativeFipsUniqueBytes,
      nativeFipsHostedBytes,
      estimatedPlanetGeometryBytes: maskSummary.totalGeometryBytes,
      contributorCount: contributors.length,
      totalOffers: allOffers.length,
      capabilityCellCounts,
    },
  };
}

/** Check whether a coverage cell matches active transport & capability filters. */
export function cellMatchesFilters(
  state: CoverageCellState,
  transportFilter: TransportFilter,
  capabilityFilter: CapabilityFilter,
): boolean {
  if (state.hosterCount === 0) return false;
  const hosters = state.hosters.filter((h) => {
    if (transportFilter === "https" && !h.hasHttps) return false;
    if (transportFilter === "fips" && !h.hasFips) return false;
    if (transportFilter === "dual-stack" && h.transport !== "dual-stack")
      return false;
    if (
      capabilityFilter !== "all" &&
      !h.capabilities.includes(capabilityFilter)
    )
      return false;
    return true;
  });
  return hosters.length > 0;
}

/**
 * Fetch live coverage directly from the browser via:
 * 1. Public HTTPS `/catalog` endpoints (immediate guaranteed baseline)
 * 2. Nostr WebSocket relays (`kind:30064` Atlas announcements + `kind:0` host profiles)
 *
 * Uses strict per-feed timeouts so slow/offline relays never block rendering.
 */
export async function fetchLiveNetworkCoverage(options?: {
  catalogUrls?: readonly string[];
  relayUrls?: readonly string[];
  relayTimeoutMs?: number;
  onPartial?: (snapshot: NetworkCoverageSnapshot) => void;
}): Promise<NetworkCoverageSnapshot> {
  const catalogUrls = options?.catalogUrls ?? DEFAULT_CATALOG_URLS;
  const relayUrls = options?.relayUrls ?? DEFAULT_NOSTR_RELAYS;
  const relayTimeoutMs = options?.relayTimeoutMs ?? 4500;

  const rawOffers: RawObservedOffer[] = [];
  const profiles = new Map<string, ObservedProfile>();
  const feeds: FeedStatus[] = [];

  const emitPartial = () => {
    if (options?.onPartial) {
      options.onPartial(buildNetworkCoverage(rawOffers, profiles, feeds));
    }
  };

  // Phase 1: Fetch public HTTPS catalogs in parallel
  const catalogTasks = catalogUrls.map(async (url) => {
    const t0 = performance.now();
    const hostLabel = (() => {
      try {
        return new URL(url).host;
      } catch {
        return url;
      }
    })();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15_000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        maps?: unknown[];
        serverProfile?: {
          pubkeyHex?: string;
          npub?: string;
          name?: string;
          description?: string;
          website?: string;
          region?: string;
          image?: string;
        };
      };
      const offers = parseCatalog(json, url);
      const profileHex =
        json.serverProfile?.pubkeyHex?.toLowerCase() ||
        offers[0]?.hashtree?.fips?.[0]?.peerId?.slice(2)?.toLowerCase() ||
        "0000000000000000000000000000000000000000000000000000000000000000";

      if (json.serverProfile && /^[0-9a-f]{64}$/i.test(profileHex)) {
        profiles.set(profileHex, {
          pubkeyHex: profileHex,
          npub: json.serverProfile.npub || safeNpub(profileHex),
          name: json.serverProfile.name,
          description: json.serverProfile.description,
          website: json.serverProfile.website,
          region: json.serverProfile.region,
          image: json.serverProfile.image,
        });
      }

      const nowSec = Math.floor(Date.now() / 1000);
      for (const offer of offers) {
        rawOffers.push({
          pubkeyHex: profileHex,
          createdAt: nowSec,
          offer,
          via: `catalog:${hostLabel}`,
        });
      }
      feeds.push({
        id: url,
        label: hostLabel,
        kind: "catalog",
        state: "ok",
        latencyMs: Math.round(performance.now() - t0),
        offersCount: offers.length,
      });
      emitPartial();
    } catch (err) {
      feeds.push({
        id: url,
        label: hostLabel,
        kind: "catalog",
        state: "error",
        latencyMs: Math.round(performance.now() - t0),
        offersCount: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Phase 2: Query Nostr relays in parallel for kind:30064 announcements
  const discoveredPubkeys = new Set<string>();
  const relayHandles: Relay[] = [];

  const relayTasks = relayUrls.map(async (url) => {
    const t0 = performance.now();
    const label = (() => {
      try {
        return new URL(url).host;
      } catch {
        return url;
      }
    })();
    let relay: Relay | undefined;
    try {
      relay = await Promise.race([
        Relay.connect(url),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), relayTimeoutMs),
        ),
      ]);
      relayHandles.push(relay);

      const events: NostrEvent[] = [];
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            sub.close();
          } catch {
            /* ignore */
          }
          resolve();
        }, relayTimeoutMs);
        const sub = relay!.subscribe(
          [
            {
              kinds: [MAP_KIND],
              "#l": ["hashtree"],
              "#t": ["atlas-map"],
              limit: 400,
            },
          ],
          {
            onevent(ev) {
              events.push(ev);
            },
            oneose() {
              clearTimeout(timer);
              try {
                sub.close();
              } catch {
                /* ignore */
              }
              resolve();
            },
          },
        );
      });

      let validCount = 0;
      const nowSec = Math.floor(Date.now() / 1000);
      for (const ev of events) {
        try {
          const parsed = parseAnnouncement(ev, nowSec);
          validCount++;
          discoveredPubkeys.add(ev.pubkey.toLowerCase());
          const familyRootCount = ev.tags.filter(
            (t) => t[0] === "family-root",
          ).length;
          rawOffers.push({
            pubkeyHex: ev.pubkey.toLowerCase(),
            createdAt: ev.created_at,
            offer: parsed.offer,
            meta: parsed.meta,
            via: `relay:${label}`,
            familyRootCount,
          });
        } catch {
          /* ignore expired or invalid announcements */
        }
      }

      feeds.push({
        id: url,
        label,
        kind: "relay",
        state: "ok",
        latencyMs: Math.round(performance.now() - t0),
        offersCount: validCount,
      });
      emitPartial();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      feeds.push({
        id: url,
        label,
        kind: "relay",
        state: msg === "timeout" ? "timeout" : "error",
        latencyMs: Math.round(performance.now() - t0),
        offersCount: 0,
        error: msg,
      });
    }
  });

  await Promise.allSettled([...catalogTasks, ...relayTasks]);

  // Phase 3: Hydrate missing Nostr kind:0 profiles for discovered pubkeys
  const missingProfiles = [...discoveredPubkeys].filter((pk) => !profiles.has(pk));
  if (missingProfiles.length > 0 && relayHandles.length > 0) {
    await Promise.allSettled(
      relayHandles.slice(0, 2).map(
        (relay) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              try {
                sub.close();
              } catch {
                /* ignore */
              }
              resolve();
            }, 2200);
            const sub = relay.subscribe(
              [{ kinds: [0], authors: missingProfiles, limit: 32 }],
              {
                onevent(ev) {
                  try {
                    if (!verifyEvent(ev)) return;
                    const pk = ev.pubkey.toLowerCase();
                    if (profiles.has(pk)) return;
                    const meta = JSON.parse(ev.content) as {
                      name?: string;
                      display_name?: string;
                      about?: string;
                      website?: string;
                      picture?: string;
                    };
                    profiles.set(pk, {
                      pubkeyHex: pk,
                      npub: safeNpub(pk),
                      name: meta.display_name || meta.name,
                      description: meta.about,
                      website: meta.website,
                      image: meta.picture,
                    });
                  } catch {
                    /* ignore malformed profile */
                  }
                },
                oneose() {
                  clearTimeout(timer);
                  try {
                    sub.close();
                  } catch {
                    /* ignore */
                  }
                  resolve();
                },
              },
            );
          }),
      ),
    );
  }

  for (const relay of relayHandles) {
    try {
      relay.close();
    } catch {
      /* ignore */
    }
  }

  return buildNetworkCoverage(rawOffers, profiles, feeds);
}
