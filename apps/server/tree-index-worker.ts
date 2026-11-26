import { buildTreeIndex } from "../../packages/hashtree/src/build";

declare var self: Worker;

const abort = new AbortController();

self.onmessage = async (
  event: MessageEvent<
    | { type: "start"; path: string; output: string; chunkBytes?: number }
    | { type: "cancel" }
  >,
) => {
  const data = event.data;
  if (data.type === "cancel") {
    abort.abort();
    return;
  }
  if (data.type !== "start") return;
  try {
    let lastProgressAt = 0;
    const info = await buildTreeIndex(data.path, data.output, {
      chunkBytes: data.chunkBytes,
      signal: abort.signal,
      progress: (completed, total) => {
        const now = performance.now();
        if (completed === total || now - lastProgressAt >= 150) {
          lastProgressAt = now;
          self.postMessage({ type: "progress", completed, total });
        }
      },
    });
    self.postMessage({ type: "done", info });
  } catch (error) {
    self.postMessage({
      type: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
