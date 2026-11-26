# ATLAS v3 Wire Format

Status: v3 prototype format (single-pass compressed-footer archive; legacy v1/v2 containers and `RTE1` walking blocks have been removed). All binary integers are little-endian.

## File layout

```
[32-byte header][block payloads][spatial directory pages][gzip-compressed root index footer]
```

| Offset | Type    | Meaning                                                                |
| ------ | ------- | ---------------------------------------------------------------------- |
| 0      | 8 bytes | ASCII `ATLAS001`                                                       |
| 8      | u32     | Wire version: `3`                                                      |
| 12     | u32     | Flags (`bit 0 = HEADER_FLAG_GZIP_INDEX`: root index footer is gzipped) |
| 16     | u64     | `indexOffset`: byte offset where the root index footer begins          |
| 24     | u64     | `fileLength`: total archive byte length (must be a safe JS integer)    |

Writing is **single-pass**: payload blocks and spatial directory pages stream sequentially starting at byte 32, the root index footer (`{ manifest, blocks, pages }`) is gzip-compressed and appended at `indexOffset`, and the 32-byte header is finalized at offset 0 with the exact `indexOffset` and `fileLength`—eliminating temporary payload spools and full-file rewrites.

Readers cap decoded root metadata at 64 MiB (`MAX_METADATA`). Malformed headers, versions other than `3`, unknown header flags, truncated metadata, duplicate keys, overlapping entries, and out-of-bounds offsets fail explicitly.

## Manifest

The manifest records format/version metadata, display name, source URL and PBF SHA-256, OSM attribution, longitude/latitude bounds, min/max stored tile zoom, retained feature and peak counts, capabilities, limitations, optional `tileLayers`, `transport`, `rasters`, `selection`, `buildingHeights`, and the `snapshot` digest. Bounds are the envelope of retained source features, not an authoritative political polygon.

Capabilities include: `vector-rendering`, `peak-query`, `source-feature-export`, `transport-routing`, `location-search`, `reverse-street`, `map-labels`, `feature-extraction`, `building-heights`, `administrative-boundaries`, `source-objects`, and `ai-scene`.

The snapshot digest is SHA-256 of UTF-8 `JSON.stringify({ manifest, pages, blocks })`, where `manifest` excludes `snapshot`, `pages` carries the ordered spatial directory page descriptors (whose hashes cover all child block descriptors including offsets), and `blocks` carries `{ key, hash }` (plus `codec`, `rawLength` when compressed) for root entries.

## Block directory

The root index footer stores `{ manifest, blocks, pages }`:

- `blocks` holds non-spatial root entries (query summaries, settlement names, search roots, boundary/object indexes, AI scene index, etc.).
- `pages` points to gzip-compressed spatial directory page arrays stored before the footer. Each display tile page covers a 32 × 32 tile-address region at one zoom (`prefix: "tile/<layer>"`, key `index/tile/<layer>/z/pageX/pageY`). Source geometry uses `prefix: "features/<kind>"`, and routing base cells (z14) plus hierarchical MLD macro-cells (z11, z8) share the unified prefix `prefix: "routing/<mode>/cells"`.
- Root `blocks` cannot directly hold spatial entries. `index.tileCount` counts physical display blocks across layers; `index.blockCount` counts all data blocks without fetching directory pages.

Each block descriptor carries:

- `key`: unique logical key (e.g. `tile/buildings/14/8936/5682`, `routing/driving/cells/14/8936/5682`, `routing/driving/cells/11/1117/710`, `routing/driving/cells/8/139/88`, `query/peaks`).
- `offset`: byte offset relative to payload start (byte 32).
- `length`: exact stored byte length.
- `hash`: lowercase hex SHA-256 of the stored bytes.
- `codec` / `rawLength`: optional `"gzip"` compression and exact decoded length.
- `features`: represented feature count; `z`, `x`, `y` for spatial entries.

Decoded blocks are capped at 768 MiB; routing cells are capped at 20 MiB (`RCL3`/`RCL4`) or 16 MiB (`RCL2`). On HTTP and local-file sources, readers verify SHA-256 before decompressing and caching. When reading over Hashtree (`HashtreeReader`, which advertises `verifiedReads = true`), Merkle chunk verification already authenticates every byte range, so readers perform **single-pass SHA-256 verification** without redundant double-hashing while continuing to verify persisted IndexedDB and unverified transport reads.

## Vector tile block (`TIL2`)

