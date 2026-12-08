import type { Feature, FeatureCollection } from "geojson";
import { objectSchema, positionSchema } from "../../operations/src/registry";
import {
  colorSchema,
  type DrawingStyle,
  type LegendEntry,
} from "./drawing-style";
import { drawingBounds, validateDrawing, type ResultMeta } from "./geometry";
import {
  BASE_DISPLAY_LAYERS,
  type BaseDisplayLayer,
  type Bounds,
  type MapAnnotateRequest,
  type MapAppearanceRequest,
  type MapCameraRequest,
  type MapExportFormat,
  type MapExportRequest,
  type MapThemePreset,
} from "./host-adapter";

const EARTH_RADIUS_METERS = 6_371_008.8;
const COMPASS_POINTS = [
  "N",
  "NNE",
  "NE",
  "ENE",
  "E",
  "ESE",
  "SE",
  "SSE",
  "S",
  "SSW",
  "SW",
  "WSW",
  "W",
  "WNW",
  "NW",
  "NNW",
] as const;

const refSchema = { type: "string", minLength: 1, maxLength: 100 };
const titleSchema = { type: "string", minLength: 1, maxLength: 80 };
const boundsSchema = {
  type: "array",
  items: { type: "number" },
  minItems: 4,
  maxItems: 4,
};

function isFinitePosition(pos: unknown): pos is [number, number] {
  return (
    Array.isArray(pos) &&
    pos.length === 2 &&
    typeof pos[0] === "number" &&
    typeof pos[1] === "number" &&
    Number.isFinite(pos[0]) &&
    Number.isFinite(pos[1]) &&
    pos[0] >= -180 &&
    pos[0] <= 180 &&
    pos[1] >= -90 &&
    pos[1] <= 90
  );
}

function isValidBounds(b: unknown): b is Bounds {
  return (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    b[0]! >= -180 &&
    b[2]! <= 180 &&
    b[1]! >= -90 &&
    b[3]! <= 90 &&
    b[0]! <= b[2]! &&
    b[1]! <= b[3]!
  );
}

/** Great-circle Haversine distance in metres between two [lon, lat] positions. */
export function geodesicDistanceMeters(
  from: [number, number],
  to: [number, number],
): number {
  const toRad = Math.PI / 180;
  const lat1 = from[1] * toRad;
  const lat2 = to[1] * toRad;
  const dLat = (to[1] - from[1]) * toRad;
  const dLon = (to[0] - from[0]) * toRad;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const a =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_METERS * c;
}

/** Initial forward azimuth clockwise from true north in [0, 360) degrees. */
export function initialCompassBearing(
  from: [number, number],
  to: [number, number],
): number {
  const toRad = Math.PI / 180;
  const lat1 = from[1] * toRad;
  const lat2 = to[1] * toRad;
  const dLon = (to[0] - from[0]) * toRad;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
}

/** Convert a bearing in degrees to a 16-point compass rose string (e.g. "NE", "WSW"). */
export function compassDirection(bearingDeg: number): string {
  const normalized = ((bearingDeg % 360) + 360) % 360;
  const idx = Math.round(normalized / 22.5) % 16;
  return COMPASS_POINTS[idx]!;
}

/** Format a distance in metres for compact map callout labels. */
export function formatDistanceMeters(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  if (meters < 10_000) return `${(meters / 1000).toFixed(2)} km`;
  return `${(meters / 1000).toFixed(1)} km`;
}

export function unionBounds(list: readonly Bounds[]): Bounds | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const b of list) {
    if (!isValidBounds(b)) continue;
    if (b[0] < west) west = b[0];
    if (b[1] < south) south = b[1];
    if (b[2] > east) east = b[2];
    if (b[3] > north) north = b[3];
  }
  if (!Number.isFinite(west)) return null;
  return [west, south, east, north];
}

