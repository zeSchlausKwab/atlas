<p align="center">
  <img src="docs/assets/atlas-logo-header.svg" alt="Atlas — Self-hosted, cryptographically verified, local-first map stack" width="540" />
</p>

<p align="center">
  <strong>Compile OpenStreetMap, coastlines, terrain, imagery, and transit into single immutable <code>.atlas</code> v4 files.</strong><br/>
  Stream verified byte ranges over plain static HTTPS or trustless peer-to-peer FIPS mesh — then render 3D WebGL2 maps, compute offline routes &amp; isochrones, run Rust/WASM GIS analysis, and chat with an AI map workbench entirely on your device.
</p>

<p align="center">
  <a href="#what-makes-atlas-special">Why Atlas</a> •
  <a href="#visual-showcase">Showcase</a> •
  <a href="#how-the-atlas-v4-spec-works">Spec &amp; Wire Format</a> •
  <a href="#quickstart--examples">Quickstart &amp; Examples</a> •
  <a href="#crucial-decisions--protocol-evolution">Design &amp; Evolution</a> •
  <a href="#sizing-reality--known-caveats">Sizing &amp; Caveats</a> •
  <a href="#documentation">Docs</a>
</p>

---

## What Atlas Does

**Atlas** is a complete, end-to-end open map stack — from raw OpenStreetMap PBF ingestion all the way to GPU rendering, multi-mode navigation, GIS analytics, self-hosted fleet management, and mobile streaming — designed around one foundational idea:

> **A map should be a single, immutable, cryptographically verifiable file — not a fragile cluster of tile servers, routing APIs, and geocoding backends.**

Instead of deploying PostGIS, tile renderers, OSRM/Valhalla, Pelias/Nominatim, and an API gateway, Atlas compiles everything into self-contained **`.atlas` v4 archives** (`ATLAS001`) organized into deterministic, independently Merkle-rooted **data families**:

- **Zero-API Static Serving:** Drop a `.atlas` file on Caddy, Nginx, S3, or any static CDN. Clients inspect the 32-byte header and compressed root footer, then pull only the exact blocks needed for the current viewport or query via coalesced HTTP `206 Range` requests.
- **NAT-Traversing Peer-to-Peer Mesh (FIPS):** Run the native Rust `atlas-peer` sidecar on a home mini-PC with **no DNS, no port forwarding, and no public HTTP port**. Clients connect by server `npub` over encrypted FIPS (`v3 Datagram + XOR-8 FEC` on port `39020` and pipelined `MuxStream v2`) and verify every single block against SHA-256 Merkle roots.
- **100% Client-Side Execution:** Vector decoding, 3D building extrusion, MLD/CRP turn-aware routing, marching-squares isochrones, fuzzy offline search, spatial overlays, and a sandboxed QuickJS data-science runtime execute locally in **Rust/WASM** and **native Rust**.

---

## What Makes Atlas Special

| Capability | How Atlas Does It |
| --- | --- |
| **Offset-Free Family Merkle Trees** | Every data family (`tile:*`, `routing:*`, `search`, `ocean`, `dem:*`, `poi-meta`, `raster:*`, `transit:*`) has an independent SHA-256 `merkleRoot` (`FAM1 → PAG1 → Leaf`) computed **without file byte offsets**. A 6.9 GiB display-only shard and a 36 GiB full-stack shard produce **identical hashes** for every shared family — unlocking cross-hoster striping and **85–95% cache reuse** across monthly OSM updates. |
| **Authority ≠ Bandwidth** | Signed Nostr `kind:30065` Root Manifests declare *which* Merkle roots a trusted publisher certifies; `kind:30064` offers advertise *which* peers hold them. Clients stripe verified blocks across untrusted peers like BitTorrent — gaining resilience and privacy without trusting strangers. |
| **Composable `z5` Shards + `OSL1` Ocean** | Continents and the planet partition into **~281 canonical `z5/<x>/<y>` land shards** (bounded 10–45 GiB build scratch on a mini-PC) plus a standalone **adaptive `OSL1` Ocean & Coastlines** basemap (`166.5 MiB` for all of Europe `z0–14`). Clients composite up to **128 maps** seamlessly in one view (`overview < ocean < detailed`). |
| **Rich `TIL3` + `TPK1` Privacy Packs** | Flat binary `TIL3` vector tiles (~32 visual subclasses, bridges/tunnels, z-layering, SAC hiking grades, inline highway shields, decimeter building heights) compressed with `zstd`. At `z14–16`, `4×4` tile neighborhoods pack into one `TPK1` block — cutting directory entries **~16×** and blurring fine location fetches to a ~2.5 km patch. |
| **Worker-Meshed WebGL2 3D Renderer** | Off-main-thread Rust/WASM tessellation & building extrusion into compact 1-VAO-per-tile GPU buffers (`<0.2 ms` CPU draw time), spatial-grid label collision, 3D tilt/bearing with height provenance telemetry, and 4 cartographic themes (`Paper`, `Midnight`, `Topo`, `Navigation`). |
| **Offline MLD/CRP Routing & Isochrones** | 3-level Mercator routing hierarchy (`z14 RCL4 → z11 MLD1 → z8 MLD1`) across walking, cycling, and driving with 8×8 per-cell snap grids, via-node turn restrictions, turn-by-turn maneuvers, marching-squares time/distance isochrones, and cross-shard OSM way federation. |
| **Headless AI Chat v2 + QuickJS Sandbox** | Portable `ChatEngine` (`packages/chat`) with static KV-cached system prompts, ~22 context-gated GIS tools, direct map camera/annotation/style/export (`.geojson`/`.csv`/`.gpx`) control, spreadsheet (`.xlsx`/`.csv`) ingestion, and a hardened QuickJS + Rust/WASM `run_code` data-science sandbox. |
| **Host Console v4 & Native Mobile** | 4-tab self-hoster appliance (`Maps`, `Create`, `Network & Contribute`, `Server & Delivery`) with a global `z5` coverage heatmap, "Donate X GB" auto-planner, Merkle delta-sync mirroring, bare-metal Ubuntu/Debian installer (`install-ubuntu.sh`), plus native Android & Earthly FIPS v4 consumers. |

