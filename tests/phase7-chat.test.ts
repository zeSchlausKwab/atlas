import { expect, test } from "bun:test";
import type { FeatureCollection, Point } from "geojson";
import {
  chatProxy,
  DEFAULT_CHAT_BASE_URL,
  DEFAULT_CHAT_MODEL,
  resolveChatProxyConfig,
} from "../apps/web/chat-proxy";
import { clientHandler } from "../apps/web/server";
import {
  AtlasAgentSession,
  DEFAULT_MAX_ROUNDS,
  SYSTEM_PROMPT,
  truncateToolOutput,
  type AgentTools,
} from "../packages/chat/src/agent";
import type { ToolDefinition, WireMessage } from "../packages/chat/src/protocol";
import { runCode } from "../packages/chat/src/sandbox";
import { chatSpecs } from "../packages/chat/src/tool-specs";
import {
  allChatToolSpecs,
  deriveToolGatingState,
  filterChatToolSpecs,
} from "../apps/web/src/chat/tool-gating";
import { imageSpecs, registerImage } from "../apps/web/src/chat/image-trace";
import {
  traceScanColor,
  traceScanColorAsync,
} from "../apps/web/src/chat/image-colors";
import { bytesToBase64, readChatImage } from "../apps/web/src/chat/image";
import { sheetRowsSpec } from "../apps/web/src/chat/spreadsheet";
import {
  geocodeAddresses,
  routeWaypoints,
  waypointSpecs,
} from "../apps/web/src/chat/waypoints";
import {
  automaticSceneSpecs,
  sceneSpecs,
} from "../packages/scene/src/tools";
import type { Manifest } from "../packages/format/src/index";
import type { Position, RouteResult } from "../packages/routing/src/index";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

const sseStop =
  'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
  "data: [DONE]\n\n";

