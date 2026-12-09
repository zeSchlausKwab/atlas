import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
} from "nostr-tools/pure";
import {
  toHex,
  type Transport,
  type TransportAddress,
  type TransportContext,
} from "@fips/core";
import { AtlasEngine } from "../packages/operations/src/index";
import { startFipsServer } from "../packages/fips/src/server";
import { FipsClient } from "../packages/fips/src/client";
import {
  mapAnnouncement,
  parseAnnouncement,
  publishAnnouncement,
  relayUrl,
} from "../packages/hashtree/src/discovery";
import { buildTreeIndex, IndexedTree } from "../packages/hashtree/src/build";
import type { MapOffer } from "../packages/format/src/catalog";
import type { LocalPbfInfo } from "../packages/coverage/src/contribute";
import { adminAccess } from "../apps/server/admin-access";
import { corsPolicy, publicCors } from "../apps/server/cors";
import { MapAccessStore } from "../apps/server/map-access";
import {
  MapDiscovery,
  resolveLocalRelayUrl,
  type DiscoveryPeerData,
} from "../apps/server/discovery";
import {
  FipsHosting,
  mapRpcHandler,
  parseHostingSettings,
} from "../apps/server/fips-hosting";
import { HostedLibrary } from "../apps/server/library";
import { Preparations } from "../apps/server/preparations";
import { ArchiveUploads } from "../apps/server/archive-uploads";
import { Federation } from "../apps/server/federation";
import * as storage from "../apps/server/storage";
import { workspaceFixture } from "./helpers/workspace-fixture";
import { pluginFixture } from "./helpers/plugin-fixture";
import { publishedHost } from "./helpers/published-host";
import { localRelay } from "./helpers/nostr-relay";
import { buildBrowserApp } from "../scripts/build-web";

const MAP_A = "11111111-1111-4111-8111-111111111111";
const MAP_B = "22222222-2222-4222-8222-222222222222";
const PEER_PROVIDER = {
  peerId: "02" + "1".repeat(64),
  seedUrls: ["wss://seed.example/fips"],
  servicePort: 39018,
  rpcPort: 39019,
};

