import type { Feature, FeatureCollection, Geometry } from "geojson";
import {
  objectSchema,
  positionSchema,
} from "../../../../packages/operations/src/registry";
import { colorSchema } from "../../../../packages/chat/src/drawing-style";
import type { ImageInfo } from "./image";

type Pair = [number, number];
export interface ControlPoint {
  landmark: string;
  xy: Pair;
  lonLat: Pair;
}
interface TracePath {
  label: string;
  kind: "point" | "line" | "polygon";
  vertices: Pair[];
}

const name = { type: "string", minLength: 1, maxLength: 100 };
const xy = {
  type: "array",
  minItems: 2,
  maxItems: 2,
  items: { type: "number", minimum: 0, maximum: 1000 },
};
export const imageSpecs: Array<[string, string, Record<string, unknown>]> = [
  [
    "image_register",
    "Align an attached city plan using at least three widely separated, non-collinear landmarks visible in the scan and located by map search or supplied by the user. Prefer four or more to measure disagreement. xy uses 0–1000 on EACH axis across the entire attached image, top left [0,0], bottom right [1000,1000]. lonLat is modern [longitude,latitude]. Report approximate alignment. Use the same image ID in image_trace.",
    objectSchema({
      image: name,
      controls: {
        type: "array",
        minItems: 3,
        maxItems: 16,
        items: objectSchema({ landmark: name, xy, lonLat: positionSchema }),
      },
    }),
  ],
  [
    "image_trace",
    "Draw a removable layer by tracing VISIBLE details in a previously registered image. Give vertices in normalized scan coordinates, origin top left. For lines follow bends, for polygons trace one exterior ring (automatically closed). Use one layer per theme, with a distinct color. Keep names faithful; label uncertain features as approximate or omit them. Returns layer ID for map_view.",
    objectSchema({
      image: name,
      title: { ...name, maxLength: 80 },
      color: colorSchema,
      paths: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: objectSchema({
          label: name,
          kind: { enum: ["point", "line", "polygon"] },
          vertices: { type: "array", minItems: 1, maxItems: 512, items: xy },
        }),
      },
    }),
  ],
  [
    "image_trace_color",
    "Vectorize similarly colored areas in a registered scan directly from its pixels, for detailed historical blocks or printed districts. Choose a sample inside a visible fill (normalized xy 0–1000) and optionally crop to [left,top,right,bottom] to exclude margins and legends. Tolerance is RGB distance, default 32. One layer per sampled ink. Inspect sampledColor; paper, labels and stains can share inks. Counts are shapes, never buildings. Colors do not identify a district without a legend.",
    objectSchema(
      {
        image: name,
        title: { ...name, maxLength: 80 },
        sample: xy,
        region: {
          type: "array",
          minItems: 4,
          maxItems: 4,
          items: { type: "number", minimum: 0, maximum: 1000 },
        },
        tolerance: { type: "number", minimum: 1, maximum: 100 },
      },
      ["image", "title", "sample"],
    ),
  ],
];

// City-scale affine least squares. Centering the coordinates avoids loss of
// precision when the geographic extent is small relative to its longitude.
export function registerImage(controls: ControlPoint[]) {
  if (controls.length < 3) throw Error("Use at least three landmarks.");
  if (
    new Set(controls.map((p) => p.xy.join(","))).size !== controls.length ||
    new Set(controls.map((p) => p.lonLat.join(","))).size !== controls.length
  )
    throw Error(
      "Use a different scan position and geographic position for each landmark.",
    );
  const avg = (values: number[]) =>
    values.reduce((sum, v) => sum + v, 0) / values.length;
  const x = avg(controls.map((p) => p.xy[0])),
    y = avg(controls.map((p) => p.xy[1]));
  const lon = avg(controls.map((p) => p.lonLat[0])),
    lat = avg(controls.map((p) => p.lonLat[1]));
  let xx = 0,
    yy = 0,
    xy = 0,
    xu = 0,
    yu = 0,
    xv = 0,
    yv = 0;
  const cos = Math.cos((lat * Math.PI) / 180);
  let extentM = 0;
  for (const p of controls) {
    const dx = p.xy[0] - x,
      dy = p.xy[1] - y;
    const du = p.lonLat[0] - lon,
      dv = p.lonLat[1] - lat;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
    xu += dx * du;
    yu += dy * du;
    xv += dx * dv;
    yv += dy * dv;
    extentM = Math.max(extentM, Math.hypot(du * cos, dv) * 111320);
  }
  const determinant = xx * yy - xy * xy;
  if (determinant <= 0.0001 * (xx + yy) ** 2)
    throw Error(
      "The scan landmarks are in a line. Choose landmarks spread across the map.",
    );
  if (extentM > 100000)
    throw Error("Use a city-scale plan or crop to one region.");
  const a = (yy * xu - xy * yu) / determinant,
    b = (xx * yu - xy * xu) / determinant;
  const c = (yy * xv - xy * yv) / determinant,
    d = (xx * yv - xy * xv) / determinant;
  if (
    Math.abs((a * d - b * c) * cos) <=
    1e-5 * ((a * cos) ** 2 + (b * cos) ** 2 + c * c + d * d)
  )
    throw Error("The matched geographic landmarks must span an area.");
  const locate = ([u, v]: Pair): Pair => [
    lon + a * (u - x) + b * (v - y),
    lat + c * (u - x) + d * (v - y),
  ];
  const deviations = controls.map((p) => {
    const [u, v] = locate(p.xy);
    return 111320 * Math.hypot((u - p.lonLat[0]) * cos, v - p.lonLat[1]);
  });
  const rms = Math.sqrt(avg(deviations.map((m) => m * m)));
  if (rms > extentM * 0.15)
    throw Error(
      "Landmark positions disagree too much for this alignment. Check labels, axes and coordinates.",
    );
  return {
    locate,
    controls,
    fitRmsMeters: controls.length > 3 ? Math.round(rms) : null,
  };
}
export type Registration = ReturnType<typeof registerImage>;

export function traceImage(
  info: ImageInfo,
  alignment: Registration,
  paths: TracePath[],
): FeatureCollection {
  const features: Feature[] = paths.map((path) => {
    const coordinates = path.vertices.map(alignment.locate);
    const distinct = new Set(path.vertices.map((p) => p.join(","))).size;
    let geometry: Geometry;
    switch (path.kind) {
      case "point":
        if (coordinates.length !== 1)
          throw Error("A point needs exactly one vertex.");
        geometry = { type: "Point", coordinates: coordinates[0]! };
        break;
      case "line":
        if (distinct < 2) throw Error("A line needs two distinct vertices.");
        geometry = { type: "LineString", coordinates };
        break;
      case "polygon":
        if (distinct < 3)
          throw Error("A polygon needs three distinct vertices.");
        if (coordinates.at(-1)!.join(",") !== coordinates[0]!.join(","))
          coordinates.push(coordinates[0]!);
        geometry = { type: "Polygon", coordinates: [coordinates] };
        break;
    }
    return {
      type: "Feature",
      geometry,
      properties: {
        label: path.label,
        sourceImage: info.name,
        placement: "Approximate image trace",
      },
    };
  });
  return { type: "FeatureCollection", features };
}
