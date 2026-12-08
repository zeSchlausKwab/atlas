import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import {
  collection,
  drawingBounds,
  type ResultMeta,
} from "../../../../packages/chat/src/geometry";
import { project } from "../../../../packages/format/src/index";
import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { OperationInputs } from "../../../../packages/operations/src/index";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import type { TransportMode } from "../../../../packages/routing/src/index";
import type { BrowserAcquisition } from "../acquisition-client";
import type { WorkerRouter } from "../worker-router";
import type { CodeClient } from "./code-client";
import type { ChatDataClient } from "./data-client";
import type { ImageInfo } from "./image";
import { traceScanColorAsync, type ScanPixels } from "./image-colors";
import { registerImage, traceImage, type Registration } from "./image-trace";
import type { ChatLayers } from "./layers";
import type { ChatSheet } from "./spreadsheet";
import {
  addressesFromSheet,
  DEFAULT_ROUTE_CONCURRENCY,
  geocodeAddresses,
  routeWaypoints,
  type WaypointProgress,
} from "./waypoints";

export interface AttachedImageEntry {
  info: ImageInfo;
  pixels: ScanPixels;
  alignment?: Registration;
}

export type ExportFormat = "geojson" | "csv" | "gpx";

export interface ExportPayload {
  filename: string;
  mimeType: string;
  format: ExportFormat;
  content: string;
  bytes: number;
  featureCount: number;
}

export interface ExportArtifact {
  id: string;
  url: string;
  filename: string;
  mimeType: string;
  format: ExportFormat;
  bytes: number;
  featureCount: number;
  title: string;
}

export const BASE_DISPLAY_LAYERS = [
  "land",
  "water",
  "roads",
  "railways",
  "buildings",
  "peaks",
  "boundaries",
  "labels",
  "coverageOutlines",
] as const;

export type BaseDisplayLayerKey = (typeof BASE_DISPLAY_LAYERS)[number];

export interface MapAppearancePatch {
  layers?: Partial<Record<BaseDisplayLayerKey, boolean>>;
  theme?: "dark" | "light" | "system";
  reset?: boolean;
}

export interface MapAppearanceState {
  layers: Record<BaseDisplayLayerKey, boolean>;
  theme: "dark" | "light" | "system";
  styleName: string;
}

export interface MapAppearanceController {
  apply(patch: MapAppearancePatch): MapAppearanceState;
  getState?(): MapAppearanceState;
}

export const CHAT_APPEARANCE_EVENT = "atlas-chat-appearance";

export function createDocumentAppearanceController():
  | MapAppearanceController
  | undefined {
  if (typeof document === "undefined" || typeof CustomEvent === "undefined") {
    return undefined;
  }
  return {
    apply(patch: MapAppearancePatch): MapAppearanceState {
      const detail: {
        patch: MapAppearancePatch;
        result?: MapAppearanceState;
        error?: string;
      } = { patch };
      document.dispatchEvent(
        new CustomEvent(CHAT_APPEARANCE_EVENT, { detail }),
      );
      if (detail.error) throw new Error(detail.error);
      if (!detail.result) {
        throw new Error(
          "Map appearance controls are not connected in this host.",
        );
      }
      return detail.result;
    },
  };
}

function sanitizeExportBase(title?: string): string {
  const slug = (title || "atlas-export")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "atlas-export";
}

function representativePosition(g: Geometry | null | undefined): [number, number] | null {
  if (!g) return null;
  switch (g.type) {
    case "Point":
      return [g.coordinates[0]!, g.coordinates[1]!];
    case "MultiPoint":
      return g.coordinates[0]
        ? [g.coordinates[0][0]!, g.coordinates[0][1]!]
        : null;
    case "LineString": {
      if (!g.coordinates.length) return null;
      const mid = g.coordinates[Math.floor(g.coordinates.length / 2)]!;
      return [mid[0]!, mid[1]!];
    }
    case "MultiLineString": {
      const line = g.coordinates.find((l) => l.length > 0);
      if (!line) return null;
      const mid = line[Math.floor(line.length / 2)]!;
      return [mid[0]!, mid[1]!];
    }
    case "Polygon": {
      const ring = g.coordinates[0];
      if (!ring?.length) return null;
      let sumLon = 0;
      let sumLat = 0;
      const count = ring.length > 1 ? ring.length - 1 : ring.length;
      for (let idx = 0; idx < count; idx++) {
        sumLon += ring[idx]![0]!;
        sumLat += ring[idx]![1]!;
      }
      return [sumLon / count, sumLat / count];
    }
    case "MultiPolygon": {
      const ring = g.coordinates[0]?.[0];
      if (!ring?.length) return null;
      let sumLon = 0;
      let sumLat = 0;
      const count = ring.length > 1 ? ring.length - 1 : ring.length;
      for (let idx = 0; idx < count; idx++) {
        sumLon += ring[idx]![0]!;
        sumLat += ring[idx]![1]!;
      }
      return [sumLon / count, sumLat / count];
    }
    case "GeometryCollection":
      for (const child of g.geometries) {
        const p = representativePosition(child);
        if (p) return p;
      }
      return null;
  }
}

