import type {
  Geometry,
  FeatureCollection,
  MultiLineString,
  Point as PointGeometry,
  Position,
} from "geojson";

type Point = [number, number];
type Road = {
  id: string;
  name: string;
  tags: Record<string, string>;
  geometry?: Geometry;
};
const radians = Math.PI / 180;
const foot = new Set([
  "footway",
  "pedestrian",
  "steps",
  "path",
  "bridleway",
  "cycleway",
  "corridor",
]);
const colors = [
  "#ad3547",
  "#c16b19",
  "#797b13",
  "#208173",
  "#397cc0",
  "#8354a4",
];
const scale = (lat: number) => 111195 * Math.cos(lat * radians);
export function roadBounds(
  [lon, lat]: Point,
  radius: number,
): [number, number, number, number] {
  const dx = radius / scale(lat),
    dy = radius / 111195;
  return [lon - dx, lat - dy, lon + dx, lat + dy];
}
function lines(row: Road): Position[][] {
  if (row.tags.area === "yes") return [];
  const g = row.geometry;
  if (g?.type === "LineString") return [g.coordinates];
  return g?.type === "MultiLineString" ? g.coordinates : [];
}
/** Anchor to the nearest point of a locally retained same-name way when available. */
export function streetAnchor(rows: Road[], point: Point, name: string) {
  let best = 100,
    center = point,
    roadId: string | undefined;
  const k = scale(point[1]);
  for (const row of rows) {
    if (!name || row.name.toLocaleLowerCase() !== name.toLocaleLowerCase())
      continue;
    for (const line of lines(row))
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1]!,
          b = line[i]!;
        const x = (a[0]! - point[0]) * k,
          y = (a[1]! - point[1]) * 111195;
        const dx = (b[0]! - a[0]!) * k,
          dy = (b[1]! - a[1]!) * 111195;
        const t = Math.max(
          0,
          Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy || 1)),
        );
        const d = Math.hypot(x + t * dx, y + t * dy);
        if (d < best) {
          best = d;
          center = [a[0]! + (t * dx) / k, a[1]! + (t * dy) / 111195];
          roadId = row.id;
        }
      }
  }
  return {
    center,
    roadId,
    basis: roadId
      ? "Nearest point on a retained same-name way"
      : "Indexed search point",
  };
}
type Evidence = {
  id: string;
  name: string;
  meters: number;
  location: Point;
  sampleMeters: number;
};
function tally() {
  return {
    meters: 0,
    cos: 0,
    sin: 0,
    bins: Array<number>(36).fill(0),
    roads: new Map<string, Evidence>(),
  };
}
function describe(t: ReturnType<typeof tally>) {
  if (!t.meters)
    return { meters: 0, alignment: "no measured streets", examples: [] };
  // Fourth angular moment treats perpendicular street axes as one grid.
  const axis = (Math.atan2(t.sin, t.cos) / (4 * radians) + 90) % 90;
  const strength = Math.hypot(t.cos, t.sin) / t.meters;
  const shares = [axis, axis + 90].map(
    (heading) =>
      t.bins.reduce(
        (sum, m, i) =>
          sum + (Math.abs(((i * 5 - heading + 270) % 180) - 90) <= 15 ? m : 0),
        0,
      ) / t.meters,
  );
  const rounded = Math.round(axis);
  if (rounded === 90) shares.reverse();
  return {
    meters: Math.round(t.meters),
    axisDegrees: rounded % 90,
    strength: +strength.toFixed(2),
    primaryPairShares: shares.map((v) => +v.toFixed(2)),
    alignment:
      strength < 0.45
        ? "mixed"
        : Math.min(...shares) < 0.15
          ? "one prevailing direction"
          : "paired alignment",
    examples: [...t.roads.values()]
      .sort(
        (a, b) => Number(!!b.name) - Number(!!a.name) || b.meters - a.meters,
      )
      .slice(0, 3)
      .map(({ id, name, location, meters }) => ({
        id,
        name,
        location,
        meters: Math.round(meters),
      })),
  };
}
export function measureStreets(
  rows: Road[],
  center: Point,
  radius: number,
  includeFootways: boolean,
) {
  const lonScale = scale(center[1]),
    all = tally();
  const sectors = Array.from({ length: 4 }, tally);
  const fc: FeatureCollection<MultiLineString | PointGeometry> = {
    type: "FeatureCollection",
    features: [],
  };
  const binLengths = colors.map(() => 0);
  for (const row of rows) {
    if (!includeFootways && foot.has(row.tags.highway ?? "")) continue;
    const groups = new Map<number, Position[][]>();
    for (const line of lines(row))
      for (let i = 1; i < line.length; i++) {
        const p = line[i - 1]!,
          q = line[i]!;
        const x = (p[0]! - center[0]) * lonScale,
          y = (p[1]! - center[1]) * 111195;
        const dx = (q[0]! - p[0]!) * lonScale,
          dy = (q[1]! - p[1]!) * 111195;
        const a = dx * dx + dy * dy,
          b = x * dx + y * dy,
          disc = b * b - a * (x * x + y * y - radius * radius);
        if (a === 0 || disc <= 0) continue;
        const lo = Math.max(0, (-b - Math.sqrt(disc)) / a),
          hi = Math.min(1, (-b + Math.sqrt(disc)) / a);
        if (hi <= lo) continue;
        const meters = (hi - lo) * Math.sqrt(a),
          angle = (Math.atan2(dx, dy) / radians + 180) % 180;
        const bin = Math.round(angle / 30) % 6,
          fineBin = Math.round(angle / 5) % 36;
        const mid = (lo + hi) / 2,
          quadrant = (y + mid * dy >= 0 ? 0 : 2) + (x + mid * dx >= 0 ? 1 : 0);
        const midpoint: Point = [
          p[0]! + (mid * dx) / lonScale,
          p[1]! + (mid * dy) / 111195,
        ];
        for (const t of [all, sectors[quadrant]!]) {
          t.meters += meters;
          t.cos += meters * Math.cos(4 * angle * radians);
          t.sin += meters * Math.sin(4 * angle * radians);
          t.bins[fineBin]! += meters;
          const entry = t.roads.get(row.id) ?? {
            id: row.id,
            name: row.name,
            meters: 0,
            location: midpoint,
            sampleMeters: 0,
          };
          entry.meters += meters;
          if (meters > entry.sampleMeters) {
            entry.sampleMeters = meters;
            entry.location = midpoint;
          }
          t.roads.set(row.id, entry);
        }
        binLengths[bin]! += meters;
        const pieces = groups.get(bin) ?? [];
        groups.set(bin, pieces);
        pieces.push(
          [lo, hi].map((t) => [
            p[0]! + (t * dx) / lonScale,
            p[1]! + (t * dy) / 111195,
          ]),
        );
      }
    for (const [bin, coordinates] of groups)
      fc.features.push({
        type: "Feature",
        properties: {
          osmId: row.id,
          name: row.name,
          heading: bin * 30,
          color: colors[bin],
        },
        geometry: { type: "MultiLineString", coordinates },
      });
  }
  const local = sectors.map((s, i) => ({
    sector: ["NW", "NE", "SW", "SE"][i]!,
    ...describe(s),
  }));
  for (const area of local) {
    const sample = area.examples[0];
    if (!sample || area.axisDegrees === undefined || !area.primaryPairShares)
      continue;
    const axis = area.axisDegrees;
    const prevailing =
      area.primaryPairShares[0]! >= area.primaryPairShares[1]!
        ? axis
        : axis + 90;
    const label =
      area.alignment === "mixed"
        ? "mixed"
        : area.alignment === "paired alignment"
          ? axis + "° / " + (axis + 90) + "°"
          : prevailing + "°";
    fc.features.push({
      type: "Feature",
      properties: {
        label: area.sector + " · " + label,
        color: "#533e66",
        osmId: sample.id,
        name: sample.name,
        alignment: area.alignment,
      },
      geometry: { type: "Point", coordinates: sample.location },
    });
  }
  return {
    collection: fc,
    summary: {
      ...describe(all),
      roadCount: all.roads.size,
      directionMeters: binLengths.map(Math.round),
      sectors: local,
    },
    legend: colors.map((color, i) => ({ color, label: i * 30 + "° ±15°" })),
    style: {
      colorProperty: "color",
      labelProperty: "label",
      pointRadius: 4,
      strokeWidth: 3,
    },
  };
}