function makeNip98Header(
  sk: Uint8Array,
  url: string,
  method = "GET",
  createdAt = Math.floor(Date.now() / 1000),
): string {
  const event = finalizeEvent(
    {
      kind: 27235,
      created_at: createdAt,
      tags: [
        ["u", url],
        ["method", method],
      ],
      content: "",
    },
    sk,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event), "utf8").toString("base64")}`;
}

class MemoryCarrier implements Transport {
  readonly type = "memory";
  readonly mtu = 65535;
  readonly maxFrameBytes = 66000;
  context?: TransportContext;
  identity = "";
  constructor(private peers: Map<string, MemoryCarrier>) {}
  async start(context: TransportContext) {
    this.context = context;
    this.identity = toHex(context.localIdentity.publicKey);
    this.peers.set(this.identity, this);
  }
  async stop() {
    this.peers.delete(this.identity);
    this.context = undefined;
  }
  async connect(address: TransportAddress) {
    if (!this.peers.has(address.addr)) throw new Error("Peer unavailable");
  }
  async send(address: TransportAddress, packet: Uint8Array) {
    const target = this.peers.get(address.addr);
    if (!target?.context) throw new Error("Peer stopped");
    const copy = packet.slice();
    queueMicrotask(() =>
      target.context?.onPacket({
        transportType: this.type,
        remoteAddr: { transport: this.type, addr: this.identity },
        data: copy,
        receivedAtMs: Date.now(),
      }),
    );
  }
}

async function createDiscoveryFixture(options: {
  publishRelay?: NonNullable<
    Parameters<typeof MapDiscovery.open>[3]
  >["publishRelay"];
  adminToken?: string;
} = {}) {
  const dir = await mkdtemp("/tmp/atlas-sovereignty-");
  const a = await workspaceFixture([16.0, 48.0, 16.05, 48.05]);
  const b = await workspaceFixture([15.0, 47.0, 15.05, 47.05], "37");
  const maps = [
    { id: MAP_A, fixture: a },
    { id: MAP_B, fixture: b },
  ].map(({ id, fixture }) => ({
    id,
    path: join(dir, `${id}.atlas`),
    bytes: fixture.bytes,
    fileHash: createHash("sha256").update(fixture.bytes).digest("hex"),
    offer: {
      id,
      url: `/maps/${id}.atlas`,
      api: `/maps/${id}/api`,
      bytes: fixture.bytes.length,
      manifest: fixture.reader.index.manifest,
    } as MapOffer,
  }));
  await Promise.all(maps.map((m) => Bun.write(m.path, m.bytes)));

  const access = adminAccess(
    "",
    "",
    options.adminToken ? { token: options.adminToken } : {},
  );
  const mapAccess = await MapAccessStore.open(
    join(dir, "map-access.json"),
    join(dir, "map-access.secret"),
  );
  const discovery = await MapDiscovery.open(
    join(dir, "hashtree"),
    access,
    () => maps.map(({ id, path, offer }) => ({ id, path, offer })),
    { mapAccess, publishRelay: options.publishRelay },
  );

  return {
    dir,
    maps,
    access,
    mapAccess,
    discovery,
    async close() {
      await discovery.close();
      await mapAccess.close();
      a.reader.dispose();
      b.reader.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function queryNostrWs(url: string, filters: Record<string, unknown>[]) {
  return new Promise<Event[]>((resolve, reject) => {
    const ws = new WebSocket(url);
    const events: Event[] = [];
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out waiting for Nostr EOSE"));
    }, 5000);
    ws.onopen = () => {
      ws.send(JSON.stringify(["REQ", "sub1", ...filters]));
    };
    ws.onmessage = (msg) => {
      const parsed = JSON.parse(String(msg.data));
      if (parsed[0] === "EVENT") events.push(parsed[2] as Event);
      if (parsed[0] === "EOSE") {
        clearTimeout(timer);
        ws.close();
        resolve(events);
      }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
  });
}

test("Blossom URLs & fileHash propagate through FipsHostingSettings, TreeOffer, and signed spatial announcements", async () => {
  // Backwards compatibility: legacy settings without blossomUrls parse with default [].
  const legacy = parseHostingSettings({
    enabled: false,
    httpEnabled: true,
    seedUrls: [],
    relayUrls: [],
  });
  expect(legacy.blossomUrls).toEqual([]);

  // Validation: normalizes trailing slash, allows https & loopback http, rejects non-loopback http.
  const valid = parseHostingSettings({
    enabled: false,
    httpEnabled: true,
    seedUrls: [],
    relayUrls: [],
    blossomUrls: [
      "https://blossom.example/",
      "http://127.0.0.1:24242/",
      "https://blossom.example",
    ],
  });
  expect(valid.blossomUrls).toEqual([
    "https://blossom.example",
    "http://127.0.0.1:24242",
  ]);
  expect(() =>
    parseHostingSettings({
      ...legacy,
      blossomUrls: ["http://blossom.example"],
    }),
  ).toThrow("loopback");

  const f = await createDiscoveryFixture();
  const fipsDir = join(f.dir, "fips");
  let host: FipsHosting | undefined;
  try {
    // Legacy settings.json on disk without blossomUrls still loads cleanly.
    await Bun.write(
      join(fipsDir, "settings.json"),
      JSON.stringify({
        enabled: false,
        httpEnabled: true,
        seedUrls: [],
        relayUrls: [],
      }),
    );
    host = await FipsHosting.open({
      directory: fipsDir,
      origin: "http://127.0.0.1:3100",
      discovery: f.discovery,
      access: f.access,
      mapAccess: f.mapAccess,
      rpc: async () => ({ status: 200, body: {} }),
    });
    expect(host.settings.blossomUrls).toEqual([]);

    await f.discovery.publish(MAP_A, "http://127.0.0.1:3100");
    await f.discovery.settled();

    // Update settings with Blossom mirrors via POST /admin/fips.
    const updateRes = await host.handle(
      new Request("http://127.0.0.1:3100/admin/fips", {
        method: "POST",
        headers: {
          Origin: "http://127.0.0.1:3100",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          enabled: false,
          httpEnabled: true,
          seedUrls: [],
          relayUrls: [],
          blossomUrls: ["https://cdn.blossom.example/", "http://127.0.0.1:24242"],
        }),
      }),
      "127.0.0.1",
    );
    expect(updateRes?.status).toBe(200);
    const statusBody = await updateRes!.json();
    expect(statusBody.settings.blossomUrls).toEqual([
      "https://cdn.blossom.example",
      "http://127.0.0.1:24242",
    ]);

    const published = f.discovery.publishedOffers();
    expect(published).toHaveLength(1);
    const offer = published[0]!;
    expect(offer.hashtree?.fileHash).toBe(f.maps[0]!.fileHash);
    expect(offer.hashtree?.blossom).toEqual([
      "https://cdn.blossom.example",
      "http://127.0.0.1:24242",
    ]);

    // Signed kind: 30064 announcement carries both fileHash/blossom in offer and coarse spatial tags.
    const event = f.discovery.jobs.get(MAP_A)!.event!;
    const parsed = parseAnnouncement(event);
    expect(parsed.offer.hashtree?.fileHash).toBe(f.maps[0]!.fileHash);
    expect(parsed.offer.hashtree?.blossom).toEqual([
      "https://cdn.blossom.example",
      "http://127.0.0.1:24242",
    ]);
    expect(parsed.meta.geohashes.length).toBeGreaterThan(0);
    expect(event.tags.some((t) => t[0] === "bbox")).toBe(true);
    expect(event.tags.some((t) => t[0] === "bytes")).toBe(true);

    // Persisted blossomUrls survive restart.
    await host.close();
    host = await FipsHosting.open({
      directory: fipsDir,
      origin: "http://127.0.0.1:3100",
      discovery: f.discovery,
      access: f.access,
      mapAccess: f.mapAccess,
      rpc: async () => ({ status: 200, body: {} }),
    });
    expect(host.settings.blossomUrls).toEqual([
      "https://cdn.blossom.example",
      "http://127.0.0.1:24242",
    ]);
  } finally {
    await host?.close();
    await f.close();
  }
});

test("private maps hide from public /catalog, /discovery, /nostr; public->private withdraws; Bearer & NIP-98 unlock /catalog and /hashtree", async () => {
  const relayEvents: Event[] = [];
  const f = await createDiscoveryFixture({
    publishRelay: async (_url, event) => {
      relayEvents.push(event);
    },
  });
  let server: Bun.Server<DiscoveryPeerData> | undefined;
  try {
    await f.discovery.setDelivery({
      origin: "http://127.0.0.1:3100",
      httpEnabled: true,
      fips: [PEER_PROVIDER],
      relays: ["wss://relay.fixture.invalid"],
      blossomUrls: ["https://blossom.example"],
    });
    await f.discovery.publish(MAP_A, "http://127.0.0.1:3100");
    await f.discovery.settled();
    await f.discovery.publish(MAP_B, "http://127.0.0.1:3100");
    await f.discovery.settled();
    expect(f.discovery.publishedOffers()).toHaveLength(2);

    // Spin up a lightweight HTTP+WS server exposing /discovery, /catalog, /hashtree, and /nostr.
    server = Bun.serve<DiscoveryPeerData>({
      hostname: "127.0.0.1",
      port: 0,
      websocket: f.discovery.websocket,
      async fetch(req, srv) {
        const path = new URL(req.url).pathname;
        if (path === "/nostr") {
          if (
            srv.upgrade(req, {
              data: { subscriptions: new Map(), remoteAddress: "127.0.0.1" },
            })
          )
            return;
          return new Response(null, { status: 426 });
        }
        if (path === "/catalog" && req.method === "GET") {
          const catalog = f.discovery.authorizedOffers(req, "127.0.0.1");
          return Response.json(
            { maps: catalog.maps },
            { headers: catalog.headers },
          );
        }
        return (
          (await f.discovery.handle(req, "127.0.0.1")) ??
          new Response("Not found", { status: 404 })
        );
      },
    });
    const origin = server.url.origin;
    await f.discovery.setDelivery({
      origin,
      httpEnabled: true,
      fips: [PEER_PROVIDER],
      relays: ["wss://relay.fixture.invalid"],
      blossomUrls: ["https://blossom.example"],
    });

    const rootA = f.discovery.jobs.get(MAP_A)!.offer!.hashtree!.root;
    const rootB = f.discovery.jobs.get(MAP_B)!.offer!.hashtree!.root;

    // Transition MAP_B from public -> private: must immediately emit kind: 5 withdrawal!
    const relayBefore = relayEvents.length;
    await f.mapAccess.setVisibility(MAP_B, "private");
    await Bun.sleep(20);

    // Verify kind: 5 withdrawal persisted and sent to relays.
    const withdrawals = JSON.parse(
      await readFile(join(f.dir, "hashtree", "withdrawals.json"), "utf8"),
    ) as Event[];
    expect(withdrawals.some((w) => w.kind === 5 && verifyEvent(w))).toBe(true);
    expect(
      withdrawals.some((w) =>
        w.tags.some(
          (t) => t[0] === "a" && t[1] === `30064:${f.discovery.pubkey}:atlas/${MAP_B}`,
        ),
      ),
    ).toBe(true);
    expect(
      relayEvents
        .slice(relayBefore)
        .some(
          (e) =>
            e.kind === 5 &&
            e.tags.some(
              (t) =>
                t[0] === "a" &&
                t[1] === `30064:${f.discovery.pubkey}:atlas/${MAP_B}`,
            ),
        ),
    ).toBe(true);

    // Public publishedOffers, /discovery, /nostr, and anonymous /catalog MUST exclude MAP_B.
    expect(f.discovery.publishedOffers().map((m) => m.id)).toEqual([MAP_A]);
    const discoveryJson = await (await fetch(`${origin}/discovery`)).json();
    expect(discoveryJson.publications).toHaveLength(1);
    expect(parseAnnouncement(discoveryJson.publications[0]).offer.id).toBe(MAP_A);

    const wsEvents = await queryNostrWs(`${origin.replace("http", "ws")}/nostr`, [
      { kinds: [30064, 5] },
    ]);
    const wsMapIds = wsEvents
      .filter((e) => e.kind === 30064)
      .map((e) => parseAnnouncement(e).offer.id);
    expect(wsMapIds).toEqual([MAP_A]);
    expect(wsEvents.some((e) => e.kind === 5)).toBe(true);

    // Admin offerForAdmin still provides full live Hashtree/FIPS/Blossom offer for private Invite Descriptors!
    const adminOfferB = f.discovery.offerForAdmin(MAP_B);
    expect(adminOfferB?.id).toBe(MAP_B);
    expect(adminOfferB?.hashtree?.root).toBe(rootB);
    expect(adminOfferB?.hashtree?.fileHash).toBe(f.maps[1]!.fileHash);
    expect(adminOfferB?.hashtree?.fips).toEqual([PEER_PROVIDER]);
    expect(adminOfferB?.hashtree?.blossom).toEqual(["https://blossom.example"]);

    // MapAccessStore.handleAdmin invite endpoint receives live private offer via offerForAdmin.
    const inviteRes = await f.mapAccess.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_B}/access/invite`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ mintTokenLabel: "Invite Test" }),
      }),
      "127.0.0.1",
      f.access,
      (id) => f.discovery.offerForAdmin(id),
    );
    expect(inviteRes?.status).toBe(200);
    const inviteDescriptor = await inviteRes!.json();
    expect(inviteDescriptor.kind).toBe("atlas-private-invite");
    expect(inviteDescriptor.offer.hashtree.root).toBe(rootB);
    expect(inviteDescriptor.offer.hashtree.fileHash).toBe(f.maps[1]!.fileHash);
    expect(inviteDescriptor.offer.hashtree.blossom).toEqual([
      "https://blossom.example",
    ]);
    expect(inviteDescriptor.token).toMatch(/^atlas_tok_/);

    // Anonymous /catalog hides MAP_B even on localhost!
    const anonCatalog = await fetch(`${origin}/catalog`);
    expect(anonCatalog.status).toBe(200);
    expect((await anonCatalog.json()).maps.map((m: MapOffer) => m.id)).toEqual([
      MAP_A,
    ]);

    // Mint Bearer token & allowlist a Nostr pubkey for MAP_B.
    const { token } = await f.mapAccess.mintToken(MAP_B, "Customer A");
    const allowedSk = generateSecretKey();
    const allowedPk = getPublicKey(allowedSk);
    const otherSk = generateSecretKey();
    await f.mapAccess.setAllowedPubkeys(MAP_B, [allowedPk]);

    // Wrong Bearer token on /catalog still hides MAP_B and sets private headers.
    const wrongCatalog = await fetch(`${origin}/catalog`, {
      headers: { Authorization: "Bearer atlas_tok_wrong" },
    });
    expect(wrongCatalog.headers.get("Cache-Control")).toBe("private, no-store");
    expect(wrongCatalog.headers.get("Vary")).toContain("Authorization");
    expect((await wrongCatalog.json()).maps.map((m: MapOffer) => m.id)).toEqual([
      MAP_A,
    ]);

    // Valid Bearer token on /catalog includes MAP_B with Cache-Control: private, no-store.
    const bearerCatalog = await fetch(`${origin}/catalog`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(bearerCatalog.status).toBe(200);
    expect(bearerCatalog.headers.get("Cache-Control")).toBe("private, no-store");
    expect(bearerCatalog.headers.get("Vary")).toContain("Authorization");
    const bearerIds = (await bearerCatalog.json()).maps
      .map((m: MapOffer) => m.id)
      .sort();
    expect(bearerIds).toEqual([MAP_A, MAP_B]);

    // Valid NIP-98 on /catalog includes MAP_B with Cache-Control: private, no-store.
    const catalogUrl = `${origin}/catalog`;
    const nip98Catalog = await fetch(catalogUrl, {
      headers: { Authorization: makeNip98Header(allowedSk, catalogUrl, "GET") },
    });
    expect(nip98Catalog.status).toBe(200);
    expect(nip98Catalog.headers.get("Cache-Control")).toBe("private, no-store");
    expect(nip98Catalog.headers.get("Vary")).toContain("Authorization");
    expect(
      (await nip98Catalog.json()).maps.map((m: MapOffer) => m.id).sort(),
    ).toEqual([MAP_A, MAP_B]);

    // /hashtree/:root/:hash gating:
    // Public MAP_A stays public, immutable.
    const pubBlobRes = await fetch(`${origin}/hashtree/${rootA}/${rootA}`);
    expect(pubBlobRes.status).toBe(200);
    expect(pubBlobRes.headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, immutable",
    );

    // Private MAP_B without auth -> 401 with WWW-Authenticate: Bearer, Nostr.
    const blobUrlB = `${origin}/hashtree/${rootB}/${rootB}`;
    const unauthBlob = await fetch(blobUrlB);
    expect(unauthBlob.status).toBe(401);
    expect(unauthBlob.headers.get("WWW-Authenticate")).toBe("Bearer, Nostr");
    expect(unauthBlob.headers.get("Cache-Control")).toBe("private, no-store");

    // Private MAP_B with wrong Bearer or unallowlisted NIP-98 -> 404.
    const wrongBearerBlob = await fetch(blobUrlB, {
      headers: { Authorization: "Bearer atlas_tok_invalid" },
    });
    expect(wrongBearerBlob.status).toBe(404);
    expect(wrongBearerBlob.headers.get("Cache-Control")).toBe("private, no-store");

    const wrongNip98Blob = await fetch(blobUrlB, {
      headers: { Authorization: makeNip98Header(otherSk, blobUrlB, "GET") },
    });
    expect(wrongNip98Blob.status).toBe(404);

    // Private MAP_B with valid Bearer -> 200 with private, no-store (NEVER public, immutable!).
    const okBearerBlob = await fetch(blobUrlB, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okBearerBlob.status).toBe(200);
    expect(okBearerBlob.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okBearerBlob.headers.get("Vary")).toContain("Authorization");
    expect((await okBearerBlob.arrayBuffer()).byteLength).toBeGreaterThan(0);

    // Private MAP_B with valid NIP-98 -> 200 with private, no-store.
    const okNip98Blob = await fetch(blobUrlB, {
      headers: { Authorization: makeNip98Header(allowedSk, blobUrlB, "GET") },
    });
    expect(okNip98Blob.status).toBe(200);
    expect(okNip98Blob.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okNip98Blob.headers.get("Vary")).toContain("Authorization");
    expect((await okNip98Blob.arrayBuffer()).byteLength).toBeGreaterThan(0);

    // Switching MAP_B back private -> public immediately re-announces kind: 30064.
    await f.mapAccess.setVisibility(MAP_B, "public");
    expect(f.discovery.publishedOffers().map((m) => m.id).sort()).toEqual([
      MAP_A,
      MAP_B,
    ]);
  } finally {
    server?.stop(true);
    await f.close();
  }
});

