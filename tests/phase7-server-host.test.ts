import { expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  adminAccess,
  isSameOriginMutation,
  unauthorizedResponse,
} from "../apps/server/admin-access";
import { AdminEventBus } from "../apps/server/admin-events";
import {
  isPrivateOrReservedIp,
  validateOutboundUrl,
} from "../apps/server/ssrf";
import { PackageSource } from "../apps/server/package-source";
import { servePackage } from "../apps/server/ranges";
import { MapDiscovery, type DiscoveryPeer } from "../apps/server/discovery";
import { Federation } from "../apps/server/federation";
import { ArchiveUploads } from "../apps/server/archive-uploads";
import {
  BoundedRingBuffer,
  laneForJob,
  Preparations,
  type PreparationJob,
} from "../apps/server/preparations";
import { createApiHandler, installChatSessionPool } from "../apps/server/api";
import {
  assertAllowedSourcePath,
  registerSourceLocation,
} from "../apps/server/source-location";
import { verifiedSource } from "../apps/server/verified-sources";
import { corsPolicy } from "../apps/server/cors";
import * as storage from "../apps/server/storage";
import {
  buildPlugins,
  readPrebuiltPlugins,
  resolvePlugins,
} from "../scripts/plugins";
import {
  PreparationStore,
  type PreparationRecipe,
} from "../packages/provisioning/src/preparation-store";
import {
  assertAllowedWorkPath,
  checkWorkspace,
  initializeWorkspace,
  removeWorkspace,
  WorkStorage,
} from "../packages/provisioning/src/work-storage";
import {
  onAdminEventsFallback,
  startAdminEvents,
  stopAdminEvents,
} from "../apps/host/src/host-events";
import {
  approximateDuration,
  formatByteSize,
} from "../packages/provisioning/src/compiler-progress";
import { availability } from "../packages/provisioning/src/selection";
import { patchKeyedList } from "../apps/host/src/host-dom";
import {
  buildProgressModel,
  buildProgressPanel,
  updateProgressPanel,
} from "../apps/host/src/host-build-progress";
import { encodePackage } from "../packages/format/src/writer";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { OperationHost } from "../packages/operations/src/host";
import type { MapOffer } from "../packages/format/src/catalog";
import { pluginFixture, polygon } from "./helpers/plugin-fixture";
import { publishedHost } from "./helpers/published-host";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

async function until(check: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(15);
  }
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

// ---------------------------------------------------------------------------
// 1. Bearer token + signed HttpOnly cookie admin auth & IPv4/IPv6 CIDR
// ---------------------------------------------------------------------------

