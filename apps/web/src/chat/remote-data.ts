import type { CatalogEntry } from "../../../../packages/operations/src/registry";
import type { RemoteOperations } from "../../../../packages/operations/src/index";

/** Uses the map's selected HTTP/FIPS operation transport; never falls back to device reads. */
export class RemoteChatData {
  private session: string = crypto.randomUUID();
  private storageKey: string;
  private restored = false;
  private connected = false;
  supportedTools = new Set<string>();
  sourceBytes = 0;
  responseBytes = 0;
  constructor(
    readonly remote: RemoteOperations,
    readonly offline: () => boolean,
  ) {
    this.storageKey = `atlas.chat.session:${remote.url}:${remote.snapshot}`;
    try {
      const saved = sessionStorage.getItem(this.storageKey);
      if (saved && /^[a-f0-9-]{36}$/.test(saved)) {
        this.session = saved;
        this.restored = true;
      }
      sessionStorage.setItem(this.storageKey, this.session);
    } catch {
      /* A tab can still connect when browser storage is unavailable. */
    }
  }
  async call(tool: string, input: unknown, signal: AbortSignal): Promise<any> {
    signal.throwIfAborted();
    if (this.offline())
      throw new Error(
        "Server tools need a connection. Turn off Cache only or uncheck Run tools on server.",
      );
    if (tool === "__catalog" && this.restored && !this.connected) {
      // The page starts a new conversation after reload. Release its old server
      // workspaces instead of leaking a slot until expiry.
      await this.call("__clear", {}, signal);
    }
    if (!this.connected && tool !== "__catalog" && tool !== "__clear")
      await this.call("__catalog", {}, signal);
    const response = await this.remote.request("/chat_tools", {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        snapshot: this.remote.snapshot,
        version: "1.0.0",
        implementation: "atlas-chat-1",
        input: { session: this.session, tool, input },
      }),
    });
    const bytes = await response.arrayBuffer();
    let data: any;
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error(
        "The host could not run Chat tools. Check its connection and server version.",
      );
    }
    if (!response.ok)
      throw new Error(
        response.status === 404
          ? "This host needs the Chat server-tools update. Uncheck Run tools on server to use this device."
          : (data.error ?? `Server tool failed (${response.status}).`),
      );
    const p = data.provenance;
    if (
      response.headers.get("X-Atlas-Snapshot") !== this.remote.snapshot ||
      p?.snapshot !== this.remote.snapshot ||
      p?.id !== "chat_tools" ||
      p?.version !== "1.0.0" ||
      p?.implementation !== "atlas-chat-1"
    )
      throw new Error("Server tool identity mismatch. Reopen the map.");
    signal.throwIfAborted();
    this.responseBytes += bytes.byteLength;
    this.sourceBytes += data.result?.execution?.sourceBytes ?? 0;
    if (tool === "__clear") {
      this.connected = false;
      this.restored = false;
      this.session = crypto.randomUUID();
      try {
        sessionStorage.setItem(this.storageKey, this.session);
      } catch {
        /* Storage is optional. */
      }
    }
    if (tool === "__catalog") {
      this.supportedTools = new Set(data.result.tools ?? []);
      this.connected = true;
      return data.result.definitions as CatalogEntry[];
    }
    return {
      ...data.result,
      execution: {
        ...data.result?.execution,
        side: "server",
        responseBytes: bytes.byteLength,
      },
    };
  }
  async close() {
    if (!this.connected) return;
    try {
      await this.call("__clear", {}, AbortSignal.timeout(5000));
    } catch {
      /* Expiry releases unreachable sessions. */
    }
    this.connected = false;
  }
}
