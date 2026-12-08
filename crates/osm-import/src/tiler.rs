//! Native multi-threaded vector tile slicer, Douglas-Peucker simplifier, layer splitter,
//! building height aggregator, and `TIL2` / `TIL3` + `TPK1` + `zstd` binary encoder.
//! Keeps exact binary compatibility with `docs/FORMAT-V4.md`, `crates/renderer`, and `packages/format/src/tiles.ts`.
use crate::til3::{
    self, Til3BuildingHeight, Til3DisplayMeta, CLASS_BUILDINGS, CLASS_LAND, CLASS_PEAKS,
    CLASS_WATER, ELE_UNKNOWN, MAX_TILE_FEATURES, MAX_TILE_POINTS, MAX_TILE_STRINGS,
    TIL3_FLAG_HAS_ELEVATION_I16, TIL3_FLAG_HAS_STRINGS, TIL3_MAGIC,
};
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    cmp::Reverse,
    collections::{BTreeSet, BinaryHeap, HashMap},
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
const SPILL_MEMORY_BUDGET: usize = 128 * 1024 * 1024;
const CURSOR_STRIDE: u64 = 1u64 << 32;
pub const ZST1_ENVELOPE_MAGIC: &[u8; 4] = b"ZST1";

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
    /// `"til3"` (v4 default in stream mode) or `"til2"` (default in batches mode).
    #[serde(default)]
    pub tile_format: Option<String>,
    /// Minimum zoom at which `TPK1` tile-packs are emitted (defaults to `14` for TIL3 stream mode).
    #[serde(default)]
    pub tile_pack_min_zoom: Option<u8>,
    /// `TPK1` pack dimension (`4`, `8`, or `0` to disable; defaults to `4` for TIL3 stream mode).
    #[serde(default)]
    pub tile_pack_size: Option<u8>,
    /// Output block compression: `"zstd"` (level 6 deterministic, default for TIL3 stream) or `"none"`.
    #[serde(default)]
    pub compress: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OutputFormat {
    til3: bool,
    pack_min_zoom: u8,
    pack_size: u8,
    compress_zstd: bool,
}

impl OutputFormat {
    fn from_config(config: &TilerConfig) -> Result<Self, Error> {
        let batch_mode = config.mode == "batches";
        let til3 = match config.tile_format.as_deref() {
            Some("til3") => true,
            Some("til2") => false,
            None => !batch_mode,
            Some(other) => return Err(format!("Unsupported tileFormat: {other}").into()),
        };
        let pack_size = match config.tile_pack_size {
            Some(0) => 0,
            Some(4) => 4,
            Some(8) => 8,
            None => {
                if til3 && !batch_mode {
                    4
                } else {
                    0
                }
            }
            Some(other) => {
                return Err(format!("Unsupported tilePackSize: {other} (expected 0, 4, or 8)").into())
            }
        };
        if pack_size > 0 && (batch_mode || !til3) {
            return Err("TPK1 tile packing requires stream mode with tileFormat=til3".into());
        }
        let pack_min_zoom = if pack_size > 0 {
            config.tile_pack_min_zoom.unwrap_or(14)
        } else {
            u8::MAX
        };
        let compress_zstd = match config.compress.as_deref() {
            Some("zstd") => true,
            Some("none") => false,
            None => til3 && !batch_mode,
            Some(other) => return Err(format!("Unsupported compress mode: {other}").into()),
        };
        if compress_zstd && batch_mode {
            return Err("Batch spool mode does not support pre-compressed zstd output".into());
        }
        Ok(Self {
            til3,
            pack_min_zoom,
            pack_size,
            compress_zstd,
        })
    }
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

impl TileKey {
    /// Pack-contiguous ordering: when `TPK1` packing is active at `z >= pack_min_zoom`,
    /// groups tiles by `(layer, z, px, py)` in exact row-major `(dy, dx)` order so both
    /// in-memory and multi-GB external spill merge-sorts stream packs with O(1) pack memory.
    #[inline]
    fn sort_key(&self, pack_min_zoom: u8, pack_size: u8) -> (u8, u8, u32, u32, u8, u8) {
        if pack_size > 0 && self.z >= pack_min_zoom {
            let s = pack_size as u32;
            (
                self.layer,
                self.z,
                self.x / s,
                self.y / s,
                (self.y % s) as u8,
                (self.x % s) as u8,
            )
        } else {
            (self.layer, self.z, self.x, self.y, 0, 0)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Til3Record {
    osm_id: i64,
    osm_kind: u8,
    layer_class: u8,
    subclass: u8,
    geometry: u8,
    attr_flags: u16,
    z_layer: i8,
    grade_rank: u8,
    part_count: u16,
    building: Option<Til3BuildingHeight>,
    ele_m: Option<i16>,
    name: Option<String>,
    ref_str: Option<String>,
    points: u32,
    /// Pre-encoded zigzag LEB128 parts bytes (`repeat part_count { point_count, first_x, first_y, deltas }`).
    parts_bytes: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum EncodedRecord {
    Til2 {
        class: u8,
        points: u32,
        bytes: Vec<u8>,
    },
    Til3(Til3Record),
}

impl EncodedRecord {
    fn mem_bytes(&self) -> usize {
        match self {
            EncodedRecord::Til2 { bytes, .. } => bytes.len() + 32,
            EncodedRecord::Til3(r) => {
                64 + r.parts_bytes.len()
                    + r.name.as_ref().map_or(0, String::len)
                    + r.ref_str.as_ref().map_or(0, String::len)
            }
        }
    }
}

fn quantize_geom_parts(
    compact: bool,
    geom: &ProjectedGeom,
    z: u8,
    tx: u32,
    ty: u32,
    sq_tol: f64,
) -> Option<(Vec<Vec<[u16; 2]>>, u32)> {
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
    Some((parts, total_points as u32))
}

#[derive(Clone)]
enum FeatureMeta {
    Til2 {
        cls: u8,
        kind: u8,
        height: Option<BuildingHeight>,
    },
    Til3 {
        meta: Til3DisplayMeta,
        kind: u8,
        building: Option<Til3BuildingHeight>,
    },
}

fn encode_tile_record(
    fmeta: &FeatureMeta,
    geom: &ProjectedGeom,
    z: u8,
    tx: u32,
    ty: u32,
    sq_tol: f64,
) -> Option<EncodedRecord> {
    match fmeta {
        FeatureMeta::Til2 { cls, kind, height } => {
            let compact = z < 13 && (*cls == 0 || *cls == 1);
            let (parts, total_points) = quantize_geom_parts(compact, geom, z, tx, ty, sq_tol)?;
            let capacity = 4
                + if *cls == 2 { 9 } else { 0 }
                + parts.iter().map(|p| 4 + p.len() * 4).sum::<usize>();
            let mut bytes = Vec::with_capacity(capacity);
            bytes.push(*cls);
            bytes.push(*kind);
            bytes.extend_from_slice(&(parts.len() as u16).to_le_bytes());
            if *cls == 2 {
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
            Some(EncodedRecord::Til2 {
                class: *cls,
                points: total_points,
                bytes,
            })
        }
        FeatureMeta::Til3 {
            meta,
            kind,
            building,
        } => {
            let compact = z < 13 && (meta.layer_class == CLASS_LAND || meta.layer_class == CLASS_WATER);
            let (parts, total_points) = quantize_geom_parts(compact, geom, z, tx, ty, sq_tol)?;
            let est_cap = parts.len() * 8 + (total_points as usize) * 3;
            let mut parts_bytes = Vec::with_capacity(est_cap);
            for part in &parts {
                parts_bytes.extend_from_slice(&(part.len() as u32).to_le_bytes());
                let x0 = part[0][0].min(TILE_EXTENT_U16);
                let y0 = part[0][1].min(TILE_EXTENT_U16);
                parts_bytes.extend_from_slice(&x0.to_le_bytes());
                parts_bytes.extend_from_slice(&y0.to_le_bytes());
                let mut prev_x = x0 as i32;
                let mut prev_y = y0 as i32;
                for &[rx, ry] in &part[1..] {
                    let x = rx.min(TILE_EXTENT_U16) as i32;
                    let y = ry.min(TILE_EXTENT_U16) as i32;
                    til3::write_uleb128(&mut parts_bytes, til3::zigzag_encode(x - prev_x));
                    til3::write_uleb128(&mut parts_bytes, til3::zigzag_encode(y - prev_y));
                    prev_x = x;
                    prev_y = y;
                }
            }
            Some(EncodedRecord::Til3(Til3Record {
                osm_id: meta.osm_id,
                osm_kind: meta.osm_kind,
                layer_class: meta.layer_class,
                subclass: meta.subclass,
                geometry: *kind,
                attr_flags: meta.attr_flags,
                z_layer: meta.z_layer,
                grade_rank: meta.grade_rank,
                part_count: parts.len() as u16,
                building: *building,
                ele_m: meta.ele_m,
                name: meta.name.clone(),
                ref_str: meta.ref_str.clone(),
                points: total_points,
                parts_bytes,
            }))
        }
    }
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
    fmeta: &FeatureMeta,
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
        if let Some(rec) = encode_tile_record(fmeta, geom, z, tx, ty, sq_tol) {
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
                        &g, b, child_z, left_x, top_y, lo, hi, eff_max_zoom, layer, fmeta, mask,
                        out,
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
                        &g, b, child_z, left_x, bot_y, lo, hi, eff_max_zoom, layer, fmeta, mask,
                        out,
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
                        &g, b, child_z, right_x, top_y, lo, hi, eff_max_zoom, layer, fmeta, mask,
                        out,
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
                        &g, b, child_z, right_x, bot_y, lo, hi, eff_max_zoom, layer, fmeta, mask,
                        out,
                    );
                }
            }
        }
    }
}

fn inflate_bounded(compressed: &[u8], id: &str) -> Result<Vec<u8>, String> {
    til3::decompress_auto_bounded(compressed, MAX_SOURCE_BYTES)
        .map_err(|e| format!("Cannot decode display geometry {id} (128 MiB source limit): {e}"))
}

fn process_feature_blob(
    id: &str,
    compressed: &[u8],
    config: &TilerConfig,
    format: OutputFormat,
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
    let tags = props.and_then(|p| p.get("tags")).and_then(Value::as_object);
    let height = if cls == 2 {
        Some(building_height(tags))
    } else {
        None
    };

    let Some(geom_val) = feature.get("geometry") else {
        return Ok((Vec::new(), height));
    };

    let (layer, min_z, til3_meta) = if format.til3 {
        let is_polygon = matches!(
            geom_val.get("type").and_then(Value::as_str),
            Some("Polygon" | "MultiPolygon")
        );
        let meta = props
            .and_then(|p| p.get("til3"))
            .filter(|v| !v.is_null())
            .and_then(|v| serde_json::from_value::<Til3DisplayMeta>(v.clone()).ok())
            .or_else(|| {
                let fallback_name = props.and_then(|p| p.get("name")).and_then(Value::as_str);
                let fallback_ele = props
                    .and_then(|p| p.get("elevation"))
                    .and_then(Value::as_f64);
                til3::classify_json_tags(cls, is_polygon, id, fallback_name, fallback_ele, tags)
            });
        let Some(mut meta) = meta else {
            return Ok((Vec::new(), height));
        };
        meta.attr_flags &= til3::ATTR_VALID_MASK;
        meta.z_layer = meta.z_layer.clamp(-5, 5);
        meta.ele_m = meta.ele_m.filter(|&e| e != ELE_UNKNOWN);
        meta.name = meta.name.and_then(|s| {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                let mut end = trimmed.len().min(til3::MAX_STRING_BYTES);
                while end > 0 && !trimmed.is_char_boundary(end) {
                    end -= 1;
                }
                (end > 0).then(|| trimmed[..end].to_owned())
            }
        });
        meta.ref_str = meta.ref_str.and_then(|s| {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                let mut end = trimmed.len().min(til3::MAX_STRING_BYTES);
                while end > 0 && !trimmed.is_char_boundary(end) {
                    end -= 1;
                }
                (end > 0).then(|| trimmed[..end].to_owned())
            }
        });
        let Some(layer) = til3::til3_layer_index(meta.layer_class) else {
            return Ok((Vec::new(), height));
        };
        let min_z = til3::til3_display_min_zoom(meta.layer_class, meta.subclass);
        (layer, min_z, Some(meta))
    } else {
        let Some(layer) = layer_index_for_class(cls) else {
            return Ok((Vec::new(), height));
        };
        let min_z = display_min_zoom(cls, tags);
        (layer, min_z, None)
    };

