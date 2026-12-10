import type { RemoteOperations } from "../../../../packages/operations/src/index";
import { RemoteChatData } from "./remote-data";
import type {
  AtlasReader,
  ReadEvent,
} from "../../../../packages/format/src/reader";

export class ChatDataClient {
  private worker = new Worker(
    new URL("./chat-data-worker.js", import.meta.url),
    { type: "module" },
  );
  private sequence = 0;
  private jobs = new Map<
    number,
    {
      resolve(v: any): void;
      reject(e: Error): void;
      signal: AbortSignal;
      cleanup(): void;
      progress?: (message: string) => void;
    }
  >();
  private lifetime = new AbortController();
  sourceBytes = 0;
  mode: "device" | "server" = "device";
  serverIndex = 0;
  readonly servers: Array<RemoteChatData | undefined>;

  get server() {
    return this.servers[this.serverIndex];
  }

  async configure(
    mode: "device" | "server",
    index: number,
    signal: AbortSignal,
  ) {
    if (mode === "server") {
      const server = this.servers[index];
      if (!server)
        throw new Error(
          "This map has no server tool endpoint. Choose a hosted map.",
        );
      await server.call("__catalog", {}, signal);
    }
    signal.throwIfAborted();
    this.serverIndex = index;
    this.mode = mode;
  }

  constructor(
    readonly readers: AtlasReader[],
    readonly offline: () => boolean,
    readonly onTransfer?: (event: ReadEvent) => void,
    remotes?: Array<RemoteOperations | undefined>,
  ) {
    // Resolved in the main bundle by ChatLauncher so FIPS/transport code is never duplicated here.
    this.servers = readers.map((_r, i) => {
      const remote = remotes?.[i];
      return remote ? new RemoteChatData(remote, offline) : undefined;
    });
    this.serverIndex = Math.max(0, this.servers.findIndex(Boolean));
    this.worker.onmessage = ({ data: m }) => {
      if (m.type === "transfer") {
        this.sourceBytes += m.event.bytes;
        this.onTransfer?.(m.event);
        return;
      }
      if (m.type === "read") {
        void this.read(m);
        return;
      }
      const job = this.jobs.get(m.id);
      if (!job) return;
      if (m.type === "progress") {
        job.progress?.(m.message);
        return;
      }
      this.jobs.delete(m.id);
      job.cleanup();
      if (m.type === "error")
        job.reject(Object.assign(new Error(m.error), { code: m.code }));
      else job.resolve(m.value);
    };
    this.worker.onerror = () =>
      this.destroy("Map analysis worker failed. Reopen the chat.");
    this.worker.postMessage({
      type: "init",
      sources: readers.map((r) => ({
        index: r.index,
        store: !!r.options.store,
      })),
    });
  }

  private async read(m: any) {
    const reader = this.readers[m.source];
    const job = m.job ? this.jobs.get(m.job) : undefined;
    const activeSignal = job
      ? AbortSignal.any([job.signal, this.lifetime.signal])
      : this.lifetime.signal;
    try {
      if (!reader || (m.job ? !job : this.jobs.size === 0))
        throw new Error("Map request expired");
      activeSignal.throwIfAborted();
      let value: unknown;
      if (m.method === "range") {
        const [a, b] = m.args;
        if (this.offline()) throw new Error("Not cached: chat source bytes");
        if (
          ![a, b].every(Number.isSafeInteger) ||
          a < 0 ||
          b <= a ||
          b > reader.index.header.fileLength
        )
          throw new Error("Invalid map byte request");
        value = await reader.source.read(a, b, activeSignal);
      } else {
        const store = reader.options.store;
        if (!store) throw new Error("Persistent cache unavailable");
        if (m.method === "getIndex") value = await store.getIndex(m.args[0]);
        else if (m.method === "putIndex") {
          activeSignal.throwIfAborted();
          await store.putIndex(m.args[0], m.args[1]);
        } else {
          const [snapshot, block, bytes] = m.args;
          if (snapshot !== reader.index.manifest.snapshot)
            throw new Error("Cache snapshot mismatch");
          if (m.method === "get") value = await store.get(snapshot, block);
          else if (m.method === "put") {
            activeSignal.throwIfAborted();
            await store.put(snapshot, block, bytes);
          } else if (m.method === "keys") value = await store.keys(snapshot);
          else throw new Error("Unknown cache request");
        }
      }
      if (!this.lifetime.signal.aborted)
        this.worker.postMessage({ type: "reply", id: m.id, value });
    } catch (e) {
      if (!this.lifetime.signal.aborted)
        this.worker.postMessage({
          type: "reply",
          id: m.id,
          error: e instanceof Error ? e.message : String(e),
        });
    }
  }

  async call(
    name: string,
    input: unknown,
    signal: AbortSignal,
    progress?: (message: string) => void,
  ): Promise<any> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (name === "__clear")
      await Promise.all(this.servers.map((s) => s?.close()));
    if (this.mode === "server" && name !== "__clear") {
      progress?.(
        "Running on server · " +
          this.readers[this.serverIndex]!.index.manifest.name,
      );
      return this.server!.call(name, input, signal);
    }
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.worker.postMessage({ type: "cancel", id });
        this.jobs.delete(id);
        reject(new DOMException("Map operation cancelled", "AbortError"));
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.jobs.set(id, {
        resolve,
        reject,
        signal,
        progress,
        cleanup: () => signal.removeEventListener("abort", cancel),
      });
      this.worker.postMessage({
        type: "call",
        id,
        name,
        input,
        offline: this.offline(),
      });
    });
  }

  destroy(message = "Map session closed") {
    for (const server of this.servers) void server?.close();
    this.lifetime.abort();
    this.worker.terminate();
    for (const job of this.jobs.values()) {
      job.cleanup();
      job.reject(new Error(message));
    }
    this.jobs.clear();
  }
}
