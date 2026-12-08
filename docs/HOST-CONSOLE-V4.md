# Atlas Host Console v4, Client Demo & Bare-Metal Fleet Spec

Status: **Accepted design spec (2026-12-08)** — promotion-ready redesign of `/host`, streamlined Client Demo (`/`), unified server Nostr/FIPS identity, native `atlas-peer` management, global `z5` coverage contribution, and bare-metal Ubuntu/Debian (`install.sh` + systemd + Caddy) deployment for multi-server fleets (Home NixOS + VPS + GCP).

---

## 1. Design Summary & Core Decisions

| Area | Decision | Key Outcome |
| --- | --- | --- |
| **Host Console IA** | Clean-slate **4-Tab Self-Hoster Appliance** (`Maps`, `Create`, `Network & Contribute`, `Server & Delivery`) + **slide-over Activity drawer** | Removes all legacy v3/Hashtree buttons, 18 inline card checkboxes, duplicate preset widgets, `Britain rectangle` dev button, and clipped right sidebar. |
| **Unified Server Identity** | **One Nostr `nsec` per server** (`identity.key`, `0600`, or `ATLAS_SERVER_NSEC`) powering Nostr `kind:0` profile, `kind:30064`/`30065` announcements, AND native `atlas-peer` FIPS `npub` | One key mental model; Generate / Import `nsec` / Reveal-Backup UI; editable Name, Image, Description embedded in `kind:0` + announcements; full Announcement Inspector. |
| **Package Templates** | **5 curated templates** + collapsible **Customize** drawer + auto-sharded **World / Continent Full Geometry** (`z5`, auto-pruning `.osm-preparation` scratch) + **Mirror-or-Compile** toggle | 2-click "World Overview" (`~110 MiB`) or "World Full Geometry" (`~100 GiB` across `z5` shards, `<60 GiB` peak NVMe scratch); VPS/GCP mirrors reuse compiled shards in minutes. |
| **Network Coverage** | **Interactive `z5` Land-Cell Heatmap** (`0` Red / `1` Amber / `2` Teal / `3+` Green) + click-to-contribute + **"Donate X GB" Auto-Planner** & Impact Summary | Shows exactly where gigabytes help the swarm most; masks open ocean; supports both Merkle Delta-Sync mirroring and PBF compilation. |
| **FIPS & HTTPS** | **Native Rust `atlas-peer`** promoted as single FIPS engine (supervised by `atlas-server` + systemd sidecar mode) with plain-English diagnostics & probe + dedicated **HTTPS Card** with live TLS/CORS/`206 Range` self-test | Ends JS-vs-Rust FIPS split-brain; crystal-clear operator diagnostics and one-click public HTTPS verification. |
| **Deployment** | **Bare-metal Ubuntu/Debian `install.sh` + systemd + Caddy Auto-HTTPS** (no Docker) + public-VPS Admin Token login + NixOS preserved for home | Fast native NVMe/UDP performance on VPS & Google Cloud VMs with automatic Let's Encrypt TLS and zero container NAT friction. |
| **Client Demo (`/`)** | **OS-theme default** (`Paper` light / `Midnight` dark, all 4 `TIL3` presets available), dev controls tucked in a collapsible **Connection & Diagnostics** drawer, live Server Profile branding | Cohesive, uncluttered first-impression map workspace for public visitors across all 3 fleet servers. |

---

## 2. Host Console 4-Tab Architecture (`apps/host/`)

### 2.1 Persistent Shell & Slide-Over Activity Drawer
- **Compact top header:** Atlas brand + current Server Name & `npub` pill (from Identity) + **4 top-level tabs**:
  1. **`Maps`**
  2. **`Create`**
  3. **`Network & Contribute`**
  4. **`Server & Delivery`**
