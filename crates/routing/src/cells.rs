//! Resumable MLD/A* over independently loadable cells. Node identity is always the OSM ID.
use super::*;
use crate::{
    contours::IsochroneUnit,
    hash::{FastMap, FastSet},
    maneuvers::{build_maneuvers, RouteEdge},
    mld::MLD_MAGIC,
};

mod snap;
pub use snap::Key;
use snap::{snap, snap_cells, Endpoint};

mod bidirectional;
use bidirectional::{Bidirectional, MAX_NEED_BATCH};

mod cache;
use cache::CellCache;

mod codec;
pub use codec::{
    cell, cell_at, extract_cell, extract_cell_v4, key, key_at, mercator, partition, Cell,
    CellAddr, SnapGrid, CELL_ZOOM, SNAP_GRID_DIM,
};

#[derive(Clone, Copy)]
struct Entry {
    f: f64,
    g: f64,
    key: Key,
}
impl PartialEq for Entry {
    fn eq(&self, o: &Self) -> bool {
        self.key == o.key && self.f == o.f && self.g == o.g
    }
}
impl Eq for Entry {}
impl PartialOrd for Entry {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Entry {
    fn cmp(&self, o: &Self) -> Ordering {
        o.f.total_cmp(&self.f)
            .then_with(|| o.g.total_cmp(&self.g))
            .then_with(|| o.key.cmp(&self.key))
    }
}

struct Record {
    p: [f64; 2],
    g: f64,
    meters: f64,
    previous: Option<Key>,
    way: i64,
    edge_seconds: f64,
    edge_meters: f64,
}

struct Search {
    start: Endpoint,
    end: Option<Endpoint>,
    queue: BinaryHeap<Entry>,
    records: FastMap<Key, Record>,
    best: f64,
    best_meters: f64,
    finish: Option<Key>,
    direct: bool,
    visited: usize,
    pieces: FastMap<(u128, u8), crate::contours::Piece>,
    unit: IsochroneUnit,
    way_meta: FastMap<i64, WayMeta>,
}

impl Search {
    fn heuristic(&self, p: [f64; 2], speed: f64) -> f64 {
        self.end
            .as_ref()
            .map(|e| {
                e.goals()
                    .iter()
                    .map(|(_, q, t, _, _)| distance(p, *q) / speed + t)
                    .fold(f64::INFINITY, f64::min)
            })
            .unwrap_or(0.0)
    }

