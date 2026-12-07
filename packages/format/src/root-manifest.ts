/**
 * Signed Nostr `kind:30065` ATLAS v4 Snapshot Root Manifests & trustless peer matching
 * (docs/FORMAT-V4.md §7).
 *
 * Separates Authority (trusted curator's BIP-340 signed root manifest pinning
 * `(z5/<x>/<y>, familyId) -> merkleRoot + directoryRootHash`) from Bandwidth
 * (any untrusted FIPS peer announcing matching roots joins the verified stripe pool).
 */

import { finalizeEvent, verifyEvent, type Event } from "nostr-tools/pure";
import type { DataFamilyV4 } from "./families";
import {
  MAX_DIRECTORY_BLOB_BYTES,
  compareUtf8,
  type BlockCodec,
  type TilePackDescriptor,
} from "./merkle";

/** Parameterized replaceable Nostr kind shared with views; separated by `d=atlas-manifest/...` and `t=atlas-manifest`. */
export const ROOT_MANIFEST_KIND = 30065 as const;
export const ROOT_MANIFEST_VERSION = 4 as const;
export const ROOT_MANIFEST_D_PREFIX = "atlas-manifest/" as const;
export const ROOT_MANIFEST_TAG_T = "atlas-manifest" as const;

export const MAX_ROOT_MANIFEST_EVENT_BYTES = 1024 * 1024;
export const MAX_ROOT_MANIFEST_SHARDS = 1024;
export const MAX_FAMILIES_PER_SHARD = 256;

const HASH_RE = /^[a-f0-9]{64}$/;
const SIG_RE = /^[a-f0-9]{128}$/;
const COLLECTION_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REVISION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/;
const Z5_SHARD_RE = /^z5\/(0|[1-9]\d*)\/(0|[1-9]\d*)$/;
const NOSTR_Z5_TAG_RE = /^atlas-z5-(0|[1-9]\d*)-(0|[1-9]\d*)$/;

export interface RootManifestFamilySchema {
  id: string;
  version: number;
}

export interface RootManifestFamilyEntry {
  /** Deterministic content-only SHA-256 Merkle root (64 lowercase hex). */
  merkleRoot: string;
  /** SHA-256 of the compressed `FAM1` root directory blob (64 lowercase hex). */
  directoryRootHash: string;
  /** Stored byte length of the compressed `FAM1` root directory blob (> 0). */
  directoryRootLength: number;
  /** Compression codec of the `FAM1` blob (`"zstd"` | `"gzip"`). */
  directoryRootCodec: BlockCodec;
  /** Total stored payload bytes across all blocks in this family. */
  bytes: number;
  /** Total block count in this family. */
  blockCount: number;
  /** Family schema contract. */
  schema: RootManifestFamilySchema;
  /** Optional block key prefix (e.g. `"tile/roads/"`). */
  blockPrefix?: string;
  /** Optional payload encoding label (e.g. `"atlas-vector"`, `"dem1"`, `"gtf1"`). */
  encoding?: string;
  /** Optional `TPK1` tile-pack granularity for spatial display tile families. */
  tilePack?: TilePackDescriptor;
  /** Optional ISO-8601 validity start (e.g. fast-rotating `transit:gtfs` feeds). */
  validFrom?: string;
  /** Optional ISO-8601 validity end (e.g. fast-rotating `transit:gtfs` feeds). */
  validUntil?: string;
}

export interface RootManifestContent {
  version: typeof ROOT_MANIFEST_VERSION;
  collection: string;
  revision: string;
  /** Unix timestamp in seconds when this snapshot manifest was created. */
  createdAt: number;
  /** Optional trusted Compact World base archive root digest (64 lowercase hex). */
  baseWorldRoot?: string;
  /** Map `"z5/<x>/<y>"` -> `familyId` -> trusted family Merkle entry. */
  shards: Record<string, Record<string, RootManifestFamilyEntry>>;
}

export interface SignRootManifestOptions {
  /** Event `created_at` unix seconds (defaults to `manifest.createdAt`). */
  createdAt?: number;
  /** Optional NIP-40 expiration unix timestamp in seconds (must be `> createdAt`). */
  expiration?: number;
}

export interface VerifyRootManifestOptions {
  /** Explicit allow-list of trusted publisher x-only secp256k1 pubkeys (64 lowercase hex). */
  trustedPubkeys?: readonly string[];
  /** Current unix timestamp in seconds for future-skew and expiration validation. */
  now?: number;
  /** Maximum allowed clock skew into the future in seconds (default: `300`). */
  maxFutureSkewSeconds?: number;
  /** If `true`, do not fail when an optional `expiration` tag is in the past. */
  ignoreExpiration?: boolean;
}

