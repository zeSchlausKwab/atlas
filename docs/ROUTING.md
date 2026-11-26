# Transport Routing and Isochrones (MLD / CRP)

OSM PBF → 2-pass parallel Rust graph importer (`crates/osm-import`) → independently hashed `RCL4` base cells (z14) + `MLD1` hierarchical macro-cells (z11, z8) in one `.atlas` v3 archive → selective HTTP/Hashtree/FIPS/local reads → shared Rust/WASM routing kernel (`crates/routing` + `crates/routing-wasm`). Display tiles never govern routing topology.

## Hierarchy and codecs (`z14 -> z11 -> z8`)

Atlas uses **Multi-Level Dijkstra / Customizable Route Planning (MLD/CRP)** over a three-level Mercator cell hierarchy:

1. **Level 0 — Base cells (`z14`, `RCL4`)**:
   - Retains full OSM node IDs, directed `forward_seconds` / `backward_seconds`, via-node turn restrictions (`RTE2`), 16-byte OSM way/segment federation identities, and a precomputed **8 × 8 spatial snapping grid** per cell (`SNAP_GRID_DIM = 8`, 64 buckets) for fast nearest-edge snapping.
   - `RCL2` and `RCL3` cells remain readable for compatibility; legacy `RTE1`/`RCL1` whole-graph formats have been removed.
2. **Level 1 — Macro-cells (`z11`, `MLD1`)** (each spanning 8 × 8 z14 cells) and **Level 2 — Macro-cells (`z8`, `MLD1`)** (each spanning 8 × 8 z11 cells):
   - Store boundary nodes, turn-aware portal-to-portal shortcuts (`from_portal -> to_portal` with `first_portal` for exact bidirectional turn-restricted traversal), cross-boundary edges, and boundary turn rules.
   - During long-distance queries, bidirectional search expands base z14 cells near the origin and destination, climbs into z11 and z8 `MLD1` macro-cells across the interior, and unpacks only the touched macro-cells along the winning shortest path to recover full base coordinates, OSM way IDs, and maneuvers.
   - Emitted in streaming column-flushed passes by `MldStreamBuilder` inside `crates/osm-import` (`transport-partitioned`) and preserved across `prepare`, `selection`, and `amend` operations.

## Search, snapping, maneuvers & multi-stop waypoints

- **Configurable snapping**: `set_snap_limit(meters)` supports `1..=2000 m` (default `150 m`). Each `RCL4` cell indexes segments into an 8 × 8 local grid so endpoint snapping avoids linear scans over all cell segments while preserving deterministic tie-breaking by original segment identity. Partial endpoint connections preserve one-way directionality and interpolated travel time; snap offsets are excluded from route distance/time.
- **Exact bidirectional turn-aware search**: minimizes estimated travel seconds across both frontiers. Restricted nodes track arrival/departure way and previous-node identity (for same-way U-turns); unrestricted nodes merge states. Balanced spherical-distance lower bounds guarantee exact optimality under the stored profile.
- **Turn-by-turn maneuvers (`crates/routing/src/maneuvers.rs`)**: found routes emit structured maneuver steps (depart, straight, slight/sharp/normal left/right turns, U-turns, roundabout entries/exits, arrive) with bearing changes, distances, durations, and street/way transitions.
- **Multi-stop waypoints**: `WorkerRouter.routeWaypoints(waypoints, profile, options)` and the WASM kernel compute ordered multi-stop trips across arbitrary waypoint lists, while Chat `route_waypoints` reports per-leg lines, partial gaps, and snap diagnostics (executing legs concurrently in server mode and cooperatively serialized in single-worker device mode).
- **Resumable missing-data protocol**: searches request required z14/z11/z8 cells on demand and pause with queues/predecessors intact if bytes are missing in `Cache only` mode. Distinct outcomes are `found`, `reachable`, `no-route`, `unsnappable`, `missing-data`, and `budget-exceeded`. A missing cell or budget hit is never reported as `no-route`.

## Marching-squares isochrones

