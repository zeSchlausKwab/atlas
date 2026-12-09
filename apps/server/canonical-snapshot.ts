/**
 * Server-side store, verification bridge, and HTTP routes for Monthly Canonical
 * PBF Snapshot Announcements (`kind:30066`).
 *
 * NOTE FOR FINAL SWARM INTEGRATION:
 * The pure-TS `kind:30066` schema/signing/verification and compatibility helpers
 * below implement the EXACT shared contract authored in parallel by `pbf-spec-core`.
 * Once `packages/format/src/snapshot-announcement.ts` and
 * `packages/provisioning/src/canonical-snapshot.ts` are merged onto the same branch,
 * the local pure-TS bridge section below can be replaced by a 2-line re-export:
 *   export * from "../../packages/format/src/snapshot-announcement";
 *   export * from "../../packages/provisioning/src/canonical-snapshot";
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { finalizeEvent, verifyEvent, type Event } from "nostr-tools/pure";
import type { MapOffer } from "../../packages/format/src/catalog";
import type { Manifest } from "../../packages/format/src/index";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import { encodeNpub, type ServerIdentity } from "./identity";
import { verifiedSources } from "./verified-sources";

// ============================================================================
// Pure-TS Shared Contract Bridge (mirrors packages/format + packages/provisioning)
// ============================================================================

export const SNAPSHOT_ANNOUNCEMENT_KIND = 30066 as const;
export const SNAPSHOT_ANNOUNCEMENT_VERSION = 4 as const;
export const SNAPSHOT_ANNOUNCEMENT_D_PREFIX = "atlas-snapshot/" as const;
export const SNAPSHOT_ANNOUNCEMENT_TAG_T = "atlas-snapshot" as const;
export const SNAPSHOT_ANNOUNCEMENT_V4_TAG_T = "atlas-v4" as const;
export const DEFAULT_CANONICAL_COLLECTION = "atlas-monthly" as const;
export const MAX_SNAPSHOT_ANNOUNCEMENT_BYTES = 128 * 1024;

const HASH_RE = /^[a-f0-9]{64}$/;
const SIG_RE = /^[a-f0-9]{128}$/;
const COLLECTION_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REVISION_RE = /^(\d{4})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export interface CanonicalPbfSource {
  url: string;
  sha256: string;
  bytes?: number;
  mirrors?: string[];
  osmTimestamp?: string;
  sourceLabel?: string;
}

export interface CanonicalOceanSource {
  url: string;
  sha256: string;
  bytes?: number;
}

export interface CanonicalCompilerPin {
  formatVersion: 4;
  tileCodec: "TIL3";
  tilePackMinZoom: 14;
  tilePackSize: 4 | 8;
  zstdLevel: 6;
}

export const DEFAULT_CANONICAL_COMPILER_PIN: CanonicalCompilerPin = {
  formatVersion: 4,
  tileCodec: "TIL3",
  tilePackMinZoom: 14,
  tilePackSize: 4,
  zstdLevel: 6,
};

export interface SnapshotAnnouncementContent {
  version: 4;
  collection: string;
  revision: string;
  publishedAt: string;
  planet: CanonicalPbfSource;
  ocean?: CanonicalOceanSource;
  compiler: CanonicalCompilerPin;
  notes?: string;
}

export interface VerifiedSnapshotAnnouncement {
  eventId: string;
  pubkey: string;
  npub: string;
  dTag: string;
  createdAt: number;
  content: SnapshotAnnouncementContent;
  rawEvent: Event;
}

export type CanonicalCompatibilityTier =
  | "canonical-monthly"
  | "regional-extract"
  | "unpinned";

export interface CanonicalCompatibilityReport {
  tier: CanonicalCompatibilityTier;
  revision?: string;
  expectedSha256?: string;
  actualSha256?: string;
  reason: string;
  crossBuilderDeterministic: boolean;
  visualComposable: boolean;
}

export interface VerifySnapshotAnnouncementOptions {
  trustedPubkeys?: readonly string[];
  now?: number;
  maxFutureSkewSeconds?: number;
}

function validateHttpUrl(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string URL`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error(`${label} must be a non-empty http(s) URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not include embedded credentials`);
  }
  return parsed.href;
}

function validateSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new Error(`${label} must be a 64-character lowercase hex SHA-256`);
  }
  return value;
}

function validatePositiveBytes(
  value: unknown,
  label: string,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new Error(`${label} must be a positive integer byte count`);
  }
  return value;
}

function validateIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 64) {
    throw new Error(`Invalid ISO-8601 timestamp for ${label}`);
  }
  const trimmed = value.trim();
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO-8601 timestamp for ${label}: ${trimmed}`);
  }
  return trimmed;
}

function validateRevision(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Snapshot revision must be a string (YYYY-MM or YYYY-MM-DD)");
  }
  const trimmed = value.trim();
  const match = REVISION_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid snapshot revision "${trimmed}" (expected YYYY-MM or YYYY-MM-DD)`,
    );
  }
  if (match[3] !== undefined) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() !== month - 1 ||
      d.getUTCDate() !== day
    ) {
      throw new Error(`Invalid calendar date in snapshot revision: ${trimmed}`);
    }
  }
  return trimmed;
}

function validateCollection(value: unknown): string {
  if (typeof value !== "string" || !COLLECTION_RE.test(value)) {
    throw new Error(
      `Invalid snapshot collection "${String(value)}" (expected lowercase slug)`,
    );
  }
  return value;
}

/** Build the canonical replaceable `d` tag value `"atlas-snapshot/<collection>/<revision>"`. */
export function canonicalSnapshotDTag(
  collection: string,
  revision: string,
): string {
  return `${SNAPSHOT_ANNOUNCEMENT_D_PREFIX}${validateCollection(collection)}/${validateRevision(revision)}`;
}

