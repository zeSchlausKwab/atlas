import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { relayUrl } from "../../packages/hashtree/src/discovery";
import {
  parseBlossomUrls,
  type FipsProvider,
} from "../../packages/hashtree/src/offer";
import { startFipsServer } from "../../packages/fips/src/server";
import type {
  FipsRpcRequest,
  FipsRpcResponse,
} from "../../packages/fips/src/rpc";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import type {
  MapDiscovery,
  MerkleDeltaSyncPlanRequest,
  PublishRootManifestOptions,
} from "./discovery";
import type { MapAccessStore } from "./map-access";
import type { NativeFipsManager, NativeFipsView } from "./native-fips";

export interface FipsHostingSettings {
  enabled: boolean;
  httpEnabled: boolean;
  seedUrls: string[];
  relayUrls: string[];
  blossomUrls?: string[];
}
export function parseHostingSettings(value: unknown): FipsHostingSettings {
  const v = value as FipsHostingSettings;
  if (
    !v ||
    typeof v.enabled !== "boolean" ||
    typeof v.httpEnabled !== "boolean"
  )
    throw new Error("Choose whether FIPS and HTTP delivery are enabled");
  const urls = (values: unknown, label: string) => {
    if (
      !Array.isArray(values) ||
      values.length > 8 ||
      values.some((u) => typeof u !== "string")
    )
      throw new Error(`Choose at most eight ${label}`);
    return [...new Set(values.map((u) => relayUrl(u)))];
  };
  const seedUrls = urls(v.seedUrls, "FIPS seeds"),
    relayUrls = urls(v.relayUrls, "discovery relays");
  const blossomUrls =
    v.blossomUrls === undefined ? [] : parseBlossomUrls(v.blossomUrls);
  if (v.enabled && !seedUrls.length)
    throw new Error("FIPS needs at least one bootstrap seed");
  return {
    enabled: v.enabled,
    httpEnabled: v.httpEnabled,
    seedUrls,
    relayUrls,
    blossomUrls,
  };
}

export interface RuntimeStatus {
  peerId: string;
  connectedPeers: string[];
  requests: number;
  bytesServed: number;
  rpcRequests?: number;
  websocket?: object;
}
interface Runtime {
  peerId: string;
  status(): RuntimeStatus;
  stop(): Promise<void>;
}
type StartRuntime = (options: {
  keyPath: string;
  seedUrls: string[];
  getBlob(hash: string, peer?: string): Promise<Uint8Array | null>;
  rpc(
    request: FipsRpcRequest,
    peerId: string,
    signal: AbortSignal,
  ): Promise<FipsRpcResponse>;
}) => Promise<Runtime>;