> **Interactive Field Guide:** Open [docs/atlas-overview.html](docs/atlas-overview.html) in a browser for an interactive visual tour of the container format, architecture, AI tools, and multi-host composition.

---

## Visual Showcase

### 1. Multi-Shard Composition + Standalone `OSL1` Ocean & Coastlines (`17 maps · one view`)
Seventeen verified `.atlas` v4 archives composited simultaneously in WebGL2: `Compact World Overview (z0–6)` (`109.41 MiB`) + `Europe Ocean & Coastlines (z0–14)` (`166.47 MiB` adaptive `OSL1` basemap) + canonical `z5` geometry shards — rendering crisp French Atlantic estuaries, salt marshes, roads, and buildings at `<0.1 ms` CPU draw.

![Multi-shard WebGL2 composition with standalone OSL1 ocean and coastlines](docs/assets/screenshot-ocean-composition.png)

### 2. AI Chat v2 + Cross-Shard MLD Routing & GPX Export (Dark Mode)
Natural-language route planning (`Munich → Garmisch-Partenkirchen → Fernpass → Innsbruck → Zell am See → Schladming → Graz`, `643.6 km`) stitched automatically across 4 compatible regional routing archives (`Alps NW`, `Alps SW`, `Alps SE`, `Danube NE`), complete with numbered stop annotations, honest graph diagnostics, and a 1-click `.gpx` export card (`1,354,025` triangles, `<0.1 ms` CPU draw).

![Dark-mode AI Chat v2 routing across 4 stitched regional maps](docs/assets/screenshot-ai-chat-routing.jpg)

### 3. Tilted 3D Buildings & Provenance-Tracked Heights
Off-main-thread Rust/WASM extrusion (`46°` tilt, `365,098` triangles, `0.3 ms` CPU draw) distinguishing tagged OSM building heights from 3 m/floor level estimates and configurable fallback heights.

![Tilted 3D extruded buildings in the WebGL2 WASM workbench](docs/assets/screenshot-3d-buildings.png)

### 4. Host Console v4 — Self-Hoster Appliance & Canonical `z5` Shard Builder
Curated package templates (`World Overview`, `World / Continent Full Geometry`, `Ocean & Coastlines`, `Regional Nav + Search`, `Regional Full Stack`, and `Optional Family / Upload`) with automatic build-scratch pruning and `kind:30065` Root Manifest publishing.

![Host Console v4 Create Map Package template builder](docs/assets/screenshot-host-console.jpg)

---

## Architecture Overview

![Atlas v4 End-to-End Architecture](docs/assets/atlas-v4-architecture.svg)

---

## How the `.atlas` v4 Spec Works

All binary integers are **little-endian**. All cryptographic digests are **SHA-256** (32 raw bytes on binary wires, lowercase hex in manifests). Readers maintain **full dual-read compatibility** with `.atlas` v3 archives while writing clean v4 archives by default. See [docs/FORMAT-V4.md](docs/FORMAT-V4.md) for the normative specification.

![Atlas v4 Binary Container and Offset-Free Family Merkle Tree](docs/assets/atlas-v4-container-merkle.svg)

### 1. Physical Layout (`ATLAS001` Version 4)

A `.atlas` v4 file is written in a single streaming pass with an append-only compressed root footer:

```text
[ 32-byte fixed header ]
[ zstd / gzip / raw payload blocks (independently SHA-256 hashed) ]
[ offset-free family Merkle directory blobs (PAG1 leaf pages & FAM1 family roots) ]
[ zstd-compressed root index footer (≤ 64 MiB decoded) ]
```

