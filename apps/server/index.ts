import { FipsHosting, mapRpcHandler } from "./fips-hosting";
import { NativeFipsManager } from "./native-fips";
import { ServerIdentity } from "./identity";
import { HttpsDeliveryManager } from "./https-test";
import { Federation, templateForCoverageFamily } from "./federation";
import { ArchiveUploads } from "./archive-uploads";
import { IMAGE_MAX_BYTES } from "../../packages/raster/src/image-plan";
import { limitedBody } from "./request-body";
import { MapDiscovery, type DiscoveryPeerData } from "./discovery";
import { CanonicalSnapshotManager } from "./canonical-snapshot";
import type { MapOffer } from "../../packages/format/src/catalog";
import { SourceCache } from "./source-cache";
import { verifiedSources } from "./verified-sources";
import { cachedSourceDate } from "../../packages/provisioning/src/cached-build";
import { sourceBoundsForKind } from "../../packages/provisioning/src/source-cache";
import {
  MapAccessStore,
  type MapExposure,
  type SanitizedMapAccessPolicy,
} from "./map-access";
import {
  adminAccess,
  ADMIN_DENIED,
  ADMIN_AUTH_REQUIRED,
  unauthorizedResponse,
} from "./admin-access";
import { AdminEventBus } from "./admin-events";
import { Preparations } from "./preparations";
import { HostedLibrary } from "./library";
import { resolvePlugins, loadPlugins } from "../../scripts/plugins";
import { OperationHost } from "../../packages/operations/src/host";
import { hostPolicy } from "./policy";
import { startContextVM } from "./contextvm";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import init from "../../packages/routing/pkg/atlas_routing_wasm";
import { AtlasReader } from "../../packages/format/src/reader";
import { AtlasEngine } from "../../packages/operations/src/index";
import { createApiHandler, installChatSessionPool } from "./api";
import { servePackage } from "./ranges";
import { PackageSource } from "./package-source";
import { staticFiles } from "../shared/static";
import { chatProxy } from "../shared/chat-proxy";
import { serverAddress } from "../shared/urls";
import { corsPolicy, publicCors } from "./cors";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dataDir = resolve(root, process.env.ATLAS_DATA_DIR ?? "data");
const bindHost =
  process.env.ATLAS_BIND?.trim() || process.env.HOST?.trim() || "127.0.0.1";
const bindPort = Number(process.env.ATLAS_PORT ?? process.env.PORT ?? 3100);

async function resolveInitialMapPath(): Promise<string | undefined> {
  if (process.env.ATLAS_FILE && process.env.ATLAS_FILE.trim()) {
    const explicit = resolve(root, process.env.ATLAS_FILE.trim());
    if (await Bun.file(explicit).exists()) return explicit;
    if (process.env.ATLAS_REQUIRE_BASE_MAP === "1")
      throw new Error(
        `Missing map: ${explicit}. Run bun run setup, or unset ATLAS_FILE to start with an empty library.`,
      );
    console.warn(
      `Configured ATLAS_FILE not found (${explicit}); starting in cold-start empty library mode.`,
    );
    return undefined;
  }
  for (const candidate of [
    "vienna-plus.atlas",
    "liechtenstein.atlas",
    "local-demo.atlas",
  ]) {
    const p = resolve(dataDir, candidate);
    if (await Bun.file(p).exists()) return p;
  }
  return undefined;
}

const mapPath = await resolveInitialMapPath();
const snapshot = mapPath ? await PackageSource.open(mapPath) : undefined;
const etag = snapshot?.etag ?? null;

// Load verified pre-built local plugins instead of running Bun.build on boot;
// only rebuild when explicitly requested in dev (ATLAS_REBUILD_PLUGINS=1).
const pluginAssets = await resolvePlugins(root, {
  rebuild: process.env.ATLAS_REBUILD_PLUGINS === "1",
  allowBuildIfMissing: process.env.ATLAS_ALLOW_PLUGIN_BUILD !== "0",
});
const plugins = await loadPlugins(root, pluginAssets);

const routingWasmLoader = async () =>
  init({
    module_or_path: await Bun.file(
      resolve(root, "packages/routing/pkg/atlas_routing_wasm_bg.wasm"),
    ).arrayBuffer(),
  });

const engine = snapshot
  ? new AtlasEngine(await new AtlasReader(snapshot).open(), routingWasmLoader)
  : undefined;
