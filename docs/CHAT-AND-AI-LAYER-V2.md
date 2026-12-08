# Atlas Chat, Map Interaction & AI Data Layer v2

> **Status**: Proposed Architecture (from `/grill-me` design review, 2026-12-08)
> **Scope**: Headless portable chat engine (`packages/chat`), consolidated GIS workbench tool surface, QuickJS/WASM sandbox, smart multi-map routing/workspace composition, streamlined web workbench UI (`apps/web/src/chat`), and the new `.atlas` v4 `digest` + `topology` data families replacing legacy `ai-scene` v1.

---

## 1. Guiding Principles

1. **Full GIS & Data-Science Workbench Surface**: Keep the full breadth of capabilities—spatial pipelines, QuickJS `run_code`, spreadsheets, historical scan georeferencing, reusable parameterized recipes, charts, generic OSM objects, boundaries, routing, and offline acquisition. Fast LLMs effortlessly take short paths on simple requests when primitives are clean and orthogonal.
2. **Portable Core, Thin Web UI**: `geo-format` owns the reusable headless engine (`packages/chat`), `.atlas` format/compiler, and a practical developer/workbench UI (`apps/web`). The final consumer chat experience will be built in **Earthly** on top of the same `ChatEngine` + `ChatHostAdapter` contract.
3. **General-Purpose Indexes First, No Legacy `ai-scene` Baggage**: Retire bridges/islands-only `ai-scene` v1 (`atlas-water-scene`) and Vienna-hardcoded `regional-scene` cleanly (no backwards-compat dual paths required). Replace them with two composable `.atlas` v4 families usable by UI, SDK, Earthly, and AI alike: `digest` (gazetteer + admin hierarchy + tag/coverage stats) and `topology` (stitched corridors + landmarks).
4. **Zero-Friction Multi-Map & Long-Turn Execution**: Eliminate schema traps, premature round aborts, bloated turn-0 tool lists, and unnecessary multi-revision deadlocks.

---

## 2. Diagnostic Baseline (Danube Navigation Session)

Auditing the live 8-map Danube session (`atlas-chat-2026-12-08T10-20-24-345Z.json`) showed the concept works end-to-end (120 OSM `Donau` ways stitched across chunks into a 324 km corridor with CEMT waterway-class verification), while exposing five concrete bottlenecks:

| Bottleneck | Observed Cost | Root Cause |
|---|---|---|
| **Tool schema bloat** | **51 tools** (`44.5 KB` JSON) sent every round; **1.01M tokens** across 23 rounds | Overlapping tools (`workspace_result` vs `result_rows`, `analyze` vs `result_summary`/`result_filter`) + all 14 `spatial_*`/field tools sent before any data is loaded |
| **Hard 16-round abort** | Turn 1 crashed right before drawing, requiring manual `"go on"` | `DEFAULT_MAX_ROUNDS = 16` hard-throws with no wrap-up hint or UI Continue action |
| **Schema & sandbox friction** | 6 wasted rounds + 5 s timeout | Flat workspace rows (`f.name`) vs GeoJSON rows (`f.properties.name`) in `run_code`; opaque `"Invalid typed filter."` errors; 5 s QuickJS timeout on country multipolygons; 4 serial draw/view/screenshot rounds |
| **City/place lookup cost** | **61.3 MB** & 22.5 s for `search("Linz"/"Krems", tag: place=city)` → 0 hits | No compact `places` gazetteer; broad-query boundary fallback didn't match `tag: place=city` |
| **Unused `ai-scene` & disabled routing** | `ai-scene` unused; `routingAvailable: false` on 8-map view | `ai-scene` only indexed bridges/islands (single-map); legacy Oct 6 `Vienna & Wachau v4` poisoned routing across the 4 compatible Oct 5 maps |

---

## 3. Phase 1 — Portable ChatEngine, Tool Consolidation, Sandbox & Web Workbench