| Offset | Size | Field | Description |
| ---: | ---: | --- | --- |
| `0` | 8 B | `magic` | ASCII `ATLAS001` |
| `8` | 4 B (`u32`) | `version` | `4` (readers also accept `3`) |
| `12` | 4 B (`u32`) | `flags` | `bit 0 = GZIP_INDEX`, `bit 1 = ZSTD_INDEX` (mutually exclusive; v4 defaults to `bit 1`) |
| `16` | 8 B (`u64`) | `indexOffset` | Byte offset of the compressed root index footer |
| `24` | 8 B (`u64`) | `fileLength` | Exact archive length in bytes (must be `<= 2^53 - 1`) |

Unknown flag bits, versions outside `{3, 4}`, truncated footers, overlapping ranges, out-of-bounds offsets, or footers exceeding `64 MiB` fail validation immediately.

### 2. Offset-Free Family Merkle Trees (`FAM1 → PAG1 → Leaf`)

Every data family inside the root footer carries a deterministic `merkleRoot` computed purely from logical keys, codec metadata, and stored payload hashes — **strictly excluding physical file offsets, archive names, and build timestamps**:

```text
payloadHash     = SHA256(storedCompressedBytes)
leafHash        = SHA256("atlas-v4-leaf\0"   || key_utf8 || "\0" || codec_u8 || rawLen_u64le || storedLen_u64le || payloadHash_32B)
pageContentHash = SHA256("atlas-v4-page\0"   || prefix_utf8 || "\0" || leafHash_0 || ... || leafHash_k)
merkleRoot      = SHA256("atlas-v4-family\0" || familyId_utf8 || "\0" || schemaId_utf8 || "@" || schemaVersion || "\0" || pageContentHash_0 || ...)
```

For direct FIPS port `39020` serving without a Hashtree SQLite database, each family embeds compact `zstd`-compressed **`PAG1`** leaf directory blobs (32×32 spatial tile grids or 256-entry sorted pages mapping `key → { payloadHash, lengths, codec }`) and a **`FAM1`** root node listing page hashes. File-local byte offsets stay isolated in the HTTPS footer / `OFF1` offset tables so they never taint `FAM1` or `PAG1` hashes.

### 3. Data Families & Binary Codecs

Every family is optional, independently Merkle-rooted, and lazily loaded only when the user enables that capability:

| Family | Codec | Purpose & Key Design Details |
| --- | --- | --- |
| `tile/<layer>` | **`TIL3`** + **`TPK1`** | Flat binary display vector tiles (~32 visual subclasses across land, water, buildings, roads, paths, rail, peaks, boundaries; bridge/tunnel/oneway/surface/SAC flags; zigzag LEB128 delta-varints; decimeter `i16` heights; inline string table for road shields & names). At `z14–16`, `4×4` squares pack into one `TPK1` `zstd` block (`tile/<layer>/<z>/p/<px>/<py>`). |
| `ocean` | **`OSL1`** + `TIL3` | Standalone adaptive quadtree Ocean & Coastlines basemap (`z0–14`). Coastal tiles store exact `TIL3` water polygons; open-ocean subtrees collapse into a tiny `OSL1` solid-leaf index (`9 bytes/quad`: `u8 z, u32 x, u32 y`). All of Europe (`z0–14`) compiles to **`166.5 MiB`** without touching an OSM PBF. |
| `routing/<mode>` | **`RCL4`** + **`MLD1`** | 3-tier MLD/CRP routing graph (`z14` base cells with 8×8 snap grids + via-node turn rules + 16-byte OSM way/segment federation IDs; `z11` and `z8` portal-shortcut macro-cells) for `walking`, `cycling`, and `driving`. |
| `search` / `labels` | **`PST3`** | Search v3 delta-varint posting lists with 12-byte max-ID skip headers, fuzzy/typo fallback with strict numeric house-number matching, prominence scoring, city/place anchors, and street reverse-geocoding cells. |
| `features/*` / `objects` | Spatial pages | Predicate-pushed source geometry (buildings, roads, water, railways, boundaries, POIs) and optional lossless raw OSM object store for GIS workspaces, GeoJSON extraction, and AI spatial pipelines. |
| `dem/<id>` | **`DEM1`** | Optional numeric elevation tiles (e.g., Copernicus GLO-30 `z0–12`, `258×258` with 1 px overlap border for seamless client hillshade, contours, elevation profiles, and 3D terrain). |
| `poi-meta` / `knowledge` | **`POI1`** / **`KNO1`** | Optional structured non-rendering OSM tags (`opening_hours`, `cuisine`, `wheelchair`, `beds`, `website`) + offline Wikidata/Wikipedia abstracts paged at `z12`/`z10`. |
| `raster/<id>` | **WebP / AVIF / PNG / JPEG** | Optional tiled imagery pyramids built from Cloud-Optimized GeoTIFFs (e.g., Sentinel-2 Cloudless `z0–13`), aerial orthophotos, or MBTiles. |
| `transit/<feed>` | **`GTF1`** | Optional zero-copy public transit stops, routes, and timetable buckets (`validFrom`/`validUntil` fast-rotating family roots) for offline RAPTOR routing. |

