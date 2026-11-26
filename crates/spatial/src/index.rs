use std::cmp::Ordering;
use std::collections::BinaryHeap;

use geo::{BoundingRect, Contains, CoordsIter, Geometry, Intersects, Point, Relate, Within};
use rstar::{RTree, RTreeObject, AABB};
use serde::Serialize;

use crate::geojson_io::Bounds;
use crate::measure::{
    closest_point_on_geometry, haversine_distance_m, representative_point, EARTH_RADIUS_M,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpatialPredicate {
    Intersects,
    RepresentativeWithin,
    Contains,
    Within,
    Touches,
    DWithin,
}

impl SpatialPredicate {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "intersects" | "" => Ok(SpatialPredicate::Intersects),
            "representative_within" => Ok(SpatialPredicate::RepresentativeWithin),
            "contains" => Ok(SpatialPredicate::Contains),
            "within" => Ok(SpatialPredicate::Within),
            "touches" => Ok(SpatialPredicate::Touches),
            "dwithin" => Ok(SpatialPredicate::DWithin),
            _ => Err(format!("Unknown spatial predicate: {s}")),
        }
    }
}

/// Conservative great-circle arc bounding box padding for spherical distance pruning.
pub fn arc_bounds(geom: &Geometry<f64>) -> Bounds {
    let Some(rect) = geom.bounding_rect() else {
        return [0.0, 0.0, 0.0, 0.0];
    };
    let mut max_span = 0.0_f64;
    match geom {
        Geometry::LineString(ls) => {
            for w in ls.0.windows(2) {
                max_span = max_span.max((w[1].x - w[0].x).abs() + (w[1].y - w[0].y).abs());
            }
        }
        Geometry::MultiLineString(mls) => {
            for ls in &mls.0 {
                for w in ls.0.windows(2) {
                    max_span = max_span.max((w[1].x - w[0].x).abs() + (w[1].y - w[0].y).abs());
                }
            }
        }
        Geometry::Polygon(p) => {
            for ring in std::iter::once(p.exterior()).chain(p.interiors().iter()) {
                for w in ring.0.windows(2) {
                    max_span = max_span.max((w[1].x - w[0].x).abs() + (w[1].y - w[0].y).abs());
                }
            }
        }
        Geometry::MultiPolygon(mp) => {
            for p in &mp.0 {
                for ring in std::iter::once(p.exterior()).chain(p.interiors().iter()) {
                    for w in ring.0.windows(2) {
                        max_span = max_span.max((w[1].x - w[0].x).abs() + (w[1].y - w[0].y).abs());
                    }
                }
            }
        }
        _ => {}
    }
    [
        rect.min().x,
        (rect.min().y - max_span).max(-90.0),
        rect.max().x,
        (rect.max().y + max_span).min(90.0),
    ]
}

/// Conservative bounding box around a point for a radius in metres.
pub fn radius_bounds(lon: f64, lat: f64, meters: f64) -> Bounds {
    let a = meters / EARTH_RADIUS_M;
    let lat_r = lat.to_radians();
    if a >= std::f64::consts::PI || lat_r.abs() + a >= std::f64::consts::FRAC_PI_2 {
        return [-180.0, -90.0, 180.0, 90.0];
    }
    let sin_ratio = (a.sin() / lat_r.cos()).clamp(-1.0, 1.0);
    let dlon = sin_ratio.asin().to_degrees();
    let dlat = a.to_degrees();
    if lon - dlon < -180.0 || lon + dlon > 180.0 {
        [-180.0, (lat - dlat).max(-90.0), 180.0, (lat + dlat).min(90.0)]
    } else {
        [
            lon - dlon,
            (lat - dlat).max(-90.0),
            lon + dlon,
            (lat + dlat).min(90.0),
        ]
    }
}

