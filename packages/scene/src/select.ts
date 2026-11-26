import { SceneWriter } from "./writer";
import type { BlockWriter } from "../../cli/src/stream-writer";
import type { Block } from "../../format/src";
import type { AtlasReader } from "../../format/src/reader";
import { bounds, type Polygon } from "../../offline/src/geometry";
import booleanIntersects from "@turf/boolean-intersects";
import type { Polygon as PolygonGeometry } from "geojson";
import {
  anchorPage,
  autoIndex,
  overlaps,
  packKey,
  pageKey,
  readShape,
  rootBlock,
  ROOT,
} from "./automatic";

/** Retain intersecting anchors and their linked evidence so drawings keep their source geometry. */
export async function* selectedAnchors(
  reader: AtlasReader,
  polygon: Polygon,
  signal: AbortSignal,
  used = (_key: string) => {},
) {
  const box = bounds(polygon),
    outline: PolygonGeometry = {
      type: "Polygon",
      coordinates: [[...polygon, polygon[0]!]],
    };
  const index = await autoIndex(reader);
  used(ROOT);
  for (const [page, meta] of index.pages.entries()) {
    signal.throwIfAborted();
    if (!overlaps(meta.bounds, box)) continue;
    let pageRecorded = false;
    for (const anchor of await anchorPage(reader, page)) {
      if (!overlaps(anchor.bounds, box)) continue;
      const geometry = await readShape(reader, anchor);
      if (!booleanIntersects(geometry, outline)) continue;
      // Record pageKey and shape packs only after confirming an intersecting anchor.
      if (!pageRecorded) {
        used(pageKey(page));
        pageRecorded = true;
      }
      used(packKey(anchor.pack));
      for (const water of anchor.water) used(packKey(water.pack));
      yield { anchor, geometry };
    }
  }
}

export async function writeSceneExcerpt(
  reader: AtlasReader,
  polygon: Polygon,
  signal: AbortSignal,
  writer: BlockWriter,
) {
  const scene = new SceneWriter(writer);
  for await (const { anchor, geometry } of selectedAnchors(
    reader,
    polygon,
    signal,
  )) {
    const pack = await scene.shape(anchor.id, () => geometry),
      water = [];
    for (const w of anchor.water)
      water.push({
        ...w,
        pack: await scene.shape(w.id, () => readShape(reader, w)),
      });
    await scene.anchor({ ...anchor, pack, water });
  }
  await scene.finish();
}
export async function sceneDependencies(
  reader: AtlasReader,
  polygon: Polygon,
  signal: AbortSignal,
) {
  const used = new Set<Block>();
  for await (const _ of selectedAnchors(reader, polygon, signal, (key) => {
    const block = rootBlock(reader, key);
    if (!block) throw Error("Missing AI scene block " + key);
    used.add(block);
  })) {
    /* Planning and writing use the same geometry selection. */
  }
  return [...used];
}
