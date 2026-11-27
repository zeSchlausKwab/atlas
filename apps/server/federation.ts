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
  type TransportMode,
} from "../../packages/format/src/index";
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
};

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
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

/** An operator-selected consumer. It reads signed offers and verified Hashtree bytes;
 * it does not accept unsigned catalogs or change the publisher's archived data. */
export class Federation {
  onChange?: (reason: string, immediate?: boolean) => void;
  private peers: Peer[] = [];
  private community: CommunityRelayConfig = { enabled: false, relays: [] };
  private communityEntries = new Map<string, CommunityEntry>();
  private freeDiskBytes?: number;
  private acquisitions!: Acquisitions;
  private entries = new Map<string, Entry>();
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
          enabled: saved?.enabled === true,
          relays: Array.isArray(saved?.relays)
            ? saved.relays
                .filter((r): r is string => typeof r === "string")
                .slice(0, 4)
            : [],
        };
      } catch {
        f.community = { enabled: false, relays: [] };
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
    return data as { pubkey: string; publications: unknown[] };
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
          for (const { offer } of offers.values()) {
            if (this.closing) {
              disposeStaged();
              return;
            }
            const id = `${peer.pubkey}:${offer.id}`;
            if (nextEntries.has(id)) continue;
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
      });
    this.download = { id: m.id, abort, done };
  }
  async handle(request: Request, peer?: string) {
    if (!this.access(request, peer))
      return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
    if (request.method !== "GET" && !isSameOriginMutation(this.access, request))
      return json({ error: ADMIN_DENIED }, 403);
    try {
      const action = new URL(request.url).pathname.slice(
        "/admin/federation".length,
      );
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
