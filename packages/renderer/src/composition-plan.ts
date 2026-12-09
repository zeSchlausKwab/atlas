import type { Feature, Polygon, MultiPolygon } from "geojson";
import { geomDifference, geomIntersects } from "../../spatial/src/geom";
import {
  MAP_LAYERS,
  project,
  spatialAddress,
  tileLayer,
  type Block,
  type Manifest,
  type MapLayer,
} from "../../format/src/index";
import type { AtlasReader } from "../../format/src/reader";
import { inside } from "../../offline/src/geometry";
export type Coverage = Feature<Polygon | MultiPolygon>;
export type Channel = MapLayer | "ocean" | "labels" | "boundaries";

export function isOceanBasemap(manifest: Manifest): boolean {
  return manifest.capabilities.includes("ocean-basemap");
}

/** True when a source already embeds ocean fill polygons in its `water` tiles
 * (standalone ocean basemap, explicit `ocean-fill` capability, or legacy
 * `atlas:clipped-ocean:` input provenance). */
export function hasOceanFill(manifest: Manifest): boolean {
  return (
    manifest.capabilities.includes("ocean-basemap") ||
    manifest.capabilities.includes("ocean-fill") ||
    Boolean(
      manifest.source?.inputs?.some((s) =>
        s.url.startsWith("atlas:clipped-ocean:"),
      ),
    )
  );
}
export interface CompositionSource {
  id: string;
  manifest: Manifest;
  enabled: boolean;
  layers: MapLayer[];
  labels: boolean;
  boundaries?: boolean;
}
export interface CoveragePart {
  source: string;
  channel: Channel;
  coverage: Coverage;
}
export function rectangle(
  w: number,
  n: number,
  e: number,
  s: number,
): Coverage {
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [w, n],
          [e, n],
          [e, s],
          [w, s],
          [w, n],
        ],
      ],
    },
  };
}
export function coverageOf(manifest: Manifest): Coverage {
  const [w, s, e, n] = manifest.bounds;
  const ring = (
    manifest.selection?.polygon ?? [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
    ]
  ).map((p) => project(p[0]!, p[1]!));
  if (ring[0]![0] !== ring.at(-1)![0] || ring[0]![1] !== ring.at(-1)![1])
    ring.push(ring[0]!);
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "Polygon", coordinates: [ring] },
  };
}
export function polygonsOf(coverage: Coverage) {
  return coverage.geometry.type === "Polygon"
    ? [coverage.geometry.coordinates]
    : coverage.geometry.coordinates;
}
export function coverageBounds(
  coverage: Coverage,
): [number, number, number, number] {
  const points = polygonsOf(coverage).flat(2);
  return [
    Math.min(...points.map((p) => p[0]!)),
    Math.min(...points.map((p) => p[1]!)),
    Math.max(...points.map((p) => p[0]!)),
    Math.max(...points.map((p) => p[1]!)),
  ];
}
export function contains(coverage: Coverage, point: [number, number]) {
  return polygonsOf(coverage).some(
    (rings) =>
      inside(point, rings[0]! as [number, number][]) &&
      !rings.slice(1).some((r) => inside(point, r as [number, number][])),
  );
}
function boundsOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}
/** First source owns each selected channel inside its advertised polygon. Other
 * channels pass through. Empty water is authoritative; it is not missing data.
 * Compact overview basemaps (maxZoom <= 6) yield to higher-detail sources once
 * zoomed past their maxZoom so global overviews never shadow detailed shards. */
