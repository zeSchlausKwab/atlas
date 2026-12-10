import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import geojsonvt from "geojson-vt";
import type {
  Feature,
  FeatureCollection,
  LineString,
  MultiLineString,
  Polygon,
  MultiPolygon,
  Point,
} from "geojson";
import { geomBboxClip } from "../../spatial/src/geom";
import { BoundaryWriter } from "../../boundaries/src/build";
import { StreamWriter } from "../../cli/src/stream-writer";
import { AtlasReader, FileSource } from "../../format/src/reader";
import { TILE_EXTENT, type Manifest, type Place } from "../../format/src/index";
import {
  encodeTil3,
  TIL3_LAYER_CLASS,
  TIL3_SUBCLASS,
  type Til3FeatureInput,
} from "../../format/src/tiles";
import { familyCatalog } from "../../format/src/families";
import { encodePlaces } from "../../labels/src/places";
import { NO_SIZE_LIMIT } from "./capacity";
import type { PackageSelection, PreparationProgress } from "./selection";

export const NATURAL_EARTH_REVISION =
  "f1890d9f152c896d250a77557a5751a93d494776";
const base = `https://raw.githubusercontent.com/nvkelso/natural-earth-vector/${NATURAL_EARTH_REVISION}/geojson/`;
export const WORLD_INPUTS = [
  {
    name: "ne_50m_admin_0_countries",
    bytes: 3083490,
    sha256: "3e458fc036ad0a66411f2c1e6cac49c5d7bfb81cb1123bc513b22511a2b7fdeb",
  },
  {
    name: "ne_50m_ocean",
    bytes: 1383426,
    sha256: "5b810162af4b20805838cfd766ef1a445c350cf6aafc8b589515daef30033adf",
  },
  {
    name: "ne_50m_lakes",
    bytes: 876018,
    sha256: "d350b75978b26fe839b797c2c529b2fb8f47fb3983c03f4964e36d5df9378a52",
  },
  {
    name: "ne_50m_populated_places",
    bytes: 3350885,
    sha256: "da4662b7bbfeb897d02f228c5839131dce27acff5717630f91ccff4f67828ee7",
  },
].map((v) => ({ ...v, url: base + v.name + ".geojson" }));
export const WORLD_BORDER_LINES_INPUT = {
  name: "ne_50m_admin_0_boundary_lines_land",
  bytes: 760189,
  sha256: "2faac4f6b34386f3d21b6e018cf151f241f00e5c936d44dd17d7d9bfb147fa48",
  url: base + "ne_50m_admin_0_boundary_lines_land.geojson",
};
export const WORLD_SOURCE_BYTES = WORLD_INPUTS.reduce((n, v) => n + v.bytes, 0);
export const WORLD_WORKSPACE_ALLOWANCE = 1024 ** 3;
const BOUNDS: [number, number, number, number] = [-180, -85, 180, 85];
const sha = (b: Uint8Array | string) =>
  new Bun.CryptoHasher("sha256").update(b).digest("hex");