    if (layer_mask & (1 << layer)) == 0 {
        return Ok((Vec::new(), None));
    }

    let lo = config.min_zoom.max(min_z);
    let hi = config.max_zoom;
    if lo > hi {
        return Ok((Vec::new(), height));
    }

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

    let fmeta = if let Some(meta) = til3_meta {
        let building = if meta.layer_class == CLASS_BUILDINGS {
            let bh = height.unwrap_or(BuildingHeight {
                height: -1.0,
                min_height: 0.0,
                source: 0,
            });
            Some(Til3BuildingHeight::from_meters(
                bh.height,
                bh.min_height,
                bh.source,
            ))
        } else {
            None
        };
        FeatureMeta::Til3 {
            meta,
            kind,
            building,
        }
    } else {
        FeatureMeta::Til2 { cls, kind, height }
    };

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
        &fmeta,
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

const COARSE_GENERALIZE_MAX_ZOOM: u8 = 12;
const COARSE_GENERALIZE_TARGET_POINTS: u64 = 2_400_000;

fn encode_til3_parts(parts: &[Vec<[u16; 2]>]) -> (Vec<u8>, u16, u32) {
    let total_points: u32 = parts.iter().map(|p| p.len() as u32).sum();
    let est_cap = parts.len() * 8 + (total_points as usize) * 3;
    let mut parts_bytes = Vec::with_capacity(est_cap);
    for part in parts {
        parts_bytes.extend_from_slice(&(part.len() as u32).to_le_bytes());
        if part.is_empty() {
            continue;
        }
        let x0 = part[0][0].min(TILE_EXTENT_U16);
        let y0 = part[0][1].min(TILE_EXTENT_U16);
        parts_bytes.extend_from_slice(&x0.to_le_bytes());
        parts_bytes.extend_from_slice(&y0.to_le_bytes());
        let mut prev_x = x0 as i32;
        let mut prev_y = y0 as i32;
        for &[rx, ry] in &part[1..] {
            let x = rx.min(TILE_EXTENT_U16) as i32;
            let y = ry.min(TILE_EXTENT_U16) as i32;
            til3::write_uleb128(&mut parts_bytes, til3::zigzag_encode(x - prev_x));
            til3::write_uleb128(&mut parts_bytes, til3::zigzag_encode(y - prev_y));
            prev_x = x;
            prev_y = y;
        }
    }
    (parts_bytes, parts.len() as u16, total_points)
}

fn decode_til3_parts(bytes: &[u8], part_count: u16) -> Result<Vec<Vec<[u16; 2]>>, Error> {
    let mut pos = 0usize;
    let mut parts = Vec::with_capacity(part_count as usize);
    for _ in 0..part_count {
        if pos + 4 > bytes.len() {
            return Err("Truncated TIL3 part point count".into());
        }
        let n = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        if n == 0 {
            parts.push(Vec::new());
            continue;
        }
        if pos + 4 > bytes.len() {
            return Err("Truncated TIL3 part origin point".into());
        }
        let x0 = u16::from_le_bytes(bytes[pos..pos + 2].try_into().unwrap());
        let y0 = u16::from_le_bytes(bytes[pos + 2..pos + 4].try_into().unwrap());
        pos += 4;
        let mut pts = Vec::with_capacity(n);
        pts.push([x0, y0]);
        let mut prev_x = x0 as i32;
        let mut prev_y = y0 as i32;
        for _ in 1..n {
            let dx = til3::zigzag_decode(til3::read_uleb128(bytes, &mut pos)?);
            let dy = til3::zigzag_decode(til3::read_uleb128(bytes, &mut pos)?);
            prev_x += dx;
            prev_y += dy;
            pts.push([
                prev_x.clamp(0, TILE_EXTENT_U16 as i32) as u16,
                prev_y.clamp(0, TILE_EXTENT_U16 as i32) as u16,
            ]);
        }
        parts.push(pts);
    }
    Ok(parts)
}

fn decode_til2_parts(bytes: &[u8]) -> Result<(Vec<u8>, u8, Vec<Vec<[u16; 2]>>), Error> {
    if bytes.len() < 4 {
        return Err("Truncated TIL2 record header".into());
    }
    let cls = bytes[0];
    let kind = bytes[1];
    let part_count = u16::from_le_bytes(bytes[2..4].try_into().unwrap()) as usize;
    let header_len = if cls == 2 { 13 } else { 4 };
    if bytes.len() < header_len {
        return Err("Truncated TIL2 building height header".into());
    }
    let prefix = bytes[..header_len].to_vec();
    let mut pos = header_len;
    let mut parts = Vec::with_capacity(part_count);
    for _ in 0..part_count {
        if pos + 4 > bytes.len() {
            return Err("Truncated TIL2 part count".into());
        }
        let n = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        let needed = n.checked_mul(4).ok_or("TIL2 part size overflow")?;
        if pos + needed > bytes.len() {
            return Err("Truncated TIL2 part coordinates".into());
        }
        let mut pts = Vec::with_capacity(n);
        for _ in 0..n {
            let x = u16::from_le_bytes(bytes[pos..pos + 2].try_into().unwrap());
            let y = u16::from_le_bytes(bytes[pos + 2..pos + 4].try_into().unwrap());
            pos += 4;
            pts.push([x, y]);
        }
        parts.push(pts);
    }
    Ok((prefix, kind, parts))
}

fn encode_til2_parts(prefix: &[u8], parts: &[Vec<[u16; 2]>]) -> (Vec<u8>, u32) {
    let total_points: u32 = parts.iter().map(|p| p.len() as u32).sum();
    let capacity = prefix.len() + parts.iter().map(|p| 4 + p.len() * 4).sum::<usize>();
    let mut out = Vec::with_capacity(capacity);
    out.extend_from_slice(prefix);
    let pc = (parts.len() as u16).to_le_bytes();
    out[2] = pc[0];
    out[3] = pc[1];
    for part in parts {
        out.extend_from_slice(&(part.len() as u32).to_le_bytes());
        for &[px, py] in part {
            out.extend_from_slice(&px.min(TILE_EXTENT_U16).to_le_bytes());
            out.extend_from_slice(&py.min(TILE_EXTENT_U16).to_le_bytes());
        }
    }
    (out, total_points)
}

fn simplify_tile_line(pts: &[[u16; 2]], sq_tol: f64) -> Vec<[u16; 2]> {
    let n = pts.len();
    if n < 2 {
        return Vec::new();
    }
    if sq_tol <= 0.0 || n == 2 {
        return pts.to_vec();
    }
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    let mut stack = vec![(0usize, n - 1)];
    while let Some((first, last)) = stack.pop() {
        let a = [pts[first][0] as f64, pts[first][1] as f64];
        let b = [pts[last][0] as f64, pts[last][1] as f64];
        let mut max_sq = 0.0;
        let mut idx = 0usize;
        for (i, pt) in pts.iter().enumerate().take(last).skip(first + 1) {
            let d = sq_seg_dist([pt[0] as f64, pt[1] as f64], a, b);
            if d > max_sq {
                max_sq = d;
                idx = i;
            }
        }
        if max_sq > sq_tol {
            keep[idx] = true;
            if idx - first > 1 {
                stack.push((first, idx));
            }
            if last - idx > 1 {
                stack.push((idx, last));
            }
        }
    }
    let mut out = Vec::with_capacity(n);
    for (i, &p) in pts.iter().enumerate() {
        if keep[i] && out.last() != Some(&p) {
            out.push(p);
        }
    }
    out
}

fn simplify_tile_ring(ring: &[[u16; 2]], sq_tol: f64, want_positive: bool) -> Vec<[u16; 2]> {
    if ring.len() < 4 {
        return Vec::new();
    }
    let mut out = simplify_tile_line(ring, sq_tol);
    if out.len() < 3 {
        return Vec::new();
    }
    if out.first() != out.last() {
        out.push(out[0]);
    }
    if out.len() < 4 {
        return Vec::new();
    }
    let area2 = ring_twice_area_i64(&out);
    if area2 == 0 {
        return Vec::new();
    }
    if (area2 > 0) != want_positive {
        out.reverse();
    }
    out
}

fn feature_prominence(geometry: u8, parts: &[Vec<[u16; 2]>]) -> i64 {
    match geometry {
        3 => parts
            .iter()
            .map(|r| ring_twice_area_i64(r).max(0))
            .sum::<i64>(),
        2 => {
            let mut span = 0i64;
            for l in parts {
                for seg in l.windows(2) {
                    let dx = seg[1][0] as i64 - seg[0][0] as i64;
                    let dy = seg[1][1] as i64 - seg[0][1] as i64;
                    span = span.saturating_add(dx * dx + dy * dy);
                }
            }
            span.max(1)
        }
        _ => 1,
    }
}

struct CoarseWorkItem {
    orig_idx: usize,
    geometry: u8,
    parts: Vec<Vec<[u16; 2]>>,
    points: u32,
    prominence: i64,
    modified: bool,
    alive: bool,
}

fn apply_coarse_step(
    items: &mut [CoarseWorkItem],
    min_hole_area2: i64,
    sq_tol: f64,
    min_ext_area2: i64,
) -> (u64, usize) {
    let mut total_points = 0u64;
    let mut active_features = 0usize;
    for item in items.iter_mut() {
        if !item.alive {
            continue;
        }
        let mut changed = false;
        if item.geometry == 3 {
            let mut next_parts: Vec<Vec<[u16; 2]>> = Vec::with_capacity(item.parts.len());
            let mut keep_exterior = false;
            for ring in &item.parts {
                let area2 = ring_twice_area_i64(ring);
                if area2 > 0 {
                    if area2 < min_ext_area2 {
                        keep_exterior = false;
                        changed = true;
                        continue;
                    }
                    let simplified = if sq_tol > 0.0 {
                        simplify_tile_ring(ring, sq_tol, true)
                    } else {
                        ring.clone()
                    };
                    if simplified.is_empty() || ring_twice_area_i64(&simplified) < min_ext_area2 {
                        keep_exterior = false;
                        changed = true;
                        continue;
                    }
                    if simplified.len() != ring.len() {
                        changed = true;
                    }
                    keep_exterior = true;
                    next_parts.push(simplified);
                } else if area2 < 0 {
                    if !keep_exterior || (-area2) < min_hole_area2 {
                        changed = true;
                        continue;
                    }
                    let simplified = if sq_tol > 0.0 {
                        simplify_tile_ring(ring, sq_tol, false)
                    } else {
                        ring.clone()
                    };
                    if simplified.is_empty() || (-ring_twice_area_i64(&simplified)) < min_hole_area2 {
                        changed = true;
                        continue;
                    }
                    if simplified.len() != ring.len() {
                        changed = true;
                    }
                    next_parts.push(simplified);
                } else {
                    changed = true;
                }
            }
            if next_parts.is_empty() {
                item.alive = false;
                item.parts.clear();
                item.points = 0;
                item.prominence = 0;
                item.modified = true;
                continue;
            }
            if changed {
                item.points = next_parts.iter().map(|p| p.len() as u32).sum();
                item.prominence = feature_prominence(3, &next_parts);
                item.parts = next_parts;
                item.modified = true;
            }
        } else if item.geometry == 2 && sq_tol > 0.0 {
            let mut next_parts: Vec<Vec<[u16; 2]>> = Vec::with_capacity(item.parts.len());
            for line in &item.parts {
                let simplified = simplify_tile_line(line, sq_tol);
                if simplified.len() >= 2 {
                    if simplified.len() != line.len() {
                        changed = true;
                    }
                    next_parts.push(simplified);
                } else {
                    changed = true;
                }
            }
            if next_parts.is_empty() {
                item.alive = false;
                item.parts.clear();
                item.points = 0;
                item.prominence = 0;
                item.modified = true;
                continue;
            }
            if changed {
                item.points = next_parts.iter().map(|p| p.len() as u32).sum();
                item.prominence = feature_prominence(2, &next_parts);
                item.parts = next_parts;
                item.modified = true;
            }
        }
        total_points += item.points as u64;
        active_features += 1;
    }
    (total_points, active_features)
}

/// Deterministic multi-stage generalization for crowded coarse tiles (`z < 13`).
/// Order is visually gentle first (sub-pixel holes -> sub-pixel DP -> coarser holes/DP ->
/// smallest-area exteriors -> prominence-ranked hard cap) and strictly deterministic.
fn generalize_coarse_items(items: &mut [CoarseWorkItem]) -> (u64, usize) {
    // Progressive schedule: (min_hole_area2, tile_unit_tol, min_ext_area2).
    // On a 512px tile (extent 4096), 8 tile units = 1 px; twice-area 128 = 1 px^2.
    const SCHEDULE: &[(i64, f64, i64)] = &[
        // 1. Drop sub-pixel & tiny interior holes (exteriors untouched)
        (128, 0.0, 1),
        (512, 0.0, 1),
        // 2. Sub-pixel vertex simplification (0.25px, 0.5px) keeping major holes intact
        (512, 2.0, 1),
        (512, 4.0, 1),
        // 3. Drop remaining small/medium holes and apply 1px..8px simplification
        (2048, 4.0, 1),
        (8192, 8.0, 1),
        (i64::MAX, 8.0, 1),
        (i64::MAX, 16.0, 1),
        (i64::MAX, 32.0, 1),
        (i64::MAX, 64.0, 1),
        // 4. Prune smallest polygon exteriors progressively (2px^2 -> 512px^2)
        (i64::MAX, 64.0, 256),
        (i64::MAX, 64.0, 512),
        (i64::MAX, 64.0, 1024),
        (i64::MAX, 64.0, 2048),
        (i64::MAX, 64.0, 4096),
        (i64::MAX, 64.0, 8192),
        (i64::MAX, 64.0, 16384),
        (i64::MAX, 64.0, 32768),
        (i64::MAX, 64.0, 65536),
    ];

    let mut total_points: u64 = items.iter().filter(|i| i.alive).map(|i| i.points as u64).sum();
    let mut active_features: usize = items.iter().filter(|i| i.alive).count();

    for &(min_hole, tol, min_ext) in SCHEDULE {
        if total_points <= COARSE_GENERALIZE_TARGET_POINTS
            && active_features <= MAX_TILE_FEATURES
        {
            break;
        }
        let (pts, feats) = apply_coarse_step(items, min_hole, tol * tol, min_ext);
        total_points = pts;
        active_features = feats;
    }

    // 5. Final deterministic hard-cap fallback: keep visually largest features within decoder limits.
    if total_points > MAX_TILE_POINTS as u64 || active_features > MAX_TILE_FEATURES {
        let mut order: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, item)| item.alive)
            .map(|(i, _)| i)
            .collect();
        order.sort_by(|&a, &b| {
            items[b]
                .prominence
                .cmp(&items[a].prominence)
                .then_with(|| items[a].orig_idx.cmp(&items[b].orig_idx))
        });
        let mut kept_points = 0u64;
        let mut kept_features = 0usize;
        let mut keep_mask = vec![false; items.len()];
        for idx in order {
            let pts = items[idx].points as u64;
            if kept_features < MAX_TILE_FEATURES
                && kept_points + pts <= MAX_TILE_POINTS as u64
            {
                keep_mask[idx] = true;
                kept_points += pts;
                kept_features += 1;
            }
        }
        for (i, item) in items.iter_mut().enumerate() {
            if item.alive && !keep_mask[i] {
                item.alive = false;
                item.parts.clear();
                item.points = 0;
                item.modified = true;
            }
        }
        total_points = kept_points;
        active_features = kept_features;
    }

    (total_points, active_features)
}

