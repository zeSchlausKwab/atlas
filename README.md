# Atlas

An end-to-end map stack: OSM PBF → native parallel Rust importer & display tile slicer → a single `.atlas` v3 compressed-footer archive → selective HTTP / parallel Hashtree / multiplexed FIPS delivery → worker-meshed Rust/WASM WebGL2 rendering, MLD/CRP hierarchical routing (`z14 → z11 → z8`), marching-squares isochrones, Search v3 (`PST3`), shared Rust/WASM spatial analysis, and a browser-owned OpenAI-compatible AI Chat workbench.

## Visual field guide

Open [the Atlas field guide](docs/atlas-overview.html) in a browser for a self-contained interactive overview of the archive format, architecture, features, AI tools, and multi-host composition.

## Key capabilities (v3 architecture)

- **Clean `.atlas` v3 archive** ([FORMAT.md](docs/FORMAT.md)): single-pass streaming writer with a 32-byte header, independently hashed spatial pages, and a gzip-compressed root index footer (no v1/v2 or legacy `RTE1` shims). Single-pass SHA-256 verification eliminates redundant double-hashing on Merkle-verified Hashtree reads while keeping verification mandatory on HTTP, local-file, and non-blocking 128 MiB IndexedDB cache reads.
- **Native parallel Rust OSM pipeline** (`crates/osm-import`): `rayon`-parallelized PBF blob decoding, persisted `NodeStore` fence tables for fast planet-scale opens, 2-pass multi-mode `transport-partitioned` compiler emitting `RCL4` + `MLD1` directly, native Rust multi-threaded `display-tiles` `TIL2` vector tile slicer (replacing JS `geojson-vt`), pre-built release binary reuse, semantic cache keys, and streaming `cli fetch`.
- **MLD/CRP hierarchical routing & isochrones** ([ROUTING.md](docs/ROUTING.md)): `z14 (RCL4) → z11 (MLD1) → z8 (MLD1)` turn-aware bidirectional routing across walking, cycling, and driving with per-cell 8×8 snapping grids (configurable 1–2000 m), marching-squares time/distance isochrones, turn-by-turn maneuvers, multi-stop waypoints, cooperative worker cancellation retaining the 96 MiB cell cache, and cross-archive OSM federation ([ROUTING-FEDERATION.md](docs/ROUTING-FEDERATION.md)).
- **Search v3 (`PST3`) & Hilbert AI Scene v3**: compact delta-varint posting pages with 12-byte max-ID skip headers, fuzzy/typo fallback with strict numeric house-number matching, prominence scoring, parallel rich reverse geocoding (nearest street + nearby locations + administrative boundaries), and 2D Hilbert-ordered AI scene anchors with compact name-prefix indexes.
- **Shared Rust/WASM spatial kernel & upgraded Workspace** (`crates/spatial`, `crates/spatial-wasm`, `packages/workspace`): native/WASM spatial index, measurements, buffers, polygon overlays, clipping, convex hulls, nearest-feature, spatial joins/grids, polygon checks, distance bands, and continuous distance/density fields with marching-squares contours, paired with predicate-pushed concurrent workspace paging.
- **Worker-meshed WebGL2 renderer & map-first collapsible workbench**: off-main-thread tile decoding/tessellation/extrusion in `mesh-worker.ts` transferring packed `ArrayBuffer`s into compact 1-VAO-per-tile WebGL2 buffers with zero-copy WASM views, integer tile IDs, batched clip masks, `webglcontextlost` recovery, spatial-grid label collision, unified single/composition map controller (3D buildings in composition, raster controls in single-map), collapsible/resizable sidebar, and toggleable telemetry drawer at every breakpoint.
- **Hardened public-read / private-admin server & SSE Host Console**: instant v3 startup/ETag without requiring a base `.atlas`, public CORS map reads, bearer token + signed `HttpOnly` cookie admin auth (`ATLAS_ADMIN_TOKEN`), IPv4/IPv6 CIDR & canonicalized path root allowlists, federation SSRF blocking, `/nostr` WS Origin & rate limits, per-IP Chat server quotas, multi-lane preparation queue with shared read / exclusive write leases, lazy Host Console controllers, and `GET /admin/events` SSE keyed incremental DOM patching.
- **Configurable OpenAI-compatible AI Chat** ([AI-CHAT-DEMO.md](docs/AI-CHAT-DEMO.md)): works with DeepSeek or any OpenAI-compatible endpoint (`ATLAS_CHAT_BASE_URL`, `ATLAS_CHAT_API_KEY` / `DS_API_KEY`, `ATLAS_CHAT_MODEL`, `ATLAS_CHAT_THINKING`) through a rate-limited, body-capped, credential-scrubbing same-origin proxy. Features static `SYSTEM` prompts + trailing per-turn live context for LLM KV prefix caching, 1-round image/screenshot stripping, context-gated toolsets, bounded concurrent multi-tool execution, batched waypoint geocoding/routing, RAF-throttled SSE updates, max-round & output-truncation guardrails, hardened QuickJS sandbox limits (memory, stack, CPU timeout, console/emit budgets), and worker-offloaded scan tracing & JPEG encoding.
- **Selective Hashtree, persistent multiplexed FIPS & mobile/napplet consumers**: parallel verified Hashtree transfers ([HASHTREE.md](docs/HASHTREE.md)), full-duplex multiplexed FIPS/TCP streams for both blobs and map RPCs ([FIPS-HOSTING.md](docs/FIPS-HOSTING.md)), [Android native FIPS viewer](apps/android/README.md), and the [Atlas FIPS consumer napplet](atlas-consumer/README.md).

