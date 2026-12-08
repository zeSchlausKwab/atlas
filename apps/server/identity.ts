import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
} from "nostr-tools/pure";
import { decode as nip19Decode, npubEncode, nsecEncode } from "nostr-tools/nip19";
import { fromHex, toHex } from "@hashtree/core";
import { publishAnnouncement } from "../../packages/hashtree/src/discovery";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";

const HEX_64 = /^[a-f0-9]{64}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export type IdentityKeySource = "env" | "file" | "migrated" | "generated";

export interface ServerProfile {
  name: string;
  description: string;
  image: string;
  website?: string;
  region?: string;
  updatedAt: string;
}

export interface AnnouncementServerMeta {
  name: string;
  description: string;
  image: string;
  website?: string;
  region?: string;
}

export interface PublicServerProfile {
  npub: string;
  pubkeyHex: string;
  name: string;
  description: string;
  image: string;
  website: string | null;
  region: string | null;
}

export interface ProfileRelayResult {
  relay: string;
  ok: boolean;
  error?: string;
  publishedAt: string;
}

export interface IdentityAdminView {
  npub: string;
  pubkeyHex: string;
  keyPath: string;
  keySource: IdentityKeySource;
  migratedFromLegacy: boolean;
  profile: ServerProfile;
  kind0Event: Event | null;
  relayResults: ProfileRelayResult[];
  fipsKeyMatch: boolean;
  fipsNpub: string | null;
}

export interface ServerIdentityOptions {
  /** Override secret key from env (`ATLAS_SERVER_NSEC` by default). Pass `""` to ignore env in tests. */
  envSecretKey?: string;
  /** Optional explicit legacy key path (defaults to `<dataDir>/hashtree/host-key`). */
  legacyKeyPath?: string;
  /** Relay provider function for publishing `kind:0` profile metadata. */
  getRelays?: () => string[];
  /** Custom relay publisher (injectable for tests). */
  publishRelay?: typeof publishAnnouncement;
  /** Callback returning the currently observed native FIPS `npub` (for `fipsKeyMatch`). */
  getFipsNpub?: () => string | null | undefined;
  /** Hook invoked whenever the server key rotates (import/generate). */
  onKeyChange?: (
    secretKey: Uint8Array,
    pubkeyHex: string,
    npub: string,
  ) => void | Promise<void>;
  /** Hook invoked whenever the server profile changes. */
  onProfileChange?: (profile: ServerProfile) => void | Promise<void>;
}

/** Parse a 32-byte Nostr secret key from either 64-char hex or Bech32 `nsec1...`. */
export function parseSecretKeyInput(raw: string): Uint8Array {
  if (typeof raw !== "string") {
    throw new Error("Secret key must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Secret key cannot be empty");
  }
  const lower = trimmed.toLowerCase();
  if (HEX_64.test(lower)) {
    const bytes = fromHex(lower);
    if (bytes.length !== 32 || bytes.every((b) => b === 0)) {
      throw new Error("Invalid secp256k1 secret key");
    }
    // Verify key can derive a valid public key on secp256k1.
    getPublicKey(bytes);
    return bytes;
  }
  if (lower.startsWith("nsec1")) {
    let decoded: ReturnType<typeof nip19Decode>;
    try {
      decoded = nip19Decode(lower);
    } catch {
      throw new Error("Invalid nsec Bech32 key");
    }
    if (decoded.type !== "nsec" || !(decoded.data instanceof Uint8Array)) {
      throw new Error("Expected an nsec1... Nostr secret key");
    }
    const bytes = new Uint8Array(decoded.data);
    if (bytes.length !== 32 || bytes.every((b) => b === 0)) {
      throw new Error("Invalid secp256k1 secret key");
    }
    getPublicKey(bytes);
    return bytes;
  }
  throw new Error("Secret key must be a 64-character hex string or Bech32 nsec1...");
}

export function encodeNpub(pubkeyHex: string): string {
  return npubEncode(pubkeyHex.trim().toLowerCase());
}

export function encodeNsec(secretKey: Uint8Array): string {
  return nsecEncode(secretKey);
}

