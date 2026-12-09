/**
 * Compact binary decoder/encoder and fast ancestor lookup for adaptive
 * quadtree solid-ocean leaves (`"ocean/solid-leaves"`, `OSL1` format).
 *
 * Binary layout (little-endian):
 *   bytes 0..4 : ASCII `"OSL1"` (`0x4f, 0x53, 0x4c, 0x31`)
 *   bytes 4..8 : `u32` leaf count
 *   count × 9B : `[u8 z, u32 x, u32 y]`
 *
 * Zero Node/Bun dependencies so browser, worker, and test code share one path.
 */

export const OCEAN_SOLID_LEAVES_KEY = "ocean/solid-leaves";

const MAGIC_0 = 0x4f; // 'O'
const MAGIC_1 = 0x53; // 'S'
const MAGIC_2 = 0x4c; // 'L'
const MAGIC_3 = 0x31; // '1'
const HEADER_BYTES = 8;
const RECORD_BYTES = 9;
const MAX_LEAF_ZOOM = 26;

export interface OceanSolidLeaf {
  z: number;
  x: number;
  y: number;
}

export function encodeOceanSolidLeaves(
  leaves: ReadonlyArray<OceanSolidLeaf>,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER_BYTES + leaves.length * RECORD_BYTES);
  const dv = new DataView(out.buffer);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = MAGIC_2;
  out[3] = MAGIC_3;
  dv.setUint32(4, leaves.length, true);
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    if (
      !Number.isInteger(leaf.z) ||
      !Number.isInteger(leaf.x) ||
      !Number.isInteger(leaf.y) ||
      leaf.z < 0 ||
      leaf.z > MAX_LEAF_ZOOM
    ) {
      throw new Error(
        `Invalid ocean solid leaf coordinates: (${leaf.z}/${leaf.x}/${leaf.y})`,
      );
    }
    const maxCoord = 2 ** leaf.z;
    if (
      leaf.x < 0 ||
      leaf.y < 0 ||
      leaf.x >= maxCoord ||
      leaf.y >= maxCoord
    ) {
      throw new Error(
        `Ocean solid leaf out of range: (${leaf.z}/${leaf.x}/${leaf.y})`,
      );
    }
    const off = HEADER_BYTES + i * RECORD_BYTES;
    out[off] = leaf.z;
    dv.setUint32(off + 1, leaf.x, true);
    dv.setUint32(off + 5, leaf.y, true);
  }
  return out;
}

export function decodeOceanSolidLeaves(bytes: Uint8Array): OceanSolidLeaf[] {
  if (bytes.byteLength < HEADER_BYTES) {
    throw new Error("Truncated OSL1 ocean solid-leaves block");
  }
  if (
    bytes[0] !== MAGIC_0 ||
    bytes[1] !== MAGIC_1 ||
    bytes[2] !== MAGIC_2 ||
    bytes[3] !== MAGIC_3
  ) {
    throw new Error("Invalid OSL1 ocean solid-leaves magic");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(4, true);
  const expectedLength = HEADER_BYTES + count * RECORD_BYTES;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `Invalid OSL1 ocean solid-leaves length: expected ${expectedLength} bytes for ${count} leaves, got ${bytes.byteLength}`,
    );
  }
  const leaves: OceanSolidLeaf[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = HEADER_BYTES + i * RECORD_BYTES;
    const z = bytes[off]!;
    const x = dv.getUint32(off + 1, true);
    const y = dv.getUint32(off + 5, true);
    const maxCoord = 2 ** z;
    if (z > MAX_LEAF_ZOOM || x >= maxCoord || y >= maxCoord) {
      throw new Error(`Invalid OSL1 leaf record at index ${i}: ${z}/${x}/${y}`);
    }
    leaves[i] = { z, x, y };
  }
  return leaves;
}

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