function normalizeCompilerPin(raw: unknown): CanonicalCompilerPin {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_CANONICAL_COMPILER_PIN };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid compiler pin object");
  }
  const c = raw as Record<string, unknown>;
  const formatVersion = c.formatVersion ?? DEFAULT_CANONICAL_COMPILER_PIN.formatVersion;
  const tileCodec = c.tileCodec ?? DEFAULT_CANONICAL_COMPILER_PIN.tileCodec;
  const tilePackMinZoom =
    c.tilePackMinZoom ?? DEFAULT_CANONICAL_COMPILER_PIN.tilePackMinZoom;
  const tilePackSize =
    c.tilePackSize ?? DEFAULT_CANONICAL_COMPILER_PIN.tilePackSize;
  const zstdLevel = c.zstdLevel ?? DEFAULT_CANONICAL_COMPILER_PIN.zstdLevel;

  if (formatVersion !== 4) {
    throw new Error(`Unsupported compiler formatVersion: ${String(formatVersion)}`);
  }
  if (tileCodec !== "TIL3") {
    throw new Error(`Unsupported compiler tileCodec: ${String(tileCodec)}`);
  }
  if (tilePackMinZoom !== 14) {
    throw new Error(
      `Unsupported compiler tilePackMinZoom: ${String(tilePackMinZoom)}`,
    );
  }
  if (tilePackSize !== 4 && tilePackSize !== 8) {
    throw new Error(`Unsupported compiler tilePackSize: ${String(tilePackSize)}`);
  }
  if (zstdLevel !== 6) {
    throw new Error(`Unsupported compiler zstdLevel: ${String(zstdLevel)}`);
  }
  return {
    formatVersion: 4,
    tileCodec: "TIL3",
    tilePackMinZoom: 14,
    tilePackSize,
    zstdLevel: 6,
  };
}

function normalizePlanetSource(raw: unknown): CanonicalPbfSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Snapshot planet source must be an object");
  }
  const p = raw as Record<string, unknown>;
  const url = validateHttpUrl(p.url, "planet.url");
  const sha256 = validateSha256(p.sha256, "planet.sha256");
  const bytes = validatePositiveBytes(p.bytes, "planet.bytes");

  let mirrors: string[] | undefined;
  if (p.mirrors !== undefined && p.mirrors !== null) {
    if (!Array.isArray(p.mirrors) || p.mirrors.length > 16) {
      throw new Error("planet.mirrors must be an array of at most 16 URLs");
    }
    const deduped = [
      ...new Set(
        p.mirrors.map((m, i) => validateHttpUrl(m, `planet.mirrors[${i}]`)),
      ),
    ];
    if (deduped.length > 0) mirrors = deduped;
  }

  const osmTimestamp =
    p.osmTimestamp !== undefined && p.osmTimestamp !== null && p.osmTimestamp !== ""
      ? validateIsoTimestamp(p.osmTimestamp, "planet.osmTimestamp")
      : undefined;

  let sourceLabel: string | undefined;
  if (p.sourceLabel !== undefined && p.sourceLabel !== null) {
    if (typeof p.sourceLabel !== "string") {
      throw new Error("planet.sourceLabel must be a string");
    }
    const trimmed = p.sourceLabel.trim();
    if (trimmed.length > 160 || CONTROL_CHARS_RE.test(trimmed)) {
      throw new Error("planet.sourceLabel must be 1–160 printable characters");
    }
    if (trimmed) sourceLabel = trimmed;
  }

  return {
    url,
    sha256,
    ...(bytes !== undefined ? { bytes } : {}),
    ...(mirrors !== undefined ? { mirrors } : {}),
    ...(osmTimestamp !== undefined ? { osmTimestamp } : {}),
    ...(sourceLabel !== undefined ? { sourceLabel } : {}),
  };
}