/// Exact spherical lower bound on Haversine distance (metres) from point (lon, lat)
/// to any point inside the lon/lat AABB `[w, s, e, n]`.
#[inline]
pub fn min_haversine_to_bounds(lon: f64, lat: f64, b: Bounds) -> f64 {
    let in_lon = lon >= b[0] && lon <= b[2];
    let in_lat = lat >= b[1] && lat <= b[3];
    if in_lon && in_lat {
        return 0.0;
    }
    if in_lon {
        let clat = lat.clamp(b[1], b[3]);
        return EARTH_RADIUS_M * (lat - clat).abs().to_radians();
    }
    let clon = if (lon - b[0]).abs() <= (lon - b[2]).abs() {
        b[0]
    } else {
        b[2]
    };
    let dlon = (lon - clon).abs().to_radians();
    if dlon >= std::f64::consts::FRAC_PI_2 {
        // Evaluate corner distances conservatively
        let d_s = haversine_distance_m(lon, lat, clon, b[1]);
        let d_n = haversine_distance_m(lon, lat, clon, b[3]);
        return d_s.min(d_n);
    }
    // Optimal latitude along meridian clon minimizing great-circle distance from (lon, lat):
    // tan(lat_opt) = tan(lat) / cos(dlon)
    let lat_r = lat.to_radians();
    let opt_lat_deg = (lat_r.tan() / dlon.cos()).atan().to_degrees();
    let clat = opt_lat_deg.clamp(b[1], b[3]);
    haversine_distance_m(lon, lat, clon, clat)
}

#[derive(Debug, Clone)]
struct RTreeEntry {
    index: usize,
    envelope: AABB<[f64; 2]>,
}

impl RTreeObject for RTreeEntry {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        self.envelope
    }
}

/// Flat binary BVH node for cache-friendly best-first spherical kNN.
#[derive(Debug, Clone)]
struct BvhNode {
    bounds: Bounds,
    /// If `count > 0`, leaf covering `items[start..start+count]`.
    /// If `count == 0`, internal node with children `start` and `start + 1` (stored in `left`/`right`).
    left: usize,
    right: usize,
    count: usize,
}