- **Activity Pill (top-right):** Shows live job badge (`Idle` · `1 building · 64%` · `2 queued` · `1 needs attention`). Clicking opens a clean **slide-over `<dialog>` / drawer** (`Builds, Mirrors & Queue`) with live per-stage progress, pause/resume/cancel, and queue reordering — **never cramping or clipping the main workspace**.
- **Public-VPS Admin Sign-In Gate:** When `ATLAS_ADMIN_TOKEN` is configured (default on VPS/GCP installs), unauthenticated browsers see a crisp, focused sign-in card exchanging the token for an `HttpOnly`, `SameSite=Strict` session cookie (existing `admin-access.ts` contract preserved).

### 2.2 Tab 1 — `Maps` (Clean Library)
- Top action bar: `Open Map · HTTPS`, `Open Map · FIPS`, `Signed Announcements` (jumps to Inspector), `Combine Selected`.
- **Clean, scannable map cards** (3-col desktop, 2-col tablet, 1-col mobile — **no inline 18-checkbox walls, no `Publish / retry Hashtree` buttons!**):
  - Title + exposure pill (`FIPS + HTTPS` / `FIPS only` / `Private`) + status (`READY`).
  - Concise v4 metadata strip: `v4 · zstd · TIL3/TPK1`, `z5/17/11` shard pill (when canonical), total size (`6.98 GiB`), zoom range (`z0–16`), and profile summary (`Full Stack` / `Nav + Search` / `Geometry` / `World z0–6`).
  - Quick actions: **`Inspect (HTTPS)`**, **`Open (FIPS)`**, **`Download .atlas`**, **`Configure…`** (opens clean slide-over modal containing: per-map exposure toggle, **Capabilities / Amend** checkboxes, **Imagery/Optional Families**, copyable **Family Merkle Roots**, and Delete).

### 2.3 Tab 2 — `Create` (Template-First Builder)
- **Step 1 — Pick a Template (5 clean cards, replacing all duplicate preset widgets):**
  1. **`World Overview (z0–6)`** (`~110 MiB`, `compactWorld: true`, admin L1–4, water, major cities — 1 click from Planet PBF or Mirror).
  2. **`World / Continent Full Geometry (z0–16)`** (`~100 GiB` global / `~35 GiB` Europe, `TIL3` + `TPK1` + labels, `ocean: false` by default). Reveals continent selector chips (**Europe**, **North America**, **Asia**, **South America**, **Africa**, **Oceania**, or **All Inhabited Shards**) and **`Auto-prune build scratch after each shard`** (ON by default!) + **`Auto-update kind:30065 Root Manifest`** (ON by default!).
  3. **`Regional Nav + Search`** (`z0–16` display + labels + 3-mode routing + search/reverse, skips heavy raw `objects`).
  4. **`Regional Full Stack (AI & Analytics)`** (all layers, 3-mode routing, search, `ai-scene`, `features/*`, raw `objects`).
  5. **`Optional Family / Upload`** (cards/uploads for `.atlas` / MBTiles upload, `DEM1` GeoTIFF terrain, `POI1`/`KNO1` rich metadata + Wikidata, WebP/AVIF GeoTIFF/COG satellite, `GTF1` public transit).
- **Source Mode Toggle (when canonical `z5` shards exist on discovered peers):**
  - **`Mirror from Network (Merkle Delta-Sync)`** — fast, near-zero CPU/scratch, SHA-256 verified against trusted `kind:30065` manifests or peer offers.
  - **`Compile from OSM PBF`** — independent build from local/NAS verified PBF (`Source files` drawer cleanly accessible without dominating the page).
- **Step 2 — Area Picker (shown for regional templates):** Interactive map supporting **Click `z5` Shard**, **Rectangle**, or **Polygon** (removing leftover `Britain rectangle` dev button!).
- **Step 3 — Collapsible `Customize properties` Drawer:** Collapsed by default for clean 2-click creation; expands cleanly to tweak zoom range, individual display layers, `ocean` sea-fill (with explicit planet-size warning!), routing profiles, search/reverse, `features/*`/`objects`, and scratch auto-prune.

