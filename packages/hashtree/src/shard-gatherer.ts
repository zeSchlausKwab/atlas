import type { MapOffer } from "../../format/src/catalog";
import type { FipsProvider, TreeOffer } from "./offer";

export type GeoBounds = [number, number, number, number]; // [west, south, east, north]

export type SlotRole = "overview" | "ocean" | "shard" | "region";

export interface GatheredOfferInput {
  /** Publisher 64-char hex Nostr pubkey (or local synthetic ID). */
  pubkeyHex: string;
  /** Friendly contributor display name. */
  publisherName: string;
  /** Validated Atlas MapOffer. */
  offer: MapOffer;
  /** Optional canonical z5 shard ID (`"z5/<x>/<y>"`). */
  shard?: string;
  /** Unix timestamp (seconds) of the announcement. */
  createdAt: number;
  /** Optional OSM extraction source date (`YYYY-MM-DD`). */
  sourceDate?: string;
  /** Public HTTPS providers already verified as non-LAN `https://`. */
  httpsProviders: readonly string[];
  /** Optional public HTTPS Blossom servers (`https://`). */
  blossomUrls?: readonly string[];
  /** Optional native FIPS peer npub. */
  nativePeer?: string;
  /** Optional direct FIPS UDP address. */
  fipsAddr?: string;
}

export interface MergedShardCandidate {
  /** Stable ID for this root candidate (`<slotId>::<rootHash || mapId>`). */
  id: string;
  /** Content-addressed SHA-256 Hashtree root when available. */
  rootHash?: string;
  /** Representative offer (with merged `hashtree.providers`, `blossom`, `fips`). */
  offer: MapOffer;
  /** Merged unique public HTTPS providers across all mirroring publishers. */
  httpsProviders: string[];
  /** Merged unique public Blossom base URLs across all mirroring publishers. */
  blossomUrls: string[];
  /** Merged unique WebSocket FIPS providers across all mirroring publishers. */
  fipsProviders: FipsProvider[];
  /** Unique public HTTPS origins (`host`) serving this root. */
  httpsOrigins: string[];
  /** Contributors announcing this exact root. */
  publishers: Array<{ pubkeyHex: string; name: string }>;
  /** Best/freshest OSM source date. */
  sourceDate?: string;
  /** Latest announcement timestamp (seconds). */
  createdAt: number;
  /** Union of manifest capability strings. */
  capabilities: string[];
  /** Computed preference score (higher = preferred). */
  score: number;
}

export interface GatheredShardSlot {
  /** Stable slot key (`shard:z5/15/10`, `ocean:...`, `overview:...`, `region:...`). */
  slotId: string;
  role: SlotRole;
  shard?: string;
  name: string;
  bounds: GeoBounds;
  minZoom: number;
  maxZoom: number;
  /** Ranked candidates (index 0 is preferred; subsequent entries are automatic fallbacks). */
  candidates: MergedShardCandidate[];
}

export interface GathererMountState {
  slotId: string;
  candidateId: string;
  lastVisibleAt: number;
  role: SlotRole;
}

export interface GathererViewport {
  bounds: GeoBounds;
  zoom: number;
}

export interface GatherPlanOptions {
  /** Maximum concurrently mounted remote slots (default 16). */
  maxActiveRemote?: number;
  /** Maximum simultaneous remote opens in flight (default 4). */
  maxConcurrentOpens?: number;
  /** Whether browser WebSocket FIPS (`@fips/transport-websocket`) candidates may be opened. */
  allowFipsWs?: boolean;
  /** Optional set of muted publisher pubkeys (excluded from selection). */
  mutedPublishers?: ReadonlySet<string>;
  /** Candidate IDs currently cooling down until unix ms timestamp. */
  cooldownUntil?: ReadonlyMap<string, number>;
  /** Current clock (ms) for deterministic testing. */
  nowMs?: number;
  /** Fractional padding around viewport bounds for smoother panning (default 0.15). */
  prefetchMargin?: number;
}

export interface GatherPlanResult {
  /** Ordered list of `(slot, candidate)` pairs to open immediately (center-first). */
  toOpen: Array<{ slot: GatheredShardSlot; candidate: MergedShardCandidate }>;
  /** Mounted `slotId`s that should be LRU-evicted to stay within `maxActiveRemote`. */
  toEvict: string[];
  /** Mounted `slotId`s whose active candidate became ineligible (e.g. publisher muted). */
  toReplace: string[];
}

