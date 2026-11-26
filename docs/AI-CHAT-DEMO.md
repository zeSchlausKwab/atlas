# Atlas Chat — Browser-Owned Map Intelligence

Open **Chat** in the collapsible map workbench. A lazy assistant-ui React panel connects a browser-owned agent loop (`AtlasAgentSession`) to local analysis/spatial/image workers (`chat-data-worker.js`), a hardened QuickJS worker (`chat-code-worker.js`), and the Rust/WASM MLD routing worker (`routing-worker.js`). The WebGL2 map renderer remains outside React.

## Configuration (OpenAI-Compatible Proxy)

Atlas Chat connects through a same-origin credential proxy (`apps/web/chat-proxy.ts`) that works with DeepSeek or any OpenAI-compatible Chat Completions endpoint (OpenAI, OpenRouter, local vLLM/Ollama, etc.). Configure environment variables in `.env` or the client server environment and restart `bun run dev` / `bun run client`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ATLAS_CHAT_API_KEY` | *(falls back to `DS_API_KEY`)* | Bearer token sent only from the client proxy to the upstream provider; never exposed to the browser |
| `ATLAS_CHAT_BASE_URL` | `https://api.deepseek.com` | OpenAI-compatible API base URL (`/chat/completions` appended automatically if omitted) |
| `ATLAS_CHAT_MODEL` | `deepseek-flash` | Upstream model identifier |
| `ATLAS_CHAT_THINKING` | `true` on DeepSeek, `false` otherwise | Enables (`1`/`true`/`enabled`) or disables (`0`/`false`/`disabled`) provider `thinking: { type: "enabled" }` |

The proxy enforces:
- Same-origin + `Sec-Fetch-Site` checks and JSON `Content-Type` validation.
- Request body size cap (16 MiB default, HTTP `413` if exceeded) and message-count cap (200 messages default, HTTP `400`).
- Per-IP sliding-window rate limiting (60 requests/min default, HTTP `429` + `Retry-After`).
- Strict inline-image format/magic validation (`png`/`jpeg`/`webp`, ≤4 MiB each, bounded count) and single-active-screenshot validation.
- Actionable upstream error forwarding (`502`) that extracts concise structured JSON error hints while scrubbing credentials/tokens and never echoing raw non-JSON provider bodies.

The map server does not need any chat API key.

## Architecture & Data Flow

```mermaid
flowchart LR
  Human[User] --> UI[Modular Chat Panel\napps/web/src/chat/panel*.tsx]
  UI <-->|RAF-throttled SSE updates| Agent[AtlasAgentSession\nStatic SYSTEM + Trailing Context]
  Agent <-->|KV-cached prefix + context-gated tools| Proxy[OpenAI-Compatible Proxy\napps/web/chat-proxy.ts]
  Proxy <--> Model[Configured LLM Provider]
  Agent -->|Parallel read/analysis + Serial UI/code/route barriers| Tools[ChatTools\napps/web/src/chat/tools.ts]
  Tools --> DataW[chat-data-worker.js\nSpatial WASM + Search v3 + Image Tracing/JPEG]
  Tools --> RouteW[routing-worker.js\nMLD/CRP Routing WASM]
  Tools --> CodeW[chat-code-worker.js\nHardened QuickJS Sandbox]
  Tools --> Layers[ChatLayers & Undo]
```

## Prompt Efficiency & Latency Optimizations

