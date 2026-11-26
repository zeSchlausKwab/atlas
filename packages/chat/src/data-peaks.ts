import type { FeatureCollection } from "geojson";
import { project, type Peak } from "../../format/src/index";
import { peakSummary } from "../../format/src/peaks";
import type { AtlasReader } from "../../format/src/reader";
import { meters, normalize } from "../../geocoding/src/model";
import type { GeometryResults } from "./geometry";

const DEDUP_METERS = 5;
const CELL_CONCURRENCY = 6;
const BOUNDED_MAX_CELLS = 64;
const MAX_COLLECTED_PEAKS = 1_000_000;
const textDecoder = new TextDecoder();

export interface QueryPeaksInput {
  bounds?: [number, number, number, number];
  minElevation?: number;
  limit?: number;
}

function isFatalPeakError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (error.message.includes("Integrity check failed")) return true;
  if (error.message.includes("Invalid ")) return true;
  if (error.message.includes("Package changed")) return true;
  if (error.message.includes("exceeds its record budget")) return true;
  if (error.message.includes("too many cells")) return true;
  return false;
}

function boundsOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function pointInBounds(
  coord: readonly [number, number],
  bounds: readonly [number, number, number, number],
): boolean {
  return (
    coord[0] >= bounds[0] &&
    coord[0] <= bounds[2] &&
    coord[1] >= bounds[1] &&
    coord[1] <= bounds[3]
  );
}

function validateBounds(bounds: unknown): [number, number, number, number] {
  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    !bounds.every((n) => typeof n === "number" && Number.isFinite(n)) ||
    bounds[0] >= bounds[2] ||
    bounds[1] >= bounds[3] ||
    bounds[0] < -180 ||
    bounds[2] > 180 ||
    bounds[1] < -90 ||
    bounds[3] > 90
  )
    throw new Error("Invalid bounds");
  return bounds as [number, number, number, number];
}

function betterPeak(a: Peak | null, b: Peak | null): Peak | null {
  if (!b || b.elevation === null) return a;
  if (!a || a.elevation === null) return b;
  if (b.elevation > a.elevation) return b;
  const aid = a.id ?? "";
  const bid = b.id ?? "";
  if (b.elevation === a.elevation && bid < aid) return b;
  return a;
}

function dedupPeaks(
  items: Array<{ readerIndex: number; peak: Peak }>,
): Peak[] {
  const entries: Array<{ readerIndex: number; peak: Peak }> = [];
  const byId = new Map<string, number>();
  const byKey = new Map<string, number[]>();

  for (const { readerIndex, peak } of items) {
    const existingIdx = peak.id ? byId.get(peak.id) : undefined;
    if (existingIdx !== undefined) {
      const current = entries[existingIdx]!;
      if (current.peak.elevation === null && peak.elevation !== null)
        current.peak = peak;
      continue;
    }
    const normName = normalize(peak.name);
    const key = `${normName}\0${peak.elevation === null ? "null" : peak.elevation}`;
    const bucket = byKey.get(key);
    let duplicateIdx: number | undefined;
    if (bucket && normName) {
      for (const idx of bucket) {
        const entry = entries[idx]!;
        if (
          entry.readerIndex !== readerIndex &&
          meters(entry.peak.coordinates, peak.coordinates) <= DEDUP_METERS
        ) {
          duplicateIdx = idx;
          break;
        }
      }
    }
    if (duplicateIdx !== undefined) {
      if (peak.id) byId.set(peak.id, duplicateIdx);
      continue;
    }
    const idx = entries.length;
    entries.push({ readerIndex, peak });
    if (peak.id) byId.set(peak.id, idx);
    if (normName) {
      if (bucket) bucket.push(idx);
      else byKey.set(key, [idx]);
    }
  }
  return entries.map((e) => e.peak);
}

function peaksFeatureCollection(peaks: Peak[]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: peaks.map((p, idx) => ({
      type: "Feature",
      id: p.id || `peak/${idx}`,
      geometry: { type: "Point", coordinates: p.coordinates },
      properties: {
        id: p.id || `peak/${idx}`,
        name: p.name,
        elevation: p.elevation,
        kind: "peak",
      },
    })),
  };
}

