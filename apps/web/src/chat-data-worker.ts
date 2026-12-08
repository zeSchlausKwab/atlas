import "../../../packages/format/src/uuid";
import { AtlasReader } from "../../../packages/format/src/reader";
import type { BlockStore } from "../../../packages/format/src/store";
import { ChatDataRuntime } from "../../../packages/chat/src/data";
import { traceScanColor } from "./chat/image-colors";
import { registerImage } from "./chat/image-trace";
import { encodeImageOffscreen } from "./chat/image";

const sendMessage = self.postMessage.bind(self) as (
  message: unknown,
  transfer?: Transferable[],
) => void;

let sequence = 0;
const activeJobs = new Set<number>();
const reads = new Map<
  number,
  { resolve(v: any): void; reject(e: Error): void }
>();
const jobs = new Map<number, AbortController>();
const inFlight = new Set<Promise<void>>();
let runtime: ChatDataRuntime;
let clearGate: Promise<void> = Promise.resolve();

function rpc(source: number, method: string, args: unknown[]) {
  const id = ++sequence;
  const job = activeJobs.size === 1 ? [...activeJobs][0]! : 0;
  return new Promise<any>((resolve, reject) => {
    reads.set(id, { resolve, reject });
    sendMessage({ type: "read", id, job, source, method, args });
  });
}

self.onmessage = ({ data: m }) => {
  if (m.type === "trace_color") {
    try {
      const alignment = registerImage(m.controls);
      const value = traceScanColor(m.pixels, alignment, m.options, m.file);
      sendMessage({ type: "image_result", id: m.id, value });
    } catch (e) {
      sendMessage({
        type: "image_error",
        id: m.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    return;
  }
  if (m.type === "encode_image") {
    void encodeImageOffscreen(m.file, m.maxImageBytes).then(
      (value) => {
        const buffer = value.pixels.data.buffer;
        sendMessage(
          { type: "image_result", id: m.id, value },
          buffer instanceof ArrayBuffer ? [buffer] : undefined,
        );
      },
      (e) => {
        sendMessage({
          type: "image_error",
          id: m.id,
          error: e instanceof Error ? e.message : String(e),
        });
      },
    );
    return;
  }
  if (m.type === "reply") {
    const p = reads.get(m.id);
    reads.delete(m.id);
    if (m.error) p?.reject(new Error(m.error));
    else p?.resolve(m.value);
    return;
  }
  if (m.type === "cancel") {
    jobs.get(m.id)?.abort();
    return;
  }
  if (m.type === "init") {
    const readers = m.sources.map((s: any, source: number) => {
      const store: BlockStore | undefined = s.store
        ? {
            available: true,
            getIndex: (id) => rpc(source, "getIndex", [id]),
            putIndex: (id, value) => rpc(source, "putIndex", [id, value]),
            get: (snapshot, block) => rpc(source, "get", [snapshot, block]),
            put: (snapshot, block, bytes) =>
              rpc(source, "put", [snapshot, block, bytes]),
            keys: (snapshot) => rpc(source, "keys", [snapshot]),
          }
        : undefined;
      const reader = new AtlasReader(
        { read: (a, b) => rpc(source, "range", [a, b]) },
        undefined,
        {
          store,
          purposes: ["search", "features", "ai-scene", "queries"],
          cacheBudgets: { semantic: 8 * 1024 ** 2 },
          onTransfer: (event) =>
            sendMessage({ type: "transfer", source, event }),
        },
      );
      reader.index = s.index;
      return reader;
    });
    runtime = new ChatDataRuntime(readers);
    sendMessage({ type: "ready" });
    return;
  }
  if (m.type !== "call") return;

  const controller = new AbortController();
  jobs.set(m.id, controller);

  const runJob = async () => {
    await clearGate;
    if (m.name === "__clear") {
      await Promise.allSettled([...inFlight]);
    }
    activeJobs.add(m.id);
    try {
      controller.signal.throwIfAborted();
      for (const r of runtime.readers) r.offline = m.offline === true;
      let value: unknown;
      if (m.name === "__catalog") value = runtime.definitions();
      else if (m.name === "__address_candidates") {
        const { rows, truncated } = await runtime.searchCandidates(
          m.input,
          controller.signal,
        );
        value = { matches: rows, truncated };
      } else if (m.name === "__trace_scan_color") {
        const alignment = registerImage(m.input.controls);
        value = traceScanColor(
          m.input.pixels,
          alignment,
          m.input.options,
          m.input.file,
        );
      } else if (m.name === "__snapshot")
        value = runtime.snapshot(m.input.result);
      else if (m.name === "__resolve")
        value = await runtime.resolve(m.input.result);
      else if (m.name === "__save")
        value = runtime.results.save(m.input.collection, m.input.meta);
      else if (m.name === "__chart") value = runtime.chart(m.input);
      else if (m.name === "__select")
        value = runtime.select(m.input.result, m.input.indexes);
      else if (m.name === "__clear") {
        runtime.clear();
        value = {};
      } else
        value = await runtime.invoke(
          m.name,
          m.input,
          controller.signal,
          (message) => sendMessage({ type: "progress", id: m.id, message }),
        );
      controller.signal.throwIfAborted();
      sendMessage({ type: "result", id: m.id, value });
    } catch (e) {
      sendMessage({
        type: "error",
        id: m.id,
        error: e instanceof Error ? e.message : String(e),
        code: (e as { code?: string })?.code,
      });
    } finally {
      activeJobs.delete(m.id);
      jobs.delete(m.id);
    }
  };

  if (m.name === "__clear") {
    const done = runJob();
    clearGate = done.catch(() => {});
  } else {
    const task = runJob();
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  }
};