/** Delivery controls only the public data plane; administration remains local/LAN HTTP. */
export class FipsHosting {
  private runtime?: Runtime;
  private error?: string;
  private startedAt = new Date().toISOString();
  private writes: Promise<unknown> = Promise.resolve();
  private closed = false;
  private constructor(
    readonly directory: string,
    private origin: string,
    private keyPath: string,
    private discovery: MapDiscovery,
    private access: AdminAccess,
    private rpc: (
      request: FipsRpcRequest,
      peerId: string,
      signal: AbortSignal,
    ) => Promise<FipsRpcResponse>,
    private start: StartRuntime | undefined,
    public settings: FipsHostingSettings,
    private readonly mapAccess?: MapAccessStore,
    private readonly native?: NativeFipsManager,
  ) {}
  static async open(options: {
    directory: string;
    origin: string;
    keyPath?: string;
    discovery: MapDiscovery;
    access: AdminAccess;
    mapAccess?: MapAccessStore;
    native?: NativeFipsManager;
    rpc: (
      request: FipsRpcRequest,
      peerId: string,
      signal: AbortSignal,
    ) => Promise<FipsRpcResponse>;
    start?: StartRuntime;
    defaults?: FipsHostingSettings;
  }) {
    await mkdir(options.directory, { recursive: true });
    const fromEnv = (name: string, fallback: string[]) =>
      process.env[name] === undefined
        ? fallback
        : process.env[name]!.split(",")
            .map((s) => s.trim())
            .filter(Boolean);
    let settings = options.defaults
      ? {
          ...options.defaults,
          blossomUrls:
            options.defaults.blossomUrls === undefined
              ? []
              : parseBlossomUrls(options.defaults.blossomUrls),
        }
      : parseHostingSettings({
          enabled: process.env.ATLAS_FIPS_ENABLED !== "0",
          httpEnabled: process.env.ATLAS_HTTP_DELIVERY === "1",
          seedUrls: fromEnv("ATLAS_FIPS_SEEDS", [
            "wss://fips1.iris.to/fips",
            "wss://fips2.iris.to/fips",
          ]),
          relayUrls: fromEnv("ATLAS_DISCOVERY_RELAYS", [
            "wss://relay.damus.io",
            "wss://nos.lol",
          ]),
          blossomUrls: fromEnv("ATLAS_BLOSSOM_URLS", []),
        });
    try {
      settings = parseHostingSettings(
        JSON.parse(
          await readFile(join(options.directory, "settings.json"), "utf8"),
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Promote native Rust atlas-peer as sole FIPS engine unless a legacy JS start runtime is explicitly provided.
    const startRuntime =
      options.start ??
      (options.native && process.env.ATLAS_LEGACY_JS_FIPS !== "1"
        ? undefined
        : startFipsServer);
    const hosting = new FipsHosting(
      options.directory,
      options.origin,
      options.keyPath ?? join(options.directory, "provider.key"),
      options.discovery,
      options.access,
      options.rpc,
      startRuntime,
      settings,
      options.mapAccess,
      options.native,
    );
    await hosting.apply(settings);
    return hosting;
  }
  async updateOrigin(origin: string) {
    if (origin === this.origin) return;
    this.origin = origin;
    await this.apply(this.settings);
  }
  async setHttpDelivery(httpEnabled: boolean, origin?: string) {
    const nextOrigin = origin && origin.trim() ? origin.trim() : this.origin;
    const nextSettings: FipsHostingSettings = {
      ...this.settings,
      httpEnabled,
    };
    const change = this.writes.then(async () => {
      this.origin = nextOrigin;
      const path = join(this.directory, "settings.json");
      await writeFile(
        path + ".tmp",
        JSON.stringify(nextSettings, null, 2) + "\n",
        { mode: 0o600 },
      );
      await rename(path + ".tmp", path);
      await this.apply(nextSettings);
    });
    this.writes = change.catch(() => {});
    await change;
  }
  get httpEnabled() {
    return this.settings.httpEnabled;
  }
  private async apply(settings: FipsHostingSettings) {
    if (this.closed) throw new Error("FIPS hosting is closed");
    const restart =
      settings.enabled !== this.settings.enabled ||
      JSON.stringify(settings.seedUrls) !==
        JSON.stringify(this.settings.seedUrls);
    if (this.runtime && restart) {
      await this.runtime.stop();
      this.runtime = undefined;
    }
    this.settings = settings;
    this.error = undefined;
    if (settings.enabled && !this.runtime && this.start) {
      try {
        await mkdir(dirname(this.keyPath), { recursive: true });
        this.runtime = await this.start({
          keyPath: this.keyPath,
          seedUrls: settings.seedUrls,
          getBlob: (hash, peer) => this.discovery.getBlob(hash, peer),
          rpc: this.rpc,
        });
        this.startedAt = new Date().toISOString();
      } catch (error) {
        this.error = String(error);
      }
    }
    const provider: FipsProvider[] = this.runtime
      ? [
          {
            peerId: this.runtime.peerId,
            seedUrls: settings.seedUrls,
            servicePort: 39018,
            rpcPort: 39019,
          },
        ]
      : this.native && settings.enabled
        ? [
            {
              peerId: `02${this.discovery.pubkey}`,
              seedUrls: settings.seedUrls.length
                ? settings.seedUrls
                : ["wss://fips1.iris.to/fips"],
              servicePort: 39018,
              rpcPort: 39019,
            },
          ]
        : [];
    await this.discovery.setDelivery({
      origin: this.origin,
      httpEnabled: settings.httpEnabled,
      fips: provider,
      relays: settings.relayUrls,
      blossomUrls: settings.blossomUrls ?? [],
    });
  }
  /** Persist updated Nostr discovery relays while preserving all other FIPS/HTTP/Blossom settings. */
  async updateRelayUrls(relayUrls: string[]): Promise<FipsHostingSettings> {
    if (this.closed) throw new Error("FIPS hosting is closed");
    const next = parseHostingSettings({
      ...this.settings,
      relayUrls,
    });
    const change = this.writes.then(async () => {
      const filePath = join(this.directory, "settings.json");
      await writeFile(filePath + ".tmp", JSON.stringify(next, null, 2) + "\n", {
        mode: 0o600,
      });
      await rename(filePath + ".tmp", filePath);
      await this.apply(next);
    });
    this.writes = change.catch(() => {});
    await change;
    return this.settings;
  }
  /** Publish a signed `kind:30065` v4 Snapshot Root Manifest for served shards via discovery. */
  async publishRootManifest(options: PublishRootManifestOptions) {
    if (this.closed) throw new Error("FIPS hosting is closed");
    return this.discovery.publishRootManifest(options);
  }
  status() {
    const runtime = this.runtime?.status();
    return {
      version: 2,
      state: this.error
        ? "failed"
        : !this.runtime
          ? "stopped"
          : runtime?.connectedPeers.length
            ? "connected"
            : "connecting",
      updatedAt: new Date().toISOString(),
      startedAt: this.startedAt,
      error: this.error,
      settings: this.settings,
      peerId: runtime?.peerId,
      connectedPeers: runtime?.connectedPeers ?? [],
      counters: {
        blobLookups: runtime?.requests ?? 0,
        blobBytes: runtime?.bytesServed ?? 0,
        rpcRequests: runtime?.rpcRequests ?? 0,
        websocket: runtime?.websocket ?? {},
      },
      discovery: {
        pubkey: this.discovery.pubkey,
        relays: this.settings.relayUrls,
        v4IndexStats: this.discovery.v4BlobIndexStats(),
        rootManifests: this.discovery.publishedRootManifests().map((e) => {
          let shardCount = 0;
          let familyCount = 0;
          let shards: string[] = [];
          let baseWorldRoot: string | undefined;
          try {
            const parsed = JSON.parse(e.content) as {
              baseWorldRoot?: string;
              shards?: Record<string, Record<string, unknown>>;
            };
            shards = Object.keys(parsed.shards ?? {});
            shardCount = shards.length;
            for (const fams of Object.values(parsed.shards ?? {})) {
              familyCount += Object.keys(fams ?? {}).length;
            }
            if (typeof parsed.baseWorldRoot === "string") {
              baseWorldRoot = parsed.baseWorldRoot;
            }
          } catch {
            // Keep metadata optional if content parsing fails.
          }
          return {
            id: e.id,
            d: e.tags.find((t) => t[0] === "d")?.[1],
            collection: e.tags.find((t) => t[0] === "collection")?.[1],
            revision: e.tags.find((t) => t[0] === "revision")?.[1],
            createdAt: e.created_at,
            shardCount,
            familyCount,
            shards,
            ...(baseWorldRoot ? { baseWorldRoot } : {}),
          };
        }),
      },
      maps: this.discovery.publishedOffers().map((m) => {
        const job = this.discovery.jobs.get(m.id);
        const transitFeeds = Array.isArray(
          (m.manifest.transit as { feeds?: unknown[] } | undefined)?.feeds,
        )
          ? ((m.manifest.transit as { feeds: Array<{ validFrom?: string; validUntil?: string }> }).feeds)
          : [];
        return {
          id: m.id,
          name: m.manifest.name,
          root: m.hashtree!.root,
          bytes: m.bytes,
          fips: m.hashtree!.fips,
          formatVersion: job?.families?.length ? 4 : 3,
          directNativeFips: this.discovery.hasV4Index(m.id),
          ...(m.manifest.shard ? { shard: m.manifest.shard } : {}),
          ...(job?.families?.length
            ? {
                families: job.families.map((f) => {
                  const prov = f.provenance as
                    | { validFrom?: string; validUntil?: string }
                    | undefined;
                  const validFrom =
                    prov?.validFrom ??
                    (f.id.startsWith("transit:")
                      ? transitFeeds[0]?.validFrom
                      : undefined);
                  const validUntil =
                    prov?.validUntil ??
                    (f.id.startsWith("transit:")
                      ? transitFeeds[0]?.validUntil
                      : undefined);
                  return {
                    id: f.id,
                    merkleRoot: f.merkleRoot,
                    directoryRootHash: f.directoryRootHash,
                    bytes: f.bytes,
                    blockCount: f.blockCount,
                    ...(f.tilePack ? { tilePack: f.tilePack } : {}),
                    ...(validFrom ? { validFrom } : {}),
                    ...(validUntil ? { validUntil } : {}),
                  };
                }),
              }
            : {}),
          publication: job?.message,
          relayPending: job?.relayPending ?? false,
          relayErrors: job?.relayErrors ?? [],
        };
      }),
    };
  }
  async statusAsync(nativeView?: NativeFipsView) {
    const base = this.status();
    if (!this.native) {
      return {
        engine: "native" as const,
        ...base,
      };
    }
    const native = nativeView ?? (await this.native.view());
    const mappedState =
      native.health.status === "online"
        ? "connected"
        : native.health.status === "starting"
          ? "connecting"
          : native.health.status === "degraded"
            ? "degraded"
            : "stopped";
    return {
      ...base,
      ...native,
      engine: "native" as const,
      state: mappedState,
      peerId: native.identity.fipsNpub ?? native.identity.npub,
      connectedPeers: (native.telemetry?.uplinks ?? [])
        .filter((u) => u.connected)
        .map((u) => u.npub || u.address),
      counters: {
        blobLookups: native.telemetry?.datagram.requests ?? base.counters.blobLookups,
        blobBytes: native.telemetry?.datagram.bytesSent ?? base.counters.blobBytes,
        rpcRequests: native.telemetry?.rpc.requests ?? base.counters.rpcRequests,
        websocket: base.counters.websocket,
      },
    };
  }
  async handle(request: Request, peer?: string): Promise<Response | undefined> {
    const path = new URL(request.url).pathname;
    if (path === "/fips-status.json" && request.method === "GET")
      return Response.json(await this.statusAsync(), {
        headers: { "Cache-Control": "no-store" },
      });
    if (
      path === "/admin/fips/start" ||
      path === "/admin/fips/stop" ||
      path === "/admin/fips/restart" ||
      path === "/admin/fips/config" ||
      path === "/admin/fips/probe"
    ) {
      const json = (body: unknown, status = 200) =>
        Response.json(body, {
          status,
          headers: { "Cache-Control": "no-store" },
        });
      if (!this.access(request, peer))
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
      if (request.method !== "POST")
        return json({ error: "Method not allowed" }, 405);
      if (!isSameOriginMutation(this.access, request))
        return json({ error: "Same-origin request required" }, 403);
      if (!this.native) {
        return json(
          { error: "Native atlas-peer manager is not attached on this instance." },
          501,
        );
      }
      try {
        if (path === "/admin/fips/start") {
          const nativeView = await this.native.start();
          return json(await this.statusAsync(nativeView));
        }
        if (path === "/admin/fips/stop") {
          const nativeView = await this.native.stop();
          return json(await this.statusAsync(nativeView));
        }
        if (path === "/admin/fips/restart") {
          const nativeView = await this.native.restart();
          return json(await this.statusAsync(nativeView));
        }
        if (path === "/admin/fips/probe") {
          return json(await this.native.probe());
        }
        if (
          request.headers
            .get("Content-Type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "application/json"
        ) {
          return json({ error: "Same-origin JSON request required" }, 403);
        }
        const body = (await request.json()) as Record<string, unknown>;
        const nativeView = await this.native.updateConfig(body);
        if (typeof body.enabled === "boolean" && body.enabled !== this.settings.enabled) {
          await this.apply({ ...this.settings, enabled: body.enabled });
        }
        return json(await this.statusAsync(nativeView));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const sidecarErr = message.includes("ATLAS_FIPS_MODE=sidecar");
        return json(
          {
            error: message,
            ...(sidecarErr
              ? {
                  managedExternally: true,
                  command: "sudo systemctl restart atlas-peer.service",
                }
              : {}),
          },
          sidecarErr ? 409 : 400,
        );
      }
    }
    if (path === "/admin/fips/root-manifest") {
      if (!this.access(request, peer))
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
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
    if (path === "/admin/fips/merkle-sync-plan") {
      if (!this.access(request, peer))
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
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
          throw new Error("Merkle sync plan request is too large");
        const body = JSON.parse(raw) as MerkleDeltaSyncPlanRequest;
        const plan = await this.discovery.planMerkleDeltaSync(body);
        return Response.json(plan, {
          headers: { "Cache-Control": "no-store" },
        });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 400 });
      }
    }
    if (path === "/admin/announcements/relays") {
      const json = (body: unknown, status = 200) =>
        Response.json(body, {
          status,
          headers: { "Cache-Control": "no-store" },
        });
      if (!this.access(request, peer))
        return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
      if (request.method !== "POST")
        return json({ error: "Method not allowed" }, 405);
      if (
        !isSameOriginMutation(this.access, request) ||
        request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return json({ error: "Same-origin JSON request required" }, 403);
      try {
        const body = (await request.json()) as {
          relays?: unknown;
          republish?: unknown;
        };
        if (!Array.isArray(body?.relays)) {
          throw new Error("Provide a relays array of wss:// or ws:// URLs");
        }
        const updated = await this.updateRelayUrls(body.relays as string[]);
        const shouldRepublish = body.republish !== false;
        const announcements = shouldRepublish
          ? await this.discovery.republishAll()
          : this.discovery.announcementsView();
        return json({
          relays: updated.relayUrls,
          republished: shouldRepublish,
          announcements,
        });
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }
    if (path !== "/admin/fips") return;
    if (!this.access(request, peer))
      return unauthorizedResponse(this.access, request, peer, ADMIN_DENIED, true);
    if (request.method === "GET")
      return Response.json(await this.statusAsync(), {
        headers: { "Cache-Control": "no-store" },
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
      const settings = parseHostingSettings(await request.json());
      const change = this.writes.then(async () => {
        const path = join(this.directory, "settings.json");
        await writeFile(
          path + ".tmp",
          JSON.stringify(settings, null, 2) + "\n",
          { mode: 0o600 },
        );
        await rename(path + ".tmp", path);
        await this.apply(settings);
      });
      this.writes = change.catch(() => {});
      await change;
      return Response.json(this.status());
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 400 });
    }
  }
  async close() {
    this.closed = true;
    await this.writes;
    await this.runtime?.stop();
    await this.native?.close();
  }
}

/** The RPC service never proxies arbitrary URLs or exposes admin/file endpoints. */
export function mapRpcHandler(
  discovery: MapDiscovery,
  route: (request: Request, remoteAddress?: string) => Promise<Response | undefined>,
  mapAccess?: MapAccessStore,
) {
  return async (
    rpc: FipsRpcRequest,
    peer: string,
    signal: AbortSignal,
  ): Promise<FipsRpcResponse> => {
    signal.throwIfAborted();
    const candidates =
      typeof discovery.liveMapsByRoot === "function"
        ? discovery.liveMapsByRoot(rpc.root)
        : (() => {
            const published = discovery.publishedMap?.(rpc.root);
            return published ? [published] : [];
          })();
    if (!candidates.length)
      return { status: 404, body: { error: "Map is not published" } };
    const effectiveAccess = mapAccess ?? discovery.accessStore;
    const map = effectiveAccess
      ? candidates.find((candidate) =>
          effectiveAccess.canAccess(candidate.id, { fipsPeerId: peer }),
        )
      : candidates[0];
    if (!map) return { status: 404, body: { error: "Map is not published" } };
    const path = rpc.path.replace(/^\//, "");
    if (
      !/^(?:members\/m[0-9]{1,3}\/)?[a-z][a-z0-9_.-]{0,100}$/.test(path) ||
      !["GET", "POST"].includes(rpc.method)
    )
      return { status: 400, body: { error: "Invalid map operation" } };
    const request = new Request(
      `http://atlas.internal/maps/${map.id}/api/${path}`,
      {
        method: rpc.method,
        signal,
        ...(rpc.method === "POST"
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(rpc.body),
            }
          : {}),
      },
    );
    const response = await route(request, `fips:${peer}`);
    if (!response)
      return { status: 404, body: { error: "Unknown map operation" } };
    const headers = Object.fromEntries(response.headers);
    if (response.headers.get("content-type")?.includes("application/json"))
      return { status: response.status, body: await response.json(), headers };
    return {
      status: response.status,
      bytes: new Uint8Array(await response.arrayBuffer()),
      headers,
    };
  };
}
