import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { verifyEvent, type Event } from "nostr-tools/pure";
import type { MapOffer } from "../../packages/format/src/catalog";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";

export type MapVisibility = "public" | "private";
export type MapExposure = "fips+https" | "fips-only" | "private";

export interface MapAccessToken {
  id: string;
  label: string;
  hash: string;
  createdAt: string;
  expiresAt?: string;
}

export interface SanitizedMapAccessToken {
  id: string;
  label: string;
  createdAt: string;
  expiresAt?: string;
}

export interface MapAccessPolicy {
  visibility: MapVisibility;
  allowedPubkeys: string[];
  tokens: MapAccessToken[];
  exposure?: Exclude<MapExposure, "private">;
}

export interface SanitizedMapAccessPolicy {
  visibility: MapVisibility;
  allowedPubkeys: string[];
  tokens: SanitizedMapAccessToken[];
  exposure?: Exclude<MapExposure, "private">;
}

export interface AccessActor {
  isAdmin?: boolean;
  fipsPeerId?: string;
  nostrPubkey?: string;
  bearerToken?: string;
}

export interface PrivateMapInviteDescriptor {
  version: 1;
  kind: "atlas-private-invite";
  mapId: string;
  name: string;
  offer: MapOffer;
  token?: string;
}

export type MapAccessChangeHandler = (
  mapId: string,
  policy: MapAccessPolicy,
) => void | Promise<void>;

export interface MapAccessStoreOptions {
  onChange?: MapAccessChangeHandler;
  defaultExposure?: () => MapExposure;
}

const MAX_ALLOWED_PUBKEYS = 256;
const MAX_TOKENS_PER_MAP = 128;
const MAX_TOKEN_LABEL_LENGTH = 128;
const TOKEN_PREFIX = "atlas_tok_";
const NIP98_KIND = 27235;
const NIP98_MAX_SKEW_SEC = 60;
const NIP98_MAX_HEADER_LENGTH = 16_384;
const HEX_64 = /^[a-f0-9]{64}$/;
const COMPRESSED_PUBKEY_HEX = /^(?:02|03)[a-f0-9]{64}$/;
const HEX_128 = /^[a-f0-9]{128}$/;
const MAP_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isValidMapId(mapId: string): boolean {
  return (
    typeof mapId === "string" &&
    MAP_ID_PATTERN.test(mapId) &&
    !mapId.includes("..")
  );
}

function assertValidMapId(mapId: string): void {
  if (!isValidMapId(mapId)) {
    throw new Error("Invalid map id");
  }
}

/** Normalize a 64-hex Nostr x-only pubkey or 66-hex compressed secp256k1 FIPS peer pubkey. */
export function normalizePubkey(key: string): string {
  if (typeof key !== "string") {
    throw new Error("Pubkey must be a string");
  }
  const normalized = key.trim().toLowerCase();
  if (HEX_64.test(normalized) || COMPRESSED_PUBKEY_HEX.test(normalized)) {
    return normalized;
  }
  throw new Error(
    "Invalid pubkey: expected 64-hex Nostr pubkey or 66-hex compressed secp256k1 pubkey (02/03 prefix)",
  );
}

function tryNormalizePubkey(key: string): string | null {
  if (typeof key !== "string") return null;
  const normalized = key.trim().toLowerCase();
  if (HEX_64.test(normalized) || COMPRESSED_PUBKEY_HEX.test(normalized)) {
    return normalized;
  }
  return null;
}

/** Match two pubkeys by exact equality or compressed secp256k1 <-> x-only Nostr correspondence. */
export function pubkeyMatches(candidate: string, allowed: string): boolean {
  const c = tryNormalizePubkey(candidate);
  const a = tryNormalizePubkey(allowed);
  if (!c || !a) return false;
  if (c === a) return true;
  if (c.length === 66 && a.length === 64) return c.slice(2) === a;
  if (c.length === 64 && a.length === 66) return a.slice(2) === c;
  return false;
}

/** Verify a NIP-98 (`kind: 27235`) `Authorization: Nostr <base64>` HTTP auth header.
 * Returns the verified 64-hex Nostr pubkey, or `null` if missing or invalid. */