export interface BuiltAnnotationLayer {
  kind: MapAnnotateRequest["kind"];
  collection: FeatureCollection;
  title: string;
  color: string;
  style: DrawingStyle;
  legend: LegendEntry[];
  meta: ResultMeta;
  bounds: Bounds | null;
  fit: boolean;
  summary: Record<string, unknown>;
}

/** Headless builder converting a map_annotate request into a validated styled GeoJSON layer. */
export function buildAnnotationLayer(
  req: MapAnnotateRequest,
): BuiltAnnotationLayer {
  if (req.kind === "pin") {
    if (!isFinitePosition(req.point))
      throw new Error("Pin annotation requires valid [longitude, latitude] coordinates.");
    const label = req.label?.trim();
    if (!label) throw new Error("Pin annotation requires a non-empty label.");
    const color = req.color ?? "#d94f3d";
    const title = req.title?.trim() || label.slice(0, 80);
    const collection: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "annotate-pin-1",
          geometry: { type: "Point", coordinates: [req.point[0], req.point[1]] },
          properties: {
            annotationKind: "pin",
            label,
            ...(req.subtitle ? { subtitle: req.subtitle } : {}),
            longitude: req.point[0],
            latitude: req.point[1],
          },
        },
      ],
    };
    validateDrawing(collection);
    const style: DrawingStyle = {
      labelProperty: "label",
      labelPlacement: "above",
      pointRadius: 8,
      labelSize: 12,
    };
    const bounds = drawingBounds(collection) as Bounds | null;
    return {
      kind: "pin",
      collection,
      title,
      color,
      style,
      legend: [],
      meta: {
        operation: "map_annotate",
        annotationKind: "pin",
        scope: "authored-annotation",
      },
      bounds,
      fit: req.fit ?? false,
      summary: {
        kind: "pin",
        label,
        point: req.point,
      },
    };
  }

  if (req.kind === "stops") {
    if (!Array.isArray(req.stops) || req.stops.length === 0)
      throw new Error("Stops annotation requires at least one stop.");
    const color = req.color ?? "#2563eb";
    const title = req.title?.trim() || `Stops (${req.stops.length})`;
    const features: Feature[] = [];
    const lineCoords: [number, number][] = [];
    let totalDistanceMeters = 0;

    req.stops.forEach((stop, idx) => {
      if (!isFinitePosition(stop.point))
        throw new Error(`Stop ${idx + 1} has invalid [longitude, latitude] coordinates.`);
      const label = stop.label?.trim();
      if (!label) throw new Error(`Stop ${idx + 1} requires a non-empty label.`);
      const num = stop.number ?? idx + 1;
      if (lineCoords.length > 0) {
        totalDistanceMeters += geodesicDistanceMeters(
          lineCoords[lineCoords.length - 1]!,
          stop.point,
        );
      }
      lineCoords.push([stop.point[0], stop.point[1]]);
      features.push({
        type: "Feature",
        id: `annotate-stop-${num}`,
        geometry: { type: "Point", coordinates: [stop.point[0], stop.point[1]] },
        properties: {
          annotationKind: "stop",
          stopNumber: num,
          badge: String(num),
          label,
          ...(stop.subtitle ? { subtitle: stop.subtitle } : {}),
        },
      });
    });

    if (req.connect !== false && lineCoords.length >= 2) {
      features.unshift({
        type: "Feature",
        id: "annotate-stops-path",
        geometry: { type: "LineString", coordinates: lineCoords },
        properties: {
          annotationKind: "stops_path",
          badge: null,
          stopCount: req.stops.length,
          straightLineMeters: Math.round(totalDistanceMeters),
        },
      });
    }

    const collection: FeatureCollection = { type: "FeatureCollection", features };
    validateDrawing(collection);
    const style: DrawingStyle = {
      labelProperty: "badge",
      labelPlacement: "center",
      pointRadius: 12,
      strokeWidth: 2.5,
      labelSize: 11,
    };
    const bounds = drawingBounds(collection) as Bounds | null;
    return {
      kind: "stops",
      collection,
      title,
      color,
      style,
      legend: [],
      meta: {
        operation: "map_annotate",
        annotationKind: "stops",
        scope: "authored-annotation",
        stopCount: req.stops.length,
        straightLineMeters: Math.round(totalDistanceMeters),
      },
      bounds,
      fit: req.fit ?? false,
      summary: {
        kind: "stops",
        stopCount: req.stops.length,
        straightLineMeters: Math.round(totalDistanceMeters),
        straightLineText: formatDistanceMeters(totalDistanceMeters),
      },
    };
  }

  if (req.kind === "ruler") {
    if (!isFinitePosition(req.from) || !isFinitePosition(req.to))
      throw new Error("Ruler annotation requires valid from and to [longitude, latitude] coordinates.");
    const distanceMeters = geodesicDistanceMeters(req.from, req.to);
    const bearingDeg = initialCompassBearing(req.from, req.to);
    const compass = compassDirection(bearingDeg);
    const distanceText = formatDistanceMeters(distanceMeters);
    const roundedBearing = Math.round(bearingDeg * 10) / 10;
    const displayLabel =
      req.label?.trim() || `${distanceText} · ${Math.round(bearingDeg)}° ${compass}`;
    const color = req.color ?? "#e67e22";
    const title = req.title?.trim() || `Ruler · ${distanceText}`;
    const midpoint: [number, number] = [
      (req.from[0] + req.to[0]) / 2,
      (req.from[1] + req.to[1]) / 2,
    ];

    const collection: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "annotate-ruler-line",
          geometry: {
            type: "LineString",
            coordinates: [
              [req.from[0], req.from[1]],
              [req.to[0], req.to[1]],
            ],
          },
          properties: {
            annotationKind: "ruler",
            distanceMeters: Math.round(distanceMeters * 100) / 100,
            distanceText,
            bearingDeg: roundedBearing,
            compass,
            label: null,
          },
        },
        {
          type: "Feature",
          id: "annotate-ruler-from",
          geometry: { type: "Point", coordinates: [req.from[0], req.from[1]] },
          properties: { annotationKind: "ruler_endpoint", endpoint: "from", label: null },
        },
        {
          type: "Feature",
          id: "annotate-ruler-to",
          geometry: { type: "Point", coordinates: [req.to[0], req.to[1]] },
          properties: { annotationKind: "ruler_endpoint", endpoint: "to", label: null },
        },
        {
          type: "Feature",
          id: "annotate-ruler-label",
          geometry: { type: "Point", coordinates: midpoint },
          properties: {
            annotationKind: "ruler_label",
            distanceMeters: Math.round(distanceMeters * 100) / 100,
            distanceText,
            bearingDeg: roundedBearing,
            compass,
            label: displayLabel,
          },
        },
      ],
    };
    validateDrawing(collection);
    const style: DrawingStyle = {
      labelProperty: "label",
      labelPlacement: "above",
      pointRadius: 5,
      strokeWidth: 3,
      labelSize: 12,
    };
    const bounds = drawingBounds(collection) as Bounds | null;
    return {
      kind: "ruler",
      collection,
      title,
      color,
      style,
      legend: [],
      meta: {
        operation: "map_annotate",
        annotationKind: "ruler",
        scope: "authored-annotation",
        distanceMeters: Math.round(distanceMeters * 100) / 100,
        bearingDeg: roundedBearing,
        compass,
      },
      bounds,
      fit: req.fit ?? false,
      summary: {
        kind: "ruler",
        distanceMeters: Math.round(distanceMeters * 100) / 100,
        distanceText,
        bearingDeg: roundedBearing,
        compass,
        label: displayLabel,
      },
    };
  }

  throw new Error("Unsupported annotation kind.");
}

