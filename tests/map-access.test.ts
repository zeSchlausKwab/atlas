import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
} from "nostr-tools/pure";
import {
  toHex,
  type Transport,
  type TransportAddress,
  type TransportContext,
} from "@fips/core";
import { sha256 } from "../packages/format/src/index";
import type { MapOffer } from "../packages/format/src/catalog";
import { startFipsServer } from "../packages/fips/src/server";
import { FipsClient } from "../packages/fips/src/client";
import { adminAccess } from "../apps/server/admin-access";
import {
  MapAccessStore,
  extractRequestActor,
  normalizePubkey,
  pubkeyMatches,
  verifyNip98Request,
  type MapAccessPolicy,
} from "../apps/server/map-access";

const MAP_A = "11111111-1111-4111-8111-111111111111";
const MAP_B = "22222222-2222-4222-8222-222222222222";

function makeNip98Header(
  sk: Uint8Array,
  options: {
    url: string;
    method: string;
    createdAt?: number;
    kind?: number;
    extraTags?: string[][];
    tamper?: (event: Event) => Event;
    encodeUrlSafe?: boolean;
  },
): string {
  const created_at = options.createdAt ?? Math.floor(Date.now() / 1000);
  const tags: string[][] = [
    ["u", options.url],
    ["method", options.method],
    ...(options.extraTags ?? []),
  ];
  let event: Event = finalizeEvent(
    {
      kind: options.kind ?? 27235,
      created_at,
      tags,
      content: "",
    },
    sk,
  );
  if (options.tamper) {
    event = options.tamper(event);
  }
  const encoded = Buffer.from(JSON.stringify(event), "utf8").toString(
    options.encodeUrlSafe ? "base64url" : "base64",
  );
  return `Nostr ${encoded}`;
}