if (engine) {
  for (const p of plugins) engine.registry.register(p.plugin, p.implementation);
  installChatSessionPool(engine);
}
const host = engine ? new OperationHost(engine) : undefined;
let cvm: Awaited<ReturnType<typeof startContextVM>> | undefined;

const access = adminAccess(
  process.env.ATLAS_ADMIN_ORIGINS,
  process.env.ATLAS_ADMIN_SUBNETS,
  {
    token: process.env.ATLAS_ADMIN_TOKEN,
    sessionSecret: process.env.ATLAS_ADMIN_SESSION_SECRET,
  },
);
const eventBus = new AdminEventBus(access);

let onPolicyChange: (() => void) | undefined;
const policy = await hostPolicy(
  host,
  process.env.ATLAS_HOST_POLICY
    ? resolve(root, process.env.ATLAS_HOST_POLICY)
    : resolve(dataDir, "host-policy.json"),
  () => {
    onPolicyChange?.();
    eventBus.emit("policy", { reason: "updated", immediate: true });
    void cvm?.sendToolListChanged().catch(console.error);
  },
  access,
);
cvm = host ? await startContextVM(host) : undefined;
const api = engine && host ? createApiHandler(engine, host) : undefined;

const preparations = await Preparations.open(
  resolve(dataDir, "hosted"),
  mapPath,
  engine?.reader.index.manifest,
  access,
);
preparations.onChange = (reason, immediate, id) => {
  eventBus.emit("preparations", { reason, immediate, id });
};

const archiveUploads = await ArchiveUploads.open(
  resolve(dataDir, "imports"),
  preparations,
  access,
);
archiveUploads.onChange = (reason, immediate) => {
  eventBus.emit("uploads", { reason, immediate });
};

const sourceCache = new SourceCache(
  resolve(dataDir, "sources"),
  access,
  process.env.ATLAS_SOURCE_SYSTEMD === "1",
);
sourceCache.onChange = (reason, immediate) => {
  eventBus.emit("sources", { reason, immediate });
};
sourceCache.beforeDelete = (id) => preparations.assertSourceUnused(id);
sourceCache.startQueue();

const mapAccess = await MapAccessStore.open(
  resolve(dataDir, "map-access.json"),
  resolve(dataDir, "map-access.secret"),
  {
    onChange: (mapId) => {
      eventBus.emit("discovery", {
        reason: "access",
        id: mapId,
        immediate: true,
      });
    },
  },
);

const library = new HostedLibrary(
  preparations,
  (reader) => {
    const child = new AtlasEngine(reader, routingWasmLoader);
    for (const p of plugins) child.registry.register(p.plugin, p.implementation);
    for (const id of policy.disabledIds())
      if (child.registry.describe(id)) child.registry.setEnabled(id, false);
    return child;
  },
  undefined,
  mapAccess,
  access,
);
onPolicyChange = () => {
  void library.applyPolicy(policy.disabledIds()).catch(console.error);
};

const allServedMaps = (): Array<{
  id: string;
  path: string;
  offer: MapOffer;
}> => [
  ...(snapshot && engine && mapPath
    ? [
        {
          id: "demo",
          path: mapPath,
          offer: {
            id: "demo",
            url: "/maps/demo.atlas",
            api: "/api",
            bytes: snapshot.size,
            manifest: engine.reader.index.manifest,
          },
        },
      ]
    : []),
  ...preparations.catalog().map((m) => ({
    id: m.id,
    path: preparations.path(m.id),
    offer: m as MapOffer,
  })),
];

const identity = await ServerIdentity.open(dataDir);

const discovery = await MapDiscovery.open(
  resolve(dataDir, "hashtree"),
  access,
  allServedMaps,
  { mapAccess, identity },
);
identity.setRelaysProvider(() => discovery.relayUrls);
discovery.onChange = (reason, immediate) => {
  eventBus.emit("discovery", { reason, immediate });
};

const canonicalSnapshot = await CanonicalSnapshotManager.open({
  dataDir,
  access,
  identity,
  discovery,
  sourceDirectory: sourceCache.directory,
  maps: allServedMaps,
  onChange: (reason, immediate) => {
    eventBus.emit("discovery", {
      reason: `canonical-snapshot:${reason}`,
      immediate,
    });
  },
});
discovery.getActiveCanonicalSnapshot = () => canonicalSnapshot.getActive();
preparations.getActiveCanonicalPin = () => canonicalSnapshot.getActive();