All Phase 1 improvements work immediately on existing `.atlas` files and hot-sync to `dist/client/` with zero server restarts.

### 3.1 Portable Headless `ChatEngine` & `ChatHostAdapter` (`packages/chat/`)

Move non-DOM orchestration out of `apps/web/src/chat/` into `packages/chat/src/`:

```ts
export interface ChatHostAdapter {
  readonly mode: "device" | "server";
  readonly readers: readonly AtlasReader[];
  readonly enabledPurposes: () => ReadonlySet<string>;
  readonly offline: () => boolean;
  /** Viewport & user-pinned spatial scope (point, polygon, or bbox). */
  getMapState(): {
    viewportBounds: Bounds;
    zoom: number;
    pinnedScope?: { kind: "bbox"; bounds: Bounds } | { kind: "point"; coordinates: [number, number] } | { kind: "polygon"; rings: [number, number][][] };
  };
  /** Drawing, styling, camera framing, and optional canvas capture. */
  drawLayer(spec: DrawLayerSpec): Promise<{ layer: string; count: number }>;
  styleLayer(layer: string, patch: StyleLayerPatch): void;
  removeLayer(layer?: string): boolean;
  fitView(bounds: Bounds): void;
  captureScreenshot?(): Promise<{ captureId: string; dataUrl: string; meta: Record<string, unknown> }>;
  /** Routing & QuickJS execution hooks (Web Worker in browser, native/JS bridge in Earthly). */
  route?(req: RouteRequest, signal: AbortSignal, progress: (msg: string) => void): Promise<RouteOutput>;
  isochrone?(req: IsochroneRequest, signal: AbortSignal, progress: (msg: string) => void): Promise<IsochroneOutput>;
  runCode?(code: string, data: unknown, limits: SandboxLimits, signal: AbortSignal): Promise<CodeOutput>;
}
```

- **`apps/web/src/chat/`** becomes a thin browser adapter (canvas layers, Web Workers, React sidebar) implementing `ChatHostAdapter`.
- **Earthly** embeds `packages/chat` directly with its own native/WebView `ChatHostAdapter`.

### 3.2 Agent Loop: Soft Checkpoint, Higher Cap & Context Compaction (`packages/chat/src/agent.ts`)

1. **Configurable Round Presets**:
   - **Fast**: `12` rounds
   - **Standard (default on device)**: `32` rounds (up from `16`)
   - **Deep**: `64` rounds
   - Server/public proxy mode retains a safe configurable server-side ceiling.
2. **Soft Wrap-Up Checkpoint (2 rounds before limit)**:
   - On `round === maxRounds - 2`, append a lightweight notice to the last tool receipt:
     `"[Budget notice: 2 tool rounds remaining. Finalize any drawing and summarize your findings cleanly, or explain what remains so the user can continue.]"`
   - If the model still wants more rounds at `maxRounds`, pause cleanly (`status: "paused_limit"`, **not** a red failure banner) and render a 1-click **"Continue (+16 rounds)"** button in the chat UI that resumes seamlessly from cached workspaces/results.
3. **Compact Context & Stale Tool-Output Folding**:
   - Shrink `Observed map context` by ~70%: emit a concise per-dataset summary (`name`, short `snapshot`, `bounds`, compact capability codes, `sourceRevision` short tag) instead of repeating verbose manifest metadata on every turn.
   - Preserve KV prefix caching (`SYSTEM_PROMPT` stays strictly static; compact context trails in the user message).
   - During deep turns (>8 rounds), keep the last 4 rounds' tool outputs intact while folding older oversized (>4 KB) raw tool outputs in history into compact `{ folded: true, tool, resultRef, summary }` receipts (only when approaching context budget, preserving prefix stability on short turns).

### 3.3 Tool Surface Consolidation (~51 → ~22 Orthogonal Tools) + Progressive Gating

Preserve **100% of GIS & data-science workbench capabilities** while collapsing redundant tools and gating post-load tools on Turn 0:

| Group | Consolidated Tools (v2) | Replaces (v1) | Turn-0 Gating |
|---|---|---|---|
| **Discovery & Search** | `search`, `boundary_search`, `boundary_lookup`, `place_geometry`, `inspect_location` *(upgraded `reverse`: nearest street + address + POI + building + containing admin boundaries in 1 call)*, `query_peaks`, `source_catalog` *(+ `digest_read`, `topology_query` in Phase 2)* | Same (retires `scene_find`, `scene_sketch`, `scene_read`, `scene_geometry`) | Capability-gated |
| **Data Loading** | `workspace_prepare` *(accepts optional `query` inline or returns `workspace`)*, `workspace_query`, `workspace_release`, `object_query` *(modes: `search` \| `get` \| `members`)* | `workspace_catalog` (in context), `workspace_prepare/query/result/release`, `object_search/get/members` | Core on Turn 0 (`release` gated on `hasWorkspaceState`) |
| **Inspect & Tabular Analysis** | `result_inspect` *(modes: `rows` \| `summary` \| `stats` \| `group` \| `feature` \| `check`)*, `result_transform` *(modes: `filter` \| `merge` \| `style`)* | `workspace_result`, `result_rows`, `result_summary`, `result_filter`, `result_merge`, `result_style`, `result_check`, `feature_inspect`, `analyze` | **Gated on `hasWorkspaceState`** |
| **Spatial Operations** | `spatial_op` *(action: `measure` \| `points` \| `buffer` \| `overlay` \| `clip` \| `hull` \| `nearest` \| `filter` \| `join` \| `grid` \| `bands` \| `shape`)*, `field_op` *(action: `create` \| `contours` \| `inspect` \| `release`)*, `street_pattern` | 12 `spatial_*` tools + 4 `field_*` tools + `street_pattern` | **Gated on `hasWorkspaceState`** (`street_pattern` gated on `hasSearch && hasFeatures`) |
| **Routing** | `route` *(supports 2+ waypoints & `draw: true`)*, `isochrone` | `route`, `route_waypoints`, `isochrone` | Gated on `hasRouting` |
| **Code, Charts & Recipes** | `run_code`, `chart_op` *(show/remove)*, `recipe_op` *(define/run)* | `run_code`, `chart_show/remove`, `recipe_define/run` | **Gated on `hasWorkspaceState \|\| hasSheets`** |
| **Map & Visual Interaction** | `map_draw` *(adds `fit?: boolean`, supports batch layers)*, `map_annotate` *(callout pins, numbered story stops, distance/bearing rulers without raw GeoJSON boilerplate)*, `map_camera` *(replaces `map_view`: `fit` result/layer/bounds, `fly_to(center, zoom)`, `overview`)*, `map_appearance` *(toggle base layers like buildings/roads/water/labels/coverage outlines or theme preset + `reset`)*, `map_style`, `map_undo`, `map_screenshot`, `map_export` *(emit downloadable GeoJSON / CSV / GPX card in chat)*, `map_context` | `map_draw`, `map_style`, `map_view`, `map_undo`, `map_screenshot`, `map_context` | `map_style`/`map_undo` gated on `hasLayers`; `map_export` gated on `hasWorkspaceState \|\| hasLayers` |
| **Attachments & Offline** | `spreadsheet_rows`, `image_op` *(register/trace/trace_color)*, `acquisition_op` *(catalog/plan/save/status)* | `spreadsheet_rows`, 3 `image_*`, 4 `acquisition_*` | Gated on `hasSheets` / `hasImages` / `hasAcquisition` |