export function verifyNip98Request(
  request: Request,
  nowSec: number = Math.floor(Date.now() / 1000),
): string | null {
  if (!Number.isFinite(nowSec)) return null;
  const auth = request.headers.get("Authorization")?.trim();
  if (!auth || auth.length > NIP98_MAX_HEADER_LENGTH) return null;
  const match = /^Nostr\s+([A-Za-z0-9+/_-]+={0,2})$/i.exec(auth);
  if (!match?.[1]) return null;

  let rawEvent: unknown;
  try {
    const standardB64 = match[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(standardB64, "base64").toString("utf8");
    rawEvent = JSON.parse(json);
  } catch {
    return null;
  }

  if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
    return null;
  }
  const event = rawEvent as Record<string, unknown>;
  if (
    event.kind !== NIP98_KIND ||
    typeof event.pubkey !== "string" ||
    !HEX_64.test(event.pubkey) ||
    typeof event.id !== "string" ||
    !HEX_64.test(event.id) ||
    typeof event.sig !== "string" ||
    !HEX_128.test(event.sig) ||
    typeof event.created_at !== "number" ||
    !Number.isInteger(event.created_at) ||
    typeof event.content !== "string" ||
    !Array.isArray(event.tags)
  ) {
    return null;
  }

  if (Math.abs(nowSec - event.created_at) > NIP98_MAX_SKEW_SEC) {
    return null;
  }

  const tags: string[][] = [];
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || !tag.every((v) => typeof v === "string")) {
      return null;
    }
    tags.push(tag as string[]);
  }

  const uTags = tags.filter((t) => t[0] === "u");
  const methodTags = tags.filter((t) => t[0] === "method");
  if (uTags.length !== 1 || methodTags.length !== 1) return null;

  const uValue = uTags[0]?.[1];
  const methodValue = methodTags[0]?.[1];
  if (!uValue || !methodValue) return null;

  if (methodValue.toUpperCase() !== request.method.toUpperCase()) {
    return null;
  }

  let reqUrl: URL;
  let tagUrl: URL;
  try {
    reqUrl = new URL(request.url);
    tagUrl = new URL(uValue);
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(tagUrl.protocol) ||
    tagUrl.username ||
    tagUrl.password ||
    tagUrl.hash
  ) {
    return null;
  }
  if (tagUrl.origin !== reqUrl.origin || tagUrl.pathname !== reqUrl.pathname) {
    return null;
  }
  if (tagUrl.search && tagUrl.search !== reqUrl.search) {
    return null;
  }

  try {
    if (!verifyEvent(event as unknown as Event)) return null;
  } catch {
    return null;
  }

  return event.pubkey.toLowerCase();
}

/** Extract administrative, Bearer token, and NIP-98 Nostr identities from an HTTP request. */
export function extractRequestActor(
  request: Request,
  remoteAddress?: string,
  adminAccess?: AdminAccess,
  nowSec?: number,
): AccessActor {
  const actor: AccessActor = {};
  if (adminAccess?.(request, remoteAddress)) {
    actor.isAdmin = true;
  }
  const auth = request.headers.get("Authorization")?.trim();
  if (auth) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
    if (bearer?.[1]) {
      actor.bearerToken = bearer[1];
    } else if (/^Nostr\s+/i.test(auth)) {
      const pubkey = verifyNip98Request(request, nowSec);
      if (pubkey) {
        actor.nostrPubkey = pubkey;
      }
    }
  }
  return actor;
}

function defaultPolicy(): MapAccessPolicy {
  return { visibility: "public", allowedPubkeys: [], tokens: [] };
}

function clonePolicy(policy: MapAccessPolicy): MapAccessPolicy {
  return {
    visibility: policy.visibility,
    allowedPubkeys: [...policy.allowedPubkeys],
    tokens: policy.tokens.map((t) => ({ ...t })),
    ...(policy.exposure !== undefined ? { exposure: policy.exposure } : {}),
  };
}

function sanitizeToken(token: MapAccessToken): SanitizedMapAccessToken {
  return {
    id: token.id,
    label: token.label,
    createdAt: token.createdAt,
    ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
  };
}