const federation = await Federation.open(
  resolve(dataDir, "federation"),
  access,
  allServedMaps,
  archiveUploads,
  {
    localPbfs: async () =>
      (await verifiedSources(sourceCache.directory)).map((s) => {
        const bounds = sourceBoundsForKind(s.kind);
        return {
          id: s.id,
          kind: s.kind,
          name: s.name,
          sha256: s.sha256,
          bytes: s.bytes,
          ...(bounds ? { bounds } : {}),
          sourceDate: cachedSourceDate(s),
        };
      }),
    storageDir: dataDir,
    defaultRelays: () => discovery.relayUrls,
    localIdentity: () => ({
      npub: identity.npub,
      pubkeyHex: identity.pubkeyHex,
      name: identity.profile.name,
      ...(identity.profile.image ? { image: identity.profile.image } : {}),
    }),
    localV4Publications: () => discovery.v4ShardPublications(),
    localRootManifests: () => discovery.publishedRootManifests(),
    queueShardBuilds: async (req) => {
      const template = templateForCoverageFamily(req.family);
      const batch = await preparations.createBatch({
        template,
        shards: req.shards,
        cachedSourceId: req.cachedSourceId,
        autoPruneScratch: req.autoPruneScratch,
        autoUpdateManifest: req.autoUpdateManifest,
        allowStorageRisk: req.allowStorageRisk,
      });
      return {
        queuedIds: batch.jobs.map((j) => j.id),
        skipped: batch.skippedShards,
      };
    },
  },
);
federation.onChange = (reason, immediate) => {
  eventBus.emit("federation", { reason, immediate });
};

const releaseLibrary = preparations.beforeDelete;
preparations.beforeDelete = async (id) => {
  await discovery.remove(id);
  await mapAccess.removeMap(id);
  await releaseLibrary?.(id);
};

const publicOrigin =
  process.env.ATLAS_PUBLIC_URL?.trim() ||
  `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${bindPort}`;

const nativeFips = await NativeFipsManager.open({
  dataDir,
  identity,
  rpcUpstream: `http://127.0.0.1:${bindPort}`,
  maps: allServedMaps,
  onChange: (reason) => {
    eventBus.emit("fips", { reason, immediate: true });
  },
});
identity.getFipsNpub = () => nativeFips.observedFipsNpub;

const fips = await FipsHosting.open({
  directory: resolve(dataDir, "fips"),
  origin: publicOrigin,
  discovery,
  access,
  mapAccess,
  native: nativeFips,
  keyPath: process.env.ATLAS_FIPS_KEY_PATH ?? identity.keyPath,
  rpc: mapRpcHandler(
    discovery,
    async (request, remoteAddress) =>
      new URL(request.url).pathname.startsWith("/maps/demo/api/")
        ? (api?.(request, remoteAddress) ??
          Response.json({ error: "No base map loaded" }, { status: 404 }))
        : library.handle(request, { remoteAddress }),
    mapAccess,
  ),
});

const httpsDelivery = await HttpsDeliveryManager.open({
  dataDir,
  port: bindPort,
  fallbackOrigin: publicOrigin,
  mapAccess,
  maps: allServedMaps,
  expectedNpub: () => identity.npub,
  onConfigChange: async (cfg) => {
    await fips.setHttpDelivery(
      cfg.enabled,
      cfg.publicUrl || publicOrigin,
    );
    eventBus.emit("https", { reason: "config", immediate: true });
  },
});
if (httpsDelivery.config.enabled !== fips.httpEnabled) {
  await fips.setHttpDelivery(
    httpsDelivery.config.enabled,
    httpsDelivery.effectivePublicUrl,
  );
}
discovery.getPublicBaseUrl = () => httpsDelivery.effectivePublicUrl;
discovery.getNativePeerInfo = () => nativeFips.advertisedNativePeer;

identity.onProfileChange = async () => {
  await discovery.refreshAnnouncements(true);
  nativeFips.reload();
  eventBus.emit("identity", { reason: "profile", immediate: true });
};
identity.onKeyChange = async (newSecret) => {
  await discovery.rotateIdentityKey(newSecret);
  if (nativeFips.mode === "supervised" && nativeFips.isRunning) {
    await nativeFips.restart().catch(console.error);
  }
  eventBus.emit("identity", { reason: "key-rotated", immediate: true });
};

