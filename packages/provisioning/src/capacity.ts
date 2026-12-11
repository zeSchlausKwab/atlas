import { estimatePreparation, type EstimateSource } from "./estimate";
import type { PackageSelection } from "./selection";
import { isCanonicalZ5ShardId } from "./shards";
import {
  DRIVING_ROUTING_RATIO,
  FULL_ROUTING_RATIO,
  FULL_STACK_RATIO,
  SEARCH_INDEX_RATIO,
  estimateZ5ShardBytes,
} from "./z5-land-mask";
export const MIB = 1024 * 1024;
const GIB = 1024 ** 3;
/** Shared host policy: source downloads, compiler guards and UI use one reserve. */
export const DISK_RESERVE = 10 * GIB;
export const BUILD_STOP_MARGIN = 2 * GIB;
export const BUILD_DISK_FLOOR = DISK_RESERVE + BUILD_STOP_MARGIN;
const CACHED_SCRATCH_ALLOWANCE = 64 * GIB;
/** Budgets are byte counts, not a format or product size cap. */
export function validBudget(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= MIB
  );
}
/** Capacity estimate, not a reservation or a guarantee about PBF expansion. */
export function preparationSpace(outputBytes: number, sourceBytes?: number) {
  return (
    64 * MIB +
    (sourceBytes === undefined
      ? outputBytes * 2
      : sourceBytes * 3 + Math.max(outputBytes, 64 * MIB) * 6)
  );
}
export function capacityBudget(
  availableBytes: number,
  kind: "output" | "source",
  global: boolean,
) {
  const multiplier = kind === "source" ? 3 : global ? 6 : 2;
  return Math.max(
    MIB,
    Math.floor(Math.max(0, availableBytes - 64 * MIB) / multiplier / MIB) * MIB,
  );
}
export interface StorageInfo {
  availableBytes: number;
  totalBytes: number;
  checkedAt: string;
}

/** Regional cached builds retain checkpoints and preserve the source-library reserve. */
export function cachedBuildSpace(
  maxBytes: number,
  partitioned = false,
  reusedScratchBytes = 0,
) {
  // Minimum admission allowance; actual expansion is checked throughout every stage.
  if (partitioned)
    return (
      DISK_RESERVE +
      Math.max(0, CACHED_SCRATCH_ALLOWANCE - Math.max(0, reusedScratchBytes)) +
      maxBytes
    );
  return DISK_RESERVE + 4 * GIB + maxBytes * 6;
}

/** Restart headroom, not a whole-build size prediction. Only a stopped partitioned
 * build with a saved extraction qualifies. Its worker verifies checkpoints and
 * monitors free space throughout; maxBytes still caps every output archive. */
export function cachedResumeSpace(
  maxBytes: number,
  partitioned: boolean,
  extractedBytes: number,
) {
  return partitioned && extractedBytes > 0
    ? BUILD_DISK_FLOOR + Math.min(maxBytes, CACHED_SCRATCH_ALLOWANCE)
    : cachedBuildSpace(maxBytes, partitioned);
}

/** Empirically calibrated output size for a canonical `z5/<x>/<y>` shard selection. */
export function estimateSelectionShardBytes(
  shard: string,
  selection: PackageSelection,
): number {
  const geom = estimateZ5ShardBytes(shard, "geometry");
  if (selection.aiScene || (selection.featureKinds?.length ?? 0) > 0) {
    return Math.round(geom * FULL_STACK_RATIO);
  }
  const modes = new Set(selection.profiles ?? []);
  let routingRatio = 0;
  if (modes.has("driving")) routingRatio += DRIVING_ROUTING_RATIO;
  if (modes.has("cycling")) routingRatio += 0.48;
  if (modes.has("walking")) routingRatio += 0.54;
  if (modes.size === 3) routingRatio = FULL_ROUTING_RATIO;
  const searchRatio =
    selection.search || selection.reverse ? SEARCH_INDEX_RATIO : 0;
  return Math.round(geom * (1 + routingRatio + searchRatio));
}

export interface ShardAllowanceEstimate {
  outputBytes: number;
  scratchBytes: number;
  scratchFactor: number;
  reserveBytes: number;
  estimatedBytes: number;
}

/** Single-shard planning allowance shared by `hostPreparationSpace` and batch admission. */
export function estimateShardAllowance(
  shard: string,
  selection: PackageSelection,
): ShardAllowanceEstimate {
  const outputBytes = estimateSelectionShardBytes(shard, selection);
  const isFullStack =
    Boolean(selection.aiScene) || (selection.featureKinds?.length ?? 0) > 0;
  const isNavOrRouting =
    (selection.profiles?.length ?? 0) > 0 ||
    Boolean(selection.search) ||
    Boolean(selection.reverse);
  const scratchFactor = isFullStack ? 2.8 : isNavOrRouting ? 2.4 : 1.8;
  const scratchBytes = Math.max(2 * GIB, Math.round(outputBytes * scratchFactor));
  const reserveBytes = BUILD_DISK_FLOOR;
  return {
    outputBytes,
    scratchBytes,
    scratchFactor,
    reserveBytes,
    estimatedBytes: reserveBytes + outputBytes + scratchBytes,
  };
}

export interface BatchPreparationSpaceEstimate {
  estimatedBytes: number;
  outputBytes: number;
  scratchBytes: number;
  reserveBytes: number;
  shardCount: number;
}