export interface VerifiedRootManifest {
  event: Event;
  pubkey: string;
  dTag: string;
  manifest: RootManifestContent;
  expiration?: number;
}

function isValidZ5ShardKey(value: string): boolean {
  const m = Z5_SHARD_RE.exec(value);
  if (!m) return false;
  const x = Number(m[1]);
  const y = Number(m[2]);
  return x >= 0 && x < 32 && y >= 0 && y < 32;
}

function validateIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 64) {
    throw new Error(`Invalid root manifest ${label}`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ISO-8601 timestamp for ${label}: ${value}`);
  }
  return value;
}

function validateFamilyEntry(
  familyId: string,
  raw: unknown,
): RootManifestFamilyEntry {
  if (!KEY_RE.test(familyId) || familyId.length > 128) {
    throw new Error(`Invalid root manifest familyId: ${familyId}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid root manifest entry for ${familyId}`);
  }
  const e = raw as Record<string, unknown>;
  if (typeof e.merkleRoot !== "string" || !HASH_RE.test(e.merkleRoot)) {
    throw new Error(`Invalid merkleRoot for ${familyId}`);
  }
  if (
    typeof e.directoryRootHash !== "string" ||
    !HASH_RE.test(e.directoryRootHash)
  ) {
    throw new Error(`Invalid directoryRootHash for ${familyId}`);
  }
  if (
    typeof e.directoryRootLength !== "number" ||
    !Number.isSafeInteger(e.directoryRootLength) ||
    e.directoryRootLength <= 0 ||
    e.directoryRootLength > MAX_DIRECTORY_BLOB_BYTES
  ) {
    throw new Error(`Invalid directoryRootLength for ${familyId}`);
  }
  if (e.directoryRootCodec !== "zstd" && e.directoryRootCodec !== "gzip") {
    throw new Error(`Invalid directoryRootCodec for ${familyId}`);
  }
  if (
    typeof e.bytes !== "number" ||
    !Number.isSafeInteger(e.bytes) ||
    e.bytes < 0
  ) {
    throw new Error(`Invalid bytes for ${familyId}`);
  }
  if (
    typeof e.blockCount !== "number" ||
    !Number.isSafeInteger(e.blockCount) ||
    e.blockCount < 0
  ) {
    throw new Error(`Invalid blockCount for ${familyId}`);
  }
  const schema = e.schema as Record<string, unknown> | undefined;
  if (
    !schema ||
    typeof schema !== "object" ||
    Array.isArray(schema) ||
    typeof schema.id !== "string" ||
    !KEY_RE.test(schema.id) ||
    schema.id.length > 128 ||
    typeof schema.version !== "number" ||
    !Number.isInteger(schema.version) ||
    schema.version < 1
  ) {
    throw new Error(`Invalid schema for ${familyId}`);
  }

  let blockPrefix: string | undefined;
  if (e.blockPrefix !== undefined) {
    if (
      typeof e.blockPrefix !== "string" ||
      !KEY_RE.test(e.blockPrefix) ||
      !e.blockPrefix.endsWith("/") ||
      e.blockPrefix.includes("..") ||
      e.blockPrefix.length > 128
    ) {
      throw new Error(`Invalid blockPrefix for ${familyId}`);
    }
    blockPrefix = e.blockPrefix;
  }

  let encoding: string | undefined;
  if (e.encoding !== undefined) {
    if (
      typeof e.encoding !== "string" ||
      !e.encoding.trim() ||
      e.encoding.length > 128
    ) {
      throw new Error(`Invalid encoding for ${familyId}`);
    }
    encoding = e.encoding;
  }

  let tilePack: TilePackDescriptor | undefined;
  if (e.tilePack !== undefined) {
    const tp = e.tilePack as Record<string, unknown>;
    if (
      !tp ||
      typeof tp !== "object" ||
      Array.isArray(tp) ||
      typeof tp.minZoom !== "number" ||
      !Number.isInteger(tp.minZoom) ||
      tp.minZoom < 0 ||
      tp.minZoom > 24 ||
      (tp.packSize !== 4 && tp.packSize !== 8)
    ) {
      throw new Error(`Invalid tilePack for ${familyId}`);
    }
    tilePack = { minZoom: tp.minZoom, packSize: tp.packSize };
  }

  const validFrom =
    e.validFrom !== undefined
      ? validateIsoTimestamp(e.validFrom, `${familyId}.validFrom`)
      : undefined;
  const validUntil =
    e.validUntil !== undefined
      ? validateIsoTimestamp(e.validUntil, `${familyId}.validUntil`)
      : undefined;
  if (
    validFrom !== undefined &&
    validUntil !== undefined &&
    Date.parse(validFrom) > Date.parse(validUntil)
  ) {
    throw new Error(`Invalid validity window for ${familyId}: validFrom > validUntil`);
  }

  // Canonical field order for deterministic JSON serialization across TS & Rust.
  return {
    merkleRoot: e.merkleRoot,
    directoryRootHash: e.directoryRootHash,
    directoryRootLength: e.directoryRootLength,
    directoryRootCodec: e.directoryRootCodec,
    bytes: e.bytes,
    blockCount: e.blockCount,
    schema: { id: schema.id, version: schema.version },
    ...(blockPrefix !== undefined ? { blockPrefix } : {}),
    ...(encoding !== undefined ? { encoding } : {}),
    ...(tilePack !== undefined ? { tilePack } : {}),
    ...(validFrom !== undefined ? { validFrom } : {}),
    ...(validUntil !== undefined ? { validUntil } : {}),
  };
}

/** Validate and canonically normalize a `kind:30065` root manifest JSON payload. */
export function validateRootManifestContent(value: unknown): RootManifestContent {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid root manifest content");
  }
  const v = value as Record<string, unknown>;
  if (v.version !== ROOT_MANIFEST_VERSION) {
    throw new Error(
      `Unsupported root manifest version: ${String(v.version)} (expected ${ROOT_MANIFEST_VERSION})`,
    );
  }
  if (typeof v.collection !== "string" || !COLLECTION_RE.test(v.collection)) {
    throw new Error(`Invalid root manifest collection: ${String(v.collection)}`);
  }
  if (typeof v.revision !== "string" || !REVISION_RE.test(v.revision)) {
    throw new Error(`Invalid root manifest revision: ${String(v.revision)}`);
  }
  if (
    typeof v.createdAt !== "number" ||
    !Number.isSafeInteger(v.createdAt) ||
    v.createdAt < 0
  ) {
    throw new Error(`Invalid root manifest createdAt: ${String(v.createdAt)}`);
  }
  let baseWorldRoot: string | undefined;
  if (v.baseWorldRoot !== undefined) {
    if (typeof v.baseWorldRoot !== "string" || !HASH_RE.test(v.baseWorldRoot)) {
      throw new Error("Invalid root manifest baseWorldRoot");
    }
    baseWorldRoot = v.baseWorldRoot;
  }
  if (!v.shards || typeof v.shards !== "object" || Array.isArray(v.shards)) {
    throw new Error("Invalid root manifest shards map");
  }
  const rawShards = v.shards as Record<string, unknown>;
  const shardKeys = Object.keys(rawShards).sort(compareUtf8);
  if (shardKeys.length === 0 || shardKeys.length > MAX_ROOT_MANIFEST_SHARDS) {
    throw new Error(
      `Root manifest must contain 1..${MAX_ROOT_MANIFEST_SHARDS} z5 shards`,
    );
  }
  const shards: Record<string, Record<string, RootManifestFamilyEntry>> = {};
  for (const shardKey of shardKeys) {
    if (!isValidZ5ShardKey(shardKey)) {
      throw new Error(`Invalid canonical z5 shard key in root manifest: ${shardKey}`);
    }
    const rawFamilies = rawShards[shardKey];
    if (
      !rawFamilies ||
      typeof rawFamilies !== "object" ||
      Array.isArray(rawFamilies)
    ) {
      throw new Error(`Invalid families map for shard ${shardKey}`);
    }
    const familyMap = rawFamilies as Record<string, unknown>;
    const familyIds = Object.keys(familyMap).sort(compareUtf8);
    if (
      familyIds.length === 0 ||
      familyIds.length > MAX_FAMILIES_PER_SHARD
    ) {
      throw new Error(
        `Shard ${shardKey} must contain 1..${MAX_FAMILIES_PER_SHARD} families`,
      );
    }
    const normalizedFamilies: Record<string, RootManifestFamilyEntry> = {};
    for (const familyId of familyIds) {
      normalizedFamilies[familyId] = validateFamilyEntry(
        familyId,
        familyMap[familyId],
      );
    }
    shards[shardKey] = normalizedFamilies;
  }

  return {
    version: ROOT_MANIFEST_VERSION,
    collection: v.collection,
    revision: v.revision,
    createdAt: v.createdAt,
    ...(baseWorldRoot !== undefined ? { baseWorldRoot } : {}),
    shards,
  };
}

/** Deterministic canonical JSON serialization of a `RootManifestContent`. */
export function serializeRootManifestContent(
  manifest: RootManifestContent,
): string {
  return JSON.stringify(validateRootManifestContent(manifest));
}

/** Build the canonical replaceable `d` tag value for a collection & revision. */
export function rootManifestDTag(collection: string, revision: string): string {
  if (!COLLECTION_RE.test(collection)) {
    throw new Error(`Invalid root manifest collection: ${collection}`);
  }
  if (!REVISION_RE.test(revision)) {
    throw new Error(`Invalid root manifest revision: ${revision}`);
  }
  return `${ROOT_MANIFEST_D_PREFIX}${collection}/${revision}`;
}

/** Convert a v4 archive's `DataFamilyV4` descriptor into a `RootManifestFamilyEntry`. */
export function familyV4ToManifestEntry(
  family: DataFamilyV4,
  validity?: { validFrom?: string; validUntil?: string },
): RootManifestFamilyEntry {
  return validateFamilyEntry(family.id, {
    merkleRoot: family.merkleRoot,
    directoryRootHash: family.directoryRootHash,
    directoryRootLength: family.directoryRootLength,
    directoryRootCodec: family.directoryRootCodec,
    bytes: family.bytes,
    blockCount: family.blockCount,
    schema: { id: family.schema.id, version: family.schema.version },
    blockPrefix: family.blockPrefix,
    encoding: family.encoding,
    ...(family.tilePack ? { tilePack: family.tilePack } : {}),
    ...(validity?.validFrom !== undefined
      ? { validFrom: validity.validFrom }
      : {}),
    ...(validity?.validUntil !== undefined
      ? { validUntil: validity.validUntil }
      : {}),
  });
}

/** Assemble a validated `RootManifestContent` from served v4 shard archives' `DataFamilyV4[]`. */
export function buildRootManifestFromFamilies(options: {
  collection: string;
  revision: string;
  createdAt?: number;
  baseWorldRoot?: string;
  entries: ReadonlyArray<{
    shard: string;
    families: readonly DataFamilyV4[];
    validity?: Record<string, { validFrom?: string; validUntil?: string }>;
  }>;
}): RootManifestContent {
  const shards: Record<string, Record<string, RootManifestFamilyEntry>> = {};
  for (const item of options.entries) {
    if (!isValidZ5ShardKey(item.shard)) {
      throw new Error(`Invalid canonical z5 shard key: ${item.shard}`);
    }
    const bucket = (shards[item.shard] ??= {});
    for (const fam of item.families) {
      const next = familyV4ToManifestEntry(fam, item.validity?.[fam.id]);
      const existing = bucket[fam.id];
      if (
        existing &&
        (existing.merkleRoot !== next.merkleRoot ||
          existing.directoryRootHash !== next.directoryRootHash)
      ) {
        throw new Error(
          `Conflicting family roots for ${item.shard} / ${fam.id} in root manifest`,
        );
      }
      bucket[fam.id] = next;
    }
  }
  return validateRootManifestContent({
    version: ROOT_MANIFEST_VERSION,
    collection: options.collection,
    revision: options.revision,
    createdAt: options.createdAt ?? Math.floor(Date.now() / 1000),
    ...(options.baseWorldRoot !== undefined
      ? { baseWorldRoot: options.baseWorldRoot }
      : {}),
    shards,
  });
}

/**
 * Sign a validated `RootManifestContent` as a Nostr `kind:30065` BIP-340 Schnorr event.
 *
 * Canonical tag layout:
 * - `["d", "atlas-manifest/<collection>/<revision>"]`
 * - `["t", "atlas-manifest"]`
 * - `["collection", "<collection>"]`
 * - `["revision", "<revision>"]`
 * - `["v", "4"]`
 * - `["base-world-root", "<64-hex>"]` (present iff `manifest.baseWorldRoot` is set)
 * - `["expiration", "<unix-seconds>"]` (optional NIP-40 expiry)
 */
export function signRootManifest(
  manifest: RootManifestContent,
  secretKey: Uint8Array,
  options: SignRootManifestOptions = {},
): Event {
  const normalized = validateRootManifestContent(manifest);
  const createdAt = options.createdAt ?? normalized.createdAt;
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new Error("Invalid root manifest event created_at");
  }
  if (
    options.expiration !== undefined &&
    (!Number.isSafeInteger(options.expiration) || options.expiration <= createdAt)
  ) {
    throw new Error(
      "Root manifest expiration must be a unix timestamp strictly greater than createdAt",
    );
  }
  const dTag = rootManifestDTag(normalized.collection, normalized.revision);
  const tags: string[][] = [
    ["d", dTag],
    ["t", ROOT_MANIFEST_TAG_T],
    ["collection", normalized.collection],
    ["revision", normalized.revision],
    ["v", String(ROOT_MANIFEST_VERSION)],
  ];
  if (normalized.baseWorldRoot !== undefined) {
    tags.push(["base-world-root", normalized.baseWorldRoot]);
  }
  if (options.expiration !== undefined) {
    tags.push(["expiration", String(options.expiration)]);
  }
  const event = finalizeEvent(
    {
      kind: ROOT_MANIFEST_KIND,
      created_at: createdAt,
      tags,
      content: JSON.stringify(normalized),
    },
    secretKey,
  );
  verifyRootManifestEvent(event, { now: createdAt });
  return event;
}

/**
 * Strictly verify a Nostr `kind:30065` ATLAS v4 Snapshot Root Manifest event:
 * checks size limit, BIP-340 signature, optional publisher allow-list, tags,
 * optional expiration, and full v4 content schema.
 */
export function verifyRootManifestEvent(
  event: unknown,
  options: VerifyRootManifestOptions = {},
): VerifiedRootManifest {
  const serialized = JSON.stringify(event);
  if (
    typeof serialized !== "string" ||
    serialized.length > MAX_ROOT_MANIFEST_EVENT_BYTES
  ) {
    throw new Error("Oversized or invalid root manifest event");
  }
  // Clone via JSON to strip any caller-attached nostr-tools verification cache symbols.
  const e = JSON.parse(serialized) as Event;
  if (
    !e ||
    typeof e !== "object" ||
    Array.isArray(e) ||
    e.kind !== ROOT_MANIFEST_KIND ||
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
    throw new Error("Invalid signed root manifest event");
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
      throw new Error(`Untrusted root manifest publisher: ${e.pubkey}`);
    }
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const maxFutureSkew = options.maxFutureSkewSeconds ?? 300;
  if (e.created_at > now + maxFutureSkew) {
    throw new Error("Root manifest created_at is too far in the future");
  }

  let parsedContent: unknown;
  try {
    parsedContent = JSON.parse(e.content);
  } catch {
    throw new Error("Invalid JSON in root manifest content");
  }
  const manifest = validateRootManifestContent(parsedContent);
  const expectedD = rootManifestDTag(manifest.collection, manifest.revision);

  const singleTag = (key: string): string => {
    const matches = e.tags.filter((t) => Array.isArray(t) && t[0] === key);
    if (matches.length !== 1 || typeof matches[0]?.[1] !== "string") {
      throw new Error(`Invalid or missing ${key} tag on root manifest`);
    }
    return matches[0][1];
  };
  const optionalTag = (key: string): string | undefined => {
    const matches = e.tags.filter((t) => Array.isArray(t) && t[0] === key);
    if (matches.length === 0) return undefined;
    if (matches.length > 1 || typeof matches[0]?.[1] !== "string") {
      throw new Error(`Invalid ${key} tag on root manifest`);
    }
    return matches[0][1];
  };

  if (singleTag("d") !== expectedD) {
    throw new Error("Root manifest d tag mismatch");
  }
  if (
    !e.tags.some(
      (t) => Array.isArray(t) && t[0] === "t" && t[1] === ROOT_MANIFEST_TAG_T,
    )
  ) {
    throw new Error("Missing atlas-manifest t tag");
  }
  if (singleTag("collection") !== manifest.collection) {
    throw new Error("Root manifest collection tag mismatch");
  }
  if (singleTag("revision") !== manifest.revision) {
    throw new Error("Root manifest revision tag mismatch");
  }
  const versionTag = optionalTag("v");
  if (versionTag !== undefined && versionTag !== String(ROOT_MANIFEST_VERSION)) {
    throw new Error(`Unsupported root manifest v tag: ${versionTag}`);
  }
  const baseWorldTag = optionalTag("base-world-root");
  if (manifest.baseWorldRoot !== undefined) {
    if (baseWorldTag !== manifest.baseWorldRoot) {
      throw new Error("Root manifest base-world-root tag mismatch");
    }
  } else if (baseWorldTag !== undefined) {
    throw new Error("Unexpected base-world-root tag on root manifest");
  }

  let expiration: number | undefined;
  const expTag = optionalTag("expiration");
  if (expTag !== undefined) {
    if (!/^[1-9]\d*$/.test(expTag)) {
      throw new Error("Invalid expiration tag on root manifest");
    }
    const expNum = Number(expTag);
    if (!Number.isSafeInteger(expNum) || expNum <= 0) {
      throw new Error("Invalid expiration timestamp on root manifest");
    }
    if (!options.ignoreExpiration && expNum <= now) {
      throw new Error("Expired root manifest");
    }
    expiration = expNum;
  }

  return {
    event: e,
    pubkey: e.pubkey,
    dTag: expectedD,
    manifest,
    ...(expiration !== undefined ? { expiration } : {}),
  };
}

/** Peer availability advertisement for one served v4 family (from `kind:30064` or FIPS `V3_MSG_CATALOG_REQ`). */
export interface PeerAdvertisedFamily {
  /** Transport peer identifier (e.g. FIPS compressed pubkey, Nostr pubkey, or provider URL). */
  peerId: string;
  /** Family ID (e.g. `"tile:roads"`, `"routing:driving"`, `"dem:glo30"`). */
  familyId: string;
  /** Advertised deterministic content Merkle root (64 lowercase hex). */
  merkleRoot: string;
  /** Optional advertised `FAM1` compressed root blob hash; verified against manifest when present. */
  directoryRootHash?: string;
  /** Optional canonical `z5/<x>/<y>` shard hint; when omitted, matches any trusted shard with identical `(familyId, merkleRoot)`. */
  shard?: string;
  /** Optional peer Nostr pubkey (informational only — never needs to be trusted for striping!). */
  peerPubkey?: string;
  /** Optional caller transport metadata (e.g. FIPS seedUrls, HTTP origin). */
  transport?: unknown;
}

export interface MatchTrustedPeerRootsOptions {
  /** Restrict matching to specific viewport `z5/<x>/<y>` shard IDs. */
  shards?: readonly string[];
  /** Restrict matching to specific family IDs. */
  families?: readonly string[];
  /** Optional point-in-time check against `validFrom`/`validUntil` (ISO string, Date, or unix seconds). */
  asOf?: string | Date | number;
}

export type PeerMatchRejectReason =
  | "invalid-advertisement"
  | "unknown-root"
  | "directory-root-mismatch"
  | "expired-family";

export interface TrustedPeerFamilyMatch {
  shard: string;
  familyId: string;
  trusted: RootManifestFamilyEntry;
  /** Deduplicated pool of peers serving this exact trusted family root. */
  peers: PeerAdvertisedFamily[];
}

export interface TrustedPeerMatchResult {
  collection: string;
  revision: string;
  matched: TrustedPeerFamilyMatch[];
  /** Lookup keyed by `${shard}#${familyId}`. */
  byShardFamily: Record<string, TrustedPeerFamilyMatch>;
  rejected: Array<{
    advertisement: PeerAdvertisedFamily;
    reason: PeerMatchRejectReason;
  }>;
}

function parseAsOfMs(asOf: string | Date | number): number {
  if (asOf instanceof Date) {
    const t = asOf.getTime();
    if (!Number.isFinite(t)) throw new Error("Invalid asOf Date");
    return t;
  }
  if (typeof asOf === "number") {
    if (!Number.isFinite(asOf)) throw new Error("Invalid asOf timestamp");
    // Accept unix seconds (< 1e12) or milliseconds (>= 1e12).
    return Math.abs(asOf) < 1e12 ? asOf * 1000 : asOf;
  }
  const t = Date.parse(asOf);
  if (!Number.isFinite(t)) throw new Error(`Invalid asOf timestamp: ${asOf}`);
  return t;
}

function isEntryValidAt(entry: RootManifestFamilyEntry, asOfMs: number): boolean {
  if (entry.validFrom !== undefined && asOfMs < Date.parse(entry.validFrom)) {
    return false;
  }
  if (entry.validUntil !== undefined && asOfMs > Date.parse(entry.validUntil)) {
    return false;
  }
  return true;
}

/**
 * Trustless FIPS peer striping matcher (docs/FORMAT-V4.md §7):
 *
 * Matches arbitrary untrusted peers' advertised `(familyId, merkleRoot[, directoryRootHash])`
 * entries against a verified trusted `RootManifestContent`.
 *
 * A peer does NOT need to be in the user's trust list to join a stripe pool:
 * every `FAM1`, `PAG1`, and payload block fetched from that peer is verified against
 * the trusted `merkleRoot` and `directoryRootHash` pinned in the signed manifest.
 */
export function matchTrustedPeerRoots(
  trustedManifest: RootManifestContent | VerifiedRootManifest,
  peerAdvertisedFamilies: readonly PeerAdvertisedFamily[],
  options: MatchTrustedPeerRootsOptions = {},
): TrustedPeerMatchResult {
  const manifest = validateRootManifestContent(
    "manifest" in trustedManifest ? trustedManifest.manifest : trustedManifest,
  );
  const shardFilter = options.shards ? new Set(options.shards) : undefined;
  const familyFilter = options.families ? new Set(options.families) : undefined;
  const asOfMs =
    options.asOf !== undefined ? parseAsOfMs(options.asOf) : undefined;

  // Build trusted lookup tables for the selected (shard, familyId) targets.
  const targets = new Map<
    string,
    {
      shard: string;
      familyId: string;
      trusted: RootManifestFamilyEntry;
      peersById: Map<string, PeerAdvertisedFamily>;
    }
  >();
  const byFamilyRoot = new Map<string, string[]>();

  for (const [shard, famMap] of Object.entries(manifest.shards)) {
    if (shardFilter && !shardFilter.has(shard)) continue;
    for (const [familyId, entry] of Object.entries(famMap)) {
      if (familyFilter && !familyFilter.has(familyId)) continue;
      const key = `${shard}#${familyId}`;
      targets.set(key, {
        shard,
        familyId,
        trusted: entry,
        peersById: new Map(),
      });
      const rootKey = `${familyId}\0${entry.merkleRoot}`;
      const list = byFamilyRoot.get(rootKey) ?? [];
      list.push(key);
      byFamilyRoot.set(rootKey, list);
    }
  }

  const rejected: TrustedPeerMatchResult["rejected"] = [];

  for (const adv of peerAdvertisedFamilies) {
    if (
      !adv ||
      typeof adv.peerId !== "string" ||
      !adv.peerId.trim() ||
      typeof adv.familyId !== "string" ||
      !KEY_RE.test(adv.familyId) ||
      typeof adv.merkleRoot !== "string" ||
      !HASH_RE.test(adv.merkleRoot) ||
      (adv.directoryRootHash !== undefined &&
        (typeof adv.directoryRootHash !== "string" ||
          !HASH_RE.test(adv.directoryRootHash))) ||
      (adv.shard !== undefined &&
        (typeof adv.shard !== "string" || !isValidZ5ShardKey(adv.shard)))
    ) {
      rejected.push({ advertisement: adv, reason: "invalid-advertisement" });
      continue;
    }

    const candidateKeys: string[] = [];
    if (adv.shard !== undefined) {
      const k = `${adv.shard}#${adv.familyId}`;
      const target = targets.get(k);
      if (target && target.trusted.merkleRoot === adv.merkleRoot) {
        candidateKeys.push(k);
      }
    } else {
      const keys = byFamilyRoot.get(`${adv.familyId}\0${adv.merkleRoot}`);
      if (keys) candidateKeys.push(...keys);
    }

    if (candidateKeys.length === 0) {
      rejected.push({ advertisement: adv, reason: "unknown-root" });
      continue;
    }

    let matchedAny = false;
    let firstFailure: PeerMatchRejectReason | undefined;
    for (const key of candidateKeys) {
      const target = targets.get(key)!;
      if (
        adv.directoryRootHash !== undefined &&
        adv.directoryRootHash !== target.trusted.directoryRootHash
      ) {
        firstFailure ??= "directory-root-mismatch";
        continue;
      }
      if (asOfMs !== undefined && !isEntryValidAt(target.trusted, asOfMs)) {
        firstFailure ??= "expired-family";
        continue;
      }
      if (!target.peersById.has(adv.peerId)) {
        target.peersById.set(adv.peerId, adv);
      }
      matchedAny = true;
    }

    if (!matchedAny) {
      rejected.push({
        advertisement: adv,
        reason: firstFailure ?? "unknown-root",
      });
    }
  }

  const matched: TrustedPeerFamilyMatch[] = [];
  const byShardFamily: Record<string, TrustedPeerFamilyMatch> = {};
  const sortedKeys = [...targets.keys()].sort(compareUtf8);
  for (const key of sortedKeys) {
    const t = targets.get(key)!;
    const peers = [...t.peersById.values()].sort((a, b) =>
      compareUtf8(a.peerId, b.peerId),
    );
    if (peers.length === 0) continue;
    const entry: TrustedPeerFamilyMatch = {
      shard: t.shard,
      familyId: t.familyId,
      trusted: t.trusted,
      peers,
    };
    matched.push(entry);
    byShardFamily[key] = entry;
  }

  return {
    collection: manifest.collection,
    revision: manifest.revision,
    matched,
    byShardFamily,
    rejected,
  };
}

/**
 * Extract `PeerAdvertisedFamily[]` from a signed `kind:30064` map offer event.
 *
 * Supports both:
 * - 3-element `["family-root", familyId, merkleRoot]` tags (`atlas-peer` native catalog)
 * - 4-element `["family-root", familyId, merkleRoot, directoryRootHash]` tags (`MapDiscovery` v4 offers)
 * and enriches `directoryRootHash` / `shard` from `content.map` when present.
 */
export function extractAdvertisedFamiliesFromOfferEvent(
  event: Event,
  explicitPeerId?: string,
): PeerAdvertisedFamily[] {
  let contentMap: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(event.content) as { map?: Record<string, unknown> };
    if (parsed && typeof parsed === "object" && parsed.map && typeof parsed.map === "object") {
      contentMap = parsed.map;
    }
  } catch {
    /* ignore malformed content; fall back to tags only */
  }

  const nativePeerTag = event.tags.find(
    (t) => Array.isArray(t) && t[0] === "native-peer" && typeof t[1] === "string",
  )?.[1];
  const fipsPeerFromContent = (
    contentMap?.hashtree as { fips?: Array<{ peerId?: string }> } | undefined
  )?.fips?.[0]?.peerId;
  const peerId =
    explicitPeerId ?? nativePeerTag ?? fipsPeerFromContent ?? event.pubkey;

  let shardHint: string | undefined;
  const manifestShard = (
    contentMap?.manifest as { shard?: unknown } | undefined
  )?.shard;
  if (typeof manifestShard === "string" && isValidZ5ShardKey(manifestShard)) {
    shardHint = manifestShard;
  } else {
    const z5Tags = event.tags
      .filter((t) => Array.isArray(t) && t[0] === "t" && typeof t[1] === "string")
      .map((t) => NOSTR_Z5_TAG_RE.exec(t[1]!))
      .filter((m): m is RegExpExecArray => m !== null);
    if (z5Tags.length === 1) {
      const candidate = `z5/${z5Tags[0]![1]}/${z5Tags[0]![2]}`;
      if (isValidZ5ShardKey(candidate)) shardHint = candidate;
    }
  }

  const dirHashFromContent = new Map<string, string>();
  const rawFamilies = contentMap?.families;
  if (Array.isArray(rawFamilies)) {
    for (const fam of rawFamilies) {
      if (
        fam &&
        typeof fam === "object" &&
        typeof (fam as { id?: unknown }).id === "string" &&
        typeof (fam as { directoryRootHash?: unknown }).directoryRootHash === "string" &&
        HASH_RE.test((fam as { directoryRootHash: string }).directoryRootHash)
      ) {
        dirHashFromContent.set(
          (fam as { id: string }).id,
          (fam as { directoryRootHash: string }).directoryRootHash,
        );
      }
    }
  }

  const out: PeerAdvertisedFamily[] = [];
  const seen = new Set<string>();
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== "family-root") continue;
    const familyId = tag[1];
    const merkleRoot = tag[2];
    const tagDirHash = tag[3];
    if (
      typeof familyId !== "string" ||
      typeof merkleRoot !== "string" ||
      !KEY_RE.test(familyId) ||
      !HASH_RE.test(merkleRoot)
    ) {
      continue;
    }
    const dedupeKey = `${familyId}\0${merkleRoot}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const directoryRootHash =
      typeof tagDirHash === "string" && HASH_RE.test(tagDirHash)
        ? tagDirHash
        : dirHashFromContent.get(familyId);
    out.push({
      peerId,
      familyId,
      merkleRoot,
      ...(directoryRootHash !== undefined ? { directoryRootHash } : {}),
      ...(shardHint !== undefined ? { shard: shardHint } : {}),
      peerPubkey: event.pubkey,
    });
  }
  return out;
}
