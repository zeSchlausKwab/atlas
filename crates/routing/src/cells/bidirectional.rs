//! Exact two-frontier A* with MLD/CRP multi-level macro-cell hierarchy (z14 + z11 + z8),
//! batched missing-cell prefetching, hierarchical shortcut unpacking, and turn-by-turn maneuvers.
use super::*;
use crate::{
    cells::codec::{cell_at, key_at, CellAddr},
    hash::{FastMap, FastSet},
    maneuvers::{build_maneuvers, RouteEdge},
    mld::{MLD_ZOOM_L1, MLD_ZOOM_L2},
};

pub(super) const MAX_NEED_BATCH: usize = 16;
const MAX_PEEK_SCAN: usize = 64;

#[derive(Clone, Copy, Debug)]
pub(super) struct ShortcutStep {
    pub(super) addr: CellAddr,
    pub(super) from: Key,
    pub(super) from_pos: [f64; 2],
    pub(super) to: Key,
    pub(super) to_pos: [f64; 2],
    pub(super) first: Key,
    pub(super) seconds: f64,
}

pub(super) struct BidiRecord {
    pub(super) p: [f64; 2],
    pub(super) g: f64,
    pub(super) meters: f64,
    pub(super) previous: Option<Key>,
    pub(super) way: i64,
    pub(super) edge_seconds: f64,
    pub(super) edge_meters: f64,
    pub(super) shortcut: Option<ShortcutStep>,
}

#[derive(Default)]
struct Frontier {
    queue: BinaryHeap<Entry>,
    records: FastMap<Key, BidiRecord>,
    at_node: FastMap<i64, Vec<Key>>,
    indexed: usize,
}

impl Frontier {
    fn top(&mut self) -> Option<Entry> {
        while let Some(e) = self.queue.peek() {
            if e.g > self.records[&e.key].g {
                self.queue.pop();
            } else {
                return Some(*e);
            }
        }
        None
    }

    fn insert(&mut self, key: Key, r: BidiRecord, potential: f64) {
        if (key.way != 0 || key.before != 0) && !self.records.contains_key(&key) {
            self.at_node.entry(key.node).or_default().push(key);
            self.indexed += 1;
        }
        self.queue.push(Entry {
            key,
            g: r.g,
            f: r.g + potential,
        });
        self.records.insert(key, r);
    }

    fn memory(&self) -> usize {
        self.records.len() * 224 + self.indexed * 96 + self.queue.len() * 64
    }
}

#[derive(Clone)]
enum PlanItem {
    Edge(RouteEdge),
    Shortcut(ShortcutStep),
}

struct UnpackRecord {
    p: [f64; 2],
    g: f64,
    meters: f64,
    previous: Option<Key>,
    way: i64,
    edge_seconds: f64,
    edge_meters: f64,
    shortcut: Option<ShortcutStep>,
}

struct UnpackState {
    plan_index: usize,
    sc: ShortcutStep,
    seeded: bool,
    queue: BinaryHeap<Entry>,
    records: FastMap<Key, UnpackRecord>,
}

impl UnpackState {
    fn new(plan_index: usize, sc: ShortcutStep) -> Self {
        Self {
            plan_index,
            sc,
            seeded: false,
            queue: BinaryHeap::new(),
            records: FastMap::default(),
        }
    }

    fn memory(&self) -> usize {
        self.records.len() * 224 + self.queue.len() * 64
    }
}

pub(super) struct Bidirectional {
    start: Endpoint,
    end: Endpoint,
    start_anchors: Vec<([f64; 2], f64)>,
    end_anchors: Vec<([f64; 2], f64)>,
    fronts: [Frontier; 2],
    speed: f64,
    best: f64,
    best_meters: f64,
    meeting: Option<[Key; 2]>,
    pub(super) visited: usize,
    tie_reverse: bool,
    endpoint_z11: FastSet<(u32, u32)>,
    endpoint_z8: FastSet<(u32, u32)>,
    way_meta: FastMap<i64, WayMeta>,
    plan: Option<Vec<PlanItem>>,
    unpack: Option<UnpackState>,
    summary_only: bool,
}

impl Bidirectional {
    pub(super) fn new(start: Endpoint, end: Endpoint, speed: f64, summary_only: bool) -> Self {
        let mut endpoint_z11 = FastSet::default();
        let mut endpoint_z8 = FastSet::default();
        for pos in [
            start.snap.coordinates,
            start.a.position,
            start.b.position,
            end.snap.coordinates,
            end.a.position,
            end.b.position,
        ] {
            endpoint_z11.insert(cell_at(MLD_ZOOM_L1, pos));
            endpoint_z8.insert(cell_at(MLD_ZOOM_L2, pos));
        }
        let mut s = Self {
            start,
            end,
            start_anchors: Vec::new(),
            end_anchors: Vec::new(),
            speed,
            fronts: Default::default(),
            best: f64::INFINITY,
            best_meters: 0.0,
            meeting: None,
            visited: 0,
            tie_reverse: false,
            endpoint_z11,
            endpoint_z8,
            way_meta: FastMap::default(),
            plan: None,
            unpack: None,
            summary_only,
        };
        let delta = s.end.snap.t - s.start.snap.t;
        if s.start.id == s.end.id
            && ((delta >= 0.0 && s.start.directions & 1 != 0)
                || (delta <= 0.0 && s.start.directions & 2 != 0)
                || delta.abs() < 1e-12)
        {
            s.best = delta.abs() * s.start.costs[usize::from(delta < 0.0)];
            s.best_meters = delta.abs() * s.start.length;
        }
        for (key, p, g, meters) in s.start.connections() {
            s.start_anchors.push((p, g));
            let potential = s.potential(p);
            s.fronts[0].insert(
                key,
                BidiRecord {
                    p,
                    g,
                    meters,
                    previous: None,
                    way: s.start.snap_way(),
                    edge_seconds: g,
                    edge_meters: meters,
                    shortcut: None,
                },
                potential,
            );
        }
        for (node, p, g, meters, next) in s.end.goals() {
            s.end_anchors.push((p, g));
            let key = Key {
                node,
                way: if g <= 1e-12 { 0 } else { s.end.snap_way() },
                before: next,
            };
            let potential = -s.potential(p);
            s.fronts[1].insert(
                key,
                BidiRecord {
                    p,
                    g,
                    meters,
                    previous: None,
                    way: s.end.snap_way(),
                    edge_seconds: g,
                    edge_meters: meters,
                    shortcut: None,
                },
                potential,
            );
        }
        s
    }