async function readPagedPeaks(
  reader: AtlasReader,
  bounds: [number, number, number, number] | undefined,
  signal: AbortSignal,
  policy: "bounded" | "interactive",
): Promise<Peak[]> {
  signal.throwIfAborted();
  const grid = 256;
  let xmin = 0;
  let xmax = grid - 1;
  let ymin = 0;
  let ymax = grid - 1;
  if (bounds) {
    const nw = project(bounds[0], bounds[3]);
    const se = project(bounds[2], bounds[1]);
    xmin = Math.max(0, Math.min(grid - 1, Math.floor(nw[0] * grid)));
    xmax = Math.max(0, Math.min(grid - 1, Math.floor(se[0] * grid)));
    ymin = Math.max(0, Math.min(grid - 1, Math.floor(nw[1] * grid)));
    ymax = Math.max(0, Math.min(grid - 1, Math.floor(se[1] * grid)));
  }
  const blocks = await reader.spatial(
    "query/peaks-data",
    8,
    xmin,
    xmax,
    ymin,
    ymax,
  );
  signal.throwIfAborted();
  if (policy === "bounded" && blocks.length > BOUNDED_MAX_CELLS)
    throw new Error(
      "Peak query spans too many cells on server; specify smaller bounds or limit: 1 for the overall highest peak.",
    );
  const peaks: Peak[] = [];
  for (let i = 0; i < blocks.length; i += CELL_CONCURRENCY) {
    signal.throwIfAborted();
    const slice = blocks.slice(i, i + CELL_CONCURRENCY);
    const decoded = await Promise.all(
      slice.map(async (b) => {
        const bytes = await reader.block(b.key);
        const values = JSON.parse(textDecoder.decode(bytes));
        if (!Array.isArray(values))
          throw new Error("Invalid peak query block");
        peakSummary(values);
        reader.cache.delete(b.key);
        return values as Peak[];
      }),
    );
    signal.throwIfAborted();
    for (const values of decoded) {
      for (const p of values) {
        if (!bounds || pointInBounds(p.coordinates, bounds)) peaks.push(p);
      }
      if (peaks.length > MAX_COLLECTED_PEAKS)
        throw new Error("Peak query exceeds its record budget");
    }
  }
  return peaks;
}

