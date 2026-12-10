import init, { initSync } from "../pkg/atlas_spatial_wasm";
import * as wasm from "../pkg/atlas_spatial_wasm";

export type SpatialWasm = typeof wasm;

let ready = false;
let loading: Promise<SpatialWasm> | undefined;

const WASM_FILENAME = "atlas_spatial_wasm_bg.wasm";

export function isSpatialWasmReady(): boolean {
  return ready;
}

export function getSpatialWasmSync(): SpatialWasm | null {
  return ready ? wasm : null;
}

/** Explicitly initialize the spatial WASM module synchronously from raw bytes or a compiled module. */
export function initSpatialWasmSync(
  module: Parameters<typeof initSync>[0],
): SpatialWasm {
  if (ready) return wasm;
  initSync(module);
  ready = true;
  return wasm;
}

function readWasmBytesSync(): Uint8Array | null {
  const proc = (
    globalThis as {
      process?: {
        cwd?: () => string;
        getBuiltinModule?: (id: string) => unknown;
      };
    }
  ).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as
    | {
        existsSync?: (p: string | URL) => boolean;
        readFileSync?: (p: string | URL) => Uint8Array;
      }
    | undefined;
  if (!fs?.readFileSync) return null;

  const base = import.meta.url;
  const candidates: Array<string | URL> = [];
  if (typeof base === "string" && base.startsWith("file:")) {
    candidates.push(new URL(`../pkg/${WASM_FILENAME}`, base));
    candidates.push(
      new URL(`../../packages/spatial/pkg/${WASM_FILENAME}`, base),
    );
    candidates.push(new URL(`../wasm/${WASM_FILENAME}`, base));
  }
  if (typeof proc?.cwd === "function") {
    candidates.push(`${proc.cwd()}/packages/spatial/pkg/${WASM_FILENAME}`);
  }
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync || fs.existsSync(candidate)) {
        return fs.readFileSync(candidate);
      }
    } catch {
      // Try next candidate path.
    }
  }
  return null;
}

/**
 * Returns the initialized spatial WASM module synchronously.
 * In Bun/Node runtimes, lazily loads `atlas_spatial_wasm_bg.wasm` from disk on first call.
 * In Browser runtimes, requires `await ensureSpatialWasm()` (or `initSpatialWasmSync(...)`) first.
 */
export function ensureSpatialWasmSync(): SpatialWasm {
  if (ready) return wasm;
  const loc = globalThis.location;
  if (loc?.protocol?.startsWith("http")) {
    throw new Error(
      "Spatial WASM is not initialized in browser runtime; await ensureSpatialWasm() during startup before calling synchronous geometry helpers.",
    );
  }
  const bytes = readWasmBytesSync();
  if (!bytes) {
    throw new Error(
      "Spatial WASM is not initialized and could not be loaded synchronously; await ensureSpatialWasm() or call initSpatialWasmSync() first.",
    );
  }
  initSync({ module: bytes });
  ready = true;
  return wasm;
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
      await init({
        module_or_path: new URL(`./wasm/${WASM_FILENAME}`, loc.href).href,
      });
    } else {
      const bytes = readWasmBytesSync();
      if (bytes) {
        initSync({ module: bytes });
      } else {
        const wasmUrl = new URL(`../pkg/${WASM_FILENAME}`, import.meta.url);
        await init({ module_or_path: wasmUrl });
      }
    }
    ready = true;
    return wasm;
  })().catch((err) => {
    loading = undefined;
    throw err;
  });
  return loading;
}