**New AI ↔ Map Interaction Tools (v2)**:
1. **`map_camera`**: Direct camera control—`action: "fit"` (by `result`, `layer`, or `bounds`), `action: "fly_to"` (`center: [lon, lat]`, `zoom: number`), or `action: "overview"` (fit loaded maps/drawings). Eliminates needing a dummy drawing just to pan/zoom to a location.
2. **`map_annotate`**: Purpose-built map storytelling—place labeled callout pins (`kind: "pin"`), numbered sequence stops (`kind: "stops"`), or measured distance/bearing arrows (`kind: "ruler"`, auto-computing geodesic distance + compass bearing!) without hand-crafting GeoJSON.
3. **`map_appearance`**: Control the base map itself—toggle visibility of base display layers (`land`, `water`, `roads`, `railways`, `buildings`, `peaks`, `boundaries`, `labels`, `coverageOutlines`), switch theme (`"dark" | "light" | "system"`), or `reset: true`.
4. **`map_export`**: Generate an inline 1-click download card in chat (`format: "geojson" | "csv" | "gpx"`) from any cached `result` or drawn `layer` (e.g., export the Danube path as `.gpx` or cafe table as `.csv`).
5. **`inspect_location`** *(upgraded `reverse`)*: One-shot spatial inspection of any `[lon, lat]` point—returns nearest street + nearest address/POI/building + containing administrative boundaries in a single parallel call (built specifically for Drop-Pin-to-Chat).

**Shared Cross-Module Interface Contracts (Phase 1)**:
- `packages/routing/src/composition.ts`:
  ```ts
  export interface CompatibleRoutingSelection {
    composition?: RoutingComposition;
    selectedSources: { id: string; reader: AtlasReader }[];
    omittedSources: { id: string; snapshot: string; name: string }[];
    note?: string;
  }
  export function selectCompatibleRoutingGroup(
    sources: { id: string; reader: AtlasReader }[],
    queryPoints?: [number, number][],
  ): CompatibleRoutingSelection;
  ```
- `packages/chat/src/export-formats.ts`:
  ```ts
  export type ExportFormat = "geojson" | "csv" | "gpx";
  export interface ExportPayload {
    filename: string;
    mimeType: string;
    format: ExportFormat;
    content: string;
    bytes: number;
    featureCount: number;
  }
  export function serializeFeaturesForExport(
    collection: FeatureCollection,
    format: ExportFormat,
    title?: string,
  ): ExportPayload;
  ```
- `packages/chat/src/agent.ts`:
  - `export const ROUND_PRESETS = { fast: 12, standard: 32, deep: 64 } as const;`
  - `export const DEFAULT_MAX_ROUNDS = ROUND_PRESETS.standard;` (`32`)
  - `ChatState` adds `pausedAtLimit?: { roundsUsed: number; maxRounds: number }`
  - `AtlasAgentSession` adds `setMaxRounds(n: number)` and `continueTurn(extraRounds = 16): Promise<void>`

**Impact**: Turn 0 drops from **51 tools (`44.5 KB`)** to **~14–16 core tools (`~12 KB`)**—~70% smaller prompt baseline—while unlocking the full workbench automatically as soon as data, sheets, images, or layers exist.

**Actionable Error Hints**:
- `workspace_prepare` / `workspace_query`: if an unknown filter field like `"admin_level"` or `"highway"` is passed, return `"Invalid filter field 'admin_level'. OSM tags must be prefixed with 'tags.' (e.g. 'tags.admin_level')."`

### 3.4 QuickJS + WASM `run_code` Sandbox Upgrade (`packages/chat/src/sandbox.ts`)

