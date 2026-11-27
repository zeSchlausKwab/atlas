import { VIEW_KIND, parseViewAnnouncement } from '../../views/src/announcement';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import { Relay, type Subscription } from 'nostr-tools/relay';
import type { Filter } from 'nostr-tools/filter';
import type { MapOffer } from '../../format/src/catalog';
import { HASH } from './offer';
export {
  MAP_KIND,
  relayUrl,
  mapAnnouncement,
  parseAnnouncement,
  type AnnouncementMeta,
} from './announcement';
export {
  encodeGeohash,
  geohashBounds,
  coveringGeohashes,
  coveringZ5Tiles,
  capabilitySlugs,
  offerSpatialTags,
  spatialFilterForBounds,
  type Bounds,
  type SpatialFilterResult,
} from './spatial-tags';
import {
  MAP_KIND,
  relayUrl,
  parseAnnouncement,
  type AnnouncementMeta,
} from './announcement';
import {
  GEOHASH_PATTERN,
  GLOBAL_TAG,
  Z5_TILE_PATTERN,
  boundsOverlap,
  spatialFilterForBounds,
  validateBounds,
  type Bounds,
} from './spatial-tags';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const DEFAULT_COMMUNITY_MAX_EVENTS = 250;
const MAX_EVENTS_UPPER_BOUND = 5000;
const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

export interface DiscoveryFilter {
  authors?: string[];
  mode?: 'trusted' | 'community';
  bounds?: [number, number, number, number];
  geohashes?: string[];
  z5Tiles?: string[];
  epoch?: string;
  capabilities?: string[];
  includeGlobal?: boolean;
  limit?: number;
  maxEvents?: number;
}

export interface DiscoveredOfferMeta {
  trust: 'trusted' | 'community';
  geohashes: string[];
  z5Tiles: string[];
  global: boolean;
  epoch?: string;
  sourceDate?: string;
  capabilities: string[];
}

export interface DiscoveryWatchOptions {
  ready?: () => void;
  /** Observe validated deletions, including unknown event IDs, across relay subscriptions. */
  deleted?: (event: Event) => void;
  withdrawn?: (id: string, publisher: string, event: Event) => void;
}

export interface DiscoveryWatchHandle {
  close: () => void;
  updateBounds: (
    bounds: [number, number, number, number],
    options?: { ready?: () => void },
  ) => void;
}

interface ValidatedDiscoveryFilter {
  mode: 'trusted' | 'community';
  authors: string[];
  bounds?: Bounds;
  geohashes: string[];
  z5Tiles: string[];
  epoch?: string;
  capabilities: string[];
  includeGlobal?: boolean;
  limit: number;
  maxEvents?: number;
}

