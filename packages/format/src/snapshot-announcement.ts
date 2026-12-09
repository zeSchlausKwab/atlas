/**
 * Signed Nostr `kind:30066` Monthly Canonical PBF Snapshot Announcements
 * (docs/FORMAT-V4.md §7.4).
 *
 * Establishes a shared verifiable input basecase (pinned immutable Planet PBF
 * SHA-256, optional Ocean Polygons SHA-256, and pinned ATLAS v4 compiler
 * settings) so independent builders compiling canonical `z5/<x>/<y>` shards
 * produce byte-identical v4 family Merkle roots for trustless FIPS striping.
 */

import { finalizeEvent, verifyEvent, type Event } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { compareUtf8 } from "./merkle";

/** Parameterized replaceable Nostr kind for Monthly Canonical PBF Snapshot Announcements. */
export const SNAPSHOT_ANNOUNCEMENT_KIND = 30066 as const;
export const SNAPSHOT_ANNOUNCEMENT_VERSION = 4 as const;
export const SNAPSHOT_ANNOUNCEMENT_D_PREFIX = "atlas-snapshot/" as const;
export const SNAPSHOT_ANNOUNCEMENT_TAG_T = "atlas-snapshot" as const;
export const SNAPSHOT_ANNOUNCEMENT_V4_TAG_T = "atlas-v4" as const;

export const MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES = 128 * 1024;
export const MAX_SNAPSHOT_MIRRORS = 32;
export const MAX_SNAPSHOT_URL_LENGTH = 2048;
export const MAX_SNAPSHOT_LABEL_LENGTH = 128;
export const MAX_SNAPSHOT_NOTES_LENGTH = 2000;

const HASH_RE = /^[a-f0-9]{64}$/;
const SIG_RE = /^[a-f0-9]{128}$/;
const COLLECTION_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REVISION_RE = /^(\d{4})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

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

export interface VerifySnapshotAnnouncementOptions {
  /** Optional allow-list of trusted publisher x-only secp256k1 pubkeys (64 lowercase hex). */
  trustedPubkeys?: readonly string[];
  /** Optional current unix timestamp in seconds for future-skew checks when `maxFutureSkewSeconds` is set. */
  now?: number;
  /** Optional maximum allowed clock skew into the future in seconds. */
  maxFutureSkewSeconds?: number;
}

export const DEFAULT_CANONICAL_COMPILER_PIN: CanonicalCompilerPin = {
  formatVersion: 4,
  tileCodec: "TIL3",
  tilePackMinZoom: 14,
  tilePackSize: 4,
  zstdLevel: 6,
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 9999) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function validateCollection(value: unknown): string {
  if (
    typeof value !== "string" ||
    !COLLECTION_RE.test(value) ||
    value.includes("..")
  ) {
    throw new Error(`Invalid snapshot announcement collection: ${String(value)}`);
  }
  return value;
}

function validateRevision(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid snapshot announcement revision: ${String(value)}`);
  }
  const m = REVISION_RE.exec(value);
  if (!m) {
    throw new Error(
      `Invalid snapshot announcement revision "${value}" (expected YYYY-MM or YYYY-MM-DD)`,
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = m[3] !== undefined ? Number(m[3]) : 1;
  if (!isValidCalendarDate(year, month, day)) {
    throw new Error(`Invalid calendar date for revision: ${value}`);
  }
  return value;
}

function validateIsoTimestamp(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 64 ||
    value !== value.trim()
  ) {
    throw new Error(`Invalid snapshot announcement ${label}`);
  }
  const m = ISO_TIMESTAMP_RE.exec(value);
  if (!m) {
    throw new Error(`Invalid ISO-8601 timestamp for ${label}: ${value}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day) || !Number.isFinite(Date.parse(value))) {
    throw new Error(`Invalid ISO-8601 timestamp for ${label}: ${value}`);
  }
  return value;
}

