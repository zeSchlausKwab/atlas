import { test, expect } from "bun:test";
import { AtlasAgentSession } from "../packages/chat/src/agent";
import { chatProxy } from "../apps/web/chat-proxy";
import {
  registerImage,
  traceImage,
  type ControlPoint,
} from "../apps/web/src/chat/image-trace";
import type { WireMessage } from "../packages/chat/src/protocol";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
test("image pixels reach the initial model round, strip on follow-ups, stay out of exports and clear with a new chat", async () => {
  const history: WireMessage[][] = [];
  const session = new AtlasAgentSession(
    {
      context: () => ({}),
      definitions: async () => [],
      execute: async () => ({}),
    },
    async (messages) => {
      history.push(messages);
      return { calls: [], content: "Seen" };
    },
  );
  await session.send("Read the plan", "Read the plan · vienna.png", png);
  await session.send("Trace its walls");
  const expected: WireMessage["content"] = [
    { type: "text", text: "Read the plan" },
    { type: "image_url", image_url: { url: png, detail: "high" } },
  ];
  expect(history[0]![1]!.content).toEqual(expected);
  expect(history[1]![1]!.content).toBe("Read the plan");
  expect(JSON.stringify(history[1])).not.toContain("iVBOR");
  expect(JSON.stringify(session.exportConversation())).not.toContain("iVBOR");
  session.clear();
  await session.send("Hello");
  expect(JSON.stringify(history.at(-1))).not.toContain("iVBOR");
});
test("proxy forwards local image pixels, rejecting URLs, invalid formats, excess images and unrequested tool images", async () => {
  let forwarded;
  const proxy = chatProxy({
    key: "test",
    fetch: async (_, init) => {
      forwarded = JSON.parse(String(init.body));
      return new Response("ok");
    },
  });
  const message = (url: string, role = "user") => ({
    role,
    content: [
      { type: "text", text: "Read this" },
      { type: "image_url", image_url: { url, detail: "high" } },
    ],
  });
  const post = async (messages: unknown[]) =>
    (await proxy(
      new Request("http://localhost/api/chat/completions", {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({ messages, tools: [] }),
      }),
    ))!.status;
  expect(await post([message(png)])).toBe(200);
  expect(forwarded).toMatchObject({ messages: [message(png)] });
  for (const invalid of [
    "https://example.org/map.jpg",
    png.replace("image/png", "image/jpeg"),
    "data:image/svg+xml;base64,PHN2Zz4=",
    png.slice(0, -3),
  ])
    expect(await post([message(invalid)])).toBe(400);
  expect(await post([message(png, "tool")])).toBe(400);
  expect(await post(Array(5).fill(message(png)))).toBe(400);
  const call = { role: "assistant", content: null, tool_calls: [
    { id: "frame", type: "function", function: { name: "map_screenshot", arguments: "{}" } },
  ] };
  const frame = { ...message(png, "tool"), tool_call_id: "frame" };
  expect(await post([...Array(4).fill(message(png)), call, frame])).toBe(200);
  expect(await post([call, { ...frame, tool_call_id: "unknown" }])).toBe(400);
  expect(await post([call, { ...frame, content: "done" }, frame])).toBe(400);
  expect(await post([call, frame, call, frame])).toBe(400);
  expect(await post([call, { ...frame, content: message("https://example.org/map.jpg").content }])).toBe(400);
});
test("scan tracing preserves rotation, inverted image axes, closed rings and provenance", () => {
  const controls: ControlPoint[] = [
    { landmark: "West", xy: [0, 0], lonLat: [16.36, 48.22] },
    { landmark: "North", xy: [1000, 0], lonLat: [16.38, 48.221] },
    { landmark: "South", xy: [0, 1000], lonLat: [16.362, 48.21] },
    { landmark: "East", xy: [1000, 1000], lonLat: [16.382, 48.211] },
  ];
  const reg = registerImage(controls);
  expect(reg.fitRmsMeters).toBe(0);
  expect(registerImage(controls.slice(0, 3)).fitRmsMeters).toBeNull();
  const pos = reg.locate([500, 500]);
  expect(pos[0]).toBeCloseTo(16.371, 7);
  expect(pos[1]).toBeCloseTo(48.2155, 7);
  expect(() =>
    registerImage(controls.map((p, i) => ({ ...p, xy: [i * 100, i * 100] }))),
  ).toThrow("in a line");
  const info = { id: "scan", name: "Vienna.jpg", width: 1000, height: 800 };
  const f = traceImage(info, reg, [
    {
      label: "Bastion",
      kind: "polygon",
      vertices: [
        [0, 0],
        [200, 0],
        [300, 70],
      ],
    },
  ]).features[0]!;
  expect(f.properties?.sourceImage).toBe("Vienna.jpg");
  if (f.geometry.type !== "Polygon") throw Error("Expected polygon");
  expect(f.geometry.coordinates[0]![3]).toEqual(f.geometry.coordinates[0]![0]);
  expect(() =>
    traceImage(info, reg, [
      { label: "Wall", kind: "line", vertices: [[1, 1]] },
    ]),
  ).toThrow("distinct");
});

import { traceScanColor } from "../apps/web/src/chat/image-colors";
test("color trace respects crop, retains holes and reports the ink from the scan", () => {
  const size = 100;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 10; y < 85; y++)
    for (let x = 10; x < 90; x++) {
      if ((x > 28 && x < 42 && y > 28 && y < 42) || (x > 58 && x < 68))
        continue;
      data.set([180, 50, 90, 255], 4 * (size * y + x));
    }
  const reg = registerImage([
    { landmark: "A", xy: [0, 0], lonLat: [16, 48] },
    { landmark: "B", xy: [900, 0], lonLat: [16.01, 48] },
    { landmark: "C", xy: [0, 900], lonLat: [16, 47.99] },
  ]);
  const result = traceScanColor(
    { width: size, height: size, data },
    reg,
    { sample: [150, 150], region: [0, 0, 600, 1000] },
    "plan.png",
  );
  expect(result.sampledColor).toBe("#b4325a");
  expect(result.collection.features.length).toBe(1);
  const poly = result.collection.features[0]!.geometry;
  if (poly.type !== "Polygon") throw Error("Missing polygon");
  expect(poly.coordinates).toHaveLength(2);
});


test("only the latest screenshot is visible to the model during the turn, with text receipts retained afterwards", async () => {
  const history: WireMessage[][] = [];
  let index = 0;
  const session = new AtlasAgentSession({
    context: () => ({}),
    definitions: async () => [{ type: "function", function: { name: "map_screenshot", description: "", parameters: {} } }],
    execute: async () => ({ captureId: String(++index) }),
    screenshotPixels: (id) => id === String(index) ? png : undefined,
  }, async (messages) => {
    history.push(messages);
    return index < 2 ? { content: "", calls: [{ id: "call" + index, type: "function", function: { name: "map_screenshot", arguments: "{}" } }] }
      : { content: "Finished", calls: [] };
  });
  await session.send("Check the map twice");
  expect(history[1]!.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call0", content: [
    { type: "text", text: '{"captureId":"1"}' }, { type: "image_url", image_url: { url: png, detail: "high" } },
  ] });
  const receipts = history[2]!.filter(m => m.role === "tool");
  expect(typeof receipts[0]!.content).toBe("string");
  expect(Array.isArray(receipts[1]!.content)).toBe(true);
  await session.send("Hello again");
  expect(JSON.stringify(history[3])).not.toContain(png);
  expect(JSON.stringify(session.exportConversation())).not.toContain(png);
  expect(JSON.stringify(session.getSnapshot())).not.toContain(png);
});
