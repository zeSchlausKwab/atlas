import { expect, test } from "bun:test";
import Ajv from "ajv";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utils, write } from "xlsx";
import { automaticSceneSpecs, sceneSpecs } from "../packages/scene/src/tools";
import { AtlasAgentSession } from "../packages/chat/src/agent";
import { parseSpreadsheet } from "../apps/web/src/chat/parse-spreadsheet";
import { staticFiles } from "../apps/shared/static";
import { createApiHandler } from "../apps/server/api";
import { AtlasEngine, RemoteOperations } from "../packages/operations/src/index";
import { RemoteChatData } from "../apps/web/src/chat/remote-data";
import { workspaceFixture, taskBounds } from "./helpers/workspace-fixture";
import { MapInput } from "../packages/renderer/src/input";

test("scene_read and scene_find accept omitted optional arguments under AJV", () => {
  const ajv = new Ajv({ strict: false, ownProperties: true });
  const readSchema = sceneSpecs.find(([id]) => id === "scene_read")![2];
  const findSchema = automaticSceneSpecs.find(([id]) => id === "scene_find")![2];
  const validateRead = ajv.compile(readSchema);
  const validateFind = ajv.compile(findSchema);
  expect(validateRead({})).toBe(true);
  expect(validateRead({ area: "vienna-reach" })).toBe(true);
  expect(validateFind({})).toBe(true);
  expect(validateFind({ kind: "island", namedOnly: true })).toBe(true);
  expect(validateFind({ kind: "unknown" })).toBe(false);
});

test("server chat_tools excludes map_screenshot, allows >16 KiB __save, and rejects oversized meta", async () => {
  const { reader } = await workspaceFixture(taskBounds, "18");
  const engine = new AtlasEngine(reader);
  const api = createApiHandler(engine);
  const remote = new RemoteOperations(
    "unused",
    reader.index.manifest.snapshot,
    (path, init) => api(new Request("http://host/maps/demo/api" + path, init)),
  );
  const client = new RemoteChatData(remote, () => false);
  const signal = new AbortController().signal;
  try {
    await client.call("__catalog", {}, signal);
    expect(client.supportedTools.has("map_screenshot")).toBe(false);
    // Construct a >20 KiB GeoJSON FeatureCollection (previously failed with HTTP 413).
    const features = Array.from({ length: 220 }, (_, i) => ({
      type: "Feature" as const,
      id: `pt-${i}`,
      geometry: {
        type: "Point" as const,
        coordinates: [16.37 + i * 0.0001, 48.2 + i * 0.0001],
      },
      properties: { key: `STOP-${i}`, address: `Long Vienna Street Name ${i}` },
    }));
    const saved = await client.call(
      "__save",
      {
        collection: { type: "FeatureCollection", features },
        meta: { operation: "geocode_addresses" },
      },
      signal,
    );
    expect(saved.count).toBe(220);
    await expect(
      client.call(
        "__save",
        {
          collection: { type: "FeatureCollection", features: [] },
          meta: { blob: "x".repeat(70 * 1024) },
        },
        signal,
      ),
    ).rejects.toThrow("64 KiB");
  } finally {
    await client.close();
    engine.destroy();
    reader.dispose();
  }
});

test("AtlasAgentSession.clear() during an in-flight send never leaks a stale error banner", async () => {
  let rejectModel!: (e: Error) => void;
  const agent = new AtlasAgentSession(
    {
      definitions: async () => [],
      context: () => ({}),
      execute: async () => ({}),
    },
    async (_messages, _tools, signal) =>
      new Promise((_resolve, reject) => {
        rejectModel = reject;
        signal.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      }),
  );
  const pending = agent.send("hello");
  await Promise.resolve();
  agent.clear();
  rejectModel?.(new Error("aborted"));
  await pending;
  const snap = agent.getSnapshot();
  expect(snap.messages).toEqual([]);
  expect(snap.running).toBe(false);
  expect(snap.error).toBeUndefined();
});

