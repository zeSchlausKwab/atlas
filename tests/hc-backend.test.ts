import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
} from "nostr-tools/pure";
import { npubEncode, nsecEncode } from "nostr-tools/nip19";
import { toHex } from "@hashtree/core";
import {
  FORMAT_VERSION,
  HEADER_SIZE,
  parseHeader,
  type Manifest,
} from "../packages/format/src/index";
import { StreamWriter } from "../packages/cli/src/stream-writer";
import { parseAnnouncement } from "../packages/hashtree/src/discovery";
import { verifyRootManifestEvent } from "../packages/format/src/root-manifest";
import {
  Z5_INHABITED_CELLS,
  Z5_LAND_CELL_MAP,
  isInhabitedZ5Shard,
  z5CellsByContinent,
  z5LandMaskSummary,
} from "../packages/provisioning/src/z5-land-mask";
import { buildBatchPlan } from "../packages/provisioning/src/batch-shards";
import {
  PreparationStore,
  preparationIdentity,
  type PreparationRecipe,
} from "../packages/provisioning/src/preparation-store";
import { adminAccess } from "../apps/server/admin-access";
import { ServerIdentity } from "../apps/server/identity";
import { MapDiscovery } from "../apps/server/discovery";
import { MapAccessStore } from "../apps/server/map-access";
import {
  NativeFipsManager,
  parseNativeFipsUplinks,
  translateNativeFipsHealth,
  type NativeFipsStatusFile,
  type SpawnedPeerHandle,
} from "../apps/server/native-fips";
import { FipsHosting } from "../apps/server/fips-hosting";
import {
  HttpsDeliveryManager,
  generateCaddyfileSnippet,
  validateHttpsBaseUrl,
} from "../apps/server/https-test";
import { HostedLibrary } from "../apps/server/library";
import { servePackage } from "../apps/server/ranges";
import { PackageSource } from "../apps/server/package-source";
import { Federation } from "../apps/server/federation";
import { ArchiveUploads } from "../apps/server/archive-uploads";
import { Preparations } from "../apps/server/preparations";
import { AtlasEngine } from "../packages/operations/src/index";
import { workspaceFixture } from "./helpers/workspace-fixture";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const ORIGIN = "http://127.0.0.1:3100";

function sameOriginJson(path: string, body: unknown, method = "POST"): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Build a real minimal ATLAS v4 `.atlas` archive on disk with valid `ATLAS001` v4 header, `FAM1` Merkle roots, and canonical shard tag. */
async function writeV4ShardArchive(
  filePath: string,
  options: { name: string; shard?: string; extraBlock?: string } = {
    name: "Central Europe v4",
    shard: "z5/17/11",
  },
): Promise<{ path: string; bytes: number; manifest: Manifest }> {
  const writer = await new StreamWriter(filePath, 64 * MIB).open();
  await writer.add({
    key: "tile/roads/5/17/11",
    bytes: new TextEncoder().encode(
      `v4-road-payload-${options.shard ?? "custom"}-${options.extraBlock ?? "a"}`,
    ),
    features: 42,
  });
  await writer.add({
    key: "routing/driving/5/17/11",
    bytes: new TextEncoder().encode("v4-driving-graph-bytes"),
    features: 12,
  });
  await writer.add({
    key: "search/locations",
    bytes: new TextEncoder().encode("v4-search-index"),
    features: 8,
  });
  await writer.add({
    key: "ai-scene/index",
    bytes: new TextEncoder().encode("v4-ai-scene-index"),
    features: 4,
  });
  const baseManifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: options.name,
    ...(options.shard ? { shard: options.shard } : {}),
    source: {
      url: "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf",
      sha256: "a".repeat(64),
      attribution: "© OpenStreetMap contributors · ODbL",
    },
    bounds: [11.25, 40.98, 22.5, 48.92],
    minZoom: 5,
    maxZoom: 16,
    tileLayers: ["land", "water", "roads"],
    features: 62,
    peaks: 0,
    places: [],
    labelZoom: 12,
    featureZoom: 12,
    featureSchema: 2,
    featureKinds: ["objects"],
    capabilities: [
      "vector-rendering",
      "routing:driving",
      "search",
      "ai-scene",
      "feature-extraction",
    ],
    limitations: [],
  };
  const bytes = await writer.finish(baseManifest);
  // Read back finalized manifest (includes snapshot + families)
  const buf = new Uint8Array(await Bun.file(filePath).arrayBuffer());
  const header = parseHeader(buf.subarray(0, HEADER_SIZE));
  expect(header.version).toBe(FORMAT_VERSION);
  const { AtlasReader, FileSource } = await import("../packages/format/src/reader");
  const reader = await new AtlasReader(new FileSource(Bun.file(filePath))).open();
  const manifest = reader.index.manifest;
  reader.dispose();
  return { path: filePath, bytes, manifest };
}