export type NormalizedCameraAction =
  | {
      action: "fit";
      target: "result" | "layer" | "bounds";
      result?: string;
      layer?: string;
      bounds?: Bounds;
      paddingPx?: number;
    }
  | {
      action: "fly_to";
      center: [number, number];
      zoom: number;
    }
  | {
      action: "overview";
      scope: "maps" | "drawings" | "all";
      bounds: Bounds | null;
    };

/** Validate and normalize a map_camera request for any host adapter. */
export function normalizeMapCameraRequest(
  req: MapCameraRequest,
  overviewBoundsList: readonly Bounds[] = [],
): NormalizedCameraAction {
  if (req.action === "fit") {
    const provided = [req.result, req.layer, req.bounds].filter(
      (v) => v !== undefined,
    ).length;
    if (provided !== 1)
      throw new Error(
        "map_camera(action='fit') requires exactly one of result, layer, or bounds.",
      );
    if (req.bounds !== undefined) {
      if (!isValidBounds(req.bounds))
        throw new Error("Invalid bounds [west, south, east, north] for map_camera.");
      return {
        action: "fit",
        target: "bounds",
        bounds: req.bounds,
        paddingPx: req.paddingPx,
      };
    }
    if (req.layer !== undefined) {
      return {
        action: "fit",
        target: "layer",
        layer: req.layer,
        paddingPx: req.paddingPx,
      };
    }
    return {
      action: "fit",
      target: "result",
      result: req.result,
      paddingPx: req.paddingPx,
    };
  }
  if (req.action === "fly_to") {
    if (!isFinitePosition(req.center))
      throw new Error("map_camera(action='fly_to') requires valid [longitude, latitude] center.");
    if (!Number.isFinite(req.zoom) || req.zoom < 0 || req.zoom > 22)
      throw new Error("map_camera(action='fly_to') requires zoom between 0 and 22.");
    return {
      action: "fly_to",
      center: [req.center[0], req.center[1]],
      zoom: req.zoom,
    };
  }
  if (req.action === "overview") {
    const scope = req.scope ?? "all";
    if (scope !== "maps" && scope !== "drawings" && scope !== "all") {
      throw new Error(
        "map_camera(action='overview') scope must be 'maps', 'drawings', or 'all'.",
      );
    }
    return {
      action: "overview",
      scope,
      bounds: unionBounds(overviewBoundsList),
    };
  }
  throw new Error("Unsupported map_camera action.");
}