## Run locally

Prerequisites: **Bun 1.3+**, **stable Rust/Cargo with rustup**, **wasm-pack** (`cargo install wasm-pack --locked`), and a native C/C++ build toolchain (Xcode Command Line Tools on macOS; `build-essential` and `pkg-config` on Debian/Ubuntu). Optional PBF cropping in the host console uses `osmium-tool`.

```sh
git clone https://github.com/zeSchlausKwab/atlas.git
cd atlas
bun install --frozen-lockfile
bun run setup
bun run demo
```

Open **http://127.0.0.1:5173/** for the map workbench or **http://127.0.0.1:3100/host** for the host console (`Ctrl+C` stops both). `setup` installs the WASM target, compiles a z0–16 Liechtenstein v3 sample (`data/local-demo.atlas`) with all three transport profiles, MLD routing hierarchy, Search v3, labels, and selectable geometry, and builds all three WASM packages (`renderer`, `routing-wasm`, `spatial-wasm`) plus the browser apps.

To run the map server and client separately:

```sh
# Terminal 1: map server and host console
ATLAS_FILE=data/local-demo.atlas ATLAS_FIPS_ENABLED=0 ATLAS_HTTP_DELIVERY=1 ATLAS_DISCOVERY_RELAYS= bun run server
# Terminal 2: client server + AI chat proxy
ATLAS_CLIENT_TRANSPORT=http bun run dev
```

To enable **AI Chat**, set `ATLAS_CHAT_API_KEY` (or `DS_API_KEY`) in `.env` and restart the client server. Optionally set `ATLAS_CHAT_BASE_URL`, `ATLAS_CHAT_MODEL`, and `ATLAS_CHAT_THINKING` to target any OpenAI-compatible provider; see [AI-CHAT-DEMO.md](docs/AI-CHAT-DEMO.md).

To secure admin routes on a networked host, set `ATLAS_ADMIN_TOKEN` (bearer token + signed `HttpOnly` cookie sign-in in the Host Console), plus optional `ATLAS_ALLOWED_WORK_ROOTS` and `ATLAS_ALLOWED_SOURCE_ROOTS`. Optional overrides are documented in [.env.example](.env.example).

