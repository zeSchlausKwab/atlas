import init, { mesh_tile } from "../../../packages/renderer/pkg/atlas_renderer";

let ready: Promise<unknown> | undefined;

function ensureInit(
  wasmUrl = new URL("./wasm/atlas_renderer_bg.wasm", self.location.href).href,
) {
  ready ??= init({ module_or_path: wasmUrl });
  return ready;
}

interface MeshRequest {
  id: number;
  bytes: ArrayBuffer;
  byteOffset?: number;
  byteLength?: number;
  wasmUrl?: string;
}

self.onmessage = async (event: MessageEvent<MeshRequest>) => {
  const { id, bytes, byteOffset = 0, byteLength = bytes.byteLength, wasmUrl } = event.data;
  try {
    await ensureInit(wasmUrl);
    const input = new Uint8Array(bytes, byteOffset, byteLength);
    const packed = mesh_tile(input);
    // Transfer the packed ArrayBuffer back to the main thread with zero copy.
    const buffer =
      packed.byteOffset === 0 && packed.byteLength === packed.buffer.byteLength
        ? (packed.buffer as ArrayBuffer)
        : (packed.slice().buffer as ArrayBuffer);
    (self as unknown as Worker).postMessage(
      { id, packed: buffer, byteOffset: 0, byteLength: packed.byteLength },
      [buffer],
    );
  } catch (error) {
    (self as unknown as Worker).postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