Display tiles are generated directly by the native parallel Rust tiler (`crates/osm-import/src/tiler.rs` / `display-tiles` binary) using Sutherland-Hodgman Mercator clipping and zoom-appropriate Douglas-Peucker simplification.

```
magic:          4 bytes ASCII TIL2 (legacy TIL1 still readable)
feature_count:  u32
repeat feature_count times:
  class:        u8 (0 land, 1 water, 2 buildings, 3 local roads, 4 major roads, 5 paths, 6 rail, 7 peaks)
  geometry:     u8 (1 point, 2 line, 3 polygon)
  part_count:   u16
  if TIL2 and class == 2:
    height:      f32 (meters, -1 = unknown)
    min_height:  f32 (meters above ground)
    source:      u8 (bits 0–1 top provenance, bits 2–3 base provenance)
  repeat part_count times:
    point_count: u32
    repeat point_count times:
      x:        u16
      y:        u16
```

Coordinates occupy `[0, 65535]` in tile space (x east, y south). Decoders cap tiles at 500,000 features and 3,000,000 points and reject trailing bytes, invalid classes, non-finite heights, and inconsistent provenance.

### Independent display layers

Manifest `tileLayers` lists the stored layer subset from `land`, `water`, `buildings`, `roads`, `railways`, `peaks` (class masks `1, 2, 4, 56, 64, 128`). Each layer uses key `tile/<layer>/z/x/y` and its own directory pages (`prefix: "tile/<layer>"`). Empty layer tiles are omitted. Consumers request only enabled layers and decode/tessellate/pack them off the main thread in `mesh-worker.ts` before uploading compact indexed WebGL2 VAOs.

## Search v3 (`PST3`, fuzzy, prominence, rich reverse)

Paged location search uses compact binary delta-varint posting pages (`PST3`) alongside paged location records, prominence weights, and reverse-lookup cells:

```
PST3 posting page:
  magic:        4 bytes ASCII "PST3"
  count:        u32 (number of strictly increasing record IDs)
  max_id:       u32 (per-page skip header for fast intersection pruning)
  deltas:       count unsigned LEB128 varints (first ID, then positive deltas)
```

- **Exact & prefix matching**: 12-byte skip headers (`magic`, `count`, `max_id`) allow pruning posting pages without decoding full varint payloads.
- **Fuzzy / typo fallback**: when exact matches fall short, the geocoder expands relaxed 3-gram and 2-gram queries (`fuzzyQueryGrams`) within a bounded posting budget and reranks with edit distance while keeping numeric tokens (e.g. house numbers) strict (`"13"` never fuzzy-matches `"123"`).
- **Prominence scoring**: ranking incorporates place/category/population prominence (`prominenceScore`) so major settlements and landmarks outrank obscure substrings.
- **Rich reverse geocoding**: `reverse(point)` runs nearest-street segment projection (z14 street cells, 1 km default limit), nearby location lookup, and containing administrative boundary lookup in parallel.

## Transport routing blocks (`RCL4` + `MLD1`)

`transport-routing` declares `transport: { version: 1, profiles: { walking, cycling, driving }, federation? }`. Each profile stores all routing zoom levels under one unified `prefix: "routing/<mode>/cells"` (`routing/<mode>/cells/{14|11|8}/{x}/{y}`), declaring `zoom: 14`, optional `zooms: [14, 11, 8]`, `codec: "rcl4"` (with `rcl2`/`rcl3` also readable), and optional `overlayCodec: "mld1"` for z11/z8 hierarchical macro-cells.

### `RTE2` / `RCL4` base cells (z14)

- **`RTE2` payload**: `magic("RTE2")`, `nodes: u32`, `segments: u32`, `turns: u32`, `profile: u32` (`0=walking, 1=cycling, 2=driving`), node table (`id: i64, lon: f64, lat: f64`), segment table (`a: u32, b: u32, way: i64, directions: u8, reserved[3], forward_seconds: f32, backward_seconds: f32`), and turn table (`via_node: i64, from_way: i64, to_way: i64, kind: u8, reserved[7]`).
- **`RCL4` envelope**: `magic("RCL4")`, `zoom(14), x, y: 3×u32`, `RTE2` payload, 16-byte OSM way/segment federation identities per segment (as in `RCL3`), plus optional flagged extensions: a compact **way metadata table** (`RCL4_FLAG_WAY_META`: way names, road classes, and roundabout flags for turn-by-turn maneuvers) and a precomputed **8 × 8 spatial snapping grid** (`RCL4_FLAG_SNAP_GRID`: 64 bucket offsets + segment index lists) for fast O(1)-bucket nearest-segment snapping.
- Per-cell limits: 200,000 nodes, 300,000 segments, 50,000 turn rules, 20 MiB decoded payload.