function validateOptionalHttpUrl(
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 2048) {
    throw new Error(`${label} URL is too long`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid http:// or https:// URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`${label} must use http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  return parsed.href;
}

export function normalizeServerProfileInput(
  raw: unknown,
  fallback?: ServerProfile,
): ServerProfile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Profile payload must be a JSON object");
  }
  const input = raw as Record<string, unknown>;
  const nameRaw = input.name !== undefined ? input.name : fallback?.name;
  if (typeof nameRaw !== "string") {
    throw new Error("Server name is required");
  }
  const name = nameRaw.trim();
  if (!name || name.length > 80 || CONTROL_CHARS.test(name)) {
    throw new Error("Server name must be 1–80 printable characters");
  }

  const descRaw =
    input.description !== undefined
      ? input.description
      : (fallback?.description ?? "");
  if (typeof descRaw !== "string") {
    throw new Error("Server description must be a string");
  }
  const description = descRaw.trim();
  if (description.length > 500) {
    throw new Error("Server description must be at most 500 characters");
  }

  const imageRaw =
    input.image !== undefined ? input.image : (fallback?.image ?? "");
  const image = validateOptionalHttpUrl(imageRaw, "Avatar image") ?? "";

  const websiteRaw =
    input.website !== undefined ? input.website : fallback?.website;
  const website = validateOptionalHttpUrl(websiteRaw, "Website");

  const regionRaw =
    input.region !== undefined ? input.region : fallback?.region;
  let region: string | undefined;
  if (regionRaw !== undefined && regionRaw !== null) {
    if (typeof regionRaw !== "string") {
      throw new Error("Region must be a string");
    }
    const trimmedRegion = regionRaw.trim();
    if (trimmedRegion.length > 80 || CONTROL_CHARS.test(trimmedRegion)) {
      throw new Error("Region must be at most 80 printable characters");
    }
    if (trimmedRegion) region = trimmedRegion;
  }

  return {
    name,
    description,
    image,
    ...(website ? { website } : {}),
    ...(region ? { region } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function defaultServerProfile(): ServerProfile {
  const safeUrl = (raw: string | undefined) => {
    if (!raw?.trim()) return undefined;
    try {
      return validateOptionalHttpUrl(raw, "URL");
    } catch {
      return undefined;
    }
  };
  const name =
    process.env.ATLAS_SERVER_NAME?.trim().slice(0, 80) || "Atlas Map Server";
  const description =
    process.env.ATLAS_SERVER_DESCRIPTION?.trim().slice(0, 500) || "";
  const image = safeUrl(process.env.ATLAS_SERVER_IMAGE) ?? "";
  const website = safeUrl(process.env.ATLAS_PUBLIC_URL);
  const region = process.env.ATLAS_SERVER_REGION?.trim().slice(0, 80) || undefined;
  return {
    name,
    description,
    image,
    ...(website ? { website } : {}),
    ...(region ? { region } : {}),
    updatedAt: new Date().toISOString(),
  };
}

async function writeAtomicFile(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, { mode });
    await chmod(tmpPath, mode);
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

function profileToKind0Content(profile: ServerProfile): string {
  const payload: Record<string, string> = {
    name: profile.name,
    about: profile.description,
    picture: profile.image,
  };
  if (profile.website) payload.website = profile.website;
  return JSON.stringify(payload);
}

/**
 * Unified per-server Nostr & FIPS cryptographic identity and profile store.
 * One 32-byte secp256k1 key (`<dataDir>/identity.key`, `0600`) signs:
 * - Nostr `kind:0` server profile metadata
 * - Nostr `kind:30064` map offers and `kind:30065` v4 Snapshot Root Manifests
 * - Native Rust `atlas-peer` FIPS transport identity (`--identity-key <identity.key>`)
 */
export class ServerIdentity {
  readonly keyPath: string;
  readonly profilePath: string;
  readonly kind0Path: string;
  private secret: Uint8Array;
  private _pubkeyHex: string;
  private _npub: string;
  private _keySource: IdentityKeySource;
  private _migratedFromLegacy: boolean;
  private _profile: ServerProfile;
  private _kind0Event: Event | null = null;
  private _relayResults: ProfileRelayResult[] = [];
  private writes: Promise<unknown> = Promise.resolve();
  private getRelays: () => string[];
  private publishRelay: typeof publishAnnouncement;
  getFipsNpub?: () => string | null | undefined;
  onKeyChange?: ServerIdentityOptions["onKeyChange"];
  onProfileChange?: ServerIdentityOptions["onProfileChange"];

  private constructor(
    readonly dataDir: string,
    keyPath: string,
    secret: Uint8Array,
    keySource: IdentityKeySource,
    migratedFromLegacy: boolean,
    profile: ServerProfile,
    kind0Event: Event | null,
    relayResults: ProfileRelayResult[],
    options: ServerIdentityOptions,
  ) {
    this.keyPath = keyPath;
    this.profilePath = join(dataDir, "server-profile.json");
    this.kind0Path = join(dataDir, "server-kind0.json");
    this.secret = new Uint8Array(secret);
    this._pubkeyHex = getPublicKey(this.secret);
    this._npub = npubEncode(this._pubkeyHex);
    this._keySource = keySource;
    this._migratedFromLegacy = migratedFromLegacy;
    this._profile = profile;
    this._kind0Event = kind0Event;
    this._relayResults = relayResults;
    this.getRelays = options.getRelays ?? (() => []);
    this.publishRelay = options.publishRelay ?? publishAnnouncement;
    this.getFipsNpub = options.getFipsNpub;
    this.onKeyChange = options.onKeyChange;
    this.onProfileChange = options.onProfileChange;
  }

  static async open(
    dataDir: string,
    options: ServerIdentityOptions = {},
  ): Promise<ServerIdentity> {
    await mkdir(dataDir, { recursive: true });
    const keyPath = join(dataDir, "identity.key");
    const legacyKeyPath =
      options.legacyKeyPath ?? join(dataDir, "hashtree", "host-key");
    const envRaw =
      options.envSecretKey !== undefined
        ? options.envSecretKey
        : (process.env.ATLAS_SERVER_NSEC ?? "");

    let secret: Uint8Array;
    let keySource: IdentityKeySource = "file";
    let migratedFromLegacy = false;

    if (envRaw.trim()) {
      secret = parseSecretKeyInput(envRaw);
      keySource = "env";
      // Also ensure `<dataDir>/identity.key` matches so supervised `atlas-peer` can read `--identity-key`.
      await writeAtomicFile(keyPath, `${toHex(secret)}\n`, 0o600);
    } else {
      let loaded: Uint8Array | undefined;
      try {
        loaded = parseSecretKeyInput(await readFile(keyPath, "utf8"));
        await chmod(keyPath, 0o600).catch(() => {});
        keySource = "file";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      if (!loaded) {
        // Auto-migrate legacy `<dataDir>/hashtree/host-key` on first upgrade so existing publisher identity is preserved.
        try {
          const legacyRaw = await readFile(legacyKeyPath, "utf8");
          loaded = parseSecretKeyInput(legacyRaw);
          await writeAtomicFile(keyPath, `${toHex(loaded)}\n`, 0o600);
          keySource = "migrated";
          migratedFromLegacy = true;
        } catch (legacyErr) {
          if ((legacyErr as NodeJS.ErrnoException).code !== "ENOENT") {
            throw legacyErr;
          }
          loaded = generateSecretKey();
          await writeAtomicFile(keyPath, `${toHex(loaded)}\n`, 0o600);
          keySource = "generated";
        }
      }
      secret = loaded;
    }

    const profilePath = join(dataDir, "server-profile.json");
    let profile: ServerProfile;
    try {
      const saved = JSON.parse(await readFile(profilePath, "utf8")) as Record<
        string,
        unknown
      >;
      const normalized = normalizeServerProfileInput(saved);
      profile = {
        ...normalized,
        updatedAt:
          typeof saved.updatedAt === "string" &&
          Number.isFinite(Date.parse(saved.updatedAt))
            ? saved.updatedAt
            : normalized.updatedAt,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        profile = defaultServerProfile();
      } else {
        profile = defaultServerProfile();
        await writeAtomicFile(
          profilePath,
          JSON.stringify(profile, null, 2) + "\n",
          0o644,
        );
      }
    }

    const pubkeyHex = getPublicKey(secret);
    const kind0Path = join(dataDir, "server-kind0.json");
    let kind0Event: Event | null = null;
    let relayResults: ProfileRelayResult[] = [];
    try {
      const savedKind0 = JSON.parse(await readFile(kind0Path, "utf8")) as {
        event?: Event;
        relayResults?: ProfileRelayResult[];
      };
      if (
        savedKind0?.event &&
        savedKind0.event.kind === 0 &&
        savedKind0.event.pubkey === pubkeyHex &&
        verifyEvent(savedKind0.event)
      ) {
        kind0Event = savedKind0.event;
        if (Array.isArray(savedKind0.relayResults)) {
          relayResults = savedKind0.relayResults;
        }
      }
    } catch {
      /* Missing or mismatched kind:0 will be signed on demand below. */
    }

    const instance = new ServerIdentity(
      dataDir,
      keyPath,
      secret,
      keySource,
      migratedFromLegacy,
      profile,
      kind0Event,
      relayResults,
      options,
    );
    if (!instance._kind0Event) {
      instance._kind0Event = instance.signKind0(instance._profile);
      await instance.persistKind0();
    }
    return instance;
  }

  setRelaysProvider(getRelays: () => string[]) {
    this.getRelays = getRelays;
  }

  get secretKey(): Uint8Array {
    return new Uint8Array(this.secret);
  }

  get pubkeyHex(): string {
    return this._pubkeyHex;
  }

  get npub(): string {
    return this._npub;
  }

  get keySource(): IdentityKeySource {
    return this._keySource;
  }

  get migratedFromLegacy(): boolean {
    return this._migratedFromLegacy;
  }

  get profile(): ServerProfile {
    return { ...this._profile };
  }

  get kind0Event(): Event | null {
    return this._kind0Event ? structuredClone(this._kind0Event) : null;
  }

  get relayResults(): ProfileRelayResult[] {
    return this._relayResults.map((r) => ({ ...r }));
  }

  /** Embedded `server` object placed inside signed `kind:30064` & `kind:30065` announcements. */
  announcementServerMeta(): AnnouncementServerMeta {
    return {
      name: this._profile.name,
      image: this._profile.image,
      description: this._profile.description,
      ...(this._profile.website ? { website: this._profile.website } : {}),
      ...(this._profile.region ? { region: this._profile.region } : {}),
    };
  }

  /** Public `serverProfile` block returned in `GET /catalog` and `GET /host-config.json`. */
  publicProfile(): PublicServerProfile {
    return {
      npub: this._npub,
      pubkeyHex: this._pubkeyHex,
      name: this._profile.name,
      description: this._profile.description,
      image: this._profile.image,
      website: this._profile.website ?? null,
      region: this._profile.region ?? null,
    };
  }

  /** Safe admin view — NEVER exposes `nsec` or raw secret key bytes. */
  adminView(): IdentityAdminView {
    const fipsNpub = this.getFipsNpub?.() ?? null;
    const fipsKeyMatch = fipsNpub ? fipsNpub === this._npub : true;
    return {
      npub: this._npub,
      pubkeyHex: this._pubkeyHex,
      keyPath: this.keyPath,
      keySource: this._keySource,
      migratedFromLegacy: this._migratedFromLegacy,
      profile: this.profile,
      kind0Event: this.kind0Event,
      relayResults: this.relayResults,
      fipsKeyMatch,
      fipsNpub,
    };
  }

  revealSecret(): { nsec: string; pubkeyHex: string; npub: string } {
    return {
      nsec: nsecEncode(this.secret),
      pubkeyHex: this._pubkeyHex,
      npub: this._npub,
    };
  }

  private signKind0(profile: ServerProfile): Event {
    const createdAt = Math.max(
      Math.floor(Date.now() / 1000),
      (this._kind0Event?.created_at ?? 0) + 1,
    );
    return finalizeEvent(
      {
        kind: 0,
        created_at: createdAt,
        tags: [],
        content: profileToKind0Content(profile),
      },
      this.secret,
    );
  }

  private async persistKind0(): Promise<void> {
    await writeAtomicFile(
      this.kind0Path,
      JSON.stringify(
        {
          event: this._kind0Event,
          relayResults: this._relayResults,
        },
        null,
        2,
      ) + "\n",
      0o644,
    );
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work);
    this.writes = next.catch(() => {});
    return next;
  }

  /** Sign and publish a fresh Nostr `kind:0` profile event to all configured relays. */
  async publishKind0(options: {
    relays?: string[];
    timeoutMs?: number;
  } = {}): Promise<{ event: Event; relayResults: ProfileRelayResult[] }> {
    return this.enqueue(async () => this.publishKind0Unlocked(options));
  }

  private async publishKind0Unlocked(options: {
    relays?: string[];
    timeoutMs?: number;
  } = {}): Promise<{ event: Event; relayResults: ProfileRelayResult[] }> {
    const event = this.signKind0(this._profile);
    this._kind0Event = event;
    const relays = [...new Set(options.relays ?? this.getRelays())];
    const timeoutMs = options.timeoutMs ?? 5_000;
    const results: ProfileRelayResult[] = await Promise.all(
      relays.map(async (relay) => {
        const publishedAt = new Date().toISOString();
        try {
          await this.publishRelay(relay, event, timeoutMs);
          return { relay, ok: true, publishedAt };
        } catch (error) {
          return {
            relay,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            publishedAt,
          };
        }
      }),
    );
    this._relayResults = results;
    await this.persistKind0();
    return { event: structuredClone(event), relayResults: results };
  }

  /** Update server profile metadata, persist `server-profile.json`, sign & publish `kind:0`, and notify peers. */
  async updateProfile(input: unknown): Promise<IdentityAdminView> {
    const nextProfile = normalizeServerProfileInput(input, this._profile);
    return this.enqueue(async () => {
      await writeAtomicFile(
        this.profilePath,
        JSON.stringify(nextProfile, null, 2) + "\n",
        0o644,
      );
      this._profile = nextProfile;
      await this.publishKind0Unlocked();
      await this.onProfileChange?.(this.profile);
      return this.adminView();
    });
  }

  /** Import a replacement secret key (64-hex or `nsec1...`), persist `0600`, and rotate live signers. */
  async importSecretKey(secretInput: string): Promise<IdentityAdminView> {
    if (this._keySource === "env") {
      throw new Error(
        "Server identity is pinned via ATLAS_SERVER_NSEC. Unset that environment variable to import a key from the Host Console.",
      );
    }
    const parsed = parseSecretKeyInput(secretInput);
    return this.enqueue(async () => {
      await writeAtomicFile(this.keyPath, `${toHex(parsed)}\n`, 0o600);
      this.secret = new Uint8Array(parsed);
      this._pubkeyHex = getPublicKey(this.secret);
      this._npub = npubEncode(this._pubkeyHex);
      this._keySource = "file";
      this._migratedFromLegacy = false;
      this._kind0Event = null;
      await this.publishKind0Unlocked();
      await this.onKeyChange?.(this.secretKey, this._pubkeyHex, this._npub);
      return this.adminView();
    });
  }

  /** Generate a brand-new server identity key, persist `0600`, rotate signers, and return `backupNsec` once. */
  async generateNewKey(): Promise<IdentityAdminView & { backupNsec: string }> {
    if (this._keySource === "env") {
      throw new Error(
        "Server identity is pinned via ATLAS_SERVER_NSEC. Unset that environment variable to generate a new key from the Host Console.",
      );
    }
    const generated = generateSecretKey();
    return this.enqueue(async () => {
      await writeAtomicFile(this.keyPath, `${toHex(generated)}\n`, 0o600);
      this.secret = new Uint8Array(generated);
      this._pubkeyHex = getPublicKey(this.secret);
      this._npub = npubEncode(this._pubkeyHex);
      this._keySource = "generated";
      this._migratedFromLegacy = false;
      this._kind0Event = null;
      await this.publishKind0Unlocked();
      await this.onKeyChange?.(this.secretKey, this._pubkeyHex, this._npub);
      return {
        ...this.adminView(),
        backupNsec: nsecEncode(this.secret),
      };
    });
  }

  async handle(
    request: Request,
    remoteAddress: string | undefined,
    access: AdminAccess,
  ): Promise<Response | undefined> {
    const pathname = new URL(request.url).pathname;
    if (
      pathname !== "/admin/identity" &&
      !pathname.startsWith("/admin/identity/")
    ) {
      return undefined;
    }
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

    if (pathname === "/admin/identity") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      return json(this.adminView());
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    if (!isSameOriginMutation(access, request) || !isJsonRequest(request)) {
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
      if (pathname === "/admin/identity/profile") {
        const updated = await this.updateProfile(body);
        return json(updated);
      }
      if (pathname === "/admin/identity/reveal") {
        if (body.confirm !== true) {
          return json(
            { error: "Explicit confirmation ({ confirm: true }) is required to reveal the server secret key." },
            400,
          );
        }
        return json(this.revealSecret());
      }
      if (pathname === "/admin/identity/import") {
        if (body.confirm !== true) {
          return json(
            { error: "Explicit confirmation ({ confirm: true }) is required to replace the server identity key." },
            400,
          );
        }
        if (typeof body.secretKey !== "string") {
          return json({ error: "secretKey is required" }, 400);
        }
        const updated = await this.importSecretKey(body.secretKey);
        return json(updated);
      }
      if (pathname === "/admin/identity/generate") {
        if (body.confirm !== true) {
          return json(
            { error: "Explicit confirmation ({ confirm: true }) is required to generate a new server identity key." },
            400,
          );
        }
        const generated = await this.generateNewKey();
        return json(generated, 201);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("ATLAS_SERVER_NSEC") ? 409 : 400;
      return json({ error: message }, status);
    }
  }

  async close(): Promise<void> {
    await this.writes;
  }
}
