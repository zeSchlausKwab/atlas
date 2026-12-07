/**
 * Zero-seam marching-squares contour line extractor over `258×258` `DEM1` tiles.
 *
 * Uses the 1-pixel overlap border (`col/row = 0..256` cells) and clips each
 * generated segment to the exact tile interior `[0, 1] × [0, 1]` so contour
 * endpoints meet identically across adjacent tile borders.
 */

import { unproject } from "../../format/src/index";
import type { AtlasReader } from "../../format/src/reader";
import { DEM1_DEFAULT_OVERLAP, type Dem1Grid } from "./codec";
import { readDemTile, resolveDemLayer } from "./query";

export interface ContourOptions {
  /** Minor contour interval in meters (default 20). */
  intervalMeters?: number;
  /** Major/index contour interval in meters (default 100; 0 disables major flag). */
  majorIntervalMeters?: number;
  /** Border overlap pixels on each side (default 1 for 258×258). */
  overlap?: number;
}

export interface ContourLine {
  elevationMeters: number;
  major: boolean;
  /** Tile-normalized coordinates `[fx, fy]` in `[0, 1] × [0, 1]`. */
  tileCoordinates: Array<[number, number]>;
  /** WGS84 `[lon, lat]` coordinates. */
  coordinates: Array<[number, number]>;
}

type Segment = [[number, number], [number, number]];

/** Liang-Barsky clip of a 2D segment to `[0, 1] × [0, 1]`. */
function clipUnitSquare(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): Segment | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, x0],
    [dx, 1 - x0],
    [-dy, y0],
    [dy, 1 - y0],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < -1e-12) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  const ax = x0 + t0 * dx;
  const ay = y0 + t0 * dy;
  const bx = x0 + t1 * dx;
  const by = y0 + t1 * dy;
  if (Math.hypot(bx - ax, by - ay) < 1e-11) return null;
  return [
    [ax, ay],
    [bx, by],
  ];
}

function interpEdge(vA: number, vB: number, level: number): number {
  const denom = vB - vA;
  if (Math.abs(denom) < 1e-12) return 0.5;
  return Math.max(0, Math.min(1, (level - vA) / denom));
}

function pointKey(p: [number, number]): string {
  // Quantize to 1e-7 in normalized tile units (~0.00003 px at 256px) for exact border stitching
  return `${Math.round(p[0] * 1e7)},${Math.round(p[1] * 1e7)}`;
}

/** Chain unordered 2D line segments into continuous polylines deterministically. */
function chainSegments(segments: Segment[]): Array<Array<[number, number]>> {
  if (segments.length === 0) return [];

  const adj = new Map<string, number[]>();
  const keysA: string[] = new Array(segments.length);
  const keysB: string[] = new Array(segments.length);

  for (let i = 0; i < segments.length; i++) {
    const [a, b] = segments[i]!;
    const ka = pointKey(a);
    const kb = pointKey(b);
    keysA[i] = ka;
    keysB[i] = kb;
    let la = adj.get(ka);
    if (!la) {
      la = [];
      adj.set(ka, la);
    }
    la.push(i);
    let lb = adj.get(kb);
    if (!lb) {
      lb = [];
      adj.set(kb, lb);
    }
    lb.push(i);
  }

  const used = new Uint8Array(segments.length);
  const lines: Array<Array<[number, number]>> = [];

  const extend = (
    chain: Array<[number, number]>,
    endKey: string,
    atFront: boolean,
  ) => {
    let curKey = endKey;
    for (;;) {
      const list = adj.get(curKey);
      if (!list) break;
      let nextIdx = -1;
      for (const idx of list) {
        if (!used[idx]) {
          nextIdx = idx;
          break;
        }
      }
      if (nextIdx === -1) break;
      used[nextIdx] = 1;
      const [a, b] = segments[nextIdx]!;
      if (keysA[nextIdx] === curKey) {
        if (atFront) chain.unshift(b);
        else chain.push(b);
        curKey = keysB[nextIdx]!;
      } else {
        if (atFront) chain.unshift(a);
        else chain.push(a);
        curKey = keysA[nextIdx]!;
      }
    }
  };

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const [a, b] = segments[i]!;
    const chain: Array<[number, number]> = [a, b];
    extend(chain, keysB[i]!, false);
    extend(chain, keysA[i]!, true);
    lines.push(chain);
  }

  return lines;
}

/**
 * Extract marching-squares contour polylines from a decoded `DEM1` grid at tile `(z, x, y)`.
 */