### 4. Three-Tier Adaptive Composition (`overview < ocean < detailed`)

In multi-shard views, WebGL2 renders active layers strictly in three ordered tiers so every map composes cleanly without duplicating coastlines into land shards:

1. **Tier 0 — Overview basemaps** (`Compact World Overview z0–6`): yields automatically once detailed shards cover the viewport.
2. **Tier 1 — Additive Ocean & Coastlines** (`OSL1` + coastal `TIL3`): draws continuous sea fill underneath land shards and overzooms coastal geometry cleanly to `z15–16` (`2×`/`4×` UV scale).
3. **Tier 2 — Detailed `z5` & regional shards**: renders full `z0–16` landuse, inland water, roads, railways, 3D buildings, borders, and labels crisply on top.

### 5. Authority vs. Bandwidth over Nostr & FIPS

- **Authority (`kind:30065`):** A trusted publisher (your own server, an organization, or a Web-of-Trust curator) signs a replaceable Root Manifest mapping `(shard, family) → merkleRoot`.
- **Bandwidth (`kind:30064` + FIPS `V3_MSG_CATALOG_REQ`):** Any hoster announces the `merkleRoot` digests it currently stores. Clients verify every `V3_MSG_GET(sha256)` payload against the trusted root, stripe requests across multiple peers in parallel, and fall back seamlessly when any residential host goes offline.

---

## Quickstart & Examples

### Prerequisites

- **Bun 1.3+**
- **Stable Rust / Cargo** (`rustup`) + **`wasm-pack`** (`cargo install wasm-pack --locked`)
- Native C/C++ build tools (Xcode Command Line Tools on macOS; `build-essential` & `pkg-config` on Debian/Ubuntu)
- Optional: **`osmium-tool`** for cropping regional PBF extracts in the Host Console

### 1. Run the Complete Stack Locally in 4 Commands

```sh
git clone https://github.com/zeSchlausKwab/atlas.git
cd atlas
bun install --frozen-lockfile
bun run setup
bun run demo
```

- Open the **Map Workbench** at **http://127.0.0.1:5173/**
- Open **Host Console v4** at **http://127.0.0.1:3100/host**
- Press `Ctrl+C` to stop both servers cleanly.

`bun run setup` installs the `wasm32-unknown-unknown` target, compiles a sample z0–16 Liechtenstein archive (`data/local-demo.atlas`) with display tiles, 3-mode MLD routing, Search v3, labels, and extractable geometry, and builds all three WASM packages (`renderer`, `routing-wasm`, `spatial-wasm`) plus the web apps.

To run the server and client independently:

```sh
# Terminal 1: map host server + Host Console v4
ATLAS_FILE=data/local-demo.atlas ATLAS_FIPS_ENABLED=0 ATLAS_HTTP_DELIVERY=1 ATLAS_DISCOVERY_RELAYS= bun run server

# Terminal 2: client dev server + AI chat proxy
ATLAS_CLIENT_TRANSPORT=http bun run dev
```

### 2. Compile, Upgrade, and Inspect `.atlas` Archives via CLI

```sh
# Fetch an OpenStreetMap PBF extract (defaults to Liechtenstein if flags omitted)
bun run cli fetch \
  --url https://download.geofabrik.de/europe/liechtenstein-latest.osm.pbf \
  --out data/liechtenstein.osm.pbf

# Compile a partitioned archive using the parallel Rust pipeline + selectable source features
bun run cli generate \
  --input data/liechtenstein.osm.pbf \
  --output data/liechtenstein.atlas \
  --name "Liechtenstein" \
  --min-zoom 0 --max-zoom 16 \
  --partitioned --features

# Add or rebuild 3-mode MLD/CRP routing (RCL4 z14 + MLD1 z11/z8)
bun run cli transport \
  --input data/liechtenstein.atlas \
  --pbf data/liechtenstein.osm.pbf \
  --output data/liechtenstein-nav.atlas

# Inspect header, manifest, families, and block counts as JSON
bun run cli inspect --input data/liechtenstein-nav.atlas --format json
```

Optional non-OSM family importers live in `scripts/`:

```sh
bun scripts/import-dem.ts --help     # Copernicus GLO-30 GeoTIFF -> DEM1 terrain family
bun scripts/import-cog.ts --help     # Cloud-Optimized GeoTIFF   -> WebP/AVIF raster family
bun scripts/import-gtfs.ts --help    # GTFS transit feed         -> GTF1 transit family
bun scripts/import-poi.ts --help     # Rich OSM POI + Wikidata   -> POI1/KNO1 family
```