### 2.4 Tab 3 — `Network & Contribute` (Global `z5` Coverage Heatmap)
- **Top Impact Strip:** *"Your server hosts `N` shards (`X GiB`) · `K` cells rely on you to stay above 1 hoster · Network covers `M / ~280` inhabited `z5` cells."*
- **Interactive Global `z5` Coverage Map:**
  - Powered by live Nostr relay announcements (`kind:30064` + `kind:30065`) merged with this server's local v4 library (`GET /admin/network/coverage`).
  - Open-ocean `z5` cells masked out via canonical inhabited-land `z5` mask (`packages/provisioning/src/z5-land-mask.ts`) so ocean never creates false red gaps.
  - Color scale (accessible shape/label + WCAG-compliant fills):
    - **0 hosters (Red — Gap):** Uncovered land cell (action: `Compile from PBF` if Planet PBF available).
    - **1 hoster (Amber — Fragile):** Single hoster (highest-value mirror! Action: `Mirror via Merkle Sync`).
    - **2 hosters (Teal — Growing):** Decent redundancy (action: `Add 3rd Mirror`).
    - **3+ hosters (Green — Healthy):** Well-replicated swarm.
  - **Family Filter:** `All` · `Geometry (TIL3)` · `Routing (RCL4)` · `Full Stack` · `Terrain (DEM1)`.
  - Clicking any cell opens an inline detail card listing current hosters (`npub` + Server Name/Avatar), exact families/roots, estimated size, and 1-click **`Mirror this shard`** or **`Compile this shard`**.
- **"Donate X GB" Auto-Planner:**
  - Budget presets (`20 GB`, `50 GB`, `100 GB`, `250 GB`, or custom slider) + strategy (`Strengthen 1-hoster cells first` | `Fill uncovered gaps near my region` | `Complete Europe / World Geometry`).
  - Shows exact preview list of `z5` cells, total GB, mirror-vs-compile breakdown, and 1-click **`Queue Contribution`**.

### 2.5 Tab 4 — `Server & Delivery` (Identity, Native FIPS, HTTPS, Announcements & Storage)

1. **Server Identity & Nostr Profile (`/admin/identity`):**
   - **Unified `identity.key` (`0600`):** Single Nostr `nsec` stored at `ATLAS_DATA_DIR/identity.key` (or supplied via `ATLAS_SERVER_NSEC`; automatically migrates legacy `hashtree/host-key` on first upgrade so existing publisher identity is never lost!). Passed identically to native `atlas-peer`!
   - **Profile Editor:** Server **Name**, **Avatar/Banner Image URL** (with live safe preview), **Description**, optional **Website / Region**. Saving persists `server-profile.json`, publishes a signed Nostr **`kind:0`** profile event to configured relays, and embeds `server: { name, image, description }` inside `kind:30064`/`30065` announcements.
   - **Key Controls:** Copy `npub`, **Reveal / Backup `nsec`** (behind explicit confirmation), **Import `nsec` / hex key**, and **Generate New Identity** (with clear warning about rotating active `npub` and never sharing one `nsec` across two live FIPS nodes simultaneously).

2. **FIPS Mesh Node & Plain-English Diagnostics (`/admin/fips`):**
   - **Single FIPS Engine (Native Rust `atlas-peer`):** `atlas-server` supervises native `atlas-peer` directly by default (spawning it with `--identity-key <identity.key>`, `--host-data <dataDir>`, `--rpc-upstream http://127.0.0.1:<port>`, `--status-file <dataDir>/fips/native-status.json`), OR attaches cleanly in **sidecar mode** (`ATLAS_FIPS_MODE=sidecar`) when systemd manages `atlas-native-provider.service` separately. Legacy JS WebSocket FIPS is retired from the UI.
   - **Plain-English Health Banner:** Translates raw telemetry into human sentences (*"Online & Reachable — connected to 2 public uplinks (24 ms RTT). Clients can stream your 7 v4 maps by `npub` with no DNS or open firewall ports."* / *"No uplinks connected — check outbound UDP/TCP firewall or add a working uplink seed below."*).
   - **Controls & Telemetry:** Start / Stop / Restart FIPS Node, editable Uplinks/Seeds list (prefilled with working defaults), live counters (indexed v4 maps, indexed blocks, active peers, port `39020` datagrams / FEC recoveries / bytes served, port `39019` RPC calls), collapsible live log tail, and **`Test FIPS Reachability`** button (runs live catalog + block verification probe!).