    fn collect_missing_batch(
        &mut self,
        first_addr: CellAddr,
        cells: &CellCache,
        profile: u32,
    ) -> Vec<String> {
        let mut missing = FastSet::<CellAddr>::default();
        missing.insert(first_addr);
        let mut popped = Vec::with_capacity(64);
        while popped.len() < 64 && missing.len() < MAX_NEED_BATCH {
            let Some(e) = self.queue.pop() else {
                break;
            };
            let rec = &self.records[&e.key];
            if e.g > rec.g {
                continue;
            }
            if e.f > self.best + 1e-7 {
                popped.push(e);
                break;
            }
            let c = cell(rec.p);
            let addr = CellAddr::base(c.0, c.1);
            if !cells.contains(profile, &addr) && !cells.is_empty(profile, &addr) {
                missing.insert(addr);
            }
            popped.push(e);
        }
        for e in popped {
            self.queue.push(e);
        }
        let mut rest: Vec<String> = missing
            .into_iter()
            .filter(|&a| a != first_addr)
            .map(key_at)
            .collect();
        rest.sort();
        let mut keys = Vec::with_capacity(1 + rest.len());
        keys.push(key_at(first_addr));
        keys.extend(rest);
        keys
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum Step {
    NeedBlocks {
        keys: Vec<String>,
        mandatory: usize,
        visited: usize,
    },
    Running {
        visited: usize,
    },
    Complete {
        result: Route,
    },
    Reachable {
        result: crate::contours::Reachability,
    },
    BudgetExceeded {
        visited: usize,
    },
}

fn parse_cell_addr(key: &str) -> Result<CellAddr, String> {
    let mut parts = key.rsplit('/');
    let y: u32 = parts
        .next()
        .ok_or_else(|| format!("Invalid routing cell key: {key}"))?
        .parse()
        .map_err(|_| format!("Invalid routing cell y in key: {key}"))?;
    let x: u32 = parts
        .next()
        .ok_or_else(|| format!("Invalid routing cell key: {key}"))?
        .parse()
        .map_err(|_| format!("Invalid routing cell x in key: {key}"))?;
    let z: u8 = parts
        .next()
        .ok_or_else(|| format!("Invalid routing cell key: {key}"))?
        .parse()
        .map_err(|_| format!("Invalid routing cell z in key: {key}"))?;
    Ok(CellAddr::new(z, x, y))
}

impl Step {
    /// Encode a search step using the compact little-endian binary wire ABI:
    /// - Tag `0u8` (`Running`):        `[0u8, visited: u32 LE]` (5 bytes)
    /// - Tag `1u8` (`NeedBlocks`):     `[1u8, visited: u32 LE, mandatory: u32 LE, count: u32 LE, (z: u8, x: u32 LE, y: u32 LE) * count]`
    /// - Tag `2u8` (`BudgetExceeded`): `[2u8, visited: u32 LE]` (5 bytes)
    /// - Tag `3u8` (`Complete`):       `[3u8, serde_json::to_vec(result)...]`
    /// - Tag `4u8` (`Reachable`):      `[4u8, serde_json::to_vec(result)...]`
    pub fn encode_binary(&self) -> Vec<u8> {
        match self {
            Step::Running { visited } => {
                let mut out = Vec::with_capacity(5);
                out.push(0u8);
                out.extend_from_slice(&((*visited).min(u32::MAX as usize) as u32).to_le_bytes());
                out
            }
            Step::NeedBlocks {
                keys,
                mandatory,
                visited,
            } => {
                let mut out = Vec::with_capacity(13 + keys.len() * 9);
                out.push(1u8);
                out.extend_from_slice(&((*visited).min(u32::MAX as usize) as u32).to_le_bytes());
                out.extend_from_slice(&((*mandatory).min(u32::MAX as usize) as u32).to_le_bytes());
                out.extend_from_slice(&(keys.len() as u32).to_le_bytes());
                for k in keys {
                    let addr = parse_cell_addr(k).expect("NeedBlocks key must end with z/x/y");
                    out.push(addr.z);
                    out.extend_from_slice(&addr.x.to_le_bytes());
                    out.extend_from_slice(&addr.y.to_le_bytes());
                }
                out
            }
            Step::BudgetExceeded { visited } => {
                let mut out = Vec::with_capacity(5);
                out.push(2u8);
                out.extend_from_slice(&((*visited).min(u32::MAX as usize) as u32).to_le_bytes());
                out
            }
            Step::Complete { result } => {
                let mut out = Vec::with_capacity(128);
                out.push(3u8);
                serde_json::to_writer(&mut out, result).expect("Route serialization failed");
                out
            }
            Step::Reachable { result } => {
                let mut out = Vec::with_capacity(256);
                out.push(4u8);
                serde_json::to_writer(&mut out, result)
                    .expect("Reachability serialization failed");
                out
            }
        }
    }
}

pub struct PagedRouter {
    cells: CellCache,
    touched: FastSet<CellAddr>,
    search_limit: usize,
    budget_exceeded: bool,
    input: Option<([f64; 2], [f64; 2])>,
    search: Option<Search>,
    route: Option<Bidirectional>,
    #[cfg(test)]
    forward_only: bool,
    profile: u32,
    bands: Vec<f64>,
    unit: IsochroneUnit,
    snap_limit: f64,
    mld_enabled: bool,
    summary_only: bool,
}

impl PagedRouter {
    pub fn new(budget: usize, search_limit: usize) -> Self {
        Self {
            cells: CellCache::new(budget),
            touched: FastSet::default(),
            search_limit,
            budget_exceeded: false,
            input: None,
            search: None,
            route: None,
            #[cfg(test)]
            forward_only: false,
            profile: 0,
            bands: Vec::new(),
            unit: IsochroneUnit::Seconds,
            snap_limit: SNAP_LIMIT_METERS,
            mld_enabled: false,
            summary_only: false,
        }
    }

    /// Switch active transport profile while keeping cached cells warm for all profiles.
    pub fn set_profile(&mut self, profile: u32) -> Result<(), String> {
        if profile > 2 {
            return Err("Unknown transport mode".into());
        }
        if self.profile != profile {
            self.input = None;
            self.search = None;
            self.route = None;
            self.profile = profile;
        }
        Ok(())
    }

    /// Configure maximum snapping radius in meters (default 150m, allowed 1..=2000m).
    pub fn set_snap_limit(&mut self, meters: f64) -> Result<(), String> {
        if !meters.is_finite() || !(MIN_SNAP_LIMIT_METERS..=MAX_SNAP_LIMIT_METERS).contains(&meters)
        {
            return Err(format!(
                "Snap limit must be between {MIN_SNAP_LIMIT_METERS} and {MAX_SNAP_LIMIT_METERS} meters"
            ));
        }
        self.snap_limit = meters;
        Ok(())
    }

    pub fn snap_limit(&self) -> f64 {
        self.snap_limit
    }

    /// Enable or disable MLD/CRP macro-cell overlay queries (z11 and z8).
    /// Also enabled automatically whenever an `MLD1` macro-cell is loaded.
    pub fn set_mld_enabled(&mut self, enabled: bool) {
        self.mld_enabled = enabled;
    }

    /// Cancel the active route/isochrone search without clearing the decoded cell cache.
    pub fn cancel(&mut self) {
        self.input = None;
        self.search = None;
        self.route = None;
        self.budget_exceeded = false;
        self.bands.clear();
        self.touched.clear();
        self.summary_only = false;
    }

    pub fn begin(&mut self, a: [f64; 2], b: [f64; 2]) -> Result<(), String> {
        if !valid_position(a) || !valid_position(b) {
            return Err("Invalid route coordinates".into());
        }
        self.touched.clear();
        self.budget_exceeded = false;
        self.input = Some((a, b));
        self.search = None;
        self.route = None;
        self.cells.clear_empty(self.profile);
        self.bands.clear();
        self.unit = IsochroneUnit::Seconds;
        self.summary_only = false;
        Ok(())
    }

    /// Begin a summary-only route search that computes exact travel time and distance
    /// without unpacking MLD shortcut child cells or constructing path geometry/maneuvers.
    pub fn begin_summary(&mut self, a: [f64; 2], b: [f64; 2]) -> Result<(), String> {
        self.begin(a, b)?;
        self.summary_only = true;
        Ok(())
    }

    pub fn begin_isochrone(&mut self, a: [f64; 2], bands: Vec<f64>) -> Result<(), String> {
        self.begin_isochrone_with_unit(a, bands, IsochroneUnit::Seconds)
    }

    pub fn begin_isochrone_with_unit(
        &mut self,
        a: [f64; 2],
        bands: Vec<f64>,
        unit: IsochroneUnit,
    ) -> Result<(), String> {
        let max_val = match unit {
            IsochroneUnit::Seconds => 1800.0,
            IsochroneUnit::Meters => 50_000.0,
        };
        if bands.is_empty()
            || bands.len() > 4
            || bands
                .iter()
                .any(|v| !v.is_finite() || *v <= 0.0 || *v > max_val)
            || bands.windows(2).any(|w| w[0] >= w[1])
        {
            return Err(match unit {
                IsochroneUnit::Seconds => "Use 1–4 ascending time bands up to 30 minutes".into(),
                IsochroneUnit::Meters => "Use 1–4 ascending distance bands up to 50 km".into(),
            });
        }
        self.begin(a, a)?;
        self.bands = bands;
        self.unit = unit;
        Ok(())
    }

    fn max_speed(&self) -> f64 {
        crate::Graph::MAX_PROFILE_SPEEDS[self.profile as usize]
    }

    pub fn used_keys(&self) -> Vec<String> {
        let mut v: Vec<_> = self.touched.iter().map(|&c| key_at(c)).collect();
        v.sort();
        v
    }

    pub fn memory(&self) -> usize {
        self.route.as_ref().map_or(0, Bidirectional::memory)
            + self.cells.memory()
            + self
                .search
                .as_ref()
                .map(|s| s.records.len() * 192 + s.queue.len() * 64 + s.pieces.len() * 96)
                .unwrap_or(0)
    }

    pub fn cell_count(&self) -> usize {
        self.cells.len()
    }

    pub fn load(&mut self, bytes: &[u8]) -> Result<(), String> {
        let pinned: FastSet<CellAddr> = if self.search.is_none() && self.route.is_none() {
            self.input
                .map(|(a, b)| {
                    snap_cells(a, self.snap_limit)
                        .into_iter()
                        .chain(snap_cells(b, self.snap_limit))
                        .map(|(x, y)| CellAddr::base(x, y))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            FastSet::default()
        };
        let (ok, is_mld) = self.cells.load(bytes, self.profile, &pinned)?;
        if is_mld {
            self.mld_enabled = true;
        }
        self.budget_exceeded |= !ok;
        Ok(())
    }

    /// Mark a base z14 cell as empty (no routable edges).
    pub fn empty(&mut self, x: u32, y: u32) {
        self.cells
            .mark_empty(self.profile, CellAddr::base(x, y));
    }

    /// Mark a cell at any zoom (`14`, `11`, or `8`) as empty/absent.
    pub fn empty_at(&mut self, z: u32, x: u32, y: u32) {
        self.cells
            .mark_empty(self.profile, CellAddr::new(z as u8, x, y));
    }

    pub fn step(&mut self, limit: usize) -> Result<Step, String> {
        let (a, b) = self.input.ok_or("Begin a search first")?;
        if self.budget_exceeded {
            return Ok(Step::BudgetExceeded {
                visited: self.route.as_ref().map_or_else(
                    || self.search.as_ref().map_or(0, |s| s.visited),
                    |s| s.visited,
                ),
            });
        }
        if self.search.is_none() && self.route.is_none() {
            let required: FastSet<CellAddr> = snap_cells(a, self.snap_limit)
                .into_iter()
                .chain(snap_cells(b, self.snap_limit))
                .map(|(x, y)| CellAddr::base(x, y))
                .collect();
            self.touched
                .extend(required.iter().copied().filter(|c| self.cells.contains(self.profile, c)));
            let mut missing: Vec<_> = required
                .iter()
                .filter(|c| !self.cells.has(self.profile, c))
                .map(|&c| key_at(c))
                .collect();
            missing.sort();
            if !missing.is_empty() {
                let mandatory = missing.len();
                return Ok(Step::NeedBlocks {
                    keys: missing,
                    mandatory,
                    visited: 0,
                });
            }
            let Some(start) = snap(&self.cells, self.profile, a, self.snap_limit) else {
                return Ok(Step::Complete {
                    result: Route::Unsnappable {
                        endpoint: "start",
                        limit_meters: self.snap_limit,
                    },
                });
            };
            let end = if self.bands.is_empty() {
                let Some(e) = snap(&self.cells, self.profile, b, self.snap_limit) else {
                    return Ok(Step::Complete {
                        result: Route::Unsnappable {
                            endpoint: "end",
                            limit_meters: self.snap_limit,
                        },
                    });
                };
                Some(e)
            } else {
                None
            };
            #[cfg(test)]
            let bidirectional = !self.forward_only;
            #[cfg(not(test))]
            let bidirectional = true;
            if bidirectional && end.is_some() {
                self.route = Some(Bidirectional::new(
                    start,
                    end.unwrap(),
                    self.max_speed(),
                    self.summary_only,
                ));
                return self.route.as_mut().unwrap().step(
                    &mut self.cells,
                    self.profile,
                    self.mld_enabled,
                    &mut self.touched,
                    limit,
                    self.search_limit,
                );
            }
            let unit = self.unit;
            let mut way_meta = FastMap::default();
            for (pos, way) in std::iter::once((start.snap.coordinates, start.snap_way())).chain(
                end.as_ref()
                    .map(|e| (e.snap.coordinates, e.snap_way())),
            ) {
                if let Some(c) = self.cells.get_base(self.profile, &cell(pos)) {
                    if let Some(meta) = c.way_meta.get(&way) {
                        way_meta.insert(way, meta.clone());
                    }
                }
            }
            let mut s = Search {
                start,
                end,
                queue: BinaryHeap::new(),
                records: FastMap::default(),
                best: self.bands.last().copied().unwrap_or(f64::INFINITY),
                best_meters: 0.0,
                finish: None,
                direct: false,
                visited: 0,
                pieces: FastMap::default(),
                unit,
                way_meta,
            };
            if let Some(end) = &s.end {
                if s.start.id == end.id
                    && ((end.snap.t >= s.start.snap.t && s.start.directions & 1 != 0)
                        || (end.snap.t <= s.start.snap.t && s.start.directions & 2 != 0)
                        || (end.snap.t - s.start.snap.t).abs() < 1e-12)
                {
                    let delta = end.snap.t - s.start.snap.t;
                    s.best = delta.abs() * s.start.costs[usize::from(delta < 0.0)];
                    s.best_meters = delta.abs() * s.start.length;
                    s.direct = true;
                }
            }
            for (key, p, secs, meters) in s.start.connections() {
                let g = if s.end.is_none() && unit == IsochroneUnit::Meters {
                    meters
                } else {
                    secs
                };
                if s.end.is_none() {
                    s.pieces.insert(
                        (s.start.id, if key.node == s.start.a.id { 2 } else { 3 }),
                        crate::contours::Piece {
                            a: s.start.snap.coordinates,
                            b: p,
                            start: 0.0,
                            duration: g,
                        },
                    );
                }
                if g <= s.best {
                    s.queue.push(Entry {
                        f: g + s.heuristic(p, self.max_speed()),
                        g,
                        key,
                    });
                    s.records.insert(
                        key,
                        Record {
                            p,
                            g,
                            meters,
                            previous: None,
                            way: s.start.snap_way(),
                            edge_seconds: secs,
                            edge_meters: meters,
                        },
                    );
                }
            }
            self.search = Some(s);
        }
        if let Some(route) = &mut self.route {
            return route.step(
                &mut self.cells,
                self.profile,
                self.mld_enabled,
                &mut self.touched,
                limit,
                self.search_limit,
            );
        }
        let speed = self.max_speed();
        let profile = self.profile;
        for _ in 0..limit.clamp(1, 65_536) {
            let s = self.search.as_mut().unwrap();
            let Some(entry) = s.queue.pop() else {
                return self.finish();
            };
            if entry.g > s.records[&entry.key].g {
                continue;
            }
            if entry.f > s.best + 1e-7 {
                return self.finish();
            }
            let record = &s.records[&entry.key];
            let pos = record.p;
            let meters = record.meters;
            let address = cell(pos);
            let addr = CellAddr::base(address.0, address.1);
            if !self.cells.contains(profile, &addr) {
                if self.cells.is_empty(profile, &addr) {
                    return Err("Missing owner cell for a known routing node".into());
                }
                s.queue.push(entry);
                let keys = s.collect_missing_batch(addr, &self.cells, profile);
                return Ok(Step::NeedBlocks {
                    keys,
                    mandatory: 1,
                    visited: s.visited,
                });
            }
            self.touched.insert(addr);
            let c = self.cells.get_base_mut(profile, &address).unwrap();
            let i = *c
                .by_id
                .get(&entry.key.node)
                .ok_or("Routing cell is missing a referenced node")?;
            if c.graph.nodes[i].position != pos {
                return Err("Conflicting routing node coordinates".into());
            }
            s.visited += 1;
            if let Some(end) = &s.end {
                for (goal, _, tail, length, next) in end.goals() {
                    if entry.key.node == goal
                        && (tail <= 1e-12 || c.allowed(entry.key, end.snap_way(), next))
                        && entry.g + tail < s.best
                    {
                        s.best = entry.g + tail;
                        s.best_meters = meters + length;
                        s.finish = Some(entry.key);
                        s.direct = false;
                    }
                }
            }
            for arc in &c.graph.adjacency[i] {
                let n = &c.graph.nodes[arc.to];
                let seg = &c.graph.segments[arc.segment];
                if !c.allowed(entry.key, seg.way, n.id) {
                    continue;
                }
                let step_weight = if s.end.is_none() && s.unit == IsochroneUnit::Meters {
                    arc.meters
                } else {
                    arc.seconds
                };
                let g = entry.g + step_weight;
                if s.end.is_none() && entry.g < s.best {
                    let direction = usize::from(seg.a as usize != i);
                    let id = (c.ids[arc.segment], direction as u8);
                    if s.pieces.get(&id).is_none_or(|p| entry.g < p.start) {
                        if s.pieces.len() >= self.search_limit && !s.pieces.contains_key(&id) {
                            return Ok(Step::BudgetExceeded { visited: s.visited });
                        }
                        s.pieces.insert(
                            id,
                            crate::contours::Piece {
                                a: pos,
                                b: n.position,
                                start: entry.g,
                                duration: step_weight,
                            },
                        );
                    }
                }
                // Canonicalize unrestricted nodes to (node, 0, 0) to eliminate state explosion.
                let restricted = c.turns_by_node.contains_key(&n.id);
                let key = Key {
                    node: n.id,
                    way: if restricted { seg.way } else { 0 },
                    before: if restricted { entry.key.node } else { 0 },
                };
                if g <= s.best && s.records.get(&key).is_none_or(|v| g < v.g) {
                    if s.queue.len() >= self.search_limit * 4
                        || (!s.records.contains_key(&key) && s.records.len() >= self.search_limit)
                    {
                        return Ok(Step::BudgetExceeded { visited: s.visited });
                    }
                    if !c.way_meta.is_empty() && !s.way_meta.contains_key(&seg.way) {
                        if let Some(meta) = c.way_meta.get(&seg.way) {
                            s.way_meta.insert(seg.way, meta.clone());
                        }
                    }
                    s.queue.push(Entry {
                        f: g + s.heuristic(n.position, speed),
                        g,
                        key,
                    });
                    s.records.insert(
                        key,
                        Record {
                            p: n.position,
                            g,
                            meters: meters + arc.meters,
                            previous: Some(entry.key),
                            way: seg.way,
                            edge_seconds: arc.seconds,
                            edge_meters: arc.meters,
                        },
                    );
                }
            }
        }
        Ok(Step::Running {
            visited: self.search.as_ref().unwrap().visited,
        })
    }

    fn finish(&self) -> Result<Step, String> {
        let s = self.search.as_ref().unwrap();
        let Some(end) = &s.end else {
            return Ok(Step::Reachable {
                result: crate::contours::build_with_unit(
                    s.start.snap.clone(),
                    &self.bands,
                    s.pieces.values().copied().collect(),
                    s.visited,
                    s.unit,
                ),
            });
        };
        if !s.best.is_finite() {
            return Ok(Step::Complete {
                result: Route::NoRoute {
                    start: s.start.snap.clone(),
                    end: end.snap.clone(),
                    visited: s.visited,
                },
            });
        }
        if self.summary_only {
            return Ok(Step::Complete {
                result: Route::Found {
                    coordinates: Vec::new(),
                    meters: s.best_meters,
                    seconds: s.best,
                    visited: s.visited,
                    start: s.start.snap.clone(),
                    end: end.snap.clone(),
                    way_ids: Vec::new(),
                    maneuvers: Vec::new(),
                },
            });
        }
        let mut coordinates = vec![s.start.snap.coordinates];
        let mut way_ids = vec![s.start.snap.way_id.clone()];
        let mut route_edges = Vec::new();
        if s.direct {
            route_edges.push(RouteEdge {
                from: s.start.snap.coordinates,
                to: end.snap.coordinates,
                meters: s.best_meters,
                seconds: s.best,
                way: s.start.snap_way(),
            });
        } else {
            let mut key = s.finish.ok_or("Route reconstruction failed")?;
            let mut points = Vec::new();
            let mut ways = Vec::new();
            let mut edges = Vec::new();
            let last_pos = s.records[&key].p;
            let tail_seconds = (s.best - s.records[&key].g).max(0.0);
            let tail_meters = (s.best_meters - s.records[&key].meters).max(0.0);
            loop {
                let r = &s.records[&key];
                points.push(r.p);
                if let Some(prev) = r.previous {
                    let prev_pos = s.records[&prev].p;
                    ways.push(format!("way/{}", r.way));
                    edges.push(RouteEdge {
                        from: prev_pos,
                        to: r.p,
                        meters: r.edge_meters,
                        seconds: r.edge_seconds,
                        way: r.way,
                    });
                    key = prev;
                } else {
                    if r.edge_meters > 1e-9 || r.edge_seconds > 1e-9 {
                        edges.push(RouteEdge {
                            from: s.start.snap.coordinates,
                            to: r.p,
                            meters: r.edge_meters,
                            seconds: r.edge_seconds,
                            way: s.start.snap_way(),
                        });
                    }
                    break;
                }
            }
            points.reverse();
            ways.reverse();
            edges.reverse();
            if tail_meters > 1e-9 || tail_seconds > 1e-9 {
                edges.push(RouteEdge {
                    from: last_pos,
                    to: end.snap.coordinates,
                    meters: tail_meters,
                    seconds: tail_seconds,
                    way: end.snap_way(),
                });
            }
            coordinates.extend(points);
            way_ids.extend(ways);
            route_edges = edges;
        }
        coordinates.push(end.snap.coordinates);
        coordinates.dedup();
        way_ids.push(end.snap.way_id.clone());
        way_ids.dedup();
        let maneuvers = build_maneuvers(
            &route_edges,
            &coordinates,
            s.start.snap.coordinates,
            end.snap.coordinates,
            s.start.snap_way(),
            end.snap_way(),
            &s.way_meta,
        );
        Ok(Step::Complete {
            result: Route::Found {
                coordinates,
                meters: s.best_meters,
                seconds: s.best,
                visited: s.visited,
                start: s.start.snap.clone(),
                end: end.snap.clone(),
                way_ids,
                maneuvers,
            },
        })
    }
}

/// Detect whether raw routing cell bytes are an `MLD1` macro-cell payload.
pub fn is_mld_payload(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && &bytes[..4] == MLD_MAGIC
}

impl Cell {
    pub(crate) fn allowed(&self, from: Key, to: i64, next: i64) -> bool {
        if from.way == 0 {
            return true;
        }
        let Some(turns) = self.turns_by_node.get(&from.node) else {
            return true;
        };
        let mut only = false;
        let mut allowed = false;
        for t in turns.iter().filter(|t| t.from == from.way) {
            let matches = t.to == to && (t.kind < 2 || next == from.before);
            if t.kind % 2 == 0 && matches {
                return false;
            }
            if t.kind % 2 == 1 {
                only = true;
                allowed |= matches;
            }
        }
        !only || allowed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mld::{build_mld_overlay, MldCell};
    use std::collections::HashMap;

    fn graph(points: &[[f64; 2]], directions: u8) -> Graph {
        Graph::new(
            points
                .iter()
                .enumerate()
                .map(|(i, p)| Node {
                    id: i as i64 + 1,
                    position: *p,
                })
                .collect(),
            (0..points.len() - 1)
                .map(|i| Segment {
                    a: i as u32,
                    b: i as u32 + 1,
                    way: 100 + i as i64,
                    directions,
                })
                .collect(),
        )
        .unwrap()
    }
    fn payloads(g: &Graph) -> HashMap<String, Vec<u8>> {
        partition(g)
            .unwrap()
            .into_iter()
            .map(|(c, ids)| (key(c), extract_cell(g, c, ids).unwrap().encode()))
            .collect()
    }
    fn payloads_with_mld(g: &Graph) -> HashMap<String, Vec<u8>> {
        let cells: Vec<Cell> = partition(g)
            .unwrap()
            .into_iter()
            .map(|(c, ids)| extract_cell_v4(g, c, ids).unwrap())
            .collect();
        let overlay = build_mld_overlay(&cells, g.profile.unwrap_or(0)).unwrap();
        let mut map = HashMap::new();
        for c in &cells {
            map.insert(key(c.address), c.encode());
        }
        for (k, bytes) in overlay.default_blocks() {
            map.insert(k, bytes);
        }
        map
    }
    fn supply(router: &mut PagedRouter, keys: Vec<String>, data: &HashMap<String, Vec<u8>>) {
        for key in keys {
            if let Some(bytes) = data.get(&key) {
                router.load(bytes).unwrap();
            } else {
                let p: Vec<_> = key.split('/').collect();
                router.empty_at(
                    p[2].parse().unwrap(),
                    p[3].parse().unwrap(),
                    p[4].parse().unwrap(),
                );
            }
        }
    }
    fn solve(router: &mut PagedRouter, data: &HashMap<String, Vec<u8>>) -> Route {
        for _ in 0..50_000 {
            match router.step(2).unwrap() {
                Step::NeedBlocks { keys, .. } => supply(router, keys, data),
                Step::Running { .. } => {}
                Step::Complete { result } => return result,
                Step::BudgetExceeded { .. } => panic!("budget"),
                Step::Reachable { .. } => panic!("unexpected isochrone"),
            }
        }
        panic!("search did not terminate")
    }
    fn same(a: Route, b: Route) {
        match (a, b) {
            (Route::Found { meters: a, .. }, Route::Found { meters: b, .. }) => {
                assert!((a - b).abs() < 1e-6, "{a} != {b}")
            }
            (Route::NoRoute { .. }, Route::NoRoute { .. }) => {}
            (Route::Unsnappable { endpoint: a, .. }, Route::Unsnappable { endpoint: b, .. }) => {
                assert_eq!(a, b)
            }
            _ => panic!("status mismatch"),
        }
    }

    #[test]
    fn regional_route_limits_search_fanout() {
        let width = 61;
        let nodes: Vec<_> = (0..width * width)
            .map(|i| Node {
                id: i as i64 + 1,
                position: [
                    16. + (i % width) as f64 * 0.01,
                    48. + (i / width) as f64 * 0.0067,
                ],
            })
            .collect();
        let mut segments = Vec::new();
        for i in 0..width * width {
            for j in [
                if i % width + 1 < width {
                    Some(i + 1)
                } else {
                    None
                },
                if i / width + 1 < width {
                    Some(i + width)
                } else {
                    None
                },
            ]
            .into_iter()
            .flatten()
            {
                segments.push(Segment {
                    a: i as u32,
                    b: j as u32,
                    way: segments.len() as i64 + 1,
                    directions: 3,
                });
            }
        }
        let costs = segments
            .iter()
            .map(|e| {
                let seconds = distance(nodes[e.a as usize].position, nodes[e.b as usize].position)
                    / (50. / 3.6);
                [seconds, seconds]
            })
            .collect();
        let g = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, vec![])
            .unwrap();
        let a = g.nodes[30 * width + 15].position;
        let b = g.nodes[30 * width + 45].position;
        let data = payloads(&g);
        let mut r = PagedRouter::new(16 * 1024 * 1024, 100_000);
        r.set_profile(2).unwrap();
        r.begin(a, b).unwrap();
        let result = loop {
            match r.step(4096).unwrap() {
                Step::NeedBlocks { keys, .. } => supply(&mut r, keys, &data),
                Step::Running { .. } => {}
                Step::Complete { result } => break result,
                _ => panic!("unexpected limit"),
            }
        };
        let Route::Found {
            seconds, visited, ..
        } = result
        else {
            panic!("route")
        };
        let expected = (15..45)
            .map(|x| {
                distance(
                    g.nodes[30 * width + x].position,
                    g.nodes[30 * width + x + 1].position,
                ) / (50. / 3.6)
            })
            .sum::<f64>();
        assert!((seconds - expected).abs() < 0.01, "{seconds} != {expected}");
        assert!(visited < 1_000, "eastward route explored {visited} states");
        assert!(
            r.used_keys().len() < 180,
            "route downloaded too much of the surrounding grid"
        );
    }

    #[test]
    fn mld_overlay_matches_flat_dijkstra_across_z11_and_z8_with_turns_and_cuts_fanout() {
        // Construct a large regional grid spanning multiple z11 macro-cells (and z8 boundaries)
        // with directed asymmetric costs AND turn restrictions (including on macro-cell boundaries).
        let mut seed = 42_1337_u64;
        let mut random = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 32) as usize
        };
        let w = 28;
        let h = 10;
        // 0.03 deg lon step ~= 1.37 z14 cells -> 28 steps = 0.84 deg (~38 z14 cells, ~5 z11 macro-cells!)
        let nodes: Vec<_> = (0..w * h)
            .map(|i| Node {
                id: i as i64 + 1,
                position: [
                    15.8 + (i % w) as f64 * 0.03,
                    47.8 + (i / w) as f64 * 0.025,
                ],
            })
            .collect();
        let mut segments = Vec::new();
        for i in 0..w * h {
            for j in [
                if i % w + 1 < w { Some(i + 1) } else { None },
                if i / w + 1 < h { Some(i + w) } else { None },
            ]
            .into_iter()
            .flatten()
            {
                segments.push(Segment {
                    a: i as u32,
                    b: j as u32,
                    way: (random() % 18 + 1) as i64,
                    directions: (random() % 3 + 1) as u8,
                });
            }
        }
        let speed = crate::Graph::MAX_PROFILE_SPEEDS[2];
        let costs = segments
            .iter()
            .map(|e| {
                let base = distance(nodes[e.a as usize].position, nodes[e.b as usize].position)
                    / speed;
                [
                    base * (1.0 + (random() % 40) as f64 / 10.0),
                    base * (1.0 + (random() % 40) as f64 / 10.0),
                ]
            })
            .collect();
        let turns = (0..120)
            .map(|_| Turn {
                via: (random() % (w * h) + 1) as i64,
                from: (random() % 18 + 1) as i64,
                to: (random() % 18 + 1) as i64,
                kind: (random() % 4) as u8,
            })
            .collect();
        let mut way_meta = FastMap::default();
        for way_id in 1..=18 {
            way_meta.insert(
                way_id,
                WayMeta {
                    name: Some(format!("Route {way_id}")),
                    road_class: RoadClass::Primary,
                    roundabout: false,
                },
            );
        }
        let g = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, turns)
            .unwrap()
            .with_way_meta(way_meta);

        let mld_data = payloads_with_mld(&g);
        let z11_count = mld_data.keys().filter(|k| k.contains("/11/")).count();
        let z8_count = mld_data.keys().filter(|k| k.contains("/8/")).count();
        assert!(z11_count >= 4, "expected multiple z11 macro-cells, got {z11_count}");
        assert!(z8_count >= 1, "expected at least one z8 macro-cell, got {z8_count}");

        // Verify MLD1 binary codec round-trip on every macro-cell.
        for (k, bytes) in &mld_data {
            if k.contains("/11/") || k.contains("/8/") {
                let decoded = MldCell::decode(bytes).unwrap();
                assert_eq!(decoded.encode(), *bytes);
            }
        }

        let mut flat = PagedRouter::new(32 * 1024 * 1024, 100_000);
        flat.forward_only = true;
        flat.set_profile(2).unwrap();

        let mut mld = PagedRouter::new(32 * 1024 * 1024, 100_000);
        mld.set_profile(2).unwrap();
        mld.set_mld_enabled(true);

        let mut matched_found = 0;
        let mut used_macro_cells = false;
        for trial in 0..40 {
            let (si, ei) = if trial < 10 {
                // Cross-region trips spanning multiple z11 macro-cells
                let row_a = trial % h;
                let row_b = (trial * 3 + 2) % h;
                (row_a * w + (trial % 3), row_b * w + (w - 1 - (trial % 3)))
            } else {
                (random() % (w * h), random() % (w * h))
            };
            let a = g.nodes[si].position;
            let b = g.nodes[ei].position;
            flat.begin(a, b).unwrap();
            mld.begin(a, b).unwrap();
            let expected = solve(&mut flat, &mld_data);
            let actual = solve(&mut mld, &mld_data);
            if mld
                .used_keys()
                .iter()
                .any(|k| k.contains("/11/") || k.contains("/8/"))
            {
                used_macro_cells = true;
            }
            match (&expected, &actual) {
                (
                    Route::Found { seconds: s1, .. },
                    Route::Found {
                        seconds: s2,
                        meters,
                        coordinates,
                        maneuvers,
                        ..
                    },
                ) => {
                    matched_found += 1;
                    assert!(
                        (s1 - s2).abs() < 1e-6,
                        "trial {trial}: MLD {s2} != flat {s1}"
                    );
                    let len: f64 = coordinates.windows(2).map(|p| distance(p[0], p[1])).sum();
                    assert!((len - meters).abs() < 0.05, "unpacked distance mismatch");
                    assert!(maneuvers.len() >= 2);
                    assert_eq!(maneuvers[0].kind, crate::maneuvers::ManeuverType::Depart);
                    assert_eq!(
                        maneuvers.last().unwrap().kind,
                        crate::maneuvers::ManeuverType::Arrive
                    );
                }
                (Route::NoRoute { .. }, Route::NoRoute { .. }) => {}
                _ => panic!("trial {trial}: status mismatch {expected:?} vs {actual:?}"),
            }
        }
        assert!(matched_found >= 10, "expected found routes");
        assert!(used_macro_cells, "expected MLD search to ascend to z11/z8 macro-cells");
    }

    #[test]
    fn mld_z8_ascension_partial_overlays_and_boundary_turns_match_flat_dijkstra() {
        // 4.5 degrees longitude spans >= 3 distinct z8 macro-cells (each z8 cell is 1.40625 deg).
        let mut seed = 777_999_u64;
        let mut random = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 32) as usize
        };
        let w = 46;
        let h = 4;
        let nodes: Vec<_> = (0..w * h)
            .map(|i| Node {
                id: i as i64 + 1,
                position: [
                    12.0 + (i % w) as f64 * 0.1,
                    48.0 + (i / w) as f64 * 0.08,
                ],
            })
            .collect();
        let mut segments = Vec::new();
        for i in 0..w * h {
            for j in [
                if i % w + 1 < w { Some(i + 1) } else { None },
                if i / w + 1 < h { Some(i + w) } else { None },
            ]
            .into_iter()
            .flatten()
            {
                segments.push(Segment {
                    a: i as u32,
                    b: j as u32,
                    way: (random() % 10 + 1) as i64,
                    directions: if random() % 5 == 0 { 1 } else { 3 },
                });
            }
        }
        let speed = crate::Graph::MAX_PROFILE_SPEEDS[2];
        let costs = segments
            .iter()
            .map(|e| {
                let base = distance(nodes[e.a as usize].position, nodes[e.b as usize].position)
                    / speed;
                [
                    base * (1.0 + (random() % 30) as f64 / 10.0),
                    base * (1.0 + (random() % 30) as f64 / 10.0),
                ]
            })
            .collect();
        let turns = (0..40)
            .map(|_| Turn {
                via: (random() % (w * h) + 1) as i64,
                from: (random() % 10 + 1) as i64,
                to: (random() % 10 + 1) as i64,
                kind: (random() % 4) as u8,
            })
            .collect();
        let g = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, turns)
            .unwrap();
        let full_data = payloads_with_mld(&g);
        let z8_keys: Vec<_> = full_data
            .keys()
            .filter(|k| k.contains("/8/"))
            .cloned()
            .collect();
        assert!(z8_keys.len() >= 3, "expected >=3 z8 macro-cells, got {}", z8_keys.len());

