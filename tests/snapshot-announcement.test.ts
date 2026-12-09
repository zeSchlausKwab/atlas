import { describe, expect, test } from "bun:test";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifiedSymbol,
  type Event,
} from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import {
  DEFAULT_CANONICAL_COMPILER_PIN,
  SNAPSHOT_ANNOUNCEMENT_KIND,
  canonicalSnapshotDTag,
  normalizeSnapshotAnnouncement,
  serializeSnapshotAnnouncement,
  signSnapshotAnnouncement,
  verifySnapshotAnnouncement,
  type CanonicalCompilerPin,
  type CanonicalOceanSource,
  type CanonicalPbfSource,
  type SnapshotAnnouncementContent,
  type VerifiedSnapshotAnnouncement,
} from "../packages/format/src/index";
import {
  SNAPSHOT_ANNOUNCEMENT_D_PREFIX,
  SNAPSHOT_ANNOUNCEMENT_TAG_T,
  SNAPSHOT_ANNOUNCEMENT_V4_TAG_T,
  MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES,
} from "../packages/format/src/snapshot-announcement";
import {
  classifySourceCompatibility,
  resolveBasecaseSnapshot,
  type CanonicalCompatibilityReport,
  type CanonicalCompatibilityTier,
} from "../packages/provisioning/src/canonical-snapshot";
import {
  buildBatchPlan,
  type BatchShardMeta,
} from "../packages/provisioning/src/batch-shards";
import { planCachedBuild } from "../packages/provisioning/src/cached-build";

const PLANET_SHA = "1".repeat(64);
const OCEAN_SHA = "2".repeat(64);
const REGIONAL_SHA = "3".repeat(64);
const SMALL_REGIONAL_SHA = "4".repeat(64);

function sampleAnnouncement(
  overrides: Partial<SnapshotAnnouncementContent> = {},
): SnapshotAnnouncementContent {
  return {
    version: 4,
    collection: "atlas-planet",
    revision: "2026-12",
    publishedAt: "2026-12-01T06:00:00Z",
    planet: {
      url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
      sha256: PLANET_SHA,
      bytes: 86_000_000_000,
      mirrors: [
        "https://osm-planet-eu-central-1.s3.dualstack.eu-central-1.amazonaws.com/planet/pbf/2026/planet-261201.osm.pbf",
      ],
      osmTimestamp: "2026-12-01T00:00:00Z",
      sourceLabel: "OSM Planet 2026-12-01",
    },
    ocean: {
      url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
      sha256: OCEAN_SHA,
      bytes: 820_000_000,
    },
    compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN },
    notes: "Monthly canonical planet basecase for z5 v4 builders.",
    ...overrides,
  };
}