test("admin auth supports bearer tokens, signed HttpOnly cookie login/logout, brute-force limiting and localhost default", async () => {
  // Without token: localhost default works without credentials
  const openLocal = adminAccess();
  expect(openLocal.authRequired).toBe(false);
  expect(openLocal(new Request("http://localhost:3100/admin/operations"), "127.0.0.1")).toBe(true);
  expect(openLocal(new Request("http://localhost:3100/admin/operations"), "10.0.0.5")).toBe(false);

  // With token configured: strictly enforced
  const token = "atlas-admin-secret-token-99";
  const access = adminAccess(undefined, undefined, {
    token,
    sessionSecret: "test-hmac-secret-key",
  });
  expect(access.authRequired).toBe(true);

  const anonReq = new Request("http://localhost:3100/admin/operations");
  expect(access.networkAllowed(anonReq, "127.0.0.1")).toBe(true);
  expect(access(anonReq, "127.0.0.1")).toBe(false);
  expect(unauthorizedResponse(access, anonReq, "127.0.0.1").status).toBe(401);
  // Disallowed remote IP still gets 403
  expect(unauthorizedResponse(access, anonReq, "203.0.113.5").status).toBe(403);

  // Wrong bearer rejected
  const badBearer = new Request("http://localhost:3100/admin/operations", {
    headers: { Authorization: "Bearer wrong-token" },
  });
  expect(access(badBearer, "127.0.0.1")).toBe(false);

  // Valid bearer succeeds and permits API mutations without browser Origin header
  const goodBearer = new Request("http://localhost:3100/admin/operations", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(access(goodBearer, "127.0.0.1")).toBe(true);
  expect(isSameOriginMutation(access, goodBearer)).toBe(true);

  // Login endpoint: brute-force lockout after 10 failures from the same IP
  for (let i = 0; i < 10; i++) {
    const failRes = await access.handleAuth(
      new Request("http://localhost:3100/admin/auth/login", {
        method: "POST",
        headers: {
          Origin: "http://localhost:3100",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: "wrong" }),
      }),
      "127.0.0.1",
    );
    expect(failRes!.status).toBe(401);
  }
  const rateLimited = await access.handleAuth(
    new Request("http://localhost:3100/admin/auth/login", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3100",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    }),
    "127.0.0.1",
  );
  expect(rateLimited!.status).toBe(429);

  // Login from loopback IPv6 (fresh rate-limit bucket) issues signed HttpOnly cookie
  const loginRes = await access.handleAuth(
    new Request("http://localhost:3100/admin/auth/login", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3100",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    }),
    "::1",
  );
  expect(loginRes!.status).toBe(200);
  const setCookie = loginRes!.headers.get("Set-Cookie") ?? "";
  expect(setCookie).toContain("atlas_admin_session=");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  const cookiePair = setCookie.split(";")[0]!;

  // Cookie authenticates subsequent requests and /admin/auth/status
  const cookieReq = new Request("http://localhost:3100/admin/operations", {
    headers: { Cookie: cookiePair },
  });
  expect(access(cookieReq, "::1")).toBe(true);
  const statusRes = await access.handleAuth(
    new Request("http://localhost:3100/admin/auth/status", {
      headers: { Cookie: cookiePair },
    }),
    "::1",
  );
  expect(await statusRes!.json()).toMatchObject({
    networkAllowed: true,
    authRequired: true,
    authenticated: true,
  });

  // Tampered cookie signature rejected
  const tamperedCookie = cookiePair.slice(0, -1) + (cookiePair.endsWith("a") ? "b" : "a");
  const tamperedReq = new Request("http://localhost:3100/admin/operations", {
    headers: { Cookie: tamperedCookie },
  });
  expect(access(tamperedReq, "::1")).toBe(false);

  // Logout clears cookie
  const logoutRes = await access.handleAuth(
    new Request("http://localhost:3100/admin/auth/logout", {
      method: "POST",
      headers: { Origin: "http://localhost:3100", Cookie: cookiePair },
    }),
    "::1",
  );
  expect(logoutRes!.status).toBe(200);
  expect(logoutRes!.headers.get("Set-Cookie")).toContain("Max-Age=0");
});

test("admin access enforces IPv4 and IPv6 CIDR allowlists and rejects invalid prefixes", () => {
  const lan = adminAccess(
    "https://console.lan",
    "10.20.0.0/16,fd12:3456:789a::/48,2001:db8::/32",
  );
  const req = new Request("https://console.lan/admin/operations", {
    headers: { Origin: "https://console.lan" },
  });

  // IPv4 + IPv4-mapped IPv6 inside 10.20.0.0/16
  expect(lan(req, "10.20.1.5")).toBe(true);
  expect(lan(req, "::ffff:10.20.254.1")).toBe(true);
  expect(lan(req, "10.21.0.1")).toBe(false);

  // IPv6 inside fd12:3456:789a::/48 and 2001:db8::/32
  expect(lan(req, "fd12:3456:789a:0001::42")).toBe(true);
  expect(lan(req, "2001:db8:abcd:1234::1")).toBe(true);
  expect(lan(req, "fd12:3456:789b::1")).toBe(false);
  expect(lan(req, "2001:db9::1")).toBe(false);

  // Invalid prefixes fail closed at startup by throwing
  for (const bad of ["10.0.0.0/0", "10.0.0.0/33", "fd00::/0", "fd00::/129", "garbage/24"]) {
    expect(() => adminAccess("https://console.lan", bad)).toThrow();
  }
});

// ---------------------------------------------------------------------------
// 2. Work-storage & source allowlists with symlink canonicalization
// ---------------------------------------------------------------------------

test("work-storage and mounted source allowlists canonicalize symlinks and reject traversal escapes", async () => {
  const dir = await realpath(await mkdtemp("/tmp/atlas-allowlist-"));
  const allowedWork = join(dir, "allowed-work");
  const allowedSources = join(dir, "allowed-sources");
  const forbidden = join(dir, "forbidden");
  const mapsDir = join(dir, "maps");
  const cacheDir = join(dir, "cache");
  await Promise.all(
    [allowedWork, allowedSources, forbidden, mapsDir, cacheDir].map((p) =>
      mkdir(p, { recursive: true }),
    ),
  );
  const subWork = join(allowedWork, "disk1");
  await mkdir(subWork, { recursive: true });
  const escapeWorkLink = join(allowedWork, "escape-link");
  await symlink(forbidden, escapeWorkLink);

  const pbfPayload = new TextEncoder().encode("osm-pbf-fixture-bytes");
  const sha256 = createHash("sha256").update(pbfPayload).digest("hex");
  const md5 = createHash("md5").update(pbfPayload).digest("hex");
  const goodPbf = join(allowedSources, "region.osm.pbf");
  const secretPbf = join(forbidden, "secret.osm.pbf");
  await writeFile(goodPbf, pbfPayload);
  await writeFile(secretPbf, pbfPayload);
  const escapePbfLink = join(allowedSources, "escape.osm.pbf");
  await symlink(secretPbf, escapePbfLink);

  const prevWorkEnv = process.env.ATLAS_ALLOWED_WORK_ROOTS;
  const prevSourceEnv = process.env.ATLAS_ALLOWED_SOURCE_ROOTS;
  try {
    // Work-storage allowlist
    process.env.ATLAS_ALLOWED_WORK_ROOTS = allowedWork;
    const workStore = new WorkStorage(mapsDir);
    const ok = await workStore.test(subWork, "Allowed Disk");
    expect(ok.root).toContain(subWork);
    await expect(workStore.test(forbidden)).rejects.toThrow("ATLAS_ALLOWED_WORK_ROOTS");
    await expect(workStore.test(escapeWorkLink)).rejects.toThrow("ATLAS_ALLOWED_WORK_ROOTS");
    await expect(assertAllowedWorkPath(forbidden, mapsDir, [allowedWork])).rejects.toThrow(
      "ATLAS_ALLOWED_WORK_ROOTS",
    );

    // Mounted source allowlist (registerSourceLocation + verifiedSource)
    process.env.ATLAS_ALLOWED_SOURCE_ROOTS = allowedSources;
    const id = "a".repeat(32);
    const meta = {
      id,
      kind: "europe",
      name: "Test PBF",
      url: "https://example.org/test.osm.pbf",
      bytes: pbfPayload.length,
      etag: '"etag-1"',
      lastModified: "Wed, 01 Jan 2025 00:00:00 GMT",
      md5,
      inspectedAt: new Date().toISOString(),
      sha256,
      state: "ready",
      verifiedAt: new Date().toISOString(),
    };
    await Bun.write(join(cacheDir, `${id}.json`), JSON.stringify(meta));
    await Bun.write(join(cacheDir, `${id}.osm.pbf.source.json`), JSON.stringify(meta));

    await expect(assertAllowedSourcePath(cacheDir, forbidden)).rejects.toThrow(
      "ATLAS_ALLOWED_SOURCE_ROOTS",
    );
    await expect(assertAllowedSourcePath(cacheDir, escapePbfLink)).rejects.toThrow(
      "ATLAS_ALLOWED_SOURCE_ROOTS",
    );
    await expect(registerSourceLocation(cacheDir, id, secretPbf)).rejects.toThrow(
      "ATLAS_ALLOWED_SOURCE_ROOTS",
    );
    await expect(registerSourceLocation(cacheDir, id, escapePbfLink)).rejects.toThrow(
      "ATLAS_ALLOWED_SOURCE_ROOTS",
    );

    const registered = await registerSourceLocation(cacheDir, id, goodPbf);
    expect(registered.sha256).toBe(sha256);
    const verified = await verifiedSource(cacheDir, id);
    expect(verified.path).toBe(goodPbf);

    // If a pre-existing location.json points outside allowed roots, verifiedSource also refuses it
    await Bun.write(
      join(cacheDir, `${id}.location.json`),
      JSON.stringify({ ...registered, path: escapePbfLink }),
    );
    await expect(verifiedSource(cacheDir, id)).rejects.toThrow("ATLAS_ALLOWED_SOURCE_ROOTS");
  } finally {
    if (prevWorkEnv === undefined) delete process.env.ATLAS_ALLOWED_WORK_ROOTS;
    else process.env.ATLAS_ALLOWED_WORK_ROOTS = prevWorkEnv;
    if (prevSourceEnv === undefined) delete process.env.ATLAS_ALLOWED_SOURCE_ROOTS;
    else process.env.ATLAS_ALLOWED_SOURCE_ROOTS = prevSourceEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Federation SSRF blocking & non-destructive refresh
// ---------------------------------------------------------------------------

test("SSRF validator blocks private/loopback/metadata/non-http URLs and private DNS targets", async () => {
  expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
  expect(isPrivateOrReservedIp("10.0.0.1")).toBe(true);
  expect(isPrivateOrReservedIp("172.16.4.1")).toBe(true);
  expect(isPrivateOrReservedIp("192.168.1.10")).toBe(true);
  expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
  expect(isPrivateOrReservedIp("::1")).toBe(true);
  expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
  expect(isPrivateOrReservedIp("fc00::1")).toBe(true);
  expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
  expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);

  const blockedUrls = [
    "http://127.0.0.1:8080/discovery",
    "http://localhost:3100/discovery",
    "http://10.0.0.1/discovery",
    "http://192.168.1.1/discovery",
    "http://172.16.0.1/discovery",
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://[::1]:3100/discovery",
    "http://[fe80::1]/discovery",
    "http://[::ffff:127.0.0.1]/discovery",
    "file:///etc/passwd",
    "ftp://example.com/map.atlas",
  ];
  for (const url of blockedUrls) {
    await expect(validateOutboundUrl(url)).rejects.toThrow();
  }

  // DNS rebinding / split-horizon resolving public hostname to RFC1918 is blocked
  await expect(
    validateOutboundUrl("https://rebind.example.com/discovery", {
      resolveHost: async () => ["10.1.2.3"],
    }),
  ).rejects.toThrow("private/internal IP");

  // Public IP passes
  const ok = await validateOutboundUrl("https://maps.example.com/discovery", {
    resolveHost: async () => ["93.184.216.34"],
  });
  expect(ok.hostname).toBe("maps.example.com");

  // Local test opt-in allows loopback
  const localOk = await validateOutboundUrl("http://127.0.0.1:3100/discovery", {
    allowPrivate: true,
  });
  expect(localOk.hostname).toBe("127.0.0.1");
});

test("federation blocks loopback peers by default and preserves last-known-good peer entries on transient refresh error", async () => {
  const dir = await mkdtemp("/tmp/atlas-fed-phase7-");
  const fixture = await pluginFixture();
  const mapPath = join(dir, "source.atlas");
  await Bun.write(mapPath, fixture.bytes);
  const reader = await new AtlasReader(new FileSource(Bun.file(mapPath))).open();
  const host = await publishedHost(mapPath, join(dir, "publisher"));
  const manager = await Preparations.open(
    join(dir, "hosted"),
    mapPath,
    reader.index.manifest,
  );
  const uploads = await ArchiveUploads.open(join(dir, "uploads"), manager);
  const strictFed = await Federation.open(
    join(dir, "fed-strict"),
    adminAccess(),
    () => [],
    uploads,
  );
  const localFed = await Federation.open(
    join(dir, "fed-local"),
    adminAccess(),
    () => [],
    uploads,
    { allowPrivatePeers: true },
  );
  try {
    // Default SSRF policy blocks loopback peer URL
    const blocked = await strictFed.handle(
      new Request("http://localhost/admin/federation/peer", {
        method: "POST",
        headers: { Origin: "http://localhost" },
        body: JSON.stringify({ url: host.origin }),
      }),
      "127.0.0.1",
    );
    expect(blocked.status).toBe(400);
    expect((await blocked.json()).error).toMatch(/blocked private/i);

    // With allowPrivatePeers, peer succeeds, then survives transient outage non-destructively
    const added = await localFed.handle(
      new Request("http://localhost/admin/federation/peer", {
        method: "POST",
        headers: { Origin: "http://localhost" },
        body: JSON.stringify({ url: host.origin }),
      }),
      "127.0.0.1",
    );
    expect(added.status).toBe(200);
    await localFed.settled();
    const initialSources = localFed.view().sources;
    expect(initialSources.length).toBe(1);
    expect(initialSources[0]!.verified).toBe(true);
    const preservedId = initialSources[0]!.id;
    const preservedName = initialSources[0]!.manifest.name;

    // Take peer offline and refresh: last-known-good entry is preserved (marked unverified with error)
    await host.close();
    localFed.refresh();
    await localFed.settled();
    const afterOutage = localFed.view().sources;
    expect(afterOutage.length).toBe(1);
    expect(afterOutage[0]!.id).toBe(preservedId);
    expect(afterOutage[0]!.manifest.name).toBe(preservedName);
    expect(afterOutage[0]!.verified).toBe(false);
    expect(afterOutage[0]!.error).toBeTruthy();
  } finally {
    await strictFed.close();
    await localFed.close();
    await manager.close();
    await host.close().catch(() => {});
    reader.dispose();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. /nostr WebSocket Origin validation & per-IP connection + message limits
// ---------------------------------------------------------------------------

test("/nostr WebSocket enforces Origin validation, per-IP connection caps and per-IP message rate limits", async () => {
  const dir = await mkdtemp("/tmp/atlas-nostr-limits-");
  const discovery = await MapDiscovery.open(
    dir,
    adminAccess(),
    () => [],
    {
      rateLimits: {
        maxGlobalConnections: 4,
        maxConnectionsPerIp: 2,
        maxMessagesPerWindow: 3,
        messageWindowMs: 10_000,
      },
    },
  );
  try {
    const allowed = corsPolicy("https://client.example");
    // Disallowed Origin rejected with 403
    const badOrigin = discovery.validateUpgrade(
      new Request("http://localhost:3100/nostr", {
        headers: { Origin: "https://evil.example" },
      }),
      "198.51.100.1",
      allowed,
    );
    expect(badOrigin?.status).toBe(403);

    // Same-origin and allowlisted Origin permitted
    expect(
      discovery.validateUpgrade(
        new Request("http://localhost:3100/nostr", {
          headers: { Origin: "http://localhost:3100" },
        }),
        "198.51.100.1",
        allowed,
      ),
    ).toBeNull();
    expect(
      discovery.validateUpgrade(
        new Request("http://localhost:3100/nostr", {
          headers: { Origin: "https://client.example" },
        }),
        "198.51.100.1",
        allowed,
      ),
    ).toBeNull();

    const makePeer = (remoteAddress: string) => {
      const sent: string[] = [];
      let closed: { code?: number; reason?: string } | undefined;
      const peer = {
        data: { subscriptions: new Map(), remoteAddress },
        send: (msg: string) => {
          sent.push(msg);
          return msg.length;
        },
        close: (code?: number, reason?: string) => {
          closed = { code, reason };
        },
      } as unknown as DiscoveryPeer;
      return { peer, sent, get closed() { return closed; } };
    };

    // Per-IP connection limit = 2
    const p1 = makePeer("198.51.100.10");
    const p2 = makePeer("198.51.100.10");
    const p3 = makePeer("198.51.100.10");
    discovery.websocket.open(p1.peer);
    discovery.websocket.open(p2.peer);
    expect(p1.closed).toBeUndefined();
    expect(p2.closed).toBeUndefined();

    // 3rd upgrade from same IP gets 429; direct open gets 1013
    const connCap = discovery.validateUpgrade(
      new Request("http://localhost:3100/nostr", {
        headers: { Origin: "http://localhost:3100" },
      }),
      "198.51.100.10",
      allowed,
    );
    expect(connCap?.status).toBe(429);
    discovery.websocket.open(p3.peer);
    expect(p3.closed?.code).toBe(1013);

    // Per-IP message rate limit = 3 per window; 4..6 throttle, 7th disconnects with 1008
    const reqMsg = JSON.stringify(["REQ", "s1", { kinds: [30078] }]);
    for (let i = 0; i < 3; i++) {
      discovery.websocket.message(p1.peer, reqMsg);
    }
    expect(p1.sent.filter((m) => m.includes('"EOSE"')).length).toBe(3);

    for (let i = 0; i < 3; i++) {
      discovery.websocket.message(p1.peer, reqMsg);
    }
    expect(p1.sent.filter((m) => m.includes("rate-limited")).length).toBe(3);
    expect(p1.closed).toBeUndefined();

    discovery.websocket.message(p1.peer, reqMsg);
    expect(p1.closed?.code).toBe(1008);

    // Another IP is completely unaffected
    const other = makePeer("198.51.100.20");
    discovery.websocket.open(other.peer);
    discovery.websocket.message(other.peer, reqMsg);
    expect(other.sent[0]).toContain('"EOSE"');

    // Closing frees connection slot
    discovery.websocket.close(p1.peer);
    discovery.websocket.close(p2.peer);
    expect(
      discovery.validateUpgrade(
        new Request("http://localhost:3100/nostr", {
          headers: { Origin: "http://localhost:3100" },
        }),
        "198.51.100.10",
        allowed,
      ),
    ).toBeNull();
  } finally {
    await discovery.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. /admin/maps/* CORS fix (public reads keep CORS; admin omits *)
// ---------------------------------------------------------------------------

test("servePackage keeps CORS on public map reads and omits wildcard CORS on admin map reads", async () => {
  const dir = await mkdtemp("/tmp/atlas-cors-ranges-");
  const fixture = await pluginFixture();
  const path = join(dir, "map.atlas");
  await Bun.write(path, fixture.bytes);
  const src = await PackageSource.open(path);
  try {
    // Public map read keeps wildcard CORS
    const pub = servePackage(new Request("http://localhost/maps/demo.atlas"), src, src.etag);
    expect(pub.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // Admin map read omits wildcard CORS and sets private no-store
    const admin = servePackage(
      new Request("http://localhost/admin/maps/demo.atlas"),
      src,
      src.etag,
      { cors: false },
    );
    expect(admin.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(admin.headers.get("Cache-Control")).toContain("private");
    expect(admin.headers.get("Vary")).toContain("Origin");

    // Admin OPTIONS preflight also never emits wildcard *
    const adminOpt = servePackage(
      new Request("http://localhost/admin/maps/demo.atlas", { method: "OPTIONS" }),
      src,
      src.etag,
      { cors: false },
    );
    expect(adminOpt.headers.get("Access-Control-Allow-Origin")).toBeNull();

    // Explicit configured admin origin works without wildcard
    const explicit = servePackage(
      new Request("http://localhost/admin/maps/demo.atlas"),
      src,
      src.etag,
      { cors: false, allowOrigin: "https://admin.lan" },
    );
    expect(explicit.headers.get("Access-Control-Allow-Origin")).toBe("https://admin.lan");
  } finally {
    await src.close();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Chat per-IP quotas & higher bounded global concurrency
// ---------------------------------------------------------------------------

test("chat session pool supports > 2 concurrent sessions with per-IP and global quotas", async () => {
  const fixture = await pluginFixture();
  try {
    installChatSessionPool(fixture.engine, {
      maxSessionsPerIp: 2,
      maxGlobalSessions: 5,
    });
    const host = new OperationHost(fixture.engine);
    const handler = createApiHandler(fixture.engine, host);
    const caps = await (await handler(new Request("http://localhost/api/capabilities"))).json();
    const chatPlugin = caps.plugins.find((p: any) => p.id === "chat_tools");
    expect(chatPlugin).toBeTruthy();

    const callChat = (ip: string, session: string, tool = "__catalog") =>
      handler(
        new Request("http://localhost/api/chat_tools", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            snapshot: caps.snapshot,
            version: chatPlugin.version,
            implementation: chatPlugin.implementation,
            input: {
              session,
              tool,
              input: {},
            },
          }),
        }),
        ip,
      );

    // "__catalog" allocates a new server session slot per IP (session IDs must be UUIDs)
    const openSession = (ip: string, sessionId: string) =>
      callChat(ip, sessionId, "__catalog");
    const [a1, a2, a3, b1, b2, c1, d1] = Array.from({ length: 7 }, () =>
      crypto.randomUUID(),
    ) as [string, string, string, string, string, string, string];

    // 4 concurrent sessions across 2 distinct IPs succeed (exceeds old 2-global-slot cap!)
    expect((await openSession("198.51.100.1", a1)).status).toBe(200);
    expect((await openSession("198.51.100.1", a2)).status).toBe(200);
    expect((await openSession("198.51.100.2", b1)).status).toBe(200);
    expect((await openSession("198.51.100.2", b2)).status).toBe(200);

    // 3rd session from same IP hits per-IP limit (429)
    const perIpBlocked = await openSession("198.51.100.1", a3);
    expect(perIpBlocked.status).toBe(429);
    expect((await perIpBlocked.json()).error).toContain("Too many active chat sessions");

    // 5th global session from a 3rd IP succeeds; 6th hits global capacity (429)
    expect((await openSession("198.51.100.3", c1)).status).toBe(200);
    const globalBlocked = await openSession("198.51.100.4", d1);
    expect(globalBlocked.status).toBe(429);
    expect((await globalBlocked.json()).error).toContain("capacity");

    // Clearing one session frees both the per-IP and global slot
    expect((await callChat("198.51.100.1", a1, "__clear")).status).toBe(200);
    expect((await openSession("198.51.100.1", a3)).status).toBe(200);
  } finally {
    fixture.engine.destroy();
  }
});

// ---------------------------------------------------------------------------
// 7. Instant v3 ETag startup, zero per-chunk fstat, and cold-start server boot
// ---------------------------------------------------------------------------

test("PackageSource derives v3 ETag in O(1) without hashing body and streams without per-chunk fstat", async () => {
  const dir = await mkdtemp("/tmp/atlas-instant-etag-");
  const fixture = await pluginFixture();
  const payload = new Uint8Array(300 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const bytes = await encodePackage(
    { ...fixture.reader.index.manifest, name: "Instant ETag test" },
    [{ key: "custom/blob", bytes: payload }],
    { paged: true },
  );
  const path = join(dir, "v3.atlas");
  await Bun.write(path, bytes);

  const hashSpy = spyOn(Bun, "CryptoHasher");
  const statSpy = spyOn(fsPromises, "stat");
  const src = await PackageSource.open(path);
  try {
    // ETag derived from v3 manifest snapshot + file identity without CryptoHasher over file body
    expect(hashSpy).not.toHaveBeenCalled();
    expect(src.etag).toContain("v3-");
    const encodedReader = await new AtlasReader(new FileSource(Bun.file(path))).open();
    const expectedSnap = encodedReader.index.manifest.snapshot;
    encodedReader.dispose();
    expect(src.etag).toContain(expectedSnap.slice(0, 16));

    // Streaming > 256 KiB (multiple 64 KiB chunks) performs <= 1 stat verification at stream start
    statSpy.mockClear();
    const stream = src.slice(0, src.size);
    const reader = stream.getReader();
    let total = 0;
    let chunks = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks++;
    }
    expect(total).toBe(src.size);
    expect(chunks).toBeGreaterThanOrEqual(4);
    expect(statSpy.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    hashSpy.mockRestore();
    statSpy.mockRestore();
    await src.close();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("server cold-starts cleanly without a base .atlas, enforces admin auth, streams SSE, and guards double SIGTERM", async () => {
  const dir = await mkdtemp("/tmp/atlas-cold-start-");
  const port = await freePort();
  const token = "cold-start-token-123";
  // Ensure pre-built plugins exist so startup doesn't invoke Bun.build
  await resolvePlugins(REPO_ROOT, { rebuild: false, allowBuildIfMissing: true });

  const child = Bun.spawn([process.execPath, resolve(REPO_ROOT, "apps/server/index.ts")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      ATLAS_DATA_DIR: dir,
      ATLAS_FILE: "",
      ATLAS_ADMIN_TOKEN: token,
      ATLAS_DISCOVERY_AUTO: "0",
      ATLAS_REBUILD_PLUGINS: "0",
      ATLAS_ALLOW_PLUGIN_BUILD: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // Wait for /health to come up
    let health: any;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) {
          health = await res.json();
          break;
        }
      } catch {}
      await Bun.sleep(50);
    }
    expect(health).toBeTruthy();
    expect(health.ok).toBe(true);
    expect(health.baseMap).toBe(false);
    expect(health.name).toBeNull();

    // Host console & discovery serve cleanly without a base .atlas
    const hostHtml = await (await fetch(`${baseUrl}/host`)).text();
    expect(hostHtml).toContain("hc-auth-gate");
    expect(hostHtml).toContain("hc-signout-btn");
    expect((await fetch(`${baseUrl}/discovery`)).status).toBe(200);
    // Classic HTTP/HTTPS web delivery is enabled by default -> missing base map returns 404.
    expect((await fetch(`${baseUrl}/maps/demo.atlas`)).status).toBe(404);
    const disableHttp = await fetch(`${baseUrl}/admin/https/config`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        enabled: false,
      }),
    });
    expect(disableHttp.status).toBe(200);
    expect((await fetch(`${baseUrl}/maps/demo.atlas`)).status).toBe(403);
    const enableHttp = await fetch(`${baseUrl}/admin/https/config`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        enabled: true,
      }),
    });
    expect(enableHttp.status).toBe(200);
    expect((await fetch(`${baseUrl}/maps/demo.atlas`)).status).toBe(404);

    // /host-config.json reports authRequired = true, authenticated = false
    const cfg = await (await fetch(`${baseUrl}/host-config.json`)).json();
    expect(cfg.administration.networkAllowed).toBe(true);
    expect(cfg.administration.authRequired).toBe(true);
    expect(cfg.administration.authenticated).toBe(false);

    // Unauthenticated admin endpoints return 401
    expect((await fetch(`${baseUrl}/admin/operations`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/admin/events`)).status).toBe(401);

    // Authenticated via Bearer token works cleanly on cold start
    const authHeaders = { Authorization: `Bearer ${token}` };
    const opsRes = await fetch(`${baseUrl}/admin/operations`, { headers: authHeaders });
    expect(opsRes.status).toBe(200);
    expect((await opsRes.json()).plugins).toEqual([]);

    const prepRes = await fetch(`${baseUrl}/admin/preparations`, { headers: authHeaders });
    expect(prepRes.status).toBe(200);
    expect((await prepRes.json()).source).toBeNull();

    // /admin/maps/* rejects untrusted cross-origin requests and never emits wildcard Access-Control-Allow-Origin: *
    const crossOriginAdminMap = await fetch(`${baseUrl}/admin/maps/demo.atlas`, {
      headers: { ...authHeaders, Origin: "https://untrusted.example" },
    });
    expect(crossOriginAdminMap.status).toBe(403);
    expect(crossOriginAdminMap.headers.get("Access-Control-Allow-Origin")).not.toBe("*");

    const sameOriginAdminMap = await fetch(`${baseUrl}/admin/maps/demo.atlas`, {
      headers: { ...authHeaders, Origin: baseUrl },
    });
    expect(sameOriginAdminMap.status).toBe(404);
    expect(sameOriginAdminMap.headers.get("Access-Control-Allow-Origin")).not.toBe("*");

    // /admin/events SSE stream delivers connected event
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/admin/events`, {
      headers: authHeaders,
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain("event: connected");
    sseAbort.abort();
    await reader.cancel().catch(() => {});

    // Double SIGTERM tests re-entrancy guard and exits cleanly with 0
    child.kill("SIGTERM");
    child.kill("SIGTERM");
    const exitCode = await Promise.race([
      child.exited,
      Bun.sleep(8000).then(() => -1),
    ]);
    expect(exitCode).toBe(0);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Pre-built trusted local plugins (no Bun.build on server boot + SHA-256)
// ---------------------------------------------------------------------------

test("resolvePlugins loads pre-built dist/plugins without running Bun.build and rejects tampered bundles", async () => {
  const assets = await buildPlugins(REPO_ROOT);
  expect(assets.length).toBeGreaterThan(0);

  const buildSpy = spyOn(Bun, "build");
  try {
    const resolved = await resolvePlugins(REPO_ROOT, {
      rebuild: false,
      allowBuildIfMissing: false,
    });
    expect(buildSpy).not.toHaveBeenCalled();
    expect(resolved).toEqual(assets);
  } finally {
    buildSpy.mockRestore();
  }

  // Copy dist/plugins into a temp root and tamper with a bundle -> integrity failure
  const tmpRoot = await mkdtemp("/tmp/atlas-plugins-tamper-");
  try {
    const pluginDir = join(tmpRoot, "dist/plugins");
    await mkdir(pluginDir, { recursive: true });
    await Bun.write(
      join(pluginDir, "manifest.json"),
      await Bun.file(join(REPO_ROOT, "dist/plugins/manifest.json")).arrayBuffer(),
    );
    for (const a of assets) {
      const name = `${a.implementation}.js`;
      await Bun.write(
        join(pluginDir, name),
        await Bun.file(join(REPO_ROOT, "dist/plugins", name)).arrayBuffer(),
      );
    }
    expect(await readPrebuiltPlugins(tmpRoot)).toEqual(assets);

    // Tamper with first bundle
    await Bun.write(
      join(pluginDir, `${assets[0]!.implementation}.js`),
      "/* tampered */",
    );
    await expect(readPrebuiltPlugins(tmpRoot)).rejects.toThrow("integrity check failed");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Shared read leases alongside exclusive write leases (PreparationStore)
// ---------------------------------------------------------------------------

test("PreparationStore allows concurrent shared read leases while blocking eviction and exclusive writes", async () => {
  const root = await mkdtemp("/tmp/atlas-shared-leases-");
  const store = new PreparationStore(root);
  const recipe: PreparationRecipe = {
    stage: "shared-lease-stage",
    version: 1,
    source: "1".repeat(64),
    implementation: "2".repeat(64),
    inputs: { pbf: "3".repeat(64) },
    parameters: { ok: true },
    retention: { tags: "all" },
  };
  let buildCount = 0;
  try {
    const first = await store.acquire(recipe, async (path) => {
      buildCount++;
      await Bun.write(path, "immutable-stage-bytes");
    });
    expect(first.reused).toBe(false);

    // Two additional concurrent shared readers succeed immediately without waiting or rebuilding
    const [readerA, readerB] = await Promise.all([
      store.acquireRead(recipe),
      store.acquire(recipe, async () => {
        buildCount++;
      }),
    ]);
    expect(readerA?.reused).toBe(true);
    expect(readerB.reused).toBe(true);
    expect(buildCount).toBe(1);

    // Eviction blocked while ANY shared reader holds a lease
    await expect(store.remove(first.receipt.id)).rejects.toThrow("in use");
    first.release();
    await expect(store.remove(first.receipt.id)).rejects.toThrow("in use");
    readerA?.release();
    await expect(store.remove(first.receipt.id)).rejects.toThrow("in use");
    readerB.release();

    // Once all readers release, eviction succeeds (receipt and artifact removed; lock inode retained)
    await store.remove(first.receipt.id);
    expect((await store.list())[0]?.receipt).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Multi-lane preparation queue, debounced persistence, bounded stderr & SIGKILL fallback
// ---------------------------------------------------------------------------

test("laneForJob separates fast vs heavy lanes and BoundedRingBuffer caps stderr memory", () => {
  expect(laneForJob({ cachedSource: { id: "x", name: "Planet", kind: "planet", bytes: 1, sha256: "a".repeat(64) } as any })).toBe("heavy");
  expect(laneForJob({ sourcePlan: {} as any })).toBe("heavy");
  expect(laneForJob({})).toBe("fast");

  const ring = new BoundedRingBuffer(300);
  const chunk = new TextEncoder().encode("0123456789".repeat(10)); // 100 bytes
  for (let i = 0; i < 20; i++) ring.push(chunk);
  expect(ring.totalBytes).toBe(2000);
  expect(ring.size).toBe(300);
  expect(ring.bytes().length).toBe(300);
  ring.push(new TextEncoder().encode("TAIL_MARKER"));
  expect(ring.text()).toContain("TAIL_MARKER");
});

test("Preparations coalesces debounced progress writes, runs fast & heavy lanes concurrently, and SIGKILLs unresponsive workers", async () => {
  const dir = await mkdtemp("/tmp/atlas-prep-phase7-");
  const fixture = await pluginFixture();
  const mapPath = join(dir, "base.atlas");
  await Bun.write(mapPath, fixture.bytes);
  const reader = await new AtlasReader(new FileSource(Bun.file(mapPath))).open();
  const readStorageSpy = spyOn(storage, "readStorage").mockResolvedValue({
    availableBytes: 200 * 1024 ** 3,
    totalBytes: 500 * 1024 ** 3,
    checkedAt: new Date().toISOString(),
  });

  // Custom mock worker:
  // - If job name contains "burst": emits 12 rapid progress ticks on same stage, then finishes ready.
  // - If job name contains "stubborn": ignores IPC cancel + SIGTERM until SIGKILLed!
  const mockWorkerPath = join(dir, "mock-worker.ts");
  await Bun.write(
    mockWorkerPath,
    `
    const spec = await new Promise<any>((resolve) => {
      process.on("message", (msg: any) => {
        if (msg?.type === "start") resolve(msg);
      });
    });
    const name: string = spec.selection?.name ?? "";
    if (name.includes("burst")) {
      for (let i = 1; i <= 12; i++) {
        process.send!({
          type: "progress",
          progress: {
            phase: "compiling",
            stage: "tiles",
            message: "Tick " + i,
            completed: i,
            total: 12,
            readBytes: i * 100,
            writtenBytes: i * 50,
          },
        });
        await Bun.sleep(10);
      }
      await Bun.write(spec.output, await Bun.file(spec.source).arrayBuffer());
      process.send!({ type: "ready", size: Bun.file(spec.output).size, manifest: ${JSON.stringify(reader.index.manifest)} });
      process.exit(0);
    }
    if (name.includes("stubborn")) {
      // Deliberately ignore SIGTERM and IPC cancel to test SIGKILL escalation!
      process.on("SIGTERM", () => {
        process.stderr.write("ignored-sigterm\\n");
      });
      process.send!({
        type: "progress",
        progress: { phase: "compiling", stage: "tiles", message: "Working stubbornly", completed: 1, total: 100, readBytes: 0, writtenBytes: 0 },
      });
      await new Promise(() => {});
    }
    `,
  );

  const eventBus = new AdminEventBus(adminAccess(), { heartbeatMs: 0, throttleMs: 0 });
  const manager = await Preparations.open(
    join(dir, "hosted"),
    mapPath,
    reader.index.manifest,
    adminAccess(),
    {
      workerPath: mockWorkerPath,
      persistDebounceMs: 250,
      fastConcurrency: 2,
      heavyConcurrency: 1,
      cancelGraceMs: 60,
      cancelKillTimeoutMs: 120,
      events: eventBus,
    },
  );
  const renameSpy = spyOn(fsPromises, "rename");

  try {
    const srcMinZoom = reader.index.manifest.minZoom;
    const srcMaxZoom = reader.index.manifest.maxZoom;
    const avail = availability(reader.index.manifest);
    const availLayers = avail.layers;
    const availFeatures = avail.featureKinds;
    // 1. Debounced persist: 12 rapid progress ticks in ~120ms coalesce instead of 12 disk renames
    renameSpy.mockClear();
    const burst = await manager.create({
      snapshot: reader.index.manifest.snapshot,
      name: "burst-debounce-test",
      polygon,
      minZoom: srcMinZoom,
      maxZoom: srcMaxZoom,
      layers: availLayers,
      placeNames: false,
      streetNames: false,
      pois: false,
      profiles: [],
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: availFeatures,
      paddingCells: 0,
      maxBytes: 1024 ** 3,
      allowStorageRisk: true,
    });
    await until(() => manager.jobs.get(burst.id)?.state === "ready");
    const burstJsonRenames = renameSpy.mock.calls.filter(
      (call) => String(call[1]).endsWith(`${burst.id}.json`),
    ).length;
    // Queued + running + <= 1 coalesced tick + ready durable + final ready << 12 ticks
    expect(burstJsonRenames).toBeLessThan(8);

    // 2. SIGTERM -> SIGKILL fallback on stubborn worker + concurrent fast lane execution
    const stubborn = await manager.create({
      snapshot: reader.index.manifest.snapshot,
      name: "stubborn-sigkill-test",
      polygon,
      minZoom: srcMinZoom,
      maxZoom: srcMaxZoom,
      layers: availLayers,
      placeNames: false,
      streetNames: false,
      pois: false,
      profiles: [],
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: availFeatures,
      paddingCells: 0,
      maxBytes: 1024 ** 3,
      allowStorageRisk: true,
    });
    await until(() => manager.jobs.get(stubborn.id)?.progress.message === "Working stubbornly");
    // While stubborn job is running on fast lane (capacity 2), a 2nd fast job runs concurrently and completes!
    const concurrentFast = await manager.create({
      snapshot: reader.index.manifest.snapshot,
      name: "burst-concurrent-fast",
      polygon,
      minZoom: srcMinZoom,
      maxZoom: srcMaxZoom,
      layers: availLayers,
      placeNames: false,
      streetNames: false,
      pois: false,
      profiles: [],
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: availFeatures,
      paddingCells: 0,
      maxBytes: 1024 ** 3,
      allowStorageRisk: true,
    });
    await until(() => manager.jobs.get(concurrentFast.id)?.state === "ready");
    expect(manager.jobs.get(stubborn.id)?.state).toBe("running");

    const t0 = Date.now();
    await manager.cancel(stubborn.id);
    await until(() => manager.jobs.get(stubborn.id)?.state === "cancelled", 5000);
    expect(Date.now() - t0).toBeLessThan(3000);
  } finally {
    renameSpy.mockRestore();
    readStorageSpy.mockRestore();
    eventBus.close();
    await manager.close();
    reader.dispose();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. Off-thread buildTreeIndex (does not block main event loop)
// ---------------------------------------------------------------------------

test("MapDiscovery builds Hashtree index off the HTTP event loop in a worker", async () => {
  const dir = await mkdtemp("/tmp/atlas-worker-index-");
  const fixture = await pluginFixture();
  const payload = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
  const bytes = await encodePackage(
    { ...fixture.reader.index.manifest, name: "Worker index map" },
    [{ key: "custom/big", bytes: payload }],
    { paged: true },
  );
  const mapPath = join(dir, "big.atlas");
  await Bun.write(mapPath, bytes);
  const reader = await new AtlasReader(new FileSource(Bun.file(mapPath))).open();
  const offer: MapOffer = {
    id: "big-map",
    url: "/maps/big-map.atlas",
    api: "/maps/big-map/api",
    bytes: bytes.byteLength,
    manifest: reader.index.manifest,
  };
  const discovery = await MapDiscovery.open(
    join(dir, "hashtree"),
    adminAccess(),
    () => [{ id: "big-map", path: mapPath, offer }],
  );
  try {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 5);
    try {
      await discovery.publish("big-map", "http://127.0.0.1:3100");
      await discovery.settled();
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
    const offers = discovery.publishedOffers();
    expect(offers.length).toBe(1);
    expect(offers[0]!.hashtree?.root).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    await discovery.close();
    reader.dispose();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. AdminEventBus SSE stream & Host Console incremental DOM patching
// ---------------------------------------------------------------------------

test("AdminEventBus enforces auth, streams connected & topic events, caps clients and cleans up", async () => {
  const access = adminAccess(undefined, undefined, { token: "sse-secret" });
  const bus = new AdminEventBus(access, { maxClients: 2, heartbeatMs: 0, throttleMs: 20 });
  try {
    // Rejects unauthenticated client with 401
    expect(bus.handle(new Request("http://localhost/admin/events"), "127.0.0.1").status).toBe(401);

    const req1 = new Request("http://localhost/admin/events", {
      headers: { Authorization: "Bearer sse-secret" },
    });
    const res1 = bus.handle(req1, "127.0.0.1");
    expect(res1.status).toBe(200);
    expect(bus.clientCount).toBe(1);

    const res2 = bus.handle(
      new Request("http://localhost/admin/events", {
        headers: { Authorization: "Bearer sse-secret" },
      }),
      "127.0.0.1",
    );
    expect(res2.status).toBe(200);
    expect(bus.clientCount).toBe(2);

    // 3rd client hits maxClients cap -> 429
    const res3 = bus.handle(
      new Request("http://localhost/admin/events", {
        headers: { Authorization: "Bearer sse-secret" },
      }),
      "127.0.0.1",
    );
    expect(res3.status).toBe(429);

    const reader = res1.body!.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain("event: connected");

    bus.emit("preparations", { reason: "ready", id: "job-1", immediate: true });
    const second = decoder.decode((await reader.read()).value);
    expect(second).toContain("event: preparations");
    expect(second).toContain('"id":"job-1"');

    await reader.cancel();
    await res2.body!.cancel();
    expect(bus.clientCount).toBe(0);
  } finally {
    bus.close();
  }
});

test("patchKeyedList and updateProgressPanel preserve <details open>, checkbox state, and input focus across updates", () => {
  // Minimal faithful DOM shim verifying node identity, open <details>, checkboxes, and focus
  class FakeEl {
    tagName: string;
    className = "";
    textContent: string | null = "";
    dataset: Record<string, string> = {};
    attrs = new Map<string, string>();
    children: FakeEl[] = [];
    parentNode: FakeEl | null = null;
    open = false;
    checked = false;
    value = "";
    hidden = false;
    max = 100;
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
      if (k === "class") this.className = v;
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    append(...nodes: Array<FakeEl | string>) {
      for (const n of nodes) {
        if (typeof n === "string") {
          this.textContent = (this.textContent ?? "") + n;
          continue;
        }
        if (n.parentNode) n.parentNode.removeChild(n);
        n.parentNode = this;
        this.children.push(n);
      }
    }
    insertBefore(node: FakeEl, ref: FakeEl | null) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      if (!ref) {
        this.children.push(node);
      } else {
        const idx = this.children.indexOf(ref);
        if (idx === -1) this.children.push(node);
        else this.children.splice(idx, 0, node);
      }
      return node;
    }
    removeChild(node: FakeEl) {
      const idx = this.children.indexOf(node);
      if (idx !== -1) this.children.splice(idx, 1);
      node.parentNode = null;
      if (fakeDoc.activeElement === node) fakeDoc.activeElement = null;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    after(...nodes: Array<FakeEl | string>) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      let ref = idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
      for (const n of nodes) {
        if (typeof n === "string") continue;
        this.parentNode.insertBefore(n, ref);
      }
    }
    replaceChildren(...nodes: Array<FakeEl | string>) {
      for (const c of [...this.children]) this.removeChild(c);
      this.textContent = "";
      this.append(...nodes);
    }
    focus() {
      fakeDoc.activeElement = this;
    }
    querySelector(sel: string): FakeEl | null {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    querySelectorAll(sel: string): FakeEl[] {
      const out: FakeEl[] = [];
      const matches = (el: FakeEl) => {
        if (sel.startsWith(".")) {
          return el.className.split(/\s+/).includes(sel.slice(1));
        }
        return el.tagName.toLowerCase() === sel.toLowerCase();
      };
      const walk = (node: FakeEl) => {
        for (const child of node.children) {
          if (matches(child)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }
  const fakeDoc = {
    activeElement: null as FakeEl | null,
    createElement: (tag: string) => new FakeEl(tag),
  };
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = fakeDoc;
  try {
    const container = new FakeEl("div") as unknown as HTMLElement;
    const renderCards = (items: Array<{ id: string; title: string; pct: number }>) =>
      patchKeyedList(container, items, {
        key: (item) => item.id,
        create: () => {
          const card = fakeDoc.createElement("article");
          const title = fakeDoc.createElement("h3");
          const details = fakeDoc.createElement("details");
          const checkbox = fakeDoc.createElement("input");
          const textInput = fakeDoc.createElement("input");
          textInput.className = "rename-input";
          card.append(title, details, checkbox, textInput);
          return card as unknown as HTMLElement;
        },
        update: (el, item) => {
          const fe = el as unknown as FakeEl;
          fe.querySelector("h3")!.textContent = `${item.title} (${item.pct}%)`;
        },
      });

    // Initial render
    renderCards([
      { id: "job-1", title: "Alps", pct: 10 },
      { id: "job-2", title: "Vienna", pct: 20 },
    ]);
    const card1 = (container as unknown as FakeEl).children[0]!;
    const details1 = card1.querySelector("details")!;
    const checkbox1 = card1.querySelector("input")!;
    const input1 = card1.querySelector(".rename-input")!;

    // User opens <details>, checks box, focuses input
    details1.open = true;
    checkbox1.checked = true;
    input1.value = "My custom label";
    input1.focus();
    expect(fakeDoc.activeElement).toBe(input1);

    // Repeated SSE progress tick + new item appended
    renderCards([
      { id: "job-1", title: "Alps", pct: 55 },
      { id: "job-2", title: "Vienna", pct: 80 },
      { id: "job-3", title: "Tirol", pct: 5 },
    ]);
    expect((container as unknown as FakeEl).children[0]).toBe(card1);
    expect(details1.open).toBe(true);
    expect(checkbox1.checked).toBe(true);
    expect(input1.value).toBe("My custom label");
    expect(fakeDoc.activeElement).toBe(input1);
    expect(card1.querySelector("h3")!.textContent).toBe("Alps (55%)");

    // updateProgressPanel updates in-place without recreating <details>
    const job = {
      id: "geo-1",
      name: "Geofabrik region",
      createdAt: new Date().toISOString(),
      state: "running" as const,
      sourcePlan: {
        id: "p1",
        region: { id: "eu/at", name: "Austria", url: "https://example.org/at.osm.pbf", bounds: [9, 46, 17, 49] as [number, number, number, number] },
        bytes: 500 * 1024 * 1024,
        lastModified: "2025-01-01",
        expiresAt: "2099-01-01",
      },
      selection: {
        snapshot: "s",
        name: "Austria",
        polygon,
        minZoom: 0,
        maxZoom: 12,
        layers: ["water", "roads"],
        labels: { places: true, streets: false, pois: false },
        profiles: ["walking"],
        search: true,
        reverse: false,
        peaks: false,
        featureKinds: [],
        routingPaddingCells: 1,
        maxBytes: 1024 ** 3,
      },
      progress: {
        phase: "compiling",
        stage: "download-pbf",
        stagePercent: 40,
        message: "Downloading regional PBF…",
        completed: 40,
        total: 100,
        readBytes: 200 * 1024 * 1024,
        writtenBytes: 0,
        etaSeconds: 3600,
      },
    } as unknown as PreparationJob;

    const panel = buildProgressPanel(job);
    const panelMeter = (panel as unknown as FakeEl).querySelector("progress")!;
    const stageList = (panel as unknown as FakeEl).querySelector(".build-stage-list")!;
    const updatedJob = {
      ...job,
      progress: {
        ...job.progress,
        stage: "finalizing",
        stagePercent: 90,
        message: "Finalizing Atlas archive…",
        completed: 90,
        total: 100,
        etaSeconds: 120,
      },
    };
    updateProgressPanel(panel, updatedJob);
    expect((panel as unknown as FakeEl).querySelector("progress")).toBe(panelMeter);
    expect((panel as unknown as FakeEl).querySelector(".build-stage-list")).toBe(stageList);
    const metrics = (panel as unknown as FakeEl).querySelector(".build-progress-metrics")!;
    expect(metrics.querySelector("dd")?.textContent).toContain("2 min");
  } finally {
    (globalThis as any).document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 13. compiler-progress.ts formatting & multi-job-type stage pipelines + UX copy
// ---------------------------------------------------------------------------

test("compiler-progress fixes '1 h 60 min' rounding, formats >= 1024 MiB as GiB, and covers all job types", async () => {
  // Never emits "1 h 60 min" or "0 h 60 min"
  expect(approximateDuration(7141)).toBe("2 h");
  expect(approximateDuration(7199)).toBe("2 h");
  expect(approximateDuration(3541)).toBe("1 h");
  expect(approximateDuration(3599)).toBe("1 h");
  expect(approximateDuration(3660)).toBe("1 h 1 min");
  expect(approximateDuration(3600)).toBe("1 h");
  expect(approximateDuration(59)).toBe("less than a minute");

  // GiB formatting for >= 1024 MiB
  expect(formatByteSize(1024 ** 3)).toBe("1.00 GiB");
  expect(formatByteSize(1.5 * 1024 ** 3)).toBe("1.50 GiB");
  expect(formatByteSize(512 * 1024 ** 2)).toBe("512.0 MiB");
  expect(formatByteSize(1023 * 1024 ** 2)).toBe("1023.0 MiB");

  // Stage pipelines across all job types (Geofabrik, imagery, archive, amendment, composition)
  const baseSel = {
    snapshot: "s",
    name: "Test",
    polygon,
    minZoom: 0,
    maxZoom: 12,
    layers: ["water"] as any,
    placeNames: false,
    streetNames: false,
    pois: false,
    profiles: [] as any,
    paddingCells: 0,
    search: false,
    reverse: false,
    peaks: false,
    featureKinds: [] as any,
    maxBytes: 1024 ** 3,
  };
  const prog = {
    phase: "compiling" as const,
    message: "Working",
    completed: 50,
    total: 100,
    readBytes: 0,
    writtenBytes: 0,
  };

  const geoModel = buildProgressModel({
    id: "1",
    name: "Geo",
    createdAt: "",
    state: "running",
    selection: baseSel,
    sourcePlan: {} as any,
    progress: { ...prog, phase: "downloading", stage: "download-pbf", stagePercent: 50 },
  });
  expect(geoModel.stages.length).toBeGreaterThanOrEqual(4);
  expect(geoModel.stages.some((s) => /download/i.test(s.label))).toBe(true);
  expect(geoModel.stages.some((s) => /verify|pack/i.test(s.label))).toBe(true);

  const imgModel = buildProgressModel({
    id: "2",
    name: "Img",
    createdAt: "",
    state: "running",
    selection: baseSel,
    imageImport: {} as any,
    progress: { ...prog, stage: "image-tiles", stagePercent: 50 },
  });
  expect(imgModel.stages.length).toBeGreaterThanOrEqual(3);
  expect(imgModel.stages.some((s) => /imag|tile/i.test(s.label))).toBe(true);

  const archiveModel = buildProgressModel({
    id: "3",
    name: "Archive",
    createdAt: "",
    state: "running",
    selection: baseSel,
    archiveImport: { kind: "atlas", filename: "a.atlas", bytes: 100, sha256: "a".repeat(64) } as any,
    progress: { ...prog, stage: "blocks", stagePercent: 50 },
  });
  expect(archiveModel.stages.some((s) => /checksum|verify/i.test(s.label))).toBe(true);

  const amendModel = buildProgressModel({
    id: "4",
    name: "Amend",
    createdAt: "",
    state: "running",
    selection: baseSel,
    amendment: {} as any,
    progress: { ...prog, phase: "packing", stage: "finalizing", stagePercent: 50 },
  });
  expect(amendModel.stages.some((s) => /amendment/i.test(s.label))).toBe(true);
  expect(amendModel.stages.some((s) => /finalizing/i.test(s.label))).toBe(true);

  // Verify lazy Create preview & SSE controller wiring in Host Console v4 source
  const createSrc = await Bun.file(
    resolve(REPO_ROOT, "apps/host/src/host-create.ts"),
  ).text();
  expect(createSrc).not.toContain("Storage → Source files");
  expect(createSrc).toContain("ensurePreview");
  const hostSrc = await Bun.file(
    resolve(REPO_ROOT, "apps/host/src/host.ts"),
  ).text();
  expect(hostSrc).toContain('if (tab === "create") void builder.ensurePreview();');
  expect(hostSrc).toContain("startAdminEvents");
});

// ---------------------------------------------------------------------------
// 14. Verifier regression tests (work-storage roots, SSE reconnect catch-up,
//     imagery first-open preview, auth-disabled preservation, cancel-during-persist)
// ---------------------------------------------------------------------------

test("checkWorkspace, initializeWorkspace and removeWorkspace honor explicit allowedRoots and mapsDirectory", async () => {
  const dir = await realpath(await mkdtemp("/tmp/atlas-work-roots-reg-"));
  const mapsDir = join(dir, "maps");
  const extraDir = join(dir, "extra-disk");
  const unrelatedRoot = join(dir, "unrelated-allowed");
  await Promise.all(
    [mapsDir, extraDir, unrelatedRoot].map((p) => mkdir(p, { recursive: true })),
  );
  const prevEnv = process.env.ATLAS_ALLOWED_WORK_ROOTS;
  try {
    // Set env to an unrelated root so only explicitRoots permits extraDir
    process.env.ATLAS_ALLOWED_WORK_ROOTS = unrelatedRoot;
    const store = new WorkStorage(mapsDir, [extraDir]);
    await store.save({ policy: "always", path: extraDir, label: "Explicit Disk" });
    const ws = (await store.choose(crypto.randomUUID(), 1024, 0))!;
    expect(ws).toBeTruthy();

    // Without explicitRoots, checkWorkspace rejects extraDir against env
    await expect(checkWorkspace(ws, 0)).rejects.toThrow("ATLAS_ALLOWED_WORK_ROOTS");

    // With mapsDir + explicitRoots forwarded, checkWorkspace, initializeWorkspace, and removeWorkspace pass root validation
    await checkWorkspace(ws, 0, mapsDir, [extraDir]);
    try {
      await initializeWorkspace(ws, mapsDir, [extraDir]);
    } catch (e) {
      // On hosts with < 12 GiB free disk, floor check may fire AFTER allowlist validation passes
      expect(String(e)).not.toContain("ATLAS_ALLOWED_WORK_ROOTS");
    }
    await mkdir(ws.artifacts, { recursive: true });
    await removeWorkspace(ws, mapsDir, [extraDir]);
  } finally {
    if (prevEnv === undefined) delete process.env.ATLAS_ALLOWED_WORK_ROOTS;
    else process.env.ATLAS_ALLOWED_WORK_ROOTS = prevEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test("SSE reconnect catch-up fires even when onopen precedes connected, and after sign-out/sign-in", async () => {
  class MockEventSource {
    static instances: MockEventSource[] = [];
    onopen: ((ev?: any) => void) | null = null;
    onerror: ((ev?: any) => void) | null = null;
    closed = false;
    private handlers = new Map<string, Set<(ev?: any) => void>>();
    constructor(public readonly url: string) {
      MockEventSource.instances.push(this);
    }
    addEventListener(type: string, fn: (ev?: any) => void) {
      let set = this.handlers.get(type);
      if (!set) {
        set = new Set();
        this.handlers.set(type, set);
      }
      set.add(fn);
    }
    emit(type: string, data?: unknown) {
      for (const fn of this.handlers.get(type) ?? []) {
        fn({ data: data === undefined ? "{}" : JSON.stringify(data) });
      }
    }
    close() {
      this.closed = true;
    }
  }

  const prevES = (globalThis as any).EventSource;
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const prevFetch = globalThis.fetch;
  (globalThis as any).EventSource = MockEventSource;
  (globalThis as any).window = { addEventListener: () => {} };
  (globalThis as any).document = { hidden: false };
  globalThis.fetch = (async () =>
    Response.json({ authRequired: false, authenticated: true })) as any;

  let catchups = 0;
  const unsub = onAdminEventsFallback(() => {
    catchups++;
  });
  try {
    MockEventSource.instances = [];
    startAdminEvents();
    const first = MockEventSource.instances[0]!;
    expect(first).toBeTruthy();

    // Initial connect (onopen -> connected): no spurious catch-up on clean boot
    first.onopen?.();
    first.emit("connected");
    expect(catchups).toBe(0);

    // Simulate network drop then reconnect where browser fires onopen BEFORE server's connected event
    first.onerror?.();
    first.onopen?.();
    expect(catchups).toBe(1);
    // Subsequent connected frame in same reconnect does not double-fire
    first.emit("connected");
    expect(catchups).toBe(1);

    // Simulate sign-out (stopAdminEvents) -> sign-in (startAdminEvents) -> reconnect catches up once
    stopAdminEvents();
    expect(first.closed).toBe(true);
    startAdminEvents();
    const second = MockEventSource.instances[1]!;
    second.onopen?.();
    second.emit("connected");
    expect(catchups).toBe(2);

    // Verify imagery initial-open preview, auth-disabled preservation, and updated imports copy
    const [imagerySrc, hostSrc, importsSrc] = await Promise.all([
      Bun.file(resolve(REPO_ROOT, "apps/host/src/host-imagery.ts")).text(),
      Bun.file(resolve(REPO_ROOT, "apps/host/src/host.ts")).text(),
      Bun.file(resolve(REPO_ROOT, "apps/host/src/host-imports.ts")).text(),
    ]);
    expect(imagerySrc).toContain("if (section.open && !preview) void showPreview();");
    expect(hostSrc).toContain("input.dataset.authDisabled");
    expect(importsSrc).not.toContain("one job at a time");
  } finally {
    stopAdminEvents();
    unsub();
    if (prevES === undefined) delete (globalThis as any).EventSource;
    else (globalThis as any).EventSource = prevES;
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test("Preparations.cancel arriving during pre-spawn persist bails out without spawning a worker", async () => {
  const dir = await mkdtemp("/tmp/atlas-cancel-race-");
  const fixture = await pluginFixture();
  const mapPath = join(dir, "base.atlas");
  await Bun.write(mapPath, fixture.bytes);
  const reader = await new AtlasReader(new FileSource(Bun.file(mapPath))).open();
  const readStorageSpy = spyOn(storage, "readStorage").mockResolvedValue({
    availableBytes: 200 * 1024 ** 3,
    totalBytes: 500 * 1024 ** 3,
    checkedAt: new Date().toISOString(),
  });
  const manager = await Preparations.open(
    join(dir, "hosted"),
    mapPath,
    reader.index.manifest,
    adminAccess(),
  );
  const spawnSpy = spyOn(Bun, "spawn");
  const origRename = fsPromises.rename;
  let injectedCancel = false;
  let cancelPromise: Promise<unknown> | undefined;
  const renameSpy = spyOn(fsPromises, "rename").mockImplementation((async (
    from: any,
    to: any,
  ) => {
    const res = await origRename(from, to);
    const dest = String(to);
    if (!injectedCancel && dest.endsWith(".json")) {
      const parsed = await Bun.file(dest).json().catch(() => null);
      if (parsed?.state === "running" && parsed?.id) {
        injectedCancel = true;
        cancelPromise = manager.cancel(parsed.id);
      }
    }
    return res;
  }) as typeof fsPromises.rename);

  try {
    const avail = availability(reader.index.manifest);
    const job = await manager.create({
      snapshot: reader.index.manifest.snapshot,
      name: "cancel-during-persist-race",
      polygon,
      minZoom: reader.index.manifest.minZoom,
      maxZoom: reader.index.manifest.maxZoom,
      layers: avail.layers,
      placeNames: false,
      streetNames: false,
      pois: false,
      profiles: [],
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: avail.featureKinds,
      paddingCells: 0,
      maxBytes: 1024 ** 3,
      allowStorageRisk: true,
    });
    await until(() => injectedCancel, 5000);
    await cancelPromise;
    await until(() => manager.jobs.get(job.id)?.state === "cancelled", 5000);
    expect(spawnSpy).not.toHaveBeenCalled();
  } finally {
    renameSpy.mockRestore();
    spawnSpy.mockRestore();
    readStorageSpy.mockRestore();
    await manager.close();
    reader.dispose();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