export function extractContours(
  grid: Dem1Grid,
  tile: { z: number; x: number; y: number },
  options: ContourOptions = {},
): ContourLine[] {
  const interval = options.intervalMeters ?? 20;
  const majorInterval = options.majorIntervalMeters ?? 100;
  const overlap = options.overlap ?? DEM1_DEFAULT_OVERLAP;
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new Error(`Invalid contour intervalMeters: ${interval}`);
  }
  const tileW = grid.width - 2 * overlap;
  const tileH = grid.height - 2 * overlap;
  if (tileW <= 0 || tileH <= 0) {
    throw new Error(
      `DEM1 grid ${grid.width}x${grid.height} too small for overlap ${overlap}`,
    );
  }

  let minE = Infinity;
  let maxE = -Infinity;
  for (let i = 0; i < grid.elevations.length; i++) {
    const v = grid.elevations[i]!;
    if (Number.isFinite(v)) {
      if (v < minE) minE = v;
      if (v > maxE) maxE = v;
    }
  }
  if (!Number.isFinite(minE) || minE === maxE) return [];

  const firstIdx = Math.ceil(minE / interval);
  const lastIdx = Math.floor(maxE / interval);
  if (lastIdx < firstIdx) return [];

  const n = 2 ** tile.z;
  const result: ContourLine[] = [];

  for (let levelIdx = firstIdx; levelIdx <= lastIdx; levelIdx++) {
    const level = levelIdx * interval;
    const segments: Segment[] = [];

    for (let row = 0; row < grid.height - 1; row++) {
      const fy0 = (row - overlap + 0.5) / tileH;
      const fy1 = (row + 1 - overlap + 0.5) / tileH;
      const r0 = row * grid.width;
      const r1 = (row + 1) * grid.width;

      for (let col = 0; col < grid.width - 1; col++) {
        // Cell corners: TL(0), TR(1), BR(2), BL(3)
        const v0 = grid.elevations[r0 + col]!;
        const v1 = grid.elevations[r0 + col + 1]!;
        const v2 = grid.elevations[r1 + col + 1]!;
        const v3 = grid.elevations[r1 + col]!;
        if (
          !Number.isFinite(v0) ||
          !Number.isFinite(v1) ||
          !Number.isFinite(v2) ||
          !Number.isFinite(v3)
        ) {
          continue;
        }

        const mask =
          (v0 >= level ? 8 : 0) |
          (v1 >= level ? 4 : 0) |
          (v2 >= level ? 2 : 0) |
          (v3 >= level ? 1 : 0);
        if (mask === 0 || mask === 15) continue;

        const fx0 = (col - overlap + 0.5) / tileW;
        const fx1 = (col + 1 - overlap + 0.5) / tileW;

        // Edge midpoints: top(0), right(1), bottom(2), left(3)
        const edgePt = (edge: number): [number, number] => {
          switch (edge) {
            case 0: // top (v0 -> v1)
              return [fx0 + interpEdge(v0, v1, level) * (fx1 - fx0), fy0];
            case 1: // right (v1 -> v2)
              return [fx1, fy0 + interpEdge(v1, v2, level) * (fy1 - fy0)];
            case 2: // bottom (v3 -> v2)
              return [fx0 + interpEdge(v3, v2, level) * (fx1 - fx0), fy1];
            default: // left (v0 -> v3)
              return [fx0, fy0 + interpEdge(v0, v3, level) * (fy1 - fy0)];
          }
        };

        let edgePairs: Array<[number, number]>;
        switch (mask) {
          case 1:
          case 14:
            edgePairs = [[3, 2]];
            break;
          case 2:
          case 13:
            edgePairs = [[2, 1]];
            break;
          case 3:
          case 12:
            edgePairs = [[3, 1]];
            break;
          case 4:
          case 11:
            edgePairs = [[0, 1]];
            break;
          case 5: {
            // Saddle: asymptotic decider via cell center average
            const center = 0.25 * (v0 + v1 + v2 + v3);
            edgePairs = center >= level ? [[3, 0], [2, 1]] : [[3, 2], [0, 1]];
            break;
          }
          case 6:
          case 9:
            edgePairs = [[0, 2]];
            break;
          case 7:
          case 8:
            edgePairs = [[3, 0]];
            break;
          case 10: {
            const center = 0.25 * (v0 + v1 + v2 + v3);
            edgePairs = center >= level ? [[3, 2], [0, 1]] : [[3, 0], [2, 1]];
            break;
          }
          default:
            edgePairs = [];
        }

        for (const [eA, eB] of edgePairs) {
          const pA = edgePt(eA);
          const pB = edgePt(eB);
          const clipped = clipUnitSquare(pA[0], pA[1], pB[0], pB[1]);
          if (clipped) segments.push(clipped);
        }
      }
    }

    if (segments.length === 0) continue;
    const isMajor =
      majorInterval > 0 &&
      Math.abs(level - Math.round(level / majorInterval) * majorInterval) < 1e-6;
    const chains = chainSegments(segments);
    for (const tileCoordinates of chains) {
      const coordinates: Array<[number, number]> = tileCoordinates.map(([fx, fy]) => {
        const u = (((tile.x + fx) / n) % 1 + 1) % 1;
        const v = Math.max(0, Math.min(1, (tile.y + fy) / n));
        return unproject(u, v);
      });
      result.push({
        elevationMeters: level,
        major: isMajor,
        tileCoordinates,
        coordinates,
      });
    }
  }

  return result;
}

/** Convenience helper reading a `DEM1` tile from `AtlasReader` and extracting contours. */
export async function extractContoursForTile(
  reader: AtlasReader,
  z: number,
  x: number,
  y: number,
  options: ContourOptions & { layerId?: string } = {},
): Promise<ContourLine[]> {
  const layer = resolveDemLayer(reader, options.layerId);
  if (!layer) return [];
  const grid = await readDemTile(reader, layer.id, z, x, y);
  if (!grid) return [];
  return extractContours(grid, { z, x, y }, {
    ...options,
    overlap: options.overlap ?? layer.overlap,
  });
}