const makePost = (
  body: unknown,
  origin = "http://localhost:5173",
  extraHeaders: Record<string, string> = {},
) =>
  new Request("http://localhost:5173/api/chat/completions", {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const minimalInput = {
  messages: [{ role: "user", content: "Hello" }],
  tools: [
    {
      type: "function",
      function: {
        name: "search",
        description: "Search",
        parameters: { type: "object" },
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// 1. Configurable OpenAI-compatible proxy: env defaults, overrides, limits,
//    rate limiting, and credential-scrubbed error forwarding
// ---------------------------------------------------------------------------

test("proxy resolves ATLAS_CHAT_* env overrides with DeepSeek & DS_API_KEY fallback", async () => {
  const defaults = resolveChatProxyConfig({
    env: { DS_API_KEY: "ds-legacy-key" },
  });
  expect(defaults.key).toBe("ds-legacy-key");
  expect(defaults.baseUrl).toBe(DEFAULT_CHAT_BASE_URL);
  expect(defaults.completionsUrl).toBe(
    "https://api.deepseek.com/chat/completions",
  );
  expect(defaults.model).toBe(DEFAULT_CHAT_MODEL);
  expect(defaults.thinking).toBe(true);
  expect(defaults.provider).toBe("DeepSeek");

  const custom = resolveChatProxyConfig({
    env: {
      DS_API_KEY: "ignored-fallback",
      ATLAS_CHAT_API_KEY: "sk-custom-key-1234",
      ATLAS_CHAT_BASE_URL: "https://api.openai.com/v1/",
      ATLAS_CHAT_MODEL: "gpt-4o-mini",
    },
  });
  expect(custom.key).toBe("sk-custom-key-1234");
  expect(custom.completionsUrl).toBe(
    "https://api.openai.com/v1/chat/completions",
  );
  expect(custom.model).toBe("gpt-4o-mini");
  // Thinking defaults off for non-DeepSeek endpoints unless explicitly enabled.
  expect(custom.thinking).toBe(false);
  expect(custom.provider).toBe("OpenAI");

  expect(
    resolveChatProxyConfig({
      env: {
        ATLAS_CHAT_BASE_URL: "https://openrouter.ai/api/v1/chat/completions",
        ATLAS_CHAT_THINKING: "true",
      },
    }),
  ).toMatchObject({
    completionsUrl: "https://openrouter.ai/api/v1/chat/completions",
    thinking: true,
    provider: "openrouter.ai",
  });

  expect(
    resolveChatProxyConfig({
      env: { DS_API_KEY: "k", ATLAS_CHAT_THINKING: "false" },
    }).thinking,
  ).toBe(false);

  expect(() =>
    resolveChatProxyConfig({ baseUrl: "ftp://invalid.example" }),
  ).toThrow("http");

  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody: any;
  const proxy = chatProxy({
    env: {
      ATLAS_CHAT_API_KEY: "sk-custom-openai-key",
      ATLAS_CHAT_BASE_URL: "https://api.openai.com/v1",
      ATLAS_CHAT_MODEL: "gpt-4.1-mini",
      ATLAS_CHAT_THINKING: "off",
    },
    fetch: async (url, init) => {
      capturedUrl = url;
      capturedAuth = new Headers(init.headers).get("authorization") ?? "";
      capturedBody = JSON.parse(String(init.body));
      return new Response(sseStop, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });

  const statusResp = (await proxy(
    new Request("http://localhost:5173/api/chat/status"),
  ))!;
  const statusJson = (await statusResp.json()) as any;
  expect(statusJson).toEqual({
    available: true,
    model: "gpt-4.1-mini",
    provider: "OpenAI",
    thinking: false,
    tools: "device",
  });
  expect(JSON.stringify(statusJson)).not.toContain("sk-custom-openai-key");

  const res = (await proxy(makePost(minimalInput)))!;
  expect(res.status).toBe(200);
  await res.text();
  expect(capturedUrl).toBe("https://api.openai.com/v1/chat/completions");
  expect(capturedAuth).toBe("Bearer sk-custom-openai-key");
  expect(capturedBody.model).toBe("gpt-4.1-mini");
  expect(capturedBody.thinking).toBeUndefined();
});

test("proxy enforces body size cap, message count cap, per-IP rate limiting, and scrubs upstream errors", async () => {
  let clock = 1_000_000;
  let upstreamResponse: () => Response = () =>
    new Response(sseStop, {
      headers: { "Content-Type": "text/event-stream" },
    });

  const secretKey = "sk-topsecret-token-987654321";
  const proxy = chatProxy({
    key: secretKey,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    maxBodyBytes: 512,
    maxMessages: 3,
    rateLimit: { maxRequests: 2, windowMs: 10_000 },
    now: () => clock,
    fetch: async () => upstreamResponse(),
  });

  // Oversized body -> 413
  const bigRes = (await proxy(
    makePost({
      messages: [{ role: "user", content: "x".repeat(700) }],
      tools: [],
    }),
    { requestIP: () => ({ address: "10.0.0.1" }) },
  ))!;
  expect(bigRes.status).toBe(413);

  // Too many messages -> 400 (uses IP 10.0.0.2 so rate limit budget stays fresh)
  const manyRes = (await proxy(
    makePost({
      messages: [
        { role: "user", content: "1" },
        { role: "assistant", content: "2" },
        { role: "user", content: "3" },
        { role: "assistant", content: "4" },
      ],
      tools: [],
    }),
    { requestIP: () => ({ address: "10.0.0.2" }) },
  ))!;
  expect(manyRes.status).toBe(400);
  expect((await manyRes.json() as any).error).toContain("Too many messages");

  // Per-IP rate limit: 2 allowed for 10.0.0.3, 3rd gets 429; 10.0.0.4 still allowed.
  const serverA = { requestIP: () => ({ address: "10.0.0.3" }) };
  const serverB = { requestIP: () => ({ address: "10.0.0.4" }) };
  const r1 = (await proxy(makePost(minimalInput), serverA))!;
  expect(r1.status).toBe(200);
  await r1.text();
  const r2 = (await proxy(makePost(minimalInput), serverA))!;
  expect(r2.status).toBe(200);
  await r2.text();
  const r3 = (await proxy(makePost(minimalInput), serverA))!;
  expect(r3.status).toBe(429);
  expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

  const rOtherIp = (await proxy(makePost(minimalInput), serverB))!;
  expect(rOtherIp.status).toBe(200);
  await rOtherIp.text();

  // Window elapses -> 10.0.0.3 allowed again.
  clock += 11_000;
  // Structured upstream 400 error forwards concise message while scrubbing API keys/tokens.
  upstreamResponse = () =>
    Response.json(
      {
        error: {
          message: `Invalid model for Bearer ${secretKey} and key sk-leaked999999`,
        },
      },
      { status: 400 },
    );
  const errRes = (await proxy(makePost(minimalInput), serverA))!;
  expect(errRes.status).toBe(502);
  const errPayload = (await errRes.json()) as { error: string };
  expect(errPayload.error).toContain("HTTP 400");
  expect(errPayload.error).toContain("[redacted]");
  expect(errPayload.error).not.toContain(secretKey);
  expect(errPayload.error).not.toContain("sk-leaked999999");

  // 401 never echoes raw upstream text and gives actionable env guidance.
  upstreamResponse = () =>
    new Response("raw upstream auth secret dump", { status: 401 });
  const authRes = (await proxy(makePost(minimalInput), serverA))!;
  expect(authRes.status).toBe(502);
  const authPayload = (await authRes.json()) as { error: string };
  expect(authPayload.error).toContain("ATLAS_CHAT_API_KEY");
  expect(authPayload.error).not.toContain("raw upstream auth secret dump");
});

test("clientHandler forwards Bun server socket IP and chat env options to chatProxy", async () => {
  const handler = clientHandler("/nonexistent", undefined, undefined, undefined, {
    env: {
      ATLAS_CHAT_API_KEY: "env-key-only",
      ATLAS_CHAT_MODEL: "custom-model",
      ATLAS_CHAT_BASE_URL: "https://example.invalid/v1",
    },
    rateLimit: { maxRequests: 1, windowMs: 60_000 },
    fetch: async () =>
      new Response(sseStop, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  });
  const status = await handler(
    new Request("http://localhost:5173/api/chat/status"),
  );
  expect(await status.json()).toMatchObject({
    available: true,
    model: "custom-model",
    provider: "example.invalid",
  });
  const ok = await handler(makePost(minimalInput), {
    requestIP: () => ({ address: "192.0.2.10" }),
  });
  expect(ok.status).toBe(200);
  await ok.text();
  const limited = await handler(makePost(minimalInput), {
    requestIP: () => ({ address: "192.0.2.10" }),
  });
  expect(limited.status).toBe(429);
});

// ---------------------------------------------------------------------------
// 2. Static SYSTEM prefix stability across viewport moves (KV cache invariant)
// ---------------------------------------------------------------------------

test("SYSTEM prompt stays byte-identical across viewport/camera moves while live context trails per turn", async () => {
  let viewport: [number, number, number, number] = [16.36, 48.2, 16.38, 48.21];
  let zoom = 14;
  const requests: WireMessage[][] = [];

  const tools: AgentTools = {
    context: () => ({
      execution: "device",
      viewportBounds: viewport,
      zoom,
      layers: [],
    }),
    definitions: async () => [],
    execute: async () => ({}),
  };

  const session = new AtlasAgentSession(tools, async (messages) => {
    requests.push(structuredClone(messages));
    return { content: "Acknowledged.", calls: [] };
  });

  await session.send("What is here?");
  // Move camera drastically between consecutive turns.
  viewport = [17.09, 48.13, 17.13, 48.16];
  zoom = 17;
  await session.send("Now check this new view");

  expect(requests).toHaveLength(2);
  // System message is strictly static (KV prefix invariant) and contains no viewport JSON.
  expect(requests[0]![0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
  expect(requests[1]![0]).toEqual(requests[0]![0]);
  expect(String(requests[0]![0]!.content)).not.toContain("16.36");
  expect(String(requests[1]![0]!.content)).not.toContain("17.09");

  // Entire prior turn prefix in turn 2 matches turn 1 byte-for-byte.
  expect(requests[1]![1]).toEqual(requests[0]![1]);
  expect(String(requests[0]![1]!.content)).toContain("16.36");
  // Trailing turn 2 user message carries the updated viewport/zoom.
  expect(String(requests[1]!.at(-1)!.content)).toContain("17.09");
  expect(String(requests[1]!.at(-1)!.content)).toContain('"zoom":17');
  // UI message state shows clean user prompt without raw JSON context blob.
  expect(session.getSnapshot().messages[0]!.text).toBe("What is here?");
});

// ---------------------------------------------------------------------------
// 3. 1-round user image stripping (within a multi-round turn AND follow-ups)
// ---------------------------------------------------------------------------

test("user-attached images are visible only on round 0 and stripped on round 1+ and follow-up turns", async () => {
  const requests: WireMessage[][] = [];
  let round = 0;

  const session = new AtlasAgentSession(
    {
      context: () => ({ viewportBounds: [16, 48, 16.1, 48.1] }),
      definitions: async () => [
        {
          type: "function",
          function: {
            name: "search",
            description: "",
            parameters: { type: "object" },
          },
        },
      ],
      execute: async () => ({ matches: [] }),
    },
    async (messages) => {
      requests.push(structuredClone(messages));
      round++;
      if (round === 1) {
        return {
          content: "",
          calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "search", arguments: "{}" },
            },
          ],
        };
      }
      return { content: "Done " + round, calls: [] };
    },
  );

  await session.send("Align this scan", "Align this scan · map.png", png);
  await session.send("Trace the bastions");

  expect(requests).toHaveLength(3);
  // Round 0 of turn 1 receives the image pixels.
  expect(Array.isArray(requests[0]![1]!.content)).toBe(true);
  expect(JSON.stringify(requests[0]![1]!.content)).toContain(png);
  // Round 1 of turn 1 (after tool call) has stripped the user image pixels to a text receipt.
  expect(typeof requests[1]![1]!.content).toBe("string");
  expect(JSON.stringify(requests[1])).not.toContain(png);
  // Turn 2 follow-up also has no image pixels anywhere.
  expect(typeof requests[2]![1]!.content).toBe("string");
  expect(JSON.stringify(requests[2])).not.toContain(png);
  expect(JSON.stringify(session.exportConversation())).not.toContain("iVBOR");
});

// ---------------------------------------------------------------------------
// 4. Context-gated tool filtering
// ---------------------------------------------------------------------------

test("context-gated tool filtering includes consolidated V2 image, spreadsheet, acquisition, and post-load tools only when relevant", () => {
  const allSpecs = allChatToolSpecs();
  const makeReader = (manifest: Partial<Manifest>) =>
    ({
      index: {
        manifest: {
          name: "Minimal",
          snapshot: "snap-1",
          bounds: [16, 48, 16.1, 48.1],
          capabilities: ["vector-rendering"],
          source: { url: "", sha256: "a".repeat(64) },
          ...manifest,
        },
      },
    }) as any;

  const bareReader = makeReader({});
  const bareState = deriveToolGatingState({
    mode: "device",
    readers: [bareReader],
    serverIndex: 0,
    enabledPurposes: new Set([
      "map",
      "features",
      "search",
      "queries",
      "routing",
      "ai-scene",
    ]),
    hasImages: false,
    hasSheets: false,
    hasAcquisition: false,
    hasRouter: false,
    hasWorkspaceState: false,
    hasRecipes: false,
    hasFields: false,
    hasCharts: false,
    hasLayers: false,
  });
  const bareNames = new Set(
    filterChatToolSpecs(allSpecs, bareState).map(([name]) => name),
  );
  // All gated categories & retired v1 tools excluded when absent from capabilities/attachments/workspace state.
  for (const excluded of [
    "image_op",
    "image_register",
    "spreadsheet_rows",
    "scene_find",
    "scene_sketch",
    "scene_read",
    "scene_geometry",
    "acquisition_op",
    "acquisition_catalog",
    "recipe_op",
    "recipe_define",
    "recipe_run",
    "route",
    "isochrone",
    "search",
    "inspect_location",
    "reverse",
    "query_peaks",
    "boundary_search",
    "object_query",
    "object_search",
    "result_inspect",
    "result_transform",
    "spatial_op",
    "field_op",
    "chart_op",
    "run_code",
    "map_style",
    "map_undo",
    "map_export",
    "map_view",
  ]) {
    expect(bareNames.has(excluded)).toBe(false);
  }
  expect(bareNames.has("map_context")).toBe(true);
  expect(bareNames.has("map_draw")).toBe(true);
  expect(bareNames.has("map_camera")).toBe(true);
  expect(bareNames.has("map_annotate")).toBe(true);
  expect(bareNames.has("map_appearance")).toBe(true);

  // Unlocking attachments, capabilities, and workspace/recipe state exposes consolidated V2 toolsets cleanly.
  const richReader = makeReader({
    capabilities: [
      "vector-rendering",
      "location-search",
      "reverse-street",
      "peak-query",
      "administrative-boundaries",
      "source-objects",
      "ai-scene",
    ],
    transport: { version: 1, profiles: {} } as any,
  });

  const richState = deriveToolGatingState({
    mode: "device",
    readers: [richReader],
    serverIndex: 0,
    enabledPurposes: new Set([
      "map",
      "features",
      "search",
      "queries",
      "routing",
      "ai-scene",
    ]),
    hasImages: true,
    hasSheets: true,
    hasAcquisition: true,
    hasRouter: true,
    hasWorkspaceState: true,
    hasRecipes: true,
    hasFields: true,
    hasCharts: true,
    hasLayers: true,
  });
  const richNames = new Set(
    filterChatToolSpecs(allSpecs, richState).map(([name]) => name),
  );
  for (const included of [
    "image_op",
    "spreadsheet_rows",
    "acquisition_op",
    "recipe_op",
    "route",
    "isochrone",
    "search",
    "inspect_location",
    "query_peaks",
    "boundary_search",
    "object_query",
    "result_inspect",
    "result_transform",
    "spatial_op",
    "field_op",
    "chart_op",
    "run_code",
    "map_style",
    "map_undo",
    "map_export",
    "map_camera",
    "map_annotate",
    "map_appearance",
  ]) {
    expect(richNames.has(included)).toBe(true);
  }
  // Legacy ai-scene tools remain retired even when ai-scene capability is present.
  for (const retired of ["scene_find", "scene_sketch", "scene_read", "scene_geometry"]) {
    expect(richNames.has(retired)).toBe(false);
  }

  // Having workspace state unlocks post-load analysis, spatial, code, chart, recipe, and export tools.
  const wsOnly = deriveToolGatingState({
    mode: "device",
    readers: [bareReader],
    serverIndex: 0,
    enabledPurposes: new Set(["features"]),
    hasImages: false,
    hasSheets: false,
    hasAcquisition: false,
    hasRouter: false,
    hasWorkspaceState: true,
    hasRecipes: false,
    hasFields: false,
    hasCharts: false,
    hasLayers: false,
  });
  const wsNames = new Set(
    filterChatToolSpecs(allSpecs, wsOnly).map(([name]) => name),
  );
  expect(wsNames.has("result_inspect")).toBe(true);
  expect(wsNames.has("result_transform")).toBe(true);
  expect(wsNames.has("spatial_op")).toBe(true);
  expect(wsNames.has("field_op")).toBe(true);
  expect(wsNames.has("recipe_op")).toBe(true);
  expect(wsNames.has("chart_op")).toBe(true);
  expect(wsNames.has("run_code")).toBe(true);
  expect(wsNames.has("map_export")).toBe(true);
  expect(wsNames.has("map_style")).toBe(false);
  expect(wsNames.has("map_undo")).toBe(false);
});

// ---------------------------------------------------------------------------
// 5. Bounded parallel multi-tool execution & serial barriers
// ---------------------------------------------------------------------------

test("independent multi-tool calls run concurrently with bounded parallelism while serial barriers keep order", async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const timeline: string[] = [];
  const histories: WireMessage[][] = [];

  const defs: ToolDefinition[] = ["search", "map_draw"].map((name) => ({
    type: "function",
    function: { name, description: "", parameters: { type: "object" } },
  }));

  const tools: AgentTools = {
    context: () => ({}),
    definitions: async () => defs,
    execute: async (name, args: any) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      timeline.push(`start:${name}:${args.n}`);
      await new Promise((r) => setTimeout(r, name === "search" ? 25 : 5));
      timeline.push(`end:${name}:${args.n}`);
      inFlight--;
      return { name, n: args.n };
    },
  };

  let round = 0;
  const session = new AtlasAgentSession(
    tools,
    async (messages) => {
      histories.push(structuredClone(messages));
      if (++round === 1) {
        return {
          content: "",
          calls: [
            { id: "s1", type: "function", function: { name: "search", arguments: '{"n":1}' } },
            { id: "s2", type: "function", function: { name: "search", arguments: '{"n":2}' } },
            { id: "s3", type: "function", function: { name: "search", arguments: '{"n":3}' } },
            { id: "s4", type: "function", function: { name: "search", arguments: '{"n":4}' } },
            { id: "d1", type: "function", function: { name: "map_draw", arguments: '{"n":5}' } },
            { id: "s5", type: "function", function: { name: "search", arguments: '{"n":6}' } },
          ],
        };
      }
      return { content: "All done", calls: [] };
    },
    { maxToolConcurrency: 2 },
  );

  await session.send("Run batch");
  // Bounded parallelism: concurrency > 1 and <= 2.
  expect(peakInFlight).toBe(2);
  // Serial barrier map_draw (#5) starts only AFTER all 4 earlier searches finished, and finishes BEFORE search #6 starts.
  const drawStart = timeline.indexOf("start:map_draw:5");
  const drawEnd = timeline.indexOf("end:map_draw:5");
  for (const n of [1, 2, 3, 4]) {
    expect(timeline.indexOf(`end:search:${n}`)).toBeLessThan(drawStart);
  }
  expect(drawEnd).toBeLessThan(timeline.indexOf("start:search:6"));
  // Wire tool receipts preserve exact original tool_call_id ordering.
  expect(
    histories[1]!.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
  ).toEqual(["s1", "s2", "s3", "s4", "d1", "s5"]);
});

// ---------------------------------------------------------------------------
// 6. RAF-throttled SSE streaming updates
// ---------------------------------------------------------------------------

test("SSE streaming deltas coalesce to requestAnimationFrame and flush on export and completion", async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  const scheduled = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    scheduled.delete(id);
  };

  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const session = new AtlasAgentSession(
      {
        context: () => ({}),
        definitions: async () => [],
        execute: async () => ({}),
      },
      async (_m, _t, _s, onText, onReasoning) => {
        for (let i = 1; i <= 20; i++) {
          onReasoning?.("thought-" + i);
          onText("chunk-" + i);
        }
        await gate;
        return { content: "chunk-20", reasoning: "thought-20", calls: [] };
      },
    );

    let notifications = 0;
    const unsub = session.subscribe(() => notifications++);
    const run = session.send("Stream me");
    await Promise.resolve();

    // 40 rapid deltas scheduled only 1 animation frame instead of 40 store updates.
    expect(scheduled.size).toBe(1);
    const beforeFrame = notifications;
    // Flush the single animation frame -> exactly 1 notification with latest text & reasoning.
    for (const [id, cb] of [...scheduled]) {
      scheduled.delete(id);
      cb(performance.now());
    }
    expect(notifications - beforeFrame).toBe(1);
    expect(session.getSnapshot().messages.at(-1)).toMatchObject({
      text: "chunk-20",
      reasoning: "thought-20",
    });

    release();
    await run;
    unsub();
  } finally {
    if (prevRaf === undefined) delete (globalThis as any).requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCancel === undefined) delete (globalThis as any).cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCancel;
  }
});

// ---------------------------------------------------------------------------
// 7. Max-round cap & deterministic tool output truncation
// ---------------------------------------------------------------------------

test("agent enforces default & custom maxRounds cap and deterministically truncates oversized tool outputs", async () => {
  expect(DEFAULT_MAX_ROUNDS).toBe(32);

  // Direct deterministic truncation check (valid JSON, strict length bound, marker, surrogate-safe).
  const huge = JSON.stringify({ data: "😀".repeat(1000) });
  const truncatedA = truncateToolOutput(huge, 400);
  const truncatedB = truncateToolOutput(huge, 400);
  expect(truncatedA).toBe(truncatedB);
  expect(truncatedA.length).toBeLessThanOrEqual(400);
  const parsed = JSON.parse(truncatedA);
  expect(parsed.truncated).toBe(true);
  expect(parsed.originalChars).toBe(huge.length);
  expect(parsed.marker).toContain("[TRUNCATED:");
  expect(truncateToolOutput('{"ok":true}', 400)).toBe('{"ok":true}');

  const seenHistories: WireMessage[][] = [];
  let modelCalls = 0;
  const session = new AtlasAgentSession(
    {
      context: () => ({}),
      definitions: async () => [
        {
          type: "function",
          function: {
            name: "search",
            description: "",
            parameters: { type: "object" },
          },
        },
      ],
      execute: async () => ({ blob: "z".repeat(5000) }),
    },
    async (messages) => {
      seenHistories.push(structuredClone(messages));
      modelCalls++;
      return {
        content: "",
        calls: [
          {
            id: "r-" + modelCalls,
            type: "function",
            function: { name: "search", arguments: "{}" },
          },
        ],
      };
    },
    { maxRounds: 2, maxToolOutputChars: 350 },
  );

  await session.send("Loop forever");
  expect(modelCalls).toBe(2);
  expect(session.getSnapshot().rounds).toBe(2);
  expect(session.getSnapshot().error).toBeUndefined();
  expect(session.getSnapshot().pausedAtLimit).toEqual({
    roundsUsed: 2,
    maxRounds: 2,
  });
  expect(session.exportConversation().turns[0]?.status).toBe("paused_limit");

  // Round 2 observed the deterministically truncated tool response from Round 1.
  const toolMsg = seenHistories[1]!.find((m) => m.role === "tool")!;
  expect(typeof toolMsg.content).toBe("string");
  expect((toolMsg.content as string).length).toBeLessThanOrEqual(350);
  expect(JSON.parse(toolMsg.content as string)).toMatchObject({
    truncated: true,
  });
});

// ---------------------------------------------------------------------------
// 8. QuickJS sandbox guardrails (memory, stack, CPU timeout, console/emit/return)
// ---------------------------------------------------------------------------

test("QuickJS sandbox enforces memory limit, stack limit, CPU timeout, and console/emit/return budgets", async () => {
  // 1. CPU wall-clock interrupt timeout stops infinite loop rapidly.
  const t0 = performance.now();
  await expect(
    runCode("while (true) {}", {}, { timeoutMs: 40 }),
  ).rejects.toThrow("timed out");
  expect(performance.now() - t0).toBeLessThan(2000);

  // 2. Stack size limit catches infinite recursion.
  await expect(
    runCode("function f(n) { return f(n + 1); } return f(0);", {}, {
      maxStackSizeBytes: 64 * 1024,
    }),
  ).rejects.toThrow(/stack/i);

  // 3. Memory limit catches both single large buffers and small-allocation loops cleanly.
  await expect(
    runCode(
      "const b = new Uint8Array(8 * 1024 * 1024); return b.length;",
      {},
      { memoryLimitBytes: 2 * 1024 * 1024, timeoutMs: 2000 },
    ),
  ).rejects.toThrow(/memory/i);
  await expect(
    runCode(
      "const a = []; for (let i = 0; i < 100000; i++) a.push('x'.repeat(1024)); return a.length;",
      {},
      { memoryLimitBytes: 2 * 1024 * 1024, timeoutMs: 2000 },
    ),
  ).rejects.toThrow(/memory/i);

  // 4. Console line and char budget caps output with truncation marker.
  const noisy = await runCode(
    "for (let i = 0; i < 50; i++) console.log('line-' + i); return 'ok';",
    {},
    { maxConsoleLines: 5, maxConsoleChars: 500 },
  );
  expect(noisy.value).toBe("ok");
  expect(noisy.console.length).toBe(6);
  expect(noisy.console.at(-1)).toBe("[console output truncated]");

  // 5. emit() feature count and byte budgets fail cleanly.
  const pt = {
    type: "Feature",
    geometry: { type: "Point", coordinates: [16.37, 48.21] },
    properties: { note: "a".repeat(200) },
  };
  await expect(
    runCode(
      "emit({ type: 'FeatureCollection', features: [data.pt, data.pt, data.pt] }); return 1;",
      { pt },
      { maxEmitFeatures: 2 },
    ),
  ).rejects.toThrow("feature budget");

  await expect(
    runCode(
      "emit({ type: 'FeatureCollection', features: [data.pt, data.pt] }); return 1;",
      { pt },
      { maxEmitBytes: 300 },
    ),
  ).rejects.toThrow("output byte budget");

  // 6. Return value byte budget rejects oversized summaries.
  await expect(
    runCode("return 'x'.repeat(2000);", {}, { maxReturnBytes: 512 }),
  ).rejects.toThrow("byte budget");
});

// ---------------------------------------------------------------------------
// 9. Worker-offloaded image tracing & JPEG encoding fallback
// ---------------------------------------------------------------------------

test("image color tracing runs off-main-thread via Worker when available and falls back inline when Worker is absent", async () => {
  const size = 60;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 10; y < 50; y++) {
    for (let x = 10; x < 50; x++) {
      data.set([40, 120, 200, 255], 4 * (size * y + x));
    }
  }
  const reg = registerImage([
    { landmark: "A", xy: [0, 0], lonLat: [16, 48] },
    { landmark: "B", xy: [900, 0], lonLat: [16.01, 48] },
    { landmark: "C", xy: [0, 900], lonLat: [16, 47.99] },
  ]);
  const pixels = { width: size, height: size, data };
  const opts = { sample: [500, 500] as [number, number] };

  const prevWorker = globalThis.Worker;
  try {
    // 1. Inline fallback when Worker is undefined (e.g. unit test / headless environment).
    (globalThis as any).Worker = undefined;
    const inlineRes = await traceScanColorAsync(pixels, reg, opts, "scan.png");
    expect(inlineRes.sampledColor).toBe("#2878c8");
    expect(inlineRes.collection.features.length).toBe(1);

    // 2. Worker dispatch path verifies structured payload & response handling.
    let workerDispatches = 0;
    (globalThis as any).Worker = class MockImageWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      postMessage(m: any) {
        workerDispatches++;
        expect(m.type).toBe("trace_color");
        expect(m.controls).toEqual(reg.controls);
        const rebuilt = registerImage(m.controls);
        const value = traceScanColor(m.pixels, rebuilt, m.options, m.file);
        queueMicrotask(() =>
          this.onmessage?.({
            data: { type: "image_result", id: m.id, value },
          } as MessageEvent),
        );
      }
      terminate() {}
    };
    const workerRes = await traceScanColorAsync(pixels, reg, opts, "scan.png");
    expect(workerDispatches).toBe(1);
    expect(workerRes.sampledColor).toBe("#2878c8");
    expect(workerRes.collection.features.length).toBe(1);

    // 3. Worker error falls back seamlessly to inline computation.
    (globalThis as any).Worker = class FailingWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onerror?.(new Event("error")));
      }
      terminate() {}
    };
    const recovered = await traceScanColorAsync(pixels, reg, opts, "scan.png");
    expect(recovered.sampledColor).toBe("#2878c8");
  } finally {
    if (prevWorker === undefined) delete (globalThis as any).Worker;
    else globalThis.Worker = prevWorker;
  }

  expect(bytesToBase64(new Uint8Array([72, 105]))).toBe("SGk=");
  await expect(
    readChatImage(
      new File([new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])], "bad.bin"),
      new AbortController().signal,
    ),
  ).rejects.toThrow("JPEG, PNG or WebP");
});

