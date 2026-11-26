import init, { initSync } from "../pkg/atlas_spatial_wasm";
import * as wasm from "../pkg/atlas_spatial_wasm";

export type SpatialWasm = typeof wasm;

let ready = false;
let loading: Promise<SpatialWasm> | undefined;

export function isSpatialWasmReady(): boolean {
  return ready;
}

export function getSpatialWasmSync(): SpatialWasm | null {
  return ready ? wasm : null;
}

/** Explicitly initialize the spatial WASM module (optional in Bun/browser where auto-init runs). */
export async function initSpatialWasm(
  moduleOrPath?: Parameters<typeof init>[0],
): Promise<SpatialWasm> {
  if (ready) return wasm;
  if (moduleOrPath !== undefined) {
    await init(moduleOrPath);
    ready = true;
    return wasm;
  }
  return ensureSpatialWasm();
}

/** Lazily initializes the shared Rust/WASM spatial kernel once across Bun, Node, and browser runtimes. */
export async function ensureSpatialWasm(): Promise<SpatialWasm> {
  if (ready) return wasm;
  loading ??= (async () => {
    const loc = globalThis.location;
    if (loc?.protocol?.startsWith("http")) {
      await init({ module_or_path: "/wasm/atlas_spatial_wasm_bg.wasm" });
    } else if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
      const wasmUrl = new URL(
        "../pkg/atlas_spatial_wasm_bg.wasm",
        import.meta.url,
      );
      const bytes = await (
        globalThis as unknown as {
          Bun: { file: (u: URL) => { arrayBuffer: () => Promise<ArrayBuffer> } };
        }
      ).Bun.file(wasmUrl).arrayBuffer();
      initSync({ module: bytes });
    } else {
      const wasmUrl = new URL(
        "../pkg/atlas_spatial_wasm_bg.wasm",
        import.meta.url,
      );
      await init({ module_or_path: wasmUrl });
    }
    ready = true;
    return wasm;
  })().catch((err) => {
    loading = undefined;
    throw err;
  });
  return loading;
}
