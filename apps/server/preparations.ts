import {
  worldOverviewSelection,
  WORLD_WORKSPACE_ALLOWANCE,
} from "../../packages/provisioning/src/world-overview";
import { isWorldSelection } from "../../packages/provisioning/src/world-selection";
import { hasPrebuiltBinariesSync } from "../../packages/provisioning/src/native-binary";

function hasPbfCompilerTools(): boolean {
  return (
    Boolean(Bun.which("osmium")) &&
    (Boolean(Bun.which("cargo")) || hasPrebuiltBinariesSync())
  );
}
import {
  WorkStorage,
  removeWorkspace,
  type BuildWorkspace,
} from "../../packages/provisioning/src/work-storage";
import {
  assertCheckpointsLocal,
  readParking,
  type ParkingState,
} from "../../packages/provisioning/src/checkpoint-parking";
import { OSM_ROUTING_CONTRACT } from "../../packages/format/src/routing-contract";
import { recoverBuild, type BuildRecovery } from "./preparation-recovery";
import type { ArchiveImport } from "./archive-import";
import {
  planRasterAmendment,
  type RasterAmendment,
} from "../../packages/provisioning/src/raster-amend";
import { limitedBody } from "./request-body";
import {
  IMAGE_MAX_BYTES,
  planImage,
  type ImageImport,
} from "../../packages/raster/src/image-plan";
import {
  capabilityChoices,
  installedCapabilities,
  familySelection,
  pinnedPbfMatches,
  coversCapabilities,
} from "../../packages/provisioning/src/families";
import type { CapabilityChange } from "../../packages/provisioning/src/compose-capabilities";
import {
  validBudget,
  NO_SIZE_LIMIT,
  hostPreparationSpace,
  checkStorageEstimate,
  StorageWarning,
  DISK_RESERVE,
  BUILD_DISK_FLOOR,
  batchPreparationSpace,
  estimateShardAllowance,
  type StorageWarningBreakdown,
} from "../../packages/provisioning/src/capacity";
import {
  sourceBoundsForKind,
  sourceCoversContinent,
} from "../../packages/provisioning/src/source-cache";
import { AtlasReader } from "../../packages/format/src/reader";
import { PackageSource } from "./package-source";
import {
  planRoutingAmendment,
  routingAmendmentSelection,
  type RoutingAmendment,
} from "../../packages/provisioning/src/amend";
import { configuredOcean } from "../../packages/provisioning/src/ocean-source";
import { verifiedSource, verifiedSources } from "./verified-sources";
import {
  planCachedBuild,
  type VerifiedBuildSource,
} from "../../packages/provisioning/src/cached-build";
import {
  adminAccess,
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import type { AdminEventBus } from "./admin-events";
import { readStorage } from "./storage";
import { mkdir, open, readdir, rename, rm, link, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  FORMAT_VERSION,
  HEADER_FLAG_ZSTD_INDEX,
  HEADER_SIZE,
  TRANSPORT_MODES,
  decodeIndex,
  parseHeader,
  type DataFamilyV4,
  type Manifest,
  type TilePackDescriptor,
  type TransportMode,
} from "../../packages/format/src/index";
import { FEATURE_KINDS } from "../../packages/features/src/index";
import { compareUtf8 } from "../../packages/format/src/merkle";
import {
  CANONICAL_ROUTING_PADDING_CELLS,
  isCanonicalZ5ShardId,
  parseZ5ShardId,
  shardBounds,
} from "../../packages/provisioning/src/shards";
import {
  CONTINENTS,
  getZ5LandCell,
  isValidContinentId,
  type ContinentId,
} from "../../packages/provisioning/src/z5-land-mask";
import {
  availability,
  validateSelection,
  validateSelectionScope,
  type PackageSelection,
  type PreparationProgress,
} from "../../packages/provisioning/src/selection";
import {
  WORLD_SOURCE,
  planMatches,
  type PbfPlan,
} from "../../packages/provisioning/src/global-source";
import { validateImportSize } from "../../packages/provisioning/src/import-pbf";
import {
  PreparationStore,
  directorySizeBytes,
} from "../../packages/provisioning/src/preparation-store";
import {
  buildBatchPlan,
  type BatchOverrides,
  type BatchTemplateId,
  type OceanBasemapPlan,
} from "../../packages/provisioning/src/batch-shards";
import { PbfSources } from "./pbf-sources";
import {
  classifySourceCompatibility,
  type CanonicalCompatibilityTier,
  type VerifiedSnapshotAnnouncement,
} from "./canonical-snapshot";

export {
  buildOceanBasemap,
  type OceanBasemapOptions,
  type OceanBasemapResult,
} from "../../packages/cli/src/ocean-basemap";

function oceanBasemapWorkspaceAllowance(spec: OceanBasemapPlan): number {
  const lonSpan = Math.max(0.01, spec.bounds[2] - spec.bounds[0]);
  const latSpan = Math.max(0.01, spec.bounds[3] - spec.bounds[1]);
  const areaFraction = (lonSpan * latSpan) / (360 * 170);
  const estimatedOutput = Math.max(
    64 * 1024 ** 2,
    Math.min(1.5 * 1024 ** 3, 1.2 * 1024 ** 3 * Math.pow(areaFraction, 0.6)),
  );
  return DISK_RESERVE + Math.round(estimatedOutput * 2 + 1024 ** 3);
}

type CachedSourceSummary = Awaited<ReturnType<typeof verifiedSources>>[number];

function continentLabelFor(continent: ContinentId): string {
  return CONTINENTS.find((c) => c.id === continent)?.label ?? continent;
}

function boundsContains(
  outer: [number, number, number, number],
  inner: [number, number, number, number],
): boolean {
  return (
    outer[0] <= inner[0] &&
    outer[2] >= inner[2] &&
    outer[1] <= inner[1] &&
    outer[3] >= inner[3]
  );
}

function selectCachedSourceForContinent(
  continent: ContinentId,
  cachedList: readonly CachedSourceSummary[],
  canonicalSha256?: string,
): CachedSourceSummary | undefined {
  const covering = cachedList.filter((s) =>
    sourceCoversContinent(s.kind, continent),
  );
  if (covering.length === 0) return undefined;
  const exactKind = continent === "oceania" ? "australia-oceania" : continent;
  return (
    (canonicalSha256
      ? covering.find((s) => s.sha256 === canonicalSha256)
      : undefined) ??
    covering.find((s) => s.kind === exactKind) ??
    covering.find((s) => s.kind === "planet") ??
    covering[0]
  );
}

function selectCachedSourceForShard(
  shard: string,
  cachedList: readonly CachedSourceSummary[],
  canonicalSha256?: string,
): { source?: CachedSourceSummary; missingContinent?: ContinentId } {
  const cell = getZ5LandCell(shard);
  if (cell) {
    const source = selectCachedSourceForContinent(
      cell.continent,
      cachedList,
      canonicalSha256,
    );
    return source ? { source } : { missingContinent: cell.continent };
  }
  const { z, x, y } = parseZ5ShardId(shard);
  const bbox = shardBounds(z, x, y);
  const covering = cachedList.filter((s) => {
    if (s.kind === "planet") return true;
    const sb = sourceBoundsForKind(s.kind);
    return sb ? boundsContains(sb, bbox) : false;
  });
  if (covering.length === 0) return {};
  const source =
    (canonicalSha256
      ? covering.find((s) => s.sha256 === canonicalSha256)
      : undefined) ??
    covering.find((s) => s.kind === "planet") ??
    covering[0];
  return { source };
}

function requiredCapabilitiesForTemplate(
  template: BatchTemplateId,
  overrides?: BatchOverrides,
): {
  needsGeometry: boolean;
  profiles: readonly TransportMode[];
  search: boolean;
  reverse: boolean;
  aiScene: boolean;
  featureKinds: readonly string[];
} {
  const needsGeometry = (overrides?.layers?.length ?? 1) > 0;
  switch (template) {
    case "world-geometry":
      return {
        needsGeometry,
        profiles: overrides?.profiles ?? [],
        search: overrides?.search ?? false,
        reverse: overrides?.reverse ?? false,
        aiScene: overrides?.aiScene ?? false,
        featureKinds: overrides?.featureKinds ?? [],
      };
    case "world-geometry-driving":
      return {
        needsGeometry,
        profiles: overrides?.profiles ?? ["driving"],
        search: overrides?.search ?? false,
        reverse: overrides?.reverse ?? false,
        aiScene: overrides?.aiScene ?? false,
        featureKinds: overrides?.featureKinds ?? [],
      };
    case "world-nav-driving":
      return {
        needsGeometry,
        profiles: overrides?.profiles ?? ["driving"],
        search: overrides?.search ?? true,
        reverse: overrides?.reverse ?? true,
        aiScene: overrides?.aiScene ?? false,
        featureKinds: overrides?.featureKinds ?? [],
      };
    case "regional-nav":
      return {
        needsGeometry,
        profiles: overrides?.profiles ?? TRANSPORT_MODES,
        search: overrides?.search ?? true,
        reverse: overrides?.reverse ?? true,
        aiScene: overrides?.aiScene ?? false,
        featureKinds: overrides?.featureKinds ?? [],
      };
    case "regional-full":
      return {
        needsGeometry,
        profiles: overrides?.profiles ?? TRANSPORT_MODES,
        search: overrides?.search ?? true,
        reverse: overrides?.reverse ?? true,
        aiScene: overrides?.aiScene ?? true,
        featureKinds: overrides?.featureKinds ?? FEATURE_KINDS,
      };
    default:
      return {
        needsGeometry: false,
        profiles: [],
        search: false,
        reverse: false,
        aiScene: false,
        featureKinds: [],
      };
  }
}

/** Return true iff an existing hosted/queued shard already includes every capability required by `template` (and optional `overrides`). */
export function jobSatisfiesBatchTemplate(
  job: Pick<PreparationJob, "selection" | "manifest">,
  template: BatchTemplateId,
  overrides?: BatchOverrides,
): boolean {
  const req = requiredCapabilitiesForTemplate(template, overrides);
  const sel = job.selection;
  const m = job.manifest;
  const famIds = new Set((m?.families ?? []).map((f) => f.id));
  const caps = new Set(m?.capabilities ?? []);

  const hasGeometry =
    (sel?.layers?.length ?? 0) > 0 ||
    Boolean(m?.tileLayers?.length) ||
    caps.has("vector-rendering") ||
    [...famIds].some((id) => id.startsWith("tile:"));
  if (req.needsGeometry && !hasGeometry) return false;

  const existingProfiles = new Set<string>(sel?.profiles ?? []);
  if (m?.transport?.profiles) {
    for (const [mode, prof] of Object.entries(m.transport.profiles)) {
      if (prof) existingProfiles.add(mode);
    }
  }
  for (const cap of caps) {
    if (cap.startsWith("routing:")) {
      existingProfiles.add(cap.slice("routing:".length));
    } else if (cap.startsWith("routing-")) {
      existingProfiles.add(cap.slice("routing-".length));
    }
  }
  for (const id of famIds) {
    if (id.startsWith("routing:")) {
      existingProfiles.add(id.slice("routing:".length));
    }
  }
  for (const mode of req.profiles) {
    if (!existingProfiles.has(mode)) return false;
  }

  const hasSearch =
    Boolean(sel?.search) ||
    caps.has("location-search") ||
    caps.has("search") ||
    caps.has("address-search") ||
    [...famIds].some((id) => id.startsWith("search"));
  if (req.search && !hasSearch) return false;

  const hasReverse =
    Boolean(sel?.reverse) ||
    caps.has("reverse-street") ||
    famIds.has("reverse") ||
    [...famIds].some((id) => id.startsWith("search:street"));
  if (req.reverse && !hasReverse) return false;

  const hasAiScene =
    Boolean(sel?.aiScene) ||
    caps.has("ai-scene") ||
    famIds.has("ai-scene") ||
    [...famIds].some((id) => id.startsWith("ai:"));
  if (req.aiScene && !hasAiScene) return false;

  const existingFeatureKinds = new Set<string>([
    ...(sel?.featureKinds ?? []),
    ...(m?.featureKinds ?? []),
  ]);
  if (
    famIds.has("objects") ||
    famIds.has("source-objects") ||
    famIds.has("features:objects")
  ) {
    existingFeatureKinds.add("objects");
  }
  if (famIds.has("boundaries") || famIds.has("features:boundaries")) {
    existingFeatureKinds.add("boundaries");
  }
  for (const id of famIds) {
    if (id.startsWith("features:")) {
      existingFeatureKinds.add(id.slice("features:".length));
    }
  }
  for (const kind of req.featureKinds) {
    if (!existingFeatureKinds.has(kind)) return false;
  }
  return true;
}

export interface BatchJobMetadata {
  batchId: string;
  template: BatchTemplateId;
  autoPruneScratch: boolean;
  autoUpdateManifest: boolean;
  manifestCollection: string;
  manifestRevision: string;
  canonicalRevision?: string;
  compatibilityTier?: CanonicalCompatibilityTier;
}

export interface StorageScratchDirectoryInfo {
  path: string;
  kind: "osm-preparation" | "work";
  bytes: number;
  entries: number;
  prunable: boolean;
  protected: boolean;
  jobId?: string;
}

export interface StorageScratchView {
  autoPruneScratch: boolean;
  disk: {
    availableBytes: number;
    totalBytes: number;
    usedBytes: number;
    checkedAt: string;
  };
  mapsBytes: number;
  mapsCount: number;
  scratchBytes: number;
  prunableBytes: number;
  activeProtectedBytes: number;
  activeJobCount: number;
  queuedJobCount: number;
  directories: StorageScratchDirectoryInfo[];
}

export interface StoragePruneResponse {
  ok: true;
  prunedBytes: number;
  prunedEntries: number;
  skippedProtected: number;
  autoPruneScratch: boolean;
  storage: StorageScratchView;
}

export interface ArchiveV4FamilySummary {
  id: string;
  merkleRoot: string;
  directoryRootHash: string;
  directoryRootLength: number;
  directoryRootCodec: "zstd" | "gzip";
  bytes: number;
  blockCount: number;
  encoding: string;
  tilePack?: TilePackDescriptor;
  validFrom?: string;
  validUntil?: string;
}

export interface ArchiveV4Metadata {
  formatVersion: 3 | 4;
  indexCodec: "zstd" | "gzip";
  tileCodec?: "til3" | "til2";
  hasTilePack: boolean;
  tilePack?: TilePackDescriptor;
  shard?: string;
  directNativeFips: boolean;
  families: ArchiveV4FamilySummary[];
}

function extractFamilyValidity(
  family: DataFamilyV4,
  manifest?: Manifest,
): { validFrom?: string; validUntil?: string } {
  const prov = family.provenance as
    | { validFrom?: unknown; validUntil?: unknown }
    | undefined;
  let validFrom =
    typeof prov?.validFrom === "string" && prov.validFrom
      ? prov.validFrom
      : undefined;
  let validUntil =
    typeof prov?.validUntil === "string" && prov.validUntil
      ? prov.validUntil
      : undefined;
  if ((!validFrom || !validUntil) && family.id.startsWith("transit:")) {
    const transit = manifest?.transit as
      | { feeds?: Array<{ validFrom?: unknown; validUntil?: unknown }> }
      | undefined;
    const feeds = Array.isArray(transit?.feeds) ? transit.feeds : [];
    for (const feed of feeds) {
      if (typeof feed?.validFrom === "string" && feed.validFrom) {
        if (!validFrom || feed.validFrom < validFrom) validFrom = feed.validFrom;
      }
      if (typeof feed?.validUntil === "string" && feed.validUntil) {
        if (!validUntil || feed.validUntil < validUntil) {
          validUntil = feed.validUntil;
        }
      }
    }
  }
  return {
    ...(validFrom ? { validFrom } : {}),
    ...(validUntil ? { validUntil } : {}),
  };
}

/** Inspect an `.atlas` file header & root index footer for v4 metadata (format version, zstd, TPK1, family Merkle roots). */
export async function inspectArchiveMeta(
  filePath: string,
  fallbackManifest?: Manifest,
  fallbackShard?: string,
): Promise<ArchiveV4Metadata | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size < HEADER_SIZE) return undefined;
    const headerBuf = new Uint8Array(HEADER_SIZE);
    let read = 0;
    while (read < HEADER_SIZE) {
      const { bytesRead } = await handle.read(
        headerBuf,
        read,
        HEADER_SIZE - read,
        read,
      );
      if (!bytesRead) return undefined;
      read += bytesRead;
    }
    const header = parseHeader(headerBuf);
    if (header.fileLength !== st.size) return undefined;
    const footerLen = header.fileLength - header.indexOffset;
    const footerBuf = new Uint8Array(footerLen);
    let at = 0;
    while (at < footerLen) {
      const { bytesRead } = await handle.read(
        footerBuf,
        at,
        footerLen - at,
        header.indexOffset + at,
      );
      if (!bytesRead) return undefined;
      at += bytesRead;
    }
    const index = await decodeIndex(header, footerBuf);
    const indexCodec: "zstd" | "gzip" =
      (header.flags & HEADER_FLAG_ZSTD_INDEX) !== 0 ? "zstd" : "gzip";
    const isV4 = header.version === FORMAT_VERSION;
    const families: ArchiveV4FamilySummary[] = isV4
      ? [...index.families]
          .sort((a, b) => compareUtf8(a.id, b.id))
          .map((f) => ({
            id: f.id,
            merkleRoot: f.merkleRoot,
            directoryRootHash: f.directoryRootHash,
            directoryRootLength: f.directoryRootLength,
            directoryRootCodec: f.directoryRootCodec,
            bytes: f.bytes,
            blockCount: f.blockCount,
            encoding: f.encoding,
            ...(f.tilePack ? { tilePack: { ...f.tilePack } } : {}),
            ...extractFamilyValidity(f, index.manifest),
          }))
      : [];
    const tilePack =
      index.manifest.tilePack ?? families.find((f) => f.tilePack)?.tilePack;
    const hasTiles = Boolean(
      index.manifest.tileLayers?.length ||
        families.some((f) => f.id.startsWith("tile:")),
    );
    const shard =
      index.manifest.shard ?? fallbackManifest?.shard ?? fallbackShard;
    return {
      formatVersion: isV4 ? 4 : 3,
      indexCodec,
      ...(hasTiles ? { tileCodec: isV4 ? "til3" : "til2" } : {}),
      hasTilePack: Boolean(tilePack),
      ...(tilePack ? { tilePack: { ...tilePack } } : {}),
      ...(shard ? { shard } : {}),
      directNativeFips: isV4 && families.length > 0,
      families,
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface HostedAmendment extends RoutingAmendment {
  targetId: string;
  sourceId: string;
}
export interface PreparationJob {
  id: string;
  name: string;
  createdAt: string;
  state:
    | "queued"
    | "running"
    | "cancelling"
    | "cancelled"
    | "failed"
    | "ready"
    | "deleting";
  lane?: PreparationLane;
  /** Optional canonical z5 grid shard ID (e.g. `"z5/17/11"`). */
  shard?: string;
  /** Optional batch shard metadata (auto-prune scratch & auto-update kind:30065 manifest). */
  batchMeta?: BatchJobMetadata;
  /** Explicit per-job scratch auto-prune flag (defaults to true). */
  autoPruneScratch?: boolean;
  selection: PackageSelection;
  resumeCheckpoint?: boolean;
  checkpointParking?: ParkingState;
  workspace?: BuildWorkspace;
  recovery?: BuildRecovery;
  allowStorageRisk?: boolean;
  sourcePlan?: PbfPlan;
  cachedSource?: VerifiedBuildSource;
  imageImport?: ImageImport;
  archiveImport?: ArchiveImport;
  compositionExport?: CompositionExport;
  naturalEarth?: boolean;
  oceanBasemap?: OceanBasemapPlan;
  rasterAmendment?: RasterAmendment;
  sourceAtlasId?: string;
  amendment?: HostedAmendment;
  capabilityChange?: CapabilityChange;
  served?: boolean;
  supersededBy?: string;
  progress: PreparationProgress;
  error?: string;
  size?: number;
  manifest?: Manifest;
  /** Enriched at read time for ready archives (v4 format/codec/family Merkle metadata). */
  archiveMeta?: ArchiveV4Metadata;
}
export interface CompositionExport {
  name: string;
  inputs: Array<{ id: string; snapshot: string }>;
  maxBytes?: number;
}

export type PreparationLane = "fast" | "heavy";

export interface PreparationsOptions {
  /** Debounce interval for coalescing frequent progress persistence ticks (ms). Defaults to 1000. */
  persistDebounceMs?: number;
  /** Concurrency limit for fast jobs (image/archive imports, excerpts, amendments). Defaults to 2. */
  fastConcurrency?: number;
  /** Concurrency limit for heavy jobs (cached PBF / Geofabrik builds). Defaults to 1. */
  heavyConcurrency?: number;
  /** Grace period after IPC cancel before sending SIGTERM (ms). Defaults to 2000. */
  cancelGraceMs?: number;
  /** Fallback timeout after SIGTERM before sending SIGKILL (ms). Defaults to 5000. */
  cancelKillTimeoutMs?: number;
  /** Max stderr bytes retained per worker in the bounded ring buffer. Defaults to 64 KiB. */
  stderrRingBytes?: number;
  /** Optional custom worker script path (primarily for unit tests). */
  workerPath?: string;
  /** Optional SSE event bus notified on job state and progress transitions. */
  events?: AdminEventBus;
  /** Optional provider returning the active pinned monthly canonical PBF snapshot announcement. */
  getActiveCanonicalPin?: () => VerifiedSnapshotAnnouncement | null;
  /** Optional filesystem storage reader override (primarily for deterministic unit tests). */
  readStorage?: typeof readStorage;
}

/** Fixed-capacity ring buffer capturing the trailing bytes of child stderr without unbounded RAM growth. */
export class BoundedRingBuffer {
  private buf: Uint8Array;
  private writePos = 0;
  private filled = 0;
  private totalWritten = 0;
  constructor(readonly capacity: number = 64 * 1024) {
    this.buf = new Uint8Array(Math.max(256, capacity));
  }
  push(chunk: Uint8Array) {
    if (!chunk.length) return;
    this.totalWritten += chunk.length;
    if (chunk.length >= this.buf.length) {
      this.buf.set(chunk.subarray(chunk.length - this.buf.length), 0);
      this.writePos = 0;
      this.filled = this.buf.length;
      return;
    }
    const first = Math.min(chunk.length, this.buf.length - this.writePos);
    this.buf.set(chunk.subarray(0, first), this.writePos);
    const rest = chunk.length - first;
    if (rest > 0) this.buf.set(chunk.subarray(first), 0);
    this.writePos = (this.writePos + chunk.length) % this.buf.length;
    this.filled = Math.min(this.buf.length, this.filled + chunk.length);
  }
  bytes(): Uint8Array {
    if (this.filled < this.buf.length) {
      return this.buf.slice(0, this.filled);
    }
    const out = new Uint8Array(this.buf.length);
    const tailLen = this.buf.length - this.writePos;
    out.set(this.buf.subarray(this.writePos), 0);
    out.set(this.buf.subarray(0, this.writePos), tailLen);
    return out;
  }
  text(maxChars = 2000): string {
    const decoded = new TextDecoder().decode(this.bytes());
    return decoded.length > maxChars ? decoded.slice(-maxChars) : decoded;
  }
  get size(): number {
    return this.filled;
  }
  get totalBytes(): number {
    return this.totalWritten;
  }
}

async function drainToRing(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  ring: BoundedRingBuffer,
): Promise<void> {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) ring.push(value);
    }
  } catch {
    // Ignore pipe closure errors on SIGTERM/SIGKILL.
  } finally {
    reader.releaseLock();
  }
}

