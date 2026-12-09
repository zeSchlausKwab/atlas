/**
 * Compact binary decoder/encoder re-exports and fast ancestor lookup for
 * adaptive quadtree solid-ocean leaves (`"ocean/solid-leaves"`, `OSL1` format).
 *
 * Zero Node/Bun dependencies so browser, worker, and test code share one path.
 */

import type { OceanSolidLeaf } from "../../format/src/ocean-leaves";

export {
  OCEAN_SOLID_LEAVES_KEY,
  encodeOceanSolidLeaves,
  decodeOceanSolidLeaves,
  type OceanSolidLeaf,
} from "../../format/src/ocean-leaves";

/** Fast, zero-string-allocation lookup index for adaptive solid-ocean leaves. */
export class OceanSolidLeafIndex {
  private readonly byZoom = new Map<number, Set<number>>();
  private readonly zoomLevels: number[];
  readonly size: number;
  readonly minZoom: number;
  readonly maxZoom: number;

  constructor(leaves: ReadonlyArray<OceanSolidLeaf>) {
    let minZoom = Infinity;
    let maxZoom = -1;
    let total = 0;
    for (const leaf of leaves) {
      let set = this.byZoom.get(leaf.z);
      if (!set) {
        set = new Set<number>();
        this.byZoom.set(leaf.z, set);
        if (leaf.z < minZoom) minZoom = leaf.z;
        if (leaf.z > maxZoom) maxZoom = leaf.z;
      }
      const key = leaf.y * 2 ** leaf.z + leaf.x;
      if (!set.has(key)) {
        set.add(key);
        total++;
      }
    }
    this.zoomLevels = [...this.byZoom.keys()].sort((a, b) => a - b);
    this.size = total;
    this.minZoom = minZoom;
    this.maxZoom = maxZoom;
  }

  has(z: number, x: number, y: number): boolean {
    const set = this.byZoom.get(z);
    if (!set) return false;
    return set.has(y * 2 ** z + x);
  }

  /** Walk from `min(z - 1, maxZoom)` down to `minZoom` for a single tile. */
  findAncestor(z: number, x: number, y: number): OceanSolidLeaf | undefined {
    if (this.size === 0 || z <= this.minZoom) return undefined;
    const start = Math.min(z - 1, this.maxZoom);
    for (let az = start; az >= this.minZoom; az--) {
      const set = this.byZoom.get(az);
      if (!set) continue;
      const factor = 2 ** (z - az);
      const ax = Math.floor(x / factor);
      const ay = Math.floor(y / factor);
      if (set.has(ay * 2 ** az + ax)) {
        return { z: az, x: ax, y: ay };
      }
    }
    return undefined;
  }

  /**
   * Return all deduplicated solid-ocean ancestor leaves (`az < z`) intersecting
   * the tile range `[xmin..xmax] × [ymin..ymax]` at target zoom `z`.
   */
  ancestorsForRange(
    z: number,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
  ): OceanSolidLeaf[] {
    if (this.size === 0 || z <= this.minZoom) return [];
    const n = 2 ** z;
    const x0 = Math.max(0, Math.min(n - 1, Math.floor(xmin)));
    const x1 = Math.max(0, Math.min(n - 1, Math.floor(xmax)));
    const y0 = Math.max(0, Math.min(n - 1, Math.floor(ymin)));
    const y1 = Math.max(0, Math.min(n - 1, Math.floor(ymax)));
    if (x1 < x0 || y1 < y0) return [];

    const out: OceanSolidLeaf[] = [];
    for (const az of this.zoomLevels) {
      if (az >= z) break;
      const set = this.byZoom.get(az)!;
      const factor = 2 ** (z - az);
      const axMin = Math.floor(x0 / factor);
      const axMax = Math.floor(x1 / factor);
      const ayMin = Math.floor(y0 / factor);
      const ayMax = Math.floor(y1 / factor);
      const stride = 2 ** az;
      const span = (axMax - axMin + 1) * (ayMax - ayMin + 1);
      if (span <= set.size) {
        for (let ay = ayMin; ay <= ayMax; ay++) {
          const row = ay * stride;
          for (let ax = axMin; ax <= axMax; ax++) {
            if (set.has(row + ax)) {
              out.push({ z: az, x: ax, y: ay });
            }
          }
        }
      } else {
        for (const packed of set) {
          const ax = packed % stride;
          const ay = Math.floor(packed / stride);
          if (ax >= axMin && ax <= axMax && ay >= ayMin && ay <= ayMax) {
            out.push({ z: az, x: ax, y: ay });
          }
        }
      }
    }
    return out;
  }
}
