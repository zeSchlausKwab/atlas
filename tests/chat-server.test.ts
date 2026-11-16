import { test, expect } from "bun:test";
import { workspaceFixture, taskBounds } from "./helpers/workspace-fixture";
import {
  AtlasEngine,
  RemoteOperations,
} from "../packages/operations/src/index";
import { createApiHandler } from "../apps/server/api";
import { RemoteChatData } from "../apps/web/src/chat/remote-data";
import { mapRpcHandler } from "../apps/server/fips-hosting";
import { fipsOperationRequest } from "../apps/web/src/transport";

async function fixture(fips = false) {
  let reads = 0;
  const { reader } = await workspaceFixture(taskBounds, "18", () => reads++);
  const engine = new AtlasEngine(reader),
    api = createApiHandler(engine);
  const calls: string[] = [];
  const direct = async (path: string, init?: RequestInit) => {
    calls.push(path);
    return api(new Request("http://host/maps/demo/api" + path, init));
  };
  const rpc = mapRpcHandler(
    { publishedMap: () => ({ id: "demo" }) } as any,
    api,
  );
  const request = fips
    ? fipsOperationRequest(
        {
          root: "a".repeat(64),
          fips: [{ identity: "b".repeat(64), rpcPort: 1234 }],
        } as any,
        async (_provider, req, signal) => {
          calls.push(req.path);
          return rpc(req, "client", signal);
        },
      )
    : direct;
  const remote = new RemoteOperations(
    "unused",
    reader.index.manifest.snapshot,
    request,
  );
  const client = new RemoteChatData(remote, () => false);
  return {
    reader,
    engine,
    api,
    remote,
    client,
    calls,
    reads: () => reads,
    close: () => {
      engine.destroy();
      reader.dispose();
    },
  };
}
for (const fips of [false, true])
  test(`server Chat keeps preparation, queries and analysis on host via ${fips ? "FIPS RPC adapter" : "HTTP"}`, async () => {
    const f = await fixture(fips),
      s = new AbortController().signal;
    try {
      const catalog = await f.client.call("__catalog", {}, s);
      expect(
        catalog.find((d: any) => d.id === "workspace_prepare").inputSchema
          .properties.maxMemoryBytes,
      ).toBeDefined();
      const p = await f.client.call(
        "workspace_prepare",
        { bounds: taskBounds, families: ["buildings"], geometry: true },
        s,
      );
      expect(p.execution.side).toBe("server");
      const before = f.reads();
      const q = await f.client.call(
        "workspace_query",
        { workspace: p.workspace },
        s,
      );
      expect(q.count).toBe(1);
      const a = await f.client.call(
        "analyze",
        { result: q.result, operation: "stats", field: "heightMeters" },
        s,
      );
      expect(a.max).toBe(18);
      const drawn = await f.client.call("__resolve", { result: q.result }, s);
      expect(drawn.collection.features[0].geometry.type).toBe("Polygon");
      expect(f.reads()).toBe(before); // Follow-ups reuse the server workspace.
      expect(f.calls.every((p) => p === "/chat_tools")).toBe(true); // No client archive/range reads.
      expect(f.client.responseBytes).toBeGreaterThan(0);
      await f.client.call("__clear", {}, s);
      await expect(
        f.client.call("workspace_query", { workspace: p.workspace }, s),
      ).rejects.toThrow("expired");
    } finally {
      f.close();
    }
  });

test("server Chat isolates browser references, checks permissions and keeps host budgets", async () => {
  const f = await fixture(),
    s = new AbortController().signal;
  const other = new RemoteChatData(f.remote, () => false);
  try {
    const p = await f.client.call(
      "workspace_prepare",
      { bounds: taskBounds, families: ["buildings"] },
      s,
    );
    await expect(
      other.call("workspace_query", { workspace: p.workspace }, s),
    ).rejects.toThrow("expired");
    await expect(
      f.client.call(
        "workspace_prepare",
        { bounds: [0, 0, 1, 1], families: ["buildings"] },
        s,
      ),
    ).rejects.toThrow("0.25");
    f.engine.registry.setEnabled("workspace_query", false);
    await expect(
      f.client.call("workspace_query", { workspace: p.workspace }, s),
    ).rejects.toThrow("disabled");
    f.engine.registry.setEnabled("features", false);
    await expect(
      f.client.call(
        "workspace_prepare",
        { bounds: taskBounds, families: ["buildings"] },
        s,
      ),
    ).rejects.toThrow("disabled");
    await expect(
      f.client.call("run_code", { code: "fetch('https://example.com')" }, s),
    ).rejects.toThrow("Invalid input");
  } finally {
    f.close();
  }
});

