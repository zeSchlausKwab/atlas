import { mesh_tile } from "../pkg/atlas_renderer";
import { prepareNativeTileForWebGL2 } from "./til3-decoder";

export interface TileMesher {
  mesh(bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  destroy(): void;
}

export interface TileMesherOptions {
  workerUrl?: string;
  wasmUrl?: string;
  /** Optional inline meshing function (defaults to WASM `mesh_tile`). */
  inlineMesh?: (bytes: Uint8Array) => Uint8Array;
  /** Optional Worker constructor override for testing. */
  WorkerCtor?: typeof Worker;
}

function abortError(): Error {
  return typeof DOMException !== "undefined"
    ? new DOMException("Tile meshing aborted", "AbortError")
    : Object.assign(new Error("Tile meshing aborted"), { name: "AbortError" });
}

export class InlineTileMesher implements TileMesher {
  constructor(private readonly inlineMesh: (bytes: Uint8Array) => Uint8Array = mesh_tile) {}

  mesh(bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    if (signal?.aborted) return Promise.reject(abortError());
    try {
      return Promise.resolve(this.inlineMesh(prepareNativeTileForWebGL2(bytes)));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  destroy() {}
}

interface WorkerReply {
  id: number;
  packed?: ArrayBuffer;
  byteOffset?: number;
  byteLength?: number;
  error?: string;
}

/** Offloads native TIL1/TIL2/TIL3 decoding, earcutr tessellation, wall extrusion, and MSH2 packing
 * onto a dedicated Web Worker with transferable ArrayBuffers and inline fallback. */
export class WorkerTileMesher implements TileMesher {
  private worker?: Worker;
  private nextId = 1;
  private dead = false;
  private pending = new Map<
    number,
    {
      resolve: (packed: Uint8Array) => void;
      reject: (error: unknown) => void;
      cleanup?: () => void;
    }
  >();
  private fallback: InlineTileMesher;

  constructor(private readonly options: TileMesherOptions = {}) {
    this.fallback = new InlineTileMesher(options.inlineMesh ?? mesh_tile);
    const WorkerCtor = options.WorkerCtor ?? (typeof Worker !== "undefined" ? Worker : undefined);
    const workerUrl =
      options.workerUrl ??
      (typeof globalThis.location?.href === "string" &&
      globalThis.location.href.startsWith("http")
        ? new URL("./mesh-worker.js", globalThis.location.href).href
        : "/mesh-worker.js");
    if (!WorkerCtor || !workerUrl) return;
    try {
      const worker = new WorkerCtor(workerUrl, { type: "module" });
      worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        const msg = event.data;
        const job = this.pending.get(msg.id);
        if (!job) return;
        this.pending.delete(msg.id);
        job.cleanup?.();
        if (msg.error) {
          job.reject(new Error(msg.error));
        } else if (msg.packed) {
          job.resolve(
            new Uint8Array(
              msg.packed,
              msg.byteOffset ?? 0,
              msg.byteLength ?? msg.packed.byteLength,
            ),
          );
        } else {
          job.reject(new Error("Mesh worker returned empty response"));
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        const message = event?.message || "Mesh worker error";
        this.failWorker(new Error(message));
      };
      this.worker = worker;
    } catch {
      this.worker = undefined;
    }
  }

  get usingWorker() {
    return !!this.worker && !this.dead;
  }

  private failWorker(error: Error) {
    const worker = this.worker;
    this.worker = undefined;
    try {
      worker?.terminate();
    } catch {}
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      job.cleanup?.();
      job.reject(error);
    }
  }

  mesh(bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.dead || signal?.aborted) return Promise.reject(abortError());
    const worker = this.worker;
    if (!worker) return this.fallback.mesh(bytes, signal);
    return new Promise<Uint8Array>((resolve, reject) => {
      const id = this.nextId++;
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        reject(abortError());
      };
      let cleanup: (() => void) | undefined;
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, { resolve, reject, cleanup });
      // Decompress zstd if needed while preserving native TIL3 payloads verbatim,
      // and copy before transferring so AtlasReader's decoded cache stays intact.
      let nativeBytes: Uint8Array;
      try {
        nativeBytes = prepareNativeTileForWebGL2(bytes);
      } catch (error) {
        this.pending.delete(id);
        cleanup?.();
        reject(error);
        return;
      }
      const copy = nativeBytes.slice();
      try {
        worker.postMessage(
          {
            id,
            bytes: copy.buffer,
            byteOffset: 0,
            byteLength: copy.byteLength,
            wasmUrl: this.options.wasmUrl,
          },
          [copy.buffer],
        );
      } catch (error) {
        this.pending.delete(id);
        cleanup?.();
        this.failWorker(error instanceof Error ? error : new Error(String(error)));
        void this.fallback.mesh(bytes, signal).then(resolve, reject);
      }
    });
  }

  destroy() {
    this.dead = true;
    const worker = this.worker;
    this.worker = undefined;
    try {
      worker?.terminate();
    } catch {}
    const err = abortError();
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      job.cleanup?.();
      job.reject(err);
    }
  }
}

export function createTileMesher(options?: TileMesherOptions): TileMesher {
  const WorkerCtor = options?.WorkerCtor ?? (typeof Worker !== "undefined" ? Worker : undefined);
  if (!WorkerCtor || options?.workerUrl === "") {
    return new InlineTileMesher(options?.inlineMesh ?? mesh_tile);
  }
  return new WorkerTileMesher(options);
}