fn sort_til3_records(recs: &mut [Til3Record]) {
    // Strict canonical sorting (§6.2): primary (layer_class, subclass, osm_id), deterministic tie-break.
    recs.sort_by(|a, b| {
        (a.layer_class, a.subclass, a.osm_id, a.osm_kind)
            .cmp(&(b.layer_class, b.subclass, b.osm_id, b.osm_kind))
            .then_with(|| {
                (a.geometry, a.attr_flags, a.z_layer, a.grade_rank)
                    .cmp(&(b.geometry, b.attr_flags, b.z_layer, b.grade_rank))
            })
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.ref_str.cmp(&b.ref_str))
            .then_with(|| a.building.cmp(&b.building))
            .then_with(|| a.ele_m.cmp(&b.ele_m))
            .then_with(|| a.parts_bytes.cmp(&b.parts_bytes))
    });
}

fn generalize_coarse_til3(
    key_str: &str,
    recs: &mut Vec<Til3Record>,
) -> Result<(), Error> {
    sort_til3_records(recs);
    let orig_points: u64 = recs.iter().map(|r| r.points as u64).sum();
    let orig_features = recs.len();

    let mut items = Vec::with_capacity(recs.len());
    for (idx, r) in recs.iter().enumerate() {
        let parts = decode_til3_parts(&r.parts_bytes, r.part_count)?;
        let prominence = feature_prominence(r.geometry, &parts);
        items.push(CoarseWorkItem {
            orig_idx: idx,
            geometry: r.geometry,
            parts,
            points: r.points,
            prominence,
            modified: false,
            alive: true,
        });
    }

    let (new_points, new_features) = generalize_coarse_items(&mut items);

    let mut next_recs = Vec::with_capacity(new_features);
    for (mut rec, item) in recs.drain(..).zip(items.into_iter()) {
        if !item.alive {
            continue;
        }
        if item.modified {
            let (parts_bytes, part_count, points) = encode_til3_parts(&item.parts);
            rec.parts_bytes = parts_bytes;
            rec.part_count = part_count;
            rec.points = points;
        }
        next_recs.push(rec);
    }
    *recs = next_recs;
    eprintln!(
        "Generalized crowded display tile {key_str}: {orig_points} -> {new_points} pts, {orig_features} -> {new_features} features"
    );
    Ok(())
}

fn generalize_coarse_til2(
    key_str: &str,
    til2_recs: &mut Vec<(u8, u32, Vec<u8>)>,
) -> Result<(), Error> {
    til2_recs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));
    let orig_points: u64 = til2_recs.iter().map(|r| r.1 as u64).sum();
    let orig_features = til2_recs.len();

    let mut prefixes = Vec::with_capacity(til2_recs.len());
    let mut items = Vec::with_capacity(til2_recs.len());
    for (idx, (_, points, bytes)) in til2_recs.iter().enumerate() {
        let (prefix, kind, parts) = decode_til2_parts(bytes)?;
        let prominence = feature_prominence(kind, &parts);
        prefixes.push(prefix);
        items.push(CoarseWorkItem {
            orig_idx: idx,
            geometry: kind,
            parts,
            points: *points,
            prominence,
            modified: false,
            alive: true,
        });
    }

    let (new_points, new_features) = generalize_coarse_items(&mut items);

    let mut next_recs = Vec::with_capacity(new_features);
    for ((cls, orig_pts, orig_bytes), (prefix, item)) in
        til2_recs.drain(..).zip(prefixes.into_iter().zip(items.into_iter()))
    {
        if !item.alive {
            continue;
        }
        if item.modified {
            let (bytes, pts) = encode_til2_parts(&prefix, &item.parts);
            next_recs.push((cls, pts, bytes));
        } else {
            next_recs.push((cls, orig_pts, orig_bytes));
        }
    }
    *til2_recs = next_recs;
    eprintln!(
        "Generalized crowded display tile {key_str}: {orig_points} -> {new_points} pts, {orig_features} -> {new_features} features"
    );
    Ok(())
}

