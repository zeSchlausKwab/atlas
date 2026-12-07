/**
 * Elevation-aware routing cost helpers:
 * - Tobler's Hiking Function (1993) for walking
 * - Power-balance physics grade penalty model for cycling
 * - Mild steep-grade adjustment for driving
 */

import type { AtlasReader } from "../../format/src/reader";
import type { Dem1Grid } from "./codec";
import { haversineMeters, sampleElevation, type ElevationSampleOptions } from "./query";

export type SlopeRoutingMode = "walking" | "cycling" | "driving";

export interface SlopeAdjustedInput {
  mode: SlopeRoutingMode;
  distanceMeters: number;
  elevationDeltaMeters: number;
  /** Optional flat-terrain traversal seconds; if omitted, derived from mode's flat speed. */
  baseSeconds?: number;
}

const MAX_ABS_GRADE = 1.0; // ±100% (45°) clamp for finite traversal times

// Tobler (1993) flat-ground speed: 6 * exp(-3.5 * 0.05) km/h ≈ 5.0367 km/h = 1.3991 m/s
const TOBLER_FLAT_KMH = 6 * Math.exp(-3.5 * 0.05);
export const DEFAULT_FLAT_SPEED_MPS: Readonly<Record<SlopeRoutingMode, number>> = {
  walking: TOBLER_FLAT_KMH / 3.6,
  cycling: 5.0, // 18 km/h
  driving: 13.8889, // 50 km/h
};

function clampGrade(grade: number): number {
  if (!Number.isFinite(grade)) return 0;
  return Math.max(-MAX_ABS_GRADE, Math.min(MAX_ABS_GRADE, grade));
}

/** Tobler's hiking speed in km/h for dimensionless slope `grade = rise / run`. */
export function toblerWalkingSpeedKmh(grade: number): number {
  const g = clampGrade(grade);
  return 6 * Math.exp(-3.5 * Math.abs(g + 0.05));
}

/** Tobler's hiking speed in m/s for dimensionless slope `grade = rise / run`. */
export function toblerWalkingSpeedMps(grade: number): number {
  return toblerWalkingSpeedKmh(grade) / 3.6;
}

/**
 * Multiplicative traversal-time factor relative to flat ground (`grade = 0 -> 1.0`)
 * under Tobler's Hiking Function.
 */
export function toblerSlopeFactor(grade: number): number {
  return TOBLER_FLAT_KMH / toblerWalkingSpeedKmh(grade);
}

// Cycling physics constants (85 kg touring rider + bike, C_rr = 0.006, upright CdA ~ 0.65 -> k_aero = 0.40, P = 160 W)
const CYCLING_MASS_KG = 85;
const GRAVITY = 9.80665;
const CYCLING_CRR = 0.006;
const CYCLING_K_AERO = 0.4;
const CYCLING_POWER_W = 160;
const CYCLING_MIN_SPEED = 0.8; // ~2.9 km/h (pushing bike on extreme >20% climbs)
const CYCLING_MAX_SPEED = 10.5; // ~37.8 km/h safe descending cap