// ---------------------------------------------------------------------------
// 10. Batched/parallel waypoint geocoding & routing (preserving contracts)
// ---------------------------------------------------------------------------

test("waypoint geocoding & routing run concurrently, deduplicate queries, and preserve truncated contract", async () => {
  const signal = new AbortController().signal;
  let geoInFlight = 0;
  let geoPeak = 0;
  let geoCalls = 0;

  const geocoded = await geocodeAddresses(
    [
      { key: "A", address: "Ringstraße", houseNumber: "1", city: "Wien" },
      { key: "A-dup", address: "Ringstraße", houseNumber: "1", city: "Wien" },
      { key: "B", address: "Ringstraße", houseNumber: "2", city: "Wien" },
      { key: "C", address: "Ringstraße", houseNumber: "3", city: "Wien" },
      { key: "T", address: "Truncated", houseNumber: "9", city: "Wien" },
    ],
    30,
    async (query) => {
      geoCalls++;
      geoInFlight++;
      geoPeak = Math.max(geoPeak, geoInFlight);
      await new Promise((r) => setTimeout(r, 15));
      geoInFlight--;
      if (query.startsWith("Truncated")) {
        return {
          truncated: true,
          matches: [
            {
              id: "node/9",
              kind: "address",
              coordinates: [16.37, 48.21],
              address: {
                street: "Truncated",
                houseNumber: "9",
                city: "Wien",
                source: "osm-explicit",
              },
            },
          ],
        };
      }
      const num = query.split(" ")[1]!;
      return {
        truncated: false,
        matches: [
          {
            id: "node/" + num,
            kind: "address",
            coordinates: [16.37 + Number(num) * 0.001, 48.21],
            address: {
              street: "Ringstraße",
              houseNumber: num,
              city: "Wien",
              source: "osm-explicit",
            },
          },
        ],
      };
    },
    signal,
    () => {},
  );

  // Deduplicated A + A-dup -> 4 calls instead of 5, executed concurrently.
  expect(geoCalls).toBe(4);
  expect(geoPeak).toBeGreaterThan(1);
  expect(geocoded.matched).toBe(4);
  expect(geocoded.collection.features.map((f) => f.properties?.key)).toEqual([
    "A",
    "A-dup",
    "B",
    "C",
  ]);
  expect(geocoded.exceptions).toEqual([
    {
      key: "T",
      row: undefined,
      address: "Truncated 9",
      reason: "Incomplete candidate list",
    },
  ]);

  // Parallel waypoint routing runs legs concurrently while assembling deterministic leg order.
  let routeInFlight = 0;
  let routePeak = 0;
  const pts: FeatureCollection<Point> = {
    type: "FeatureCollection",
    features: [0, 1, 2, 3].map((i) => ({
      type: "Feature",
      properties: { key: "P" + i },
      geometry: { type: "Point", coordinates: [16.3 + i * 0.01, 48.2] },
    })),
  };
  const routed = await routeWaypoints(
    pts,
    false,
    async (a: Position, b: Position): Promise<RouteResult> => {
      routeInFlight++;
      routePeak = Math.max(routePeak, routeInFlight);
      await new Promise((r) => setTimeout(r, 15));
      routeInFlight--;
      return {
        status: "found",
        snapshot: "s",
        computeMs: 1,
        graphCached: true,
        graphBytes: 0,
        coordinates: [a, b],
        meters: 500,
        seconds: 60,
        visited: 10,
        wayIds: [],
        start: { coordinates: a, distanceMeters: 2, wayId: "1" },
        end: { coordinates: b, distanceMeters: 3, wayId: "2" },
      };
    },
    signal,
    () => {},
    undefined,
    3,
  );
  expect(routePeak).toBe(3);
  expect(routed.status).toBe("complete");
  expect(routed.routedLegs).toBe(3);
  expect(routed.routedMeters).toBe(1500);
  expect(
    routed.collection.features
      .filter((f) => f.geometry.type === "LineString")
      .map((f) => f.properties?.from),
  ).toEqual([1, 2, 3]);
});