describe("1. kind:30066 canonicalSnapshotDTag & normalizeSnapshotAnnouncement", () => {
  test("validates collection slugs and YYYY-MM / YYYY-MM-DD calendar revisions", () => {
    expect(canonicalSnapshotDTag("atlas-planet", "2026-12")).toBe(
      `${SNAPSHOT_ANNOUNCEMENT_D_PREFIX}atlas-planet/2026-12`,
    );
    expect(canonicalSnapshotDTag("earthly.v4_base", "2026-12-01")).toBe(
      "atlas-snapshot/earthly.v4_base/2026-12-01",
    );
    expect(canonicalSnapshotDTag("atlas-planet", "2028-02-29")).toBe(
      "atlas-snapshot/atlas-planet/2028-02-29",
    );

    // Invalid revisions
    for (const badRev of [
      "",
      "2026",
      "2026-00",
      "2026-13",
      "2026-02-29", // 2026 is not a leap year
      "2026-02-30",
      "2026-04-31",
      "26-12-01",
      "latest",
      "2026-12 ",
      " 2026-12",
    ]) {
      expect(() => canonicalSnapshotDTag("atlas-planet", badRev)).toThrow();
    }

    // Invalid collections
    for (const badCol of [
      "",
      "Atlas-Planet",
      "-leading-dash",
      "bad/slash",
      "bad space",
      "bad..dots",
      "a".repeat(65),
    ]) {
      expect(() => canonicalSnapshotDTag(badCol, "2026-12")).toThrow();
    }
  });

  test("normalizes valid payloads, defaults compiler pin, deduplicates mirrors, and omits empty optional fields", () => {
    const rawWithoutCompiler = {
      version: 4,
      collection: "atlas-planet",
      revision: "2026-12-01",
      publishedAt: "2026-12-01T00:00:00.000Z",
      planet: {
        url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
        sha256: PLANET_SHA,
        mirrors: [
          "https://mirror-a.example/planet.osm.pbf",
          "http://mirror-b.example/planet.osm.pbf",
          "https://mirror-a.example/planet.osm.pbf",
        ],
        sourceLabel: "  OSM Planet Dec 2026  ",
      },
      notes: "   ",
    };

    const normalized = normalizeSnapshotAnnouncement(rawWithoutCompiler);
    expect(normalized.compiler).toEqual(DEFAULT_CANONICAL_COMPILER_PIN);
    expect(normalized.planet.mirrors).toEqual([
      "https://mirror-a.example/planet.osm.pbf",
      "http://mirror-b.example/planet.osm.pbf",
    ]);
    expect(normalized.planet.sourceLabel).toBe("OSM Planet Dec 2026");
    expect(normalized.notes).toBeUndefined();
    expect(normalized.ocean).toBeUndefined();

    // Supports tilePackSize: 8 override while defaulting remaining compiler pin fields
    const pack8 = normalizeSnapshotAnnouncement({
      ...rawWithoutCompiler,
      compiler: { tilePackSize: 8 },
    });
    expect(pack8.compiler).toEqual({
      formatVersion: 4,
      tileCodec: "TIL3",
      tilePackMinZoom: 14,
      tilePackSize: 8,
      zstdLevel: 6,
    });

    // Empty mirrors array normalizes to omitted mirrors
    const noMirrors = normalizeSnapshotAnnouncement({
      ...rawWithoutCompiler,
      planet: {
        url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
        sha256: PLANET_SHA,
        mirrors: [],
      },
    });
    expect(noMirrors.planet.mirrors).toBeUndefined();
  });

  test("strictly rejects invalid URLs, non-lowercase SHA-256, bad compiler pins, and malformed fields", () => {
    const base = sampleAnnouncement();

    expect(() => normalizeSnapshotAnnouncement(null)).toThrow();
    expect(() => normalizeSnapshotAnnouncement([])).toThrow();
    expect(() =>
      normalizeSnapshotAnnouncement({ ...base, version: 3 }),
    ).toThrow(/version/i);
    expect(() =>
      normalizeSnapshotAnnouncement({ ...base, publishedAt: "not-a-date" }),
    ).toThrow(/publishedAt|ISO-8601/i);
    expect(() =>
      normalizeSnapshotAnnouncement({ ...base, publishedAt: "12345" }),
    ).toThrow(/ISO-8601/i);

    // Unsafe or malformed planet URLs
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ftp://planet.openstreetmap.org/planet.osm.pbf",
      "https://user:secret@planet.openstreetmap.org/planet.osm.pbf",
      "not-a-url",
      " https://planet.openstreetmap.org/planet.osm.pbf",
    ]) {
      expect(() =>
        normalizeSnapshotAnnouncement({
          ...base,
          planet: { ...base.planet, url: badUrl },
        }),
      ).toThrow();
    }

    // Strict 64-hex lowercase sha256 on planet and ocean
    for (const badHash of [
      "A".repeat(64),
      "a".repeat(63),
      "g".repeat(64),
      "",
    ]) {
      expect(() =>
        normalizeSnapshotAnnouncement({
          ...base,
          planet: { ...base.planet, sha256: badHash },
        }),
      ).toThrow(/sha256/i);
      expect(() =>
        normalizeSnapshotAnnouncement({
          ...base,
          ocean: { ...base.ocean!, sha256: badHash },
        }),
      ).toThrow(/sha256/i);
    }

    // Invalid bytes
    for (const badBytes of [0, -10, 12.5, Number.POSITIVE_INFINITY]) {
      expect(() =>
        normalizeSnapshotAnnouncement({
          ...base,
          planet: { ...base.planet, bytes: badBytes },
        }),
      ).toThrow(/bytes/i);
    }

    // Invalid mirror URL or excessive mirror count
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        planet: { ...base.planet, mirrors: ["javascript:void(0)"] },
      }),
    ).toThrow();
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        planet: {
          ...base.planet,
          mirrors: Array.from(
            { length: 33 },
            (_, i) => `https://m${i}.example/planet.osm.pbf`,
          ),
        },
      }),
    ).toThrow(/mirrors/i);

    // Invalid compiler pins
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN, formatVersion: 3 },
      }),
    ).toThrow(/formatVersion/i);
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN, tileCodec: "TIL2" },
      }),
    ).toThrow(/tileCodec/i);
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN, tilePackMinZoom: 12 },
      }),
    ).toThrow(/tilePackMinZoom/i);
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN, tilePackSize: 16 },
      }),
    ).toThrow(/tilePackSize/i);
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        compiler: { ...DEFAULT_CANONICAL_COMPILER_PIN, zstdLevel: 3 },
      }),
    ).toThrow(/zstdLevel/i);

    // Invalid notes
    expect(() =>
      normalizeSnapshotAnnouncement({
        ...base,
        notes: "x".repeat(2001),
      }),
    ).toThrow(/notes/i);
  });

  test("serializeSnapshotAnnouncement produces byte-identical sorted-key JSON regardless of key insertion order", () => {
    const a: SnapshotAnnouncementContent = {
      version: 4,
      notes: "Pinned monthly planet",
      publishedAt: "2026-12-01T06:00:00Z",
      revision: "2026-12",
      collection: "atlas-planet",
      compiler: {
        zstdLevel: 6,
        tilePackSize: 4,
        tilePackMinZoom: 14,
        tileCodec: "TIL3",
        formatVersion: 4,
      } as CanonicalCompilerPin,
      ocean: {
        url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
        bytes: 820_000_000,
        sha256: OCEAN_SHA,
      } as CanonicalOceanSource,
      planet: {
        url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
        sourceLabel: "Planet Dec 2026",
        sha256: PLANET_SHA,
        osmTimestamp: "2026-12-01T00:00:00Z",
        mirrors: ["https://mirror.example/planet.osm.pbf"],
        bytes: 86_000_000_000,
      } as CanonicalPbfSource,
    };

    const b: SnapshotAnnouncementContent = {
      collection: "atlas-planet",
      compiler: {
        formatVersion: 4,
        tileCodec: "TIL3",
        tilePackMinZoom: 14,
        tilePackSize: 4,
        zstdLevel: 6,
      },
      notes: "Pinned monthly planet",
      ocean: {
        bytes: 820_000_000,
        sha256: OCEAN_SHA,
        url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
      },
      planet: {
        bytes: 86_000_000_000,
        mirrors: ["https://mirror.example/planet.osm.pbf"],
        osmTimestamp: "2026-12-01T00:00:00Z",
        sha256: PLANET_SHA,
        sourceLabel: "Planet Dec 2026",
        url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
      },
      publishedAt: "2026-12-01T06:00:00Z",
      revision: "2026-12",
      version: 4,
    };

    const jsonA = serializeSnapshotAnnouncement(a);
    const jsonB = serializeSnapshotAnnouncement(b);
    expect(jsonA).toBe(jsonB);

    const parsed = JSON.parse(jsonA);
    expect(Object.keys(parsed)).toEqual([
      "collection",
      "compiler",
      "notes",
      "ocean",
      "planet",
      "publishedAt",
      "revision",
      "version",
    ]);
    expect(Object.keys(parsed.planet)).toEqual([
      "bytes",
      "mirrors",
      "osmTimestamp",
      "sha256",
      "sourceLabel",
      "url",
    ]);
    expect(Object.keys(parsed.ocean)).toEqual(["bytes", "sha256", "url"]);
    expect(Object.keys(parsed.compiler)).toEqual([
      "formatVersion",
      "tileCodec",
      "tilePackMinZoom",
      "tilePackSize",
      "zstdLevel",
    ]);
  });
});