#[derive(Debug, Clone)]
pub struct SpatialIndex {
    geometries: Vec<Geometry<f64>>,
    ids: Vec<String>,
    rtree: RTree<RTreeEntry>,
    bvh_nodes: Vec<BvhNode>,
    bvh_items: Vec<(usize, Bounds)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearestHit {
    pub target_index: usize,
    pub distance_m: f64,
    pub nearest_point: [f64; 2],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearestFeatureResult {
    pub origin_point: [f64; 2],
    pub hits: Vec<NearestHit>,
    pub candidate_checks: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationJoinResult {
    pub matches: Vec<Vec<usize>>,
    pub total_pairs: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationFilterResult {
    pub matched_indices: Vec<usize>,
    pub candidate_checks: usize,
}

#[derive(Debug, Clone, Copy)]
struct HeapItem {
    dist: f64,
    node_idx: usize,
}

impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.dist.to_bits() == other.dist.to_bits() && self.node_idx == other.node_idx
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> Ordering {
        // Min-heap: smaller distance has higher priority
        other
            .dist
            .total_cmp(&self.dist)
            .then_with(|| other.node_idx.cmp(&self.node_idx))
    }
}

#[derive(Debug, Clone)]
struct BestHit {
    dist: f64,
    id: String,
    target_index: usize,
    point: [f64; 2],
}

impl PartialEq for BestHit {
    fn eq(&self, other: &Self) -> bool {
        self.dist.to_bits() == other.dist.to_bits() && self.id == other.id
    }
}
impl Eq for BestHit {}
impl PartialOrd for BestHit {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for BestHit {
    fn cmp(&self, other: &Self) -> Ordering {
        // Max-heap so peek() is the worst (k-th best) match!
        // Worse = larger distance, or equal distance with lexicographically larger ID.
        self.dist
            .total_cmp(&other.dist)
            .then_with(|| self.id.cmp(&other.id))
            .then_with(|| self.target_index.cmp(&other.target_index))
    }
}

fn build_bvh(items: &mut [(usize, Bounds)], nodes: &mut Vec<BvhNode>, start: usize, end: usize) -> usize {
    let mut b = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for &(_, ib) in &items[start..end] {
        b[0] = b[0].min(ib[0]);
        b[1] = b[1].min(ib[1]);
        b[2] = b[2].max(ib[2]);
        b[3] = b[3].max(ib[3]);
    }
    let count = end - start;
    let node_idx = nodes.len();
    if count <= 8 {
        nodes.push(BvhNode {
            bounds: b,
            left: start,
            right: end,
            count,
        });
        return node_idx;
    }
    let axis = if (b[2] - b[0]) >= (b[3] - b[1]) { 0 } else { 1 };
    let mid = start + count / 2;
    items[start..end].select_nth_unstable_by(mid - start, |a, c| {
        let ca = a.1[axis] + a.1[axis + 2];
        let cc = c.1[axis] + c.1[axis + 2];
        ca.total_cmp(&cc)
    });
    nodes.push(BvhNode {
        bounds: b,
        left: 0,
        right: 0,
        count: 0,
    });
    let left_idx = build_bvh(items, nodes, start, mid);
    let right_idx = build_bvh(items, nodes, mid, end);
    nodes[node_idx].left = left_idx;
    nodes[node_idx].right = right_idx;
    node_idx
}

impl SpatialIndex {
    pub fn build(geometries: Vec<Geometry<f64>>, ids: Vec<String>) -> Self {
        let mut rtree_entries = Vec::with_capacity(geometries.len());
        let mut bvh_items = Vec::with_capacity(geometries.len());
        for (index, g) in geometries.iter().enumerate() {
            if let Some(rect) = g.bounding_rect() {
                rtree_entries.push(RTreeEntry {
                    index,
                    envelope: AABB::from_corners([rect.min().x, rect.min().y], [rect.max().x, rect.max().y]),
                });
                bvh_items.push((index, arc_bounds(g)));
            }
        }
        let rtree = RTree::bulk_load(rtree_entries);
        let mut bvh_nodes = Vec::new();
        if !bvh_items.is_empty() {
            let len = bvh_items.len();
            build_bvh(&mut bvh_items, &mut bvh_nodes, 0, len);
        }
        Self {
            geometries,
            ids,
            rtree,
            bvh_nodes,
            bvh_items,
        }
    }

    pub fn len(&self) -> usize {
        self.geometries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.geometries.is_empty()
    }

    pub fn query_bounds(&self, bounds: Bounds) -> Vec<usize> {
        let env = AABB::from_corners([bounds[0], bounds[1]], [bounds[2], bounds[3]]);
        let mut out: Vec<usize> = self
            .rtree
            .locate_in_envelope_intersecting(&env)
            .map(|e| e.index)
            .collect();
        out.sort_unstable();
        out
    }

    /// Queries all indexed geometries intersecting an arbitrary polygon/multipolygon or geometry.
    pub fn query_intersecting(&self, region: &Geometry<f64>) -> Vec<usize> {
        let Some(rect) = region.bounding_rect() else {
            return vec![];
        };
        let env = AABB::from_corners([rect.min().x, rect.min().y], [rect.max().x, rect.max().y]);
        let mut out = Vec::new();
        for entry in self.rtree.locate_in_envelope_intersecting(&env) {
            if self.geometries[entry.index].intersects(region) {
                out.push(entry.index);
            }
        }
        out.sort_unstable();
        out
    }

    /// True best-first k-nearest neighbors search using spherical BVH lower bounds.
    pub fn knn_point(
        &self,
        origin: [f64; 2],
        k: usize,
        max_distance_m: f64,
        exclude_id: Option<&str>,
    ) -> (Vec<NearestHit>, usize) {
        if self.bvh_nodes.is_empty() || k == 0 || max_distance_m <= 0.0 {
            return (vec![], 0);
        }
        let mut pq = BinaryHeap::new();
        let root_dist = min_haversine_to_bounds(origin[0], origin[1], self.bvh_nodes[0].bounds);
        if root_dist <= max_distance_m {
            pq.push(HeapItem {
                dist: root_dist,
                node_idx: 0,
            });
        }

        let mut best: BinaryHeap<BestHit> = BinaryHeap::with_capacity(k + 1);
        let mut candidate_checks = 0usize;

        while let Some(item) = pq.pop() {
            // Early termination: best possible distance in remaining queue exceeds current k-th best
            if item.dist > max_distance_m {
                break;
            }
            if best.len() == k {
                if let Some(worst) = best.peek() {
                    if item.dist > worst.dist {
                        break;
                    }
                }
            }
            let node = &self.bvh_nodes[item.node_idx];
            if node.count > 0 {
                for &(target_idx, ib) in &self.bvh_items[node.left..node.right] {
                    if let Some(ex) = exclude_id {
                        if self.ids.get(target_idx).map(|s| s.as_str()) == Some(ex) {
                            continue;
                        }
                    }
                    let lb = min_haversine_to_bounds(origin[0], origin[1], ib);
                    if lb > max_distance_m {
                        continue;
                    }
                    if best.len() == k && lb > best.peek().unwrap().dist {
                        continue;
                    }
                    candidate_checks += 1;
                    let (d, pt) = closest_point_on_geometry(origin, &self.geometries[target_idx]);
                    if d <= max_distance_m {
                        let hit = BestHit {
                            dist: d,
                            id: self.ids.get(target_idx).cloned().unwrap_or_default(),
                            target_index: target_idx,
                            point: pt,
                        };
                        if best.len() < k {
                            best.push(hit);
                        } else if hit < *best.peek().unwrap() {
                            best.pop();
                            best.push(hit);
                        }
                    }
                }
            } else {
                let d_left =
                    min_haversine_to_bounds(origin[0], origin[1], self.bvh_nodes[node.left].bounds);
                let d_right =
                    min_haversine_to_bounds(origin[0], origin[1], self.bvh_nodes[node.right].bounds);
                let limit = if best.len() == k {
                    best.peek().unwrap().dist.min(max_distance_m)
                } else {
                    max_distance_m
                };
                if d_left <= limit {
                    pq.push(HeapItem {
                        dist: d_left,
                        node_idx: node.left,
                    });
                }
                if d_right <= limit {
                    pq.push(HeapItem {
                        dist: d_right,
                        node_idx: node.right,
                    });
                }
            }
        }

        let mut sorted: Vec<BestHit> = best.into_vec();
        sorted.sort();
        let hits = sorted
            .into_iter()
            .map(|h| NearestHit {
                target_index: h.target_index,
                distance_m: h.dist,
                nearest_point: h.point,
            })
            .collect();
        (hits, candidate_checks)
    }

    /// Batch k-nearest neighbors for an array of source geometries.
    pub fn knn_batch(
        &self,
        sources: &[Geometry<f64>],
        source_ids: &[String],
        k: usize,
        max_distance_m: f64,
        exclude_same_id: bool,
    ) -> Vec<NearestFeatureResult> {
        sources
            .iter()
            .enumerate()
            .map(|(i, src)| {
                let origin = representative_point(src).unwrap_or([0.0, 0.0]);
                let ex = if exclude_same_id {
                    source_ids.get(i).map(|s| s.as_str())
                } else {
                    None
                };
                let (hits, candidate_checks) = self.knn_point(origin, k, max_distance_m, ex);
                NearestFeatureResult {
                    origin_point: origin,
                    hits,
                    candidate_checks,
                }
            })
            .collect()
    }

    fn test_predicate(
        src: &Geometry<f64>,
        rep_point: Option<Point<f64>>,
        target: &Geometry<f64>,
        predicate: SpatialPredicate,
        dwithin_m: f64,
    ) -> bool {
        match predicate {
            SpatialPredicate::Intersects => src.intersects(target),
            SpatialPredicate::RepresentativeWithin => {
                let Some(pt) = rep_point else {
                    return false;
                };
                target.intersects(&pt)
            }
            SpatialPredicate::Contains => src.contains(target),
            SpatialPredicate::Within => src.is_within(target),
            SpatialPredicate::Touches => src.relate(target).is_touches(),
            SpatialPredicate::DWithin => {
                if src.intersects(target) {
                    return true;
                }
                // Check distance between representative point or closest vertices/segments
                if let Some(pt) = rep_point {
                    let (d, _) = closest_point_on_geometry([pt.x(), pt.y()], target);
                    if d <= dwithin_m {
                        return true;
                    }
                }
                // For non-point sources, check all source vertices against target AND target vertices against source
                for c in src.coords_iter() {
                    let (d, _) = closest_point_on_geometry([c.x, c.y], target);
                    if d <= dwithin_m {
                        return true;
                    }
                }
                for c in target.coords_iter() {
                    let (d, _) = closest_point_on_geometry([c.x, c.y], src);
                    if d <= dwithin_m {
                        return true;
                    }
                }
                false
            }
        }
    }

    fn query_envelope_for(&self, src: &Geometry<f64>, rep_point: Option<Point<f64>>, predicate: SpatialPredicate, dwithin_m: f64) -> Option<AABB<[f64; 2]>> {
        if predicate == SpatialPredicate::RepresentativeWithin {
            let pt = rep_point?;
            return Some(AABB::from_corners([pt.x(), pt.y()], [pt.x(), pt.y()]));
        }
        let rect = src.bounding_rect()?;
        if predicate == SpatialPredicate::DWithin && dwithin_m > 0.0 {
            let a = dwithin_m / EARTH_RADIUS_M;
            let max_abs_lat = rect.min().y.abs().max(rect.max().y.abs()).to_radians();
            if a >= std::f64::consts::PI || max_abs_lat + a >= std::f64::consts::FRAC_PI_2 {
                return Some(AABB::from_corners([-180.0, -90.0], [180.0, 90.0]));
            }
            let dlat = a.to_degrees();
            let dlon = (a.sin() / max_abs_lat.cos())
                .clamp(-1.0, 1.0)
                .asin()
                .to_degrees();
            let s = (rect.min().y - dlat).max(-90.0);
            let n = (rect.max().y + dlat).min(90.0);
            let (w, e) = if rect.min().x - dlon < -180.0 || rect.max().x + dlon > 180.0 {
                (-180.0, 180.0)
            } else {
                (rect.min().x - dlon, rect.max().x + dlon)
            };
            Some(AABB::from_corners([w, s], [e, n]))
        } else {
            Some(AABB::from_corners([rect.min().x, rect.min().y], [rect.max().x, rect.max().y]))
        }
    }

    /// Spatial join: returns all matching target indices per source feature.
    pub fn spatial_join(
        &self,
        sources: &[Geometry<f64>],
        source_ids: &[String],
        predicate: SpatialPredicate,
        distance_m: f64,
        exclude_same_id: bool,
    ) -> Result<RelationJoinResult, String> {
        if predicate == SpatialPredicate::RepresentativeWithin
            && self
                .geometries
                .iter()
                .any(|g| !matches!(g, Geometry::Polygon(_) | Geometry::MultiPolygon(_)))
        {
            return Err("representative_within requires polygon targets".into());
        }
        let mut all_matches = Vec::with_capacity(sources.len());
        let mut total_pairs = 0usize;

        for (i, src) in sources.iter().enumerate() {
            let rep_pt = if matches!(
                predicate,
                SpatialPredicate::RepresentativeWithin | SpatialPredicate::DWithin
            ) {
                representative_point(src).map(|p| Point::new(p[0], p[1]))
            } else {
                None
            };
            let mut matched = Vec::new();
            if let Some(env) = self.query_envelope_for(src, rep_pt, predicate, distance_m) {
                let src_id = source_ids.get(i).map(|s| s.as_str());
                for entry in self.rtree.locate_in_envelope_intersecting(&env) {
                    let ti = entry.index;
                    if exclude_same_id && src_id == self.ids.get(ti).map(|s| s.as_str()) {
                        continue;
                    }
                    if Self::test_predicate(src, rep_pt, &self.geometries[ti], predicate, distance_m) {
                        matched.push(ti);
                    }
                }
            }
            matched.sort_unstable();
            total_pairs += matched.len();
            all_matches.push(matched);
        }

        Ok(RelationJoinResult {
            matches: all_matches,
            total_pairs,
        })
    }

    /// Spatial filter with short-circuiting on first matching target!
    pub fn spatial_filter(
        &self,
        sources: &[Geometry<f64>],
        source_ids: &[String],
        predicate: SpatialPredicate,
        distance_m: f64,
        exclude_same_id: bool,
        invert: bool,
    ) -> Result<RelationFilterResult, String> {
        if predicate == SpatialPredicate::RepresentativeWithin
            && self
                .geometries
                .iter()
                .any(|g| !matches!(g, Geometry::Polygon(_) | Geometry::MultiPolygon(_)))
        {
            return Err("representative_within requires polygon targets".into());
        }
        let mut matched_indices = Vec::new();
        let mut candidate_checks = 0usize;

        for (i, src) in sources.iter().enumerate() {
            let rep_pt = if matches!(
                predicate,
                SpatialPredicate::RepresentativeWithin | SpatialPredicate::DWithin
            ) {
                representative_point(src).map(|p| Point::new(p[0], p[1]))
            } else {
                None
            };
            let mut has_match = false;
            if let Some(env) = self.query_envelope_for(src, rep_pt, predicate, distance_m) {
                let src_id = source_ids.get(i).map(|s| s.as_str());
                for entry in self.rtree.locate_in_envelope_intersecting(&env) {
                    let ti = entry.index;
                    if exclude_same_id && src_id == self.ids.get(ti).map(|s| s.as_str()) {
                        continue;
                    }
                    candidate_checks += 1;
                    if Self::test_predicate(src, rep_pt, &self.geometries[ti], predicate, distance_m) {
                        has_match = true;
                        break; // Short-circuit!
                    }
                }
            }
            if has_match != invert {
                matched_indices.push(i);
            }
        }

        Ok(RelationFilterResult {
            matched_indices,
            candidate_checks,
        })
    }
}
