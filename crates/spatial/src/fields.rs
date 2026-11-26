use std::collections::HashMap;
use std::f64::consts::PI;

use geo::algorithm::orient::{Direction, Orient};
use geo::{
    Area, BooleanOps, BoundingRect, Contains, Coord, Geometry, InteriorPoint, Intersects,
    LineString, MultiPolygon, Point, Polygon,
};
use serde::Serialize;

use crate::geojson_io::{multipolygon_to_geojson, Bounds, GeoJsonGeometry};
use crate::measure::{spherical_area_m2, EARTH_RADIUS_M};

#[derive(Debug, Clone, Copy)]
struct Segment2D {
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    box_min_x: f64,
    box_min_y: f64,
    box_max_x: f64,
    box_max_y: f64,
}

impl Segment2D {
    #[inline]
    fn new(ax: f64, ay: f64, bx: f64, by: f64) -> Self {
        Self {
            ax,
            ay,
            bx,
            by,
            box_min_x: ax.min(bx),
            box_min_y: ay.min(by),
            box_max_x: ax.max(bx),
            box_max_y: ay.max(by),
        }
    }

    #[inline]
    fn dist_sq(&self, px: f64, py: f64) -> f64 {
        let dx = self.bx - self.ax;
        let dy = self.by - self.ay;
        let den = dx * dx + dy * dy;
        let t = if den > 0.0 {
            (((px - self.ax) * dx + (py - self.ay) * dy) / den).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let cx = self.ax + t * dx - px;
        let cy = self.ay + t * dy - py;
        cx * cx + cy * cy
    }
}

#[derive(Debug, Clone)]
struct SegBvhNode {
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
    left: usize,
    right: usize,
    count: usize,
}

#[inline]
fn box_dist_sq(px: f64, py: f64, min_x: f64, min_y: f64, max_x: f64, max_y: f64) -> f64 {
    let dx = (min_x - px).max(0.0).max(px - max_x);
    let dy = (min_y - py).max(0.0).max(py - max_y);
    dx * dx + dy * dy
}

fn build_seg_bvh(
    segs: &mut [Segment2D],
    nodes: &mut Vec<SegBvhNode>,
    start: usize,
    end: usize,
) -> usize {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for s in &segs[start..end] {
        min_x = min_x.min(s.box_min_x);
        min_y = min_y.min(s.box_min_y);
        max_x = max_x.max(s.box_max_x);
        max_y = max_y.max(s.box_max_y);
    }
    let count = end - start;
    let idx = nodes.len();
    if count <= 8 {
        nodes.push(SegBvhNode {
            min_x,
            min_y,
            max_x,
            max_y,
            left: start,
            right: end,
            count,
        });
        return idx;
    }
    let split_x = (max_x - min_x) >= (max_y - min_y);
    let mid = start + count / 2;
    segs[start..end].select_nth_unstable_by(mid - start, |a, b| {
        let ca = if split_x {
            a.box_min_x + a.box_max_x
        } else {
            a.box_min_y + a.box_max_y
        };
        let cb = if split_x {
            b.box_min_x + b.box_max_x
        } else {
            b.box_min_y + b.box_max_y
        };
        ca.total_cmp(&cb)
    });
    nodes.push(SegBvhNode {
        min_x,
        min_y,
        max_x,
        max_y,
        left: 0,
        right: 0,
        count: 0,
    });
    let left = build_seg_bvh(segs, nodes, start, mid);
    let right = build_seg_bvh(segs, nodes, mid, end);
    nodes[idx].left = left;
    nodes[idx].right = right;
    idx
}

struct SegBvh {
    nodes: Vec<SegBvhNode>,
    segs: Vec<Segment2D>,
}

impl SegBvh {
    fn build(mut segs: Vec<Segment2D>) -> Self {
        let mut nodes = Vec::new();
        if !segs.is_empty() {
            let len = segs.len();
            build_seg_bvh(&mut segs, &mut nodes, 0, len);
        }
        Self { nodes, segs }
    }

