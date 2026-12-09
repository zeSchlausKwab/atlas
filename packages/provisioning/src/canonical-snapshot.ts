/**
 * Monthly Canonical PBF Basecase compatibility classification and local source
 * resolution (`kind:30066` -> `z5` canonical builds).
 *
 * Classifies whether a PBF build source matches the active monthly canonical
 * Planet PBF announcement (cross-builder deterministic Merkle roots) or is a
 * regional/unpinned extract (still visually composable on the z5 grid).
 */

import {
  normalizeSnapshotAnnouncement,
  type SnapshotAnnouncementContent,
  type VerifiedSnapshotAnnouncement,
} from "../../format/src/snapshot-announcement";

export type CanonicalCompatibilityTier =
  | "canonical-monthly"
  | "regional-extract"
  | "unpinned";

export const CANONICAL_COMPATIBILITY_TIERS: readonly CanonicalCompatibilityTier[] =
  ["canonical-monthly", "regional-extract", "unpinned"] as const;

export interface CanonicalCompatibilityReport {
  tier: CanonicalCompatibilityTier;
  revision?: string;
  expectedSha256?: string;
  actualSha256?: string;
  reason: string;
  crossBuilderDeterministic: boolean;
  visualComposable: boolean;
}

export interface LocalPbfSourceCandidate {
  sha256: string;
  bytes?: number;
  name?: string;
}

export interface ResolvedBasecaseSnapshot {
  snapshot?: string;
  compatibility: CanonicalCompatibilityReport;
  canonicalCached: boolean;
}

const SHA256_ANY_CASE_RE = /^[a-f0-9]{64}$/i;

export function isCanonicalCompatibilityTier(
  value: unknown,
): value is CanonicalCompatibilityTier {
  return (
    typeof value === "string" &&
    (CANONICAL_COMPATIBILITY_TIERS as readonly string[]).includes(value)
  );
}

function extractAnnouncementContent(
  activePin?: VerifiedSnapshotAnnouncement | SnapshotAnnouncementContent | null,
): SnapshotAnnouncementContent | null {
  if (!activePin) return null;
  const raw =
    "content" in activePin &&
    activePin.content &&
    typeof activePin.content === "object"
      ? activePin.content
      : activePin;
  return normalizeSnapshotAnnouncement(raw);
}

function normalizeSnapshotToken(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return SHA256_ANY_CASE_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/**
 * Classify a PBF source SHA-256 against an optional active `kind:30066`
 * monthly canonical snapshot announcement.
 */
export function classifySourceCompatibility(
  actualSha256: string | undefined,
  activePin?: VerifiedSnapshotAnnouncement | SnapshotAnnouncementContent | null,
): CanonicalCompatibilityReport {
  const pin = extractAnnouncementContent(activePin);
  const actual = normalizeSnapshotToken(actualSha256);

  if (!pin) {
    return {
      tier: "unpinned",
      ...(actual !== undefined ? { actualSha256: actual } : {}),
      reason:
        actual !== undefined
          ? "No monthly canonical PBF basecase is pinned; tiles remain visually composable, but cross-builder Merkle roots are unpinned."
          : "No monthly canonical PBF basecase is pinned and no source SHA-256 was provided.",
      crossBuilderDeterministic: false,
      visualComposable: true,
    };
  }

  const expected = pin.planet.sha256;
  if (actual === undefined) {
    return {
      tier: "unpinned",
      revision: pin.revision,
      expectedSha256: expected,
      reason: `No PBF source SHA-256 provided; canonical monthly basecase ${pin.revision} (${expected.slice(0, 12)}…) is not cached or selected.`,
      crossBuilderDeterministic: false,
      visualComposable: true,
    };
  }

  if (actual === expected) {
    return {
      tier: "canonical-monthly",
      revision: pin.revision,
      expectedSha256: expected,
      actualSha256: actual,
      reason: `Source SHA-256 matches canonical monthly basecase ${pin.revision}; independent builders produce identical v4 family Merkle roots.`,
      crossBuilderDeterministic: true,
      visualComposable: true,
    };
  }

  return {
    tier: "regional-extract",
    revision: pin.revision,
    expectedSha256: expected,
    actualSha256: actual,
    reason: `Source SHA-256 differs from canonical monthly basecase ${pin.revision}; output is visually composable on the z5 grid, but family Merkle roots and border seams differ from canonical builders.`,
    crossBuilderDeterministic: false,
    visualComposable: true,
  };
}

/**
 * Resolve the effective PBF source snapshot for a build:
 * 1. Honor an explicit caller-selected `explicitSnapshot` if provided.
 * 2. Otherwise, when an `activePin` is set and cached in `localSources`, prefer
 *    the cached canonical monthly PBF over any other cached extract.
 * 3. Otherwise, fall back to the largest cached local PBF source (if any) and
 *    report its compatibility tier honestly (`"regional-extract"` when a pin is
 *    active, `"unpinned"` otherwise).
 */
export function resolveBasecaseSnapshot(
  localSources: ReadonlyArray<LocalPbfSourceCandidate>,
  activePin?: VerifiedSnapshotAnnouncement | SnapshotAnnouncementContent | null,
  explicitSnapshot?: string,
): ResolvedBasecaseSnapshot {
  const pin = extractAnnouncementContent(activePin);
  const normalizedLocal: Array<{
    sha256: string;
    bytes: number;
    index: number;
  }> = [];

  for (let i = 0; i < localSources.length; i++) {
    const src = localSources[i];
    if (!src || typeof src.sha256 !== "string") continue;
    const trimmed = src.sha256.trim();
    if (!SHA256_ANY_CASE_RE.test(trimmed)) continue;
    const bytes =
      typeof src.bytes === "number" &&
      Number.isFinite(src.bytes) &&
      src.bytes > 0
        ? src.bytes
        : 0;
    normalizedLocal.push({
      sha256: trimmed.toLowerCase(),
      bytes,
      index: i,
    });
  }

  const canonicalMatch = pin
    ? normalizedLocal.find((s) => s.sha256 === pin.planet.sha256)
    : undefined;
  const canonicalCached = Boolean(canonicalMatch);
  const explicit = normalizeSnapshotToken(explicitSnapshot);

  if (explicit !== undefined) {
    return {
      snapshot: explicit,
      compatibility: classifySourceCompatibility(explicit, pin),
      canonicalCached,
    };
  }

  if (canonicalMatch !== undefined) {
    return {
      snapshot: canonicalMatch.sha256,
      compatibility: classifySourceCompatibility(canonicalMatch.sha256, pin),
      canonicalCached: true,
    };
  }

  if (normalizedLocal.length > 0) {
    let best = normalizedLocal[0]!;
    for (let i = 1; i < normalizedLocal.length; i++) {
      const candidate = normalizedLocal[i]!;
      if (candidate.bytes > best.bytes) {
        best = candidate;
      }
    }
    return {
      snapshot: best.sha256,
      compatibility: classifySourceCompatibility(best.sha256, pin),
      canonicalCached: false,
    };
  }

  return {
    compatibility: classifySourceCompatibility(undefined, pin),
    canonicalCached: false,
  };
}