test("server Chat rejects stale identities, unavailable hosts and cancellation without fallback", async () => {
  const f = await fixture();
  try {
    const stale = new RemoteChatData(
      new RemoteOperations("unused", "different", (path, init) =>
        f.api(new Request("http://host/api" + path, init)),
      ),
      () => false,
    );
    await expect(
      stale.call("__catalog", {}, new AbortController().signal),
    ).rejects.toThrow("snapshot");
    const bad = new RemoteChatData(
      new RemoteOperations("unused", f.remote.snapshot, async () =>
        Response.json({ error: "Unknown operation" }, { status: 404 }),
      ),
      () => false,
    );
    await expect(
      bad.call("__catalog", {}, new AbortController().signal),
    ).rejects.toThrow("update");
    let called = false;
    const unavailable = new RemoteChatData(
      new RemoteOperations("unused", "s", async () => {
        called = true;
        throw new Error("offline");
      }),
      () => true,
    );
    await expect(
      unavailable.call("workspace_catalog", {}, new AbortController().signal),
    ).rejects.toThrow("connection");
    expect(called).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      f.client.call("__catalog", {}, aborted.signal),
    ).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
    const forged = new RemoteChatData(
      new RemoteOperations("unused", "s", async () =>
        Response.json(
          { result: {}, provenance: { snapshot: "s" } },
          { headers: { "X-Atlas-Snapshot": "s" } },
        ),
      ),
      () => false,
    );
    await expect(
      forged.call("__catalog", {}, new AbortController().signal),
    ).rejects.toThrow("identity mismatch");
  } finally {
    f.close();
  }
});

test("Chat checkbox dispatch bypasses browser workspace calls and never falls back after a server error", async () => {
  const { ChatDataClient } = await import("../apps/web/src/chat/data-client");
  const previous = globalThis.Worker;
  const messages: any[] = [];
  globalThis.Worker = class {
    postMessage(m: any) {
      messages.push(m);
    }
    terminate() {}
  } as any;
  const f = await fixture();
  const data = new ChatDataClient([f.reader], () => false);
  data.servers[0] = f.client;
  try {
    await data.configure("server", 0, new AbortController().signal);
    const p = await data.call(
      "workspace_prepare",
      { bounds: taskBounds, families: ["buildings"] },
      new AbortController().signal,
    );
    expect(p.execution.side).toBe("server");
    expect(messages.map((m) => m.type)).toEqual(["init"]);
    f.engine.registry.setEnabled("workspace_query", false);
    await expect(
      data.call(
        "workspace_query",
        { workspace: p.workspace },
        new AbortController().signal,
      ),
    ).rejects.toThrow("disabled");
    expect(messages.map((m) => m.type)).toEqual(["init"]);
    expect(data.sourceBytes).toBe(0);
  } finally {
    await f.client.close();
    data.destroy();
    f.close();
    globalThis.Worker = previous;
  }
});

test("server analysis budgets also apply inside shared runtime calls", async () => {
  const f = await fixture(),
    signal = new AbortController().signal;
  try {
    await expect(
      f.client.call(
        "field_create",
        {
          result: "any",
          kind: "distance",
          bounds: taskBounds,
          cellMeters: 0.001,
        },
        signal,
      ),
    ).rejects.toThrow("10,000");
    const p = await f.client.call(
      "workspace_prepare",
      { bounds: taskBounds, families: ["buildings"] },
      signal,
    );
    const abort = new AbortController();
    abort.abort();
    await expect(
      f.client.call(
        "workspace_query",
        { workspace: p.workspace },
        abort.signal,
      ),
    ).rejects.toThrow();
    // An aborted request does not poison subsequent calls in the session.
    expect(
      (
        await f.client.call(
          "workspace_query",
          { workspace: p.workspace },
          signal,
        )
      ).count,
    ).toBe(1);
  } finally {
    f.close();
  }
});

test("page reload releases its old server session instead of exhausting slots", async () => {
  const previous = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  );
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  const f = await fixture(),
    signal = new AbortController().signal;
  try {
    for (let i = 0; i < 5; i++) {
      const page = new RemoteChatData(f.remote, () => false);
      expect(await page.call("__catalog", {}, signal)).toBeArray();
    }
  } finally {
    f.close();
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else delete (globalThis as any).sessionStorage;
  }
});