test("HostedLibrary gates private /maps/:id.atlas and /maps/:id/api/* with Bearer, NIP-98, admin & FIPS bypass, and private headers", async () => {
  const dir = await mkdtemp("/tmp/atlas-lib-private-");
  const fixture = await workspaceFixture();
  const mapPath = join(dir, "fixture.atlas");
  await Bun.write(mapPath, fixture.bytes);

  const preparations = await Preparations.open(
    join(dir, "hosted"),
    mapPath,
    fixture.reader.index.manifest,
  );
  // Register a ready hosted map job inside Preparations.
  const mapId = MAP_B;
  await Bun.write(preparations.path(mapId), fixture.bytes);
  preparations.jobs.set(mapId, {
    id: mapId,
    name: "Private Hosted Map",
    createdAt: new Date().toISOString(),
    state: "ready",
    served: true,
    size: fixture.bytes.length,
    manifest: fixture.reader.index.manifest,
    selection: {} as any,
    progress: {
      phase: "packing",
      message: "Ready",
      completed: 1,
      total: 1,
      unit: "stages",
      readBytes: 0,
      writtenBytes: fixture.bytes.length,
    },
  });

  const mapAccess = await MapAccessStore.open(
    join(dir, "map-access.json"),
    join(dir, "map-access.secret"),
  );
  const adminToken = "super-admin-token";
  const authAdmin = adminAccess("", "", { token: adminToken });
  const localNoAuthAdmin = adminAccess();
  const library = new HostedLibrary(
    preparations,
    (reader) => new AtlasEngine(reader),
    undefined,
    mapAccess,
    localNoAuthAdmin,
  );
  const authLibrary = new HostedLibrary(
    preparations,
    (reader) => new AtlasEngine(reader),
    undefined,
    mapAccess,
    authAdmin,
  );

  try {
    const atlasUrl = `http://127.0.0.1:3100/maps/${mapId}.atlas`;
    const apiUrl = `http://127.0.0.1:3100/maps/${mapId}/api/capabilities`;

    // While public, anonymous reads work.
    expect(
      (await library.handle(new Request(atlasUrl), { remoteAddress: "127.0.0.1" }))
        ?.status,
    ).toBe(200);
    expect(
      (await library.handle(new Request(apiUrl), { remoteAddress: "127.0.0.1" }))
        ?.status,
    ).toBe(200);

    // Mark private and configure Bearer + NIP-98 allowlist.
    await mapAccess.setVisibility(mapId, "private");
    const { token } = await mapAccess.mintToken(mapId, "Field Client");
    const allowedSk = generateSecretKey();
    const otherSk = generateSecretKey();
    await mapAccess.setAllowedPubkeys(mapId, [getPublicKey(allowedSk)]);

    // Anonymous requests on localhost (even without ATLAS_ADMIN_TOKEN) -> 401 + WWW-Authenticate.
    for (const url of [atlasUrl, apiUrl]) {
      const unauth = await library.handle(new Request(url), {
        remoteAddress: "127.0.0.1",
      });
      expect(unauth?.status).toBe(401);
      expect(unauth?.headers.get("WWW-Authenticate")).toBe("Bearer, Nostr");
      expect(unauth?.headers.get("Cache-Control")).toBe("private, no-store");
      expect(unauth?.headers.get("Vary")).toContain("Authorization");
    }

    // Wrong Bearer and unallowlisted NIP-98 -> 403.
    for (const url of [atlasUrl, apiUrl]) {
      const badBearer = await library.handle(
        new Request(url, { headers: { Authorization: "Bearer atlas_tok_bad" } }),
        { remoteAddress: "203.0.113.5" },
      );
      expect(badBearer?.status).toBe(403);
      expect(badBearer?.headers.get("Cache-Control")).toBe("private, no-store");

      const badNip98 = await library.handle(
        new Request(url, {
          headers: { Authorization: makeNip98Header(otherSk, url, "GET") },
        }),
        { remoteAddress: "203.0.113.5" },
      );
      expect(badNip98?.status).toBe(403);
    }

    // Valid Bearer succeeds on .atlas (including Range 206) and /api/capabilities with private headers.
    const okAtlasBearer = await library.handle(
      new Request(atlasUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Range: "bytes=0-31",
        },
      }),
      { remoteAddress: "203.0.113.5" },
    );
    expect(okAtlasBearer?.status).toBe(206);
    expect(okAtlasBearer?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okAtlasBearer?.headers.get("Vary")).toContain("Authorization");
    expect((await okAtlasBearer!.arrayBuffer()).byteLength).toBe(32);

    const okApiBearer = await library.handle(
      new Request(apiUrl, { headers: { Authorization: `Bearer ${token}` } }),
      { remoteAddress: "203.0.113.5" },
    );
    expect(okApiBearer?.status).toBe(200);
    expect(okApiBearer?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okApiBearer?.headers.get("Vary")).toContain("Authorization");
    const caps = await okApiBearer!.json();
    expect(caps.snapshot).toBe(fixture.reader.index.manifest.snapshot);

    // Valid NIP-98 succeeds on .atlas and /api/capabilities with private headers.
    const okAtlasNip98 = await library.handle(
      new Request(atlasUrl, {
        headers: { Authorization: makeNip98Header(allowedSk, atlasUrl, "GET") },
      }),
      { remoteAddress: "203.0.113.5" },
    );
    expect(okAtlasNip98?.status).toBe(200);
    expect(okAtlasNip98?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okAtlasNip98?.headers.get("Vary")).toContain("Authorization");

    const okApiNip98 = await library.handle(
      new Request(apiUrl, {
        headers: { Authorization: makeNip98Header(allowedSk, apiUrl, "GET") },
      }),
      { remoteAddress: "203.0.113.5" },
    );
    expect(okApiNip98?.status).toBe(200);
    expect(okApiNip98?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okApiNip98?.headers.get("Vary")).toContain("Authorization");

    // Internal /admin/maps/ bypass and already-authorized fips:<peer> bypass succeed with private headers.
    const adminBypass = await library.handle(new Request(atlasUrl), {
      cors: false,
      remoteAddress: "127.0.0.1",
      internalAdmin: true,
    });
    expect(adminBypass?.status).toBe(200);
    expect(adminBypass?.headers.get("Cache-Control")).toBe("private, no-store");

    const fipsBypass = await library.handle(new Request(apiUrl), {
      remoteAddress: `fips:${PEER_PROVIDER.peerId}`,
    });
    expect(fipsBypass?.status).toBe(200);
    expect(fipsBypass?.headers.get("Cache-Control")).toBe("private, no-store");

    // When admin auth IS configured (authRequired === true), valid admin Bearer is also allowed.
    const explicitAdminOk = await authLibrary.handle(
      new Request(apiUrl, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      { remoteAddress: "127.0.0.1" },
    );
    expect(explicitAdminOk?.status).toBe(200);
    expect(explicitAdminOk?.headers.get("Cache-Control")).toBe("private, no-store");
  } finally {
    await library.close();
    await authLibrary.close();
    await preparations.close();
    await mapAccess.close();
    fixture.reader.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("FIPS getBlob(hash, peer) & mapRpcHandler allow allowlisted peers on private maps and deny non-allowlisted peers while serving public maps", async () => {
  const f = await createDiscoveryFixture();
  const peers = new Map<string, MemoryCarrier>();
  let server: Awaited<ReturnType<typeof startFipsServer>> | undefined;
  let allowedClient: FipsClient | undefined;
  let deniedClient: FipsClient | undefined;
  try {
    await f.discovery.setDelivery({
      origin: "http://127.0.0.1:3100",
      httpEnabled: false,
      fips: [PEER_PROVIDER],
      relays: [],
    });
    await f.discovery.publish(MAP_A, "http://127.0.0.1:3100");
    await f.discovery.settled();
    await f.discovery.publish(MAP_B, "http://127.0.0.1:3100");
    await f.discovery.settled();

    const rootA = f.discovery.jobs.get(MAP_A)!.offer!.hashtree!.root;
    const rootB = f.discovery.jobs.get(MAP_B)!.offer!.hashtree!.root;
    await f.mapAccess.setVisibility(MAP_B, "private");

    // Direct discovery.getBlob: omitted peerId serves public only, never private!
    expect(await f.discovery.getBlob(rootA)).not.toBeNull();
    expect(await f.discovery.getBlob(rootB)).toBeNull();

    const seenRpcPeers: Array<{ url: string; remoteAddress?: string }> = [];
    const rpcHandler = mapRpcHandler(
      f.discovery,
      async (request, remoteAddress) => {
        seenRpcPeers.push({ url: request.url, remoteAddress });
        return Response.json({ ok: true, path: new URL(request.url).pathname });
      },
      f.mapAccess,
    );

    server = await startFipsServer({
      keyPath: join(f.dir, "fips-server.key"),
      seedUrls: [],
      transports: [new MemoryCarrier(peers)],
      getBlob: (hash, peer) => f.discovery.getBlob(hash, peer),
      rpc: rpcHandler,
    });

    const allowedCarrier = new MemoryCarrier(peers);
    const deniedCarrier = new MemoryCarrier(peers);
    allowedClient = new FipsClient({
      transports: () => [allowedCarrier],
      bootstrap: [{ transport: "memory", addr: server.peerId }],
      timeoutMs: 3000,
    });
    deniedClient = new FipsClient({
      transports: () => [deniedCarrier],
      bootstrap: [{ transport: "memory", addr: server.peerId }],
      timeoutMs: 3000,
    });
    const provider = {
      peerId: server.peerId,
      seedUrls: ["wss://fixture.invalid/fips"],
      servicePort: 39018,
      rpcPort: 39019,
    };

    // Both clients can read public MAP_A blobs & RPC.
    expect(await allowedClient.fetchBlob(rootA, [provider])).not.toBeNull();
    expect(await deniedClient.fetchBlob(rootA, [provider])).not.toBeNull();
    expect(
      (
        await deniedClient.request(provider, {
          root: rootA,
          path: "capabilities",
          method: "GET",
        })
      ).status,
    ).toBe(200);

    const allowedPeerId = allowedCarrier.identity;
    const deniedPeerId = deniedCarrier.identity;
    expect(allowedPeerId).toMatch(/^(02|03)[a-f0-9]{64}$/);
    expect(deniedPeerId).not.toBe(allowedPeerId);

    // Before allowlisting: both peers denied private MAP_B blobs and RPC.
    expect(await allowedClient.fetchBlob(rootB, [provider])).toBeNull();
    expect(await deniedClient.fetchBlob(rootB, [provider])).toBeNull();
    expect(
      (
        await allowedClient.request(provider, {
          root: rootB,
          path: "capabilities",
          method: "GET",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await deniedClient.request(provider, {
          root: rootB,
          path: "capabilities",
          method: "GET",
        })
      ).status,
    ).toBe(404);

    // Allowlist allowedClient via its 64-hex x-only key (verifying compressed <-> x-only match!).
    await f.mapAccess.setAllowedPubkeys(MAP_B, [allowedPeerId.slice(2)]);

    // Allowlisted peer succeeds on private MAP_B blob & RPC; non-allowlisted peer stays denied!
    expect(await allowedClient.fetchBlob(rootB, [provider])).not.toBeNull();
    expect(await deniedClient.fetchBlob(rootB, [provider])).toBeNull();

    const allowedRpc = await allowedClient.request(provider, {
      root: rootB,
      path: "capabilities",
      method: "GET",
    });
    expect(allowedRpc.status).toBe(200);
    expect((allowedRpc.body as { ok: boolean }).ok).toBe(true);
    expect(
      seenRpcPeers.some(
        (e) =>
          e.url.includes(`/maps/${MAP_B}/api/capabilities`) &&
          e.remoteAddress === `fips:${allowedPeerId}`,
      ),
    ).toBe(true);

    const deniedRpc = await deniedClient.request(provider, {
      root: rootB,
      path: "capabilities",
      method: "GET",
    });
    expect(deniedRpc.status).toBe(404);
    expect(deniedRpc.body).toEqual({ error: "Map is not published" });

    // Public MAP_A still works for deniedClient.
    expect(await deniedClient.fetchBlob(rootA, [provider])).not.toBeNull();
  } finally {
    await allowedClient?.stop();
    await deniedClient?.stop();
    await server?.stop();
    await f.close();
  }
}, 20000);

test("POST /admin/federation/contribute plans a 90 GB volunteer budget with freeDiskBytes, localPbfs, and community relays", async () => {
  const dir = await mkdtemp("/tmp/atlas-fed-contribute-");
  const fixture = await pluginFixture();
  const path = join(dir, "source.atlas");
  await Bun.write(path, fixture.bytes);
  const manager = await Preparations.open(
    join(dir, "hosted"),
    path,
    fixture.reader.index.manifest,
  );
  const uploads = await ArchiveUploads.open(join(dir, "uploads"), manager);
  const host = await publishedHost(path, join(dir, "publisher"));
  const relay = localRelay();

  // Build a community announcement on localRelay from an independent unpinned publisher.
  const commIndexPath = join(dir, "community.sqlite");
  await buildTreeIndex(path, commIndexPath);
  const commIndex = IndexedTree.open(commIndexPath);
  const commKey = generateSecretKey();
  const commOffer: MapOffer = {
    id: "community-alpine",
    url: `htree://${commIndex.info.root}`,
    bytes: fixture.bytes.length,
    manifest: {
      ...fixture.reader.index.manifest,
      name: "Community Alpine Chunk",
      bounds: [11.0, 47.0, 12.0, 47.6],
    },
    hashtree: {
      version: 1,
      root: commIndex.info.root,
      bytes: commIndex.info.bytes,
      chunkBytes: commIndex.info.chunkBytes,
      fileHash: commIndex.info.fileHash,
      providers: [],
      fips: [PEER_PROVIDER],
    },
  };
  await publishAnnouncement(relay.url, mapAnnouncement(commOffer, commKey));
  const globalKey = generateSecretKey();
  const globalOffer: MapOffer = {
    ...commOffer,
    id: "community-world-overview",
    manifest: {
      ...commOffer.manifest,
      name: "Community World Overview",
      bounds: [-180, -85, 180, 85],
    },
  };
  await publishAnnouncement(relay.url, mapAnnouncement(globalOffer, globalKey));

  const mockPbfs: LocalPbfInfo[] = [
    {
      id: "europe-latest",
      kind: "europe",
      name: "OSM Europe PBF",
      sha256: "e".repeat(64),
      bytes: 31 * 1024 ** 3,
      sourceDate: "2026-11-20",
    },
  ];
  const spaceSpy = spyOn(storage, "readStorage").mockResolvedValue({
    availableBytes: 250 * 1024 ** 3,
    totalBytes: 500 * 1024 ** 3,
    checkedAt: new Date().toISOString(),
  });

  let federation = await Federation.open(
    join(dir, "federation"),
    adminAccess(),
    () => [],
    uploads,
    {
      allowPrivatePeers: true,
      localPbfs: () => mockPbfs,
      storageDir: dir,
      defaultRelays: () => [relay.url],
    },
  );
  const call = (action: string, body?: unknown) =>
    federation.handle(
      new Request("http://localhost/admin/federation" + action, {
        method: body === undefined ? "GET" : "POST",
        headers: { Origin: "http://localhost" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      "127.0.0.1",
    );

  try {
    // Initial view exposes community defaults (always-on by default) & freeDiskBytes.
    const initialView = await (await call("")).json();
    expect(initialView.community).toEqual({
      enabled: true,
      relays: [relay.url],
      count: 0,
    });
    expect(initialView.freeDiskBytes).toBe(250 * 1024 ** 3);

    // Add trusted peer and settle.
    expect((await call("/peer", { url: host.origin })).status).toBe(200);
    await federation.settled();

    // Reject invalid community relay settings (>4 or non-ws).
    expect(
      (
        await call("/community-relays", {
          enabled: true,
          relays: ["https://not-a-relay.example"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("/community-relays", {
          enabled: true,
          relays: [
            "wss://r1.example",
            "wss://r2.example",
            "wss://r3.example",
            "wss://r4.example",
            "wss://r5.example",
          ],
        })
      ).status,
    ).toBe(400);

    // Enable community relays with localRelay and verify persistence + bounded scan (both regional & global).
    const normalizedRelay = relayUrl(relay.url);
    const enabledRes = await call("/community-relays", {
      enabled: true,
      relays: [relay.url],
    });
    expect(enabledRes.status).toBe(200);
    await federation.settled();
    const afterCommunity = federation.view();
    expect(afterCommunity.community.enabled).toBe(true);
    expect(afterCommunity.community.relays).toEqual([normalizedRelay]);
    expect(afterCommunity.community.count).toBe(2);
    // Trusted sources list remains strictly distinct from unpinned community offers!
    expect(afterCommunity.sources).toHaveLength(1);
    expect(afterCommunity.sources[0]!.publisher).toBe(host.pubkey);

    // Restart Federation and confirm community-relays.json persisted.
    await federation.close();
    federation = await Federation.open(
      join(dir, "federation"),
      adminAccess(),
      () => [],
      uploads,
      {
        allowPrivatePeers: true,
        localPbfs: () => mockPbfs,
        storageDir: dir,
        defaultRelays: () => [relay.url],
      },
    );
    expect(federation.view().community.enabled).toBe(true);
    expect(federation.view().community.relays).toEqual([normalizedRelay]);
    federation.refresh();
    await federation.settled();
    expect(federation.view().community.count).toBe(2);

    // Run 90 GB volunteer contribution planner.
    const contribRes = await call("/contribute", {
      budgetGb: 90,
      strategy: "balanced",
      preset: "navigation",
      scope: "europe",
      includeCommunity: true,
    });
    expect(contribRes.status).toBe(200);
    const body = await contribRes.json();
    expect(body.freeDiskBytes).toBe(250 * 1024 ** 3);
    expect(body.localPbfs).toEqual(mockPbfs);
    expect(body.communityEnabled).toBe(true);
    expect(body.communityRelays).toEqual([normalizedRelay]);
    expect(body.plan.version).toBe(1);
    expect(body.plan.budgetBytes).toBe(90 * 1024 ** 3);
    expect(body.plan.effectiveBudgetBytes).toBe(90 * 1024 ** 3);
    expect(body.plan.strategy).toBe("balanced");
    expect(body.plan.preset).toBe("navigation");
    expect(body.plan.summary.allocatedBytes).toBeGreaterThan(0);
    expect(body.plan.summary.allocatedBytes).toBeLessThanOrEqual(90 * 1024 ** 3);
    expect(body.plan.heatmap.type).toBe("FeatureCollection");
    expect(body.plan.heatmap.features.length).toBeGreaterThan(0);
    const buildActions = body.plan.actions.filter(
      (a: { kind: string }) => a.kind === "build",
    );
    expect(buildActions.length).toBeGreaterThan(0);
    expect(buildActions[0].readyToBuild).toBe(true);
    expect(buildActions[0].matchedPbfId).toBe("europe-latest");
  } finally {
    await federation.close();
    await manager.close();
    await host.close();
    commIndex.close();
    relay.close();
    spaceSpy.mockRestore();
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

test("live apps/server/index.ts wires /host-config.json blossom, /admin/maps/access, private gating, invite descriptors, and /admin/federation/contribute", async () => {
  const dir = await mkdtemp("/tmp/atlas-live-sovereignty-");
  const fixture = await pluginFixture();
  const atlasPath = join(dir, "demo.atlas");
  await Bun.write(atlasPath, fixture.bytes);
  const expectedFileHash = createHash("sha256")
    .update(fixture.bytes)
    .digest("hex");
  fixture.engine.destroy();
  await buildBrowserApp("host");

  const proc = Bun.spawn([process.execPath, "apps/server/index.ts"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      ATLAS_FILE: atlasPath,
      ATLAS_DATA_DIR: dir,
      ATLAS_HOST_POLICY: join(dir, "policy.json"),
      ATLAS_CVM_SECRET: "",
      ATLAS_FIPS_ENABLED: "0",
      ATLAS_HTTP_DELIVERY: "1",
      ATLAS_DISCOVERY_RELAYS: "",
      ATLAS_BLOSSOM_URLS: "https://blossom.example/",
      ATLAS_CORS_ORIGINS: "*",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(proc.stderr as ReadableStream).text();

  try {
    const origin = await Promise.race([
      (async () => {
        let out = "";
        const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) throw new Error(`Server exited early: ${await stderr}`);
            out += new TextDecoder().decode(value);
            const match = out.match(/ATLAS server → (http:\/\/127\.0\.0\.1:\d+)/);
            if (match) return match[1]!;
          }
        } finally {
          reader.releaseLock();
        }
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out starting server")), 15000),
      ),
    ]);

    // 1. /host-config.json exposes delivery.blossom.
    const hostCfg = await (await fetch(`${origin}/host-config.json`)).json();
    expect(hostCfg.delivery).toEqual({
      fips: false,
      http: true,
      blossom: ["https://blossom.example"],
    });

    // Wait for automatic Hashtree publication of the base "demo" map.
    let publishedDemo: MapOffer | undefined;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cat = await (await fetch(`${origin}/catalog`)).json();
      publishedDemo = cat.maps.find((m: MapOffer) => m.id === "demo");
      if (publishedDemo) break;
      await Bun.sleep(50);
    }
    expect(publishedDemo).toBeDefined();
    expect(publishedDemo!.hashtree?.fileHash).toBe(expectedFileHash);
    expect(publishedDemo!.hashtree?.blossom).toEqual([
      "https://blossom.example",
    ]);
    const demoRoot = publishedDemo!.hashtree!.root;

    // 2. Batch GET /admin/maps/access returns sanitized policy for demo.
    const batchBefore = await (
      await fetch(`${origin}/admin/maps/access`)
    ).json();
    expect(batchBefore.policies.demo).toEqual({
      visibility: "public",
      allowedPubkeys: [],
      tokens: [],
    });

    // 3. Switch demo -> private via /admin/maps/demo/access and mint an invite descriptor.
    const setPriv = await fetch(`${origin}/admin/maps/demo/access`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(setPriv.status).toBe(200);

    const inviteRes = await fetch(`${origin}/admin/maps/demo/access/invite`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ mintTokenLabel: "Live Client" }),
    });
    expect(inviteRes.status).toBe(200);
    const invite = await inviteRes.json();
    expect(invite.kind).toBe("atlas-private-invite");
    expect(invite.offer.hashtree.root).toBe(demoRoot);
    expect(invite.offer.hashtree.fileHash).toBe(expectedFileHash);
    expect(invite.offer.hashtree.blossom).toEqual(["https://blossom.example"]);
    expect(invite.token).toMatch(/^atlas_tok_/);

    // 4. Anonymous /catalog, /discovery, /maps/demo.atlas, /api/capabilities, /hashtree/:root/:root exclude/deny demo.
    expect((await (await fetch(`${origin}/catalog`)).json()).maps).toEqual([]);
    expect(
      (await (await fetch(`${origin}/discovery`)).json()).publications,
    ).toEqual([]);
    for (const url of [
      `${origin}/maps/demo.atlas`,
      `${origin}/api/capabilities`,
      `${origin}/hashtree/${demoRoot}/${demoRoot}`,
    ]) {
      const res = await fetch(url);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe("Bearer, Nostr");
    }

    // 5. Authorized Bearer token unlocks /catalog, /maps/demo.atlas, /api/capabilities, /hashtree/:root/:root with private headers.
    const authHeaders = { Authorization: `Bearer ${invite.token}` };
    const authCat = await fetch(`${origin}/catalog`, { headers: authHeaders });
    expect(authCat.status).toBe(200);
    expect(authCat.headers.get("Cache-Control")).toBe("private, no-store");
    expect(authCat.headers.get("Vary")).toContain("Authorization");
    expect((await authCat.json()).maps.map((m: MapOffer) => m.id)).toEqual([
      "demo",
    ]);

    for (const url of [
      `${origin}/maps/demo.atlas`,
      `${origin}/api/capabilities`,
      `${origin}/hashtree/${demoRoot}/${demoRoot}`,
    ]) {
      const res = await fetch(url, { headers: authHeaders });
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("Vary")).toContain("Authorization");
    }

    // Admin preview routes /admin/maps/demo.atlas and /admin/maps/demo/api/capabilities also enforce private headers.
    for (const url of [
      `${origin}/admin/maps/demo.atlas`,
      `${origin}/admin/maps/demo/api/capabilities`,
    ]) {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("Vary")).toContain("Authorization");
    }

    // 6. POST /admin/federation/contribute returns a valid 90 GB plan with freeDiskBytes.
    const contribRes = await fetch(`${origin}/admin/federation/contribute`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        budgetGb: 90,
        strategy: "balanced",
        preset: "navigation",
        scope: "europe",
      }),
    });
    expect(contribRes.status).toBe(200);
    const contrib = await contribRes.json();
    expect(contrib.plan.version).toBe(1);
    expect(contrib.plan.budgetBytes).toBe(90 * 1024 ** 3);
    expect(typeof contrib.freeDiskBytes).toBe("number");
    expect(Array.isArray(contrib.localPbfs)).toBe(true);
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("Federation SSRF guard rejects remote offers advertising loopback Blossom URLs when allowPrivatePeers is false", async () => {
  const dir = await mkdtemp("/tmp/atlas-blossom-ssrf-");
  const fixture = await pluginFixture();
  const path = join(dir, "source.atlas");
  await Bun.write(path, fixture.bytes);
  const indexPath = join(dir, "idx.sqlite");
  await buildTreeIndex(path, indexPath);
  const index = IndexedTree.open(indexPath);

  let loopbackHits = 0;
  const victimBlossom = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      loopbackHits++;
      return new Response("secret internal metadata", { status: 200 });
    },
  });

  const publisherKey = generateSecretKey();
  const publisherPubkey = getPublicKey(publisherKey);
  const maliciousOffer: MapOffer = {
    id: "ssrf-blossom-map",
    url: `htree://${index.info.root}`,
    bytes: index.info.bytes,
    manifest: fixture.reader.index.manifest,
    hashtree: {
      version: 1,
      root: index.info.root,
      bytes: index.info.bytes,
      chunkBytes: index.info.chunkBytes,
      fileHash: index.info.fileHash,
      providers: [],
      blossom: [victimBlossom.url.origin],
    },
  };
  const signedEvent = mapAnnouncement(maliciousOffer, publisherKey);

  // Mock fetch for the public discovery endpoint so Federation (allowPrivatePeers: false) ingests the malicious offer.
  const origFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (urlStr === "https://remote-peer.example/discovery") {
      return Promise.resolve(
        Response.json({
          pubkey: publisherPubkey,
          publications: [signedEvent],
        }),
      );
    }
    return origFetch(input, init);
  }) as typeof fetch);

  const manager = await Preparations.open(
    join(dir, "hosted"),
    path,
    fixture.reader.index.manifest,
  );
  const uploads = await ArchiveUploads.open(join(dir, "uploads"), manager);
  const federation = await Federation.open(
    join(dir, "federation"),
    adminAccess(),
    () => [],
    uploads,
    {
      allowPrivatePeers: false,
      resolveHost: async (hostname) => {
        if (hostname === "remote-peer.example") return ["93.184.216.34"];
        return ["127.0.0.1"];
      },
    },
  );

  try {
    const addRes = await federation.handle(
      new Request("http://localhost/admin/federation/peer", {
        method: "POST",
        headers: { Origin: "http://localhost" },
        body: JSON.stringify({ url: "https://remote-peer.example" }),
      }),
      "127.0.0.1",
    );
    expect(addRes.status).toBe(200);
    await federation.settled();

    // Refresh MUST fail SSRF validation on offer.hashtree.blossom without ever touching loopback!
    const view = federation.view();
    expect(view.peers[0]?.error).toMatch(/Blocked private, loopback, or link-local/i);
    expect(view.sources).toHaveLength(0);
    expect(loopbackHits).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    await federation.close();
    await manager.close();
    index.close();
    victimBlossom.stop(true);
    fixture.engine.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mapRpcHandler authorizes a peer allowed on a second private map sharing the same Hashtree root", async () => {
  const dir = await mkdtemp("/tmp/atlas-dup-root-rpc-");
  const fixture = await workspaceFixture();
  const pathA = join(dir, `${MAP_A}.atlas`);
  const pathB = join(dir, `${MAP_B}.atlas`);
  // Both maps hold identical archive bytes -> identical Hashtree root.
  await Bun.write(pathA, fixture.bytes);
  await Bun.write(pathB, fixture.bytes);
  const maps = [MAP_A, MAP_B].map((id, i) => ({
    id,
    path: i === 0 ? pathA : pathB,
    offer: {
      id,
      url: `/maps/${id}.atlas`,
      api: `/maps/${id}/api`,
      bytes: fixture.bytes.length,
      manifest: fixture.reader.index.manifest,
    } as MapOffer,
  }));
  const mapAccess = await MapAccessStore.open(
    join(dir, "map-access.json"),
    join(dir, "map-access.secret"),
  );
  const discovery = await MapDiscovery.open(
    join(dir, "hashtree"),
    adminAccess(),
    () => maps,
    { mapAccess },
  );
  try {
    await discovery.setDelivery({
      origin: "http://127.0.0.1:3100",
      httpEnabled: false,
      fips: [PEER_PROVIDER],
      relays: [],
    });
    await discovery.publish(MAP_A, "http://127.0.0.1:3100");
    await discovery.settled();
    await discovery.publish(MAP_B, "http://127.0.0.1:3100");
    await discovery.settled();
    const sharedRoot = discovery.jobs.get(MAP_A)!.offer!.hashtree!.root;
    expect(discovery.jobs.get(MAP_B)!.offer!.hashtree!.root).toBe(sharedRoot);

    const peerForB = "02" + "9".repeat(64);
    const otherPeer = "03" + "8".repeat(64);
    await mapAccess.setVisibility(MAP_A, "private");
    await mapAccess.setVisibility(MAP_B, "private");
    await mapAccess.setAllowedPubkeys(MAP_B, [peerForB]);

    const seenPaths: string[] = [];
    const rpc = mapRpcHandler(
      discovery,
      async (req) => {
        seenPaths.push(new URL(req.url).pathname);
        return Response.json({ ok: true });
      },
      mapAccess,
    );
    const signal = new AbortController().signal;

    // Peer authorized ONLY on the second live map sharing the root succeeds and routes to MAP_B!
    const okRes = await rpc(
      { root: sharedRoot, path: "capabilities", method: "GET" },
      peerForB,
      signal,
    );
    expect(okRes.status).toBe(200);
    expect(seenPaths).toEqual([`/maps/${MAP_B}/api/capabilities`]);

    // Peer authorized on neither map stays denied with 404.
    const deniedRes = await rpc(
      { root: sharedRoot, path: "capabilities", method: "GET" },
      otherPeer,
      signal,
    );
    expect(deniedRes.status).toBe(404);
  } finally {
    await discovery.close();
    await mapAccess.close();
    fixture.reader.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("publicCors allows Authorization header in CORS preflight for private map endpoints while blocking admin routes", async () => {
  const policy = corsPolicy("*");
  const handle = async () => new Response("ok");
  for (const path of [
    "/catalog",
    "/maps/demo.atlas",
    "/api/capabilities",
    `/hashtree/${"a".repeat(64)}/${"b".repeat(64)}`,
  ]) {
    const preflight = await publicCors(
      new Request(`https://maps.example${path}`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://client.example",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "Authorization, Range",
        },
      }),
      policy,
      handle,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const allowHeaders = (
      preflight.headers.get("Access-Control-Allow-Headers") ?? ""
    )
      .toLowerCase()
      .split(",")
      .map((h) => h.trim());
    expect(allowHeaders).toContain("authorization");
    expect(allowHeaders).toContain("range");
  }

  // Unlisted headers remain rejected on preflight.
  const badHeader = await publicCors(
    new Request("https://maps.example/catalog", {
      method: "OPTIONS",
      headers: {
        Origin: "https://client.example",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization, X-Unknown",
      },
    }),
    policy,
    handle,
  );
  expect(badHeader.status).toBe(403);

  // Cross-origin administration stays blocked.
  const adminPreflight = await publicCors(
    new Request("https://maps.example/admin/maps/access", {
      method: "OPTIONS",
      headers: {
        Origin: "https://client.example",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization",
      },
    }),
    policy,
    handle,
  );
  expect(adminPreflight.status).toBe(403);
});

test("publicCors and adminAccess allow loopback TLS-terminating proxy Origin for configured HTTPS admin host only", async () => {
  const policy = corsPolicy("*");
  const access = adminAccess("https://atlas.earthly.city", "127.0.0.1/32,::1/128", {
    token: "super-secret-atlas-token-1234",
  });
  const trustedCheck = (request: Request, remoteAddress: string) =>
    (origin: string, url: URL) =>
      url.protocol === "http:" &&
      origin === `https://${url.host}` &&
      Boolean(access.isAllowedOrigin?.(origin)) &&
      Boolean(access.networkAllowed?.(request, remoteAddress));

  // Caddy forwards HTTPS -> loopback HTTP with Host: atlas.earthly.city and browser Origin: https://atlas.earthly.city
  const loginReq = new Request("http://atlas.earthly.city/admin/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://atlas.earthly.city",
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({ token: "super-secret-atlas-token-1234" }),
  });
  const loginRes = await publicCors(
    loginReq,
    policy,
    async () => (await access.handleAuth(loginReq, "127.0.0.1"))!,
    trustedCheck(loginReq, "127.0.0.1"),
  );
  expect(loginRes.status).toBe(200);
  const cookie = loginRes.headers.get("Set-Cookie") ?? "";
  expect(cookie).toContain("atlas_admin_session=");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");

  // Non-loopback peer spoofing the HTTPS Origin is rejected with 403.
  const spoofedPeerReq = new Request("http://atlas.earthly.city/admin/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://atlas.earthly.city",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: "super-secret-atlas-token-1234" }),
  });
  const spoofedPeerRes = await publicCors(
    spoofedPeerReq,
    policy,
    async () => new Response("should not run"),
    trustedCheck(spoofedPeerReq, "203.0.113.50"),
  );
  expect(spoofedPeerRes.status).toBe(403);

  // Different external Origin is rejected even from loopback.
  const evilOriginReq = new Request("http://atlas.earthly.city/admin/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: "super-secret-atlas-token-1234" }),
  });
  const evilOriginRes = await publicCors(
    evilOriginReq,
    policy,
    async () => new Response("should not run"),
    trustedCheck(evilOriginReq, "127.0.0.1"),
  );
  expect(evilOriginRes.status).toBe(403);
});

