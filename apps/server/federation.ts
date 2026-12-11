import { Acquisitions, type AcquisitionPin } from "./acquisitions";
import { StorageWarning } from "../../packages/provisioning/src/capacity";
import { mkdir, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  parseAnnouncement,
  relayUrl,
  watchMaps,
  watchMapsFiltered,
} from "../../packages/hashtree/src/discovery";
import {
  getFipsClient,
  FIPS_REQUEST_TIMEOUT_MS,
} from "../../packages/fips/src/client";
import { HashtreeSource } from "../../packages/hashtree/src/source";
import { verifyPublishedMap } from "../../packages/hashtree/src/published-map";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import { openMembers } from "../../packages/format/src/composition";
import type { MapOffer } from "../../packages/format/src/catalog";
import { httpUrl } from "../../packages/format/src/urls";
import {
  coverageFamilies,
  planCoverage,
  type CoverageRequest,
} from "../../packages/coverage/src/index";
import {
  planContribution,
  type ContributionPreset,
  type ContributionSource,
  type ContributionStrategy,
  type LocalPbfInfo,
} from "../../packages/coverage/src/contribute";
import { inspectRouting } from "../../packages/coverage/src/routing-inspection";
import {
  TRANSPORT_MODES,
  type Manifest,
  type TransportMode,
} from "../../packages/format/src/index";
import type { Event } from "nostr-tools/pure";
import { verifyRootManifestEvent } from "../../packages/format/src/root-manifest";
import {
  isCanonicalZ5ShardId,
  nostrTagToShardId,
} from "../../packages/provisioning/src/shards";
import {
  CONTINENTS,
  Z5_INHABITED_CELLS,
  Z5_LAND_CELL_MAP,
  estimateZ5ShardBytes,
  isValidContinentId,
  type ContinentId,
  type CoverageFamilyFilter,
} from "../../packages/provisioning/src/z5-land-mask";
import { sourceCoversContinent } from "../../packages/provisioning/src/source-cache";
import type { BatchTemplateId } from "../../packages/provisioning/src/batch-shards";
import { encodeNpub } from "./identity";
import { limitedBody } from "./request-body";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import { validateOutboundUrl, type SsrfValidationOptions } from "./ssrf";
import type { ArchiveUploads, ArchiveUpload } from "./archive-uploads";
import { readStorage } from "./storage";

interface Peer {
  url: string;
  pubkey: string;
  error?: string;
}
interface CommunityRelayConfig {
  enabled: boolean;
  relays: string[];
}
interface Mirror {
  id: string;
  offer: MapOffer;
  publisher: string;
  state: "paused" | "downloading" | "queued-import" | "failed";
  offset: number;
  error?: string;
  jobId?: string;
}
type Entry = AcquisitionPin;
type CommunityEntry = Entry & {
  trust: "community";
  sourceSha256?: string;
  sourceDate?: string;
  canMirror: boolean;
  serverName?: string;
  serverImage?: string;
  families?: string[];
  shard?: string;
};

export interface ObservedRemoteShard {
  shard: string;
  pubkeyHex: string;
  name?: string;
  image?: string;
  families: string[];
  bytes?: number;
  sourceId?: string;
  canMirror: boolean;
}

export type NetworkContributeStrategy =
  | "strengthen-fragile"
  | "fill-gaps"
  | "complete-continent"
  | "complete-world"
  | "balanced";

export interface NetworkCoverageHoster {
  pubkeyHex: string;
  npub: string;
  name: string;
  image?: string;
  local: boolean;
  mapId?: string;
  sourceId?: string;
  families: string[];
  bytes?: number;
  canMirror: boolean;
}

export interface NetworkCoverageCell {
  shard: string;
  x: number;
  y: number;
  continent: ContinentId;
  label: string;
  bounds: [number, number, number, number];
  hosterCount: number;
  tier: "gap" | "fragile" | "growing" | "healthy";
  localHosted: boolean;
  localMapId?: string;
  estimatedBytes: number;
  estimatedGeometryBytes: number;
  estimatedGeometryDrivingBytes: number;
  estimatedNavDrivingBytes: number;
  estimatedNavFullBytes: number;
  estimatedFullStackBytes: number;
  canMirror: boolean;
  canCompile: boolean;
  canCompileForContinent: boolean;
  mirrorSourceId?: string;
  hosters: NetworkCoverageHoster[];
}

export interface NetworkCoverageView {
  family: CoverageFamilyFilter;
  updatedAt: string;
  localNpub: string;
  summary: {
    totalInhabitedCells: number;
    coveredCells: number;
    uncoveredCells: number;
    fragileCells: number;
    growingCells: number;
    healthyCells: number;
    localHostedShards: number;
    localHostedBytes: number;
    singleHosterReliantCells: number;
  };
  continents: Array<{
    id: ContinentId;
    label: string;
    totalCells: number;
    coveredCells: number;
    localHostedCells: number;
    fragileCells: number;
    estimatedGeometryBytes: number;
  }>;
  cells: NetworkCoverageCell[];
  localPlanetPbfAvailable: boolean;
  localPbfSources: Array<{
    id: string;
    name: string;
    kind: string;
    bytes: number;
  }>;
}

export interface NetworkContributePlanItem {
  shard: string;
  continent: ContinentId;
  label: string;
  action: "mirror" | "compile";
  reason: string;
  hosterCount: number;
  estimatedBytes: number;
  family: CoverageFamilyFilter;
  sourceId?: string;
  peerNpub?: string;
}

export interface NetworkContributePlanResult {
  budgetGb: number;
  budgetBytes: number;
  strategy: NetworkContributeStrategy;
  family: CoverageFamilyFilter;
  continent: ContinentId | null;
  totalEstimatedBytes: number;
  totalEstimatedGb: number;
  mirrorCount: number;
  compileCount: number;
  freeDiskBytes: number | null;
  items: NetworkContributePlanItem[];
  impactSummary: string;
}

const CONTRIBUTION_STRATEGIES: readonly ContributionStrategy[] = [
  "balanced",
  "fill-gaps",
  "mirror-fragile",
  "upgrade-stale",
];
const CONTRIBUTION_PRESETS: readonly ContributionPreset[] = [
  "display",
  "routing",
  "navigation",
  "full",
];
const EUROPE_SCOPE_BOUNDS: [number, number, number, number] = [-25, 34, 45, 72];
const WORLD_SCOPE_BOUNDS: [number, number, number, number] = [-180, -85, 180, 85];
const GIB = 1024 ** 3;

export interface FederationOptions {
  /** Allow loopback/RFC1918/link-local peers (for local testing only). */
  allowPrivatePeers?: boolean;
  /** Optional custom DNS resolver for SSRF validation in tests. */
  resolveHost?: SsrfValidationOptions["resolveHost"];
  /** Verified local OSM PBFs available to build new volunteer chunks. */
  localPbfs?: () => LocalPbfInfo[] | Promise<LocalPbfInfo[]>;
  /** Directory whose filesystem free space is checked for contribution planning. */
  storageDir?: string;
  /** Default Nostr discovery relays used when community relays are enabled without custom URLs. */
  defaultRelays?: () => string[];
  /** Local server identity & profile metadata for coverage attribution. */
  localIdentity?: () => {
    npub: string;
    pubkeyHex: string;
    name: string;
    image?: string;
  };
  /** Local v4 shard publications (from MapDiscovery) for accurate family-level coverage. */
  localV4Publications?: () => Array<{
    id: string;
    name: string;
    shard?: string;
    bytes: number;
    families: Array<{ id: string }>;
  }>;
  /** Local signed `kind:30065` root manifests (from MapDiscovery). */
  localRootManifests?: () => Event[];
  /** Callback wired to Preparations batch queue when `/admin/network/contribute` queues compile shards. */
  queueShardBuilds?: (request: {
    shards: string[];
    family: CoverageFamilyFilter;
    cachedSourceId?: string;
    autoPruneScratch?: boolean;
    autoUpdateManifest?: boolean;
    allowStorageRisk?: boolean;
  }) => Promise<{ queuedIds: string[]; skipped: string[] }>;
}

const VALID_COVERAGE_FAMILIES: readonly CoverageFamilyFilter[] = [
  "all",
  "geometry",
  "geometry-driving",
  "nav-driving",
  "routing",
  "nav-full",
  "full-stack",
  "terrain",
];

/** Map a Network Coverage / Donate Storage capability filter to its canonical batch template. */
export function templateForCoverageFamily(
  family: CoverageFamilyFilter,
): BatchTemplateId {
  switch (family) {
    case "full-stack":
      return "regional-full";
    case "nav-full":
    case "routing":
      return "regional-nav";
    case "nav-driving":
      return "world-nav-driving";
    case "geometry-driving":
      return "world-geometry-driving";
    case "geometry":
    default:
      return "world-geometry";
  }
}

function extractServerMetaFromEvent(event: Event): {
  name?: string;
  image?: string;
} {
  try {
    const content = JSON.parse(event.content) as {
      server?: { name?: unknown; image?: unknown };
    };
    const srv = content?.server;
    if (!srv || typeof srv !== "object") return {};
    return {
      ...(typeof srv.name === "string" && srv.name.trim()
        ? { name: srv.name.trim().slice(0, 80) }
        : {}),
      ...(typeof srv.image === "string" && srv.image.trim()
        ? { image: srv.image.trim() }
        : {}),
    };
  } catch {
    return {};
  }
}