function validateDiscoveryFilter(
  filter: DiscoveryFilter,
): ValidatedDiscoveryFilter {
  if (!filter || typeof filter !== 'object') {
    throw new Error('Invalid discovery filter');
  }
  const mode = filter.mode ?? 'trusted';
  if (mode !== 'trusted' && mode !== 'community') {
    throw new Error('Invalid discovery mode');
  }

  let authors: string[] = [];
  if (filter.authors !== undefined) {
    if (
      !Array.isArray(filter.authors) ||
      filter.authors.length > 16 ||
      !filter.authors.every((a) => typeof a === 'string' && HASH.test(a))
    ) {
      throw new Error('Choose 1–16 publisher public keys');
    }
    authors = [...new Set(filter.authors)];
  }
  if (mode === 'trusted' && (!authors.length || authors.length > 16)) {
    throw new Error('Choose 1–16 publisher public keys');
  }

  if (filter.bounds !== undefined) {
    validateBounds(filter.bounds);
  }

  let geohashes: string[] = [];
  if (filter.geohashes !== undefined) {
    if (
      !Array.isArray(filter.geohashes) ||
      filter.geohashes.length > 64 ||
      !filter.geohashes.every(
        (g) => typeof g === 'string' && GEOHASH_PATTERN.test(g),
      )
    ) {
      throw new Error('Invalid geohash filter');
    }
    geohashes = [...new Set(filter.geohashes)].sort();
  }

  let z5Tiles: string[] = [];
  if (filter.z5Tiles !== undefined) {
    if (
      !Array.isArray(filter.z5Tiles) ||
      filter.z5Tiles.length > 64 ||
      !filter.z5Tiles.every(
        (t) => typeof t === 'string' && Z5_TILE_PATTERN.test(t),
      )
    ) {
      throw new Error('Invalid z5 tile filter');
    }
    z5Tiles = [...new Set(filter.z5Tiles)].sort();
  }

  let epoch: string | undefined;
  if (filter.epoch !== undefined) {
    if (typeof filter.epoch !== 'string' || !HASH.test(filter.epoch)) {
      throw new Error('Invalid epoch filter');
    }
    epoch = filter.epoch;
  }

  let capabilities: string[] = [];
  if (filter.capabilities !== undefined) {
    if (
      !Array.isArray(filter.capabilities) ||
      filter.capabilities.length > 32 ||
      !filter.capabilities.every(
        (c) => typeof c === 'string' && CAPABILITY_PATTERN.test(c),
      )
    ) {
      throw new Error('Invalid capability filter');
    }
    capabilities = [...new Set(filter.capabilities)].sort();
  }

  if (filter.limit !== undefined) {
    if (
      !Number.isInteger(filter.limit) ||
      filter.limit < 1 ||
      filter.limit > MAX_LIMIT
    ) {
      throw new Error(`Discovery limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
  }
  const limit = filter.limit ?? DEFAULT_LIMIT;

  let maxEvents: number | undefined;
  if (filter.maxEvents !== undefined) {
    if (
      !Number.isInteger(filter.maxEvents) ||
      filter.maxEvents < 1 ||
      filter.maxEvents > MAX_EVENTS_UPPER_BOUND
    ) {
      throw new Error(
        `maxEvents must be an integer between 1 and ${MAX_EVENTS_UPPER_BOUND}`,
      );
    }
    maxEvents = filter.maxEvents;
  } else if (mode === 'community') {
    maxEvents = DEFAULT_COMMUNITY_MAX_EVENTS;
  }

  const hasSpatialOrCap =
    filter.bounds !== undefined ||
    geohashes.length > 0 ||
    z5Tiles.length > 0 ||
    filter.includeGlobal === true ||
    capabilities.length > 0;
  if (mode === 'community' && !hasSpatialOrCap && filter.limit === undefined) {
    throw new Error(
      'Community discovery requires a spatial/capability filter or an explicit limit (<= 200)',
    );
  }

  return {
    mode,
    authors,
    bounds: filter.bounds ? ([...filter.bounds] as Bounds) : undefined,
    geohashes,
    z5Tiles,
    epoch,
    capabilities,
    includeGlobal: filter.includeGlobal,
    limit,
    maxEvents,
  };
}

interface EffectiveQuery {
  bounds?: Bounds;
  geohashes: string[];
  z5Tiles: string[];
  wantGlobal: boolean;
  filters: Filter[];
}

function buildQuery(
  config: ValidatedDiscoveryFilter,
  activeBounds: Bounds | undefined,
  includeViews: boolean,
): EffectiveQuery {
  const fromBounds = activeBounds
    ? spatialFilterForBounds(activeBounds, {
        includeGlobal: config.includeGlobal,
      })
    : undefined;
  const geohashes = [
    ...new Set([...config.geohashes, ...(fromBounds?.geohashes ?? [])]),
  ].sort();
  const z5Tiles = [
    ...new Set([...config.z5Tiles, ...(fromBounds?.z5Tiles ?? [])]),
  ].sort();
  const wantGlobal =
    config.includeGlobal !== undefined
      ? config.includeGlobal
      : Boolean(fromBounds?.global);

  const shared: Filter = {
    ...(config.mode === 'trusted' && config.authors.length > 0
      ? { authors: config.authors }
      : {}),
    ...(config.epoch ? { '#epoch': [config.epoch] } : {}),
    ...(config.capabilities.length > 0 ? { '#cap': config.capabilities } : {}),
    limit: config.limit,
  };

  const hasNarrowing =
    geohashes.length > 0 ||
    z5Tiles.length > 0 ||
    wantGlobal ||
    config.epoch !== undefined ||
    config.capabilities.length > 0;

  const filters: Filter[] = [];

  if (!hasNarrowing) {
    filters.push({
      kinds: includeViews && config.authors.length > 0 ? [MAP_KIND, VIEW_KIND] : [MAP_KIND],
      ...shared,
      '#t':
        includeViews && config.authors.length > 0
          ? ['atlas-map', 'atlas-view']
          : ['atlas-map'],
    });
  } else {
    if (geohashes.length > 0) {
      filters.push({
        kinds: [MAP_KIND],
        ...shared,
        '#t': ['atlas-map'],
        '#g': geohashes,
      });
    }
    if (z5Tiles.length > 0 || wantGlobal) {
      const tList = wantGlobal ? [...z5Tiles, GLOBAL_TAG] : z5Tiles;
      filters.push({
        kinds: [MAP_KIND],
        ...shared,
        '#t': tList,
      });
    }
    if (geohashes.length === 0 && z5Tiles.length === 0 && !wantGlobal) {
      // Narrowed solely by epoch and/or capability tags.
      filters.push({
        kinds: [MAP_KIND],
        ...shared,
        '#t': ['atlas-map'],
      });
    }
    if (includeViews && config.authors.length > 0) {
      filters.push({
        kinds: [VIEW_KIND],
        authors: config.authors,
        '#t': ['atlas-view'],
        limit: config.limit,
      });
    }
  }

  if (config.authors.length > 0) {
    filters.push({
      kinds: [5],
      authors: config.authors,
      limit: config.limit,
    });
  }

  return {
    bounds: activeBounds,
    geohashes,
    z5Tiles,
    wantGlobal,
    filters,
  };
}

/**
 * Subscribe to signed Atlas map offers with optional spatial (`bounds`, `#g`, `#t` z5),
 * `#epoch`, and `#cap` filters in either `trusted` (author-pinned) or bounded `community` mode.
 * Returns a handle supporting clean teardown and live viewport re-subscription (`updateBounds`).
 */
export async function watchMapsFiltered(
  url: string,
  filter: DiscoveryFilter,
  accept: (offer: MapOffer, event: Event, meta: DiscoveredOfferMeta) => void,
  signal: AbortSignal,
  report: (message: string) => void = () => {},
  acceptView?: (view: ReturnType<typeof parseViewAnnouncement>) => void,
  options: DiscoveryWatchOptions = {},
): Promise<DiscoveryWatchHandle> {
  const config = validateDiscoveryFilter(filter);
  const authorSet = new Set(config.authors);
  const capabilitySet = new Set(config.capabilities);
  let activeQuery = buildQuery(config, config.bounds, Boolean(acceptView));
  let activeGeohashSet = new Set(activeQuery.geohashes);
  let activeZ5Set = new Set(activeQuery.z5Tiles);

  const relay = await Relay.connect(relayUrl(url), {
    timeout: 10_000,
    abort: signal,
  });
  if (signal.aborted) {
    relay.close();
    signal.throwIfAborted();
  }

  let closed = false;
  let capReported = false;
  const seen = new Map<
    string,
    { event: Event; offer: MapOffer; meta: AnnouncementMeta }
  >();
  const seenViews = new Map<string, Event>();
  const withdrawn = new Map<string, number>();
  const deletedEvents = new Set<string>();
  const deletionLimit =
    config.maxEvents !== undefined ? config.maxEvents * 4 : Infinity;

  relay.onclose = () =>
    report(
      'Discovery relay disconnected; existing map snapshots remain pinned. Reconnect to discover updates.',
    );

  const matchesClientFilter = (
    offer: MapOffer,
    meta: AnnouncementMeta,
  ): boolean => {
    if (config.epoch !== undefined) {
      const offerEpoch = meta.epoch ?? offer.manifest.source?.sha256;
      if (offerEpoch !== config.epoch) return false;
    }
    if (capabilitySet.size > 0) {
      if (!meta.capabilities.some((c) => capabilitySet.has(c))) return false;
    }
    if (
      !activeQuery.wantGlobal &&
      meta.global &&
      meta.geohashes.length === 0 &&
      meta.z5Tiles.length === 0
    ) {
      return false;
    }
    if (activeQuery.bounds !== undefined) {
      if (activeQuery.wantGlobal && meta.global) return true;
      return boundsOverlap(offer.manifest.bounds, activeQuery.bounds);
    }
    if (activeGeohashSet.size > 0 || activeZ5Set.size > 0) {
      if (activeQuery.wantGlobal && meta.global) return true;
      return (
        meta.geohashes.some((g) => activeGeohashSet.has(g)) ||
        meta.z5Tiles.some((t) => activeZ5Set.has(t))
      );
    }
    if (activeQuery.wantGlobal) {
      return meta.global;
    }
    return true;
  };

  const handleEvent = (event: Event) => {
    if (closed) return;
    try {
      if (config.mode === 'trusted' && !authorSet.has(event.pubkey)) return;

      if (event.kind === 5) {
        if (config.mode === 'community' && !authorSet.has(event.pubkey)) {
          // Only honor deletions for publishers we are actively tracking when unpinned.
          let tracked = false;
          for (const entry of seen.values()) {
            if (entry.event.pubkey === event.pubkey) {
              tracked = true;
              break;
            }
          }
          if (!tracked) return;
        }
        if (JSON.stringify(event).length > 256 * 1024) return;
        const deletion = JSON.parse(JSON.stringify(event)) as Event;
        if (
          !verifyEvent(deletion) ||
          deletion.created_at > Math.floor(Date.now() / 1000) + 300
        )
          return;
        options.deleted?.(deletion);
        const keys = new Map<string, boolean>();
        for (const tag of deletion.tags) {
          if (
            tag[0] === 'a' &&
            tag[1]?.startsWith(`${MAP_KIND}:${deletion.pubkey}:atlas/`)
          )
            keys.set(
              `${deletion.pubkey}:${tag[1].slice(`${MAP_KIND}:${deletion.pubkey}:`.length)}`,
              true,
            );
          if (tag[0] === 'e' && HASH.test(tag[1] ?? '')) {
            if (deletedEvents.size < deletionLimit) {
              deletedEvents.add(`${deletion.pubkey}:${tag[1]}`);
            }
            for (const [key, old] of seen)
              if (
                old.event.kind === MAP_KIND &&
                old.event.pubkey === deletion.pubkey &&
                old.event.id === tag[1]
              )
                if (!keys.has(key)) keys.set(key, false);
          }
        }
        for (const [key, addressDeletion] of keys) {
          const old = seen.get(key);
          if (
            (old && old.event.created_at > deletion.created_at) ||
            (withdrawn.get(key) ?? -1) >= deletion.created_at
          )
            continue;
          if (addressDeletion && (withdrawn.has(key) || withdrawn.size < deletionLimit))
            withdrawn.set(key, deletion.created_at);
          seen.delete(key);
          options.withdrawn?.(
            key.slice(`${deletion.pubkey}:atlas/`.length),
            deletion.pubkey,
            deletion,
          );
        }
        return;
      }

      if (event.kind === VIEW_KIND && acceptView) {
        if (!authorSet.has(event.pubkey)) return;
        const parsed = parseViewAnnouncement(event);
        const key = `${event.pubkey}:view:${parsed.recipe.id}`;
        const old = seenViews.get(key);
        if (
          old &&
          (old.created_at > event.created_at ||
            (old.created_at === event.created_at && old.id <= event.id))
        )
          return;
        seenViews.set(key, event);
        acceptView(parsed);
        return;
      }

      const parsed = parseAnnouncement(event);
      if (!matchesClientFilter(parsed.offer, parsed.meta)) return;

      const dTag = parsed.event.tags.find((t) => t[0] === 'd')![1]!;
      const key = `${parsed.event.pubkey}:${dTag}`;
      if (
        (withdrawn.get(key) ?? -1) >= parsed.event.created_at ||
        deletedEvents.has(`${parsed.event.pubkey}:${parsed.event.id}`)
      )
        return;

      const old = seen.get(key);
      if (
        old &&
        (old.event.created_at > parsed.event.created_at ||
          (old.event.created_at === parsed.event.created_at &&
            old.event.id <= parsed.event.id))
      )
        return;

      if (
        !old &&
        config.maxEvents !== undefined &&
        seen.size >= config.maxEvents
      ) {
        if (!capReported) {
          capReported = true;
          report(
            `Community discovery reached ${config.maxEvents}-map cap; zoom in or narrow filters to discover more maps.`,
          );
        }
        return;
      }

      seen.set(key, {
        event: parsed.event,
        offer: parsed.offer,
        meta: parsed.meta,
      });
      const trust: 'trusted' | 'community' =
        config.mode === 'trusted' || authorSet.has(parsed.event.pubkey)
          ? 'trusted'
          : 'community';
      accept(parsed.offer, parsed.event, {
        trust,
        ...parsed.meta,
      });
    } catch {
      /* Invalid, stale or unsupported offers do not enter the catalog. */
    }
  };

  let sub: Subscription;
  const openSubscription = (
    query: EffectiveQuery,
    onReady?: () => void,
  ): Subscription =>
    relay.subscribe(query.filters, {
      onevent: handleEvent,
      oneose() {
        if (closed) return;
        onReady?.();
        options.ready?.();
        report('Listening for signed map offers. Choose discovered maps below.');
      },
    });

  sub = openSubscription(activeQuery);

  const updateBounds = (
    bounds: [number, number, number, number],
    updateOptions?: { ready?: () => void },
  ) => {
    validateBounds(bounds);
    if (closed || !relay.connected) return;
    const nextBounds: Bounds = [...bounds];
    activeQuery = buildQuery(config, nextBounds, Boolean(acceptView));
    activeGeohashSet = new Set(activeQuery.geohashes);
    activeZ5Set = new Set(activeQuery.z5Tiles);

    // Evict offers outside the new viewport so panning never wedges against maxEvents.
    for (const [key, entry] of seen) {
      if (!matchesClientFilter(entry.offer, entry.meta)) {
        seen.delete(key);
      }
    }
    capReported = false;

    const prevSub = sub;
    prevSub.oneose = undefined;
    try {
      prevSub.close('viewport updated');
    } catch {
      /* Socket closed concurrently; skip resubscribe below if disconnected. */
    }
    if (closed || !relay.connected) return;
    sub = openSubscription(activeQuery, updateOptions?.ready);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    relay.onclose = null;
    // This subscription owns the socket, so a wire CLOSE is unnecessary.
    // nostr-tools defers send() through a promise; sub.close() followed by
    // relay.close() otherwise writes that frame after the socket has closed.
    sub.oneose = undefined;
    sub.receivedEose();
    sub.closed = true;
    relay.close();
  };
  signal.addEventListener('abort', close, { once: true });

  return { close, updateBounds };
}

/** Keep subscriptions open after EOSE; silence is never evidence of global absence. */
export async function watchMaps(
  url: string,
  authors: string[],
  accept: (offer: MapOffer, event: Event) => void,
  signal: AbortSignal,
  report: (message: string) => void = () => {},
  acceptView?: (view: ReturnType<typeof parseViewAnnouncement>) => void,
  options: DiscoveryWatchOptions = {},
): Promise<() => void> {
  const handle = await watchMapsFiltered(
    url,
    { mode: 'trusted', authors },
    (offer, event) => accept(offer, event),
    signal,
    report,
    acceptView,
    options,
  );
  return handle.close;
}

export async function publishAnnouncement(
  url: string,
  event: Event,
  timeoutMs = 10_000,
  signal?: AbortSignal,
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error('Invalid relay publication timeout');
  signal?.throwIfAborted();
  const relay = new Relay(relayUrl(url), { enableReconnect: false });
  const started = performance.now();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      relay.close();
      reject(signal?.reason ?? new DOMException('Publication aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([
      aborted,
      (async () => {
        await relay.connect({ timeout: timeoutMs });
        signal?.throwIfAborted();
        relay.publishTimeout = Math.max(1, timeoutMs - (performance.now() - started));
        await relay.publish(event);
      })(),
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    relay.close();
  }
}