function normalizeOceanSource(raw: unknown): CanonicalOceanSource | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Snapshot ocean source must be an object");
  }
  const o = raw as Record<string, unknown>;
  const url = validateHttpUrl(o.url, "ocean.url");
  const sha256 = validateSha256(o.sha256, "ocean.sha256");
  const bytes = validatePositiveBytes(o.bytes, "ocean.bytes");
  return {
    url,
    sha256,
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

/** Strictly validate and normalize a `kind:30066` monthly snapshot announcement payload. */
export function normalizeSnapshotAnnouncement(
  raw: unknown,
): SnapshotAnnouncementContent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Snapshot announcement content must be a JSON object");
  }
  const v = raw as Record<string, unknown>;
  if (v.version !== SNAPSHOT_ANNOUNCEMENT_VERSION) {
    throw new Error(
      `Unsupported snapshot announcement version: ${String(v.version)} (expected ${SNAPSHOT_ANNOUNCEMENT_VERSION})`,
    );
  }
  const collection = validateCollection(v.collection);
  const revision = validateRevision(v.revision);
  const publishedAt = validateIsoTimestamp(v.publishedAt, "publishedAt");
  const planet = normalizePlanetSource(v.planet);
  const ocean = normalizeOceanSource(v.ocean);
  const compiler = normalizeCompilerPin(v.compiler);

  let notes: string | undefined;
  if (v.notes !== undefined && v.notes !== null) {
    if (typeof v.notes !== "string") {
      throw new Error("Snapshot announcement notes must be a string");
    }
    const trimmed = v.notes.trim();
    if (trimmed.length > 1000) {
      throw new Error("Snapshot announcement notes must be at most 1000 characters");
    }
    if (trimmed) notes = trimmed;
  }

  return {
    version: SNAPSHOT_ANNOUNCEMENT_VERSION,
    collection,
    revision,
    publishedAt,
    planet,
    ...(ocean !== undefined ? { ocean } : {}),
    compiler,
    ...(notes !== undefined ? { notes } : {}),
  };
}

function canonicalSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalSortJson(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = canonicalSortJson(child);
      }
    }
    return out;
  }
  return value;
}

/** Deterministic sorted-key JSON serialization of a validated `SnapshotAnnouncementContent`. */
export function serializeSnapshotAnnouncement(
  content: SnapshotAnnouncementContent,
): string {
  const normalized = normalizeSnapshotAnnouncement(content);
  return JSON.stringify(canonicalSortJson(normalized));
}

/**
 * Sign a validated `SnapshotAnnouncementContent` as a Nostr `kind:30066` BIP-340 Schnorr event.
 *
 * Tags:
 * - `["d", "atlas-snapshot/<collection>/<revision>"]`
 * - `["v", "4"]`
 * - `["collection", "<collection>"]`
 * - `["revision", "<revision>"]`
 * - `["planet-sha256", "<64-hex>"]`
 * - `["ocean-sha256", "<64-hex>"]` (present iff `content.ocean` is set)
 * - `["t", "atlas-snapshot"]`
 * - `["t", "atlas-v4"]`
 */
export function signSnapshotAnnouncement(
  content: SnapshotAnnouncementContent,
  secretKey: Uint8Array,
  createdAt?: number,
): Event {
  const normalized = normalizeSnapshotAnnouncement(content);
  const ts = createdAt ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(ts) || ts < 0) {
    throw new Error("Invalid snapshot announcement created_at");
  }
  const dTag = canonicalSnapshotDTag(normalized.collection, normalized.revision);
  const tags: string[][] = [
    ["d", dTag],
    ["v", String(SNAPSHOT_ANNOUNCEMENT_VERSION)],
    ["collection", normalized.collection],
    ["revision", normalized.revision],
    ["planet-sha256", normalized.planet.sha256],
  ];
  if (normalized.ocean) {
    tags.push(["ocean-sha256", normalized.ocean.sha256]);
  }
  tags.push(
    ["t", SNAPSHOT_ANNOUNCEMENT_TAG_T],
    ["t", SNAPSHOT_ANNOUNCEMENT_V4_TAG_T],
  );
  const event = finalizeEvent(
    {
      kind: SNAPSHOT_ANNOUNCEMENT_KIND,
      created_at: ts,
      tags,
      content: serializeSnapshotAnnouncement(normalized),
    },
    secretKey,
  );
  verifySnapshotAnnouncement(event, { now: ts });
  return event;
}