1. **Unified Row Contract**: Every entry in `data.results[id].rows` is normalized to a consistent shape with **both** top-level fields (`id`, `name`, `family`, `kind`, `category`, `tags`, `heightMeters`, `geometry`) **and** `properties` (`{ name, kind, category, tags, ... }`), eliminating `cannot read property 'name' of undefined` errors between workspace results and GeoJSON results.
2. **Higher Default Timeout**: Bump browser/device QuickJS timeout from `5,000 ms` → `15,000 ms` (still instantly cancellable via Stop / `AbortSignal`).
3. **WASM-Accelerated `geo.*` Helpers inside QuickJS**:
   - Existing: `geo.area(geom)`, `geo.intersects(a, b)`
   - New (backed by Rust/WASM `packages/spatial` so heavy operations run in milliseconds instead of timing out in JS):
     - `geo.length(geom)` (geodesic metres for LineString/MultiLineString)
     - `geo.distance(a, b)` (metres between points or geometries)
     - `geo.bbox(geomOrFeatures)` (`[w, s, e, n]`)
     - `geo.contains(poly, geom)` / `geo.within(pointOrGeom, poly)` (fast bbox pre-check + WASM predicate)
     - `geo.stitch(lines, maxGapMeters?)` (chain oriented/unoriented OSM river/road/rail way segments into ordered contiguous polylines with gap diagnostics!)
     - `geo.simplify(geom, toleranceMeters)` (topology-preserving Douglas-Peucker for clean map drawings)

### 3.5 Smart Compatible Routing Group Selection (`packages/routing/src/composition.ts`, `apps/web/src/operations.ts`, `apps/web/src/chat/`)

- Keep `RoutingComposition` itself **strictly single-revision** (never mixing incompatible OSM graphs into one Dijkstra/MLD search).
- Add a helper `selectCompatibleRoutingGroup(sources, queryPoints?)`:
  - Partitions transport-capable readers by `graphIdentity(manifest)`.
  - If all share one identity → behaves identically to today.
  - If multiple revisions are checked (common once users combine multiple decentralized hosts):
    1. Prefer the highest-priority compatible group whose union bounds cover `queryPoints` (when routing a specific pair), else the largest / highest-priority compatible group.
    2. Return `{ composition, omittedSources, note }` so both the Route tab and Chat stay operational while explicitly disclosing omitted conflicting maps.
- Keep `OperationSession` / existing mixed-graph unit tests clean via explicit opt-in or separate strict vs automatic selection helper.

### 3.6 Streamlined Web Workbench Chat UI (`apps/web/src/chat/`)

Focused, practical workbench improvements without overbuilding consumer UI that belongs in Earthly:

1. **Decluttered Chat Sidebar**:
   - Move `"Run tools on server"` + server map picker, round preset (`Fast 12` / `Standard 32` / `Deep 64`), `Export JSON`, and read/token telemetry into a compact **Settings / Diagnostics popover** (`⚙`) in the chat header, giving the conversation and composer full vertical space.
   - Show an inline **"Continue (+16 rounds)"** button whenever a turn hits its soft round checkpoint.
2. **Direct Layer Interaction & Export**:
   - Click any AI-drawn feature directly on the map canvas (no hidden `Inspect` mode toggle required) to open a clean floating property/tag/provenance inspector card.
   - Per-layer controls in `Drawings`: visibility toggle (eye icon), fit-to-layer, remove, and **Export GeoJSON** (plus **Export CSV** for tabular/point layers).
3. **Richer Map-to-Chat Spatial Input**:
   - Upgrade `Reference area` into a compact spatial-context picker right beside the composer: **Drop pin** (`"Ask about this spot"`), **Draw rectangle**, **Draw polygon**, or **Pin visible area**—shown as a removable chip in the composer (`📍 48.208, 16.373 ×` or `⬠ Custom polygon ×`).

---

## 4. Phase 2 — New `.atlas` v4 `digest` & `topology` Data Families

Clean break from legacy `ai-scene` v1 (`atlas-water-scene`) and Vienna-specific `regional-scene`. Both new families are deterministic, canonical-z5-shard-compatible, Merkle-hashed `DataFamilyV4` families with disjoint block prefixes so existing Full Stack `.atlas` files can be amended in place or rebuilt cleanly.

### 4.1 Family 1: `digest` (Core Light Index — `blockPrefix: "digest/"`)

Included automatically in **Full Stack** and **Nav + Search** builds (~50–300 KB compressed per regional shard):

