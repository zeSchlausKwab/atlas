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
import type { FeatureCollection, Geometry, Position } from "geojson";
import { ensureSpatialWasm } from "../../spatial/src/wasm";
import {
  geomArea,
  geomBbox,
  geomContains,
  geomDistanceMeters,
  geomIntersects,
  geomLengthMeters,
  geomSimplify,
  geomStitchLines,
  geomWithin,
  type BboxInput,
  type DistanceInput,
  type GeomInput,
} from "../../spatial/src/geom";
import { validateDrawing } from "./geometry";

export const DEFAULT_SANDBOX_LIMITS = {
  memoryLimitBytes: 64 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  timeoutMs: 15_000,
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

const GEOJSON_TYPES = new Set([
  "Point",
  "MultiPoint",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "GeometryCollection",
  "Feature",
  "FeatureCollection",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalizes a single row in `data.results[id].rows` so workspace rows and GeoJSON Features
 * both expose consistent flat top-level fields (`id`, `name`, `family`, `kind`, `category`,
 * `tags`, `heightMeters`, `geometry`) AND `properties` (`{ name, kind, category, tags, ... }`).
 */
function normalizeResultRow(raw: unknown, index: number): unknown {
  if (!isRecord(raw)) return raw;
  const existingProps = isRecord(raw.properties) ? raw.properties : undefined;

  const geometry =
    raw.geometry !== undefined
      ? raw.geometry
      : raw.family === "locations" &&
          Array.isArray(raw.coordinates) &&
          raw.coordinates.length >= 2
        ? { type: "Point", coordinates: raw.coordinates }
        : null;

  const tags = isRecord(raw.tags)
    ? raw.tags
    : isRecord(existingProps?.tags)
      ? existingProps.tags
      : {};

  const id =
    raw.id !== undefined && raw.id !== null
      ? raw.id
      : existingProps?.id !== undefined && existingProps.id !== null
        ? existingProps.id
        : `feature-${index}`;

  const rawName = raw.name;
  const propName = existingProps?.name;
  const tagName = typeof tags.name === "string" ? tags.name : undefined;
  const name =
    rawName !== undefined && rawName !== null && rawName !== ""
      ? rawName
      : propName !== undefined && propName !== null && propName !== ""
        ? propName
        : tagName !== undefined && tagName !== ""
          ? tagName
          : rawName ?? propName ?? null;

  const family =
    raw.family !== undefined && raw.family !== null
      ? raw.family
      : existingProps?.family !== undefined && existingProps.family !== null
        ? existingProps.family
        : null;

  const kind =
    raw.kind !== undefined && raw.kind !== null
      ? raw.kind
      : existingProps?.kind !== undefined && existingProps.kind !== null
        ? existingProps.kind
        : null;

  const category =
    raw.category !== undefined && raw.category !== null
      ? raw.category
      : existingProps?.category !== undefined && existingProps.category !== null
        ? existingProps.category
        : null;

  const heightMeters =
    raw.heightMeters !== undefined && raw.heightMeters !== null
      ? raw.heightMeters
      : existingProps?.heightMeters !== undefined &&
          existingProps.heightMeters !== null
        ? existingProps.heightMeters
        : null;

  const topLevelAttrs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "geometry" || k === "properties") continue;
    if (k === "type" && v === "Feature") continue;
    topLevelAttrs[k] = v;
  }

  const properties: Record<string, unknown> = {
    ...topLevelAttrs,
    ...(existingProps ?? {}),
    id,
    name,
    family,
    kind,
    category,
    tags,
    heightMeters,
  };

  const flattenedProps: Record<string, unknown> = {};
  if (existingProps) {
    for (const [k, v] of Object.entries(existingProps)) {
      if (k === "type" || k === "geometry" || k === "properties") continue;
      flattenedProps[k] = v;
    }
  }

  return {
    ...flattenedProps,
    ...raw,
    id,
    name,
    family,
    kind,
    category,
    tags,
    heightMeters,
    geometry,
    properties,
  };
}

function normalizeSandboxData(data: unknown): unknown {
  if (!isRecord(data) || !isRecord(data.results)) return data;
  const normalizedResults: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(data.results)) {
    if (isRecord(entry) && Array.isArray(entry.rows)) {
      normalizedResults[id] = {
        ...entry,
        rows: entry.rows.map((row, index) => normalizeResultRow(row, index)),
      };
    } else {
      normalizedResults[id] = entry;
    }
  }
  return {
    ...data,
    results: normalizedResults,
  };
}

function unwrapGeoInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const obj = input as Record<string, unknown>;
  if (typeof obj.type === "string" && GEOJSON_TYPES.has(obj.type)) {
    return input;
  }
  if (isRecord(obj.geometry)) {
    return obj.geometry;
  }
  return input;
}

function unwrapLinesInput(
  input: unknown,
): ReadonlyArray<
  Geometry | Position[] | { geometry?: Geometry | null } | null | undefined