describe("1. Unified Server Identity & Nostr Profile", () => {
  test("auto-migrates legacy hashtree/host-key with 0600 permissions, never leaks nsec on GET, and embeds server profile in kind:0/30064/30065", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-id-");
    const publishedRelays: Array<{ url: string; event: Event }> = [];
    const publishRelay = async (url: string, event: Event) => {
      publishedRelays.push({ url, event });
    };
    const access = adminAccess();

    try {
      // Seed legacy hashtree/host-key before opening ServerIdentity
      const legacySk = generateSecretKey();
      const legacyPk = getPublicKey(legacySk);
      const legacyNpub = npubEncode(legacyPk);
      await mkdir(join(dir, "hashtree"), { recursive: true });
      await writeFile(join(dir, "hashtree", "host-key"), toHex(legacySk), {
        mode: 0o600,
      });

      const identity = await ServerIdentity.open(dir, {
        envSecretKey: "",
        getRelays: () => ["wss://relay.one.example", "wss://relay.two.example"],
        publishRelay,
      });

      expect(identity.pubkeyHex).toBe(legacyPk);
      expect(identity.npub).toBe(legacyNpub);
      expect(identity.keySource).toBe("migrated");
      expect(identity.migratedFromLegacy).toBe(true);
      const keyMode = (await stat(join(dir, "identity.key"))).mode & 0o777;
      expect(keyMode).toBe(0o600);

      // GET /admin/identity NEVER includes nsec or raw hex secret
      const getRes = await identity.handle(
        new Request(`${ORIGIN}/admin/identity`),
        "127.0.0.1",
        access,
      );
      expect(getRes?.status).toBe(200);
      const getText = await getRes!.text();
      expect(getText).not.toContain(nsecEncode(legacySk));
      expect(getText).not.toContain(toHex(legacySk));
      const getBody = JSON.parse(getText);
      expect(getBody.npub).toBe(legacyNpub);
      expect(getBody.pubkeyHex).toBe(legacyPk);
      expect(getBody.fipsKeyMatch).toBe(true);

      // POST /admin/identity/profile persists server-profile.json, signs & publishes kind:0
      const profRes = await identity.handle(
        sameOriginJson("/admin/identity/profile", {
          name: "Alpine Atlas Node",
          description: "High-speed European v4 map host",
          image: "https://maps.example.com/avatar.png",
          website: "https://maps.example.com",
          region: "EU Central · Vienna",
        }),
        "127.0.0.1",
        access,
      );
      expect(profRes?.status).toBe(200);
      const profBody = await profRes!.json();
      expect(profBody.profile.name).toBe("Alpine Atlas Node");
      expect(profBody.kind0Event.kind).toBe(0);
      expect(verifyEvent(profBody.kind0Event)).toBe(true);
      expect(JSON.parse(profBody.kind0Event.content)).toMatchObject({
        name: "Alpine Atlas Node",
        about: "High-speed European v4 map host",
        picture: "https://maps.example.com/avatar.png",
        website: "https://maps.example.com/",
      });
      expect(profBody.relayResults).toHaveLength(2);
      expect(profBody.relayResults.every((r: any) => r.ok)).toBe(true);

      // Reject unsafe image URL schemes
      const badImgRes = await identity.handle(
        sameOriginJson("/admin/identity/profile", {
          name: "Bad",
          image: "javascript:alert(1)",
        }),
        "127.0.0.1",
        access,
      );
      expect(badImgRes?.status).toBe(400);

      // Wire discovery with unified identity -> kind:30064 & kind:30065 embed `server` metadata & match pubkey
      const mapId = "11111111-1111-4111-8111-111111111111";
      const archive = await writeV4ShardArchive(join(dir, `${mapId}.atlas`), {
        name: "Central Europe v4",
        shard: "z5/17/11",
      });
      const discovery = await MapDiscovery.open(
        join(dir, "hashtree"),
        access,
        () => [
          {
            id: mapId,
            path: archive.path,
            offer: {
              id: mapId,
              url: `/maps/${mapId}.atlas`,
              api: `/maps/${mapId}/api`,
              bytes: archive.bytes,
              manifest: archive.manifest,
            },
          },
        ],
        { identity, publishRelay },
      );
      try {
        expect(discovery.pubkey).toBe(legacyPk);
        await discovery.setDelivery({
          origin: ORIGIN,
          httpEnabled: true,
          fips: [],
          relays: ["wss://relay.one.example"],
        });
        await discovery.publish(mapId, ORIGIN);
        await discovery.settled();
        const offerEvent = discovery.jobs.get(mapId)!.event!;
        expect(offerEvent.pubkey).toBe(legacyPk);
        expect(parseAnnouncement(offerEvent).offer.id).toBe(mapId);
        expect(JSON.parse(offerEvent.content).server).toMatchObject({
          name: "Alpine Atlas Node",
          description: "High-speed European v4 map host",
          image: "https://maps.example.com/avatar.png",
          region: "EU Central · Vienna",
        });

        // kind:30065 Root Manifest embeds `server` AND passes strict verifyRootManifestEvent
        const verifiedManifest = await discovery.publishRootManifest({
          collection: "europe-geometry",
          revision: "2026-12-08",
        });
        expect(verifiedManifest.pubkey).toBe(legacyPk);
        expect(verifyRootManifestEvent(verifiedManifest.event).pubkey).toBe(
          legacyPk,
        );
        expect(JSON.parse(verifiedManifest.event.content).server).toMatchObject({
          name: "Alpine Atlas Node",
          image: "https://maps.example.com/avatar.png",
        });

        // Reveal requires explicit confirm: true
        const revealNoConfirm = await identity.handle(
          sameOriginJson("/admin/identity/reveal", { confirm: false }),
          "127.0.0.1",
          access,
        );
        expect(revealNoConfirm?.status).toBe(400);
        const revealOk = await identity.handle(
          sameOriginJson("/admin/identity/reveal", { confirm: true }),
          "127.0.0.1",
          access,
        );
        expect(revealOk?.status).toBe(200);
        expect(await revealOk!.json()).toEqual({
          nsec: nsecEncode(legacySk),
          pubkeyHex: legacyPk,
          npub: legacyNpub,
        });

        // Import Bech32 nsec rotates live key in both identity & discovery
        identity.onKeyChange = async (newSk) => {
          await discovery.rotateIdentityKey(newSk);
        };
        const importedSk = generateSecretKey();
        const importedPk = getPublicKey(importedSk);
        const importRes = await identity.handle(
          sameOriginJson("/admin/identity/import", {
            secretKey: nsecEncode(importedSk),
            confirm: true,
          }),
          "127.0.0.1",
          access,
        );
        expect(importRes?.status).toBe(200);
        expect(identity.pubkeyHex).toBe(importedPk);
        expect(discovery.pubkey).toBe(importedPk);
        expect((await stat(identity.keyPath)).mode & 0o777).toBe(0o600);

        // Generate returns backupNsec once
        const genRes = await identity.handle(
          sameOriginJson("/admin/identity/generate", { confirm: true }),
          "127.0.0.1",
          access,
        );
        expect(genRes?.status).toBe(201);
        const genBody = await genRes!.json();
        expect(genBody.backupNsec).toMatch(/^nsec1/);
        expect(genBody.pubkeyHex).not.toBe(importedPk);
        expect(discovery.pubkey).toBe(genBody.pubkeyHex);

        // Announcements Inspector & Republish
        const annRes = await discovery.handle(
          new Request(`${ORIGIN}/admin/announcements`),
          "127.0.0.1",
        );
        expect(annRes?.status).toBe(200);
        const annBody = await annRes!.json();
        expect(annBody.npub).toBe(identity.npub);
        expect(annBody.kind0.kind).toBe(0);
        expect(annBody.maps).toHaveLength(1);
        expect(annBody.rootManifests).toHaveLength(1);
        expect(annBody.maps[0].event.pubkey).toBe(identity.pubkeyHex);

        const repubRes = await discovery.handle(
          sameOriginJson("/admin/announcements/republish", {}),
          "127.0.0.1",
        );
        expect(repubRes?.status).toBe(200);
        const repubBody = await repubRes!.json();
        expect(repubBody.republished).toEqual({
          kind0: true,
          maps: 1,
          rootManifests: 1,
        });
      } finally {
        await discovery.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ATLAS_SERVER_NSEC env override accepts Bech32 nsec and pins identity against key rotation", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-env-id-");
    const access = adminAccess();
    try {
      const envSk = generateSecretKey();
      const envPk = getPublicKey(envSk);
      const identity = await ServerIdentity.open(dir, {
        envSecretKey: nsecEncode(envSk),
      });
      expect(identity.pubkeyHex).toBe(envPk);
      expect(identity.keySource).toBe("env");
      const genRes = await identity.handle(
        sameOriginJson("/admin/identity/generate", { confirm: true }),
        "127.0.0.1",
        access,
      );
      expect(genRes?.status).toBe(409);
      await identity.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("2. Native Rust atlas-peer Supervision, Sidecar Mode & Plain-English Diagnostics", () => {
  test("supervised mode spawns with exact CLI flags, reloads on config update, and runs real v4 probe", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-fips-sup-");
    const access = adminAccess();
    const spawnedCalls: Array<{
      binary: string;
      args: string[];
      signals: Array<string | number | undefined>;
    }> = [];
    let nextPid = 41000;

    try {
      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      const mapId = "22222222-2222-4222-8222-222222222222";
      const archive = await writeV4ShardArchive(join(dir, `${mapId}.atlas`), {
        name: "Alps v4",
        shard: "z5/17/11",
      });
      const servedMaps = [
        {
          id: mapId,
          path: archive.path,
          offer: {
            id: mapId,
            url: `/maps/${mapId}.atlas`,
            api: `/maps/${mapId}/api`,
            bytes: archive.bytes,
            manifest: archive.manifest,
          },
        },
      ];
      const discovery = await MapDiscovery.open(
        join(dir, "hashtree"),
        access,
        () => servedMaps,
        { identity },
      );

      const fakeBinary = join(dir, "fake-atlas-peer");
      await writeFile(fakeBinary, "#!/bin/sh\n", { mode: 0o755 });

      const native = await NativeFipsManager.open({
        dataDir: dir,
        identity,
        rpcUpstream: "http://127.0.0.1:3100",
        maps: () => servedMaps,
        mode: "supervised",
        binaryPath: fakeBinary,
        autoStartOnOpen: false,
        spawnPeer: (binary, args, onLog): SpawnedPeerHandle => {
          const entry = {
            binary,
            args,
            signals: [] as Array<string | number | undefined>,
          };
          spawnedCalls.push(entry);
          const pid = nextPid++;
          onLog("atlas-peer started cleanly");
          const exited = Promise.withResolvers<number>();
          return {
            pid,
            exited: exited.promise,
            kill: (sig) => {
              entry.signals.push(sig);
              if (sig === "SIGTERM" || sig === "SIGKILL") {
                exited.resolve(0);
              }
            },
          };
        },
      });

      const fips = await FipsHosting.open({
        directory: join(dir, "fips"),
        origin: ORIGIN,
        discovery,
        access,
        native,
        rpc: async () => ({ status: 200, body: {} }),
      });

      try {
        // Start supervised daemon
        const startRes = await fips.handle(
          sameOriginJson("/admin/fips/start", {}),
          "127.0.0.1",
        );
        expect(startRes?.status).toBe(200);
        expect(spawnedCalls).toHaveLength(1);
        const args = spawnedCalls[0]!.args;
        expect(args).toContain("--identity-key");
        expect(args[args.indexOf("--identity-key") + 1]).toBe(identity.keyPath);
        expect(args).toContain("--host-data");
        expect(args[args.indexOf("--host-data") + 1]).toBe(dir);
        expect(args).toContain("--rpc-upstream");
        expect(args[args.indexOf("--rpc-upstream") + 1]).toBe(
          "http://127.0.0.1:3100",
        );
        expect(args).toContain("--status-file");
        expect(args[args.indexOf("--status-file") + 1]).toBe(
          join(dir, "fips", "native-status.json"),
        );
        expect(args).toContain("--server-profile");
        expect(args[args.indexOf("--server-profile") + 1]).toBe(
          identity.profilePath,
        );
        expect(args).toContain("--uplinks");

        // Configure uplink -> persists uplinks.json & sends SIGHUP reload
        const uplinkNpub = npubEncode(getPublicKey(generateSecretKey()));
        const cfgRes = await fips.handle(
          sameOriginJson("/admin/fips/config", {
            enabled: true,
            autoStart: true,
            uplinks: [
              {
                npub: uplinkNpub,
                address: "65.109.48.91:51820",
                transport: "udp",
                label: "EU Seed 1",
              },
            ],
          }),
          "127.0.0.1",
        );
        expect(cfgRes?.status).toBe(200);
        expect(spawnedCalls[0]!.signals).toContain("SIGHUP");
        const uplinksJson = JSON.parse(
          await readFile(join(dir, "fips", "uplinks.json"), "utf8"),
        );
        expect(uplinksJson.peers).toHaveLength(1);
        expect(uplinksJson.peers[0].peer).toBe(uplinkNpub);
        // Must NEVER emit duplicate `npub` alongside `peer` (atlas-peer serde deny_unknown_fields + alias="npub")
        expect("npub" in uplinksJson.peers[0]).toBe(false);
        expect(Object.keys(uplinksJson.peers[0]).sort()).toEqual([
          "address",
          "label",
          "peer",
          "transport",
        ]);
        expect(uplinksJson.peers[0].address).toBe("65.109.48.91:51820");

        // Uplink address validation requires numeric IPv4 or [IPv6]:port (rejects hostnames & wildcards)
        expect(() =>
          parseNativeFipsUplinks([
            { npub: uplinkNpub, address: "seed.example.com:42132", transport: "udp" },
          ]),
        ).toThrow();
        expect(() =>
          parseNativeFipsUplinks([
            { npub: uplinkNpub, address: "0.0.0.0:42132", transport: "udp" },
          ]),
        ).toThrow();
        expect(() =>
          parseNativeFipsUplinks([
            { npub: uplinkNpub, address: "[::]:42132", transport: "udp" },
          ]),
        ).toThrow();
        expect(
          parseNativeFipsUplinks([
            { npub: uplinkNpub, address: "[2001:db8::1]:51820", transport: "tcp" },
          ]),
        ).toEqual([
          { npub: uplinkNpub, address: "[2001:db8::1]:51820", transport: "tcp" },
        ]);

        // Simulate atlas-peer writing fresh native-status.json
        const statusPayload: NativeFipsStatusFile = {
          version: 1,
          updatedAt: new Date().toISOString(),
          pid: 41000,
          npub: identity.npub,
          pubkeyHex: identity.pubkeyHex,
          fipsAddress: "fd12:3456::1",
          state: "online",
          uplinks: [
            {
              address: "65.109.48.91:51820",
              npub: uplinkNpub,
              transport: "udp",
              connected: true,
              rttMs: 24,
              lastSeenAt: new Date().toISOString(),
            },
          ],
          maps: {
            readyCount: 1,
            v4Count: 1,
            indexedBlocks: 320,
            totalBytes: archive.bytes,
          },
          datagram: {
            port: 39020,
            requests: 14,
            chunksSent: 96,
            fecRecoveries: 1,
            bytesSent: 512000,
            activePeers: 2,
          },
          rpc: { port: 39019, requests: 5, errors: 0 },
          recentEvents: [
            {
              at: new Date().toISOString(),
              level: "info",
              message: "Connected to uplink 65.109.48.91:51820",
            },
          ],
        };
        await writeFile(
          native.statusFilePath,
          JSON.stringify(statusPayload, null, 2),
        );

        // GET /admin/fips reports online plain-English health
        const viewRes = await fips.handle(
          new Request(`${ORIGIN}/admin/fips`),
          "127.0.0.1",
        );
        expect(viewRes?.status).toBe(200);
        const view = await viewRes!.json();
        expect(view.engine).toBe("native");
        expect(view.mode).toBe("supervised");
        expect(view.health.status).toBe("online");
        expect(view.health.headline).toContain("Online");
        expect(view.health.detail).toContain("24 ms RTT");
        expect(view.identity.fipsKeyMatch).toBe(true);

        // POST /admin/fips/probe runs all 4 real live checks & passes
        const probeRes = await fips.handle(
          sameOriginJson("/admin/fips/probe", {}),
          "127.0.0.1",
        );
        expect(probeRes?.status).toBe(200);
        const probe = await probeRes!.json();
        expect(probe.ok).toBe(true);
        expect(probe.checks).toHaveLength(4);
        expect(probe.checks.map((c: any) => c.id)).toEqual([
          "daemonStatus",
          "uplinksConnected",
          "v4Catalog",
          "v4ArchiveRead",
        ]);
        expect(probe.checks[3].detail).toContain("ATLAS001 v4");

        // Restart & Stop
        const restartRes = await fips.handle(
          sameOriginJson("/admin/fips/restart", {}),
          "127.0.0.1",
        );
        expect(restartRes?.status).toBe(200);
        expect(spawnedCalls).toHaveLength(2);

        const stopRes = await fips.handle(
          sameOriginJson("/admin/fips/stop", {}),
          "127.0.0.1",
        );
        expect(stopRes?.status).toBe(200);
        expect((await stopRes!.json()).running).toBe(false);
      } finally {
        await fips.close();
        await discovery.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("sidecar mode reads native-status.json without spawning and translates degraded/key-mismatch health", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-fips-sidecar-");
    const access = adminAccess();
    let spawnCount = 0;

    try {
      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      // Pre-seed installer-written fips/uplinks.json WITHOUT native-config.json (sidecar startup must preserve it!)
      const installerUplinkNpub = npubEncode(getPublicKey(generateSecretKey()));
      const installerUplinksPayload = JSON.stringify(
        {
          peers: [
            {
              peer: installerUplinkNpub,
              transport: "udp",
              address: "65.109.48.91:42132",
            },
          ],
        },
        null,
        2,
      );
      await mkdir(join(dir, "fips"), { recursive: true });
      await writeFile(join(dir, "fips", "uplinks.json"), installerUplinksPayload);

      const discovery = await MapDiscovery.open(
        join(dir, "hashtree"),
        access,
        () => [],
        { identity },
      );
      const native = await NativeFipsManager.open({
        dataDir: dir,
        identity,
        rpcUpstream: "http://127.0.0.1:3100",
        maps: () => [],
        mode: "sidecar",
        spawnPeer: () => {
          spawnCount++;
          throw new Error("Should never spawn in sidecar mode");
        },
      });
      // Installer-written uplinks.json must be preserved verbatim & loaded into config.uplinks
      expect(await readFile(join(dir, "fips", "uplinks.json"), "utf8")).toBe(
        installerUplinksPayload,
      );
      expect((await native.view()).config.uplinks).toEqual([
        {
          npub: installerUplinkNpub,
          transport: "udp",
          address: "65.109.48.91:42132",
        },
      ]);
      const fips = await FipsHosting.open({
        directory: join(dir, "fips"),
        origin: ORIGIN,
        discovery,
        access,
        native,
        rpc: async () => ({ status: 200, body: {} }),
      });

      try {
        expect(spawnCount).toBe(0);
        const startRes = await fips.handle(
          sameOriginJson("/admin/fips/start", {}),
          "127.0.0.1",
        );
        expect(startRes?.status).toBe(409);
        expect((await startRes!.json()).managedExternally).toBe(true);

        // Stale/missing telemetry -> offline with systemd hint
        const offlineView = await (
          await fips.handle(new Request(`${ORIGIN}/admin/fips`), "127.0.0.1")
        )!.json();
        expect(offlineView.health.status).toBe("offline");
        expect(offlineView.health.hints.join(" ")).toContain("systemctl");

        // Key mismatch -> degraded
        const otherNpub = npubEncode(getPublicKey(generateSecretKey()));
        const health = translateNativeFipsHealth({
          mode: "sidecar",
          config: offlineView.config,
          running: true,
          binaryPath: null,
          telemetry: {
            version: 1,
            updatedAt: new Date().toISOString(),
            pid: 99,
            npub: otherNpub,
            pubkeyHex: "0".repeat(64),
            fipsAddress: "fd00::1",
            state: "online",
            uplinks: [],
            maps: { readyCount: 1, v4Count: 1, indexedBlocks: 10, totalBytes: 100 },
            datagram: { port: 39020, requests: 0, chunksSent: 0, fecRecoveries: 0, bytesSent: 0, activePeers: 0 },
            rpc: { port: 39019, requests: 0, errors: 0 },
          },
          statusFresh: true,
          serverNpub: identity.npub,
          keyPath: identity.keyPath,
          statusFilePath: native.statusFilePath,
          localV4Count: 1,
          lastError: null,
        });
        expect(health.status).toBe("degraded");
        expect(health.headline).toContain("Mismatch");
      } finally {
        await fips.close();
        await discovery.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("3. HTTPS Delivery, Per-Map Exposure, Live Self-Test & Caddy Origin Support", () => {
  test("manages https-config.json, enforces per-map fips-only/private exposure, validates URLs, and passes live 4-check 206 v4 self-test", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-https-");
    const access = adminAccess();
    const mapId = "33333333-3333-4333-8333-333333333333";

    try {
      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      const hostedDir = join(dir, "hosted");
      await mkdir(hostedDir, { recursive: true });
      const archive = await writeV4ShardArchive(join(hostedDir, `${mapId}.atlas`), {
        name: "Vienna v4",
        shard: "z5/17/11",
      });
      await writeFile(
        join(hostedDir, `${mapId}.json`),
        JSON.stringify({
          id: mapId,
          name: archive.manifest.name,
          createdAt: new Date().toISOString(),
          state: "ready",
          shard: "z5/17/11",
          selection: {
            snapshot: archive.manifest.snapshot,
            name: archive.manifest.name,
            polygon: [
              [11.25, 40.98],
              [22.5, 40.98],
              [22.5, 48.92],
              [11.25, 48.92],
            ],
            minZoom: 5,
            maxZoom: 16,
            layers: ["roads"],
            placeNames: false,
            streetNames: false,
            pois: false,
            profiles: [],
            search: false,
            reverse: false,
            peaks: false,
            featureKinds: [],
            paddingCells: 1,
            maxBytes: 64 * MIB,
          },
          progress: {
            phase: "ready",
            message: "Ready",
            completed: 1,
            total: 1,
            readBytes: 0,
            writtenBytes: archive.bytes,
          },
          size: archive.bytes,
          manifest: archive.manifest,
        }),
      );
      const preparations = await Preparations.open(
        hostedDir,
        undefined,
        undefined,
        access,
      );
      const mapAccess = await MapAccessStore.open(
        join(dir, "map-access.json"),
        join(dir, "map-access.secret"),
      );
      const library = new HostedLibrary(
        preparations,
        (reader) => new AtlasEngine(reader),
        undefined,
        mapAccess,
        access,
      );
      const servedMaps = [
        {
          id: mapId,
          path: archive.path,
          offer: {
            id: mapId,
            url: `/maps/${mapId}.atlas`,
            api: `/maps/${mapId}/api`,
            bytes: archive.bytes,
            manifest: archive.manifest,
          },
        },
      ];

      // Spin up a real local HTTP server to exercise the live 4-check self-test!
      const liveServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req, srv): Promise<Response> {
          const url = new URL(req.url);
          if (url.pathname === "/health") {
            return Response.json(
              {
                ok: true,
                service: "atlas-server",
                npub: identity.npub,
                serverName: identity.profile.name,
              },
              { headers: { "Access-Control-Allow-Origin": "*" } },
            );
          }
          if (url.pathname === "/catalog") {
            return Response.json(
              {
                maps: servedMaps.map((m) => m.offer),
                serverProfile: identity.publicProfile(),
                publicBaseUrl: `http://127.0.0.1:${srv.port}`,
              },
              { headers: { "Access-Control-Allow-Origin": "*" } },
            );
          }
          if (url.pathname === "/") {
            return new Response("<!doctype html><html><body>Atlas Client</body></html>", {
              headers: { "Content-Type": "text/html; charset=utf-8" },
            });
          }
          const handled = await library.handle(req, { remoteAddress: "203.0.113.5" });
          if (handled) return handled;
          return new Response("Not found", { status: 404 });
        },
      });

      const livePort = liveServer.port!;
      const httpsMgr = await HttpsDeliveryManager.open({
        dataDir: dir,
        port: livePort,
        fallbackOrigin: `http://127.0.0.1:${livePort}`,
        mapAccess,
        maps: () => servedMaps,
        expectedNpub: () => identity.npub,
      });

      try {
        // Reject dangerous URL schemes & cloud metadata SSRF
        for (const bad of [
          "file:///etc/passwd",
          "ftp://maps.example.com",
          "javascript:alert(1)",
          "https://user:pass@maps.example.com",
          "http://169.254.169.254",
          "http://metadata.google.internal",
        ]) {
          expect(() => validateHttpsBaseUrl(bad)).toThrow();
        }

        // Update HTTPS config and inspect Caddyfile
        const cfgRes = await httpsMgr.handle(
          sameOriginJson("/admin/https/config", {
            enabled: true,
            publicUrl: "https://maps.example.com",
            defaultExposure: "fips+https",
          }),
          "127.0.0.1",
          access,
        );
        expect(cfgRes?.status).toBe(200);
        const cfgBody = await cfgRes!.json();
        expect(cfgBody.config.enabled).toBe(true);
        expect(cfgBody.config.publicUrl).toBe("https://maps.example.com");
        expect(cfgBody.caddyfile).toContain("maps.example.com");
        expect(cfgBody.caddyfile).toContain(`127.0.0.1:${liveServer.port}`);
        expect(cfgBody.caddyfile).toContain("@compressible");
        expect(cfgBody.caddyfile).toContain("not path *.atlas");
        expect(cfgBody.caddyfile).toContain("not path /admin/events");
        expect(cfgBody.caddyfile).toContain("not header Range *");
        expect(cfgBody.caddyfile).toContain("encode @compressible zstd gzip");
        expect(generateCaddyfileSnippet("https://maps.example.com", 3100)).toContain(
          "encode @compressible zstd gzip",
        );
        expect(cfgBody.mapsExposureSummary).toEqual({
          total: 1,
          fipsPlusHttps: 1,
          fipsOnly: 0,
          private: 0,
        });

        // Live 4-check self-test against the real local server succeeds!
        const testRes = await httpsMgr.handle(
          sameOriginJson("/admin/https/test", {
            url: `http://127.0.0.1:${liveServer.port}`,
          }),
          "127.0.0.1",
          access,
        );
        expect(testRes?.status).toBe(200);
        const testBody = await testRes!.json();
        expect(testBody.ok).toBe(true);
        expect(testBody.checks.map((c: any) => c.id)).toEqual([
          "tlsHealth",
          "cors",
          "range206V4",
          "clientUi",
        ]);
        expect(testBody.checks[2].status).toBe(206);
        expect(testBody.checks[2].detail).toContain("ATLAS001 v4");

        // Switch map exposure to fips-only -> blocks public HTTP .atlas reads, allows internalAdmin & FIPS!
        const expRes = await mapAccess.handleAdmin(
          sameOriginJson(`/admin/maps/${mapId}/exposure`, {
            exposure: "fips-only",
          }),
          "127.0.0.1",
          access,
        );
        expect(expRes?.status).toBe(200);
        expect((await expRes!.json()).exposure).toBe("fips-only");

        const publicRangeRes = await fetch(
          `http://127.0.0.1:${liveServer.port}/maps/${mapId}.atlas`,
          { headers: { Range: "bytes=0-63" } },
        );
        expect(publicRangeRes.status).toBe(403);

        // Internal admin & FIPS still allowed!
        const adminRead = await library.handle(
          new Request(`http://127.0.0.1/maps/${mapId}.atlas`, {
            headers: { Range: "bytes=0-63" },
          }),
          { internalAdmin: true },
        );
        expect(adminRead?.status).toBe(206);

        const fipsRead = await library.handle(
          new Request(`http://127.0.0.1/maps/${mapId}.atlas`, {
            headers: { Range: "bytes=0-63" },
          }),
          { remoteAddress: "fips:peer123" },
        );
        expect(fipsRead?.status).toBe(206);

        // Self-test now cleanly reports 403 remediation hint on range206V4!
        const failTest = await httpsMgr.runSelfTest(
          `http://127.0.0.1:${liveServer.port}`,
        );
        expect(failTest.ok).toBe(false);
        const rangeCheck = failTest.checks.find((c) => c.id === "range206V4")!;
        expect(rangeCheck.ok).toBe(false);
        expect(rangeCheck.status).toBe(403);
        expect(rangeCheck.hint).toContain("FIPS + HTTPS");

        // Switch map exposure to private -> syncs visibility="private"
        const privRes = await mapAccess.handleAdmin(
          sameOriginJson(`/admin/maps/${mapId}/exposure`, {
            exposure: "private",
          }),
          "127.0.0.1",
          access,
        );
        expect(privRes?.status).toBe(200);
        expect(mapAccess.isPrivate(mapId)).toBe(true);
        expect(httpsMgr.view().mapsExposureSummary.private).toBe(1);
      } finally {
        liveServer.stop(true);
        await httpsMgr.close();
        await library.close();
        await preparations.close();
        await mapAccess.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("admin-access supports loopback Caddy TLS reverse-proxy origins without trusting X-Forwarded-For", () => {
    const access = adminAccess(
      "https://maps.example.com",
      "127.0.0.1/32,::1/128",
      { token: "super-secret-admin-token" },
    );
    const proxiedReq = new Request("http://maps.example.com/admin/identity", {
      headers: {
        Origin: "https://maps.example.com",
        Authorization: "Bearer super-secret-admin-token",
      },
    });
    expect(access(proxiedReq, "127.0.0.1")).toBe(true);
    expect(access.createSessionCookie(proxiedReq)).toContain("; Secure");
    // Remote non-loopback peer is still rejected even with X-Forwarded-For!
    const spoofed = new Request("http://maps.example.com/admin/identity", {
      headers: {
        Origin: "https://maps.example.com",
        Authorization: "Bearer super-secret-admin-token",
        "X-Forwarded-For": "127.0.0.1",
      },
    });
    expect(access(spoofed, "203.0.113.9")).toBe(false);
  });
});

describe("4. Inhabited z5 Land-Cell Mask, Global Coverage & Donate X GB Auto-Planner", () => {
  test("z5 land mask covers 250–300 unique inhabited land cells across 6 continents, excludes ocean & Antarctica, and matches empirical sizes", () => {
    const summary = z5LandMaskSummary();
    expect(summary.totalCells).toBeGreaterThanOrEqual(250);
    expect(summary.totalCells).toBeLessThanOrEqual(300);
    expect(Z5_LAND_CELL_MAP.size).toBe(summary.totalCells);
    // Empirically calibrated planet geometry ~190 GiB (170–210 GiB) & Europe ~70 GiB
    expect(summary.totalGeometryGib).toBeGreaterThanOrEqual(170);
    expect(summary.totalGeometryGib).toBeLessThanOrEqual(210);
    expect(summary.totalGeometryDrivingGib).toBeCloseTo(
      summary.totalGeometryGib * 1.2,
      0,
    );
    expect(summary.totalNavDrivingGib).toBeCloseTo(
      summary.totalGeometryGib * 1.68,
      0,
    );
    const europeGib = summary.byContinent.europe.geometryBytes / GIB;
    expect(europeGib).toBeGreaterThanOrEqual(62);
    expect(europeGib).toBeLessThanOrEqual(78);

    // Empirical live anchors: z5/17/11 ≈ 6.98 GiB & z5/16/11 ≈ 9.32 GiB
    const centralEu = Z5_LAND_CELL_MAP.get("z5/17/11")!;
    expect(centralEu).toBeDefined();
    expect(centralEu.continent).toBe("europe");
    expect(centralEu.estimatedGeometryBytes).toBeCloseTo(6.98 * GIB, -8);

    const westAlps = Z5_LAND_CELL_MAP.get("z5/16/11")!;
    expect(westAlps).toBeDefined();
    expect(westAlps.estimatedGeometryBytes).toBeCloseTo(9.32 * GIB, -8);
    expect(westAlps.estimatedGeometryDrivingBytes).toBeCloseTo(
      westAlps.estimatedGeometryBytes * 1.2,
      -6,
    );
    expect(westAlps.estimatedNavDrivingBytes).toBeCloseTo(
      westAlps.estimatedGeometryBytes * 1.68,
      -6,
    );
    expect(westAlps.estimatedNavFullBytes).toBeCloseTo(
      westAlps.estimatedGeometryBytes * 2.7,
      -6,
    );
    expect(westAlps.estimatedFullStackBytes).toBeCloseTo(
      westAlps.estimatedGeometryBytes * 5.5,
      -6,
    );

    // Rural cells in 100–600 MiB range
    const rural = Z5_LAND_CELL_MAP.get("z5/27/18")!; // Red Centre Australia
    expect(rural.estimatedGeometryBytes).toBeGreaterThanOrEqual(100 * MIB);
    expect(rural.estimatedGeometryBytes).toBeLessThanOrEqual(600 * MIB);

    // Open ocean cells excluded!
    for (const oceanShard of [
      "z5/4/16", // Central Pacific
      "z5/12/13", // Mid-Atlantic
      "z5/22/18", // Central Indian Ocean
      "z5/0/14", // North Pacific
    ]) {
      expect(isInhabitedZ5Shard(oceanShard)).toBe(false);
    }

    // Antarctica excluded (no cells with y >= 22)!
    expect(Z5_INHABITED_CELLS.every((c) => c.y <= 21)).toBe(true);
    expect(isInhabitedZ5Shard("z5/17/26")).toBe(false);

    // Every continent has cells
    for (const continent of [
      "europe",
      "north-america",
      "asia",
      "south-america",
      "africa",
      "oceania",
    ] as const) {
      expect(z5CellsByContinent(continent).length).toBeGreaterThan(15);
    }
  });

  test("GET /admin/network/coverage merges local + remote announcements and POST /admin/network/contribute-plan + /contribute plans & queues cleanly", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-net-");
    const access = adminAccess();
    const queuedCompileBatches: Array<{ shards: string[]; family: string }> = [];

    try {
      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      const mapId = "44444444-4444-4444-8444-444444444444";
      const archive = await writeV4ShardArchive(join(dir, `${mapId}.atlas`), {
        name: "Central Europe v4",
        shard: "z5/17/11",
      });
      const servedMaps = [
        {
          id: mapId,
          path: archive.path,
          offer: {
            id: mapId,
            url: `/maps/${mapId}.atlas`,
            api: `/maps/${mapId}/api`,
            bytes: archive.bytes,
            manifest: archive.manifest,
          },
        },
      ];
      const preparations = await Preparations.open(
        join(dir, "hosted"),
        undefined,
        undefined,
        access,
      );
      const uploads = await ArchiveUploads.open(
        join(dir, "imports"),
        preparations,
        access,
      );
      const federation = await Federation.open(
        join(dir, "federation"),
        access,
        () => servedMaps,
        uploads,
        {
          storageDir: dir,
          localIdentity: () => ({
            npub: identity.npub,
            pubkeyHex: identity.pubkeyHex,
            name: "Home Mini-PC",
          }),
          localPbfs: () => [
            {
              id: "planet-1",
              kind: "planet",
              name: "planet-latest.osm.pbf",
              sha256: "b".repeat(64),
              bytes: 75 * GIB,
            },
          ],
          queueShardBuilds: async (req) => {
            queuedCompileBatches.push({ shards: req.shards, family: req.family });
            return {
              queuedIds: req.shards.map((s) => `job-${s}`),
              skipped: [],
            };
          },
        },
      );

      try {
        // Inject 2 remote hosters: 1 fragile cell (z5/16/11) and 1 well-hosted cell (z5/16/10)
        const peerA = getPublicKey(generateSecretKey());
        const peerB = getPublicKey(generateSecretKey());
        const peerC = getPublicKey(generateSecretKey());
        federation.setObservedRemoteShards([
          {
            shard: "z5/16/11",
            pubkeyHex: peerA,
            name: "Zurich VPS",
            families: ["tile:roads", "tile:water"],
            bytes: 3.8 * GIB,
            sourceId: "remote-16-11",
            canMirror: true,
          },
          {
            shard: "z5/16/10",
            pubkeyHex: peerA,
            name: "Zurich VPS",
            families: ["tile:roads", "routing:driving"],
            bytes: 4.3 * GIB,
            sourceId: "remote-16-10-a",
            canMirror: true,
          },
          {
            shard: "z5/16/10",
            pubkeyHex: peerB,
            name: "Amsterdam Node",
            families: ["tile:roads", "routing:driving"],
            bytes: 4.3 * GIB,
            sourceId: "remote-16-10-b",
            canMirror: true,
          },
          {
            shard: "z5/16/10",
            pubkeyHex: peerC,
            name: "Berlin Node",
            families: ["tile:roads", "routing:driving"],
            bytes: 4.3 * GIB,
            sourceId: "remote-16-10-c",
            canMirror: true,
          },
        ]);

        // GET /admin/network/coverage?family=geometry
        const covRes = await federation.handle(
          new Request(`${ORIGIN}/admin/network/coverage?family=geometry`),
          "127.0.0.1",
        );
        expect(covRes.status).toBe(200);
        const cov = await covRes.json();
        expect(cov.summary.totalInhabitedCells).toBe(Z5_INHABITED_CELLS.length);
        expect(cov.summary.localHostedShards).toBe(1);
        expect(cov.summary.singleHosterReliantCells).toBe(1); // z5/17/11 has only local hoster!
        expect(cov.summary.coveredCells).toBe(3); // 17/11, 16/11, 16/10
        expect(cov.summary.fragileCells).toBe(2); // 17/11 & 16/11
        expect(cov.summary.healthyCells).toBe(1); // 16/10

        const cell1611 = cov.cells.find((c: any) => c.shard === "z5/16/11");
        expect(cell1611.hosterCount).toBe(1);
        expect(cell1611.tier).toBe("fragile");
        expect(cell1611.canMirror).toBe(true);

        // Family filter: routing excludes z5/16/11 (geometry-only)
        const routingCov = await (
          await federation.handle(
            new Request(`${ORIGIN}/admin/network/coverage?family=routing`),
            "127.0.0.1",
          )
        ).json();
        expect(
          routingCov.cells.find((c: any) => c.shard === "z5/16/11").hosterCount,
        ).toBe(0);
        expect(
          routingCov.cells.find((c: any) => c.shard === "z5/17/11").hosterCount,
        ).toBe(1);

        // POST /admin/network/contribute-plan (10 GB, strengthen-fragile, europe)
        const planRes = await federation.handle(
          sameOriginJson("/admin/network/contribute-plan", {
            budgetGb: 10,
            strategy: "strengthen-fragile",
            continent: "europe",
            family: "geometry",
            preferMirror: true,
          }),
          "127.0.0.1",
        );
        expect(planRes.status).toBe(200);
        const plan = await planRes.json();
        expect(plan.totalEstimatedBytes).toBeLessThanOrEqual(10 * GIB);
        // First item must be fragile z5/16/11 as a fast mirror!
        expect(plan.items[0].shard).toBe("z5/16/11");
        expect(plan.items[0].action).toBe("mirror");
        expect(plan.mirrorCount).toBe(1);
        expect(plan.compileCount).toBeGreaterThan(0);

        // Execute compile items via POST /admin/network/contribute
        const compileItems = plan.items.filter((i: any) => i.action === "compile");
        const execRes = await federation.handle(
          sameOriginJson("/admin/network/contribute", {
            items: compileItems,
            autoPruneScratch: true,
            autoUpdateManifest: true,
          }),
          "127.0.0.1",
        );
        expect(execRes.status).toBe(202);
        const execBody = await execRes.json();
        expect(execBody.ok).toBe(true);
        expect(execBody.queuedBuilds).toHaveLength(compileItems.length);
        expect(queuedCompileBatches[0]!.shards).toEqual(
          compileItems.map((i: any) => i.shard),
        );
      } finally {
        await federation.close();
        await preparations.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("5. Multi-Shard Batch Queueing, Scratch Auto-Pruning & Auto Root Manifest Refresh", () => {
  test("buildBatchPlan expands world-geometry, regional-nav, regional-full, and world-overview with ocean=false by default", async () => {
    const snap = "c".repeat(64);
    const euPlan = buildBatchPlan({
      template: "world-geometry",
      continent: "europe",
      snapshot: snap,
      existingShards: ["z5/17/11"],
    });
    expect(euPlan.items.length).toBe(z5CellsByContinent("europe").length - 1);
    expect(euPlan.skippedShards).toEqual(["z5/17/11"]);
    expect(euPlan.autoPruneScratch).toBe(true);
    expect(euPlan.autoUpdateManifest).toBe(true);
    expect(euPlan.items.every((i) => i.selection.ocean === undefined)).toBe(true);
    expect(euPlan.items.every((i) => i.selection.paddingCells === 1)).toBe(true);

    const navPlan = buildBatchPlan({
      template: "regional-nav",
      shards: ["z5/17/11", "z5/16/11"],
      snapshot: snap,
    });
    expect(navPlan.items).toHaveLength(2);
    expect(navPlan.items[0]!.selection.profiles).toEqual([
      "walking",
      "cycling",
      "driving",
    ]);
    expect(navPlan.items[0]!.selection.search).toBe(true);
    expect(navPlan.items[0]!.selection.aiScene).toBeUndefined();

    const fullPlan = buildBatchPlan({
      template: "regional-full",
      shards: ["z5/17/11"],
      snapshot: snap,
    });
    expect(fullPlan.items[0]!.selection.aiScene).toBe(true);
    expect(fullPlan.items[0]!.selection.featureKinds.length).toBeGreaterThan(0);

    const overview = buildBatchPlan({
      template: "world-overview",
      snapshot: snap,
      useNaturalEarth: true,
    });
    expect(overview.items).toHaveLength(1);
    expect(overview.items[0]!.naturalEarth).toBe(true);

    const drivingPlan = buildBatchPlan({
      template: "world-geometry-driving",
      continent: "europe",
      snapshot: snap,
      existingShards: ["z5/17/11"],
    });
    expect(drivingPlan.items.length).toBe(z5CellsByContinent("europe").length - 1);
    expect(drivingPlan.manifestCollection).toBe("europe-geometry-driving");
    expect(drivingPlan.items[0]!.selection.profiles).toEqual(["driving"]);
    expect(drivingPlan.items[0]!.selection.search).toBe(false);
    expect(drivingPlan.estimatedTotalBytes).toBeGreaterThan(
      euPlan.estimatedTotalBytes * 1.18,
    );
    expect(drivingPlan.estimatedTotalBytes).toBeLessThan(
      euPlan.estimatedTotalBytes * 1.22,
    );

    const navDrivingPlan = buildBatchPlan({
      template: "world-nav-driving",
      shards: ["z5/17/11", "z5/16/11"],
      snapshot: snap,
    });
    expect(navDrivingPlan.items).toHaveLength(2);
    expect(navDrivingPlan.manifestCollection).toBe("world-nav-driving");
    expect(navDrivingPlan.items[0]!.selection.profiles).toEqual(["driving"]);
    expect(navDrivingPlan.items[0]!.selection.search).toBe(true);
    expect(navDrivingPlan.items[0]!.selection.reverse).toBe(true);
    expect(navDrivingPlan.items[0]!.selection.aiScene).toBeUndefined();
    expect(navDrivingPlan.estimatedTotalBytes).toBeLessThan(
      navPlan.estimatedTotalBytes,
    );

    // Cached PBF batch selections use 64-hex source sha256 snapshots and must pass planCachedBuild.
    const { planCachedBuild } = await import(
      "../packages/provisioning/src/cached-build"
    );
    expect(() => planCachedBuild(euPlan.items[0]!.selection)).not.toThrow();
    expect(() => planCachedBuild(drivingPlan.items[0]!.selection)).not.toThrow();
    expect(() =>
      planCachedBuild(navDrivingPlan.items[0]!.selection),
    ).not.toThrow();
  });

  test("scratch inspection & pruning reclaims finished scratch while NEVER deleting active/queued or leased scratch", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-scratch-");
    const access = adminAccess();
    try {
      const hostedDir = join(dir, "hosted");
      await mkdir(hostedDir, { recursive: true });

      // Create two .osm-preparation entries: one actively leased, one idle
      const storeRoot = join(hostedDir, ".osm-preparation");
      const store = new PreparationStore(storeRoot);
      const makeRecipe = (tag: string): PreparationRecipe => ({
        stage: "extract",
        version: 1,
        source: "a".repeat(64),
        implementation: "b".repeat(64),
        inputs: {},
        parameters: { tag },
        retention: {},
      });

      const activeLease = await store.acquire(
        makeRecipe("active-build"),
        async (artifactPath) => {
          await writeFile(artifactPath, new Uint8Array(64 * 1024));
        },
      );
      const idleLease = await store.acquire(
        makeRecipe("finished-build"),
        async (artifactPath) => {
          await writeFile(artifactPath, new Uint8Array(128 * 1024));
        },
      );
      idleLease.release(); // Finished build released its lease!

      // Create a queued job's .work dir (MUST be protected!) and an orphan .work dir (MUST be pruned!)
      const queuedId = "55555555-5555-4555-8555-555555555555";
      const orphanId = "66666666-6666-4666-8666-666666666666";
      await mkdir(join(hostedDir, `${queuedId}.work`), { recursive: true });
      await writeFile(
        join(hostedDir, `${queuedId}.work`, "stage.bin"),
        new Uint8Array(32 * 1024),
      );
      await writeFile(
        join(hostedDir, `${queuedId}.json`),
        JSON.stringify({
          id: queuedId,
          name: "Queued Build",
          createdAt: new Date().toISOString(),
          state: "queued",
          recovery: {
            retries: 1,
            maxRetries: 3,
            nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
            reason: "retry-scheduled",
            summary: "Scheduled retry",
          },
          selection: {
            snapshot: "a".repeat(64),
            name: "Queued Build",
            polygon: [
              [10, 46],
              [11, 46],
              [11, 47],
              [10, 47],
            ],
            minZoom: 5,
            maxZoom: 14,
            layers: ["roads"],
            placeNames: false,
            streetNames: false,
            pois: false,
            profiles: [],
            search: false,
            reverse: false,
            peaks: false,
            featureKinds: [],
            paddingCells: 1,
            maxBytes: 64 * MIB,
          },
          progress: {
            phase: "planning",
            message: "Queued",
            completed: 0,
            total: 0,
            readBytes: 0,
            writtenBytes: 0,
          },
        }),
      );
      await mkdir(join(hostedDir, `${orphanId}.work`), { recursive: true });
      await writeFile(
        join(hostedDir, `${orphanId}.work`, "old.bin"),
        new Uint8Array(48 * 1024),
      );

      // Open Preparations without letting the dummy queued job immediately fail (block startQueue via high concurrency/fake worker)
      const noopWorker = join(dir, "noop-worker.ts");
      await writeFile(
        noopWorker,
        `setInterval(() => {}, 60_000);\n`,
      );
      const preparations = await Preparations.open(
        hostedDir,
        undefined,
        undefined,
        access,
        { workerPath: noopWorker },
      );

      try {
        // GET /admin/storage/scratch
        const inspectRes = await preparations.handle(
          new Request(`${ORIGIN}/admin/storage/scratch`),
          "127.0.0.1",
        );
        expect(inspectRes.status).toBe(200);
        const before = await inspectRes.json();
        expect(before.autoPruneScratch).toBe(true);
        expect(before.prunableBytes).toBeGreaterThanOrEqual(
          128 * 1024 + 48 * 1024,
        );
        expect(before.activeProtectedBytes).toBeGreaterThanOrEqual(
          64 * 1024 + 32 * 1024,
        );

        // Policy-only update (`prune: false`) persists autoPruneScratch without deleting scratch!
        const policyOnlyRes = await preparations.handle(
          sameOriginJson("/admin/storage/prune-scratch", {
            autoPruneScratch: false,
            prune: false,
          }),
          "127.0.0.1",
        );
        expect(policyOnlyRes.status).toBe(200);
        const policyOnly = await policyOnlyRes.json();
        expect(policyOnly.ok).toBe(true);
        expect(policyOnly.autoPruneScratch).toBe(false);
        expect(policyOnly.prunedBytes).toBe(0);
        expect(policyOnly.prunedEntries).toBe(0);
        expect(await Bun.file(idleLease.path).exists()).toBe(true);
        expect(
          await Bun.file(join(hostedDir, `${orphanId}.work`, "old.bin")).exists(),
        ).toBe(true);
        const afterPolicy = await (
          await preparations.handle(
            new Request(`${ORIGIN}/admin/storage/scratch`),
            "127.0.0.1",
          )
        ).json();
        expect(afterPolicy.autoPruneScratch).toBe(false);

        // POST /admin/storage/prune-scratch (default prune: true)
        const pruneRes = await preparations.handle(
          sameOriginJson("/admin/storage/prune-scratch", {
            autoPruneScratch: true,
          }),
          "127.0.0.1",
        );
        expect(pruneRes.status).toBe(200);
        const pruned = await pruneRes.json();
        expect(pruned.ok).toBe(true);
        expect(pruned.prunedBytes).toBeGreaterThanOrEqual(
          128 * 1024 + 48 * 1024,
        );
        expect(pruned.skippedProtected).toBeGreaterThanOrEqual(2);

        // Verify ACTIVE leased .osm-preparation artifact & QUEUED job's .work STILL EXIST!
        expect(await Bun.file(activeLease.path).exists()).toBe(true);
        expect(
          await Bun.file(join(hostedDir, `${queuedId}.work`, "stage.bin")).exists(),
        ).toBe(true);
        // Verify IDLE .osm-preparation artifact & ORPHAN .work WERE REMOVED!
        expect(await Bun.file(idleLease.path).exists()).toBe(false);
        expect(
          await Bun.file(join(hostedDir, `${orphanId}.work`, "old.bin")).exists(),
        ).toBe(false);
      } finally {
        activeLease.release();
        await preparations.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POST /admin/preparations/batch auto-prunes finished scratch and triggers onShardReady root manifest publication", async () => {
    const dir = await mkdtemp("/tmp/atlas-hc-batch-run-");
    const access = adminAccess();
    try {
      const hostedDir = join(dir, "hosted");
      await mkdir(hostedDir, { recursive: true });

      // Build a full-extent base v4 archive so batch z5/17/11 selection validates without requiring osmium on PATH
      const basePath = join(dir, "base-world.atlas");
      const baseWriter = await new StreamWriter(basePath, 64 * MIB).open();
      await baseWriter.add({
        key: "tile/roads/5/17/11",
        bytes: new TextEncoder().encode("base-tile-bytes"),
        features: 10,
      });
      const baseManifestInput: Omit<Manifest, "snapshot"> = {
        format: "atlas",
        version: 1,
        name: "Base World",
        source: {
          url: "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf",
          sha256: "a".repeat(64),
          attribution: "© OpenStreetMap contributors · ODbL",
        },
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 16,
        tileLayers: ["land", "water", "roads", "railways", "buildings", "peaks"],
        features: 10,
        peaks: 1,
        places: [],
        labelZoom: 12,
        capabilities: ["vector-rendering", "map-labels", "street-labels", "poi-labels", "peak-search"],
        limitations: [],
      };
      await baseWriter.finish(baseManifestInput);
      const { AtlasReader, FileSource } = await import("../packages/format/src/reader");
      const baseReader = await new AtlasReader(new FileSource(Bun.file(basePath))).open();
      const baseManifest = baseReader.index.manifest;
      baseReader.dispose();

      // Seed an idle scratch artifact in `.osm-preparation` that MUST be auto-pruned when the batch shard completes!
      const idleId = preparationIdentity({
        stage: "extract",
        version: 1,
        source: "1".repeat(64),
        implementation: "2".repeat(64),
        inputs: {},
        parameters: { shard: "old" },
        retention: {},
      });
      const idleDir = join(hostedDir, ".osm-preparation", idleId);
      await mkdir(idleDir, { recursive: true });
      await writeFile(join(idleDir, "artifact"), new Uint8Array(64 * 1024));

      // Write a fast deterministic test worker that outputs a valid v4 .atlas shard immediately
      const v4SamplePath = join(dir, "sample-v4.atlas");
      const v4Sample = await writeV4ShardArchive(v4SamplePath, {
        name: "z5/17/11 · Central Europe",
        shard: "z5/17/11",
      });
      const fastWorker = join(dir, "fast-v4-worker.ts");
      await writeFile(
        fastWorker,
        `import { copyFileSync } from "node:fs";
const samplePath = ${JSON.stringify(v4SamplePath)};
const sampleManifest = ${JSON.stringify(v4Sample.manifest)};
const sampleSize = ${v4Sample.bytes};
process.on("message", (msg: any) => {
  if (msg.type !== "start") return;
  copyFileSync(samplePath, msg.output);
  process.send!({ type: "ready", size: sampleSize, manifest: sampleManifest }, () => process.exit(0));
});
`,
      );

      const identity = await ServerIdentity.open(dir, { envSecretKey: "" });
      const preparations = await Preparations.open(
        hostedDir,
        basePath,
        baseManifest,
        access,
        { workerPath: fastWorker },
      );
      const discovery = await MapDiscovery.open(
        join(dir, "hashtree"),
        access,
        () =>
          preparations.catalog().map((m) => ({
            id: m.id,
            path: preparations.path(m.id),
            offer: m as any,
          })),
        { identity },
      );

      const manifestReady = Promise.withResolvers<Event>();
      preparations.onShardReady = async (job) => {
        if (!job.batchMeta?.autoUpdateManifest) return;
        await discovery.publish(job.id, ORIGIN);
        await discovery.settled();
        const verified = await discovery.publishRootManifest({
          collection: job.batchMeta.manifestCollection,
          revision: job.batchMeta.manifestRevision,
        });
        manifestReady.resolve(verified.event);
      };

      try {
        const batchRes = await preparations.handle(
          sameOriginJson("/admin/preparations/batch", {
            template: "world-geometry",
            shards: ["z5/17/11"],
            autoPruneScratch: true,
            autoUpdateManifest: true,
            manifestCollection: "europe-geometry",
            manifestRevision: "2026-12-08",
            allowStorageRisk: true,
            overrides: {
              placeNames: false,
              streetNames: false,
              pois: false,
              peaks: false,
            },
          }),
          "127.0.0.1",
        );
        expect(batchRes.status).toBe(202);
        const batchBody = await batchRes.json();
        expect(batchBody.queuedCount).toBe(1);
        expect(batchBody.autoPruneScratch).toBe(true);
        expect(batchBody.autoUpdateManifest).toBe(true);

        const manifestEvent = await Promise.race([
          manifestReady.promise,
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("Timed out waiting for auto root manifest")), 5000),
          ),
        ]);
        expect(manifestEvent.kind).toBe(30065);
        expect(manifestEvent.pubkey).toBe(identity.pubkeyHex);
        const verifiedManifest = verifyRootManifestEvent(manifestEvent);
        expect(verifiedManifest.manifest.collection).toBe("europe-geometry");
        expect(Object.keys(verifiedManifest.manifest.shards)).toEqual(["z5/17/11"]);

        // Verify idle .osm-preparation scratch artifact was automatically pruned on shard completion!
        expect(await Bun.file(join(idleDir, "artifact")).exists()).toBe(false);
      } finally {
        await discovery.close();
        await preparations.close();
        await identity.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