function sanitizePolicy(policy: MapAccessPolicy): SanitizedMapAccessPolicy {
  return {
    visibility: policy.visibility,
    allowedPubkeys: [...policy.allowedPubkeys],
    tokens: policy.tokens.map(sanitizeToken),
    ...(policy.exposure !== undefined ? { exposure: policy.exposure } : {}),
  };
}

function defaultSecretPath(filePath: string): string {
  return filePath.endsWith(".json")
    ? `${filePath.slice(0, -5)}.secret`
    : `${filePath}.secret`;
}

function validateVisibility(value: unknown): MapVisibility {
  if (value !== "public" && value !== "private") {
    throw new Error('Visibility must be "public" or "private"');
  }
  return value;
}

export function validateMapExposure(value: unknown): MapExposure {
  if (value !== "fips+https" && value !== "fips-only" && value !== "private") {
    throw new Error('Exposure must be "fips+https", "fips-only", or "private"');
  }
  return value;
}

function validatePubkeyList(pubkeys: unknown): string[] {
  if (!Array.isArray(pubkeys)) {
    throw new Error("allowedPubkeys must be an array of pubkeys");
  }
  if (pubkeys.length > MAX_ALLOWED_PUBKEYS * 4) {
    throw new Error(`At most ${MAX_ALLOWED_PUBKEYS} allowed pubkeys per map`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of pubkeys) {
    const key = normalizePubkey(raw as string);
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(key);
      if (normalized.length > MAX_ALLOWED_PUBKEYS) {
        throw new Error(
          `At most ${MAX_ALLOWED_PUBKEYS} allowed pubkeys per map`,
        );
      }
    }
  }
  return normalized;
}

function validateLabel(label: unknown): string {
  if (typeof label !== "string") {
    throw new Error("Token label must be a string");
  }
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LABEL_LENGTH) {
    throw new Error(
      `Token label must be between 1 and ${MAX_TOKEN_LABEL_LENGTH} characters`,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("Token label must not contain control characters");
  }
  return trimmed;
}

function validateExpiresAt(expiresAt: unknown): string | undefined {
  if (expiresAt === undefined || expiresAt === null || expiresAt === "") {
    return undefined;
  }
  if (typeof expiresAt !== "string") {
    throw new Error("expiresAt must be an ISO-8601 timestamp string");
  }
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) {
    throw new Error("expiresAt must be a valid ISO-8601 timestamp");
  }
  return new Date(parsed).toISOString();
}