> {
  if (Array.isArray(input)) {
    return input as ReadonlyArray<
      Geometry | Position[] | { geometry?: Geometry | null } | null | undefined
    >;
  }
  if (isRecord(input)) {
    if (input.type === "FeatureCollection" && Array.isArray(input.features)) {
      return input.features as ReadonlyArray<Geometry | Position[]>;
    }
    if (Array.isArray(input.rows)) {
      return input.rows as ReadonlyArray<{ geometry?: Geometry | null }>;
    }
    if (typeof input.type === "string" && GEOJSON_TYPES.has(input.type)) {
      return [input as unknown as Geometry];
    }
    if (isRecord(input.geometry)) {
      return [input.geometry as unknown as Geometry];
    }
  }
  return [];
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

  const preparedData = normalizeSandboxData(data);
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
        if (value === null) return vm.null;
        if (typeof value === "boolean") return value ? vm.true : vm.false;
        if (typeof value === "number") return vm.newNumber(value);
        if (typeof value === "string") return vm.newString(value);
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

    const geoCache = new Map<string, unknown>();
    const unpackGeoArg = (arg: unknown): unknown => {
      if (typeof arg !== "string") return arg;
      if (arg.startsWith("@")) return geoCache.get(arg);
      return JSON.parse(arg);
    };

    bind("__geoStore", (key: string, json: string) => {
      if (typeof key === "string" && typeof json === "string" && geoCache.size < 1024) {
        geoCache.set(key, JSON.parse(json));
      }
    });

    bind("__area", (geom) =>
      geomArea(
        unwrapGeoInput(unpackGeoArg(geom)) as
          | GeomInput
          | FeatureCollection
          | null
          | undefined,
      ),
    );
    bind("__intersects", (a, b) =>
      geomIntersects(
        unwrapGeoInput(unpackGeoArg(a)) as GeomInput | null | undefined,
        unwrapGeoInput(unpackGeoArg(b)) as GeomInput | null | undefined,
      ),
    );
    bind("__length", (geom) =>
      geomLengthMeters(
        unwrapGeoInput(unpackGeoArg(geom)) as
          | GeomInput
          | FeatureCollection
          | null
          | undefined,
      ),
    );
    bind("__distance", (a, b) =>
      geomDistanceMeters(
        unwrapGeoInput(unpackGeoArg(a)) as DistanceInput | null | undefined,
        unwrapGeoInput(unpackGeoArg(b)) as DistanceInput | null | undefined,
      ),
    );
    bind("__bbox", (geomOrFeatures) =>
      geomBbox(unpackGeoArg(geomOrFeatures) as BboxInput),
    );
    bind("__within", (inner, outer) =>
      geomWithin(
        unwrapGeoInput(unpackGeoArg(inner)) as
          | GeomInput
          | Position
          | null
          | undefined,
        unwrapGeoInput(unpackGeoArg(outer)) as GeomInput | null | undefined,
      ),
    );
    bind("__contains", (outer, inner) =>
      geomContains(
        unwrapGeoInput(unpackGeoArg(outer)) as GeomInput | null | undefined,
        unwrapGeoInput(unpackGeoArg(inner)) as
          | GeomInput
          | Position
          | null
          | undefined,
      ),
    );
    bind("__stitch", (inputLines, maxGapMeters) =>
      geomStitchLines(unwrapLinesInput(unpackGeoArg(inputLines)), maxGapMeters),
    );
    bind("__simplify", (geom, toleranceMeters) =>
      geomSimplify(
        unwrapGeoInput(unpackGeoArg(geom)) as GeomInput,
        toleranceMeters,
      ),
    );

    const setup = vm.unwrapResult(
      vm.evalCode(`
      (function () {
        const stringify = JSON.stringify;
        const deepFrozen = new WeakSet();
        const cache = new WeakMap();
        let nextId = 1;
        function freeze(x) {
          if (x && typeof x === 'object' && !deepFrozen.has(x)) {
            Object.freeze(x);
            deepFrozen.add(x);
            for (const k of Object.keys(x)) freeze(x[k]);
          }
        }
        globalThis.data = JSON.parse(${JSON.stringify(JSON.stringify(preparedData ?? null))});
        freeze(globalThis.data);

        const storeFn = __geoStore;
        const logFn = __log;
        const areaFn = __area;
        const intersectsFn = __intersects;
        const lengthFn = __length;
        const distanceFn = __distance;
        const bboxFn = __bbox;
        const withinFn = __within;
        const containsFn = __contains;
        const stitchFn = __stitch;
        const simplifyFn = __simplify;

        function pack(x) {
          if (!x || typeof x !== 'object') return null;
          if (deepFrozen.has(x)) {
            let key = cache.get(x);
            if (key !== undefined) return key;
            if (nextId <= 1024) {
              key = '@' + (nextId++);
              storeFn(key, stringify(x));
              cache.set(x, key);
              return key;
            }
          }
          return stringify(x);
        }

        globalThis.console = Object.freeze({ log: logFn, warn: logFn, error: logFn });
        globalThis.geo = Object.freeze({
          area: (g) => areaFn(pack(g)),
          intersects: (a, b) => intersectsFn(pack(a), pack(b)),
          length: (g) => lengthFn(pack(g)),
          distance: (a, b) => distanceFn(pack(a), pack(b)),
          bbox: (g) => bboxFn(pack(g)),
          within: (a, b) => withinFn(pack(a), pack(b)),
          contains: (a, b) => containsFn(pack(a), pack(b)),
          stitch: (lines, maxGap) => stitchFn(pack(lines), maxGap),
          simplify: (g, tol) => simplifyFn(pack(g), tol),
        });
        delete globalThis.__log;
        delete globalThis.__geoStore;
        delete globalThis.__area;
        delete globalThis.__intersects;
        delete globalThis.__length;
        delete globalThis.__distance;
        delete globalThis.__bbox;
        delete globalThis.__within;
        delete globalThis.__contains;
        delete globalThis.__stitch;
        delete globalThis.__simplify;
      })();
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