### 3. Verify Zero-API Static HTTPS Range Serving with `curl`

Any static web server serving a `.atlas` file with `Accept-Ranges: bytes` works out of the box. You can read the 32-byte header directly with `curl`:

```sh
# Fetch exactly bytes 0..31 and inspect the ATLAS001 magic + version 4 header
curl -s -r 0-31 https://maps.example.com/maps/z5-17-11.atlas | xxd
# 00000000: 4154 4c41 5330 3031 0400 0000 0200 0000  ATLAS001........
#           ^^^^^^^^^^ magic    ^ver=4    ^zstd idx
```

### 4. Self-Host on Bare Metal (HTTPS + Native Rust FIPS behind NAT)

For Ubuntu 22.04/24.04 or Debian 12+ servers (VPS, cloud VM, or home Linux box), the fleet installer sets up Bun, native Rust binaries, Caddy auto-HTTPS, systemd units (`atlas.service` + `atlas-peer.service`), unified Nostr/FIPS `identity.key`, and `ATLAS_ADMIN_TOKEN`:

```sh
sudo ./deploy/install-ubuntu.sh
```

Or run the native FIPS sidecar directly (behind NAT, zero inbound ports required):

```sh
atlas-peer serve tcp 127.0.0.1:42141 127.0.0.1:42141 /var/lib/atlas/fips \
  --identity-key /var/lib/atlas/identity.key \
  --host-data /var/lib/atlas \
  --rpc-upstream http://127.0.0.1:3100 \
  --uplinks /var/lib/atlas/fips/public-uplinks.json
```

See [deploy/README-FLEET.md](deploy/README-FLEET.md) and [docs/NATIVE-FIPS-HOSTING.md](docs/NATIVE-FIPS-HOSTING.md) for full NixOS, VPS, and GCP fleet blueprints.

### 5. Enable AI Chat v2 & Try Spatial Prompts

Add any OpenAI-compatible provider key to `.env` and restart the client server:

```env
ATLAS_CHAT_API_KEY=your-api-key
ATLAS_CHAT_BASE_URL=https://api.deepseek.com/v1   # or OpenAI / OpenRouter / local vLLM
ATLAS_CHAT_MODEL=deepseek-chat
```

The agent operates through ~22 orthogonal, context-gated tools (`search`, `inspect_location`, `workspace_prepare`, `spatial_op`, `field_op`, `route`, `isochrone`, `map_camera`, `map_annotate`, `map_appearance`, `map_export`, `spreadsheet_rows`, `run_code`, etc.). Example prompts that exercise the full local stack:

- **Cross-shard scenic routing & GPX:** *"Plan a scenic driving route from Munich via Garmisch-Partenkirchen, Fernpass, Innsbruck, Zell am See, and Schladming to Graz. Number each stop with leg distances and export a `.gpx` file."*
- **Dispatch spreadsheet geocoding & optimization:** Attach a messy `.xlsx` or `.csv` delivery sheet → *"Geocode every Vienna address, flag mismatched postcodes or missing house numbers, optimize the delivery loop from Mariahilfer Straße 103, draw the route, and export cleaned CSV + GPX."*
- **Local GIS + QuickJS sandbox analysis:** *"Load buildings and parks in this view, compute park-access coverage within 400 m walking distance, draw color-coded bands, and summarize statistics in a linked chart."*
- **One-click map inspection:** Drop a pin anywhere on the map → *"What is at this pin, which municipality and district is it in, and what is reachable within a 15-minute bike ride?"*

---

## Crucial Decisions & Protocol Evolution

Atlas did not start at v4. Every major architectural shift came from hitting concrete empirical walls on real regional extracts, residential hardware, and live FIPS networks.

![Atlas Protocol Evolution from v1/v2 through v3 to v4](docs/assets/atlas-protocol-evolution.svg)

### Key Engineering Decisions & Tradeoffs

1. **Single immutable `.atlas` files instead of live tile/routing databases.**
   - *Why:* Databases lock you into running dynamic servers and make cryptographic verification, offline redistribution, and multi-hoster mirroring hard. A single immutable file lets plain HTTP `206 Range`, S3, CDNs, USB drives, and peer-to-peer FIPS share the exact same artifact.
2. **Replacing v3 flat 64 KiB Hashtree with v4 offset-free `FAM1`/`PAG1` family Merkle trees.**
   - *What broke in v3:* Chunking a monolithic file at 64 KiB caused **~2.8× wire overfetch** when fetching small `6–20 KiB` tiles ([docs/HASHTREE.md](docs/HASHTREE.md)), forced hosters to maintain multi-gigabyte Hashtree SQLite databases, and coupled the root hash to physical file offsets — meaning amending a map or hosting a display-only subset broke cross-hoster striping and invalidated client caches.
   - *v4 fix:* Hash logical `(key, codec, lengths, payloadHash)` per family with zero byte offsets. `atlas-peer` indexes `.atlas` v4 files directly in memory (`sha256 → (file, offset, length)`), eliminating Hashtree SQLite completely, cutting overfetch to `0×`, and giving **85–95% client/mirror cache reuse** across monthly OSM snapshots.