preparations.onShardReady = async (job) => {
  if (!job.batchMeta?.autoUpdateManifest) return;
  try {
    if (
      !discovery.jobs.has(job.id) ||
      discovery.jobs.get(job.id)?.state !== "ready"
    ) {
      await discovery.publish(job.id, httpsDelivery.effectivePublicUrl);
      await discovery.settled();
    }
    await discovery.publishRootManifest({
      collection: job.batchMeta.manifestCollection,
      revision: job.batchMeta.manifestRevision,
    });
  } catch (error) {
    console.error("Automatic kind:30065 root manifest update failed:", error);
  }
};

const hostAssets = staticFiles(resolve(root, "dist/host"));
if (!(await Bun.file(resolve(root, "dist/host/index.html")).exists()))
  throw new Error("Build the host console first: bun run build:host");
const clientDir = resolve(root, process.env.ATLAS_CLIENT_DIR ?? "dist/client");
const embedClient =
  process.env.ATLAS_EMBED_CLIENT === "1" &&
  (await Bun.file(resolve(clientDir, "index.html")).exists());
const clientAssets = embedClient ? staticFiles(clientDir) : undefined;
const clientChat = embedClient
  ? chatProxy({
      key:
        process.env.ATLAS_CHAT_API_KEY?.trim() ||
        process.env.DS_API_KEY?.trim() ||
        undefined,
    })
  : undefined;
const clientUrl = serverAddress(
  process.env.ATLAS_CLIENT_URL?.trim() ||
    (embedClient
      ? (httpsDelivery.config.publicUrl ||
        process.env.ATLAS_PUBLIC_URL?.trim() ||
        `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${bindPort}/`)
      : "http://127.0.0.1:5173/"),
);
const origins = corsPolicy(process.env.ATLAS_CORS_ORIGINS ?? "*");
const nostrOrigins = corsPolicy(
  process.env.ATLAS_NOSTR_ORIGINS ?? process.env.ATLAS_CORS_ORIGINS ?? "*",
);

