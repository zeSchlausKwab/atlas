import type { Feature, LineString } from "geojson";
import type { ReachScene } from "./reach";
export type Side = "east" | "west";
export function walkStatus(
  scene: ReachScene,
  customer: boolean,
  exitOpen: boolean,
) {
  if (!exitOpen) return "closed";
  switch (scene.walking.access) {
    case "customers":
      return customer ? "available" : "restricted";
    case "yes":
    case "permissive":
    case "designated":
      return "available";
    case "no":
    case "private":
      return "restricted";
    default:
      return "unknown";
  }
}
/** Along-track current is a signed scenario average in m/s along each candidate.
 * Times compare shapes only. Depth, headroom and navigability remain unknown. */
export function waterTimes(
  scene: ReachScene,
  speed: number,
  current: Record<Side, number>,
) {
  if (
    !Number.isFinite(speed) ||
    speed <= 0 ||
    ![current.west, current.east].every(Number.isFinite)
  )
    throw Error("Invalid vessel speed or current");
  const seconds = (side: Side) =>
    speed + current[side] > 0
      ? scene.passages[side].meters / (speed + current[side])
      : null;
  return { west: seconds("west"), east: seconds("east") };
}
export function flowLines(
  lines: Record<Side, LineString>,
  passengers: Record<Side, number>,
): Feature<LineString>[] {
  return (["west", "east"] as const).map((side) => {
    const count = passengers[side];
    if (!Number.isSafeInteger(count) || count < 0)
      throw Error("Invalid passenger count");
    return {
      type: "Feature",
      id: side,
      geometry: lines[side],
      properties: {
        passage: side,
        passengers: count,
        schematic: true,
        unit: "passengers",
        stroke: side === "west" ? "#007686" : "#ad4c25",
        "stroke-width": count / 20,
      },
    };
  });
}