export interface NormalizedAppearancePatch {
  reset: boolean;
  layers: Partial<Record<BaseDisplayLayer, boolean>>;
  theme?: MapThemePreset;
}

const VALID_LAYERS = new Set<string>(BASE_DISPLAY_LAYERS);
const VALID_THEMES = new Set<string>(["dark", "light", "system"]);

/** Validate and normalize a map_appearance request. */
export function normalizeMapAppearanceRequest(
  req: MapAppearanceRequest,
): NormalizedAppearancePatch {
  const layers: Partial<Record<BaseDisplayLayer, boolean>> = {};
  if (req.layers) {
    for (const [k, v] of Object.entries(req.layers)) {
      if (!VALID_LAYERS.has(k))
        throw new Error(
          `Unknown base display layer '${k}'. Valid layers: ${BASE_DISPLAY_LAYERS.join(", ")}.`,
        );
      if (typeof v !== "boolean")
        throw new Error(`Layer visibility for '${k}' must be a boolean.`);
      layers[k as BaseDisplayLayer] = v;
    }
  }
  if (req.theme !== undefined && !VALID_THEMES.has(req.theme)) {
    throw new Error("Theme must be 'dark', 'light', or 'system'.");
  }
  const reset = req.reset === true;
  if (!reset && Object.keys(layers).length === 0 && req.theme === undefined) {
    throw new Error(
      "map_appearance requires at least one of layers, theme, or reset:true.",
    );
  }
  return {
    reset,
    layers,
    ...(req.theme !== undefined ? { theme: req.theme } : {}),
  };
}

export interface NormalizedExportRequest {
  target: "result" | "layer";
  ref: string;
  format: MapExportFormat;
  title?: string;
}