function flattenFeatureProperties(
  props: Feature["properties"],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!props || typeof props !== "object") return out;
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("_")) continue;
    if (
      k === "tags" &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      for (const [tk, tv] of Object.entries(v as Record<string, unknown>)) {
        out[`tags.${tk}`] = tv;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(raw) ? `"${raw.replaceAll('"', '""')}"` : raw;
}

function escapeXml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function featureLabel(f: Feature, fallback: string): string {
  const p = f.properties as Record<string, unknown> | null | undefined;
  const candidate = p?.name ?? p?.title ?? p?.label ?? f.id;
  return candidate != null && String(candidate).trim()
    ? String(candidate).trim()
    : fallback;
}

/**
 * Serialize a GeoJSON FeatureCollection into GeoJSON, CSV, or GPX.
 * Matches the packages/chat/src/export-formats.ts contract for clean integration.
 */
export function serializeFeaturesForExport(
  fc: FeatureCollection,
  format: ExportFormat,
  title?: string,
): ExportPayload {
  const base = sanitizeExportBase(title);
  const features = fc.features ?? [];
  let content: string;
  let mimeType: string;
  let filename: string;

  if (format === "geojson") {
    content = JSON.stringify(fc, null, 2) + "\n";
    mimeType = "application/geo+json";
    filename = `${base}.geojson`;
  } else if (format === "csv") {
    const flattened = features.map((f) => flattenFeatureProperties(f.properties));
    const keySet = new Set<string>();
    for (const row of flattened) {
      for (const k of Object.keys(row)) keySet.add(k);
    }
    const extraKeys = [...keySet];
    const header = ["id", "geometry_type", "longitude", "latitude", ...extraKeys];
    const lines = [header.map(escapeCsvCell).join(",")];
    for (let idx = 0; idx < features.length; idx++) {
      const f = features[idx]!;
      const pos = representativePosition(f.geometry);
      const flat = flattened[idx]!;
      const row = [
        f.id ?? "",
        f.geometry?.type ?? "",
        pos ? pos[0].toFixed(6) : "",
        pos ? pos[1].toFixed(6) : "",
        ...extraKeys.map((k) => flat[k]),
      ];
      lines.push(row.map(escapeCsvCell).join(","));
    }
    content = lines.join("\n") + "\n";
    mimeType = "text/csv;charset=utf-8";
    filename = `${base}.csv`;
  } else {
    const headerParts: string[] = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="Atlas" xmlns="http://www.topografix.com/GPX/1/1">',
      `  <metadata><name>${escapeXml(title || "Atlas export")}</name></metadata>`,
    ];
    const wptParts: string[] = [];
    const trkParts: string[] = [];
    const emitSegment = (coords: Position[]) => {
      trkParts.push("    <trkseg>");
      for (const c of coords) {
        if (!Array.isArray(c) || c.length < 2) continue;
        trkParts.push(
          `      <trkpt lat="${c[1]!.toFixed(6)}" lon="${c[0]!.toFixed(6)}"/>`,
        );
      }
      trkParts.push("    </trkseg>");
    };
    for (let idx = 0; idx < features.length; idx++) {
      const f = features[idx]!;
      const g = f.geometry;
      if (!g) continue;
      const label = featureLabel(f, `Feature ${idx + 1}`);
      const note =
        typeof f.properties?.note === "string"
          ? f.properties.note
          : typeof f.properties?.category === "string"
            ? f.properties.category
            : undefined;
      if (g.type === "Point") {
        wptParts.push(
          `  <wpt lat="${g.coordinates[1]!.toFixed(6)}" lon="${g.coordinates[0]!.toFixed(6)}">`,
        );
        wptParts.push(`    <name>${escapeXml(label)}</name>`);
        if (note) wptParts.push(`    <desc>${escapeXml(note)}</desc>`);
        wptParts.push("  </wpt>");
      } else if (g.type === "MultiPoint") {
        for (const pt of g.coordinates) {
          wptParts.push(
            `  <wpt lat="${pt[1]!.toFixed(6)}" lon="${pt[0]!.toFixed(6)}">`,
          );
          wptParts.push(`    <name>${escapeXml(label)}</name>`);
          wptParts.push("  </wpt>");
        }
      } else if (g.type === "LineString") {
        trkParts.push("  <trk>");
        trkParts.push(`    <name>${escapeXml(label)}</name>`);
        emitSegment(g.coordinates);
        trkParts.push("  </trk>");
      } else if (g.type === "MultiLineString") {
        trkParts.push("  <trk>");
        trkParts.push(`    <name>${escapeXml(label)}</name>`);
        for (const line of g.coordinates) emitSegment(line);
        trkParts.push("  </trk>");
      } else if (g.type === "Polygon" && g.coordinates[0]) {
        trkParts.push("  <trk>");
        trkParts.push(`    <name>${escapeXml(label)}</name>`);
        emitSegment(g.coordinates[0]);
        trkParts.push("  </trk>");
      } else if (g.type === "MultiPolygon") {
        trkParts.push("  <trk>");
        trkParts.push(`    <name>${escapeXml(label)}</name>`);
        for (const poly of g.coordinates) {
          if (poly[0]) emitSegment(poly[0]);
        }
        trkParts.push("  </trk>");
      }
    }
    content = [...headerParts, ...wptParts, ...trkParts, "</gpx>\n"].join("\n");
    mimeType = "application/gpx+xml";
    filename = `${base}.gpx`;
  }

  return {
    filename,
    mimeType,
    format,
    content,
    bytes: new TextEncoder().encode(content).byteLength,
    featureCount: features.length,
  };
}

