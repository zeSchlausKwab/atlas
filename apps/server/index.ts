import { FipsHosting, mapRpcHandler } from "./fips-hosting";
import { Federation } from "./federation";
import { ArchiveUploads } from "./archive-uploads";
import { IMAGE_MAX_BYTES } from "../../packages/raster/src/image-plan";
import { limitedBody } from "./request-body";
import { MapDiscovery, type DiscoveryPeerData } from "./discovery";
import type { MapOffer } from "../../packages/format/src/catalog";
import { SourceCache } from "./source-cache";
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

const library = new HostedLibrary(preparations, (reader) => {
  const child = new AtlasEngine(reader, routingWasmLoader);
  for (const p of plugins) child.registry.register(p.plugin, p.implementation);
  for (const id of policy.disabledIds())
    if (child.registry.describe(id)) child.registry.setEnabled(id, false);
  return child;
});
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

const discovery = await MapDiscovery.open(
  resolve(dataDir, "hashtree"),
  access,
  allServedMaps,
);
discovery.onChange = (reason, immediate) => {
  eventBus.emit("discovery", { reason, immediate });
};

const federation = await Federation.open(
  resolve(dataDir, "federation"),
  access,
  allServedMaps,
  archiveUploads,
);
federation.onChange = (reason, immediate) => {
  eventBus.emit("federation", { reason, immediate });
};

const releaseLibrary = preparations.beforeDelete;
preparations.beforeDelete = async (id) => {
  await discovery.remove(id);
  await releaseLibrary?.(id);
};

const publicOrigin =
  process.env.ATLAS_PUBLIC_URL ??
  `http://${process.env.HOST === "0.0.0.0" ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1")}:${process.env.PORT ?? 3100}`;
const fips = await FipsHosting.open({
  directory: resolve(dataDir, "fips"),
  origin: publicOrigin,
  discovery,
  access,
  keyPath: process.env.ATLAS_FIPS_KEY_PATH,
  rpc: mapRpcHandler(discovery, async (request, remoteAddress) =>
    new URL(request.url).pathname.startsWith("/maps/demo/api/")
      ? (api?.(request, remoteAddress) ??
        Response.json({ error: "No base map loaded" }, { status: 404 }))
      : library.handle(request, { remoteAddress }),
  ),
});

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
  process.env.ATLAS_CLIENT_URL ??
    (embedClient
      ? (process.env.ATLAS_PUBLIC_URL ??
        `http://${process.env.HOST === "0.0.0.0" ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1")}:${process.env.PORT ?? 3100}/`)
      : "http://127.0.0.1:5173/"),
);
const origins = corsPolicy(process.env.ATLAS_CORS_ORIGINS ?? "*");
const nostrOrigins = corsPolicy(
  process.env.ATLAS_NOSTR_ORIGINS ?? process.env.ATLAS_CORS_ORIGINS ?? "*",
);

const server = Bun.serve<DiscoveryPeerData>({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3100),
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
        pathname === "/admin/views"
          ? 160 * 1024
          : /(?:^|\/)api\/(?:members\/m[0-9]{1,3}\/)?chat_tools$/.test(pathname)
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
    return publicCors(request, origins, async () => {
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
      const fipsResponse = await fips.handle(request, remoteAddress);
      if (fipsResponse) return fipsResponse;
      const discovered = await discovery.handle(request, remoteAddress);
      if (discovered) return discovered;
      if (path.startsWith("/admin/federation"))
        return federation.handle(request, remoteAddress);
      if (path.startsWith("/admin/imports"))
        return archiveUploads.handle(request, remoteAddress);
      if (path.startsWith("/admin/sources"))
        return sourceCache.handle(request, remoteAddress);
      if (path.startsWith("/admin/preparations"))
        return preparations.handle(request, remoteAddress);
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
            process.env.ATLAS_PUBLIC_URL ?? new URL(request.url).origin,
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
      if (path === "/catalog" && request.method === "GET")
        return Response.json(
          {
            maps: discovery.publishedOffers(),
          },
          {
            headers: {
              "Cache-Control": "no-store",
            },
          },
        );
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
          return localMap[2] === ".atlas"
            ? servePackage(localRequest, snapshot, etag, { cors: false })
            : api(localRequest, remoteAddress);
        }
        return (
          (await library.handle(localRequest, {
            cors: false,
            remoteAddress,
          })) ?? new Response("Map not found", { status: 404 })
        );
      }
      const hosted = await library.handle(request, { remoteAddress });
      if (hosted) return hosted;
      if (path === "/admin/operations") return policy(request, remoteAddress);
      if (path.startsWith("/api/") || path.startsWith("/maps/demo/api/")) {
        if (!api)
          return Response.json(
            { error: "No base map loaded" },
            { status: 404, headers: { "Cache-Control": "no-store" } },
          );
        return api(request, remoteAddress);
      }
      if (path === "/maps/demo.atlas") {
        if (!snapshot || !etag)
          return Response.json(
            { error: "No base map loaded" },
            { status: 404, headers: { "Cache-Control": "no-store" } },
          );
        try {
          await snapshot.assertUnchanged();
          return servePackage(request, snapshot, etag);
        } catch (error) {
          return new Response(String(error), { status: 503 });
        }
      }
      if (path === "/health")
        return Response.json({
          ok: true,
          service: "atlas-server",
          release: process.env.ATLAS_RELEASE ?? null,
          baseMap: !!snapshot,
          bytes: snapshot?.size ?? 0,
          etag,
          name: engine?.reader.index.manifest.name ?? null,
          contextvm: !!cvm,
          fips: fips.status().state,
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
            discovery: {
              pubkey: discovery.pubkey,
              relays: discovery.relayUrls,
            },
            delivery: { fips: fips.settings.enabled, http: fips.httpEnabled },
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
    });
  },
});

// Resolve ephemeral ports before publishing optional HTTP providers.
const advertisedOrigin =
  process.env.ATLAS_PUBLIC_URL ??
  `http://${process.env.HOST === "0.0.0.0" ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1")}:${server.port}`;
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
    await federation.close();
    await discovery.close();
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