3. **HTTPS Delivery & Live Self-Test (`/admin/https`):**
   - Clean **Enable Public HTTPS** toggle + **Public URL** (`https://maps.example.com`) + default exposure policy (`FIPS + HTTPS` vs `FIPS only`).
   - Copyable ready-to-use **Caddyfile** snippet (and automatic Caddy TLS when provisioned via `install-ubuntu.sh`).
   - **`Test HTTPS Delivery`** button (`POST /admin/https/test`): probes the configured public URL end-to-end and reports 4 clear pass/fail checks with plain-English remediation:
     1. TLS & `/health` reachable (`HTTP 200`, matching release & server identity)
     2. CORS headers valid (`Access-Control-Allow-Origin`)
     3. Real `206 Partial Content` byte-range read on a hosted `.atlas` v4 header (`ATLAS001` version 4 verified)
     4. Embedded client `/` reachable — with a 1-click **`Open Live Map`** button!

4. **Signed Announcement Inspector (`/admin/announcements`):**
   - Lists every active signed event published by this server: **`kind:0`** (server profile), **`kind:30064`** (v4 map offers with `family-root` tags), and **`kind:30065`** (collection Root Manifests — plus 1-click **Publish Root Manifest** button!).
   - Each card shows human-readable summary (event ID, signed `npub`, relay publish ACK status per relay, expiry countdown, **`Republish All`** button) + expandable syntax-clean raw signed Nostr JSON!

5. **Storage & Build Workspaces:**
   - Clean disk gauge (Maps vs `.osm-preparation` scratch vs Free), 1-click **`Prune Finished Build Scratch`** button, **`Auto-prune scratch after each shard`** toggle, and external/NAS build workspace placement.

---

## 3. Bare-Metal Ubuntu/Debian Deployment (`deploy/install-ubuntu.sh`)

Designed specifically for your **3-Server Fleet** (Home NixOS + Public VPS + Google Cloud VM) and outside self-hosters — **no Docker, full raw NVMe & native UDP/TCP performance**:

- **`deploy/install-ubuntu.sh`** (idempotent root/sudo installer for Ubuntu 22.04/24.04 & Debian 12+):
  1. Installs system deps (`curl`, `unzip`, `osmium-tool`, `ca-certificates`, `caddy` via official apt repo if domain HTTPS selected).
  2. Creates dedicated unprivileged `atlas` system user + `/var/lib/atlas` data dir (`0700`) + `/opt/atlas` release dir.
  3. Installs pinned **Bun** runtime + builds (or installs prebuilt) Linux release binaries (`display-tiles`, `source-store`, `transport-partitioned`, `atlas-peer`) + `dist/host`, `dist/client`, `packages/*/pkg` WASM.
  4. Runs a **30-second interactive setup** (or non-interactive env flags for automated cloud-init/GCP!):
     - Server Name, Description, optional Avatar URL
     - Public Domain for automatic Let's Encrypt HTTPS via **Caddy** (optional — works FIPS-only or LAN HTTP if skipped!)
     - Unified Nostr Identity (`Generate new nsec` or `Paste existing nsec`)
     - Generated strong **`ATLAS_ADMIN_TOKEN`** (printed once + saved `0600` in `/var/lib/atlas/server.env`)
     - Enables & starts clean systemd units (`atlas.service` + `atlas-peer.service` in sidecar mode with `MemoryHigh`, `Restart=on-failure`, `NoNewPrivileges=yes`, and `/etc/caddy/Caddyfile` with `reverse_proxy 127.0.0.1:3100` + Range/CORS pass-through).
  5. Prints final ready summary: `/host` URL + Admin Token, public HTTPS map URL, server `npub`, and FIPS uplink status!