3. **Upgrading `TIL2` → `TIL3` + `TPK1` `4×4` fine-zoom packs + `zstd`.**
   - *Why:* `TIL2` stripped OSM down to 8 coarse classes with no subtypes, bridges/tunnels, z-layering, or road shields. `TIL3` adds ~32 visual subclasses, attribute bitflags, SAC hiking grades, zigzag LEB128 deltas, and `zstd` L6 — keeping DACH near `TIL2` size (`~5.5–7 GiB`). Packing `z14–16` tiles into `4×4` `TPK1` blocks cuts DACH directory entries **~16×** (`7.7M → <650k`), improves compression ~15–25%, and coarsens fine-zoom requests to a ~2.5 km patch for location privacy.
4. **Canonical deterministic `z5/<x>/<y>` sharding over monolithic continent builds.**
   - *What broke:* Compiling a monolithic DACH archive peaked at **153 GiB** of temporary scratch; scaling that directly to Europe or Planet required multi-terabyte NVMe arrays.
   - *v4 fix:* Partition the inhabited world into **~281 canonical `z5` Web Mercator cells** with strict canonical sorting and fixed `zstd` level 6. Per-shard peak scratch drops to **10–45 GiB** (auto-pruned after every shard), making Europe/World builds practical on an ordinary 250–500 GB NVMe mini-PC — and allowing any two independent builders to produce **byte-identical family Merkle roots**.
5. **Standalone composable `OSL1` Ocean & Coastlines instead of baking ocean into every shard.**
   - *Why:* Cropped OSM PBFs lack closed ocean polygons, leaving coastal buildings floating over blank canvas. Baking water polygons into every `z5` shard bloated tile counts and coupled coastline updates to full PBF rebuilds.
   - *v4 fix:* Compile OSMData `water-polygons-split-4326.zip` directly into an adaptive quadtree `.atlas` v4 archive where open-ocean subtrees collapse into 9-byte `OSL1` solid leaves and only coastal tiles store `TIL3` vectors. All of Europe (`z0–14`) shrinks to **`166.5 MiB`** and composites additively under ocean-less `z5` shards (`overview < ocean < detailed`) across Web, Android, and Earthly.
6. **Native Rust `atlas-peer` with FIPS v3 Datagram + XOR-8 FEC (`port 39020`).**
   - *Why:* Early serial FIPS/TCP stalled map panning, and splitting JS WebSocket FIPS vs. native Rust FIPS created operational split-brain. Consolidating onto native Rust `atlas-peer` (with pipelined `MuxStream v2` plus `v3 Datagram + XOR-8 FEC` over UDP/TCP) delivers low-latency mobile & web streaming behind NAT with unified server identity (`identity.key`).
7. **Headless `ChatEngine` v2 + Progressive Tool Gating + QuickJS WASM Sandbox.**
   - *What broke in v1:* Sending all 51 tool JSON schemas (`44.5 KB`) on every turn burned **1M+ tokens** across 23 rounds, while a hard 16-round abort crashed multi-step GIS turns right before drawing.
   - *v2 fix:* Consolidate into ~22 orthogonal tools gated progressively on active workspace/sheet/layer state, freeze `SYSTEM_PROMPT` for LLM KV prefix caching, raise default budget to 32 rounds with a soft 2-round wrap-up checkpoint + 1-click *Continue*, inject a shared Rust/WASM spatial bridge inside QuickJS `run_code`, and extract `ChatEngine` into `packages/chat` so both the web workbench and Earthly share one headless core.
8. **Keeping live & community data outside `.atlas`.**
   - *Why:* Immutable archives excel at high-volume cartography, routing graphs, and terrain that change weekly/monthly. Live trail closures, roadwork, reviews, and bookmarks change every minute and belong in signed **Nostr GeoJSON overlays** composited dynamically by the client.

---

## Sizing Reality & Known Caveats

### Calibrated Storage Sizing (Measured Live `.atlas` v4 Archives)

Estimates below are calibrated directly against real compiled `.atlas` v4 archives (`z5/17/11 Austria & Vienna`: `6.98 GiB`, `z5/16/11 W. Alps`: `9.32 GiB`, `Danube NE Full Stack`: `6.16 GiB`, `Alps NW Full Stack`: `9.43 GiB`, `Compact World z0–6`: `109.41 MiB`, `Europe Ocean z0–14`: `166.47 MiB`):

