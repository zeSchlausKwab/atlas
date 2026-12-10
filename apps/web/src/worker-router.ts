import {
  type RoutingProgress,
  type RoutingBudget,
} from "../../../packages/routing/src/paged";
import {
  type IsochroneOptions,
  type IsochroneResult,
  type Position,
  type RouteOptions,
  type RouteResult,
  type TransportMode,
} from "../../../packages/routing/src/index";
import { AtlasReader } from "../../../packages/format/src/reader";
import {
  singleRoutingSource,
  type RoutingCellProvider,
} from "../../../packages/routing/src/composition";

export class WorkerRouter {
  private worker?: Worker;
  private sequence = 0;
  private active = 0;
  private jobs = new Map<
    number,
    {
      resolve: (v: RouteResult | IsochroneResult) => void;
      reject: (e: Error) => void;
      cleanup?: () => void;
    }
  >();
  private provider: RoutingCellProvider;

  constructor(
    readonly reader: AtlasReader | RoutingCellProvider,
    readonly progress: (p: RoutingProgress) => void,
    readonly budget: RoutingBudget = {},
  ) {
    this.provider =
      reader instanceof AtlasReader ? singleRoutingSource(reader) : reader;
  }

  route(
    start: Position,
    end: Position,
    profile: TransportMode,
    options?: RouteOptions,
  ): Promise<RouteResult> {
    if (options?.waypoints?.length) {
      return this.routeWaypoints(
        [start, ...options.waypoints, end],
        profile,
        options,
      );
    }
    return this.run(
      {
        type: "route",
        start,
        end,
        profile,
        snapLimitMeters: options?.snapLimitMeters,
      },
      options?.signal,
    ) as Promise<RouteResult>;
  }

  routeWaypoints(
    waypoints: Position[],
    profile: TransportMode,
    options?: RouteOptions,
  ): Promise<RouteResult> {
    return this.run(
      {
        type: "waypoints",
        waypoints,
        profile,
        snapLimitMeters: options?.snapLimitMeters,
      },
      options?.signal,
    ) as Promise<RouteResult>;
  }

  isochrone(
    start: Position,
    bands: number[],
    profile: TransportMode,
    options?: IsochroneOptions,
  ): Promise<IsochroneResult> {
    return this.run(
      {
        type: "isochrone",
        start,
        bands,
        profile,
        unit: options?.unit,
        snapLimitMeters: options?.snapLimitMeters,
      },
      options?.signal,
    ) as Promise<IsochroneResult>;
  }

  private run(
    input: {
      type: "route" | "waypoints" | "isochrone";
      start?: Position;
      end?: Position;
      waypoints?: Position[];
      bands?: number[];
      unit?: "seconds" | "meters";
      snapLimitMeters?: number;
      profile: TransportMode;
    },
    signal?: AbortSignal,
  ): Promise<RouteResult | IsochroneResult> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Routing cancelled", "AbortError"),
      );
    }
    const prefix = this.provider.prefix(input.profile);
    // Cooperatively cancel prior active jobs without terminating the worker or losing the cell cache.
    if (this.jobs.size) this.cancel();
    if (!this.worker) {
      const worker = (this.worker = new Worker(
        new URL("./routing-worker.js", import.meta.url),
        {
        type: "module",
      }));
      worker.onmessage = async ({ data: m }) => {
        if (worker !== this.worker) return;
        if (m.type === "read") {
          try {
            const value = await this.provider.read(m.key);
            if (worker === this.worker)
              worker.postMessage({ type: "cell", id: m.id, value });
          } catch (e) {
            if (worker === this.worker)
              worker.postMessage({
                type: "cell",
                id: m.id,
                error: e instanceof Error ? e.message : String(e),
              });
          }
        } else if (m.type === "progress") {
          if (m.id === this.active) this.progress(m.progress);
        } else {
          const p = this.jobs.get(m.id);
          if (!p) return;
          this.jobs.delete(m.id);
          p.cleanup?.();
          if (m.type === "error") {
            const err =
              m.name === "AbortError"
                ? new DOMException(m.error || "Routing cancelled", "AbortError")
                : new Error(m.error);
            p.reject(err);
          } else {
            p.resolve(m.result);
          }
        }
      };
      worker.onerror = () => this.dispose("Routing worker failed");
    }
    const id = ++this.sequence;
    this.active = id;
    return new Promise((resolve, reject) => {
      const onAbort = () => this.cancelJob(id, "Routing cancelled", true);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.jobs.set(id, {
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });
      this.worker!.postMessage({
        ...input,
        prefix,
        id,
        snapshot: this.provider.snapshot,
        budget: this.budget,
      });
    });
  }

  private cancelJob(id: number, message: string, abortError = false) {
    const p = this.jobs.get(id);
    if (!p) return;
    this.jobs.delete(id);
    p.cleanup?.();
    this.worker?.postMessage({ type: "cancel", id });
    p.reject(
      abortError
        ? new DOMException(message, "AbortError")
        : new Error(message),
    );
  }

  /** Cooperatively cancel active routing requests while preserving the worker's 96 MiB cell cache. */
  cancel(message = "Routing cancelled") {
    this.active = ++this.sequence;
    this.worker?.postMessage({ type: "cancel" });
    for (const p of this.jobs.values()) {
      p.cleanup?.();
      p.reject(new Error(message));
    }
    this.jobs.clear();
  }

  /** Terminate the underlying worker and release all cached WASM memory. */
  dispose(message = "Routing cancelled") {
    this.worker?.terminate();
    this.worker = undefined;
    for (const p of this.jobs.values()) {
      p.cleanup?.();
      p.reject(new Error(message));
    }
    this.jobs.clear();
  }
}