- **Existing NixOS deploy (`scripts/deploy.ts`) preserved 100%** for your Home NixOS mini-PC, with automatic adoption of `identity.key` + native `atlas-peer` status reporting.

### 3-Server Fleet Blueprint
- **Server 1 (Home NixOS mini-PC):** Heavy NAS PBF source, Alpine & Danube Full-Stack v4 slices + local mirrors, native FIPS uplink.
- **Server 2 (Public VPS):** Bare-metal `install-ubuntu.sh` + Caddy Auto-HTTPS (`https://eu.yourdomain.com`) + **public FIPS seed/uplink** + Merkle-synced European & Alpine mirror!
- **Server 3 (Google Cloud VM — GCP credits):** Bare-metal `install-ubuntu.sh` + Caddy Auto-HTTPS (`https://global.yourdomain.com`) + compiles **World Overview + World Full Geometry (`z5` shards)** with auto-prune enabled, publishes the signed **`kind:30065` Global Root Manifest** that Servers 1 & 2 (and any community hoster!) immediately mirror and stripe!

---

## 4. Streamlined Client Demo (`apps/web/`)

- **OS-Theme Default Style:** Fresh visitors with no saved `localStorage` preference automatically get **`Paper`** in Light Mode and **`Midnight`** in Dark Mode (`window.matchMedia("(prefers-color-scheme: dark)")`), with 1-click switching to **Paper**, **Midnight**, **Alpine Topo**, or **Blueprint**.
- **Server Branding:** Displays the connected host's **Server Name, Avatar, and Description** cleanly in the map source header (read from `/catalog` / `kind:0` / signed announcement metadata).
- **Decluttered Left Workspace Panel:**
  - Keeps **Map Layers**, **Appearance**, **Explore/Search**, **Route**, **Chat**, and **Offline** clean and immediately accessible.
  - Moves developer/network controls (`HTTP discovery bootstrap`, `Map delivery` transport switcher, `Tile boundaries`, `Cache coverage`, `Cache only`) into a clean collapsible **`Connection & Diagnostics`** disclosure at the bottom, and removes obsolete Hashtree-only copy and dev status badges (`CLIENT DEMO · independent map consumer`, `v0.2`).

---

## 5. Phased Implementation Plan

1. **Backend Core (Server Identity, Profile, Native `atlas-peer` Supervision/Status, HTTPS Self-Test, Batch `z5` Queue + Auto-Prune, Global `z5` Coverage API):**
   - `apps/server/identity.ts`, `apps/server/native-fips.ts`, `apps/server/https-test.ts`, `packages/provisioning/src/z5-land-mask.ts`, `packages/provisioning/src/batch-shards.ts`, plus `atlas-peer` live `--status-file` & `SIGHUP`/config-watch support in `apps/android/native/`.
2. **Clean-Slate 4-Tab Host Console (`apps/host/`):**
   - Rebuild `apps/host/index.html`, `workbench.css`, and modular controllers for `Maps`, `Create`, `Network & Contribute` (interactive `z5` heatmap + GB auto-planner), `Server & Delivery` (Identity, FIPS Diagnostics, HTTPS Self-Test, Announcement Inspector, Storage), and slide-over Activity drawer.
3. **Streamlined Client Demo (`apps/web/`):**
   - OS-theme `Paper`/`Midnight` default, server profile branding header, collapsible `Connection & Diagnostics` drawer, zero dev clutter.
4. **Bare-Metal Ubuntu/Debian Installer (`deploy/install-ubuntu.sh` + `deploy/Caddyfile.tmpl` + systemd units + docs):**
   - Full automated + interactive installer ready for your VPS & Google Cloud VM, with shell/config validation tests.
5. **Verification & Live Deploy to `192.168.0.179`:**
   - Full `typecheck`, `bun test`, `cargo test`, `build:host`, `build:client`, and clean deploy once active `z5` build finishes (or hot-sync web UI safely!).