    #[inline]
    fn potential(&self, p: [f64; 2]) -> f64 {
        (distance(p, self.end.snap.coordinates) - distance(self.start.snap.coordinates, p))
            / (2.0 * self.speed)
    }

    /// Exact admissible lower bound on remaining travel time from `pos` to the opposite endpoint.
    #[inline]
    fn remaining_lower_bound(&self, side: usize, pos: [f64; 2]) -> f64 {
        let anchors = if side == 0 {
            &self.end_anchors
        } else {
            &self.start_anchors
        };
        anchors
            .iter()
            .map(|&(q, tail)| distance(pos, q) / self.speed + tail)
            .fold(f64::INFINITY, f64::min)
    }

    /// True iff no path through `(side, g, pos)` can improve on the incumbent `self.best`.
    #[inline]
    fn pruned(&self, side: usize, g: f64, pos: [f64; 2]) -> bool {
        self.best.is_finite()
            && (g > self.best || g + self.remaining_lower_bound(side, pos) >= self.best + 1e-6)
    }

    pub(super) fn memory(&self) -> usize {
        self.fronts.iter().map(Frontier::memory).sum::<usize>()
            + self.unpack.as_ref().map_or(0, UnpackState::memory)
    }

    #[inline]
    fn active_cell(
        &self,
        pos: [f64; 2],
        cells: &CellCache,
        profile: u32,
        mld_enabled: bool,
    ) -> CellAddr {
        let base = CellAddr::for_pos(CELL_ZOOM as u8, pos);
        if !mld_enabled {
            return base;
        }
        let m11 = base.parent_at(MLD_ZOOM_L1);
        if self.endpoint_z11.contains(&(m11.x, m11.y)) {
            return base;
        }
        let m8 = base.parent_at(MLD_ZOOM_L2);
        if !self.endpoint_z8.contains(&(m8.x, m8.y)) && !cells.is_empty(profile, &m8) {
            return m8;
        }
        if !cells.is_empty(profile, &m11) {
            return m11;
        }
        base
    }

    fn join_with<F>(&mut self, side: usize, key: Key, allowed_fn: F)
    where
        F: Fn(Key, i64, i64) -> bool,
    {
        let other_front = &self.fronts[1 - side];
        let canonical = Key {
            node: key.node,
            way: 0,
            before: 0,
        };
        let others = other_front
            .records
            .contains_key(&canonical)
            .then_some(canonical)
            .into_iter()
            .chain(
                other_front
                    .at_node
                    .get(&key.node)
                    .into_iter()
                    .flat_map(|keys| keys.iter().copied()),
            );
        for other in others {
            let keys = if side == 0 {
                [key, other]
            } else {
                [other, key]
            };
            let a = &self.fronts[0].records[&keys[0]];
            let b = &self.fronts[1].records[&keys[1]];
            let total = a.g + b.g;
            if total < self.best
                && (keys[1].way == 0 || allowed_fn(keys[0], keys[1].way, keys[1].before))
            {
                self.best = total;
                self.best_meters = a.meters + b.meters;
                self.meeting = Some(keys);
            }
        }
    }