export function planComposition(
  sources: readonly CompositionSource[],
  zoom: number,
): CoveragePart[] {
  const result: CoveragePart[] = [];
  const prepared = sources.map((source) => {
    const whole = coverageOf(source.manifest);
    return {
      source,
      whole,
      bounds: coverageBounds(whole),
      isOverviewDeferred:
        source.manifest.maxZoom <= 6 && zoom > source.manifest.maxZoom,
    };
  });
  const ordered = prepared.some((p) => p.isOverviewDeferred)
    ? [
        ...prepared.filter((p) => !p.isOverviewDeferred),
        ...prepared.filter((p) => p.isOverviewDeferred),
      ]
    : prepared;

  for (const channel of [
    ...MAP_LAYERS,
    "ocean",
    "labels",
    "boundaries",
  ] as Channel[]) {
    const claimed: Array<{
      coverage: Coverage;
      bounds: [number, number, number, number];
    }> = [];
    for (const item of ordered) {
      const { source, whole, bounds } = item;
      if (!source.enabled || zoom < source.manifest.minZoom) continue;
      const oceanBasemap = isOceanBasemap(source.manifest);
      if (channel === "ocean") {
        const waterActive =
          source.layers.includes("water") &&
          (source.manifest.tileLayers ?? MAP_LAYERS).includes("water");
        if (!waterActive || !hasOceanFill(source.manifest)) continue;
        if (oceanBasemap) {
          const overlapping = claimed.filter((c) =>
            boundsOverlap(bounds, c.bounds),
          );
          const coverage = overlapping.length
            ? geomDifference(whole, ...overlapping.map((c) => c.coverage))
            : whole;
          if (coverage) result.push({ source: source.id, channel, coverage });
        }
        claimed.push({ coverage: whole, bounds });
        continue;
      }
      if (channel === "water" && oceanBasemap) continue;
      const has =
        channel === "boundaries"
          ? source.boundaries &&
            source.manifest.capabilities.includes("boundary-rendering")
          : channel === "labels"
            ? source.labels &&
              source.manifest.capabilities.includes("map-labels")
            : source.layers.includes(channel) &&
              (source.manifest.tileLayers ?? MAP_LAYERS).includes(channel);
      if (!has) continue;
      const overlapping = claimed.filter((c) => boundsOverlap(bounds, c.bounds));
      const coverage = overlapping.length
        ? geomDifference(whole, ...overlapping.map((c) => c.coverage))
        : whole;
      if (coverage) result.push({ source: source.id, channel, coverage });
      claimed.push({ coverage: whole, bounds });
    }
  }
  return result;
}
export function clipArrays(coverage: Coverage) {
  const polygons = polygonsOf(coverage);
  return {
    coordinates: new Float64Array(polygons.flat(3)),
    rings: new Uint32Array(polygons.flat().map((r) => r.length)),
    polygons: new Uint32Array(polygons.map((p) => p.length)),
  };
}
/** Keeps the original reader's snapshot/cache identity and skips blocks whose
 * entire cell is hidden by higher-priority coverage. Payloads stay immutable. */
export class CoveredTiles {
  parts = new Map<Channel, Coverage>();
  constructor(readonly reader: AtlasReader) {}
  tilePackSize(layer: MapLayer): 4 | 8 {
    return this.reader.tilePackSize?.(layer) ?? 4;
  }
  hasBlock(key: string): boolean {
    const reader = this.reader as AtlasReader & {
      hasBlock?: (key: string) => boolean;
    };
    if (reader.hasBlock) {
      return reader.hasBlock(key);
    }
    if (this.reader.blockDescriptor) {
      return this.reader.blockDescriptor(key) !== undefined;
    }
    return Boolean(this.reader.index?.blocks.some((b) => b.key === key));
  }
  private layerPart(layer: MapLayer): Coverage | undefined {
    return (
      this.parts.get(layer) ??
      (layer === "water" ? this.parts.get("ocean") : undefined)
    );
  }
  coversBlock(b: Block): boolean {
    const layer = tileLayer(b.key);
    const addr = spatialAddress(b.key);
    const z = b.z ?? addr?.z;
    const x = b.x ?? addr?.x;
    const y = b.y ?? addr?.y;
    if (z === undefined || x === undefined || y === undefined) return false;
    const scale = addr?.packed && layer ? this.tilePackSize(layer) : 1;
    const n = 2 ** z;
    const cell = rectangle(
      (x * scale) / n,
      (y * scale) / n,
      Math.min(n, (x + 1) * scale) / n,
      Math.min(n, (y + 1) * scale) / n,
    );
    return (layer ? [this.layerPart(layer)] : [...this.parts.values()]).some(
      (p) => p && geomIntersects(p, cell),
    );
  }
  private filter(blocks: Block[]) {
    return blocks.filter((b) => this.coversBlock(b));
  }
  tilesCached(...args: Parameters<AtlasReader["tilesCached"]>) {
    const r = this.reader.tilesCached(...args);
    return { complete: r.complete, blocks: this.filter(r.blocks) };
  }
  inspectCachedTiles(...args: Parameters<AtlasReader["inspectCachedTiles"]>) {
    const r = this.reader.inspectCachedTiles(...args);
    return {
      ...r,
      blocks: this.filter(r.blocks),
      packSize: (layer?: MapLayer) =>
        layer ? this.tilePackSize(layer) : (4 as const),
      ownsKey: (key: string, x: number, y: number) => {
        const n = 2 ** args[0],
          cell = rectangle(x / n, y / n, (x + 1) / n, (y + 1) / n);
        const layer = tileLayer(key);
        return (
          layer
            ? [this.layerPart(layer)]
            : args[5].map((l) => this.layerPart(l))
        ).some((mask) => mask && geomIntersects(mask, cell));
      },
    };
  }
  async tiles(...args: Parameters<AtlasReader["tiles"]>) {
    return this.filter(await this.reader.tiles(...args));
  }
  block(key: string) {
    return this.reader.block(key);
  }
}
