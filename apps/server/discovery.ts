import type { ServerWebSocket } from "bun";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  type Event,
} from "nostr-tools/pure";
import { Relay } from "nostr-tools/relay";
import { toHex, fromHex } from "@hashtree/core";
import {
  buildTreeIndex,
  IndexedTree,
  type TreeIndex,
} from "../../packages/hashtree/src/build";
import {
  mapAnnouncement,
  parseAnnouncement,
  publishAnnouncement,
  relayUrl,
  MAP_KIND,
} from "../../packages/hashtree/src/discovery";
import { parseCatalog, type MapOffer } from "../../packages/format/src/catalog";
import {
  FORMAT_VERSION,
  HEADER_SIZE,
  decodeIndex,
  parseHeader,
  type DataFamilyV4,
} from "../../packages/format/src/index";
import { compareUtf8 } from "../../packages/format/src/merkle";
import {
  familyV4ToManifestEntry,
  signRootManifest,
  validateRootManifestContent,
  verifyRootManifestEvent,
  type RootManifestContent,
  type RootManifestFamilyEntry,
  type VerifiedRootManifest,
} from "../../packages/format/src/root-manifest";
import {
  isCanonicalZ5ShardId,
  shardIdToNostrTag,
} from "../../packages/provisioning/src/shards";
import {
  openV4ArchiveBlobIndex,
  remoteTargetsFromRootManifest,
  type V4ArchiveBlobIndex,
} from "../../packages/acquisition/src/merkle-sync";
import { parseViewRecipe } from "../../packages/views/src/index";
import {
  viewAnnouncement,
  parseViewAnnouncement,
} from "../../packages/views/src/announcement";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import {
  parseBlossomUrls,
  type FipsProvider,
} from "../../packages/hashtree/src/offer";
import type { MapAccessStore } from "./map-access";
import {
  encodeNpub,
  type AnnouncementServerMeta,
  type ServerIdentity,
} from "./identity";
import {
  SNAPSHOT_ANNOUNCEMENT_KIND,
  SNAPSHOT_ANNOUNCEMENT_TAG_T,
  signSnapshotAnnouncement,
  verifySnapshotAnnouncement,
  type VerifiedSnapshotAnnouncement,
} from "./canonical-snapshot";

export interface AnnouncementRelayStatus {
  relay: string;
  status: "ok" | "pending" | "error";
  error?: string;
}

export interface AnnouncementRecord {
  id: string;
  kind: number;
  dTag?: string;
  mapId?: string;
  title: string;
  summary: string;
  createdAt: number;
  expiresAt?: number;
  relayStatuses: AnnouncementRelayStatus[];
  event: Event;
}

export interface AnnouncementsInspectorView {
  npub: string;
  pubkeyHex: string;
  relays: string[];
  kind0: AnnouncementRecord | null;
  maps: AnnouncementRecord[];
  rootManifests: AnnouncementRecord[];
  canonicalSnapshots: AnnouncementRecord[];
  lastPublishedAt: string | null;
}

export type SnapshotRelaySubscriber = (
  url: string,
  onEvent: (event: Event) => void,
  signal: AbortSignal,
) => Promise<void>;

export interface DiscoveryDelivery {
  origin: string;
  httpEnabled: boolean;
  fips: FipsProvider[];
  relays: string[];
  blossomUrls?: string[];
}
export interface DiscoveryPeerData {
  subscriptions: Map<string, Record<string, unknown>[]>;
  remoteAddress?: string;
}
export type DiscoveryPeer = ServerWebSocket<DiscoveryPeerData>;

export interface DiscoveryRateLimitOptions {
  maxGlobalConnections?: number;
  maxConnectionsPerIp?: number;
  maxMessagesPerWindow?: number;
  messageWindowMs?: number;
}

export interface PublishRootManifestOptions {
  collection: string;
  revision: string;
  /** Optional Compact World base archive root digest (64 lowercase hex). */
  baseWorldRoot?: string;
  /** Explicit served map IDs to include; defaults to all live public v4 shard maps. */
  mapIds?: readonly string[];
  /** Optional explicit shard->family map (merged with or used instead of served maps). */
  shards?: RootManifestContent["shards"];
  /** Optional per-family validity windows (`{ [familyId]: { validFrom?, validUntil? } }`). */
  validity?: Record<string, { validFrom?: string; validUntil?: string }>;
  /** Optional unix timestamp in seconds for `createdAt` (defaults to monotonic now). */
  createdAt?: number;
  /** Optional NIP-40 expiration unix timestamp in seconds. */
  expiration?: number;
  /** Whether to publish to configured external discovery relays (default: true). */
  publish?: boolean;
}

export interface MerkleDeltaSyncPlanRequest {
  /** Optional local hosted v4 map ID to reuse SHA-256 blocks from. */
  previousMapId?: string;
  /** Published root manifest key `"<collection>/<revision>"` on this host. */
  manifestKey?: string;
  /** Optional signed `kind:30065` event object (used when comparing against a remote manifest). */
  manifestEvent?: unknown;
  /** Canonical `z5/<x>/<y>` shard ID inside the root manifest to compare. */
  shard: string;
  /** Optional subset of family IDs; defaults to all families in the shard. */
  families?: string[];
}

export interface MerkleDeltaSyncPlanFamily {
  familyId: string;
  status: "unchanged" | "delta" | "new";
  remoteMerkleRoot: string;
  localMerkleRoot: string | null;
  remoteDirectoryRootHash: string;
  remoteBytes: number;
  remoteBlockCount: number;
  localBytes: number | null;
  localBlockCount: number | null;
  tilePack?: { minZoom: number; packSize: 4 | 8 };
  validFrom?: string;
  validUntil?: string;
}

export interface MerkleDeltaSyncPlanResult {
  collection: string;
  revision: string;
  publisherPubkey: string;
  shard: string;
  previousMapId: string | null;
  previousMapName: string | null;
  localBlobCount: number;
  summary: {
    totalFamilies: number;
    unchangedFamilies: number;
    deltaFamilies: number;
    newFamilies: number;
    totalRemoteBytes: number;
    guaranteedZeroTransferBytes: number;
    unchangedBlocks: number;
    totalRemoteBlocks: number;
  };
  families: MerkleDeltaSyncPlanFamily[];
}

interface Publication {
  id: string;
  state: "indexing" | "ready" | "failed";
  completed: number;
  bytes: number;
  message: string;
  event?: Event;
  offer?: MapOffer;
  /** ATLAS v4 family Merkle descriptors (`FAM1` roots) when the served archive is v4. */
  families?: DataFamilyV4[];
  lastEventAt?: number;
  relayErrors?: string[];
  relayPending?: boolean;
}
interface RelayWork {
  key: string;
  event: Event;
  urls: string[];
  controller: AbortController;
  finish: (errors: string[]) => Promise<void>;
}

function normalizeWsIp(remoteAddress?: string): string {
  if (!remoteAddress) return "unknown";
  return remoteAddress.replace(/^::ffff:/i, "");
}

function parseLimit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

async function inspectArchiveV4Families(
  filePath: string,
): Promise<DataFamilyV4[]> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size < HEADER_SIZE) return [];
    const headerBuf = new Uint8Array(HEADER_SIZE);
    let read = 0;
    while (read < HEADER_SIZE) {
      const { bytesRead } = await handle.read(
        headerBuf,
        read,
        HEADER_SIZE - read,
        read,
      );
      if (!bytesRead) return [];
      read += bytesRead;
    }
    const header = parseHeader(headerBuf);
    if (header.version !== FORMAT_VERSION || header.fileLength !== st.size) {
      return [];
    }
    const footerLen = header.fileLength - header.indexOffset;
    const footerBuf = new Uint8Array(footerLen);
    let at = 0;
    while (at < footerLen) {
      const { bytesRead } = await handle.read(
        footerBuf,
        at,
        footerLen - at,
        header.indexOffset + at,
      );
      if (!bytesRead) return [];
      at += bytesRead;
    }
    const index = await decodeIndex(header, footerBuf);
    return [...index.families].sort((a, b) => compareUtf8(a.id, b.id));
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface AnnouncementNativePeer {
  npub: string;
  fipsAddr?: string;
}

const VALID_NPUB_TAG_RE = /^npub1[02-9ac-hj-np-z]{58}$/i;
const VALID_FIPS_ADDR_TAG_RE =
  /^(udp|tcp):\/\/(\[[0-9a-fA-F:]+\]|[0-9]{1,3}(?:\.[0-9]{1,3}){3}):[0-9]{1,5}$/i;

/** Sign a `kind:30064` map offer, attaching deterministic v4 `family-root`, native FIPS peer tags, and optional server profile metadata. */
export function signOfferWithV4Families(
  offer: MapOffer,
  secret: Uint8Array,
  time: number,
  families?: readonly DataFamilyV4[],
  serverMeta?: AnnouncementServerMeta,
  nativePeer?: AnnouncementNativePeer | null,
): Event {
  const base = mapAnnouncement(offer, secret, time);
  const validNpub =
    nativePeer?.npub && VALID_NPUB_TAG_RE.test(nativePeer.npub.trim())
      ? nativePeer.npub.trim().toLowerCase()
      : undefined;
  const validFipsAddr =
    nativePeer?.fipsAddr &&
    VALID_FIPS_ADDR_TAG_RE.test(nativePeer.fipsAddr.trim())
      ? nativePeer.fipsAddr.trim().toLowerCase()
      : undefined;
  if (!families?.length && !serverMeta && !validNpub && !validFipsAddr) {
    return base;
  }
  const tags = base.tags.map((t) => [...t]);
  if (validNpub && !tags.some((t) => t[0] === "native-peer")) {
    tags.push(["native-peer", validNpub]);
  }
  if (validFipsAddr && !tags.some((t) => t[0] === "fips-addr")) {
    tags.push(["fips-addr", validFipsAddr]);
  }
  if (families?.length) {
    if (offer.manifest.shard && isCanonicalZ5ShardId(offer.manifest.shard)) {
      const shardTag = shardIdToNostrTag(offer.manifest.shard);
      if (!tags.some((t) => t[0] === "t" && t[1] === shardTag)) {
        tags.push(["t", shardTag]);
      }
    }
    const sorted = [...families].sort((a, b) => compareUtf8(a.id, b.id));
    const seen = new Set<string>();
    for (const fam of sorted) {
      const key = `${fam.id}\0${fam.merkleRoot}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(["family-root", fam.id, fam.merkleRoot, fam.directoryRootHash]);
    }
  }
  let content = base.content;
  if (serverMeta) {
    const parsed = JSON.parse(base.content) as Record<string, unknown>;
    parsed.server = serverMeta;
    content = JSON.stringify(parsed);
  }
  const event = finalizeEvent(
    {
      kind: base.kind,
      created_at: base.created_at,
      tags,
      content,
    },
    secret,
  );
  parseAnnouncement(event, time);
  return event;
}

/** Run `buildTreeIndex` off the main HTTP event loop in a dedicated Worker thread. */
function buildTreeIndexOffThread(
  path: string,
  output: string,
  options: {
    signal?: AbortSignal;
    progress?: (bytes: number, total: number) => void;
  },
): Promise<TreeIndex> {
  if (typeof Worker === "undefined") {
    return buildTreeIndex(path, output, options);
  }
  return new Promise<TreeIndex>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(options.signal.reason ?? new Error("Aborted"));
      return;
    }
    const worker = new Worker(
      new URL("./tree-index-worker.ts", import.meta.url).href,
    );
    let settled = false;
    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
      try {
        worker.terminate();
      } catch {}
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        worker.postMessage({ type: "cancel" });
      } catch {}
      cleanup();
      rejectPromise(
        options.signal?.reason ?? new Error("Hashtree indexing aborted"),
      );
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<any>) => {
      if (settled) return;
      const msg = event.data;
      if (msg?.type === "progress") {
        options.progress?.(msg.completed, msg.total);
      } else if (msg?.type === "done") {
        settled = true;
        cleanup();
        resolvePromise(msg.info as TreeIndex);
      } else if (msg?.type === "error") {
        settled = true;
        cleanup();
        rejectPromise(new Error(String(msg.error ?? "Tree indexing failed")));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(
        new Error(event.message || "Hashtree index worker crashed"),
      );
    };
    worker.postMessage({ type: "start", path, output });
  });
}

export function resolveLocalRelayUrl(
  requestUrl: URL,
  publicBaseUrl?: string,
): string {
  const trimmed = publicBaseUrl?.trim();
  if (trimmed) {
    try {
      const pub = new URL(trimmed);
      if (pub.protocol === "https:" || pub.protocol === "http:") {
        return `${pub.protocol === "https:" ? "wss:" : "ws:"}//${pub.host}/nostr`;
      }
    } catch {
      // Fall back to request URL below.
    }
  }
  return `${requestUrl.protocol === "https:" ? "wss:" : "ws:"}//${requestUrl.host}/nostr`;
}