function validateHttpUrl(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_SNAPSHOT_URL_LENGTH ||
    value !== value.trim()
  ) {
    throw new Error(`Invalid URL for ${label}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid URL for ${label}: ${value}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported URL protocol for ${label}: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new Error(`Missing hostname in URL for ${label}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Embedded credentials are not permitted in ${label}`);
  }
  return parsed.href;
}

function validateSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new Error(
      `Invalid ${label}: expected 64-character lowercase hex SHA-256`,
    );
  }
  return value;
}

function validateOptionalPositiveBytes(
  value: unknown,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new Error(`Invalid ${label}: expected positive safe integer`);
  }
  return value;
}

function normalizeCompilerPin(raw: unknown): CanonicalCompilerPin {
  if (raw === undefined) {
    return { ...DEFAULT_CANONICAL_COMPILER_PIN };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid snapshot announcement compiler pin");
  }
  const c = raw as Record<string, unknown>;
  const formatVersion =
    c.formatVersion === undefined
      ? DEFAULT_CANONICAL_COMPILER_PIN.formatVersion
      : c.formatVersion;
  if (formatVersion !== 4) {
    throw new Error(
      `Unsupported compiler.formatVersion: ${String(formatVersion)} (expected 4)`,
    );
  }
  const tileCodec =
    c.tileCodec === undefined
      ? DEFAULT_CANONICAL_COMPILER_PIN.tileCodec
      : c.tileCodec;
  if (tileCodec !== "TIL3") {
    throw new Error(
      `Unsupported compiler.tileCodec: ${String(tileCodec)} (expected "TIL3")`,
    );
  }
  const tilePackMinZoom =
    c.tilePackMinZoom === undefined
      ? DEFAULT_CANONICAL_COMPILER_PIN.tilePackMinZoom
      : c.tilePackMinZoom;
  if (tilePackMinZoom !== 14) {
    throw new Error(
      `Unsupported compiler.tilePackMinZoom: ${String(tilePackMinZoom)} (expected 14)`,
    );
  }
  const tilePackSize =
    c.tilePackSize === undefined
      ? DEFAULT_CANONICAL_COMPILER_PIN.tilePackSize
      : c.tilePackSize;
  if (tilePackSize !== 4 && tilePackSize !== 8) {
    throw new Error(
      `Unsupported compiler.tilePackSize: ${String(tilePackSize)} (expected 4 or 8)`,
    );
  }
  const zstdLevel =
    c.zstdLevel === undefined
      ? DEFAULT_CANONICAL_COMPILER_PIN.zstdLevel
      : c.zstdLevel;
  if (zstdLevel !== 6) {
    throw new Error(
      `Unsupported compiler.zstdLevel: ${String(zstdLevel)} (expected 6)`,
    );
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
    throw new Error("Invalid snapshot announcement planet source");
  }
  const p = raw as Record<string, unknown>;
  const url = validateHttpUrl(p.url, "planet.url");
  const sha256 = validateSha256(p.sha256, "planet.sha256");
  const bytes = validateOptionalPositiveBytes(p.bytes, "planet.bytes");

  let mirrors: string[] | undefined;
  if (p.mirrors !== undefined) {
    if (!Array.isArray(p.mirrors)) {
      throw new Error("Invalid planet.mirrors: expected array of URLs");
    }
    if (p.mirrors.length > MAX_SNAPSHOT_MIRRORS) {
      throw new Error(
        `Too many planet.mirrors (max ${MAX_SNAPSHOT_MIRRORS})`,
      );
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < p.mirrors.length; i++) {
      const m = validateHttpUrl(p.mirrors[i], `planet.mirrors[${i}]`);
      if (!seen.has(m)) {
        seen.add(m);
        deduped.push(m);
      }
    }
    if (deduped.length > 0) {
      mirrors = deduped;
    }
  }

  const osmTimestamp =
    p.osmTimestamp !== undefined
      ? validateIsoTimestamp(p.osmTimestamp, "planet.osmTimestamp")
      : undefined;

  let sourceLabel: string | undefined;
  if (p.sourceLabel !== undefined) {
    if (typeof p.sourceLabel !== "string") {
      throw new Error("Invalid planet.sourceLabel: expected string");
    }
    const trimmed = p.sourceLabel.trim();
    if (!trimmed || trimmed.length > MAX_SNAPSHOT_LABEL_LENGTH) {
      throw new Error(
        `Invalid planet.sourceLabel: expected 1..${MAX_SNAPSHOT_LABEL_LENGTH} chars`,
      );
    }
    sourceLabel = trimmed;
  }

  // Canonical alphabetical key order for deterministic JSON serialization.
  return {
    ...(bytes !== undefined ? { bytes } : {}),
    ...(mirrors !== undefined ? { mirrors } : {}),
    ...(osmTimestamp !== undefined ? { osmTimestamp } : {}),
    sha256,
    ...(sourceLabel !== undefined ? { sourceLabel } : {}),
    url,
  };
}

function normalizeOceanSource(raw: unknown): CanonicalOceanSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid snapshot announcement ocean source");
  }
  const o = raw as Record<string, unknown>;
  const url = validateHttpUrl(o.url, "ocean.url");
  const sha256 = validateSha256(o.sha256, "ocean.sha256");
  const bytes = validateOptionalPositiveBytes(o.bytes, "ocean.bytes");

  return {
    ...(bytes !== undefined ? { bytes } : {}),
    sha256,
    url,
  };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort(compareUtf8)) {
      if (obj[key] !== undefined) {
        sorted[key] = canonicalizeValue(obj[key]);
      }
    }
    return sorted;
  }
  return value;
}

/** Build the canonical replaceable `d` tag value (`"atlas-snapshot/<collection>/<revision>"`). */
export function canonicalSnapshotDTag(
  collection: string,
  revision: string,
): string {
  const validCollection = validateCollection(collection);
  const validRevision = validateRevision(revision);
  return `${SNAPSHOT_ANNOUNCEMENT_D_PREFIX}${validCollection}/${validRevision}`;
}

/**
 * Strictly validate and normalize a `kind:30066` Monthly Canonical PBF Snapshot
 * Announcement payload (`http`/`https` URLs, 64-hex lowercase SHA-256 digests,
 * valid `YYYY-MM` or `YYYY-MM-DD` revision, valid collection slug, and defaulted
 * ATLAS v4 `TIL3`/`TPK1`/`zstd(6)` compiler pin).
 */
export function normalizeSnapshotAnnouncement(
  raw: unknown,
): SnapshotAnnouncementContent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid snapshot announcement content");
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
  const ocean =
    v.ocean !== undefined ? normalizeOceanSource(v.ocean) : undefined;
  const compiler = normalizeCompilerPin(v.compiler);

  let notes: string | undefined;
  if (v.notes !== undefined) {
    if (typeof v.notes !== "string") {
      throw new Error("Invalid snapshot announcement notes: expected string");
    }
    const trimmed = v.notes.trim();
    if (trimmed.length > MAX_SNAPSHOT_NOTES_LENGTH) {
      throw new Error(
        `Snapshot announcement notes exceed ${MAX_SNAPSHOT_NOTES_LENGTH} characters`,
      );
    }
    if (trimmed.length > 0) {
      notes = trimmed;
    }
  }

  // Canonical alphabetical key order for deterministic JSON serialization.
  return {
    collection,
    compiler,
    ...(notes !== undefined ? { notes } : {}),
    ...(ocean !== undefined ? { ocean } : {}),
    planet,
    publishedAt,
    revision,
    version: SNAPSHOT_ANNOUNCEMENT_VERSION,
  };
}

/** Deterministic sorted-key JSON serialization of a `SnapshotAnnouncementContent`. */
export function serializeSnapshotAnnouncement(
  content: SnapshotAnnouncementContent,
): string {
  const normalized = normalizeSnapshotAnnouncement(content);
  return JSON.stringify(canonicalizeValue(normalized));
}

/**
 * Sign a validated `SnapshotAnnouncementContent` as a Nostr `kind:30066` BIP-340 Schnorr event.
 *
 * Canonical tag layout:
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
  if (!(secretKey instanceof Uint8Array) || secretKey.byteLength !== 32) {
    throw new Error("Invalid Nostr secret key: expected 32-byte Uint8Array");
  }
  const normalized = normalizeSnapshotAnnouncement(content);
  const eventCreatedAt =
    createdAt !== undefined ? createdAt : Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(eventCreatedAt) || eventCreatedAt < 0) {
    throw new Error("Invalid snapshot announcement event created_at");
  }
  const dTag = canonicalSnapshotDTag(normalized.collection, normalized.revision);
  const tags: string[][] = [
    ["d", dTag],
    ["v", String(SNAPSHOT_ANNOUNCEMENT_VERSION)],
    ["collection", normalized.collection],
    ["revision", normalized.revision],
    ["planet-sha256", normalized.planet.sha256],
  ];
  if (normalized.ocean !== undefined) {
    tags.push(["ocean-sha256", normalized.ocean.sha256]);
  }
  tags.push(["t", SNAPSHOT_ANNOUNCEMENT_TAG_T]);
  tags.push(["t", SNAPSHOT_ANNOUNCEMENT_V4_TAG_T]);

  const event = finalizeEvent(
    {
      kind: SNAPSHOT_ANNOUNCEMENT_KIND,
      created_at: eventCreatedAt,
      tags,
      content: serializeSnapshotAnnouncement(normalized),
    },
    secretKey,
  );
  verifySnapshotAnnouncement(event);
  return event;
}

/**
 * Strictly verify a Nostr `kind:30066` Monthly Canonical PBF Snapshot Announcement:
 * enforces size cap, strips caller-attached verification cache symbols, verifies
 * `kind === 30066` and BIP-340 Schnorr signature via `nostr-tools`, normalizes content,
 * and validates `d`, `planet-sha256`, `ocean-sha256`, `collection`, `revision`, `v`, and `t` tags.
 */
export function verifySnapshotAnnouncement(
  event: unknown,
  options: VerifySnapshotAnnouncementOptions = {},
): VerifiedSnapshotAnnouncement {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(event);
  } catch {
    throw new Error("Invalid snapshot announcement event");
  }
  if (
    typeof serialized !== "string" ||
    serialized.length > MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES
  ) {
    throw new Error("Oversized or invalid snapshot announcement event");
  }
  // Clone via JSON to strip any caller-attached nostr-tools verification cache symbols.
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
    !e.tags.every(
      (t) => Array.isArray(t) && t.every((item) => typeof item === "string"),
    ) ||
    typeof e.content !== "string" ||
    !verifyEvent(e)
  ) {
    throw new Error("Invalid signed snapshot announcement event");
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
      throw new Error(
        `Untrusted snapshot announcement publisher: ${e.pubkey}`,
      );
    }
  }

  if (options.maxFutureSkewSeconds !== undefined) {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    if (e.created_at > now + options.maxFutureSkewSeconds) {
      throw new Error("Snapshot announcement created_at is too far in the future");
    }
  }

  let parsedContent: unknown;
  try {
    parsedContent = JSON.parse(e.content);
  } catch {
    throw new Error("Invalid JSON in snapshot announcement content");
  }
  const content = normalizeSnapshotAnnouncement(parsedContent);
  const expectedD = canonicalSnapshotDTag(content.collection, content.revision);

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

  if (singleTag("d") !== expectedD) {
    throw new Error("Snapshot announcement d tag mismatch");
  }
  if (singleTag("planet-sha256") !== content.planet.sha256) {
    throw new Error("Snapshot announcement planet-sha256 tag mismatch");
  }
  const oceanTag = optionalTag("ocean-sha256");
  if (content.ocean !== undefined) {
    if (oceanTag !== content.ocean.sha256) {
      throw new Error("Snapshot announcement ocean-sha256 tag mismatch");
    }
  } else if (oceanTag !== undefined) {
    throw new Error("Unexpected ocean-sha256 tag on snapshot announcement");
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
  if (
    !e.tags.some(
      (t) =>
        Array.isArray(t) &&
        t[0] === "t" &&
        t[1] === SNAPSHOT_ANNOUNCEMENT_TAG_T,
    )
  ) {
    throw new Error("Missing atlas-snapshot t tag");
  }

  return {
    eventId: e.id,
    pubkey: e.pubkey,
    npub: npubEncode(e.pubkey),
    dTag: expectedD,
    createdAt: e.created_at,
    content,
    rawEvent: e,
  };
}