export const WORLD_FINGERPRINT = sha(JSON.stringify(WORLD_INPUTS));
export function worldOverviewSelection(
  name: unknown = "World overview · Natural Earth",
): PackageSelection {
  if (typeof name !== "string" || !name.trim() || name.length > 80)
    throw Error("Map name must contain 1–80 characters");
  return {
    name: name.trim(),
    snapshot: WORLD_FINGERPRINT,
    polygon: [
      [-180, -85],
      [180, -85],
      [180, 85],
      [-180, 85],
      [-180, -85],
    ],
    minZoom: 0,
    maxZoom: 6,
    layers: ["land", "water"],
    placeNames: true,
    streetNames: false,
    pois: false,
    profiles: [],
    search: false,
    reverse: false,
    peaks: false,
    featureKinds: ["boundaries"],
    boundaryMaxAdminLevel: 2,
    paddingCells: 0,
    maxBytes: NO_SIZE_LIMIT,
  };
}
/** Fixed public inputs only. Cached files are authenticated on every build. */
export async function worldInput(
  cache: string,
  input: (typeof WORLD_INPUTS)[number],
  signal: AbortSignal,
) {
  await mkdir(cache, { recursive: true });
  const path = join(cache, input.name + ".geojson"),
    file = Bun.file(path);
  signal.throwIfAborted();
  if (await file.exists()) {
    if (file.size === input.bytes) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (sha(bytes) === input.sha256)
        return JSON.parse(new TextDecoder().decode(bytes));
    }
    await rm(path);
  }
  const response = await fetch(input.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
  });
  if (!response.ok || !response.body)
    throw Error(`Natural Earth download failed: HTTP ${response.status}`);
  const reader = response.body.getReader(),
    bytes = new Uint8Array(input.bytes);
  let offset = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length)
        throw Error("Natural Earth source exceeds pinned size");
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== input.bytes || sha(bytes) !== input.sha256)
    throw Error("Natural Earth source hash mismatch");
  const data = JSON.parse(new TextDecoder().decode(bytes));
  await Bun.write(path + ".part", bytes);
  await rename(path + ".part", path);
  return data;
}
export function clipWorld(data: FeatureCollection<Polygon | MultiPolygon>) {
  if (data.type !== "FeatureCollection" || !Array.isArray(data.features))
    throw Error("Invalid Natural Earth collection");
  const features: Feature<Polygon | MultiPolygon>[] = [];
  for (const feature of data.features) {
    if (
      !feature.geometry ||
      !["Polygon", "MultiPolygon"].includes(feature.geometry.type)
    )
      throw Error("Expected polygon input");
    const clipped = geomBboxClip(feature, BOUNDS);
    if (clipped) features.push(clipped);
  }
  return { type: "FeatureCollection" as const, features };
}
export interface WorldData {
  countries: FeatureCollection<Polygon | MultiPolygon>;
  ocean: FeatureCollection<Polygon | MultiPolygon>;
  lakes: FeatureCollection<Polygon | MultiPolygon>;
  places: FeatureCollection<Point>;
  borderLines?: FeatureCollection<LineString | MultiLineString>;
}
export interface WorldOverviewOptions {
  /** Maximum tile zoom to generate (defaults to 6 for full overview, 5 for symbolic). */
  maxZoom?: number;
  /** When true, builds an ultra-compact display-only symbolic overview for embedding
   *  in consumer libraries/apps: skips the analytical boundaries/* index and marks
   *  the manifest with `"bundled-overview"`. */
  symbolic?: boolean;
}

function clampTileCoord(v: number): number {
  return Math.max(0, Math.min(TILE_EXTENT, Math.round(v)));
}

function vtPolygonsToTil3(
  features: geojsonvt.Feature[] | undefined,
  layerClass: number,
  subclass: number,
  zoom: number,
): Til3FeatureInput[] {
  if (!features?.length) return [];
  const minimumArea = zoom < 13 ? (TILE_EXTENT / 512) ** 2 : 0;
  const out: Til3FeatureInput[] = [];
  for (const f of features) {
    if (f.type !== 3) continue;
    const rawRings = f.geometry as unknown as number[][][];
    const parts: Uint16Array[] = [];
    let keepExterior = true;
    for (const ring of rawRings) {
      if (ring.length < 3) continue;
      const coords = new Uint16Array(ring.length * 2);
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i]!;
        coords[i * 2] = clampTileCoord(pt[0]!);
        coords[i * 2 + 1] = clampTileCoord(pt[1]!);
      }
      let twiceArea = 0;
      const n = ring.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        twiceArea +=
          coords[i * 2]! * coords[j * 2 + 1]! -
          coords[j * 2]! * coords[i * 2 + 1]!;
      }
      if (twiceArea === 0) continue;
      if (minimumArea > 0) {
        if (twiceArea > 0) keepExterior = twiceArea / 2 >= minimumArea;
        if (!keepExterior) continue;
      }
      parts.push(coords);
    }
    if (parts.length > 0) {
      out.push({ layerClass, subclass, geometry: 3, parts });
    }
  }
  return out;
}

