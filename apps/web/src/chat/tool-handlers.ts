import type { FeatureCollection, Position } from "geojson";
import {
  serializeFeaturesForExport,
  type ExportFormat,
  type ExportPayload,
} from "../../../../packages/chat/src/export-formats";
import {
  collection,
  drawingBounds,
  type ResultMeta,
} from "../../../../packages/chat/src/geometry";
import {
  BASE_DISPLAY_LAYERS,
  type BaseDisplayLayer,
  type Bounds,
  type MapAnnotateRequest,
  type MapAppearanceRequest,
  type MapCameraRequest,
  type MapExportRequest,
} from "../../../../packages/chat/src/host-adapter";
import {
  buildAnnotationLayer,
  compassDirection,
  geodesicDistanceMeters,
  initialCompassBearing,
  normalizeMapAppearanceRequest,
  normalizeMapCameraRequest,
  normalizeMapExportRequest,
} from "../../../../packages/chat/src/map-tools";
import { project } from "../../../../packages/format/src/index";
import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { OperationInputs } from "../../../../packages/operations/src/index";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import type {
  RouteResult,
  TransportMode,
} from "../../../../packages/routing/src/index";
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

export {
  BASE_DISPLAY_LAYERS,
  compassDirection,
  geodesicDistanceMeters,
  initialCompassBearing as initialBearingDegrees,
  serializeFeaturesForExport,
  type ExportFormat,
  type ExportPayload,
};

export type BaseDisplayLayerKey = BaseDisplayLayer;

export interface AttachedImageEntry {
  info: ImageInfo;
  pixels: ScanPixels;
  alignment?: Registration;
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

  let effectiveName = name;
  let args = i ?? {};
  if (name === "acquisition_op") {
    const { action, ...rest } = args;
    const mapped = {
      catalog: "acquisition_catalog",
      plan: "acquisition_plan",
      save: "acquisition_save",
      status: "acquisition_status",
    }[String(action)];
    if (!mapped) {
      throw Error(
        `Invalid acquisition_op action '${String(action)}'. Expected catalog, plan, save, or status.`,
      );
    }
    effectiveName = mapped;
    args = rest;
  }