function isJsonContentType(request: Request): boolean {
  const ct = request.headers.get("Content-Type");
  if (!ct) return false;
  return ct.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function loadOrCreateSecret(secretPath: string): Promise<Uint8Array> {
  await mkdir(dirname(secretPath), { recursive: true });
  const parseSecret = (raw: string): Uint8Array => {
    const hex = raw.trim().toLowerCase();
    if (!HEX_64.test(hex)) {
      throw new Error("Invalid map access secret file");
    }
    return new Uint8Array(Buffer.from(hex, "hex"));
  };
  try {
    return parseSecret(await readFile(secretPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const generated = new Uint8Array(randomBytes(32));
    const hex = Buffer.from(generated).toString("hex");
    try {
      await writeFile(secretPath, `${hex}\n`, { mode: 0o600, flag: "wx" });
      await chmod(secretPath, 0o600);
      return generated;
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code === "EEXIST") {
        return parseSecret(await readFile(secretPath, "utf8"));
      }
      throw writeError;
    }
  }
}

function parsePersistedPolicies(raw: unknown): Map<string, MapAccessPolicy> {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid map access policy file");
  }
  if (raw.version !== 1 || !isPlainObject(raw.maps)) {
    throw new Error("Unsupported or invalid map access policy file");
  }
  const result = new Map<string, MapAccessPolicy>();
  for (const [mapId, entry] of Object.entries(raw.maps)) {
    assertValidMapId(mapId);
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid access policy for map ${mapId}`);
    }
    const visibility = validateVisibility(entry.visibility);
    let exposure: Exclude<MapExposure, "private"> | undefined;
    if (entry.exposure !== undefined) {
      if (entry.exposure !== "fips+https" && entry.exposure !== "fips-only") {
        throw new Error(`Invalid exposure for map ${mapId}`);
      }
      if (visibility === "public") exposure = entry.exposure;
    }
    const allowedPubkeys = validatePubkeyList(entry.allowedPubkeys ?? []);
    if (!Array.isArray(entry.tokens) || entry.tokens.length > MAX_TOKENS_PER_MAP) {
      throw new Error(`Invalid token list for map ${mapId}`);
    }
    const tokens: MapAccessToken[] = [];
    const seenIds = new Set<string>();
    for (const rawTok of entry.tokens) {
      if (!isPlainObject(rawTok)) {
        throw new Error(`Invalid token record for map ${mapId}`);
      }
      if (
        typeof rawTok.id !== "string" ||
        !rawTok.id ||
        rawTok.id.length > 64 ||
        seenIds.has(rawTok.id) ||
        typeof rawTok.hash !== "string" ||
        !HEX_64.test(rawTok.hash) ||
        typeof rawTok.createdAt !== "string" ||
        !Number.isFinite(Date.parse(rawTok.createdAt))
      ) {
        throw new Error(`Invalid token record for map ${mapId}`);
      }
      const label = validateLabel(rawTok.label);
      const expiresAt = validateExpiresAt(rawTok.expiresAt);
      seenIds.add(rawTok.id);
      tokens.push({
        id: rawTok.id,
        label,
        hash: rawTok.hash,
        createdAt: rawTok.createdAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    }
    result.set(mapId, {
      visibility,
      allowedPubkeys,
      tokens,
      ...(exposure !== undefined ? { exposure } : {}),
    });
  }
  return result;
}

/** Persistent transport-layer access control store for per-map public/private policies,
 * FIPS/Nostr pubkey allowlists, and scoped HMAC-hashed bearer tokens. */
export class MapAccessStore {
  onChange?: MapAccessChangeHandler;
  defaultExposureProvider?: () => MapExposure;
  private writes: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly filePath: string,
    readonly secretKeyPath: string,
    private secret: Uint8Array,
    private policies: Map<string, MapAccessPolicy>,
    onChange?: MapAccessChangeHandler,
    defaultExposureProvider?: () => MapExposure,
  ) {
    this.onChange = onChange;
    this.defaultExposureProvider = defaultExposureProvider;
  }

  static async open(
    filePath: string,
    secretKeyPath?: string,
    options: MapAccessStoreOptions = {},
  ): Promise<MapAccessStore> {
    await mkdir(dirname(filePath), { recursive: true });
    const resolvedSecretPath = secretKeyPath ?? defaultSecretPath(filePath);
    const secret = await loadOrCreateSecret(resolvedSecretPath);
    let policies = new Map<string, MapAccessPolicy>();
    try {
      const content = await readFile(filePath, "utf8");
      policies = parsePersistedPolicies(JSON.parse(content));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    return new MapAccessStore(
      filePath,
      resolvedSecretPath,
      secret,
      policies,
      options.onChange,
      options.defaultExposure,
    );
  }

  private hashToken(token: string): string {
    return createHmac("sha256", this.secret).update(token).digest("hex");
  }

  private hashTokenBytes(token: string): Buffer {
    return createHmac("sha256", this.secret).update(token).digest();
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work);
    this.writes = next.catch(() => {});
    return next;
  }

  private async persistPolicies(
    nextPolicies: Map<string, MapAccessPolicy>,
  ): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const mapsObj: Record<string, MapAccessPolicy> = {};
    for (const [id, policy] of [...nextPolicies.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (
        policy.visibility === "public" &&
        policy.exposure === undefined &&
        policy.allowedPubkeys.length === 0 &&
        policy.tokens.length === 0
      ) {
        continue;
      }
      mapsObj[id] = policy;
    }
    const payload = JSON.stringify({ version: 1, maps: mapsObj }, null, 2) + "\n";
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmpPath, payload, { mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  private cloneAllPolicies(): Map<string, MapAccessPolicy> {
    const next = new Map<string, MapAccessPolicy>();
    for (const [id, policy] of this.policies) {
      next.set(id, clonePolicy(policy));
    }
    return next;
  }

  getPolicy(mapId: string): MapAccessPolicy {
    const existing = this.policies.get(mapId);
    return existing ? clonePolicy(existing) : defaultPolicy();
  }

  getSanitizedPolicy(mapId: string): SanitizedMapAccessPolicy {
    const existing = this.policies.get(mapId);
    return existing ? sanitizePolicy(existing) : defaultPolicy();
  }

  isPrivate(mapId: string): boolean {
    const policy = this.policies.get(mapId);
    if (policy) return policy.visibility === "private";
    return this.defaultExposureProvider?.() === "private";
  }

  getExposure(mapId: string, fallback?: MapExposure): MapExposure {
    const defaultExp = fallback ?? this.defaultExposureProvider?.() ?? "fips+https";
    const policy = this.policies.get(mapId);
    if (!policy) return defaultExp;
    if (policy.visibility === "private") return "private";
    if (policy.exposure !== undefined) return policy.exposure;
    return defaultExp === "private" ? "fips+https" : defaultExp;
  }

  isFipsOnly(mapId: string, fallback?: MapExposure): boolean {
    return this.getExposure(mapId, fallback) === "fips-only";
  }

  async setExposure(
    mapId: string,
    exposure: MapExposure,
  ): Promise<{ exposure: MapExposure; policy: MapAccessPolicy }> {
    assertValidMapId(mapId);
    const valid = validateMapExposure(exposure);
    return this.enqueue(async () => {
      const next = this.cloneAllPolicies();
      const policy = next.get(mapId) ?? defaultPolicy();
      if (valid === "private") {
        policy.visibility = "private";
        delete policy.exposure;
      } else {
        policy.visibility = "public";
        policy.exposure = valid;
      }
      next.set(mapId, policy);
      await this.persistPolicies(next);
      this.policies = next;
      const snapshot = this.getPolicy(mapId);
      await this.onChange?.(mapId, snapshot);
      return { exposure: this.getExposure(mapId), policy: snapshot };
    });
  }

  listPrivateMapIds(): string[] {
    const ids: string[] = [];
    for (const [id, policy] of this.policies) {
      if (policy.visibility === "private") ids.push(id);
    }
    return ids.sort();
  }

  async setVisibility(
    mapId: string,
    visibility: MapVisibility,
  ): Promise<MapAccessPolicy> {
    assertValidMapId(mapId);
    const validVisibility = validateVisibility(visibility);
    return this.enqueue(async () => {
      const next = this.cloneAllPolicies();
      const policy = next.get(mapId) ?? defaultPolicy();
      policy.visibility = validVisibility;
      if (validVisibility === "private") delete policy.exposure;
      if (
        policy.visibility === "public" &&
        policy.exposure === undefined &&
        policy.allowedPubkeys.length === 0 &&
        policy.tokens.length === 0
      ) {
        next.delete(mapId);
      } else {
        next.set(mapId, policy);
      }
      await this.persistPolicies(next);
      this.policies = next;
      const snapshot = this.getPolicy(mapId);
      await this.onChange?.(mapId, snapshot);
      return snapshot;
    });
  }

  async setAllowedPubkeys(
    mapId: string,
    pubkeys: string[],
  ): Promise<MapAccessPolicy> {
    assertValidMapId(mapId);
    const normalized = validatePubkeyList(pubkeys);
    return this.enqueue(async () => {
      const next = this.cloneAllPolicies();
      const policy = next.get(mapId) ?? defaultPolicy();
      policy.allowedPubkeys = normalized;
      if (
        policy.visibility === "public" &&
        policy.exposure === undefined &&
        policy.allowedPubkeys.length === 0 &&
        policy.tokens.length === 0
      ) {
        next.delete(mapId);
      } else {
        next.set(mapId, policy);
      }
      await this.persistPolicies(next);
      this.policies = next;
      const snapshot = this.getPolicy(mapId);
      await this.onChange?.(mapId, snapshot);
      return snapshot;
    });
  }

  async updatePolicy(
    mapId: string,
    patch: { visibility?: MapVisibility; allowedPubkeys?: string[] },
  ): Promise<MapAccessPolicy> {
    assertValidMapId(mapId);
    if (patch.visibility === undefined && patch.allowedPubkeys === undefined) {
      throw new Error("Provide visibility and/or allowedPubkeys");
    }
    const validVisibility =
      patch.visibility !== undefined
        ? validateVisibility(patch.visibility)
        : undefined;
    const validPubkeys =
      patch.allowedPubkeys !== undefined
        ? validatePubkeyList(patch.allowedPubkeys)
        : undefined;
    return this.enqueue(async () => {
      const next = this.cloneAllPolicies();
      const policy = next.get(mapId) ?? defaultPolicy();
      if (validVisibility !== undefined) {
        policy.visibility = validVisibility;
        if (validVisibility === "private") delete policy.exposure;
      }
      if (validPubkeys !== undefined) policy.allowedPubkeys = validPubkeys;
      if (
        policy.visibility === "public" &&
        policy.exposure === undefined &&
        policy.allowedPubkeys.length === 0 &&
        policy.tokens.length === 0
      ) {
        next.delete(mapId);
      } else {
        next.set(mapId, policy);
      }
      await this.persistPolicies(next);
      this.policies = next;
      const snapshot = this.getPolicy(mapId);
      await this.onChange?.(mapId, snapshot);
      return snapshot;
    });
  }

  async mintToken(
    mapId: string,
    label: string,
    expiresAt?: string,
  ): Promise<{ token: string; record: MapAccessToken }> {
    assertValidMapId(mapId);
    const validLabel = validateLabel(label);
    const validExpiresAt = validateExpiresAt(expiresAt);
    return this.enqueue(async () => {
      const next = this.cloneAllPolicies();
      const policy = next.get(mapId) ?? defaultPolicy();
      if (policy.tokens.length >= MAX_TOKENS_PER_MAP) {
        throw new Error(`At most ${MAX_TOKENS_PER_MAP} access tokens per map`);
      }
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const record: MapAccessToken = {
        id: randomUUID(),
        label: validLabel,
        hash: this.hashToken(token),
        createdAt: new Date().toISOString(),
        ...(validExpiresAt !== undefined ? { expiresAt: validExpiresAt } : {}),
      };
      policy.tokens.push(record);
      next.set(mapId, policy);
      await this.persistPolicies(next);
      this.policies = next;
      await this.onChange?.(mapId, this.getPolicy(mapId));
      return { token, record: { ...record } };
    });
  }

  async revokeToken(
    mapId: string,
    tokenId: string,
  ): Promise<MapAccessPolicy> {
    assertValidMapId(mapId);
    if (typeof tokenId !== "string" || !tokenId.trim()) {
      throw new Error("Invalid token id");
    }
    return this.enqueue(async () => {
      const next = this.cloneAllPolicies();
      const policy = next.get(mapId);
      if (!policy) return defaultPolicy();
      const before = policy.tokens.length;
      policy.tokens = policy.tokens.filter((t) => t.id !== tokenId);
      if (policy.tokens.length === before) {
        return this.getPolicy(mapId);
      }
      if (
        policy.visibility === "public" &&
        policy.exposure === undefined &&
        policy.allowedPubkeys.length === 0 &&
        policy.tokens.length === 0
      ) {
        next.delete(mapId);
      } else {
        next.set(mapId, policy);
      }
      await this.persistPolicies(next);
      this.policies = next;
      const snapshot = this.getPolicy(mapId);
      await this.onChange?.(mapId, snapshot);
      return snapshot;
    });
  }

  async removeMap(mapId: string): Promise<void> {
    assertValidMapId(mapId);
    await this.enqueue(async () => {
      if (!this.policies.has(mapId)) return;
      const next = this.cloneAllPolicies();
      next.delete(mapId);
      await this.persistPolicies(next);
      this.policies = next;
      await this.onChange?.(mapId, defaultPolicy());
    });
  }

  canAccess(
    mapId: string,
    actor: AccessActor,
    nowMs: number = Date.now(),
  ): boolean {
    const policy = this.policies.get(mapId);
    if (!policy || policy.visibility === "public") return true;
    if (actor.isAdmin === true) return true;
    if (
      typeof actor.fipsPeerId === "string" &&
      actor.fipsPeerId.length > 0 &&
      policy.allowedPubkeys.some((allowed) =>
        pubkeyMatches(actor.fipsPeerId!, allowed),
      )
    ) {
      return true;
    }
    if (
      typeof actor.nostrPubkey === "string" &&
      actor.nostrPubkey.length > 0 &&
      policy.allowedPubkeys.some((allowed) =>
        pubkeyMatches(actor.nostrPubkey!, allowed),
      )
    ) {
      return true;
    }
    if (
      typeof actor.bearerToken === "string" &&
      actor.bearerToken.length > 0 &&
      policy.tokens.length > 0
    ) {
      const candidateDigest = this.hashTokenBytes(actor.bearerToken);
      let matched = false;
      for (const tok of policy.tokens) {
        const storedDigest = Buffer.from(tok.hash, "hex");
        if (storedDigest.length !== candidateDigest.length) continue;
        const equal = timingSafeEqual(candidateDigest, storedDigest);
        let notExpired = true;
        if (tok.expiresAt !== undefined) {
          const expMs = Date.parse(tok.expiresAt);
          notExpired = Number.isFinite(expMs) && expMs > nowMs;
        }
        if (equal && notExpired) {
          matched = true;
        }
      }
      if (matched) return true;
    }
    return false;
  }

  canAccessRequest(
    mapId: string,
    request: Request,
    remoteAddress?: string,
    adminAccess?: AdminAccess,
    nowMs?: number,
  ): { allowed: boolean; isPrivate: boolean; actor: AccessActor } {
    const isPrivate = this.isPrivate(mapId);
    const nowSec =
      nowMs !== undefined ? Math.floor(nowMs / 1000) : undefined;
    const actor = extractRequestActor(
      request,
      remoteAddress,
      adminAccess,
      nowSec,
    );
    const allowed = isPrivate ? this.canAccess(mapId, actor, nowMs) : true;
    return { allowed, isPrivate, actor };
  }

  privateHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Cache-Control": "private, no-store",
      Vary: "Authorization",
    };
    if (!extra) return headers;
    for (const [key, value] of Object.entries(extra)) {
      const lower = key.toLowerCase();
      if (lower === "cache-control") {
        // Never allow private responses to be downgraded to public/cached headers.
        continue;
      }
      if (lower === "vary") {
        const parts = value
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        if (!parts.some((p) => p.toLowerCase() === "authorization")) {
          parts.push("Authorization");
        }
        headers.Vary = parts.join(", ");
        continue;
      }
      headers[key] = value;
    }
    return headers;
  }

  async handleAdmin(
    request: Request,
    remoteAddress: string | undefined,
    access: AdminAccess,
    lookupOffer?: (id: string) => MapOffer | undefined,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const exposureMatch = /^\/admin\/maps\/([^/]+)\/exposure$/.exec(
      url.pathname,
    );
    if (exposureMatch) {
      const json = (body: unknown, status = 200) =>
        Response.json(body, {
          status,
          headers: { "Cache-Control": "no-store" },
        });
      if (!access(request, remoteAddress)) {
        return unauthorizedResponse(
          access,
          request,
          remoteAddress,
          ADMIN_DENIED,
          true,
        );
      }
      const mapId = exposureMatch[1]!;
      if (!isValidMapId(mapId)) {
        return json({ error: "Invalid map id" }, 400);
      }
      if (request.method === "GET") {
        const policy = this.getSanitizedPolicy(mapId);
        return json({
          mapId,
          exposure: this.getExposure(mapId),
          visibility: policy.visibility,
          policy,
        });
      }
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!isSameOriginMutation(access, request) || !isJsonContentType(request)) {
        return json({ error: "Same-origin JSON request required" }, 403);
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      if (!isPlainObject(body)) {
        return json({ error: "Request body must be a JSON object" }, 400);
      }
      try {
        const result = await this.setExposure(
          mapId,
          body.exposure as MapExposure,
        );
        return json({
          mapId,
          exposure: result.exposure,
          visibility: result.policy.visibility,
          policy: sanitizePolicy(result.policy),
        });
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }
    const match = /^\/admin\/maps\/([^/]+)\/access(?:\/(.*))?$/.exec(
      url.pathname,
    );
    if (!match) return undefined;

    const json = (body: unknown, status = 200) =>
      Response.json(body, {
        status,
        headers: { "Cache-Control": "no-store" },
      });

    if (!access(request, remoteAddress)) {
      return unauthorizedResponse(
        access,
        request,
        remoteAddress,
        ADMIN_DENIED,
        true,
      );
    }

    const mapId = match[1]!;
    const sub = match[2];
    if (!isValidMapId(mapId)) {
      return json({ error: "Invalid map id" }, 400);
    }

    // GET / POST /admin/maps/:id/access
    if (sub === undefined) {
      if (request.method === "GET") {
        return json({ mapId, ...this.getSanitizedPolicy(mapId) });
      }
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!isSameOriginMutation(access, request) || !isJsonContentType(request)) {
        return json({ error: "Same-origin JSON request required" }, 403);
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      if (!isPlainObject(body)) {
        return json({ error: "Request body must be a JSON object" }, 400);
      }
      try {
        const updated = await this.updatePolicy(mapId, {
          ...(body.visibility !== undefined
            ? { visibility: body.visibility as MapVisibility }
            : {}),
          ...(body.allowedPubkeys !== undefined
            ? { allowedPubkeys: body.allowedPubkeys as string[] }
            : {}),
        });
        return json({ mapId, ...sanitizePolicy(updated) });
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    // POST /admin/maps/:id/access/tokens
    if (sub === "tokens") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!isSameOriginMutation(access, request) || !isJsonContentType(request)) {
        return json({ error: "Same-origin JSON request required" }, 403);
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      if (!isPlainObject(body)) {
        return json({ error: "Request body must be a JSON object" }, 400);
      }
      try {
        const { token, record } = await this.mintToken(
          mapId,
          body.label as string,
          body.expiresAt as string | undefined,
        );
        return json({ token, record: sanitizeToken(record) }, 201);
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    // DELETE /admin/maps/:id/access/tokens/:tokenId
    const tokenMatch = /^tokens\/([^/]+)$/.exec(sub);
    if (tokenMatch) {
      if (request.method !== "DELETE") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!isSameOriginMutation(access, request)) {
        return json({ error: "Same-origin request required" }, 403);
      }
      const tokenId = tokenMatch[1]!;
      const existing = this.policies.get(mapId);
      if (!existing || !existing.tokens.some((t) => t.id === tokenId)) {
        return json({ error: "Token not found" }, 404);
      }
      const updated = await this.revokeToken(mapId, tokenId);
      return json({
        mapId,
        revoked: tokenId,
        ...sanitizePolicy(updated),
      });
    }

    // POST /admin/maps/:id/access/invite
    if (sub === "invite") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!isSameOriginMutation(access, request) || !isJsonContentType(request)) {
        return json({ error: "Same-origin JSON request required" }, 403);
      }
      let body: Record<string, unknown> = {};
      try {
        const raw = await request.text();
        if (raw.trim() !== "") {
          const parsed: unknown = JSON.parse(raw);
          if (!isPlainObject(parsed)) {
            return json({ error: "Request body must be a JSON object" }, 400);
          }
          body = parsed;
        }
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      if (
        body.mintTokenLabel !== undefined &&
        body.mintTokenLabel !== null &&
        typeof body.mintTokenLabel !== "string"
      ) {
        return json({ error: "mintTokenLabel must be a string" }, 400);
      }
      const offer = lookupOffer?.(mapId);
      if (!offer) {
        return json({ error: "Map offer not found" }, 404);
      }
      try {
        let mintedToken: string | undefined;
        if (
          typeof body.mintTokenLabel === "string" &&
          body.mintTokenLabel.trim() !== ""
        ) {
          const minted = await this.mintToken(
            mapId,
            body.mintTokenLabel,
            body.expiresAt as string | undefined,
          );
          mintedToken = minted.token;
        }
        const descriptor: PrivateMapInviteDescriptor = {
          version: 1,
          kind: "atlas-private-invite",
          mapId,
          name: offer.manifest.name,
          offer,
          ...(mintedToken !== undefined ? { token: mintedToken } : {}),
        };
        return json(descriptor, 200);
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    return json({ error: "Not found" }, 404);
  }

  async close(): Promise<void> {
    await this.writes;
  }
}