describe("2. kind:30066 BIP-340 Schnorr Sign, Verify & Tamper Resistance", () => {
  test("signs and verifies kind:30066 announcements with exact tags, npub, and optional ocean tag", () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const expectedNpub = npubEncode(pk);
    const createdAt = 1796104800;

    // With ocean source
    const contentWithOcean = sampleAnnouncement();
    const eventWithOcean = signSnapshotAnnouncement(
      contentWithOcean,
      sk,
      createdAt,
    );
    expect(eventWithOcean.kind).toBe(SNAPSHOT_ANNOUNCEMENT_KIND);
    expect(eventWithOcean.kind).toBe(30066);
    expect(eventWithOcean.created_at).toBe(createdAt);
    expect(eventWithOcean.pubkey).toBe(pk);
    expect(eventWithOcean.tags).toEqual([
      ["d", "atlas-snapshot/atlas-planet/2026-12"],
      ["v", "4"],
      ["collection", "atlas-planet"],
      ["revision", "2026-12"],
      ["planet-sha256", PLANET_SHA],
      ["ocean-sha256", OCEAN_SHA],
      ["t", SNAPSHOT_ANNOUNCEMENT_TAG_T],
      ["t", SNAPSHOT_ANNOUNCEMENT_V4_TAG_T],
    ]);

    const verified: VerifiedSnapshotAnnouncement =
      verifySnapshotAnnouncement(eventWithOcean);
    expect(verified.eventId).toBe(eventWithOcean.id);
    expect(verified.pubkey).toBe(pk);
    expect(verified.npub).toBe(expectedNpub);
    expect(verified.dTag).toBe("atlas-snapshot/atlas-planet/2026-12");
    expect(verified.createdAt).toBe(createdAt);
    expect(verified.content).toEqual(
      normalizeSnapshotAnnouncement(contentWithOcean),
    );
    expect(verified.rawEvent).toEqual(eventWithOcean);

    // Without ocean source -> omits ocean-sha256 tag
    const contentNoOcean = sampleAnnouncement({ ocean: undefined });
    const eventNoOcean = signSnapshotAnnouncement(contentNoOcean, sk, createdAt);
    expect(eventNoOcean.tags.some((t) => t[0] === "ocean-sha256")).toBe(false);
    expect(eventNoOcean.tags).toEqual([
      ["d", "atlas-snapshot/atlas-planet/2026-12"],
      ["v", "4"],
      ["collection", "atlas-planet"],
      ["revision", "2026-12"],
      ["planet-sha256", PLANET_SHA],
      ["t", SNAPSHOT_ANNOUNCEMENT_TAG_T],
      ["t", SNAPSHOT_ANNOUNCEMENT_V4_TAG_T],
    ]);
    const verifiedNoOcean = verifySnapshotAnnouncement(eventNoOcean);
    expect(verifiedNoOcean.content.ocean).toBeUndefined();
    expect(verifiedNoOcean.npub).toBe(expectedNpub);
  });

  test("rejects tampered signatures, spoofed verifiedSymbol cache, wrong kind, and tag mismatches", () => {
    const sk = generateSecretKey();
    const otherSk = generateSecretKey();
    const content = sampleAnnouncement();
    const valid = signSnapshotAnnouncement(content, sk, 1796104800);

    // 1. Tampered content fails BIP-340 verification
    const tamperedContent: Event = {
      ...valid,
      content: valid.content.replace("2026-12", "2026-11"),
    };
    expect(() => verifySnapshotAnnouncement(tamperedContent)).toThrow(
      /Invalid signed/i,
    );

    // 2. Spoofed nostr-tools verifiedSymbol on forged event MUST NOT bypass verification
    const spoofed = { ...tamperedContent } as Event & Record<symbol, unknown>;
    spoofed[verifiedSymbol] = true;
    expect(() => verifySnapshotAnnouncement(spoofed)).toThrow(
      /Invalid signed/i,
    );

    // 3. Re-signed with wrong kind (30065 instead of 30066)
    const wrongKind = finalizeEvent(
      {
        kind: 30065,
        created_at: valid.created_at,
        tags: valid.tags,
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(wrongKind)).toThrow(
      /Invalid signed/i,
    );

    // 4. Re-signed with mismatched d tag
    const badDTag = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags.map((t) =>
          t[0] === "d" ? ["d", "atlas-snapshot/atlas-planet/2026-11"] : t,
        ),
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(badDTag)).toThrow(/d tag mismatch/i);

    // 5. Re-signed with mismatched planet-sha256 tag
    const badPlanetTag = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags.map((t) =>
          t[0] === "planet-sha256" ? ["planet-sha256", REGIONAL_SHA] : t,
        ),
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(badPlanetTag)).toThrow(
      /planet-sha256 tag mismatch/i,
    );

    // 6. Re-signed with mismatched or missing ocean-sha256 tag
    const badOceanTag = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags.map((t) =>
          t[0] === "ocean-sha256" ? ["ocean-sha256", REGIONAL_SHA] : t,
        ),
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(badOceanTag)).toThrow(
      /ocean-sha256 tag mismatch/i,
    );

    const missingOceanTag = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags.filter((t) => t[0] !== "ocean-sha256"),
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(missingOceanTag)).toThrow(
      /ocean-sha256 tag mismatch/i,
    );

    // Unexpected ocean-sha256 tag when content omits ocean
    const noOceanContent = serializeSnapshotAnnouncement(
      sampleAnnouncement({ ocean: undefined }),
    );
    const unexpectedOceanTag = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags,
        content: noOceanContent,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(unexpectedOceanTag)).toThrow(
      /Unexpected ocean-sha256/i,
    );

    // 7. Missing atlas-snapshot t tag
    const missingT = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags.filter((t) => !(t[0] === "t" && t[1] === "atlas-snapshot")),
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(missingT)).toThrow(
      /atlas-snapshot t tag/i,
    );

    // 8. Mismatched collection / revision / v tags
    const badVersionTag = finalizeEvent(
      {
        kind: 30066,
        created_at: valid.created_at,
        tags: valid.tags.map((t) => (t[0] === "v" ? ["v", "3"] : t)),
        content: valid.content,
      },
      sk,
    );
    expect(() => verifySnapshotAnnouncement(badVersionTag)).toThrow(/v tag/i);

    // 9. Oversized event rejected
    expect(() =>
      verifySnapshotAnnouncement({
        ...valid,
        content: "x".repeat(MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES + 100),
      }),
    ).toThrow(/Oversized/i);

    // 10. Optional trustedPubkeys allow-list
    const otherPk = getPublicKey(otherSk);
    expect(() =>
      verifySnapshotAnnouncement(valid, { trustedPubkeys: [otherPk] }),
    ).toThrow(/Untrusted/i);
    expect(
      verifySnapshotAnnouncement(valid, { trustedPubkeys: [valid.pubkey] }).pubkey,
    ).toBe(valid.pubkey);

    // 11. Invalid secretKey rejected when signing
    expect(() =>
      signSnapshotAnnouncement(content, new Uint8Array(16)),
    ).toThrow(/secret key/i);
  });
});

