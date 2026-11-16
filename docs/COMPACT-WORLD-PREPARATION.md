# Compact world preparation from OSM

The **World · country overview** and **World · information visualization**
presets now opt into `compactWorld: true`. Their authority is the verified OSM
planet PBF. They do not substitute Natural Earth data or require a full-planet,
all-capability source database.

The preset checkbox **Compact world preparation**, under Selectable source
features, explains the trade-off. Turn it off to retain source-detail boundaries
and the broader legacy water/place selection. Existing saved jobs without this
flag keep their old behavior; start a new preparation to use the compact path.
The separate Natural Earth import remains an explicitly labelled alternative.

## Where the work becomes smaller

```mermaid
flowchart LR
    P[Verified planet PBF] --> F[Select roots by tags and administrative depth]
    F --> R[Resolve only geometry dependencies]
    R --> I[Small selected PBF]
    I --> A[Assemble selected areas]
    A --> G[Generalize before source storage]
    G --> S[Reusable compact source database]
    S --> B[Administrative polygons and border display]
    S --> W[Water display tiles and place labels]
    B --> O[Self-contained Atlas file]
    W --> O
```

1. The native `world-select` pass streams the PBF. It emits requested way/node
   IDs and keeps compressed relation skeletons in disposable SQLite. It does not
   store the planet's node coordinates, ways, resolved geometries or query indexes.
2. Relation expansion follows `outer`, `inner` and empty geometry roles, including
   nested relations, plus `label` and `admin_centre` nodes. `subarea` hierarchy links
   are excluded: selecting a country must not implicitly select all its towns.
3. `osmium getid --add-referenced` resolves the requested ways and coordinates.
   Selected relation XML is sorted, merged and reference-checked. Missing members
   fail explicitly; no partial input gets a completed receipt. A regional extract
   can contain incomplete country relations and is not a planet substitute.
4. Native area assembly reads that selected input. Generalization occurs **before
   features are compressed into SQLite**, indexed, copied into boundary blocks,
   or multiplied into display tiles. Unused SQLite scratch pages are reclaimed.
5. The existing Atlas writers produce boundary display, selectable administrative
   polygons, water tiles and labels. This remains the same Atlas format and uses
   the same HTTP/FIPS serving paths.

The original PBF remains unchanged. Initial selection and reference resolution
still require sequential PBF reads: an unindexed PBF is not a query server.
Osmium keeps requested ID sets in RAM; the relation spool and selected coordinate
store also consume resources. This change reduces retained data and downstream
work; it does not promise a zero-scratch or constant-memory planet build.

## Exactly what the presets retain

| Data                                                           | Country overview                                           | Information visualization                 |
| -------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- |
| Administrative roots                                           | Numeric OSM levels 1–2                                     | Numeric OSM levels 1–10, adjustable       |
| Place labels                                                   | Named city/town nodes                                      | Named city/town nodes                     |
| Inland water                                                   | Lakes, reservoirs, river water polygons, named river lines | Same                                      |
| Administrative IDs and tags                                    | Retained                                                   | Retained                                  |
| Geometry                                                       | Generalized for maximum display zoom, at most z6           | Same; small administrative areas retained |
| Roads, buildings, routing, address search, full object archive | Not retained                                               | Not retained                              |

Water selection accepts `natural=water` with an absent `water` subtype or
`lake`, `reservoir`, `river`; `landuse=reservoir`; and named `waterway=river`.
Other classes, including explicitly tagged ponds, pools and streams, are excluded.
After geometry resolution, inland water polygons smaller than one pixel squared
at the selected maximum zoom are omitted. Administrative polygons are never
removed by this size threshold. OSM administrative levels vary between countries;
level 10 is not a universal municipality classification. Missing or malformed
levels are excluded from compact profiles.

Ocean fill still uses the existing, separately pinned **OSM-derived coastline**
source when configured. Coastline lines alone cannot fill the sea. It is not
Natural Earth, and this change does not replace or optimize coastline preparation.
The UI reports when that source is unavailable.

## Geometry precision is part of the contract

Polygon generalization uses `geo` 0.33.1 `SimplifyVwPreserve` in Web Mercator.
The threshold is the area of a quarter-pixel square at the maximum zoom, with
256-pixel tiles. Visvalingam–Whyatt uses **triangle area**, not a guaranteed
maximum positional error. Named river lines use Douglas–Peucker with a
quarter-pixel distance tolerance.

Every polygon component and hole must remain; candidates failing validity or
component checks retain source geometry. Date-line crossings and polar geometry
also retain source coordinates until the existing clipping stage. This validation
is **per feature**: adjacent boundaries are not simplified together and can differ
along shared borders. Use source-detail preparation for precise border/area
measurements. Existing unsupported relation and oversized-feature limits remain;
full planet acceptance is still needed.

Generalized features and boundary metadata pages carry `geometryPrecision`:

```json
{
  "schema": "generalized-geometry-v1",
  "method": "visvalingam-whyatt",
  "projection": "EPSG:3857",
  "areaTolerance": 373927.63475101197,
  "maxZoom": 6,
  "coverageTopology": "per-feature"
}
```