fn assemble_til2(
    key: TileKey,
    records: Vec<EncodedRecord>,
) -> Result<(String, Vec<u8>, u64), Error> {
    let mut til2_recs: Vec<(u8, u32, Vec<u8>)> = Vec::with_capacity(records.len());
    for r in records {
        match r {
            EncodedRecord::Til2 {
                class,
                points,
                bytes,
            } => til2_recs.push((class, points, bytes)),
            EncodedRecord::Til3(_) => {
                return Err("Internal error: TIL3 record passed to assemble_til2".into())
            }
        }
    }
    let key_str = format!(
        "tile/{}/{}/{}/{}",
        LAYER_NAMES[key.layer as usize], key.z, key.x, key.y
    );
    let mut feature_count = til2_recs.len();
    let mut total_points: u64 = til2_recs.iter().map(|r| r.1 as u64).sum();
    if key.z <= COARSE_GENERALIZE_MAX_ZOOM
        && (total_points > MAX_TILE_POINTS as u64 || feature_count > MAX_TILE_FEATURES)
    {
        generalize_coarse_til2(&key_str, &mut til2_recs)?;
        feature_count = til2_recs.len();
        total_points = til2_recs.iter().map(|r| r.1 as u64).sum();
    }
    til2_recs.sort_by_key(|r| r.0);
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
    let total_len = 8 + til2_recs.iter().map(|r| r.2.len()).sum::<usize>();
    let mut bytes = Vec::with_capacity(total_len);
    bytes.extend_from_slice(b"TIL2");
    bytes.extend_from_slice(&(feature_count as u32).to_le_bytes());
    for (_, _, rec_bytes) in &til2_recs {
        bytes.extend_from_slice(rec_bytes);
    }
    Ok((key_str, bytes, feature_count as u64))
}

fn assemble_til3(key: TileKey, records: Vec<EncodedRecord>) -> Result<(Vec<u8>, u64), Error> {
    let mut recs: Vec<Til3Record> = Vec::with_capacity(records.len());
    for r in records {
        match r {
            EncodedRecord::Til3(t) => recs.push(t),
            EncodedRecord::Til2 { .. } => {
                return Err("Internal error: TIL2 record passed to assemble_til3".into())
            }
        }
    }
    let key_str = format!(
        "tile/{}/{}/{}/{}",
        LAYER_NAMES[key.layer as usize], key.z, key.x, key.y
    );
    let mut feature_count = recs.len();
    let mut total_points: u64 = recs.iter().map(|r| r.points as u64).sum();
    if key.z <= COARSE_GENERALIZE_MAX_ZOOM
        && (total_points > MAX_TILE_POINTS as u64 || feature_count > MAX_TILE_FEATURES)
    {
        generalize_coarse_til3(&key_str, &mut recs)?;
        feature_count = recs.len();
        total_points = recs.iter().map(|r| r.points as u64).sum();
    }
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

    sort_til3_records(&mut recs);

    let mut string_set: BTreeSet<&str> = BTreeSet::new();
    let mut has_peaks = false;
    for r in &recs {
        if r.layer_class == CLASS_PEAKS {
            has_peaks = true;
        }
        if let Some(s) = r.name.as_deref().filter(|s| !s.is_empty()) {
            string_set.insert(s);
        }
        if let Some(s) = r.ref_str.as_deref().filter(|s| !s.is_empty()) {
            string_set.insert(s);
        }
    }
    if string_set.len() > MAX_TILE_STRINGS {
        return Err(format!(
            "Tile {key_str} exceeds its {MAX_TILE_STRINGS}-string limit"
        )
        .into());
    }
    let strings: Vec<&str> = string_set.into_iter().collect();
    let string_idx: HashMap<&str, u32> = strings
        .iter()
        .enumerate()
        .map(|(i, &s)| (s, (i + 1) as u32))
        .collect();

    let mut flags = 0u16;
    if !strings.is_empty() {
        flags |= TIL3_FLAG_HAS_STRINGS;
    }
    if has_peaks {
        flags |= TIL3_FLAG_HAS_ELEVATION_I16;
    }

    let estimated = 16
        + strings.iter().map(|s| 2 + s.len()).sum::<usize>()
        + recs
            .iter()
            .map(|r| 24 + r.parts_bytes.len())
            .sum::<usize>();
    let mut out = Vec::with_capacity(estimated);
    out.extend_from_slice(TIL3_MAGIC);
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&(feature_count as u32).to_le_bytes());

    if (flags & TIL3_FLAG_HAS_STRINGS) != 0 {
        out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        for s in &strings {
            out.extend_from_slice(&(s.len() as u16).to_le_bytes());
            out.extend_from_slice(s.as_bytes());
        }
    }

    for r in &recs {
        out.push(r.layer_class);
        out.push(r.subclass);
        out.push(r.geometry);
        out.extend_from_slice(&r.attr_flags.to_le_bytes());
        out.push(r.z_layer as u8);
        out.push(r.grade_rank);
        out.extend_from_slice(&r.part_count.to_le_bytes());

        if (flags & TIL3_FLAG_HAS_STRINGS) != 0 {
            let n_idx = r
                .name
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|s| string_idx.get(s).copied())
                .unwrap_or(0);
            let r_idx = r
                .ref_str
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|s| string_idx.get(s).copied())
                .unwrap_or(0);
            out.extend_from_slice(&n_idx.to_le_bytes());
            out.extend_from_slice(&r_idx.to_le_bytes());
        }

        if r.layer_class == CLASS_BUILDINGS {
            let bh = r.building.unwrap_or_default();
            out.extend_from_slice(&bh.height_dm.to_le_bytes());
            out.extend_from_slice(&bh.min_h_dm.to_le_bytes());
            out.push(bh.h_source);
        }

        if r.layer_class == CLASS_PEAKS && (flags & TIL3_FLAG_HAS_ELEVATION_I16) != 0 {
            out.extend_from_slice(&r.ele_m.unwrap_or(ELE_UNKNOWN).to_le_bytes());
        }

        out.extend_from_slice(&r.parts_bytes);
    }

    Ok((out, feature_count as u64))
}

fn wrap_zst1(features: u64, raw_len: usize, zstd_bytes: &[u8]) -> Result<Vec<u8>, Error> {
    let mut env = Vec::with_capacity(12 + zstd_bytes.len());
    env.extend_from_slice(ZST1_ENVELOPE_MAGIC);
    env.extend_from_slice(&u32::try_from(features)?.to_le_bytes());
    env.extend_from_slice(&u32::try_from(raw_len)?.to_le_bytes());
    env.extend_from_slice(zstd_bytes);
    Ok(env)
}

struct PendingPack {
    layer: u8,
    z: u8,
    px: u32,
    py: u32,
    tiles: Vec<(u8, u8, Vec<u8>)>,
    features: u64,
}

const COMPRESS_BATCH_BLOCKS: usize = 64;
const COMPRESS_BATCH_RAW_BYTES: usize = 2 * 1024 * 1024;

struct TilePackEmitter<'a, W: Write, R: Read> {
    output: &'a mut DisplayOutput<W, R>,
    pool: &'a rayon::ThreadPool,
    format: OutputFormat,
    pending_pack: Option<PendingPack>,
    ready_blocks: Vec<(String, Vec<u8>, u64)>,
    ready_raw_bytes: usize,
    emitted_blocks: u64,
    emitted_features: u64,
}

impl<'a, W: Write, R: Read> TilePackEmitter<'a, W, R> {
    fn new(
        output: &'a mut DisplayOutput<W, R>,
        pool: &'a rayon::ThreadPool,
        format: OutputFormat,
    ) -> Self {
        Self {
            output,
            pool,
            format,
            pending_pack: None,
            ready_blocks: Vec::with_capacity(COMPRESS_BATCH_BLOCKS),
            ready_raw_bytes: 0,
            emitted_blocks: 0,
            emitted_features: 0,
        }
    }

    fn flush_pending_pack(&mut self) -> Result<(), Error> {
        let Some(pack) = self.pending_pack.take() else {
            return Ok(());
        };
        let refs: Vec<(u8, u8, &[u8])> = pack
            .tiles
            .iter()
            .map(|(dx, dy, data)| (*dx, *dy, data.as_slice()))
            .collect();
        let tpk1 = til3::encode_tpk1(self.format.pack_size, &refs)
            .map_err(|e| -> Error { e.into() })?;
        let key_str = format!(
            "tile/{}/{}/p/{}/{}",
            LAYER_NAMES[pack.layer as usize], pack.z, pack.px, pack.py
        );
        self.ready_raw_bytes += tpk1.len();
        self.ready_blocks.push((key_str, tpk1, pack.features));
        if self.ready_blocks.len() >= COMPRESS_BATCH_BLOCKS
            || self.ready_raw_bytes >= COMPRESS_BATCH_RAW_BYTES
        {
            self.flush_ready()?;
        }
        Ok(())
    }

    fn flush_ready(&mut self) -> Result<(), Error> {
        if self.ready_blocks.is_empty() {
            return Ok(());
        }
        let batch = std::mem::take(&mut self.ready_blocks);
        self.ready_raw_bytes = 0;

        if self.format.compress_zstd {
            let compressed: Vec<(String, Vec<u8>, u64)> = self
                .pool
                .install(|| {
                    batch
                        .into_par_iter()
                        .map(|(key, raw, feats)| -> Result<(String, Vec<u8>, u64), String> {
                            let zbytes = til3::compress_zstd_level6(&raw)?;
                            let env = wrap_zst1(feats, raw.len(), &zbytes)
                                .map_err(|e| e.to_string())?;
                            Ok((key, env, feats))
                        })
                        .collect::<Result<Vec<_>, _>>()
                })
                .map_err(|e| -> Error { e.into() })?;
            for (key, env, feats) in compressed {
                self.output.tile(&key, &env)?;
                self.emitted_blocks += 1;
                self.emitted_features += feats;
            }
        } else {
            for (key, raw, feats) in batch {
                self.output.tile(&key, &raw)?;
                self.emitted_blocks += 1;
                self.emitted_features += feats;
            }
        }
        Ok(())
    }