// ---------------------------------------------------------------------------
// 10. Verifier regression tests: workspace_prepare/street_pattern/field_create
//     serialization, trustProxy behind reverse proxy, empty key fallback,
//     and Worker constructor fallback in readChatImage
// ---------------------------------------------------------------------------

test("workspace_prepare, street_pattern, and field_create serialize across multi-tool rounds", async () => {
  let inFlight = 0;
  let peak = 0;
  const order: string[] = [];
  let round = 0;

  const session = new AtlasAgentSession(
    {
      context: () => ({}),
      definitions: async () =>
        ["workspace_prepare", "street_pattern", "field_create"].map((name) => ({
          type: "function",
          function: { name, description: name, parameters: { type: "object" } },
        })),
      execute: async (name, args) => {
        const tag = `${name}:${(args as { i?: number }).i}`;
        order.push("start:" + tag);
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 12));
        inFlight--;
        order.push("end:" + tag);
        return { ok: tag };
      },
    },
    async () =>
      ++round === 1
        ? {
            content: "",
            calls: [
              {
                id: "p1",
                type: "function",
                function: { name: "workspace_prepare", arguments: '{"i":1}' },
              },
              {
                id: "p2",
                type: "function",
                function: { name: "workspace_prepare", arguments: '{"i":2}' },
              },
              {
                id: "s1",
                type: "function",
                function: { name: "street_pattern", arguments: '{"i":3}' },
              },
              {
                id: "f1",
                type: "function",
                function: { name: "field_create", arguments: '{"i":4}' },
              },
            ],
          }
        : { content: "Serialized cleanly", calls: [] },
    { maxToolConcurrency: 4 },
  );

  await session.send("Prepare two workspaces and analyze");
  expect(peak).toBe(1);
  expect(order).toEqual([
    "start:workspace_prepare:1",
    "end:workspace_prepare:1",
    "start:workspace_prepare:2",
    "end:workspace_prepare:2",
    "start:street_pattern:3",
    "end:street_pattern:3",
    "start:field_create:4",
    "end:field_create:4",
  ]);
  expect(session.getSnapshot().error).toBeUndefined();
});