test("parseSpreadsheet handles leading blank rows without rejecting <=500 data rows", () => {
  const rows: string[][] = [
    [],
    [],
    ["id", "address"],
    ...Array.from({ length: 500 }, (_, i) => [String(i + 1), `Street ${i}`]),
  ];
  const wb = utils.book_new();
  utils.book_append_sheet(wb, utils.aoa_to_sheet(rows), "Sheet1");
  const data = write(wb, { bookType: "xlsx", type: "buffer" });
  const parsed = parseSpreadsheet("leading.xlsx", data);
  expect(parsed.error).toBeUndefined();
  expect(parsed.table?.rows).toHaveLength(500);
});

test("staticFiles serves ETag, 304 Not Modified, gzip compression, and immutable chunk caching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atlas-static-"));
  try {
    const body = "export const data = " + JSON.stringify("x".repeat(4096)) + ";\n";
    await Bun.write(join(dir, "chunk-abc12345.js"), body);
    await Bun.write(join(dir, "main.js"), body);
    const handler = staticFiles(dir);
    const r1 = (await handler(
      new Request("http://127.0.0.1/chunk-abc12345.js", {
        headers: { "Accept-Encoding": "gzip, deflate" },
      }),
    ))!;
    expect(r1.status).toBe(200);
    expect(r1.headers.get("Content-Encoding")).toBe("gzip");
    expect(r1.headers.get("Cache-Control")).toContain("immutable");
    const etag = r1.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    const gunzipped = new TextDecoder().decode(
      Bun.gunzipSync(new Uint8Array(await r1.arrayBuffer())),
    );
    expect(gunzipped).toBe(body);
    const r304 = (await handler(
      new Request("http://127.0.0.1/chunk-abc12345.js", {
        headers: { "If-None-Match": etag },
      }),
    ))!;
    expect(r304.status).toBe(304);
    const rMain = (await handler(new Request("http://127.0.0.1/main.js")))!;
    expect(rMain.headers.get("Cache-Control")).toBe("no-cache");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("MapInput does not hijack Cmd+R / Cmd++ while preserving plain shortcuts and cursor-pinned drag", () => {
  const listeners = new Map<string, Array<(e: any) => void>>();
  const canvas = {
    addEventListener(type: string, fn: (e: any) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    focus() {},
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  } as unknown as HTMLCanvasElement;
  const events: string[] = [];
  const input = new MapInput(canvas, {
    pan: (dx, dy) => events.push(`pan:${dx},${dy}`),
    orbit: () => events.push("orbit"),
    zoom: (d) => events.push(`zoom:${d}`),
    click: () => events.push("click"),
    command: (c) => events.push(`cmd:${c}`),
  });
  try {
    const fire = (type: string, ev: Record<string, unknown>) => {
      let prevented = false;
      const e = { ...ev, preventDefault: () => (prevented = true) };
      for (const fn of listeners.get(type) ?? []) fn(e);
      return prevented;
    };
    // Cmd+R and Ctrl+R and Cmd++ must pass through to the browser.
    expect(fire("keydown", { key: "r", metaKey: true })).toBe(false);
    expect(fire("keydown", { key: "R", ctrlKey: true })).toBe(false);
    expect(fire("keydown", { key: "+", metaKey: true })).toBe(false);
    expect(fire("keydown", { key: "-", ctrlKey: true })).toBe(false);
    // Plain r and + still work.
    expect(fire("keydown", { key: "r" })).toBe(true);
    expect(fire("keydown", { key: "+" })).toBe(true);
    // Drag crossing 5px threshold keeps grabbed map point pinned to the cursor.
    fire("pointerdown", { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fire("pointermove", { pointerId: 1, clientX: 20, clientY: 10 });
    fire("pointermove", { pointerId: 1, clientX: 23, clientY: 10 });
    expect(events).toEqual(["cmd:reset", "zoom:1", "pan:10,0", "pan:3,0"]);
  } finally {
    input.destroy();
  }
});