| Profile / Artifact | Zoom | Scope | Estimated / Measured Size | Notes |
| --- | :---: | --- | ---: | --- |
| **Compact World Overview** | `z0–6` | Global | **~110 MiB** *(109.4 MiB live)* | Always-mounted global overview, borders, cities, major water |
| **Standalone `OSL1` Ocean & Coastlines** | `z0–14` | Europe / Global | **166.5 MiB** / **~1.2 GiB** | Adaptive quadtree; zero OSM PBF required; overzooms to `z15–16` |
| **Single Dense European `z5` Shard (Geometry)** | `z0–16` | e.g., `z5/17/11` | **~1.1–9.3 GiB** | `TIL3` + `TPK1` + labels, `ocean: false` |
| **World Full Geometry (`281` `z5` shards)** | `z0–16` | Global | **~190 GiB** | Complete street/building/POI cartography worldwide |
| **World Geometry + Driving Routing** | `z0–16` | Global | **~228 GiB** *(+20%)* | Adds `RCL4` + `MLD1` car routing (`0.20×` geometry) |
| **World Geometry + Driving + Search** | `z0–16` | Global | **~319 GiB** | Adds offline `PST3` address search & reverse (`~106 GiB`/server on 3-host fleet) |
| **World Geometry + 3-Mode Routing + Search** | `z0–16` | Global | **~513 GiB** | Walking + cycling + driving (`1.22×`) + search (`0.48×`) |
| **World Full Stack (AI & Analytics)** | `z0–16` | Global | **~1.05 TiB** *(~5.5×)* | Adds `features/*`, full boundaries, and lossless raw OSM `objects` |
| **Optional `DEM1` Terrain (GLO-30)** | `z0–12` | Europe / Global | **~15–20 GiB** / **~55–80 GiB** | Built once; static roots never churn with monthly OSM updates |

See [docs/PLANET-SIZING.md](docs/PLANET-SIZING.md) and [`packages/provisioning/src/z5-land-mask.ts`](packages/provisioning/src/z5-land-mask.ts) for per-continent breakdowns.

### Known Caveats & Honest Boundaries

- **OSM Completeness & Estimated Heights:** Archives faithfully represent retained OSM features in the compiled snapshot — missing streets, addresses, or tags remain absent rather than fabricated. Building heights prioritize explicit OSM `height` tags, estimate `3 m/floor` from `building:levels`, and otherwise use a configurable fallback (clearly reported in the UI provenance badge).
- **Routing Scope:** MLD/CRP routing models road classes, numeric `maxspeed`, one-way/access rules, barriers, and common via-node turn restrictions (`no_*`/`only_*`). It does **not** currently model live traffic, traffic-signal delays, elevation/slope effort in default cost tables, ferries, or maritime sea-lane routing (ocean basemaps are cartographic only). Complex conditional or via-way turn restrictions conservatively exclude incoming ways.
- **Cross-Shard Routing Compatibility:** Stitching routes across multiple shards uses `RCL4` OSM way/segment federation IDs, which requires participating shards to share the same upstream OSM source revision and routing contract (the client automatically selects the largest compatible routing group and notes omitted revisions).
- **Coastline vs. PBF Snapshot Alignment:** Because standalone `OSL1` Ocean archives compile from OSMData's `water-polygons-split-4326.zip` independently of OSM PBF extracts, minor coastal discrepancies can occur around recently reclaimed piers or tidal flats if the two snapshots differ in date.
- **Offline vs. Online Split:** Cached vector/ocean tiles, 3D rendering, Search v3, MLD routing, isochrones, Rust/WASM spatial operations, and QuickJS `run_code` all run **100% offline** in the browser/app. LLM inference in **AI Chat** requires connectivity to your configured OpenAI-compatible endpoint (or a local LLM server like Ollama/vLLM).
- **Native FIPS Network Profile:** The NAT-traversing public native FIPS profile requires outbound UDP to a pinned FIPS entry peer; restrictive corporate networks that block UDP must use HTTPS delivery (web inspection defaults to classic HTTPS for broad compatibility).

---

## Repository Layout

