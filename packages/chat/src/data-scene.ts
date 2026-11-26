import type { Feature, FeatureCollection } from "geojson";
import type { AtlasReader } from "../../format/src/reader";
import { objectOperation } from "../../objects/src/tools";
import { boundaryOperation } from "../../boundaries/src/tools";
import {
  hasRegion,
  sceneDrawing,
  sceneSummary,
} from "../../scene/src/regional";
import {
  autoDrawing,
  findAnchors,
  hasAutoScene,
  sceneScope,
} from "../../scene/src/automatic";
import type { GeometryResults } from "./geometry";

export async function runAutoSceneTool(
  readers: AtlasReader[],
  results: GeometryResults,
  name: "scene_find" | "scene_sketch",
  input: any,
  signal: AbortSignal,
) {
  const sources = readers.filter(
    (r) =>
      hasAutoScene(r.index.manifest) &&
      (!input.dataset || input.dataset === r.index.manifest.snapshot),
  );
  if (sources.length !== 1)
    throw Error("Choose one map with an AI scene by dataset snapshot.");
  const r = sources[0]!,
    snapshot = r.index.manifest.snapshot;
  if (name === "scene_find") {
    return {
      snapshot,
      scope: sceneScope,
      ...(await findAnchors(r, input, signal)),
    };
  }
  const fc = await autoDrawing(r, input.page, input.id, input.waterIds);
  signal.throwIfAborted();
  return results.save(fc, {
    operation: name,
    snapshot,
    source: r.index.manifest.source.sha256,
    ids: fc.features.map((f) => f.id),
  });
}

export async function runRegionalSceneTool(
  readers: AtlasReader[],
  results: GeometryResults,
  name: "scene_read" | "scene_geometry",
  input: any,
  signal: AbortSignal,
) {
  const sources = readers.filter(
    (r) =>
      hasRegion(r.index.manifest) &&
      (!input.dataset || r.index.manifest.snapshot === input.dataset),
  );
  if (sources.length !== 1)
    throw Error(
      "Choose exactly one compatible regional scene by dataset snapshot.",
    );
  const r = sources[0]!;
  const snapshot = r.index.manifest.snapshot;
  if (name === "scene_read")
    return { snapshot, ...(await sceneSummary(r, input.area)) };
  const fc = await sceneDrawing(r, input.area, input.ids);
  signal.throwIfAborted();
  return results.save(fc, {
    operation: name,
    snapshot,
    source: r.index.manifest.source.sha256,
    area: input.area,
    ids: input.ids,
    scope: "prepared-regional-scene",
  });
}

export async function runObjectTool(
  readers: AtlasReader[],
  results: GeometryResults,
  name: string,
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const result = await objectOperation(readers, name, input, signal, progress);
  if (name === "object_get" && "features" in result) {
    const { features, ...meta } = result;
    return {
      ...results.save(
        { type: "FeatureCollection", features: features as Feature[] },
        { operation: name, ...meta },
      ),
      ...meta,
    };
  }
  return result;
}

export async function runBoundaryTool(
  readers: AtlasReader[],
  results: GeometryResults,
  name: "boundary_search" | "boundary_lookup",
  input: any,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const result = await boundaryOperation(readers, name, input, signal, progress);
  const collection: FeatureCollection =
    "matches" in result
      ? {
          type: "FeatureCollection",
          features: result.matches.map((r: any) => ({
            type: "Feature",
            id: r.id,
            properties: { ...r, coordinates: undefined },
            geometry: { type: "Point", coordinates: r.coordinates },
          })),
        }
      : { type: "FeatureCollection", features: result.features };
  const { features: _features, ...meta } = {
    ...result,
    features: undefined,
  };
  return {
    ...results.save(collection, { operation: name, ...meta }),
    ...meta,
  };
}