/** Strictly verify a Nostr `kind:30066` Monthly Canonical PBF Snapshot Announcement event. */
export function verifySnapshotAnnouncement(
  event: unknown,
  options: VerifySnapshotAnnouncementOptions = {},
): VerifiedSnapshotAnnouncement {
  const serialized = JSON.stringify(event);
  if (
    typeof serialized !== "string" ||
    serialized.length > MAX_SNAPSHOT_ANNOUNCEMENT_BYTES
  ) {
    throw new Error("Oversized or invalid snapshot announcement event");
  }
  const e = JSON.parse(serialized) as Event;
  if (
    !e ||
    typeof e !== "object" ||
    Array.isArray(e) ||
    e.kind !== SNAPSHOT_ANNOUNCEMENT_KIND ||
    typeof e.id !== "string" ||
    !HASH_RE.test(e.id) ||
    typeof e.pubkey !== "string" ||
    !HASH_RE.test(e.pubkey) ||
    typeof e.sig !== "string" ||
    !SIG_RE.test(e.sig) ||
    typeof e.created_at !== "number" ||
    !Number.isSafeInteger(e.created_at) ||
    e.created_at < 0 ||
    !Array.isArray(e.tags) ||
    typeof e.content !== "string" ||
    !verifyEvent(e)
  ) {
    throw new Error("Invalid signed kind:30066 snapshot announcement event");
  }

  if (options.trustedPubkeys !== undefined) {
    if (
      !Array.isArray(options.trustedPubkeys) ||
      options.trustedPubkeys.some(
        (pk) => typeof pk !== "string" || !HASH_RE.test(pk),
      )
    ) {
      throw new Error("Invalid trustedPubkeys allow-list");
    }
    if (!options.trustedPubkeys.includes(e.pubkey)) {
      throw new Error(`Untrusted snapshot announcement publisher: ${e.pubkey}`);
    }
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const maxFutureSkew = options.maxFutureSkewSeconds ?? 300;
  if (e.created_at > now + maxFutureSkew) {
    throw new Error("Snapshot announcement created_at is too far in the future");
  }

  let parsedContent: unknown;
  try {
    parsedContent = JSON.parse(e.content);
  } catch {
    throw new Error("Invalid JSON in snapshot announcement content");
  }
  const content = normalizeSnapshotAnnouncement(parsedContent);
  const expectedDTag = canonicalSnapshotDTag(content.collection, content.revision);

  const singleTag = (key: string): string => {
    const matches = e.tags.filter((t) => Array.isArray(t) && t[0] === key);
    if (matches.length !== 1 || typeof matches[0]?.[1] !== "string") {
      throw new Error(`Invalid or missing ${key} tag on snapshot announcement`);
    }
    return matches[0][1];
  };
  const optionalTag = (key: string): string | undefined => {
    const matches = e.tags.filter((t) => Array.isArray(t) && t[0] === key);
    if (matches.length === 0) return undefined;
    if (matches.length > 1 || typeof matches[0]?.[1] !== "string") {
      throw new Error(`Invalid ${key} tag on snapshot announcement`);
    }
    return matches[0][1];
  };

  if (singleTag("d") !== expectedDTag) {
    throw new Error("Snapshot announcement d tag mismatch");
  }
  if (singleTag("planet-sha256") !== content.planet.sha256) {
    throw new Error("Snapshot announcement planet-sha256 tag mismatch");
  }
  const collectionTag = optionalTag("collection");
  if (collectionTag !== undefined && collectionTag !== content.collection) {
    throw new Error("Snapshot announcement collection tag mismatch");
  }
  const revisionTag = optionalTag("revision");
  if (revisionTag !== undefined && revisionTag !== content.revision) {
    throw new Error("Snapshot announcement revision tag mismatch");
  }
  const versionTag = optionalTag("v");
  if (
    versionTag !== undefined &&
    versionTag !== String(SNAPSHOT_ANNOUNCEMENT_VERSION)
  ) {
    throw new Error(`Unsupported snapshot announcement v tag: ${versionTag}`);
  }
  const oceanTag = optionalTag("ocean-sha256");
  if (content.ocean !== undefined) {
    if (oceanTag !== content.ocean.sha256) {
      throw new Error("Snapshot announcement ocean-sha256 tag mismatch");
    }
  } else if (oceanTag !== undefined) {
    throw new Error("Unexpected ocean-sha256 tag on snapshot announcement");
  }
  if (
    !e.tags.some(
      (t) =>
        Array.isArray(t) && t[0] === "t" && t[1] === SNAPSHOT_ANNOUNCEMENT_TAG_T,
    )
  ) {
    throw new Error("Missing atlas-snapshot t tag");
  }

  return {
    eventId: e.id,
    pubkey: e.pubkey,
    npub: encodeNpub(e.pubkey),
    dTag: expectedDTag,
    createdAt: e.created_at,
    content,
    rawEvent: e,
  };
}

function unwrapPinContent(
  activePin?: VerifiedSnapshotAnnouncement | SnapshotAnnouncementContent | null,
): SnapshotAnnouncementContent | null {
  if (!activePin) return null;
  return "content" in activePin ? activePin.content : activePin;
}

/** Classify whether an OSM PBF SHA-256 matches the pinned monthly canonical basecase. */
export function classifySourceCompatibility(
  actualSha256: string | undefined,
  activePin?: VerifiedSnapshotAnnouncement | SnapshotAnnouncementContent | null,
): CanonicalCompatibilityReport {
  const normalizedActual =
    typeof actualSha256 === "string" && HASH_RE.test(actualSha256.trim().toLowerCase())
      ? actualSha256.trim().toLowerCase()
      : undefined;
  const pinContent = unwrapPinContent(activePin);
  if (!pinContent) {
    return {
      tier: "unpinned",
      ...(normalizedActual ? { actualSha256: normalizedActual } : {}),
      reason: "No monthly canonical PBF basecase is pinned on this host.",
      crossBuilderDeterministic: false,
      visualComposable: true,
    };
  }
  const expectedSha256 = pinContent.planet.sha256;
  const revision = pinContent.revision;
  if (normalizedActual && normalizedActual === expectedSha256) {
    return {
      tier: "canonical-monthly",
      revision,
      expectedSha256,
      actualSha256: normalizedActual,
      reason: `Matches pinned monthly canonical basecase (${revision}); Merkle roots and shard seams are deterministic across independent builders.`,
      crossBuilderDeterministic: true,
      visualComposable: true,
    };
  }
  return {
    tier: "regional-extract",
    revision,
    expectedSha256,
    ...(normalizedActual ? { actualSha256: normalizedActual } : {}),
    reason: `Source differs from pinned ${revision} canonical PBF; visually composable, but Merkle roots and shard seams will differ.`,
    crossBuilderDeterministic: false,
    visualComposable: true,
  };
}

/** Resolve the preferred PBF snapshot and compatibility classification against local cached sources. */
export function resolveBasecaseSnapshot(
  localSources: ReadonlyArray<{ sha256: string; bytes?: number; name?: string }>,
  activePin?: VerifiedSnapshotAnnouncement | SnapshotAnnouncementContent | null,
  explicitSnapshot?: string,
): {
  snapshot?: string;
  compatibility: CanonicalCompatibilityReport;
  canonicalCached: boolean;
} {
  const pinContent = unwrapPinContent(activePin);
  const expectedSha256 = pinContent?.planet.sha256;
  const canonicalMatch = expectedSha256
    ? localSources.find(
        (s) =>
          typeof s.sha256 === "string" &&
          s.sha256.trim().toLowerCase() === expectedSha256,
      )
    : undefined;
  const canonicalCached = Boolean(canonicalMatch);

  const trimmedExplicit =
    typeof explicitSnapshot === "string" && explicitSnapshot.trim()
      ? explicitSnapshot.trim().toLowerCase()
      : undefined;

  if (trimmedExplicit) {
    return {
      snapshot: trimmedExplicit,
      compatibility: classifySourceCompatibility(trimmedExplicit, pinContent),
      canonicalCached,
    };
  }
  if (canonicalMatch) {
    return {
      snapshot: canonicalMatch.sha256.trim().toLowerCase(),
      compatibility: classifySourceCompatibility(canonicalMatch.sha256, pinContent),
      canonicalCached: true,
    };
  }
  const fallback = localSources[0]?.sha256?.trim().toLowerCase();
  return {
    ...(fallback ? { snapshot: fallback } : {}),
    compatibility: classifySourceCompatibility(fallback, pinContent),
    canonicalCached: false,
  };
}

/** Extract the underlying OSM PBF SHA-256 for a hosted map manifest, or `null` for ocean/overview/raster-only archives. */
export function extractMapPbfSha256(manifest: Manifest): string | null {
  if (manifest.capabilities?.includes("ocean-basemap")) return null;
  const srcUrl = manifest.source?.url ?? "";
  if (srcUrl.includes("naturalearthdata.com")) return null;
  if (srcUrl.startsWith("urn:sha256:") || srcUrl.startsWith("cog:")) return null;
  if (!manifest.tileLayers?.length && (manifest.rasters?.length ?? 0) > 0) {
    return null;
  }
  const pbfInput = manifest.source?.inputs?.find((input) =>
    /\.osm\.pbf(?:$|\?)/i.test(input.url),
  );
  const sha = pbfInput?.sha256 ?? manifest.source?.sha256;
  if (typeof sha === "string" && HASH_RE.test(sha.trim().toLowerCase())) {
    return sha.trim().toLowerCase();
  }
  return null;
}

// ============================================================================
// Server Store & HTTP Route Handler
// ============================================================================

export interface CanonicalSnapshotDiscoveryBridge {
  discoveredSnapshotAnnouncements(): VerifiedSnapshotAnnouncement[];
  getSnapshotAnnouncementById(
    eventId: string,
  ): VerifiedSnapshotAnnouncement | undefined;
  ingestDiscoveredSnapshotEvent(
    event: unknown,
  ): VerifiedSnapshotAnnouncement | null;
  publishSnapshotEvent(
    event: Event,
    options?: { relays?: string[]; timeoutMs?: number },
  ): Promise<{
    announcement: VerifiedSnapshotAnnouncement;
    relays: { published: string[]; failed: string[] };
  }>;
  syncSnapshotAnnouncements?(options?: {
    timeoutMs?: number;
    relays?: string[];
  }): Promise<VerifiedSnapshotAnnouncement[]>;
}

export interface LocalPbfSourceSummary {
  id: string;
  sha256: string;
  bytes?: number;
  name?: string;
}

export interface CanonicalSnapshotManagerOptions {
  dataDir: string;
  access: AdminAccess;
  identity: ServerIdentity;
  discovery: CanonicalSnapshotDiscoveryBridge;
  sourceDirectory?: string;
  getLocalSources?: () => Promise<ReadonlyArray<LocalPbfSourceSummary>>;
  maps?: () => ReadonlyArray<{ id: string; offer: MapOffer }>;
  onChange?: (reason: string, immediate?: boolean) => void;
}

export interface CanonicalSnapshotPublicView {
  active: VerifiedSnapshotAnnouncement | null;
  serverNpub: string;
}

export interface CanonicalSnapshotAdminView {
  active: VerifiedSnapshotAnnouncement | null;
  discovered: VerifiedSnapshotAnnouncement[];
  canonicalCached: boolean;
  cachedSourceId?: string;
  mapCompatibility: Record<string, CanonicalCompatibilityReport>;
}

export interface PublishCanonicalSnapshotInput {
  collection?: string;
  revision: string;
  publishedAt?: string;
  planet: CanonicalPbfSource;
  ocean?: CanonicalOceanSource;
  compiler?: Partial<CanonicalCompilerPin>;
  notes?: string;
  pinAsActive?: boolean;
}

export interface PinCanonicalSnapshotInput {
  eventId?: string;
  event?: Event;
  unpin?: boolean;
}

interface PersistedCanonicalSnapshotFile {
  version: 1;
  activeEvent: Event | null;
  pinnedAt?: string;
}

async function writeAtomicJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2) + "\n", {
      mode: 0o644,
    });
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

