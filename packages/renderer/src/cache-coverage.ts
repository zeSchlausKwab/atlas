import type { TileView } from "./tile-presentation";
import {
  spatialAddress,
  tileLayer,
  type MapLayer,
} from "../../format/src/index";

/** Read directory pages that are already in memory. Never schedule child tiles. */
export interface CacheInspection extends TileView {
  unknownPrefixes?: (x: number, y: number) => string[];
  ownsKey?: (key: string, x: number, y: number) => boolean;
  packSize?: (layer?: MapLayer) => 4 | 8;
}
export function cacheDetailView(
  view: TileView,
  depth: number,
  maxZoom: number,
  directory: {
    inspectCachedTiles(
      z: number,
      xmin: number,
      xmax: number,
      ymin: number,
      ymax: number,
      layers: readonly MapLayer[],
    ): Pick<
      CacheInspection,
      "complete" | "blocks" | "unknownPrefixes" | "ownsKey" | "packSize"
    >;
  },
): CacheInspection {
  let zoom = Math.min(view.zoom + depth, maxZoom);
  if (!view.layers.length) return view;
  const [w, north, e, south] = view.bounds;
  while (zoom >= view.zoom) {
    const n = 2 ** zoom;
    const xmin = Math.max(0, Math.floor(w * n)),
      xmax = Math.min(n - 1, Math.floor(e * n));
    const ymin = Math.max(0, Math.floor(north * n)),
      ymax = Math.min(n - 1, Math.floor(south * n));
    if ((xmax - xmin + 1) * (ymax - ymin + 1) <= 4096) {
      return {
        ...view,
        zoom,
        ...directory.inspectCachedTiles(
          zoom,
          xmin,
          xmax,
          ymin,
          ymax,
          view.layers,
        ),
      };
    }
    zoom--;
  }
  return view;
}
export interface CachedTile {
  z: number;
  x: number;
  y: number;
  total: number;
  cached: number;
  /** null means the directory is not fully known, not that the tile is empty. */
  fraction: number | null;
}
/** Inspect only known descriptors. No directory or payload downloads. Empty
 * layers have no block, so they must not count as missing cache entries. */
export function cacheCoverage(
  view: CacheInspection,
  has: (key: string) => boolean,
): CachedTile[] {
  if (!view.layers.length) return [];
  const n = 2 ** view.zoom;
  const [w, north, e, south] = view.bounds;
  const cells = new Map<string, CachedTile>();
  const xmin = Math.max(0, Math.floor(w * n)),
    xmax = Math.min(n - 1, Math.floor(e * n));
  const ymin = Math.max(0, Math.floor(north * n)),
    ymax = Math.min(n - 1, Math.floor(south * n));
  // Guard pathological cameras; normal views contain tens of cells.
  if ((xmax - xmin + 1) * (ymax - ymin + 1) > 16384) return [];
  for (let y = ymin; y <= ymax; y++)
    for (let x = xmin; x <= xmax; x++)
      cells.set(`${x}/${y}`, {
        z: view.zoom,
        x,
        y,
        total: 0,
        cached: 0,
        fraction: null,
      });
  for (const b of view.blocks) {
    if (b.z !== view.zoom) continue;
    const addr = spatialAddress(b.key);
    if (addr?.packed) {
      const layer = tileLayer(b.key);
      const s = view.packSize?.(layer) ?? 4;
      const packCached = has(b.key);
      for (let dy = 0; dy < s; dy++) {
        for (let dx = 0; dx < s; dx++) {
          const cx = b.x! * s + dx;
          const cy = b.y! * s + dy;
          const cell = cells.get(`${cx}/${cy}`);
          if (!cell) continue;
          const childKey = layer
            ? `tile/${layer}/${view.zoom}/${cx}/${cy}`
            : b.key;
          if (view.ownsKey && !view.ownsKey(childKey, cx, cy)) continue;
          cell.total++;
          if (packCached || has(childKey)) cell.cached++;
        }
      }
      continue;
    }
    const cell = cells.get(`${b.x}/${b.y}`);
    if (cell) {
      cell.total++;
      if (has(b.key)) cell.cached++;
    }
  }
  for (const cell of cells.values()) {
    const gaps = view.unknownPrefixes?.(cell.x, cell.y);
    cell.fraction = (gaps ? !gaps.length : view.complete)
      ? cell.total
        ? cell.cached / cell.total
        : 0
      : null;
    for (const prefix of gaps ?? []) {
      const key = prefix + "/" + cell.z + "/" + cell.x + "/" + cell.y;
      if (has(key) && (view.ownsKey?.(key, cell.x, cell.y) ?? true))
        cell.cached++;
    }
  }
  return [...cells.values()];
}