Reachable-area queries (`isochrone`) run bounded Dijkstra expansion up to the maximum band threshold in either **time (`seconds`)** or **distance (`meters`)**:

- Reachable directed edge segments are clipped at each band limit and rasterized into a local metric field (at least 25 m resolution, bounded grid size).
- **Marching-squares contour extraction (`crates/routing/src/contours.rs`)** extracts smooth MultiPolygon envelopes per band with holes and disconnected components preserved.
- Outputs carry `approximate: true`, `resolutionMeters`, per-band area/threshold metadata, and snapshot provenance. Nearby roads are buffered for visibility, so enclosed interior land/water is not guaranteed traversable.

## Profile policies

Implemented in `crates/osm-import/src/transport.rs` and `transport_partitioned.rs` (2-pass parallel Rust importer: pass 1 scans nodes/restrictions/coords, pass 2 scans ways once fanning out walking, cycling, and driving simultaneously):

- **Walking**: foot/access tags, pedestrian direction overrides, barriers, 4.8 km/h nominal speed, slower steps and rough surfaces; explicit foot turn restrictions only.
- **Cycling**: access/vehicle/bicycle precedence, bicycle one-way overrides, opposite-cycleway exceptions, 18 km/h nominal speed, slower rough/path/step speeds; motorway/trunk/footway require explicit permission.
- **Driving**: access/vehicle/motor_vehicle/motorcar precedence, vehicle direction rules, implicit roundabout/motorway one-way, road-class speeds 7–100 km/h capped by numeric maxspeed tags; excludes foot/cycle/path/track by default.
- **Turn restrictions**: common via-node `no_*` and `only_*` relations (with mode exceptions and same-way U-turn tracking) are enforced; via-way, conditional, and structurally unsupported restrictions conservatively exclude incoming ways and are counted in manifest metadata.

No live traffic, turn delays, elevation/slope effort, national legal defaults, ferries, or transit schedules are modeled.

## Resource limits & cooperative worker cancellation

- **Decoded cell cache**: default 96 MiB in the WASM kernel (`RoutingBudget.cellBytes` configurable 1–256 MiB). `WorkerRouter.cancel()` cancels active jobs **cooperatively** without terminating the worker, preserving the warm 96 MiB decoded cell cache across rapid re-routes; `dispose()` terminates the worker when closing a map.
- **Search state budgets**: single-map searches default to 250,000 states / 1,000,000 queue entries; multi-archive compositions default to 2,000,000 states. With `MLD1` macro-cells loaded, long-distance queries visit dramatically fewer states and cells than flat z14 search while matching exact fastest-route costs.
- **Persistent cache**: IndexedDB retains up to 128 MiB of compressed verified blocks across snapshots with non-blocking LRU eviction.
- **Federation & parity**: independently compiled extracts from the same upstream PBF revision compose via `RCL4` OSM way/segment identities ([ROUTING-FEDERATION.md](ROUTING-FEDERATION.md)). Device and server modes run the identical Rust/WASM kernel and produce matching route geometry, distances, times, maneuvers, and contours.

## Historical baseline — flat bidirectional search (2026-10-09)

Before `MLD1` macro-cells were added, replacing single-front A* with bidirectional state-merged search and a 96 MiB cell cache already cut Vienna → Bratislava (four Danube archives) flat z14 search times sharply:

| Mode | Explored states (before → after) | Unique z14 cells | Payload MB | Local elapsed |
| --- | ---: | ---: | ---: | ---: |
| Driving | 1,362,134 → 470,897 | 2,871 → 1,366 | 26.18 → 17.15 | 51.0 s → 4.57 s |
| Cycling | 939,461 → 474,938 | 919 → 703 | 17.67 → 17.33 | 7.60 s → 2.53 s |
| Walking | 701,817 → 379,805 | 385 → 256 | 12.50 → 15.04 | 126.8 s → 2.22 s |

Adding `MLD1` (z11/z8) overlays and `RCL4` per-cell snap grids builds on this exact turn-aware foundation to scale regional and continental routing without sacrificing optimality.