1. **Static `SYSTEM` prefix for KV prefix caching**: dynamic live state (`viewportBounds`, `zoom`, `selectedBounds`, `layers`, `charts`, `recipes`, `cacheOnly`) is moved **out of `messages[0]` (`system`)** and appended to each new turn's trailing user message (`Observed map context: ...`). Panning or zooming between turns keeps `messages[0]` and all prior turns byte-for-byte identical so provider KV prefix caches hit cleanly.
2. **1-round image stripping**: both user-attached scans and `map_screenshot` frames are sent with high-detail pixel data only on their immediate model round, then stripped to lightweight text receipts on subsequent rounds and follow-up turns (and always omitted from JSON exports).
3. **Context-gated toolsets (`apps/web/src/chat/tool-gating.ts`)**: schemas are dynamically filtered by active map capabilities, attachments, and workspace state so irrelevant definitions stay out of the prompt:
   - **Image tools** (`image_register`, `image_trace`, `image_trace_color`) appear only when an image is attached.
   - **Spreadsheet tools** (`spreadsheet_rows`) appear only when a worksheet is attached.
   - **Scene tools** (`scene_find`/`scene_sketch`, `scene_read`/`scene_geometry`) appear only when the active map has `ai-scene` or regional scene data and the required purpose is enabled.
   - **Acquisition tools** (`acquisition_*`) appear only when browser area acquisition is available.
   - **Recipe tools** (`recipe_define`, `recipe_run`) appear only once workspace/result state or saved recipes exist.
   - Routing, search, reverse, boundaries, source objects, field follow-ups, `chart_remove`, and `map_style`/`map_undo` are likewise gated on active capabilities and session state.
4. **Concurrent multi-tool execution & batched waypoints**: independent read/analysis tool calls execute concurrently (default bounded concurrency `4`) while state-mutating / order-sensitive / single-worker tools (`workspace_prepare`, `street_pattern`, `field_create`, `map_draw`, `map_style`, `map_view`, `map_undo`, `map_screenshot`, `run_code`, `route`, `isochrone`, `route_waypoints`, `recipe_*`, `image_*`, `chart_*`, `*_release`, `acquisition_save`) run as sequential barriers. Tool receipts are always recorded in the exact original `tool_calls` order. `geocode_addresses` batches lookups with bounded concurrency (`6`) and in-flight query deduplication while preserving strict `truncated === true` → `"Incomplete candidate list"` exception handling; `route_waypoints` parallelizes server legs (`4`) while respecting single-flight `WorkerRouter` in device mode.
5. **RAF-throttled SSE streaming**: streaming text and reasoning deltas coalesce to `requestAnimationFrame` frames instead of forcing a React re-render and Markdown re-parse on every SSE token chunk, with immediate flush on round completion or mid-stream JSON export.
6. **Off-main-thread image processing**: `image-colors.ts` pixel contour tracing (`traceScanColorAsync`) and `image.ts` `OffscreenCanvas` JPEG encoding + pixel sampling offload to `/chat-data-worker.js` with clean inline fallbacks when `Worker`/`OffscreenCanvas` is unavailable.

## Guardrails & Sandbox Limits

### Agent session guardrails (`packages/chat/src/agent.ts`)
- **Configurable round cap**: `AtlasAgentSession` caps each user turn at `maxRounds = 16` by default (configurable via `AgentSessionOptions`), failing cleanly after pairing all previous round tool receipts so follow-up turns keep valid conversation history.
- **Deterministic tool-output truncation**: oversized tool results exceeding `maxToolOutputChars` (default `32,000` chars) are deterministically wrapped into a bounded valid JSON envelope `{ truncated: true, originalChars, maxChars, marker: "[TRUNCATED: ...]", preview }` without splitting UTF-16 surrogates.

### Hardened QuickJS sandbox (`packages/chat/src/sandbox.ts`)
Each `run_code` invocation executes synchronously inside a fresh QuickJS runtime/context inside `chat-code-worker.js` (no `fetch`, DOM, filesystem, imports, or host APIs; frozen `data` inputs) with strict defaults (all overridable via `SandboxLimits`):
- **Memory limit**: `runtime.setMemoryLimit(64 MiB)` — catches allocation bombs cleanly.
- **Stack limit**: `runtime.setMaxStackSize(512 KiB)` — catches infinite recursion cleanly.
- **Wall-clock CPU timeout**: `runtime.setInterruptHandler(...)` enforces a `5,000 ms` execution deadline (and `Stop` terminates the worker immediately).
- **Output budgets**: `console` capped at `200` lines / `32,000` chars (with an explicit `[console output truncated]` marker); `emit(featureCollection)` capped at `50,000` features / `32 MiB` serialized GeoJSON; returned summary capped at `1 MiB` JSON.