/** This host's read-only Nostr relay. It never accepts or forwards third-party events. */
export class MapDiscovery {
  readonly jobs = new Map<string, Publication>();
  readonly views = new Map<string, Event>();
  readonly rootManifests = new Map<string, Event>();
  readonly snapshotAnnouncements = new Map<string, Event>();
  onChange?: (reason: string, immediate?: boolean) => void;
  getActiveCanonicalSnapshot?: () => VerifiedSnapshotAnnouncement | null;
  getPublicBaseUrl?: () => string | undefined;
  getNativePeerInfo?: () => AnnouncementNativePeer | null;
  private viewRevisions = new Map<string, Event>();
  private defaultView?: string;
  private viewWrites: Promise<unknown> = Promise.resolve();
  private rootManifestWrites: Promise<unknown> = Promise.resolve();
  private snapshotWrites: Promise<unknown> = Promise.resolve();
  private discoveredSnapshots = new Map<string, VerifiedSnapshotAnnouncement>();
  private snapshotSubAborts = new Map<string, AbortController>();
  private pendingSnapshots = new Set<string>();
  private snapshotRelayErrors = new Map<string, string[]>();
  private indexes = new Map<string, IndexedTree>();
  private v4Indexes = new Map<string, V4ArchiveBlobIndex>();
  private peers = new Set<DiscoveryPeer>();
  private connectionsByIp = new Map<string, number>();
  private messageRatesByIp = new Map<
    string,
    { windowStart: number; count: number; violations: number }
  >();
  private maxGlobalConnections: number;
  private maxConnectionsPerIp: number;
  private maxMessagesPerWindow: number;
  private messageWindowMs: number;
  private pending?: Promise<void>;
  private automatic?: ReturnType<typeof setInterval>;
  private automaticBusy = false;
  private delivery?: DiscoveryDelivery;
  private lastOrigin = "http://localhost";
  private withdrawals = new Map<string, Event>();
  private lastRelayAttempt = 0;
  private announcementWrites: Promise<unknown> = Promise.resolve();
  private pendingWithdrawals = new Set<string>();
  private pendingViews = new Set<string>();
  private pendingRootManifests = new Set<string>();
  private rootManifestRelayErrors = new Map<string, string[]>();
  private lastPublishedAt: string | null = null;
  private relayWork = new Map<string, RelayWork>();
  private relayActive = new Map<RelayWork, Promise<void>>();
  private updateAnnouncements<T>(work: () => Promise<T>): Promise<T> {
    const next = this.announcementWrites.then(work);
    this.announcementWrites = next.catch(() => {});
    return next;
  }
  get accessStore(): MapAccessStore | undefined {
    return this.mapAccess;
  }
  private isPrivate(id: string): boolean {
    return this.mapAccess?.isPrivate(id) ?? false;
  }
  private isFipsOnly(id: string): boolean {
    return !this.isPrivate(id) && (this.mapAccess?.isFipsOnly(id) ?? false);
  }
  private serverMeta(): AnnouncementServerMeta | undefined {
    return this.identity?.announcementServerMeta();
  }
  private isLive(job: Publication) {
    const live = this.maps().find((m) => m.id === job.id);
    return (
      job.state === "ready" &&
      live &&
      live.offer.manifest.snapshot === job.offer?.manifest.snapshot
    );
  }
  private liveJobsByRoot(root: string): Publication[] {
    return [...this.jobs.values()].filter(
      (j) => this.isLive(j) && j.offer?.hashtree?.root === root,
    );
  }
  /** Every data transport uses the same current served-map allow-list. */
  async getBlob(hash: string, peerId?: string): Promise<Uint8Array | null> {
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const authorizedJobs = [...this.jobs.values()].filter((j) => {
      if (!this.isLive(j)) return false;
      if (!this.isPrivate(j.id)) return !!j.event;
      if (!peerId || !this.mapAccess) return false;
      return this.mapAccess.canAccess(j.id, { fipsPeerId: peerId });
    });
    const roots = new Set(
      authorizedJobs
        .map((j) => j.offer?.hashtree?.root)
        .filter((r): r is string => !!r),
    );
    for (const root of roots) {
      const index = this.indexes.get(root);
      if (!index) continue;
      const bytes = await index.get(hash);
      if (bytes) return bytes;
    }
    for (const job of authorizedJobs) {
      const v4 = this.v4Indexes.get(job.id);
      if (!v4 || !v4.has(hash)) continue;
      const bytes = await v4.readBlob(hash);
      if (bytes) return bytes;
    }
    return null;
  }
  publishedOffers(): MapOffer[] {
    return [...this.jobs.values()]
      .filter((j) => this.isLive(j) && !this.isPrivate(j.id) && j.event && j.offer)
      .map((j) => j.offer!);
  }
  publishedMap(root: string) {
    return this.publishedOffers().find((m) => m.hashtree?.root === root);
  }
  /** All live offers matching a served root, preferring public published offers first. */
  liveMapsByRoot(root: string): MapOffer[] {
    const jobs = this.liveJobsByRoot(root);
    const offers: MapOffer[] = [];
    for (const job of jobs) {
      if (!this.isPrivate(job.id) && job.event && job.offer) {
        offers.push(job.offer);
      }
    }
    for (const job of jobs) {
      if (!this.isPrivate(job.id)) continue;
      const offer = this.offerFor(
        job,
        this.delivery?.origin ?? this.lastOrigin,
      );
      if (offer) offers.push(offer);
    }
    return offers;
  }
  /** Live offer for a served root, including private maps for authenticated FIPS/HTTP callers. */
  liveMapByRoot(root: string): MapOffer | undefined {
    return this.liveMapsByRoot(root)[0];
  }
  /** Live Hashtree offer for an admin route (e.g. Private Invite Descriptors), even for private maps. */
  offerForAdmin(id: string): MapOffer | undefined {
    const job = this.jobs.get(id);
    if (!job || !this.isLive(job)) return undefined;
    return this.offerFor(job, this.delivery?.origin ?? this.lastOrigin);
  }
  /** Catalog offers visible to an HTTP caller: public offers plus authorized private offers. */
  authorizedOffers(
    request: Request,
    remoteAddress?: string,
  ): {
    maps: MapOffer[];
    hasPrivate: boolean;
    headers: Record<string, string>;
  } {
    const maps: MapOffer[] = [];
    let hasPrivate = false;
    for (const job of this.jobs.values()) {
      if (!this.isLive(job)) continue;
      if (!this.isPrivate(job.id)) {
        if (job.event && job.offer) maps.push(job.offer);
        continue;
      }
      if (!this.mapAccess) continue;
      if (
        !this.mapAccess.canAccessRequest(job.id, request, remoteAddress).allowed
      )
        continue;
      const offer = this.offerFor(
        job,
        this.delivery?.origin ?? this.lastOrigin,
      );
      if (offer) {
        maps.push(offer);
        hasPrivate = true;
      }
    }
    const hasAuthHeader = Boolean(
      request.headers.get("Authorization")?.trim(),
    );
    const headers =
      hasPrivate || hasAuthHeader
        ? this.mapAccess
          ? this.mapAccess.privateHeaders()
          : {
              "Cache-Control": "private, no-store",
              Vary: "Authorization",
            }
        : { "Cache-Control": "no-store" };
    return { maps, hasPrivate, headers };
  }
  get relayUrls() {
    return (
      this.delivery?.relays ??
      (process.env.ATLAS_DISCOVERY_RELAYS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
  }
  async setDelivery(value: DiscoveryDelivery) {
    await this.updateAnnouncements(async () => {
      this.delivery = value;
      this.lastOrigin = value.origin;
      this.syncSnapshotSubscriptions();
      await this.refreshAnnouncementsNow(true);
    });
  }
  /** Immediately withdraw (public -> private) or publish (private -> public) on access policy change. */
  async handleAccessChange(mapId: string) {
    if (this.abort.signal.aborted) return;
    await this.updateAnnouncements(async () => {
      const job = this.jobs.get(mapId);
      if (!job || !this.isLive(job)) return;
      const origin = this.delivery?.origin ?? this.lastOrigin;
      if (this.isPrivate(mapId)) {
        const offer = this.offerFor(job, origin);
        if (offer) job.offer = offer;
        if (job.event) {
          await this.withdraw(job);
          job.message = "Private map; withdrawn from public discovery relays.";
          await this.save(job);
          this.onChange?.("access-private", true);
        }
      } else {
        const offer = this.offerFor(job, origin);
        if (offer) {
          job.offer = offer;
          job.event = signOfferWithV4Families(
            offer,
            this.key,
            this.timestamp(job),
            job.families,
            this.serverMeta(),
            this.getNativePeerInfo?.(),
          );
          job.lastEventAt = job.event.created_at;
          this.lastPublishedAt = new Date().toISOString();
          this.withdrawals.delete(job.id);
          this.pendingWithdrawals.delete(job.id);
          await this.saveWithdrawals();
          this.broadcast(job.event);
          this.announceMap(job);
          await this.save(job);
          this.onChange?.("access-public", true);
        } else if (job.event) {
          await this.withdraw(job);
          job.message = "No active public transport for this map exposure.";
          await this.save(job);
          this.onChange?.("access-updated", true);
        }
      }
    });
  }
  private timestamp(job?: Publication) {
    return Math.max(
      Math.floor(Date.now() / 1000),
      Math.max(
        job?.lastEventAt ?? job?.event?.created_at ?? 0,
        job ? (this.withdrawals.get(job.id)?.created_at ?? 0) : 0,
      ) + 1,
    );
  }
  /** Coalesce by address, cancel obsolete sends and keep network I/O off the mutation path. */
  private queueRelay(key: string, event: Event, finish: RelayWork["finish"]) {
    const previous = this.relayWork.get(key);
    if (
      previous?.event.id === event.id &&
      JSON.stringify(previous.urls) === JSON.stringify(this.relayUrls) &&
      !previous.controller.signal.aborted
    )
      return;
    previous?.controller.abort();
    const work: RelayWork = {
      key,
      event,
      urls: [...this.relayUrls],
      controller: new AbortController(),
      finish,
    };
    this.relayWork.set(key, work);
    queueMicrotask(() => this.pumpRelays());
  }
  private pumpRelays() {
    if (this.abort.signal.aborted) return;
    for (const work of this.relayWork.values()) {
      if (this.relayActive.size >= 4) break;
      if (this.relayActive.has(work)) continue;
      const run = (async () => {
        const errors: string[] = [];
        await Promise.all(
          work.urls.map(async (url) => {
            try {
              await this.publishRelay(
                url,
                work.event,
                10_000,
                work.controller.signal,
              );
            } catch (error) {
              if (!work.controller.signal.aborted)
                errors.push(`${url}: ${String(error)}`);
            }
          }),
        );
        // A newer offer or withdrawal supersedes this result; never persist stale status.
        if (
          this.relayWork.get(work.key) === work &&
          !work.controller.signal.aborted
        )
          await this.updateAnnouncements(async () => {
            if (
              this.relayWork.get(work.key) === work &&
              !work.controller.signal.aborted
            )
              await work.finish(errors);
          });
      })()
        .catch((error) => console.error("Discovery relay publication:", error))
        .finally(() => {
          this.relayActive.delete(work);
          if (this.relayWork.get(work.key) === work)
            this.relayWork.delete(work.key);
          this.pumpRelays();
        });
      this.relayActive.set(work, run);
    }
  }
  private announceMap(job: Publication) {
    const event = job.event!;
    job.relayPending = this.relayUrls.length > 0;
    job.relayErrors = [];
    job.message = job.relayPending
      ? "Published locally; sending signed discovery announcements…"
      : "Published locally; no external discovery relays configured.";
    this.queueRelay(`map:${job.id}`, event, async (errors) => {
      if (this.jobs.get(job.id) !== job || job.event?.id !== event.id) return;
      job.relayPending = false;
      job.relayErrors = errors;
      job.message = errors.length
        ? "Published locally; discovery relay delivery will retry."
        : "Published with the current delivery settings.";
      await this.save(job);
      this.onChange?.("relay", true);
    });
  }
  private announceWithdrawal(id: string, event: Event) {
    this.pendingWithdrawals.add(id);
    this.queueRelay(`map:${id}`, event, async (errors) => {
      if (this.withdrawals.get(id)?.id !== event.id) return;
      if (!errors.length) this.pendingWithdrawals.delete(id);
      const job = this.jobs.get(id);
      if (job && !job.event) {
        job.relayPending = false;
        job.relayErrors = errors;
        await this.save(job);
      }
    });
  }
  private announceView(event: Event) {
    const id = parseViewAnnouncement(event).recipe.id;
    this.pendingViews.add(id);
    this.queueRelay(`view:${id}`, event, async (errors) => {
      if (this.views.get(id)?.id !== event.id) return;
      if (!errors.length) this.pendingViews.delete(id);
    });
  }
  private announceRootManifest(key: string, event: Event) {
    this.pendingRootManifests.add(key);
    this.rootManifestRelayErrors.set(key, []);
    this.queueRelay(`root-manifest:${key}`, event, async (errors) => {
      if (this.rootManifests.get(key)?.id !== event.id) return;
      this.rootManifestRelayErrors.set(key, errors);
      if (!errors.length) this.pendingRootManifests.delete(key);
      else this.pendingRootManifests.delete(key);
      this.onChange?.("root-manifest-relay", true);
    });
  }
  private announceSnapshot(dTag: string, event: Event) {
    this.pendingSnapshots.add(dTag);
    this.snapshotRelayErrors.set(dTag, []);
    this.queueRelay(`snapshot:${dTag}`, event, async (errors) => {
      if (this.snapshotAnnouncements.get(dTag)?.id !== event.id) return;
      this.snapshotRelayErrors.set(dTag, errors);
      this.pendingSnapshots.delete(dTag);
      this.onChange?.("canonical-snapshot-relay", true);
    });
  }
  /** Ingest and strictly verify a `kind:30066` snapshot announcement event (NIP-33 latest-per-address). */
  ingestDiscoveredSnapshotEvent(
    event: unknown,
  ): VerifiedSnapshotAnnouncement | null {
    let verified: VerifiedSnapshotAnnouncement;
    try {
      verified = verifySnapshotAnnouncement(event, {
        maxFutureSkewSeconds: 300,
      });
    } catch {
      return null;
    }
    const key = `${verified.pubkey}:${verified.dTag}`;
    const existing = this.discoveredSnapshots.get(key);
    if (
      existing &&
      (existing.createdAt > verified.createdAt ||
        (existing.createdAt === verified.createdAt &&
          existing.eventId <= verified.eventId))
    ) {
      return structuredClone(existing);
    }
    if (!existing && this.discoveredSnapshots.size >= 200) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [k, v] of this.discoveredSnapshots) {
        if (v.createdAt < oldestAt) {
          oldestAt = v.createdAt;
          oldestKey = k;
        }
      }
      if (oldestKey) this.discoveredSnapshots.delete(oldestKey);
    }
    this.discoveredSnapshots.set(key, verified);
    this.onChange?.("canonical-snapshot-discovered", true);
    return structuredClone(verified);
  }
  /** Return all verified `kind:30066` monthly snapshot announcements discovered or published locally. */
  discoveredSnapshotAnnouncements(): VerifiedSnapshotAnnouncement[] {
    return [...this.discoveredSnapshots.values()]
      .sort(
        (a, b) =>
          b.createdAt - a.createdAt || a.eventId.localeCompare(b.eventId),
      )
      .map((item) => structuredClone(item));
  }
  /** Lookup a verified `kind:30066` snapshot announcement by its 64-hex Nostr event ID. */
  getSnapshotAnnouncementById(
    eventId: string,
  ): VerifiedSnapshotAnnouncement | undefined {
    const target = eventId.trim().toLowerCase();
    for (const item of this.discoveredSnapshots.values()) {
      if (item.eventId === target) return structuredClone(item);
    }
    for (const ev of this.snapshotAnnouncements.values()) {
      if (ev.id === target) {
        try {
          return verifySnapshotAnnouncement(ev, {
            now: Math.max(Math.floor(Date.now() / 1000), ev.created_at),
          });
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }
  /** Persist, broadcast locally, and publish a signed `kind:30066` event to configured Nostr relays. */
  async publishSnapshotEvent(
    event: Event,
    options: { relays?: string[]; timeoutMs?: number } = {},
  ): Promise<{
    announcement: VerifiedSnapshotAnnouncement;
    relays: { published: string[]; failed: string[] };
  }> {
    const run = async () => {
      if (this.abort.signal.aborted) {
        throw new Error("Discovery host is closed");
      }
      const verified = verifySnapshotAnnouncement(event, {
        now: Math.max(Math.floor(Date.now() / 1000), event.created_at),
      });
      const dTag = verified.dTag;
      const nextMap = new Map(this.snapshotAnnouncements).set(
        dTag,
        verified.rawEvent,
      );
      const path = join(this.directory, "snapshot-announcements.json");
      await writeFile(
        path + ".tmp",
        JSON.stringify({ announcements: [...nextMap.values()] }),
      );
      await rename(path + ".tmp", path);
      this.snapshotAnnouncements.set(dTag, verified.rawEvent);
      this.discoveredSnapshots.set(`${verified.pubkey}:${dTag}`, verified);
      this.lastPublishedAt = new Date().toISOString();
      this.broadcast(verified.rawEvent);

      const urls = [
        ...new Set(
          (options.relays ?? this.relayUrls)
            .map((u) => u.trim())
            .filter(Boolean),
        ),
      ];
      const timeoutMs = options.timeoutMs ?? 10_000;
      const published: string[] = [];
      const failed: string[] = [];
      const errorStrings: string[] = [];

      this.pendingSnapshots.add(dTag);
      try {
        await Promise.all(
          urls.map(async (url) => {
            try {
              await this.publishRelay(
                url,
                verified.rawEvent,
                timeoutMs,
                this.abort.signal,
              );
              published.push(url);
            } catch (error) {
              failed.push(url);
              errorStrings.push(
                `${url}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }),
        );
      } finally {
        this.pendingSnapshots.delete(dTag);
      }
      this.snapshotRelayErrors.set(dTag, errorStrings);
      this.onChange?.("canonical-snapshot", true);
      return {
        announcement: structuredClone(verified),
        relays: { published, failed },
      };
    };
    const write = this.snapshotWrites.then(run);
    this.snapshotWrites = write.catch(() => {});
    return write;
  }
  private syncSnapshotSubscriptions() {
    if (this.abort.signal.aborted) return;
    const desired = new Set<string>();
    for (const raw of this.relayUrls) {
      try {
        desired.add(relayUrl(raw));
      } catch {
        /* Skip invalid relay URLs. */
      }
    }
    for (const [url, controller] of this.snapshotSubAborts) {
      if (!desired.has(url)) {
        controller.abort();
        this.snapshotSubAborts.delete(url);
      }
    }
    for (const url of desired) {
      if (this.snapshotSubAborts.has(url)) continue;
      const controller = new AbortController();
      this.snapshotSubAborts.set(url, controller);
      const combined = AbortSignal.any([this.abort.signal, controller.signal]);
      void this.runSnapshotSubscription(url, combined)
        .catch(() => {})
        .finally(() => {
          if (this.snapshotSubAborts.get(url) === controller) {
            this.snapshotSubAborts.delete(url);
          }
        });
    }
  }
  private async runSnapshotSubscription(
    url: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    if (this.subscribeSnapshotRelay) {
      await this.subscribeSnapshotRelay(
        url,
        (ev) => {
          this.ingestDiscoveredSnapshotEvent(ev);
        },
        signal,
      );
      return;
    }
    const relay = new Relay(url, { enableReconnect: false });
    let closed = false;
    let sub: ReturnType<Relay["subscribe"]> | undefined;
    const done = Promise.withResolvers<void>();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", cleanup);
      relay.onclose = null;
      if (sub) {
        sub.oneose = undefined;
        sub.closed = true;
      }
      try {
        relay.close();
      } catch {}
      done.resolve();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    relay.onclose = cleanup;
    try {
      const connectPromise = relay.connect({ timeout: 10_000 });
      void connectPromise.catch(() => {});
      await Promise.race([connectPromise, done.promise]);
      if (closed || signal.aborted) return;
      sub = relay.subscribe(
        [
          {
            kinds: [SNAPSHOT_ANNOUNCEMENT_KIND],
            "#t": [SNAPSHOT_ANNOUNCEMENT_TAG_T],
            limit: 50,
          },
        ],
        {
          onevent: (ev) => {
            if (!closed) this.ingestDiscoveredSnapshotEvent(ev);
          },
          oneose() {},
        },
      );
      await done.promise;
    } catch {
      /* Relay offline or unreachable; refreshed on next announcement tick. */
    } finally {
      cleanup();
    }
  }
  /** Perform a bounded one-shot fetch (REQ -> EOSE) of `kind:30066` events from configured relays. */
  async syncSnapshotAnnouncements(options: {
    timeoutMs?: number;
    relays?: string[];
  } = {}): Promise<VerifiedSnapshotAnnouncement[]> {
    if (this.abort.signal.aborted) return this.discoveredSnapshotAnnouncements();
    const timeoutMs = options.timeoutMs ?? 3_000;
    const urls: string[] = [];
    for (const raw of options.relays ?? this.relayUrls) {
      try {
        const normalized = relayUrl(raw);
        if (!urls.includes(normalized)) urls.push(normalized);
      } catch {
        /* Skip invalid relay URLs. */
      }
    }
    this.syncSnapshotSubscriptions();
    await Promise.all(
      urls.map(async (url) => {
        const timerSignal = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([this.abort.signal, timerSignal]);
        if (this.subscribeSnapshotRelay) {
          await this.subscribeSnapshotRelay(
            url,
            (ev) => {
              this.ingestDiscoveredSnapshotEvent(ev);
            },
            signal,
          ).catch(() => {});
          return;
        }
        const relay = new Relay(url, { enableReconnect: false });
        let closed = false;
        let sub: ReturnType<Relay["subscribe"]> | undefined;
        const done = Promise.withResolvers<void>();
        const cleanup = () => {
          if (closed) return;
          closed = true;
          signal.removeEventListener("abort", cleanup);
          relay.onclose = null;
          if (sub) {
            sub.oneose = undefined;
            sub.closed = true;
          }
          try {
            relay.close();
          } catch {}
          done.resolve();
        };
        signal.addEventListener("abort", cleanup, { once: true });
        relay.onclose = cleanup;
        try {
          const connectPromise = relay.connect({ timeout: timeoutMs });
          void connectPromise.catch(() => {});
          await Promise.race([connectPromise, done.promise]);
          if (closed || signal.aborted) return;
          sub = relay.subscribe(
            [
              {
                kinds: [SNAPSHOT_ANNOUNCEMENT_KIND],
                "#t": [SNAPSHOT_ANNOUNCEMENT_TAG_T],
                limit: 50,
              },
            ],
            {
              onevent: (ev) => {
                if (!closed) this.ingestDiscoveredSnapshotEvent(ev);
              },
              oneose: cleanup,
            },
          );
          await done.promise;
        } catch {
          /* Ignore offline relay during bounded sync. */
        } finally {
          cleanup();
        }
      }),
    );
    return this.discoveredSnapshotAnnouncements();
  }
  private offerFor(job: Publication, origin: string): MapOffer | undefined {
    const live = this.maps().find((m) => m.id === job.id);
    const tree = job.offer?.hashtree;
    if (!live || !tree) return;
    const index = this.indexes.get(tree.root);
    const fileHash = tree.fileHash ?? index?.info.fileHash;
    const delivery = this.delivery ?? {
      origin,
      httpEnabled: true,
      fips: [],
      relays: this.relayUrls,
      blossomUrls: [],
    };
    const allowHttp = delivery.httpEnabled && !this.isFipsOnly(job.id);
    const blossomUrls = delivery.blossomUrls?.length
      ? parseBlossomUrls(delivery.blossomUrls)
      : [];
    if (!allowHttp && !delivery.fips.length && !blossomUrls.length)
      return;
    return parseCatalog(
      {
        maps: [
          {
            ...live.offer,
            url:
              delivery.fips.length || !allowHttp
                ? `htree://${tree.root}`
                : live.offer.url,
            api: allowHttp ? live.offer.api : undefined,
            hashtree: {
              ...tree,
              ...(fileHash ? { fileHash } : {}),
              providers: allowHttp
                ? [
                    `${delivery.origin.replace(/\/$/, "")}/hashtree/${tree.root}`,
                  ]
                : [],
              ...(delivery.fips.length
                ? { fips: delivery.fips }
                : { fips: undefined }),
              ...(blossomUrls.length
                ? { blossom: blossomUrls }
                : { blossom: undefined }),
            },
          },
        ],
      },
      delivery.origin,
    )[0];
  }
  private async saveWithdrawals() {
    const path = join(this.directory, "withdrawals.json");
    await writeFile(
      path + ".tmp",
      JSON.stringify([...this.withdrawals.values()].slice(-1000)),
    );
    await rename(path + ".tmp", path);
  }
  private async withdraw(job: Publication) {
    if (!job.event) return;
    const event = finalizeEvent(
      {
        kind: 5,
        created_at: this.timestamp(job),
        tags: [
          ["e", job.event.id],
          ["a", `${MAP_KIND}:${this.pubkey}:atlas/${job.id}`],
        ],
        content: "Map is no longer offered by this host",
      },
      this.key,
    );
    job.lastEventAt = event.created_at;
    job.event = undefined;
    this.withdrawals.set(job.id, event);
    await this.saveWithdrawals();
    this.broadcast(event);
    job.relayPending = this.relayUrls.length > 0;
    this.announceWithdrawal(job.id, event);
  }
  /** Renew offers before their seven-day expiry, and retry failed relay delivery. */
  async refreshAnnouncements(force = false) {
    await this.updateAnnouncements(() => this.refreshAnnouncementsNow(force));
  }
  private async refreshAnnouncementsNow(force = false) {
    const now = Math.floor(Date.now() / 1000);
    const retry = Date.now() - this.lastRelayAttempt > 60_000;
    if (retry) this.lastRelayAttempt = Date.now();
    for (const job of this.jobs.values()) {
      if (!this.isLive(job)) {
        if (job.state === "ready" && job.event) {
          await this.withdraw(job);
          await this.save(job);
        }
        continue;
      }
      const offer = this.offerFor(
        job,
        this.delivery?.origin ?? this.lastOrigin,
      );
      if (this.isPrivate(job.id)) {
        if (offer) job.offer = offer;
        if (job.event) {
          await this.withdraw(job);
          job.message = "Private map; withdrawn from public discovery relays.";
          await this.save(job);
        } else if (force && offer) {
          await this.save(job);
        }
        continue;
      }
      if (!offer) {
        await this.withdraw(job);
        await this.save(job);
        continue;
      }
      if (force || !job.event || now - job.event.created_at >= 86400) {
        job.offer = offer;
        job.event = signOfferWithV4Families(
          offer,
          this.key,
          this.timestamp(job),
          job.families,
          this.serverMeta(),
          this.getNativePeerInfo?.(),
        );
        job.lastEventAt = job.event.created_at;
        this.lastPublishedAt = new Date().toISOString();
        this.withdrawals.delete(job.id);
        this.pendingWithdrawals.delete(job.id);
        await this.saveWithdrawals();
        this.broadcast(job.event);
        this.announceMap(job);
        await this.save(job);
      } else if (retry && job.relayErrors?.length) {
        this.announceMap(job);
        await this.save(job);
      }
    }
    if (force) {
      await this.saveWithdrawals();
      for (const event of this.views.values()) this.announceView(event);
      for (const [key, event] of this.rootManifests)
        this.announceRootManifest(key, event);
      for (const [dTag, event] of this.snapshotAnnouncements)
        this.announceSnapshot(dTag, event);
    }
    if (retry && !force) {
      this.syncSnapshotSubscriptions();
      for (const id of this.pendingViews) {
        const event = this.views.get(id);
        if (event) this.announceView(event);
      }
      for (const key of this.pendingRootManifests) {
        const event = this.rootManifests.get(key);
        if (event) this.announceRootManifest(key, event);
      }
      for (const [dTag, event] of this.snapshotAnnouncements) {
        if ((this.snapshotRelayErrors.get(dTag)?.length ?? 0) > 0) {
          this.announceSnapshot(dTag, event);
        }
      }
    }
    if (force || retry) {
      for (const [id, event] of this.withdrawals) {
        if (!force && !this.pendingWithdrawals.has(id)) continue;
        this.announceWithdrawal(id, event);
      }
    }
  }
  /** Publish finished served files serially; no second copy of the archive is made. */
  startAutomatic(origin: string) {
    clearInterval(this.automatic);
    const tick = async () => {
      if (this.automaticBusy || this.pending || this.abort.signal.aborted)
        return;
      this.automaticBusy = true;
      try {
        const next = this.maps().find(
          (m) =>
            m.offer.manifest.capabilities.length > 0 && !this.jobs.has(m.id),
        );
        if (next) {
          await this.publish(next.id, origin);
          await this.settled();
        }
        await this.refreshAnnouncements();
      } catch (error) {
        console.error("Hashtree publication:", error);
      } finally {
        this.automaticBusy = false;
      }
    };
    this.automatic = setInterval(() => void tick(), 5000);
    this.automatic.unref();
    void tick();
  }
  private abort = new AbortController();
  private constructor(
    readonly directory: string,
    private key: Uint8Array,
    private access: AdminAccess,
    private maps: () => Array<{ id: string; path: string; offer: MapOffer }>,
    private publishRelay: typeof publishAnnouncement,
    rateLimits: DiscoveryRateLimitOptions = {},
    private readonly mapAccess?: MapAccessStore,
    private readonly identity?: ServerIdentity,
    private readonly subscribeSnapshotRelay?: SnapshotRelaySubscriber,
  ) {
    this.maxGlobalConnections =
      rateLimits.maxGlobalConnections ??
      parseLimit(process.env.ATLAS_NOSTR_MAX_CONNS, 128);
    this.maxConnectionsPerIp =
      rateLimits.maxConnectionsPerIp ??
      parseLimit(process.env.ATLAS_NOSTR_MAX_CONNS_PER_IP, 8);
    this.maxMessagesPerWindow =
      rateLimits.maxMessagesPerWindow ??
      parseLimit(process.env.ATLAS_NOSTR_MAX_MSGS_PER_10S, 60);
    this.messageWindowMs = rateLimits.messageWindowMs ?? 10_000;
  }
  get pubkey() {
    return getPublicKey(this.key);
  }
  get npub() {
    return encodeNpub(this.pubkey);
  }
  /** Rotate the live signing key when ServerIdentity imports or generates a new key. */
  async rotateIdentityKey(newKey: Uint8Array) {
    await this.updateAnnouncements(async () => {
      const oldPubkey = getPublicKey(this.key);
      this.key = new Uint8Array(newKey);
      // Re-sign all active root manifests under the new identity key.
      const reSigned = new Map<string, Event>();
      for (const [key, oldEvent] of this.rootManifests) {
        try {
          const parsed = JSON.parse(oldEvent.content) as Record<string, unknown>;
          const normalized = validateRootManifestContent(parsed);
          const createdAt = Math.max(
            Math.floor(Date.now() / 1000),
            oldEvent.created_at + 1,
          );
          const expirationTag = oldEvent.tags.find((t) => t[0] === "expiration")?.[1];
          const expiration = expirationTag ? Number(expirationTag) : undefined;
          const event = this.signRootManifestWithServerMeta(
            normalized,
            createdAt,
            expiration && expiration > createdAt ? expiration : undefined,
          );
          reSigned.set(key, event);
          this.broadcast(event);
          this.announceRootManifest(key, event);
        } catch {
          /* Skip invalid legacy manifests. */
        }
      }
      if (reSigned.size > 0 || this.rootManifests.size > 0) {
        this.rootManifests.clear();
        for (const [k, ev] of reSigned) this.rootManifests.set(k, ev);
        const path = join(this.directory, "root-manifests.json");
        await writeFile(
          path + ".tmp",
          JSON.stringify({ manifests: [...this.rootManifests.values()] }),
        );
        await rename(path + ".tmp", path);
      }
      // Re-sign locally published kind:30066 snapshot announcements owned by the rotated key.
      const reSignedSnapshots = new Map<string, Event>();
      for (const [dTag, oldEvent] of this.snapshotAnnouncements) {
        try {
          if (oldEvent.pubkey !== oldPubkey) {
            reSignedSnapshots.set(dTag, oldEvent);
            continue;
          }
          const verifiedOld = verifySnapshotAnnouncement(oldEvent, {
            now: Math.max(Math.floor(Date.now() / 1000), oldEvent.created_at),
          });
          const createdAt = Math.max(
            Math.floor(Date.now() / 1000),
            oldEvent.created_at + 1,
          );
          const event = signSnapshotAnnouncement(
            verifiedOld.content,
            this.key,
            createdAt,
          );
          const verifiedNew = verifySnapshotAnnouncement(event, { now: createdAt });
          reSignedSnapshots.set(dTag, event);
          this.discoveredSnapshots.set(`${verifiedNew.pubkey}:${dTag}`, verifiedNew);
          this.broadcast(event);
          this.announceSnapshot(dTag, event);
        } catch {
          /* Skip invalid legacy snapshot announcements. */
        }
      }
      if (reSignedSnapshots.size > 0 || this.snapshotAnnouncements.size > 0) {
        this.snapshotAnnouncements.clear();
        for (const [dTag, ev] of reSignedSnapshots) {
          this.snapshotAnnouncements.set(dTag, ev);
        }
        const snapPath = join(this.directory, "snapshot-announcements.json");
        await writeFile(
          snapPath + ".tmp",
          JSON.stringify({
            announcements: [...this.snapshotAnnouncements.values()],
          }),
        );
        await rename(snapPath + ".tmp", snapPath);
      }
      await this.refreshAnnouncementsNow(true);
      this.onChange?.("identity-rotated", true);
    });
  }
  private signRootManifestWithServerMeta(
    normalized: RootManifestContent,
    createdAt: number,
    expiration?: number,
  ): Event {
    const base = signRootManifest(normalized, this.key, {
      createdAt,
      expiration,
    });
    const meta = this.serverMeta();
    if (!meta) return base;
    const payload = { ...normalized, server: meta };
    const event = finalizeEvent(
      {
        kind: base.kind,
        created_at: base.created_at,
        tags: base.tags.map((t) => [...t]),
        content: JSON.stringify(payload),
      },
      this.key,
    );
    verifyRootManifestEvent(event, { now: createdAt, ignoreExpiration: true });
    return event;
  }
  static async open(
    directory: string,
    access: AdminAccess,
    maps: () => Array<{ id: string; path: string; offer: MapOffer }>,
    options: {
      publishRelay?: typeof publishAnnouncement;
      subscribeSnapshotRelay?: SnapshotRelaySubscriber;
      rateLimits?: DiscoveryRateLimitOptions;
      mapAccess?: MapAccessStore;
      identity?: ServerIdentity;
    } = {},
  ) {
    await mkdir(directory, { recursive: true });
    let key: Uint8Array;
    if (options.identity) {
      key = options.identity.secretKey;
    } else {
      const keyPath = join(directory, "host-key");
      try {
        key = fromHex((await readFile(keyPath, "utf8")).trim());
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        key = generateSecretKey();
        await writeFile(keyPath, toHex(key), { flag: "wx", mode: 0o600 });
      }
    }
    const d = new MapDiscovery(
      directory,
      key,
      access,
      maps,
      options.publishRelay ?? publishAnnouncement,
      options.rateLimits,
      options.mapAccess,
      options.identity,
      options.subscribeSnapshotRelay,
    );
    if (d.mapAccess) {
      const previousOnChange = d.mapAccess.onChange;
      d.mapAccess.onChange = async (mapId, policy) => {
        await previousOnChange?.(mapId, policy);
        await d.handleAccessChange(mapId);
      };
    }
    for (const name of await readdir(directory)) {
      if (!/^(demo|[a-f0-9-]{36})\.json$/.test(name)) continue;
      try {
        const job = JSON.parse(
          await readFile(join(directory, name), "utf8"),
        ) as Publication;
        if (job.state === "ready" && job.offer) {
          const m = maps().find((m) => m.id === job.id);
          if (!m || m.offer.manifest.snapshot !== job.offer.manifest.snapshot)
            continue;
          const index = IndexedTree.open(join(directory, `${job.id}.sqlite`));
          try {
            await index.assertUnchanged();
          } catch (e) {
            index.close();
            throw e;
          }
          d.indexes.set(index.info.root, index);
          const v4Families = await inspectArchiveV4Families(m.path);
          if (v4Families.length > 0) {
            job.families = v4Families;
            const v4Index = await openV4ArchiveBlobIndex(m.path).catch(
              () => undefined,
            );
            if (v4Index) d.v4Indexes.set(job.id, v4Index);
          } else {
            job.families = undefined;
          }
          if (
            job.offer.hashtree &&
            !job.offer.hashtree.fileHash &&
            index.info.fileHash
          ) {
            job.offer = {
              ...job.offer,
              hashtree: {
                ...job.offer.hashtree,
                fileHash: index.info.fileHash,
              },
            };
          }
          if (job.event) {
            if (d.isPrivate(job.id)) {
              await d.withdraw(job);
              job.message =
                "Private map; withdrawn from public discovery relays.";
              await d.save(job);
            } else {
              job.event = signOfferWithV4Families(
                job.offer,
                key,
                Math.max(
                  Math.floor(Date.now() / 1000),
                  (job.lastEventAt ?? job.event.created_at) + 1,
                ),
                job.families,
                d.serverMeta(),
                d.getNativePeerInfo?.(),
              );
              job.lastEventAt = job.event.created_at;
            }
          }
        } else {
          job.state = "failed";
          job.message = "Indexing interrupted. Publish again to restart.";
        }
        d.jobs.set(job.id, job);
      } catch {
        /* Missing or changed files must be republished. */
      }
    }
    try {
      const saved = JSON.parse(
        await readFile(join(directory, "views.json"), "utf8"),
      );
      for (const event of saved.revisions ?? []) {
        const parsed = parseViewAnnouncement(event, d.pubkey);
        d.viewRevisions.set(parsed.event.id, parsed.event);
      }
      for (const id of saved.current ?? []) {
        const event = d.viewRevisions.get(id);
        if (event) d.views.set(parseViewAnnouncement(event).recipe.id, event);
      }
      if (d.views.has(saved.defaultView)) d.defaultView = saved.defaultView;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error("Saved views unavailable:", error);
    }
    try {
      for (const event of JSON.parse(
        await readFile(join(directory, "withdrawals.json"), "utf8"),
      )) {
        const id = event.tags
          ?.find((t: string[]) => t[0] === "a")?.[1]
          ?.split(":atlas/")[1];
        if (id && event.pubkey === d.pubkey && event.kind === 5) {
          d.withdrawals.set(id, event);
          d.pendingWithdrawals.add(id);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error("Saved withdrawals unavailable:", error);
    }
    try {
      const saved = JSON.parse(
        await readFile(join(directory, "root-manifests.json"), "utf8"),
      );
      for (const event of saved.manifests ?? []) {
        const verified = verifyRootManifestEvent(event, {
          trustedPubkeys: [d.pubkey],
          ignoreExpiration: true,
        });
        const key = `${verified.manifest.collection}/${verified.manifest.revision}`;
        d.rootManifests.set(key, verified.event);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error("Saved root manifests unavailable:", error);
    }
    try {
      const saved = JSON.parse(
        await readFile(join(directory, "snapshot-announcements.json"), "utf8"),
      );
      for (const event of saved.announcements ?? []) {
        const verified = verifySnapshotAnnouncement(event, {
          now: Math.max(
            Math.floor(Date.now() / 1000),
            typeof event?.created_at === "number" ? event.created_at : 0,
          ),
        });
        d.snapshotAnnouncements.set(verified.dTag, verified.rawEvent);
        d.discoveredSnapshots.set(`${verified.pubkey}:${verified.dTag}`, verified);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error("Saved snapshot announcements unavailable:", error);
    }
    if (d.relayUrls.length > 0) {
      d.syncSnapshotSubscriptions();
    }
    if (d.defaultView) {
      const event = d.views.get(d.defaultView)!;
      if (!event.tags.some((t) => t[0] === "default" && t[1] === "true"))
        await d
          .publishView(parseViewAnnouncement(event).recipe, true, false)
          .catch((error) =>
            console.error("Default view migration deferred:", error),
          );
    }
    return d;
  }
  private viewCatalog() {
    return {
      pubkey: this.pubkey,
      defaultView: this.defaultView,
      views: [...this.views.values()],
    };
  }
  private async publishView(
    value: unknown,
    makeDefault: boolean,
    publish = true,
  ) {
    const recipe = parseViewRecipe(value);
    for (const source of recipe.sources) {
      const offer = [...this.jobs.values()].find(
        (j) =>
          this.isLive(j) &&
          !this.isPrivate(j.id) &&
          j.event &&
          j.offer?.hashtree?.root === source.root,
      )?.offer;
      if (!offer)
        throw new Error(
          "Every view source must be published on this host at the pinned revision",
        );
      if (source.layers.some((l) => !offer.manifest.tileLayers?.includes(l)))
        throw new Error(
          "View requests a geometry layer missing from its source",
        );
    }
    if (!this.views.has(recipe.id) && this.views.size >= 100)
      throw new Error("At most 100 published views per host");
    const previous = this.views.get(recipe.id);
    const basic = viewAnnouncement(
      recipe,
      this.key,
      Math.max(Math.floor(Date.now() / 1000), (previous?.created_at ?? 0) + 1),
    );
    const event = makeDefault
      ? finalizeEvent(
          {
            kind: basic.kind,
            created_at: basic.created_at,
            tags: [...basic.tags, ["default", "true"]],
            content: basic.content,
          },
          this.key,
        )
      : basic;
    const views = new Map(this.views).set(recipe.id, event);
    const revisions = new Map(this.viewRevisions).set(event.id, event);
    const defaultView = makeDefault
      ? recipe.id
      : this.defaultView === recipe.id
        ? undefined
        : this.defaultView;
    let replacedDefault: Event | undefined;
    if (makeDefault && this.defaultView && this.defaultView !== recipe.id) {
      const old = this.views.get(this.defaultView);
      if (old) {
        replacedDefault = finalizeEvent(
          {
            kind: old.kind,
            created_at: Math.max(
              Math.floor(Date.now() / 1000),
              old.created_at + 1,
            ),
            tags: old.tags.filter((t) => t[0] !== "default"),
            content: old.content,
          },
          this.key,
        );
        views.set(this.defaultView, replacedDefault);
        revisions.set(replacedDefault.id, replacedDefault);
      }
    }
    const path = join(this.directory, "views.json");
    await writeFile(
      path + ".tmp",
      JSON.stringify({
        defaultView,
        current: [...views.values()].map((e) => e.id),
        revisions: [...revisions.values()],
      }),
    );
    await rename(path + ".tmp", path);
    this.views.clear();
    for (const [id, value] of views) this.views.set(id, value);
    this.viewRevisions = revisions;
    this.defaultView = defaultView;
    if (replacedDefault) {
      this.broadcast(replacedDefault);
      if (publish) this.announceView(replacedDefault);
    }
    this.broadcast(event);
    if (publish) this.announceView(event);
    this.onChange?.("view", true);
    return event;
  }
  hasV4Index(id: string): boolean {
    return this.v4Indexes.has(id);
  }
  v4BlobIndexStats(): { indexedMaps: number; totalBlobs: number } {
    let totalBlobs = 0;
    for (const idx of this.v4Indexes.values()) totalBlobs += idx.blobCount;
    return { indexedMaps: this.v4Indexes.size, totalBlobs };
  }
  publishedRootManifests(): Event[] {
    return [...this.rootManifests.values()];
  }
  rootManifest(collection: string, revision: string): Event | undefined {
    return this.rootManifests.get(`${collection}/${revision}`);
  }
  v4ShardPublications(): Array<{
    id: string;
    name: string;
    shard?: string;
    snapshot: string;
    bytes: number;
    directNativeFips: boolean;
    families: DataFamilyV4[];
  }> {
    return [...this.jobs.values()]
      .filter(
        (j) =>
          this.isLive(j) &&
          !this.isPrivate(j.id) &&
          j.offer &&
          (j.families?.length ?? 0) > 0,
      )
      .map((j) => ({
        id: j.id,
        name: j.offer!.manifest.name,
        ...(j.offer!.manifest.shard ? { shard: j.offer!.manifest.shard } : {}),
        snapshot: j.offer!.manifest.snapshot,
        bytes: j.offer!.bytes,
        directNativeFips: this.v4Indexes.has(j.id),
        families: j.families!,
      }));
  }
  /** Compare a local hosted `.atlas` v4 archive against a signed `kind:30065` Root Manifest shard using `merkle-sync` primitives. */
  async planMerkleDeltaSync(
    req: MerkleDeltaSyncPlanRequest,
  ): Promise<MerkleDeltaSyncPlanResult> {
    if (!req || typeof req !== "object") {
      throw new Error("Invalid Merkle delta-sync plan request");
    }
    if (typeof req.shard !== "string" || !isCanonicalZ5ShardId(req.shard)) {
      throw new Error("Choose a valid canonical z5/<x>/<y> shard to compare");
    }
    let verified: VerifiedRootManifest;
    if (req.manifestEvent !== undefined && req.manifestEvent !== null) {
      verified = verifyRootManifestEvent(req.manifestEvent, {
        ignoreExpiration: true,
      });
    } else if (typeof req.manifestKey === "string" && req.manifestKey.trim()) {
      const ev = this.rootManifests.get(req.manifestKey.trim());
      if (!ev) {
        throw new Error(`Published root manifest not found: ${req.manifestKey}`);
      }
      verified = verifyRootManifestEvent(ev, {
        trustedPubkeys: [this.pubkey],
        ignoreExpiration: true,
      });
    } else {
      throw new Error(
        "Provide a published manifestKey or a signed kind:30065 manifestEvent",
      );
    }

    const targets = remoteTargetsFromRootManifest(
      verified,
      req.shard,
      Array.isArray(req.families) && req.families.length
        ? req.families
        : undefined,
    );
    const shardEntries = verified.manifest.shards[req.shard]!;

    let localIndex: V4ArchiveBlobIndex | undefined;
    let ownsLocalIndex = false;
    let previousMapName: string | null = null;
    const previousMapId =
      typeof req.previousMapId === "string" && req.previousMapId.trim()
        ? req.previousMapId.trim()
        : null;

    if (previousMapId) {
      const liveMap = this.maps().find((m) => m.id === previousMapId);
      if (!liveMap) {
        throw new Error(`Local map not found: ${previousMapId}`);
      }
      previousMapName = liveMap.offer.manifest.name;
      localIndex = this.v4Indexes.get(previousMapId);
      if (!localIndex) {
        localIndex = await openV4ArchiveBlobIndex(liveMap.path);
        ownsLocalIndex = true;
      }
    }

    try {
      const families: MerkleDeltaSyncPlanFamily[] = [];
      let unchangedFamilies = 0;
      let deltaFamilies = 0;
      let newFamilies = 0;
      let totalRemoteBytes = 0;
      let guaranteedZeroTransferBytes = 0;
      let unchangedBlocks = 0;
      let totalRemoteBlocks = 0;

      for (const target of targets) {
        const entry = shardEntries[target.familyId]!;
        const localFam = localIndex?.familiesById.get(target.familyId);
        const exactMatch =
          !!localFam &&
          localFam.merkleRoot === target.merkleRoot &&
          localFam.directoryRootHash === target.directoryRootHash;
        const status: "unchanged" | "delta" | "new" = exactMatch
          ? "unchanged"
          : localFam
            ? "delta"
            : "new";

        totalRemoteBytes += entry.bytes;
        totalRemoteBlocks += entry.blockCount;
        if (status === "unchanged") {
          unchangedFamilies++;
          guaranteedZeroTransferBytes += entry.bytes;
          unchangedBlocks += entry.blockCount;
        } else if (status === "delta") {
          deltaFamilies++;
        } else {
          newFamilies++;
        }

        families.push({
          familyId: target.familyId,
          status,
          remoteMerkleRoot: target.merkleRoot,
          localMerkleRoot: localFam?.merkleRoot ?? null,
          remoteDirectoryRootHash: target.directoryRootHash,
          remoteBytes: entry.bytes,
          remoteBlockCount: entry.blockCount,
          localBytes: localFam?.bytes ?? null,
          localBlockCount: localFam?.blockCount ?? null,
          ...(entry.tilePack ? { tilePack: { ...entry.tilePack } } : {}),
          ...(entry.validFrom ? { validFrom: entry.validFrom } : {}),
          ...(entry.validUntil ? { validUntil: entry.validUntil } : {}),
        });
      }

      return {
        collection: verified.manifest.collection,
        revision: verified.manifest.revision,
        publisherPubkey: verified.pubkey,
        shard: req.shard,
        previousMapId,
        previousMapName,
        localBlobCount: localIndex?.blobCount ?? 0,
        summary: {
          totalFamilies: families.length,
          unchangedFamilies,
          deltaFamilies,
          newFamilies,
          totalRemoteBytes,
          guaranteedZeroTransferBytes,
          unchangedBlocks,
          totalRemoteBlocks,
        },
        families,
      };
    } finally {
      if (ownsLocalIndex && localIndex) {
        await localIndex.close().catch(() => {});
      }
    }
  }
  /** Sign, persist, broadcast, and optionally relay a `kind:30065` v4 Snapshot Root Manifest. */
  async publishRootManifest(
    options: PublishRootManifestOptions,
  ): Promise<VerifiedRootManifest> {
    const run = async (): Promise<VerifiedRootManifest> => {
      if (this.abort.signal.aborted) {
        throw new Error("Discovery host is closed");
      }
      const shards: Record<string, Record<string, RootManifestFamilyEntry>> = {};
      const mergeShardFamilies = (
        shard: string,
        families: readonly DataFamilyV4[],
      ) => {
        if (!isCanonicalZ5ShardId(shard)) {
          throw new Error(`Invalid canonical z5 shard ID: ${shard}`);
        }
        const bucket = (shards[shard] ??= {});
        for (const fam of families) {
          const entry = familyV4ToManifestEntry(fam, options.validity?.[fam.id]);
          const existing = bucket[fam.id];
          if (
            existing &&
            (existing.merkleRoot !== entry.merkleRoot ||
              existing.directoryRootHash !== entry.directoryRootHash)
          ) {
            throw new Error(
              `Conflicting family root for ${shard} / ${fam.id}`,
            );
          }
          bucket[fam.id] = entry;
        }
      };

      if (options.shards) {
        for (const [shard, famMap] of Object.entries(options.shards)) {
          shards[shard] = { ...famMap };
        }
      }

      if (options.mapIds !== undefined) {
        for (const mapId of options.mapIds) {
          if (this.isPrivate(mapId)) {
            throw new Error(
              `Private maps cannot be included in public root manifests (${mapId})`,
            );
          }
          const job = this.jobs.get(mapId);
          if (!job || !this.isLive(job) || !job.offer) {
            throw new Error(`Map is not live and published: ${mapId}`);
          }
          if (!job.families?.length) {
            throw new Error(
              `Map ${mapId} is not an ATLAS v4 archive with family Merkle roots`,
            );
          }
          const shard = job.offer.manifest.shard;
          if (!shard || !isCanonicalZ5ShardId(shard)) {
            throw new Error(
              `Map ${mapId} does not declare a canonical z5 shard ID`,
            );
          }
          mergeShardFamilies(shard, job.families);
        }
      } else if (!options.shards) {
        for (const job of this.jobs.values()) {
          if (
            !this.isLive(job) ||
            this.isPrivate(job.id) ||
            !job.offer ||
            !job.families?.length
          ) {
            continue;
          }
          const shard = job.offer.manifest.shard;
          if (!shard || !isCanonicalZ5ShardId(shard)) continue;
          mergeShardFamilies(shard, job.families);
        }
      }

      if (Object.keys(shards).length === 0) {
        throw new Error(
          "No served ATLAS v4 z5 shards are available to publish in a root manifest",
        );
      }

      const collection =
        options.collection === undefined ? "atlas-v4" : options.collection;
      const revision =
        options.revision === undefined
          ? new Date().toISOString().slice(0, 10)
          : options.revision;
      const key = `${collection}/${revision}`;
      const previous = this.rootManifests.get(key);
      const createdAt =
        options.createdAt ??
        Math.max(Math.floor(Date.now() / 1000), (previous?.created_at ?? 0) + 1);
      const content = validateRootManifestContent({
        version: 4,
        collection,
        revision,
        createdAt,
        ...(options.baseWorldRoot !== undefined
          ? { baseWorldRoot: options.baseWorldRoot }
          : {}),
        shards,
      });
      const event = this.signRootManifestWithServerMeta(
        content,
        createdAt,
        options.expiration,
      );
      const verified = verifyRootManifestEvent(event, {
        trustedPubkeys: [this.pubkey],
        now: createdAt,
        ignoreExpiration: true,
      });

      const nextManifests = new Map(this.rootManifests).set(key, event);
      const path = join(this.directory, "root-manifests.json");
      await writeFile(
        path + ".tmp",
        JSON.stringify({ manifests: [...nextManifests.values()] }),
      );
      await rename(path + ".tmp", path);
      this.rootManifests.set(key, event);
      this.lastPublishedAt = new Date().toISOString();
      this.broadcast(event);
      if (options.publish !== false) {
        this.announceRootManifest(key, event);
      }
      this.onChange?.("root-manifest", true);
      return verified;
    };
    const write = this.rootManifestWrites.then(run);
    this.rootManifestWrites = write.catch(() => {});
    return write;
  }
  offer(id: string) {
    const job = this.jobs.get(id);
    return job && this.isLive(job) && !this.isPrivate(job.id) && job.event
      ? job.offer?.hashtree
      : undefined;
  }
  private async save(job: Publication) {
    const path = join(this.directory, `${job.id}.json`);
    await writeFile(path + ".tmp", JSON.stringify(job));
    await rename(path + ".tmp", path);
  }
  async publish(id: string, origin: string) {
    if (this.pending)
      throw new Error("Another Hashtree publication is running");
    const m = this.maps().find((m) => m.id === id);
    if (!m) throw new Error("Map not found");
    this.lastOrigin = origin;
    const job: Publication = {
      id,
      state: "indexing",
      completed: 0,
      bytes: m.offer.bytes,
      message: "Indexing map bytes…",
    };
    this.jobs.set(id, job);
    this.onChange?.("publish-start", true);
    this.pending = (async () => {
      try {
        await this.save(job);
        const path = join(this.directory, `${id}.sqlite`);
        const info = await buildTreeIndexOffThread(m.path, path, {
          signal: this.abort.signal,
          progress: (bytes) => {
            job.completed = bytes;
            this.onChange?.("publish-progress", false);
          },
        });
        const v4Families = await inspectArchiveV4Families(m.path);
        const v4Index =
          v4Families.length > 0
            ? await openV4ArchiveBlobIndex(m.path).catch(() => undefined)
            : undefined;
        await this.updateAnnouncements(async () => {
          const index = IndexedTree.open(path);
          this.indexes.get(info.root)?.close();
          this.indexes.set(info.root, index);
          await this.v4Indexes.get(id)?.close().catch(() => {});
          if (v4Index) this.v4Indexes.set(id, v4Index);
          else this.v4Indexes.delete(id);
          job.families = v4Families.length > 0 ? v4Families : undefined;
          job.offer = {
            ...m.offer,
            hashtree: {
              version: 1,
              root: info.root,
              bytes: info.bytes,
              chunkBytes: info.chunkBytes,
              fileHash: info.fileHash,
              providers: [],
            },
          };
          job.completed = info.bytes;
          job.state = "ready";
          const offer = this.offerFor(job, origin);
          if (this.isPrivate(job.id)) {
            if (offer) job.offer = offer;
            job.event = undefined;
            job.relayPending = false;
            job.relayErrors = [];
            job.message = offer
              ? "Indexed privately; not announced on public discovery relays."
              : "Indexed; enable a delivery transport to publish.";
          } else if (offer) {
            job.offer = offer;
            job.event = signOfferWithV4Families(
              offer,
              this.key,
              this.timestamp(job),
              job.families,
              this.serverMeta(),
              this.getNativePeerInfo?.(),
            );
            job.lastEventAt = job.event.created_at;
            this.lastPublishedAt = new Date().toISOString();
            this.withdrawals.delete(job.id);
            await this.saveWithdrawals();
            this.broadcast(job.event);
            this.announceMap(job);
          } else
            job.message = "Indexed; enable a delivery transport to publish.";
          await this.save(job);
          this.onChange?.("publish-ready", true);
        });
      } catch (e) {
        job.state = "failed";
        job.message = String(e);
        await this.save(job);
        this.onChange?.("publish-failed", true);
      }
    })().finally(() => {
      this.pending = undefined;
    });
    return job;
  }
  async settled() {
    await this.pending;
  }
  async remove(id: string) {
    // A publication may be reading this file; settle it before closing/removing indexes.
    if (this.jobs.get(id)?.state === "indexing") await this.pending;
    await this.updateAnnouncements(async () => {
      const root = this.jobs.get(id)?.offer?.hashtree?.root;
      const removed = this.jobs.get(id);
      if (removed) await this.withdraw(removed);
      this.jobs.delete(id);
      await this.v4Indexes.get(id)?.close().catch(() => {});
      this.v4Indexes.delete(id);
      if (
        root &&
        ![...this.jobs.values()].some((j) => j.offer?.hashtree?.root === root)
      ) {
        this.indexes.get(root)?.close();
        this.indexes.delete(root);
      }
      await rm(join(this.directory, `${id}.json`), { force: true });
      await rm(join(this.directory, `${id}.sqlite`), { force: true });
      this.onChange?.("remove", true);
    });
  }
  /** Validate Origin and per-IP connection quota BEFORE upgrading `/nostr` to WebSocket. */
  validateUpgrade(
    request: Request,
    remoteAddress: string | undefined,
    allowedOrigins: Set<string>,
  ): Response | null {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (origin !== null) {
      let parsedOrigin: string;
      try {
        const parsed = new URL(origin);
        if (!["http:", "https:"].includes(parsed.protocol))
          return new Response("WebSocket origin not allowed", { status: 403 });
        parsedOrigin = parsed.origin;
      } catch {
        return new Response("Invalid WebSocket Origin", { status: 403 });
      }
      if (
        parsedOrigin !== url.origin &&
        !allowedOrigins.has("*") &&
        !allowedOrigins.has(parsedOrigin)
      ) {
        return new Response("WebSocket origin not allowed", { status: 403 });
      }
    }
    if (this.peers.size >= this.maxGlobalConnections) {
      return new Response("Relay connection limit", { status: 429 });
    }
    const ip = normalizeWsIp(remoteAddress);
    const current = this.connectionsByIp.get(ip) ?? 0;
    if (current >= this.maxConnectionsPerIp) {
      return new Response("Too many WebSocket connections from this IP", {
        status: 429,
      });
    }
    return null;
  }
  private buildRelayStatuses(
    pending: boolean,
    errors: readonly string[] = [],
  ): AnnouncementRelayStatus[] {
    const errorByRelay = new Map<string, string>();
    for (const raw of errors) {
      const match = /^(wss?:\/\/\S+?):\s+(.*)$/.exec(raw);
      if (match?.[1]) errorByRelay.set(match[1], match[2] ?? raw);
    }
    return this.relayUrls.map((relay) => {
      if (pending) return { relay, status: "pending" as const };
      const err = errorByRelay.get(relay);
      if (err !== undefined) {
        return { relay, status: "error" as const, error: err };
      }
      return { relay, status: "ok" as const };
    });
  }
  /** Build structured inspector view of all signed Nostr announcements (`kind:0`, `kind:30064`, `kind:30065`). */
  announcementsView(): AnnouncementsInspectorView {
    const relays = [...this.relayUrls];
    let latestSec = 0;

    let kind0: AnnouncementRecord | null = null;
    const k0Event = this.identity?.kind0Event ?? null;
    if (k0Event) {
      latestSec = Math.max(latestSec, k0Event.created_at);
      const profile = this.identity!.profile;
      const resultsByRelay = new Map(
        this.identity!.relayResults.map((r) => [r.relay, r]),
      );
      const relayStatuses: AnnouncementRelayStatus[] = relays.map((relay) => {
        const res = resultsByRelay.get(relay);
        if (!res) return { relay, status: "pending" as const };
        return res.ok
          ? { relay, status: "ok" as const }
          : { relay, status: "error" as const, error: res.error };
      });
      kind0 = {
        id: k0Event.id,
        kind: 0,
        title: profile.name || "Server Profile",
        summary: profile.description
          ? `${profile.name} — ${profile.description.slice(0, 120)}`
          : `Nostr profile metadata for ${profile.name}`,
        createdAt: k0Event.created_at,
        relayStatuses,
        event: k0Event,
      };
    }

    const maps: AnnouncementRecord[] = [];
    for (const job of this.jobs.values()) {
      if (!this.isLive(job) || this.isPrivate(job.id) || !job.event || !job.offer) {
        continue;
      }
      latestSec = Math.max(latestSec, job.event.created_at);
      const dTag = job.event.tags.find((t) => t[0] === "d")?.[1];
      const expRaw = job.event.tags.find((t) => t[0] === "expiration")?.[1];
      const expiresAt = expRaw && /^\d+$/.test(expRaw) ? Number(expRaw) : undefined;
      const famCount = job.families?.length ?? 0;
      const shardLabel = job.offer.manifest.shard ? ` · ${job.offer.manifest.shard}` : "";
      const mb = (job.offer.bytes / (1024 * 1024)).toFixed(1);
      maps.push({
        id: job.event.id,
        kind: job.event.kind,
        ...(dTag ? { dTag } : {}),
        mapId: job.id,
        title: job.offer.manifest.name,
        summary: `${famCount > 0 ? `v4 · ${famCount} families` : "v3"}${shardLabel} · ${mb} MiB · z${job.offer.manifest.minZoom}–${job.offer.manifest.maxZoom}`,
        createdAt: job.event.created_at,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        relayStatuses: this.buildRelayStatuses(
          Boolean(job.relayPending),
          job.relayErrors ?? [],
        ),
        event: structuredClone(job.event),
      });
    }
    maps.sort((a, b) => b.createdAt - a.createdAt);

    const rootManifests: AnnouncementRecord[] = [];
    for (const [key, event] of this.rootManifests.entries()) {
      latestSec = Math.max(latestSec, event.created_at);
      const dTag = event.tags.find((t) => t[0] === "d")?.[1];
      const expRaw = event.tags.find((t) => t[0] === "expiration")?.[1];
      const expiresAt = expRaw && /^\d+$/.test(expRaw) ? Number(expRaw) : undefined;
      let shardCount = 0;
      let familyCount = 0;
      try {
        const parsed = JSON.parse(event.content) as {
          shards?: Record<string, Record<string, unknown>>;
        };
        const shardEntries = Object.values(parsed.shards ?? {});
        shardCount = shardEntries.length;
        for (const fams of shardEntries) {
          familyCount += Object.keys(fams ?? {}).length;
        }
      } catch {
        /* Keep summary graceful. */
      }
      rootManifests.push({
        id: event.id,
        kind: event.kind,
        ...(dTag ? { dTag } : {}),
        title: `Root Manifest · ${key}`,
        summary: `${shardCount} shard${shardCount === 1 ? "" : "s"} · ${familyCount} Merkle family root${familyCount === 1 ? "" : "s"}`,
        createdAt: event.created_at,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        relayStatuses: this.buildRelayStatuses(
          this.pendingRootManifests.has(key),
          this.rootManifestRelayErrors.get(key) ?? [],
        ),
        event: structuredClone(event),
      });
    }
    rootManifests.sort((a, b) => b.createdAt - a.createdAt);

    const canonicalSnapshots: AnnouncementRecord[] = [];
    for (const [dTag, event] of this.snapshotAnnouncements.entries()) {
      latestSec = Math.max(latestSec, event.created_at);
      let title = `Canonical PBF · ${dTag}`;
      let summary = `kind:${SNAPSHOT_ANNOUNCEMENT_KIND} monthly basecase`;
      try {
        const verified = verifySnapshotAnnouncement(event, {
          now: Math.max(Math.floor(Date.now() / 1000), event.created_at),
        });
        title = `Canonical PBF · ${verified.content.revision}`;
        const label =
          verified.content.planet.sourceLabel || verified.content.collection;
        summary = `${label} · sha256:${verified.content.planet.sha256.slice(0, 12)}…`;
      } catch {
        /* Keep summary graceful. */
      }
      canonicalSnapshots.push({
        id: event.id,
        kind: event.kind,
        dTag,
        title,
        summary,
        createdAt: event.created_at,
        relayStatuses: this.buildRelayStatuses(
          this.pendingSnapshots.has(dTag),
          this.snapshotRelayErrors.get(dTag) ?? [],
        ),
        event: structuredClone(event),
      });
    }
    canonicalSnapshots.sort((a, b) => b.createdAt - a.createdAt);

    const lastPublishedAt =
      this.lastPublishedAt ??
      (latestSec > 0 ? new Date(latestSec * 1000).toISOString() : null);

    return {
      npub: this.npub,
      pubkeyHex: this.pubkey,
      relays,
      kind0,
      maps,
      rootManifests,
      canonicalSnapshots,
      lastPublishedAt,
    };
  }
  /** Republish `kind:0` server profile, all public `kind:30064` maps, active `kind:30065` root manifests, and `kind:30066` canonical snapshot announcements. */
  async republishAll(): Promise<
    AnnouncementsInspectorView & {
      republished: {
        kind0: boolean;
        maps: number;
        rootManifests: number;
        canonicalSnapshots?: number;
      };
    }
  > {
    let kind0Published = false;
    if (this.identity) {
      const { event } = await this.identity.publishKind0({
        relays: this.relayUrls,
      });
      this.broadcast(event);
      kind0Published = true;
    }
    await this.refreshAnnouncements(true);
    this.lastPublishedAt = new Date().toISOString();
    const view = this.announcementsView();
    return {
      ...view,
      republished: {
        kind0: kind0Published,
        maps: view.maps.length,
        rootManifests: view.rootManifests.length,
        ...(view.canonicalSnapshots.length > 0
          ? { canonicalSnapshots: view.canonicalSnapshots.length }
          : {}),
      },
    };
  }
  async handle(request: Request, peer?: string): Promise<Response | undefined> {
    const u = new URL(request.url);
    if (
      u.pathname === "/admin/announcements" ||
      u.pathname === "/admin/announcements/republish"
    ) {
      const json = (body: unknown, status = 200) =>
        Response.json(body, {
          status,
          headers: { "Cache-Control": "no-store" },
        });
      if (!this.access(request, peer)) {
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
      }
      if (u.pathname === "/admin/announcements") {
        if (request.method !== "GET") {
          return json({ error: "Method not allowed" }, 405);
        }
        return json(this.announcementsView());
      }
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!isSameOriginMutation(this.access, request)) {
        return json({ error: "Same-origin request required" }, 403);
      }
      try {
        return json(await this.republishAll());
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          500,
        );
      }
    }
    if (u.pathname === "/discovery")
      return Response.json({
        relay: resolveLocalRelayUrl(u, this.getPublicBaseUrl?.()),
        profile: "atlas-map-v1",
        relays: this.relayUrls,
        ...this.viewCatalog(),
        rootManifests: [...this.rootManifests.values()],
        canonicalSnapshots: [...this.snapshotAnnouncements.values()],
        activeCanonicalSnapshot:
          this.getActiveCanonicalSnapshot?.()?.rawEvent ?? null,
        publications: [...this.jobs.values()]
          .filter((j) => this.isLive(j) && !this.isPrivate(j.id) && j.event)
          .map((j) => j.event),
      });
    if (u.pathname === "/root-manifests" && request.method === "GET")
      return Response.json({
        pubkey: this.pubkey,
        manifests: [...this.rootManifests.values()],
      });
    if (u.pathname === "/admin/root-manifests") {
      if (!this.access(request, peer))
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
      if (request.method === "GET")
        return Response.json({
          pubkey: this.pubkey,
          manifests: [...this.rootManifests.values()],
          shards: this.v4ShardPublications(),
        });
      if (
        request.method !== "POST" ||
        !isSameOriginMutation(this.access, request) ||
        request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return Response.json(
          { error: "Same-origin JSON request required" },
          { status: 403 },
        );
      try {
        const raw = await request.text();
        if (raw.length > 512 * 1024)
          throw new Error("Root manifest request is too large");
        const body = JSON.parse(raw) as PublishRootManifestOptions;
        const verified = await this.publishRootManifest(body);
        return Response.json(
          { event: verified.event, manifest: verified.manifest },
          { status: 201 },
        );
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 400 });
      }
    }
    if (u.pathname === "/views" && request.method === "GET")
      return Response.json(this.viewCatalog());
    const revision = u.pathname.match(/^\/views\/([a-f0-9]{64})$/);
    if (revision && request.method === "GET") {
      const event = this.viewRevisions.get(revision[1]!);
      return event
        ? Response.json(event, {
            headers: { "Cache-Control": "public, max-age=31536000, immutable" },
          })
        : new Response(null, { status: 404 });
    }
    if (u.pathname === "/admin/views") {
      if (!this.access(request, peer))
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
      if (request.method === "GET")
        return Response.json({
          ...this.viewCatalog(),
          maps: [...this.jobs.values()]
            .filter((j) => this.isLive(j) && !this.isPrivate(j.id) && j.event)
            .map((j) => j.offer),
        });
      if (
        request.method !== "POST" ||
        !isSameOriginMutation(this.access, request) ||
        request.headers.get("Content-Type") !== "application/json"
      )
        return Response.json(
          { error: "Same-origin JSON request required" },
          { status: 403 },
        );
      try {
        const raw = await request.text();
        if (raw.length > 160 * 1024)
          throw new Error("View recipe is too large");
        const body = JSON.parse(raw);
        const write = this.viewWrites.then(() =>
          this.publishView(body.recipe, body.makeDefault === true),
        );
        this.viewWrites = write.catch(() => {});
        return Response.json({ event: await write }, { status: 201 });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 400 });
      }
    }
    const blob = u.pathname.match(
      /^\/hashtree\/([a-f0-9]{64})\/([a-f0-9]{64})$/,
    );
    if (blob) {
      if (!["GET", "HEAD"].includes(request.method))
        return new Response(null, { status: 405 });
      if (this.delivery && !this.delivery.httpEnabled)
        return new Response(
          "HTTP map delivery is disabled; use the advertised FIPS providers",
          { status: 403 },
        );
      const matchingJobs = this.liveJobsByRoot(blob[1]!);
      if (!matchingJobs.length) return new Response(null, { status: 404 });
      const publicJob = matchingJobs.find(
        (j) => !this.isPrivate(j.id) && !this.isFipsOnly(j.id) && j.event,
      );
      let isPrivateResponse = false;
      if (!publicJob) {
        if (matchingJobs.some((j) => this.isFipsOnly(j.id))) {
          return new Response(
            "This map is configured for FIPS-only delivery",
            { status: 403 },
          );
        }
        const privateJobs = matchingJobs.filter((j) => this.isPrivate(j.id));
        if (!privateJobs.length || !this.mapAccess)
          return new Response(null, { status: 404 });
        const explicitAdmin = this.access.authRequired
          ? this.access
          : undefined;
        const allowed = privateJobs.some(
          (j) =>
            this.mapAccess!.canAccessRequest(j.id, request, peer, explicitAdmin)
              .allowed,
        );
        if (!allowed) {
          const hasAuth = Boolean(request.headers.get("Authorization")?.trim());
          if (!hasAuth) {
            return new Response("Authentication required", {
              status: 401,
              headers: this.mapAccess.privateHeaders({
                "WWW-Authenticate": "Bearer, Nostr",
              }),
            });
          }
          return new Response(null, {
            status: 404,
            headers: this.mapAccess.privateHeaders(),
          });
        }
        isPrivateResponse = true;
      }
      const tree = this.indexes.get(blob[1]!);
      if (!tree)
        return new Response(null, {
          status: 404,
          headers:
            isPrivateResponse && this.mapAccess
              ? this.mapAccess.privateHeaders()
              : undefined,
        });
      try {
        const bytes = await tree.get(blob[2]!);
        if (!bytes)
          return new Response(null, {
            status: 404,
            headers:
              isPrivateResponse && this.mapAccess
                ? this.mapAccess.privateHeaders()
                : undefined,
          });
        const headers =
          isPrivateResponse && this.mapAccess
            ? this.mapAccess.privateHeaders({
                "Content-Type": "application/octet-stream",
                "Content-Length": String(bytes.length),
                ETag: `"${blob[2]}"`,
              })
            : {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(bytes.length),
                "Cache-Control": "public, max-age=31536000, immutable",
                ETag: `"${blob[2]}"`,
              };
        return new Response(
          request.method === "HEAD" ? null : new Uint8Array(bytes),
          { headers },
        );
      } catch {
        return new Response("Indexed map unavailable; republish it", {
          status: 503,
          headers:
            isPrivateResponse && this.mapAccess
              ? this.mapAccess.privateHeaders()
              : undefined,
        });
      }
    }
    if (!u.pathname.startsWith("/admin/discovery")) return;
    if (!this.access(request, peer))
      return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
    if (request.method === "GET")
      return Response.json({
        pubkey: this.pubkey,
        v4IndexStats: this.v4BlobIndexStats(),
        jobs: [...this.jobs.values()].map((j) => ({
          ...j,
          v4NativeFips: this.v4Indexes.has(j.id),
        })),
      });
    if (
      request.method !== "POST" ||
      !isSameOriginMutation(this.access, request) ||
      request.headers.get("Content-Type") !== "application/json"
    )
      return Response.json(
        { error: "Same-origin JSON request required" },
        { status: 403 },
      );
    try {
      const { id } = await request.json();
      return Response.json(
        await this.publish(id, process.env.ATLAS_PUBLIC_URL?.trim() || u.origin),
        { status: 202 },
      );
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 400 });
    }
  }
  private matches(e: Event, f: Record<string, unknown>) {
    return (
      (!f.ids || (Array.isArray(f.ids) && f.ids.includes(e.id))) &&
      (f.since === undefined ||
        (typeof f.since === "number" && e.created_at >= f.since)) &&
      (f.until === undefined ||
        (typeof f.until === "number" && e.created_at <= f.until)) &&
      (!f.kinds || (Array.isArray(f.kinds) && f.kinds.includes(e.kind))) &&
      (!f.authors ||
        (Array.isArray(f.authors) && f.authors.includes(e.pubkey))) &&
      Object.entries(f)
        .filter(([k]) => k.startsWith("#"))
        .every(
          ([k, v]) =>
            Array.isArray(v) &&
            e.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1])),
        )
    );
  }
  private send(
    ws: DiscoveryPeer,
    sub: string,
    filters: Record<string, unknown>[],
    e: Event,
  ) {
    if (filters.some((f) => this.matches(e, f)))
      ws.send(JSON.stringify(["EVENT", sub, e]));
  }
  private broadcast(e: Event) {
    for (const ws of this.peers)
      for (const [sub, filters] of ws.data.subscriptions)
        this.send(ws, sub, filters, e);
  }
  private consumeMessageQuota(ip: string): "ok" | "throttle" | "disconnect" {
    const now = Date.now();
    let bucket = this.messageRatesByIp.get(ip);
    if (!bucket || now - bucket.windowStart >= this.messageWindowMs) {
      bucket = { windowStart: now, count: 0, violations: 0 };
      this.messageRatesByIp.set(ip, bucket);
      if (this.messageRatesByIp.size > 2048) {
        for (const [k, v] of this.messageRatesByIp) {
          if (now - v.windowStart >= this.messageWindowMs)
            this.messageRatesByIp.delete(k);
        }
      }
    }
    bucket.count++;
    if (bucket.count <= this.maxMessagesPerWindow) return "ok";
    bucket.violations++;
    return bucket.violations > this.maxMessagesPerWindow
      ? "disconnect"
      : "throttle";
  }
  readonly websocket = {
    maxPayloadLength: 8192,
    idleTimeout: 120,
    sendPings: true,
    open: (ws: DiscoveryPeer) => {
      const ip = normalizeWsIp(ws.data?.remoteAddress);
      const ipCount = this.connectionsByIp.get(ip) ?? 0;
      if (
        this.peers.size >= this.maxGlobalConnections ||
        ipCount >= this.maxConnectionsPerIp
      ) {
        ws.close(1013, "Relay connection limit");
        return;
      }
      this.peers.add(ws);
      this.connectionsByIp.set(ip, ipCount + 1);
    },
    close: (ws: DiscoveryPeer) => {
      if (!this.peers.delete(ws)) return;
      const ip = normalizeWsIp(ws.data?.remoteAddress);
      const next = (this.connectionsByIp.get(ip) ?? 1) - 1;
      if (next <= 0) this.connectionsByIp.delete(ip);
      else this.connectionsByIp.set(ip, next);
    },
    message: (ws: DiscoveryPeer, raw: string | Buffer) => {
      const ip = normalizeWsIp(ws.data?.remoteAddress);
      const quota = this.consumeMessageQuota(ip);
      if (quota === "disconnect") {
        ws.close(1008, "Rate limit exceeded");
        return;
      }
      if (quota === "throttle") {
        ws.send(JSON.stringify(["NOTICE", "rate-limited: too many messages"]));
        return;
      }
      try {
        const [type, sub, ...filters] = JSON.parse(String(raw));
        if (type === "EVENT") {
          ws.send(
            JSON.stringify([
              "OK",
              sub?.id ?? "",
              false,
              "restricted: read-only host relay",
            ]),
          );
          return;
        }
        if (typeof sub !== "string" || sub.length > 64) throw new Error();
        if (type === "CLOSE") {
          ws.data.subscriptions.delete(sub);
          return;
        }
        if (
          type !== "REQ" ||
          !filters.length ||
          filters.length > 8 ||
          (!ws.data.subscriptions.has(sub) &&
            ws.data.subscriptions.size >= 16) ||
          filters.some(
            (f: unknown) => !f || typeof f !== "object" || Array.isArray(f),
          )
        )
          throw new Error();
        ws.data.subscriptions.set(sub, filters);
        const k0 = this.identity?.kind0Event;
        if (k0) this.send(ws, sub, filters, k0);
        for (const job of this.jobs.values())
          if (this.isLive(job) && !this.isPrivate(job.id) && job.event)
            this.send(ws, sub, filters, job.event);
        for (const event of this.views.values())
          this.send(ws, sub, filters, event);
        for (const event of this.rootManifests.values())
          this.send(ws, sub, filters, event);
        for (const event of this.snapshotAnnouncements.values())
          this.send(ws, sub, filters, event);
        for (const event of this.withdrawals.values())
          this.send(ws, sub, filters, event);
        ws.send(JSON.stringify(["EOSE", sub]));
      } catch {
        ws.send(JSON.stringify(["NOTICE", "Invalid request"]));
      }
    },
  };
  async close() {
    clearInterval(this.automatic);
    this.abort.abort();
    for (const controller of this.snapshotSubAborts.values())
      controller.abort();
    this.snapshotSubAborts.clear();
    for (const work of this.relayWork.values()) work.controller.abort();
    this.relayWork.clear();
    await Promise.allSettled(this.relayActive.values());
    await this.pending;
    await this.viewWrites;
    await this.rootManifestWrites;
    await this.snapshotWrites;
    await this.announcementWrites;
    for (const p of this.peers) p.close();
    this.peers.clear();
    this.connectionsByIp.clear();
    for (const i of this.indexes.values()) i.close();
    for (const v4 of this.v4Indexes.values()) await v4.close().catch(() => {});
    this.v4Indexes.clear();
  }
}
