import "../../../packages/format/src/uuid";
import {
  PagedRouter,
  type CellRead,
} from "../../../packages/routing/src/paged";
import type { Position } from "../../../packages/routing/src/index";

let router: PagedRouter | undefined;
let activeJob = 0;
let sequence = 0;
const aborts = new Map<number, AbortController>();
const reads = new Map<
  number,
  { jobId: number; resolve: (v: CellRead) => void; reject: (e: Error) => void }
>();

function abortJob(id?: number) {
  if (id !== undefined) {
    const ctrl = aborts.get(id);
    if (ctrl) {
      aborts.delete(id);
      ctrl.abort();
    }
    for (const [readId, req] of reads) {
      if (req.jobId === id) {
        reads.delete(readId);
        req.reject(new DOMException("Routing cancelled", "AbortError"));
      }
    }
    return;
  }
  for (const ctrl of aborts.values()) ctrl.abort();
  aborts.clear();
  for (const [readId, req] of reads) {
    reads.delete(readId);
    req.reject(new DOMException("Routing cancelled", "AbortError"));
  }
}

self.onmessage = (event: MessageEvent) => {
  const m = event.data;
  if (m.type === "cell") {
    const p = reads.get(m.id);
    if (!p) return;
    reads.delete(m.id);
    if (m.error) p.reject(new Error(m.error));
    else p.resolve(m.value);
    return;
  }
  if (m.type === "cancel") {
    abortJob(m.id);
    return;
  }
  if (m.type === "route" || m.type === "waypoints" || m.type === "isochrone") {
    const jobId = m.id as number;
    activeJob = jobId;
    const controller = new AbortController();
    aborts.set(jobId, controller);
    router ??= new PagedRouter(
      m.snapshot,
      (key) =>
        new Promise((resolve, reject) => {
          const id = ++sequence;
          reads.set(id, { jobId: activeJob, resolve, reject });
          self.postMessage({ type: "read", id, key });
        }),
      (progress) =>
        self.postMessage({ type: "progress", id: activeJob, progress }),
      undefined,
      m.budget,
    );
    const work =
      m.type === "waypoints"
        ? router.routeWaypoints(
            m.waypoints as Position[],
            m.profile,
            m.prefix,
            {
              snapLimitMeters: m.snapLimitMeters,
              signal: controller.signal,
            },
          )
        : m.type === "route"
          ? router.route(
              m.start as Position,
              m.end as Position,
              m.profile,
              m.prefix,
              {
                snapLimitMeters: m.snapLimitMeters,
                signal: controller.signal,
              },
            )
          : router.isochrone(m.start, m.bands, m.profile, m.prefix, {
              unit: m.unit,
              snapLimitMeters: m.snapLimitMeters,
              signal: controller.signal,
            });
    work.then(
      (result) => {
        aborts.delete(jobId);
        self.postMessage({ type: "result", id: jobId, result });
      },
      (e) => {
        aborts.delete(jobId);
        self.postMessage({
          type: "error",
          id: jobId,
          name: e instanceof Error ? e.name : undefined,
          error: e instanceof Error ? e.message : String(e),
        });
      },
    );
  }
};
