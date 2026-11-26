import {
  collection,
  drawingBounds,
  type ResultMeta,
} from "../../../../packages/chat/src/geometry";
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

export interface ToolHandlerEnv {
  mode: "device" | "server";
  map: WorkspaceMap;
  readers: AtlasReader[];
  data: ChatDataClient;
  layers: ChatLayers;
  code: CodeClient;
  router?: WorkerRouter;
  acquisition?: BrowserAcquisition;
  images: Map<string, AttachedImageEntry>;
  screenshots: Map<string, string>;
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
    return env.layers.add(
      saved.collection,
      i.title,
      i.color,
      i.result,
      { ...saved.meta?.style, ...i.style },
      i.legend ?? saved.meta?.legend,
      saved.meta,
    );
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