export async function runQueryPeaksTool(
  readers: AtlasReader[],
  results: GeometryResults,
  input: QueryPeaksInput = {},
  signal: AbortSignal,
  policy: "bounded" | "interactive" = "interactive",
) {
  signal.throwIfAborted();
  const bounds =
    input.bounds !== undefined ? validateBounds(input.bounds) : undefined;
  if (
    input.minElevation !== undefined &&
    (typeof input.minElevation !== "number" ||
      !Number.isFinite(input.minElevation))
  )
    throw new Error("Invalid minElevation");
  const limit = input.limit ?? 1;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new Error("Invalid peak query limit");

  const capableIndices: number[] = [];
  const activeIndices: number[] = [];
  const omitted: string[] = [];

  for (let i = 0; i < readers.length; i++) {
    const reader = readers[i]!;
    const m = reader.index.manifest;
    if (!m.capabilities.includes("peak-query")) {
      omitted.push(m.snapshot);
      continue;
    }
    capableIndices.push(i);
    if (
      reader.options.purposes &&
      !reader.options.purposes.includes("queries")
    ) {
      omitted.push(m.snapshot);
      continue;
    }
    activeIndices.push(i);
  }
  if (!capableIndices.length)
    throw new Error("Selected maps have no peak query data");
  if (!activeIndices.length)
    throw new Error("Data purpose not enabled: queries");

  const targetIndices = bounds
    ? activeIndices.filter((i) =>
        boundsOverlap(readers[i]!.index.manifest.bounds, bounds),
      )
    : activeIndices;

  const baseScope = (count: number) =>
    count > 1
      ? `Recorded peaks across ${count} selected extracts; known numeric elevations only (not a terrain maximum)`
      : "Recorded peaks in this source extract; known numeric elevations only (not a terrain maximum)";

  if (!targetIndices.length) {
    const snapshots = activeIndices.map(
      (i) => readers[i]!.index.manifest.snapshot,
    );
    const saved = results.save(peaksFeatureCollection([]), {
      operation: "query_peaks",
      requestedBounds: bounds ?? null,
      minElevation: input.minElevation ?? null,
      snapshots,
      omittedSources: omitted,
      scope: "retained-source-data",
    });
    return {
      ...saved,
      peak: null,
      peaks: [],
      matched: 0,
      known: 0,
      unknown: 0,
      truncated: false,
      perSource: [],
      snapshots,
      omittedSources: omitted,
      scope: baseScope(activeIndices.length),
      note: "No selected extract overlaps the requested bounds.",
    };
  }

  const summaryOnly =
    !bounds && input.minElevation === undefined && limit === 1;

  if (summaryOnly) {
    const outcomes = await Promise.allSettled(
      targetIndices.map(async (readerIndex) => {
        signal.throwIfAborted();
        const r = readers[readerIndex]!;
        const raw = JSON.parse(textDecoder.decode(await r.block("query/peaks")));
        const summary = peakSummary(raw);
        return {
          readerIndex,
          name: r.index.manifest.name,
          snapshot: r.index.manifest.snapshot,
          peaks: Array.isArray(raw) ? (raw as Peak[]) : null,
          summary,
        };
      }),
    );
    signal.throwIfAborted();

    const unpagedItems: Array<{ readerIndex: number; peak: Peak }> = [];
    const pagedSummaries: Array<{
      peak: Peak | null;
      known: number;
      unknown: number;
    }> = [];
    const perSource: Array<{
      name: string;
      snapshot: string;
      peak: Peak | null;
      known: number;
      unknown: number;
    }> = [];
    const searched: string[] = [];
    let firstError: unknown;

    for (let idx = 0; idx < outcomes.length; idx++) {
      const outcome = outcomes[idx]!;
      const readerIndex = targetIndices[idx]!;
      if (outcome.status === "fulfilled") {
        const v = outcome.value;
        searched.push(v.snapshot);
        perSource.push({
          name: v.name,
          snapshot: v.snapshot,
          peak: v.summary.peak,
          known: v.summary.known,
          unknown: v.summary.unknown,
        });
        if (v.peaks) {
          for (const peak of v.peaks)
            unpagedItems.push({ readerIndex: v.readerIndex, peak });
        } else {
          pagedSummaries.push(v.summary);
        }
      } else {
        if (isFatalPeakError(outcome.reason, signal)) throw outcome.reason;
        omitted.push(readers[readerIndex]!.index.manifest.snapshot);
        if (firstError === undefined) firstError = outcome.reason;
      }
    }
    if (!searched.length) throw firstError;

    const uniqueUnpaged = dedupPeaks(unpagedItems);
    let best: Peak | null = null;
    let known = 0;
    let unknown = 0;
    for (const p of uniqueUnpaged) {
      if (p.elevation !== null) {
        known++;
        best = betterPeak(best, p);
      } else {
        unknown++;
      }
    }
    for (const s of pagedSummaries) {
      best = betterPeak(best, s.peak);
      known += s.known;
      unknown += s.unknown;
    }

    const top = best ? [best] : [];
    const saved = results.save(peaksFeatureCollection(top), {
      operation: "query_peaks",
      requestedBounds: null,
      minElevation: null,
      snapshots: searched,
      omittedSources: omitted,
      scope: "retained-source-data",
    });
    return {
      ...saved,
      peak: best,
      peaks: top,
      matched: known,
      known,
      unknown,
      truncated: known > top.length,
      perSource,
      snapshots: searched,
      omittedSources: omitted,
      scope: baseScope(searched.length),
      note:
        pagedSummaries.length > 0 && searched.length > 1
          ? "Highest peak is exact across all selected extracts; summary known/unknown counts sum per-extract totals when paged extracts overlap. Pass limit > 1 or bounds for deduplicated multi-peak rankings."
          : "Highest recorded peak across all selected extracts, independent of the viewport. Use map_draw or map_view with the result reference to highlight it.",
    };
  }

  const outcomes = await Promise.allSettled(
    targetIndices.map(async (readerIndex) => {
      signal.throwIfAborted();
      const r = readers[readerIndex]!;
      const raw = JSON.parse(textDecoder.decode(await r.block("query/peaks")));
      peakSummary(raw);
      const list: Peak[] = Array.isArray(raw)
        ? bounds
          ? (raw as Peak[]).filter((p) => pointInBounds(p.coordinates, bounds))
          : (raw as Peak[])
        : await readPagedPeaks(r, bounds, signal, policy);
      let sourceBest: Peak | null = null;
      let sourceKnown = 0;
      let sourceUnknown = 0;
      for (const p of list) {
        if (p.elevation !== null) {
          sourceKnown++;
          sourceBest = betterPeak(sourceBest, p);
        } else {
          sourceUnknown++;
        }
      }
      return {
        readerIndex,
        name: r.index.manifest.name,
        snapshot: r.index.manifest.snapshot,
        peaks: list,
        peak: sourceBest,
        known: sourceKnown,
        unknown: sourceUnknown,
      };
    }),
  );
  signal.throwIfAborted();

  const collected: Array<{ readerIndex: number; peak: Peak }> = [];
  const perSource: Array<{
    name: string;
    snapshot: string;
    peak: Peak | null;
    known: number;
    unknown: number;
  }> = [];
  const searched: string[] = [];
  let firstError: unknown;

  for (let idx = 0; idx < outcomes.length; idx++) {
    const outcome = outcomes[idx]!;
    const readerIndex = targetIndices[idx]!;
    if (outcome.status === "fulfilled") {
      const v = outcome.value;
      searched.push(v.snapshot);
      perSource.push({
        name: v.name,
        snapshot: v.snapshot,
        peak: v.peak,
        known: v.known,
        unknown: v.unknown,
      });
      for (const peak of v.peaks)
        collected.push({ readerIndex: v.readerIndex, peak });
    } else {
      if (isFatalPeakError(outcome.reason, signal)) throw outcome.reason;
      omitted.push(readers[readerIndex]!.index.manifest.snapshot);
      if (firstError === undefined) firstError = outcome.reason;
    }
  }
  if (!searched.length) throw firstError;

  const unique = dedupPeaks(collected);
  let known = 0;
  let unknown = 0;
  const eligiblePeaks: Peak[] = [];
  for (const p of unique) {
    if (p.elevation !== null) {
      known++;
      if (input.minElevation === undefined || p.elevation >= input.minElevation)
        eligiblePeaks.push(p);
    } else {
      unknown++;
    }
  }
  eligiblePeaks.sort((a, b) => {
    const diff = b.elevation! - a.elevation!;
    if (diff !== 0) return diff;
    const aid = a.id ?? "";
    const bid = b.id ?? "";
    return aid < bid ? -1 : aid > bid ? 1 : 0;
  });
  const top = eligiblePeaks.slice(0, limit);
  const highest = top[0] ?? null;
  const saved = results.save(peaksFeatureCollection(top), {
    operation: "query_peaks",
    requestedBounds: bounds ?? null,
    minElevation: input.minElevation ?? null,
    snapshots: searched,
    omittedSources: omitted,
    scope: "retained-source-data",
  });
  return {
    ...saved,
    peak: highest,
    peaks: top,
    matched: eligiblePeaks.length,
    known,
    unknown,
    truncated: eligiblePeaks.length > top.length,
    perSource,
    snapshots: searched,
    omittedSources: omitted,
    scope: baseScope(searched.length),
    note: "Deduplicated recorded peaks across selected extracts, ranked by known numeric elevation descending. Use map_draw or map_view with the result reference to highlight them.",
  };
}