The numeric example is illustrative; the compiler calculates the threshold from
zoom. Line metadata uses `method: "douglas-peucker"` and `distanceTolerance`.
Fallback geometry additionally records `sourceRetained: true`. Metadata travels
through boundary reads, attribute-only reads and Atlas excerpts. The source hash,
OSM IDs and tags remain intact; no precision claims are inserted into OSM tags.
Manifest limitations and preparation receipts describe filtering and omissions.
This provides a basis for future capability requirements to distinguish visual
geometry from precise analytical inputs; it does not implement plugin execution.

## Reuse and estimates

The [preparation store](REUSABLE-PREPARATION.md) keeps verified selected PBFs and
compact source databases, keyed by original source hash, implementation hashes
and exact profile (version, administrative depth, maximum zoom, water and places).
Different output names reuse these entries. Source-detail and compact stores never
alias. Different compact profiles currently create separate entries, rather than
assuming that one generalized view is an interchangeable superset.

A completed compact cache contains the selected PBF at source precision and the
reduced source database. Relation skeletons, XML/merge copies and coordinate
scratch are discarded after their stages finish. Cancellation retains native
source checkpoints; incomplete selection restarts. Receipts are hash-verified on
reuse. Explicit eviction uses the existing preparation-store command. No planet
cache is created just because a preset is selected.

For a compiler repair, the host preparation API also accepts an explicit
`compactInputId` alongside `compactWorld: true` and `cachedSourceId`. This pins
an existing completed `osm-world-input` v2 receipt. The original planet hash and
every profile parameter must match, and the artifact is checksum-verified under
a lease before use. A missing, corrupt or incompatible pin fails without
rescanning the planet. The pin retains the original selector implementation
identity; it does not relabel old bytes as output from the new selector. The new
source compiler still gets its own cache identity. The archive's extraction
provenance records the input receipt, content hash and selector hash.

This recovery option is useful when selection is sound but assembly needs a
fix. For example, Netherlands relation `2323309` contains inner rings touching
at one node. The importer now separates these simple cycles instead of rejecting
the whole country. Open rings and ambiguous competing cycles still fail.
The synthetic regression checks member order/direction permutations. A
reference-complete sample from the pinned 2026-10-05 planet verifies that the
Netherlands' 12 exterior polygons and 22 holes assemble successfully.

Compact estimates use a selected-input model instead of expanding the entire
planet into a source database. They remain **uncalibrated planning ranges**, not
measured requirements or hard limits. The first full-source scan is still shown.
All municipalities can remain sizable, even at low zoom. NAS assistance does not
make writable SQLite safe on SMB/GVFS; compact databases and leases stay on the
configured local working disk. See the store documentation for location policy.

## Reproduce the bounded verification

```sh
cargo build --release --locked -p atlas-osm-import --bins
cargo test -p atlas-osm-import --lib
bun test tests/compact-world.test.ts tests/boundaries.test.ts tests/world-input.test.ts tests/preparation-presets.test.ts

# From a Liechtenstein PBF containing this country relation and its subareas:
osmium getid data/liechtenstein.osm.pbf r1155955 --add-referenced -o /tmp/liechtenstein-boundaries.osm.pbf
osmium check-refs --check-relations /tmp/liechtenstein-boundaries.osm.pbf
bun run verify:compact-world --input /tmp/liechtenstein-boundaries.osm.pbf
```

The synthetic fixture checks nested geometry, exclusion of unwanted subareas and
minor classes, retained holes and small municipalities, size reduction before
storage, cache isolation/reuse, corruption rejection, original PBF integrity,
Atlas output provenance and border-display availability. Rust tests cover invalid
geometry, polar/date-line fallback and malformed levels. Excerpt tests verify
precision metadata survives with and without geometry reads.

Measured on a **62,723-byte Liechtenstein administrative hierarchy sample**:

| Result                             | Source-detail path | Compact path |
| ---------------------------------- | -----------------: | -----------: |
| Overview selected PBF              |           62,723 B |     29,955 B |
| Overview reusable source database  |          241,664 B |     73,728 B |
| Overview Atlas file, one boundary  |           29,365 B |      9,663 B |
| Info-viz reusable source database  |          241,664 B |    114,688 B |
| Info-viz Atlas file, 12 boundaries |          136,538 B |     23,691 B |

Overview assembly reduced 2,552 input coordinates to 50; info-viz assembly reduced
10,927 to 327. Both outputs preserved the baseline boundary count. The source
importer reported one unsupported relation for both source-detail and compact
info-viz; this is not evidence of perfect OSM assembly. The warm overview reused
its selected PBF and source database. These measurements exclude ocean data,
peak scratch/RSS and planet performance. On this tiny fixture cold compact setup
was slower than the old path; no planet speedup is inferred from its runtime.

References: [Osmium getid](https://docs.osmcode.org/osmium/latest/osmium-getid.html)
and [geo SimplifyVwPreserve](https://docs.rs/geo/0.33.1/geo/algorithm/simplify_vw/trait.SimplifyVwPreserve.html).