`dist/client/` is a complete static website (HTML, JS, workers, WASM, plugins, `client-config.json`). See [SERVER-CLIENT.md](docs/SERVER-CLIENT.md) and [DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Components

| Component | Location | Responsibility |
| --- | --- | --- |
| Renderer & Workbench | `crates/renderer`, `packages/renderer`, `apps/web` | Worker-meshed WASM/WebGL2 VAO renderer, spatial-grid labels, unified single/composition map controller, collapsible map-first UI |
| Parallel Rust Importer & CLI | `crates/osm-import`, `packages/cli`, `packages/provisioning` | Parallel PBF decoding, persisted NodeStore fences, 2-pass `RCL4`/`MLD1` transport compiler, native Rust `TIL2` display tile slicer, single-pass v3 writer |
| Format, Transport & Cache | `packages/format`, `packages/hashtree`, `packages/fips` | `.atlas` v3 compressed-footer codec, single-pass SHA-256 verification, coalesced HTTP, parallel Hashtree, multiplexed FIPS streams, non-blocking IDB LRU |
| Routing Engine | `crates/routing`, `crates/routing-wasm`, `packages/routing` | MLD/CRP (`z14 → z11 → z8`) turn-aware bidirectional search, 8×8 snap grids, marching-squares isochrones, maneuvers, multi-stop waypoints |
| Search, Spatial & Workspace | `crates/spatial`, `crates/spatial-wasm`, `packages/geocoding`, `packages/spatial`, `packages/workspace`, `packages/scene` | Search v3 (`PST3`, fuzzy, prominence, rich reverse), shared Rust/WASM spatial kernel, predicate-pushed workspaces, Hilbert AI Scene v3 |
| AI Chat & Sandbox | `packages/chat`, `apps/web/chat-proxy.ts`, `apps/web/src/chat` | Configurable OpenAI-compatible proxy, KV-cached agent loop, context-gated tools, parallel tool execution, hardened QuickJS sandbox, worker image processing |
| Delivery Server & Host Console | `apps/server`, `apps/host` | Public-read range/API/Hashtree/FIPS host, authenticated admin endpoints, multi-lane preparation queue, lazy SSE-driven Host Console |

## CLI & common workflows

```sh
bun run cli --help
bun run cli fetch --url https://example.org/region.osm.pbf --out data/region.osm.pbf
bun run cli generate --input data/region.osm.pbf --output data/region.atlas --name "My region" --partitioned --features
bun run cli transport --input data/region.atlas --pbf data/region.osm.pbf --output data/region-transport.atlas
bun run cli inspect --input data/region.atlas --format json
```

- **Amendments & rasters**: update capabilities or embed/manage raster pyramids through the Host Console or `bun run map:amend` / `bun run raster:import` ([AMENDMENTS-AND-RASTER.md](docs/AMENDMENTS-AND-RASTER.md), [RASTER-AMENDMENTS.md](docs/RASTER-AMENDMENTS.md), [MBTILES.md](docs/MBTILES.md)).
- **Regional & composed demos**: `bun run data:vienna` ([VIENNA-PLUS.md](docs/VIENNA-PLUS.md)), `bun run data:danube` + `bun run verify:composition` ([COMPOSITION.md](docs/COMPOSITION.md)), `bun run demo:workspace` ([AI-WORKSPACES.md](docs/AI-WORKSPACES.md)), `bun run demo:contextvm` ([EXTENSIONS.md](docs/EXTENSIONS.md)), `bun run demo:raster`.
- **Offline area acquisition**: save bounded capabilities in browser storage via **Offline → Save an area here** or Chat `acquisition_*` tools, or assemble self-contained `.atlas` exports in the Host Console ([AREA-ACQUISITION.md](docs/AREA-ACQUISITION.md)).

## Verification

```sh
bun run build          # builds renderer, routing-wasm, spatial-wasm + client & host bundles
bun run typecheck      # tsc --noEmit across apps, packages, scripts, plugins, tests
bun test               # full Bun unit & integration suite
bun run test:rust      # cargo test --workspace (renderer, routing, osm-import, spatial)
```

## Boundaries & data credit

- **Coverage & semantics**: retained OSM extracts represent source data in the selected archive(s), not real-world completeness. Missing elevations, heights, or attributes remain unknown; level-derived building heights are 3 m/floor estimates. Routing models directional travel speeds and common via-node turn restrictions without live traffic, terrain effort, or transit schedules.
- **Offline vs. online**: cached map tiles, labels, Search v3, MLD routing, spatial analysis, and QuickJS work offline; LLM chat inference requires connectivity to the configured provider.
- **Data credit**: Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL 1.0); regional extracts from [Geofabrik](https://download.geofabrik.de/europe.html).