const server = Bun.serve<DiscoveryPeerData>({
  hostname: bindHost,
  port: bindPort,
  maxRequestBodySize: IMAGE_MAX_BYTES + 16384,
  idleTimeout: 120,
  websocket: discovery.websocket,
  async fetch(request, bunServer) {
    const remoteAddress = bunServer.requestIP(request)?.address;
    // The upload route authenticates before consuming its larger body. Other routes retain the old bound.
    const pathname = new URL(request.url).pathname;
    if (
      request.body &&
      pathname !== "/admin/preparations/image" &&
      !pathname.startsWith("/admin/imports") &&
      !(embedClient && (pathname === "/api/chat" || pathname.startsWith("/api/chat/")))
    ) {
      const limit =
        pathname === "/admin/fips/root-manifest" ||
        pathname === "/admin/root-manifests" ||
        pathname === "/admin/fips/merkle-sync-plan"
          ? 512 * 1024
          : pathname === "/admin/preparations/batch"
            ? 256 * 1024
            : pathname === "/admin/views" ||
                pathname === "/admin/network/contribute"
              ? 160 * 1024
              : /^\/admin\/maps\/[^/]+\/(?:access|exposure)(?:\/|$)/.test(
                    pathname,
                  ) ||
                  pathname.startsWith("/admin/fips/") ||
                  pathname.startsWith("/admin/network/") ||
                  pathname.startsWith("/admin/identity/") ||
                  pathname.startsWith("/admin/https/") ||
                  pathname.startsWith("/admin/canonical-snapshot")
                ? 64 * 1024
                : /(?:^|\/)api\/(?:members\/m[0-9]{1,3}\/)?chat_tools$/.test(
                      pathname,
                    )
                  ? 2 * 1024 * 1024
                  : 16384;
      try {
        request = new Request(request, {
          body: await limitedBody(request, limit),
        });
      } catch {
        return Response.json({ error: "Request too large" }, { status: 413 });
      }
    }
    if (pathname === "/nostr") {
      const rejected = discovery.validateUpgrade(
        request,
        remoteAddress,
        nostrOrigins,
      );
      if (rejected) return rejected;
      if (
        bunServer.upgrade(request, {
          data: { subscriptions: new Map(), remoteAddress },
        })
      )
        return;
      return new Response("Nostr WebSocket endpoint", { status: 426 });
    }
    return publicCors(
      request,
      origins,
      async () => {
      const path = new URL(request.url).pathname;
      const authResponse = await access.handleAuth(request, remoteAddress);
      if (authResponse) return authResponse;
      if (path === "/admin/events")
        return eventBus.handle(request, remoteAddress);
      if (
        path.startsWith("/admin/") &&
        request.method !== "GET" &&
        (await Bun.file(resolve(dataDir, "deploy-maintenance")).exists())
      )
        return Response.json(
          { error: "Deployment in progress. Try again shortly." },
          {
            status: 503,
            headers: { "Retry-After": "5", "Cache-Control": "no-store" },
          },
        );
      const identityResponse = await identity.handle(
        request,
        remoteAddress,
        access,
      );
      if (identityResponse) return identityResponse;
      const httpsResponse = await httpsDelivery.handle(
        request,
        remoteAddress,
        access,
      );
      if (httpsResponse) return httpsResponse;
      const fipsResponse = await fips.handle(request, remoteAddress);
      if (fipsResponse) return fipsResponse;
      const discovered = await discovery.handle(request, remoteAddress);
      if (discovered) return discovered;
      const canonicalSnapshotResponse = await canonicalSnapshot.handle(
        request,
        remoteAddress,
      );
      if (canonicalSnapshotResponse) return canonicalSnapshotResponse;
      if (
        path.startsWith("/admin/federation") ||
        path.startsWith("/admin/network")
      )
        return federation.handle(request, remoteAddress);
      if (path.startsWith("/admin/imports"))
        return archiveUploads.handle(request, remoteAddress);
      if (path.startsWith("/admin/sources"))
        return sourceCache.handle(request, remoteAddress);
      if (
        path.startsWith("/admin/preparations") ||
        path.startsWith("/admin/storage/")
      )
        return preparations.handle(request, remoteAddress);
      if (path === "/admin/maps/access" && request.method === "GET") {
        if (!access(request, remoteAddress))
          return unauthorizedResponse(
            access,
            request,
            remoteAddress,
            ADMIN_DENIED,
            true,
          );
        const policies: Record<string, SanitizedMapAccessPolicy> = {};
        const exposures: Record<string, MapExposure> = {};
        for (const m of allServedMaps()) {
          exposures[m.id] = mapAccess.getExposure(m.id);
          policies[m.id] = mapAccess.getSanitizedPolicy(m.id);
        }
        return Response.json(
          { policies, exposures },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const mapAccessResponse = await mapAccess.handleAdmin(
        request,
        remoteAddress,
        access,
        (id) =>
          discovery.offerForAdmin(id) ??
          allServedMaps().find((m) => m.id === id)?.offer,
      );
      if (mapAccessResponse) return mapAccessResponse;
      if (clientChat && (path === "/api/chat" || path.startsWith("/api/chat/"))) {
        const chatResponse = await clientChat(request, bunServer);
        if (chatResponse) return chatResponse;
      }
      if (
        embedClient &&
        path === "/client-config.json" &&
        ["GET", "HEAD"].includes(request.method)
      ) {
        const cfg = {
          serverUrl: serverAddress(
            httpsDelivery.config.publicUrl ||
              process.env.ATLAS_PUBLIC_URL?.trim() ||
              new URL(request.url).origin,
          ),
          transport:
            process.env.ATLAS_CLIENT_TRANSPORT === "fips" ||
            process.env.ATLAS_CLIENT_TRANSPORT === "http"
              ? process.env.ATLAS_CLIENT_TRANSPORT
              : fips.httpEnabled
                ? "http"
                : "fips",
        };
        return new Response(
          request.method === "HEAD" ? null : JSON.stringify(cfg),
          {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          },
        );
      }
      if (path === "/catalog" && request.method === "GET") {
        const catalog = discovery.authorizedOffers(request, remoteAddress);
        return Response.json(
          {
            maps: catalog.maps,
            serverProfile: identity.publicProfile(),
            publicBaseUrl: httpsDelivery.effectivePublicUrl,
          },
          { headers: catalog.headers },
        );
      }
      if (
        !fips.httpEnabled &&
        (/^\/maps\/[^/]+\.atlas$/.test(path) ||
          path.startsWith("/api/") ||
          /^\/maps\/[^/]+\/api\//.test(path))
      )
        return Response.json(
          {
            error:
              "HTTP map delivery is disabled. Use the advertised FIPS providers.",
          },
          { status: 403 },
        );
      const withPrivateHeaders = (response: Response): Response => {
        const existing: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          existing[key] = value;
        });
        const merged = mapAccess.privateHeaders(existing);
        const headers = new Headers();
        for (const [k, v] of Object.entries(merged)) headers.set(k, v);
        const nullBody = response.status === 204 || response.status === 304;
        return new Response(nullBody ? null : response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      };
      const localMap = path.match(
        /^\/admin\/maps\/(demo|[a-f0-9-]{36})(\.atlas|\/api\/capabilities)$/,
      );
      if (localMap && ["GET", "HEAD", "OPTIONS"].includes(request.method)) {
        if (!access(request, remoteAddress))
          return unauthorizedResponse(
            access,
            request,
            remoteAddress,
            ADMIN_DENIED,
            true,
          );
        const internal = new URL(request.url);
        internal.pathname = path.replace("/admin/maps/", "/maps/");
        const localRequest = new Request(internal, request);
        if (localMap[1] === "demo") {
          if (!snapshot || !etag || !api)
            return Response.json(
              { error: "No base map loaded" },
              { status: 404, headers: { "Cache-Control": "no-store" } },
            );
          const demoRes =
            localMap[2] === ".atlas"
              ? servePackage(localRequest, snapshot, etag, { cors: false })
              : await api(localRequest, remoteAddress);
          return mapAccess.isPrivate("demo")
            ? withPrivateHeaders(demoRes)
            : demoRes;
        }
        return (
          (await library.handle(localRequest, {
            cors: false,
            remoteAddress,
            internalAdmin: true,
          })) ?? new Response("Map not found", { status: 404 })
        );
      }
      const hosted = await library.handle(request, { remoteAddress });
      if (hosted) return hosted;
      if (path === "/admin/operations") return policy(request, remoteAddress);
      const gateDemoPrivate = async (
        serve: () => Promise<Response> | Response,
      ): Promise<Response> => {
        if (!mapAccess.isPrivate("demo") && mapAccess.isFipsOnly("demo")) {
          return Response.json(
            {
              error:
                "This map is configured for FIPS-only delivery. Use FIPS or change map exposure to FIPS + HTTPS.",
            },
            { status: 403, headers: { "Cache-Control": "no-store" } },
          );
        }
        if (!mapAccess.isPrivate("demo")) return serve();
        const explicitAdmin = access.authRequired ? access : undefined;
        const check = mapAccess.canAccessRequest(
          "demo",
          request,
          remoteAddress,
          explicitAdmin,
        );
        if (!check.allowed) {
          const hasAuth = Boolean(request.headers.get("Authorization")?.trim());
          if (!hasAuth) {
            return Response.json(
              { error: "Authentication required for private map" },
              {
                status: 401,
                headers: mapAccess.privateHeaders({
                  "WWW-Authenticate": "Bearer, Nostr",
                }),
              },
            );
          }
          return Response.json(
            { error: "Access denied for private map" },
            { status: 403, headers: mapAccess.privateHeaders() },
          );
        }
        return withPrivateHeaders(await serve());
      };
      if (path.startsWith("/api/") || path.startsWith("/maps/demo/api/")) {
        if (!api)
          return Response.json(
            { error: "No base map loaded" },
            { status: 404, headers: { "Cache-Control": "no-store" } },
          );
        return gateDemoPrivate(() => api(request, remoteAddress));
      }
      if (path === "/maps/demo.atlas") {
        if (!snapshot || !etag)
          return Response.json(
            { error: "No base map loaded" },
            { status: 404, headers: { "Cache-Control": "no-store" } },
          );
        return gateDemoPrivate(async () => {
          try {
            await snapshot.assertUnchanged();
            return servePackage(request, snapshot, etag);
          } catch (error) {
            return new Response(String(error), { status: 503 });
          }
        });
      }
      if (path === "/health")
        return Response.json({
          ok: true,
          service: "atlas-server",
          release: process.env.ATLAS_RELEASE ?? null,
          npub: identity.npub,
          serverName: identity.profile.name,
          baseMap: !!snapshot,
          bytes: snapshot?.size ?? 0,
          etag,
          name: engine?.reader.index.manifest.name ?? null,
          contextvm: !!cvm,
          fips: fips.status().state,
          fipsEngine: "native",
          fipsMode: nativeFips.mode,
          httpDelivery: fips.httpEnabled,
          embeddedClient: embedClient,
        });
      if (path === "/" && request.method === "GET") {
        const accept = request.headers.get("accept") ?? "";
        if (
          clientAssets &&
          (!accept.includes("application/json") || accept.includes("text/html"))
        ) {
          const html = await clientAssets(request, "/index.html");
          if (html) return html;
        }
        return Response.json({
          service: "atlas-server",
          version: 1,
          catalog: "/catalog",
          hostConsole: "/host",
          clientUrl,
          health: "/health",
        });
      }
      if (clientAssets && path === "/compose") {
        const html = await clientAssets(request, "/compose.html");
        if (html) return html;
      }
      if (path === "/host-config.json" && request.method === "GET") {
        const netAllowed = access.networkAllowed(request, remoteAddress);
        const authed = access.isAuthenticated(request);
        const allowed = netAllowed && authed;
        return Response.json(
          {
            clientUrl,
            publicBaseUrl: httpsDelivery.effectivePublicUrl,
            serverProfile: identity.publicProfile(),
            fipsEngine: "native",
            fipsMode: nativeFips.mode,
            discovery: {
              pubkey: discovery.pubkey,
              npub: identity.npub,
              relays: discovery.relayUrls,
            },
            delivery: {
              fips: fips.settings.enabled,
              http: fips.httpEnabled,
              blossom: fips.settings.blossomUrls ?? [],
            },
            administration: {
              allowed,
              networkAllowed: netAllowed,
              authRequired: access.authRequired,
              authenticated: netAllowed && authed,
              message:
                netAllowed && !authed ? ADMIN_AUTH_REQUIRED : ADMIN_DENIED,
              mode: access.authRequired
                ? access.hasLanPolicy
                  ? "Authenticated local & LAN administration"
                  : "Authenticated local administration"
                : process.env.ATLAS_ADMIN_ORIGINS
                  ? "Local and trusted LAN administration"
                  : "Local administration",
            },
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      const hostRes = await hostAssets(
        request,
        path === "/host" ? "/index.html" : path,
      );
      if (hostRes) return hostRes;
      if (clientAssets) {
        const clientRes = await clientAssets(request, path);
        if (clientRes) return clientRes;
      }
      return new Response("Not found", { status: 404 });
      },
      (origin, url) =>
        url.protocol === "http:" &&
        origin === `https://${url.host}` &&
        Boolean(access.isAllowedOrigin?.(origin)) &&
        Boolean(access.networkAllowed?.(request, remoteAddress)),
    );
  },
});

// Resolve ephemeral ports before publishing optional HTTP providers.
const advertisedOrigin =
  httpsDelivery.config.publicUrl ||
  process.env.ATLAS_PUBLIC_URL?.trim() ||
  `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${server.port}`;
httpsDelivery.updateFallbackOrigin(advertisedOrigin);
nativeFips.updateRpcUpstream(`http://127.0.0.1:${server.port}`);
await fips.updateOrigin(advertisedOrigin);
if (process.env.ATLAS_DISCOVERY_AUTO !== "0")
  discovery.startAutomatic(advertisedOrigin);
console.log(
  snapshot && mapPath
    ? `ATLAS server → ${server.url}\nPackage: ${mapPath} (${(snapshot.size / 1024 / 1024).toFixed(2)} MiB)\nServing a pinned file descriptor; restart to load a regenerated package.`
    : `ATLAS server → ${server.url}\nCold-start mode: empty library (no base .atlas loaded). Use /host or /admin/* to prepare or import maps.`,
);

let shutdownPromise: Promise<void> | undefined;
function gracefulShutdown(signal: "SIGINT" | "SIGTERM") {
  if (shutdownPromise) return;
  shutdownPromise = (async () => {
    console.log(`Received ${signal}; shutting down cleanly…`);
    eventBus.close();
    await fips.close();
    await httpsDelivery.close();
    await identity.close();
    await federation.close();
    await canonicalSnapshot.close();
    await discovery.close();
    await mapAccess.close();
    await sourceCache.close();
    await preparations.close();
    await library.close();
    await cvm?.close();
    await server.stop(true);
    engine?.destroy();
    await snapshot?.close();
  })()
    .catch((error) => {
      console.error("Shutdown error:", error);
    })
    .finally(() => {
      process.exit(0);
    });
}

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => gracefulShutdown(signal));