    /// Collect `first_addr` (mandatory, always at index 0) plus up to `MAX_NEED_BATCH - 1`
    /// distinct speculative missing cell addresses from the top of both frontiers without
    /// losing unpruned priority queue entries.
    fn collect_missing_batch(
        &mut self,
        first_addr: CellAddr,
        cells: &CellCache,
        profile: u32,
        mld_enabled: bool,
    ) -> Vec<String> {
        let mut missing = FastSet::<CellAddr>::default();
        missing.insert(first_addr);
        let min_f = [
            self.fronts[0].top().map_or(f64::INFINITY, |e| e.f),
            self.fronts[1].top().map_or(f64::INFINITY, |e| e.f),
        ];
        for side in 0..2 {
            let other_f = min_f[1 - side];
            let mut popped = Vec::with_capacity(MAX_PEEK_SCAN);
            while popped.len() < MAX_PEEK_SCAN && missing.len() < MAX_NEED_BATCH {
                let Some(e) = self.fronts[side].queue.pop() else {
                    break;
                };
                let (rec_g, rec_p) = {
                    let rec = &self.fronts[side].records[&e.key];
                    (rec.g, rec.p)
                };
                if e.g > rec_g || self.pruned(side, e.g, rec_p) {
                    continue; // discard stale or provably suboptimal entry permanently
                }
                if self.best.is_finite() && e.f + other_f >= self.best - 1e-7 {
                    popped.push(e);
                    break;
                }
                let addr = self.active_cell(rec_p, cells, profile, mld_enabled);
                if !cells.contains(profile, &addr) && !cells.is_empty(profile, &addr) {
                    missing.insert(addr);
                }
                popped.push(e);
            }
            for e in popped {
                self.fronts[side].queue.push(e);
            }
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

    fn record_way_meta(&mut self, c: &Cell, way: i64) {
        if !c.way_meta.is_empty() && !self.way_meta.contains_key(&way) {
            if let Some(meta) = c.way_meta.get(&way) {
                self.way_meta.insert(way, meta.clone());
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn step(
        &mut self,
        cells: &mut CellCache,
        profile: u32,
        mld_enabled: bool,
        touched: &mut FastSet<CellAddr>,
        limit: usize,
        search_limit: usize,
    ) -> Result<Step, String> {
        if self.plan.is_some() {
            return self.step_unpack(cells, profile, touched, limit, search_limit);
        }

        // Capture metadata for snapped start/end ways if resident (skip in summary-only mode).
        if !self.summary_only {
            for (pos, way) in [
                (self.start.snap.coordinates, self.start.snap_way()),
                (self.end.snap.coordinates, self.end.snap_way()),
            ] {
                if !self.way_meta.contains_key(&way) {
                    if let Some(c) = cells.get_base(profile, &cell(pos)) {
                        if let Some(meta) = c.way_meta.get(&way) {
                            self.way_meta.insert(way, meta.clone());
                        }
                    }
                }
            }
        }

        for _ in 0..limit.clamp(1, 65_536) {
            let (Some(a), Some(b)) = (self.fronts[0].top(), self.fronts[1].top()) else {
                return self.begin_finish(cells, profile, touched, limit, search_limit);
            };
            if self.best.is_finite() && a.f + b.f >= self.best - 1e-7 {
                return self.begin_finish(cells, profile, touched, limit, search_limit);
            }
            let side = usize::from(a.f > b.f || (a.f == b.f && self.tie_reverse));
            let entry = if side == 0 { a } else { b };
            let record = &self.fronts[side].records[&entry.key];
            let (pos, meters, via_shortcut_addr) = (
                record.p,
                record.meters,
                record.shortcut.map(|sc| sc.addr),
            );
            if self.pruned(side, entry.g, pos) {
                self.fronts[side].queue.pop();
                continue;
            }
            let addr = self.active_cell(pos, cells, profile, mld_enabled);
            if !cells.contains(profile, &addr) {
                if cells.is_empty(profile, &addr) {
                    return Err("Missing owner cell for a known routing node".into());
                }
                let keys = self.collect_missing_batch(addr, cells, profile, mld_enabled);
                return Ok(Step::NeedBlocks {
                    keys,
                    mandatory: 1,
                    visited: self.visited,
                });
            }
            self.tie_reverse = !self.tie_reverse;
            self.fronts[side].queue.pop();
            touched.insert(addr);
            self.visited += 1;

            if addr.z == CELL_ZOOM as u8 {
                let c = cells.get_base_mut(profile, &(addr.x, addr.y)).unwrap();
                let i = *c
                    .by_id
                    .get(&entry.key.node)
                    .ok_or("Routing cell is missing a referenced node")?;
                if c.graph.nodes[i].position != pos {
                    return Err("Conflicting routing node coordinates".into());
                }
                self.join_with(side, entry.key, |f, w, n| c.allowed(f, w, n));
                let arcs = if side == 0 {
                    &c.graph.adjacency[i]
                } else {
                    &c.incoming[i]
                };
                for arc in arcs {
                    let n = &c.graph.nodes[arc.to];
                    let seg = &c.graph.segments[arc.segment];
                    let allowed = if side == 0 {
                        c.allowed(entry.key, seg.way, n.id)
                    } else {
                        entry.key.way == 0
                            || c.allowed(
                                Key {
                                    node: entry.key.node,
                                    way: seg.way,
                                    before: n.id,
                                },
                                entry.key.way,
                                entry.key.before,
                            )
                    };
                    if !allowed {
                        continue;
                    }
                    let g = entry.g + arc.seconds;
                    let restricted = c.turns_by_node.contains_key(&n.id);
                    let key = Key {
                        node: n.id,
                        way: if restricted { seg.way } else { 0 },
                        before: if restricted { entry.key.node } else { 0 },
                    };
                    if self.pruned(side, g, n.position)
                        || self.fronts[side]
                            .records
                            .get(&key)
                            .is_some_and(|r| r.g < g || (r.g == g && r.shortcut.is_none()))
                    {
                        continue;
                    }
                    let count: usize = self.fronts.iter().map(|f| f.records.len()).sum();
                    let queued: usize = self.fronts.iter().map(|f| f.queue.len()).sum();
                    if queued >= search_limit * 4
                        || (count >= search_limit
                            && !self.fronts[side].records.contains_key(&key))
                    {
                        return Ok(Step::BudgetExceeded {
                            visited: self.visited,
                        });
                    }
                    if !self.summary_only {
                        self.record_way_meta(c, seg.way);
                    }
                    let potential =
                        self.potential(n.position) * if side == 0 { 1.0 } else { -1.0 };
                    self.fronts[side].insert(
                        key,
                        BidiRecord {
                            p: n.position,
                            g,
                            meters: meters + arc.meters,
                            previous: Some(entry.key),
                            way: seg.way,
                            edge_seconds: arc.seconds,
                            edge_meters: arc.meters,
                            shortcut: None,
                        },
                        potential,
                    );
                    self.join_with(side, key, |f, w, nxt| c.allowed(f, w, nxt));
                }
            } else {
                // Macro-cell expansion (z11 or z8 MLD1).
                let m = cells.get_macro_mut(profile, addr).unwrap();
                let bidx = *m
                    .by_id
                    .get(&entry.key.node)
                    .ok_or("MLD macro-cell is missing a referenced boundary node")?;
                if m.nodes[bidx].position != pos {
                    return Err("Conflicting MLD boundary node coordinates".into());
                }
                self.join_with(side, entry.key, |f, w, n| m.allowed(f, w, n));
                let arrived_via_same_macro = via_shortcut_addr == Some(addr);

                if side == 0 {
                    // 1. Always relax exiting cross-boundary edges leaving this macro-cell.
                    for &ei in &m.out_by_node[bidx] {
                        let e = m.cross_out[ei];
                        if !m.allowed(entry.key, e.way, e.to_id) {
                            continue;
                        }
                        let g = entry.g + e.seconds;
                        let key = Key {
                            node: e.to_id,
                            way: if e.to_restricted { e.way } else { 0 },
                            before: if e.to_restricted { entry.key.node } else { 0 },
                        };
                        if self.pruned(0, g, e.to_position)
                            || self.fronts[0]
                                .records
                                .get(&key)
                                .is_some_and(|r| r.g < g || (r.g == g && r.shortcut.is_none()))
                        {
                            continue;
                        }
                        let count: usize = self.fronts.iter().map(|f| f.records.len()).sum();
                        let queued: usize = self.fronts.iter().map(|f| f.queue.len()).sum();
                        if queued >= search_limit * 4
                            || (count >= search_limit
                                && !self.fronts[0].records.contains_key(&key))
                        {
                            return Ok(Step::BudgetExceeded {
                                visited: self.visited,
                            });
                        }
                        let potential = self.potential(e.to_position);
                        self.fronts[0].insert(
                            key,
                            BidiRecord {
                                p: e.to_position,
                                g,
                                meters: meters + e.meters,
                                previous: Some(entry.key),
                                way: e.way,
                                edge_seconds: e.seconds,
                                edge_meters: e.meters,
                                shortcut: None,
                            },
                            potential,
                        );
                        self.join_with(0, key, |f, w, n| m.allowed(f, w, n));
                    }

                    // 2. Relax internal shortcuts across this macro-cell when entering from outside.
                    if !arrived_via_same_macro {
                        if let Some(sc_indices) = m.fwd_shortcuts.get(&entry.key) {
                            for &si in sc_indices {
                                let sc = m.shortcuts[si];
                                let to_key = m.portal_key(sc.to_portal);
                                let to_pos = m.nodes[m.portals[sc.to_portal as usize].node_idx as usize].position;
                                let g = entry.g + sc.seconds;
                                if self.pruned(0, g, to_pos)
                                    || self.fronts[0]
                                        .records
                                        .get(&to_key)
                                        .is_some_and(|r| r.g <= g)
                                {
                                    continue;
                                }
                                let count: usize = self.fronts.iter().map(|f| f.records.len()).sum();
                                let queued: usize = self.fronts.iter().map(|f| f.queue.len()).sum();
                                if queued >= search_limit * 4
                                    || (count >= search_limit
                                        && !self.fronts[0].records.contains_key(&to_key))
                                {
                                    return Ok(Step::BudgetExceeded {
                                        visited: self.visited,
                                    });
                                }
                                let first_key = m.portal_key(sc.first_portal);
                                let potential = self.potential(to_pos);
                                self.fronts[0].insert(
                                    to_key,
                                    BidiRecord {
                                        p: to_pos,
                                        g,
                                        meters: meters + sc.meters,
                                        previous: Some(entry.key),
                                        way: 0,
                                        edge_seconds: sc.seconds,
                                        edge_meters: sc.meters,
                                        shortcut: Some(ShortcutStep {
                                            addr,
                                            from: entry.key,
                                            from_pos: pos,
                                            to: to_key,
                                            to_pos,
                                            first: first_key,
                                            seconds: sc.seconds,
                                        }),
                                    },
                                    potential,
                                );
                                self.join_with(0, to_key, |f, w, n| m.allowed(f, w, n));
                            }
                        }
                    }
                } else {
                    // Reverse expansion inside macro-cell `m`.
                    // 1. Always relax entering cross-boundary edges backward out of this macro-cell.
                    for &ei in &m.in_by_node[bidx] {
                        let e = m.cross_in[ei];
                        let allowed = entry.key.way == 0
                            || m.allowed(
                                Key {
                                    node: entry.key.node,
                                    way: e.way,
                                    before: e.from_id,
                                },
                                entry.key.way,
                                entry.key.before,
                            );
                        if !allowed {
                            continue;
                        }
                        let g = entry.g + e.seconds;
                        let key = Key {
                            node: e.from_id,
                            way: if e.from_restricted { e.way } else { 0 },
                            before: if e.from_restricted {
                                entry.key.node
                            } else {
                                0
                            },
                        };
                        if self.pruned(1, g, e.from_position)
                            || self.fronts[1]
                                .records
                                .get(&key)
                                .is_some_and(|r| r.g < g || (r.g == g && r.shortcut.is_none()))
                        {
                            continue;
                        }
                        let count: usize = self.fronts.iter().map(|f| f.records.len()).sum();
                        let queued: usize = self.fronts.iter().map(|f| f.queue.len()).sum();
                        if queued >= search_limit * 4
                            || (count >= search_limit
                                && !self.fronts[1].records.contains_key(&key))
                        {
                            return Ok(Step::BudgetExceeded {
                                visited: self.visited,
                            });
                        }
                        let potential = -self.potential(e.from_position);
                        self.fronts[1].insert(
                            key,
                            BidiRecord {
                                p: e.from_position,
                                g,
                                meters: meters + e.meters,
                                previous: Some(entry.key),
                                way: e.way,
                                edge_seconds: e.seconds,
                                edge_meters: e.meters,
                                shortcut: None,
                            },
                            potential,
                        );
                        self.join_with(1, key, |f, w, n| m.allowed(f, w, n));
                    }

                    // 2. Relax internal shortcuts backward when entering `m` in reverse from outside.
                    if !arrived_via_same_macro {
                        for &si in &m.rev_shortcuts_by_node[bidx] {
                            let sc = m.shortcuts[si];
                            let to_key = m.portal_key(sc.to_portal);
                            if entry.key.way != 0
                                && !m.allowed(to_key, entry.key.way, entry.key.before)
                            {
                                continue;
                            }
                            let from_key = m.portal_key(sc.from_portal);
                            let first_key = m.portal_key(sc.first_portal);
                            let from_pos = m.nodes
                                [m.portals[sc.from_portal as usize].node_idx as usize]
                                .position;
                            let g = entry.g + sc.seconds;
                            if self.pruned(1, g, from_pos)
                                || self.fronts[1]
                                    .records
                                    .get(&first_key)
                                    .is_some_and(|r| r.g <= g)
                            {
                                continue;
                            }
                            let count: usize = self.fronts.iter().map(|f| f.records.len()).sum();
                            let queued: usize = self.fronts.iter().map(|f| f.queue.len()).sum();
                            if queued >= search_limit * 4
                                || (count >= search_limit
                                    && !self.fronts[1].records.contains_key(&first_key))
                            {
                                return Ok(Step::BudgetExceeded {
                                    visited: self.visited,
                                });
                            }
                            let potential = -self.potential(from_pos);
                            self.fronts[1].insert(
                                first_key,
                                BidiRecord {
                                    p: from_pos,
                                    g,
                                    meters: meters + sc.meters,
                                    previous: Some(entry.key),
                                    way: 0,
                                    edge_seconds: sc.seconds,
                                    edge_meters: sc.meters,
                                    shortcut: Some(ShortcutStep {
                                        addr,
                                        from: from_key,
                                        from_pos,
                                        to: to_key,
                                        to_pos: pos,
                                        first: first_key,
                                        seconds: sc.seconds,
                                    }),
                                },
                                potential,
                            );
                            self.join_with(1, first_key, |f, w, n| m.allowed(f, w, n));
                        }
                    }
                }
            }
        }
        Ok(Step::Running {
            visited: self.visited,
        })
    }

    fn begin_finish(
        &mut self,
        cells: &mut CellCache,
        profile: u32,
        touched: &mut FastSet<CellAddr>,
        limit: usize,
        search_limit: usize,
    ) -> Result<Step, String> {
        if !self.best.is_finite() {
            return Ok(Step::Complete {
                result: Route::NoRoute {
                    start: self.start.snap.clone(),
                    end: self.end.snap.clone(),
                    visited: self.visited,
                },
            });
        }
        if self.summary_only {
            return Ok(Step::Complete {
                result: Route::Found {
                    coordinates: Vec::new(),
                    way_ids: Vec::new(),
                    meters: self.best_meters,
                    seconds: self.best,
                    visited: self.visited,
                    start: self.start.snap.clone(),
                    end: self.end.snap.clone(),
                    maneuvers: Vec::new(),
                },
            });
        }
        let mut plan = Vec::<PlanItem>::new();
        if let Some([fwd_key, rev_key]) = self.meeting {
            // Reconstruct forward chain: start.snap -> ... -> meeting.
            let mut fwd_items = Vec::<PlanItem>::new();
            let mut cur_key = fwd_key;
            loop {
                let r = &self.fronts[0].records[&cur_key];
                if let Some(prev_key) = r.previous {
                    if let Some(sc) = r.shortcut {
                        fwd_items.push(PlanItem::Shortcut(sc));
                    } else {
                        let prev = &self.fronts[0].records[&prev_key];
                        fwd_items.push(PlanItem::Edge(RouteEdge {
                            from: prev.p,
                            to: r.p,
                            meters: r.edge_meters,
                            seconds: r.edge_seconds,
                            way: r.way,
                        }));
                    }
                    cur_key = prev_key;
                } else {
                    if r.edge_meters > 1e-9 || r.edge_seconds > 1e-9 {
                        fwd_items.push(PlanItem::Edge(RouteEdge {
                            from: self.start.snap.coordinates,
                            to: r.p,
                            meters: r.edge_meters,
                            seconds: r.edge_seconds,
                            way: self.start.snap_way(),
                        }));
                    }
                    break;
                }
            }
            fwd_items.reverse();
            plan.extend(fwd_items);

            // Reconstruct reverse chain: meeting -> ... -> end.snap.
            let mut cur_key = rev_key;
            loop {
                let r = &self.fronts[1].records[&cur_key];
                if let Some(next_key) = r.previous {
                    if let Some(sc) = r.shortcut {
                        plan.push(PlanItem::Shortcut(sc));
                    } else {
                        let next = &self.fronts[1].records[&next_key];
                        plan.push(PlanItem::Edge(RouteEdge {
                            from: r.p,
                            to: next.p,
                            meters: r.edge_meters,
                            seconds: r.edge_seconds,
                            way: r.way,
                        }));
                    }
                    cur_key = next_key;
                } else {
                    if r.edge_meters > 1e-9 || r.edge_seconds > 1e-9 {
                        plan.push(PlanItem::Edge(RouteEdge {
                            from: r.p,
                            to: self.end.snap.coordinates,
                            meters: r.edge_meters,
                            seconds: r.edge_seconds,
                            way: self.end.snap_way(),
                        }));
                    }
                    break;
                }
            }
        } else {
            // Direct single-segment route.
            plan.push(PlanItem::Edge(RouteEdge {
                from: self.start.snap.coordinates,
                to: self.end.snap.coordinates,
                meters: self.best_meters,
                seconds: self.best,
                way: self.start.snap_way(),
            }));
        }

        let has_shortcuts = plan.iter().any(|p| matches!(p, PlanItem::Shortcut(_)));
        self.plan = Some(plan);
        if has_shortcuts {
            self.step_unpack(cells, profile, touched, limit, search_limit)
        } else {
            self.finalize_plan()
        }
    }

    fn unpack_active_cell(
        macro_addr: CellAddr,
        pos: [f64; 2],
        cells: &CellCache,
        profile: u32,
    ) -> CellAddr {
        let base = CellAddr::for_pos(CELL_ZOOM as u8, pos);
        if macro_addr.z == MLD_ZOOM_L2 {
            let m11 = base.parent_at(MLD_ZOOM_L1);
            if !cells.is_empty(profile, &m11) {
                return m11;
            }
        }
        base
    }

    fn step_unpack(
        &mut self,
        cells: &mut CellCache,
        profile: u32,
        touched: &mut FastSet<CellAddr>,
        limit: usize,
        search_limit: usize,
    ) -> Result<Step, String> {
        let mut budget = limit.clamp(1, 65_536);
        loop {
            if self.unpack.is_none() {
                let next_idx = self
                    .plan
                    .as_ref()
                    .unwrap()
                    .iter()
                    .position(|p| matches!(p, PlanItem::Shortcut(_)));
                let Some(idx) = next_idx else {
                    return self.finalize_plan();
                };
                let PlanItem::Shortcut(sc) = self.plan.as_ref().unwrap()[idx] else {
                    unreachable!();
                };
                self.unpack = Some(UnpackState::new(idx, sc));
            }

            let speed = self.speed;
            let state = self.unpack.as_mut().unwrap();
            let sc = state.sc;
            let max_g = sc.seconds * (1.0 + 1e-6) + 1e-4;

            if !state.seeded {
                let addr = Self::unpack_active_cell(sc.addr, sc.from_pos, cells, profile);
                if !cells.contains(profile, &addr) {
                    if cells.is_empty(profile, &addr) {
                        return Err("Missing child cell while unpacking MLD shortcut".into());
                    }
                    return Ok(Step::NeedBlocks {
                        keys: vec![key_at(addr)],
                        mandatory: 1,
                        visited: self.visited,
                    });
                }
                touched.insert(addr);
                let forced_first = sc.first.way != 0;
                if addr.z == CELL_ZOOM as u8 {
                    let c = cells.get_base_mut(profile, &(addr.x, addr.y)).unwrap();
                    let i = *c
                        .by_id
                        .get(&sc.from.node)
                        .ok_or("Missing start node while unpacking MLD shortcut")?;
                    for arc in &c.graph.adjacency[i] {
                        let n = &c.graph.nodes[arc.to];
                        let seg = &c.graph.segments[arc.segment];
                        if cell_at(sc.addr.z, n.position) != (sc.addr.x, sc.addr.y) {
                            continue;
                        }
                        if !c.allowed(sc.from, seg.way, n.id) {
                            continue;
                        }
                        if forced_first && (seg.way != sc.first.way || n.id != sc.first.before) {
                            continue;
                        }
                        let restricted = c.turns_by_node.contains_key(&n.id);
                        let key = Key {
                            node: n.id,
                            way: if restricted { seg.way } else { 0 },
                            before: if restricted { sc.from.node } else { 0 },
                        };
                        let g = arc.seconds;
                        if g > max_g
                            || state
                                .records
                                .get(&key)
                                .is_some_and(|r| r.g < g || (r.g == g && r.meters <= arc.meters))
                        {
                            continue;
                        }
                        if !c.way_meta.is_empty() && !self.way_meta.contains_key(&seg.way) {
                            if let Some(meta) = c.way_meta.get(&seg.way) {
                                self.way_meta.insert(seg.way, meta.clone());
                            }
                        }
                        let h = distance(n.position, sc.to_pos) / speed;
                        state.queue.push(Entry { f: g + h, g, key });
                        state.records.insert(
                            key,
                            UnpackRecord {
                                p: n.position,
                                g,
                                meters: arc.meters,
                                previous: None,
                                way: seg.way,
                                edge_seconds: arc.seconds,
                                edge_meters: arc.meters,
                                shortcut: None,
                            },
                        );
                    }
                } else {
                    let m = cells.get_macro_mut(profile, addr).unwrap();
                    let bidx = *m
                        .by_id
                        .get(&sc.from.node)
                        .ok_or("Missing boundary node while unpacking z8 MLD shortcut")?;
                    // 1. Cross-out edges of child z11 staying inside z8 macro-cell.
                    for &ei in &m.out_by_node[bidx] {
                        let e = m.cross_out[ei];
                        if cell_at(sc.addr.z, e.to_position) != (sc.addr.x, sc.addr.y) {
                            continue;
                        }
                        if !m.allowed(sc.from, e.way, e.to_id) {
                            continue;
                        }
                        if forced_first && (e.way != sc.first.way || e.to_id != sc.first.before) {
                            continue;
                        }
                        let key = Key {
                            node: e.to_id,
                            way: if e.to_restricted { e.way } else { 0 },
                            before: if e.to_restricted { sc.from.node } else { 0 },
                        };
                        let g = e.seconds;
                        if g > max_g
                            || state
                                .records
                                .get(&key)
                                .is_some_and(|r| r.g < g || (r.g == g && r.meters <= e.meters))
                        {
                            continue;
                        }
                        let h = distance(e.to_position, sc.to_pos) / speed;
                        state.queue.push(Entry { f: g + h, g, key });
                        state.records.insert(
                            key,
                            UnpackRecord {
                                p: e.to_position,
                                g,
                                meters: e.meters,
                                previous: None,
                                way: e.way,
                                edge_seconds: e.seconds,
                                edge_meters: e.meters,
                                shortcut: None,
                            },
                        );
                    }
                    // 2. Internal shortcuts of child z11.
                    if let Some(sc_indices) = m.fwd_shortcuts.get(&sc.from) {
                        for &si in sc_indices {
                            let csc = m.shortcuts[si];
                            let cfirst = m.portal_key(csc.first_portal);
                            if forced_first && cfirst != sc.first {
                                continue;
                            }
                            let to_key = m.portal_key(csc.to_portal);
                            let to_pos = m.nodes
                                [m.portals[csc.to_portal as usize].node_idx as usize]
                                .position;
                            let g = csc.seconds;
                            if g > max_g
                                || state.records.get(&to_key).is_some_and(|r| {
                                    r.g < g || (r.g == g && r.meters <= csc.meters)
                                })
                            {
                                continue;
                            }
                            let h = distance(to_pos, sc.to_pos) / speed;
                            state.queue.push(Entry {
                                f: g + h,
                                g,
                                key: to_key,
                            });
                            state.records.insert(
                                to_key,
                                UnpackRecord {
                                    p: to_pos,
                                    g,
                                    meters: csc.meters,
                                    previous: None,
                                    way: 0,
                                    edge_seconds: csc.seconds,
                                    edge_meters: csc.meters,
                                    shortcut: Some(ShortcutStep {
                                        addr,
                                        from: sc.from,
                                        from_pos: sc.from_pos,
                                        to: to_key,
                                        to_pos,
                                        first: cfirst,
                                        seconds: csc.seconds,
                                    }),
                                },
                            );
                        }
                    }
                }
                state.seeded = true;
            }

            let mut finished_key = None;
            while budget > 0 {
                let Some(entry) = state.queue.pop() else {
                    return Err("Failed to unpack MLD shortcut".into());
                };
                let rec = &state.records[&entry.key];
                if entry.g > rec.g {
                    continue;
                }
                if entry.key == sc.to {
                    finished_key = Some(entry.key);
                    break;
                }
                if entry.f > max_g {
                    continue;
                }
                let (pos, meters, via_shortcut_addr) =
                    (rec.p, rec.meters, rec.shortcut.map(|s| s.addr));
                let addr = Self::unpack_active_cell(sc.addr, pos, cells, profile);
                if !cells.contains(profile, &addr) {
                    if cells.is_empty(profile, &addr) {
                        return Err("Missing child cell while unpacking MLD shortcut".into());
                    }
                    state.queue.push(entry);
                    // Batch missing child cells along the unpacking corridor (`addr` is mandatory at index 0).
                    let mut missing = FastSet::<CellAddr>::default();
                    missing.insert(addr);
                    let mut popped = Vec::with_capacity(MAX_PEEK_SCAN);
                    while popped.len() < MAX_PEEK_SCAN && missing.len() < MAX_NEED_BATCH {
                        let Some(e) = state.queue.pop() else {
                            break;
                        };
                        let r = &state.records[&e.key];
                        if e.g > r.g || e.f > max_g {
                            continue;
                        }
                        let a = Self::unpack_active_cell(sc.addr, r.p, cells, profile);
                        if !cells.contains(profile, &a) && !cells.is_empty(profile, &a) {
                            missing.insert(a);
                        }
                        popped.push(e);
                    }
                    for e in popped {
                        state.queue.push(e);
                    }
                    let mut rest: Vec<String> = missing
                        .into_iter()
                        .filter(|&a| a != addr)
                        .map(key_at)
                        .collect();
                    rest.sort();
                    let mut keys = Vec::with_capacity(1 + rest.len());
                    keys.push(key_at(addr));
                    keys.extend(rest);
                    return Ok(Step::NeedBlocks {
                        keys,
                        mandatory: 1,
                        visited: self.visited,
                    });
                }
                budget -= 1;
                touched.insert(addr);

                if addr.z == CELL_ZOOM as u8 {
                    let c = cells.get_base_mut(profile, &(addr.x, addr.y)).unwrap();
                    let i = *c
                        .by_id
                        .get(&entry.key.node)
                        .ok_or("Missing node while unpacking MLD shortcut")?;
                    for arc in &c.graph.adjacency[i] {
                        let n = &c.graph.nodes[arc.to];
                        let seg = &c.graph.segments[arc.segment];
                        if cell_at(sc.addr.z, n.position) != (sc.addr.x, sc.addr.y) {
                            continue;
                        }
                        if !c.allowed(entry.key, seg.way, n.id) {
                            continue;
                        }
                        let g = entry.g + arc.seconds;
                        if g > max_g {
                            continue;
                        }
                        let restricted = c.turns_by_node.contains_key(&n.id);
                        let key = Key {
                            node: n.id,
                            way: if restricted { seg.way } else { 0 },
                            before: if restricted { entry.key.node } else { 0 },
                        };
                        let next_m = meters + arc.meters;
                        if state
                            .records
                            .get(&key)
                            .is_some_and(|r| r.g < g || (r.g == g && r.meters <= next_m))
                        {
                            continue;
                        }
                        if state.records.len() >= search_limit
                            && !state.records.contains_key(&key)
                        {
                            return Ok(Step::BudgetExceeded {
                                visited: self.visited,
                            });
                        }
                        if !c.way_meta.is_empty() && !self.way_meta.contains_key(&seg.way) {
                            if let Some(meta) = c.way_meta.get(&seg.way) {
                                self.way_meta.insert(seg.way, meta.clone());
                            }
                        }
                        let h = distance(n.position, sc.to_pos) / speed;
                        state.queue.push(Entry { f: g + h, g, key });
                        state.records.insert(
                            key,
                            UnpackRecord {
                                p: n.position,
                                g,
                                meters: next_m,
                                previous: Some(entry.key),
                                way: seg.way,
                                edge_seconds: arc.seconds,
                                edge_meters: arc.meters,
                                shortcut: None,
                            },
                        );
                    }
                } else {
                    let m = cells.get_macro_mut(profile, addr).unwrap();
                    let bidx = *m
                        .by_id
                        .get(&entry.key.node)
                        .ok_or("Missing z11 node while unpacking z8 shortcut")?;
                    let arrived_via_same = via_shortcut_addr == Some(addr);
                    for &ei in &m.out_by_node[bidx] {
                        let e = m.cross_out[ei];
                        if cell_at(sc.addr.z, e.to_position) != (sc.addr.x, sc.addr.y) {
                            continue;
                        }
                        if !m.allowed(entry.key, e.way, e.to_id) {
                            continue;
                        }
                        let g = entry.g + e.seconds;
                        if g > max_g {
                            continue;
                        }
                        let key = Key {
                            node: e.to_id,
                            way: if e.to_restricted { e.way } else { 0 },
                            before: if e.to_restricted { entry.key.node } else { 0 },
                        };
                        let next_m = meters + e.meters;
                        if state.records.get(&key).is_some_and(|r| {
                            r.g < g || (r.g == g && r.shortcut.is_none() && r.meters <= next_m)
                        }) {
                            continue;
                        }
                        let h = distance(e.to_position, sc.to_pos) / speed;
                        state.queue.push(Entry { f: g + h, g, key });
                        state.records.insert(
                            key,
                            UnpackRecord {
                                p: e.to_position,
                                g,
                                meters: next_m,
                                previous: Some(entry.key),
                                way: e.way,
                                edge_seconds: e.seconds,
                                edge_meters: e.meters,
                                shortcut: None,
                            },
                        );
                    }
                    if !arrived_via_same {
                        if let Some(sc_indices) = m.fwd_shortcuts.get(&entry.key) {
                            for &si in sc_indices {
                                let csc = m.shortcuts[si];
                                let to_key = m.portal_key(csc.to_portal);
                                let to_pos = m.nodes
                                    [m.portals[csc.to_portal as usize].node_idx as usize]
                                    .position;
                                let g = entry.g + csc.seconds;
                                if g > max_g {
                                    continue;
                                }
                                let next_m = meters + csc.meters;
                                if state
                                    .records
                                    .get(&to_key)
                                    .is_some_and(|r| r.g < g || (r.g == g && r.meters <= next_m))
                                {
                                    continue;
                                }
                                let h = distance(to_pos, sc.to_pos) / speed;
                                state.queue.push(Entry {
                                    f: g + h,
                                    g,
                                    key: to_key,
                                });
                                state.records.insert(
                                    to_key,
                                    UnpackRecord {
                                        p: to_pos,
                                        g,
                                        meters: next_m,
                                        previous: Some(entry.key),
                                        way: 0,
                                        edge_seconds: csc.seconds,
                                        edge_meters: csc.meters,
                                        shortcut: Some(ShortcutStep {
                                            addr,
                                            from: entry.key,
                                            from_pos: pos,
                                            to: to_key,
                                            to_pos,
                                            first: m.portal_key(csc.first_portal),
                                            seconds: csc.seconds,
                                        }),
                                    },
                                );
                            }
                        }
                    }
                }
            }

            if let Some(end_key) = finished_key {
                let done = self.unpack.take().unwrap();
                let mut expanded = Vec::<PlanItem>::new();
                let mut cur = end_key;
                loop {
                    let r = &done.records[&cur];
                    if let Some(csc) = r.shortcut {
                        expanded.push(PlanItem::Shortcut(csc));
                    } else {
                        let from_pos = r
                            .previous
                            .map_or(done.sc.from_pos, |pk| done.records[&pk].p);
                        expanded.push(PlanItem::Edge(RouteEdge {
                            from: from_pos,
                            to: r.p,
                            meters: r.edge_meters,
                            seconds: r.edge_seconds,
                            way: r.way,
                        }));
                    }
                    if let Some(prev) = r.previous {
                        cur = prev;
                    } else {
                        break;
                    }
                }
                expanded.reverse();
                let plan = self.plan.as_mut().unwrap();
                plan.splice(done.plan_index..=done.plan_index, expanded);
                continue;
            }
            return Ok(Step::Running {
                visited: self.visited,
            });
        }
    }

    fn finalize_plan(&self) -> Result<Step, String> {
        let plan = self.plan.as_ref().ok_or("Missing route plan")?;
        let mut edges = Vec::<RouteEdge>::with_capacity(plan.len());
        let mut coordinates = vec![self.start.snap.coordinates];
        let mut way_ids = vec![self.start.snap.way_id.clone()];
        let mut total_meters = 0.0;
        for item in plan {
            let PlanItem::Edge(e) = item else {
                return Err("Unexpanded shortcut in finalized route".into());
            };
            coordinates.push(e.from);
            coordinates.push(e.to);
            way_ids.push(format!("way/{}", e.way));
            total_meters += e.meters;
            edges.push(e.clone());
        }
        coordinates.push(self.end.snap.coordinates);
        coordinates.dedup();
        way_ids.push(self.end.snap.way_id.clone());
        way_ids.dedup();

        let maneuvers = build_maneuvers(
            &edges,
            &coordinates,
            self.start.snap.coordinates,
            self.end.snap.coordinates,
            self.start.snap_way(),
            self.end.snap_way(),
            &self.way_meta,
        );

        Ok(Step::Complete {
            result: Route::Found {
                coordinates,
                way_ids,
                meters: if edges.is_empty() {
                    self.best_meters
                } else {
                    total_meters
                },
                seconds: self.best,
                visited: self.visited,
                start: self.start.snap.clone(),
                end: self.end.snap.clone(),
                maneuvers,
            },
        })
    }
}
