# ATLAS v4 Architecture & Wire Format Specification

Status: **Accepted design spec (2026-12-07)** — target architecture for `.atlas` v4, replacing v3 flat-file Hashtree chunking and coarse 8-class `TIL2` display tiles while preserving **full dual-read compatibility with `.atlas` v3** (`TIL1`/`TIL2`, `RCL2`–`RCL4`, `MLD1`, `PST3`, `ai-scene`, `features/*`, `objects`, and `raster/*`).

All binary integers are little-endian unless stated otherwise. All digests are lowercase hex SHA-256 (32 raw bytes on the binary wire).

---

## 1. Design Summary & Core Decisions

This spec captures the architectural alignment for `.atlas` in a **FIPS-first, multi-hoster world** while preserving zero-config static HTTPS serving and strong client privacy:

| Area | Decision | Key Consequence |
| --- | --- | --- |
| **Container & Merkle** | Single self-contained immutable file; **family-rooted, block-aligned Merkle trees** (`v4`) | Zero 64 KiB Hashtree overfetch (~2.8× wire savings); cross-subset peer striping (`display-only` + `full-stack` hosters share identical `tile/*` roots); cache-preserving amendments; static HTTPS `206 Range` unaffected. |
| **Compression & Privacy** | **`zstd`** block & index compression + **`4×4` fine-zoom `TPK1` tile-packs** (`z14–16`) | ~20–30% smaller than gzip, 3–4× faster decode; ~16× fewer directory entries; blurs fine-zoom location requests to a ~2.5 km patch and pairs with multi-hoster striping. |
| **Display Geometry** | **Rich typed `TIL3` + `zstd`** (~32 visual subclasses, road/trail/bridge flags, optional per-tile names/refs) | Full topo/Apple/OpenFreeMap-grade cartography (forests, glaciers, highway hierarchy, bridges/tunnels, alpine SAC grades, road shields) at ~`5.5–7 GiB` for DACH (near `TIL2`'s `5.25 GiB`). |
| **New Optional Families** | **`DEM1`** (GLO-30 terrain), **`POI1`** (rich tags + Wikidata/Wikipedia), **WebP/AVIF COG rasters**, **`GTF1`** (public transit) | Every family is optional, independently rooted, and dynamically servable by hosters. Live/community overlays stay **outside** `.atlas` as GeoJSON over Nostr. |
| **World Partitioning** | **Canonical deterministic `z5` grid shards** (`z5/<x>/<y>`) + optional custom polygons | Any two independent builders produce identical family Merkle roots for `(cell, snapshot, family)`; Europe/Planet buildable on a mini-PC (`<50 GiB` peak scratch per shard) instead of a 1–3 TiB monolith. |
| **Compiler Pipeline** | Keep **`osm-source` SQLite** (`zstd` blobs + immediate routing-scratch cleanup) + standalone non-OSM builders | Preserves battle-tested multipolygon assembly & resumable `.osm-preparation` cache while decoupling `dem-import`, `gtfs-import`, and `raster-cog-import`. |
| **FIPS Trust & Discovery** | **Trusted signed root manifests** (authority) + **trustless peer striping** (bandwidth) | Clients verify roots against trusted publisher manifests, then stripe verified blocks from *any* FIPS peer announcing those roots — BitTorrent-style swarm scaling without trusting strangers. |
| **Updates & Hoster Storage** | **Plain immutable `.atlas` files** + **Merkle delta-sync** for mirrors + **`sha256`-keyed client caches** | Static HTTPS/CDN/rsync stays trivial; mirroring hosters and mobile clients automatically reuse ~85–95% of unchanged blocks across monthly OSM updates (and 100% for static `DEM1`/imagery). |

---

## 2. Physical Container Layout (`ATLAS001` Version 4)

The physical file remains a **single-pass, append-footer archive** compatible with static HTTPS `206 Range` servers, CDNs, S3, and local `Blob.slice` reads:

```text
[32-byte header]
[payload blocks (zstd / gzip / raw)]
[family directory pages (also Merkle leaf/branch nodes)]
[compressed root index footer]
```

### 2.1 Fixed 32-Byte Header

| Offset | Type | Meaning |
| --- | --- | --- |
| `0` | 8 bytes | ASCII `ATLAS001` |
| `8` | `u32` | Wire version: **`4`** (readers MUST continue reading version `3`) |
| `12` | `u32` | Flags: `bit 0 = HEADER_FLAG_GZIP_INDEX`, `bit 1 = HEADER_FLAG_ZSTD_INDEX` (mutually exclusive; v4 writers default to `bit 1`) |
| `16` | `u64` | `indexOffset`: byte offset of the compressed root index footer |
| `24` | `u64` | `fileLength`: exact total archive length in bytes (must fit safe JS integer `<= 2^53 - 1`) |

Unknown flag bits, versions other than `3` or `4`, truncated footers, overlapping ranges, out-of-bounds offsets, or decoded root footers exceeding `MAX_METADATA` (`64 MiB`) MUST fail explicitly.

### 2.2 Root Index Footer

The root footer decodes to `{ manifest, families, blocks, pages }`:

- **`manifest`**: Archive metadata (`name`, `bounds`, `shard` if canonical `z5`, `source`, `capabilities`, `tileLayers`, `transport`, `rasters`, `dem`, `transit`, `knowledge`, `snapshot`).
- **`families`**: Authoritative array of `DataFamilyV4` descriptors (extending [families.ts](file:///Users/schlaus/workspace/geo-format/packages/format/src/families.ts)). Each descriptor carries its **deterministic content root** (`merkleRoot`) and **file-local directory root** (`directoryRoot`):

```ts
export interface DataFamilyV4 extends DataFamily {
  /** Deterministic SHA-256 Merkle root of logical keys + payload hashes ONLY
   *  (independent of file byte offsets, archive name, or sibling families). */
  merkleRoot: string;
  /** Exact stored payload byte total and block count for this family. */
  bytes: number;
  blockCount: number;
  /** Optional FIPS/directory root blob hash (compressed FamilyDirNode) for
   *  direct block-aligned Merkle traversal over FIPS port 39020. */
  directoryRootHash: string;
  directoryRootOffset: number;
  directoryRootLength: number;
  directoryRootCodec: "zstd" | "gzip";
  /** Optional pack granularity for spatial tile families (e.g. { minZoom: 14, packSize: 4 }). */
  tilePack?: { minZoom: number; packSize: 4 | 8 };
}
```

- **`blocks` & `pages`**: Preserved for fast single-round-trip HTTPS range discovery and backward compatibility with existing `AtlasReader` spatial directory paging. Every page descriptor also carries `hash` (SHA-256 of the compressed page bytes) and `merkleHash` (content-only Merkle digest of the page's sorted entries, excluding file offsets).

---

## 3. Family-Rooted, Block-Aligned Merkle Trees & FIPS Delivery

### 3.1 Separating Logical Content Identity from File Byte Offsets

In `.atlas` v3, adding a family or rebuilding an archive shifted byte offsets and changed the file-wide Hashtree root, breaking cross-hoster striping and client caches.

In `.atlas` v4, **every family has two clean, complementary representations**:

1. **Content Merkle Tree (`merkleRoot` — offset-independent, deterministic across hosters):**
   - **Leaf digest** for each block in a family (sorted lexicographically by `key`):
     ```text
     leafHash = SHA256("atlas-v4-leaf\0" || key_utf8 || "\0" || codec_u8 || rawLength_u64le || storedLength_u64le || payloadHash_32B)
     ```
     Where `payloadHash_32B` is `SHA256(storedBytes)` — the exact compressed bytes stored on disk and served over FIPS `V3_MSG_GET` / HTTPS `206 Range`.
   - **Page / Branch digest** (matching the 32×32 spatial directory pages or 256-entry sorted non-spatial pages):
     ```text
     pageContentHash = SHA256("atlas-v4-page\0" || prefix_utf8 || "\0" || leafHash_0 || ... || leafHash_k)
     ```
   - **Family Root (`merkleRoot`)**:
     ```text
     merkleRoot = SHA256("atlas-v4-family\0" || familyId_utf8 || "\0" || schemaId_utf8 || "@" || schemaVersion || "\0" || pageContentHash_0 || ... || pageContentHash_n)
     ```
   - Because `offset` is **excluded** from `leafHash`, `pageContentHash`, and `merkleRoot`, two completely different `.atlas` files (e.g., Hoster A's `6 GiB` display-only shard and Hoster B's `36 GiB` full-stack shard, or an amended archive that added `DEM1`) produce the **exact same `merkleRoot` and exact same `payloadHash_32B`** for every shared family!

2. **Wire-Transferable Merkle Directory Blobs (`directoryRootHash` — directly fetchable over FIPS port `39020`):**
   - Each family stores compact, offset-free **Merkle Directory Blobs** (`FAM1` root node + `PAG1` leaf directory pages, `zstd`-compressed) right inside the archive's directory-page region!
   - A `PAG1` blob maps sorted `key -> { payloadHash_32B, storedLength, rawLength, codec, features, z, x, y }` **without file offsets**, so its SHA-256 hash (`pageBlobHash`) is **also 100% deterministic across hosters**!
   - A `FAM1` root blob lists sorted `{ pageKey, bounds/z/px/py, pageBlobHash, pageBlobLength, blockCount }` — so `SHA256(FAM1_bytes)` IS the canonical wire root!
   - *(Note: HTTPS range offsets live in a tiny companion offset table `OFF1` or the file footer `pages[]`, never polluting `FAM1`/`PAG1` hashes.)*

### 3.2 Zero-Change FIPS v3 Datagram Integration (Port `39020`)

The native FIPS v3 Datagram server ([datagram_v3.rs](file:///Users/schlaus/workspace/geo-format/apps/android/native/src/datagram_v3.rs)) **already requests blobs by 32-byte `SHA-256` (`V3_MSG_GET`)**:

- **No 64 KiB Hashtree re-chunking:** `atlas-peer` indexes each `.atlas` v4 file directly into an in-memory/mmap lookup map `sha256 -> (fileId, offset, length)` covering `FAM1` roots, `PAG1` pages, and payload blocks. No separate Hashtree SQLite database is required for v4 archives.
- **Zero overfetch:** Fetching a `6 KiB` `TIL3` tile or `38 KiB` `TPK1` `4×4` tile pack requests **exact compressed block bytes** — eliminating the ~2.8× overfetch measured with 64 KiB Hashtree chunks ([HASHTREE.md](file:///Users/schlaus/workspace/geo-format/docs/HASHTREE.md#L63-L80)).
- **Single-pass verification:** Every `V3_MSG_GET` response is verified against its expected 32-byte `SHA-256` before entering the client cache.
- **Legacy v3 coexistence:** `atlas-peer` continues serving existing `.atlas` v3 archives via Hashtree alongside `.atlas` v4 block-hash serving on the same port `39020`.

### 3.3 HTTPS & Privacy Invariants

- **Static HTTPS unchanged:** HTTP clients read bytes `0..31`, fetch the compressed footer `[indexOffset, fileLength)`, resolve `(offset, length, hash)` from the footer/offset pages, and issue standard coalesced `206 Range` requests. Any plain static file server (Nginx, Caddy, S3, CDN) works out of the box.
- **Client privacy strengthened:**
  1. **Spatial tile-packs (`TPK1`, Section 4.4):** At fine zooms (`z14–16`), `4×4` adjacent tiles are packed into one compressed block (`~25–64 KiB`), blurring fine-zoom fetches to a ~2.5 km neighborhood instead of leaking an exact 600 m tile.
  2. **Multi-hoster striping:** Because partial and full hosters share identical `FAM1`/`PAG1`/block hashes, clients stripe requests across multiple FIPS peers so no single hoster observes the full viewport or route.
- **Content-addressed client cache:** Clients key persisted LRU entries by `payloadHash` (32-byte SHA-256) rather than `(snapshotId, key)`. When a monthly OSM revision publishes a new `FAM1` root, **~85–95% of unchanged blocks remain valid cache hits with zero network transfer**.

---

## 4. Rich Display Codec (`TIL3` + `zstd`) & `TPK1` Tile-Packs

### 4.1 Goals

`TIL2` stripped OSM features down to 8 coarse integer classes (`0..7`) with zero subtypes, z-layering, bridge/tunnel flags, or inline labels. `TIL3` upgrades cartography to full topographic / navigation quality while keeping fast flat binary decoding for both WebGL2/WASM and Rust/MapLibre (`til3_mvt`) — and uses **`zstd`** (level 6 default) so wire size stays near `TIL2` (`~5.5–7 GiB` for DACH).

### 4.2 `TIL3` Binary Wire Layout

```text
magic:            4 bytes ASCII "TIL3"
flags:            u16  (bit 0 = HAS_STRINGS, bit 1 = HAS_ELEVATION_I16)
feature_count:    u32
string_count:     u32  (present iff HAS_STRINGS; UTF-8 length-prefixed u16 strings)

repeat feature_count times:
  layer_class:    u8   (0 land, 1 water, 2 buildings, 3 roads, 4 paths, 5 rail, 6 peaks, 7 boundary)
  subclass:       u8   (see Section 4.3 enum table; 0 = generic/fallback)
  geometry:       u8   (1 point, 2 line, 3 polygon)
  attr_flags:     u16  (bitfield: bridge, tunnel, oneway, reversed, surface, lit, intermittent, area)
  z_layer:        i8   (OSM layer clamped to [-5, +5], default 0 for clean bridge/tunnel z-ordering)
  grade_rank:     u8   (roads: speed/lanes hint; paths: SAC 1..6 / MTB grade; peaks/places: prominence rank)
  part_count:     u16
  if HAS_STRINGS:
    name_idx:     u32  (0 = none, 1..N = index into tile string table)
    ref_idx:      u32  (0 = none, 1..N = highway/route shield ref, e.g. "A1", "B1", "E60")
  if layer_class == 2 (buildings):
    height_dm:    i16  (decimeters, -1 = unknown; halves storage vs f32 while keeping 0.1 m precision)
    min_h_dm:     i16  (decimeters above ground, 0 = ground)
    h_source:     u8   (bits 0–1 top provenance, bits 2–3 base provenance)
  if layer_class == 6 (peaks) and HAS_ELEVATION_I16:
    ele_m:        i16  (meters ASL, -32768 = unknown)
  repeat part_count times:
    point_count:  u32
    first_x:      u16  (tile space [0, 65535])
    first_y:      u16
    deltas:       (point_count - 1) × (zigzag LEB128 dx, zigzag LEB128 dy)
```

*(Note: Zigzag delta-varint coordinates inside `TIL3` reduce uncompressed geometry bytes ~40–50% before `zstd`, offsetting the added `subclass`/`flags`/string table cleanly.)*

### 4.3 `TIL3` Subclass Enum Table (v1)

| `layer_class` | Subclasses (`u8`) |
| --- | --- |
| `0` (`land`) | `1` forest/wood, `2` park/garden, `3` grass/meadow, `4` farmland/orchard, `5` residential, `6` commercial/retail, `7` industrial, `8` rock/scree/bare, `9` glacier/snow, `10` sand/beach, `11` wetland/marsh, `12` cemetery, `13` military/restricted, `14` aerodrome, `15` leisure/pitch |
| `1` (`water`) | `1` ocean/sea, `2` lake/reservoir, `3` riverbank/polygon, `4` river (line), `5` stream/canal (line), `6` dock/basin, `7` swimming/pool |
| `2` (`buildings`) | `1` residential, `2` commercial/civic, `3` industrial, `4` religious/historic, `5` alpine_hut/shelter, `6` station/transport, `7` roof/canopy |
| `3` (`roads`) | `1` motorway, `2` trunk, `3` primary, `4` secondary, `5` tertiary, `6` residential/unclassified, `7` service/living_street, `8` motorway_link/ramp, `9` ferry |
| `4` (`paths`) | `1` cycleway, `2` footway/pedestrian, `3` track (paved/grade1–2), `4` track (unpaved/grade3–5), `5` path/hiking (T1–T2), `6` alpine_path (T3–T6 / via_ferrata), `7` steps, `8` piste/ski |
| `5` (`rail`) | `1` main_rail, `2` light_rail/tram, `3` subway, `4` funicular/cable_car/gondola, `5` chair_lift/drag_lift, `6` yard/service |
| `6` (`peaks`) | `1` peak, `2` volcano, `3` saddle/pass, `4` viewpoint, `5` alpine_hut_point |
| `7` (`boundary`) | `1` admin_2 (country), `2` admin_4 (state/region), `3` admin_6 (district), `4` admin_8 (municipality), `5` protected_area/national_park |

**`attr_flags` (`u16`):**
- `bit 0`: `IS_BRIDGE`
- `bit 1`: `IS_TUNNEL`
- `bit 2`: `IS_ONEWAY`
- `bit 3`: `IS_REVERSED_ONEWAY`
- `bit 4`: `IS_UNPAVED`
- `bit 5`: `IS_PAVED`
- `bit 6`: `IS_LIT`
- `bit 7`: `IS_INTERMITTENT`
- `bit 8`: `IS_TOLL`
- `bit 9`: `IS_ACCESS_RESTRICTED`

**Decoder caps:** Same safety invariants as `TIL2` (max 500,000 features, 3,000,000 points, max 65,536 strings, strict trailing-byte rejection).

### 4.4 `TPK1` Spatial Tile-Packs (`4×4` Fine-Zoom Blocks)

At `z0–13`, individual tiles (`tile/<layer>/<z>/<x>/<y>`) remain individual blocks. At `z14–16`, `tile/<layer>` families MAY pack each `4×4` tile square (`px = floor(x / 4)`, `py = floor(y / 4)`) into a single `zstd`-compressed **`TPK1`** block keyed `tile/<layer>/<z>/p/<px>/<py>`:

```text
magic:         4 bytes ASCII "TPK1"
pack_size:     u8   (4 -> up to 16 tiles; 8 -> up to 64 tiles)
presence_mask: u16  (bit i = tile (dy*4 + dx) present; u64 if pack_size == 8)
lengths:       popcount(presence_mask) × u32 (uncompressed TIL3 byte length of each present tile)
payloads:      concatenated TIL3 payloads in row-major order
```

**Benefits:**
- Compressing 16 adjacent `z16` tiles in one `zstd` stream improves compression ~15–25% (shared strings & coordinate patterns).
- Reduces directory block count at `z14–16` by **~12–16×** (shrinking DACH's `7.7M` tile blocks to `<650k` blocks!).
- Eliminates tiny 1–3 KiB FIPS datagram chatter and improves location privacy (coarsens fine fetches to a ~2.5 km square).

---

## 5. New Optional Dynamic Data Families

Every new family follows the exact `DataFamilyV4` contract: **optional**, **independently Merkle-rooted**, **dynamically servable** per hoster, and **never required** by clients that don't enable it.

### 5.1 Numeric Terrain (`dem:glo30` — `DEM1` Codec)

- **Source:** Copernicus GLO-30 (30 m DSM, public AWS open data), plus future regional high-res 1–10 m LiDAR DEMs (`dem:lidar-10m`, etc.).
- **Keying:** `dem/<id>/<z>/<x>/<y>` (e.g., `z0–12` for 30 m; `256×256` grid with **1-pixel overlap border** → `258×258` samples so client hillshade & marching-squares contours have zero tile seams!).
- **`DEM1` binary layout (`zstd`-compressed):**
  ```text
  magic:         4 bytes ASCII "DEM1"
  width, height: u16, u16 (258, 258)
  scale_mm:      u16      (vertical quantization step in mm; default 100 = 0.1 m, or 1000 = 1 m for low zoom)
  offset_m:      i16      (base elevation in meters)
  nodata_val:    i16      (sentinel, e.g. -32768)
  samples:       width × height zigzag-encoded 2D Paeth/linear prediction residuals (i16 LE, compressed by zstd)
  ```
- **Estimated size:** DACH `~1.5–2.5 GiB`, Europe `~15–20 GiB`, Planet `~55–80 GiB`.
- **Unlocks:** Client GPU 3D terrain mesh, live dynamic hillshade & contours, elevation click/route profiles, slope-angle overlays, viewshed, and **elevation-aware `RCL4` walking/cycling cost profiles** (optional build-time join). Built once; rarely changes.

### 5.2 Rich POI Metadata & Offline Knowledge (`poi-meta`, `knowledge` — `POI1`)

- **Keying:** `poi/12/<x>/<y>` (spatially paged `z12` cells, `zstd`-compressed) + optional `knowledge/10/<x>/<y>` for Wikidata/Wikipedia abstracts keyed by `wikidata` Q-ID.
- **Contents:** Structured non-rendering attributes excluded from `TIL3`: `opening_hours`, `website`, `phone`, `email`, `cuisine`, `wheelchair`, `beds`/`capacity` (alpine huts), `drinking_water`, `fee`, `wikipedia`/`wikidata`, plus concise 1–3 sentence multilingual summaries.
- **Estimated size:** DACH `~150–400 MiB`, Planet `~3–6 GiB`.
- **Unlocks:** Instant offline detail sheets on tap + semantic AI chat queries without downloading the `12 GiB` raw `objects` family.

### 5.3 Modern Raster Imagery (`raster:*` — WebP / AVIF + GeoTIFF/COG Pipeline)

- Extends existing `raster/<id>/<z>/<x>/<y>` ([AMENDMENTS-AND-RASTER.md](file:///Users/schlaus/workspace/geo-format/docs/AMENDMENTS-AND-RASTER.md)) to permit `encoding: "webp"` and `"avif"` (35–50% smaller than PNG/JPEG over FIPS) alongside PNG/JPEG.
- Adds a standalone **`raster-cog-import`** CLI/host builder supporting Cloud-Optimized GeoTIFFs (e.g., Sentinel-2 Cloudless 10 m `z0–13` — only **`~600–900 MiB` for all of DACH** — and regional aerial orthophotos).

### 5.4 Public Transit (`transit:gtfs` — `GTF1`)

- **Keying:** `transit/<feed-or-cell>/index`, `transit/<feed-or-cell>/stops/12/<x>/<y>`, `transit/<feed-or-cell>/routes`, `transit/<feed-or-cell>/schedules/<service-bucket>` (`zstd`-compressed binary arrays designed for zero-copy **RAPTOR** timetable routing).
- **Estimated size:** DACH `~50–150 MiB`, Europe `~0.5–1 GiB`.
- **Cadence:** Because schedules expire every 2–12 weeks, `transit:gtfs` declares `validFrom`/`validUntil` in its `DataFamilyV4` metadata and rotates as a standalone lightweight family root without touching OSM or `DEM1` roots.

### 5.5 Out of Scope for Immutable `.atlas`: Live & Community Overlays

Trail closures, roadwork, live reviews, personal bookmarks, and community POIs are **intentionally excluded** from immutable `.atlas` files and delivered as signed **GeoJSON over Nostr** layered dynamically by the client.

---

## 6. Canonical Deterministic `z5` Grid Shards & Compiler Pipeline

### 6.1 Canonical Grid Identity

To enable independent builders to produce identical family roots (and compile continents/Planet on ordinary mini-PCs), Atlas defines canonical Mercator grid shards at **`z5`** (`32 × 32 = 1,024` global cells; ~`250–300` inhabited land cells; Europe ≈ `12–16` cells; typical dense European cell ≈ `0.5–2.5 GiB` PBF):

- **Canonical Shard ID:** `z5/<x>/<y>` (e.g., `z5/17/11` covers Eastern Austria / Vienna / Western Slovakia / Hungary).
- **Canonical Snapshot Pin:** Monthly (or weekly) pinned planet digest (`planet-YYYY-MM-01.osm.pbf` SHA-256).
- **Border Continuity:**
  - `tile/*`: Exact Web Mercator grid alignment — `z5/<x>/<y>` cleanly partitions every `z >= 5` tile with **zero border overlap**! (`z0–4` global overview tiles live in the tiny `Compact World` base archive.)
  - `routing/*`: Standard `paddingCells: 1` at `z14` (`RCL4` OSM way-segment identity) — cross-shard routing federation works seamlessly across `z5` boundaries.
  - `dem/*`, `raster/*`, `poi/*`: Aligned cleanly to `z5/<x>/<y>` tile boundaries (with 1-pixel DEM sample overlap).
- **Custom Polygons Retained:** Ad-hoc/private custom polygons remain fully supported (emitting `shard: undefined` in the manifest); they simply don't share canonical `z5` roots unless composed from canonical shards.

### 6.2 Determinism Rules (Required for Cross-Builder Root Matching)

For any canonical `(shard, sourceSha256, familyId, builderSchemaVersion)`:
1. **No wall-clock timestamps, random UUIDs, hostnames, or local paths** inside `FAM1`/`PAG1` blobs or payload blocks. (Host-specific `createdAt`, `name`, or local paths live ONLY in the outer archive `manifest`, never hashed into `merkleRoot`.)
2. **Strict canonical ordering:** Features within a `TIL3` tile sorted by `(layer_class, subclass, osm_id)`; keys within `PAG1` sorted by UTF-8 codepoint order; JSON metadata serialized with sorted keys.
3. **Pinned codec parameters:** Fixed `zstd` compression level (`6`), fixed dictionary/no-dict setting, fixed floating-point quantization (`u16` tile coords, `i16` decimeter heights, `f32` routing costs).

### 6.3 Preparation Pipeline Architecture

Because each `z5` shard is bounded (`~0.5–2.5 GiB` PBF instead of `37–89 GiB`), we **keep the proven `osm-source` SQLite hub** with targeted improvements:

1. **OSM Pipeline (`source-store` + native Rust stages):**
   - Retain `osm-source` SQLite (`atlas-source-sqlite-v5`) for OSM-derived families (`TIL3`, labels, `PST3` search, `POI1`, `features/*`, optional `objects`), preserving battle-tested multipolygon assembly and resumable `.osm-preparation` caching.
   - Switch SQLite internal blobs from `gzip` to `zstd` (~25% smaller, faster I/O).
   - **Early scratch reclamation:** Delete `routing-v4.sqlite` + `routing-v4-coordinates.bin` immediately after `transport` verifies (~20% lower peak scratch).
   - Per-shard peak disk drops from `153 GiB` (DACH monolith) to **`~10–45 GiB` per `z5` shard** — making Europe/Planet compilation viable on a standard 250 GB NVMe mini-PC (one shard at a time, or distributed across community builders).
2. **Independent Non-OSM Builders:**
   - `dem-import`: Copernicus GLO-30 GeoTIFF → `DEM1` family sub-archive.
   - `gtfs-import`: GTFS zip feed(s) → `GTF1` family sub-archive.
   - `raster-cog-import`: GeoTIFF/COG → WebP/AVIF `raster/*` family sub-archive.
   - `poi-knowledge-import`: OSM tags + optional Wikidata dump → `POI1` family sub-archive.
3. **Plain Immutable Storage + Merkle Delta-Sync:**
   - Hosters keep plain immutable `.atlas` files on disk (one per shard, or separate static `DEM1`/imagery `.atlas` files).
   - When mirroring a new monthly revision over FIPS, a hoster compares its previous `FAM1`/`PAG1` trees against the new revision, copies the ~85–95% unchanged blocks locally, fetches only the ~5–15% changed blocks over FIPS, and writes the new immutable `.atlas` file atomically.

---

## 7. Trusted Root Manifests & Trustless FIPS Striping

To scale residential self-hosting into a fast, resilient global mesh without trusting strangers, discovery cleanly separates **Authority** from **Bandwidth**:

```mermaid
flowchart LR
  Curator["Trusted Publisher(s)<br/>(Signed Root Manifest)"] -->|"kind:30065<br/>(cell, family) -> merkleRoot"| Client["Earthly / Web Client"]
  PeerA["Residential Peer A<br/>(display + routing)"] -->|"Announces merkleRoots<br/>(untrusted bandwidth)"| Client
  PeerB["Residential Peer B<br/>(full-stack)"] -->|"Announces merkleRoots"| Client
  PeerC["Residential Peer C<br/>(DEM1 + GTFS)"] -->|"Announces merkleRoots"| Client
  Client -->|"V3_MSG_GET(sha256)<br/>Striped & SHA-256 Verified"| PeerA
  Client -->|"V3_MSG_GET(sha256)"| PeerB
  Client -->|"V3_MSG_GET(sha256)"| PeerC
```

1. **Authority — Signed Snapshot Root Manifest (proposed Nostr `kind:30065`, replaceable by `d=atlas-manifest/<collection>/<revision>`):**
   - Signed by any publisher the user explicitly trusts (official Earthly/Atlas release key, user's own hoster, or Nostr Web-of-Trust curator).
   - Contains `{ version: 4, revision: "2026-11", baseWorldRoot, shards: { "z5/17/11": { "tile:roads": "<merkleRoot>", "routing:driving": "<merkleRoot>", "dem:glo30": "<merkleRoot>", ... } } }`.
2. **Bandwidth — Peer Availability Announcements (existing `kind:30064` + FIPS `V3_MSG_CATALOG_REQ`):**
   - Any residential FIPS hoster advertises the list of `merkleRoot` (and `directoryRootHash`) digests it currently serves.
   - Because every `FAM1`, `PAG1`, and payload block is cryptographically verified against the trusted `merkleRoot`, the client **safely stripes requests across untrusted peers** and automatically fails over when a residential hoster goes offline.
3. **Viewport Auto-Mounting:**
   - Clients keep `Compact World (z0–6)` mounted permanently (`~150–400 MiB`).
   - As the user pans/zooms past `z6` or plans a route, the client automatically resolves intersecting `z5/<x>/<y>` cells from the active manifest and pulls only the enabled families from available FIPS peers (or HTTPS fallback when permitted).

### 7.4 Monthly Canonical PBF Snapshot Announcements (`kind:30066`)

Trustless FIPS striping across independent builders requires every builder to start from the **exact same immutable OSM Planet PBF digest** and **pinned compiler settings** (§6.2). To coordinate this input basecase without central build infrastructure, curators publish signed **Monthly Canonical PBF Snapshot Announcements** as Nostr parameterized replaceable events (**`kind:30066`**), sitting upstream of `kind:30065` and `kind:30064`:

| Nostr Kind | Role | Replaceable `d` Tag | Purpose |
| --- | --- | --- | --- |
| **`kind:30066`** | **Input Basecase** | `atlas-snapshot/<collection>/<revision>` | Pins the monthly immutable Planet PBF `sha256` (+ optional Ocean `sha256` & compiler settings) so independent builders converge on identical v4 Merkle roots. |
| **`kind:30065`** | **Trusted Output Roots** | `atlas-manifest/<collection>/<revision>` | Pins verified `(z5/<x>/<y>, familyId) -> merkleRoot + directoryRootHash` outputs. |
| **`kind:30064`** | **Peer Availability** | Map offer ID | Advertises served `family-root` digests and FIPS/HTTPS endpoints for untrusted bandwidth striping. |

- **Canonical Tags (`kind:30066`):** `["d", "atlas-snapshot/<collection>/<revision>"]` (`revision` formatted `YYYY-MM` or `YYYY-MM-DD`), `["v", "4"]`, `["collection", "<collection>"]`, `["revision", "<revision>"]`, `["planet-sha256", "<64-hex>"]`, optional `["ocean-sha256", "<64-hex>"]`, `["t", "atlas-snapshot"]`, and `["t", "atlas-v4"]`.
- **Canonical Content JSON (sorted keys, BIP-340 Schnorr signed):**
  ```json
  {
    "collection": "atlas-planet",
    "compiler": {
      "formatVersion": 4,
      "tileCodec": "TIL3",
      "tilePackMinZoom": 14,
      "tilePackSize": 4,
      "zstdLevel": 6
    },
    "ocean": { "bytes": 820000000, "sha256": "<64-hex>", "url": "https://..." },
    "planet": {
      "bytes": 86000000000,
      "mirrors": ["https://..."],
      "osmTimestamp": "2026-12-01T00:00:00Z",
      "sha256": "<64-hex>",
      "sourceLabel": "OSM Planet 2026-12-01",
      "url": "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf"
    },
    "publishedAt": "2026-12-01T06:00:00Z",
    "revision": "2026-12",
    "version": 4
  }
  ```
- **Three-Tier Builder Compatibility Model:**
  1. **`canonical-monthly`**: Local build source `sha256` matches the active `kind:30066` pin (`crossBuilderDeterministic: true`, `visualComposable: true`) — independent builders emit identical `merkleRoot` and `FAM1`/`PAG1` digests for shared `z5` shards.
  2. **`regional-extract`**: Local build uses a regional extract (e.g., Geofabrik) or older PBF while a monthly pin is active (`crossBuilderDeterministic: false`, `visualComposable: true`) — shards remain visually composable on the `z5` grid, but Merkle roots and shard-border features differ from canonical builders.
  3. **`unpinned`**: No monthly canonical pin is active (or no PBF source hash is attached) — visually composable without cross-builder Merkle pinning.
- **Default Basecase Preference:** When a host pins a verified `kind:30066` announcement and the pinned Planet PBF is cached locally, shard batch planning prefers that cached canonical PBF automatically whenever an explicit snapshot is omitted.

---

## 8. Phased Implementation Roadmap

All milestones maintain **strict dual-read compatibility** with existing `.atlas` v3 archives (including current DACH and Austrian maps) so nothing breaks during rollout.

### Slice 1 — `.atlas` v4 Container, Family Merkle, `TIL3` + `zstd` & `TPK1` *(Next)*
- Implement `ATLAS001` v4 reader/writer (`packages/format/`) with dual `v3`/`v4` read support and `zstd` block/footer codecs.
- Emit deterministic `FAM1`/`PAG1` Merkle blobs + `merkleRoot` per family and switch client caches to `sha256`-keyed LRU.
- Implement `TIL3` + `TPK1` (`4×4` at `z14–16`) in `crates/osm-import/src/tiler.rs`, WebGL2 worker, and Earthly `til3_mvt` bridge (retaining `TIL2` decode).
- Update `atlas-peer` (`datagram_v3.rs` port `39020`) to index and serve `.atlas` v4 `FAM1`/`PAG1`/payload blocks directly by `sha256` alongside v3 Hashtree archives.
- Delete `routing-v4.sqlite` scratch immediately after `transport` verification.

### Slice 2 — Canonical `z5` Shards, Root Manifests & Trustless FIPS Striping
- Add `z5/<x>/<y>` canonical shard recipes and determinism verification tests (two independent builds of a fixture shard must produce byte-identical `merkleRoot`s).
- Add `kind:30065` signed root manifests, peer root-availability indexing, viewport auto-mounting over `Compact World`, and Merkle delta-sync mirroring between hosters.

### Slice 3 — `DEM1` Terrain & `POI1` Rich Metadata / Offline Knowledge
- Build standalone `dem-import` for Copernicus GLO-30 (`DEM1`), client-side hillshade/contours/elevation profiles, and optional elevation-aware `RCL4` hiking/cycling weights.
- Build `POI1` structured tag & Wikidata/Wikipedia abstract paging for offline inspection and AI chat.

### Slice 4 — WebP/AVIF GeoTIFF/COG Satellite & `GTF1` Public Transit
- Extend `raster/*` to WebP/AVIF and add `raster-cog-import` (Sentinel-2 Cloudless `z0–13` recipe).
- Build `gtfs-import` (`GTF1`) + offline RAPTOR transit routing with independent fast-rotating family roots.