function vtLinesToTil3(
  features: geojsonvt.Feature[] | undefined,
  layerClass: number,
  subclass: number,
): Til3FeatureInput[] {
  if (!features?.length) return [];
  const out: Til3FeatureInput[] = [];
  for (const f of features) {
    if (f.type !== 2) continue;
    const rawLines = f.geometry as unknown as number[][][];
    const parts: Uint16Array[] = [];
    for (const line of rawLines) {
      if (line.length < 2) continue;
      const coords = new Uint16Array(line.length * 2);
      for (let i = 0; i < line.length; i++) {
        const pt = line[i]!;
        coords[i * 2] = clampTileCoord(pt[0]!);
        coords[i * 2 + 1] = clampTileCoord(pt[1]!);
      }
      parts.push(coords);
    }
    if (parts.length > 0) {
      out.push({ layerClass, subclass, geometry: 2, parts });
    }
  }
  return out;
}

function clipWorldLines(
  data: FeatureCollection<LineString | MultiLineString>,
): FeatureCollection<LineString | MultiLineString> {
  if (data.type !== "FeatureCollection" || !Array.isArray(data.features))
    throw Error("Invalid Natural Earth line collection");
  const features: Feature<LineString | MultiLineString>[] = [];
  for (const feature of data.features) {
    if (
      !feature.geometry ||
      !["LineString", "MultiLineString"].includes(feature.geometry.type)
    )
      continue;
    const clampCoords = (coords: number[][]) =>
      coords.map(([lon, lat]) => [
        Math.max(-180, Math.min(180, lon!)),
        Math.max(-85, Math.min(85, lat!)),
      ]);
    if (feature.geometry.type === "LineString") {
      features.push({
        type: "Feature",
        properties: {},
        geometry: {
          type: "LineString",
          coordinates: clampCoords(feature.geometry.coordinates),
        },
      });
    } else {
      features.push({
        type: "Feature",
        properties: {},
        geometry: {
          type: "MultiLineString",
          coordinates: feature.geometry.coordinates.map(clampCoords),
        },
      });
    }
  }
  return { type: "FeatureCollection" as const, features };
}