## Tool Contracts

| Tool Family | Behavior |
| --- | --- |
| `map_context`, `workspace_catalog` | Live datasets, capabilities, bounds, cache state, and limitations |
| `workspace_prepare`, `workspace_query`, `workspace_result`, `workspace_release` | Predicate-pushed bounded preparation and cached querying across compatible maps; geometry stays local |
| `analyze`, `result_rows`, `result_filter`, `result_summary`, `result_merge`, `result_style`, `result_check`, `feature_inspect` | Typed statistics, paging, deduplicated merges, declarative thematic styling, and polygon checks |
| `spatial_*`, `field_create`, `field_contours`, `field_inspect`, `field_release` | Shared Rust/WASM spatial measurement, buffers, overlays, clips, hulls, nearest, joins, grids, distance bands, authored shapes, and continuous distance/density fields |
| `recipe_define`, `recipe_run` | Parameterized cached analysis pipelines with step reuse and interactive controls |
| `search`, `reverse`, `place_geometry`, `boundary_*`, `source_catalog`, `object_*`, `street_pattern` | Multi-source Search v3 (`PST3`, fuzzy, prominence), rich reverse lookup, retained footprints, administrative boundaries, source objects, and street orientation analysis |
| `route`, `isochrone`, `geocode_addresses`, `route_waypoints` | MLD/CRP walking/cycling/driving routing, marching-squares isochrones, batched address geocoding, and multi-stop path measurement |
| `scene_find`, `scene_sketch`, `scene_read`, `scene_geometry` | Hilbert AI Scene v3 bridge/island discovery and regional scene evidence drawings |
| `image_register`, `image_trace`, `image_trace_color`, `spreadsheet_rows` | Historical scan alignment/vectorization (off-main-thread color tracing) and worksheet inspection |
| `acquisition_catalog`, `acquisition_plan`, `acquisition_save`, `acquisition_status` | Scoped browser-side persistent area saving with coverage & byte estimates |
| `run_code` | Synchronous QuickJS calculations over frozen cached results/sheets with `emit()` GeoJSON |
| `map_draw`, `map_style`, `map_view`, `map_undo`, `map_screenshot`, `chart_show`, `chart_remove` | Local drawing layers, zero-read restyling, framing, visual canvas inspection, and linked charts |

## Device vs. Server Execution

Toggle **Run tools on server** to run workspace preparation, queries, spatial analysis, and routing on the selected map host (`POST /api/chat_tools`, bounded host budgets & per-IP session quotas) without downloading source blocks to the browser. Drawing layers, charts, acquisition, image tracing, and QuickJS `run_code` always stay on the device. Never mix references across execution sides or server maps.

## Conversation Export & Verification

**Export JSON** downloads an evaluation record (`atlas-chat-conversation` v1) containing session metadata, static `system` prompt, per-turn live context and filtered `tools`, reasoning, raw/parsed tool arguments, responses, timings, token usage, charts, recipes, and drawn GeoJSON layers—always omitting API credentials and raw image pixels.

```sh
bun run typecheck
bun test tests/chat.test.ts tests/chat-*.test.ts tests/phase7-chat.test.ts tests/phase1-stabilization.test.ts
bun run verify:chat-pair
bun run verify:spatial-pair
```

See also [AI-CHAT-PROMPTS.md](AI-CHAT-PROMPTS.md), [SPATIAL-ANALYSIS.md](SPATIAL-ANALYSIS.md), [CONTINUOUS-GEOMETRY.md](CONTINUOUS-GEOMETRY.md), [ANALYSIS-RECIPES.md](ANALYSIS-RECIPES.md), and [CHAT-EXECUTION.md](CHAT-EXECUTION.md).