function isJsonRequest(request: Request): boolean {
  const ct = request.headers.get("Content-Type");
  if (!ct) return false;
  return ct.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function cloneVerified(
  item: VerifiedSnapshotAnnouncement | null,
): VerifiedSnapshotAnnouncement | null {
  return item ? structuredClone(item) : null;
}

/**
 * Manages the host's pinned Monthly Canonical PBF Snapshot Announcement (`kind:30066`),
 * persists `<dataDir>/canonical-snapshot.json`, and serves public + admin HTTP routes.
 */
export class CanonicalSnapshotManager {
  readonly statePath: string;
  private active: VerifiedSnapshotAnnouncement | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly getLocalSources: () => Promise<
    ReadonlyArray<LocalPbfSourceSummary>
  >;
  private readonly getMaps: () => ReadonlyArray<{ id: string; offer: MapOffer }>;
  onChange?: (reason: string, immediate?: boolean) => void;

  private constructor(
    private readonly dataDir: string,
    private readonly access: AdminAccess,
    private readonly identity: ServerIdentity,
    private readonly discovery: CanonicalSnapshotDiscoveryBridge,
    options: CanonicalSnapshotManagerOptions,
  ) {
    this.statePath = join(dataDir, "canonical-snapshot.json");
    const sourceDir = options.sourceDirectory ?? join(dataDir, "sources");
    this.getLocalSources =
      options.getLocalSources ?? (() => verifiedSources(sourceDir));
    this.getMaps = options.maps ?? (() => []);
    this.onChange = options.onChange;
  }

  static async open(
    options: CanonicalSnapshotManagerOptions,
  ): Promise<CanonicalSnapshotManager> {
    await mkdir(options.dataDir, { recursive: true });
    const manager = new CanonicalSnapshotManager(
      options.dataDir,
      options.access,
      options.identity,
      options.discovery,
      options,
    );
    try {
      const raw = JSON.parse(
        await readFile(manager.statePath, "utf8"),
      ) as Partial<PersistedCanonicalSnapshotFile>;
      if (raw?.activeEvent) {
        const verified = verifySnapshotAnnouncement(raw.activeEvent, {
          now: Math.max(
            Math.floor(Date.now() / 1000),
            typeof raw.activeEvent.created_at === "number"
              ? raw.activeEvent.created_at
              : 0,
          ),
        });
        manager.active = verified;
        manager.discovery.ingestDiscoveredSnapshotEvent(verified.rawEvent);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Saved canonical-snapshot pin unavailable:", error);
      }
    }
    return manager;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work);
    this.writes = next.catch(() => {});
    return next;
  }

  private async persistActive(
    active: VerifiedSnapshotAnnouncement | null,
  ): Promise<void> {
    const payload: PersistedCanonicalSnapshotFile = {
      version: 1,
      activeEvent: active ? active.rawEvent : null,
      ...(active ? { pinnedAt: new Date().toISOString() } : {}),
    };
    await writeAtomicJson(this.statePath, payload);
  }

  getActive(): VerifiedSnapshotAnnouncement | null {
    return cloneVerified(this.active);
  }

  getPublicView(): CanonicalSnapshotPublicView {
    return {
      active: this.getActive(),
      serverNpub: this.identity.npub,
    };
  }

  private async resolveCacheMatch(
    active: VerifiedSnapshotAnnouncement | null,
  ): Promise<{ canonicalCached: boolean; cachedSourceId?: string }> {
    if (!active) return { canonicalCached: false };
    const sources = await this.getLocalSources().catch(() => []);
    const expected = active.content.planet.sha256;
    const match = sources.find(
      (s) =>
        typeof s.sha256 === "string" &&
        s.sha256.trim().toLowerCase() === expected,
    );
    return match
      ? { canonicalCached: true, cachedSourceId: match.id }
      : { canonicalCached: false };
  }

  async getAdminView(options: {
    refresh?: boolean;
  } = {}): Promise<CanonicalSnapshotAdminView> {
    if (options.refresh && this.discovery.syncSnapshotAnnouncements) {
      await this.discovery
        .syncSnapshotAnnouncements({ timeoutMs: 3000 })
        .catch(() => []);
    }
    const active = this.getActive();
    const { canonicalCached, cachedSourceId } =
      await this.resolveCacheMatch(active);

    const discovered = this.discovery.discoveredSnapshotAnnouncements();
    const mapCompatibility: Record<string, CanonicalCompatibilityReport> = {};
    for (const m of this.getMaps()) {
      const pbfSha = extractMapPbfSha256(m.offer.manifest);
      if (pbfSha === null) continue;
      mapCompatibility[m.id] = classifySourceCompatibility(pbfSha, active);
    }

    return {
      active,
      discovered,
      canonicalCached,
      ...(cachedSourceId ? { cachedSourceId } : {}),
      mapCompatibility,
    };
  }

  /** Sign a `kind:30066` monthly snapshot announcement with `ServerIdentity`, broadcast to Nostr relays, and optionally pin as active. */
  async publish(input: PublishCanonicalSnapshotInput): Promise<{
    announcement: VerifiedSnapshotAnnouncement;
    relays: { published: string[]; failed: string[] };
  }> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Publish request must be a JSON object");
    }
    const collection =
      input.collection === undefined ||
      input.collection === null ||
      (typeof input.collection === "string" && !input.collection.trim())
        ? DEFAULT_CANONICAL_COLLECTION
        : input.collection;

    const normalized = normalizeSnapshotAnnouncement({
      version: SNAPSHOT_ANNOUNCEMENT_VERSION,
      collection,
      revision: input.revision,
      publishedAt:
        typeof input.publishedAt === "string" && input.publishedAt.trim()
          ? input.publishedAt.trim()
          : new Date().toISOString(),
      planet: input.planet,
      ...(input.ocean !== undefined && input.ocean !== null
        ? { ocean: input.ocean }
        : {}),
      compiler: input.compiler ?? DEFAULT_CANONICAL_COMPILER_PIN,
      ...(input.notes !== undefined && input.notes !== null
        ? { notes: input.notes }
        : {}),
    });

    return this.enqueue(async () => {
      const dTag = canonicalSnapshotDTag(
        normalized.collection,
        normalized.revision,
      );
      const existingSameDTag = this.discovery
        .discoveredSnapshotAnnouncements()
        .find(
          (a) => a.pubkey === this.identity.pubkeyHex && a.dTag === dTag,
        );
      const createdAt = Math.max(
        Math.floor(Date.now() / 1000),
        (existingSameDTag?.createdAt ?? 0) + 1,
      );
      const signedEvent = signSnapshotAnnouncement(
        normalized,
        this.identity.secretKey,
        createdAt,
      );
      const result = await this.discovery.publishSnapshotEvent(signedEvent);

      if (input.pinAsActive === true) {
        await this.persistActive(result.announcement);
        this.active = result.announcement;
      }
      this.onChange?.(
        input.pinAsActive === true ? "published-and-pinned" : "published",
        true,
      );
      return {
        announcement: cloneVerified(result.announcement)!,
        relays: result.relays,
      };
    });
  }

  /** Pin an existing discovered `kind:30066` announcement by `eventId`, pin a directly supplied signed `event`, or unpin (`unpin: true`). */
  async pin(input: PinCanonicalSnapshotInput): Promise<{
    active: VerifiedSnapshotAnnouncement | null;
    canonicalCached: boolean;
    cachedSourceId?: string;
  }> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Pin request must be a JSON object");
    }
    return this.enqueue(async () => {
      if (input.unpin === true) {
        await this.persistActive(null);
        this.active = null;
        this.onChange?.("unpinned", true);
        return { active: null, canonicalCached: false };
      }

      let verified: VerifiedSnapshotAnnouncement;
      if (input.event !== undefined && input.event !== null) {
        verified = verifySnapshotAnnouncement(input.event);
        this.discovery.ingestDiscoveredSnapshotEvent(verified.rawEvent);
      } else if (typeof input.eventId === "string" && input.eventId.trim()) {
        const eventId = input.eventId.trim().toLowerCase();
        if (!HASH_RE.test(eventId)) {
          throw new Error("eventId must be a 64-character lowercase hex event ID");
        }
        const found =
          this.discovery.getSnapshotAnnouncementById(eventId) ??
          (this.active?.eventId === eventId ? this.active : undefined);
        if (!found) {
          const err = new Error(`Snapshot announcement not found: ${eventId}`);
          (err as Error & { statusCode?: number }).statusCode = 404;
          throw err;
        }
        verified = verifySnapshotAnnouncement(found.rawEvent, {
          now: Math.max(Math.floor(Date.now() / 1000), found.createdAt),
        });
      } else {
        throw new Error(
          "Provide eventId, signed event, or { unpin: true } to update canonical snapshot pin",
        );
      }

      await this.persistActive(verified);
      this.active = verified;
      this.onChange?.("pinned", true);
      const { canonicalCached, cachedSourceId } =
        await this.resolveCacheMatch(verified);
      return {
        active: cloneVerified(verified),
        canonicalCached,
        ...(cachedSourceId ? { cachedSourceId } : {}),
      };
    });
  }

  async handle(
    request: Request,
    remoteAddress?: string,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const json = (body: unknown, status = 200) =>
      Response.json(body, {
        status,
        headers: { "Cache-Control": "no-store" },
      });

    // 1. Public CORS endpoint: GET /canonical-snapshot
    if (pathname === "/canonical-snapshot") {
      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        });
      }
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      return json(this.getPublicView());
    }

    if (
      pathname !== "/admin/canonical-snapshot" &&
      !pathname.startsWith("/admin/canonical-snapshot/")
    ) {
      return undefined;
    }

    // All /admin/canonical-snapshot* routes require admin authentication.
    if (!this.access(request, remoteAddress)) {
      return unauthorizedResponse(
        this.access,
        request,
        remoteAddress,
        ADMIN_DENIED,
        true,
      );
    }

    // 2. GET /admin/canonical-snapshot
    if (pathname === "/admin/canonical-snapshot") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      const refresh = url.searchParams.get("refresh") === "1";
      return json(await this.getAdminView({ refresh }));
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    if (!isSameOriginMutation(this.access, request) || !isJsonRequest(request)) {
      return json({ error: "Same-origin JSON request required" }, 403);
    }

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json({ error: "Request body must be a JSON object" }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }

    try {
      // 3. POST /admin/canonical-snapshot/publish
      if (pathname === "/admin/canonical-snapshot/publish") {
        const result = await this.publish(
          body as unknown as PublishCanonicalSnapshotInput,
        );
        return json(result, 201);
      }
      // 4. POST /admin/canonical-snapshot/pin
      if (pathname === "/admin/canonical-snapshot/pin") {
        const result = await this.pin(
          body as unknown as PinCanonicalSnapshotInput,
        );
        return json(result, 200);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      const status =
        typeof (error as { statusCode?: unknown })?.statusCode === "number"
          ? (error as { statusCode: number }).statusCode
          : 400;
      return json(
        { error: error instanceof Error ? error.message : String(error) },
        status,
      );
    }
  }

  async close(): Promise<void> {
    await this.writes;
  }
}
