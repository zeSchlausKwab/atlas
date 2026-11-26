# Atlas v3 Architecture

For an interactive visual overview, open [the Atlas field guide](atlas-overview.html) in a browser.

```mermaid
flowchart LR
  PBF[OSM PBF] --> RustImport[Parallel Rust Importer & Tiler\ncrates/osm-import]
  RustImport --> Compiler[Single-Pass v3 Archive Writer\npackages/cli + provisioning]
  Compiler --> Atlas[.atlas v3 Archive\nCompressed Footer + Spatial Pages]

  Atlas --> Server[Hardened Bun Map Server\napps/server]
  Atlas --> Local[Local File / Blob.slice]
  Server -->|HTTP 206 / Coalesced Ranges| Reader[AtlasReader\nSingle-Pass SHA-256 + Non-Blocking IDB]
  Server -->|Multiplexed FIPS / Parallel Hashtree| Reader
  Local --> Reader

  Reader --> MeshW[Mesh Worker + WASM\ncrates/renderer]
  MeshW -->|Packed ArrayBuffers| WebGL[WebGL2 VAO Renderer + Spatial-Grid Labels\npackages/renderer]

  Reader --> RouteW[Routing Worker + WASM\ncrates/routing MLD/CRP]
  Reader --> DataW[Chat / Spatial Worker + WASM\ncrates/spatial + Search v3 PST3 + Scene v3]

  WebGL --> UI[Map-First Collapsible Workbench\napps/web]
  RouteW --> UI
  DataW --> Chat[Browser Agent Session\nKV-Cached + Context-Gated Tools + QuickJS]
  Chat <--> Proxy[OpenAI-Compatible Credential Proxy\napps/web/chat-proxy.ts]
  Server -->|GET /admin/events SSE| HostUI[Incremental Host Console\napps/host]
```

## Core subsystems

### 1. Native Parallel Rust Pipeline (`crates/osm-import`, `packages/cli`, `packages/provisioning`)
- **Parallel PBF decoding**: `rayon`-parallelized PBF blob decompression and scanning across CPU cores in `graph_checkpoint.rs`, `source_store.rs`, and `world_select.rs`.
- **Persisted `NodeStore` fences**: fence tables are written to a sidecar/footer on checkpoint/finish so planet-scale opens avoid millions of synchronous page faults.
- **2-pass partitioned transport compiler (`transport-partitioned`)**: pass 1 indexes nodes, coordinates, and turn restrictions; pass 2 scans ways once and fans out walking, cycling, and driving graphs simultaneously with batched SQLite turn loads, emitting `RCL4` (z14 + 8×8 snap grid) and `MLD1` (z11/z8 hierarchical shortcuts).
- **Native Rust display tile slicer (`tiler.rs` / `display-tiles`)**: multi-threaded Mercator zoom-tree clipping (Sutherland-Hodgman), zoom-appropriate Douglas-Peucker simplification, layer splitting (`land`/`water`/`buildings`/`roads`/`railways`/`peaks`), building height provenance stats, and direct binary `TIL2` encoding.
- **Pre-built binaries & versioned cache keys**: provisioning resolves pre-built release binaries from `target/release` directly (building only if absent), keys cached extracts by explicit semantic schema/importer versions rather than executable hashes, streams `cli fetch` directly to disk, and copies unmodified compressed blocks verbatim during preparations/amendments.

### 2. Clean `.atlas` v3 Archive, Search v3 & Hilbert Scene v3 (`packages/format`, `packages/geocoding`, `packages/scene`)
- **Single-pass compressed-footer v3 container**: `[32B header][payload blocks][spatial directory pages][gzip root index footer]` with version `3` only (no v1/v2 flat/prefix directories or `RTE1`/`RCL1` shims).
- **Search v3 (`PST3`)**: delta-varint posting pages with 12-byte max-ID skip headers, fuzzy/typo fallback (relaxed 3-gram/2-gram overlap + edit-distance reranking with strict numeric matching), prominence scoring, and parallel rich reverse geocoding (nearest street + nearby locations + administrative boundaries).
- **Hilbert AI Scene v3**: `ai-scene/index` (`version: 3`) sorts anchors along a 32-bit 2D Hilbert curve (`hilbertKey`) for tight spatial page locality and provides a sorted 1–3 char name-prefix table.

### 3. Transport, Provenance & Caching (`packages/format`, `packages/hashtree`, `packages/fips`)
- **Single-pass SHA-256 provenance**: `HashtreeReader` exposes `verifiedReads = true`, eliminating redundant double-hashing on Merkle-verified reads while keeping mandatory SHA-256 verification on HTTP, local-file, and persisted IndexedDB reads.
- **Non-blocking IndexedDB cache**: 128 MiB LRU block/index store with asynchronous eviction so cache maintenance never stalls map frames.
- **Coalesced HTTP & parallel Hashtree**: adjacent byte ranges coalesce into bounded fetches; Hashtree retrieves chunks concurrently across verified providers.
- **Persistent multiplexed FIPS streams (`packages/fips/src/mux.ts`)**: one authenticated full-duplex FIPS/TCP connection multiplexes both Hashtree blob transfers and map RPCs with per-stream cancellation.

