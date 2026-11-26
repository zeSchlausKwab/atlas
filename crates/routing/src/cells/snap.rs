//! Endpoint selection using per-cell 8x8 spatial snapping grids and directional partial-edge costs.
use super::*;
use crate::cells::codec::SnapGrid;

pub(super) fn snap_cells(p: [f64; 2], limit_meters: f64) -> Vec<(u32, u32)> {
    let lat = (limit_meters / 6_371_000.0).to_degrees() + 1e-8;
    let lon = lat / (p[1].abs() + lat).min(85.0).to_radians().cos().max(1e-6);
    let a = cell([p[0] - lon, (p[1] + lat).min(85.0)]);
    let b = cell([p[0] + lon, (p[1] - lat).max(-85.0)]);
    let mut cells = Vec::new();
    for x in a.0..=b.0 {
        for y in a.1..=b.1 {
            cells.push((x, y));
        }
    }
    cells
}

#[derive(Clone)]
pub(super) struct Endpoint {
    pub(super) snap: Snap,
    pub(super) id: u128,
    pub(super) a: Node,
    pub(super) b: Node,
    pub(super) directions: u8,
    pub(super) length: f64,
    pub(super) costs: [f64; 2],
}

#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq, Ord, PartialOrd)]
pub struct Key {
    pub node: i64,
    pub way: i64,
    pub before: i64,
}

impl Endpoint {
    pub(super) fn connections(&self) -> Vec<(Key, [f64; 2], f64, f64)> {
        let mut v = Vec::new();
        let t = self.snap.t;
        if t <= 1e-12 || self.directions & 2 != 0 {
            v.push((
                Key {
                    node: self.a.id,
                    way: if t <= 1e-12 { 0 } else { self.snap_way() },
                    before: self.b.id,
                },
                self.a.position,
                t * self.costs[1],
                t * self.length,
            ));
        }
        if t >= 1.0 - 1e-12 || self.directions & 1 != 0 {
            v.push((
                Key {
                    node: self.b.id,
                    way: if t >= 1.0 - 1e-12 { 0 } else { self.snap_way() },
                    before: self.a.id,
                },
                self.b.position,
                (1.0 - t) * self.costs[0],
                (1.0 - t) * self.length,
            ));
        }
        v
    }

    pub(super) fn snap_way(&self) -> i64 {
        self.snap.way_id[4..].parse().unwrap()
    }

    pub(super) fn goals(&self) -> Vec<(i64, [f64; 2], f64, f64, i64)> {
        let mut v = Vec::new();
        let t = self.snap.t;
        if t <= 1e-12 || self.directions & 1 != 0 {
            v.push((
                self.a.id,
                self.a.position,
                t * self.costs[0],
                t * self.length,
                self.b.id,
            ));
        }
        if t >= 1.0 - 1e-12 || self.directions & 2 != 0 {
            v.push((
                self.b.id,
                self.b.position,
                (1.0 - t) * self.costs[1],
                (1.0 - t) * self.length,
                self.a.id,
            ));
        }
        v
    }
}

pub(super) fn snap(
    cells: &super::cache::CellCache,
    profile: u32,
    p: [f64; 2],
    limit_meters: f64,
) -> Option<Endpoint> {
    let cos = p[1].to_radians().cos();
    let mut best: Option<Endpoint> = None;
    let mut seen = crate::hash::FastSet::<u32>::default();

    for address in snap_cells(p, limit_meters) {
        let Some(c) = cells.get_base(profile, &address) else {
            continue;
        };
        let ((x0, x1), (y0, y1)) = SnapGrid::bucket_range(address, p, limit_meters);
        let multi_bucket = x0 != x1 || y0 != y1;
        if multi_bucket {
            seen.clear();
        }
        for by in y0..=y1 {
            for bx in x0..=x1 {
                for &seg_idx in c.snap_grid.bucket(bx, by) {
                    if multi_bucket && !seen.insert(seg_idx) {
                        continue;
                    }
                    let cap = best
                        .as_ref()
                        .map_or(limit_meters, |v| v.snap.distance_meters);
                    let Some(snap) = c.graph.project_segment(seg_idx as usize, p, cos, cap) else {
                        continue;
                    };
                    let seg = &c.graph.segments[seg_idx as usize];
                    let id = c.ids[seg_idx as usize];
                    if best.as_ref().is_none_or(|v| {
                        snap.distance_meters < v.snap.distance_meters
                            || (snap.distance_meters == v.snap.distance_meters && id < v.id)
                    }) {
                        best = Some(Endpoint {
                            id,
                            a: c.graph.nodes[seg.a as usize].clone(),
                            b: c.graph.nodes[seg.b as usize].clone(),
                            directions: seg.directions,
                            length: c.graph.lengths[seg_idx as usize],
                            costs: c.graph.costs[seg_idx as usize],
                            snap,
                        });
                    }
                }
            }
        }
    }
    best
}