describe("3. Canonical Compatibility Classification & Basecase Snapshot Resolution", () => {
  const sk = generateSecretKey();
  const signedEvent = signSnapshotAnnouncement(sampleAnnouncement(), sk, 1796104800);
  const verifiedPin = verifySnapshotAnnouncement(signedEvent);
  const contentPin = verifiedPin.content;

  test("classifySourceCompatibility classifies canonical-monthly, regional-extract, and unpinned cleanly", () => {
    // Matching active VerifiedSnapshotAnnouncement (including uppercase hex input)
    const matchVerified: CanonicalCompatibilityReport =
      classifySourceCompatibility(PLANET_SHA.toUpperCase(), verifiedPin);
    expect(matchVerified.tier).toBe("canonical-monthly");
    expect(matchVerified.revision).toBe("2026-12");
    expect(matchVerified.expectedSha256).toBe(PLANET_SHA);
    expect(matchVerified.actualSha256).toBe(PLANET_SHA);
    expect(matchVerified.crossBuilderDeterministic).toBe(true);
    expect(matchVerified.visualComposable).toBe(true);
    expect(matchVerified.reason).toContain("2026-12");

    // Matching raw SnapshotAnnouncementContent
    const matchContent = classifySourceCompatibility(PLANET_SHA, contentPin);
    expect(matchContent).toEqual(matchVerified);

    // Regional / mismatched PBF while monthly pin is active
    const regional = classifySourceCompatibility(REGIONAL_SHA, verifiedPin);
    expect(regional.tier).toBe("regional-extract");
    expect(regional.revision).toBe("2026-12");
    expect(regional.expectedSha256).toBe(PLANET_SHA);
    expect(regional.actualSha256).toBe(REGIONAL_SHA);
    expect(regional.crossBuilderDeterministic).toBe(false);
    expect(regional.visualComposable).toBe(true);
    expect(regional.reason).toContain("visually composable");

    // Active pin present, but no actual source hash provided
    const missingActual = classifySourceCompatibility(undefined, verifiedPin);
    expect(missingActual.tier).toBe("unpinned");
    expect(missingActual.revision).toBe("2026-12");
    expect(missingActual.expectedSha256).toBe(PLANET_SHA);
    expect(missingActual.actualSha256).toBeUndefined();
    expect(missingActual.crossBuilderDeterministic).toBe(false);
    expect(missingActual.visualComposable).toBe(true);

    // No active pin (null / undefined)
    const noPinWithHash = classifySourceCompatibility(REGIONAL_SHA, null);
    expect(noPinWithHash.tier).toBe("unpinned");
    expect(noPinWithHash.revision).toBeUndefined();
    expect(noPinWithHash.expectedSha256).toBeUndefined();
    expect(noPinWithHash.actualSha256).toBe(REGIONAL_SHA);
    expect(noPinWithHash.crossBuilderDeterministic).toBe(false);
    expect(noPinWithHash.visualComposable).toBe(true);

    const noPinNoHash = classifySourceCompatibility(undefined, undefined);
    expect(noPinNoHash.tier).toBe("unpinned");
    expect(noPinNoHash.actualSha256).toBeUndefined();
    expect(noPinNoHash.crossBuilderDeterministic).toBe(false);
    expect(noPinNoHash.visualComposable).toBe(true);
  });

  test("resolveBasecaseSnapshot prefers cached canonical PBF when snapshot omitted, honors explicit choice, and falls back honestly", () => {
    const localWithCanonical = [
      { sha256: REGIONAL_SHA, bytes: 95_000_000_000, name: "europe-custom.osm.pbf" },
      { sha256: PLANET_SHA, bytes: 86_000_000_000, name: "planet-261201.osm.pbf" },
      { sha256: SMALL_REGIONAL_SHA, bytes: 4_000_000_000, name: "austria.osm.pbf" },
    ];

    // 1. Omitted explicitSnapshot -> prefers cached canonical PBF even if listed after a larger file!
    const preferred = resolveBasecaseSnapshot(localWithCanonical, verifiedPin);
    expect(preferred.snapshot).toBe(PLANET_SHA);
    expect(preferred.canonicalCached).toBe(true);
    expect(preferred.compatibility.tier).toBe("canonical-monthly");
    expect(preferred.compatibility.crossBuilderDeterministic).toBe(true);
    expect(preferred.compatibility.revision).toBe("2026-12");

    // 2. Explicit regional snapshot honored even when canonical IS cached locally
    const explicitRegional = resolveBasecaseSnapshot(
      localWithCanonical,
      verifiedPin,
      SMALL_REGIONAL_SHA,
    );
    expect(explicitRegional.snapshot).toBe(SMALL_REGIONAL_SHA);
    expect(explicitRegional.canonicalCached).toBe(true);
    expect(explicitRegional.compatibility.tier).toBe("regional-extract");
    expect(explicitRegional.compatibility.crossBuilderDeterministic).toBe(false);
    expect(explicitRegional.compatibility.visualComposable).toBe(true);

    // 3. Canonical NOT cached locally, regional extracts present -> falls back to largest local PBF and classifies as regional-extract
    const localWithoutCanonical = [
      { sha256: SMALL_REGIONAL_SHA, bytes: 4_000_000_000, name: "austria.osm.pbf" },
      { sha256: REGIONAL_SHA, bytes: 32_000_000_000, name: "europe.osm.pbf" },
    ];
    const fallbackRegional = resolveBasecaseSnapshot(
      localWithoutCanonical,
      verifiedPin,
    );
    expect(fallbackRegional.snapshot).toBe(REGIONAL_SHA);
    expect(fallbackRegional.canonicalCached).toBe(false);
    expect(fallbackRegional.compatibility.tier).toBe("regional-extract");
    expect(fallbackRegional.compatibility.crossBuilderDeterministic).toBe(false);

    // 4. Empty localSources & no explicit snapshot -> snapshot undefined, canonicalCached false, tier unpinned
    const noneAvailable = resolveBasecaseSnapshot([], verifiedPin);
    expect(noneAvailable.snapshot).toBeUndefined();
    expect(noneAvailable.canonicalCached).toBe(false);
    expect(noneAvailable.compatibility.tier).toBe("unpinned");
    expect(noneAvailable.compatibility.revision).toBe("2026-12");

    // 5. Explicit canonical snapshot when not cached locally -> canonical-monthly, canonicalCached false
    const explicitCanonicalUncached = resolveBasecaseSnapshot(
      localWithoutCanonical,
      verifiedPin,
      PLANET_SHA,
    );
    expect(explicitCanonicalUncached.snapshot).toBe(PLANET_SHA);
    expect(explicitCanonicalUncached.canonicalCached).toBe(false);
    expect(explicitCanonicalUncached.compatibility.tier).toBe("canonical-monthly");

    // 6. No active pin -> picks largest local source with unpinned tier
    const unpinnedFallback = resolveBasecaseSnapshot(localWithoutCanonical, null);
    expect(unpinnedFallback.snapshot).toBe(REGIONAL_SHA);
    expect(unpinnedFallback.canonicalCached).toBe(false);
    expect(unpinnedFallback.compatibility.tier).toBe("unpinned");
  });
});

