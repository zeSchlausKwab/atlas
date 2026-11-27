/** Adapted from Earthly's chat/sandbox/transport/sandbox.worker.ts:
 * memoized QuickJS module, fresh VM per run, JSON-only inputs, strict memory/CPU/stack/output guardrails.
 * Scripts have no host eval, browser objects, networking or credentials.
 */
import {
  getQuickJS,
  newQuickJSWASMModuleFromVariant,
  newVariant,
  RELEASE_SYNC,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import type { FeatureCollection } from "geojson";
import { ensureSpatialWasm } from "../../spatial/src/wasm";
import { geomArea, geomIntersects } from "../../spatial/src/geom";
import { validateDrawing } from "./geometry";

export const DEFAULT_SANDBOX_LIMITS = {
  memoryLimitBytes: 64 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  timeoutMs: 5_000,
  maxConsoleLines: 200,
  maxConsoleChars: 32_000,
  maxEmitFeatures: 50_000,
  maxEmitBytes: 32 * 1024 * 1024,
  maxReturnBytes: 1 * 1024 * 1024,
} as const;

export interface SandboxLimits {
  memoryLimitBytes?: number;
  maxStackSizeBytes?: number;
  timeoutMs?: number;
  maxConsoleLines?: number;
  maxConsoleChars?: number;
  maxEmitFeatures?: number;
  maxEmitBytes?: number;
  maxReturnBytes?: number;
}

let compiled: Promise<QuickJSWASMModule> | undefined;
function load() {
  if (!compiled) {
    const location = globalThis.location;
    compiled = (
      location?.protocol?.startsWith("http")
        ? newQuickJSWASMModuleFromVariant(
            newVariant(RELEASE_SYNC, {
              wasmLocation: new URL("/wasm/quickjs.wasm", location.origin).href,
            }),
          )
        : getQuickJS()
    ).catch((error) => {
      compiled = undefined;
      throw error;
    });
  }
  return compiled;
}

export interface CodeOutput {
  value: unknown;
  console: string[];
  collection?: FeatureCollection;
}

export async function runCode(
  code: string,
  data: unknown,
  limits: SandboxLimits = {},
): Promise<CodeOutput> {
  const memoryLimitBytes = Math.max(
    1024 * 1024,
    Math.floor(limits.memoryLimitBytes ?? DEFAULT_SANDBOX_LIMITS.memoryLimitBytes),
  );
  const maxStackSizeBytes = Math.max(
    64 * 1024,
    Math.floor(limits.maxStackSizeBytes ?? DEFAULT_SANDBOX_LIMITS.maxStackSizeBytes),
  );
  const timeoutMs = Math.max(
    1,
    Math.floor(limits.timeoutMs ?? DEFAULT_SANDBOX_LIMITS.timeoutMs),
  );
  const maxConsoleLines = Math.max(
    1,
    Math.floor(limits.maxConsoleLines ?? DEFAULT_SANDBOX_LIMITS.maxConsoleLines),
  );
  const maxConsoleChars = Math.max(
    64,
    Math.floor(limits.maxConsoleChars ?? DEFAULT_SANDBOX_LIMITS.maxConsoleChars),
  );
  const maxEmitFeatures = Math.max(
    1,
    Math.floor(limits.maxEmitFeatures ?? DEFAULT_SANDBOX_LIMITS.maxEmitFeatures),
  );
  const maxEmitBytes = Math.max(
    256,
    Math.floor(limits.maxEmitBytes ?? DEFAULT_SANDBOX_LIMITS.maxEmitBytes),
  );
  const maxReturnBytes = Math.max(
    256,
    Math.floor(limits.maxReturnBytes ?? DEFAULT_SANDBOX_LIMITS.maxReturnBytes),
  );

  const [engine] = await Promise.all([load(), ensureSpatialWasm()]);
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(memoryLimitBytes);
  runtime.setMaxStackSize(maxStackSizeBytes);

  const vm = runtime.newContext();
  const lines: string[] = [];
  let consoleChars = 0;
  let consoleTruncated = false;
  const output: FeatureCollection = { type: "FeatureCollection", features: [] };
  let emitted = false;
  let emittedBytes = 0;
  let timedOut = false;
  let memoryExceeded = false;
  const encoder = new TextEncoder();

  try {
    const bind = (name: string, fn: (...args: any[]) => unknown) => {
      const handle = vm.newFunction(name, (...args) => {
        const value = fn(...args.map((h) => vm.dump(h)));
        if (value === undefined) return vm.undefined;
        return vm.unwrapResult(
          vm.evalCode(`JSON.parse(${JSON.stringify(JSON.stringify(value))})`),
        );
      });
      vm.setProp(vm.global, name, handle);
      handle.dispose();
    };

    bind("__log", (...args) => {
      if (consoleTruncated) return;
      const rawLine = args
        .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
        .join(" ");
      if (
        lines.length >= maxConsoleLines ||
        consoleChars + rawLine.length > maxConsoleChars
      ) {
        const remaining = maxConsoleChars - consoleChars;
        if (lines.length < maxConsoleLines && remaining > 0) {
          lines.push(rawLine.slice(0, remaining) + "…");
          consoleChars = maxConsoleChars;
        }
        lines.push("[console output truncated]");
        consoleTruncated = true;
        return;
      }
      lines.push(rawLine);
      consoleChars += rawLine.length;
    });

    bind("emit", (fc) => {
      validateDrawing(fc);
      const nextFeatures = output.features.length + fc.features.length;
      if (nextFeatures > maxEmitFeatures) {
        throw new Error(
          `emit() exceeded feature budget (${maxEmitFeatures.toLocaleString()} features max).`,
        );
      }
      const chunkBytes = encoder.encode(JSON.stringify(fc)).byteLength;
      if (emittedBytes + chunkBytes > maxEmitBytes) {
        throw new Error(
          `emit() exceeded output byte budget (${maxEmitBytes.toLocaleString()} bytes max).`,
        );
      }
      for (const feature of fc.features) output.features.push(feature);
      emittedBytes += chunkBytes;
      emitted = true;
    });

    bind("__area", geomArea);
    bind("__intersects", geomIntersects);

    const setup = vm.unwrapResult(
      vm.evalCode(`
      globalThis.data = JSON.parse(${JSON.stringify(JSON.stringify(data))});
      globalThis.console = Object.freeze({ log: __log, warn: __log, error: __log });
      globalThis.geo = Object.freeze({ area: __area, intersects: __intersects });
      delete globalThis.__log; delete globalThis.__area; delete globalThis.__intersects;
      (function freeze(x) { if (x && typeof x === 'object') { Object.freeze(x); for (const k of Object.keys(x)) freeze(x[k]); } })(data);
    `),
    );
    setup.dispose();

    const deadline = performance.now() + timeoutMs;
    let interruptTicks = 0;
    runtime.setInterruptHandler(() => {
      if (performance.now() >= deadline) {
        timedOut = true;
        return true;
      }
      // Emscripten's QuickJS build does not count every small string/object allocation
      // against JS_SetMemoryLimit; sample computeMemoryUsage() periodically too.
      if ((++interruptTicks & 15) === 0) {
        let usage: ReturnType<typeof runtime.computeMemoryUsage> | undefined;
        try {
          usage = runtime.computeMemoryUsage();
          const info = vm.dump(usage) as {
            memory_used_size?: number;
          };
          if ((info.memory_used_size ?? 0) > memoryLimitBytes) {
            memoryExceeded = true;
            return true;
          }
        } catch {
          memoryExceeded = true;
          return true;
        } finally {
          usage?.dispose();
        }
      }
      return false;
    });

    // Explicit return from a synchronous function body; no host objects cross the VM.
    const result = vm.evalCode(
      `(function(){
"use strict";
const encode = JSON.stringify;
const output = (function(){
${code}
})();
if (output && typeof output.then === 'function') throw new Error('Return a synchronous value; promises are not supported.');
try { const json = encode(output == null ? null : output); if (typeof json !== 'string') throw new Error('No JSON value'); return json; }
catch { throw new Error('Return a JSON-serializable summary; emit GeoJSON separately.'); }
})()`,
      "atlas-analysis.js",
    );

    if (result.error) {
      const error = vm.dump(result.error);
      result.error.dispose();
      if (timedOut) {
        throw new Error(`Code execution timed out after ${timeoutMs} ms.`);
      }
      if (memoryExceeded) {
        throw new Error(
          `Code execution exceeded memory limit (${Math.round(memoryLimitBytes / (1024 * 1024))} MiB).`,
        );
      }
      const message =
        error && typeof error === "object"
          ? [error.name, error.message, error.stack].filter(Boolean).join("\n")
          : String(error);
      if (/out of memory/i.test(message)) {
        throw new Error(
          `Code execution exceeded memory limit (${Math.round(memoryLimitBytes / (1024 * 1024))} MiB): ${message}`,
        );
      }
      throw new Error(message);
    }

    let rawJson: string;
    try {
      rawJson = vm.getString(result.value);
    } finally {
      result.value.dispose();
    }
    if (encoder.encode(rawJson).byteLength > maxReturnBytes) {
      throw new Error(
        `Return value exceeded ${maxReturnBytes.toLocaleString()} byte budget; return a concise summary and emit GeoJSON separately.`,
      );
    }
    const value = JSON.parse(rawJson);
    return {
      value: value ?? null,
      console: lines,
      ...(emitted ? { collection: output } : {}),
    };
  } finally {
    runtime.removeInterruptHandler();
    vm.dispose();
    runtime.dispose();
  }
}