export interface OriginTelemetry {
  origin: string;
  bytes: number;
  reads: number;
  activeShards: number;
  publishers: string[];
  transport: "https" | "blossom" | "fips-ws" | "bundled";
  lastReadAt: number;
}

export function isPublicHttpsEndpoint(raw: string): boolean {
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

export function originHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function classifySlotRole(
  offer: MapOffer,
  shard?: string,
): SlotRole {
  if (offer.manifest.capabilities.includes("ocean-basemap")) return "ocean";
  if (shard) return "shard";
  if (offer.manifest.maxZoom <= 6) return "overview";
  return "region";
}

function quantizeBoundsKey(bounds: GeoBounds): string {
  return bounds.map((n) => Math.round(n * 2) / 2).join(",");
}

export function candidateIsEligible(
  candidate: MergedShardCandidate,
  allowFipsWs: boolean,
  mutedPublishers?: ReadonlySet<string>,
): boolean {
  const activePubs = mutedPublishers?.size
    ? candidate.publishers.filter((p) => !mutedPublishers.has(p.pubkeyHex))
    : candidate.publishers;
  if (activePubs.length === 0) return false;

  const hasWebHttps =
    candidate.httpsProviders.length > 0 || candidate.blossomUrls.length > 0;
  if (hasWebHttps) return true;
  if (allowFipsWs && candidate.fipsProviders.length > 0) return true;
  return false;
}

function scoreCandidate(c: {
  httpsProviders: readonly string[];
  blossomUrls: readonly string[];
  fipsProviders: readonly FipsProvider[];
  capabilities: readonly string[];
  sourceDate?: string;
  createdAt: number;
  bytes: number;
}): number {
  let score = 0;
  const webMirrors = c.httpsProviders.length + c.blossomUrls.length;
  // Strong preference for browser-reachable HTTPS / Blossom over FIPS-WS fallback
  if (webMirrors > 0) {
    score += 10_000 + Math.min(webMirrors, 10) * 500;
  } else if (c.fipsProviders.length > 0) {
    score += 1_000 + Math.min(c.fipsProviders.length, 5) * 100;
  }
  // Capability richness bonus
  const caps = new Set(c.capabilities.map((x) => x.toLowerCase()));
  if (caps.has("ocean-basemap")) score += 400;
  if (caps.has("building-heights")) score += 120;
  if (caps.has("transport-routing")) score += 180;
  if (caps.has("location-search")) score += 150;
  if (caps.has("ai-scene")) score += 80;
  // Prefer fresher OSM source dates (YYYY-MM-DD lexicographic order)
  if (c.sourceDate) {
    const num = Number(c.sourceDate.replaceAll("-", ""));
    if (Number.isFinite(num)) score += Math.floor((num - 20200000) / 100);
  }
  // Slight tiebreaker for newer announcements
  score += Math.floor(c.createdAt / 86_400) % 500;
  return score;
}

/**
 * Group raw offers from ALL discovered contributors into spatial slots, merging
 * bit-identical SHA-256 roots into multi-provider `TreeOffer`s and ranking
 * alternate snapshots as automatic failover candidates.
 */
export function buildGatheredSlots(
  inputs: readonly GatheredOfferInput[],
): GatheredShardSlot[] {
  const bySlot = new Map<
    string,
    {
      role: SlotRole;
      shard?: string;
      name: string;
      bounds: GeoBounds;
      minZoom: number;
      maxZoom: number;
      byRoot: Map<string, GatheredOfferInput[]>;
    }
  >();

  for (const input of inputs) {
    const role = classifySlotRole(input.offer, input.shard);
    const bounds = input.offer.manifest.bounds as GeoBounds;
    const slotId =
      role === "shard" && input.shard
        ? `shard:${input.shard}`
        : role === "ocean"
          ? `ocean:${quantizeBoundsKey(bounds)}`
          : role === "overview"
            ? `overview:${quantizeBoundsKey(bounds)}`
            : `region:${input.offer.hashtree?.root ?? input.offer.id}`;

    let bucket = bySlot.get(slotId);
    if (!bucket) {
      bucket = {
        role,
        shard: input.shard,
        name: input.offer.manifest.name || input.shard || input.offer.id,
        bounds,
        minZoom: input.offer.manifest.minZoom,
        maxZoom: input.offer.manifest.maxZoom,
        byRoot: new Map(),
      };
      bySlot.set(slotId, bucket);
    } else {
      bucket.minZoom = Math.min(bucket.minZoom, input.offer.manifest.minZoom);
      bucket.maxZoom = Math.max(bucket.maxZoom, input.offer.manifest.maxZoom);
    }

    const rootKey = input.offer.hashtree?.root || `id:${input.offer.id}`;
    const list = bucket.byRoot.get(rootKey) ?? [];
    list.push(input);
    bucket.byRoot.set(rootKey, list);
  }

  const slots: GatheredShardSlot[] = [];
  for (const [slotId, bucket] of bySlot) {
    const candidates: MergedShardCandidate[] = [];

    for (const [rootKey, group] of bucket.byRoot) {
      // Sort group newest-first so representative offer metadata is freshest
      const sorted = [...group].sort((a, b) => b.createdAt - a.createdAt);
      const rep = sorted[0]!;

      const httpsSet = new Set<string>();
      const blossomSet = new Set<string>();
      const fipsByPeer = new Map<string, FipsProvider>();
      const pubMap = new Map<string, string>();
      const capSet = new Set<string>();
      let newestCreated = 0;
      let freshestSourceDate: string | undefined;

      for (const item of sorted) {
        pubMap.set(item.pubkeyHex, item.publisherName);
        newestCreated = Math.max(newestCreated, item.createdAt);
        if (
          item.sourceDate &&
          (!freshestSourceDate || item.sourceDate > freshestSourceDate)
        ) {
          freshestSourceDate = item.sourceDate;
        }
        for (const p of item.httpsProviders) {
          if (isPublicHttpsEndpoint(p)) httpsSet.add(p);
        }
        for (const b of item.blossomUrls ?? item.offer.hashtree?.blossom ?? []) {
          if (isPublicHttpsEndpoint(b)) blossomSet.add(b);
        }
        for (const fp of item.offer.hashtree?.fips ?? []) {
          const prev = fipsByPeer.get(fp.peerId);
          if (!prev) {
            fipsByPeer.set(fp.peerId, {
              ...fp,
              seedUrls: [...new Set(fp.seedUrls ?? [])],
            });
          } else {
            fipsByPeer.set(fp.peerId, {
              ...prev,
              seedUrls: [
                ...new Set([...(prev.seedUrls ?? []), ...(fp.seedUrls ?? [])]),
              ],
            });
          }
        }
        for (const c of item.offer.manifest.capabilities ?? []) capSet.add(c);
      }

      const httpsProviders = [...httpsSet];
      const blossomUrls = [...blossomSet];
      const fipsProviders = [...fipsByPeer.values()];
      const httpsOrigins = [
        ...new Set([...httpsProviders, ...blossomUrls].map(originHost)),
      ];
      const capabilities = [...capSet];

      const mergedTree: TreeOffer | undefined = rep.offer.hashtree
        ? {
            ...rep.offer.hashtree,
            providers: httpsProviders,
            ...(blossomUrls.length ? { blossom: blossomUrls } : {}),
            ...(fipsProviders.length ? { fips: fipsProviders } : {}),
          }
        : undefined;

      const mergedOffer: MapOffer = {
        ...rep.offer,
        ...(mergedTree ? { hashtree: mergedTree } : {}),
      };

      const score = scoreCandidate({
        httpsProviders,
        blossomUrls,
        fipsProviders,
        capabilities,
        sourceDate: freshestSourceDate,
        createdAt: newestCreated,
        bytes: mergedOffer.bytes,
      });

      candidates.push({
        id: `${slotId}::${rootKey}`,
        rootHash: rep.offer.hashtree?.root,
        offer: mergedOffer,
        httpsProviders,
        blossomUrls,
        fipsProviders,
        httpsOrigins,
        publishers: [...pubMap.entries()].map(([pubkeyHex, name]) => ({
          pubkeyHex,
          name,
        })),
        sourceDate: freshestSourceDate,
        createdAt: newestCreated,
        capabilities,
        score,
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    slots.push({
      slotId,
      role: bucket.role,
      shard: bucket.shard,
      name: bucket.name,
      bounds: bucket.bounds,
      minZoom: bucket.minZoom,
      maxZoom: bucket.maxZoom,
      candidates,
    });
  }

  return slots;
}

export function boundsOverlap(a: GeoBounds, b: GeoBounds): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function expandBounds(b: GeoBounds, margin: number): GeoBounds {
  const dw = (b[2] - b[0]) * margin;
  const dh = (b[3] - b[1]) * margin;
  return [
    Math.max(-180, b[0] - dw),
    Math.max(-85, b[1] - dh),
    Math.min(180, b[2] + dw),
    Math.min(85, b[3] + dh),
  ];
}

function squaredDistanceToCenter(
  bounds: GeoBounds,
  cx: number,
  cy: number,
): number {
  const bx = (bounds[0] + bounds[2]) / 2;
  const by = (bounds[1] + bounds[3]) / 2;
  const dx = bx - cx;
  const dy = by - cy;
  return dx * dx + dy * dy;
}

/**
 * Pure deterministic spatial viewport gatherer:
 * - Selects intersecting global/ocean basemaps + center-first detail shards.
 * - Picks the highest-ranked non-cooldown eligible candidate per slot (automatic failover).
 * - Caps concurrent opens and computes LRU evictions for distant non-visible shards.
 */
export function planViewportGathering(
  slots: readonly GatheredShardSlot[],
  mounted: ReadonlyMap<string, GathererMountState>,
  inFlightSlots: ReadonlySet<string>,
  viewport: GathererViewport,
  options: GatherPlanOptions = {},
): GatherPlanResult {
  const maxActiveRemote = options.maxActiveRemote ?? 16;
  const maxConcurrentOpens = options.maxConcurrentOpens ?? 4;
  const allowFipsWs = options.allowFipsWs ?? false;
  const mutedPublishers = options.mutedPublishers;
  const cooldownUntil = options.cooldownUntil;
  const nowMs = options.nowMs ?? Date.now();
  const margin = options.prefetchMargin ?? 0.15;

  const padded = expandBounds(viewport.bounds, margin);
  const cx = (viewport.bounds[0] + viewport.bounds[2]) / 2;
  const cy = (viewport.bounds[1] + viewport.bounds[3]) / 2;

  const visibleSlots = new Set<string>();
  const wantToOpen: Array<{
    slot: GatheredShardSlot;
    candidate: MergedShardCandidate;
    priority: number;
    distSq: number;
  }> = [];
  const toReplace: string[] = [];

  for (const slot of slots) {
    const isGlobalBase = slot.role === "ocean" || slot.role === "overview";
    const zoomMatches = isGlobalBase
      ? viewport.zoom <= slot.maxZoom + 2
      : viewport.zoom >= Math.max(0, slot.minZoom - 0.8);

    const intersects = boundsOverlap(padded, slot.bounds);
    if (intersects && zoomMatches) {
      visibleSlots.add(slot.slotId);
    }

    const active = mounted.get(slot.slotId);
    if (active) {
      const currentCand = slot.candidates.find(
        (c) => c.id === active.candidateId,
      );
      if (
        !currentCand ||
        !candidateIsEligible(currentCand, allowFipsWs, mutedPublishers)
      ) {
        toReplace.push(slot.slotId);
      }
      continue;
    }

    if (!intersects || !zoomMatches || inFlightSlots.has(slot.slotId)) {
      continue;
    }

    // Choose best eligible candidate not currently in failure cooldown
    const chosen = slot.candidates.find((c) => {
      if (!candidateIsEligible(c, allowFipsWs, mutedPublishers)) return false;
      const until = cooldownUntil?.get(c.id) ?? 0;
      return until <= nowMs;
    });
    if (!chosen) continue;

    // Priority: ocean basemaps first (0), detail shards under cursor (1), overviews (2)
    const priority =
      slot.role === "ocean" ? 0 : slot.role === "shard" || slot.role === "region" ? 1 : 2;
    wantToOpen.push({
      slot,
      candidate: chosen,
      priority,
      distSq: squaredDistanceToCenter(slot.bounds, cx, cy),
    });
  }

  wantToOpen.sort((a, b) => a.priority - b.priority || a.distSq - b.distSq);
  const availableOpenSlots = Math.max(0, maxConcurrentOpens - inFlightSlots.size);
  const toOpen = wantToOpen
    .slice(0, availableOpenSlots)
    .map(({ slot, candidate }) => ({ slot, candidate }));

  // LRU eviction when mounted count (including imminent opens) exceeds budget.
  // Never evict currently visible slots or ocean/overview basemaps.
  const projectedCount =
    mounted.size - toReplace.length + toOpen.length;
  const toEvict: string[] = [];
  if (projectedCount > maxActiveRemote) {
    const evictable = [...mounted.values()]
      .filter(
        (m) =>
          !toReplace.includes(m.slotId) &&
          !visibleSlots.has(m.slotId) &&
          m.role !== "ocean" &&
          m.role !== "overview",
      )
      .sort((a, b) => a.lastVisibleAt - b.lastVisibleAt);

    let excess = projectedCount - maxActiveRemote;
    for (const item of evictable) {
      if (excess <= 0) break;
      toEvict.push(item.slotId);
      excess--;
    }
  }

  return { toOpen, toEvict, toReplace };
}
