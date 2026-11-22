import geojsonvt from "geojson-vt";
import { project, TILE_EXTENT } from "../../packages/format/src";
import { splitTile } from "../../packages/format/src/tiles";
import { encodeTile } from "../../packages/cli/src/tile-codec";
import { displayMinZoom } from "../../packages/cli/src/display";
import type { FeatureCollection } from "geojson";
import { buildFeatures } from "../../packages/features/src/compile";
import { PagedFeatureWriter } from "../../packages/features/src/paged-build";
import { AtlasFeatures } from "../../packages/features/src";
import {
  encodePackage,
  type InputBlock,
} from "../../packages/format/src/writer";
import { sha256, type Manifest } from "../../packages/format/src";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import {
  prepareReach,
  reachFamily,
  reachBlocks,
  type ReachRecipe,
} from "../../packages/scene/src/reach";

export const recipe: ReachRecipe = {
  ids: {
    water: "relation/75",
    island: "way/174269668",
    bridge: "way/22980799",
    paving: "way/208020915",
  },
  bounds: [16.4244, 48.2247, 16.4364, 48.2346],
  south: [16.4335, 48.2248],
  north: [16.4298, 48.2345],
  walkFrom: [16.43125, 48.227201],
  walkTo: [16.4313115, 48.227201],
};
const fixture = new URL("./reach.osm.pbf", import.meta.url);
const selection: Record<string, { id: string; cls: number }> = {
  a151: { id: recipe.ids.water, cls: 1 },
  a348539336: { id: recipe.ids.island, cls: 0 },
  w22980799: { id: recipe.ids.bridge, cls: 3 },
  a416041830: { id: recipe.ids.paving, cls: 3 },
};
export async function sources() {
  const raw = await Bun.file(fixture).bytes(),
    hash = await sha256(raw);
  if (
    hash !== "c49321190c345a21cc424d60b14ec6219804c91b1218745e5a1baef5b7c95126"
  )
    throw Error("Reach PBF fingerprint mismatch");
  const proc = Bun.spawnSync(
    ["osmium", "export", fixture.pathname, "-u", "type_id", "-f", "geojson"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode)
    throw Error("osmium export failed: " + proc.stderr.toString());
  const fc: FeatureCollection = JSON.parse(proc.stdout.toString());
  const source: FeatureCollection = {
    type: "FeatureCollection",
    features: fc.features
      .filter((f) => String(f.id) in selection)
      .map((f) => {
        const { id, cls } = selection[String(f.id)];
        return {
          ...f,
          id,
          properties: {
            id,
            class: cls,
            name: f.properties?.name ?? "",
            tags: f.properties ?? {},
          },
        };
      }),
  };
  if (source.features.length !== 4)
    throw Error("Incomplete reach source export");
  return { source, hash };
}
export const openArchive = (bytes: Uint8Array<ArrayBuffer>) =>
  new AtlasReader(new FileSource(new Blob([bytes]))).open();
export async function lookups(
  reader: AtlasReader,
  kinds: ("roads" | "water" | "land")[] = ["roads", "water", "land"],
) {
  const features = new AtlasFeatures(reader);
  const results = await Promise.all(
    kinds.map((kind) => features.query({ kind, bounds: recipe.bounds })),
  );
  return results.flatMap((r) => r.features);
}
export async function buildPilot(includeScene: boolean) {
  const { source, hash } = await sources();
  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: "Großes Gänsehäufel · river reach pilot",
    source: {
      url: "https://www.openstreetmap.org/relation/75",
      sha256: hash,
      attribution: "© OpenStreetMap contributors · ODbL 1.0",
    },
    bounds: [16.4244, 48.2132, 16.4385, 48.2388],
    minZoom: 10,
    maxZoom: 16,
    tileLayers: ["land", "water", "roads"],
    features: 4,
    peaks: 0,
    places: [],
    families: [],
    capabilities: ["feature-extraction", "vector-rendering"],
    limitations: [
      "Four selected source features; incomplete obstacle and access coverage.",
    ],
    featureKinds: ["land", "water", "roads"],
    featureZoom: 12,
    featureSchema: 2,
  };
  const inputs: InputBlock[] = [];
  const add = async (input: InputBlock) => {
    const compressed = Bun.gzipSync(new Uint8Array(input.bytes));
    inputs.push(
      compressed.length < input.bytes.length
        ? {
            ...input,
            bytes: compressed,
            codec: "gzip",
            rawLength: input.bytes.length,
          }
        : input,
    );
  };
  const vt = geojsonvt(source, {
    maxZoom: manifest.maxZoom,
    extent: TILE_EXTENT,
    buffer: 0,
    tolerance: TILE_EXTENT / 512,
  });
  const [w, s, e, n] = manifest.bounds,
    nw = project(w, n),
    se = project(e, s);
  for (let z = manifest.minZoom; z <= manifest.maxZoom; z++) {
    const scale = 2 ** z;
    for (let x = Math.floor(nw[0] * scale); x <= Math.floor(se[0] * scale); x++)
      for (
        let y = Math.floor(nw[1] * scale);
        y <= Math.floor(se[1] * scale);
        y++
      ) {
        const visible = vt
          .getTile(z, x, y)
          ?.features.filter((f) => displayMinZoom(f.tags ?? {}) <= z);
        if (visible?.length)
          for (const part of splitTile(encodeTile(visible)))
            await add({
              key: `tile/${part.layer}/${z}/${x}/${y}`,
              z,
              x,
              y,
              features: part.features,
              bytes: part.bytes,
            });
      }
  }
  const writer = new PagedFeatureWriter({ add });
  const unique = new Map<
    string,
    import("../../packages/features/src").MapFeature
  >();
  for (const [key, rows] of buildFeatures(source)) {
    await writer.cell(key, rows);
    for (const row of rows) unique.set(row.id, row);
  }
  if (includeScene) {
    const prepared = prepareReach([...unique.values()], recipe, hash);
    manifest.families = [reachFamily(manifest, recipe.bounds)];
    for (const block of reachBlocks(prepared)) await add(block);
  }
  return encodePackage(manifest, inputs, { paged: true });
}