describe("4. Batch Shard Planning (buildBatchPlan) Canonical Basecase Integration", () => {
  const sk = generateSecretKey();
  const verifiedPin = verifySnapshotAnnouncement(
    signSnapshotAnnouncement(sampleAnnouncement(), sk, 1796104800),
  );

  test("prefers cached canonical PBF when snapshot omitted, defaults manifestRevision to canonical revision, and attaches BatchShardMeta", () => {
    const plan = buildBatchPlan({
      template: "world-geometry",
      shards: ["z5/17/11", "z5/16/11"],
      activeCanonicalPin: verifiedPin,
      localSources: [
        { sha256: REGIONAL_SHA, bytes: 32_000_000_000, name: "europe.osm.pbf" },
        { sha256: PLANET_SHA, bytes: 86_000_000_000, name: "planet-261201.osm.pbf" },
      ],
    });

    expect(plan.items).toHaveLength(2);
    expect(plan.manifestRevision).toBe("2026-12");
    expect(plan.canonicalRevision).toBe("2026-12");
    expect(plan.compatibilityTier).toBe("canonical-monthly");
    expect(plan.canonicalCached).toBe(true);
    expect(plan.canonicalCompatibility?.tier).toBe("canonical-monthly");
    expect(plan.canonicalCompatibility?.crossBuilderDeterministic).toBe(true);

    const meta: BatchShardMeta | undefined = plan.meta;
    expect(meta?.canonicalRevision).toBe("2026-12");
    expect(meta?.compatibilityTier).toBe("canonical-monthly");
    expect(meta?.canonicalCached).toBe(true);
    expect(meta?.canonicalCompatibility?.expectedSha256).toBe(PLANET_SHA);

    for (const item of plan.items) {
      expect(item.selection.snapshot).toBe(PLANET_SHA);
      expect(item.canonicalRevision).toBe("2026-12");
      expect(item.compatibilityTier).toBe("canonical-monthly");
      expect(item.canonicalCompatibility?.tier).toBe("canonical-monthly");
      expect(() => planCachedBuild(item.selection)).not.toThrow();
    }
  });

  test("classifies explicit regional PBF against active pin without blocking and propagates provenance across regional & overview templates", () => {
    const regPlan = buildBatchPlan({
      template: "regional-nav",
      shards: ["z5/17/11"],
      snapshot: REGIONAL_SHA,
      activeCanonicalPin: verifiedPin,
      localSources: [{ sha256: REGIONAL_SHA, bytes: 32_000_000_000 }],
    });
    expect(regPlan.items[0]!.selection.snapshot).toBe(REGIONAL_SHA);
    expect(regPlan.compatibilityTier).toBe("regional-extract");
    expect(regPlan.canonicalRevision).toBe("2026-12");
    expect(regPlan.canonicalCached).toBe(false);
    expect(regPlan.canonicalCompatibility?.crossBuilderDeterministic).toBe(false);
    expect(regPlan.canonicalCompatibility?.visualComposable).toBe(true);
    // Regional build does NOT masquerade as the canonical monthly manifest revision
    expect(regPlan.manifestRevision).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(regPlan.items[0]!.compatibilityTier).toBe("regional-extract");

    // Explicit manifestRevision override is respected even for canonical builds
    const customRevPlan = buildBatchPlan({
      template: "world-overview",
      activeCanonicalPin: verifiedPin,
      localSources: [{ sha256: PLANET_SHA, bytes: 86_000_000_000 }],
      manifestRevision: "2026-12-09",
    });
    expect(customRevPlan.items[0]!.selection.snapshot).toBe(PLANET_SHA);
    expect(customRevPlan.manifestRevision).toBe("2026-12-09");
    expect(customRevPlan.canonicalRevision).toBe("2026-12");
    expect(customRevPlan.compatibilityTier).toBe("canonical-monthly");
  });

  test("accepts optional canonicalRevision & compatibilityTier directly and remains backward-compatible", () => {
    const tier: CanonicalCompatibilityTier = "canonical-monthly";
    const explicitMetaPlan = buildBatchPlan({
      template: "world-geometry-driving",
      shards: ["z5/17/11"],
      snapshot: PLANET_SHA,
      canonicalRevision: "2026-12",
      compatibilityTier: tier,
    });
    expect(explicitMetaPlan.canonicalRevision).toBe("2026-12");
    expect(explicitMetaPlan.compatibilityTier).toBe("canonical-monthly");
    expect(explicitMetaPlan.manifestRevision).toBe("2026-12");
    expect(explicitMetaPlan.meta?.canonicalRevision).toBe("2026-12");
    expect(explicitMetaPlan.meta?.compatibilityTier).toBe("canonical-monthly");
    expect(explicitMetaPlan.items[0]!.canonicalRevision).toBe("2026-12");
    expect(explicitMetaPlan.items[0]!.compatibilityTier).toBe("canonical-monthly");

    // Legacy calls without canonical fields still work and reject omitted snapshot
    const legacyPlan = buildBatchPlan({
      template: "world-geometry",
      shards: ["z5/17/11"],
      snapshot: REGIONAL_SHA,
    });
    expect(legacyPlan.compatibilityTier).toBe("unpinned");
    expect(legacyPlan.canonicalRevision).toBeUndefined();
    expect(legacyPlan.items[0]!.selection.snapshot).toBe(REGIONAL_SHA);

    expect(() =>
      buildBatchPlan({
        template: "world-geometry",
        shards: ["z5/17/11"],
        activeCanonicalPin: verifiedPin,
      }),
    ).toThrow(/snapshot/i);

    // Rejects invalid compatibilityTier
    expect(() =>
      buildBatchPlan({
        template: "world-geometry",
        shards: ["z5/17/11"],
        snapshot: PLANET_SHA,
        compatibilityTier: "invalid-tier" as CanonicalCompatibilityTier,
      }),
    ).toThrow(/compatibilityTier/i);

    // Ocean and Natural Earth templates remain unaffected by activeCanonicalPin
    const oceanPlan = buildBatchPlan({
      template: "world-ocean",
      scope: "europe",
      ocean: { sha256: OCEAN_SHA },
      activeCanonicalPin: verifiedPin,
    });
    expect(oceanPlan.items).toHaveLength(1);
    expect(oceanPlan.canonicalCompatibility).toBeUndefined();
  });
});