    fn push_tile(&mut self, key: TileKey, records: Vec<EncodedRecord>) -> Result<(), Error> {
        if !self.format.til3 {
            let (key_str, bytes, feat_cnt) = assemble_til2(key, records)?;
            self.ready_raw_bytes += bytes.len();
            self.ready_blocks.push((key_str, bytes, feat_cnt));
            if self.ready_blocks.len() >= COMPRESS_BATCH_BLOCKS
                || self.ready_raw_bytes >= COMPRESS_BATCH_RAW_BYTES
            {
                self.flush_ready()?;
            }
            return Ok(());
        }

        let (til3_bytes, feat_cnt) = assemble_til3(key, records)?;
        if self.format.pack_size > 0 && key.z >= self.format.pack_min_zoom {
            let s = self.format.pack_size as u32;
            let px = key.x / s;
            let py = key.y / s;
            let dx = (key.x % s) as u8;
            let dy = (key.y % s) as u8;
            let same_pack = self.pending_pack.as_ref().is_some_and(|p| {
                p.layer == key.layer && p.z == key.z && p.px == px && p.py == py
            });
            if !same_pack {
                self.flush_pending_pack()?;
                self.pending_pack = Some(PendingPack {
                    layer: key.layer,
                    z: key.z,
                    px,
                    py,
                    tiles: Vec::with_capacity((s * s) as usize),
                    features: 0,
                });
            }
            let pack = self.pending_pack.as_mut().unwrap();
            pack.tiles.push((dx, dy, til3_bytes));
            pack.features += feat_cnt;
        } else {
            self.flush_pending_pack()?;
            let key_str = format!(
                "tile/{}/{}/{}/{}",
                LAYER_NAMES[key.layer as usize], key.z, key.x, key.y
            );
            self.ready_raw_bytes += til3_bytes.len();
            self.ready_blocks.push((key_str, til3_bytes, feat_cnt));
            if self.ready_blocks.len() >= COMPRESS_BATCH_BLOCKS
                || self.ready_raw_bytes >= COMPRESS_BATCH_RAW_BYTES
            {
                self.flush_ready()?;
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Result<(u64, u64), Error> {
        self.flush_pending_pack()?;
        self.flush_ready()?;
        Ok((self.emitted_blocks, self.emitted_features))
    }
}

// --- External merge-sort spill for continent/planet builds ---

fn write_opt_str(w: &mut impl Write, s: Option<&str>) -> Result<(), Error> {
    if let Some(text) = s {
        let b = text.as_bytes();
        w.write_all(&u16::try_from(b.len())?.to_le_bytes())?;
        w.write_all(b)?;
    } else {
        w.write_all(&0u16.to_le_bytes())?;
    }
    Ok(())
}

fn read_opt_str(r: &mut impl Read) -> Result<Option<String>, Error> {
    let mut len_buf = [0u8; 2];
    r.read_exact(&mut len_buf)?;
    let len = u16::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Ok(None);
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some(String::from_utf8(buf)?))
}

fn write_spill_run(
    dir: &Path,
    run_index: usize,
    map: &mut HashMap<TileKey, Vec<EncodedRecord>>,
    format: OutputFormat,
) -> Result<(PathBuf, u64), Error> {
    let path = dir.join(format!("tiler-run-{run_index}.bin"));
    let mut entries: Vec<(TileKey, Vec<EncodedRecord>)> = map.drain().collect();
    entries.sort_by_key(|(k, _)| k.sort_key(format.pack_min_zoom, format.pack_size));
    let mut w = BufWriter::with_capacity(256 * 1024, File::create(&path)?);
    let mut records = 0u64;
    for (k, recs) in entries {
        for r in recs {
            w.write_all(&[k.layer, k.z])?;
            w.write_all(&k.x.to_le_bytes())?;
            w.write_all(&k.y.to_le_bytes())?;
            match r {
                EncodedRecord::Til2 {
                    class,
                    points,
                    bytes,
                } => {
                    w.write_all(&[0u8, class])?;
                    w.write_all(&points.to_le_bytes())?;
                    w.write_all(&(bytes.len() as u32).to_le_bytes())?;
                    w.write_all(&bytes)?;
                }
                EncodedRecord::Til3(t) => {
                    w.write_all(&[1u8])?;
                    w.write_all(&t.osm_id.to_le_bytes())?;
                    w.write_all(&[
                        t.osm_kind,
                        t.layer_class,
                        t.subclass,
                        t.geometry,
                        t.z_layer as u8,
                        t.grade_rank,
                    ])?;
                    w.write_all(&t.attr_flags.to_le_bytes())?;
                    w.write_all(&t.part_count.to_le_bytes())?;
                    w.write_all(&t.points.to_le_bytes())?;
                    if let Some(bh) = t.building {
                        w.write_all(&[1u8])?;
                        w.write_all(&bh.height_dm.to_le_bytes())?;
                        w.write_all(&bh.min_h_dm.to_le_bytes())?;
                        w.write_all(&[bh.h_source])?;
                    } else {
                        w.write_all(&[0u8])?;
                    }
                    if let Some(ele) = t.ele_m {
                        w.write_all(&[1u8])?;
                        w.write_all(&ele.to_le_bytes())?;
                    } else {
                        w.write_all(&[0u8])?;
                    }
                    write_opt_str(&mut w, t.name.as_deref())?;
                    write_opt_str(&mut w, t.ref_str.as_deref())?;
                    w.write_all(&(t.parts_bytes.len() as u32).to_le_bytes())?;
                    w.write_all(&t.parts_bytes)?;
                }
            }
            records += 1;
        }
    }
    w.flush()?;
    Ok((path, records))
}

fn read_spill_item(reader: &mut BufReader<File>) -> Result<Option<(TileKey, EncodedRecord)>, Error> {
    let mut key_hdr = [0u8; 11];
    match reader.read_exact(&mut key_hdr) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let key = TileKey {
        layer: key_hdr[0],
        z: key_hdr[1],
        x: u32::from_le_bytes(key_hdr[2..6].try_into().unwrap()),
        y: u32::from_le_bytes(key_hdr[6..10].try_into().unwrap()),
    };
    let tag = key_hdr[10];
    match tag {
        0 => {
            let mut hdr = [0u8; 9];
            reader.read_exact(&mut hdr)?;
            let class = hdr[0];
            let points = u32::from_le_bytes(hdr[1..5].try_into().unwrap());
            let len = u32::from_le_bytes(hdr[5..9].try_into().unwrap()) as usize;
            let mut bytes = vec![0u8; len];
            reader.read_exact(&mut bytes)?;
            Ok(Some((
                key,
                EncodedRecord::Til2 {
                    class,
                    points,
                    bytes,
                },
            )))
        }
        1 => {
            let mut fixed = [0u8; 22];
            reader.read_exact(&mut fixed)?;
            let osm_id = i64::from_le_bytes(fixed[0..8].try_into().unwrap());
            let osm_kind = fixed[8];
            let layer_class = fixed[9];
            let subclass = fixed[10];
            let geometry = fixed[11];
            let z_layer = fixed[12] as i8;
            let grade_rank = fixed[13];
            let attr_flags = u16::from_le_bytes(fixed[14..16].try_into().unwrap());
            let part_count = u16::from_le_bytes(fixed[16..18].try_into().unwrap());
            let points = u32::from_le_bytes(fixed[18..22].try_into().unwrap());

            let mut flag = [0u8; 1];
            reader.read_exact(&mut flag)?;
            let building = if flag[0] != 0 {
                let mut bh = [0u8; 5];
                reader.read_exact(&mut bh)?;
                Some(Til3BuildingHeight {
                    height_dm: i16::from_le_bytes(bh[0..2].try_into().unwrap()),
                    min_h_dm: i16::from_le_bytes(bh[2..4].try_into().unwrap()),
                    h_source: bh[4],
                })
            } else {
                None
            };

            reader.read_exact(&mut flag)?;
            let ele_m = if flag[0] != 0 {
                let mut eb = [0u8; 2];
                reader.read_exact(&mut eb)?;
                Some(i16::from_le_bytes(eb))
            } else {
                None
            };

            let name = read_opt_str(reader)?;
            let ref_str = read_opt_str(reader)?;
            let mut plen_buf = [0u8; 4];
            reader.read_exact(&mut plen_buf)?;
            let plen = u32::from_le_bytes(plen_buf) as usize;
            let mut parts_bytes = vec![0u8; plen];
            reader.read_exact(&mut parts_bytes)?;

            Ok(Some((
                key,
                EncodedRecord::Til3(Til3Record {
                    osm_id,
                    osm_kind,
                    layer_class,
                    subclass,
                    geometry,
                    attr_flags,
                    z_layer,
                    grade_rank,
                    part_count,
                    building,
                    ele_m,
                    name,
                    ref_str,
                    points,
                    parts_bytes,
                }),
            )))
        }
        other => Err(format!("Corrupt spill record tag: {other}").into()),
    }
}

struct HeapItem {
    sort_key: (u8, u8, u32, u32, u8, u8),
    key: TileKey,
    run_idx: usize,
    record: EncodedRecord,
}
impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.sort_key == other.sort_key && self.key == other.key && self.run_idx == other.run_idx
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
        self.sort_key
            .cmp(&other.sort_key)
            .then_with(|| self.key.cmp(&other.key))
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
    let use_ack = std::env::var_os("ATLAS_DISPLAY_OUTPUT_ACK").is_some_and(|v| v == "1");
    run_with_io(
        source_path,
        &config,
        BufWriter::with_capacity(256 * 1024, std::io::stdout().lock()),
        use_ack.then(|| std::io::stdin().lock()),
    )
}

fn run_with_io<W: Write, R: Read>(
    source_path: &str,
    config: &TilerConfig,
    writer: W,
    acks: Option<R>,
) -> Result<(), Error> {
    if config.min_zoom > config.max_zoom || config.max_zoom > 16 {
        return Err("Invalid zoom range".into());
    }
    let format = OutputFormat::from_config(config)?;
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
        .filter(|&c| layer_index_for_class(c).is_some_and(|l| (layer_mask & (1 << l)) != 0))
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
    let mut output = DisplayOutput::new(writer, acks)?;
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
                       output: &mut DisplayOutput<W, R>,
                       last_report: &mut Instant|
     -> Result<(), Error> {
        if raw_batch.is_empty() && last_cursor <= *saved_cursor {
            return Ok(());
        }
        let items = std::mem::take(raw_batch);
        *raw_batch_bytes = 0;

        let results: Vec<(Vec<(TileKey, EncodedRecord)>, Option<BuildingHeight>)> = pool
            .install(|| {
                items
                    .into_par_iter()
                    .map(|(id, data)| {
                        process_feature_blob(&id, &data, config, format, layer_mask, &mask)
                    })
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
                if format.til3 {
                    let (bytes, feat_cnt) = assemble_til3(k, recs)?;
                    let key_str = format!(
                        "tile/{}/{}/{}/{}",
                        LAYER_NAMES[k.layer as usize], k.z, k.x, k.y
                    );
                    output.tile(&key_str, &bytes)?;
                    *emitted_tiles += 1;
                    *emitted_features += feat_cnt;
                } else {
                    let (key_str, bytes, feat_cnt) = assemble_til2(k, recs)?;
                    output.tile(&key_str, &bytes)?;
                    *emitted_tiles += 1;
                    *emitted_features += feat_cnt;
                }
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
                    *buffered_bytes += r.mem_bytes();
                    stream_tiles.entry(k).or_default().push(r);
                }
            }
            if *buffered_bytes >= SPILL_MEMORY_BUDGET {
                let dir = spill_dir.as_ref().unwrap().path();
                let (run_path, run_records) =
                    write_spill_run(dir, spill_runs.len(), stream_tiles, format)?;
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
        let batch_byte_limit = if batch_mode {
            4 * 1024 * 1024
        } else {
            16 * 1024 * 1024
        };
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
        let mut emitter = TilePackEmitter::new(&mut output, &pool, format);
        if spill_runs.is_empty() {
            let mut entries: Vec<(TileKey, Vec<EncodedRecord>)> = stream_tiles.drain().collect();
            entries.sort_by_key(|(k, _)| k.sort_key(format.pack_min_zoom, format.pack_size));
            let tile_total = entries.len() as u64;
            let pack_start = Instant::now();
            let mut pack_report = Instant::now();
            let mut packed_tiles = 0u64;
            for (k, recs) in entries {
                emitter.push_tile(k, recs)?;
                packed_tiles += 1;
                if pack_report.elapsed().as_secs() >= 2 {
                    pack_report = Instant::now();
                    report_progress(
                        "display-packing",
                        "Packing display tiles",
                        packed_tiles,
                        tile_total,
                        "blocks",
                        pack_start,
                        0,
                    );
                }
            }
            let (blocks, feats) = emitter.finish()?;
            emitted_tiles += blocks;
            emitted_features += feats;
            report_progress(
                "display-packing",
                "Packing display tiles",
                packed_tiles,
                tile_total,
                "blocks",
                pack_start,
                0,
            );
        } else {
            if !stream_tiles.is_empty() {
                let dir = spill_dir.as_ref().unwrap().path();
                let (run_path, run_records) =
                    write_spill_run(dir, spill_runs.len(), &mut stream_tiles, format)?;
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
                        sort_key: key.sort_key(format.pack_min_zoom, format.pack_size),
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
                        sort_key: next_key.sort_key(format.pack_min_zoom, format.pack_size),
                        key: next_key,
                        run_idx: item.run_idx,
                        record: next_rec,
                    }));
                }
                if cur_key.is_some_and(|k| k != item.key) {
                    let k = cur_key.take().unwrap();
                    let recs = std::mem::take(&mut cur_recs);
                    emitter.push_tile(k, recs)?;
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
                emitter.push_tile(k, cur_recs)?;
            }
            let (blocks, feats) = emitter.finish()?;
            emitted_tiles += blocks;
            emitted_features += feats;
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
        "tileFormat": if format.til3 { "til3" } else { "til2" },
        "codec": if format.compress_zstd { "zstd" } else { "none" },
        "tilePack": if format.pack_size > 0 {
            serde_json::json!({ "minZoom": format.pack_min_zoom, "packSize": format.pack_size })
        } else {
            Value::Null
        },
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

    fn zstd_json(v: &Value) -> Vec<u8> {
        let raw = serde_json::to_vec(v).unwrap();
        til3::compress_zstd(&raw, til3::SOURCE_STORE_ZSTD_LEVEL).unwrap()
    }

    fn base_config(min_zoom: u8, max_zoom: u8, til3: bool) -> TilerConfig {
        TilerConfig {
            polygon: vec![[9.4, 47.0], [9.7, 47.0], [9.7, 47.3], [9.4, 47.3]],
            min_zoom,
            max_zoom,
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
            tile_format: Some(if til3 { "til3" } else { "til2" }.into()),
            tile_pack_min_zoom: if til3 { Some(14) } else { None },
            tile_pack_size: if til3 { Some(4) } else { Some(0) },
            compress: Some(if til3 { "zstd" } else { "none" }.into()),
        }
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
        let config = base_config(12, 14, false);
        let format = OutputFormat::from_config(&config).unwrap();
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
        let (recs, bh) =
            process_feature_blob("way/1", &building, &config, format, layer_mask, &mask).unwrap();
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
        let (peak_recs, _) =
            process_feature_blob("node/1", &peak, &config, format, layer_mask, &mask).unwrap();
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
            tile_format: Some("til2".into()),
            tile_pack_min_zoom: None,
            tile_pack_size: Some(0),
            compress: Some("none".into()),
        };
        let cfg6 = make_cfg(6);
        let cfg7 = make_cfg(7);
        let f6 = OutputFormat::from_config(&cfg6).unwrap();
        let f7 = OutputFormat::from_config(&cfg7).unwrap();
        let m6 = SelectionMask::new(cfg6.polygon.clone());
        let m7 = SelectionMask::new(cfg7.polygon.clone());
        let (r6, _) = process_feature_blob("way/1", &feat, &cfg6, f6, 0b10, &m6).unwrap();
        let (r7, _) = process_feature_blob("way/1", &feat, &cfg7, f7, 0b10, &m7).unwrap();
        let z6_from_6: Vec<_> = r6
            .iter()
            .filter(|(k, _)| k.z == 6)
            .map(|(k, r)| (*k, r.clone()))
            .collect();
        let z6_from_7: Vec<_> = r7
            .iter()
            .filter(|(k, _)| k.z == 6)
            .map(|(k, r)| (*k, r.clone()))
            .collect();
        assert!(!z6_from_6.is_empty());
        assert_eq!(z6_from_6, z6_from_7);
        let pts: u32 = r6
            .iter()
            .map(|(_, r)| match r {
                EncodedRecord::Til2 { points, .. } => *points,
                EncodedRecord::Til3(t) => t.points,
            })
            .sum();
        assert!(pts < 100, "expected simplified polygon <100 pts, got {pts}");
    }