/** Upfront aggregate disk allowance for sequential multi-shard batches. */
export function batchPreparationSpace(
  items: ReadonlyArray<{ outputBytes: number; scratchBytes: number }>,
  autoPruneScratch: boolean,
): BatchPreparationSpaceEstimate {
  let totalOutput = 0;
  let totalScratch = 0;
  let maxScratch = 0;
  for (const item of items) {
    totalOutput += Math.max(0, item.outputBytes);
    const scratch = Math.max(0, item.scratchBytes);
    totalScratch += scratch;
    if (scratch > maxScratch) maxScratch = scratch;
  }
  const peakScratch = autoPruneScratch ? maxScratch : totalScratch;
  const reserveBytes = BUILD_DISK_FLOOR;
  return {
    estimatedBytes: reserveBytes + totalOutput + peakScratch,
    outputBytes: totalOutput,
    scratchBytes: peakScratch,
    reserveBytes,
    shardCount: items.length,
  };
}

/** Host UI has no user-chosen output ceiling; explicit CLI/API ceilings still work. */
export const NO_SIZE_LIMIT = Number.MAX_SAFE_INTEGER;
/** Admission estimate only. The output ceiling must never be treated as predicted bytes. */
export function hostPreparationSpace(
  maxBytes: number,
  input: {
    shard?: string;
    selection?: PackageSelection & { shard?: string };
    estimateSource?: EstimateSource;
    sourceBytes?: number;
    atlasBytes?: number;
    cached?: boolean;
    partitioned?: boolean;
    resume?: boolean;
    extractedBytes?: number;
  },
) {
  if (maxBytes !== NO_SIZE_LIMIT)
    return input.cached
      ? input.resume
        ? cachedResumeSpace(
            maxBytes,
            !!input.partitioned,
            input.extractedBytes ?? 0,
          )
        : cachedBuildSpace(maxBytes, !!input.partitioned)
      : preparationSpace(maxBytes, input.sourceBytes);
  const candidateShard = input.selection?.shard ?? input.shard;
  if (
    input.selection &&
    !input.resume &&
    candidateShard &&
    isCanonicalZ5ShardId(candidateShard)
  ) {
    const est = estimateShardAllowance(candidateShard, input.selection);
    const downloadBytes = input.estimateSource?.download
      ? input.estimateSource.bytes
      : 0;
    return BUILD_DISK_FLOOR + downloadBytes + est.outputBytes + est.scratchBytes;
  }
  if (input.selection && input.estimateSource && !input.resume) {
    const estimate = estimatePreparation(input.selection, input.estimateSource);
    return (
      BUILD_DISK_FLOOR +
      estimate.downloadBytes +
      estimate.output.high +
      estimate.temporary.high
    );
  }
  if (input.cached)
    return (
      BUILD_DISK_FLOOR +
      (input.partitioned
        ? Math.max(
            4 * GIB,
            CACHED_SCRATCH_ALLOWANCE - (input.extractedBytes ?? 0),
          )
        : 4 * GIB)
    );
  if (input.sourceBytes !== undefined)
    return BUILD_DISK_FLOOR + 4 * GIB + input.sourceBytes * 3;
  return 64 * MIB + (input.atlasBytes ?? 0) * 2;
}
export interface StorageWarningBreakdown {
  outputBytes?: number;
  scratchBytes?: number;
  reserveBytes?: number;
  shardCount?: number;
}
export interface StorageWarningInfo extends StorageWarningBreakdown {
  estimatedBytes: number;
  availableBytes: number;
}
export class StorageWarning extends Error {
  readonly storageWarning: StorageWarningInfo;
  constructor(
    estimatedBytes: number,
    availableBytes: number,
    breakdown?: StorageWarningBreakdown,
  ) {
    const parts: string[] = [];
    if (breakdown?.outputBytes !== undefined) {
      parts.push(`${(breakdown.outputBytes / GIB).toFixed(2)} GiB output`);
    }
    if (breakdown?.scratchBytes !== undefined) {
      parts.push(`${(breakdown.scratchBytes / GIB).toFixed(2)} GiB scratch`);
    }
    if (breakdown?.reserveBytes !== undefined) {
      parts.push(`${(breakdown.reserveBytes / GIB).toFixed(2)} GiB reserve`);
    }
    const detail = parts.length ? ` (${parts.join(" + ")})` : "";
    super(
      `This job might exceed available disk space: ${(estimatedBytes / GIB).toFixed(2)} GiB planning allowance${detail}, ${(availableBytes / GIB).toFixed(2)} GiB free. You can start anyway; runtime free-space checks still apply.`,
    );
    this.storageWarning = {
      estimatedBytes,
      availableBytes,
      ...(breakdown?.outputBytes !== undefined
        ? { outputBytes: breakdown.outputBytes }
        : {}),
      ...(breakdown?.scratchBytes !== undefined
        ? { scratchBytes: breakdown.scratchBytes }
        : {}),
      ...(breakdown?.reserveBytes !== undefined
        ? { reserveBytes: breakdown.reserveBytes }
        : {}),
      ...(breakdown?.shardCount !== undefined
        ? { shardCount: breakdown.shardCount }
        : {}),
    };
  }
}
export function checkStorageEstimate(
  estimated: number,
  available: number,
  override: unknown = false,
  breakdown?: StorageWarningBreakdown,
) {
  if (typeof override !== "boolean")
    throw new Error("Invalid storage override");
  if (estimated > available && !override)
    throw new StorageWarning(estimated, available, breakdown);
}