1. **`digest/summary`** (~5–20 KB JSON/zstd):
   - Per-family record counts (`roads`, `buildings`, `water`, `railways`, `land`, `boundaries`, `locations`, `objects`, `peaks`).
   - Top OSM tag-key/value histograms (e.g., top 30 values for `highway`, `waterway`, `railway`, `amenity`, `leisure`, `natural`, `building`, `tourism`, `boundary`, `admin_level`, `CEMT`, `boat`) + `%` coverage of `height`, `ele`, `population`, `addr:*`.
   - Dataset spatial extent, canonical z5 shard ID (if any), and OSM source revision.
2. **`digest/places`** (or paged `digest/places/0..k` for huge regions; ~50–250 KB compressed):
   - Compact gazetteer of **all** retained named settlements (`place=country|state|region|county|city|town|village|borough|suburb|district|quarter|hamlet`) and administrative boundaries (`boundary=administrative`):
     ```ts
     interface DigestPlace {
       id: string;                // "node/..." | "relation/..."
       name: string;
       aliases: string[];         // name:en, name:de, alt_name, etc.
       kind: "settlement" | "admin";
       category: string;          // "city" | "town" | "village" | "administrative" | ...
       adminLevel?: number;
       population?: number;
       coordinates: [number, number];
       bbox?: Bounds;
       parentAdminIds: string[];  // precomputed geometric containment hierarchy!
       relatedBoundaryId?: string;// links place node ("node/17328659" Wien) ↔ admin polygon ("relation/109166")!
       tags: Record<string, string>;
     }
     ```
   - **Instant wins**:
     - `search("Linz", tag: { key: "place", value: "city" })` and `search("Krems an der Donau")` resolve in **<20 ms / <150 KB** instead of **61 MB / 22 s**!
     - `AtlasGeocoder.search()` checks `digest/places` first for place queries and as the primary fast path for broad city queries (`Wien`, `Bratislava`, `München`, `Zürich`, `Linz`)—solving the `place=city` tag mismatch completely!
     - Precomputed `parentAdminIds` & `relatedBoundaryId` finally give both UI and AI real administrative hierarchy ("all cities in Bavaria", "which country is this point in?") with zero guessing.

### 4.2 Family 2: `topology` (Optional Composable Network Layer — `blockPrefix: "topology/"`)

Replaces `ai-scene` v1 (`atlas-water-scene`) and `regional-scene` cleanly. Toggled as **"Network topology (waterways, rail, major roads, bridges & islands)"** in Host Console (enabled by default in **Full Stack**, optional in custom builds):

1. **`topology/index`**: Directory of spatial/category corridor & landmark pages (`waterways`, `railways`, `highways`, `bridges`, `islands`).
2. **`topology/corridors/*`**: Pre-stitched named linear networks built at compile time from OSM ways & route/waterway relations:
   - **Waterways** (`waterway=river|canal`): stitched end-to-end by name/relation (`Donau`, `Inn`, `Rhein`, `March`), retaining total length, CEMT class / `boat` / `motorboat` / `ship` tag summaries, lock/weir/dam node counts & coordinates along the corridor, simplified overview geometry (~100 m tolerance for instant macro drawing), exact member OSM way IDs, and **shard-boundary seam endpoints** (`[lon, lat]` within 50 m of extract boundary) so multi-shard queries automatically chain `Danube NE + Alps NW` across the border in <10 ms!
   - **Railways** (`railway=rail`, named lines / route relations) & **Major Roads** (`highway=motorway|trunk`, named/ref routes like `A1`, `A8`, `E60`): stitched identically with length, ref, operator/electrified/lanes summaries, simplified geometry, member IDs, and seam endpoints.
3. **`topology/landmarks/*`**: Bridges & islands (subsuming legacy `ai-scene` v1 cleanly) with water-adjacency evidence, multi-map safe (no single-dataset restriction!).
4. **Chat Tools**:
   - `digest_read`: Read `digest/summary` and query `digest/places` across all selected maps (by name, category/adminLevel, `parentAdmin`, bounds, or population ranking).
   - `topology_query`: Find and stitch named waterways, rail lines, major roads, bridges, or islands across **all** selected maps, returning a directly drawable result reference (simplified overview or exact member way lookup).