### `MLD1` hierarchical macro-cells (z11 and z8)

```
magic:           4 bytes ASCII "MLD1"
zoom, x, y:      u8 zoom (11 or 8), u32 x, u32 y
profile:         u32 (0=walking, 1=cycling, 2=driving)
boundary_nodes:  [id: i64, lon: f64, lat: f64, flags: u8 (restricted/entry/exit)]
portals:         [node_idx: u32, way: i64, before: i64]
shortcuts:       [from_portal: u32, to_portal: u32, first_portal: u32, seconds: f64, meters: f64]
cross_out_edges: [from_idx: u32, to_id: i64, to_pos: [f64;2], way: i64, seconds: f64, meters: f64, to_restricted: u8]
cross_in_edges:  [to_idx: u32, from_id: i64, from_pos: [f64;2], way: i64, seconds: f64, meters: f64, from_restricted: u8]
turns:           boundary-node turn restrictions inside the macro-cell
```

`first_portal` preserves exact bidirectional turn-restricted path unpacking across macro-cell boundaries. See [ROUTING.md](ROUTING.md) for the query algorithm.

## AI Scene v3 (Hilbert spatial ordering)

The optional `ai-scene` capability stores `ai-scene/index` (`version: 3`), anchor pages `ai-scene/anchors/<n>`, and shape packs `ai-scene/shapes/<n>`:

- Anchors (`bridge` / `island` with verified water-relationship evidence) are ordered by a 32-bit 2D **Hilbert curve index** (`hilbertKey(lon, lat)`, 16 bits per axis) before paging so geographically adjacent anchors share pages with tight bounding boxes.
- `ai-scene/index` embeds per-page bounding boxes/counts and a sorted compact 1–3 character name-prefix index (`prefixes: [prefix, pageNumbers[]][]`) for rapid region-wide anchor discovery without scanning unrelated pages.

## Labels, feature pages, boundaries, source objects & rasters

- **Labels** (`map-labels`, `labelZoom: 12`): spatially paged road-name (`labels/12/x/y/roads/<minZoom>`) and POI (`labels/12/x/y/pois/<minZoom>`) zoom tiers plus optional settlement names (`labels/places` or z8 settlement cells).
- **Feature pages v2** (`feature-extraction`, `featureSchema: 2`): z12 catalogs (`features/<kind>/12/x/y`) referencing bounded attribute pages (`features/attributes/16/x/y`, carrying `geometryHash`) and geometry pages (`features/geometry/16/x/y`), up to 128 records / 4 MiB per page. Attribute-only workspace queries prune by bounds and skip geometry pages for interior features.
- **Administrative boundaries** (`administrative-boundaries`): `boundaries/index` + metadata pages `boundaries/records/16/x/y` + single-polygon geometry blocks `boundaries/geometry/16/x/y`.
- **General source objects** (`source-objects`): `objects/index` (`source-objects-v2`, with `source-objects-v1` also readable) spatial/tag-key tree and ID tree pointing to bounded 1 MiB geometry/topology blocks under `objects/{records,spatial,ids,lookup,geometry,topology}/26/x/y`.
- **Raster layers**: self-contained or embedded PNG/JPEG XYZ tile pyramids declared in `manifest.rasters` with projection, zoom bounds, attribution, and licence metadata.

## Delivery, caching & purpose policy

1. Read bytes 0–31 (32-byte header) to locate `indexOffset` and `fileLength`.
2. Read and decompress bytes `[indexOffset, fileLength)` to obtain the root index footer.
3. Lazily fetch only the spatial directory pages and payload blocks needed for enabled purposes (`map`, `labels`, `routing`, `search`, `queries`, `features`, `source`, `ai-scene`).
4. Verify block integrity (single-pass on Hashtree; SHA-256 on HTTP/local/persisted reads), coalesce adjacent HTTP ranges, and persist eligible blocks in a non-blocking 128 MiB IndexedDB LRU cache.

HTTP servers support 206 byte ranges, strong ETags derived directly from the v3 snapshot/header (instant startup with no full-archive hashing scan), `If-Match` / 412 consistency checks, and CORS on public map reads. Local files use `Blob.slice`; FIPS hosting streams multiplexed verified blocks and RPCs over one persistent authenticated connection.