function extractFamilyIdsFromEventAndManifest(
  event?: Event,
  manifest?: Manifest,
): string[] {
  const fams = new Set<string>();
  if (event) {
    for (const tag of event.tags) {
      if (tag[0] === "family-root" && typeof tag[1] === "string" && tag[1]) {
        fams.add(tag[1]);
      }
    }
  }
  if (manifest?.families?.length) {
    for (const f of manifest.families) {
      if (typeof f?.id === "string" && f.id) fams.add(f.id);
    }
  }
  if (fams.size === 0 && manifest) {
    for (const layer of manifest.tileLayers ?? []) fams.add(`tile:${layer}`);
    if (manifest.transport?.profiles) {
      for (const mode of Object.keys(manifest.transport.profiles)) {
        fams.add(`routing:${mode}`);
      }
    }
    for (const cap of manifest.capabilities ?? []) {
      if (cap === "vector-rendering" && !manifest.tileLayers?.length) {
        fams.add("tile:land");
      } else if (cap.startsWith("routing:")) {
        fams.add(cap);
      } else if (cap.startsWith("routing-")) {
        fams.add(`routing:${cap.slice("routing-".length)}`);
      } else if (
        cap === "search" ||
        cap === "address-search" ||
        cap === "location-search" ||
        cap === "reverse-street"
      ) {
        fams.add("search:places");
      } else if (cap === "ai-scene") {
        fams.add("ai:scene");
      } else if (cap === "feature-extraction") {
        fams.add("features:objects");
      } else if (cap === "terrain" || cap === "elevation") {
        fams.add("dem:terrain");
      }
    }
    for (const kind of manifest.featureKinds ?? []) {
      if (kind === "objects") fams.add("objects");
      else if (kind === "boundaries") fams.add("boundaries");
      else fams.add(`features:${kind}`);
    }
  }
  return [...fams].sort();
}

export function matchesCoverageFamily(
  families: readonly string[],
  filter: CoverageFamilyFilter,
): boolean {
  if (filter === "all") return true;
  const hasGeometry = families.some(
    (f) => f.startsWith("tile:") || f === "vector-rendering" || f === "geometry",
  );
  const hasDrivingMode = families.some(
    (f) => f === "routing:driving" || f === "routing-driving",
  );
  const hasCyclingMode = families.some(
    (f) => f === "routing:cycling" || f === "routing-cycling",
  );
  const hasWalkingMode = families.some(
    (f) => f === "routing:walking" || f === "routing-walking",
  );
  const hasGenericRouting = families.some((f) => f === "routing");
  const hasDriving = hasDrivingMode || hasGenericRouting;
  const hasAnyRouting =
    hasGenericRouting ||
    families.some((f) => f.startsWith("routing:") || f.startsWith("routing-"));
  const hasAllThreeRouting = hasDrivingMode && hasCyclingMode && hasWalkingMode;
  const hasSearch = families.some(
    (f) => f.startsWith("search") || f === "location-search",
  );
  const hasFullExtras = families.some(
    (f) =>
      f === "objects" ||
      f === "source-objects" ||
      f === "ai-scene" ||
      f.startsWith("ai:") ||
      f === "boundaries" ||
      f === "features" ||
      f.startsWith("features:"),
  );
  const hasTerrain = families.some(
    (f) => f.startsWith("dem:") || f === "terrain" || f === "elevation",
  );
  switch (filter) {
    case "geometry":
      return hasGeometry;
    case "geometry-driving":
      return hasGeometry && hasDriving;
    case "nav-driving":
      return hasGeometry && hasDriving && hasSearch;
    case "routing":
      return hasAnyRouting;
    case "nav-full":
      return hasGeometry && hasAllThreeRouting && hasSearch;
    case "full-stack":
      return hasGeometry && hasAllThreeRouting && hasSearch && hasFullExtras;
    case "terrain":
      return hasTerrain;
    default:
      return true;
  }
}

function extractShardsFromOffer(
  offer: MapOffer,
  event?: Event,
): string[] {
  if (offer.manifest.shard && isCanonicalZ5ShardId(offer.manifest.shard)) {
    return [offer.manifest.shard];
  }
  if (event) {
    const tagged = event.tags
      .filter((t) => t[0] === "t" && typeof t[1] === "string")
      .map((t) => nostrTagToShardId(t[1]!))
      .filter((s): s is string => Boolean(s));
    if (tagged.length > 0 && tagged.length <= 4) {
      return [...new Set(tagged)];
    }
  }
  return [];
}

