import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
} from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import type { MapOffer } from "../packages/format/src/catalog";
import type { Manifest } from "../packages/format/src/index";
import { publishAnnouncement } from "../packages/hashtree/src/discovery";
import { adminAccess } from "../apps/server/admin-access";
import { corsPolicy, publicCors, publicPath } from "../apps/server/cors";
import { ServerIdentity } from "../apps/server/identity";
import { MapDiscovery } from "../apps/server/discovery";
import { Preparations } from "../apps/server/preparations";
import {
  CanonicalSnapshotManager,
  DEFAULT_CANONICAL_COMPILER_PIN,
  SNAPSHOT_ANNOUNCEMENT_KIND,
  canonicalSnapshotDTag,
  classifySourceCompatibility,
  extractMapPbfSha256,
  normalizeSnapshotAnnouncement,
  resolveBasecaseSnapshot,
  serializeSnapshotAnnouncement,
  signSnapshotAnnouncement,
  verifySnapshotAnnouncement,
  type SnapshotAnnouncementContent,
} from "../apps/server/canonical-snapshot";
import { localRelay } from "./helpers/nostr-relay";
import { pluginFixture } from "./helpers/plugin-fixture";
import { buildBrowserApp } from "../scripts/build-web";

const ORIGIN = "http://127.0.0.1:3100";
const PLANET_SHA_APRIL = "1".repeat(64);
const PLANET_SHA_MAY = "2".repeat(64);
const PLANET_SHA_OLD = "3".repeat(64);
const REGIONAL_SHA = "4".repeat(64);
const OCEAN_SHA = "5".repeat(64);
const COMPOSITE_SHA = "6".repeat(64);

function sameOriginJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function queryRelayEvents(
  relayUrl: string,
  filters: Record<string, unknown>[],
): Promise<Event[]> {
  return new Promise<Event[]>((resolve, reject) => {
    const ws = new WebSocket(relayUrl);
    const events: Event[] = [];
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out waiting for relay EOSE"));
    }, 5_000);
    ws.onopen = () => {
      ws.send(JSON.stringify(["REQ", "snap-sub", ...filters]));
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

async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition; last value: ${JSON.stringify(last)}`);
    }
    await Bun.sleep(25);
    last = await fn();
  }
  return last;
}

function makeOffer(
  id: string,
  name: string,
  manifestOverrides: Partial<Manifest> = {},
): { id: string; path: string; offer: MapOffer } {
  const manifest: Manifest = {
    format: "atlas",
    version: 1,
    name,
    snapshot: "f".repeat(64),
    source: {
      url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
      sha256: PLANET_SHA_APRIL,
      attribution: "© OpenStreetMap contributors · ODbL",
    },
    bounds: [11.25, 40.98, 22.5, 48.92],
    minZoom: 5,
    maxZoom: 16,
    tileLayers: ["land", "water", "roads"],
    features: 100,
    peaks: 0,
    places: [],
    capabilities: ["vector-rendering"],
    limitations: [],
    ...manifestOverrides,
  };
  return {
    id,
    path: `/tmp/${id}.atlas`,
    offer: {
      id,
      url: `/maps/${id}.atlas`,
      api: `/maps/${id}/api`,
      bytes: 1024,
      manifest,
    },
  };
}

/** Seed a complete verified cached PBF source fixture inside `<sourcesDir>` so `verifiedSources()` accepts it. */
async function seedVerifiedPbfSource(
  sourcesDir: string,
  opts: {
    id: string;
    kind: "planet" | "europe";
    name: string;
    url: string;
    payload: string;
  },
): Promise<{ id: string; sha256: string; bytes: number }> {
  await mkdir(sourcesDir, { recursive: true });
  const bytes = new TextEncoder().encode(opts.payload);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const md5 = createHash("md5").update(bytes).digest("hex");
  const now = new Date().toISOString();
  await writeFile(join(sourcesDir, `${opts.id}.osm.pbf`), bytes);
  await writeFile(
    join(sourcesDir, `${opts.id}.json`),
    JSON.stringify({
      id: opts.id,
      kind: opts.kind,
      name: opts.name,
      url: opts.url,
      bytes: bytes.length,
      etag: `"${md5}"`,
      lastModified: now,
      md5,
      inspectedAt: now,
      sha256,
      state: "ready",
      completed: bytes.length,
      updatedAt: now,
      message: "Verified",
    }),
  );
  await writeFile(
    join(sourcesDir, `${opts.id}.osm.pbf.source.json`),
    JSON.stringify({
      id: opts.id,
      sha256,
      bytes: bytes.length,
      url: opts.url,
      md5,
      verifiedAt: now,
    }),
  );
  return { id: opts.id, sha256, bytes: bytes.length };
}

describe("kind:30066 Monthly Canonical PBF Snapshot Announcement — Contract & Verification", () => {
  test("signs, canonically serializes, and strictly verifies kind:30066 announcements", () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const content: SnapshotAnnouncementContent = {
      version: 4,
      collection: "atlas-monthly",
      revision: "2026-04",
      publishedAt: "2026-04-01T00:00:00Z",
      planet: {
        url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
        sha256: PLANET_SHA_APRIL,
        bytes: 82_000_000_000,
        mirrors: ["https://mirror.example.org/planet-260401.osm.pbf"],
        osmTimestamp: "2026-04-01T00:00:00Z",
        sourceLabel: "OSM Planet 2026-04-01",
      },
      ocean: {
        url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
        sha256: OCEAN_SHA,
        bytes: 900_000_000,
      },
      compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN },
      notes: "April monthly canonical basecase.",
    };

    const event = signSnapshotAnnouncement(content, sk, 1_775_000_000);
    expect(event.kind).toBe(SNAPSHOT_ANNOUNCEMENT_KIND);
    expect(event.kind).toBe(30066);
    expect(verifyEvent(event)).toBe(true);
    expect(event.tags).toEqual([
      ["d", "atlas-snapshot/atlas-monthly/2026-04"],
      ["v", "4"],
      ["collection", "atlas-monthly"],
      ["revision", "2026-04"],
      ["planet-sha256", PLANET_SHA_APRIL],
      ["ocean-sha256", OCEAN_SHA],
      ["t", "atlas-snapshot"],
      ["t", "atlas-v4"],
    ]);

    const verified = verifySnapshotAnnouncement(event, { now: 1_775_000_010 });
    expect(verified.eventId).toBe(event.id);
    expect(verified.pubkey).toBe(pk);
    expect(verified.npub).toBe(npubEncode(pk));
    expect(verified.dTag).toBe("atlas-snapshot/atlas-monthly/2026-04");
    expect(verified.createdAt).toBe(1_775_000_000);
    expect(verified.content).toEqual(content);

    // Deterministic serialization regardless of input key ordering.
    const reordered = {
      notes: content.notes,
      compiler: content.compiler,
      ocean: content.ocean,
      planet: {
        sourceLabel: content.planet.sourceLabel,
        sha256: content.planet.sha256,
        url: content.planet.url,
        bytes: content.planet.bytes,
        osmTimestamp: content.planet.osmTimestamp,
        mirrors: content.planet.mirrors,
      },
      publishedAt: content.publishedAt,
      revision: content.revision,
      collection: content.collection,
      version: 4 as const,
    };
    expect(serializeSnapshotAnnouncement(reordered)).toBe(
      serializeSnapshotAnnouncement(content),
    );

    // Validation & tamper rejections.
    expect(() => canonicalSnapshotDTag("Bad Slug!", "2026-04")).toThrow();
    expect(() => canonicalSnapshotDTag("atlas-monthly", "2026-02-31")).toThrow();
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...content,
        planet: { ...content.planet, url: "file:///etc/passwd" },
      }),
    ).toThrow();
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...content,
        planet: { ...content.planet, sha256: "ABCD".repeat(16) },
      }),
    ).toThrow();
    expect(() =>
      verifySnapshotAnnouncement({ ...event, kind: 30064 }, { now: 1_775_000_010 }),
    ).toThrow();
    expect(() =>
      verifySnapshotAnnouncement(
        { ...event, content: event.content.replace("April", "Tampered") },
        { now: 1_775_000_010 },
      ),
    ).toThrow();
    expect(() =>
      verifySnapshotAnnouncement(event, {
        now: 1_775_000_010,
        trustedPubkeys: ["0".repeat(64)],
      }),
    ).toThrow();
  });

  test("classifies compatibility tiers and resolves basecase snapshots cleanly", () => {
    const sk = generateSecretKey();
    const event = signSnapshotAnnouncement(
      {
        version: 4,
        collection: "atlas-monthly",
        revision: "2026-04",
        publishedAt: "2026-04-01T00:00:00Z",
        planet: {
          url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
          sha256: PLANET_SHA_APRIL,
        },
        compiler: DEFAULT_CANONICAL_COMPILER_PIN,
      },
      sk,
    );
    const pin = verifySnapshotAnnouncement(event);

    expect(classifySourceCompatibility(PLANET_SHA_APRIL, null)).toMatchObject({
      tier: "unpinned",
      crossBuilderDeterministic: false,
      visualComposable: true,
    });
    expect(classifySourceCompatibility(PLANET_SHA_APRIL, pin)).toMatchObject({
      tier: "canonical-monthly",
      revision: "2026-04",
      expectedSha256: PLANET_SHA_APRIL,
      actualSha256: PLANET_SHA_APRIL,
      crossBuilderDeterministic: true,
      visualComposable: true,
    });
    expect(classifySourceCompatibility(REGIONAL_SHA, pin)).toMatchObject({
      tier: "regional-extract",
      revision: "2026-04",
      expectedSha256: PLANET_SHA_APRIL,
      actualSha256: REGIONAL_SHA,
      crossBuilderDeterministic: false,
      visualComposable: true,
    });

    const resolvedAuto = resolveBasecaseSnapshot(
      [
        { sha256: REGIONAL_SHA, name: "Austria Regional" },
        { sha256: PLANET_SHA_APRIL, name: "Planet 2026-04" },
      ],
      pin,
    );
    expect(resolvedAuto.canonicalCached).toBe(true);
    expect(resolvedAuto.snapshot).toBe(PLANET_SHA_APRIL);
    expect(resolvedAuto.compatibility.tier).toBe("canonical-monthly");

    const resolvedExplicit = resolveBasecaseSnapshot(
      [
        { sha256: REGIONAL_SHA, name: "Austria Regional" },
        { sha256: PLANET_SHA_APRIL, name: "Planet 2026-04" },
      ],
      pin,
      REGIONAL_SHA,
    );
    expect(resolvedExplicit.canonicalCached).toBe(true);
    expect(resolvedExplicit.snapshot).toBe(REGIONAL_SHA);
    expect(resolvedExplicit.compatibility.tier).toBe("regional-extract");
  });
});

describe("CanonicalSnapshotManager + MapDiscovery + HTTP & CORS Integration", () => {
  test("publishes kind:30066 to Nostr relays, lists in /admin/announcements, persists pin across restarts, discovers remote kind:30066, and computes mapCompatibility", async () => {
    const dir = await mkdtemp("/tmp/atlas-snapshot-server-");
    const relayA = localRelay();
    const relayB = localRelay();
    const deadRelayUrl = "ws://127.0.0.1:1";
    const access = adminAccess();

    try {
      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      const maps = [
        makeOffer("11111111-1111-4111-8111-111111111111", "Europe April Canonical", {
          source: {
            url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
            sha256: PLANET_SHA_APRIL,
            attribution: "© OSM",
          },
        }),
        makeOffer("22222222-2222-4222-8222-222222222222", "Austria Regional", {
          source: {
            url: "https://download.geofabrik.de/europe/austria-latest.osm.pbf",
            sha256: REGIONAL_SHA,
            attribution: "© OSM",
          },
        }),
        makeOffer("33333333-3333-4333-8333-333333333333", "Alps Canonical + Ocean", {
          source: {
            url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
            sha256: COMPOSITE_SHA,
            attribution: "© OSM",
            inputs: [
              {
                url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
                sha256: PLANET_SHA_APRIL,
                bytes: 82_000_000_000,
              },
              {
                url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
                sha256: OCEAN_SHA,
                bytes: 900_000_000,
              },
            ],
          },
        }),
        makeOffer("44444444-4444-4444-8444-444444444444", "Global Ocean Basemap", {
          capabilities: ["vector-rendering", "ocean-basemap"],
          source: {
            url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
            sha256: OCEAN_SHA,
            attribution: "© OSM",
          },
        }),
        makeOffer("55555555-5555-4555-8555-555555555555", "World Overview NE", {
          source: {
            url: "https://www.naturalearthdata.com/",
            sha256: "9".repeat(64),
            attribution: "Natural Earth",
          },
        }),
      ];

      expect(extractMapPbfSha256(maps[0]!.offer.manifest)).toBe(PLANET_SHA_APRIL);
      expect(extractMapPbfSha256(maps[2]!.offer.manifest)).toBe(PLANET_SHA_APRIL);
      expect(extractMapPbfSha256(maps[3]!.offer.manifest)).toBeNull();
      expect(extractMapPbfSha256(maps[4]!.offer.manifest)).toBeNull();

      let localSources: Array<{ id: string; sha256: string; bytes?: number; name?: string }> = [];

      const discovery = await MapDiscovery.open(
        join(dir, "hashtree"),
        access,
        () => maps,
        { identity },
      );
      await discovery.setDelivery({
        origin: ORIGIN,
        httpEnabled: true,
        fips: [],
        relays: [relayA.url, relayB.url, deadRelayUrl],
      });

      const manager = await CanonicalSnapshotManager.open({
        dataDir: dir,
        access,
        identity,
        discovery,
        maps: () => maps,
        getLocalSources: async () => localSources,
      });
      discovery.getActiveCanonicalSnapshot = () => manager.getActive();

      try {
        // Initially unpinned.
        const initialPub = await manager.handle(
          new Request(`${ORIGIN}/canonical-snapshot`),
          "127.0.0.1",
        );
        expect(initialPub?.status).toBe(200);
        expect(await initialPub!.json()).toEqual({
          active: null,
          serverNpub: identity.npub,
        });

        const initialAdmin = await manager.handle(
          new Request(`${ORIGIN}/admin/canonical-snapshot`),
          "127.0.0.1",
        );
        expect(initialAdmin?.status).toBe(200);
        const initialAdminBody = await initialAdmin!.json();
        expect(initialAdminBody.active).toBeNull();
        expect(initialAdminBody.canonicalCached).toBe(false);
        expect(initialAdminBody.mapCompatibility[maps[0]!.id].tier).toBe("unpinned");
        expect(initialAdminBody.mapCompatibility[maps[3]!.id]).toBeUndefined();
        expect(initialAdminBody.mapCompatibility[maps[4]!.id]).toBeUndefined();

        // Publish + pin April monthly canonical basecase.
        const pubRes = await manager.handle(
          sameOriginJson("/admin/canonical-snapshot/publish", {
            collection: "atlas-monthly",
            revision: "2026-04",
            planet: {
              url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
              sha256: PLANET_SHA_APRIL,
              bytes: 82_000_000_000,
              sourceLabel: "Planet 2026-04-01",
            },
            ocean: {
              url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
              sha256: OCEAN_SHA,
              bytes: 900_000_000,
            },
            notes: "April monthly basecase",
            pinAsActive: true,
          }),
          "127.0.0.1",
        );
        expect(pubRes?.status).toBe(201);
        const pubBody = await pubRes!.json();
        expect(pubBody.announcement.pubkey).toBe(identity.pubkeyHex);
        expect(pubBody.announcement.npub).toBe(identity.npub);
        expect(pubBody.announcement.dTag).toBe("atlas-snapshot/atlas-monthly/2026-04");
        expect(pubBody.announcement.content.compiler).toEqual(
          DEFAULT_CANONICAL_COMPILER_PIN,
        );
        expect(pubBody.announcement.rawEvent.kind).toBe(30066);
        expect(pubBody.relays.published.sort()).toEqual(
          [relayA.url, relayB.url].sort(),
        );
        expect(pubBody.relays.failed).toEqual([deadRelayUrl]);

        // Both live relays actually received the signed kind:30066 event!
        const relayAEvents = await queryRelayEvents(relayA.url, [{ kinds: [30066] }]);
        expect(relayAEvents).toHaveLength(1);
        expect(relayAEvents[0]!.id).toBe(pubBody.announcement.eventId);
        const relayBEvents = await queryRelayEvents(relayB.url, [{ kinds: [30066] }]);
        expect(relayBEvents).toHaveLength(1);
        expect(relayBEvents[0]!.id).toBe(pubBody.announcement.eventId);

        // Discovery signed announcements inspector includes kind:30066!
        const annRes = await discovery.handle(
          new Request(`${ORIGIN}/admin/announcements`),
          "127.0.0.1",
        );
        expect(annRes?.status).toBe(200);
        const annBody = await annRes!.json();
        expect(annBody.canonicalSnapshots).toHaveLength(1);
        expect(annBody.canonicalSnapshots[0].kind).toBe(30066);
        expect(annBody.canonicalSnapshots[0].id).toBe(pubBody.announcement.eventId);
        expect(
          annBody.canonicalSnapshots[0].relayStatuses.find(
            (r: any) => r.relay === relayA.url,
          )?.status,
        ).toBe("ok");
        expect(
          annBody.canonicalSnapshots[0].relayStatuses.find(
            (r: any) => r.relay === deadRelayUrl,
          )?.status,
        ).toBe("error");

        // GET /discovery includes canonicalSnapshots & activeCanonicalSnapshot.
        const discRes = await discovery.handle(
          new Request(`${ORIGIN}/discovery`),
          "127.0.0.1",
        );
        const discBody = await discRes!.json();
        expect(discBody.canonicalSnapshots).toHaveLength(1);
        expect(discBody.activeCanonicalSnapshot.id).toBe(pubBody.announcement.eventId);

        // Before caching locally: canonicalCached=false, mapCompatibility distinguishes canonical vs regional vs ocean/overview.
        const adminUncached = await (
          await manager.handle(
            new Request(`${ORIGIN}/admin/canonical-snapshot`),
            "127.0.0.1",
          )
        )!.json();
        expect(adminUncached.canonicalCached).toBe(false);
        expect(adminUncached.cachedSourceId).toBeUndefined();
        expect(adminUncached.mapCompatibility[maps[0]!.id]).toMatchObject({
          tier: "canonical-monthly",
          revision: "2026-04",
          crossBuilderDeterministic: true,
          visualComposable: true,
        });
        expect(adminUncached.mapCompatibility[maps[1]!.id]).toMatchObject({
          tier: "regional-extract",
          revision: "2026-04",
          expectedSha256: PLANET_SHA_APRIL,
          actualSha256: REGIONAL_SHA,
          crossBuilderDeterministic: false,
          visualComposable: true,
        });
        expect(adminUncached.mapCompatibility[maps[2]!.id]).toMatchObject({
          tier: "canonical-monthly",
          revision: "2026-04",
        });
        expect(adminUncached.mapCompatibility[maps[3]!.id]).toBeUndefined();
        expect(adminUncached.mapCompatibility[maps[4]!.id]).toBeUndefined();

        // Once the canonical PBF is cached locally, canonicalCached=true & cachedSourceId is reported.
        localSources = [
          {
            id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            sha256: PLANET_SHA_APRIL,
            bytes: 82_000_000_000,
            name: "Planet 2026-04-01",
          },
        ];
        const adminCached = await (
          await manager.handle(
            new Request(`${ORIGIN}/admin/canonical-snapshot`),
            "127.0.0.1",
          )
        )!.json();
        expect(adminCached.canonicalCached).toBe(true);
        expect(adminCached.cachedSourceId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

        // Remote third-party curator publishes a May kind:30066 announcement to relayA!
        const curatorSk = generateSecretKey();
        const curatorPk = getPublicKey(curatorSk);
        const nowSec = Math.floor(Date.now() / 1000);
        const mayEvent = signSnapshotAnnouncement(
          {
            version: 4,
            collection: "earthly-monthly",
            revision: "2026-05",
            publishedAt: "2026-05-01T00:00:00Z",
            planet: {
              url: "https://planet.openstreetmap.org/pbf/planet-260501.osm.pbf",
              sha256: PLANET_SHA_MAY,
              sourceLabel: "Planet 2026-05-01",
            },
            compiler: DEFAULT_CANONICAL_COMPILER_PIN,
          },
          curatorSk,
          nowSec,
        );
        // Also publish a forged/tampered kind:30066 event to verify rejection.
        const tamperedEvent: Event = {
          ...mayEvent,
          id: "0".repeat(64),
          content: mayEvent.content.replace("2026-05", "2026-09"),
        };
        await publishAnnouncement(relayA.url, mayEvent);
        await publishAnnouncement(relayA.url, tamperedEvent);

        // Live subscription (and/or ?refresh=1) discovers the valid May announcement and rejects the tampered one.
        const discoveredAfter = await waitFor(
          () => discovery.discoveredSnapshotAnnouncements(),
          (list) => list.some((item) => item.eventId === mayEvent.id),
        );
        expect(discoveredAfter.some((item) => item.eventId === mayEvent.id)).toBe(true);
        expect(discoveredAfter.some((item) => item.eventId === tamperedEvent.id)).toBe(
          false,
        );

        // Pin the discovered remote curator announcement by eventId!
        const pinRemoteRes = await manager.handle(
          sameOriginJson("/admin/canonical-snapshot/pin", {
            eventId: mayEvent.id,
          }),
          "127.0.0.1",
        );
        expect(pinRemoteRes?.status).toBe(200);
        const pinRemoteBody = await pinRemoteRes!.json();
        expect(pinRemoteBody.active.eventId).toBe(mayEvent.id);
        expect(pinRemoteBody.active.pubkey).toBe(curatorPk);
        expect(pinRemoteBody.canonicalCached).toBe(false);

        // Verify persistence on disk (<dataDir>/canonical-snapshot.json) survives manager restart.
        const persistedRaw = JSON.parse(
          await readFile(join(dir, "canonical-snapshot.json"), "utf8"),
        );
        expect(persistedRaw.activeEvent.id).toBe(mayEvent.id);

        const reloadedManager = await CanonicalSnapshotManager.open({
          dataDir: dir,
          access,
          identity,
          discovery,
          maps: () => maps,
          getLocalSources: async () => localSources,
        });
        expect(reloadedManager.getActive()?.eventId).toBe(mayEvent.id);
        await reloadedManager.close();

        // Pin directly via a signed raw `event` (not previously on relays).
        const directEvent = signSnapshotAnnouncement(
          {
            version: 4,
            collection: "atlas-monthly",
            revision: "2026-06",
            publishedAt: "2026-06-01T00:00:00Z",
            planet: {
              url: "https://planet.openstreetmap.org/pbf/planet-260601.osm.pbf",
              sha256: PLANET_SHA_APRIL,
            },
            compiler: DEFAULT_CANONICAL_COMPILER_PIN,
          },
          curatorSk,
          nowSec + 1,
        );
        const pinDirectRes = await manager.handle(
          sameOriginJson("/admin/canonical-snapshot/pin", {
            event: directEvent,
          }),
          "127.0.0.1",
        );
        expect(pinDirectRes?.status).toBe(200);
        const pinDirectBody = await pinDirectRes!.json();
        expect(pinDirectBody.active.eventId).toBe(directEvent.id);
        expect(pinDirectBody.canonicalCached).toBe(true);
        expect(pinDirectBody.cachedSourceId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

        // Invalid pin requests return proper error status codes.
        const missingPinRes = await manager.handle(
          sameOriginJson("/admin/canonical-snapshot/pin", {
            eventId: "e".repeat(64),
          }),
          "127.0.0.1",
        );
        expect(missingPinRes?.status).toBe(404);

        const badPinRes = await manager.handle(
          sameOriginJson("/admin/canonical-snapshot/pin", {
            event: tamperedEvent,
          }),
          "127.0.0.1",
        );
        expect(badPinRes?.status).toBe(400);

        // Unpin clears active pin and persists null.
        const unpinRes = await manager.handle(
          sameOriginJson("/admin/canonical-snapshot/pin", { unpin: true }),
          "127.0.0.1",
        );
        expect(unpinRes?.status).toBe(200);
        expect(await unpinRes!.json()).toEqual({
          active: null,
          canonicalCached: false,
        });
        expect(manager.getActive()).toBeNull();
      } finally {
        await manager.close();
        await discovery.close();
        await identity.close();
      }
    } finally {
      relayA.close();
      relayB.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("enforces public CORS on GET /canonical-snapshot and blocks cross-origin/unauthenticated admin routes", async () => {
    const dir = await mkdtemp("/tmp/atlas-snapshot-cors-");
    const token = "super-secret-admin-token-1234";
    const access = adminAccess("", "", { token });
    const origins = corsPolicy("*");

    try {
      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      const discovery = await MapDiscovery.open(
        join(dir, "hashtree"),
        access,
        () => [],
        { identity, publishRelay: async () => {} },
      );
      const manager = await CanonicalSnapshotManager.open({
        dataDir: dir,
        access,
        identity,
        discovery,
      });

      try {
        expect(publicPath("/canonical-snapshot")).toBe(true);
        expect(publicPath("/admin/canonical-snapshot")).toBe(false);
        expect(publicPath("/admin/canonical-snapshot/publish")).toBe(false);
        expect(publicPath("/admin/canonical-snapshot/pin")).toBe(false);

        // Cross-origin GET /canonical-snapshot succeeds publicly with CORS headers.
        const publicReq = new Request(`${ORIGIN}/canonical-snapshot`, {
          method: "GET",
          headers: { Origin: "https://earthly.city" },
        });
        const publicRes = await publicCors(publicReq, origins, async () => {
          return (
            (await manager.handle(publicReq, "203.0.113.10")) ??
            new Response("Not found", { status: 404 })
          );
        });
        expect(publicRes.status).toBe(200);
        expect(publicRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
        const publicBody = await publicRes.json();
        expect(publicBody.serverNpub).toBe(identity.npub);
        expect(publicBody.active).toBeNull();

        // Cross-origin GET /admin/canonical-snapshot is blocked by publicCors.
        const crossAdminReq = new Request(`${ORIGIN}/admin/canonical-snapshot`, {
          method: "GET",
          headers: {
            Origin: "https://evil.example",
            Authorization: `Bearer ${token}`,
          },
        });
        const crossAdminRes = await publicCors(
          crossAdminReq,
          origins,
          async () =>
            (await manager.handle(crossAdminReq, "127.0.0.1")) ??
            new Response("Not found", { status: 404 }),
        );
        expect(crossAdminRes.status).toBe(403);

        // Unauthenticated GET /admin/canonical-snapshot returns 401.
        const unauthRes = await manager.handle(
          new Request(`${ORIGIN}/admin/canonical-snapshot`),
          "127.0.0.1",
        );
        expect(unauthRes?.status).toBe(401);

        // Authenticated GET /admin/canonical-snapshot succeeds.
        const authRes = await manager.handle(
          new Request(`${ORIGIN}/admin/canonical-snapshot`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
          "127.0.0.1",
        );
        expect(authRes?.status).toBe(200);

        // Cross-origin POST /admin/canonical-snapshot/publish is rejected with 403.
        const crossPostRes = await manager.handle(
          new Request(`${ORIGIN}/admin/canonical-snapshot/publish`, {
            method: "POST",
            headers: {
              Origin: "https://evil.example",
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              revision: "2026-04",
              planet: {
                url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
                sha256: PLANET_SHA_APRIL,
              },
            }),
          }),
          "127.0.0.1",
        );
        expect(crossPostRes?.status).toBe(403);

        // Non-JSON POST /admin/canonical-snapshot/pin is rejected with 403.
        const badContentType = await manager.handle(
          new Request(`${ORIGIN}/admin/canonical-snapshot/pin`, {
            method: "POST",
            headers: {
              Origin: ORIGIN,
              "Content-Type": "text/plain",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ unpin: true }),
          }),
          "127.0.0.1",
        );
        expect(badContentType?.status).toBe(403);
      } finally {
        await manager.close();
        await discovery.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Preparations Batch Auto-Defaulting & Live Server Wiring", () => {
  test("world-geometry batches auto-default to locally cached canonical PBF and persist canonicalRevision/compatibilityTier on batchMeta", async () => {
    const dir = await mkdtemp("/tmp/atlas-snapshot-prep-");
    const access = adminAccess();
    const sourcesDir = join(dir, "sources");
    const hostedDir = join(dir, "hosted");
    await mkdir(hostedDir, { recursive: true });

    // Stub preparation worker that stays idle briefly then exits cleanly when cancelled on close().
    const stubWorker = join(dir, "stub-worker.ts");
    await writeFile(
      stubWorker,
      `process.on("message", (msg: any) => { if (msg?.type === "cancel") process.exit(0); });\nsetTimeout(() => process.exit(0), 15_000);\n`,
    );

    try {
      // Seed two planet PBFs (older one sorts first by ID!) and one regional PBF.
      const oldPlanet = await seedVerifiedPbfSource(sourcesDir, {
        id: "00000000000000000000000000000001",
        kind: "planet",
        name: "Planet 2026-03 (Old)",
        url: "https://planet.openstreetmap.org/pbf/planet-260301.osm.pbf",
        payload: "older-planet-pbf-bytes",
      });
      const canonicalPlanet = await seedVerifiedPbfSource(sourcesDir, {
        id: "ffffffffffffffffffffffffffffffff",
        kind: "planet",
        name: "Planet 2026-04 (Canonical)",
        url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
        payload: "canonical-april-planet-pbf-bytes",
      });
      const regionalSource = await seedVerifiedPbfSource(sourcesDir, {
        id: "88888888888888888888888888888888",
        kind: "europe",
        name: "Europe Regional Extract",
        url: "https://download.geofabrik.de/europe-latest.osm.pbf",
        payload: "regional-europe-extract-bytes",
      });
      expect(oldPlanet.sha256).not.toBe(canonicalPlanet.sha256);

      const sk = generateSecretKey();
      const canonicalPin = verifySnapshotAnnouncement(
        signSnapshotAnnouncement(
          {
            version: 4,
            collection: "atlas-monthly",
            revision: "2026-04",
            publishedAt: "2026-04-01T00:00:00Z",
            planet: {
              url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
              sha256: canonicalPlanet.sha256,
              bytes: canonicalPlanet.bytes,
            },
            compiler: DEFAULT_CANONICAL_COMPILER_PIN,
          },
          sk,
        ),
      );

      const preparations = await Preparations.open(
        hostedDir,
        undefined,
        undefined,
        access,
        {
          workerPath: stubWorker,
          getActiveCanonicalPin: () => canonicalPin,
        },
      );

      try {
        // 1. Omitting cachedSourceId auto-selects the pinned canonical PBF (NOT the older planet PBF!).
        const canonicalBatch = await preparations.createBatch({
          template: "world-geometry",
          shards: ["z5/17/11"],
          allowStorageRisk: true,
        });
        expect(canonicalBatch.queuedCount).toBe(1);
        expect(canonicalBatch.canonicalRevision).toBe("2026-04");
        expect(canonicalBatch.compatibilityTier).toBe("canonical-monthly");
        expect(canonicalBatch.manifestRevision).toBe("2026-04");
        expect(canonicalBatch.jobs[0]!.cachedSource?.id).toBe(canonicalPlanet.id);
        expect(canonicalBatch.jobs[0]!.cachedSource?.sha256).toBe(
          canonicalPlanet.sha256,
        );
        expect(canonicalBatch.jobs[0]!.batchMeta?.manifestRevision).toBe("2026-04");
        expect(canonicalBatch.jobs[0]!.batchMeta?.canonicalRevision).toBe("2026-04");
        expect(canonicalBatch.jobs[0]!.batchMeta?.compatibilityTier).toBe(
          "canonical-monthly",
        );

        // 2. Explicitly picking a regional extract records compatibilityTier="regional-extract".
        const regionalBatch = await preparations.createBatch({
          template: "world-geometry",
          shards: ["z5/16/11"],
          cachedSourceId: regionalSource.id,
          allowStorageRisk: true,
        });
        expect(regionalBatch.queuedCount).toBe(1);
        expect(regionalBatch.canonicalRevision).toBe("2026-04");
        expect(regionalBatch.compatibilityTier).toBe("regional-extract");
        expect(regionalBatch.manifestRevision).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(regionalBatch.jobs[0]!.cachedSource?.id).toBe(regionalSource.id);
        expect(regionalBatch.jobs[0]!.batchMeta?.compatibilityTier).toBe(
          "regional-extract",
        );

        // 3. GET /admin/preparations includes activeCanonicalSnapshot metadata.
        const prepStatusRes = await preparations.handle(
          new Request(`${ORIGIN}/admin/preparations`),
          "127.0.0.1",
        );
        expect(prepStatusRes?.status).toBe(200);
        const prepStatus = await prepStatusRes!.json();
        expect(prepStatus.activeCanonicalSnapshot?.eventId).toBe(
          canonicalPin.eventId,
        );
      } finally {
        await preparations.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("live apps/server/index.ts serves /canonical-snapshot with public CORS and /admin/canonical-snapshot* end-to-end", async () => {
    const dir = await mkdtemp("/tmp/atlas-live-canonical-");
    const relay = localRelay();
    const fixture = await pluginFixture();
    const atlasPath = join(dir, "demo.atlas");
    await Bun.write(atlasPath, fixture.bytes);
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
        ATLAS_DISCOVERY_RELAYS: relay.url,
        ATLAS_CORS_ORIGINS: "*",
        ATLAS_DISCOVERY_AUTO: "0",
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
          setTimeout(() => reject(new Error("Timed out starting server")), 15_000),
        ),
      ]);

      // Public CORS GET /canonical-snapshot before publishing.
      const pub0 = await fetch(`${origin}/canonical-snapshot`, {
        headers: { Origin: "https://earthly.city" },
      });
      expect(pub0.status).toBe(200);
      expect(pub0.headers.get("Access-Control-Allow-Origin")).toBe("*");
      const pub0Body = await pub0.json();
      expect(pub0Body.active).toBeNull();
      expect(pub0Body.serverNpub).toMatch(/^npub1/);

      // Cross-origin GET /admin/canonical-snapshot is blocked with 403.
      const crossAdmin = await fetch(`${origin}/admin/canonical-snapshot`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(crossAdmin.status).toBe(403);

      // Publish & pin via POST /admin/canonical-snapshot/publish.
      const publishRes = await fetch(
        `${origin}/admin/canonical-snapshot/publish`,
        {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            revision: "2026-04",
            planet: {
              url: "https://planet.openstreetmap.org/pbf/planet-260401.osm.pbf",
              sha256: PLANET_SHA_APRIL,
              sourceLabel: "April Planet",
            },
            pinAsActive: true,
          }),
        },
      );
      expect(publishRes.status).toBe(201);
      const published = await publishRes.json();
      expect(published.announcement.rawEvent.kind).toBe(30066);
      expect(published.relays.published).toEqual([`${relay.url}/`]);
      expect(published.relays.failed).toEqual([]);

      // Public GET /canonical-snapshot now returns the active pinned announcement.
      const pub1 = await fetch(`${origin}/canonical-snapshot`, {
        headers: { Origin: "https://earthly.city" },
      });
      expect(pub1.status).toBe(200);
      const pub1Body = await pub1.json();
      expect(pub1Body.active.eventId).toBe(published.announcement.eventId);

      // Admin GET /admin/canonical-snapshot returns active + discovered + mapCompatibility.
      const adminRes = await fetch(`${origin}/admin/canonical-snapshot`);
      expect(adminRes.status).toBe(200);
      const adminBody = await adminRes.json();
      expect(adminBody.active.eventId).toBe(published.announcement.eventId);
      expect(adminBody.discovered.length).toBeGreaterThanOrEqual(1);
      expect(adminBody.canonicalCached).toBe(false);
      expect(adminBody.mapCompatibility.demo).toBeDefined();

      // Persistence file exists in <dataDir>/canonical-snapshot.json.
      const st = await stat(join(dir, "canonical-snapshot.json"));
      expect(st.isFile()).toBe(true);
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      relay.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