function sampleOffer(id: string): MapOffer {
  return {
    id,
    url: `https://maps.example/maps/${id}.atlas`,
    api: `https://maps.example/maps/${id}/api`,
    bytes: 1_048_576,
    manifest: {
      format: "atlas",
      version: 1,
      snapshot: "a".repeat(64),
      name: "Private Alpine Region",
      source: {
        url: "https://download.geofabrik.de/europe/austria-latest.osm.pbf",
        sha256: "d".repeat(64),
        attribution: "OpenStreetMap contributors",
      },
      bounds: [15.5, 47.5, 16.5, 48.5],
      minZoom: 0,
      maxZoom: 14,
      features: 1200,
      peaks: 12,
      places: [],
      capabilities: ["vector-tiles"],
      limitations: [],
    },
    hashtree: {
      version: 1,
      root: "b".repeat(64),
      bytes: 1_048_576,
      chunkBytes: 65536,
      providers: [`https://maps.example/hashtree/${"b".repeat(64)}`],
      fips: [
        {
          peerId: "02" + "c".repeat(64),
          seedUrls: ["wss://fips1.example/fips"],
          servicePort: 39018,
          rpcPort: 39019,
        },
      ],
    },
  };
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

test("normalizePubkey and pubkeyMatches handle 64-hex Nostr and 66-hex compressed secp256k1 keys", () => {
  const xOnly = "ab".repeat(32);
  const comp02 = `02${xOnly}`;
  const comp03 = `03${xOnly}`;

  expect(normalizePubkey(`  ${xOnly.toUpperCase()}  `)).toBe(xOnly);
  expect(normalizePubkey(`02${xOnly.toUpperCase()}`)).toBe(comp02);
  expect(normalizePubkey(`03${xOnly.toUpperCase()}`)).toBe(comp03);

  for (const invalid of [
    "",
    "abc",
    "01" + xOnly,
    "04" + xOnly,
    "02" + "z".repeat(64),
    "02" + xOnly + "00",
    "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsutm246",
  ]) {
    expect(() => normalizePubkey(invalid)).toThrow();
  }

  expect(pubkeyMatches(xOnly, xOnly.toUpperCase())).toBe(true);
  expect(pubkeyMatches(comp02, comp02.toUpperCase())).toBe(true);
  expect(pubkeyMatches(comp02, xOnly)).toBe(true);
  expect(pubkeyMatches(xOnly, comp02)).toBe(true);
  expect(pubkeyMatches(comp03, xOnly)).toBe(true);
  expect(pubkeyMatches(xOnly, comp03)).toBe(true);
  // Two different compressed parities do not match each other when both are compressed.
  expect(pubkeyMatches(comp02, comp03)).toBe(false);
  expect(pubkeyMatches(comp03, comp02)).toBe(false);
  // Different x coordinates never match.
  expect(pubkeyMatches("02" + "11".repeat(32), "22".repeat(32))).toBe(false);
  // Malformed inputs fail closed without throwing.
  expect(pubkeyMatches("not-a-key", xOnly)).toBe(false);
  expect(pubkeyMatches(xOnly, "not-a-key")).toBe(false);
});

test("verifyNip98Request validates signatures, timestamps, URL normalization, and HTTP methods", () => {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const nowSec = 1_750_000_000;
  const targetUrl = "https://maps.example/maps/demo.atlas";

  // Valid request (including default port & host case normalization).
  const validHeader = makeNip98Header(sk, {
    url: "https://MAPS.EXAMPLE:443/maps/demo.atlas",
    method: "GET",
    createdAt: nowSec,
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, {
        method: "GET",
        headers: { Authorization: validHeader },
      }),
      nowSec,
    ),
  ).toBe(pk);

  // Base64url encoding and ±60s boundary are accepted.
  const boundaryHeader = makeNip98Header(sk, {
    url: targetUrl,
    method: "get",
    createdAt: nowSec - 60,
    encodeUrlSafe: true,
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, {
        method: "GET",
        headers: { Authorization: boundaryHeader },
      }),
      nowSec,
    ),
  ).toBe(pk);

  // Query string: omitted in tag matches request with query; present in tag must match exactly.
  const noQueryTag = makeNip98Header(sk, {
    url: "https://maps.example/maps/demo/api/search",
    method: "GET",
    createdAt: nowSec,
  });
  expect(
    verifyNip98Request(
      new Request("https://maps.example/maps/demo/api/search?q=vienna", {
        method: "GET",
        headers: { Authorization: noQueryTag },
      }),
      nowSec,
    ),
  ).toBe(pk);

  const matchingQueryTag = makeNip98Header(sk, {
    url: "https://maps.example/maps/demo/api/search?q=vienna",
    method: "GET",
    createdAt: nowSec,
  });
  expect(
    verifyNip98Request(
      new Request("https://maps.example/maps/demo/api/search?q=vienna", {
        method: "GET",
        headers: { Authorization: matchingQueryTag },
      }),
      nowSec,
    ),
  ).toBe(pk);
  expect(
    verifyNip98Request(
      new Request("https://maps.example/maps/demo/api/search?q=graz", {
        method: "GET",
        headers: { Authorization: matchingQueryTag },
      }),
      nowSec,
    ),
  ).toBeNull();
  expect(
    verifyNip98Request(
      new Request("https://maps.example/maps/demo/api/search", {
        method: "GET",
        headers: { Authorization: matchingQueryTag },
      }),
      nowSec,
    ),
  ).toBeNull();

  // Expired (> 60s old) and too far in future (> 60s ahead) fail.
  for (const offset of [-61, 61]) {
    const skewed = makeNip98Header(sk, {
      url: targetUrl,
      method: "GET",
      createdAt: nowSec + offset,
    });
    expect(
      verifyNip98Request(
        new Request(targetUrl, { headers: { Authorization: skewed } }),
        nowSec,
      ),
    ).toBeNull();
  }

  // Wrong URL pathname or origin fails.
  const wrongPath = makeNip98Header(sk, {
    url: "https://maps.example/maps/other.atlas",
    method: "GET",
    createdAt: nowSec,
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, { headers: { Authorization: wrongPath } }),
      nowSec,
    ),
  ).toBeNull();

  const wrongOrigin = makeNip98Header(sk, {
    url: "http://maps.example/maps/demo.atlas",
    method: "GET",
    createdAt: nowSec,
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, { headers: { Authorization: wrongOrigin } }),
      nowSec,
    ),
  ).toBeNull();

  // Wrong HTTP method fails.
  const wrongMethod = makeNip98Header(sk, {
    url: targetUrl,
    method: "POST",
    createdAt: nowSec,
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, {
        method: "GET",
        headers: { Authorization: wrongMethod },
      }),
      nowSec,
    ),
  ).toBeNull();

  // Wrong event kind fails.
  const wrongKind = makeNip98Header(sk, {
    url: targetUrl,
    method: "GET",
    createdAt: nowSec,
    kind: 1,
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, { headers: { Authorization: wrongKind } }),
      nowSec,
    ),
  ).toBeNull();

  // Tampered signature / tampered tags fail.
  const badSig = makeNip98Header(sk, {
    url: targetUrl,
    method: "GET",
    createdAt: nowSec,
    tamper: (ev) => ({
      ...ev,
      sig: (ev.sig[0] === "0" ? "1" : "0") + ev.sig.slice(1),
    }),
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, { headers: { Authorization: badSig } }),
      nowSec,
    ),
  ).toBeNull();

  const tamperedTag = makeNip98Header(sk, {
    url: "https://maps.example/maps/other.atlas",
    method: "GET",
    createdAt: nowSec,
    tamper: (ev) => ({
      ...ev,
      tags: [
        ["u", targetUrl],
        ["method", "GET"],
      ],
    }),
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, { headers: { Authorization: tamperedTag } }),
      nowSec,
    ),
  ).toBeNull();

  // Duplicate u tags fail.
  const dupUTag = makeNip98Header(sk, {
    url: targetUrl,
    method: "GET",
    createdAt: nowSec,
    extraTags: [["u", "https://maps.example/maps/other.atlas"]],
  });
  expect(
    verifyNip98Request(
      new Request(targetUrl, { headers: { Authorization: dupUTag } }),
      nowSec,
    ),
  ).toBeNull();

  // Non-Nostr / malformed headers fail cleanly.
  for (const header of [
    "Bearer atlas_tok_abc",
    "Nostr !!!not-base64!!!",
    `Nostr ${Buffer.from("not-json").toString("base64")}`,
    `Nostr ${Buffer.from("[]").toString("base64")}`,
  ]) {
    expect(
      verifyNip98Request(
        new Request(targetUrl, { headers: { Authorization: header } }),
        nowSec,
      ),
    ).toBeNull();
  }
});