  if (effectiveName === "acquisition_plan") {
    if (!Array.isArray(args.families) || !args.families.length) {
      throw Error(
        "acquisition_op(action='plan') requires families, polygon, minZoom, and maxZoom.",
      );
    }
    for (const f of args.families) {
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
  } else if (effectiveName === "acquisition_save" && !args.id) {
    throw Error("acquisition_op(action='save') requires a planned job id.");
  }

  const action = {
    acquisition_catalog: "catalog",
    acquisition_plan: "plan",
    acquisition_save: "acquire",
    acquisition_status: "list",
  }[effectiveName]!;
  return env.acquisition.call(
    action,
    effectiveName === "acquisition_plan"
      ? {
          ...args,
          paddingCells: args.paddingCells ?? 1,
          sourceIds: args.sourceIds ?? [...new Set(env.acquisition.sourceIds)],
        }
      : args,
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
  let effectiveName = name;
  let args = i ?? {};
  if (name === "image_op") {
    const { action, ...rest } = args;
    const mapped = {
      register: "image_register",
      trace: "image_trace",
      trace_color: "image_trace_color",
    }[String(action)];
    if (!mapped) {
      throw Error(
        `Invalid image_op action '${String(action)}'. Expected register, trace, or trace_color.`,
      );
    }
    effectiveName = mapped;
    args = rest;
  }

  const image = env.images.get(args.image);
  if (!image)
    throw Error("Unknown image. Use the ID of an attachment in this chat.");
  if (effectiveName === "image_register") {
    if (!Array.isArray(args.controls) || args.controls.length < 3) {
      throw Error("image_op(action='register') requires at least 3 controls.");
    }
    const alignment = registerImage(args.controls);
    image.alignment = alignment;
    return {
      image: args.image,
      landmarks: alignment.controls.length,
      fitRmsMeters: alignment.fitRmsMeters,
      note:
        alignment.fitRmsMeters === null
          ? "Three landmarks determine the fit. Accuracy is unmeasured."
          : "Fit residual measures agreement at landmarks. Placement elsewhere is approximate.",
    };
  }
  if (!image.alignment)
    throw Error("Align this image with image_op(action='register') first.");
  const provenance = {
    method: "Approximate scan tracing",
    image: image.info,
    controls: image.alignment.controls,
    fitRmsMeters: image.alignment.fitRmsMeters,
  };
  if (effectiveName === "image_trace_color") {
    if (!Array.isArray(args.sample) || !args.title) {
      throw Error(
        "image_op(action='trace_color') requires sample [x, y] and title.",
      );
    }
    progress("Tracing color regions off the main thread…");
    const {
      collection: fc,
      sampledColor,
      omitted,
    } = await traceScanColorAsync(
      image.pixels,
      image.alignment,
      args,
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
          args.title,
          sampledColor,
          undefined,
          { fillOpacity: 0.65, strokeWidth: 0.6 },
          [],
          {
            ...provenance,
            sample: args.sample,
            region: args.region,
            tolerance: args.tolerance ?? 32,
          },
        ),
      );
    }
    return result;
  }
  if (!Array.isArray(args.paths) || !args.paths.length || !args.title) {
    throw Error("image_op(action='trace') requires paths and title.");
  }
  const fc = traceImage(image.info, image.alignment, args.paths);
  return env.layers.add(
    fc,
    args.title,
    args.color,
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
    const overviewScope =
      (i.scope as "maps" | "drawings" | "all" | undefined) ?? "all";
    const overviewBoxes: Bounds[] = [];
    if (i.action === "overview") {
      if (overviewScope === "maps" || overviewScope === "all") {
        for (const r of env.readers) {
          const b = r.index?.manifest?.bounds;
          if (b && b.length === 4) overviewBoxes.push(b as Bounds);
        }
      }
      if (
        overviewScope === "drawings" ||
        overviewScope === "all" ||
        !overviewBoxes.length
      ) {
        const db = env.layers.boundsOfVisible();
        if (db) overviewBoxes.push(db);
      }
    }
    const cameraInput: MapCameraRequest =
      i.action === "fly_to"
        ? { ...i, zoom: i.zoom ?? env.map.zoom }
        : (i as MapCameraRequest);
    const normalized = normalizeMapCameraRequest(cameraInput, overviewBoxes);
    if (normalized.action === "fly_to") {
      env.map.center = project(normalized.center[0], normalized.center[1]);
      env.map.zoom = normalized.zoom;
      env.map.invalidate();
      return {
        action: "fly_to",
        center: normalized.center,
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    if (normalized.action === "overview") {
      if (normalized.bounds) env.layers.fitBounds(normalized.bounds);
      else env.map.fit();
      return {
        action: "overview",
        scope: normalized.scope,
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    if (normalized.target === "bounds" && normalized.bounds) {
      env.layers.fitBounds(normalized.bounds);
      return {
        action: "fit",
        fitted: "bounds",
        ...(normalized.paddingPx !== undefined
          ? { paddingPx: normalized.paddingPx }
          : {}),
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    if (normalized.target === "layer" && normalized.layer) {
      env.layers.fit(normalized.layer);
      return {
        action: "fit",
        fitted: normalized.layer,
        ...(normalized.paddingPx !== undefined
          ? { paddingPx: normalized.paddingPx }
          : {}),
        zoom: env.map.zoom,
        bounds: env.map.viewBounds(),
      };
    }
    const saved = await env.data.call(
      "__resolve",
      { result: normalized.result },
      signal,
    );
    signal.throwIfAborted();
    env.layers.fitBounds(drawingBounds(saved.collection));
    return {
      action: "fit",
      fitted: normalized.result,
      ...(normalized.paddingPx !== undefined
        ? { paddingPx: normalized.paddingPx }
        : {}),
      zoom: env.map.zoom,
      bounds: env.map.viewBounds(),
    };
  }
  if (name === "map_annotate") {
    signal.throwIfAborted();
    const req: MapAnnotateRequest =
      i.kind === "pin"
        ? {
            kind: "pin",
            title: i.title,
            point: i.point ?? i.coordinates,
            label: i.label ?? i.title ?? "Pin",
            subtitle: i.subtitle ?? i.note,
            color: i.color,
            fit: i.fit,
          }
        : i.kind === "stops"
          ? {
              kind: "stops",
              title: i.title,
              stops: (i.stops ?? i.items ?? []).map((s: any, idx: number) => ({
                point: s.point ?? s.coordinates,
                label: s.label ?? s.title ?? s.name ?? `Stop ${idx + 1}`,
                subtitle: s.subtitle ?? s.note,
                number: s.number,
              })),
              connect: i.connect,
              color: i.color,
              fit: i.fit,
            }
          : i.kind === "ruler"
            ? {
                kind: "ruler",
                title: i.title,
                from: i.from ?? i.points?.[0],
                to: i.to ?? i.points?.[i.points.length - 1],
                label: i.label,
                color: i.color,
                fit: i.fit,
              }
            : i;
    const built = buildAnnotationLayer(req);
    const added = env.layers.add(
      built.collection,
      built.title,
      built.color,
      undefined,
      built.style,
      built.legend,
      built.meta,
    );
    if (built.fit && added.bounds) {
      env.layers.fitBounds(added.bounds);
    }
    return {
      ...added,
      ...built.summary,
      ...(built.fit && added.bounds ? { fitted: true } : {}),
    };
  }
  if (name === "map_appearance") {
    signal.throwIfAborted();
    if (!env.appearance) {
      throw new Error("Map appearance controls are unavailable in this host.");
    }
    const normalized = normalizeMapAppearanceRequest(i as MapAppearanceRequest);
    return env.appearance.apply({
      ...(Object.keys(normalized.layers).length
        ? { layers: normalized.layers }
        : {}),
      ...(normalized.theme !== undefined ? { theme: normalized.theme } : {}),
      ...(normalized.reset ? { reset: true } : {}),
    });
  }
  if (name === "map_export") {
    signal.throwIfAborted();
    const normalized = normalizeMapExportRequest(i as MapExportRequest);
    let fc: FeatureCollection;
    let resolvedTitle = normalized.title ?? "";
    if (normalized.target === "layer") {
      const layer =
        env.layers.getLayer(normalized.ref) ??
        env.layers
          .getSnapshot()
          .find(
            (l) => l.title.toLowerCase() === normalized.ref.toLowerCase(),
          );
      if (!layer) throw new Error("Unknown drawing layer");
      fc = layer.collection;
      if (!resolvedTitle) resolvedTitle = layer.title;
    } else {
      const saved = await env.data.call(
        "__resolve",
        { result: normalized.ref },
        signal,
      );
      signal.throwIfAborted();
      fc = saved.collection;
      if (!resolvedTitle) resolvedTitle = normalized.ref;
    }
    const payload = serializeFeaturesForExport(
      fc,
      normalized.format,
      resolvedTitle || "Atlas export",
    );
    const exportId = crypto.randomUUID();
    const url =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(
            new Blob([payload.content], { type: payload.mimeType }),
          )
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
  // Legacy map_view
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

async function drawRouteResult(
  env: ToolHandlerEnv,
  result: any,
  profile: string,
  signal: AbortSignal,
) {
  if (typeof result?.result !== "string") return result;
  const saved = await env.data.call(
    "__resolve",
    { result: result.result },
    signal,
  );
  signal.throwIfAborted();
  const added = env.layers.add(
    saved.collection,
    `Route · ${profile}`,
    "#2563eb",
    result.result,
    { strokeWidth: 4, ...saved.meta?.style },
    saved.meta?.legend,
    saved.meta,
  );
  if (added.bounds) env.layers.fitBounds(added.bounds);
  return {
    ...result,
    layer: added.layer,
    ...(added.bounds ? { fitted: true } : {}),
  };
}

async function executeMultiStopRoute(
  env: ToolHandlerEnv,
  stops: [number, number][],
  profile: TransportMode,
  beforeBytes: number,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  if (env.mode === "device" && !env.router)
    throw new Error("Selected maps do not provide compatible routing graphs");
  env.setRouterProgress(progress);
  const cancel = () => env.router?.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const totalLegs = stops.length - 1;
    const allCoords: Position[] = [];
    const legs: Array<{
      leg: number;
      meters: number;
      seconds?: number;
      visited: number;
    }> = [];
    let totalMeters = 0;
    let totalSeconds = 0;
    let hasSeconds = true;
    let totalVisited = 0;
    let totalComputeMs = 0;
    let firstSnapshot = "";
    let firstStart: unknown;
    let lastEnd: unknown;

    for (let k = 0; k < totalLegs; k++) {
      signal.throwIfAborted();
      progress(`Routing leg ${k + 1}/${totalLegs}…`);
      const a = stops[k]!;
      const b = stops[k + 1]!;
      const r: RouteResult =
        env.mode === "device"
          ? await env.router!.route(a, b, profile)
          : await env.hostOperation(
              "route",
              { start: a, end: b, profile },
              signal,
            );
      signal.throwIfAborted();
      totalComputeMs += r.computeMs ?? 0;
      if (r.status !== "found") {
        return {
          status: r.status,
          profile,
          failedLeg: k + 1,
          completedLegs: k,
          totalLegs,
          meters: totalMeters,
          ...(hasSeconds ? { seconds: totalSeconds } : {}),
          snapshots: env.sourceSnapshots(),
          scope: "retained-source-data",
          computeMs: totalComputeMs,
          sourceBytes: env.sourceBytes() - beforeBytes,
          ...("reason" in r ? { reason: r.reason } : {}),
          ...("missing" in r ? { missingCells: r.missing.length } : {}),
        };
      }
      if (!firstSnapshot) firstSnapshot = r.snapshot;
      if (!firstStart) firstStart = r.start;
      lastEnd = r.end;
      totalMeters += r.meters;
      if (typeof r.seconds === "number") totalSeconds += r.seconds;
      else hasSeconds = false;
      totalVisited += r.visited;
      legs.push({
        leg: k + 1,
        meters: r.meters,
        ...(typeof r.seconds === "number" ? { seconds: r.seconds } : {}),
        visited: r.visited,
      });
      for (const coord of r.coordinates) {
        const prev = allCoords[allCoords.length - 1];
        if (prev && prev[0] === coord[0] && prev[1] === coord[1]) continue;
        allCoords.push(coord);
      }
    }

    const meta: ResultMeta = {
      status: "found",
      profile,
      snapshot: firstSnapshot,
      snapshots: env.sourceSnapshots(),
      scope: "retained-source-data",
      computeMs: totalComputeMs,
      sourceBytes: env.sourceBytes() - beforeBytes,
      meters: totalMeters,
      ...(hasSeconds ? { seconds: totalSeconds } : {}),
      visited: totalVisited,
      waypoints: stops.length - 2,
      legs,
      start: firstStart,
      end: lastEnd,
    };
    return await env.data.call(
      "__save",
      {
        collection: collection({
          type: "LineString",
          coordinates: allCoords,
        }),
        meta,
      },
      signal,
    );
  } finally {
    signal.removeEventListener("abort", cancel);
    env.setRouterProgress(undefined);
  }
}

export async function executeRoutingTool(
  env: ToolHandlerEnv,
  name: "route" | "isochrone",
  i: any,
  beforeBytes: number,
  signal: AbortSignal,
  progress: WaypointProgress,
) {
  if (name === "route" && Array.isArray(i.waypoints) && i.waypoints.length > 0) {
    const stops: [number, number][] = [i.start, ...i.waypoints, i.end];
    const routed = await executeMultiStopRoute(
      env,
      stops,
      i.profile as TransportMode,
      beforeBytes,
      signal,
      progress,
    );
    return i.draw ? drawRouteResult(env, routed, i.profile, signal) : routed;
  }

  let routed: any;
  if (env.mode === "server") {
    const serverArgs =
      name === "route"
        ? { start: i.start, end: i.end, profile: i.profile }
        : i;
    routed = await env.data.call(name, serverArgs, signal, progress);
  } else {
    routed = await executeDeviceRoutingTool(
      env,
      name,
      i,
      beforeBytes,
      signal,
      progress,
    );
  }
  return name === "route" && i.draw
    ? drawRouteResult(env, routed, i.profile, signal)
    : routed;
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