### 4.3 Live Server Cleanup & Rollout (`192.168.0.179`)

Once Phase 2 compiler + `host-amend` support is built and tested:
1. Retire/remove the redundant Oct 6 `Vienna & Wachau v4` (`bc3b19127f47`) test build so all 4 Full Stack maps share one clean OSM revision (`6b5448d6e374`, `planet-261005.osm.pbf`).
2. Amend (or rebuild from cached PBFs) the 4 Full Stack maps (`Danube NE`, `Alps NW`, `Alps SW`, `Alps SE`) to include `digest` + `topology` and drop legacy `ai-scene` v1.
3. Update Host Console capability checkboxes & Full Stack preset to reflect `digest` + `topology`.

---

## 5. Implementation Roadmap & Acceptance Criteria

### Phase 1 (ChatEngine v2 + Tools + Sandbox + Smart Routing + Web Workbench)
- [ ] **1A — Headless `ChatEngine` & Agent Loop**: Lift orchestration/gating/context into `packages/chat/src/` behind `ChatHostAdapter`; raise default `maxRounds` to `32` (Fast 12 / Standard 32 / Deep 64); add 2-round soft wrap-up warning + `paused_limit` state + Continue resume; slim context & fold stale large tool outputs.
- [ ] **1B — Consolidated ~22 Tool Surface & Progressive Gating**: Merge overlapping tools (`object_query`, `result_inspect`, `result_transform`, `spatial_op`, `field_op`, `chart_op`, `recipe_op`, `image_op`, `acquisition_op`), gate post-load tools on Turn 0, add `fit: true` to `map_draw`, add actionable filter field error hints.
- [ ] **1C — QuickJS + WASM `run_code` Upgrade**: Unify row schema (`row.name` + `row.properties.name`), bump timeout to 15 s, add WASM `geo.length`, `geo.distance`, `geo.bbox`, `geo.within`, `geo.stitch`, `geo.simplify`.
- [ ] **1D — Smart Compatible Routing Group**: Auto-select compatible routing group when mixed revisions are mounted; disclose omitted maps transparently.
- [ ] **1E — Streamlined Web Chat UI**: Settings popover (server toggle, round preset, diagnostics, export), direct click-to-inspect + layer visibility/GeoJSON export, pin/polygon/rectangle spatial scope picker, inline Continue button.
- [ ] **Verification**: Re-run the exact Danube query ("Can I travel from Vienna to Germany via the Danube by boat? Draw me the path") and verify it finishes in **≤ 8 rounds** (down from 23), **< 150k tokens** (down from 1.01M), zero schema/timeout errors, and clean single-turn drawing. Hot-sync `dist/client/` live.

### Phase 2 (`.atlas` v4 `digest` + `topology` Families + Live Map Amendment)
- [ ] **2A — Format & Compiler**: Implement `digest` (`digest/summary`, `digest/places`) and `topology` (`topology/index`, `topology/corridors/*`, `topology/landmarks/*`) builders, validators, readers, and v4 Merkle family integration; remove legacy `ai-scene` v1 and `regional-scene`.
- [ ] **2B — Geocoder, Chat Tools & Host Console**: Wire `digest/places` into `AtlasGeocoder` (fast place & broad-city lookup); add `digest_read` + `topology_query` tools to `packages/chat`; update Host Console capability cards/presets & `host-amend`.
- [ ] **2C — Live Amendment on `192.168.0.179`**: Remove legacy `Vienna & Wachau v4`, amend the 4 Full Stack maps (`Danube NE`, `Alps NW`, `Alps SW`, `Alps SE`) with `digest` + `topology`, republish native FIPS + HTTPS, and verify the Danube query completes in **≤ 4 rounds** and **< 500 KB**!