function solveCyclingCubic(grade: number): number {
  const c1 = CYCLING_MASS_KG * GRAVITY * (grade + CYCLING_CRR);
  let lo = 0;
  let hi = Math.max(
    CYCLING_MAX_SPEED,
    c1 < 0 ? Math.sqrt(-c1 / CYCLING_K_AERO) + 2 : 12,
  );
  while (CYCLING_K_AERO * hi * hi * hi + c1 * hi - CYCLING_POWER_W < 0) {
    hi *= 2;
  }
  for (let iter = 0; iter < 40; iter++) {
    const mid = 0.5 * (lo + hi);
    const f = CYCLING_K_AERO * mid * mid * mid + c1 * mid - CYCLING_POWER_W;
    if (f < 0) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const CYCLING_FLAT_SPEED = solveCyclingCubic(0);

/** Steady-state cycling speed in m/s as a function of dimensionless grade `rise / run`. */
export function cyclingSpeedMps(grade: number): number {
  const g = clampGrade(grade);
  if (Math.abs(g) < 1e-9) return CYCLING_FLAT_SPEED;

  // Steep technical descents require braking (slower than gentle -6% coasting).
  if (g < -0.08) {
    const brakingPenalty = Math.max(0.45, 1 - (-g - 0.08) * 1.6);
    return Math.max(CYCLING_MIN_SPEED, CYCLING_MAX_SPEED * brakingPenalty);
  }

  const v = solveCyclingCubic(g);
  return Math.max(CYCLING_MIN_SPEED, Math.min(CYCLING_MAX_SPEED, v));
}

/** Multiplicative traversal-time factor relative to flat ground (`grade = 0 -> 1.0`) for cycling. */
export function cyclingSlopeFactor(grade: number): number {
  return CYCLING_FLAT_SPEED / cyclingSpeedMps(grade);
}

/** Mild grade penalty factor for motorized vehicles (steep mountain climbs/descents). */
export function drivingSlopeFactor(grade: number): number {
  const g = Math.abs(clampGrade(grade));
  if (g <= 0.04) return 1.0;
  return 1 + (g - 0.04) * 3.0;
}

/**
 * Compute slope-adjusted traversal time in seconds for a route edge.
 *
 * Accepts either a flat-terrain `baseSeconds` (scaled by the mode's slope factor)
 * or derives flat time directly from `distanceMeters / DEFAULT_FLAT_SPEED_MPS[mode]`.
 */
export function slopeAdjustedSeconds(input: SlopeAdjustedInput): number {
  const { mode, distanceMeters, elevationDeltaMeters } = input;
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) {
    throw new Error(`Invalid distanceMeters: ${distanceMeters}`);
  }
  if (distanceMeters === 0) return input.baseSeconds ?? 0;

  const baseSeconds =
    input.baseSeconds !== undefined
      ? input.baseSeconds
      : distanceMeters / DEFAULT_FLAT_SPEED_MPS[mode];
  if (!Number.isFinite(baseSeconds) || baseSeconds < 0) {
    throw new Error(`Invalid baseSeconds: ${baseSeconds}`);
  }
  if (!Number.isFinite(elevationDeltaMeters)) return baseSeconds;

  const grade = elevationDeltaMeters / distanceMeters;
  let factor: number;
  if (mode === "walking") {
    factor = toblerSlopeFactor(grade);
  } else if (mode === "cycling") {
    factor = cyclingSlopeFactor(grade);
  } else {
    factor = drivingSlopeFactor(grade);
  }
  return baseSeconds * factor;
}

export interface DemEdgeAdjustment {
  distanceMeters: number;
  elevationDeltaMeters: number | null;
  gradePercent: number | null;
  forwardSeconds: number;
  reverseSeconds: number;
}

/**
 * Sample DEM elevations at both endpoints of an edge and compute directional
 * slope-adjusted traversal seconds (forward `a -> b` and reverse `b -> a`).
 */
export async function adjustEdgeSecondsFromDem(
  reader: AtlasReader,
  from: readonly [number, number],
  to: readonly [number, number],
  mode: SlopeRoutingMode,
  options: ElevationSampleOptions & {
    distanceMeters?: number;
    baseSeconds?: number;
  } = {},
): Promise<DemEdgeAdjustment> {
  const distanceMeters =
    options.distanceMeters ?? haversineMeters(from[0], from[1], to[0], to[1]);
  const tileCache = options.tileCache ?? new Map<string, Dem1Grid | null>();
  const sampleOpts: ElevationSampleOptions = { ...options, tileCache };

  const elevA = await sampleElevation(reader, from[0], from[1], sampleOpts);
  const elevB = await sampleElevation(reader, to[0], to[1], sampleOpts);

  if (elevA === null || elevB === null) {
    const fallback =
      options.baseSeconds ?? distanceMeters / DEFAULT_FLAT_SPEED_MPS[mode];
    return {
      distanceMeters,
      elevationDeltaMeters: null,
      gradePercent: null,
      forwardSeconds: fallback,
      reverseSeconds: fallback,
    };
  }

  const dh = elevB - elevA;
  const gradePercent = distanceMeters > 0 ? (dh / distanceMeters) * 100 : 0;
  return {
    distanceMeters,
    elevationDeltaMeters: dh,
    gradePercent,
    forwardSeconds: slopeAdjustedSeconds({
      mode,
      distanceMeters,
      elevationDeltaMeters: dh,
      baseSeconds: options.baseSeconds,
    }),
    reverseSeconds: slopeAdjustedSeconds({
      mode,
      distanceMeters,
      elevationDeltaMeters: -dh,
      baseSeconds: options.baseSeconds,
    }),
  };
}