export function triggerBrowserDownload(payload: ExportPayload) {
  const url = URL.createObjectURL(
    new Blob([payload.content], { type: payload.mimeType }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = payload.filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const EARTH_RADIUS_M = 6_371_008.8;
const COMPASS_16 = [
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

export function geodesicDistanceMeters(
  a: [number, number],
  b: [number, number],
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const dLat = lat2 - lat1;
  const dLon = toRad(b[0] - a[0]);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

export function initialBearingDegrees(
  a: [number, number],
  b: [number, number],
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const dLon = toRad(b[0] - a[0]);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function compassDirection(bearingDegrees: number): string {
  return COMPASS_16[Math.round(bearingDegrees / 22.5) % 16]!;
}

function formatDistanceLabel(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  if (meters < 10_000) return `${(meters / 1000).toFixed(2)} km`;
  return `${(meters / 1000).toFixed(1)} km`;
}

function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

function isValidCoord(v: unknown): v is [number, number] {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Math.abs(v[0] as number) <= 180 &&
    Math.abs(v[1] as number) <= 85.1
  );
}

export interface ToolHandlerEnv {
  mode: "device" | "server";
  map: WorkspaceMap;
  readers: AtlasReader[];
  data: ChatDataClient;
  layers: ChatLayers;
  code: CodeClient;
  router?: WorkerRouter;
  acquisition?: BrowserAcquisition;
  appearance?: MapAppearanceController;
  images: Map<string, AttachedImageEntry>;
  screenshots: Map<string, string>;
  exports?: Map<string, ExportArtifact>;
  setLatestScreenshot(entry: { id: string; url: string }): void;
  setRouterProgress(fn?: (text: string) => void): void;
  sourceBytes(): number;
  sourceSnapshots(): string[];
  sheet(id: string): ChatSheet;
  requirePurpose(purpose: string): void;
  hostOperation<K extends "search" | "route">(
    name: K,
    args: OperationInputs[K],
    signal: AbortSignal,
  ): Promise<any>;
}

export async function executeAcquisitionTool(
  env: ToolHandlerEnv,
  name: string,
  i: any,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  if (!env.acquisition)
    throw Error("Browser acquisition is unavailable for this map session.");
  if (name === "acquisition_plan") {
    for (const f of i.families) {
      if (f.startsWith("routing:")) env.requirePurpose("routing");
      if (["search", "addresses"].includes(f)) env.requirePurpose("search");
      if (
        ["features", "objects", "boundaries"].includes(f) ||
        f.startsWith("features:")
      )
        env.requirePurpose("features");
      if (f === "ai-scene") env.requirePurpose("ai-scene");
      if (f === "query") env.requirePurpose("queries");
    }
  }
  const action = {
    acquisition_catalog: "catalog",
    acquisition_plan: "plan",
    acquisition_save: "acquire",
    acquisition_status: "list",
  }[name]!;
  return env.acquisition.call(
    action,
    name === "acquisition_plan"
      ? {
          ...i,
          paddingCells: i.paddingCells ?? 1,
          sourceIds: i.sourceIds ?? [...new Set(env.acquisition.sourceIds)],
        }
      : i,
    signal,
    progress,
  );
}

export async function executeGeocodeTool(
  env: ToolHandlerEnv,
  i: any,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  env.requirePurpose("search");
  if (!!i.sheet !== !!i.columns || !!i.sheet === !!i.records)
    throw Error("Supply records, or a worksheet and column mapping.");
  const sheet = i.sheet ? env.sheet(i.sheet) : undefined;
  const items = sheet ? addressesFromSheet(sheet, i.columns) : i.records;
  const { collection: fc, ...report } = await geocodeAddresses(
    items,
    i.siteToleranceMeters ?? 30,
    async (query) => {
      const input = { query, limit: 30 };
      if (env.mode === "device")
        return env.data.call("__address_candidates", input, signal);
      const found = await env.hostOperation("search", input, signal);
      return {
        matches: found.matches,
        truncated: found.total > found.matches.length,
      };
    },
    signal,
    progress,
    sheet?.id,
  );
  return fc.features.length
    ? {
        ...(await env.data.call(
          "__save",
          {
            collection: fc,
            meta: {
              operation: "geocode_addresses",
              snapshots: env.sourceSnapshots(),
              scope: "retained-source-data",
            },
          },
          signal,
        )),
        ...report,
      }
    : report;
}

export async function executeRouteWaypointsTool(
  env: ToolHandlerEnv,
  i: any,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  env.requirePurpose("routing");
  if (env.mode === "device" && !env.router)
    throw Error("This map has no compatible routing graph.");
  const points = await env.data.call("__resolve", { result: i.result }, signal);
  const cancel = () => env.router?.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // WorkerRouter is single-flight (cancels prior jobs on concurrent calls); server mode runs legs concurrently.
    const concurrency = env.mode === "server" ? DEFAULT_ROUTE_CONCURRENCY : 1;
    const { collection: fc, ...report } = await routeWaypoints(
      points.collection,
      i.close,
      (start, end) =>
        env.mode === "device"
          ? env.router!.route(start, end, i.profile)
          : env.hostOperation(
              "route",
              { start, end, profile: i.profile },
              signal,
            ),
      signal,
      progress,
      i.order,
      concurrency,
    );
    return await env.data.call(
      "__save",
      {
        collection: fc,
        meta: {
          operation: "route_waypoints",
          input: i.result,
          profile: i.profile,
          scope: "retained-source-data",
          snapshots: env.sourceSnapshots(),
          ...report,
        },
      },
      signal,
    );
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function executeRunCodeTool(
  env: ToolHandlerEnv,
  i: any,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  progress("Reading cached results for local code execution…");
  const results: Record<string, unknown> = Object.create(null);
  const refs: string[] = i.results ?? [];
  const snapshots = await Promise.all(
    refs.map((ref) => env.data.call("__snapshot", { result: ref }, signal)),
  );
  for (let idx = 0; idx < refs.length; idx++) {
    results[refs[idx]!] = snapshots[idx];
  }
  progress("Running JavaScript on this device · Stop cancels execution");
  const sheets = Object.fromEntries(
    (i.sheets ?? []).map((id: string) => [id, env.sheet(id)]),
  );
  const output = await env.code.run(i.code, { results, sheets }, signal);
  signal.throwIfAborted();
  const parents = Object.values(results).map((r: any) => r.meta);
  const result: Record<string, unknown> = {
    value: output.value,
    console: output.console,
    inputs: parents,
  };
  if (output.collection) {
    Object.assign(
      result,
      await env.data.call(
        "__save",
        {
          collection: output.collection,
          meta: {
            operation: "run_code",
            inputs: parents,
            scope: "derived-from-retained-data",
          },
        },
        signal,
      ),
    );
  }
  return result;
}

export async function executeImageTool(
  env: ToolHandlerEnv,
  name: string,
  i: any,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  const image = env.images.get(i.image);
  if (!image)
    throw Error("Unknown image. Use the ID of an attachment in this chat.");
  if (name === "image_register") {
    const alignment = registerImage(i.controls);
    image.alignment = alignment;
    return {
      image: i.image,
      landmarks: alignment.controls.length,
      fitRmsMeters: alignment.fitRmsMeters,
      note:
        alignment.fitRmsMeters === null
          ? "Three landmarks determine the fit. Accuracy is unmeasured."
          : "Fit residual measures agreement at landmarks. Placement elsewhere is approximate.",
    };
  }
  if (!image.alignment)
    throw Error("Align this image with image_register first.");
  const provenance = {
    method: "Approximate scan tracing",
    image: image.info,
    controls: image.alignment.controls,
    fitRmsMeters: image.alignment.fitRmsMeters,
  };
  if (name === "image_trace_color") {
    progress("Tracing color regions off the main thread…");
    const { collection: fc, sampledColor, omitted } = await traceScanColorAsync(
      image.pixels,
      image.alignment,
      i,
      image.info.name,
      signal,
    );
    signal.throwIfAborted();
    const result: Record<string, unknown> = {
      sampledColor,
      omitted,
      count: fc.features.length,
    };
    if (fc.features.length) {
      Object.assign(
        result,
        env.layers.add(
          fc,
          i.title,
          sampledColor,
          undefined,
          { fillOpacity: 0.65, strokeWidth: 0.6 },
          [],
          {
            ...provenance,
            sample: i.sample,
            region: i.region,
            tolerance: i.tolerance ?? 32,
          },
        ),
      );
    }
    return result;
  }
  const fc = traceImage(image.info, image.alignment, i.paths);
  return env.layers.add(
    fc,
    i.title,
    i.color,
    undefined,
    { labelProperty: "label" },
    [],
    provenance,
  );
}

export async function executeMapUiTool(
  env: ToolHandlerEnv,
  name: string,
  i: any,
  signal: AbortSignal,
) {
  if (name === "map_screenshot") {
    const { url, ...frame } = env.map.captureScreenshot();
    const captureId = crypto.randomUUID();
    env.screenshots.set(captureId, url);
    if (env.screenshots.size > 12) {
      const oldest = env.screenshots.keys().next().value;
      if (oldest) env.screenshots.delete(oldest);
    }
    env.setLatestScreenshot({ id: captureId, url });
    return { captureId, ...frame, bounds: env.map.viewBounds() };
  }
  if (name === "map_draw") {
    if (!!i.result === !!i.geojson)
      throw new Error("Provide either result or geojson");
    const saved = i.result
      ? await env.data.call("__resolve", { result: i.result }, signal)
      : { collection: i.geojson };
    signal.throwIfAborted();
    const added = env.layers.add(
      saved.collection,
      i.title,
      i.color,
      i.result,
      { ...saved.meta?.style, ...i.style },
      i.legend ?? saved.meta?.legend,
      saved.meta,
    );
    if (i.fit && added.bounds) {
      env.layers.fitBounds(added.bounds);
    }
    return { ...added, ...(i.fit && added.bounds ? { fitted: true } : {}) };
  }
  if (name === "map_camera") {
    signal.throwIfAborted();
    const action = i.action as "fit" | "fly_to" | "overview";
    if (action === "fly_to") {
      if (!isValidCoord(i.center))
        throw new Error("Provide valid center [longitude, latitude] for fly_to.");
      env.map.center = project(i.center[0], i.center[1]);
      if (typeof i.zoom === "number" && Number.isFinite(i.zoom)) {
        env.map.zoom = Math.max(0, Math.min(22, i.zoom));
      }
      env.map.invalidate();
      return {
        action: "fly_to",
        center: i.center,
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    if (action === "overview") {
      const scope = (i.scope as "maps" | "drawings" | "all" | undefined) ?? "maps";
      const boxes: Array<[number, number, number, number]> = [];
      if (scope === "maps" || scope === "all") {
        for (const r of env.readers) {
          const b = r.index?.manifest?.bounds;
          if (b && b.length === 4) boxes.push(b);
        }
      }
      if (scope === "drawings" || scope === "all" || !boxes.length) {
        const db = env.layers.boundsOfVisible();
        if (db) boxes.push(db);
      }
      if (boxes.length) {
        const union: [number, number, number, number] = [
          Math.min(...boxes.map((b) => b[0])),
          Math.min(...boxes.map((b) => b[1])),
          Math.max(...boxes.map((b) => b[2])),
          Math.max(...boxes.map((b) => b[3])),
        ];
        env.layers.fitBounds(union);
      } else {
        env.map.fit();
      }
      return {
        action: "overview",
        scope,
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    // action === "fit"
    const provided = [Boolean(i.bounds), Boolean(i.layer), Boolean(i.result)].filter(
      Boolean,
    ).length;
    if (provided !== 1)
      throw new Error("Provide exactly one of bounds, layer, or result for map_camera fit.");
    const paddingPx =
      typeof i.paddingPx === "number" && Number.isFinite(i.paddingPx)
        ? Math.max(0, Math.min(200, Math.round(i.paddingPx)))
        : undefined;
    if (i.bounds) {
      const b = i.bounds as [number, number, number, number];
      if (
        !Array.isArray(b) ||
        b.length !== 4 ||
        !b.every(Number.isFinite) ||
        b[0] > b[2] ||
        b[1] > b[3]
      ) {
        throw new Error("Invalid bounds [west, south, east, north].");
      }
      env.layers.fitBounds(b);
      return {
        action: "fit",
        fitted: "bounds",
        ...(paddingPx !== undefined ? { paddingPx } : {}),
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    if (i.layer) {
      env.layers.fit(i.layer);
      return {
        action: "fit",
        fitted: i.layer,
        ...(paddingPx !== undefined ? { paddingPx } : {}),
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    const saved = await env.data.call("__resolve", { result: i.result }, signal);
    signal.throwIfAborted();
    env.layers.fitBounds(drawingBounds(saved.collection));
    return {
      action: "fit",
      fitted: i.result,
      ...(paddingPx !== undefined ? { paddingPx } : {}),
      zoom: env.map.zoom,
      bounds: env.map.viewBounds(),
    };
  }
  if (name === "map_annotate") {
    signal.throwIfAborted();
    const kind = i.kind as "pin" | "stops" | "ruler";
    const defaultColor = isValidHexColor(i.color)
      ? i.color
      : kind === "ruler"
        ? "#0f766e"
        : kind === "stops"
          ? "#6d28d9"
          : "#c2410c";
    const features: Feature[] = [];
    let extra: Record<string, unknown> = {};
    let style: Record<string, unknown> = {};
    let defaultTitle = "Map annotation";

    if (kind === "pin") {
      const singleCoord = i.point ?? i.coordinates;
      const rawItems = Array.isArray(i.items)
        ? i.items
        : isValidCoord(singleCoord)
          ? [
              {
                point: singleCoord,
                label: i.label ?? i.title ?? "Pin",
                subtitle: i.subtitle,
                note: i.note,
                color: i.color,
              },
            ]
          : [];
      if (!rawItems.length)
        throw new Error("Provide point, coordinates, or items for map_annotate pin.");
      defaultTitle =
        i.title ??
        (rawItems.length === 1
          ? String(rawItems[0].label ?? "Pin")
          : `Pins (${rawItems.length})`);
      for (let idx = 0; idx < rawItems.length; idx++) {
        const item = rawItems[idx]!;
        const coord = item.point ?? item.coordinates;
        if (!isValidCoord(coord))
          throw new Error(`Invalid coordinates for pin #${idx + 1}.`);
        const label = String(item.label ?? item.title ?? `Pin ${idx + 1}`);
        const detailText = item.subtitle ?? item.note;
        features.push({
          type: "Feature",
          id: `pin-${idx + 1}`,
          geometry: { type: "Point", coordinates: coord },
          properties: {
            name: label,
            label,
            ...(item.subtitle ? { subtitle: String(item.subtitle) } : {}),
            ...(detailText && !item.subtitle ? { note: String(detailText) } : {}),
            ...(item.note && item.subtitle ? { note: String(item.note) } : {}),
            ...(isValidHexColor(item.color) ? { color: item.color } : {}),
            _annotationKind: "pin",
          },
        });
      }
      style = {
        labelProperty: "label",
        colorProperty: "color",
        pointRadius: 7,
        labelSize: 12,
        labelPlacement: "above",
      };
    } else if (kind === "stops") {
      const rawStops = Array.isArray(i.stops)
        ? i.stops
        : Array.isArray(i.items)
          ? i.items
          : [];
      if (!rawStops.length)
        throw new Error("Provide stops array for map_annotate stops.");
      defaultTitle = i.title ?? `Story stops (${rawStops.length})`;
      const coords: [number, number][] = [];
      for (let idx = 0; idx < rawStops.length; idx++) {
        const s = rawStops[idx]!;
        const coord = s.point ?? s.coordinates;
        if (!isValidCoord(coord))
          throw new Error(`Invalid coordinates for stop #${idx + 1}.`);
        coords.push(coord);
      }
      if (i.connect !== false && coords.length >= 2) {
        features.push({
          type: "Feature",
          id: "stops-path",
          geometry: { type: "LineString", coordinates: coords },
          properties: {
            name: `${defaultTitle} path`,
            _annotationKind: "stop-connector",
          },
        });
      }
      for (let idx = 0; idx < rawStops.length; idx++) {
        const s = rawStops[idx]!;
        const coord = s.point ?? s.coordinates;
        const stopNumber =
          typeof s.number === "number" && Number.isInteger(s.number) && s.number >= 1
            ? s.number
            : idx + 1;
        const caption = String(s.label ?? s.title ?? s.name ?? "").trim();
        const detailText = s.subtitle ?? s.note;
        features.push({
          type: "Feature",
          id: `stop-${stopNumber}`,
          geometry: { type: "Point", coordinates: coord },
          properties: {
            stop: stopNumber,
            stopNumber,
            name: caption || `Stop ${stopNumber}`,
            label: String(stopNumber),
            ...(s.subtitle ? { subtitle: String(s.subtitle) } : {}),
            ...(detailText && !s.subtitle ? { note: String(detailText) } : {}),
            ...(s.note && s.subtitle ? { note: String(s.note) } : {}),
            ...(isValidHexColor(s.color) ? { color: s.color } : {}),
            _annotationKind: "stop",
            ...(caption ? { _stopCaption: caption } : {}),
          },
        });
      }
      style = {
        labelProperty: "label",
        colorProperty: "color",
        pointRadius: 12,
        strokeWidth: 2.5,
        labelSize: 12,
        labelPlacement: "center",
      };
    } else if (kind === "ruler") {
      const pts: [number, number][] = Array.isArray(i.points)
        ? i.points
        : isValidCoord(i.from) && isValidCoord(i.to)
          ? [i.from, i.to]
          : [];
      if (pts.length < 2 || !pts.every(isValidCoord))
        throw new Error("Provide valid from/to or points (>=2) for map_annotate ruler.");
      let totalMeters = 0;
      const segments: Array<{
        from: [number, number];
        to: [number, number];
        distanceMeters: number;
        bearingDegrees: number;
        compass: string;
      }> = [];
      for (let idx = 0; idx < pts.length - 1; idx++) {
        const a = pts[idx]!;
        const b = pts[idx + 1]!;
        const d = geodesicDistanceMeters(a, b);
        const brg = initialBearingDegrees(a, b);
        totalMeters += d;
        segments.push({
          from: a,
          to: b,
          distanceMeters: Math.round(d * 10) / 10,
          bearingDegrees: Math.round(brg * 10) / 10,
          compass: compassDirection(brg),
        });
      }
      const overallBearing = initialBearingDegrees(pts[0]!, pts.at(-1)!);
      const compass = compassDirection(overallBearing);
      const distText = formatDistanceLabel(totalMeters);
      const label = i.label
        ? `${String(i.label)} · ${distText} · ${Math.round(overallBearing)}° ${compass}`
        : `${distText} · ${Math.round(overallBearing)}° ${compass}`;
      defaultTitle = i.title ?? `Ruler · ${distText}`;
      features.push({
        type: "Feature",
        id: "ruler-line",
        geometry: { type: "LineString", coordinates: pts },
        properties: {
          name: defaultTitle,
          label,
          distanceMeters: Math.round(totalMeters * 10) / 10,
          distanceKm: Math.round((totalMeters / 1000) * 1000) / 1000,
          bearingDegrees: Math.round(overallBearing * 10) / 10,
          compass,
          _annotationKind: "ruler",
        },
      });
      features.push({
        type: "Feature",
        id: "ruler-start",
        geometry: { type: "Point", coordinates: pts[0]! },
        properties: {
          name: "Ruler start",
          role: "start",
          _annotationKind: "ruler-end",
        },
      });
      features.push({
        type: "Feature",
        id: "ruler-end",
        geometry: { type: "Point", coordinates: pts.at(-1)! },
        properties: {
          name: "Ruler end",
          role: "end",
          distanceMeters: Math.round(totalMeters * 10) / 10,
          bearingDegrees: Math.round(overallBearing * 10) / 10,
          compass,
          _annotationKind: "ruler-end",
        },
      });
      style = {
        labelProperty: "label",
        pointRadius: 5,
        strokeWidth: 3,
        labelSize: 12,
        labelPlacement: "above",
      };
      extra = {
        distanceMeters: Math.round(totalMeters * 10) / 10,
        distanceKm: Math.round((totalMeters / 1000) * 1000) / 1000,
        distanceText: distText,
        bearingDegrees: Math.round(overallBearing * 10) / 10,
        bearingDeg: Math.round(overallBearing * 10) / 10,
        compass,
        segments,
      };
    } else {
      throw new Error(`Unsupported map_annotate kind: ${String(kind)}`);
    }

    const fc: FeatureCollection = { type: "FeatureCollection", features };
    const added = env.layers.add(
      fc,
      String(i.title || defaultTitle).slice(0, 80),
      defaultColor,
      undefined,
      style,
      [],
      { operation: "map_annotate", kind },
    );
    if (i.fit && added.bounds) {
      env.layers.fitBounds(added.bounds);
    }
    return {
      ...added,
      kind,
      ...extra,
      ...(i.fit && added.bounds ? { fitted: true } : {}),
    };
  }
  if (name === "map_appearance") {
    signal.throwIfAborted();
    if (!env.appearance) {
      throw new Error("Map appearance controls are unavailable in this host.");
    }
    return env.appearance.apply({
      layers: i.layers,
      theme: i.theme,
      reset: i.reset,
    });
  }
  if (name === "map_export") {
    signal.throwIfAborted();
    const format = i.format as ExportFormat;
    if (!["geojson", "csv", "gpx"].includes(format)) {
      throw new Error("Export format must be 'geojson', 'csv', or 'gpx'.");
    }
    let fc: FeatureCollection;
    let resolvedTitle = typeof i.title === "string" ? i.title.trim() : "";
    if (i.layer) {
      const layer =
        env.layers.getLayer(i.layer) ??
        env.layers
          .getSnapshot()
          .find((l) => l.title.toLowerCase() === String(i.layer).toLowerCase());
      if (!layer) throw new Error("Unknown drawing layer");
      fc = layer.collection;
      if (!resolvedTitle) resolvedTitle = layer.title;
    } else if (i.result) {
      const saved = await env.data.call("__resolve", { result: i.result }, signal);
      signal.throwIfAborted();
      fc = saved.collection;
      if (!resolvedTitle) resolvedTitle = String(i.result);
    } else {
      throw new Error("Provide either layer or result for map_export.");
    }
    const payload = serializeFeaturesForExport(fc, format, resolvedTitle || "Atlas export");
    const exportId = crypto.randomUUID();
    const url =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(new Blob([payload.content], { type: payload.mimeType }))
        : "";
    if (env.exports) {
      env.exports.set(exportId, {
        id: exportId,
        url,
        filename: payload.filename,
        mimeType: payload.mimeType,
        format: payload.format,
        bytes: payload.bytes,
        featureCount: payload.featureCount,
        title: resolvedTitle || payload.filename,
      });
      if (env.exports.size > 24) {
        const oldestKey = env.exports.keys().next().value;
        if (oldestKey) {
          const old = env.exports.get(oldestKey);
          if (old?.url) URL.revokeObjectURL(old.url);
          env.exports.delete(oldestKey);
        }
      }
    }
    return {
      exportId,
      filename: payload.filename,
      format: payload.format,
      mimeType: payload.mimeType,
      bytes: payload.bytes,
      featureCount: payload.featureCount,
      title: resolvedTitle || payload.filename,
    };
  }
  if (name === "map_style") {
    const { layer, ...update } = i;
    return env.layers.restyle(layer, update);
  }
  if (name === "map_undo") {
    signal.throwIfAborted();
    return env.layers.undo(i.layer);
  }
  // map_view
  if (!!i.layer === !!i.result)
    throw new Error("Provide either layer or result");
  if (i.layer) {
    signal.throwIfAborted();
    env.layers.fit(i.layer);
  } else {
    const saved = await env.data.call("__resolve", { result: i.result }, signal);
    signal.throwIfAborted();
    env.layers.fitBounds(drawingBounds(saved.collection));
  }
  return { fitted: i.layer ?? i.result };
}

export async function executeDeviceRoutingTool(
  env: ToolHandlerEnv,
  name: "route" | "isochrone",
  i: any,
  beforeBytes: number,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  if (!env.router)
    throw new Error("Selected maps do not provide compatible routing graphs");
  env.setRouterProgress(progress);
  const cancel = () => env.router?.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const r =
      name === "route"
        ? await env.router.route(i.start, i.end, i.profile as TransportMode)
        : await env.router.isochrone(
            i.start,
            i.bands,
            i.profile as TransportMode,
          );
    signal.throwIfAborted();
    const meta: ResultMeta = {
      status: r.status,
      profile: i.profile,
      snapshot: r.snapshot,
      snapshots: env.readers.map((reader) => reader.index.manifest.snapshot),
      scope: "retained-source-data",
      computeMs: r.computeMs,
      sourceBytes: env.sourceBytes() - beforeBytes,
    };
    if (r.status === "found") {
      Object.assign(meta, {
        meters: r.meters,
        seconds: r.seconds,
        visited: r.visited,
        start: r.start,
        end: r.end,
      });
      return await env.data.call(
        "__save",
        {
          collection: collection({
            type: "LineString",
            coordinates: r.coordinates,
          }),
          meta,
        },
        signal,
      );
    }
    if (r.status === "reachable") {
      Object.assign(meta, {
        approximate: true,
        resolutionMeters: r.resolutionMeters,
        bands: r.contours.features.map((f) => f.properties),
        visited: r.visited,
      });
      return await env.data.call(
        "__save",
        { collection: r.contours, meta },
        signal,
      );
    }
    return {
      ...meta,
      ...("reason" in r ? { reason: r.reason } : {}),
      ...("missing" in r ? { missingCells: r.missing.length } : {}),
    };
  } finally {
    signal.removeEventListener("abort", cancel);
    env.setRouterProgress(undefined);
  }
}
