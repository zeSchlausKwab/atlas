import { booleanPointInPolygon } from "@turf/boolean-point-in-polygon";
import { distance } from "@turf/distance";
import type { Polygon, Position } from "geojson";

export type Point = [number, number];
export const meters = (a: Position, b: Position) =>
  distance(a, b, { units: "meters" });
const orient = (a: Position, b: Position, c: Position) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const interpolate = (a: Position, b: Position, t: number): Point => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
];

function cuts(a: Position, b: Position, c: Position, d: Position) {
  if (
    [0, 1].some(
      (k) =>
        Math.max(a[k], b[k]) < Math.min(c[k], d[k]) ||
        Math.min(a[k], b[k]) > Math.max(c[k], d[k]),
    )
  )
    return [];
  const oa = orient(c, d, a),
    ob = orient(c, d, b),
    oc = orient(a, b, c),
    od = orient(a, b, d);
  if (oa * ob > 0 || oc * od > 0) return [];
  if (oa !== ob) return [oa / (oa - ob)];
  if (oa !== 0) return [];
  const k = Math.abs(b[0] - a[0]) > Math.abs(b[1] - a[1]) ? 0 : 1;
  if (a[k] === b[k]) return [];
  return [c, d].map((p) =>
    Math.max(0, Math.min(1, (p[k] - a[k]) / (b[k] - a[k]))),
  );
}
export function linesCross(a: Position[], b: Position[]) {
  return a
    .slice(1)
    .some((p, i) =>
      b.slice(1).some((q, j) => cuts(a[i], p, b[j], q).length > 0),
    );
}

/** Check every interval cut by a polygon boundary, including holes. A point walker
 * may follow the paving edge. A candidate water passage must stay strictly inside. */
export function insideSegment(
  poly: Polygon,
  a: Position,
  b: Position,
  allowEdge: boolean,
) {
  const inside = (p: Position) =>
    booleanPointInPolygon(p, poly, { ignoreBoundary: !allowEdge });
  if (!inside(a) || !inside(b)) return false;
  const breaks = [0, 1];
  for (const ring of poly.coordinates)
    for (let j = 1; j < ring.length; j++) {
      const hit = cuts(a, b, ring[j - 1], ring[j]);
      if (hit.length && !allowEdge) return false;
      breaks.push(...hit);
    }
  if (!allowEdge) return true;
  breaks.sort((x, y) => x - y);
  return breaks
    .slice(1)
    .every(
      (t, i) =>
        t - breaks[i] < 1e-10 || inside(interpolate(a, b, (t + breaks[i]) / 2)),
    );
}

/** Shortest path on the polygon-vertex visibility graph, in a small local region. */
export function acrossPaving(
  poly: Polygon,
  start: Point,
  end: Point,
): Position[] {
  const vertices = [
    start,
    end,
    ...poly.coordinates.flatMap((r) => r.slice(0, -1)),
  ];
  if (vertices.length > 128)
    throw Error(
      "Pedestrian area exceeds the reach pilot's visibility-graph budget",
    );
  const cost = vertices.map(() => Infinity),
    previous = vertices.map(() => -1),
    done = new Set<number>();
  cost[0] = 0;
  while (true) {
    let u = -1;
    for (let i = 0; i < vertices.length; i++)
      if (
        !done.has(i) &&
        Number.isFinite(cost[i]) &&
        (u < 0 || cost[i] < cost[u])
      )
        u = i;
    if (u < 0) throw Error("No supported crossing of the pedestrian area");
    if (u === 1) break;
    done.add(u);
    for (let v = 0; v < vertices.length; v++) {
      if (done.has(v)) continue;
      const candidate = cost[u] + meters(vertices[u], vertices[v]);
      if (
        candidate < cost[v] &&
        insideSegment(poly, vertices[u], vertices[v], true)
      ) {
        cost[v] = candidate;
        previous[v] = u;
      }
    }
  }
  const path: Position[] = [];
  for (let i = 1; i >= 0; i = previous[i]) path.unshift(vertices[i]);
  return path;
}

export function intervals(rings: Position[][], y: number) {
  const xs: number[] = [];
  for (const ring of rings)
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1],
        b = ring[i];
      if (a[1] > y !== b[1] > y)
        xs.push(interpolate(a, b, (y - a[1]) / (b[1] - a[1]))[0]);
    }
  xs.sort((a, b) => a - b);
  return xs.flatMap((x, i) => (i % 2 ? [] : [[x, xs[i + 1]] as Point]));
}

type Step = { p: Point; cost: number; prev?: Step };
/** Sample transverse sections. Pick connected interior segments on increasing
 * latitudes, forcing the middle section onto the requested side of the island. */
export function passage(
  water: Polygon,
  island: Polygon,
  south: Point,
  north: Point,
  side: "west" | "east",
) {
  const rows = 40;
  let front: Step[] = [{ p: south, cost: 0 }];
  for (let i = 1; i <= rows; i++) {
    const y = interpolate(south, north, i / rows)[1];
    let spans = intervals(water.coordinates, y);
    if (i === rows / 2) {
      const split = intervals(island.coordinates, y);
      if (!split.length) throw Error("The pilot transect misses the island");
      const nearest =
        side === "west"
          ? spans.filter((s) => s[1] <= split[0][0] + 1e-9).at(-1)
          : spans.find((s) => s[0] >= split.at(-1)![1] - 1e-9);
      spans = nearest ? [nearest] : [];
    }
    const candidates =
      i === rows
        ? [north]
        : spans.flatMap(([lo, hi]) =>
            [0.25, 0.5, 0.75].map((t) => [lo + (hi - lo) * t, y] as Point),
          );
    const next: Step[] = [];
    for (const p of candidates) {
      let best: Step | undefined;
      for (const step of front) {
        const cost = step.cost + meters(step.p, p);
        if (
          (!best || cost < best.cost) &&
          insideSegment(water, step.p, p, false)
        )
          best = { p, cost, prev: step };
      }
      if (best) next.push(best);
    }
    front = next;
  }
  if (!front.length)
    throw Error(
      "No continuous " +
        side +
        " passage found within the reach sampling budget",
    );
  const path: Point[] = [];
  for (let step: Step | undefined = front[0]; step; step = step.prev)
    path.unshift(step.p);
  return path;
}
