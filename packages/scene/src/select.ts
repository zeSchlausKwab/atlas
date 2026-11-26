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
  ROOT,
} from "./automatic";

/** Retain intersecting anchors and their linked evidence so drawings keep their source geometry. */
export async function* selectedAnchors(
  reader: AtlasReader,
  polygon: Polygon,
  signal: AbortSignal,
  used = (key: string) => {},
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
    used(pageKey(page));
    for (const anchor of await anchorPage(reader, page)) {
      if (!overlaps(anchor.bounds, box)) continue;
      used(packKey(anchor.pack));
      const geometry = await readShape(reader, anchor);
      if (!booleanIntersects(geometry, outline)) continue;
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
  const descriptors = new Map(
    reader.index.blocks
      .filter((b) => b.key.startsWith("ai-scene/"))
      .map((b) => [b.key, b]),
  );
  const used = new Set<Block>();
  for await (const _ of selectedAnchors(reader, polygon, signal, (key) => {
    const block = descriptors.get(key);
    if (!block) throw Error("Missing AI scene block " + key);
    used.add(block);
  })) {
    /* Planning and writing use the same geometry selection. */
  }
  return [...used];
}