test("POST /admin/announcements/relays updates discovery relays without clobbering FIPS/Blossom settings and /discovery derives wss:// from publicBaseUrl", async () => {
  const f = await createDiscoveryFixture();
  const fipsDir = join(f.dir, "fips");
  const access = adminAccess("https://atlas.earthly.city", "127.0.0.1/32,::1/128");
  const fips = await FipsHosting.open({
    directory: fipsDir,
    access,
    discovery: f.discovery,
    rpc: mapRpcHandler(f.discovery, async () => undefined),
    origin: "https://atlas.earthly.city",
    defaults: {
      enabled: false,
      httpEnabled: true,
      seedUrls: ["wss://fips1.iris.to/fips"],
      relayUrls: ["wss://nos.lol/"],
      blossomUrls: ["https://blossom.earthly.city/"],
    },
  });
  f.discovery.getPublicBaseUrl = () => "https://atlas.earthly.city";

  try {
    // 1. /discovery derives wss:// from configured HTTPS publicBaseUrl even on loopback HTTP request
    expect(
      resolveLocalRelayUrl(
        new URL("http://atlas.earthly.city/discovery"),
        "https://atlas.earthly.city",
      ),
    ).toBe("wss://atlas.earthly.city/nostr");
    expect(
      resolveLocalRelayUrl(
        new URL("http://192.168.0.179:3100/discovery"),
        "http://192.168.0.179:3100",
      ),
    ).toBe("ws://192.168.0.179:3100/nostr");

    const discRes = await f.discovery.handle(
      new Request("http://atlas.earthly.city/discovery"),
      "127.0.0.1",
    );
    expect(discRes?.status).toBe(200);
    const discBody = (await discRes!.json()) as { relay: string; relays: string[] };
    expect(discBody.relay).toBe("wss://atlas.earthly.city/nostr");

    // 2. POST /admin/announcements/relays persists updated relayUrls while keeping blossomUrls & seedUrls intact
    const postRelays = (
      body: unknown,
      origin = "https://atlas.earthly.city",
    ) =>
      fips.handle(
        new Request("http://atlas.earthly.city/admin/announcements/relays", {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
        "127.0.0.1",
      );

    // Cross-origin rejected with 403
    const crossRes = await postRelays(
      { relays: ["wss://relay.primal.net/"], republish: false },
      "https://evil.example",
    );
    expect(crossRes?.status).toBe(403);

    // Invalid scheme rejected with 400
    const badSchemeRes = await postRelays({
      relays: ["https://not-a-ws-relay.example"],
      republish: false,
    });
    expect(badSchemeRes?.status).toBe(400);

    // >8 relays rejected with 400
    const tooManyRes = await postRelays({
      relays: Array.from({ length: 9 }, (_, i) => `wss://relay${i}.example/`),
      republish: false,
    });
    expect(tooManyRes?.status).toBe(400);

    // Valid relays deduplicated, normalized, persisted to settings.json, and applied to discovery
    const okRes = await postRelays({
      relays: [
        "wss://relay.primal.net",
        "wss://nos.lol/",
        "wss://relay.primal.net/",
      ],
      republish: false,
    });
    expect(okRes?.status).toBe(200);
    const okBody = (await okRes!.json()) as {
      relays: string[];
      republished: boolean;
      announcements: { relays: string[] };
    };
    expect(okBody.relays).toEqual([
      "wss://relay.primal.net/",
      "wss://nos.lol/",
    ]);
    expect(okBody.republished).toBe(false);
    expect(okBody.announcements.relays).toEqual([
      "wss://relay.primal.net/",
      "wss://nos.lol/",
    ]);
    expect(f.discovery.relayUrls).toEqual([
      "wss://relay.primal.net/",
      "wss://nos.lol/",
    ]);

    const saved = JSON.parse(
      await readFile(join(fipsDir, "settings.json"), "utf8"),
    ) as {
      httpEnabled: boolean;
      blossomUrls: string[];
      relayUrls: string[];
      seedUrls: string[];
    };
    expect(saved.httpEnabled).toBe(true);
    expect(saved.blossomUrls).toEqual(["https://blossom.earthly.city"]);
    expect(saved.relayUrls).toEqual([
      "wss://relay.primal.net/",
      "wss://nos.lol/",
    ]);
    expect(saved.seedUrls.length).toBeGreaterThan(0);
  } finally {
    await fips.close();
    await f.close();
  }
});