        // Also test a partial overlay where one z8 cell and several z11 cells are absent.
        let mut partial_data = full_data.clone();
        partial_data.remove(&z8_keys[0]);
        let drop_z11: Vec<_> = partial_data
            .keys()
            .filter(|k| k.contains("/11/"))
            .step_by(3)
            .cloned()
            .collect();
        for k in drop_z11 {
            partial_data.remove(&k);
        }

        let mut flat = PagedRouter::new(64 * 1024 * 1024, 100_000);
        flat.forward_only = true;
        flat.set_profile(2).unwrap();

        let mut mld_full = PagedRouter::new(64 * 1024 * 1024, 100_000);
        mld_full.set_profile(2).unwrap();
        mld_full.set_mld_enabled(true);

        let mut mld_partial = PagedRouter::new(64 * 1024 * 1024, 100_000);
        mld_partial.set_profile(2).unwrap();
        mld_partial.set_mld_enabled(true);

        let mut saw_z8 = false;
        let mut found = 0;
        for row in 0..h {
            let a = g.nodes[row * w].position;
            let b = g.nodes[((row + 2) % h) * w + (w - 1)].position;
            flat.begin(a, b).unwrap();
            mld_full.begin(a, b).unwrap();
            mld_partial.begin(a, b).unwrap();
            let expected = solve(&mut flat, &full_data);
            let actual = solve(&mut mld_full, &full_data);
            let actual_partial = solve(&mut mld_partial, &partial_data);
            if mld_full.used_keys().iter().any(|k| k.contains("/8/")) {
                saw_z8 = true;
            }
            match (&expected, &actual, &actual_partial) {
                (
                    Route::Found { seconds: s0, visited: v0, .. },
                    Route::Found { seconds: s1, visited: v1, .. },
                    Route::Found { seconds: s2, .. },
                ) => {
                    found += 1;
                    assert!((s0 - s1).abs() < 1e-6, "z8 MLD {s1} != flat {s0}");
                    assert!((s0 - s2).abs() < 1e-6, "partial MLD {s2} != flat {s0}");
                    assert!(v1 <= v0, "MLD visited {v1} should not exceed flat {v0}");
                }
                (Route::NoRoute { .. }, Route::NoRoute { .. }, Route::NoRoute { .. }) => {}
                _ => panic!("status mismatch across flat/full/partial"),
            }
        }
        assert!(found >= 2, "expected cross-region found routes");
        assert!(saw_z8, "expected search to ascend to z8 macro-cells");
    }

    #[test]
    fn mld_omitted_middle_z8_descends_cleanly_to_z11_with_exact_shortest_path() {
        // 4.8 degrees longitude spans >= 4 z8 macro-cells so the interior z8 cell(s) are strictly
        // outside endpoint_z8; removing the interior z8 cell must fall back seamlessly to its child
        // z11 macro-cells while still using surviving z8 cells elsewhere and matching flat Dijkstra.
        let mut seed = 2026_1127_u64;
        let mut random = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 32) as usize
        };
        let w = 48;
        let h = 4;
        let nodes: Vec<_> = (0..w * h)
            .map(|i| Node {
                id: i as i64 + 1,
                position: [
                    11.5 + (i % w) as f64 * 0.1,
                    48.0 + (i / w) as f64 * 0.08,
                ],
            })
            .collect();
        let mut segments = Vec::new();
        for i in 0..w * h {
            for j in [
                if i % w + 1 < w { Some(i + 1) } else { None },
                if i / w + 1 < h { Some(i + w) } else { None },
            ]
            .into_iter()
            .flatten()
            {
                segments.push(Segment {
                    a: i as u32,
                    b: j as u32,
                    way: (random() % 12 + 1) as i64,
                    directions: 3,
                });
            }
        }
        let speed = crate::Graph::MAX_PROFILE_SPEEDS[0];
        let costs = segments
            .iter()
            .map(|e| {
                let base = distance(nodes[e.a as usize].position, nodes[e.b as usize].position)
                    / speed;
                [
                    base * (1.0 + (random() % 25) as f64 / 10.0),
                    base * (1.0 + (random() % 25) as f64 / 10.0),
                ]
            })
            .collect();
        let g = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(0, costs, vec![])
            .unwrap();
        let full_data = payloads_with_mld(&g);
        let mut z8_keys: Vec<_> = full_data
            .keys()
            .filter(|k| k.contains("/8/"))
            .cloned()
            .collect();
        z8_keys.sort();
        assert!(z8_keys.len() >= 4, "expected >=4 z8 macro-cells, got {}", z8_keys.len());

        // Omit one interior z8 cell (simulating an oversized walking z8 macro-cell omitted by the builder).
        let omitted_z8 = z8_keys[1].clone();
        let omitted_parts: Vec<u32> = omitted_z8
            .rsplit('/')
            .take(2)
            .map(|s| s.parse().unwrap())
            .collect();
        let (omitted_x8, omitted_y8) = (omitted_parts[1], omitted_parts[0]);

        let mut without_mid_z8 = full_data.clone();
        without_mid_z8.remove(&omitted_z8);

        let mut flat = PagedRouter::new(64 * 1024 * 1024, 100_000);
        flat.forward_only = true;
        flat.set_profile(0).unwrap();

        let mut mld_fallback = PagedRouter::new(64 * 1024 * 1024, 100_000);
        mld_fallback.set_profile(0).unwrap();
        mld_fallback.set_mld_enabled(true);

        let a = g.nodes[0].position;
        let b = g.nodes[(h - 1) * w + (w - 1)].position;
        flat.begin(a, b).unwrap();
        mld_fallback.begin(a, b).unwrap();
        let expected = solve(&mut flat, &full_data);
        let actual = solve(&mut mld_fallback, &without_mid_z8);

        match (&expected, &actual) {
            (
                Route::Found {
                    seconds: s0,
                    meters: m0,
                    coordinates: c0,
                    ..
                },
                Route::Found {
                    seconds: s1,
                    meters: m1,
                    coordinates: c1,
                    ..
                },
            ) => {
                assert!((s0 - s1).abs() < 1e-6, "omitted-z8 MLD {s1} != flat {s0}");
                assert!((m0 - m1).abs() < 1e-3, "omitted-z8 meters {m1} != flat {m0}");
                assert_eq!(c0.first(), c1.first());
                assert_eq!(c0.last(), c1.last());
            }
            _ => panic!("expected identical Found routes, got {expected:?} vs {actual:?}"),
        }

        let used = mld_fallback.used_keys();
        assert!(
            !used.contains(&omitted_z8),
            "omitted z8 key should not be resident/used"
        );
        // Must descend to child z11 macro-cells inside the omitted z8 macro-cell...
        assert!(
            used.iter().any(|k| {
                let Some(rest) = k.strip_prefix("routing/cells/11/") else {
                    return false;
                };
                let mut it = rest.split('/');
                let x11: u32 = it.next().unwrap().parse().unwrap();
                let y11: u32 = it.next().unwrap().parse().unwrap();
                (x11 >> 3, y11 >> 3) == (omitted_x8, omitted_y8)
            }),
            "expected search to descend to child z11 cells of omitted z8 ({omitted_x8}/{omitted_y8}); used={used:?}"
        );
        // ...while still using surviving interior z8 macro-cells elsewhere on the same route!
        assert!(
            used.iter().any(|k| k.starts_with("routing/cells/8/")),
            "expected search to still use surviving z8 macro-cells; used={used:?}"
        );
    }

    #[test]
    fn rcl4_codec_roundtrip_way_metadata_and_snap_grid() {
        let mut way_meta = FastMap::default();
        way_meta.insert(
            10,
            WayMeta {
                name: Some("Mariahilfer Strasse".into()),
                road_class: RoadClass::Primary,
                roundabout: false,
            },
        );
        way_meta.insert(
            11,
            WayMeta {
                name: Some("Neubaugasse".into()),
                road_class: RoadClass::Residential,
                roundabout: true,
            },
        );
        let g = transport_graph(vec![]).with_way_meta(way_meta);
        let c = extract_cell_v4(&g, cell([16.0, 48.0]), vec![0, 1, 2, 3]).unwrap();
        let bytes = c.encode();
        assert_eq!(&bytes[..4], b"RCL4");
        let decoded = Cell::decode(&bytes).unwrap();
        assert_eq!(decoded.encode(), bytes);
        assert_eq!(
            decoded.way_meta.get(&10).and_then(|m| m.name.as_deref()),
            Some("Mariahilfer Strasse")
        );
        assert_eq!(
            decoded.way_meta.get(&11).map(|m| m.roundabout),
            Some(true)
        );
        // Overlong multi-byte UTF-8 street names truncate cleanly on a char boundary and round-trip.
        let mut long_meta = FastMap::default();
        long_meta.insert(
            10,
            WayMeta {
                name: Some("Österreichische Straße — ".repeat(20)),
                road_class: RoadClass::Secondary,
                roundabout: false,
            },
        );
        let g_long = transport_graph(vec![]).with_way_meta(long_meta);
        let c_long = extract_cell_v4(&g_long, cell([16.0, 48.0]), vec![0, 1, 2, 3]).unwrap();
        let long_bytes = c_long.encode();
        let long_decoded = Cell::decode(&long_bytes).unwrap();
        let decoded_name = long_decoded.way_meta.get(&10).unwrap().name.as_deref().unwrap();
        assert!(decoded_name.len() <= codec::MAX_RCL4_NAME_BYTES);
        assert!(decoded_name.starts_with("Österreichische Straße"));
        assert_eq!(long_decoded.encode(), long_bytes);

        // Corrupt trailing byte fails cleanly.
        assert!(Cell::decode(&bytes[..bytes.len() - 1]).is_err());

        // Configurable snap limit up to 2000m works.
        let mut r = PagedRouter::new(1_000_000, 10_000);
        r.set_profile(2).unwrap();
        r.load(&bytes).unwrap();
        // ~400m south of [16.0, 48.0] fails at 150m default, succeeds at 600m!
        let far = [16.0, 47.9964];
        r.begin(far, [16.002, 48.0]).unwrap();
        let res = solve(&mut r, &HashMap::from([(key(cell([16.0, 48.0])), bytes.clone())]));
        assert!(matches!(res, Route::Unsnappable { limit_meters, .. } if limit_meters == 150.0));

        r.set_snap_limit(600.0).unwrap();
        r.begin(far, [16.002, 48.0]).unwrap();
        let res = solve(&mut r, &HashMap::from([(key(cell([16.0, 48.0])), bytes)]));
        let Route::Found { maneuvers, .. } = res else {
            panic!("expected route with larger snap limit");
        };
        assert_eq!(maneuvers[0].street_name.as_deref(), Some("Mariahilfer Strasse"));
        assert!(r.set_snap_limit(2500.0).is_err());
    }

    #[test]
    fn profile_switch_and_cancel_keep_cell_cache_warm() {
        let mut g_walk = transport_graph(vec![]);
        g_walk = Graph::new(g_walk.nodes, g_walk.segments)
            .unwrap()
            .with_costs(0, vec![[100., 100.], [100., 100.], [150., 150.], [150., 150.]], vec![])
            .unwrap();
        let g_drive = transport_graph(vec![]);
        let walk_data = payloads(&g_walk);
        let drive_data = payloads(&g_drive);

        let mut r = PagedRouter::new(4 * 1024 * 1024, 10_000);
        r.set_profile(0).unwrap();
        r.begin([16.0, 48.0], [16.002, 48.0]).unwrap();
        assert!(matches!(solve(&mut r, &walk_data), Route::Found { .. }));
        let walk_cells = r.cell_count();
        assert!(walk_cells > 0);

        // Switch to driving: walking cells stay warm in cache!
        r.set_profile(2).unwrap();
        assert_eq!(r.cell_count(), walk_cells);
        r.begin([16.0, 48.0], [16.002, 48.0]).unwrap();
        assert!(matches!(solve(&mut r, &drive_data), Route::Found { .. }));
        let total_cells = r.cell_count();
        assert!(total_cells >= walk_cells * 2);

        // Cancel preserves all cached cells!
        r.begin([16.0, 48.0], [16.002, 48.0]).unwrap();
        r.cancel();
        assert_eq!(r.cell_count(), total_cells);

        // Switching back to walking needs ZERO cell loads!
        r.set_profile(0).unwrap();
        r.begin([16.0, 48.0], [16.002, 48.0]).unwrap();
        let mut needed_any = false;
        loop {
            match r.step(1000).unwrap() {
                Step::NeedBlocks { .. } => {
                    needed_any = true;
                    break;
                }
                Step::Running { .. } => {}
                Step::Complete { result } => {
                    assert!(matches!(result, Route::Found { .. }));
                    break;
                }
                _ => panic!(),
            }
        }
        assert!(!needed_any, "walking cells should still be warm after switching profiles");
    }

    #[test]
    fn bidirectional_matches_forward_search_with_directed_costs_and_turns() {
        let mut seed = 918_273_u64;
        let mut random = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 32) as usize
        };
        for profile in 0..3 {
            let nodes: Vec<_> = (0..64)
                .map(|i| Node {
                    id: i + 1,
                    position: [16. + (i % 8) as f64 * 0.003, 48. + (i / 8) as f64 * 0.002],
                })
                .collect();
            let mut segments = Vec::new();
            for i in 0..64 {
                for j in [
                    if i % 8 < 7 { Some(i + 1) } else { None },
                    if i < 56 { Some(i + 8) } else { None },
                ]
                .into_iter()
                .flatten()
                {
                    segments.push(Segment {
                        a: i,
                        b: j,
                        way: (random() % 12 + 1) as i64,
                        directions: (random() % 3 + 1) as u8,
                    });
                }
            }
            let speed = crate::Graph::MAX_PROFILE_SPEEDS[profile as usize];
            let costs = segments
                .iter()
                .map(|e| {
                    let base = distance(nodes[e.a as usize].position, nodes[e.b as usize].position)
                        / speed;
                    [
                        base * (1. + (random() % 50) as f64 / 10.),
                        base * (1. + (random() % 50) as f64 / 10.),
                    ]
                })
                .collect();
            let turns = (0..60)
                .map(|_| Turn {
                    via: (random() % 64 + 1) as i64,
                    from: (random() % 12 + 1) as i64,
                    to: (random() % 12 + 1) as i64,
                    kind: (random() % 4) as u8,
                })
                .collect();
            let g = Graph::new(nodes, segments)
                .unwrap()
                .with_costs(profile, costs, turns)
                .unwrap();
            let data = payloads(&g);
            let mut forward = PagedRouter::new(1_000_000, 10000);
            forward.forward_only = true;
            let mut bidi = PagedRouter::new(1_000_000, 10000);
            forward.set_profile(profile).unwrap();
            bidi.set_profile(profile).unwrap();
            for _ in 0..120 {
                let points: Vec<_> = (0..2)
                    .map(|_| {
                        let e = &g.segments[random() % g.segments.len()];
                        let t = (random() % 5) as f64 / 4.;
                        let a = g.nodes[e.a as usize].position;
                        let b = g.nodes[e.b as usize].position;
                        [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]
                    })
                    .collect();
                forward.begin(points[0], points[1]).unwrap();
                bidi.begin(points[0], points[1]).unwrap();
                let expected = solve(&mut forward, &data);
                let actual = solve(&mut bidi, &data);
                match (&expected, &actual) {
                    (
                        Route::Found { seconds: a, .. },
                        Route::Found {
                            seconds: b,
                            coordinates,
                            meters,
                            ..
                        },
                    ) => {
                        assert!((a - b).abs() < 1e-6, "{profile}: {points:?}, {a} != {b}");
                        let length: f64 =
                            coordinates.windows(2).map(|p| distance(p[0], p[1])).sum();
                        assert!(
                            (length - meters).abs() < 0.01,
                            "reconstruction distance mismatch"
                        );
                    }
                    (Route::NoRoute { .. }, Route::NoRoute { .. }) => {}
                    _ => panic!("status mismatch: {expected:?} vs {actual:?}"),
                }
            }
        }
    }

    #[test]
    fn resumes_across_cells_and_finds_detour_outside_endpoint_corridor() {
        let g = graph(
            &[
                [16., 48.],
                [16.02, 48.],
                [16.02, 48.04],
                [16.06, 48.04],
                [16.06, 48.],
                [16.08, 48.],
            ],
            3,
        );
        let data = payloads(&g);
        let mut router = PagedRouter::new(8192, 10000);
        let (a, b) = ([16.001, 48.], [16.079, 48.]);
        router.begin(a, b).unwrap();
        let Step::NeedBlocks { keys, .. } = router.step(2).unwrap() else {
            panic!()
        };
        let Step::NeedBlocks { keys: again, .. } = router.step(2).unwrap() else {
            panic!()
        };
        assert_eq!(keys, again);
        supply(&mut router, keys, &data);
        same(g.route(a, b).unwrap(), solve(&mut router, &data));
        assert!(router
            .used_keys()
            .iter()
            .any(|k| k == &key(cell([16.02, 48.04]))));
        router.begin(b, a).unwrap();
        same(g.route(b, a).unwrap(), solve(&mut router, &data));
    }

    #[test]
    fn snaps_long_crossing_edges_and_preserves_partial_oneway_costs() {
        let g = graph(&[[16., 48.], [16.2, 48.]], 1);
        let data = payloads(&g);
        let mut router = PagedRouter::new(8192, 1000);
        for (a, b) in [
            ([16.091, 48.], [16.099, 48.]),
            ([16.099, 48.], [16.091, 48.]),
            ([16.095, 48.], [16.095, 48.]),
            ([15., 49.], [16.1, 48.]),
        ] {
            router.begin(a, b).unwrap();
            same(g.route(a, b).unwrap(), solve(&mut router, &data));
        }
    }

    #[test]
    fn cache_eviction_does_not_lose_search_or_reconstruction() {
        let points: Vec<_> = (0..80)
            .map(|i| [16. + i as f64 * 0.005, 48. + (i % 3) as f64 * 0.001])
            .collect();
        let g = graph(&points, 3);
        let data = payloads(&g);
        let mut router = PagedRouter::new(10000, 1000);
        let a = points[0];
        let b = *points.last().unwrap();
        router.begin(a, b).unwrap();
        same(g.route(a, b).unwrap(), solve(&mut router, &data));
        assert!(router.cell_count() < router.used_keys().len());
        assert!(router.memory() < 10000 + 1000 * 224);
    }

    #[test]
    fn disconnected_crossings_and_budget_are_not_missing_data() {
        let g = Graph::new(
            vec![
                Node {
                    id: 1,
                    position: [16., 48.],
                },
                Node {
                    id: 2,
                    position: [16.04, 48.],
                },
                Node {
                    id: 3,
                    position: [16.02, 47.98],
                },
                Node {
                    id: 4,
                    position: [16.02, 48.02],
                },
            ],
            vec![
                Segment {
                    a: 0,
                    b: 1,
                    way: 1,
                    directions: 3,
                },
                Segment {
                    a: 2,
                    b: 3,
                    way: 2,
                    directions: 3,
                },
            ],
        )
        .unwrap();
        let data = payloads(&g);
        let mut router = PagedRouter::new(8192, 1000);
        router.begin([16., 48.], [16.02, 48.02]).unwrap();
        assert!(matches!(solve(&mut router, &data), Route::NoRoute { .. }));
        let points: Vec<_> = (0..20).map(|i| [16. + i as f64 * 0.002, 48.]).collect();
        let g = graph(&points, 3);
        let data = payloads(&g);
        let mut router = PagedRouter::new(20000, 3);
        router.begin(points[0], points[19]).unwrap();
        loop {
            match router.step(100).unwrap() {
                Step::NeedBlocks { keys, .. } => supply(&mut router, keys, &data),
                Step::Running { .. } => {}
                Step::BudgetExceeded { .. } => break,
                _ => panic!("Budget limit must not produce no-route"),
            }
        }
    }

    #[test]
    fn oversized_snap_working_set_reports_budget_instead_of_thrashing() {
        let g = graph(&[[16., 48.], [16.2, 48.]], 3);
        let data = payloads(&g);
        let size = data
            .values()
            .map(|b| Cell::decode(b).unwrap().memory())
            .max()
            .unwrap();
        let mut router = PagedRouter::new(size, 1000);
        router.begin([16.001, 48.], [16.199, 48.]).unwrap();
        let Step::NeedBlocks { keys, .. } = router.step(10).unwrap() else {
            panic!()
        };
        supply(&mut router, keys, &data);
        assert!(matches!(
            router.step(10).unwrap(),
            Step::BudgetExceeded { .. }
        ));
        assert!(router.memory() <= size);
        router.begin([16.091, 48.], [16.092, 48.]).unwrap();
        same(
            g.route([16.091, 48.], [16.092, 48.]).unwrap(),
            solve(&mut router, &data),
        );
    }

    #[test]
    fn cell_codec_rejects_corruption_and_duplicate_edge_identity() {
        let g = graph(&[[16., 48.], [16.01, 48.], [16.02, 48.]], 3);
        let c = extract_cell(&g, cell([16., 48.]), vec![0, 1]).unwrap();
        let mut bytes = c.encode();
        assert_eq!(Cell::decode(&bytes).unwrap().encode(), bytes);
        assert!(Cell::decode(&bytes[..bytes.len() - 1]).is_err());
        let n = bytes.len();
        bytes[n - 4..].copy_from_slice(&0u32.to_le_bytes());
        assert!(Cell::decode(&bytes).is_err());
    }

    #[test]
    fn osm_cell_identity_roundtrip_and_contract_validation() {
        let make = || transport_graph(vec![]);
        let ids = make()
            .segments
            .iter()
            .map(|s| (s.way as u128) << 32)
            .collect::<Vec<_>>();
        let c = Cell::osm(cell([16., 48.]), make(), ids.clone()).unwrap();
        let mut bytes = c.encode();
        assert_eq!(&bytes[..4], b"RCL3");
        assert_eq!(Cell::decode(&bytes).unwrap().ids, ids);
        assert_eq!(Cell::decode(&bytes).unwrap().encode(), bytes);
        assert!(Cell::decode(&bytes[..bytes.len() - 1]).is_err());
        let n = bytes.len();
        bytes[n - 16..].copy_from_slice(&ids[0].to_le_bytes());
        assert!(Cell::decode(&bytes).is_err());
        assert!(Cell::osm(cell([16., 48.]), make(), vec![0, 1, 2, 3]).is_err());
        let mut router = PagedRouter::new(1_000_000, 1000);
        let legacy = Cell::new(cell([16., 48.]), make(), vec![0, 1, 2, 3]).unwrap();
        router.set_profile(2).unwrap();
        router.load(&c.encode()).unwrap();
        assert!(router.load(&legacy.encode()).is_err());
    }

    fn transport_graph(turns: Vec<Turn>) -> Graph {
        let points = [[16., 48.], [16.001, 48.], [16.001, 48.001], [16.002, 48.]];
        Graph::new(
            points
                .iter()
                .enumerate()
                .map(|(i, p)| Node {
                    id: i as i64 + 1,
                    position: *p,
                })
                .collect(),
            [(0, 1, 10), (1, 3, 11), (0, 2, 20), (2, 3, 21)]
                .iter()
                .map(|(a, b, w)| Segment {
                    a: *a,
                    b: *b,
                    way: *w,
                    directions: 1,
                })
                .collect(),
        )
        .unwrap()
        .with_costs(
            2,
            vec![[10., 20.], [10., 20.], [30., 60.], [30., 60.]],
            turns,
        )
        .unwrap()
    }

    #[test]
    fn turn_rules_change_fastest_route_and_roundtrip_costs() {
        for (turns, expected) in [
            (vec![], 20.),
            (
                vec![Turn {
                    via: 2,
                    from: 10,
                    to: 11,
                    kind: 0,
                }],
                60.,
            ),
        ] {
            let g = transport_graph(turns);
            let bytes = g.encode();
            let decoded = Graph::decode(&bytes).unwrap();
            assert_eq!(decoded.encode(), bytes);
            let data = payloads(&decoded);
            let mut r = PagedRouter::new(1_000_000, 10000);
            r.set_profile(2).unwrap();
            r.begin([16., 48.], [16.002, 48.]).unwrap();
            let Route::Found { seconds, .. } = solve(&mut r, &data) else {
                panic!("route")
            };
            assert_eq!(seconds, expected);
            r.begin([16.002, 48.], [16., 48.]).unwrap();
            assert!(matches!(solve(&mut r, &data), Route::NoRoute { .. }));
        }
    }

    #[test]
    fn partial_edge_times_and_profile_mismatch() {
        let g = transport_graph(vec![]);
        let data = payloads(&g);
        let mut r = PagedRouter::new(1_000_000, 10000);
        assert!(r.load(data.values().next().unwrap()).is_err());
        r.set_profile(2).unwrap();
        r.begin([16.00025, 48.], [16.00075, 48.]).unwrap();
        let Route::Found { seconds, .. } = solve(&mut r, &data) else {
            panic!()
        };
        assert!((seconds - 5.).abs() < 0.01);
    }

    #[test]
    fn isochrone_resumes_missing_cells_and_clips_time_and_distance_bands() {
        let g = transport_graph(vec![]);
        let data = payloads(&g);
        let mut r = PagedRouter::new(1_000_000, 10000);
        r.set_profile(2).unwrap();
        r.begin_isochrone([16., 48.], vec![5., 15., 40.]).unwrap();
        let Step::NeedBlocks { keys, .. } = r.step(1).unwrap() else {
            panic!()
        };
        let Step::NeedBlocks { keys: again, .. } = r.step(1).unwrap() else {
            panic!()
        };
        assert_eq!(keys, again);
        supply(&mut r, keys, &data);
        loop {
            match r.step(1).unwrap() {
                Step::NeedBlocks { keys, .. } => supply(&mut r, keys, &data),
                Step::Running { .. } => {}
                Step::Reachable { result } => {
                    assert_eq!(result.contours.features.len(), 3);
                    assert!(result.segments > 0);
                    let areas: Vec<_> = result
                        .contours
                        .features
                        .iter()
                        .map(|f| f.properties.area_km2)
                        .collect();
                    assert!(areas.windows(2).all(|p| p[0] <= p[1]));
                    break;
                }
                _ => panic!(),
            }
        }
        // Distance-based isodistance bands
        r.begin_isochrone_with_unit([16., 48.], vec![50., 120.], IsochroneUnit::Meters)
            .unwrap();
        loop {
            match r.step(100).unwrap() {
                Step::NeedBlocks { keys, .. } => supply(&mut r, keys, &data),
                Step::Running { .. } => {}
                Step::Reachable { result } => {
                    assert_eq!(result.unit, IsochroneUnit::Meters);
                    assert_eq!(result.contours.features.len(), 2);
                    assert_eq!(result.contours.features[0].properties.meters, Some(50.0));
                    assert_eq!(result.contours.features[1].properties.meters, Some(120.0));
                    break;
                }
                _ => panic!(),
            }
        }
        assert!(r.begin_isochrone([16., 48.], vec![60., 30.]).is_err());
        assert!(r.begin_isochrone([16., 48.], vec![1801.]).is_err());
        assert!(r
            .begin_isochrone_with_unit([16., 48.], vec![50_001.], IsochroneUnit::Meters)
            .is_err());
    }

    #[test]
    fn only_turns_are_a_union_and_u_turn_is_direction_specific() {
        let mut g = transport_graph(vec![
            Turn {
                via: 2,
                from: 10,
                to: 11,
                kind: 1,
            },
            Turn {
                via: 2,
                from: 10,
                to: 20,
                kind: 1,
            },
        ]);
        let c = extract_cell(&g, cell([16., 48.]), vec![0, 1, 2, 3]).unwrap();
        let k = Key {
            node: 2,
            way: 10,
            before: 1,
        };
        assert!(c.allowed(k, 11, 4));
        assert!(c.allowed(k, 20, 3));
        assert!(!c.allowed(k, 21, 3));
        g.turns = vec![Turn {
            via: 2,
            from: 10,
            to: 10,
            kind: 2,
        }];
        let c = extract_cell(&g, cell([16., 48.]), vec![0, 1, 2, 3]).unwrap();
        assert!(!c.allowed(k, 10, 1));
        assert!(c.allowed(k, 10, 4));
    }

    #[test]
    fn fastest_route_can_be_longer_than_shortest_distance() {
        let mut g = transport_graph(vec![]);
        g = g
            .with_costs(
                2,
                vec![[200., 200.], [200., 200.], [30., 30.], [30., 30.]],
                vec![],
            )
            .unwrap();
        let mut r = PagedRouter::new(1_000_000, 10000);
        r.set_profile(2).unwrap();
        r.begin([16., 48.], [16.002, 48.]).unwrap();
        let Route::Found {
            seconds, meters, ..
        } = solve(&mut r, &payloads(&g))
        else {
            panic!()
        };
        assert_eq!(seconds, 60.);
        assert!(meters > distance([16., 48.], [16.002, 48.]) * 1.3);
    }

    #[test]
    fn tight_speed_bound_prunes_backward_corridor_and_marks_mandatory_first() {
        // Corridor running north from A (47.80) to B (48.20) at 100 km/h, PLUS a 100 km/h
        // spur extending 25 km SOUTH behind A down to 47.58. With tight 100 km/h A* and
        // individual-node lower-bound pruning, driving A -> B never expands far south behind A.
        let mut nodes = Vec::new();
        let mut segments = Vec::new();
        let mut costs = Vec::new();
        // Northbound spine: 40 hops of 0.01 deg lat (~1.11 km each) from 47.80 to 48.20.
        for i in 0..=40 {
            nodes.push(Node {
                id: i as i64 + 1,
                position: [16.20, 47.80 + i as f64 * 0.01],
            });
        }
        // Southbound spur behind A: 24 hops of 0.01 deg lat from 47.79 down to 47.56.
        for j in 1..=24 {
            nodes.push(Node {
                id: 100 + j as i64,
                position: [16.20, 47.80 - j as f64 * 0.01],
            });
        }
        let motorway = 100.0 / 3.6;
        let city = 40.0 / 3.6;
        for i in 0..40 {
            let spd = if i >= 35 { city } else { motorway };
            let secs = distance(nodes[i].position, nodes[i + 1].position) / spd;
            segments.push(Segment {
                a: i as u32,
                b: (i + 1) as u32,
                way: 1,
                directions: 3,
            });
            costs.push([secs, secs]);
        }
        for j in 0..24 {
            let a = if j == 0 { 0 } else { 40 + j };
            let b = 41 + j;
            let secs = distance(nodes[a].position, nodes[b].position) / motorway;
            segments.push(Segment {
                a: a as u32,
                b: b as u32,
                way: 2,
                directions: 3,
            });
            costs.push([secs, secs]);
        }
        let g = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, vec![])
            .unwrap();
        let data = payloads(&g);
        let far_south_key = key(cell([16.20, 47.56]));

        let mut r = PagedRouter::new(16 * 1024 * 1024, 100_000);
        r.set_profile(2).unwrap();
        r.begin([16.20, 47.80], [16.20, 48.20]).unwrap();
        let mut saw_search_need = false;
        let result = loop {
            match r.step(4096).unwrap() {
                Step::NeedBlocks {
                    keys,
                    mandatory,
                    visited,
                } => {
                    if visited == 0 {
                        assert_eq!(mandatory, keys.len());
                    } else {
                        saw_search_need = true;
                        assert_eq!(mandatory, 1);
                        // Mandatory key must never be the far-south boundary cell behind A.
                        assert_ne!(keys[0], far_south_key);
                    }
                    // Simulate missing far-south cell if ever speculatively peeked: only load available cells.
                    for k in keys {
                        if k == far_south_key {
                            continue;
                        }
                        if let Some(bytes) = data.get(&k) {
                            r.load(bytes).unwrap();
                        } else {
                            let mut p = k.split('/');
                            let z = p.next().unwrap().parse().unwrap();
                            let x = p.next().unwrap().parse().unwrap();
                            let y = p.next().unwrap().parse().unwrap();
                            r.empty_at(z, x, y);
                        }
                    }
                }
                Step::Running { .. } => {}
                Step::Complete { result } => break result,
                _ => panic!("unexpected step"),
            }
        };
        assert!(saw_search_need);
        assert!(matches!(result, Route::Found { .. }));
        assert!(
            !r.used_keys().contains(&far_south_key),
            "driving A* should not expand 25 km south behind A"
        );
    }

    #[test]
    fn step_encode_binary_round_trips_every_variant() {
        // 1. Running (tag 0, 5 bytes)
        let running = Step::Running { visited: 123_456 }.encode_binary();
        assert_eq!(running.len(), 5);
        assert_eq!(running[0], 0);
        assert_eq!(
            u32::from_le_bytes(running[1..5].try_into().unwrap()),
            123_456
        );

        // 2. NeedBlocks (tag 1, 13 + 9 * count bytes)
        let need = Step::NeedBlocks {
            keys: vec![
                "routing/cells/14/8921/5678".into(),
                "routing/driving/cells/11/1115/709".into(),
                "routing/cells/8/139/88".into(),
            ],
            mandatory: 2,
            visited: 42,
        }
        .encode_binary();
        assert_eq!(need.len(), 13 + 3 * 9);
        assert_eq!(need[0], 1);
        assert_eq!(u32::from_le_bytes(need[1..5].try_into().unwrap()), 42);
        assert_eq!(u32::from_le_bytes(need[5..9].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(need[9..13].try_into().unwrap()), 3);
        let decoded_addrs: Vec<(u8, u32, u32)> = (0..3)
            .map(|i| {
                let off = 13 + i * 9;
                (
                    need[off],
                    u32::from_le_bytes(need[off + 1..off + 5].try_into().unwrap()),
                    u32::from_le_bytes(need[off + 5..off + 9].try_into().unwrap()),
                )
            })
            .collect();
        assert_eq!(
            decoded_addrs,
            vec![(14, 8921, 5678), (11, 1115, 709), (8, 139, 88)]
        );

        // 3. BudgetExceeded (tag 2, 5 bytes)
        let budget = Step::BudgetExceeded { visited: 250_000 }.encode_binary();
        assert_eq!(budget.len(), 5);
        assert_eq!(budget[0], 2);
        assert_eq!(
            u32::from_le_bytes(budget[1..5].try_into().unwrap()),
            250_000
        );

        // 4. Complete (tag 3 + Route JSON)
        let complete_step = Step::Complete {
            result: Route::Found {
                coordinates: vec![[16.0, 48.0], [16.01, 48.0]],
                meters: 742.5,
                seconds: 55.25,
                visited: 17,
                start: Snap {
                    coordinates: [16.0, 48.0],
                    distance_meters: 1.5,
                    way_id: "way/10".into(),
                    segment: 0,
                    t: 0.0,
                },
                end: Snap {
                    coordinates: [16.01, 48.0],
                    distance_meters: 2.0,
                    way_id: "way/11".into(),
                    segment: 1,
                    t: 1.0,
                },
                way_ids: vec!["way/10".into(), "way/11".into()],
                maneuvers: vec![],
            },
        };
        let complete_bin = complete_step.encode_binary();
        assert_eq!(complete_bin[0], 3);
        let parsed: serde_json::Value = serde_json::from_slice(&complete_bin[1..]).unwrap();
        assert_eq!(parsed["status"], "found");
        assert_eq!(parsed["meters"], 742.5);
        assert_eq!(parsed["seconds"], 55.25);
        assert_eq!(parsed["visited"], 17);
        assert_eq!(parsed["start"]["wayId"], "way/10");
        assert_eq!(parsed["end"]["wayId"], "way/11");

        // 5. Reachable (tag 4 + Reachability JSON)
        let g = transport_graph(vec![]);
        let data = payloads(&g);
        let mut r = PagedRouter::new(1_000_000, 10_000);
        r.set_profile(2).unwrap();
        r.begin_isochrone([16.0, 48.0], vec![15.0, 40.0]).unwrap();
        let reachable_bin = loop {
            let step = r.step(100).unwrap();
            match step {
                Step::NeedBlocks { keys, .. } => supply(&mut r, keys, &data),
                Step::Running { .. } => {}
                Step::Reachable { .. } => break step.encode_binary(),
                _ => panic!("unexpected step"),
            }
        };
        assert_eq!(reachable_bin[0], 4);
        let parsed_iso: serde_json::Value = serde_json::from_slice(&reachable_bin[1..]).unwrap();
        assert_eq!(parsed_iso["status"], "reachable");
        assert_eq!(parsed_iso["contours"]["features"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn begin_summary_matches_full_mld_route_and_skips_intermediate_z14_unpacking() {
        // Corridor spanning ~3.6 degrees longitude (multiple z11 and z8 macro-cells)
        let mut seed = 1337_9001_u64;
        let mut random = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 32) as usize
        };
        let w = 48;
        let h = 4;
        let nodes: Vec<_> = (0..w * h)
            .map(|i| Node {
                id: i as i64 + 1,
                position: [
                    14.0 + (i % w) as f64 * 0.08,
                    47.8 + (i / w) as f64 * 0.02,
                ],
            })
            .collect();
        let mut segments = Vec::new();
        for i in 0..w * h {
            for j in [
                if i % w + 1 < w { Some(i + 1) } else { None },
                if i / w + 1 < h { Some(i + w) } else { None },
            ]
            .into_iter()
            .flatten()
            {
                segments.push(Segment {
                    a: i as u32,
                    b: j as u32,
                    way: (random() % 12 + 1) as i64,
                    directions: 3,
                });
            }
        }
        let speed = crate::Graph::MAX_PROFILE_SPEEDS[2];
        let costs = segments
            .iter()
            .map(|e| {
                let base =
                    distance(nodes[e.a as usize].position, nodes[e.b as usize].position) / speed;
                let s0 = base * (1.0 + (random() % 20) as f64 / 10.0);
                let s1 = base * (1.0 + (random() % 20) as f64 / 10.0);
                [s0, s1]
            })
            .collect();
        let g = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, vec![])
            .unwrap();
        let mld_data = payloads_with_mld(&g);
        let z11_count = mld_data.keys().filter(|k| k.contains("/11/")).count();
        let z8_count = mld_data.keys().filter(|k| k.contains("/8/")).count();
        assert!(z11_count >= 6, "expected >= 6 z11 macro-cells, got {z11_count}");
        assert!(z8_count >= 3, "expected >= 3 z8 macro-cells, got {z8_count}");

        let a = g.nodes[0].position;
        let b = g.nodes[(h - 1) * w + (w - 1)].position;

        // 1. Full MLD route (unpacks intermediate z14 child cells for geometry/maneuvers)
        let mut full = PagedRouter::new(64 * 1024 * 1024, 200_000);
        full.set_profile(2).unwrap();
        full.set_mld_enabled(true);
        full.begin(a, b).unwrap();
        let Route::Found {
            seconds: full_secs,
            meters: full_meters,
            coordinates: full_coords,
            maneuvers: full_maneuvers,
            ..
        } = solve(&mut full, &mld_data)
        else {
            panic!("expected full route")
        };
        let full_z14 = full
            .used_keys()
            .into_iter()
            .filter(|k| k.contains("/14/"))
            .count();

        // 2. Summary-only MLD route (skips step_unpack completely!)
        let mut summary = PagedRouter::new(64 * 1024 * 1024, 200_000);
        summary.set_profile(2).unwrap();
        summary.set_mld_enabled(true);
        summary.begin_summary(a, b).unwrap();
        let Route::Found {
            seconds: sum_secs,
            meters: sum_meters,
            coordinates: sum_coords,
            way_ids: sum_ways,
            maneuvers: sum_maneuvers,
            ..
        } = solve(&mut summary, &mld_data)
        else {
            panic!("expected summary route")
        };
        let summary_z14 = summary
            .used_keys()
            .into_iter()
            .filter(|k| k.contains("/14/"))
            .count();
        let summary_macro = summary
            .used_keys()
            .into_iter()
            .filter(|k| k.contains("/11/") || k.contains("/8/"))
            .count();

        assert!((full_secs - sum_secs).abs() < 1e-6, "{full_secs} != {sum_secs}");
        assert!(
            (full_meters - sum_meters).abs() < 1e-3,
            "{full_meters} != {sum_meters}"
        );
        assert!(!full_coords.is_empty());
        assert!(!full_maneuvers.is_empty());
        assert!(sum_coords.is_empty());
        assert!(sum_ways.is_empty());
        assert!(sum_maneuvers.is_empty());
        assert!(summary_macro > 0, "expected summary mode to traverse z11/z8 macro-cells");
        assert!(
            summary_z14 < full_z14,
            "expected summary mode to touch strictly fewer z14 child cells ({summary_z14} < {full_z14})"
        );

        // 3. Same-point fast path in summary mode completes in 0 pops with 0 seconds/meters
        summary.begin_summary(a, a).unwrap();
        let Route::Found {
            seconds: self_secs,
            meters: self_meters,
            visited: self_visited,
            ..
        } = solve(&mut summary, &mld_data)
        else {
            panic!("expected self route")
        };
        assert_eq!(self_secs, 0.0);
        assert_eq!(self_meters, 0.0);
        assert_eq!(self_visited, 0);

        // 4. Subsequent normal `begin()` resets summary_only back to false
        summary.begin(a, b).unwrap();
        let Route::Found {
            coordinates: after_coords,
            ..
        } = solve(&mut summary, &mld_data)
        else {
            panic!("expected full route after summary")
        };
        assert!(!after_coords.is_empty());
    }
}