| Area | Path | Responsibility |
| --- | --- | --- |
| **Core Format & Merkle** | [`packages/format`](packages/format) | `.atlas` v3/v4 codec, `FAM1`/`PAG1` family Merkle trees, `TIL3`/`TPK1`, `OSL1` solid-ocean leaves, SHA-256 verification |
| **Parallel Rust Importer** | [`crates/osm-import`](crates/osm-import), [`packages/cli`](packages/cli), [`packages/provisioning`](packages/provisioning) | `rayon` PBF decoder, persisted `NodeStore`, `TIL3`/`TPK1` tiler, 2-pass `RCL4`/`MLD1` compiler, `OSL1` ocean builder, canonical `z5` sharding |
| **WebGL2 WASM Renderer** | [`crates/renderer`](crates/renderer), [`packages/renderer`](packages/renderer) | Off-main-thread tile tessellation, 3D building extrusion, 3-tier composition (`overview < ocean < detailed`), spatial-grid labels |
| **Routing & Spatial Kernels** | [`crates/routing`](crates/routing), [`crates/routing-wasm`](crates/routing-wasm), [`crates/spatial`](crates/spatial), [`crates/spatial-wasm`](crates/spatial-wasm) | MLD/CRP bidirectional routing, maneuvers, marching-squares isochrones, buffers, overlays, distance/density fields |
| **Search, Workspaces & Optional Families** | [`packages/geocoding`](packages/geocoding), [`packages/workspace`](packages/workspace), [`packages/dem`](packages/dem), [`packages/poi`](packages/poi), [`packages/raster`](packages/raster), [`packages/transit`](packages/transit) | `PST3` Search v3, predicate-pushed workspaces, `DEM1`, `POI1`/`KNO1`, WebP/AVIF COG rasters, `GTF1` transit |
| **AI Chat Engine v2** | [`packages/chat`](packages/chat), [`apps/web/src/chat`](apps/web/src/chat), [`apps/web/chat-proxy.ts`](apps/web/chat-proxy.ts) | Headless `ChatEngine`, progressive tool gating, KV prefix caching, QuickJS + WASM `run_code`, `.xlsx`/`.csv`/`.gpx` tools |
| **Web Workbench & Host Console** | [`apps/web`](apps/web), [`apps/host`](apps/host), [`apps/server`](apps/server) | Browser composition workbench, Host Console v4 appliance, public HTTPS range server, Nostr publisher, build queue |
| **Native FIPS & Mobile** | [`apps/android`](apps/android), [`packages/fips`](packages/fips), [`atlas-consumer`](atlas-consumer) | Native Rust `atlas-peer` (FIPS v3 Datagram + XOR-8 FEC & MuxStream v2), Android pure-v4 FIPS viewer, consumer napplet |
| **Fleet Deployment** | [`deploy`](deploy) | Bare-metal Ubuntu/Debian installer (`install-ubuntu.sh`), Caddy templates, systemd units, NixOS modules |

---

## Verification & Testing

```sh
bun run build          # Builds renderer, routing-wasm, spatial-wasm + client & host web bundles
bun run typecheck      # Strict TypeScript check (tsc --noEmit) across apps, packages, scripts, tests
bun test               # Full Bun unit & integration test suite
bun run test:rust      # cargo test --workspace (osm-import, renderer, routing, spatial)
```

---

## Documentation

| Topic | Document |
| --- | --- |
| **`.atlas` v4 Specification & Wire Format** | [docs/FORMAT-V4.md](docs/FORMAT-V4.md) *(and legacy [docs/FORMAT.md](docs/FORMAT.md))* |
| **Interactive Visual Overview** | [docs/atlas-overview.html](docs/atlas-overview.html) |
| **Standalone `OSL1` Ocean & Coastlines** | [docs/OCEAN-WATER.md](docs/OCEAN-WATER.md) |
| **MLD/CRP Routing & Federation** | [docs/ROUTING.md](docs/ROUTING.md) · [docs/ROUTING-FEDERATION.md](docs/ROUTING-FEDERATION.md) |
| **AI Chat v2 & QuickJS Workbench** | [docs/CHAT-AND-AI-LAYER-V2.md](docs/CHAT-AND-AI-LAYER-V2.md) · [docs/AI-CHAT-DEMO.md](docs/AI-CHAT-DEMO.md) |
| **Host Console v4 & Bare-Metal Fleets** | [docs/HOST-CONSOLE-V4.md](docs/HOST-CONSOLE-V4.md) · [deploy/README-FLEET.md](deploy/README-FLEET.md) |
| **Native Rust FIPS Hosting & Android** | [docs/NATIVE-FIPS-HOSTING.md](docs/NATIVE-FIPS-HOSTING.md) · [apps/android/README.md](apps/android/README.md) · [atlas-consumer/README.md](atlas-consumer/README.md) |
| **Planet Sizing & Multi-Map Composition** | [docs/PLANET-SIZING.md](docs/PLANET-SIZING.md) · [docs/COMPOSITION.md](docs/COMPOSITION.md) · [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |

---

## Data Credit & Attribution

- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL 1.0)
- Regional PBF extracts provided by [Geofabrik](https://download.geofabrik.de/)
- Coastline and ocean water polygons derived from [OSMData](https://osmdata.openstreetmap.de/data/water-polygons.html) (ODbL 1.0)
- Optional global elevation support targets [Copernicus DEM GLO-30](https://dataspace.copernicus.eu/)

---

## License

Atlas source code is licensed under the [MIT License](LICENSE). Third-party dependencies retain their own licenses (notably, Linux glibc builds of `atlas-peer` transitively pull `rustables` under `GPL-3.0-or-later` via `nvpn-fips-core`, and the optional server-side `@contextvm/sdk` integration is `LGPL-3.0`). Map data remains subject to upstream data licenses (e.g., ODbL 1.0 for OpenStreetMap and OSMData).