    #[test]
    fn external_spill_runs_roundtrip_til2_and_til3_in_pack_contiguous_order() {
        let dir = tempfile::tempdir().unwrap();
        let til3_fmt = OutputFormat {
            til3: true,
            pack_min_zoom: 14,
            pack_size: 4,
            compress_zstd: true,
        };
        // Two z14 tiles in the same 4x4 pack (px=25, py=50) + one z12 tile
        let k_z12 = TileKey {
            layer: 0,
            z: 12,
            x: 100,
            y: 200,
        };
        let k_pack_b = TileKey {
            layer: 2,
            z: 14,
            x: 102, // px=25, dx=2
            y: 201, // py=50, dy=1
        };
        let k_pack_a = TileKey {
            layer: 2,
            z: 14,
            x: 103, // px=25, dx=3
            y: 200, // py=50, dy=0 -> MUST come before (dx=2, dy=1) in row-major order!
        };

        let rec_a = EncodedRecord::Til3(Til3Record {
            osm_id: 501,
            osm_kind: til3::OSM_KIND_WAY,
            layer_class: CLASS_BUILDINGS,
            subclass: til3::BUILDING_RESIDENTIAL,
            geometry: til3::GEOM_POLYGON,
            attr_flags: til3::ATTR_IS_LIT,
            z_layer: 0,
            grade_rank: 0,
            part_count: 1,
            building: Some(Til3BuildingHeight {
                height_dm: 185,
                min_h_dm: 30,
                h_source: 5,
            }),
            ele_m: None,
            name: Some("Haus A".into()),
            ref_str: None,
            points: 4,
            parts_bytes: vec![4, 0, 0, 0, 10, 0, 20, 0, 2, 0, 0, 2, 1, 1],
        });
        let rec_b = EncodedRecord::Til3(Til3Record {
            osm_id: 502,
            osm_kind: til3::OSM_KIND_NODE,
            layer_class: CLASS_PEAKS,
            subclass: til3::PEAK_PEAK,
            geometry: til3::GEOM_POINT,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 4,
            part_count: 1,
            building: None,
            ele_m: Some(2076),
            name: Some("Schneeberg".into()),
            ref_str: Some("E4".into()),
            points: 1,
            parts_bytes: vec![1, 0, 0, 0, 0, 128, 0, 64],
        });
        let rec_z12 = EncodedRecord::Til2 {
            class: 0,
            points: 4,
            bytes: vec![0, 3, 1, 0],
        };

        let mut map = HashMap::new();
        map.insert(k_pack_b, vec![rec_b.clone()]);
        map.insert(k_pack_a, vec![rec_a.clone()]);
        map.insert(k_z12, vec![rec_z12.clone()]);

        let (run, count) = write_spill_run(dir.path(), 0, &mut map, til3_fmt).unwrap();
        assert_eq!(count, 3);
        assert!(map.is_empty());

        let mut reader = BufReader::new(File::open(&run).unwrap());
        let first = read_spill_item(&mut reader).unwrap().unwrap();
        let second = read_spill_item(&mut reader).unwrap().unwrap();
        let third = read_spill_item(&mut reader).unwrap().unwrap();
        assert!(read_spill_item(&mut reader).unwrap().is_none());
        assert_eq!(first, (k_z12, rec_z12));
        assert_eq!(second, (k_pack_a, rec_a));
        assert_eq!(third, (k_pack_b, rec_b));
    }

    #[test]
    fn end_to_end_til3_tpk1_zstd_pipeline_is_deterministic_across_workers_and_codecs() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("source.sqlite");
        let db = Connection::open(&db_path).unwrap();
        db.execute_batch(
            "CREATE TABLE features(id TEXT PRIMARY KEY, class INTEGER, data BLOB, cell INTEGER);
             CREATE INDEX feature_cells ON features(cell);",
        )
        .unwrap();