function normalizeContributeStrategy(raw: unknown): NetworkContributeStrategy {
  if (raw === undefined || raw === null || raw === "") {
    return "strengthen-fragile";
  }
  if (raw === "mirror-fragile") return "strengthen-fragile";
  if (raw === "fill-gaps-near-region") return "fill-gaps";
  if (
    raw === "strengthen-fragile" ||
    raw === "fill-gaps" ||
    raw === "complete-continent" ||
    raw === "complete-world" ||
    raw === "balanced"
  ) {
    return raw;
  }
  throw new Error(
    'Invalid strategy. Choose "strengthen-fragile", "fill-gaps", "complete-continent", "complete-world", or "balanced".',
  );
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

/** An operator-selected consumer. It reads signed offers and verified Hashtree bytes;
 * it does not accept unsigned catalogs or change the publisher's archived data. */
export class Federation {
  onChange?: (reason: string, immediate?: boolean) => void;
  private peers: Peer[] = [];
  private community: CommunityRelayConfig = { enabled: true, relays: [] };
  private communityEntries = new Map<string, CommunityEntry>();
  private hasScannedCommunity = false;
  private freeDiskBytes?: number;
  private acquisitions!: Acquisitions;
  private entries = new Map<string, Entry>();
  private entryMeta = new Map<
    string,
    {
      serverName?: string;
      serverImage?: string;
      families: string[];
      shards: string[];
    }
  >();
  private discoveredRootManifests = new Map<string, Event>();
  private injectedObservations: ObservedRemoteShard[] = [];
  private mirrorQueue: Array<{ sourceId: string; allowStorageRisk: boolean }> = [];
  private readers = new Map<string, AtlasReader>();
  private mirrors = new Map<string, Mirror>();
  private work?: Promise<void>;
  private download?: {
    id: string;
    abort: AbortController;
    done: Promise<void>;
  };
  private closing = false;
  private lifetime = new AbortController();
  private inspecting = false;
  private mirrorStarting = false;
  status = "Refresh to inspect the local library and saved publishers.";
  private constructor(
    readonly directory: string,
    private access: AdminAccess,
    private local: () => Array<{ id: string; path: string; offer: MapOffer }>,
    private uploads: ArchiveUploads,
    private readonly options: FederationOptions = {},
  ) {}
  static async open(
    directory: string,
    access: AdminAccess,
    local: () => Array<{ id: string; path: string; offer: MapOffer }>,
    uploads: ArchiveUploads,
    options: FederationOptions = {},
  ) {
    await mkdir(directory, { recursive: true });
    const f = new Federation(directory, access, local, uploads, options);
    if (await Bun.file(join(directory, "peers.json")).exists())
      f.peers = await Bun.file(join(directory, "peers.json")).json();
    if (await Bun.file(join(directory, "community-relays.json")).exists()) {
      try {
        const saved = (await Bun.file(
          join(directory, "community-relays.json"),
        ).json()) as Partial<CommunityRelayConfig>;
        f.community = {
          enabled: saved?.enabled !== false,
          relays: Array.isArray(saved?.relays)
            ? saved.relays
                .filter((r): r is string => typeof r === "string")
                .slice(0, 4)
            : [],
        };
      } catch {
        f.community = { enabled: true, relays: [] };
      }
    }
    f.freeDiskBytes = (
      await readStorage(options.storageDir ?? directory).catch(() => undefined)
    )?.availableBytes;
    for (const name of await readdir(directory))
      if (/^mirror-[a-f0-9-]{36}\.json$/.test(name)) {
        const m: Mirror = await Bun.file(join(directory, name)).json();
        if (m.state === "downloading") m.state = "paused";
        f.mirrors.set(m.id, m);
      }
    f.acquisitions = await Acquisitions.open(
      join(directory, "areas"),
      (id, path, name, force) => uploads.importPrepared(id, path, name, force),
    );
    return f;
  }
  private effectiveCommunityRelays(): string[] {
    if (this.community.relays.length > 0) return [...this.community.relays];
    return [...new Set(this.options.defaultRelays?.() ?? [])].slice(0, 4);
  }
  private ssrfOptions(protocols: readonly string[]): SsrfValidationOptions {
    return {
      allowPrivate: this.options.allowPrivatePeers,
      protocols,
      resolveHost: this.options.resolveHost,
    };
  }
  private async validatePeerUrl(raw: string): Promise<{
    url: string;
    isRelay: boolean;
  }> {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw Error("Invalid peer URL");
    }
    const isRelay = parsed.protocol === "ws:" || parsed.protocol === "wss:";
    if (isRelay) {
      const normalized = relayUrl(raw);
      await validateOutboundUrl(normalized, this.ssrfOptions(["ws:", "wss:"]));
      return { url: normalized, isRelay: true };
    }
    await validateOutboundUrl(raw, this.ssrfOptions(["http:", "https:"]));
    const normalized = new URL(httpUrl(raw)).origin;
    return { url: normalized, isRelay: false };
  }
  private async validateOfferProviders(offer: MapOffer) {
    if (offer.hashtree?.providers?.length) {
      for (const provider of offer.hashtree.providers) {
        await validateOutboundUrl(
          provider,
          this.ssrfOptions(["http:", "https:"]),
        );
      }
    }
    if (offer.hashtree?.blossom?.length) {
      for (const blossom of offer.hashtree.blossom) {
        await validateOutboundUrl(
          blossom,
          this.ssrfOptions(["http:", "https:"]),
        );
      }
    }
    if (offer.url && !offer.url.startsWith("htree://")) {
      await validateOutboundUrl(
        offer.url,
        this.ssrfOptions(["http:", "https:"]),
      );
    }
    if (offer.api) {
      await validateOutboundUrl(
        offer.api,
        this.ssrfOptions(["http:", "https:"]),
      );
    }
  }
  private async save(name: string, value: unknown) {
    const p = join(this.directory, name);
    await Bun.write(p + ".tmp", JSON.stringify(value));
    await rename(p + ".tmp", p);
  }
  private async announcements(url: string, pubkey?: string) {
    const isRelay = /^wss?:/.test(url);
    await validateOutboundUrl(
      url,
      this.ssrfOptions(isRelay ? ["ws:", "wss:"] : ["http:", "https:"]),
    );
    const signal = AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(15000),
    ]);
    if (isRelay) {
      if (!pubkey || !/^[a-f0-9]{64}$/.test(pubkey))
        throw Error(
          "A relay requires the publisher's 64-character public key.",
        );
      const events = new Map<string, unknown>();
      const ready = Promise.withResolvers<void>();
      // A timeout can fire while the WebSocket connection is still opening.
      void ready.promise.catch(() => {});
      const aborted = () => ready.reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      let close: (() => void) | undefined;
      try {
        signal.throwIfAborted();
        close = await watchMaps(
          url,
          [pubkey],
          (offer, event) => events.set(offer.id, event),
          signal,
          undefined,
          undefined,
          {
            ready: () => ready.resolve(),
            withdrawn: (id) => events.delete(id),
          },
        );
        await ready.promise;
        return { pubkey, publications: [...events.values()] };
      } finally {
        signal.removeEventListener("abort", aborted);
        close?.();
      }
    }
    const r = await fetch(new URL("/discovery", url), {
      signal,
      redirect: "error",
      credentials: "omit",
    });
    if (!r.ok) throw Error(`Discovery HTTP ${r.status}`);
    const data = JSON.parse(
      new TextDecoder().decode(
        await limitedBody(
          new Request(url, { method: "POST", body: r.body }),
          8 * 1024 ** 2,
        ),
      ),
    );
    if (
      !/^[a-f0-9]{64}$/.test(data.pubkey) ||
      !Array.isArray(data.publications) ||
      data.publications.length > 100
    )
      throw Error(
        "Invalid discovery response (up to 100 publications per host)",
      );
    return data as {
      pubkey: string;
      publications: unknown[];
      rootManifests?: unknown[];
    };
  }
  async addPeer(value: string, publisher?: string) {
    if (this.work || this.inspecting)
      throw Error("Wait for the current inspection or refresh to finish.");
    this.lifetime.signal.throwIfAborted();
    const { url, isRelay } = await this.validatePeerUrl(value);
    const identity = await this.announcements(url, publisher),
      existing = this.peers.find(
        (p) => p.url === url && (!isRelay || p.pubkey === publisher),
      );
    if (publisher && publisher !== identity.pubkey)
      throw Error(
        "The discovered publisher does not match the supplied public key.",
      );
    if (existing && existing.pubkey !== identity.pubkey)
      throw Error(
        "Publisher key changed. Remove and explicitly add this host again to trust its new key.",
      );
    if (!existing) {
      if (this.peers.length >= 16)
        throw Error("Up to 16 trusted hosts per demo inspector");
      this.peers.push({ url, pubkey: identity.pubkey });
      await this.save("peers.json", this.peers);
    }
    this.onChange?.("peer-added", true);
    this.refresh();
  }
  refresh() {
    if (this.inspecting)
      throw Error("Wait for the routing inspection to finish.");
    if (this.work || this.closing) return;
    this.work = this.refreshSources()
      .catch((e) => {
        this.status = String(e);
      })
      .finally(() => {
        this.work = undefined;
        this.onChange?.("refresh-settled", true);
      });
  }
  async settled() {
    await this.work;
  }
  private async retainInto(
    entries: Map<string, Entry>,
    readers: Map<string, AtlasReader>,
    entry: Entry,
    reader: AtlasReader,
  ) {
    // A portable composition is inspected through its real members, never its envelope.
    const members = await openMembers(reader);
    readers.set(entry.id, reader);
    if (!members.length) {
      entries.set(entry.id, entry);
      return;
    }
    for (const member of members) {
      const id = entry.id + "/" + member.id;
      entries.set(id, {
        ...entry,
        id,
        memberId: member.id,
        manifest: member.manifest,
      });
      readers.set(id, member.reader);
    }
  }
  /** Non-destructive double-buffered refresh: keeps existing verified entries live while
   * refreshing, and preserves last-known-good peer entries on transient fetch errors. */
  private async refreshSources() {
    const previousEntries = new Map(this.entries);
    const previousReaders = new Map(this.readers);
    const nextEntries = new Map<string, Entry>();
    const nextReaders = new Map<string, AtlasReader>();

    const disposeStaged = () => {
      for (const r of nextReaders.values()) {
        if (![...previousReaders.values()].includes(r)) r.dispose();
      }
      nextReaders.clear();
    };

    try {
      for (const m of this.local()) {
        if (this.closing) {
          disposeStaged();
          return;
        }
        const entry: Entry = {
          id: `local:${m.id}`,
          path: m.path,
          manifest: m.offer.manifest,
          location: "local",
          verified: false,
          bytes: m.offer.bytes,
        };
        const r = new AtlasReader(new FileSource(Bun.file(m.path)), undefined, {
          directoryBudget: 1024 ** 2,
        });
        try {
          await r.open();
          if (r.index.manifest.snapshot !== m.offer.manifest.snapshot)
            throw Error("Local archive snapshot changed");
          entry.manifest = r.index.manifest;
          entry.verified = true;
          await this.retainInto(nextEntries, nextReaders, entry, r);
        } catch (e) {
          r.dispose();
          entry.verified = false;
          entry.error = String(e);
          nextEntries.set(entry.id, entry);
        }
      }

      for (const peer of this.peers) {
        if (this.closing) {
          disposeStaged();
          return;
        }
        this.status = `Reading signed offers from ${peer.url}…`;
        try {
          const data = await this.announcements(peer.url, peer.pubkey);
          if (data.pubkey !== peer.pubkey)
            throw Error("Pinned publisher key changed");
          if ("rootManifests" in data && Array.isArray(data.rootManifests)) {
            for (const rawManifest of data.rootManifests) {
              try {
                const verified = verifyRootManifestEvent(rawManifest, {
                  trustedPubkeys: [peer.pubkey],
                  ignoreExpiration: true,
                });
                const key = `${verified.pubkey}:${verified.manifest.collection}/${verified.manifest.revision}`;
                this.discoveredRootManifests.set(key, verified.event);
              } catch {
                /* Ignore invalid manifests. */
              }
            }
          }
          const offers = new Map<string, ReturnType<typeof parseAnnouncement>>();
          for (const raw of data.publications) {
            const parsed = parseAnnouncement(raw);
            if (parsed.event.pubkey !== peer.pubkey)
              throw Error("Unexpected publisher signature");
            const old = offers.get(parsed.offer.id);
            if (
              !old ||
              parsed.event.created_at > old.event.created_at ||
              (parsed.event.created_at === old.event.created_at &&
                parsed.event.id < old.event.id)
            )
              offers.set(parsed.offer.id, parsed);
          }
          for (const { offer, event } of offers.values()) {
            if (this.closing) {
              disposeStaged();
              return;
            }
            const id = `${peer.pubkey}:${offer.id}`;
            if (nextEntries.has(id)) continue;
            const srvMeta = extractServerMetaFromEvent(event);
            this.entryMeta.set(id, {
              ...srvMeta,
              families: extractFamilyIdsFromEventAndManifest(event, offer.manifest),
              shards: extractShardsFromOffer(offer, event),
            });
            this.status = `Verifying ${offer.manifest.name} through Hashtree…`;
            const entry: Entry = {
              id,
              offer,
              manifest: offer.manifest,
              location: "remote",
              verified: false,
              bytes: offer.bytes,
              root: offer.hashtree!.root,
              publisher: peer.pubkey,
            };
            await this.validateOfferProviders(offer);
            const reader = new AtlasReader(
              new HashtreeSource(offer.url, offer.hashtree!, offer.api, {
                memoryBytes: 512 * 1024,
                requestTimeoutMs: offer.hashtree!.fips?.length
                  ? FIPS_REQUEST_TIMEOUT_MS
                  : undefined,
                fetchFipsBlob: (hash, providers, signal) =>
                  getFipsClient().fetchBlob(hash, providers, signal),
              }),
              undefined,
              { directoryBudget: 1024 ** 2 },
            );
            const dispose = () => reader.dispose();
            this.lifetime.signal.addEventListener("abort", dispose, {
              once: true,
            });
            const timer = setTimeout(
              dispose,
              offer.hashtree!.fips?.length ? FIPS_REQUEST_TIMEOUT_MS : 30000,
            );
            try {
              this.lifetime.signal.throwIfAborted();
              await reader.open();
              entry.manifest = verifyPublishedMap(offer, reader);
              entry.verified = true;
              await this.retainInto(nextEntries, nextReaders, entry, reader);
            } catch (e) {
              reader.dispose();
              const prior = previousEntries.get(id);
              nextEntries.set(id, {
                ...(prior ?? entry),
                manifest: prior?.manifest ?? entry.manifest,
                offer: prior?.offer ?? entry.offer,
                verified: false,
                error: String(e),
              });
            } finally {
              clearTimeout(timer);
              this.lifetime.signal.removeEventListener("abort", dispose);
            }
          }
          delete peer.error;
        } catch (e) {
          peer.error = String(e);
          // Preserve all last-known-good entries for this peer on transient fetch error.
          for (const entry of previousEntries.values()) {
            if (entry.publisher !== peer.pubkey) continue;
            if (!nextEntries.has(entry.id)) {
              nextEntries.set(entry.id, {
                ...entry,
                verified: false,
                error: peer.error,
              });
            }
          }
        }
      }

      const nextCommunity = new Map<string, CommunityEntry>();
      if (this.community.enabled) {
        for (const relay of this.effectiveCommunityRelays()) {
          if (this.closing) {
            disposeStaged();
            return;
          }
          try {
            await validateOutboundUrl(relay, this.ssrfOptions(["ws:", "wss:"]));
            const scanSignal = AbortSignal.any([
              this.lifetime.signal,
              AbortSignal.timeout(10_000),
            ]);
            const runScan = async (
              filter: Parameters<typeof watchMapsFiltered>[1],
            ) => {
              const ready = Promise.withResolvers<void>();
              void ready.promise.catch(() => {});
              const onAbort = () => ready.reject(scanSignal.reason);
              scanSignal.addEventListener("abort", onAbort, { once: true });
              let handle: { close: () => void } | undefined;
              try {
                scanSignal.throwIfAborted();
                handle = await watchMapsFiltered(
                  relay,
                  filter,
                  (offer, event, meta) => {
                    const id = `community:${event.pubkey}:${offer.id}`;
                    if (nextCommunity.size >= 100 && !nextCommunity.has(id))
                      return;
                    const srvMeta = extractServerMetaFromEvent(event);
                    const shards = extractShardsFromOffer(offer, event);
                    nextCommunity.set(id, {
                      id,
                      offer,
                      manifest: offer.manifest,
                      location: "remote",
                      verified: true,
                      bytes: offer.bytes,
                      root: offer.hashtree?.root,
                      publisher: event.pubkey,
                      trust: "community",
                      sourceSha256: meta.epoch ?? offer.manifest.source?.sha256,
                      sourceDate:
                        meta.sourceDate ??
                        offer.manifest.source?.extraction?.sourceDate,
                      canMirror: Boolean(offer.hashtree),
                      ...srvMeta,
                      families: extractFamilyIdsFromEventAndManifest(
                        event,
                        offer.manifest,
                      ),
                      ...(shards.length === 1 ? { shard: shards[0] } : {}),
                    });
                  },
                  scanSignal,
                  undefined,
                  undefined,
                  {
                    ready: () => ready.resolve(),
                    withdrawn: (offerId, pubkey) => {
                      nextCommunity.delete(`community:${pubkey}:${offerId}`);
                    },
                  },
                );
                await ready.promise;
              } finally {
                scanSignal.removeEventListener("abort", onAbort);
                handle?.close();
              }
            };
            // Query both regional (`#t: atlas-map`) and global (`atlas-global`) community maps concurrently.
            await Promise.allSettled([
              runScan({
                mode: "community",
                limit: 100,
                maxEvents: 100,
              }),
              runScan({
                mode: "community",
                bounds: WORLD_SCOPE_BOUNDS,
                includeGlobal: true,
                limit: 100,
                maxEvents: 100,
              }),
            ]);
          } catch {
            /* Gracefully tolerate unreachable/slow community relays. */
          }
        }
      }

      if (this.closing) {
        disposeStaged();
        return;
      }

      // Atomically swap live entries & readers, then dispose superseded readers.
      this.entries = nextEntries;
      this.readers = nextReaders;
      this.communityEntries = this.community.enabled ? nextCommunity : new Map();
      if (this.community.enabled) this.hasScannedCommunity = true;
      this.freeDiskBytes = (
        await readStorage(this.options.storageDir ?? this.directory).catch(
          () => undefined,
        )
      )?.availableBytes;
      const retained = new Set(nextReaders.values());
      for (const oldReader of previousReaders.values()) {
        if (!retained.has(oldReader)) oldReader.dispose();
      }
      this.status = `Checked ${this.entries.size} map sources. Coverage is archive scope; detailed cell checks are separate.`;
    } catch (error) {
      disposeStaged();
      throw error;
    }
  }
  view() {
    return {
      peers: this.peers,
      sources: [...this.entries.values()].map(
        ({ offer, path, memberId, ...s }) => ({
          ...s,
          canMirror: !!offer && s.verified,
        }),
      ),
      families: [
        ...new Set(
          [...this.entries.values()].flatMap((s) =>
            coverageFamilies(s.manifest).map((f) => f.id),
          ),
        ),
      ].sort(),
      mirrors: [...this.mirrors.values()].map(({ offer, ...m }) => ({
        ...m,
        state: this.local().some((s) => s.id === m.jobId)
          ? ("ready" as const)
          : m.state,
        name: offer.manifest.name,
        bytes: offer.bytes,
        root: offer.hashtree!.root,
      })),
      acquisitions: this.acquisitions.view(),
      community: {
        enabled: this.community.enabled,
        relays: this.effectiveCommunityRelays(),
        count: this.communityEntries.size,
      },
      freeDiskBytes: this.freeDiskBytes,
      refreshing: !!this.work,
      status: this.status,
    };
  }
  plan(request: CoverageRequest) {
    if (this.work)
      throw Error("Wait for verification to finish before planning.");
    const selected = request.sourceIds;
    if (
      selected &&
      (!Array.isArray(selected) || selected.some((id) => !this.entries.has(id)))
    )
      throw Error("A selected source is no longer available");
    return planCoverage(
      request,
      [...this.entries.values()].filter(
        (e) => !selected || selected.includes(e.id),
      ),
    );
  }
  async inspect(request: CoverageRequest) {
    const plan = this.plan(request),
      mode = request.family.replace("routing:", "") as TransportMode;
    if (!TRANSPORT_MODES.includes(mode) || !plan.reference)
      throw Error("Choose routing and a verified reference map.");
    if (this.inspecting)
      throw Error("A routing inspection is already running.");
    this.inspecting = true;
    try {
      return await inspectRouting(
        request.polygon,
        mode,
        [...this.entries.values()]
          .filter((e) => !request.sourceIds || request.sourceIds.includes(e.id))
          .map((e) => {
            const reader = e.verified ? this.readers.get(e.id) : undefined;
            return reader
              ? { id: e.id, reader }
              : { id: e.id, manifest: e.manifest };
          }),
        plan.reference,
      );
    } finally {
      this.inspecting = false;
    }
  }
  private async upload(
    path: string,
    method = "GET",
    body?: BodyInit,
    contentType = "application/json",
  ) {
    return this.uploads.handleInternal(
      new Request("http://127.0.0.1/admin/imports" + path, {
        method,
        headers: {
          Origin: "http://127.0.0.1",
          "Content-Type": contentType,
        },
        body,
      }),
    );
  }
  private async startMirror(
    id: string,
    allowStorageRisk = false,
  ): Promise<Response> {
    if (this.download)
      throw Error("A mirror download is already running. Pause it first.");
    const trusted = this.entries.get(id);
    const community = trusted ? undefined : this.communityEntries.get(id);
    const entry = trusted ?? community;
    if (!entry?.verified || !entry.offer || !entry.publisher)
      throw Error("Refresh and choose a verified remote map.");
    await this.validateOfferProviders(entry.offer);
    if (community && entry.offer.hashtree) {
      // Verify unpinned community offer manifest via Hashtree on demand before mirroring.
      const reader = new AtlasReader(
        new HashtreeSource(entry.offer.url, entry.offer.hashtree, entry.offer.api, {
          memoryBytes: 512 * 1024,
          requestTimeoutMs: entry.offer.hashtree.fips?.length
            ? FIPS_REQUEST_TIMEOUT_MS
            : undefined,
          fetchFipsBlob: (hash, providers, signal) =>
            getFipsClient().fetchBlob(hash, providers, signal),
        }),
        undefined,
        { directoryBudget: 1024 ** 2 },
      );
      const dispose = () => reader.dispose();
      this.lifetime.signal.addEventListener("abort", dispose, { once: true });
      const timer = setTimeout(
        dispose,
        entry.offer.hashtree.fips?.length ? FIPS_REQUEST_TIMEOUT_MS : 30000,
      );
      try {
        this.lifetime.signal.throwIfAborted();
        await reader.open();
        verifyPublishedMap(entry.offer, reader);
      } finally {
        clearTimeout(timer);
        this.lifetime.signal.removeEventListener("abort", dispose);
        reader.dispose();
      }
    }
    const existing = [...this.mirrors.values()].find(
      (m) => m.offer.hashtree!.root === entry.root,
    );
    if (existing) {
      if (existing.state !== "queued-import") this.runMirror(existing);
      return json(existing, 202);
    }
    const response = await this.upload(
      "",
      "POST",
      JSON.stringify({
        filename: `mirror-${entry.root!.slice(0, 16)}.atlas`,
        size: entry.bytes,
        allowStorageRisk,
      }),
    );
    if (!response.ok) return response;
    const upload = (await response.json()) as ArchiveUpload;
    const mirror: Mirror = {
      id: upload.id,
      offer: entry.offer,
      publisher: entry.publisher,
      state: "paused",
      offset: 0,
    };
    this.mirrors.set(mirror.id, mirror);
    await this.save(`mirror-${mirror.id}.json`, mirror);
    this.runMirror(mirror);
    return json(mirror, 202);
  }
  private runMirror(m: Mirror) {
    if (this.download || this.closing)
      throw Error("A mirror is already running or the server is stopping.");
    const abort = new AbortController();
    const done = (async () => {
      m.state = "downloading";
      delete m.error;
      this.onChange?.("mirror-start", true);
      try {
        await this.validateOfferProviders(m.offer);
        await this.save(`mirror-${m.id}.json`, m);
        const response = await this.upload(`/${m.id}`),
          upload = (await response.json()) as ArchiveUpload;
        if (!response.ok) throw Error("Mirror's saved upload is missing");
        if (upload.jobId) {
          m.jobId = upload.jobId;
          m.state = "queued-import";
          return;
        }
        m.offset = upload.offset;
        const source = new HashtreeSource(
          m.offer.url,
          m.offer.hashtree!,
          m.offer.api,
          {
            requestTimeoutMs: m.offer.hashtree!.fips?.length
              ? FIPS_REQUEST_TIMEOUT_MS
              : undefined,
            fetchFipsBlob: (hash, providers, signal) =>
              getFipsClient().fetchBlob(hash, providers, signal),
          },
        );
        while (m.offset < m.offer.bytes) {
          abort.signal.throwIfAborted();
          const bytes = await source.read(
            m.offset,
            Math.min(m.offer.bytes, m.offset + 4 * 1024 ** 2),
            abort.signal,
          );
          abort.signal.throwIfAborted();
          const r = await this.upload(
            `/${m.id}?offset=${m.offset}`,
            "PUT",
            new Uint8Array(bytes),
            "application/octet-stream",
          );
          const data = await r.json();
          if (!r.ok) throw Error(data.error);
          m.offset = data.offset;
          await this.save(`mirror-${m.id}.json`, m);
          this.onChange?.("mirror-progress", false);
        }
        abort.signal.throwIfAborted();
        const r = await this.upload(`/${m.id}/finish`, "POST", "{}"),
          data = await r.json();
        if (!r.ok) throw Error(data.error);
        m.jobId = data.jobId;
        m.state = "queued-import";
      } catch (e) {
        m.state = abort.signal.aborted ? "paused" : "failed";
        m.error = abort.signal.aborted ? undefined : String(e);
      } finally {
        await this.save(`mirror-${m.id}.json`, m);
        this.onChange?.("mirror-end", true);
      }
    })()
      .catch((e) => {
        m.state = "failed";
        m.error = String(e);
      })
      .finally(() => {
        this.download = undefined;
        if (!this.closing && this.mirrorQueue.length > 0) {
          const next = this.mirrorQueue.shift()!;
          void this.startMirror(next.sourceId, next.allowStorageRisk).catch(
            (err) => console.error("Queued mirror failed:", err),
          );
        }
      });
    this.download = { id: m.id, abort, done };
  }
  /** Record signed `kind:30064` or `kind:30065` events (or synthetic observations) into global z5 coverage. */
  ingestSignedAnnouncements(events: readonly Event[]) {
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.kind === 30065) {
        try {
          const verified = verifyRootManifestEvent(ev, { ignoreExpiration: true });
          const key = `${verified.pubkey}:${verified.manifest.collection}/${verified.manifest.revision}`;
          this.discoveredRootManifests.set(key, verified.event);
        } catch {
          /* Ignore invalid root manifest. */
        }
      } else if (ev.kind === 30064) {
        try {
          const parsed = parseAnnouncement(ev);
          const id = `community:${parsed.event.pubkey}:${parsed.offer.id}`;
          const srvMeta = extractServerMetaFromEvent(parsed.event);
          const shards = extractShardsFromOffer(parsed.offer, parsed.event);
          this.communityEntries.set(id, {
            id,
            offer: parsed.offer,
            manifest: parsed.offer.manifest,
            location: "remote",
            verified: true,
            bytes: parsed.offer.bytes,
            root: parsed.offer.hashtree?.root,
            publisher: parsed.event.pubkey,
            trust: "community",
            sourceSha256:
              parsed.meta.epoch ?? parsed.offer.manifest.source?.sha256,
            sourceDate:
              parsed.meta.sourceDate ??
              parsed.offer.manifest.source?.extraction?.sourceDate,
            canMirror: Boolean(parsed.offer.hashtree),
            ...srvMeta,
            families: extractFamilyIdsFromEventAndManifest(
              parsed.event,
              parsed.offer.manifest,
            ),
            ...(shards.length === 1 ? { shard: shards[0] } : {}),
          });
        } catch {
          /* Ignore invalid map offer. */
        }
      }
    }
  }
  /** Inject observed remote shard hosters directly (useful for testing or external relay sync). */
  setObservedRemoteShards(observations: ObservedRemoteShard[]) {
    this.injectedObservations = observations.map((o) => ({
      ...o,
      families: [...o.families],
    }));
  }
  /** Compute global inhabited z5 coverage merging local v4 library + trusted peers + community relays + root manifests. */
  async networkCoverage(
    rawFamily: string = "all",
  ): Promise<NetworkCoverageView> {
    const family: CoverageFamilyFilter = VALID_COVERAGE_FAMILIES.includes(
      rawFamily as CoverageFamilyFilter,
    )
      ? (rawFamily as CoverageFamilyFilter)
      : "all";
    const localId = this.options.localIdentity?.() ?? {
      npub: "",
      pubkeyHex: "0".repeat(64),
      name: "This Server",
    };
    const hostersByShard = new Map<string, Map<string, NetworkCoverageHoster>>();
    const addHoster = (shard: string, hoster: NetworkCoverageHoster) => {
      if (!Z5_LAND_CELL_MAP.has(shard)) return;
      if (!matchesCoverageFamily(hoster.families, family)) return;
      let bucket = hostersByShard.get(shard);
      if (!bucket) {
        bucket = new Map();
        hostersByShard.set(shard, bucket);
      }
      const existing = bucket.get(hoster.pubkeyHex);
      if (!existing) {
        bucket.set(hoster.pubkeyHex, hoster);
      } else {
        existing.families = [
          ...new Set([...existing.families, ...hoster.families]),
        ].sort();
        existing.local = existing.local || hoster.local;
        existing.canMirror = existing.canMirror || hoster.canMirror;
        if (!existing.mapId && hoster.mapId) existing.mapId = hoster.mapId;
        if (!existing.sourceId && hoster.sourceId) {
          existing.sourceId = hoster.sourceId;
        }
        if (hoster.bytes && (!existing.bytes || hoster.bytes > existing.bytes)) {
          existing.bytes = hoster.bytes;
        }
      }
    };

    // 1. Local served maps & v4 publications
    const v4PubsById = new Map(
      (this.options.localV4Publications?.() ?? []).map((p) => [p.id, p]),
    );
    let localHostedBytes = 0;
    const localShardIds = new Set<string>();
    for (const m of this.local()) {
      const pub = v4PubsById.get(m.id);
      const shard = pub?.shard ?? m.offer.manifest.shard;
      if (!shard || !isCanonicalZ5ShardId(shard) || !Z5_LAND_CELL_MAP.has(shard)) {
        continue;
      }
      const families = pub?.families?.length
        ? pub.families.map((f) => f.id)
        : extractFamilyIdsFromEventAndManifest(undefined, m.offer.manifest);
      if (matchesCoverageFamily(families, family)) {
        if (!localShardIds.has(shard)) {
          localShardIds.add(shard);
          localHostedBytes += m.offer.bytes;
        }
      }
      addHoster(shard, {
        pubkeyHex: localId.pubkeyHex,
        npub: localId.npub || encodeNpub(localId.pubkeyHex),
        name: localId.name,
        ...(localId.image ? { image: localId.image } : {}),
        local: true,
        mapId: m.id,
        families,
        bytes: m.offer.bytes,
        canMirror: false,
      });
    }

    // 2. Local & remote signed kind:30065 root manifests
    const allManifestEvents: Event[] = [
      ...(this.options.localRootManifests?.() ?? []),
      ...this.discoveredRootManifests.values(),
    ];
    for (const ev of allManifestEvents) {
      try {
        const verified = verifyRootManifestEvent(ev, { ignoreExpiration: true });
        const srvMeta = extractServerMetaFromEvent(verified.event);
        const isLocalPub = verified.pubkey === localId.pubkeyHex;
        for (const [shard, famMap] of Object.entries(verified.manifest.shards)) {
          const families = Object.keys(famMap);
          const bytes = Object.values(famMap).reduce((s, f) => s + f.bytes, 0);
          addHoster(shard, {
            pubkeyHex: verified.pubkey,
            npub: encodeNpub(verified.pubkey),
            name: isLocalPub
              ? localId.name
              : (srvMeta.name ?? `Peer ${encodeNpub(verified.pubkey).slice(0, 14)}…`),
            ...(srvMeta.image ? { image: srvMeta.image } : {}),
            local: isLocalPub,
            families,
            bytes,
            canMirror: false,
          });
        }
      } catch {
        /* Skip invalid manifest. */
      }
    }

    // 3. Trusted peer entries
    for (const entry of this.entries.values()) {
      if (entry.location !== "remote" || !entry.publisher) continue;
      const meta = this.entryMeta.get(entry.id);
      const shards =
        meta?.shards?.length
          ? meta.shards
          : entry.manifest.shard && isCanonicalZ5ShardId(entry.manifest.shard)
            ? [entry.manifest.shard]
            : [];
      const families =
        meta?.families?.length
          ? meta.families
          : extractFamilyIdsFromEventAndManifest(undefined, entry.manifest);
      const isLocalPub = entry.publisher === localId.pubkeyHex;
      for (const shard of shards) {
        addHoster(shard, {
          pubkeyHex: entry.publisher,
          npub: encodeNpub(entry.publisher),
          name:
            meta?.serverName ??
            `Peer ${encodeNpub(entry.publisher).slice(0, 14)}…`,
          ...(meta?.serverImage ? { image: meta.serverImage } : {}),
          local: isLocalPub,
          sourceId: entry.id,
          families,
          bytes: entry.bytes,
          canMirror: !isLocalPub && Boolean(entry.offer && entry.verified),
        });
      }
    }

    // 4. Community relay entries
    for (const c of this.communityEntries.values()) {
      if (!c.publisher) continue;
      const shard =
        c.shard ??
        (c.manifest.shard && isCanonicalZ5ShardId(c.manifest.shard)
          ? c.manifest.shard
          : undefined);
      if (!shard) continue;
      const families =
        c.families?.length
          ? c.families
          : extractFamilyIdsFromEventAndManifest(undefined, c.manifest);
      const isLocalPub = c.publisher === localId.pubkeyHex;
      addHoster(shard, {
        pubkeyHex: c.publisher,
        npub: encodeNpub(c.publisher),
        name:
          c.serverName ?? `Peer ${encodeNpub(c.publisher).slice(0, 14)}…`,
        ...(c.serverImage ? { image: c.serverImage } : {}),
        local: isLocalPub,
        sourceId: c.id,
        families,
        bytes: c.bytes,
        canMirror: !isLocalPub && c.canMirror,
      });
    }

    // 5. Injected observations (e.g. external sync or tests)
    for (const obs of this.injectedObservations) {
      const isLocalPub = obs.pubkeyHex === localId.pubkeyHex;
      addHoster(obs.shard, {
        pubkeyHex: obs.pubkeyHex,
        npub: encodeNpub(obs.pubkeyHex),
        name:
          obs.name ?? `Peer ${encodeNpub(obs.pubkeyHex).slice(0, 14)}…`,
        ...(obs.image ? { image: obs.image } : {}),
        local: isLocalPub,
        ...(obs.sourceId ? { sourceId: obs.sourceId } : {}),
        families: obs.families,
        bytes: obs.bytes,
        canMirror: !isLocalPub && obs.canMirror,
      });
    }

    const localPbfs = (await this.options.localPbfs?.()) ?? [];
    const localPlanetPbfAvailable = localPbfs.some((p) => p.kind === "planet");

    let coveredCells = 0;
    let fragileCells = 0;
    let growingCells = 0;
    let healthyCells = 0;
    let singleHosterReliantCells = 0;
    const continentStats = new Map<
      ContinentId,
      {
        id: ContinentId;
        label: string;
        totalCells: number;
        coveredCells: number;
        localHostedCells: number;
        fragileCells: number;
        estimatedGeometryBytes: number;
      }
    >();
    for (const c of CONTINENTS) {
      continentStats.set(c.id, {
        id: c.id,
        label: c.label,
        totalCells: 0,
        coveredCells: 0,
        localHostedCells: 0,
        fragileCells: 0,
        estimatedGeometryBytes: 0,
      });
    }

    const cells: NetworkCoverageCell[] = Z5_INHABITED_CELLS.map((land) => {
      const hosters = [...(hostersByShard.get(land.shard)?.values() ?? [])].sort(
        (a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name),
      );
      const hosterCount = hosters.length;
      const tier: NetworkCoverageCell["tier"] =
        hosterCount === 0
          ? "gap"
          : hosterCount === 1
            ? "fragile"
            : hosterCount === 2
              ? "growing"
              : "healthy";
      const localHoster = hosters.find((h) => h.local);
      const localHosted = Boolean(localHoster);
      const mirrorCandidate = !localHosted
        ? hosters.find((h) => !h.local && h.canMirror && h.sourceId)
        : undefined;

      const cStat = continentStats.get(land.continent)!;
      cStat.totalCells++;
      cStat.estimatedGeometryBytes += land.estimatedGeometryBytes;
      if (hosterCount > 0) {
        coveredCells++;
        cStat.coveredCells++;
      }
      if (hosterCount === 1) {
        fragileCells++;
        cStat.fragileCells++;
      } else if (hosterCount === 2) {
        growingCells++;
      } else if (hosterCount >= 3) {
        healthyCells++;
      }
      if (localHosted) {
        cStat.localHostedCells++;
        if (hosterCount === 1) singleHosterReliantCells++;
      }

      const hasMatchingPbf = localPbfs.some((p) =>
        sourceCoversContinent(p.kind, land.continent, p.bounds),
      );

      return {
        shard: land.shard,
        x: land.x,
        y: land.y,
        continent: land.continent,
        label: land.label,
        bounds: land.bounds,
        hosterCount,
        tier,
        localHosted,
        ...(localHoster?.mapId ? { localMapId: localHoster.mapId } : {}),
        estimatedBytes: estimateZ5ShardBytes(land, family),
        estimatedGeometryBytes: land.estimatedGeometryBytes,
        estimatedGeometryDrivingBytes: land.estimatedGeometryDrivingBytes,
        estimatedNavDrivingBytes: land.estimatedNavDrivingBytes,
        estimatedNavFullBytes: land.estimatedNavFullBytes,
        estimatedFullStackBytes: land.estimatedFullStackBytes,
        canMirror: Boolean(mirrorCandidate),
        canCompile: !localHosted && hasMatchingPbf,
        canCompileForContinent: hasMatchingPbf,
        ...(mirrorCandidate?.sourceId
          ? { mirrorSourceId: mirrorCandidate.sourceId }
          : {}),
        hosters,
      };
    });

    return {
      family,
      updatedAt: new Date().toISOString(),
      localNpub: localId.npub || encodeNpub(localId.pubkeyHex),
      summary: {
        totalInhabitedCells: cells.length,
        coveredCells,
        uncoveredCells: cells.length - coveredCells,
        fragileCells,
        growingCells,
        healthyCells,
        localHostedShards: localShardIds.size,
        localHostedBytes,
        singleHosterReliantCells,
      },
      continents: CONTINENTS.map((c) => continentStats.get(c.id)!),
      cells,
      localPlanetPbfAvailable,
      localPbfSources: localPbfs.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        bytes: p.bytes,
      })),
    };
  }
  /** Plan a "Donate X GB" contribution bundle across canonical inhabited `z5` cells. */
  async planNetworkContribution(body: {
    budgetGb?: unknown;
    strategy?: unknown;
    continent?: unknown;
    family?: unknown;
    preferMirror?: unknown;
  }): Promise<NetworkContributePlanResult> {
    const budgetGb = Number(body?.budgetGb);
    if (!Number.isFinite(budgetGb) || budgetGb <= 0 || budgetGb > 100_000) {
      throw new Error("budgetGb must be a positive number up to 100,000 GB");
    }
    const strategy = normalizeContributeStrategy(body?.strategy);
    const family: CoverageFamilyFilter =
      body?.family === undefined || body?.family === ""
        ? "geometry"
        : VALID_COVERAGE_FAMILIES.includes(body.family as CoverageFamilyFilter)
          ? (body.family as CoverageFamilyFilter)
          : (() => {
              throw new Error("Invalid family filter");
            })();
    let continent: ContinentId | null = null;
    if (
      body?.continent !== undefined &&
      body?.continent !== null &&
      body?.continent !== "" &&
      body?.continent !== "all" &&
      body?.continent !== "world"
    ) {
      if (!isValidContinentId(body.continent)) {
        throw new Error(`Invalid continent: ${String(body.continent)}`);
      }
      continent = body.continent;
    }
    const preferMirror = body?.preferMirror !== false;

    const coverage = await this.networkCoverage(family);
    const budgetBytes = Math.round(budgetGb * GIB);
    const freeDiskBytes =
      (
        await readStorage(this.options.storageDir ?? this.directory).catch(
          () => undefined,
        )
      )?.availableBytes ?? null;

    const candidates = coverage.cells.filter(
      (c) => !c.localHosted && (!continent || c.continent === continent),
    );

    const priorityScore = (c: NetworkCoverageCell): number => {
      const mirrorBoost = preferMirror && c.canMirror ? 150 : 0;
      const densityBoost = Math.min(80, Math.round(c.estimatedGeometryBytes / (128 * 1024 ** 2)));
      if (strategy === "strengthen-fragile") {
        if (c.hosterCount === 1) return 10_000 + mirrorBoost + densityBoost;
        if (c.hosterCount === 0) return 5_000 + densityBoost;
        if (c.hosterCount === 2) return 2_000 + mirrorBoost;
        return 500;
      }
      if (strategy === "fill-gaps") {
        if (c.hosterCount === 0) return 10_000 + densityBoost;
        if (c.hosterCount === 1) return 5_000 + mirrorBoost + densityBoost;
        return 1_000;
      }
      if (strategy === "complete-continent" || strategy === "complete-world") {
        const missingBoost = c.hosterCount === 0 ? 4_000 : c.hosterCount === 1 ? 3_500 : 2_000;
        return missingBoost + mirrorBoost + densityBoost;
      }
      // balanced
      if (c.hosterCount === 1) return 8_000 + mirrorBoost + densityBoost;
      if (c.hosterCount === 0) return 7_800 + densityBoost;
      if (c.hosterCount === 2) return 2_500 + mirrorBoost;
      return 400;
    };

    const sorted = [...candidates].sort(
      (a, b) =>
        priorityScore(b) - priorityScore(a) ||
        a.estimatedBytes - b.estimatedBytes ||
        a.shard.localeCompare(b.shard),
    );

    const items: NetworkContributePlanItem[] = [];
    let totalEstimatedBytes = 0;
    let mirrorCount = 0;
    let compileCount = 0;
    let fragileStrengthened = 0;
    let gapsFilled = 0;

    for (const cell of sorted) {
      if (totalEstimatedBytes + cell.estimatedBytes > budgetBytes) continue;
      // Never propose compile unless a locally cached PBF actually covers this cell's continent.
      const action: "mirror" | "compile" | null = preferMirror
        ? cell.canMirror
          ? "mirror"
          : cell.canCompileForContinent
            ? "compile"
            : null
        : cell.canCompileForContinent
          ? "compile"
          : cell.canMirror
            ? "mirror"
            : null;
      if (!action) continue;
      const mirrorHoster = cell.hosters.find(
        (h) => !h.local && h.canMirror && h.sourceId,
      );
      const reason =
        cell.hosterCount === 1
          ? action === "mirror"
            ? "Single hoster (fragile) — fast Merkle mirror raises redundancy to 2"
            : "Single hoster (fragile) — compiling independent copy raises redundancy to 2"
          : cell.hosterCount === 0
            ? "Uncovered inhabited land cell (0 hosters) — fills a global gap"
            : action === "mirror"
              ? `Growing redundancy (${cell.hosterCount} hosters) — fast Merkle mirror`
              : `Adds an independent hoster (${cell.hosterCount} existing)`;

      items.push({
        shard: cell.shard,
        continent: cell.continent,
        label: cell.label,
        action,
        reason,
        hosterCount: cell.hosterCount,
        estimatedBytes: cell.estimatedBytes,
        family,
        ...(action === "mirror" && mirrorHoster?.sourceId
          ? { sourceId: mirrorHoster.sourceId, peerNpub: mirrorHoster.npub }
          : {}),
      });
      totalEstimatedBytes += cell.estimatedBytes;
      if (action === "mirror") mirrorCount++;
      else compileCount++;
      if (cell.hosterCount === 1) fragileStrengthened++;
      else if (cell.hosterCount === 0) gapsFilled++;
    }

    const totalEstimatedGb = +(totalEstimatedBytes / GIB).toFixed(2);
    const hasCoveringPbfForScope =
      continent !== null
        ? coverage.cells.some(
            (c) => c.continent === continent && c.canCompileForContinent,
          )
        : coverage.cells.some((c) => c.canCompileForContinent);
    const impactSummary =
      items.length === 0
        ? !hasCoveringPbfForScope && !candidates.some((c) => c.canMirror)
          ? "No mirrorable shards or matching local OSM PBF found for the selected scope. Download a matching continent or Planet PBF in Source files first."
          : `No unhosted shards fit within ${budgetGb} GB for the selected scope.`
        : `Adds ${items.length} shard${items.length === 1 ? "" : "s"} (${totalEstimatedGb} GiB): strengthens ${fragileStrengthened} fragile cell${fragileStrengthened === 1 ? "" : "s"} and fills ${gapsFilled} uncovered gap${gapsFilled === 1 ? "" : "s"} (${mirrorCount} mirror, ${compileCount} compile).`;

    return {
      budgetGb,
      budgetBytes,
      strategy,
      family,
      continent,
      totalEstimatedBytes,
      totalEstimatedGb,
      mirrorCount,
      compileCount,
      freeDiskBytes,
      items,
      impactSummary,
    };
  }
  /** Execute a confirmed contribution plan (mirrors via Federation + compiles via Preparations batch queue). */
  async executeNetworkContribution(body: {
    items?: unknown;
    family?: unknown;
    cachedSourceId?: string;
    autoPruneScratch?: boolean;
    autoUpdateManifest?: boolean;
    allowStorageRisk?: boolean;
  }): Promise<{
    ok: boolean;
    queuedMirrors: string[];
    queuedBuilds: string[];
    skipped: Array<{ shard: string; reason: string }>;
  }> {
    if (!Array.isArray(body?.items) || body.items.length === 0) {
      throw new Error("Provide at least one contribution item");
    }
    if (body.items.length > 300) {
      throw new Error("At most 300 contribution items per request");
    }
    const coverage = await this.networkCoverage("all");
    const cellByShard = new Map(coverage.cells.map((c) => [c.shard, c]));

    const queuedMirrors: string[] = [];
    const compileByFamily = new Map<CoverageFamilyFilter, string[]>();
    const skipped: Array<{ shard: string; reason: string }> = [];
    const allowStorageRisk = body.allowStorageRisk === true;
    const defaultFamily: CoverageFamilyFilter =
      VALID_COVERAGE_FAMILIES.includes(body.family as CoverageFamilyFilter) &&
      body.family !== "all"
        ? (body.family as CoverageFamilyFilter)
        : "geometry";

    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const shard = typeof item.shard === "string" ? item.shard : "";
      if (!isCanonicalZ5ShardId(shard)) {
        skipped.push({ shard: String(shard), reason: "Invalid canonical z5 shard ID" });
        continue;
      }
      const action = item.action === "mirror" ? "mirror" : "compile";
      const family: CoverageFamilyFilter =
        VALID_COVERAGE_FAMILIES.includes(item.family as CoverageFamilyFilter) &&
        item.family !== "all"
          ? (item.family as CoverageFamilyFilter)
          : defaultFamily;
      if (action === "mirror") {
        const sourceId =
          typeof item.sourceId === "string" && item.sourceId.trim()
            ? item.sourceId.trim()
            : cellByShard.get(shard)?.mirrorSourceId;
        if (!sourceId) {
          skipped.push({
            shard,
            reason: "No mirrorable remote offer found for this shard",
          });
          continue;
        }
        if (this.download) {
          this.mirrorQueue.push({ sourceId, allowStorageRisk });
          queuedMirrors.push(shard);
        } else {
          try {
            const res = await this.startMirror(sourceId, allowStorageRisk);
            if (res.ok) queuedMirrors.push(shard);
            else {
              const err = (await res.json().catch(() => ({}))) as {
                error?: string;
              };
              skipped.push({
                shard,
                reason: err.error ?? `Mirror rejected (HTTP ${res.status})`,
              });
            }
          } catch (error) {
            skipped.push({
              shard,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } else {
        const list = compileByFamily.get(family) ?? [];
        if (!list.includes(shard)) list.push(shard);
        compileByFamily.set(family, list);
      }
    }

    const queuedBuilds: string[] = [];
    for (const [family, shards] of compileByFamily.entries()) {
      if (!this.options.queueShardBuilds) {
        for (const shard of shards) {
          skipped.push({
            shard,
            reason: "Batch shard build queue is not attached on this server",
          });
        }
        continue;
      }
      const result = await this.options.queueShardBuilds({
        shards,
        family,
        cachedSourceId: body.cachedSourceId,
        autoPruneScratch: body.autoPruneScratch ?? true,
        autoUpdateManifest: body.autoUpdateManifest ?? true,
        allowStorageRisk,
      });
      queuedBuilds.push(...result.queuedIds);
      for (const s of result.skipped) {
        skipped.push({ shard: s, reason: "Already hosted or queued" });
      }
    }

    this.onChange?.("network-contribute", true);
    return { ok: true, queuedMirrors, queuedBuilds, skipped };
  }
  async handle(request: Request, peer?: string) {
    if (!this.access(request, peer))
      return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
    if (request.method !== "GET" && !isSameOriginMutation(this.access, request))
      return json({ error: ADMIN_DENIED }, 403);
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/admin/network")) {
        const netAction = url.pathname.slice("/admin/network".length);
        if (request.method === "GET" && netAction === "/coverage") {
          const family = url.searchParams.get("family") ?? "all";
          const needsInitialScan =
            this.community.enabled &&
            !this.hasScannedCommunity &&
            this.effectiveCommunityRelays().length > 0;
          if (url.searchParams.get("refresh") === "1" || needsInitialScan) {
            if (!this.inspecting) this.refresh();
            await this.settled();
          }
          return json(await this.networkCoverage(family));
        }
        if (request.method === "POST" && netAction === "/contribute-plan") {
          const body = JSON.parse(
            new TextDecoder().decode(await limitedBody(request, 64 * 1024)),
          );
          return json(await this.planNetworkContribution(body));
        }
        if (request.method === "POST" && netAction === "/contribute") {
          const body = JSON.parse(
            new TextDecoder().decode(await limitedBody(request, 128 * 1024)),
          );
          return json(await this.executeNetworkContribution(body), 202);
        }
        return json({ error: "Unknown network action" }, 404);
      }
      const action = url.pathname.slice("/admin/federation".length);
      if (request.method === "GET" && action === "") {
        this.freeDiskBytes = (
          await readStorage(this.options.storageDir ?? this.directory).catch(
            () => undefined,
          )
        )?.availableBytes;
        return json(this.view());
      }
      const file = /^\/area-file\/([a-f0-9-]{36})$/.exec(action);
      if (request.method === "GET" && file)
        return new Response(this.acquisitions.file(file[1]!), {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="atlas-area-${file[1]}.atlas"`,
          },
        });
      if (request.method !== "POST")
        return json({ error: "Method not allowed" }, 405);
      const body = JSON.parse(
        new TextDecoder().decode(await limitedBody(request, 16384)),
      );
      if (action === "/community-relays") {
        if (typeof body?.enabled !== "boolean")
          throw Error("Choose whether community relays are enabled.");
        let relays = this.community.relays;
        if (body.relays !== undefined) {
          if (
            !Array.isArray(body.relays) ||
            body.relays.length > 4 ||
            body.relays.some((r: unknown) => typeof r !== "string")
          )
            throw Error("Choose at most 4 community relay URLs.");
          const normalized: string[] = [];
          for (const raw of body.relays as string[]) {
            const validated = await this.validatePeerUrl(raw);
            if (!validated.isRelay)
              throw Error("Community relays must be ws:// or wss:// URLs.");
            if (!normalized.includes(validated.url))
              normalized.push(validated.url);
          }
          relays = normalized;
        }
        this.community = { enabled: body.enabled, relays };
        await this.save("community-relays.json", this.community);
        if (!this.community.enabled) {
          this.communityEntries.clear();
        }
        this.onChange?.("community-relays", true);
        if (this.community.enabled && !this.work && !this.inspecting) {
          this.refresh();
        }
        return json(this.view());
      }
      if (action === "/contribute") {
        let budgetBytes: number;
        if (body?.budgetBytes !== undefined) {
          if (
            typeof body.budgetBytes !== "number" ||
            !Number.isFinite(body.budgetBytes) ||
            body.budgetBytes < 0
          )
            throw Error("budgetBytes must be a non-negative finite number.");
          budgetBytes = Math.round(body.budgetBytes);
        } else if (body?.budgetGb !== undefined) {
          if (
            typeof body.budgetGb !== "number" ||
            !Number.isFinite(body.budgetGb) ||
            body.budgetGb < 0
          )
            throw Error("budgetGb must be a non-negative finite number.");
          budgetBytes = Math.round(body.budgetGb * GIB);
        } else {
          throw Error("Provide budgetGb or budgetBytes.");
        }
        const strategy: ContributionStrategy = body?.strategy ?? "balanced";
        if (!CONTRIBUTION_STRATEGIES.includes(strategy))
          throw Error("Invalid contribution strategy.");
        const preset: ContributionPreset = body?.preset ?? "navigation";
        if (!CONTRIBUTION_PRESETS.includes(preset))
          throw Error("Invalid contribution preset.");
        let families: string[] | undefined;
        if (body?.families !== undefined) {
          if (
            !Array.isArray(body.families) ||
            body.families.length > 64 ||
            body.families.some(
              (f: unknown) => typeof f !== "string" || !f.trim(),
            )
          )
            throw Error("Invalid families filter.");
          families = body.families as string[];
        }
        const scope = body?.scope as
          | "viewport"
          | "polygon"
          | "europe"
          | "world"
          | undefined;
        if (
          scope !== undefined &&
          !["viewport", "polygon", "europe", "world"].includes(scope)
        )
          throw Error("Invalid contribution scope.");
        let scopeBounds = body?.scopeBounds as
          | [number, number, number, number]
          | undefined;
        let scopePolygon = body?.scopePolygon as
          | [number, number][]
          | undefined;
        if (scope === "europe") {
          scopeBounds = EUROPE_SCOPE_BOUNDS;
          scopePolygon = undefined;
        } else if (scope === "world") {
          scopeBounds = WORLD_SCOPE_BOUNDS;
          scopePolygon = undefined;
        } else if (scope === "viewport") {
          scopePolygon = undefined;
        }
        const targetEpoch =
          typeof body?.targetEpoch === "string" && body.targetEpoch.trim()
            ? body.targetEpoch.trim()
            : undefined;
        const maxChunkBytes =
          body?.maxChunkBytes !== undefined
            ? Number(body.maxChunkBytes)
            : undefined;
        const freeDiskBytes = (
          await readStorage(this.options.storageDir ?? this.directory).catch(
            () => undefined,
          )
        )?.availableBytes;
        this.freeDiskBytes = freeDiskBytes;
        const localPbfs = (await this.options.localPbfs?.()) ?? [];
        const sources: ContributionSource[] = [];
        for (const e of this.entries.values()) {
          sources.push({
            ...e,
            trust: e.location === "local" ? "local" : "trusted",
            sourceSha256: e.manifest.source?.sha256,
            sourceDate: e.manifest.source?.extraction?.sourceDate,
            canMirror: Boolean(e.offer && e.verified),
          });
        }
        if (body?.includeCommunity !== false && this.community.enabled) {
          for (const c of this.communityEntries.values()) {
            sources.push(c);
          }
        }
        const plan = planContribution(
          {
            budgetBytes,
            freeDiskBytes,
            strategy,
            preset,
            ...(families?.length ? { families } : {}),
            ...(scopeBounds ? { scopeBounds } : {}),
            ...(scopePolygon ? { scopePolygon } : {}),
            ...(targetEpoch ? { targetEpoch } : {}),
            ...(maxChunkBytes !== undefined ? { maxChunkBytes } : {}),
          },
          sources,
          localPbfs,
        );
        return json({
          plan,
          freeDiskBytes,
          localPbfs,
          communityEnabled: this.community.enabled,
          communityRelays: this.effectiveCommunityRelays(),
        });
      }
      if (action === "/area-plan") {
        if (this.work) throw Error("Wait for source verification to finish.");
        const id = await this.acquisitions.create(body, [
          ...this.entries.values(),
        ]);
        this.onChange?.("area-plan", true);
        return json({ id }, 202);
      }
      if (action === "/area-resume") {
        await this.acquisitions.resume(
          body.id,
          body.allowStorageRisk,
          body.acceptPartial,
        );
        this.onChange?.("area-resume", true);
        return json(this.view(), 202);
      }
      if (action === "/area-pause") {
        await this.acquisitions.pause(body.id);
        this.onChange?.("area-pause", true);
        return json(this.view());
      }
      if (action === "/area-delete") {
        await this.acquisitions.remove(body.id);
        this.onChange?.("area-delete", true);
        return json(this.view());
      }
      if (action === "/area-publish") {
        await this.acquisitions.publishFile(body.id, body.allowStorageRisk);
        this.onChange?.("area-publish", true);
        return json(this.view(), 202);
      }
      if (action === "/peer") {
        await this.addPeer(body.url, body.pubkey || undefined);
        return json(this.view());
      }
      if (action === "/remove-peer") {
        if (this.work || this.inspecting)
          throw Error("Wait for inspection or refresh to finish");
        this.peers = this.peers.filter(
          (p) =>
            p.url !== body.url || (body.pubkey && p.pubkey !== body.pubkey),
        );
        await this.save("peers.json", this.peers);
        const publishers = new Set(this.peers.map((p) => p.pubkey));
        for (const [id, e] of this.entries)
          if (e.publisher && !publishers.has(e.publisher)) {
            this.readers.get(id)?.dispose();
            this.readers.delete(id);
            this.entries.delete(id);
          }
        this.onChange?.("peer-removed", true);
        return json(this.view());
      }
      if (action === "/refresh") {
        this.refresh();
        return json(this.view(), 202);
      }
      if (action === "/plan") return json(this.plan(body));
      if (action === "/inspect") return json(await this.inspect(body));
      if (action === "/mirror") {
        if (this.mirrorStarting) throw Error("A mirror is being queued");
        this.mirrorStarting = true;
        try {
          return await this.startMirror(body.id, body.allowStorageRisk);
        } finally {
          this.mirrorStarting = false;
        }
      }
      const m = this.mirrors.get(body.id);
      if (action === "/resume" && m) {
        if (this.mirrorStarting) throw Error("A mirror is being queued");
        if (m.state !== "queued-import") this.runMirror(m);
        return json(m, 202);
      }
      if (action === "/pause" && m) {
        if (this.download?.id === m.id) {
          this.download.abort.abort();
          await this.download.done;
        }
        return json(m);
      }
      if (action === "/delete-mirror" && m) {
        if (this.download?.id === m.id || m.state === "queued-import")
          throw Error(
            "Pause first. Queued imports are managed under Builds & checkpoints.",
          );
        const r = await this.upload(`/${m.id}`, "DELETE");
        if (!r.ok) return r;
        await Bun.file(join(this.directory, `mirror-${m.id}.json`)).delete();
        this.mirrors.delete(m.id);
        this.onChange?.("mirror-deleted", true);
        return json({ deleted: true });
      }
      return json({ error: "Unknown federation action" }, 404);
    } catch (e) {
      return json(
        e instanceof StorageWarning
          ? { error: e.message, storageWarning: e.storageWarning }
          : { error: e instanceof Error ? e.message : String(e) },
        e instanceof StorageWarning ? 409 : 400,
      );
    }
  }
  async close() {
    this.closing = true;
    this.lifetime.abort();
    this.download?.abort.abort();
    await this.acquisitions.close();
    for (const r of this.readers.values()) r.dispose();
    await Promise.all([this.work, this.download?.done]);
  }
}