### 4. Hierarchical Routing & Shared Spatial WASM (`crates/routing`, `crates/routing-wasm`, `crates/spatial`, `crates/spatial-wasm`, `packages/workspace`)
- **MLD/CRP routing (`z14 -> z11 -> z8`)**: exact bidirectional turn-aware search climbing `RCL4` base cells into `MLD1` macro-cells, paired with per-cell 8×8 snap grids (configurable 1–2000 m), marching-squares time/distance isochrones, turn-by-turn maneuvers, multi-stop waypoints, and cooperative worker cancellation retaining the 96 MiB decoded cell cache.
- **Shared Rust/WASM spatial kernel (`crates/spatial` + `crates/spatial-wasm`)**: unified native/WASM spatial index, spherical measurement, buffering, polygon overlay, clipping, convex hulls, nearest-feature, spatial join/grid, polygon validation checks, distance bands, and continuous distance/density fields with marching-squares contours.
- **Upgraded Workspace engine (`packages/workspace`)**: predicate pushdown into `workspace_prepare`, concurrent spatial paging, and distinct interactive (browser) vs. bounded (server) resource policies.

### 5. Worker-Meshed WebGL2 Renderer & Map-First Client (`crates/renderer`, `packages/renderer`, `apps/web`)
- **Off-main-thread meshing**: `mesh-worker.ts` decodes `TIL2`, runs `earcutr` polygon tessellation, wall/edge extrusion, and vertex/index packing in WASM, transferring packed `ArrayBuffer`s to the main thread for fast GPU upload (with inline fallback when `Worker` is unavailable).
- **Compact WebGL2 GPU pipeline**: zero-copy WASM typed-array views, 1 vertex + 1 index buffer + VAO per tile with compact attributes, integer tile IDs, deduplicated batched clip masks, 3D face culling, skipped depth clears in 2D, and full `webglcontextlost`/`webglcontextrestored` recovery.
- **Unified map controller & collapsible workbench**: single-map and multi-source composition share one controller (enabling 3D buildings in composition mode, raster controls in single-map mode, spatial-grid label collision, center-out tile prioritization, and shared cache budgets). Full-bleed map canvas with collapsible/resizable workbench sidebar, toggleable telemetry drawer at every breakpoint, and modular CSS (`tokens.css`, `client.css`, `host.css`).

### 6. Hardened Public-Read / Private-Admin Server & Incremental Host Console (`apps/server`, `apps/host`)
- **Public map reads, hardened admin**: public map range reads remain CORS-enabled and start instantaneously from the v3 footer/snapshot without full-archive startup hashing or requiring a base `.atlas` file. Admin endpoints enforce bearer token + signed `HttpOnly` cookie sessions (`ATLAS_ADMIN_TOKEN`), IPv4/IPv6 CIDR allowlists, canonicalized path root allowlists (`ATLAS_ALLOWED_WORK_ROOTS`, `ATLAS_ALLOWED_SOURCE_ROOTS`), restricted admin CORS, federation SSRF blocking, `/nostr` WS Origin & per-IP rate limits, per-IP Chat session quotas, and pre-built plugins.
- **Resilient multi-lane preparations**: separate lanes let fast imports/excerpts run alongside long PBF builds; debounced job persistence, off-loop `buildTreeIndex`, bounded stderr ring buffers, SIGKILL cancel fallback, non-destructive federation refresh, and shared read / exclusive write storage leases.
- **SSE incremental Host Console**: lazy tab/MapLibre initialization plus `GET /admin/events` SSE push driving keyed incremental DOM updates that preserve open `<details>`, inputs, and focus during active builds.

### 7. Configurable OpenAI-Compatible AI Chat (`packages/chat`, `apps/web/chat-proxy.ts`, `apps/web/src/chat`)
- **Same-origin OpenAI-compatible proxy**: configurable via `ATLAS_CHAT_BASE_URL`, `ATLAS_CHAT_API_KEY` (fallback `DS_API_KEY`), `ATLAS_CHAT_MODEL`, and `ATLAS_CHAT_THINKING`, with body-size caps, message-count caps, per-IP rate limiting, and credential-scrubbed error forwarding.
- **Prompt efficiency & concurrency**: static `SYSTEM` prompt + trailing per-turn live context message for LLM KV prefix caching; 1-round stripping of user images and screenshots; context-gated tool schemas (image, spreadsheet, scene, acquisition, recipe, and capability-gated tools); bounded concurrent multi-tool execution with serial UI/routing/code barriers; parallel/batched waypoint geocoding & routing; `requestAnimationFrame`-throttled SSE UI updates.
- **Guardrails & workers**: configurable max agent rounds (default 16), deterministic JSON tool-output truncation, hardened QuickJS sandbox (`setMemoryLimit`, `setMaxStackSize`, wall-clock CPU interrupt timeout, bounded console/emit/return budgets), and worker-offloaded scan color tracing & JPEG encoding via `chat-data-worker.js` with inline test fallback.

See [FORMAT.md](FORMAT.md), [ROUTING.md](ROUTING.md), [AI-CHAT-DEMO.md](AI-CHAT-DEMO.md), [HASHTREE.md](HASHTREE.md), [FIPS-HOSTING.md](FIPS-HOSTING.md), and [ROUTING-FEDERATION.md](ROUTING-FEDERATION.md) for detailed subsystem contracts.