        // Mix zstd-compressed and legacy gzip-compressed source blobs!
        let rows: Vec<(&str, i64, Vec<u8>, i64)> = vec![
            (
                "relation/10",
                0,
                zstd_json(&serde_json::json!({
                    "type": "Feature",
                    "properties": {"id": "relation/10", "class": 0, "tags": {"landuse": "forest", "name": "Wienerwald"}},
                    "geometry": {"type": "Polygon", "coordinates": [[[9.50, 47.10], [9.56, 47.10], [9.56, 47.16], [9.50, 47.16], [9.50, 47.10]]]}
                })),
                100,
            ),
            (
                "way/20",
                2,
                gzip_json(&serde_json::json!({
                    "type": "Feature",
                    "properties": {"id": "way/20", "class": 2, "tags": {"building": "apartments", "height": "24.5 m", "min_height": "3 m"}},
                    "geometry": {"type": "Polygon", "coordinates": [[[9.521, 47.121], [9.522, 47.121], [9.522, 47.122], [9.521, 47.122], [9.521, 47.121]]]}
                })),
                101,
            ),
            (
                "way/30",
                4,
                zstd_json(&serde_json::json!({
                    "type": "Feature",
                    "properties": {"id": "way/30", "class": 4, "tags": {"highway": "motorway", "bridge": "yes", "layer": "1", "ref": "A1", "name": "Westautobahn", "surface": "asphalt", "lanes": "4"}},
                    "geometry": {"type": "LineString", "coordinates": [[9.49, 47.12], [9.57, 47.12]]}
                })),
                102,
            ),
            (
                "way/40",
                5,
                zstd_json(&serde_json::json!({
                    "type": "Feature",
                    "properties": {"id": "way/40", "class": 5, "tags": {"highway": "path", "sac_scale": "alpine_hiking", "surface": "rock"}},
                    "geometry": {"type": "LineString", "coordinates": [[9.51, 47.13], [9.55, 47.14]]}
                })),
                103,
            ),
            (
                "way/50",
                6,
                gzip_json(&serde_json::json!({
                    "type": "Feature",
                    "properties": {"id": "way/50", "class": 6, "tags": {"aerialway": "cable_car", "name": "Gipfelbahn"}},
                    "geometry": {"type": "LineString", "coordinates": [[9.51, 47.11], [9.54, 47.14]]}
                })),
                104,
            ),
            (
                "node/60",
                7,
                zstd_json(&serde_json::json!({
                    "type": "Feature",
                    "properties": {"id": "node/60", "class": 7, "name": "Schneeberg", "elevation": 2076.0, "tags": {"natural": "peak", "ele": "2076 m", "name": "Schneeberg"}},
                    "geometry": {"type": "Point", "coordinates": [9.53, 47.13]}
                })),
                105,
            ),
        ];
        for (id, cls, data, cell) in rows {
            db.execute(
                "INSERT INTO features VALUES(?,?,?,?)",
                params![id, cls, data, cell],
            )
            .unwrap();
        }
        drop(db);

        let run_stream = |workers: usize| -> Vec<u8> {
            let mut cfg = base_config(12, 14, true);
            cfg.workers = workers;
            let mut wire = Vec::new();
            let acks = std::io::Cursor::new(vec![1u8; 64]);
            run_with_io(db_path.to_str().unwrap(), &cfg, &mut wire, Some(acks)).unwrap();
            wire
        };

        let wire_1 = run_stream(1);
        let wire_4 = run_stream(4);
        // Byte-for-byte deterministic across worker counts!
        assert_eq!(wire_1, wire_4);

        // Parse wire frames and verify protocol, ZST1, TIL3 (z12-13), TPK1 (z14), ACK, metadata
        let mut pos = 0usize;
        let mut saw_protocol = false;
        let mut saw_z13_til3 = false;
        let mut saw_z14_tpk1 = false;
        let mut saw_motorway_bridge = false;
        let mut saw_alpine_path = false;
        let mut saw_peak = false;
        let mut saw_building = false;
        let mut saw_cable_car = false;
        let mut saw_metadata = false;

        while pos < wire_1.len() {
            let kl = u32::from_le_bytes(wire_1[pos..pos + 4].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(wire_1[pos + 4..pos + 8].try_into().unwrap()) as usize;
            pos += 8;
            let key = std::str::from_utf8(&wire_1[pos..pos + kl]).unwrap();
            pos += kl;
            let body = &wire_1[pos..pos + len];
            pos += len;

            match key {
                "protocol" => saw_protocol = true,
                "ack" => assert!(body.is_empty()),
                "metadata" => {
                    let meta: Value = serde_json::from_slice(body).unwrap();
                    assert_eq!(meta["tileFormat"], "til3");
                    assert_eq!(meta["codec"], "zstd");
                    assert_eq!(meta["tilePack"]["minZoom"], 14);
                    assert_eq!(meta["tilePack"]["packSize"], 4);
                    assert_eq!(meta["buildingHeights"]["tagged"], 1);
                    saw_metadata = true;
                }
                k if k.starts_with("tile/") => {
                    assert_eq!(&body[0..4], ZST1_ENVELOPE_MAGIC);
                    let feat_cnt = u32::from_le_bytes(body[4..8].try_into().unwrap()) as u64;
                    let raw_len = u32::from_le_bytes(body[8..12].try_into().unwrap()) as usize;
                    let zstd_payload = &body[12..];
                    assert!(til3::is_zstd(zstd_payload));
                    let raw = til3::decompress_zstd_bounded(zstd_payload, 16 * 1024 * 1024).unwrap();
                    assert_eq!(raw.len(), raw_len);

                    let check_til3 = |til3_bytes: &[u8],
                                      saw_motorway_bridge: &mut bool,
                                      saw_alpine_path: &mut bool,
                                      saw_peak: &mut bool,
                                      saw_building: &mut bool,
                                      saw_cable_car: &mut bool| {
                        let dec = til3::decode_til3(til3_bytes).unwrap();
                        for f in dec.features {
                            if f.layer_class == til3::CLASS_ROADS
                                && f.subclass == til3::ROAD_MOTORWAY
                            {
                                assert_eq!(f.z_layer, 1);
                                assert_eq!(f.grade_rank, 4);
                                assert!((f.attr_flags & til3::ATTR_IS_BRIDGE) != 0);
                                assert!((f.attr_flags & til3::ATTR_IS_PAVED) != 0);
                                assert_eq!(f.name.as_deref(), Some("Westautobahn"));
                                assert_eq!(f.ref_str.as_deref(), Some("A1"));
                                *saw_motorway_bridge = true;
                            }
                            if f.layer_class == til3::CLASS_PATHS
                                && f.subclass == til3::PATH_ALPINE
                            {
                                assert_eq!(f.grade_rank, 4);
                                assert!((f.attr_flags & til3::ATTR_IS_UNPAVED) != 0);
                                *saw_alpine_path = true;
                            }
                            if f.layer_class == til3::CLASS_PEAKS {
                                assert_eq!(f.ele_m, Some(2076));
                                assert_eq!(f.name.as_deref(), Some("Schneeberg"));
                                *saw_peak = true;
                            }
                            if f.layer_class == til3::CLASS_BUILDINGS {
                                let bh = f.building.unwrap();
                                assert_eq!(bh.height_dm, 245);
                                assert_eq!(bh.min_h_dm, 30);
                                assert_eq!(bh.h_source, 5);
                                *saw_building = true;
                            }
                            if f.layer_class == til3::CLASS_RAIL
                                && f.subclass == til3::RAIL_CABLE
                            {
                                assert_eq!(f.name.as_deref(), Some("Gipfelbahn"));
                                *saw_cable_car = true;
                            }
                        }
                    };

                    if k.contains("/p/") {
                        assert!(k.contains("/14/p/"));
                        assert_eq!(&raw[0..4], b"TPK1");
                        assert_eq!(til3::tpk1_total_features(&raw).unwrap(), feat_cnt);
                        let pack = til3::decode_tpk1(&raw).unwrap();
                        assert_eq!(pack.pack_size, 4);
                        for tile in &pack.tiles {
                            check_til3(
                                &tile.payload,
                                &mut saw_motorway_bridge,
                                &mut saw_alpine_path,
                                &mut saw_peak,
                                &mut saw_building,
                                &mut saw_cable_car,
                            );
                        }
                        saw_z14_tpk1 = true;
                    } else {
                        assert_eq!(&raw[0..4], b"TIL3");
                        assert_eq!(til3::til3_feature_count(&raw).unwrap() as u64, feat_cnt);
                        check_til3(
                            &raw,
                            &mut saw_motorway_bridge,
                            &mut saw_alpine_path,
                            &mut saw_peak,
                            &mut saw_building,
                            &mut saw_cable_car,
                        );
                        if k.contains("/13/") {
                            saw_z13_til3 = true;
                        }
                    }
                }
                other => panic!("Unexpected frame key: {other}"),
            }
        }
        assert!(saw_protocol);
        assert!(saw_metadata);
        assert!(saw_z13_til3);
        assert!(saw_z14_tpk1);
        assert!(saw_motorway_bridge);
        assert!(saw_alpine_path);
        assert!(saw_peak);
        assert!(saw_building);
        assert!(saw_cable_car);
    }

