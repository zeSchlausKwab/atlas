//! Native multi-threaded vector tile slicer, Douglas-Peucker simplifier, layer splitter,
//! building height aggregator, and TIL2 binary encoder.
//! Keeps exact binary compatibility with `crates/renderer` and `packages/format/src/tiles.ts`.
use flate2::read::GzDecoder;
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap},
    fs::File,
    io::{BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

type Error = Box<dyn std::error::Error>;

pub const TILE_EXTENT: f64 = 65535.0;
const TILE_EXTENT_U16: u16 = 65535;
const MAX_BUILDING_HEIGHT: f64 = 2000.0;
const MAX_SOURCE_BYTES: usize = 128 * 1024 * 1024;
const MAX_TILE_FEATURES: usize = 500_000;
const MAX_TILE_POINTS: usize = 3_000_000;
const SPILL_MEMORY_BUDGET: usize = 128 * 1024 * 1024;
const CURSOR_STRIDE: u64 = 1u64 << 32;

const LAYER_NAMES: [&str; 6] = ["land", "water", "buildings", "roads", "railways", "peaks"];

fn layer_index_for_class(cls: u8) -> Option<u8> {
    match cls {
        0 => Some(0),         // land
        1 => Some(1),         // water
        2 => Some(2),         // buildings
        3 | 4 | 5 => Some(3), // roads
        6 => Some(4),         // railways
        7 => Some(5),         // peaks
        _ => None,
    }
}

fn layer_index_from_name(name: &str) -> Option<u8> {
    match name {
        "land" => Some(0),
        "water" => Some(1),
        "buildings" => Some(2),
        "roads" => Some(3),
        "railways" => Some(4),
        "peaks" => Some(5),
        _ => None,
    }
}

fn default_workers() -> usize {
    1
}

fn default_mode() -> String {
    "stream".to_owned()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TilerConfig {
    pub polygon: Vec<[f64; 2]>,
    pub min_zoom: u8,
    pub max_zoom: u8,
    pub layers: Vec<String>,
    #[serde(default = "default_workers")]
    pub workers: usize,
    #[serde(default)]
    pub start_cursor: u64,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub scratch_dir: Option<String>,
    #[serde(default)]
    pub count_building_heights: bool,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuildingHeightStats {
    pub tagged: u64,
    pub estimated: u64,
    pub missing: u64,
    pub max_meters: f64,
}

impl BuildingHeightStats {
    fn record(&mut self, h: BuildingHeight) {
        match h.source & 3 {
            1 => self.tagged += 1,
            2 => self.estimated += 1,
            _ => self.missing += 1,
        }
        self.max_meters = self
            .max_meters
            .max(h.height as f64)
            .max(h.min_height as f64);
    }

    fn merge(&mut self, other: &Self) {
        self.tagged += other.tagged;
        self.estimated += other.estimated;
        self.missing += other.missing;
        self.max_meters = self.max_meters.max(other.max_meters);
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BuildingHeight {
    pub height: f32,
    pub min_height: f32,
    pub source: u8,
}

fn parse_non_neg_decimal(s: &str) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let mut dot = false;
    let mut digits = 0usize;
    for b in s.bytes() {
        if b.is_ascii_digit() {
            digits += 1;
        } else if b == b'.' && !dot && digits > 0 {
            dot = true;
            digits = 0;
        } else {
            return None;
        }
    }
    if digits == 0 {
        return None;
    }
    s.parse::<f64>().ok().filter(|v| v.is_finite())
}

pub fn parse_meters(value: Option<&str>) -> Option<f64> {
    let text = value?.trim();
    if text.is_empty() {
        return None;
    }
    // Format 1: decimal [m | ft | feet]
    let lower = text.to_ascii_lowercase();
    let (num_part, factor) = if let Some(rest) = lower.strip_suffix("feet") {
        (rest.trim_end(), 0.3048)
    } else if let Some(rest) = lower.strip_suffix("ft") {
        (rest.trim_end(), 0.3048)
    } else if let Some(rest) = lower.strip_suffix('m') {
        (rest.trim_end(), 1.0)
    } else {
        (lower.as_str(), 1.0)
    };
    if let Some(v) = parse_non_neg_decimal(num_part) {
        let h = v * factor;
        return (h.is_finite() && (0.0..=MAX_BUILDING_HEIGHT).contains(&h)).then_some(h);
    }
    // Format 2: feet' [inches"]
    if let Some((ft_str, rest)) = text.split_once('\'') {
        let ft = parse_non_neg_decimal(ft_str.trim())?;
        let rest = rest.trim();
        let inches = if rest.is_empty() {
            0.0
        } else if let Some(in_str) = rest.strip_suffix('"') {
            parse_non_neg_decimal(in_str.trim())?
        } else {
            return None;
        };
        let h = ft * 0.3048 + inches * 0.0254;
        return (h.is_finite() && (0.0..=MAX_BUILDING_HEIGHT).contains(&h)).then_some(h);
    }
    None
}

fn parse_levels(value: Option<&str>) -> Option<f64> {
    let v = parse_non_neg_decimal(value?.trim())?;
    (v <= 500.0).then_some(v)
}

pub fn building_height(tags: Option<&serde_json::Map<String, Value>>) -> BuildingHeight {
    let get = |k: &str| tags.and_then(|m| m.get(k)).and_then(Value::as_str);
    let explicit = parse_meters(get("height"));
    let floors = parse_levels(get("building:levels"));
    let roof = parse_meters(get("roof:height"))
        .unwrap_or_else(|| parse_levels(get("roof:levels")).unwrap_or(0.0) * 3.0);
    let (mut height, mut source_top) = if let Some(e) = explicit {
        (e, 1u8)
    } else if let Some(f) = floors {
        (f * 3.0 + roof, 2u8)
    } else {
        (-1.0, 0u8)
    };
    if height > MAX_BUILDING_HEIGHT || height == 0.0 {
        height = -1.0;
        source_top = 0;
    }
    let base = parse_meters(get("min_height"));
    let base_levels = parse_levels(get("building:min_level"));
    let (mut min_height, mut base_source) = if let Some(b) = base {
        (b, 1u8)
    } else if let Some(bl) = base_levels {
        (bl * 3.0, 2u8)
    } else {
        (0.0, 0u8)
    };
    // Match JS Math.fround semantics before final validation.
    let height_f32 = height as f32;
    let mut min_height_f32 = min_height as f32;
    if (height_f32 >= 0.0 && min_height_f32 >= height_f32)
        || (min_height_f32 as f64) > MAX_BUILDING_HEIGHT
    {
        min_height_f32 = 0.0;
        base_source = 0;
    }
    min_height = min_height_f32 as f64;
    let _ = min_height;
    BuildingHeight {
        height: height_f32,
        min_height: min_height_f32,
        source: source_top | (base_source << 2),
    }
}

pub fn display_min_zoom(cls: u8, tags: Option<&serde_json::Map<String, Value>>) -> u8 {
    if cls >= 8 {
        return u8::MAX;
    }
    let get = |k: &str| {
        tags.and_then(|m| m.get(k))
            .and_then(Value::as_str)
            .unwrap_or("")
    };
    let highway = get("highway");
    match cls {
        2 => 13,
        5 => 14,
        3 => {
            if highway == "tertiary" || highway == "tertiary_link" {
                11
            } else if highway == "service" {
                14
            } else {
                12
            }
        }
        4 => {
            if highway.starts_with("motorway") {
                0
            } else if highway.starts_with("trunk") {
                5
            } else if highway.starts_with("primary") {
                8
            } else {
                10
            }
        }
        6 => 9,
        7 => 12,
        1 => {
            let waterway = get("waterway");
            let natural = get("natural");
            if !waterway.is_empty() && natural.is_empty() {
                if waterway == "river" || waterway == "canal" {
                    9
                } else {
                    14
                }
            } else {
                0
            }
        }
        _ => 0,
    }
}

#[inline]
pub fn project_mercator(lon: f64, lat: f64) -> [f64; 2] {
    let radians = lat.clamp(-85.05112878, 85.05112878).to_radians();
    [
        (lon + 180.0) / 360.0,
        (1.0 - (radians.tan() + 1.0 / radians.cos()).ln() / std::f64::consts::PI) / 2.0,
    ]
}

#[inline]
pub fn unproject_mercator(x: f64, y: f64) -> [f64; 2] {
    [
        x * 360.0 - 180.0,
        (std::f64::consts::PI * (1.0 - 2.0 * y))
            .sinh()
            .atan()
            .to_degrees(),
    ]
}

// --- Selection polygon geometry (mirrors packages/offline/src/geometry.ts) ---

const GEO_EPS: f64 = 1e-12;

struct SelectionMask {
    polygon: Vec<[f64; 2]>,
    bbox: [f64; 4],
    nw: [f64; 2],
    se: [f64; 2],
    is_axis_rect: bool,
    is_world: bool,
}

impl SelectionMask {
    fn new(polygon: Vec<[f64; 2]>) -> Self {
        let mut bbox = [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ];
        for p in &polygon {
            bbox[0] = bbox[0].min(p[0]);
            bbox[1] = bbox[1].min(p[1]);
            bbox[2] = bbox[2].max(p[0]);
            bbox[3] = bbox[3].max(p[1]);
        }
        let nw = project_mercator(bbox[0], bbox[3]);
        let se = project_mercator(bbox[2], bbox[1]);
        let is_axis_rect = polygon.len() == 4
            && polygon.iter().all(|p| {
                ((p[0] - bbox[0]).abs() < 1e-12 || (p[0] - bbox[2]).abs() < 1e-12)
                    && ((p[1] - bbox[1]).abs() < 1e-12 || (p[1] - bbox[3]).abs() < 1e-12)
            });
        let is_world = is_axis_rect
            && bbox[0] <= -179.999999
            && bbox[2] >= 179.999999
            && bbox[1] <= -84.999999
            && bbox[3] >= 84.999999;
        Self {
            polygon,
            bbox,
            nw,
            se,
            is_axis_rect,
            is_world,
        }
    }

    #[inline]
    fn tile_in_bbox(&self, z: u8, x: u32, y: u32) -> bool {
        if self.is_world {
            return true;
        }
        let n = (1u64 << z) as f64;
        let max_tile = (1u32 << z) - 1;
        let xmin = (self.nw[0] * n).floor().max(0.0) as u32;
        let xmax = ((self.se[0] * n).floor().max(0.0) as u32).min(max_tile);
        let ymin = (self.nw[1] * n).floor().max(0.0) as u32;
        let ymax = ((self.se[1] * n).floor().max(0.0) as u32).min(max_tile);
        x >= xmin && x <= xmax && y >= ymin && y <= ymax
    }

    fn selected_cell(&self, z: u8, x: u32, y: u32) -> bool {
        if !self.tile_in_bbox(z, x, y) {
            return false;
        }
        if self.is_world {
            return true;
        }
        let n = (1u64 << z) as f64;
        let sw = unproject_mercator(x as f64 / n, (y + 1) as f64 / n);
        let ne = unproject_mercator((x + 1) as f64 / n, y as f64 / n);
        let b = [sw[0], sw[1], ne[0], ne[1]];
        if self.is_axis_rect {
            return !(b[2] < self.bbox[0]
                || b[0] > self.bbox[2]
                || b[3] < self.bbox[1]
                || b[1] > self.bbox[3]);
        }
        intersects_rectangle(&self.polygon, b)
    }
}

#[inline]
fn cross2(a: [f64; 2], b: [f64; 2]) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

#[inline]
fn sub2(a: [f64; 2], b: [f64; 2]) -> [f64; 2] {
    [a[0] - b[0], a[1] - b[1]]
}

fn on_segment(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> bool {
    cross2(sub2(p, a), sub2(b, a)).abs() < GEO_EPS
        && p[0] >= a[0].min(b[0]) - GEO_EPS
        && p[0] <= a[0].max(b[0]) + GEO_EPS
        && p[1] >= a[1].min(b[1]) - GEO_EPS
        && p[1] <= a[1].max(b[1]) + GEO_EPS
}

fn point_in_poly(p: [f64; 2], poly: &[[f64; 2]]) -> bool {
    let mut yes = false;
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let a = poly[j];
        let b = poly[i];
        if on_segment(p, a, b) {
            return true;
        }
        if (a[1] > p[1]) != (b[1] > p[1])
            && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]
        {
            yes = !yes;
        }
        j = i;
    }
    yes
}

fn seg_intersections(a: [f64; 2], b: [f64; 2], c: [f64; 2], d: [f64; 2], out: &mut Vec<f64>) {
    let r = sub2(b, a);
    let s = sub2(d, c);
    let q = sub2(c, a);
    let den = cross2(r, s);
    if den.abs() < GEO_EPS {
        if cross2(q, r).abs() > GEO_EPS {
            return;
        }
        let k = if r[0].abs() > r[1].abs() { 0 } else { 1 };
        if r[k].abs() < GEO_EPS {
            return;
        }
        for p in [c, d] {
            if on_segment(p, a, b) {
                out.push((p[k] - a[k]) / r[k]);
            }
        }
        return;
    }
    let t = cross2(q, s) / den;
    let u = cross2(q, r) / den;
    if (-GEO_EPS..=1.0 + GEO_EPS).contains(&t) && (-GEO_EPS..=1.0 + GEO_EPS).contains(&u) {
        out.push(t.clamp(0.0, 1.0));
    }
}

fn segment_intersects_rect(a: [f64; 2], b: [f64; 2], corners: &[[f64; 2]; 4]) -> bool {
    let mut ts = Vec::with_capacity(8);
    ts.push(0.0);
    ts.push(1.0);
    for i in 0..4 {
        seg_intersections(a, b, corners[i], corners[(i + 1) % 4], &mut ts);
    }
    ts.sort_by(|x, y| x.total_cmp(y));
    let mut prev = ts[0];
    for &t in &ts[1..] {
        if t - prev > GEO_EPS {
            let mid = (prev + t) * 0.5;
            let p = [a[0] + (b[0] - a[0]) * mid, a[1] + (b[1] - a[1]) * mid];
            if point_in_poly(p, corners) {
                return true;
            }
            prev = t;
        }
    }
    false
}

fn intersects_rectangle(poly: &[[f64; 2]], b: [f64; 4]) -> bool {
    if poly
        .iter()
        .any(|v| v[0] >= b[0] && v[0] <= b[2] && v[1] >= b[1] && v[1] <= b[3])
    {
        return true;
    }
    let corners = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
    if corners.iter().any(|&v| point_in_poly(v, poly)) {
        return true;
    }
    let n = poly.len();
    for i in 0..n {
        if segment_intersects_rect(poly[i], poly[(i + 1) % n], &corners) {
            return true;
        }
    }
    false
}

// --- Douglas-Peucker pre-scoring & Sutherland-Hodgman clipping ---

/// Vertex in normalized [0, 1] Web Mercator coordinates plus its Douglas-Peucker
/// squared distance threshold (`f64::INFINITY` for endpoints and clip intersections).
type Vertex = [f64; 3];

#[inline]
fn sq_seg_dist(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let mut x = a[0];
    let mut y = a[1];
    let dx = b[0] - x;
    let dy = b[1] - y;
    if dx != 0.0 || dy != 0.0 {
        let t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
        if t > 1.0 {
            x = b[0];
            y = b[1];
        } else if t > 0.0 {
            x += dx * t;
            y += dy * t;
        }
    }
    let px = p[0] - x;
    let py = p[1] - y;
    px * px + py * py
}

fn score_douglas_peucker(raw: &[[f64; 2]], min_sq_tol: f64) -> Vec<Vertex> {
    let n = raw.len();
    if n == 0 {
        return Vec::new();
    }
    let mut pts: Vec<Vertex> = raw.iter().map(|p| [p[0], p[1], 0.0]).collect();
    pts[0][2] = f64::INFINITY;
    pts[n - 1][2] = f64::INFINITY;
    if n > 2 {
        let mut stack = vec![(0usize, n - 1)];
        while let Some((first, last)) = stack.pop() {
            let a = [pts[first][0], pts[first][1]];
            let b = [pts[last][0], pts[last][1]];
            let mut max_sq = 0.0;
            let mut idx = 0;
            for i in (first + 1)..last {
                let d = sq_seg_dist([pts[i][0], pts[i][1]], a, b);
                if d > max_sq {
                    max_sq = d;
                    idx = i;
                }
            }
            if max_sq > min_sq_tol {
                pts[idx][2] = max_sq;
                if idx - first > 1 {
                    stack.push((first, idx));
                }
                if last - idx > 1 {
                    stack.push((idx, last));
                }
            }
        }
    }
    if min_sq_tol > 0.0 {
        pts.retain(|v| v[2] > min_sq_tol);
    }
    pts
}

#[inline]
fn sq_tolerance(z: u8, eff_max_zoom: u8) -> f64 {
    if z >= eff_max_zoom {
        return 0.0;
    }
    let scale = (1u64 << z) as f64;
    let tol = if z <= 5 {
        5.0 / (TILE_EXTENT * scale)
    } else {
        (1.0 / 512.0) / scale
    };
    tol * tol
}

#[inline]
fn intersect_axis(a: Vertex, b: Vertex, axis: usize, k: f64) -> Vertex {
    let denom = b[axis] - a[axis];
    if denom == 0.0 {
        return [a[0], a[1], f64::INFINITY];
    }
    let t = ((k - a[axis]) / denom).clamp(0.0, 1.0);
    if axis == 0 {
        [k, a[1] + (b[1] - a[1]) * t, f64::INFINITY]
    } else {
        [a[0] + (b[0] - a[0]) * t, k, f64::INFINITY]
    }
}

fn clip_ring_halfplane(ring: &[Vertex], axis: usize, k: f64, keep_ge: bool) -> Vec<Vertex> {
    if ring.len() < 4 {
        return Vec::new();
    }
    let inside = |v: Vertex| if keep_ge { v[axis] >= k } else { v[axis] <= k };
    let mut out = Vec::with_capacity(ring.len());
    for edge in ring.windows(2) {
        let a = edge[0];
        let b = edge[1];
        let a_in = inside(a);
        let b_in = inside(b);
        if a_in && b_in {
            out.push(b);
        } else if a_in && !b_in {
            out.push(intersect_axis(a, b, axis, k));
        } else if !a_in && b_in {
            out.push(intersect_axis(a, b, axis, k));
            out.push(b);
        }
    }
    if out.len() < 3 {
        return Vec::new();
    }
    let first = out[0];
    let last = *out.last().unwrap();
    if first[0] != last[0] || first[1] != last[1] {
        out.push(first);
    }
    if out.len() < 4 {
        return Vec::new();
    }
    out
}

fn clip_ring_strip(ring: &[Vertex], axis: usize, k1: f64, k2: f64) -> Vec<Vertex> {
    if ring.len() < 4 {
        return Vec::new();
    }
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    for v in ring {
        min_v = min_v.min(v[axis]);
        max_v = max_v.max(v[axis]);
    }
    if max_v < k1 || min_v > k2 {
        return Vec::new();
    }
    if min_v >= k1 && max_v <= k2 {
        return ring.to_vec();
    }
    let pass1 = if min_v < k1 {
        clip_ring_halfplane(ring, axis, k1, true)
    } else {
        ring.to_vec()
    };
    if pass1.is_empty() {
        return Vec::new();
    }
    if max_v > k2 {
        clip_ring_halfplane(&pass1, axis, k2, false)
    } else {
        pass1
    }
}

fn clip_line_strip(line: &[Vertex], axis: usize, k1: f64, k2: f64) -> Vec<Vec<Vertex>> {
    if line.len() < 2 {
        return Vec::new();
    }
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    for v in line {
        min_v = min_v.min(v[axis]);
        max_v = max_v.max(v[axis]);
    }
    if max_v < k1 || min_v > k2 {
        return Vec::new();
    }
    if min_v >= k1 && max_v <= k2 {
        return vec![line.to_vec()];
    }
    let mut parts: Vec<Vec<Vertex>> = Vec::new();
    let mut current: Vec<Vertex> = Vec::new();
    for seg in line.windows(2) {
        let a = seg[0];
        let b = seg[1];
        let av = a[axis];
        let bv = b[axis];
        if (av < k1 && bv < k1) || (av > k2 && bv > k2) {
            if current.len() >= 2 {
                parts.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
            continue;
        }
        let d = bv - av;
        let (mut t0, mut t1) = (0.0f64, 1.0f64);
        if d > 0.0 {
            if av < k1 {
                t0 = t0.max((k1 - av) / d);
            }
            if bv > k2 {
                t1 = t1.min((k2 - av) / d);
            }
        } else if d < 0.0 {
            if av > k2 {
                t0 = t0.max((k2 - av) / d);
            }
            if bv < k1 {
                t1 = t1.min((k1 - av) / d);
            }
        }
        if t0 > t1 {
            if current.len() >= 2 {
                parts.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
            continue;
        }
        let p_start = if t0 <= 0.0 {
            a
        } else {
            [
                a[0] + (b[0] - a[0]) * t0,
                a[1] + (b[1] - a[1]) * t0,
                f64::INFINITY,
            ]
        };
        let p_end = if t1 >= 1.0 {
            b
        } else {
            [
                a[0] + (b[0] - a[0]) * t1,
                a[1] + (b[1] - a[1]) * t1,
                f64::INFINITY,
            ]
        };
        if current.is_empty() {
            current.push(p_start);
            current.push(p_end);
        } else if t0 > 0.0 {
            if current.len() >= 2 {
                parts.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
            current.push(p_start);
            current.push(p_end);
        } else {
            current.push(p_end);
        }
        if t1 < 1.0 {
            if current.len() >= 2 {
                parts.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.len() >= 2 {
        parts.push(current);
    }
    parts
}

#[derive(Clone)]
enum ProjectedGeom {
    Points(Vec<[f64; 2]>),
    Lines(Vec<Vec<Vertex>>),
    /// Each polygon is `(exterior, holes)`.
    Polygons(Vec<(Vec<Vertex>, Vec<Vec<Vertex>>)>),
}

impl ProjectedGeom {
    fn is_empty(&self) -> bool {
        match self {
            ProjectedGeom::Points(p) => p.is_empty(),
            ProjectedGeom::Lines(l) => l.is_empty(),
            ProjectedGeom::Polygons(p) => p.is_empty(),
        }
    }

    fn clip_strip(&self, axis: usize, k1: f64, k2: f64, inclusive_hi: bool) -> Self {
        match self {
            ProjectedGeom::Points(pts) => ProjectedGeom::Points(
                pts.iter()
                    .copied()
                    .filter(|p| {
                        let v = p[axis];
                        v >= k1 && if inclusive_hi { v <= k2 } else { v < k2 }
                    })
                    .collect(),
            ),
            ProjectedGeom::Lines(lines) => {
                let mut out = Vec::new();
                for l in lines {
                    out.extend(clip_line_strip(l, axis, k1, k2));
                }
                ProjectedGeom::Lines(out)
            }
            ProjectedGeom::Polygons(polys) => {
                let mut out = Vec::new();
                for (ext, holes) in polys {
                    let c_ext = clip_ring_strip(ext, axis, k1, k2);
                    if c_ext.is_empty() {
                        continue;
                    }
                    let mut c_holes = Vec::new();
                    for h in holes {
                        let ch = clip_ring_strip(h, axis, k1, k2);
                        if !ch.is_empty() {
                            c_holes.push(ch);
                        }
                    }
                    out.push((c_ext, c_holes));
                }
                ProjectedGeom::Polygons(out)
            }
        }
    }

    fn clip_tile(&self, z: u8, tx: u32, ty: u32) -> Self {
        let n = (1u64 << z) as f64;
        let max_idx = (1u32 << z) - 1;
        let x0 = tx as f64 / n;
        let x1 = (tx + 1) as f64 / n;
        let y0 = ty as f64 / n;
        let y1 = (ty + 1) as f64 / n;
        let after_x = self.clip_strip(0, x0, x1, tx == max_idx);
        if after_x.is_empty() {
            return after_x;
        }
        after_x.clip_strip(1, y0, y1, ty == max_idx)
    }
}

fn parse_coords_array(v: &Value, bbox: &mut [f64; 4]) -> Option<Vec<[f64; 2]>> {
    let arr = v.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let pair = item.as_array()?;
        if pair.len() < 2 {
            continue;
        }
        let lon = pair[0].as_f64()?;
        let lat = pair[1].as_f64()?;
        let p = project_mercator(lon, lat);
        bbox[0] = bbox[0].min(p[0]);
        bbox[1] = bbox[1].min(p[1]);
        bbox[2] = bbox[2].max(p[0]);
        bbox[3] = bbox[3].max(p[1]);
        out.push(p);
    }
    Some(out)
}

fn parse_polygon_rings(
    rings_val: &Value,
    bbox: &mut [f64; 4],
    min_sq_tol: f64,
) -> Option<(Vec<Vertex>, Vec<Vec<Vertex>>)> {
    let rings = rings_val.as_array()?;
    if rings.is_empty() {
        return None;
    }
    let mut ext_raw = parse_coords_array(&rings[0], bbox)?;
    if ext_raw.len() < 3 {
        return None;
    }
    if ext_raw.first() != ext_raw.last() {
        ext_raw.push(ext_raw[0]);
    }
    let ext = score_douglas_peucker(&ext_raw, min_sq_tol);
    if ext.len() < 4 {
        return None;
    }
    let mut holes = Vec::new();
    for hole_val in &rings[1..] {
        if let Some(mut h_raw) = parse_coords_array(hole_val, bbox) {
            if h_raw.len() >= 3 {
                if h_raw.first() != h_raw.last() {
                    h_raw.push(h_raw[0]);
                }
                let h = score_douglas_peucker(&h_raw, min_sq_tol);
                if h.len() >= 4 {
                    holes.push(h);
                }
            }
        }
    }
    Some((ext, holes))
}

fn parse_feature_geometry(
    geom: &Value,
    min_sq_tol: f64,
) -> Option<(u8, ProjectedGeom, [f64; 4])> {
    let gtype = geom.get("type")?.as_str()?;
    let coords = geom.get("coordinates")?;
    let mut bbox = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    match gtype {
        "Point" => {
            let pair = coords.as_array()?;
            if pair.len() < 2 {
                return None;
            }
            let p = project_mercator(pair[0].as_f64()?, pair[1].as_f64()?);
            bbox = [p[0], p[1], p[0], p[1]];
            Some((1, ProjectedGeom::Points(vec![p]), bbox))
        }
        "MultiPoint" => {
            let pts = parse_coords_array(coords, &mut bbox)?;
            if pts.is_empty() {
                return None;
            }
            Some((1, ProjectedGeom::Points(pts), bbox))
        }
        "LineString" => {
            let raw = parse_coords_array(coords, &mut bbox)?;
            if raw.len() < 2 {
                return None;
            }
            let scored = score_douglas_peucker(&raw, min_sq_tol);
            if scored.len() < 2 {
                return None;
            }
            Some((2, ProjectedGeom::Lines(vec![scored]), bbox))
        }
        "MultiLineString" => {
            let arr = coords.as_array()?;
            let mut lines = Vec::new();
            for item in arr {
                if let Some(raw) = parse_coords_array(item, &mut bbox) {
                    if raw.len() >= 2 {
                        let scored = score_douglas_peucker(&raw, min_sq_tol);
                        if scored.len() >= 2 {
                            lines.push(scored);
                        }
                    }
                }
            }
            if lines.is_empty() {
                return None;
            }
            Some((2, ProjectedGeom::Lines(lines), bbox))
        }
        "Polygon" => {
            let poly = parse_polygon_rings(coords, &mut bbox, min_sq_tol)?;
            Some((3, ProjectedGeom::Polygons(vec![poly]), bbox))
        }
        "MultiPolygon" => {
            let arr = coords.as_array()?;
            let mut polys = Vec::new();
            for item in arr {
                if let Some(poly) = parse_polygon_rings(item, &mut bbox, min_sq_tol) {
                    polys.push(poly);
                }
            }
            if polys.is_empty() {
                return None;
            }
            Some((3, ProjectedGeom::Polygons(polys), bbox))
        }
        _ => None,
    }
}

#[inline]
fn quantize_point(p: [f64; 2], scale: f64, tx: f64, ty: f64) -> [u16; 2] {
    let qx = ((p[0] * scale - tx) * TILE_EXTENT)
        .round()
        .clamp(0.0, TILE_EXTENT) as u16;
    let qy = ((p[1] * scale - ty) * TILE_EXTENT)
        .round()
        .clamp(0.0, TILE_EXTENT) as u16;
    [qx, qy]
}

fn quantize_line(verts: &[Vertex], sq_tol: f64, scale: f64, tx: f64, ty: f64) -> Vec<[u16; 2]> {
    let n = verts.len();
    if n < 2 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(n);
    for (i, v) in verts.iter().enumerate() {
        if i == 0 || i == n - 1 || sq_tol == 0.0 || v[2] > sq_tol {
            let q = quantize_point([v[0], v[1]], scale, tx, ty);
            if out.last() != Some(&q) {
                out.push(q);
            }
        }
    }
    out
}

fn quantize_ring(verts: &[Vertex], sq_tol: f64, scale: f64, tx: f64, ty: f64) -> Vec<[u16; 2]> {
    let mut out = quantize_line(verts, sq_tol, scale, tx, ty);
    if out.len() < 3 {
        return Vec::new();
    }
    if out.first() != out.last() {
        out.push(out[0]);
    }
    if out.len() < 4 {
        return Vec::new();
    }
    out
}

#[inline]
fn ring_twice_area_i64(ring: &[[u16; 2]]) -> i64 {
    let n = ring.len();
    let mut sum = 0i64;
    for i in 0..n {
        let j = (i + 1) % n;
        sum += (ring[i][0] as i64) * (ring[j][1] as i64)
            - (ring[j][0] as i64) * (ring[i][1] as i64);
    }
    sum
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct TileKey {
    layer: u8,
    z: u8,
    x: u32,
    y: u32,
}

#[derive(Clone)]
struct EncodedRecord {
    class: u8,
    points: u32,
    bytes: Vec<u8>,
}

fn encode_tile_record(
    cls: u8,
    kind: u8,
    height: Option<BuildingHeight>,
    geom: &ProjectedGeom,
    z: u8,
    tx: u32,
    ty: u32,
    sq_tol: f64,
) -> Option<EncodedRecord> {
    let scale = (1u64 << z) as f64;
    let tx_f = tx as f64;
    let ty_f = ty as f64;
    let mut parts: Vec<Vec<[u16; 2]>> = Vec::new();

    match geom {
        ProjectedGeom::Points(pts) => {
            if pts.is_empty() {
                return None;
            }
            let qpts: Vec<[u16; 2]> = pts
                .iter()
                .map(|&p| quantize_point(p, scale, tx_f, ty_f))
                .collect();
            parts.push(qpts);
        }
        ProjectedGeom::Lines(lines) => {
            for l in lines {
                let q = quantize_line(l, sq_tol, scale, tx_f, ty_f);
                if q.len() >= 2 {
                    parts.push(q);
                }
            }
        }
        ProjectedGeom::Polygons(polys) => {
            let compact = z < 13 && (cls == 0 || cls == 1);
            let min_twice_area = 2.0 * (TILE_EXTENT / 512.0).powi(2);
            for (ext, holes) in polys {
                let mut qext = quantize_ring(ext, sq_tol, scale, tx_f, ty_f);
                if qext.is_empty() {
                    continue;
                }
                let mut area2 = ring_twice_area_i64(&qext);
                if area2 == 0 {
                    continue;
                }
                if area2 < 0 {
                    qext.reverse();
                    area2 = -area2;
                }
                if compact && (area2 as f64) < min_twice_area {
                    continue;
                }
                parts.push(qext);
                for h in holes {
                    let mut qh = quantize_ring(h, sq_tol, scale, tx_f, ty_f);
                    if qh.is_empty() {
                        continue;
                    }
                    let h_area2 = ring_twice_area_i64(&qh);
                    if h_area2 == 0 {
                        continue;
                    }
                    if h_area2 > 0 {
                        qh.reverse();
                    }
                    parts.push(qh);
                }
            }
        }
    }

    if parts.is_empty() || parts.len() > u16::MAX as usize {
        return None;
    }
    let total_points: usize = parts.iter().map(Vec::len).sum();
    if total_points == 0 || total_points > MAX_TILE_POINTS {
        return None;
    }

    let capacity = 4
        + if cls == 2 { 9 } else { 0 }
        + parts.iter().map(|p| 4 + p.len() * 4).sum::<usize>();
    let mut bytes = Vec::with_capacity(capacity);
    bytes.push(cls);
    bytes.push(kind);
    bytes.extend_from_slice(&(parts.len() as u16).to_le_bytes());
    if cls == 2 {
        let h = height.unwrap_or(BuildingHeight {
            height: -1.0,
            min_height: 0.0,
            source: 0,
        });
        bytes.extend_from_slice(&h.height.to_le_bytes());
        bytes.extend_from_slice(&h.min_height.to_le_bytes());
        bytes.push(h.source);
    }
    for part in &parts {
        bytes.extend_from_slice(&(part.len() as u32).to_le_bytes());
        for &[px, py] in part {
            bytes.extend_from_slice(&px.min(TILE_EXTENT_U16).to_le_bytes());
            bytes.extend_from_slice(&py.min(TILE_EXTENT_U16).to_le_bytes());
        }
    }
    Some(EncodedRecord {
        class: cls,
        points: total_points as u32,
        bytes,
    })
}

fn find_root_tile(bbox: [f64; 4], max_root_z: u8) -> (u8, u32, u32) {
    let mut z = 0u8;
    let mut x = 0u32;
    let mut y = 0u32;
    while z < max_root_z {
        let next_z = z + 1;
        let n = (1u64 << next_z) as f64;
        let max_idx = (1u32 << next_z) - 1;
        let x0 = (bbox[0] * n).floor().max(0.0).min(max_idx as f64) as u32;
        let x1 = (bbox[2] * n).floor().max(0.0).min(max_idx as f64) as u32;
        let y0 = (bbox[1] * n).floor().max(0.0).min(max_idx as f64) as u32;
        let y1 = (bbox[3] * n).floor().max(0.0).min(max_idx as f64) as u32;
        if x0 == x1 && y0 == y1 {
            z = next_z;
            x = x0;
            y = y0;
        } else {
            break;
        }
    }
    (z, x, y)
}

#[allow(clippy::too_many_arguments)]
fn slice_quadtree(
    geom: &ProjectedGeom,
    bbox: [f64; 4],
    z: u8,
    tx: u32,
    ty: u32,
    lo: u8,
    hi: u8,
    eff_max_zoom: u8,
    layer: u8,
    cls: u8,
    kind: u8,
    height: Option<BuildingHeight>,
    mask: &SelectionMask,
    out: &mut Vec<(TileKey, EncodedRecord)>,
) {
    if !mask.tile_in_bbox(z, tx, ty) {
        return;
    }
    let n = (1u64 << z) as f64;
    let tile_x0 = tx as f64 / n;
    let tile_x1 = (tx + 1) as f64 / n;
    let tile_y0 = ty as f64 / n;
    let tile_y1 = (ty + 1) as f64 / n;
    if bbox[2] < tile_x0 || bbox[0] > tile_x1 || bbox[3] < tile_y0 || bbox[1] > tile_y1 {
        return;
    }

    if z >= lo && mask.selected_cell(z, tx, ty) {
        let sq_tol = sq_tolerance(z, eff_max_zoom);
        if let Some(rec) = encode_tile_record(cls, kind, height, geom, z, tx, ty, sq_tol) {
            out.push((TileKey { layer, z, x: tx, y: ty }, rec));
        }
    }
    if z >= hi {
        return;
    }

    let child_z = z + 1;
    let mid_x = (tile_x0 + tile_x1) * 0.5;
    let mid_y = (tile_y0 + tile_y1) * 0.5;
    let max_child = (1u32 << child_z) - 1;

    let left_x = tx * 2;
    let right_x = tx * 2 + 1;
    let top_y = ty * 2;
    let bot_y = ty * 2 + 1;

    // Split along X first, then Y, skipping quadrants outside the feature bbox or selection.
    let need_left = bbox[0] <= mid_x
        && (mask.tile_in_bbox(child_z, left_x, top_y) || mask.tile_in_bbox(child_z, left_x, bot_y));
    let need_right = bbox[2] >= mid_x
        && (mask.tile_in_bbox(child_z, right_x, top_y)
            || mask.tile_in_bbox(child_z, right_x, bot_y));

    if need_left {
        let left_geom = if bbox[2] <= mid_x {
            geom.clone()
        } else {
            geom.clip_strip(0, tile_x0, mid_x, left_x == max_child)
        };
        if !left_geom.is_empty() {
            let lb = [bbox[0].max(tile_x0), bbox[1], bbox[2].min(mid_x), bbox[3]];
            if bbox[1] <= mid_y && mask.tile_in_bbox(child_z, left_x, top_y) {
                let g = if bbox[3] <= mid_y {
                    left_geom.clone()
                } else {
                    left_geom.clip_strip(1, tile_y0, mid_y, top_y == max_child)
                };
                if !g.is_empty() {
                    let b = [lb[0], lb[1].max(tile_y0), lb[2], lb[3].min(mid_y)];
                    slice_quadtree(
                        &g, b, child_z, left_x, top_y, lo, hi, eff_max_zoom, layer, cls, kind,
                        height, mask, out,
                    );
                }
            }
            if bbox[3] >= mid_y && mask.tile_in_bbox(child_z, left_x, bot_y) {
                let g = if bbox[1] >= mid_y {
                    left_geom
                } else {
                    left_geom.clip_strip(1, mid_y, tile_y1, bot_y == max_child)
                };
                if !g.is_empty() {
                    let b = [lb[0], lb[1].max(mid_y), lb[2], lb[3].min(tile_y1)];
                    slice_quadtree(
                        &g, b, child_z, left_x, bot_y, lo, hi, eff_max_zoom, layer, cls, kind,
                        height, mask, out,
                    );
                }
            }
        }
    }

    if need_right {
        let right_geom = if bbox[0] >= mid_x {
            geom.clone()
        } else {
            geom.clip_strip(0, mid_x, tile_x1, right_x == max_child)
        };
        if !right_geom.is_empty() {
            let rb = [bbox[0].max(mid_x), bbox[1], bbox[2].min(tile_x1), bbox[3]];
            if bbox[1] <= mid_y && mask.tile_in_bbox(child_z, right_x, top_y) {
                let g = if bbox[3] <= mid_y {
                    right_geom.clone()
                } else {
                    right_geom.clip_strip(1, tile_y0, mid_y, top_y == max_child)
                };
                if !g.is_empty() {
                    let b = [rb[0], rb[1].max(tile_y0), rb[2], rb[3].min(mid_y)];
                    slice_quadtree(
                        &g, b, child_z, right_x, top_y, lo, hi, eff_max_zoom, layer, cls, kind,
                        height, mask, out,
                    );
                }
            }
            if bbox[3] >= mid_y && mask.tile_in_bbox(child_z, right_x, bot_y) {
                let g = if bbox[1] >= mid_y {
                    right_geom
                } else {
                    right_geom.clip_strip(1, mid_y, tile_y1, bot_y == max_child)
                };
                if !g.is_empty() {
                    let b = [rb[0], rb[1].max(mid_y), rb[2], rb[3].min(tile_y1)];
                    slice_quadtree(
                        &g, b, child_z, right_x, bot_y, lo, hi, eff_max_zoom, layer, cls, kind,
                        height, mask, out,
                    );
                }
            }
        }
    }
}

fn inflate_bounded(compressed: &[u8], id: &str) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(compressed).take((MAX_SOURCE_BYTES + 1) as u64);
    let mut raw = Vec::new();
    decoder
        .read_to_end(&mut raw)
        .map_err(|e| format!("Cannot decode display geometry {id} (128 MiB source limit): {e}"))?;
    if raw.len() > MAX_SOURCE_BYTES {
        return Err(format!(
            "Display geometry {id} exceeds the 128 MiB source limit"
        ));
    }
    Ok(raw)
}

fn process_feature_blob(
    id: &str,
    compressed: &[u8],
    config: &TilerConfig,
    layer_mask: u8,
    mask: &SelectionMask,
) -> Result<(Vec<(TileKey, EncodedRecord)>, Option<BuildingHeight>), String> {
    let raw = inflate_bounded(compressed, id)?;
    let feature: Value = serde_json::from_slice(&raw)
        .map_err(|e| format!("Cannot decode display geometry {id}: {e}"))?;
    let props = feature.get("properties");
    let cls_i = props
        .and_then(|p| p.get("class"))
        .and_then(Value::as_u64)
        .unwrap_or(3);
    if cls_i > 7 {
        return Ok((Vec::new(), None));
    }
    let cls = cls_i as u8;
    let Some(layer) = layer_index_for_class(cls) else {
        return Ok((Vec::new(), None));
    };
    if (layer_mask & (1 << layer)) == 0 {
        return Ok((Vec::new(), None));
    }
    let tags = props.and_then(|p| p.get("tags")).and_then(Value::as_object);
    let height = if cls == 2 {
        Some(building_height(tags))
    } else {
        None
    };

    let min_z = display_min_zoom(cls, tags);
    let lo = config.min_zoom.max(min_z);
    let hi = config.max_zoom;
    if lo > hi {
        return Ok((Vec::new(), height));
    }

    let Some(geom_val) = feature.get("geometry") else {
        return Ok((Vec::new(), height));
    };
    let eff_max_zoom = config.max_zoom.max(13);
    let min_sq_tol = sq_tolerance(hi, eff_max_zoom);
    let Some((kind, geom, bbox)) = parse_feature_geometry(geom_val, min_sq_tol) else {
        return Ok((Vec::new(), height));
    };

    let (root_z, root_x, root_y) = find_root_tile(bbox, lo);
    let root_geom = if root_z == 0 {
        geom
    } else {
        geom.clip_tile(root_z, root_x, root_y)
    };
    if root_geom.is_empty() {
        return Ok((Vec::new(), height));
    }
    let mut records = Vec::new();
    slice_quadtree(
        &root_geom,
        bbox,
        root_z,
        root_x,
        root_y,
        lo,
        hi,
        eff_max_zoom,
        layer,
        cls,
        kind,
        height,
        mask,
        &mut records,
    );
    Ok((records, height))
}

// Pipelined sliding credit window (4 x 4 MiB = 16 MiB max in-flight) bounds producer
// run-ahead when Bun eagerly drains child stdout pipes into JS memory during large builds.
const OUTPUT_WINDOW: usize = 4 * 1024 * 1024;
const OUTPUT_CREDITS: usize = 4;

fn frame(out: &mut impl Write, key: &str, bytes: &[u8]) -> Result<(), Error> {
    out.write_all(&(u32::try_from(key.len())?).to_le_bytes())?;
    out.write_all(&(u32::try_from(bytes.len())?).to_le_bytes())?;
    out.write_all(key.as_bytes())?;
    out.write_all(bytes)?;
    Ok(())
}

struct DisplayOutput<W: Write, R: Read> {
    output: W,
    acknowledgments: Option<R>,
    window_bytes: usize,
    credits: usize,
    pending: usize,
    in_flight: usize,
}

impl<W: Write, R: Read> DisplayOutput<W, R> {
    fn new(output: W, acknowledgments: Option<R>) -> Result<Self, Error> {
        Self::with_limits(output, acknowledgments, OUTPUT_WINDOW, OUTPUT_CREDITS)
    }

    fn with_limits(
        mut output: W,
        acknowledgments: Option<R>,
        window_bytes: usize,
        credits: usize,
    ) -> Result<Self, Error> {
        if acknowledgments.is_some() {
            let header = format!(
                r#"{{"version":1,"windowBytes":{window_bytes},"credits":{credits}}}"#
            );
            frame(&mut output, "protocol", header.as_bytes())?;
            output.flush()?;
        }
        Ok(Self {
            output,
            acknowledgments,
            window_bytes,
            credits,
            pending: 0,
            in_flight: 0,
        })
    }

    fn read_ack(&mut self) -> Result<(), Error> {
        if let Some(input) = &mut self.acknowledgments {
            let mut ack = [0u8; 1];
            input.read_exact(&mut ack)?;
            if ack != [1] {
                return Err("Invalid display tile output acknowledgment".into());
            }
            self.in_flight -= 1;
        }
        Ok(())
    }

    fn checkpoint(&mut self) -> Result<(), Error> {
        if self.pending == 0 {
            return Ok(());
        }
        if self.acknowledgments.is_some() {
            frame(&mut self.output, "ack", &[])?;
            self.output.flush()?;
            self.in_flight += 1;
            if self.in_flight >= self.credits {
                self.read_ack()?;
            }
        }
        self.pending = 0;
        Ok(())
    }

    fn write_record(&mut self, key: &str, bytes: &[u8]) -> Result<(), Error> {
        let size = 8 + key.len() + bytes.len();
        if self.pending > 0 && self.pending + size > self.window_bytes {
            self.checkpoint()?;
        }
        frame(&mut self.output, key, bytes)?;
        self.pending += size;
        Ok(())
    }

    fn tile(&mut self, key: &str, bytes: &[u8]) -> Result<(), Error> {
        self.write_record(key, bytes)
    }

    fn batch(&mut self, payload: &[u8]) -> Result<(), Error> {
        self.write_record("batch", payload)?;
        if self.acknowledgments.is_some() {
            self.checkpoint()?;
        } else {
            self.output.flush()?;
        }
        Ok(())
    }

    fn finish(mut self, metadata: &[u8]) -> Result<(), Error> {
        self.checkpoint()?;
        while self.in_flight > 0 {
            self.read_ack()?;
        }
        frame(&mut self.output, "metadata", metadata)?;
        self.output.flush()?;
        Ok(())
    }
}

fn assemble_til2(key: TileKey, mut records: Vec<EncodedRecord>) -> Result<(String, Vec<u8>, u64), Error> {
    records.sort_by_key(|r| r.class);
    let feature_count = records.len();
    let total_points: u64 = records.iter().map(|r| r.points as u64).sum();
    let key_str = format!(
        "tile/{}/{}/{}/{}",
        LAYER_NAMES[key.layer as usize], key.z, key.x, key.y
    );
    if total_points > MAX_TILE_POINTS as u64 {
        return Err(format!(
            "Tile {key_str} exceeds its 3,000,000-point limit after display filtering; finer display partitioning is required"
        )
        .into());
    }
    if feature_count > MAX_TILE_FEATURES {
        return Err(format!(
            "Tile {key_str} exceeds its 500,000-feature limit after display filtering; finer display partitioning is required"
        )
        .into());
    }
    let total_len = 8 + records.iter().map(|r| r.bytes.len()).sum::<usize>();
    let mut bytes = Vec::with_capacity(total_len);
    bytes.extend_from_slice(b"TIL2");
    bytes.extend_from_slice(&(feature_count as u32).to_le_bytes());
    for r in &records {
        bytes.extend_from_slice(&r.bytes);
    }
    Ok((key_str, bytes, feature_count as u64))
}

// --- External merge-sort spill for continent/planet builds ---

fn write_spill_run(
    dir: &Path,
    run_index: usize,
    map: &mut HashMap<TileKey, Vec<EncodedRecord>>,
) -> Result<(PathBuf, u64), Error> {
    let path = dir.join(format!("tiler-run-{run_index}.bin"));
    let mut entries: Vec<(TileKey, Vec<EncodedRecord>)> = map.drain().collect();
    entries.sort_by_key(|(k, _)| *k);
    let mut w = BufWriter::with_capacity(256 * 1024, File::create(&path)?);
    let mut records = 0u64;
    for (k, recs) in entries {
        for r in recs {
            w.write_all(&[k.layer, k.z])?;
            w.write_all(&k.x.to_le_bytes())?;
            w.write_all(&k.y.to_le_bytes())?;
            w.write_all(&[r.class])?;
            w.write_all(&r.points.to_le_bytes())?;
            w.write_all(&(r.bytes.len() as u32).to_le_bytes())?;
            w.write_all(&r.bytes)?;
            records += 1;
        }
    }
    w.flush()?;
    Ok((path, records))
}

fn read_spill_item(reader: &mut BufReader<File>) -> Result<Option<(TileKey, EncodedRecord)>, Error> {
    let mut hdr = [0u8; 19];
    match reader.read_exact(&mut hdr) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let key = TileKey {
        layer: hdr[0],
        z: hdr[1],
        x: u32::from_le_bytes(hdr[2..6].try_into().unwrap()),
        y: u32::from_le_bytes(hdr[6..10].try_into().unwrap()),
    };
    let class = hdr[10];
    let points = u32::from_le_bytes(hdr[11..15].try_into().unwrap());
    let len = u32::from_le_bytes(hdr[15..19].try_into().unwrap()) as usize;
    let mut bytes = vec![0u8; len];
    reader.read_exact(&mut bytes)?;
    Ok(Some((
        key,
        EncodedRecord {
            class,
            points,
            bytes,
        },
    )))
}

struct HeapItem {
    key: TileKey,
    run_idx: usize,
    record: EncodedRecord,
}
impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key && self.run_idx == other.run_idx
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.key
            .cmp(&other.key)
            .then_with(|| self.run_idx.cmp(&other.run_idx))
    }
}

fn report_progress(stage: &str, message: &str, completed: u64, total: u64, unit: &str, start: Instant, initial: u64) {
    let elapsed = start.elapsed().as_secs_f64();
    let rate = completed.saturating_sub(initial) as f64 / elapsed.max(0.001);
    let eta = if elapsed >= 5.0 && rate > 0.0 && completed < total {
        Some((total - completed) as f64 / rate)
    } else {
        None
    };
    eprintln!(
        "ATLAS_PROGRESS {}",
        serde_json::json!({
            "stage": stage,
            "message": message,
            "completed": completed,
            "total": total,
            "unit": unit,
            "elapsedSeconds": elapsed,
            "etaSeconds": eta,
            "rate": rate,
            "checkpointAt": SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
        })
    );
}

pub fn run(source_path: &str, config_path: &str) -> Result<(), Error> {
    let config: TilerConfig = serde_json::from_slice(&std::fs::read(config_path)?)?;
    if config.min_zoom > config.max_zoom || config.max_zoom > 16 {
        return Err("Invalid zoom range".into());
    }
    let workers = config.workers.clamp(1, 32);
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(workers)
        .build()?;

    let mut layer_mask = 0u8;
    for name in &config.layers {
        if let Some(idx) = layer_index_from_name(name) {
            layer_mask |= 1 << idx;
        }
    }
    let classes: Vec<u8> = (0u8..8)
        .filter(|&c| {
            layer_index_for_class(c).is_some_and(|l| (layer_mask & (1 << l)) != 0)
        })
        .collect();
    let mask = SelectionMask::new(config.polygon.clone());

    let db = Connection::open_with_flags(
        source_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.execute_batch("PRAGMA cache_size=-32768; PRAGMA temp_store=FILE; PRAGMA mmap_size=0;")?;

    let total: u64 = db.query_row("SELECT count(*) FROM features", [], |r| r.get(0))?;
    let start_cell = (config.start_cursor / CURSOR_STRIDE) as i64;
    let start_rowid = (config.start_cursor % CURSOR_STRIDE) as i64;
    let mut scanned: u64 = if config.start_cursor > 0 {
        db.query_row(
            "SELECT count(*) FROM features WHERE cell<? OR (cell=? AND rowid<=?)",
            params![start_cell, start_cell, start_rowid],
            |r| r.get(0),
        )?
    } else {
        0
    };
    let initial_scanned = scanned;

    let payload_expr = if classes.is_empty() {
        "NULL".to_owned()
    } else {
        let list = classes
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(",");
        format!("CASE WHEN class IN ({list}) THEN data END")
    };
    let query = format!(
        "SELECT rowid,id,cell,{payload_expr} AS data FROM features WHERE cell>? OR (cell=? AND rowid>?) ORDER BY cell,rowid"
    );

    let batch_mode = config.mode == "batches";
    let use_ack = std::env::var_os("ATLAS_DISPLAY_OUTPUT_ACK")
        .is_some_and(|v| v == "1");
    let mut output = DisplayOutput::new(
        BufWriter::with_capacity(256 * 1024, std::io::stdout().lock()),
        use_ack.then(|| std::io::stdin().lock()),
    )?;
    let mut height_stats = BuildingHeightStats::default();
    let mut emitted_tiles = 0u64;
    let mut emitted_features = 0u64;
    let mut last_cursor = config.start_cursor;
    let mut saved_cursor = config.start_cursor;

    // Stream-mode accumulation & optional spill runs
    let mut stream_tiles: HashMap<TileKey, Vec<EncodedRecord>> = HashMap::new();
    let mut buffered_bytes = 0usize;
    let mut spill_runs: Vec<PathBuf> = Vec::new();
    let mut spilled_records = 0u64;
    let spill_dir = if !batch_mode {
        let base = config
            .scratch_dir
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        Some(tempfile::tempdir_in(base)?)
    } else {
        None
    };

    let start_time = Instant::now();
    let mut last_report = Instant::now();
    if !batch_mode {
        report_progress(
            "display-geometry",
            &format!("Generating display tiles natively ({workers} threads)"),
            scanned,
            total,
            "objects",
            start_time,
            initial_scanned,
        );
    }

    let mut raw_batch: Vec<(String, Vec<u8>)> = Vec::with_capacity(5000);
    let mut raw_batch_bytes = 0usize;

    let flush_batch = |raw_batch: &mut Vec<(String, Vec<u8>)>,
                       raw_batch_bytes: &mut usize,
                       last_cursor: u64,
                       saved_cursor: &mut u64,
                       scanned: u64,
                       height_stats: &mut BuildingHeightStats,
                       emitted_tiles: &mut u64,
                       emitted_features: &mut u64,
                       stream_tiles: &mut HashMap<TileKey, Vec<EncodedRecord>>,
                       buffered_bytes: &mut usize,
                       spill_runs: &mut Vec<PathBuf>,
                       spilled_records: &mut u64,
                       output: &mut DisplayOutput<
                           BufWriter<std::io::StdoutLock<'_>>,
                           std::io::StdinLock<'_>,
                       >,
                       last_report: &mut Instant|
     -> Result<(), Error> {
        if raw_batch.is_empty() && last_cursor <= *saved_cursor {
            return Ok(());
        }
        let items = std::mem::take(raw_batch);
        *raw_batch_bytes = 0;

        let results: Vec<(Vec<(TileKey, EncodedRecord)>, Option<BuildingHeight>)> = pool.install(|| {
            items
                .into_par_iter()
                .map(|(id, data)| process_feature_blob(&id, &data, &config, layer_mask, &mask))
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|e| -> Error { e.into() })?;

        if batch_mode {
            let mut batch_tiles: HashMap<TileKey, Vec<EncodedRecord>> = HashMap::new();
            for (recs, bh) in results {
                if let Some(h) = bh {
                    height_stats.record(h);
                }
                for (k, r) in recs {
                    batch_tiles.entry(k).or_default().push(r);
                }
            }
            let mut keys: Vec<TileKey> = batch_tiles.keys().copied().collect();
            keys.sort();
            for k in keys {
                let recs = batch_tiles.remove(&k).unwrap();
                let (key_str, bytes, feat_cnt) = assemble_til2(k, recs)?;
                output.tile(&key_str, &bytes)?;
                *emitted_tiles += 1;
                *emitted_features += feat_cnt;
            }
            let cp = serde_json::json!({
                "cursor": last_cursor,
                "scanned": scanned
            });
            output.batch(&serde_json::to_vec(&cp)?)?;
            *saved_cursor = last_cursor;
        } else {
            for (recs, bh) in results {
                if let Some(h) = bh {
                    height_stats.record(h);
                }
                for (k, r) in recs {
                    *buffered_bytes += r.bytes.len() + 32;
                    stream_tiles.entry(k).or_default().push(r);
                }
            }
            if *buffered_bytes >= SPILL_MEMORY_BUDGET {
                let dir = spill_dir.as_ref().unwrap().path();
                let (run_path, run_records) =
                    write_spill_run(dir, spill_runs.len(), stream_tiles)?;
                spill_runs.push(run_path);
                *spilled_records += run_records;
                *buffered_bytes = 0;
            }
            *saved_cursor = last_cursor;
            if last_report.elapsed().as_secs() >= 2 {
                *last_report = Instant::now();
                report_progress(
                    "display-geometry",
                    &format!("Generating display tiles natively ({workers} threads)"),
                    scanned,
                    total,
                    "objects",
                    start_time,
                    initial_scanned,
                );
            }
        }
        Ok(())
    };

    {
        let mut stmt = db.prepare(&query)?;
        let mut rows = stmt.query(params![start_cell, start_cell, start_rowid])?;
        let batch_byte_limit = if batch_mode { 4 * 1024 * 1024 } else { 16 * 1024 * 1024 };
        let batch_item_limit = if batch_mode { 5000 } else { 8000 };

        while let Some(row) = rows.next()? {
            let rowid: i64 = row.get(0)?;
            let id: String = row.get(1)?;
            let cell: i64 = row.get(2)?;
            let data: Option<Vec<u8>> = row.get(3)?;
            if rowid < 0 || (rowid as u64) >= CURSOR_STRIDE {
                return Err("Source object identity limit exceeded".into());
            }
            last_cursor = (cell as u64) * CURSOR_STRIDE + (rowid as u64);
            scanned += 1;

            if let Some(blob) = data {
                raw_batch_bytes += blob.len();
                raw_batch.push((id, blob));
                if raw_batch_bytes >= batch_byte_limit || raw_batch.len() >= batch_item_limit {
                    flush_batch(
                        &mut raw_batch,
                        &mut raw_batch_bytes,
                        last_cursor,
                        &mut saved_cursor,
                        scanned,
                        &mut height_stats,
                        &mut emitted_tiles,
                        &mut emitted_features,
                        &mut stream_tiles,
                        &mut buffered_bytes,
                        &mut spill_runs,
                        &mut spilled_records,
                        &mut output,
                        &mut last_report,
                    )?;
                }
            } else if batch_mode && raw_batch.is_empty() && scanned % 5000 == 0 {
                flush_batch(
                    &mut raw_batch,
                    &mut raw_batch_bytes,
                    last_cursor,
                    &mut saved_cursor,
                    scanned,
                    &mut height_stats,
                    &mut emitted_tiles,
                    &mut emitted_features,
                    &mut stream_tiles,
                    &mut buffered_bytes,
                    &mut spill_runs,
                    &mut spilled_records,
                    &mut output,
                    &mut last_report,
                )?;
            }
        }
    }

    flush_batch(
        &mut raw_batch,
        &mut raw_batch_bytes,
        last_cursor,
        &mut saved_cursor,
        scanned,
        &mut height_stats,
        &mut emitted_tiles,
        &mut emitted_features,
        &mut stream_tiles,
        &mut buffered_bytes,
        &mut spill_runs,
        &mut spilled_records,
        &mut output,
        &mut last_report,
    )?;

    if !batch_mode {
        report_progress(
            "display-geometry",
            &format!("Generating display tiles natively ({workers} threads)"),
            scanned,
            total,
            "objects",
            start_time,
            initial_scanned,
        );
        if spill_runs.is_empty() {
            let mut entries: Vec<(TileKey, Vec<EncodedRecord>)> = stream_tiles.drain().collect();
            entries.sort_by_key(|(k, _)| *k);
            let tile_total = entries.len() as u64;
            let pack_start = Instant::now();
            let mut pack_report = Instant::now();
            for (k, recs) in entries {
                let (key_str, bytes, feat_cnt) = assemble_til2(k, recs)?;
                output.tile(&key_str, &bytes)?;
                emitted_tiles += 1;
                emitted_features += feat_cnt;
                if pack_report.elapsed().as_secs() >= 2 {
                    pack_report = Instant::now();
                    report_progress(
                        "display-packing",
                        "Packing display tiles",
                        emitted_tiles,
                        tile_total,
                        "blocks",
                        pack_start,
                        0,
                    );
                }
            }
            report_progress(
                "display-packing",
                "Packing display tiles",
                emitted_tiles,
                tile_total,
                "blocks",
                pack_start,
                0,
            );
        } else {
            if !stream_tiles.is_empty() {
                let dir = spill_dir.as_ref().unwrap().path();
                let (run_path, run_records) =
                    write_spill_run(dir, spill_runs.len(), &mut stream_tiles)?;
                spill_runs.push(run_path);
                spilled_records += run_records;
            }
            let pack_start = Instant::now();
            let mut pack_report = Instant::now();
            let mut merged_records = 0u64;
            report_progress(
                "display-packing",
                "Packing display tiles",
                0,
                spilled_records,
                "records",
                pack_start,
                0,
            );
            let mut readers: Vec<BufReader<File>> = spill_runs
                .iter()
                .map(|p| Ok(BufReader::with_capacity(64 * 1024, File::open(p)?)))
                .collect::<Result<Vec<_>, Error>>()?;
            let mut heap: BinaryHeap<Reverse<HeapItem>> = BinaryHeap::new();
            for (idx, r) in readers.iter_mut().enumerate() {
                if let Some((key, record)) = read_spill_item(r)? {
                    heap.push(Reverse(HeapItem {
                        key,
                        run_idx: idx,
                        record,
                    }));
                }
            }
            let mut cur_key: Option<TileKey> = None;
            let mut cur_recs: Vec<EncodedRecord> = Vec::new();
            while let Some(Reverse(item)) = heap.pop() {
                if let Some((next_key, next_rec)) = read_spill_item(&mut readers[item.run_idx])? {
                    heap.push(Reverse(HeapItem {
                        key: next_key,
                        run_idx: item.run_idx,
                        record: next_rec,
                    }));
                }
                if cur_key.is_some_and(|k| k != item.key) {
                    let k = cur_key.take().unwrap();
                    let recs = std::mem::take(&mut cur_recs);
                    let (key_str, bytes, feat_cnt) = assemble_til2(k, recs)?;
                    output.tile(&key_str, &bytes)?;
                    emitted_tiles += 1;
                    emitted_features += feat_cnt;
                }
                cur_key = Some(item.key);
                cur_recs.push(item.record);
                merged_records += 1;
                if pack_report.elapsed().as_secs() >= 2 {
                    pack_report = Instant::now();
                    report_progress(
                        "display-packing",
                        "Packing display tiles",
                        merged_records,
                        spilled_records,
                        "records",
                        pack_start,
                        0,
                    );
                }
            }
            if let Some(k) = cur_key.take() {
                let (key_str, bytes, feat_cnt) = assemble_til2(k, cur_recs)?;
                output.tile(&key_str, &bytes)?;
                emitted_tiles += 1;
                emitted_features += feat_cnt;
            }
            report_progress(
                "display-packing",
                "Packing display tiles",
                merged_records,
                spilled_records,
                "records",
                pack_start,
                0,
            );
        }
    }

    // If count_building_heights was requested while buildings weren't in selected layers or
    // we resumed from cursor > 0, ensure building height stats cover all class=2 rows.
    if config.count_building_heights && ((layer_mask & (1 << 2)) == 0 || config.start_cursor > 0) {
        height_stats = compute_all_building_heights(&db, &pool)?;
    }

    let meta = serde_json::json!({
        "buildingHeights": height_stats,
        "scanned": scanned,
        "cursor": last_cursor,
        "tiles": emitted_tiles,
        "features": emitted_features,
    });
    output.finish(&serde_json::to_vec(&meta)?)?;
    Ok(())
}

fn compute_all_building_heights(
    db: &Connection,
    pool: &rayon::ThreadPool,
) -> Result<BuildingHeightStats, Error> {
    let mut stmt = db.prepare("SELECT data FROM features WHERE class=2")?;
    let mut rows = stmt.query([])?;
    let mut total = BuildingHeightStats::default();
    let mut chunk: Vec<Vec<u8>> = Vec::with_capacity(4096);
    loop {
        chunk.clear();
        while chunk.len() < 4096 {
            let Some(row) = rows.next()? else { break };
            chunk.push(row.get(0)?);
        }
        if chunk.is_empty() {
            break;
        }
        let batch_stats = pool.install(|| {
            chunk
                .par_iter()
                .try_fold(BuildingHeightStats::default, |mut acc, blob| -> Result<_, String> {
                    let raw = inflate_bounded(blob, "building")?;
                    let f: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
                    let tags = f
                        .get("properties")
                        .and_then(|p| p.get("tags"))
                        .and_then(Value::as_object);
                    acc.record(building_height(tags));
                    Ok(acc)
                })
                .try_reduce(BuildingHeightStats::default, |mut a, b| {
                    a.merge(&b);
                    Ok(a)
                })
        })
        .map_err(|e| -> Error { e.into() })?;
        total.merge(&batch_stats);
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};

    fn gzip_json(v: &Value) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        serde_json::to_writer(&mut enc, v).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn building_height_matches_js_contract() {
        let parse = |v: Value| building_height(v.as_object());
        let explicit = parse(serde_json::json!({"height": "25.5 m", "min_height": "3m"}));
        assert_eq!(explicit.height, 25.5);
        assert_eq!(explicit.min_height, 3.0);
        assert_eq!(explicit.source, 1 | (1 << 2));

        let levels = parse(serde_json::json!({"building:levels": "4", "roof:levels": "1"}));
        assert_eq!(levels.height, 15.0);
        assert_eq!(levels.min_height, 0.0);
        assert_eq!(levels.source, 2);

        let feet = parse(serde_json::json!({"height": "10' 6\""}));
        assert!((feet.height - (10.0 * 0.3048 + 6.0 * 0.0254) as f32).abs() < 1e-4);
        assert_eq!(feet.source, 1);

        let invalid = parse(serde_json::json!({"height": "0", "min_height": "5"}));
        assert_eq!(invalid.height, -1.0);
        assert_eq!(invalid.min_height, 5.0);
        assert_eq!(invalid.source, 0 | (1 << 2));

        let inverted = parse(serde_json::json!({"height": "5", "min_height": "10"}));
        assert_eq!(inverted.height, 5.0);
        assert_eq!(inverted.min_height, 0.0);
        assert_eq!(inverted.source, 1);
    }

    #[test]
    fn slices_clips_simplifies_and_encodes_valid_til2() {
        let config = TilerConfig {
            polygon: vec![[9.4, 47.0], [9.7, 47.0], [9.7, 47.3], [9.4, 47.3]],
            min_zoom: 12,
            max_zoom: 14,
            layers: vec![
                "land".into(),
                "water".into(),
                "buildings".into(),
                "roads".into(),
                "railways".into(),
                "peaks".into(),
            ],
            workers: 2,
            start_cursor: 0,
            mode: "stream".into(),
            scratch_dir: None,
            count_building_heights: true,
        };
        let mask = SelectionMask::new(config.polygon.clone());
        let layer_mask = 0b111111u8;

        // Building with courtyard hole and height
        let building = gzip_json(&serde_json::json!({
            "type": "Feature",
            "properties": {
                "id": "way/1",
                "class": 2,
                "tags": {"building": "yes", "height": "18 m"}
            },
            "geometry": {
                "type": "Polygon",
                "coordinates": [
                    [[9.51, 47.14], [9.512, 47.14], [9.512, 47.142], [9.51, 47.142], [9.51, 47.14]],
                    [[9.5105, 47.1405], [9.5115, 47.1405], [9.5115, 47.1415], [9.5105, 47.1415], [9.5105, 47.1405]]
                ]
            }
        }));
        let (recs, bh) = process_feature_blob("way/1", &building, &config, layer_mask, &mask).unwrap();
        assert_eq!(bh.unwrap().height, 18.0);
        // Building minZoom is 13 -> appears at z13 and z14, never z12
        assert!(recs.iter().all(|(k, _)| k.z >= 13 && k.layer == 2));
        assert!(recs.iter().any(|(k, _)| k.z == 13));
        assert!(recs.iter().any(|(k, _)| k.z == 14));

        // Verify TIL2 encoding layout & ring winding (outer > 0, hole < 0 in screen coords)
        let (k, r) = recs.into_iter().find(|(k, _)| k.z == 14).unwrap();
        let (key_str, til2, count) = assemble_til2(k, vec![r]).unwrap();
        assert!(key_str.starts_with("tile/buildings/14/"));
        assert_eq!(count, 1);
        assert_eq!(&til2[0..4], b"TIL2");
        assert_eq!(u32::from_le_bytes(til2[4..8].try_into().unwrap()), 1);
        assert_eq!(til2[8], 2); // class 2
        assert_eq!(til2[9], 3); // polygon
        assert_eq!(u16::from_le_bytes(til2[10..12].try_into().unwrap()), 2); // outer + hole
        assert_eq!(f32::from_le_bytes(til2[12..16].try_into().unwrap()), 18.0);
        assert_eq!(f32::from_le_bytes(til2[16..20].try_into().unwrap()), 0.0);
        assert_eq!(til2[20], 1);

        // Peak point feature
        let peak = gzip_json(&serde_json::json!({
            "type": "Feature",
            "properties": {"id": "node/1", "class": 7, "name": "Test Peak", "elevation": 1800.0},
            "geometry": {"type": "Point", "coordinates": [9.55, 47.15]}
        }));
        let (peak_recs, _) = process_feature_blob("node/1", &peak, &config, layer_mask, &mask).unwrap();
        assert_eq!(peak_recs.len(), 3); // z12, z13, z14
        assert!(peak_recs.iter().all(|(k, _)| k.layer == 5));
    }

    #[test]
    fn coarse_last_zoom_applies_same_simplification_as_intermediate_zoom() {
        let mut ring = Vec::new();
        let corners = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for i in 0..4 {
            let a = corners[i];
            let b = corners[(i + 1) % 4];
            for j in 0..500 {
                let t = j as f64 / 500.0;
                ring.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
        }
        ring.push(corners[0]);
        let feat = gzip_json(&serde_json::json!({
            "type": "Feature",
            "properties": {"id": "way/1", "class": 1, "tags": {"natural": "water"}},
            "geometry": {"type": "Polygon", "coordinates": [ring]}
        }));
        let make_cfg = |max_zoom| TilerConfig {
            polygon: vec![[-2.0, -2.0], [2.0, -2.0], [2.0, 2.0], [-2.0, 2.0]],
            min_zoom: 6,
            max_zoom,
            layers: vec!["water".into()],
            workers: 1,
            start_cursor: 0,
            mode: "stream".into(),
            scratch_dir: None,
            count_building_heights: false,
        };
        let cfg6 = make_cfg(6);
        let cfg7 = make_cfg(7);
        let m6 = SelectionMask::new(cfg6.polygon.clone());
        let m7 = SelectionMask::new(cfg7.polygon.clone());
        let (r6, _) = process_feature_blob("way/1", &feat, &cfg6, 0b10, &m6).unwrap();
        let (r7, _) = process_feature_blob("way/1", &feat, &cfg7, 0b10, &m7).unwrap();
        let z6_from_6: Vec<_> = r6.iter().filter(|(k, _)| k.z == 6).map(|(k, r)| (*k, r.bytes.clone())).collect();
        let z6_from_7: Vec<_> = r7.iter().filter(|(k, _)| k.z == 6).map(|(k, r)| (*k, r.bytes.clone())).collect();
        assert!(!z6_from_6.is_empty());
        assert_eq!(z6_from_6, z6_from_7);
        let pts: u32 = r6.iter().map(|(_, r)| r.points).sum();
        assert!(pts < 100, "expected simplified polygon <100 pts, got {pts}");
    }

    #[test]
    fn external_spill_runs_roundtrip_sorted_by_tile_key() {
        let dir = tempfile::tempdir().unwrap();
        let k1 = TileKey { layer: 0, z: 12, x: 100, y: 200 };
        let k2 = TileKey { layer: 2, z: 13, x: 200, y: 400 };
        let mut map = HashMap::new();
        map.insert(
            k2,
            vec![EncodedRecord { class: 2, points: 5, bytes: vec![2, 3, 1, 0, 9] }],
        );
        map.insert(
            k1,
            vec![EncodedRecord { class: 0, points: 4, bytes: vec![0, 3, 1, 0] }],
        );
        let (run, count) = write_spill_run(dir.path(), 0, &mut map).unwrap();
        assert_eq!(count, 2);
        assert!(map.is_empty());
        let mut reader = BufReader::new(File::open(&run).unwrap());
        let first = read_spill_item(&mut reader).unwrap().unwrap();
        let second = read_spill_item(&mut reader).unwrap().unwrap();
        assert!(read_spill_item(&mut reader).unwrap().is_none());
        assert_eq!(first.0, k1);
        assert_eq!(first.1.bytes, vec![0, 3, 1, 0]);
        assert_eq!(second.0, k2);
        assert_eq!(second.1.bytes, vec![2, 3, 1, 0, 9]);
    }

    #[test]
    fn display_output_sliding_credit_window_bounds_pending_and_drains_acks() {
        let mut wire = Vec::new();
        let acks = std::io::Cursor::new(vec![1u8; 8]);
        let mut out = DisplayOutput::with_limits(&mut wire, Some(acks), 64, 2).unwrap();
        out.tile("tile/land/10/1/1", &[0u8; 24]).unwrap(); // 8+16+24 = 48 <= 64
        out.tile("tile/land/10/1/2", &[0u8; 24]).unwrap(); // triggers checkpoint #1, pending = 48
        out.tile("tile/land/10/1/3", &[0u8; 24]).unwrap(); // triggers checkpoint #2 + reads ack #1
        out.finish(b"{}").unwrap(); // triggers checkpoint #3 + drains remaining acks

        // Parse back all frames on wire to confirm exact protocol -> tile -> ack -> ... -> metadata order
        let mut pos = 0usize;
        let mut keys = Vec::new();
        while pos < wire.len() {
            let kl = u32::from_le_bytes(wire[pos..pos + 4].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(wire[pos + 4..pos + 8].try_into().unwrap()) as usize;
            pos += 8;
            let key = std::str::from_utf8(&wire[pos..pos + kl]).unwrap().to_owned();
            pos += kl + len;
            keys.push(key);
        }
        assert_eq!(
            keys,
            vec![
                "protocol",
                "tile/land/10/1/1",
                "ack",
                "tile/land/10/1/2",
                "ack",
                "tile/land/10/1/3",
                "ack",
                "metadata",
            ]
        );
    }

    #[test]
    fn display_output_standalone_mode_omits_protocol_and_ack_frames() {
        let mut wire = Vec::new();
        let out = DisplayOutput::new(&mut wire, None::<std::io::Empty>).unwrap();
        let mut out = out;
        out.tile("tile/land/10/1/1", b"TIL2\x00\x00\x00\x00").unwrap();
        out.finish(b"{}").unwrap();

        let mut pos = 0usize;
        let mut keys = Vec::new();
        while pos < wire.len() {
            let kl = u32::from_le_bytes(wire[pos..pos + 4].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(wire[pos + 4..pos + 8].try_into().unwrap()) as usize;
            pos += 8;
            let key = std::str::from_utf8(&wire[pos..pos + kl]).unwrap().to_owned();
            pos += kl + len;
            keys.push(key);
        }
        assert_eq!(keys, vec!["tile/land/10/1/1", "metadata"]);
    }
}
