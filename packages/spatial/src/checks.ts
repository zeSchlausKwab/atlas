import type { FeatureCollection } from "geojson";
import { polygon, validBounds, type Bounds } from "./index";
import { checkpoint } from "./construction";
import { ensureSpatialWasm } from "./wasm";

/** Checks are measured against retained geometry via Rust/WASM, never a claim of real-world coverage. */
export async function checkPolygons(
  source: FeatureCollection,
  options: { disjoint?: boolean; bounds?: Bounds; toleranceM2?: number },
  mask: FeatureCollection | undefined,
  signal: AbortSignal,
  progress?: (s: string) => void,
) {
  const tick = checkpoint(signal, progress),
    toleranceM2 = options.toleranceM2 ?? 0.1;
  if (!Number.isFinite(toleranceM2) || toleranceM2 < 0)
    throw new Error("Invalid area tolerance");
  if (options.bounds) validBounds(options.bounds);
  if (
    source.features.some((f) => !polygon(f)) ||
    mask?.features.some((f) => !polygon(f))
  )
    throw new Error("Polygon checks require polygon results");

  await tick(`Checking ${source.features.length} polygons`);
  const wasm = await ensureSpatialWasm();
  const report = JSON.parse(
    wasm.check_polygons_batch(
      JSON.stringify(source.features.map((f) => f.geometry)),
      Boolean(options.disjoint),
      options.bounds ? JSON.stringify(options.bounds) : "null",
      mask ? JSON.stringify(mask.features.map((f) => f.geometry)) : "null",
      toleranceM2,
    ),
  ) as {
    passed: boolean;
    polygonCount: number;
    areaM2: number;
    invalid: number;
    overlapsM2: number | null;
    outsideBoundsM2: number | null;
    excludedOverlapM2: number | null;
    toleranceM2: number;
    empty: boolean;
  };
  signal.throwIfAborted();
  return {
    ...report,
    notes: [
      "Checks apply only to supplied retained geometry. Area is summed over features; overlap is pairwise. Validity checks ring structure, not every possible topology defect. Unrequested checks are null.",
    ],
  };
}