    #[inline]
    fn nearest_dist(&self, px: f64, py: f64) -> f64 {
        if self.nodes.is_empty() {
            return f64::NAN;
        }
        let mut best_sq = f64::INFINITY;
        let mut stack = [0usize; 64];
        let mut sp = 1usize;
        stack[0] = 0;

        while sp > 0 {
            sp -= 1;
            let n = &self.nodes[stack[sp]];
            if box_dist_sq(px, py, n.min_x, n.min_y, n.max_x, n.max_y) >= best_sq {
                continue;
            }
            if n.count > 0 {
                for s in &self.segs[n.left..n.right] {
                    let d2 = s.dist_sq(px, py);
                    if d2 < best_sq {
                        best_sq = d2;
                    }
                }
            } else {
                let l = &self.nodes[n.left];
                let r = &self.nodes[n.right];
                let dl = box_dist_sq(px, py, l.min_x, l.min_y, l.max_x, l.max_y);
                let dr = box_dist_sq(px, py, r.min_x, r.min_y, r.max_x, r.max_y);
                // Push farther child first so nearer child is popped first
                if dl < dr {
                    if dr < best_sq {
                        stack[sp] = n.right;
                        sp += 1;
                    }
                    if dl < best_sq {
                        stack[sp] = n.left;
                        sp += 1;
                    }
                } else {
                    if dl < best_sq {
                        stack[sp] = n.left;
                        sp += 1;
                    }
                    if dr < best_sq {
                        stack[sp] = n.right;
                        sp += 1;
                    }
                }
            }
        }
        best_sq.sqrt()
    }
}

/// Computes a local-equirectangular distance field over an `nx x ny` regular lattice.
/// Polygon interiors (excluding holes) have distance 0. Empty sources produce NaN.
pub fn compute_distance_field(
    geometries: &[Geometry<f64>],
    bounds: Bounds,
    nx: usize,
    ny: usize,
) -> Vec<f64> {
    let total = nx.saturating_mul(ny);
    if geometries.is_empty() || nx < 2 || ny < 2 || total == 0 {
        return vec![f64::NAN; total];
    }

    let lon0 = (bounds[0] + bounds[2]) * 0.5;
    let lat0 = (bounds[1] + bounds[3]) * 0.5;
    let rad = PI / 180.0;
    let my = EARTH_RADIUS_M * rad;
    let mx = my * (lat0 * rad).cos();
    let project = |lon: f64, lat: f64| ((lon - lon0) * mx, (lat - lat0) * my);

    let mut segs = Vec::new();
    let mut polygons: Vec<(Bounds, Polygon<f64>)> = Vec::new();

    for g in geometries {
        match g {
            Geometry::Point(pt) => {
                let (px, py) = project(pt.x(), pt.y());
                segs.push(Segment2D::new(px, py, px, py));
            }
            Geometry::MultiPoint(mp) => {
                for pt in &mp.0 {
                    let (px, py) = project(pt.x(), pt.y());
                    segs.push(Segment2D::new(px, py, px, py));
                }
            }
            Geometry::LineString(ls) => {
                for w in ls.0.windows(2) {
                    let (ax, ay) = project(w[0].x, w[0].y);
                    let (bx, by) = project(w[1].x, w[1].y);
                    segs.push(Segment2D::new(ax, ay, bx, by));
                }
            }
            Geometry::MultiLineString(mls) => {
                for ls in &mls.0 {
                    for w in ls.0.windows(2) {
                        let (ax, ay) = project(w[0].x, w[0].y);
                        let (bx, by) = project(w[1].x, w[1].y);
                        segs.push(Segment2D::new(ax, ay, bx, by));
                    }
                }
            }
            Geometry::Polygon(p) => {
                if let Some(r) = p.bounding_rect() {
                    polygons.push(([r.min().x, r.min().y, r.max().x, r.max().y], p.clone()));
                }
                for ring in std::iter::once(p.exterior()).chain(p.interiors().iter()) {
                    for w in ring.0.windows(2) {
                        let (ax, ay) = project(w[0].x, w[0].y);
                        let (bx, by) = project(w[1].x, w[1].y);
                        segs.push(Segment2D::new(ax, ay, bx, by));
                    }
                }
            }
            Geometry::MultiPolygon(mp) => {
                for p in &mp.0 {
                    if let Some(r) = p.bounding_rect() {
                        polygons.push(([r.min().x, r.min().y, r.max().x, r.max().y], p.clone()));
                    }
                    for ring in std::iter::once(p.exterior()).chain(p.interiors().iter()) {
                        for w in ring.0.windows(2) {
                            let (ax, ay) = project(w[0].x, w[0].y);
                            let (bx, by) = project(w[1].x, w[1].y);
                            segs.push(Segment2D::new(ax, ay, bx, by));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if segs.is_empty() {
        return vec![f64::NAN; total];
    }

    let bvh = SegBvh::build(segs);
    let mut values = vec![0.0_f64; total];
    let dx_lon = (bounds[2] - bounds[0]) / ((nx - 1) as f64);
    let dy_lat = (bounds[3] - bounds[1]) / ((ny - 1) as f64);

    for y in 0..ny {
        let lat = bounds[3] - (y as f64) * dy_lat;
        let py = (lat - lat0) * my;
        let row_offset = y * nx;
        for x in 0..nx {
            let lon = bounds[0] + (x as f64) * dx_lon;
            let mut inside = false;
            if !polygons.is_empty() {
                let pt = Point::new(lon, lat);
                for (pb, poly) in &polygons {
                    if lon >= pb[0] && lon <= pb[2] && lat >= pb[1] && lat <= pb[3] {
                        if poly.intersects(&pt) {
                            inside = true;
                            break;
                        }
                    }
                }
            }
            if inside {
                values[row_offset + x] = 0.0;
            } else {
                let px = (lon - lon0) * mx;
                values[row_offset + x] = bvh.nearest_dist(px, py);
            }
        }
    }
    values
}

/// Fast splatted Gaussian point-density field using separable 1D kernel precomputation.
/// Splats each point directly into cells within `4 * bandwidth` instead of O(grid * points) Math.exp.
/// `points_xyw` is flattened `[lon0, lat0, weight0, lon1, lat1, weight1, ...]`.
pub fn compute_density_field(
    points_xyw: &[f64],
    bounds: Bounds,
    nx: usize,
    ny: usize,
    bandwidth_m: f64,
) -> Vec<f64> {
    let total = nx.saturating_mul(ny);
    let n_pts = points_xyw.len() / 3;
    if n_pts == 0 || nx < 2 || ny < 2 || total == 0 || !bandwidth_m.is_finite() || bandwidth_m <= 0.0
    {
        return vec![f64::NAN; total];
    }

    let lon0 = (bounds[0] + bounds[2]) * 0.5;
    let lat0 = (bounds[1] + bounds[3]) * 0.5;
    let rad = PI / 180.0;
    let my = EARTH_RADIUS_M * rad;
    let mx = my * (lat0 * rad).cos();

    let x_min_m = (bounds[0] - lon0) * mx;
    let y_max_m = (bounds[3] - lat0) * my; // y=0 is north (bounds[3])
    let step_x = ((bounds[2] - bounds[0]) * mx) / ((nx - 1) as f64);
    let step_y = ((bounds[3] - bounds[1]) * my) / ((ny - 1) as f64);

    let support = 4.0 * bandwidth_m;
    let support_sq = support * support;
    let inv_2h2 = -0.5 / (bandwidth_m * bandwidth_m);
    let scale = 1e6 / (2.0 * PI * bandwidth_m * bandwidth_m);

    let mut values = vec![0.0_f64; total];
    let mut ex_buf = Vec::new();
    let mut dx2_buf = Vec::new();

    for i in 0..n_pts {
        let lon = points_xyw[i * 3];
        let lat = points_xyw[i * 3 + 1];
        let weight = points_xyw[i * 3 + 2];
        if weight == 0.0 {
            continue;
        }
        let px = (lon - lon0) * mx;
        let py = (lat - lat0) * my;

        let ix_min = (((px - support - x_min_m) / step_x).ceil() as isize).max(0);
        let ix_max = (((px + support - x_min_m) / step_x).floor() as isize).min((nx - 1) as isize);
        if ix_min > ix_max {
            continue;
        }
        // y index increases southward: cell_y(iy) = y_max_m - iy * step_y
        let iy_min = (((y_max_m - (py + support)) / step_y).ceil() as isize).max(0);
        let iy_max = (((y_max_m - (py - support)) / step_y).floor() as isize).min((ny - 1) as isize);
        if iy_min > iy_max {
            continue;
        }

        let ix0 = ix_min as usize;
        let ix1 = ix_max as usize;
        let iy0 = iy_min as usize;
        let iy1 = iy_max as usize;
        let span_x = ix1 - ix0 + 1;

        // Precompute 1D Gaussian X factors once per point (separable kernel!)
        ex_buf.clear();
        dx2_buf.clear();
        ex_buf.reserve(span_x);
        dx2_buf.reserve(span_x);
        for ix in ix0..=ix1 {
            let cx = x_min_m + (ix as f64) * step_x;
            let dx = cx - px;
            let dx2 = dx * dx;
            dx2_buf.push(dx2);
            ex_buf.push((dx2 * inv_2h2).exp());
        }

        for iy in iy0..=iy1 {
            let cy = y_max_m - (iy as f64) * step_y;
            let dy = cy - py;
            let dy2 = dy * dy;
            if dy2 > support_sq {
                continue;
            }
            let wy = weight * (dy2 * inv_2h2).exp();
            let row = &mut values[iy * nx + ix0..=iy * nx + ix1];
            let max_dx2 = support_sq - dy2;
            for k in 0..span_x {
                if dx2_buf[k] <= max_dx2 {
                    row[k] += wy * ex_buf[k];
                }
            }
        }
    }

    for v in &mut values {
        *v *= scale;
    }
    values
}

// =============================================================================
// Marching Squares Isolines & Hole-Preserving Contour Band Polygon Extraction
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct QuantKey(i64, i64);

#[inline]
fn quant_key(x: f64, y: f64) -> QuantKey {
    QuantKey((x * 1e7).round() as i64, (y * 1e7).round() as i64)
}

#[inline]
fn interp_t(v0: f64, v1: f64, threshold: f64) -> f64 {
    let denom = v1 - v0;
    if denom.abs() < 1e-18 {
        0.5
    } else {
        ((threshold - v0) / denom).clamp(0.0, 1.0)
    }
}

/// Canonical edge intersection coordinates in grid space `[0, nx-1] x [0, ny-1]`.
/// Computing along canonical edge directions guarantees identical coordinates across shared cell edges.
#[inline]
fn cell_edge_points(
    x: usize,
    y: usize,
    tl: f64,
    bl: f64,
    br: f64,
    tr: f64,
    threshold: f64,
) -> ([f64; 2], [f64; 2], [f64; 2], [f64; 2]) {
    let xf = x as f64;
    let yf = y as f64;
    // Left edge: (x, y) -> (x, y+1)
    let p_left = [xf, yf + interp_t(tl, bl, threshold)];
    // Bottom edge: (x, y+1) -> (x+1, y+1)
    let p_bottom = [xf + interp_t(bl, br, threshold), yf + 1.0];
    // Right edge: (x+1, y) -> (x+1, y+1)
    let p_right = [xf + 1.0, yf + interp_t(tr, br, threshold)];
    // Top edge: (x, y) -> (x+1, y)
    let p_top = [xf + interp_t(tl, tr, threshold), yf];
    (p_left, p_bottom, p_right, p_top)
}

#[inline]
fn grid_to_lonlat(gx: f64, gy: f64, nx: usize, ny: usize, bounds: Bounds) -> [f64; 2] {
    let lon = bounds[0] + (gx / ((nx - 1) as f64)) * (bounds[2] - bounds[0]);
    let lat = bounds[3] - (gy / ((ny - 1) as f64)) * (bounds[3] - bounds[1]);
    [lon, lat]
}

/// Extracts marching-squares isolines for a single threshold (no artificial domain border segments).
pub fn extract_isolines(
    values: &[f64],
    nx: usize,
    ny: usize,
    bounds: Bounds,
    threshold: f64,
) -> Vec<Vec<[f64; 2]>> {
    if nx < 2 || ny < 2 || values.len() < nx * ny {
        return vec![];
    }
    let mut segments: Vec<([f64; 2], [f64; 2])> = Vec::new();

    for y in 0..ny - 1 {
        for x in 0..nx - 1 {
            let tl = values[y * nx + x];
            let bl = values[(y + 1) * nx + x];
            let br = values[(y + 1) * nx + x + 1];
            let tr = values[y * nx + x + 1];
            if !tl.is_finite() || !bl.is_finite() || !br.is_finite() || !tr.is_finite() {
                continue;
            }
            let mask = ((tl >= threshold) as u8)
                | (((bl >= threshold) as u8) << 1)
                | (((br >= threshold) as u8) << 2)
                | (((tr >= threshold) as u8) << 3);
            if mask == 0 || mask == 15 {
                continue;
            }
            let (l, b, r, t) = cell_edge_points(x, y, tl, bl, br, tr, threshold);
            let push = |segs: &mut Vec<([f64; 2], [f64; 2])>, a: [f64; 2], c: [f64; 2]| {
                if quant_key(a[0], a[1]) != quant_key(c[0], c[1]) {
                    segs.push((a, c));
                }
            };
            match mask {
                1 => push(&mut segments, l, t),
                2 => push(&mut segments, b, l),
                3 => push(&mut segments, b, t),
                4 => push(&mut segments, r, b),
                5 => {
                    let center = (tl + bl + br + tr) * 0.25;
                    if center >= threshold {
                        push(&mut segments, l, b);
                        push(&mut segments, r, t);
                    } else {
                        push(&mut segments, l, t);
                        push(&mut segments, r, b);
                    }
                }
                6 => push(&mut segments, r, l),
                7 => push(&mut segments, r, t),
                8 => push(&mut segments, t, r),
                9 => push(&mut segments, l, r),
                10 => {
                    let center = (tl + bl + br + tr) * 0.25;
                    if center >= threshold {
                        push(&mut segments, b, r);
                        push(&mut segments, t, l);
                    } else {
                        push(&mut segments, b, l);
                        push(&mut segments, t, r);
                    }
                }
                11 => push(&mut segments, b, r),
                12 => push(&mut segments, t, b),
                13 => push(&mut segments, l, b),
                14 => push(&mut segments, t, l),
                _ => {}
            }
        }
    }

    if segments.is_empty() {
        return vec![];
    }

    // Chain directed segments head-to-tail into continuous polylines.
    let mut outgoing: HashMap<QuantKey, Vec<usize>> = HashMap::with_capacity(segments.len());
    let mut incoming_count: HashMap<QuantKey, usize> = HashMap::with_capacity(segments.len());
    for (i, &(a, b)) in segments.iter().enumerate() {
        outgoing.entry(quant_key(a[0], a[1])).or_default().push(i);
        *incoming_count.entry(quant_key(b[0], b[1])).or_insert(0) += 1;
    }

    let mut used = vec![false; segments.len()];
    let mut lines: Vec<Vec<[f64; 2]>> = Vec::new();

    // First trace open chains starting at nodes with in-degree == 0
    for start_idx in 0..segments.len() {
        if used[start_idx] {
            continue;
        }
        let start_k = quant_key(segments[start_idx].0[0], segments[start_idx].0[1]);
        if incoming_count.get(&start_k).copied().unwrap_or(0) == 0 {
            let line = trace_polyline(start_idx, &segments, &mut outgoing, &mut used, nx, ny, bounds);
            if line.len() >= 2 {
                lines.push(line);
            }
        }
    }
    // Then trace any remaining closed loops
    for start_idx in 0..segments.len() {
        if used[start_idx] {
            continue;
        }
        let line = trace_polyline(start_idx, &segments, &mut outgoing, &mut used, nx, ny, bounds);
        if line.len() >= 2 {
            lines.push(line);
        }
    }

    lines
}

fn trace_polyline(
    start_idx: usize,
    segments: &[([f64; 2], [f64; 2])],
    outgoing: &mut HashMap<QuantKey, Vec<usize>>,
    used: &mut [bool],
    nx: usize,
    ny: usize,
    bounds: Bounds,
) -> Vec<[f64; 2]> {
    used[start_idx] = true;
    let (a, b) = segments[start_idx];
    let mut pts = vec![
        grid_to_lonlat(a[0], a[1], nx, ny, bounds),
        grid_to_lonlat(b[0], b[1], nx, ny, bounds),
    ];
    let mut cur_key = quant_key(b[0], b[1]);
    while let Some(next_list) = outgoing.get_mut(&cur_key) {
        let mut next_seg = None;
        while let Some(idx) = next_list.pop() {
            if !used[idx] {
                next_seg = Some(idx);
                break;
            }
        }
        let Some(idx) = next_seg else {
            break;
        };
        used[idx] = true;
        let nb = segments[idx].1;
        pts.push(grid_to_lonlat(nb[0], nb[1], nx, ny, bounds));
        cur_key = quant_key(nb[0], nb[1]);
    }
    pts
}

/// Extracts exact superlevel set `{ p in domain : f(p) >= threshold }` as a MultiPolygon
/// via exact directed half-edge cancellation (handles exact grid-line thresholds & NaN holes cleanly).
pub fn superlevel_multipolygon(
    values: &[f64],
    nx: usize,
    ny: usize,
    bounds: Bounds,
    threshold: f64,
) -> MultiPolygon<f64> {
    if nx < 2 || ny < 2 || values.len() < nx * ny {
        return MultiPolygon::new(vec![]);
    }

    // Directed boundary half-edge multiset: inserting (a, b) cancels any opposite (b, a).
    // This eliminates all shared interior edges (including exact v == threshold lines)
    // while automatically preserving contour segments, domain borders, and NaN boundaries.
    let mut active_edges: HashMap<(QuantKey, QuantKey), ([f64; 2], [f64; 2], usize)> =
        HashMap::new();

    let mut add_half_edge = |a: [f64; 2], b: [f64; 2]| {
        let ka = quant_key(a[0], a[1]);
        let kb = quant_key(b[0], b[1]);
        if ka == kb {
            return;
        }
        if let Some(entry) = active_edges.get_mut(&(kb, ka)) {
            if entry.2 > 1 {
                entry.2 -= 1;
            } else {
                active_edges.remove(&(kb, ka));
            }
            return;
        }
        active_edges
            .entry((ka, kb))
            .and_modify(|e| e.2 += 1)
            .or_insert((a, b, 1));
    };

    let is_full_cell = |cx: isize, cy: isize| -> bool {
        if cx < 0 || cy < 0 || (cx as usize) + 1 >= nx || (cy as usize) + 1 >= ny {
            return false;
        }
        let ux = cx as usize;
        let uy = cy as usize;
        let a = values[uy * nx + ux];
        let b = values[(uy + 1) * nx + ux];
        let c = values[(uy + 1) * nx + ux + 1];
        let d = values[uy * nx + ux + 1];
        a.is_finite()
            && b.is_finite()
            && c.is_finite()
            && d.is_finite()
            && a >= threshold
            && b >= threshold
            && c >= threshold
            && d >= threshold
    };

    for y in 0..ny - 1 {
        for x in 0..nx - 1 {
            let tl = values[y * nx + x];
            let bl = values[(y + 1) * nx + x];
            let br = values[(y + 1) * nx + x + 1];
            let tr = values[y * nx + x + 1];
            if !tl.is_finite() || !bl.is_finite() || !br.is_finite() || !tr.is_finite() {
                continue;
            }
            let mask = ((tl >= threshold) as u8)
                | (((bl >= threshold) as u8) << 1)
                | (((br >= threshold) as u8) << 2)
                | (((tr >= threshold) as u8) << 3);
            if mask == 0 {
                continue;
            }

            let xf = x as f64;
            let yf = y as f64;
            let p_tl = [xf, yf];
            let p_bl = [xf, yf + 1.0];
            let p_br = [xf + 1.0, yf + 1.0];
            let p_tr = [xf + 1.0, yf];

            // Fast symmetric skip for interior mask == 15 edges shared with another mask == 15 cell.
            if mask == 15 {
                let ix = x as isize;
                let iy = y as isize;
                if !is_full_cell(ix - 1, iy) {
                    add_half_edge(p_tl, p_bl);
                }
                if !is_full_cell(ix, iy + 1) {
                    add_half_edge(p_bl, p_br);
                }
                if !is_full_cell(ix + 1, iy) {
                    add_half_edge(p_br, p_tr);
                }
                if !is_full_cell(ix, iy - 1) {
                    add_half_edge(p_tr, p_tl);
                }
                continue;
            }

            let (l, b, r, t) = cell_edge_points(x, y, tl, bl, br, tr, threshold);

            let mut emit_poly = |verts: &[[f64; 2]]| {
                let m = verts.len();
                for i in 0..m {
                    add_half_edge(verts[i], verts[(i + 1) % m]);
                }
            };

            match mask {
                1 => emit_poly(&[p_tl, l, t]),
                2 => emit_poly(&[p_bl, b, l]),
                3 => emit_poly(&[p_tl, p_bl, b, t]),
                4 => emit_poly(&[p_br, r, b]),
                5 => {
                    let center = (tl + bl + br + tr) * 0.25;
                    if center >= threshold {
                        emit_poly(&[p_tl, l, b, p_br, r, t]);
                    } else {
                        emit_poly(&[p_tl, l, t]);
                        emit_poly(&[p_br, r, b]);
                    }
                }
                6 => emit_poly(&[p_bl, p_br, r, l]),
                7 => emit_poly(&[p_tl, p_bl, p_br, r, t]),
                8 => emit_poly(&[p_tr, t, r]),
                9 => emit_poly(&[p_tr, p_tl, l, r]),
                10 => {
                    let center = (tl + bl + br + tr) * 0.25;
                    if center >= threshold {
                        emit_poly(&[p_bl, b, r, p_tr, t, l]);
                    } else {
                        emit_poly(&[p_bl, b, l]);
                        emit_poly(&[p_tr, t, r]);
                    }
                }
                11 => emit_poly(&[p_tr, p_tl, p_bl, b, r]),
                12 => emit_poly(&[p_br, p_tr, t, b]),
                13 => emit_poly(&[p_br, p_tr, p_tl, l, b]),
                14 => emit_poly(&[p_bl, p_br, p_tr, t, l]),
                _ => {}
            }
        }
    }

    if active_edges.is_empty() {
        return MultiPolygon::new(vec![]);
    }

    let mut edges: Vec<([f64; 2], [f64; 2])> = Vec::with_capacity(active_edges.len());
    for (_, (a, b, count)) in active_edges {
        for _ in 0..count {
            edges.push((a, b));
        }
    }
    // Sort edges deterministically so output ring order is reproducible across runs
    edges.sort_by(|(a1, b1), (a2, b2)| {
        a1[0]
            .total_cmp(&a2[0])
            .then_with(|| a1[1].total_cmp(&a2[1]))
            .then_with(|| b1[0].total_cmp(&b2[0]))
            .then_with(|| b1[1].total_cmp(&b2[1]))
    });

    // Stitch directed boundary edges into closed rings.
    let mut outgoing: HashMap<QuantKey, Vec<usize>> = HashMap::with_capacity(edges.len());
    for (i, &(a, _)) in edges.iter().enumerate() {
        outgoing.entry(quant_key(a[0], a[1])).or_default().push(i);
    }

    let mut used = vec![false; edges.len()];
    let mut outer_rings: Vec<(f64, LineString<f64>)> = Vec::new();
    let mut hole_rings: Vec<LineString<f64>> = Vec::new();

    for start_idx in 0..edges.len() {
        if used[start_idx] {
            continue;
        }
        used[start_idx] = true;
        let (sa, sb) = edges[start_idx];
        let start_key = quant_key(sa[0], sa[1]);
        let mut ring_grid: Vec<[f64; 2]> = vec![sa, sb];
        let mut cur_key = quant_key(sb[0], sb[1]);

        while cur_key != start_key {
            let Some(next_list) = outgoing.get_mut(&cur_key) else {
                break;
            };
            let mut next_edge = None;
            while let Some(idx) = next_list.pop() {
                if !used[idx] {
                    next_edge = Some(idx);
                    break;
                }
            }
            let Some(idx) = next_edge else {
                break;
            };
            used[idx] = true;
            let nb = edges[idx].1;
            ring_grid.push(nb);
            cur_key = quant_key(nb[0], nb[1]);
        }

        if cur_key != start_key || ring_grid.len() < 4 {
            continue;
        }
        // Simplify consecutive collinear points along straight grid boundary edges
        let simplified = simplify_collinear_closed(&ring_grid);
        if simplified.len() < 4 {
            continue;
        }
        let coords: Vec<Coord<f64>> = simplified
            .into_iter()
            .map(|p| {
                let ll = grid_to_lonlat(p[0], p[1], nx, ny, bounds);
                Coord { x: ll[0], y: ll[1] }
            })
            .collect();
        let ls = LineString::new(coords);
        let signed = Polygon::new(ls.clone(), vec![]).signed_area();
        if signed > 1e-18 {
            outer_rings.push((signed, ls));
        } else if signed < -1e-18 {
            hole_rings.push(ls);
        }
    }

    if outer_rings.is_empty() {
        return MultiPolygon::new(vec![]);
    }

    // Sort outer rings ascending by area so each hole attaches to its smallest enclosing exterior
    outer_rings.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut polys: Vec<Polygon<f64>> = outer_rings
        .into_iter()
        .map(|(_, ext)| Polygon::new(ext, vec![]))
        .collect();
    let poly_rects: Vec<_> = polys.iter().map(|p| p.bounding_rect()).collect();

    for hole in hole_rings {
        let hole_poly = Polygon::new(hole.clone(), vec![]).orient(Direction::Default);
        let interior = hole_poly.interior_point();
        let (test_pt, strict_interior) = match interior {
            Some(pt) => (pt, true),
            None => {
                let Some(c) = hole.0.first().copied() else {
                    continue;
                };
                (Point::from(c), false)
            }
        };
        for (i, poly) in polys.iter_mut().enumerate() {
            if let Some(r) = poly_rects[i] {
                if test_pt.x() < r.min().x
                    || test_pt.x() > r.max().x
                    || test_pt.y() < r.min().y
                    || test_pt.y() > r.max().y
                {
                    continue;
                }
            }
            // Test strictly-interior hole point against exterior so a shared corner never mis-attaches.
            let ext_poly = Polygon::new(poly.exterior().clone(), vec![]);
            let enclosed = if strict_interior {
                ext_poly.contains(&test_pt)
            } else {
                ext_poly.contains(&test_pt) || ext_poly.intersects(&test_pt)
            };
            if enclosed {
                poly.interiors_push(hole);
                break;
            }
        }
    }

    let oriented = polys
        .into_iter()
        .map(|p| p.orient(Direction::Default))
        .collect();
    MultiPolygon::new(oriented)
}

fn simplify_collinear_closed(ring: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let n = ring.len() - 1; // exclude closing vertex
    if n < 3 {
        return ring.to_vec();
    }
    let mut out = Vec::with_capacity(n + 1);
    for i in 0..n {
        let prev = ring[(i + n - 1) % n];
        let curr = ring[i];
        let next = ring[(i + 1) % n];
        let cross = (curr[0] - prev[0]) * (next[1] - curr[1])
            - (curr[1] - prev[1]) * (next[0] - curr[0]);
        if cross.abs() > 1e-12 {
            out.push(curr);
        }
    }
    if out.len() < 3 {
        return ring.to_vec();
    }
    out.push(out[0]);
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContourBandOutput {
    pub band_index: usize,
    pub lower: f64,
    pub upper: f64,
    pub geometry: GeoJsonGeometry,
    pub area_m2: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContourLineOutput {
    pub value: f64,
    pub coordinates: Vec<Vec<[f64; 2]>>,
}

/// Extracts filled contour bands `[thresholds[i-1], thresholds[i])` with exact hole preservation.
pub fn extract_contour_bands(
    values: &[f64],
    nx: usize,
    ny: usize,
    bounds: Bounds,
    thresholds: &[f64],
) -> Vec<ContourBandOutput> {
    if thresholds.len() < 2 {
        return vec![];
    }
    let mut out = Vec::new();
    let mut prev = superlevel_multipolygon(values, nx, ny, bounds, thresholds[0]);

    for i in 1..thresholds.len() {
        let upper = thresholds[i];
        let curr = superlevel_multipolygon(values, nx, ny, bounds, upper);
        if !prev.0.is_empty() {
            let band = if curr.0.is_empty() {
                prev
            } else {
                prev.difference(&curr)
            };
            if !band.0.is_empty() {
                let area_m2 = spherical_area_m2(&Geometry::MultiPolygon(band.clone()));
                if area_m2 > 0.0 {
                    if let Some(geometry) = multipolygon_to_geojson(&band) {
                        out.push(ContourBandOutput {
                            band_index: i - 1,
                            lower: thresholds[i - 1],
                            upper,
                            geometry,
                            area_m2,
                        });
                    }
                }
            }
        }
        prev = curr;
    }
    out
}

/// Extracts contour isolines for each threshold level.
pub fn extract_contour_lines(
    values: &[f64],
    nx: usize,
    ny: usize,
    bounds: Bounds,
    thresholds: &[f64],
) -> Vec<ContourLineOutput> {
    let mut out = Vec::new();
    for &level in thresholds {
        let lines = extract_isolines(values, nx, ny, bounds, level);
        if !lines.is_empty() {
            out.push(ContourLineOutput {
                value: level,
                coordinates: lines,
            });
        }
    }
    out
}