/** Generalized overview only: no fabricated OSM identities or municipal detail. */
export async function compileWorldOverview(
  data: WorldData,
  output: string,
  name: string,
  signal: AbortSignal,
  report: (p: PreparationProgress) => void = () => {},
  options: WorldOverviewOptions = {},
) {
  const symbolic = options.symbolic === true;
  const maxZoom = options.maxZoom ?? (symbolic ? 5 : 6);
  if (!Number.isInteger(maxZoom) || maxZoom < 0 || maxZoom > 8)
    throw Error("World overview maxZoom must be an integer between 0 and 8");
  const selection = worldOverviewSelection(name),
    countries = clipWorld(data.countries),
    ocean = clipWorld(data.ocean),
    lakes = clipWorld(data.lakes),
    borderLines = data.borderLines ? clipWorldLines(data.borderLines) : null;
  const writer = await new StreamWriter(output, NO_SIZE_LIMIT).open();
  const started = performance.now();
  const progress = (
    stage: string,
    message: string,
    completed: number,
    total: number,
    unit: PreparationProgress["unit"] = "objects",
  ) =>
    report({
      phase: "compiling",
      stage,
      message,
      completed,
      total,
      unit,
      readBytes: WORLD_SOURCE_BYTES,
      writtenBytes: writer.bytesWritten,
      elapsedSeconds: (performance.now() - started) / 1000,
    });
  try {
    if (!symbolic) {
      const boundaries = new BoundaryWriter(writer, 2);
      for (const [i, feature] of countries.features.entries()) {
        signal.throwIfAborted();
        const p = feature.properties!;
        if (!Number.isSafeInteger(p.NE_ID) || p.NE_ID < 0)
          throw Error("Missing Natural Earth country identity");
        const tags: Record<string, string> = {
          boundary: "administrative",
          admin_level: "2",
          source: "Natural Earth v5.1.2 / 1:50m",
          name: String(p.NAME_EN || p.ADMIN || p.NAME),
        };
        for (const k of [
          "ISO_A2",
          "ISO_A3",
          "ADM0_A3",
          "SOV_A3",
          "TYPE",
          "POP_EST",
          "POP_YEAR",
          "GDP_MD",
          "GDP_YEAR",
          "CONTINENT",
          "REGION_UN",
          "SUBREGION",
          "WIKIDATAID",
        ])
          if (p[k] !== null && p[k] !== undefined)
            tags[`ne:${k.toLowerCase()}`] = String(p[k]);
        await boundaries.add({
          ...feature,
          id: `natural-earth/admin-0/${p.NE_ID}`,
          properties: { name: tags.name, tags },
        });
        progress(
          "world-boundaries",
          "Retaining generalized country polygons",
          i + 1,
          countries.features.length,
        );
      }
      await boundaries.finish();
    }
    const places: Place[] = data.places.features
      .filter(
        (f) =>
          f.geometry?.type === "Point" &&
          Math.abs(f.geometry.coordinates[1]!) <= 85,
      )
      .sort(
        (a, b) =>
          Number(b.properties?.POP_MAX || 0) -
          Number(a.properties?.POP_MAX || 0),
      )
      .map((f) => ({
        name: String(f.properties?.NAME_EN || f.properties?.NAME),
        coordinates: f.geometry.coordinates as [number, number],
      }));
    await writer.add({
      key: "labels/places",
      bytes: encodePlaces(places),
      features: places.length,
    });
    const usedInputs = borderLines
      ? [...WORLD_INPUTS, WORLD_BORDER_LINES_INPUT]
      : WORLD_INPUTS;
    const sourceFingerprint = borderLines
      ? sha(JSON.stringify(usedInputs))
      : WORLD_FINGERPRINT;
    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: selection.name,
      source: {
        url: "https://www.naturalearthdata.com/",
        sha256: sourceFingerprint,
        attribution: "Made with Natural Earth · public domain · v5.1.2 · 1:50m",
        inputs: usedInputs.map(({ url, sha256, bytes }) => ({
          url,
          sha256,
          bytes,
        })),
      },
      bounds: BOUNDS,
      minZoom: 0,
      maxZoom,
      tileLayers: ["land", "water"],
      features: symbolic ? 0 : countries.features.length,
      peaks: 0,
      places: [],
      labelZoom: 12,
      ...(symbolic
        ? {}
        : {
            featureZoom: 12,
            featureSchema: 2,
            featureKinds: ["boundaries"] as const,
          }),
      capabilities: symbolic
        ? ["vector-rendering", "map-labels", "ocean-fill", "bundled-overview"]
        : [
            "vector-rendering",
            "map-labels",
            "ocean-fill",
            "feature-extraction",
            "administrative-boundaries",
            "boundary-rendering",
          ],
      limitations: [
        "Generalized Natural Earth v5.1.2 data, not current OSM or legal boundary authority.",
        "Country and dependency silhouettes only; no regions, municipalities, addresses or routing.",
        `Display detail ends at zoom ${maxZoom}; coverage is clipped to ±85° latitude.`,
        ...(symbolic
          ? [
              "Symbolic offline base layer designed to be overridden seamlessly by streamed Atlas shards.",
            ]
          : [
              "Country polygons can be queried; simplified administrative outlines are available as a separate display layer.",
              "Population and GDP attributes are estimates from the source’s stated years, not live statistics.",
            ]),
      ],
    };

    const vtOpts = {
      maxZoom,
      extent: TILE_EXTENT,
      buffer: 0,
      tolerance: TILE_EXTENT / 512,
      indexMaxZoom: 0,
      indexMaxPoints: 100000,
    };
    const landIdx = geojsonvt(countries as unknown as GeoJSON.GeoJSON, vtOpts);
    const borderIdx = borderLines
      ? geojsonvt(borderLines as unknown as GeoJSON.GeoJSON, vtOpts)
      : null;
    const oceanIdx = geojsonvt(ocean as unknown as GeoJSON.GeoJSON, vtOpts);
    const lakeIdx = geojsonvt(lakes as unknown as GeoJSON.GeoJSON, vtOpts);

    let landTiles = 0;
    let waterTiles = 0;
    progress("world-land", "Tiling generalized land & borders", 0, 0, "blocks");
    for (let z = 0; z <= maxZoom; z++) {
      const n = 1 << z;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          signal.throwIfAborted();
          const landTile = symbolic ? null : landIdx.getTile(z, x, y);
          const borderTile = borderIdx?.getTile(z, x, y);
          const feats: Til3FeatureInput[] = [
            ...vtPolygonsToTil3(
              landTile?.features,
              TIL3_LAYER_CLASS.LAND,
              TIL3_SUBCLASS.land.GENERIC,
              z,
            ),
            ...vtLinesToTil3(
              borderTile?.features,
              TIL3_LAYER_CLASS.BOUNDARY,
              TIL3_SUBCLASS.boundary.ADMIN_2,
            ),
          ];
          if (feats.length > 0) {
            await writer.add({
              key: `tile/land/${z}/${x}/${y}`,
              bytes: encodeTil3(feats, { sort: false }),
              features: feats.length,
            });
            progress(
              "world-land",
              "Tiling generalized land & borders",
              ++landTiles,
              0,
              "blocks",
            );
          }

          const oceanTile = oceanIdx.getTile(z, x, y);
          const lakeTile = lakeIdx.getTile(z, x, y);
          const waterFeats: Til3FeatureInput[] = [
            ...vtPolygonsToTil3(
              oceanTile?.features,
              TIL3_LAYER_CLASS.WATER,
              TIL3_SUBCLASS.water.OCEAN,
              z,
            ),
            ...vtPolygonsToTil3(
              lakeTile?.features,
              TIL3_LAYER_CLASS.WATER,
              TIL3_SUBCLASS.water.LAKE,
              z,
            ),
          ];
          if (waterFeats.length > 0) {
            await writer.add({
              key: `tile/water/${z}/${x}/${y}`,
              bytes: encodeTil3(waterFeats, { sort: false }),
              features: waterFeats.length,
            });
            waterTiles++;
          }
        }
      }
    }
    progress(
      "world-land",
      "Tiled generalized land & borders",
      landTiles,
      landTiles,
      "blocks",
    );
    progress(
      "world-water",
      "Tiled generalized ocean & lakes",
      waterTiles,
      waterTiles,
      "blocks",
    );

    manifest.families = familyCatalog(manifest);
    signal.throwIfAborted();
    const size = await writer.finish(
      manifest,
      async () => signal.throwIfAborted(),
      (stage, done, total) =>
        progress(
          `world-${stage}`,
          "Assembling world overview",
          done,
          total,
          "bytes",
        ),
    );
    const reader = await new AtlasReader(
      new FileSource(Bun.file(output)),
    ).open();
    try {
      for await (const block of reader.iterateBlocks()) {
        signal.throwIfAborted();
        await reader.block(block.key);
      }
      return { size, manifest: reader.index.manifest };
    } finally {
      reader.dispose();
    }
  } finally {
    await writer.abort();
  }
}
export async function buildWorldOverview(
  cache: string,
  output: string,
  name: string,
  signal: AbortSignal,
  report: (p: PreparationProgress) => void,
  options: WorldOverviewOptions = {},
) {
  const inputs = options.symbolic
    ? [...WORLD_INPUTS, WORLD_BORDER_LINES_INPUT]
    : WORLD_INPUTS;
  const collections = [];
  for (const [i, input] of inputs.entries()) {
    report({
      phase: "downloading",
      stage: "world-inputs",
      message: `Verifying Natural Earth source ${i + 1}/${inputs.length}: ${input.name}`,
      completed: i,
      total: inputs.length,
      unit: "stages",
      readBytes: 0,
      writtenBytes: 0,
    });
    collections.push(await worldInput(cache, input, signal));
  }
  return compileWorldOverview(
    {
      countries: collections[0],
      ocean: collections[1],
      lakes: collections[2],
      places: collections[3],
      ...(options.symbolic ? { borderLines: collections[4] } : {}),
    },
    output,
    name,
    signal,
    report,
    options,
  );
}
