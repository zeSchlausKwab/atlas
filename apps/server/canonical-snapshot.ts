/**
 * Server-side store, verification bridge, and HTTP routes for Monthly Canonical
 * PBF Snapshot Announcements (`kind:30066`).
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { Event } from "nostr-tools/pure";
import type { MapOffer } from "../../packages/format/src/catalog";
import type { Manifest } from "../../packages/format/src/index";
import {
  DEFAULT_CANONICAL_COMPILER_PIN,
  MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES,
  SNAPSHOT_ANNOUNCEMENT_VERSION,
  canonicalSnapshotDTag,
  normalizeSnapshotAnnouncement,
  signSnapshotAnnouncement,
  verifySnapshotAnnouncement,
  type CanonicalCompilerPin,
  type CanonicalOceanSource,
  type CanonicalPbfSource,
  type VerifiedSnapshotAnnouncement,
} from "../../packages/format/src/snapshot-announcement";
import {
  classifySourceCompatibility,
  type CanonicalCompatibilityReport,
} from "../../packages/provisioning/src/canonical-snapshot";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import type { ServerIdentity } from "./identity";
import { verifiedSources } from "./verified-sources";

export * from "../../packages/format/src/snapshot-announcement";
export * from "../../packages/provisioning/src/canonical-snapshot";

export const DEFAULT_CANONICAL_COLLECTION = "atlas-monthly" as const;
export const MAX_SNAPSHOT_ANNOUNCEMENT_BYTES =
  MAX_SNAPSHOT_ANNOUNCEMENT_EVENT_BYTES;

const HASH_RE = /^[a-f0-9]{64}$/;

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
        verified = verifySnapshotAnnouncement(input.event, {
          maxFutureSkewSeconds: 300,
        });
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