test("MapAccessStore enforces public defaults, private denial, pubkey allowlists, bearer tokens, expiry, revocation, and atomic persistence", async () => {
  const dir = await mkdtemp("/tmp/atlas-map-access-");
  const policyPath = join(dir, "map-access.json");
  const secretPath = join(dir, "map-access.secret");
  const changes: Array<{ mapId: string; visibility: string }> = [];

  try {
    const store = await MapAccessStore.open(policyPath, secretPath);
    store.onChange = (mapId, policy: MapAccessPolicy) => {
      changes.push({ mapId, visibility: policy.visibility });
    };

    // Public defaults.
    expect(store.isPrivate(MAP_A)).toBe(false);
    expect(store.getPolicy(MAP_A)).toEqual({
      visibility: "public",
      allowedPubkeys: [],
      tokens: [],
    });
    expect(store.canAccess(MAP_A, {})).toBe(true);
    expect(
      store.canAccessRequest(MAP_A, new Request(`https://maps.example/maps/${MAP_A}.atlas`)),
    ).toMatchObject({ allowed: true, isPrivate: false });

    // Private denial & onChange callback.
    await store.setVisibility(MAP_A, "private");
    expect(store.isPrivate(MAP_A)).toBe(true);
    expect(changes).toEqual([{ mapId: MAP_A, visibility: "private" }]);
    expect(store.canAccess(MAP_A, {})).toBe(false);
    expect(store.canAccess(MAP_A, { isAdmin: true })).toBe(true);
    expect(store.canAccess(MAP_B, {})).toBe(true);

    // Allowed pubkeys: normalization, dedup, 256 cap, compressed <-> x-only match.
    const nostrSk = generateSecretKey();
    const nostrPk = getPublicKey(nostrSk);
    const fipsCompressed = `03${"44".repeat(32)}`;
    const updated = await store.setAllowedPubkeys(MAP_A, [
      nostrPk.toUpperCase(),
      nostrPk,
      fipsCompressed.toUpperCase(),
    ]);
    expect(updated.allowedPubkeys).toEqual([nostrPk, fipsCompressed]);

    // Nostr pubkey allows compressed FIPS peer with same x-only coordinate.
    expect(store.canAccess(MAP_A, { fipsPeerId: `02${nostrPk}` })).toBe(true);
    expect(store.canAccess(MAP_A, { nostrPubkey: nostrPk })).toBe(true);
    // Compressed FIPS key allows exact FIPS peer and x-only Nostr pubkey, not opposite parity.
    expect(store.canAccess(MAP_A, { fipsPeerId: fipsCompressed })).toBe(true);
    expect(store.canAccess(MAP_A, { nostrPubkey: "44".repeat(32) })).toBe(true);
    expect(store.canAccess(MAP_A, { fipsPeerId: `02${"44".repeat(32)}` })).toBe(false);
    expect(store.canAccess(MAP_A, { fipsPeerId: `02${"99".repeat(32)}` })).toBe(false);

    // NIP-98 end-to-end through canAccessRequest.
    const nowSec = 1_750_000_000;
    const reqUrl = `https://maps.example/maps/${MAP_A}.atlas`;
    const nip98Req = new Request(reqUrl, {
      headers: {
        Authorization: makeNip98Header(nostrSk, {
          url: reqUrl,
          method: "GET",
          createdAt: nowSec,
        }),
      },
    });
    expect(
      store.canAccessRequest(MAP_A, nip98Req, undefined, undefined, nowSec * 1000),
    ).toEqual({
      allowed: true,
      isPrivate: true,
      actor: { nostrPubkey: nostrPk },
    });

    const otherSk = generateSecretKey();
    const otherReq = new Request(reqUrl, {
      headers: {
        Authorization: makeNip98Header(otherSk, {
          url: reqUrl,
          method: "GET",
          createdAt: nowSec,
        }),
      },
    });
    expect(
      store.canAccessRequest(MAP_A, otherReq, undefined, undefined, nowSec * 1000),
    ).toMatchObject({ allowed: false, isPrivate: true });

    // Cap at 256 pubkeys.
    const keys256 = Array.from({ length: 256 }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    await store.setAllowedPubkeys(MAP_B, keys256);
    expect(store.getPolicy(MAP_B).allowedPubkeys).toHaveLength(256);
    const keys257 = [...keys256, (256).toString(16).padStart(64, "0")];
    await expect(store.setAllowedPubkeys(MAP_B, keys257)).rejects.toThrow("256");

    // Mint tokens: prefix, plaintext never on disk, expiry, map scoping, revocation.
    const baseMs = Date.parse("2026-11-27T12:00:00.000Z");
    const expiresAt = "2026-11-27T13:00:00.000Z";
    const { token: tok1, record: rec1 } = await store.mintToken(
      MAP_A,
      "Partner Read",
      expiresAt,
    );
    const { token: tok2, record: rec2 } = await store.mintToken(
      MAP_A,
      "Permanent Read",
    );
    expect(tok1.startsWith("atlas_tok_")).toBe(true);
    expect(tok1.length).toBeGreaterThan(45);
    expect(rec1.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(rec1.expiresAt).toBe(expiresAt);

    // Token works before expiry, fails at and after expiry, fails on wrong map.
    expect(store.canAccess(MAP_A, { bearerToken: tok1 }, baseMs)).toBe(true);
    expect(
      store.canAccess(MAP_A, { bearerToken: tok1 }, Date.parse(expiresAt)),
    ).toBe(false);
    expect(
      store.canAccess(MAP_A, { bearerToken: tok1 }, Date.parse(expiresAt) + 1000),
    ).toBe(false);
    expect(store.canAccess(MAP_A, { bearerToken: tok1 + "x" }, baseMs)).toBe(false);

    await store.setVisibility(MAP_B, "private");
    expect(store.canAccess(MAP_B, { bearerToken: tok2 }, baseMs)).toBe(false);
    expect(store.canAccess(MAP_A, { bearerToken: tok2 }, baseMs)).toBe(true);

    // Bearer via HTTP request + privateHeaders.
    const bearerReq = new Request(reqUrl, {
      headers: { Authorization: `Bearer ${tok2}` },
    });
    expect(store.canAccessRequest(MAP_A, bearerReq)).toEqual({
      allowed: true,
      isPrivate: true,
      actor: { bearerToken: tok2 },
    });
    expect(
      store.privateHeaders({
        "Cache-Control": "public, max-age=31536000, immutable",
        Vary: "Origin",
        ETag: '"abc"',
      }),
    ).toEqual({
      "Cache-Control": "private, no-store",
      Vary: "Origin, Authorization",
      ETag: '"abc"',
    });
    expect(store.privateHeaders()).toEqual({
      "Cache-Control": "private, no-store",
      Vary: "Authorization",
    });

    // Concurrent mutations serialize cleanly without losing tokens or leaving tmp files.
    const concurrent = await Promise.all([
      store.mintToken(MAP_B, "Concurrent 1"),
      store.mintToken(MAP_B, "Concurrent 2"),
      store.mintToken(MAP_B, "Concurrent 3"),
    ]);
    expect(store.getPolicy(MAP_B).tokens).toHaveLength(3);
    for (const c of concurrent) {
      expect(store.canAccess(MAP_B, { bearerToken: c.token }, baseMs)).toBe(true);
    }

    // Persistence check: file permissions 0o600, no plaintext token, no leftover tmp files.
    const rawOnDisk = await readFile(policyPath, "utf8");
    expect(rawOnDisk).not.toContain(tok1);
    expect(rawOnDisk).not.toContain(tok2);
    expect(rawOnDisk).toContain(rec1.hash);
    expect((await stat(policyPath)).mode & 0o777).toBe(0o600);
    expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Reload from disk: secret pepper + policies + tokens all survive cleanly.
    const reloaded = await MapAccessStore.open(policyPath, secretPath);
    expect(reloaded.isPrivate(MAP_A)).toBe(true);
    expect(reloaded.getPolicy(MAP_A).allowedPubkeys).toEqual([
      nostrPk,
      fipsCompressed,
    ]);
    expect(reloaded.canAccess(MAP_A, { bearerToken: tok2 }, baseMs)).toBe(true);
    expect(reloaded.canAccess(MAP_A, { bearerToken: tok1 }, baseMs)).toBe(true);
    expect(
      reloaded.canAccess(MAP_A, { bearerToken: tok1 }, Date.parse(expiresAt)),
    ).toBe(false);

    // Revocation takes effect immediately and persists.
    await reloaded.revokeToken(MAP_A, rec2.id);
    expect(reloaded.canAccess(MAP_A, { bearerToken: tok2 }, baseMs)).toBe(false);
    const afterRevoke = await MapAccessStore.open(policyPath, secretPath);
    expect(afterRevoke.canAccess(MAP_A, { bearerToken: tok2 }, baseMs)).toBe(false);
    expect(afterRevoke.canAccess(MAP_A, { bearerToken: tok1 }, baseMs)).toBe(true);

    // removeMap deletes policy and persists.
    await afterRevoke.removeMap(MAP_A);
    expect(afterRevoke.isPrivate(MAP_A)).toBe(false);
    const afterRemove = await MapAccessStore.open(policyPath, secretPath);
    expect(afterRemove.isPrivate(MAP_A)).toBe(false);
    expect(afterRemove.getPolicy(MAP_A)).toEqual({
      visibility: "public",
      allowedPubkeys: [],
      tokens: [],
    });

    // Corrupt persisted file fails closed (never silently reverts private maps to public).
    await writeFile(policyPath, "{not-valid-json", { mode: 0o600 });
    await expect(MapAccessStore.open(policyPath, secretPath)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extractRequestActor distinguishes admin, bearer, and NIP-98 identities", () => {
  const adminToken = "super-secret-admin-token";
  const access = adminAccess("", "", { token: adminToken });
  const reqUrl = "http://localhost:3100/maps/demo.atlas";

  const withAdminBearer = new Request(reqUrl, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  expect(extractRequestActor(withAdminBearer, "127.0.0.1", access)).toEqual({
    isAdmin: true,
    bearerToken: adminToken,
  });

  const withMapBearer = new Request(reqUrl, {
    headers: { Authorization: "Bearer atlas_tok_user123" },
  });
  expect(extractRequestActor(withMapBearer, "127.0.0.1", access)).toEqual({
    bearerToken: "atlas_tok_user123",
  });

  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const nowSec = 1_750_000_000;
  const withNip98 = new Request(reqUrl, {
    headers: {
      Authorization: makeNip98Header(sk, {
        url: reqUrl,
        method: "GET",
        createdAt: nowSec,
      }),
    },
  });
  expect(extractRequestActor(withNip98, "203.0.113.10", access, nowSec)).toEqual({
    nostrPubkey: pk,
  });
});

test("MapAccessStore.handleAdmin enforces auth, CSRF, sanitization, token lifecycle, and invite descriptors", async () => {
  const dir = await mkdtemp("/tmp/atlas-map-access-admin-");
  const origin = "http://localhost:3100";
  const adminToken = "test-admin-secret";
  const access = adminAccess("", "", { token: adminToken });
  const cookie = access.createSessionCookie(new Request(`${origin}/admin/auth/login`));
  const offer = sampleOffer(MAP_A);

  try {
    const store = await MapAccessStore.open(join(dir, "map-access.json"));

    // Unrelated paths return undefined so other handlers run.
    expect(
      await store.handleAdmin(
        new Request(`${origin}/admin/maps/${MAP_A}.atlas`),
        "127.0.0.1",
        access,
      ),
    ).toBeUndefined();

    // Unauthenticated localhost request -> 401; remote IP -> 403.
    const unauthed = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`),
      "127.0.0.1",
      access,
    );
    expect(unauthed?.status).toBe(401);
    expect(unauthed?.headers.get("WWW-Authenticate")).toContain("Bearer");

    const remoteDenied = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`),
      "203.0.113.9",
      access,
    );
    expect(remoteDenied?.status).toBe(403);

    // GET policy works with admin cookie and returns no-store.
    const getInitial = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`, {
        headers: { Cookie: cookie },
      }),
      "127.0.0.1",
      access,
    );
    expect(getInitial?.status).toBe(200);
    expect(getInitial?.headers.get("Cache-Control")).toBe("no-store");
    expect(await getInitial!.json()).toEqual({
      mapId: MAP_A,
      visibility: "public",
      allowedPubkeys: [],
      tokens: [],
    });

    // CSRF checks on POST: missing Origin (cookie auth), wrong Origin, wrong Content-Type -> 403.
    const noOrigin = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "private" }),
      }),
      "127.0.0.1",
      access,
    );
    expect(noOrigin?.status).toBe(403);

    const evilOrigin = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          Origin: "http://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ visibility: "private" }),
      }),
      "127.0.0.1",
      access,
    );
    expect(evilOrigin?.status).toBe(403);

    const wrongCt = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ visibility: "private" }),
      }),
      "127.0.0.1",
      access,
    );
    expect(wrongCt?.status).toBe(403);

    // Same-origin JSON POST updates visibility & allowedPubkeys.
    const peerKey = "02" + "55".repeat(32);
    const postUpdate = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          visibility: "private",
          allowedPubkeys: [peerKey.toUpperCase()],
        }),
      }),
      "127.0.0.1",
      access,
    );
    expect(postUpdate?.status).toBe(200);
    expect(await postUpdate!.json()).toEqual({
      mapId: MAP_A,
      visibility: "private",
      allowedPubkeys: [peerKey],
      tokens: [],
    });

    // Admin Bearer auth without Origin is allowed for CLI/automation mutations.
    const mintRes = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access/tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          label: "Field tablet",
          expiresAt: "2027-01-01T00:00:00.000Z",
        }),
      }),
      "127.0.0.1",
      access,
    );
    expect(mintRes?.status).toBe(201);
    const mintedBody = await mintRes!.json();
    expect(mintedBody.token).toMatch(/^atlas_tok_/);
    expect(mintedBody.record).toMatchObject({
      label: "Field tablet",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    expect("hash" in mintedBody.record).toBe(false);

    // GET policy NEVER exposes token hashes or secrets.
    const getAfterMint = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access`, {
        headers: { Cookie: cookie },
      }),
      "127.0.0.1",
      access,
    );
    const policyBody = await getAfterMint!.json();
    expect(policyBody.tokens).toHaveLength(1);
    expect(policyBody.tokens[0].id).toBe(mintedBody.record.id);
    expect("hash" in policyBody.tokens[0]).toBe(false);
    expect(JSON.stringify(policyBody)).not.toContain(mintedBody.token);

    // DELETE token enforces CSRF and returns 404 for unknown token.
    const delNoOrigin = await store.handleAdmin(
      new Request(
        `${origin}/admin/maps/${MAP_A}/access/tokens/${mintedBody.record.id}`,
        { method: "DELETE", headers: { Cookie: cookie } },
      ),
      "127.0.0.1",
      access,
    );
    expect(delNoOrigin?.status).toBe(403);

    const delMissing = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access/tokens/nonexistent`, {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: origin },
      }),
      "127.0.0.1",
      access,
    );
    expect(delMissing?.status).toBe(404);

    const delOk = await store.handleAdmin(
      new Request(
        `${origin}/admin/maps/${MAP_A}/access/tokens/${mintedBody.record.id}`,
        {
          method: "DELETE",
          headers: { Cookie: cookie, Origin: origin },
        },
      ),
      "127.0.0.1",
      access,
    );
    expect(delOk?.status).toBe(200);
    const delBody = await delOk!.json();
    expect(delBody.tokens).toEqual([]);
    expect(store.canAccess(MAP_A, { bearerToken: mintedBody.token })).toBe(false);

    // POST invite descriptor: without mintTokenLabel, with mintTokenLabel, and missing offer.
    const inviteMissing = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_B}/access/invite`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mintTokenLabel: "Should not mint" }),
      }),
      "127.0.0.1",
      access,
      (id) => (id === MAP_A ? offer : undefined),
    );
    expect(inviteMissing?.status).toBe(404);
    expect(store.getPolicy(MAP_B).tokens).toHaveLength(0);

    const inviteNoToken = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access/invite`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      "127.0.0.1",
      access,
      (id) => (id === MAP_A ? offer : undefined),
    );
    expect(inviteNoToken?.status).toBe(200);
    expect(await inviteNoToken!.json()).toEqual({
      version: 1,
      kind: "atlas-private-invite",
      mapId: MAP_A,
      name: offer.manifest.name,
      offer,
    });

    const inviteWithToken = await store.handleAdmin(
      new Request(`${origin}/admin/maps/${MAP_A}/access/invite`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mintTokenLabel: "Customer Invite" }),
      }),
      "127.0.0.1",
      access,
      (id) => (id === MAP_A ? offer : undefined),
    );
    expect(inviteWithToken?.status).toBe(200);
    const inviteBody = await inviteWithToken!.json();
    expect(inviteBody.version).toBe(1);
    expect(inviteBody.kind).toBe("atlas-private-invite");
    expect(inviteBody.mapId).toBe(MAP_A);
    expect(inviteBody.name).toBe(offer.manifest.name);
    expect(inviteBody.offer).toEqual(offer);
    expect(inviteBody.token).toMatch(/^atlas_tok_/);
    // Token minted via invite immediately grants access!
    expect(
      store.canAccessRequest(
        MAP_A,
        new Request(offer.url, {
          headers: { Authorization: `Bearer ${inviteBody.token}` },
        }),
      ).allowed,
    ).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("startFipsServer forwards authenticated FIPS peer pubkey to getBlob for per-map access control", async () => {
  const dir = await mkdtemp("/tmp/atlas-fips-access-");
  const peers = new Map<string, MemoryCarrier>();
  const store = await MapAccessStore.open(join(dir, "map-access.json"));
  await store.setVisibility(MAP_A, "private");

  const privateBytes = new TextEncoder().encode("private map chunk payload");
  const publicBytes = new TextEncoder().encode("public map chunk payload");
  const privateHash = await sha256(privateBytes);
  const publicHash = await sha256(publicBytes);

  const observedPeers: Array<{ hash: string; peer?: string }> = [];
  let server: Awaited<ReturnType<typeof startFipsServer>> | undefined;
  let legacyServer: Awaited<ReturnType<typeof startFipsServer>> | undefined;
  let allowedClient: FipsClient | undefined;
  let deniedClient: FipsClient | undefined;

  try {
    server = await startFipsServer({
      keyPath: join(dir, "server.key"),
      seedUrls: [],
      transports: [new MemoryCarrier(peers)],
      getBlob: async (hash, peer) => {
        observedPeers.push({ hash, peer });
        if (hash === privateHash) {
          return store.canAccess(MAP_A, { fipsPeerId: peer })
            ? privateBytes
            : null;
        }
        if (hash === publicHash) {
          return store.canAccess(MAP_B, { fipsPeerId: peer })
            ? publicBytes
            : null;
        }
        return null;
      },
    });

    // Backwards compatibility check: 1-arg getBlob continues working cleanly.
    legacyServer = await startFipsServer({
      keyPath: join(dir, "legacy.key"),
      seedUrls: [],
      servicePort: 39118,
      transports: [new MemoryCarrier(peers)],
      getBlob: async (hash: string) => (hash === publicHash ? publicBytes : null),
    });

    const allowedCarrier = new MemoryCarrier(peers);
    const deniedCarrier = new MemoryCarrier(peers);
    allowedClient = new FipsClient({
      transports: () => [allowedCarrier],
      bootstrap: [
        { transport: "memory", addr: server.peerId },
        { transport: "memory", addr: legacyServer.peerId },
      ],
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
    };
    const legacyProvider = {
      peerId: legacyServer.peerId,
      seedUrls: ["wss://fixture.invalid/fips"],
      servicePort: 39118,
    };

    // Trigger handshake via public blob fetch so both clients initialize their FIPS identities.
    expect(await allowedClient.fetchBlob(publicHash, [provider])).toEqual(publicBytes);
    expect(await deniedClient.fetchBlob(publicHash, [provider])).toEqual(publicBytes);

    const allowedPeerId = allowedCarrier.identity;
    const deniedPeerId = deniedCarrier.identity;
    expect(allowedPeerId).toMatch(/^(02|03)[a-f0-9]{64}$/);
    expect(deniedPeerId).toMatch(/^(02|03)[a-f0-9]{64}$/);
    expect(allowedPeerId).not.toBe(deniedPeerId);

    // Before allowlisting, both peers are denied the private blob (indistinguishable from missing -> null).
    expect(await allowedClient.fetchBlob(privateHash, [provider])).toBeNull();
    expect(await deniedClient.fetchBlob(privateHash, [provider])).toBeNull();

    // Allowlist allowedClient via its 64-hex x-only key (verifying compressed -> x-only matching over real FIPS!).
    await store.setAllowedPubkeys(MAP_A, [allowedPeerId.slice(2)]);
    expect(await allowedClient.fetchBlob(privateHash, [provider])).toEqual(privateBytes);
    expect(await deniedClient.fetchBlob(privateHash, [provider])).toBeNull();

    // Allowlist via exact 66-hex compressed key works too.
    await store.setAllowedPubkeys(MAP_A, [allowedPeerId]);
    expect(await allowedClient.fetchBlob(privateHash, [provider])).toEqual(privateBytes);
    expect(await deniedClient.fetchBlob(privateHash, [provider])).toBeNull();

    // Every getBlob invocation received the authenticated requesting peer's compressed pubkey.
    expect(observedPeers.some((e) => e.hash === privateHash && e.peer === allowedPeerId)).toBe(true);
    expect(observedPeers.some((e) => e.hash === privateHash && e.peer === deniedPeerId)).toBe(true);

    // 1-arg legacy server still serves blobs cleanly.
    expect(await allowedClient.fetchBlob(publicHash, [legacyProvider])).toEqual(publicBytes);
  } finally {
    await allowedClient?.stop();
    await deniedClient?.stop();
    await server?.stop();
    await legacyServer?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