    #[test]
    fn spill_merge_with_tile_pack_emitter_matches_in_memory_tpk1_byte_for_byte() {
        let dir = tempfile::tempdir().unwrap();
        let format = OutputFormat {
            til3: true,
            pack_min_zoom: 14,
            pack_size: 4,
            compress_zstd: true,
        };
        let pool = rayon::ThreadPoolBuilder::new().num_threads(2).build().unwrap();

        let make_rec = |osm_id: i64, name: &str, x: u16, y: u16| -> EncodedRecord {
            let mut parts_bytes = Vec::new();
            parts_bytes.extend_from_slice(&1u32.to_le_bytes());
            parts_bytes.extend_from_slice(&x.to_le_bytes());
            parts_bytes.extend_from_slice(&y.to_le_bytes());
            EncodedRecord::Til3(Til3Record {
                osm_id,
                osm_kind: til3::OSM_KIND_NODE,
                layer_class: CLASS_PEAKS,
                subclass: til3::PEAK_PEAK,
                geometry: til3::GEOM_POINT,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 3,
                part_count: 1,
                building: None,
                ele_m: Some(1800 + osm_id as i16),
                name: Some(name.to_owned()),
                ref_str: None,
                points: 1,
                parts_bytes,
            })
        };

        // Two runs that each contribute tiles to the same 4x4 pack (px=10, py=20) AND same tile (41, 80)
        let k_a = TileKey { layer: 5, z: 14, x: 41, y: 80 }; // dx=1, dy=0
        let k_b = TileKey { layer: 5, z: 14, x: 42, y: 81 }; // dx=2, dy=1
        let k_c = TileKey { layer: 5, z: 13, x: 20, y: 40 }; // z13 standalone TIL3

        let mut run0 = HashMap::new();
        run0.insert(k_b, vec![make_rec(20, "Peak B", 300, 400)]);
        run0.insert(k_a, vec![make_rec(10, "Peak A2", 100, 200)]);
        let mut run1 = HashMap::new();
        run1.insert(k_a, vec![make_rec(5, "Peak A1", 150, 250)]);
        run1.insert(k_c, vec![make_rec(1, "Peak Z13", 500, 600)]);

        // Combine in-memory baseline
        let mut combined: HashMap<TileKey, Vec<EncodedRecord>> = HashMap::new();
        for (k, v) in run0.iter().chain(run1.iter()) {
            combined.entry(*k).or_default().extend(v.iter().cloned());
        }
        let mut mem_wire = Vec::new();
        {
            let mut out = DisplayOutput::new(&mut mem_wire, None::<std::io::Empty>).unwrap();
            let mut em = TilePackEmitter::new(&mut out, &pool, format);
            let mut entries: Vec<_> = combined.drain().collect();
            entries.sort_by_key(|(k, _)| k.sort_key(format.pack_min_zoom, format.pack_size));
            for (k, recs) in entries {
                em.push_tile(k, recs).unwrap();
            }
            let (blocks, feats) = em.finish().unwrap();
            assert_eq!(blocks, 2); // 1 z13 TIL3 + 1 z14 TPK1 pack containing k_a and k_b
            assert_eq!(feats, 4);
            out.finish(b"{}").unwrap();
        }

        // Spill two runs and merge via BinaryHeap + TilePackEmitter
        let (p0, _) = write_spill_run(dir.path(), 0, &mut run0, format).unwrap();
        let (p1, _) = write_spill_run(dir.path(), 1, &mut run1, format).unwrap();
        let mut readers = vec![
            BufReader::new(File::open(&p0).unwrap()),
            BufReader::new(File::open(&p1).unwrap()),
        ];
        let mut heap: BinaryHeap<Reverse<HeapItem>> = BinaryHeap::new();
        for (idx, r) in readers.iter_mut().enumerate() {
            if let Some((key, record)) = read_spill_item(r).unwrap() {
                heap.push(Reverse(HeapItem {
                    sort_key: key.sort_key(format.pack_min_zoom, format.pack_size),
                    key,
                    run_idx: idx,
                    record,
                }));
            }
        }
        let mut spill_wire = Vec::new();
        {
            let mut out = DisplayOutput::new(&mut spill_wire, None::<std::io::Empty>).unwrap();
            let mut em = TilePackEmitter::new(&mut out, &pool, format);
            let mut cur_key: Option<TileKey> = None;
            let mut cur_recs = Vec::new();
            while let Some(Reverse(item)) = heap.pop() {
                if let Some((next_key, next_rec)) = read_spill_item(&mut readers[item.run_idx]).unwrap() {
                    heap.push(Reverse(HeapItem {
                        sort_key: next_key.sort_key(format.pack_min_zoom, format.pack_size),
                        key: next_key,
                        run_idx: item.run_idx,
                        record: next_rec,
                    }));
                }
                if cur_key.is_some_and(|k| k != item.key) {
                    em.push_tile(cur_key.take().unwrap(), std::mem::take(&mut cur_recs)).unwrap();
                }
                cur_key = Some(item.key);
                cur_recs.push(item.record);
            }
            if let Some(k) = cur_key.take() {
                em.push_tile(k, cur_recs).unwrap();
            }
            let (blocks, feats) = em.finish().unwrap();
            assert_eq!(blocks, 2);
            assert_eq!(feats, 4);
            out.finish(b"{}").unwrap();
        }

        // Exact byte-for-byte parity between in-memory and multi-run spill-merge!
        assert_eq!(spill_wire, mem_wire);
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

    fn make_square_ring(x: u16, y: u16, side: u16, steps_per_edge: u16, clockwise: bool) -> Vec<[u16; 2]> {
        let mut pts = Vec::with_capacity((steps_per_edge as usize) * 4 + 1);
        let step = (side / steps_per_edge).max(1);
        for i in 0..steps_per_edge {
            pts.push([x + i * step, y]);
        }
        for i in 0..steps_per_edge {
            pts.push([x + side, y + i * step]);
        }
        for i in 0..steps_per_edge {
            pts.push([x + side - i * step, y + side]);
        }
        for i in 0..steps_per_edge {
            pts.push([x, y + side - i * step]);
        }
        pts.push(pts[0]);
        let a = ring_twice_area_i64(&pts);
        if (a > 0) != clockwise {
            pts.reverse();
        }
        pts
    }

    fn make_til3_poly_record(osm_id: i64, parts: Vec<Vec<[u16; 2]>>) -> EncodedRecord {
        let (parts_bytes, part_count, points) = encode_til3_parts(&parts);
        EncodedRecord::Til3(Til3Record {
            osm_id,
            osm_kind: til3::OSM_KIND_WAY,
            layer_class: CLASS_LAND,
            subclass: til3::LAND_FOREST,
            geometry: til3::GEOM_POLYGON,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 0,
            part_count,
            building: None,
            ele_m: None,
            name: None,
            ref_str: None,
            points,
            parts_bytes,
        })
    }

    #[test]
    fn coarse_z5_til3_over_3m_points_generalizes_deterministically() {
        // 3,200 features * ~1,005 points = ~3,216,000 points > MAX_TILE_POINTS (3,000,000).
        // Each feature has a visible exterior (400x400 with dense collinear/near-collinear
        // vertices) plus 160 tiny sub-pixel interior holes (side=4 -> area2=-32 < 128).
        let mut recs = Vec::with_capacity(3200);
        for i in 0..3200usize {
            let bx = ((i % 32) * 110 + 10) as u16;
            let by = (((i / 32) % 32) * 110 + 10) as u16;
            let mut parts = Vec::with_capacity(161);
            parts.push(make_square_ring(bx, by, 100, 50, true)); // 201 pts
            for h in 0..160u16 {
                let hx = bx + 2 + (h % 16) * 5;
                let hy = by + 2 + (h / 16) * 5;
                parts.push(make_square_ring(hx, hy, 4, 1, false)); // 5 pts * 160 = 800 pts
            }
            recs.push(make_til3_poly_record(10_000 + i as i64, parts));
        }
        let mut reversed = recs.clone();
        reversed.reverse();

        let key = TileKey {
            layer: 0,
            z: 5,
            x: 16,
            y: 11,
        };
        let (bytes_a, feats_a) = assemble_til3(key, recs).expect("z5 land tile must recover");
        let (bytes_b, feats_b) =
            assemble_til3(key, reversed).expect("reversed input must recover identically");

        assert_eq!(bytes_a, bytes_b, "coarse generalization must be order-independent");
        assert_eq!(feats_a, feats_b);
        assert_eq!(feats_a, 3200, "all visible exteriors preserved after dropping sub-pixel holes");

        let decoded = til3::decode_til3(&bytes_a).expect("generalized TIL3 must decode cleanly");
        assert_eq!(decoded.features.len(), 3200);
        let decoded_pts: usize = decoded
            .features
            .iter()
            .flat_map(|f| f.parts.iter())
            .map(Vec::len)
            .sum();
        assert!(decoded_pts <= MAX_TILE_POINTS);
        // Verify zero orphan holes: every feature starts with a positive-area exterior ring.
        for f in &decoded.features {
            assert!(!f.parts.is_empty());
            assert!(ring_twice_area_i64(&f.parts[0]) > 0);
        }
    }

    #[test]
    fn coarse_z5_til3_over_500k_features_prunes_to_largest_deterministically() {
        // 505,000 tiny squares (side=10 -> area2=200) + 10 large squares (side=500 -> area2=500,000).
        let tiny_parts = vec![make_square_ring(100, 100, 10, 1, true)];
        let (tiny_bytes, tiny_pc, tiny_pts) = encode_til3_parts(&tiny_parts);
        let mut recs = Vec::with_capacity(505_010);
        for i in 0..505_000i64 {
            recs.push(EncodedRecord::Til3(Til3Record {
                osm_id: i + 100,
                osm_kind: til3::OSM_KIND_WAY,
                layer_class: CLASS_LAND,
                subclass: til3::LAND_GRASS,
                geometry: til3::GEOM_POLYGON,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 0,
                part_count: tiny_pc,
                building: None,
                ele_m: None,
                name: None,
                ref_str: None,
                points: tiny_pts,
                parts_bytes: tiny_bytes.clone(),
            }));
        }
        for i in 0..10i64 {
            recs.push(make_til3_poly_record(
                i + 1,
                vec![make_square_ring(200 + (i as u16) * 20, 200, 500, 1, true)],
            ));
        }

        let key = TileKey {
            layer: 0,
            z: 5,
            x: 16,
            y: 11,
        };
        let (bytes, feats) = assemble_til3(key, recs).expect("z5 feature overflow must recover");
        assert!(feats > 0 && (feats as usize) <= MAX_TILE_FEATURES);
        let decoded = til3::decode_til3(&bytes).expect("decoded TIL3 must be valid");
        assert_eq!(decoded.features.len(), feats as usize);
        // All 10 large exteriors must survive.
        let large_kept = decoded
            .features
            .iter()
            .filter(|f| ring_twice_area_i64(&f.parts[0]) >= 500_000)
            .count();
        assert_eq!(large_kept, 10);
    }

    #[test]
    fn detail_z13_til3_over_3m_points_still_errors() {
        let poly = make_square_ring(100, 100, 1000, 250, true); // 1001 pts
        let (parts_bytes, part_count, points) = encode_til3_parts(&[poly]);
        let recs: Vec<EncodedRecord> = (0..3100i64)
            .map(|i| {
                EncodedRecord::Til3(Til3Record {
                    osm_id: i,
                    osm_kind: til3::OSM_KIND_WAY,
                    layer_class: CLASS_LAND,
                    subclass: til3::LAND_FOREST,
                    geometry: til3::GEOM_POLYGON,
                    attr_flags: 0,
                    z_layer: 0,
                    grade_rank: 0,
                    part_count,
                    building: None,
                    ele_m: None,
                    name: None,
                    ref_str: None,
                    points,
                    parts_bytes: parts_bytes.clone(),
                })
            })
            .collect();
        let err = assemble_til3(
            TileKey {
                layer: 0,
                z: 13,
                x: 4000,
                y: 2800,
            },
            recs,
        )
        .unwrap_err();
        assert!(err.to_string().contains("3,000,000-point limit"));
    }

    #[test]
    fn coarse_z5_til2_over_3m_points_generalizes_cleanly() {
        let poly = make_square_ring(100, 100, 2000, 250, true); // 1001 pts (simplifies to 5 pts)
        let prefix = vec![0u8, 3u8, 1u8, 0u8];
        let (rec_bytes, pts) = encode_til2_parts(&prefix, &[poly]);
        let recs: Vec<EncodedRecord> = (0..3100)
            .map(|_| EncodedRecord::Til2 {
                class: 0,
                points: pts,
                bytes: rec_bytes.clone(),
            })
            .collect();
        let (key_str, bytes, feats) = assemble_til2(
            TileKey {
                layer: 0,
                z: 5,
                x: 16,
                y: 11,
            },
            recs,
        )
        .expect("z5 TIL2 must recover via simplification");
        assert_eq!(key_str, "tile/land/5/16/11");
        assert_eq!(feats, 3100);
        assert_eq!(&bytes[0..4], b"TIL2");
    }
}