export function laneForJob(
  job: Pick<
    PreparationJob,
    "cachedSource" | "sourcePlan" | "capabilityChange" | "oceanBasemap"
  >,
): PreparationLane {
  if (
    job.cachedSource ||
    job.sourcePlan ||
    job.oceanBasemap ||
    (job.capabilityChange && job.capabilityChange.sourceKind !== "atlas")
  )
    return "heavy";
  return "fast";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

interface ActiveWorker {
  id: string;
  lane: PreparationLane;
  worker: Bun.Subprocess<"ignore", "ignore", "pipe">;
  sourceAtlasId?: string;
  targetId?: string;
  termTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
  settling?: Promise<void>;
}

export class Preparations {
  readonly workStorage: WorkStorage;
  readonly sources = new PbfSources();
  readonly jobs = new Map<string, PreparationJob>();
  beforeDelete?: (id: string) => Promise<void>;
  onChange?: (reason: string, immediate?: boolean, jobId?: string) => void;
  /** Hook invoked after a shard job transitions to `"ready"` with `autoUpdateManifest === true`. */
  onShardReady?: (job: PreparationJob) => void | Promise<void>;
  /** Provider returning the active pinned monthly canonical PBF snapshot announcement. */
  getActiveCanonicalPin?: () => VerifiedSnapshotAnnouncement | null;
  private autoPruneScratch = true;
  private activeWorkers = new Map<string, ActiveWorker>();
  private settlingPromises = new Set<Promise<void>>();
  private writes = Promise.resolve();
  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastPersistedMeta = new Map<
    string,
    { state: string; phase: string; stage?: string }
  >();
  private archiveMetaCache = new Map<
    string,
    { key: string; meta: ArchiveV4Metadata | undefined }
  >();
  private dispatching?: Promise<void>;
  private closing = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private readonly persistDebounceMs: number;
  private readonly fastConcurrency: number;
  private readonly heavyConcurrency: number;
  private readonly cancelGraceMs: number;
  private readonly cancelKillTimeoutMs: number;
  private readonly stderrRingBytes: number;
  private readonly workerPath: string;
  private readonly readDisk: typeof readStorage;
  private constructor(
    readonly directory: string,
    readonly sourcePath: string | undefined,
    readonly source: Manifest | undefined,
    private readonly access: AdminAccess,
    options: PreparationsOptions = {},
  ) {
    this.workStorage = new WorkStorage(directory);
    this.persistDebounceMs = options.persistDebounceMs ?? 1000;
    this.fastConcurrency =
      options.fastConcurrency ??
      parsePositiveInt(process.env.ATLAS_PREP_FAST_CONCURRENCY, 2);
    this.heavyConcurrency =
      options.heavyConcurrency ??
      parsePositiveInt(process.env.ATLAS_PREP_HEAVY_CONCURRENCY, 1);
    this.cancelGraceMs = options.cancelGraceMs ?? 2000;
    this.cancelKillTimeoutMs = options.cancelKillTimeoutMs ?? 5000;
    this.stderrRingBytes = options.stderrRingBytes ?? 64 * 1024;
    this.workerPath =
      options.workerPath ??
      new URL("./preparation-worker.ts", import.meta.url).pathname;
    this.readDisk = options.readStorage ?? readStorage;
    if (options.events) {
      const bus = options.events;
      this.onChange = (reason, immediate, id) =>
        bus.emit("preparations", { reason, immediate, id });
    }
    this.getActiveCanonicalPin = options.getActiveCanonicalPin;
  }
  static async open(
    directory: string,
    sourcePath?: string,
    source?: Manifest,
    access: AdminAccess = adminAccess(),
    options: PreparationsOptions = {},
  ) {
    const manager = new Preparations(
      directory,
      sourcePath,
      source,
      access,
      options,
    );
    await mkdir(directory, { recursive: true });
    try {
      const policy = (await Bun.file(
        resolve(directory, "scratch-policy.json"),
      ).json()) as { autoPruneScratch?: unknown };
      if (typeof policy?.autoPruneScratch === "boolean") {
        manager.autoPruneScratch = policy.autoPruneScratch;
      }
    } catch {
      /* Default autoPruneScratch=true when file does not exist. */
    }
    for (const name of await readdir(directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const job = (await Bun.file(
        resolve(directory, name),
      ).json()) as PreparationJob;
      if (name !== `${job.id}.json`)
        throw new Error("Invalid preparation record");
      manager.jobs.set(job.id, job);
      if (job.state === "deleting") {
        await manager.delete(job.id);
        continue;
      }
      if (job.state === "running" || job.state === "cancelling") {
        const wasStopping = job.state === "cancelling";
        job.state = wasStopping ? "cancelled" : "failed";
        job.error = job.rasterAmendment
          ? "Server stopped. Requeue to copy the imagery revision again; original files are retained."
          : job.archiveImport
            ? "Server stopped. Resume to verify or import the saved upload again."
            : job.oceanBasemap
              ? "Server stopped during ocean basemap preparation. Resume or queue again."
              : job.cachedSource || job.imageImport
                ? "Server stopped. Resume to reuse completed compiler stages."
                : "Server stopped during preparation. Create the excerpt again.";
        await manager.cleanup(
          job.id,
          !!job.cachedSource ||
            !!job.capabilityChange ||
            !!job.imageImport ||
            !!job.archiveImport,
        );
        if (!wasStopping)
          recoverBuild(
            job,
            "Server interrupted an active preparation. " + job.error,
          );
        await manager.persist(job);
      }
      if (
        job.state === "ready" &&
        !(await Bun.file(manager.path(job.id)).exists())
      ) {
        job.state = "failed";
        job.error = "Prepared file is missing from disk.";
        await manager.persist(job);
      }
    }
    // Dispatch after recovery and loading all persisted dependencies.
    setTimeout(() => void manager.startQueue(), 0);
    return manager;
  }
  get activeJobIds(): string[] {
    return [...this.activeWorkers.keys()];
  }
  path(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid map ID");
    return resolve(this.directory, `${id}.atlas`);
  }
  private clearPersistTimer(id: string) {
    const timer = this.persistTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(id);
    }
  }
  /** Immediate durable write; cancels any pending debounced progress flush for this job. */
  private persist(job: PreparationJob) {
    this.clearPersistTimer(job.id);
    this.lastPersistedMeta.set(job.id, {
      state: job.state,
      phase: job.progress.phase,
      stage: job.progress.stage,
    });
    const body = JSON.stringify(job),
      path = resolve(this.directory, `${job.id}.json`);
    const work = this.writes.then(async () => {
      await Bun.write(path + ".tmp", body);
      await rename(path + ".tmp", path);
    });
    this.writes = work.catch(console.error);
    return work;
  }
  /** Coalesce high-frequency progress ticks; flush immediately on state/phase/stage changes. */
  private persistProgress(job: PreparationJob) {
    const prev = this.lastPersistedMeta.get(job.id);
    const transition =
      !prev ||
      prev.state !== job.state ||
      prev.phase !== job.progress.phase ||
      prev.stage !== job.progress.stage;
    if (transition || this.persistDebounceMs <= 0) {
      this.onChange?.("progress-stage", true, job.id);
      void this.persist(job);
      return;
    }
    this.onChange?.("progress", false, job.id);
    if (this.persistTimers.has(job.id)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(job.id);
      const current = this.jobs.get(job.id);
      if (current && current.state !== "deleting") void this.persist(current);
    }, this.persistDebounceMs);
    timer.unref?.();
    this.persistTimers.set(job.id, timer);
  }
  private laneCount(lane: PreparationLane): number {
    let count = 0;
    for (const active of this.activeWorkers.values()) {
      if (active.lane === lane) count++;
    }
    return count;
  }
  private laneCapacity(lane: PreparationLane): number {
    return lane === "heavy" ? this.heavyConcurrency : this.fastConcurrency;
  }
  private canStartInLane(job: PreparationJob): boolean {
    const lane = laneForJob(job);
    if (this.laneCount(lane) >= this.laneCapacity(lane)) return false;
    const targetId =
      job.rasterAmendment?.targetId ??
      job.capabilityChange?.targetId ??
      job.amendment?.targetId;
    if (targetId) {
      for (const active of this.activeWorkers.values()) {
        if (active.targetId === targetId) return false;
      }
    }
    return true;
  }
  private async cleanup(id: string, keepWork = false) {
    const workspace = this.jobs.get(id)?.workspace;
    if (!keepWork && workspace)
      await removeWorkspace(
        workspace,
        this.workStorage.maps,
        this.workStorage.allowedRoots,
      );
    if (!keepWork)
      await rm(resolve(this.directory, `${id}.work`), {
        recursive: true,
        force: true,
      });
    for (const suffix of [
      "",
      ".composition",
      ".composition.part",
      ".composition.payload.part",
      ".composition.directory.part",
      ".part",
      ".payload.part",
      ".directory.part",
      ".amend.lock",
      ".amend.part",
      ".amend.part.payload.part",
      ".amend.part.directory.part",
      ".lock",
      ".raster.part",
      ".raster.part.payload.part",
      ".raster.part.directory.part",
      ".addition.atlas",
      ".addition.atlas.payload.part",
      ".addition.atlas.directory.part",
    ])
      await rm(this.path(id) + suffix, { force: true });
  }
  get sourceDirectory() {
    return resolve(this.directory, "../sources");
  }
  private wakeRetries() {
    clearTimeout(this.retryTimer);
    if (this.closing) return;
    const times = [...this.jobs.values()]
      .filter((j) => j.state === "queued" && j.recovery?.nextAttemptAt)
      .map((j) => Date.parse(j.recovery!.nextAttemptAt!))
      .filter((t) => Number.isFinite(t) && t > Date.now());
    if (times.length) {
      this.retryTimer = setTimeout(
        () => void this.startQueue().catch(console.error),
        Math.max(1, Math.min(...times) - Date.now()),
      );
      this.retryTimer.unref();
    }
  }
  async startQueue() {
    if (this.closing) return;
    if (this.dispatching) return this.dispatching;
    this.dispatching = (async () => {
      for (const job of [...this.jobs.values()].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      )) {
        if (this.closing) break;
        if (job.state !== "queued") continue;
        if (!this.canStartInLane(job)) continue;
        if (
          job.recovery?.nextAttemptAt &&
          Date.parse(job.recovery.nextAttemptAt) > Date.now()
        )
          continue;
        if (
          job.sourceAtlasId &&
          this.jobs.get(job.sourceAtlasId)?.state !== "ready"
        )
          continue;
        try {
          await this.create(job.selection, job, true);
        } catch (error) {
          job.state = "failed";
          job.error = String(error);
          await this.persist(job);
          this.onChange?.("failed", true, job.id);
        }
      }
    })().finally(() => {
      this.dispatching = undefined;
      this.wakeRetries();
    });
    return this.dispatching;
  }
  async resume(id: string, allowStorageRisk = false) {
    const job = this.jobs.get(id);
    if (!job || !["failed", "cancelled"].includes(job.state))
      throw new Error("Only stopped preparations can be queued again.");
    await assertCheckpointsLocal(resolve(this.directory, `${id}.work`));
    if (job.recovery) {
      job.recovery.retries = 0;
      delete job.recovery.nextAttemptAt;
    }
    // Storage consent is execution policy, not part of the checkpoint recipe.
    return this.create(job.selection, { ...job, allowStorageRisk });
  }
  private sourcePlanForMap(id: string): PbfPlan | undefined {
    const seen = new Set<string>();
    while (!seen.has(id)) {
      seen.add(id);
      const j = this.jobs.get(id);
      if (!j) return;
      if (j.sourcePlan) return j.sourcePlan;
      id =
        j.rasterAmendment?.targetId ??
        j.capabilityChange?.targetId ??
        j.amendment?.targetId ??
        j.sourceAtlasId ??
        "";
    }
  }
  async assertSourceUnused(id: string) {
    const source = await verifiedSource(this.sourceDirectory, id).catch(
      () => undefined,
    );
    if (
      [...this.jobs.values()].some(
        (j) =>
          ["queued", "running", "cancelling"].includes(j.state) &&
          (j.cachedSource?.id === id ||
            (j.capabilityChange?.sourceKind === "pbf" &&
              j.capabilityChange.sourceId === id) ||
            (!!source && j.sourcePlan?.region.url === source.url)),
      )
    )
      throw new Error(
        "Source is used by an active or queued build. Stop or remove those builds first.",
      );
  }
  async planCapabilities(value: CapabilityChange) {
    const target = this.amendmentInput(value?.targetId),
      m = target.manifest;
    if (value.targetSnapshot !== m.snapshot)
      throw new Error("Map revision changed. Reload the library.");
    if (
      typeof value.name !== "string" ||
      !value.name.trim() ||
      value.name.length > 80 ||
      !validBudget(value.maxBytes)
    )
      throw new Error("Choose a revision name and valid output budget.");
    if (
      !Number.isInteger(value.paddingCells) ||
      value.paddingCells < 0 ||
      value.paddingCells > 4
    )
      throw new Error("Routing padding must be 0–4 cells");
    if (
      !Array.isArray(value.capabilities) ||
      !value.capabilities.length ||
      new Set(value.capabilities).size !== value.capabilities.length ||
      value.capabilities.some(
        (c) => !capabilityChoices(m).some((v) => v.id === c),
      )
    )
      throw new Error("Choose supported, distinct capabilities");
    if (m.capabilities.includes("vector-rendering") && !m.tileLayers)
      throw new Error("Migrate this legacy map before composing capabilities");
    const installed = installedCapabilities(m),
      additions = value.capabilities.filter((c) => !installed.includes(c)),
      removals = installed.filter((c) => !value.capabilities.includes(c));
    const rebuild = [...additions];
    if (additions.some((c) => c.startsWith("routing:")))
      for (const c of value.capabilities)
        if (c.startsWith("routing:") && !rebuild.includes(c)) rebuild.push(c);
    if (!additions.length && !removals.length)
      throw new Error("No capability changes selected");
    const change: CapabilityChange = {
      targetId: value.targetId,
      targetSnapshot: m.snapshot,
      name: value.name.trim(),
      capabilities: [...value.capabilities],
      paddingCells: value.paddingCells,
      maxBytes: value.maxBytes,
    };
    let source: VerifiedBuildSource | undefined,
      donor: ReturnType<Preparations["amendmentInput"]> | undefined,
      download: PbfPlan | undefined;
    if (rebuild.length) {
      const cached = await verifiedSources(this.sourceDirectory);
      const choice = cached.find(
        (s) =>
          (!value.sourceId || s.id === value.sourceId) &&
          pinnedPbfMatches(m, s.sha256),
      );
      if (choice && (!value.sourceKind || value.sourceKind === "pbf")) {
        source = await verifiedSource(this.sourceDirectory, choice.id);
        change.sourceKind = "pbf";
        change.sourceId = source.id;
        change.sourceSnapshot = source.sha256;
      } else {
        const candidates = [
          ...(this.source ? [{ id: "demo", manifest: this.source }] : []),
          ...[...this.jobs.values()]
            .filter((j) => j.state === "ready" && j.manifest)
            .map((j) => ({ id: j.id, manifest: j.manifest! })),
        ];
        const selected = candidates.find(
          (d) =>
            d.id !== value.targetId &&
            (!value.sourceId || d.id === value.sourceId) &&
            d.manifest.source.sha256 === m.source.sha256 &&
            rebuild.every((c) =>
              installedCapabilities(d.manifest).includes(c),
            ) &&
            m.bounds[0] >= d.manifest.bounds[0] &&
            m.bounds[1] >= d.manifest.bounds[1] &&
            m.bounds[2] <= d.manifest.bounds[2] &&
            m.bounds[3] <= d.manifest.bounds[3] &&
            coversCapabilities(d.manifest, m),
        );
        if (selected && (!value.sourceKind || value.sourceKind === "atlas")) {
          donor = this.amendmentInput(selected.id);
          change.sourceKind = "atlas";
          change.sourceId = selected.id;
          change.sourceSnapshot = donor.manifest.snapshot;
        } else {
          const plan = this.sourcePlanForMap(value.targetId),
            input = m.source.inputs?.find((s) => s.url === plan?.region.url);
          if (
            plan &&
            input &&
            (!value.sourceKind || value.sourceKind === "download")
          ) {
            download = plan;
            change.sourceKind = "download";
            change.sourceId = plan.id;
            change.sourceSnapshot = input.sha256;
          } else
            throw new Error(
              "No pinned PBF or compatible Atlas source is available. Restore this map's original source in the source library.",
            );
        }
      }
      if (
        value.sourceSnapshot &&
        value.sourceSnapshot !== change.sourceSnapshot
      )
        throw new Error(
          "Amendment source changed. Review the selection again.",
        );
      if (
        change.sourceKind !== "atlas" &&
        !hasPbfCompilerTools()
      )
        throw new Error(
          "PBF amendments require Osmium and pre-built native compiler binaries (or Cargo) on this server",
        );
    }
    const size = Bun.file(target.path).size;
    const estimatedOutput =
      value.maxBytes === NO_SIZE_LIMIT
        ? Math.max(size * (rebuild.length ? 3 : 1), 256 * 1024 ** 2)
        : value.maxBytes;
    return {
      change,
      additions,
      removals,
      rebuild,
      source,
      donor,
      download,
      reusableBytes: size,
      estimatedWorkspaceBytes:
        DISK_RESERVE +
        size +
        estimatedOutput * 2 +
        512 * 1024 ** 2 +
        (download?.bytes ?? 0),
      sourceName:
        source?.name ??
        donor?.manifest.name ??
        download?.region.name ??
        "Existing file only",
      warnings: [
        "A new self-contained revision replaces the served map only after success. The old file is retained locally and can be served again.",
        ...(rebuild.some((c) => installed.includes(c))
          ? [
              "Selected routing modes are rebuilt together to preserve one compiled graph identity.",
            ]
          : []),
        "Map copies already downloaded by consumers cannot be recalled. New Hashtree publication is explicit.",
      ],
    };
  }
  async createCapabilities(value: CapabilityChange) {
    this.assertNoAmendment(value?.targetId);
    const p = await this.planCapabilities(value),
      m = this.amendmentInput(value.targetId).manifest;
    return this.create({
      ...familySelection(
        m,
        p.change.capabilities,
        p.change.name,
        p.change.maxBytes,
        p.change.paddingCells,
      ),
      capabilityChange: p.change,
      allowStorageRisk: value.allowStorageRisk,
    });
  }
  async setServed(id: string, served: boolean) {
    const job = this.jobs.get(id);
    if (!job || job.state !== "ready" || typeof served !== "boolean")
      throw new Error("Choose a ready map");
    job.served = served;
    await this.persist(job);
    if (!served) await this.beforeDelete?.(id);
    this.onChange?.("serve", true, id);
    return job;
  }
  private amendmentInput(id: string) {
    if (id === "demo") {
      if (!this.source || !this.sourcePath)
        throw new Error("No base map loaded on this server.");
      return { path: this.sourcePath, manifest: this.source };
    }
    const job = this.jobs.get(id);
    if (!job?.manifest || job.state !== "ready")
      throw new Error("Amendment inputs must be ready Atlas maps.");
    return { path: this.path(id), manifest: job.manifest };
  }
  async planAmendment(value: HostedAmendment) {
    const a = this.amendmentInput(value?.targetId),
      b = this.amendmentInput(value?.sourceId);
    routingAmendmentSelection(a.manifest, b.manifest, value);
    const targetFile = await PackageSource.open(a.path);
    let sourceFile: PackageSource | undefined,
      target: AtlasReader | undefined,
      source: AtlasReader | undefined;
    try {
      sourceFile = await PackageSource.open(b.path);
      target = await new AtlasReader(targetFile).open();
      source = await new AtlasReader(sourceFile).open();
      return await planRoutingAmendment(target, source, value);
    } finally {
      target?.dispose();
      source?.dispose();
      await targetFile.close();
      await sourceFile?.close();
    }
  }
  async createAmendment(value: HostedAmendment) {
    this.assertNoAmendment(value?.targetId);
    const a = this.amendmentInput(value?.targetId),
      b = this.amendmentInput(value?.sourceId);
    const selection = routingAmendmentSelection(a.manifest, b.manifest, value);
    // Full plan verifies selected cells before accepting the queued job.
    await this.planAmendment(value);
    return this.create({
      ...selection,
      sourceAtlasId: value.sourceId === "demo" ? undefined : value.sourceId,
      amendment: value,
    });
  }
  private async rasterInputs(request: RasterAmendment) {
    if (!request || !Array.isArray(request.layers))
      throw new Error("Choose imagery layers");
    const target = this.amendmentInput(request.targetId);
    const sources = Object.fromEntries(
      [
        ...new Set(
          request.layers
            .map((r) => r?.sourceId)
            .filter((id): id is string => typeof id === "string"),
        ),
      ].map((id) => [id, this.amendmentInput(id).path]),
    );
    return { target: target.path, sources };
  }
  async planRasters(request: RasterAmendment) {
    const paths = await this.rasterInputs(request),
      files: PackageSource[] = [],
      readers: AtlasReader[] = [];
    const read = async (path: string) => {
      const f = await PackageSource.open(path);
      files.push(f);
      const r = await new AtlasReader(f).open();
      readers.push(r);
      return r;
    };
    try {
      const target = await read(paths.target),
        sources = new Map<string, AtlasReader>();
      for (const [id, path] of Object.entries(paths.sources))
        sources.set(id, await read(path));
      return await planRasterAmendment(target, sources, request);
    } finally {
      readers.forEach((r) => r.dispose());
      await Promise.all(files.map((f) => f.close()));
    }
  }
  async createRasters(request: RasterAmendment) {
    this.assertNoAmendment(request?.targetId);
    const m = this.amendmentInput(request.targetId).manifest;
    return this.create({
      ...familySelection(
        m,
        installedCapabilities(m),
        request.name,
        request.maxBytes,
        m.selection?.routingPaddingCells ?? 0,
      ),
      rasterAmendment: request,
      allowStorageRisk: request.allowStorageRisk,
    });
  }
  private assertNoAmendment(targetId: string) {
    if (
      [...this.jobs.values()].some(
        (j) =>
          (j.rasterAmendment?.targetId === targetId ||
            j.capabilityChange?.targetId === targetId ||
            j.amendment?.targetId === targetId) &&
          ["queued", "running", "cancelling"].includes(j.state),
      )
    )
      throw new Error("An amendment for this map is already queued or running");
  }
  async createArchive(
    id: string,
    input: string,
    archive: ArchiveImport,
    allowStorageRisk = false,
  ) {
    if (this.closing)
      throw new Error("Server is stopping; try again after restart.");
    this.path(id); // Validate generated identity before using a work directory.
    const existing = this.jobs.get(id);
    if (existing) return existing; // Retried finish request must not queue a duplicate.
    const metadata: ArchiveImport = {
      filename: archive.filename,
      size: archive.size,
      format: archive.format,
    };
    const work = resolve(this.directory, `${id}.work`),
      staged = resolve(work, `input.${archive.format}`);
    await mkdir(work, { recursive: true });
    try {
      try {
        await link(input, staged);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const a = await stat(input),
          b = await stat(staged);
        if (a.ino !== b.ino || a.dev !== b.dev)
          throw new Error("Import staging file already exists");
      }
      const job: PreparationJob = {
        id,
        name: archive.filename.replace(/\.(atlas|mbtiles)$/i, ""),
        createdAt: new Date().toISOString(),
        state: "queued",
        lane: "fast",
        archiveImport: metadata,
        allowStorageRisk,
        selection: {
          snapshot: "0".repeat(64),
          name: archive.filename,
          polygon: [
            [-180, -85],
            [180, -85],
            [180, 85],
            [-180, 85],
          ],
          minZoom: 0,
          maxZoom: 0,
          layers: [],
          placeNames: false,
          streetNames: false,
          pois: false,
          profiles: [],
          search: false,
          reverse: false,
          peaks: false,
          featureKinds: [],
          paddingCells: 0,
          maxBytes: NO_SIZE_LIMIT,
        },
        progress: {
          phase: "planning",
          message: "File uploaded · queued for import",
          completed: 0,
          total: 0,
          readBytes: 0,
          writtenBytes: 0,
        },
      };
      await this.persist(job);
      this.jobs.set(id, job);
      this.onChange?.("queued", true, id);
      void this.startQueue().catch(console.error);
      return job;
    } catch (error) {
      await rm(work, { recursive: true, force: true });
      throw error;
    }
  }
  async createImage(
    bytes: Uint8Array,
    placement: unknown,
    allowStorageRisk = false,
  ) {
    if (this.closing)
      throw new Error("Server is stopping; try again after restart.");
    const plan = await planImage(bytes, placement);
    checkStorageEstimate(
      DISK_RESERVE + plan.estimatedBytes,
      (await readStorage(this.directory)).availableBytes,
      allowStorageRisk,
    );
    const id = crypto.randomUUID(),
      [w, s, e, n] = plan.layer.bounds;
    const job: PreparationJob = {
      id,
      name: plan.layer.name,
      createdAt: new Date().toISOString(),
      state: "queued",
      lane: "fast",
      imageImport: plan,
      allowStorageRisk,
      selection: {
        snapshot: plan.sha256,
        name: plan.layer.name,
        polygon: [
          [w, s],
          [e, s],
          [e, n],
          [w, n],
        ],
        minZoom: 0,
        maxZoom: plan.layer.maxZoom,
        layers: [],
        placeNames: false,
        streetNames: false,
        pois: false,
        profiles: [],
        search: false,
        reverse: false,
        peaks: false,
        featureKinds: [],
        paddingCells: 0,
        maxBytes: NO_SIZE_LIMIT,
      },
      progress: {
        phase: "planning",
        message: "Image uploaded · queued for tiling",
        completed: 0,
        total: plan.tiles,
        unit: "blocks",
        readBytes: 0,
        writtenBytes: 0,
      },
    };
    try {
      await Bun.write(resolve(this.directory, `${id}.work/input.png`), bytes);
      await this.persist(job);
    } catch (e) {
      await this.cleanup(id);
      throw e;
    }
    this.jobs.set(id, job);
    this.onChange?.("queued", true, id);
    void this.startQueue().catch(console.error);
    return job;
  }
  private compositionInputs(request: CompositionExport) {
    if (
      !request ||
      typeof request.name !== "string" ||
      !request.name.trim() ||
      request.name.length > 80 ||
      !Array.isArray(request.inputs) ||
      !request.inputs.length ||
      request.inputs.length > 64 ||
      new Set(request.inputs.map((i) => i?.id)).size !== request.inputs.length
    )
      throw new Error("Choose 1–64 distinct maps and a name");
    if (!validBudget(request.maxBytes ?? NO_SIZE_LIMIT))
      throw new Error("Invalid output budget");
    return request.inputs.map((input) => {
      const source = this.amendmentInput(input.id);
      if (source.manifest.snapshot !== input.snapshot)
        throw new Error("Composition source snapshot changed");
      if (source.manifest.composition)
        throw new Error(
          "Choose original member maps; nested compositions are not supported",
        );
      return {
        path: source.path,
        manifest: source.manifest,
        bytes: Bun.file(source.path).size,
      };
    });
  }
  async createComposition(
    request: CompositionExport & { allowStorageRisk?: boolean },
  ) {
    const inputs = this.compositionInputs(request);
    const selection = familySelection(
      inputs[0]!.manifest,
      installedCapabilities(inputs[0]!.manifest),
      request.name,
      request.maxBytes ?? NO_SIZE_LIMIT,
      0,
    );
    return this.create({
      ...selection,
      compositionExport: request,
      allowStorageRisk: request.allowStorageRisk,
    });
  }
  async create(value: unknown, previous?: PreparationJob, start = false) {
    if (previous)
      await assertCheckpointsLocal(
        resolve(this.directory, `${previous.id}.work`),
      );
    if (this.closing)
      throw new Error("Server is stopping; try again after restart.");
    const extra = value as {
      shard?: string;
      sourcePlanId?: string;
      cachedSourceId?: string;
      maxSourceBytes?: number;
      sourceAtlasId?: string;
      amendment?: HostedAmendment;
      capabilityChange?: CapabilityChange;
      rasterAmendment?: RasterAmendment;
      compositionExport?: CompositionExport;
      naturalEarth?: boolean;
      oceanBasemap?: OceanBasemapPlan;
      allowStorageRisk?: boolean;
      batchMeta?: BatchJobMetadata;
      autoPruneScratch?: boolean;
    } | null;
    const batchMeta = previous?.batchMeta ?? extra?.batchMeta;
    const autoPruneScratch =
      previous?.autoPruneScratch ??
      extra?.autoPruneScratch ??
      batchMeta?.autoPruneScratch;
    const rawShard = previous?.shard ?? extra?.shard;
    let shard: string | undefined;
    if (rawShard !== undefined) {
      if (typeof rawShard !== "string" || !isCanonicalZ5ShardId(rawShard)) {
        throw new Error(
          "Canonical shard ID must use strict z5/<x>/<y> format (0..31).",
        );
      }
      shard = rawShard;
    }
    if (
      extra?.allowStorageRisk !== undefined &&
      typeof extra.allowStorageRisk !== "boolean"
    )
      throw new Error("Invalid storage override");
    const allowStorageRisk =
      previous?.allowStorageRisk ?? extra?.allowStorageRisk ?? false;
    const naturalEarth = previous?.naturalEarth ?? extra?.naturalEarth ?? false;
    if (typeof naturalEarth !== "boolean")
      throw Error("Invalid world overview recipe");
    const oceanBasemap = previous?.oceanBasemap ?? extra?.oceanBasemap;
    if (naturalEarth) {
      if (
        oceanBasemap ||
        extra?.sourcePlanId ||
        extra?.cachedSourceId ||
        extra?.sourceAtlasId ||
        extra?.amendment ||
        extra?.capabilityChange ||
        extra?.rasterAmendment ||
        extra?.compositionExport ||
        previous?.imageImport ||
        previous?.archiveImport
      )
        throw Error("Choose one preparation type");
      value = worldOverviewSelection(
        previous?.name ?? (value as { name?: unknown })?.name,
      );
    }
    let oceanBasemapSource: Awaited<ReturnType<typeof configuredOcean>> | undefined;
    if (oceanBasemap) {
      if (
        naturalEarth ||
        extra?.sourcePlanId ||
        extra?.cachedSourceId ||
        extra?.sourceAtlasId ||
        extra?.amendment ||
        extra?.capabilityChange ||
        extra?.rasterAmendment ||
        extra?.compositionExport ||
        previous?.imageImport ||
        previous?.archiveImport
      ) {
        throw new Error("Choose one preparation type");
      }
      if (
        typeof oceanBasemap !== "object" ||
        !Array.isArray(oceanBasemap.bounds) ||
        oceanBasemap.bounds.length !== 4 ||
        !oceanBasemap.bounds.every(
          (n) => typeof n === "number" && Number.isFinite(n),
        ) ||
        oceanBasemap.bounds[0] < -180 ||
        oceanBasemap.bounds[2] > 180 ||
        oceanBasemap.bounds[0] >= oceanBasemap.bounds[2] ||
        oceanBasemap.bounds[1] < -85 ||
        oceanBasemap.bounds[3] > 85 ||
        oceanBasemap.bounds[1] >= oceanBasemap.bounds[3] ||
        !Number.isInteger(oceanBasemap.minZoom) ||
        !Number.isInteger(oceanBasemap.maxZoom) ||
        oceanBasemap.minZoom < 0 ||
        oceanBasemap.maxZoom > 16 ||
        oceanBasemap.minZoom > oceanBasemap.maxZoom ||
        typeof oceanBasemap.oceanSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(oceanBasemap.oceanSha256)
      ) {
        throw new Error("Invalid ocean basemap recipe");
      }
      oceanBasemapSource = await configuredOcean();
      if (!oceanBasemapSource) {
        throw new Error(
          "Ocean & Coastlines basemap requires ATLAS_OCEAN_SOURCE to be configured on this server.",
        );
      }
      if (oceanBasemapSource.sha256 !== oceanBasemap.oceanSha256) {
        throw new Error(
          "Configured ocean source changed since this job was planned. Reload and queue again.",
        );
      }
    }
    const imageImport = previous?.imageImport;
    const archiveImport = previous?.archiveImport;
    const compositionExport =
      previous?.compositionExport ?? extra?.compositionExport;
    const compositionInputs = compositionExport
      ? this.compositionInputs(compositionExport)
      : undefined;
    if (
      compositionExport &&
      (extra?.cachedSourceId ||
        extra?.sourcePlanId ||
        extra?.sourceAtlasId ||
        extra?.amendment ||
        extra?.capabilityChange ||
        extra?.rasterAmendment)
    )
      throw new Error("Choose one preparation type");
    const rasterAmendment = previous?.rasterAmendment ?? extra?.rasterAmendment;
    const rasterPlan = rasterAmendment
      ? await this.planRasters(rasterAmendment)
      : undefined;
    if (
      rasterAmendment &&
      (extra?.cachedSourceId ||
        extra?.sourcePlanId ||
        extra?.sourceAtlasId ||
        extra?.capabilityChange ||
        extra?.amendment)
    )
      throw new Error("Choose one amendment type");
    if (rasterAmendment) {
      const m = this.amendmentInput(rasterAmendment.targetId).manifest;
      value = familySelection(
        m,
        installedCapabilities(m),
        rasterAmendment.name,
        rasterAmendment.maxBytes,
        m.selection?.routingPaddingCells ?? 0,
      );
    }
    const capabilityChange =
      previous?.capabilityChange ?? extra?.capabilityChange;
    const capabilityPlan = capabilityChange
      ? await this.planCapabilities(capabilityChange)
      : undefined;
    const amendment = previous?.amendment ?? extra?.amendment;
    if (
      amendment &&
      (extra?.cachedSourceId ||
        extra?.sourcePlanId ||
        previous?.cachedSource ||
        previous?.sourcePlan)
    )
      throw new Error("An amendment uses existing Atlas inputs only.");
    const plan =
      previous?.sourcePlan ??
      (extra?.sourcePlanId ? this.sources.get(extra.sourcePlanId) : undefined);
    const cachedId = extra?.cachedSourceId ?? previous?.cachedSource?.id;
    const cached = cachedId
      ? await verifiedSource(this.sourceDirectory, cachedId)
      : undefined;
    if (
      (value as PackageSelection)?.compactInputId !== undefined &&
      cached?.kind !== "planet"
    )
      throw new Error(
        "A compact input pin requires the verified cached planet source",
      );
    if (
      [extra?.cachedSourceId, extra?.sourcePlanId, extra?.sourceAtlasId].filter(
        Boolean,
      ).length > 1
    )
      throw new Error("Choose exactly one source.");
    if (extra?.sourcePlanId && !plan)
      throw new Error("Source plan expired. Check Geofabrik again.");
    const atlasId = previous?.sourceAtlasId ?? extra?.sourceAtlasId;
    const atlas = atlasId ? this.jobs.get(atlasId) : undefined;
    if (
      atlasId &&
      (!atlas || ["deleting", "failed", "cancelled"].includes(atlas.state))
    )
      throw new Error("The selected Atlas dataset is no longer available.");
    if (
      atlas?.manifest &&
      (start || (value as PackageSelection)?.snapshot === `pending:${atlas.id}`)
    )
      value = {
        ...(value as PackageSelection),
        snapshot: atlas.manifest.snapshot,
      };
    if (capabilityPlan)
      value = familySelection(
        this.amendmentInput(capabilityPlan.change.targetId).manifest,
        capabilityPlan.change.capabilities,
        capabilityPlan.change.name,
        capabilityPlan.change.maxBytes,
        capabilityPlan.change.paddingCells,
      );
    if (amendment) {
      const a = this.amendmentInput(amendment.targetId),
        b = this.amendmentInput(amendment.sourceId);
      if ((atlas?.id ?? "demo") !== amendment.sourceId)
        throw new Error("Amendment source changed.");
      value = routingAmendmentSelection(a.manifest, b.manifest, amendment);
    }
    const inputPath = atlas ? this.path(atlas.id) : this.sourcePath;
    if (
      Array.isArray((value as PackageSelection)?.polygon) &&
      isWorldSelection((value as PackageSelection).polygon) &&
      !archiveImport &&
      !imageImport &&
      !compositionExport &&
      !oceanBasemap &&
      (cached || plan) &&
      cached?.kind !== "planet"
    )
      throw new Error(
        "A world preparation requires a verified planet PBF; regional sources cannot supply worldwide coverage.",
      );
    const selectedOcean = (value as PackageSelection)?.ocean;
    if (selectedOcean && !oceanBasemap) {
      const ocean = await configuredOcean();
      if (
        !cached ||
        !ocean ||
        ocean.sha256 !== selectedOcean.sha256 ||
        !Bun.which("ogr2ogr")
      )
        throw new Error(
          "Choose the configured ocean source with a cached PBF; GDAL must be installed",
        );
    }
    if (naturalEarth) {
      // Fixed pinned world recipe; no parent archive or PBF needed.
    } else if (oceanBasemap) {
      validateSelectionScope(value, {
        ...WORLD_SOURCE,
        snapshot: oceanBasemap.oceanSha256,
      });
    } else if (compositionExport) {
      // Each independent member is pinned above; the parent is only a container.
    } else if (rasterPlan) {
      // Raster inputs are pinned and validated independently of PBF capability selections.
    } else if (archiveImport) {
      if (
        Bun.file(
          resolve(
            this.directory,
            `${previous!.id}.work/input.${archiveImport.format}`,
          ),
        ).size !== archiveImport.size
      )
        throw new Error(
          "Uploaded archive is missing or changed. Upload it again.",
        );
    } else if (imageImport) {
      if (
        !(await Bun.file(
          resolve(this.directory, `${previous!.id}.work/input.png`),
        ).exists())
      )
        throw new Error("Uploaded image is missing. Upload it again.");
    } else if (capabilityPlan) {
      validateSelectionScope(value, {
        ...WORLD_SOURCE,
        snapshot: capabilityChange!.targetSnapshot,
      });
    } else if (cached) {
      const expectedSnapshot =
        (value as PackageSelection)?.snapshot === cached.sha256
          ? cached.sha256
          : WORLD_SOURCE.snapshot;
      validateSelectionScope(value, {
        ...WORLD_SOURCE,
        snapshot: expectedSnapshot,
      });
      planCachedBuild(value);
      if (
        previous?.cachedSource &&
        (previous.cachedSource.sha256 !== cached.sha256 ||
          previous.cachedSource.mtimeMs !== cached.mtimeMs)
      )
        throw new Error("Cached PBF changed since this build started.");
      if (!hasPbfCompilerTools())
        throw new Error(
          "PBF preparation requires Osmium and pre-built native compiler binaries (or Cargo) on the server.",
        );
    } else if (plan) {
      validateSelectionScope(value, WORLD_SOURCE);
      if (!previous && !planMatches(plan, value, extra!.maxSourceBytes!))
        throw new Error(
          "Area, routing padding or source budget changed. Check the PBF source again.",
        );
      if (!hasPbfCompilerTools())
        throw new Error(
          "PBF preparation requires Osmium and pre-built native compiler binaries (or Cargo) on the server.",
        );
      validateImportSize(plan, value);
    } else if (atlas && atlas.state !== "ready") {
      validateSelectionScope(value, {
        ...WORLD_SOURCE,
        snapshot: (value as PackageSelection).snapshot,
      });
      if (start) throw new Error("Waiting for the parent dataset to finish.");
    } else {
      const baseManifest = atlas?.manifest ?? this.source;
      if (!baseManifest || !inputPath)
        throw new Error(
          "No base Atlas map is loaded. Choose a cached PBF, Geofabrik region, uploaded archive, or ready library map.",
        );
      validateSelection(value, baseManifest);
    }
    const selection =
      imageImport || archiveImport
        ? previous!.selection
        : (value as PackageSelection);
    if (
      shard &&
      !imageImport &&
      !archiveImport &&
      !compositionExport &&
      !naturalEarth &&
      !oceanBasemap &&
      selection.paddingCells !== CANONICAL_ROUTING_PADDING_CELLS
    ) {
      throw new Error(
        `Canonical z5 shards require paddingCells=${CANONICAL_ROUTING_PADDING_CELLS} for cross-shard routing federation.`,
      );
    }
    // Check the same estimate at submission and dispatch. Acceptance is scoped to the saved job.
    const partitioned = !!cached && !!planCachedBuild(selection).partitioned;
    const extractedBytes =
      previous?.resumeCheckpoint && cached
        ? Bun.file(
            resolve(
              previous.workspace?.artifacts ??
                resolve(this.directory, `${previous.id}.work`),
              "extraction/area.osm.pbf",
            ),
          ).size
        : 0;
    const atlasFileSize = inputPath ? Bun.file(inputPath).size : 0;
    const atlasManifest = atlas?.manifest ?? this.source;
    const needed = naturalEarth
      ? DISK_RESERVE + WORLD_WORKSPACE_ALLOWANCE
      : oceanBasemap
        ? oceanBasemapWorkspaceAllowance(oceanBasemap)
        : compositionInputs
        ? DISK_RESERVE +
          compositionInputs.reduce((n, i) => n + i.bytes, 0) * 2.1
        : rasterPlan
          ? rasterPlan.estimatedWorkspaceBytes
          : archiveImport
            ? DISK_RESERVE +
              (archiveImport.format === "mbtiles"
                ? archiveImport.size * 2.2
                : 0)
            : imageImport
              ? DISK_RESERVE + imageImport.estimatedBytes
              : capabilityPlan
                ? capabilityPlan.estimatedWorkspaceBytes
                : amendment
                  ? (await this.planAmendment(amendment))
                      .estimatedWorkspaceBytes
                  : hostPreparationSpace(selection.maxBytes, {
                      shard,
                      cached: !!cached,
                      partitioned,
                      resume: !!previous?.resumeCheckpoint,
                      extractedBytes,
                      selection,
                      estimateSource: cached
                        ? {
                            kind:
                              cached.kind === "planet" ? "planet" : "regional",
                            bytes: cached.bytes,
                            bounds: sourceBoundsForKind(cached.kind),
                          }
                        : plan
                          ? {
                              kind: "regional",
                              bytes: plan.bytes,
                              bounds: plan.region.bounds,
                              download: true,
                            }
                          : {
                              kind: "atlas",
                              bytes: atlasFileSize,
                              bounds: atlasManifest!.bounds,
                            },
                      sourceBytes: plan?.bytes,
                      atlasBytes: atlasFileSize,
                    });
    let storageBreakdown: StorageWarningBreakdown | undefined;
    if (
      !naturalEarth &&
      !oceanBasemap &&
      !compositionInputs &&
      !rasterPlan &&
      !archiveImport &&
      !imageImport &&
      !capabilityPlan &&
      !amendment &&
      selection.maxBytes === NO_SIZE_LIMIT &&
      !previous?.resumeCheckpoint &&
      shard &&
      isCanonicalZ5ShardId(shard)
    ) {
      const shardEst = estimateShardAllowance(shard, selection);
      storageBreakdown = {
        outputBytes: shardEst.outputBytes,
        scratchBytes: shardEst.scratchBytes,
        reserveBytes: shardEst.reserveBytes,
        shardCount: 1,
      };
    }
    const disk = await this.readDisk(this.directory);
    const jobId = previous?.id ?? crypto.randomUUID();
    const lane = laneForJob({
      cachedSource: cached,
      sourcePlan: plan,
      capabilityChange: capabilityPlan?.change,
      oceanBasemap,
    });
    // Existing jobs keep their exact paths. New cached-PBF builds can use the configured disk.
    const workspace =
      previous?.workspace ??
      (!previous && cached
        ? await this.workStorage.choose(jobId, needed, disk.availableBytes)
        : undefined);
    if (workspace)
      await this.workStorage.admit(
        workspace,
        needed,
        disk.availableBytes,
        allowStorageRisk,
      );
    else
      checkStorageEstimate(
        needed,
        disk.availableBytes,
        allowStorageRisk,
        storageBreakdown,
      );
    if (!start) {
      const job: PreparationJob = {
        id: jobId,
        workspace,
        name: selection.name.trim(),
        createdAt: previous?.createdAt ?? new Date().toISOString(),
        state: "queued",
        lane,
        ...(shard ? { shard } : {}),
        ...(batchMeta ? { batchMeta } : {}),
        ...(autoPruneScratch !== undefined ? { autoPruneScratch } : {}),
        selection: structuredClone(selection),
        sourcePlan: plan,
        cachedSource: cached,
        imageImport,
        archiveImport,
        compositionExport,
        naturalEarth,
        ...(oceanBasemap ? { oceanBasemap } : {}),
        rasterAmendment,
        sourceAtlasId: atlas?.id,
        amendment,
        capabilityChange: capabilityPlan?.change,
        resumeCheckpoint: !!previous?.cachedSource,
        recovery: previous?.recovery,
        allowStorageRisk,
        progress: {
          phase: "planning",
          message:
            atlas && atlas.state !== "ready"
              ? `Queued; waiting for ${atlas.name}`
              : lane === "fast"
                ? "Queued in fast lane; starts shortly"
                : "Queued; starts when the compiler is available",
          completed: 0,
          total: 0,
          readBytes: 0,
          writtenBytes: previous?.progress.writtenBytes ?? 0,
        },
      };
      this.jobs.set(job.id, job);
      await this.persist(job);
      this.onChange?.("queued", true, job.id);
      void this.startQueue().catch(console.error);
      return job;
    }
    if (this.laneCount(lane) >= this.laneCapacity(lane))
      throw new Error(
        `Preparation ${lane} lane is at capacity. Job remains queued.`,
      );
    const id = jobId;
    const targetId =
      rasterAmendment?.targetId ??
      capabilityPlan?.change.targetId ??
      amendment?.targetId;
    let activeEntry: ActiveWorker | undefined;
    try {
      if (previous && previous.state !== "queued") {
        return previous;
      }
      const job: PreparationJob = Object.assign(previous ?? {}, {
        id,
        workspace,
        name: selection.name.trim(),
        createdAt: previous?.createdAt ?? new Date().toISOString(),
        state: "running",
        lane,
        ...(shard ? { shard } : {}),
        ...(batchMeta ? { batchMeta } : {}),
        ...(autoPruneScratch !== undefined ? { autoPruneScratch } : {}),
        allowStorageRisk,
        selection: structuredClone(selection),
        sourcePlan: plan,
        cachedSource: cached,
        imageImport,
        archiveImport,
        compositionExport,
        naturalEarth,
        ...(oceanBasemap ? { oceanBasemap } : {}),
        rasterAmendment,
        sourceAtlasId: atlas?.id,
        amendment,
        capabilityChange: capabilityPlan?.change,
        progress: {
          phase: "planning",
          message: archiveImport
            ? "Opening uploaded archive…"
            : imageImport
              ? "Opening uploaded image and saved tiles…"
              : oceanBasemap
                ? "Preparing Ocean & Coastlines basemap…"
                : cached
                  ? "Opening verified cached PBF and saved compiler stages…"
                  : plan
                    ? `Preparing ${plan.region.name} from OSM PBF…`
                    : "Opening the source snapshot…",
          completed: 0,
          total: 0,
          readBytes: 0,
          writtenBytes: 0,
        },
      } as PreparationJob);
      if (job.recovery) delete job.recovery.nextAttemptAt;
      job.error = undefined;
      this.jobs.set(id, job);
      await this.persist(job);
      // Guard against a cancel() or shutdown arriving during the persist() await before worker spawn.
      if (job.state === "cancelling" || this.closing) {
        job.state = "cancelled";
        job.error = "Preparation cancelled.";
        await this.cleanup(
          id,
          !!job.cachedSource ||
            !!job.capabilityChange ||
            !!job.imageImport ||
            !!job.archiveImport,
        );
        await this.persist(job);
        this.onChange?.("cancelled", true, id);
        void this.startQueue().catch(console.error);
        return job;
      }
      this.onChange?.("running", true, id);

      const stderrRing = new BoundedRingBuffer(this.stderrRingBytes);
      let worker!: Bun.Subprocess<"ignore", "ignore", "pipe">;
      let finished = false;
      const clearCancelTimers = () => {
        if (activeEntry?.termTimer) clearTimeout(activeEntry.termTimer);
        if (activeEntry?.killTimer) clearTimeout(activeEntry.killTimer);
      };
      const finish = (data: {
        type: string;
        error?: string;
        size?: number;
        manifest?: Manifest;
      }) => {
        if (finished) return;
        finished = true;
        clearCancelTimers();
        const settling = (async () => {
          const cancelled =
            job.state === "cancelling" || data.type === "cancelled";
          const finalState = cancelled
            ? "cancelled"
            : data.type === "ready"
              ? "ready"
              : "failed";
          job.error = cancelled ? "Preparation cancelled." : data.error;
          if (finalState === "ready") {
            job.size = data.size;
            if (data.manifest?.shard && !job.shard) {
              job.shard = data.manifest.shard;
            }
            job.manifest =
              data.manifest && job.shard && !data.manifest.shard
                ? { ...data.manifest, shard: job.shard }
                : data.manifest;
            if (archiveImport && data.manifest) {
              job.name = data.manifest.name;
              job.selection = familySelection(
                data.manifest,
                installedCapabilities(data.manifest),
                data.manifest.name,
                NO_SIZE_LIMIT,
                data.manifest.selection?.routingPaddingCells ?? 0,
              );
            }
            job.progress.message = "Ready to serve and download.";
            job.progress.writtenBytes = data.size!;
            // Make the new revision durable before exposing it. Switch the in-memory
            // catalog without an await, so "ready" never exposes both revisions.
            await this.persist({ ...job, state: "ready" });
            const parentId =
              job.rasterAmendment?.targetId ?? job.capabilityChange?.targetId;
            const parent = parentId ? this.jobs.get(parentId) : undefined;
            if (parent) {
              parent.supersededBy = job.id;
              parent.served = false;
            }
            job.state = "ready";
            if (archiveImport)
              await rm(resolve(this.directory, `${id}.work`), {
                recursive: true,
                force: true,
              });
            if (parent) {
              await this.persist(parent);
              await this.beforeDelete?.(parent.id);
            }
            const shouldPrune =
              job.batchMeta?.autoPruneScratch ??
              job.autoPruneScratch ??
              this.autoPruneScratch;
            if (shouldPrune !== false) {
              await this.pruneScratchInternal({
                includeFailedCheckpoints: false,
                excludeJobIds: new Set(
                  [...this.jobs.values()]
                    .filter(
                      (j) =>
                        j.id !== id &&
                        ["queued", "running", "cancelling"].includes(j.state),
                    )
                    .map((j) => j.id),
                ),
              }).catch((err) =>
                console.error("Post-shard scratch prune warning:", err),
              );
            }
            if (job.batchMeta?.autoUpdateManifest) {
              await Promise.resolve(this.onShardReady?.(job)).catch((err) =>
                console.error("Auto root-manifest update warning:", err),
              );
            }
          } else {
            job.state = finalState;
            await this.cleanup(
              id,
              !!job.cachedSource ||
                !!job.capabilityChange ||
                !!job.imageImport ||
                !!job.archiveImport,
            );
          }
          if (finalState === "failed")
            recoverBuild(job, job.error ?? "Unknown preparation failure");
          await this.persist(job);
          this.onChange?.(finalState, true, id);
        })()
          .catch((error) => {
            job.state = "failed";
            job.error = String(error);
            console.error(error);
          })
          .finally(() => {
            this.activeWorkers.delete(id);
            this.settlingPromises.delete(settling);
            try {
              worker.kill();
            } catch {}
            void this.startQueue().catch(console.error);
          });
        if (activeEntry) activeEntry.settling = settling;
        this.settlingPromises.add(settling);
      };

      const manager = this;
      worker = Bun.spawn([process.execPath, this.workerPath], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        ipc(data: any) {
          if (data.type === "progress") {
            if (job.state !== "cancelling") {
              job.progress = data.progress;
              manager.persistProgress(job);
            }
          } else finish(data);
        },
      });
      activeEntry = {
        id,
        lane,
        worker,
        sourceAtlasId: atlas?.id,
        targetId,
      };
      this.activeWorkers.set(id, activeEntry);

      const stderrDone = drainToRing(worker.stderr, stderrRing);
      void worker.exited.then(async (code) => {
        clearCancelTimers();
        await stderrDone;
        if (!finished) {
          finish({
            type: job.state === "cancelling" ? "cancelled" : "failed",
            error: `Preparation process exited (${code}): ${stderrRing.text(2000)}`,
          });
        }
      });
      worker.send({
        type: "start",
        workspace: job.workspace,
        source: inputPath ?? "",
        output: this.path(id),
        selection: job.selection,
        naturalEarth,
        oceanBasemap:
          oceanBasemap && oceanBasemapSource
            ? {
                ...oceanBasemap,
                oceanZipPath: oceanBasemapSource.path,
                oceanSource: {
                  url: oceanBasemapSource.url,
                  sha256: oceanBasemapSource.sha256,
                  bytes: oceanBasemapSource.bytes,
                },
              }
            : undefined,
        autoPruneScratch,
        sourcePlan: plan,
        cachedSource: cached,
        imageImport,
        archiveImport,
        compositionExport: compositionExport
          ? {
              request: compositionExport,
              paths: compositionInputs!.map((i) => i.path),
            }
          : undefined,
        rasterAmendment: rasterAmendment
          ? {
              request: rasterAmendment,
              ...(await this.rasterInputs(rasterAmendment)),
            }
          : undefined,
        capabilityChange: capabilityPlan
          ? {
              request: capabilityPlan.change,
              target: this.amendmentInput(capabilityPlan.change.targetId).path,
              source: capabilityPlan.source,
              donor: capabilityPlan.donor?.path,
              download: capabilityPlan.download,
              cache: this.sourceDirectory,
              rebuild: capabilityPlan.rebuild,
            }
          : undefined,
        amendment: amendment
          ? {
              request: amendment,
              target: this.amendmentInput(amendment.targetId).path,
            }
          : undefined,
      });
      return job;
    } catch (e) {
      if (activeEntry) {
        if (activeEntry.termTimer) clearTimeout(activeEntry.termTimer);
        if (activeEntry.killTimer) clearTimeout(activeEntry.killTimer);
        try {
          activeEntry.worker.kill();
        } catch {}
        this.activeWorkers.delete(id);
      }
      const job = this.jobs.get(id);
      if (job) {
        job.state = "failed";
        job.error = String(e);
        await this.persist(job).catch(console.error);
        this.onChange?.("failed", true, id);
      }
      throw e;
    }
  }
  async cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("Unknown preparation");
    if (job.state === "queued") {
      job.state = "cancelled";
      if (job.recovery) delete job.recovery.nextAttemptAt;
      job.progress.message = "Removed from queue; preparation has not started.";
      await this.persist(job);
      this.onChange?.("cancelled", true, id);
      return job;
    }
    if (job.state !== "running") return job;
    job.state = "cancelling";
    job.progress.message =
      job.cachedSource || job.imageImport
        ? "Stopping; completed stages will be kept for resume…"
        : "Cancelling and removing partial files…";
    const active = this.activeWorkers.get(id);
    if (active) {
      try {
        active.worker.send({ type: "cancel" });
      } catch {
        // IPC already closed; proceed directly to signal escalation.
      }
      const escalateKill = () => {
        if (active.killTimer) return;
        active.killTimer = setTimeout(() => {
          if (this.activeWorkers.get(id) === active) {
            try {
              active.worker.kill("SIGKILL");
            } catch {}
          }
        }, this.cancelKillTimeoutMs);
        active.killTimer.unref?.();
      };
      if (!active.termTimer) {
        active.termTimer = setTimeout(() => {
          if (this.activeWorkers.get(id) === active) {
            try {
              active.worker.kill("SIGTERM");
            } catch {}
            escalateKill();
          }
        }, this.cancelGraceMs);
        active.termTimer.unref?.();
      }
    }
    await this.persist(job);
    this.onChange?.("cancelling", true, id);
    return job;
  }
  /** Persist a tombstone before unlinking so a restart completes partial deletion. */
  async delete(id: string) {
    const file = this.path(id);
    await assertCheckpointsLocal(resolve(this.directory, `${id}.work`));
    const job = this.jobs.get(id);
    if (!job) throw new Error("Unknown dataset");
    if (
      this.activeWorkers.has(id) ||
      ["running", "cancelling"].includes(job.state)
    )
      throw new Error("Stop this preparation before deleting it.");
    if (this.sourcePath && resolve(file) === resolve(this.sourcePath))
      throw new Error(
        "This dataset is the server's base map and cannot be deleted here.",
      );
    const activeUsesSource = [...this.activeWorkers.values()].some(
      (a) => a.sourceAtlasId === id || a.targetId === id,
    );
    if (
      activeUsesSource ||
      [...this.jobs.values()].some(
        (j) =>
          (j.compositionExport?.inputs.some((i) => i.id === id) ||
            j.sourceAtlasId === id ||
            j.rasterAmendment?.targetId === id ||
            j.rasterAmendment?.layers.some((r) => r.sourceId === id) ||
            j.amendment?.targetId === id ||
            j.amendment?.sourceId === id ||
            j.capabilityChange?.targetId === id ||
            (j.capabilityChange?.sourceKind === "atlas" &&
              j.capabilityChange.sourceId === id)) &&
          ["queued", "running", "cancelling"].includes(j.state),
      )
    )
      throw new Error(
        "This dataset is used by an active or queued preparation. Stop or remove those builds first.",
      );
    job.state = "deleting";
    await this.persist(job);
    await this.beforeDelete?.(id);
    await this.cleanup(id);
    this.clearPersistTimer(id);
    this.lastPersistedMeta.delete(id);
    this.archiveMetaCache.delete(id);
    await rm(resolve(this.directory, `${id}.json`), { force: true });
    this.jobs.delete(id);
    this.onChange?.("deleted", true, id);
    return { deleted: id };
  }
  private async readArchiveMeta(
    job: PreparationJob,
  ): Promise<ArchiveV4Metadata | undefined> {
    if (job.state !== "ready" || !job.manifest) return undefined;
    const cacheKey = `${job.manifest.snapshot}:${job.size ?? 0}:${job.shard ?? ""}`;
    const cached = this.archiveMetaCache.get(job.id);
    if (cached && cached.key === cacheKey) return cached.meta;
    const meta = await inspectArchiveMeta(
      this.path(job.id),
      job.manifest,
      job.shard,
    );
    this.archiveMetaCache.set(job.id, { key: cacheKey, meta });
    return meta;
  }
  catalog() {
    return [...this.jobs.values()]
      .filter((j) => j.state === "ready" && j.served !== false && j.manifest)
      .map((j) => ({
        id: j.id,
        name: j.name,
        bytes: j.size,
        url: `/maps/${j.id}.atlas`,
        api: `/maps/${j.id}/api`,
        manifest:
          j.shard && j.manifest && !j.manifest.shard
            ? { ...j.manifest, shard: j.shard }
            : j.manifest,
      }));
  }
  private async saveScratchPolicy() {
    const p = resolve(this.directory, "scratch-policy.json");
    await Bun.write(
      p + ".tmp",
      JSON.stringify({ autoPruneScratch: this.autoPruneScratch }, null, 2) +
        "\n",
    );
    await rename(p + ".tmp", p);
  }
  private async resolveScratchStoreRoots(): Promise<string[]> {
    const roots = new Set<string>();
    const envStore = process.env.ATLAS_PREPARATION_STORE;
    if (envStore && envStore !== "off") {
      roots.add(resolve(envStore));
    } else if (envStore !== "off") {
      roots.add(resolve(this.directory, ".osm-preparation"));
    }
    const workSettings = await this.workStorage.settings().catch(() => undefined);
    if (workSettings?.location?.root) {
      roots.add(resolve(workSettings.location.root, ".osm-preparation"));
    }
    return [...roots];
  }
  /** Collect all preparation store entry IDs pinned by active/queued jobs so scratch pruning NEVER deletes them. */
  private async protectedPreparationStoreIds(
    activeIds: ReadonlySet<string>,
  ): Promise<Set<string>> {
    const keep = new Set<string>();
    for (const id of activeIds) {
      const job = this.jobs.get(id);
      const dirs = [
        resolve(this.directory, `${id}.work`),
        ...(job?.workspace?.work ? [job.workspace.work] : []),
        ...(job?.workspace?.artifacts ? [job.workspace.artifacts] : []),
      ];
      for (const dir of dirs) {
        try {
          const pin = (await Bun.file(resolve(dir, "shared-input.json")).json()) as {
            id?: unknown;
          };
          if (typeof pin?.id === "string" && /^[a-f0-9]{64}$/.test(pin.id)) {
            keep.add(pin.id);
          }
        } catch {
          /* Job has no pinned shared-input yet. */
        }
      }
      if (
        job?.selection.compactInputId &&
        /^[a-f0-9]{64}$/.test(job.selection.compactInputId)
      ) {
        keep.add(job.selection.compactInputId);
      }
    }
    return keep;
  }
  private activeOrQueuedJobIds(override?: ReadonlySet<string>): Set<string> {
    if (override) return new Set(override);
    const set = new Set<string>(this.activeWorkers.keys());
    for (const job of this.jobs.values()) {
      if (["queued", "running", "cancelling"].includes(job.state)) {
        set.add(job.id);
      }
    }
    return set;
  }
  /** Inspect disk usage, hosted map bytes, `.osm-preparation` scratch, and `.work` directories. */
  async inspectScratchStorage(): Promise<StorageScratchView> {
    const storage = await readStorage(this.directory).catch(() => ({
      availableBytes: 0,
      totalBytes: 0,
      checkedAt: new Date().toISOString(),
    }));
    const activeSet = this.activeOrQueuedJobIds();
    const keepIds = await this.protectedPreparationStoreIds(activeSet);

    let mapsBytes = 0;
    let mapsCount = 0;
    let activeJobCount = 0;
    let queuedJobCount = 0;
    for (const job of this.jobs.values()) {
      if (job.state === "running" || job.state === "cancelling") activeJobCount++;
      else if (job.state === "queued") queuedJobCount++;
      else if (job.state === "ready") {
        mapsCount++;
        mapsBytes += job.size ?? Bun.file(this.path(job.id)).size;
      }
    }

    const directories: StorageScratchDirectoryInfo[] = [];
    let scratchBytes = 0;
    let prunableBytes = 0;
    let activeProtectedBytes = 0;

    // 1. `.osm-preparation` shared preparation store(s)
    for (const root of await this.resolveScratchStoreRoots()) {
      const store = new PreparationStore(root);
      const inspected = await store.inspectScratch({ keepIds });
      if (inspected.totalBytes > 0 || inspected.entries.length > 0) {
        scratchBytes += inspected.totalBytes;
        prunableBytes += inspected.prunableBytes;
        activeProtectedBytes += inspected.protectedBytes;
        directories.push({
          path: root,
          kind: "osm-preparation",
          bytes: inspected.totalBytes,
          entries: inspected.entries.length,
          prunable: inspected.prunableBytes > 0,
          protected: inspected.protectedBytes > 0,
        });
      }
    }

    // 2. `<jobId>.work` directories in hosted directory
    const dirNames = await readdir(this.directory).catch(() => []);
    for (const name of dirNames) {
      const m = /^([a-f0-9-]{36})\.work$/.exec(name);
      if (!m) continue;
      const jobId = m[1]!;
      const fullPath = resolve(this.directory, name);
      const bytes = await directorySizeBytes(fullPath);
      const job = this.jobs.get(jobId);
      const isProtected = activeSet.has(jobId);
      const isResumableStopped =
        !isProtected &&
        Boolean(job && ["failed", "cancelled"].includes(job.state));
      const prunable = !isProtected && !isResumableStopped;
      scratchBytes += bytes;
      if (isProtected) activeProtectedBytes += bytes;
      else if (prunable) prunableBytes += bytes;
      directories.push({
        path: fullPath,
        kind: "work",
        bytes,
        entries: 1,
        prunable,
        protected: isProtected,
        jobId,
      });
    }

    return {
      autoPruneScratch: this.autoPruneScratch,
      disk: {
        availableBytes: storage.availableBytes,
        totalBytes: storage.totalBytes,
        usedBytes: Math.max(0, storage.totalBytes - storage.availableBytes),
        checkedAt: storage.checkedAt,
      },
      mapsBytes,
      mapsCount,
      scratchBytes,
      prunableBytes,
      activeProtectedBytes,
      activeJobCount,
      queuedJobCount,
      directories,
    };
  }
  private async pruneScratchInternal(options: {
    includeFailedCheckpoints?: boolean;
    excludeJobIds?: ReadonlySet<string>;
  } = {}): Promise<{
    prunedBytes: number;
    prunedEntries: number;
    skippedProtected: number;
  }> {
    const activeSet = this.activeOrQueuedJobIds(options.excludeJobIds);
    const keepIds = await this.protectedPreparationStoreIds(activeSet);
    let prunedBytes = 0;
    let prunedEntries = 0;
    let skippedProtected = 0;

    // 1. Prune unused `.osm-preparation` store entries (NEVER deletes locked or pinned entries).
    for (const root of await this.resolveScratchStoreRoots()) {
      const store = new PreparationStore(root);
      const res = await store.pruneUnused({ keepIds });
      prunedBytes += res.prunedBytes;
      prunedEntries += res.prunedEntries;
      skippedProtected += res.skippedProtected;
    }

    // 2. Prune finished or orphaned `<jobId>.work` directories (NEVER touches running/queued/cancelling jobs!).
    const dirNames = await readdir(this.directory).catch(() => []);
    for (const name of dirNames) {
      const m = /^([a-f0-9-]{36})\.work$/.exec(name);
      if (!m) continue;
      const jobId = m[1]!;
      if (activeSet.has(jobId)) {
        skippedProtected++;
        continue;
      }
      const job = this.jobs.get(jobId);
      const isStoppedCheckpoint = Boolean(
        job && ["failed", "cancelled"].includes(job.state),
      );
      if (isStoppedCheckpoint && !options.includeFailedCheckpoints) {
        continue;
      }
      const fullPath = resolve(this.directory, name);
      const bytes = await directorySizeBytes(fullPath);
      await rm(fullPath, { recursive: true, force: true });
      if (bytes > 0) {
        prunedBytes += bytes;
        prunedEntries++;
      }
    }

    return { prunedBytes, prunedEntries, skippedProtected };
  }
  /** Prune finished/orphan scratch (when `prune !== false`) and optionally update the persisted `autoPruneScratch` setting. */
  async pruneScratch(options: {
    autoPruneScratch?: boolean;
    includeFailedCheckpoints?: boolean;
    prune?: boolean;
  } = {}): Promise<StoragePruneResponse> {
    if (typeof options.autoPruneScratch === "boolean") {
      this.autoPruneScratch = options.autoPruneScratch;
      await this.saveScratchPolicy();
    }
    const result =
      options.prune === false
        ? { prunedBytes: 0, prunedEntries: 0, skippedProtected: 0 }
        : await this.pruneScratchInternal({
            includeFailedCheckpoints: options.includeFailedCheckpoints === true,
          });
    this.onChange?.(
      options.prune === false ? "scratch-policy" : "scratch-pruned",
      true,
    );
    return {
      ok: true,
      ...result,
      autoPruneScratch: this.autoPruneScratch,
      storage: await this.inspectScratchStorage(),
    };
  }
  /** Queue a Host Console v4 multi-shard or template batch (`world-overview`, `world-ocean`, `world-geometry`, `world-geometry-driving`, `world-nav-driving`, `regional-nav`, `regional-full`). */
  async createBatch(raw: Record<string, unknown>): Promise<{
    batchId: string;
    template: BatchTemplateId;
    scope: string;
    queuedCount: number;
    skippedShards: string[];
    estimatedTotalBytes: number;
    autoPruneScratch: boolean;
    autoUpdateManifest: boolean;
    manifestCollection: string;
    manifestRevision: string;
    canonicalRevision?: string;
    compatibilityTier?: CanonicalCompatibilityTier;
    jobs: PreparationJob[];
  }> {
    if (this.closing) {
      throw new Error("Server is stopping; try again after restart.");
    }
    const template = raw.template as BatchTemplateId;
    const isWorldOcean = template === "world-ocean";
    const activePin = this.getActiveCanonicalPin?.() ?? null;
    const canonicalSha256 = activePin?.content.planet.sha256;
    const cachedList: CachedSourceSummary[] = !isWorldOcean
      ? await verifiedSources(this.sourceDirectory)
      : [];
    const explicitCachedSourceId =
      typeof raw.cachedSourceId === "string" && raw.cachedSourceId.trim()
        ? raw.cachedSourceId.trim()
        : undefined;
    const explicitCachedSource = explicitCachedSourceId
      ? cachedList.find((s) => s.id === explicitCachedSourceId)
      : undefined;
    if (explicitCachedSourceId && !explicitCachedSource) {
      throw new Error(
        `Verified cached PBF source not found: ${raw.cachedSourceId}`,
      );
    }

    let defaultCachedSource: CachedSourceSummary | undefined =
      explicitCachedSource;
    if (!isWorldOcean && !defaultCachedSource && cachedList.length > 0) {
      if (template === "world-overview") {
        if (raw.useNaturalEarth !== true) {
          defaultCachedSource =
            (canonicalSha256
              ? cachedList.find(
                  (s) => s.kind === "planet" && s.sha256 === canonicalSha256,
                )
              : undefined) ?? cachedList.find((s) => s.kind === "planet");
        }
      } else {
        const requestedContinents = new Set<ContinentId>();
        if (Array.isArray(raw.shards) && raw.shards.length > 0) {
          for (const s of raw.shards) {
            if (typeof s === "string" && isCanonicalZ5ShardId(s)) {
              const cell = getZ5LandCell(s);
              if (cell) requestedContinents.add(cell.continent);
            }
          }
        } else {
          const scopeCandidate = raw.continent ?? raw.scope;
          if (isValidContinentId(scopeCandidate)) {
            requestedContinents.add(scopeCandidate);
          }
        }
        if (requestedContinents.size === 1) {
          const [onlyContinent] = requestedContinents;
          defaultCachedSource = selectCachedSourceForContinent(
            onlyContinent!,
            cachedList,
            canonicalSha256,
          );
        } else {
          defaultCachedSource =
            (canonicalSha256
              ? cachedList.find(
                  (s) => s.kind === "planet" && s.sha256 === canonicalSha256,
                )
              : undefined) ?? cachedList.find((s) => s.kind === "planet");
        }
      }
    }

    const useNaturalEarth =
      template === "world-overview" &&
      (raw.useNaturalEarth === true || !defaultCachedSource);

    if (
      !useNaturalEarth &&
      !isWorldOcean &&
      cachedList.length === 0 &&
      !this.source
    ) {
      throw new Error(
        "No verified local OSM PBF source found. Download or register a Planet/Regional PBF in Source files first.",
      );
    }

    const includeOcean = isWorldOcean || raw.includeOcean === true;
    const ocean = includeOcean
      ? await configuredOcean().catch((err) => {
          if (isWorldOcean) {
            throw new Error(
              err instanceof Error
                ? err.message
                : "Configured ocean source is invalid.",
            );
          }
          return undefined;
        })
      : undefined;
    if (isWorldOcean && !ocean) {
      throw new Error(
        "Ocean & Coastlines basemap requires ATLAS_OCEAN_SOURCE to be configured on this server.",
      );
    }
    if (includeOcean && !ocean) {
      throw new Error(
        "Ocean sea-fill was requested, but no ocean source is configured on this server.",
      );
    }

    const overrides =
      raw.overrides && typeof raw.overrides === "object"
        ? (raw.overrides as BatchOverrides)
        : undefined;
    const existingShards = new Set<string>();
    for (const job of this.jobs.values()) {
      const jobShard = job.shard ?? job.manifest?.shard;
      if (
        jobShard &&
        ["ready", "queued", "running"].includes(job.state) &&
        job.served !== false &&
        jobSatisfiesBatchTemplate(job, template, overrides)
      ) {
        existingShards.add(jobShard);
      }
    }

    const initialSnapshot = isWorldOcean
      ? ocean!.sha256
      : (defaultCachedSource?.sha256 ??
        cachedList[0]?.sha256 ??
        this.source?.snapshot ??
        "0".repeat(64));
    const plan = buildBatchPlan({
      template,
      scope: raw.scope as any,
      continent: raw.continent as any,
      shards: Array.isArray(raw.shards) ? (raw.shards as string[]) : undefined,
      polygon: Array.isArray(raw.polygon)
        ? (raw.polygon as [number, number][])
        : undefined,
      name: typeof raw.name === "string" ? raw.name : undefined,
      snapshot: initialSnapshot,
      activeCanonicalPin:
        !isWorldOcean && !useNaturalEarth ? activePin : undefined,
      ...(ocean ? { ocean: { sha256: ocean.sha256 } } : {}),
      includeOcean,
      autoPruneScratch:
        typeof raw.autoPruneScratch === "boolean"
          ? raw.autoPruneScratch
          : this.autoPruneScratch,
      autoUpdateManifest:
        typeof raw.autoUpdateManifest === "boolean"
          ? raw.autoUpdateManifest
          : true,
      manifestCollection:
        typeof raw.manifestCollection === "string"
          ? raw.manifestCollection
          : undefined,
      manifestRevision:
        typeof raw.manifestRevision === "string"
          ? raw.manifestRevision
          : undefined,
      skipExistingShards:
        typeof raw.skipExistingShards === "boolean"
          ? raw.skipExistingShards
          : true,
      existingShards,
      useNaturalEarth,
      overrides,
    });

    // Resolve a covering cached PBF source per item BEFORE disk admission or queueing.
    // Never silently grab an unrelated continent's PBF for a shard outside its coverage.
    const itemSources: Array<CachedSourceSummary | undefined> = [];
    for (const item of plan.items) {
      if (item.naturalEarth || item.oceanBasemap) {
        itemSources.push(undefined);
        continue;
      }
      if (explicitCachedSource) {
        itemSources.push(explicitCachedSource);
        continue;
      }
      if (cachedList.length === 0) {
        itemSources.push(undefined);
        continue;
      }
      if (item.shard && isCanonicalZ5ShardId(item.shard)) {
        const resolved = selectCachedSourceForShard(
          item.shard,
          cachedList,
          canonicalSha256,
        );
        if (!resolved.source) {
          if (resolved.missingContinent) {
            const label = continentLabelFor(resolved.missingContinent);
            throw new Error(
              `No locally cached OSM PBF covers ${label} (needed for shard ${item.shard}). Download the ${label} or Planet PBF in Source files first.`,
            );
          }
          throw new Error(
            `No locally cached OSM PBF covers shard ${item.shard}. Download a Planet PBF in Source files first.`,
          );
        }
        itemSources.push(resolved.source);
      } else {
        const fallback =
          defaultCachedSource ??
          (canonicalSha256
            ? cachedList.find((s) => s.sha256 === canonicalSha256)
            : undefined) ??
          cachedList.find((s) => s.kind === "planet") ??
          cachedList.find((s) => s.kind === "regional") ??
          cachedList[0];
        if (!fallback) {
          throw new Error(
            "No verified local OSM PBF source found. Download or register a Planet/Regional PBF in Source files first.",
          );
        }
        itemSources.push(fallback);
      }
    }

    // Ensure each item's selection snapshot matches its resolved cached PBF source.
    for (let idx = 0; idx < plan.items.length; idx++) {
      const src = itemSources[idx];
      if (src && plan.items[idx]!.selection.snapshot !== src.sha256) {
        plan.items[idx]!.selection = {
          ...plan.items[idx]!.selection,
          snapshot: src.sha256,
        };
      }
    }

    const batchId = crypto.randomUUID();
    const allowStorageRisk = raw.allowStorageRisk === true;
    const uniqueSources = [
      ...new Map(
        itemSources
          .filter((s): s is CachedSourceSummary => Boolean(s))
          .map((s) => [s.id, s]),
      ).values(),
    ];
    const primarySource =
      uniqueSources.length === 1
        ? uniqueSources[0]
        : (defaultCachedSource ?? uniqueSources[0]);
    const compatibility =
      !isWorldOcean && !useNaturalEarth && primarySource
        ? classifySourceCompatibility(primarySource.sha256, activePin)
        : undefined;
    const canonicalRevision =
      compatibility?.revision ??
      (typeof raw.canonicalRevision === "string" && raw.canonicalRevision.trim()
        ? raw.canonicalRevision.trim()
        : undefined);
    const compatibilityTier: CanonicalCompatibilityTier | undefined =
      compatibility?.tier ??
      (raw.compatibilityTier === "canonical-monthly" ||
      raw.compatibilityTier === "regional-extract" ||
      raw.compatibilityTier === "unpinned"
        ? raw.compatibilityTier
        : undefined);
    const explicitManifestRev =
      typeof raw.manifestRevision === "string" && raw.manifestRevision.trim()
        ? raw.manifestRevision.trim()
        : undefined;
    const manifestRevision =
      explicitManifestRev ??
      (compatibilityTier === "canonical-monthly" && canonicalRevision
        ? canonicalRevision
        : plan.manifestRevision);

    // Upfront aggregate batch storage admission: check total output + peak scratch + floor ONCE
    // before calling this.create() so shard #1 never re-throws an inflated warning or half-queues a batch.
    if (plan.items.length > 0) {
      const batchSpaceItems = plan.items.map((item, idx) => {
        if (item.shard && isCanonicalZ5ShardId(item.shard)) {
          const est = estimateShardAllowance(item.shard, item.selection);
          return {
            outputBytes: est.outputBytes,
            scratchBytes: est.scratchBytes,
          };
        }
        if (item.naturalEarth) {
          return {
            outputBytes: item.estimatedBytes,
            scratchBytes: WORLD_WORKSPACE_ALLOWANCE,
          };
        }
        if (item.oceanBasemap) {
          const total = oceanBasemapWorkspaceAllowance(item.oceanBasemap);
          return {
            outputBytes: item.estimatedBytes,
            scratchBytes: Math.max(
              0,
              total - BUILD_DISK_FLOOR - item.estimatedBytes,
            ),
          };
        }
        const itemSource = itemSources[idx];
        const itemPartitioned =
          !!itemSource && !!planCachedBuild(item.selection).partitioned;
        const itemNeeded = hostPreparationSpace(item.selection.maxBytes, {
          cached: !!itemSource,
          partitioned: itemPartitioned,
          selection: item.selection,
          estimateSource: itemSource
            ? {
                kind: itemSource.kind === "planet" ? "planet" : "regional",
                bytes: itemSource.bytes,
                bounds: sourceBoundsForKind(itemSource.kind),
              }
            : undefined,
          atlasBytes: this.sourcePath ? Bun.file(this.sourcePath).size : 0,
        });
        return {
          outputBytes: item.estimatedBytes,
          scratchBytes: Math.max(
            0,
            itemNeeded - BUILD_DISK_FLOOR - item.estimatedBytes,
          ),
        };
      });
      const batchEst = batchPreparationSpace(
        batchSpaceItems,
        plan.autoPruneScratch,
      );
      const disk = await this.readDisk(this.directory);
      checkStorageEstimate(
        batchEst.estimatedBytes,
        disk.availableBytes,
        allowStorageRisk,
        batchEst,
      );
    }

    const jobs: PreparationJob[] = [];
    for (let idx = 0; idx < plan.items.length; idx++) {
      const item = plan.items[idx]!;
      const itemSource = itemSources[idx];
      const itemCompat =
        !item.naturalEarth && !item.oceanBasemap && itemSource
          ? classifySourceCompatibility(itemSource.sha256, activePin)
          : compatibility;
      const itemCanonicalRev = itemCompat?.revision ?? canonicalRevision;
      const itemCompatTier = itemCompat?.tier ?? compatibilityTier;
      const itemBatchMeta: BatchJobMetadata = {
        batchId,
        template: plan.template,
        autoPruneScratch: plan.autoPruneScratch,
        autoUpdateManifest: plan.autoUpdateManifest,
        manifestCollection: plan.manifestCollection,
        manifestRevision,
        ...(itemCanonicalRev ? { canonicalRevision: itemCanonicalRev } : {}),
        ...(itemCompatTier ? { compatibilityTier: itemCompatTier } : {}),
      };
      const payload: Record<string, unknown> = {
        ...item.selection,
        ...(item.shard ? { shard: item.shard } : {}),
        ...(item.naturalEarth ? { naturalEarth: true } : {}),
        ...(item.oceanBasemap ? { oceanBasemap: item.oceanBasemap } : {}),
        ...(!item.naturalEarth && !item.oceanBasemap && itemSource
          ? { cachedSourceId: itemSource.id }
          : {}),
        allowStorageRisk: true,
        batchMeta: itemBatchMeta,
        autoPruneScratch: plan.autoPruneScratch,
      };
      const queued = await this.create(payload);
      jobs.push(queued);
    }

    return {
      batchId,
      template: plan.template,
      scope: plan.scope,
      queuedCount: jobs.length,
      skippedShards: plan.skippedShards,
      estimatedTotalBytes: plan.estimatedTotalBytes,
      autoPruneScratch: plan.autoPruneScratch,
      autoUpdateManifest: plan.autoUpdateManifest,
      manifestCollection: plan.manifestCollection,
      manifestRevision,
      ...(canonicalRevision ? { canonicalRevision } : {}),
      ...(compatibilityTier ? { compatibilityTier } : {}),
      jobs,
    };
  }
  async handle(request: Request, remoteAddress?: string) {
    const url = new URL(request.url),
      json = (value: unknown, status = 200) =>
        Response.json(value, {
          status,
          headers: { "Cache-Control": "no-store" },
        });
    if (!this.access(request, remoteAddress))
      return unauthorizedResponse(
        this.access,
        request,
        remoteAddress,
        ADMIN_DENIED,
        true,
      );
    if (url.pathname === "/admin/storage/scratch") {
      if (request.method !== "GET") return json({ error: "Use GET" }, 405);
      return json(await this.inspectScratchStorage());
    }
    if (url.pathname === "/admin/storage/prune-scratch") {
      if (request.method !== "POST") return json({ error: "Use POST" }, 405);
      if (!isSameOriginMutation(this.access, request))
        return json({ error: "Same-origin request required" }, 403);
      let body: Record<string, unknown> = {};
      try {
        const raw = await request.text();
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return json({ error: "Invalid JSON body" }, 400);
          }
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      return json(
        await this.pruneScratch({
          autoPruneScratch:
            typeof body.autoPruneScratch === "boolean"
              ? body.autoPruneScratch
              : undefined,
          includeFailedCheckpoints: body.includeFailedCheckpoints === true,
          prune: typeof body.prune === "boolean" ? body.prune : true,
        }),
      );
    }
    if (
      request.method === "GET" &&
      url.pathname === "/admin/preparations/work-storage"
    )
      return json(await this.workStorage.status());
    if (request.method === "GET" && url.pathname === "/admin/preparations")
      return json({
        storage: await readStorage(this.directory).catch(() => ({
          error: "Server disk information is unavailable.",
        })),
        workStorage: await this.workStorage.settings(),
        source: this.source ?? null,
        sourceBytes: this.sourcePath ? Bun.file(this.sourcePath).size : 0,
        available: this.source ? availability(this.source) : null,
        atlasSources: this.catalog().map((map) => ({
          id: map.id,
          manifest: map.manifest,
          available: availability(map.manifest!),
          bytes: map.bytes,
        })),
        globalSource: {
          ...WORLD_SOURCE,
          ready: hasPbfCompilerTools(),
        },
        oceanSource: await configuredOcean()
          .then((v) =>
            v && Bun.which("ogr2ogr")
              ? { url: v.url, sha256: v.sha256, bytes: v.bytes }
              : null,
          )
          .catch(() => null),
        routingCompiler: {
          authority: "osm-pbf-sha256",
          contract: OSM_ROUTING_CONTRACT,
          codec: "rcl4",
        },
        lanes: {
          fast: this.fastConcurrency,
          heavy: this.heavyConcurrency,
        },
        activeCanonicalSnapshot: this.getActiveCanonicalPin?.() ?? null,
        cachedSources: await verifiedSources(this.sourceDirectory),
        jobs: await Promise.all(
          [...this.jobs.values()]
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .map(async (job) => {
              const [checkpointParking, archiveMeta] = await Promise.all([
                readParking(resolve(this.directory, `${job.id}.work`)),
                this.readArchiveMeta(job),
              ]);
              return {
                ...job,
                checkpointParking,
                ...(archiveMeta ? { archiveMeta } : {}),
              };
            }),
        ),
      });
    if (request.method !== "POST") return json({ error: "Use POST" }, 405);
    if (url.pathname === "/admin/preparations/image") {
      if (
        !isSameOriginMutation(this.access, request) ||
        !request.headers.get("Content-Type")?.startsWith("multipart/form-data;")
      )
        return json({ error: "Same-origin image upload required" }, 403);
      try {
        const bytes = await limitedBody(request, IMAGE_MAX_BYTES + 16384);
        const form = await new Response(bytes, {
          headers: { "Content-Type": request.headers.get("Content-Type")! },
        }).formData();
        const file = form.get("image"),
          recipe = form.get("placement");
        if (
          !(file instanceof File) ||
          typeof recipe !== "string" ||
          recipe.length > 8192
        )
          throw new Error("Provide image and placement fields");
        const placement = JSON.parse(recipe);
        return json(
          await this.createImage(
            new Uint8Array(await file.arrayBuffer()),
            placement,
            placement.allowStorageRisk ?? false,
          ),
          202,
        );
      } catch (e) {
        if (e instanceof StorageWarning)
          return json(
            { error: e.message, storageWarning: e.storageWarning },
            409,
          );
        return json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    }

    const contentType =
      request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ??
      "";
    if (
      !isSameOriginMutation(this.access, request) ||
      contentType !== "application/json"
    )
      return json({ error: "Same-origin JSON request required" }, 403);
    try {
      const raw = await request.text();
      const maxLen =
        url.pathname === "/admin/preparations/batch" ? 256 * 1024 : 16384;
      if (new TextEncoder().encode(raw).length > maxLen)
        return json({ error: "Request too large" }, 413);
      if (url.pathname === "/admin/preparations/batch") {
        return json(await this.createBatch(JSON.parse(raw)), 202);
      }
      if (url.pathname === "/admin/preparations/work-storage/test") {
        const b = JSON.parse(raw);
        return json(await this.workStorage.test(b.path, b.label));
      }
      if (url.pathname === "/admin/preparations/work-storage") {
        await this.workStorage.save(JSON.parse(raw));
        this.onChange?.("work-storage", true);
        return json(await this.workStorage.status());
      }
      const match = url.pathname.match(
        /^\/admin\/preparations\/([a-f0-9-]{36})\/(cancel|resume|delete)$/,
      );
      if (match)
        return json(
          await (match[2] === "resume"
            ? this.resume(match[1]!, JSON.parse(raw).allowStorageRisk ?? false)
            : match[2] === "delete"
              ? this.delete(match[1]!)
              : this.cancel(match[1]!)),
        );
      if (url.pathname === "/admin/preparations/composition")
        return json(await this.createComposition(JSON.parse(raw)), 202);
      if (url.pathname === "/admin/preparations/raster-plan")
        return json(await this.planRasters(JSON.parse(raw)));
      if (url.pathname === "/admin/preparations/raster")
        return json(await this.createRasters(JSON.parse(raw)), 202);
      if (url.pathname === "/admin/preparations/capabilities-plan") {
        const { source, donor, download, ...plan } =
          await this.planCapabilities(JSON.parse(raw));
        return json(plan);
      }
      if (url.pathname === "/admin/preparations/capabilities")
        return json(await this.createCapabilities(JSON.parse(raw)), 202);
      if (url.pathname === "/admin/preparations/serve") {
        const b = JSON.parse(raw);
        return json(await this.setServed(b.id, b.served));
      }
      if (url.pathname === "/admin/preparations/amend-plan")
        return json(await this.planAmendment(JSON.parse(raw)));
      if (url.pathname === "/admin/preparations/amend")
        return json(await this.createAmendment(JSON.parse(raw)), 202);
      if (url.pathname === "/admin/preparations/source-plan")
        return json(await this.sources.plan(JSON.parse(raw)));
      if (url.pathname !== "/admin/preparations")
        return json({ error: "Not found" }, 404);
      return json(await this.create(JSON.parse(raw)), 202);
    } catch (e) {
      if (e instanceof StorageWarning)
        return json(
          { error: e.message, storageWarning: e.storageWarning },
          409,
        );
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
  async close() {
    this.closing = true;
    clearTimeout(this.retryTimer);
    await this.dispatching;
    // Flush any pending debounced progress writes before stopping workers.
    for (const [id, timer] of this.persistTimers) {
      clearTimeout(timer);
      const job = this.jobs.get(id);
      if (job && job.state !== "deleting") void this.persist(job);
    }
    this.persistTimers.clear();
    const activeIds = [...this.activeWorkers.keys()];
    await Promise.all(activeIds.map((id) => this.cancel(id).catch(() => {})));
    await Promise.all(
      [...this.activeWorkers.values()].map((a) => a.worker.exited),
    );
    await Promise.all([...this.settlingPromises]);
    await this.writes;
  }
}