test("chatProxy trustProxy honors forwarded headers even when server.requestIP is present, and ignores them when disabled", async () => {
  const serverStub = { requestIP: () => ({ address: "127.0.0.1" }) };

  const trusted = chatProxy({
    key: "test-key",
    trustProxy: true,
    rateLimit: { maxRequests: 1, windowMs: 60_000 },
    fetch: async () =>
      new Response(sseStop, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  });

  // Behind a reverse proxy where server.requestIP is always 127.0.0.1, distinct forwarded IPs get distinct buckets.
  expect(
    (
      await trusted(
        makePost(minimalInput, "http://localhost:5173", {
          "x-forwarded-for": "198.51.100.10, 127.0.0.1",
        }),
        serverStub,
      )
    )!.status,
  ).toBe(200);
  expect(
    (
      await trusted(
        makePost(minimalInput, "http://localhost:5173", {
          "x-forwarded-for": "198.51.100.10, 127.0.0.1",
        }),
        serverStub,
      )
    )!.status,
  ).toBe(429);
  expect(
    (
      await trusted(
        makePost(minimalInput, "http://localhost:5173", {
          "x-forwarded-for": "198.51.100.11, 127.0.0.1",
        }),
        serverStub,
      )
    )!.status,
  ).toBe(200);
  expect(
    (
      await trusted(
        makePost(minimalInput, "http://localhost:5173", {
          "x-real-ip": "198.51.100.12",
        }),
        serverStub,
      )
    )!.status,
  ).toBe(200);

  // Without trustProxy, spoofed x-forwarded-for is ignored and server.requestIP governs the bucket.
  const untrusted = chatProxy({
    key: "test-key",
    trustProxy: false,
    rateLimit: { maxRequests: 1, windowMs: 60_000 },
    fetch: async () =>
      new Response(sseStop, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  });
  expect(
    (
      await untrusted(
        makePost(minimalInput, "http://localhost:5173", {
          "x-forwarded-for": "203.0.113.1",
        }),
        serverStub,
      )
    )!.status,
  ).toBe(200);
  expect(
    (
      await untrusted(
        makePost(minimalInput, "http://localhost:5173", {
          "x-forwarded-for": "203.0.113.2",
        }),
        serverStub,
      )
    )!.status,
  ).toBe(429);
});

test("empty ATLAS_CHAT_API_KEY falls back to DS_API_KEY in config and clientHandler", async () => {
  const cfg = resolveChatProxyConfig({
    env: { ATLAS_CHAT_API_KEY: "   ", DS_API_KEY: "ds-live-fallback" },
  });
  expect(cfg.key).toBe("ds-live-fallback");

  // clientHandler treats empty string chatKey as unset and falls back to env.
  const handler = clientHandler("/tmp/none", undefined, "   ", undefined, {
    env: { ATLAS_CHAT_API_KEY: "", DS_API_KEY: "ds-env-key" },
  });
  const status = await handler(
    new Request("http://localhost:5173/api/chat/status"),
  );
  expect((await status.json()).available).toBe(true);
});

test("readChatImage falls back to inline path if Worker constructor throws synchronously", async () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = (globalThis as any).OffscreenCanvas;
  const prevCreateBitmap = globalThis.createImageBitmap;
  const prevDoc = (globalThis as any).document;

  try {
    (globalThis as any).Worker = class ThrowingWorker {
      constructor() {
        throw new Error("Worker blocked by CSP");
      }
    };
    (globalThis as any).OffscreenCanvas = class FakeOffscreen {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          fillStyle: "",
          fillRect() {},
          drawImage() {},
          getImageData: () => ({
            width: this.width,
            height: this.height,
            data: new Uint8ClampedArray(this.width * this.height * 4),
          }),
        };
      }
      async convertToBlob() {
        return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
          type: "image/jpeg",
        });
      }
    };
    (globalThis as any).document = undefined;
    (globalThis as any).createImageBitmap = async () => ({
      width: 20,
      height: 10,
      close() {},
    });

    const pngBytes = Uint8Array.from(
      atob(png.split(",")[1]!),
      (c) => c.charCodeAt(0),
    );
    const file = new File([pngBytes], "fallback.png", { type: "image/png" });
    const img = await readChatImage(file, new AbortController().signal);
    expect(img.name).toBe("fallback.png");
    expect(img.width).toBe(20);
    expect(img.height).toBe(10);
    expect(img.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
  } finally {
    if (prevWorker === undefined) delete (globalThis as any).Worker;
    else globalThis.Worker = prevWorker;
    if (prevOffscreen === undefined) delete (globalThis as any).OffscreenCanvas;
    else (globalThis as any).OffscreenCanvas = prevOffscreen;
    if (prevCreateBitmap === undefined)
      delete (globalThis as any).createImageBitmap;
    else globalThis.createImageBitmap = prevCreateBitmap;
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  }
});