const VALID_EXPORT_FORMATS = new Set<string>(["geojson", "csv", "gpx"]);

/** Validate and normalize a map_export request. */
export function normalizeMapExportRequest(
  req: MapExportRequest,
): NormalizedExportRequest {
  if (!VALID_EXPORT_FORMATS.has(req.format))
    throw new Error("map_export format must be 'geojson', 'csv', or 'gpx'.");
  const hasResult = typeof req.result === "string" && req.result.length > 0;
  const hasLayer = typeof req.layer === "string" && req.layer.length > 0;
  if (hasResult === hasLayer)
    throw new Error("map_export requires exactly one of result or layer.");
  return {
    target: hasResult ? "result" : "layer",
    ref: hasResult ? req.result! : req.layer!,
    format: req.format,
    ...(req.title?.trim() ? { title: req.title.trim() } : {}),
  };
}

const layerToggleProps = Object.fromEntries(
  BASE_DISPLAY_LAYERS.map((layer) => [layer, { type: "boolean" }]),
);

/** V2 map-interaction tool specifications (camera, annotations, appearance, export). */
export const mapToolSpecs: Array<[string, string, Record<string, unknown>]> = [
  [
    "map_camera",
    "Control the map camera directly without drawing dummy geometry. action='fit' frames a cached result, drawing layer, or [west,south,east,north] bounds; action='fly_to' moves to center [lon,lat] and zoom (0–22); action='overview' fits loaded maps and/or drawings (optional scope: 'maps' | 'drawings' | 'all').",
    objectSchema(
      {
        action: { enum: ["fit", "fly_to", "overview"] },
        result: refSchema,
        layer: refSchema,
        bounds: boundsSchema,
        center: positionSchema,
        zoom: { type: "number", minimum: 0, maximum: 22 },
        paddingPx: { type: "integer", minimum: 0, maximum: 200 },
        scope: { enum: ["maps", "drawings", "all"] },
      },
      ["action"],
    ),
  ],
  [
    "map_annotate",
    "Create lightweight map storytelling annotations without hand-writing GeoJSON. kind='pin' places a labeled callout pin; kind='stops' places numbered badges with an optional connecting line; kind='ruler' draws a measured line with automatic geodesic distance and compass bearing. Set fit:true to frame immediately.",
    objectSchema(
      {
        kind: { enum: ["pin", "stops", "ruler"] },
        title: titleSchema,
        color: colorSchema,
        fit: { type: "boolean" },
        point: positionSchema,
        label: { type: "string", minLength: 1, maxLength: 160 },
        subtitle: { type: "string", maxLength: 200 },
        stops: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: objectSchema(
            {
              point: positionSchema,
              label: { type: "string", minLength: 1, maxLength: 120 },
              subtitle: { type: "string", maxLength: 200 },
              number: { type: "integer", minimum: 1, maximum: 999 },
            },
            ["point", "label"],
          ),
        },
        connect: { type: "boolean" },
        from: positionSchema,
        to: positionSchema,
      },
      ["kind"],
    ),
  ],
  [
    "map_appearance",
    "Adjust base map visual clutter or theme. Toggle base display layers (land, water, roads, railways, buildings, peaks, boundaries, labels, coverageOutlines), switch theme ('dark' | 'light' | 'system'), or pass reset:true to restore defaults.",
    objectSchema(
      {
        layers: objectSchema(layerToggleProps, []),
        theme: { enum: ["dark", "light", "system"] },
        reset: { type: "boolean" },
      },
      [],
    ),
  ],
  [
    "map_export",
    "Generate a downloadable GeoJSON, CSV, or GPX export card in chat from a cached result or drawn layer. Requires exactly one of result or layer.",
    objectSchema(
      {
        result: refSchema,
        layer: refSchema,
        format: { enum: ["geojson", "csv", "gpx"] },
        title: titleSchema,
      },
      ["format"],
    ),
  ],
];
