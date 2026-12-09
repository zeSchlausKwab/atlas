/**
 * Binary codec for `OSL1` (`ocean/solid-leaves`): adaptive quadtree solid-ocean leaf index.
 *
 * Wire format (little-endian, zero Node/Bun dependencies):
 * - bytes `0..4`: ASCII `"OSL1"` (`0x4f, 0x53, 0x4c, 0x31`)
 * - bytes `4..8`: `u32` record count
 * - `count` records × 9 bytes: `u8 z`, `u32 x`, `u32 y`
 */

export const OCEAN_SOLID_LEAVES_KEY = "ocean/solid-leaves";
export const OCEAN_SOLID_LEAVES_MAGIC = "OSL1";

const OSL1_HEADER_BYTES = 8;
const OSL1_RECORD_BYTES = 9;
const OSL1_MAX_ZOOM = 24;

export interface OceanSolidLeaf {
  z: number;
  x: number;
  y: number;
}

function validateLeaf(leaf: OceanSolidLeaf): void {
  const { z, x, y } = leaf;
  if (!Number.isInteger(z) || z < 0 || z > OSL1_MAX_ZOOM) {
    throw new Error(`Invalid OSL1 leaf zoom: ${z}`);
  }
  const limit = 2 ** z;
  if (!Number.isInteger(x) || x < 0 || x >= limit) {
    throw new Error(`Invalid OSL1 leaf x=${x} out of range for zoom ${z}`);
  }
  if (!Number.isInteger(y) || y < 0 || y >= limit) {
    throw new Error(`Invalid OSL1 leaf y=${y} out of range for zoom ${z}`);
  }
}

export function encodeOceanSolidLeaves(
  leaves: ReadonlyArray<OceanSolidLeaf>,
): Uint8Array<ArrayBuffer> {
  if (leaves.length > 0xffffffff) {
    throw new Error("OSL1 record count exceeds u32");
  }
  const out = new Uint8Array(
    OSL1_HEADER_BYTES + leaves.length * OSL1_RECORD_BYTES,
  );
  out[0] = 0x4f; // 'O'
  out[1] = 0x53; // 'S'
  out[2] = 0x4c; // 'L'
  out[3] = 0x31; // '1'
  const view = new DataView(out.buffer);
  view.setUint32(4, leaves.length, true);
  let at = OSL1_HEADER_BYTES;
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    validateLeaf(leaf);
    out[at] = leaf.z;
    view.setUint32(at + 1, leaf.x, true);
    view.setUint32(at + 5, leaf.y, true);
    at += OSL1_RECORD_BYTES;
  }
  return out;
}

export function decodeOceanSolidLeaves(bytes: Uint8Array): OceanSolidLeaf[] {
  if (bytes.byteLength < OSL1_HEADER_BYTES) {
    throw new Error("Truncated OSL1 header");
  }
  if (
    bytes[0] !== 0x4f ||
    bytes[1] !== 0x53 ||
    bytes[2] !== 0x4c ||
    bytes[3] !== 0x31
  ) {
    throw new Error("Invalid OSL1 magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true);
  const expectedLength = OSL1_HEADER_BYTES + count * OSL1_RECORD_BYTES;
  if (bytes.byteLength < expectedLength) {
    throw new Error("Truncated OSL1 records");
  }
  if (bytes.byteLength > expectedLength) {
    throw new Error(
      `Trailing OSL1 bytes: unexpected length ${bytes.byteLength} (expected ${expectedLength})`,
    );
  }
  const leaves: OceanSolidLeaf[] = new Array(count);
  let at = OSL1_HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    const z = bytes[at]!;
    const x = view.getUint32(at + 1, true);
    const y = view.getUint32(at + 5, true);
    const leaf: OceanSolidLeaf = { z, x, y };
    validateLeaf(leaf);
    leaves[i] = leaf;
    at += OSL1_RECORD_BYTES;
  }
  return leaves;
}
