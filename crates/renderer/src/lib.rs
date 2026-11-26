use std::cell::Cell;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use web_sys::{
    HtmlCanvasElement, WebGl2RenderingContext as Gl, WebGlBuffer, WebGlProgram, WebGlShader,
    WebGlUniformLocation, WebGlVertexArrayObject,
};

const COLORS: [[f32; 3]; 8] = [
    [0.72, 0.78, 0.62],
    [0.47, 0.68, 0.73],
    [0.73, 0.66, 0.56],
    [0.94, 0.89, 0.77],
    [0.79, 0.47, 0.26],
    [0.68, 0.64, 0.47],
    [0.45, 0.49, 0.46],
    [0.39, 0.40, 0.30],
];

const PACKED_MAGIC: &[u8; 4] = b"MSH1";
const LAYER_COUNT: usize = 9;
const HEADER_BYTES: usize = 16 + LAYER_COUNT * 12; // 124 bytes (4-byte aligned)
/// Compact 12-byte vertex layout:
///   offset 0..4:  a_position = [u16; 2] (UNSIGNED_SHORT, normalized -> [0, 1])
///   offset 4..8:  a_offset   = [i16; 2] (SHORT, normalized -> [-1, 1], shader * 8.0)
///   offset 8..10: a_normal   = [i8; 2]  (BYTE, normalized -> [-1, 1])
///   offset 10..12: a_height  = i16      (SHORT, unnormalized -> shader * 1/16 m)
const VERTEX_STRIDE: usize = 12;
const OFFSET_SCALE: f32 = 8.0;
const HEIGHT_SCALE: f32 = 16.0;

struct Feature {
    class: usize,
    kind: u8,
    height: f32,
    min_height: f32,
    rings: Vec<Vec<[f32; 2]>>,
}

struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.pos.checked_add(n).ok_or("Tile length overflow")?;
        let value = self.bytes.get(self.pos..end).ok_or("Truncated tile")?;
        self.pos = end;
        Ok(value)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
}

fn decode(bytes: &[u8]) -> Result<Vec<Feature>, String> {
    let mut c = Cursor { bytes, pos: 0 };
    let magic = c.take(4)?;
    if magic != b"TIL1" && magic != b"TIL2" {
        return Err("Invalid tile magic".into());
    }
    let with_heights = magic == b"TIL2";
    let count = c.u32()? as usize;
    if count > 500_000 {
        return Err("Tile feature limit exceeded".into());
    }
    let mut features = Vec::with_capacity(count.min(4096));
    let mut points = 0;
    for _ in 0..count {
        let class = c.u8()? as usize;
        let kind = c.u8()?;
        if class > 7 || !(1..=3).contains(&kind) {
            return Err("Invalid tile feature type".into());
        }
        let parts = c.u16()?;
        let (height, min_height) = if with_heights && class == 2 {
            let height = c.f32()?;
            let min = c.f32()?;
            let source = c.u8()?;
            if !height.is_finite()
                || !min.is_finite()
                || !(height == -1. || height > 0. && height <= 2000.)
                || !(0. ..=2000.).contains(&min)
                || height >= 0. && min >= height
                || source > 10
                || source & 3 > 2
                || (source & 3 == 0) != (height == -1.)
            {
                return Err("Invalid building height".into());
            }
            (height, min)
        } else {
            (-1., 0.)
        };
        let mut rings = Vec::with_capacity(parts as usize);
        for _ in 0..parts {
            let count = c.u32()? as usize;
            points += count;
            if points > 3_000_000 {
                return Err("Tile vertex limit exceeded".into());
            }
            let mut ring = Vec::with_capacity(count);
            for _ in 0..count {
                ring.push([c.u16()? as f32 / 65535.0, c.u16()? as f32 / 65535.0]);
            }
            rings.push(ring);
        }
        features.push(Feature {
            class,
            kind,
            rings,
            height,
            min_height,
        });
    }
    if c.pos != bytes.len() {
        return Err("Trailing tile data".into());
    }
    Ok(features)
}

#[inline]
fn encode_pos(v: f32) -> u16 {
    (v.clamp(0.0, 1.0) * 65535.0).round() as u16
}

#[inline]
fn encode_offset(v: f32) -> i16 {
    ((v / OFFSET_SCALE).clamp(-1.0, 1.0) * 32767.0).round() as i16
}

#[inline]
fn encode_normal(v: f32) -> i8 {
    (v.clamp(-1.0, 1.0) * 127.0).round() as i8
}

#[inline]
fn encode_height(h: f32) -> i16 {
    if h == 0.0 {
        0
    } else if h > 0.0 {
        (h * HEIGHT_SCALE).round().clamp(1.0, 32767.0) as i16
    } else {
        (h * HEIGHT_SCALE).round().clamp(-32768.0, -16.0) as i16
    }
}

#[inline]
fn push_vertex(
    verts: &mut Vec<u8>,
    p: [f32; 2],
    offset: [f32; 2],
    height: f32,
    normal: [f32; 2],
) -> u32 {
    let idx = (verts.len() / VERTEX_STRIDE) as u32;
    verts.extend_from_slice(&encode_pos(p[0]).to_le_bytes());
    verts.extend_from_slice(&encode_pos(p[1]).to_le_bytes());
    verts.extend_from_slice(&encode_offset(offset[0]).to_le_bytes());
    verts.extend_from_slice(&encode_offset(offset[1]).to_le_bytes());
    verts.push(encode_normal(normal[0]) as u8);
    verts.push(encode_normal(normal[1]) as u8);
    verts.extend_from_slice(&encode_height(height).to_le_bytes());
    idx
}

#[inline]
fn is_tile_border_segment(a: [f32; 2], b: [f32; 2]) -> bool {
    (a[0] == b[0] && (a[0] == 0.0 || a[0] == 1.0))
        || (a[1] == b[1] && (a[1] == 0.0 || a[1] == 1.0))
}

fn area(ring: &[[f32; 2]]) -> f64 {
    ring.windows(2)
        .map(|p| p[0][0] as f64 * p[1][1] as f64 - p[1][0] as f64 * p[0][1] as f64)
        .sum()
}

fn polygon_indexed(
    verts: &mut Vec<u8>,
    indices: &mut Vec<u32>,
    rings: &[Vec<[f32; 2]>],
    height: f32,
) -> Result<(), String> {
    let mut points = Vec::<f64>::new();
    let mut holes = Vec::new();
    for (i, ring) in rings.iter().enumerate() {
        if i > 0 {
            holes.push(points.len() / 2);
        }
        for p in ring {
            points.extend_from_slice(&[p[0] as f64, p[1] as f64]);
        }
    }
    if points.len() < 6 {
        return Ok(());
    }
    let tris =
        earcutr::earcut(&points, &holes, 2).map_err(|e| format!("Polygon tessellation: {e:?}"))?;
    if tris.is_empty() {
        return Ok(());
    }
    let base_vertex = (verts.len() / VERTEX_STRIDE) as u32;
    for pair in points.chunks_exact(2) {
        push_vertex(
            verts,
            [pair[0] as f32, pair[1] as f32],
            [0.0, 0.0],
            height,
            [0.0, 0.0],
        );
    }
    indices.reserve(tris.len());
    for tri in tris.chunks_exact(3) {
        let (i0, mut i1, mut i2) = (tri[0], tri[1], tri[2]);
        // Normalize roof/polygon winding to CCW in NDC (tile-space Y points down -> tile_cross < 0).
        let x0 = points[i0 * 2];
        let y0 = points[i0 * 2 + 1];
        let x1 = points[i1 * 2];
        let y1 = points[i1 * 2 + 1];
        let x2 = points[i2 * 2];
        let y2 = points[i2 * 2 + 1];
        let tile_cross = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
        if tile_cross > 0.0 {
            std::mem::swap(&mut i1, &mut i2);
        }
        indices.push(base_vertex + i0 as u32);
        indices.push(base_vertex + i1 as u32);
        indices.push(base_vertex + i2 as u32);
    }
    Ok(())
}

/// Extrude building walls with consistent outward CCW-in-NDC winding for backface culling,
/// skipping interior walls created where footprints are clipped against tile edges.
fn walls_indexed(
    verts: &mut Vec<u8>,
    indices: &mut Vec<u32>,
    rings: &[Vec<[f32; 2]>],
    base: f32,
    top: f32,
) {
    let sign = rings
        .first()
        .map(|r| {
            let s = area(r);
            if s < 0.0 {
                -1.0_f32
            } else {
                1.0_f32
            }
        })
        .unwrap_or(1.0);
    for ring in rings {
        for segment in ring.windows(2) {
            let a = segment[0];
            let b = segment[1];
            if is_tile_border_segment(a, b) {
                continue;
            }
            let dx = b[0] - a[0];
            let dy = b[1] - a[1];
            let length = dx.hypot(dy);
            if length < 1e-10 {
                continue;
            }
            let normal = [dy / length * sign, -dx / length * sign];
            let v_ab = push_vertex(verts, a, [0.0, 0.0], base, normal);
            let v_bb = push_vertex(verts, b, [0.0, 0.0], base, normal);
            let v_at = push_vertex(verts, a, [0.0, 0.0], top, normal);
            let v_bt = push_vertex(verts, b, [0.0, 0.0], top, normal);
            if sign >= 0.0 {
                indices.extend_from_slice(&[v_ab, v_at, v_bb, v_bb, v_at, v_bt]);
            } else {
                indices.extend_from_slice(&[v_ab, v_bb, v_at, v_at, v_bb, v_bt]);
            }
        }
    }
}

fn roof_height(f: &Feature) -> f32 {
    if f.class != 2 {
        0.0
    } else if f.height < 0.0 {
        -f.min_height - 1.0
    } else {
        f.height
    }
}

fn base_line_width(class: usize) -> f32 {
    match class {
        1 => 1.3,
        3 => 1.5,
        4 => 2.8,
        5 => 0.65,
        _ => 1.0,
    }
}

/// Cartographic widths in CSS pixels, continuously interpolated across fractional zooms.
/// These are visual defaults, not surveyed OSM feature widths.
fn line_width(class: usize, zoom: f64) -> f32 {
    let stops: &[(f64, f32)] = match class {
        1 => &[
            (9., 1.),
            (12., 1.6),
            (14., 2.2),
            (16., 3.5),
            (18., 6.),
            (20., 9.),
        ],
        3 => &[
            (10., 0.7),
            (12., 1.4),
            (14., 3.),
            (16., 6.),
            (18., 12.),
            (20., 20.),
        ],
        4 => &[
            (0., 0.8),
            (8., 1.1),
            (10., 1.5),
            (12., 2.6),
            (14., 5.),
            (16., 10.),
            (18., 18.),
            (20., 28.),
        ],
        5 => &[(12., 0.7), (14., 1.2), (16., 2.2), (18., 4.), (20., 7.)],
        6 => &[
            (9., 0.6),
            (12., 1.),
            (14., 1.8),
            (16., 3.5),
            (18., 6.),
            (20., 9.),
        ],
        _ => return base_line_width(class),
    };
    for pair in stops.windows(2) {
        if zoom <= pair[1].0 {
            let t = ((zoom - pair[0].0) / (pair[1].0 - pair[0].0)).clamp(0., 1.) as f32;
            return pair[0].1 + (pair[1].1 - pair[0].1) * t;
        }
    }
    stops.last().unwrap().1
}

fn line_indexed(
    verts: &mut Vec<u8>,
    indices: &mut Vec<u32>,
    points: &[[f32; 2]],
    width: f32,
    joined: bool,
) {
    let mut path: Vec<[f32; 2]> = Vec::new();
    for p in points {
        if path
            .last()
            .map(|a| (a[0] - p[0]).hypot(a[1] - p[1]) >= 1e-10)
            .unwrap_or(true)
        {
            path.push(*p);
        }
    }
    if path.len() < 2 {
        return;
    }
    let closed = path.first() == path.last();
    let normals: Vec<[f32; 2]> = path
        .windows(2)
        .map(|p| {
            let dx = p[1][0] - p[0][0];
            let dy = p[1][1] - p[0][1];
            let len = dx.hypot(dy);
            [-dy / len * width / 2., dx / len * width / 2.]
        })
        .collect();
    for (i, segment) in path.windows(2).enumerate() {
        let (a, b) = (segment[0], segment[1]);
        let n = normals[i];
        // Square caps connect independently stored line fragments without tiny endpoint gaps.
        let start = if joined && !closed && i == 0 {
            [-n[1], n[0]]
        } else {
            [0., 0.]
        };
        let end = if joined && !closed && i == normals.len() - 1 {
            [n[1], -n[0]]
        } else {
            [0., 0.]
        };
        let an = [n[0] + start[0], n[1] + start[1]];
        let am = [-n[0] + start[0], -n[1] + start[1]];
        let bn = [n[0] + end[0], n[1] + end[1]];
        let bm = [-n[0] + end[0], -n[1] + end[1]];
        let v0 = push_vertex(verts, a, an, 0.0, [0.0, 0.0]);
        let v1 = push_vertex(verts, a, am, 0.0, [0.0, 0.0]);
        let v2 = push_vertex(verts, b, bn, 0.0, [0.0, 0.0]);
        let v3 = push_vertex(verts, b, bm, 0.0, [0.0, 0.0]);
        indices.extend_from_slice(&[v0, v1, v2, v2, v1, v3]);
    }
    if joined {
        // Fill the outside wedge at bends; bevels stay bounded at acute turns.
        let end = if closed { path.len() } else { path.len() - 1 };
        for i in 1..end {
            let prev = normals[i - 1];
            let next = normals[i % normals.len()];
            let cross = prev[0] * next[1] - prev[1] * next[0];
            if cross.abs() < 1e-10 {
                continue;
            }
            let sign = -cross.signum();
            let v0 = push_vertex(verts, path[i], [0.0, 0.0], 0.0, [0.0, 0.0]);
            let v1 = push_vertex(
                verts,
                path[i],
                [prev[0] * sign, prev[1] * sign],
                0.0,
                [0.0, 0.0],
            );
            let v2 = push_vertex(
                verts,
                path[i],
                [next[0] * sign, next[1] * sign],
                0.0,
                [0.0, 0.0],
            );
            indices.extend_from_slice(&[v0, v1, v2]);
        }
    }
}

/// Roof/footprint outlines, including courtyard rims, with a one-pixel unit width.
/// Boundaries introduced by tile clipping are omitted to avoid drawing the tile grid.
fn building_edges_indexed(verts: &mut Vec<u8>, indices: &mut Vec<u32>, features: &[Feature]) {
    for f in features.iter().filter(|f| f.class == 2 && f.kind == 3) {
        let h = roof_height(f);
        for ring in &f.rings {
            for segment in ring.windows(2) {
                let (a, b) = (segment[0], segment[1]);
                if is_tile_border_segment(a, b) {
                    continue;
                }
                let dx = b[0] - a[0];
                let dy = b[1] - a[1];
                let length = dx.hypot(dy);
                if length < 1e-10 {
                    continue;
                }
                let n = [-dy / length / 2.0, dx / length / 2.0];
                let m = [-n[0], -n[1]];
                let v0 = push_vertex(verts, a, n, h, [0.0, 0.0]);
                let v1 = push_vertex(verts, a, m, h, [0.0, 0.0]);
                let v2 = push_vertex(verts, b, n, h, [0.0, 0.0]);
                let v3 = push_vertex(verts, b, m, h, [0.0, 0.0]);
                indices.extend_from_slice(&[v0, v1, v2, v2, v1, v3]);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct LayerRange {
    index_offset_bytes: i32,
    index_count: i32,
    flat_index_count: i32,
}

fn mesh_features_packed(features: &[Feature]) -> Result<Vec<u8>, String> {
    let mut verts = Vec::<u8>::new();
    let mut layer_indices: [Vec<u32>; LAYER_COUNT] = Default::default();
    for f in features {
        let out = &mut layer_indices[f.class];
        if f.kind == 3 {
            let mut group = Vec::new();
            let mut outer_sign = 0.0;
            for ring in &f.rings {
                if ring.len() < 4 {
                    continue;
                }
                let sign = area(ring).signum();
                if group.is_empty() {
                    outer_sign = sign;
                } else if sign == outer_sign {
                    polygon_indexed(&mut verts, out, &group, roof_height(f))?;
                    group.clear();
                }
                group.push(ring.clone());
            }
            polygon_indexed(&mut verts, out, &group, roof_height(f))?;
        } else if f.kind == 2 {
            for ring in &f.rings {
                line_indexed(
                    &mut verts,
                    out,
                    ring,
                    base_line_width(f.class),
                    matches!(f.class, 1 | 3..=6),
                );
            }
        } else {
            for ring in &f.rings {
                for p in ring {
                    let v0 = push_vertex(&mut verts, *p, [0.0, -4.0], 0.0, [0.0, 0.0]);
                    let v1 = push_vertex(&mut verts, *p, [-3.5, 3.0], 0.0, [0.0, 0.0]);
                    let v2 = push_vertex(&mut verts, *p, [3.5, 3.0], 0.0, [0.0, 0.0]);
                    out.extend_from_slice(&[v0, v1, v2]);
                }
            }
        }
    }
    let roof_indices = layer_indices[2].len() as u32;
    for f in features.iter().filter(|f| f.class == 2 && f.kind == 3) {
        walls_indexed(
            &mut verts,
            &mut layer_indices[2],
            &f.rings,
            f.min_height,
            roof_height(f),
        );
    }
    building_edges_indexed(&mut verts, &mut layer_indices[8], features);

    let vertex_count = (verts.len() / VERTEX_STRIDE) as u32;
    let use_u32 = vertex_count > u16::MAX as u32;
    let total_indices: usize = layer_indices.iter().map(Vec::len).sum();
    let index_elem_bytes = if use_u32 { 4 } else { 2 };
    let mut packed =
        Vec::with_capacity(HEADER_BYTES + verts.len() + total_indices * index_elem_bytes);

    packed.extend_from_slice(PACKED_MAGIC);
    packed.extend_from_slice(&(features.len() as u32).to_le_bytes());
    packed.extend_from_slice(&vertex_count.to_le_bytes());
    packed.push(if use_u32 { 1 } else { 0 });
    packed.extend_from_slice(&[0u8; 3]);

    let mut elem_offset = 0u32;
    for (class, list) in layer_indices.iter().enumerate() {
        let count = list.len() as u32;
        let flat_count = if class == 2 { roof_indices } else { count };
        packed.extend_from_slice(&elem_offset.to_le_bytes());
        packed.extend_from_slice(&count.to_le_bytes());
        packed.extend_from_slice(&flat_count.to_le_bytes());
        elem_offset = elem_offset
            .checked_add(count)
            .ok_or("Tile index count overflow")?;
    }
    debug_assert_eq!(packed.len(), HEADER_BYTES);
    packed.extend_from_slice(&verts);
    if use_u32 {
        for list in &layer_indices {
            for &idx in list {
                packed.extend_from_slice(&idx.to_le_bytes());
            }
        }
    } else {
        for list in &layer_indices {
            for &idx in list {
                packed.extend_from_slice(&(idx as u16).to_le_bytes());
            }
        }
    }
    Ok(packed)
}

pub fn mesh_tile_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let features = decode(bytes)?;
    mesh_features_packed(&features)
}

/// Worker-safe WASM entrypoint: decodes, tessellates, extrudes, and packs a tile into a
/// compact transferrable binary buffer (`MSH1`) with zero WebGL dependency.
#[wasm_bindgen]
pub fn mesh_tile(bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
    mesh_tile_bytes(bytes).map_err(|e| JsValue::from_str(&e))
}

struct ParsedPackedMesh<'a> {
    feature_count: u32,
    vertex_count: u32,
    use_u32: bool,
    total_indices: u32,
    layers: [LayerRange; LAYER_COUNT],
    vertex_bytes: &'a [u8],
    index_bytes: &'a [u8],
}

fn parse_packed_mesh(packed: &[u8]) -> Result<ParsedPackedMesh<'_>, String> {
    if packed.len() < HEADER_BYTES || &packed[0..4] != PACKED_MAGIC {
        return Err("Invalid packed tile mesh header".into());
    }
    let u32_at = |offset: usize| -> u32 {
        u32::from_le_bytes(packed[offset..offset + 4].try_into().unwrap())
    };
    let feature_count = u32_at(4);
    let vertex_count = u32_at(8);
    let index_type = packed[12];
    if index_type > 1 {
        return Err("Invalid packed mesh index type".into());
    }
    let use_u32 = index_type == 1;
    let index_elem_bytes: usize = if use_u32 { 4 } else { 2 };
    let mut layers = [LayerRange::default(); LAYER_COUNT];
    let mut total_indices: u32 = 0;
    for i in 0..LAYER_COUNT {
        let base = 16 + i * 12;
        let elem_offset = u32_at(base);
        let count = u32_at(base + 4);
        let flat_count = u32_at(base + 8);
        if flat_count > count {
            return Err("Invalid packed mesh layer flat count".into());
        }
        let end = elem_offset
            .checked_add(count)
            .ok_or("Packed mesh index offset overflow")?;
        if end > total_indices {
            total_indices = end;
        }
        let offset_bytes = (elem_offset as usize)
            .checked_mul(index_elem_bytes)
            .and_then(|v| i32::try_from(v).ok())
            .ok_or("Packed mesh byte offset overflow")?;
        layers[i] = LayerRange {
            index_offset_bytes: offset_bytes,
            index_count: i32::try_from(count).map_err(|_| "Packed mesh count overflow")?,
            flat_index_count: i32::try_from(flat_count)
                .map_err(|_| "Packed mesh flat count overflow")?,
        };
    }
    let vertex_byte_len = (vertex_count as usize)
        .checked_mul(VERTEX_STRIDE)
        .ok_or("Packed mesh vertex byte overflow")?;
    let index_byte_len = (total_indices as usize)
        .checked_mul(index_elem_bytes)
        .ok_or("Packed mesh index byte overflow")?;
    let expected = HEADER_BYTES
        .checked_add(vertex_byte_len)
        .and_then(|v| v.checked_add(index_byte_len))
        .ok_or("Packed mesh total byte overflow")?;
    if packed.len() != expected {
        return Err("Packed mesh length mismatch".into());
    }
    let vertex_bytes = &packed[HEADER_BYTES..HEADER_BYTES + vertex_byte_len];
    let index_bytes = &packed[HEADER_BYTES + vertex_byte_len..expected];
    Ok(ParsedPackedMesh {
        feature_count,
        vertex_count,
        use_u32,
        total_indices,
        layers,
        vertex_bytes,
        index_bytes,
    })
}

fn clip_vertices(
    coordinates: &[f64],
    rings: &[u32],
    polygons: &[u32],
) -> Result<([f64; 2], Vec<f32>), String> {
    if coordinates.len() > 200_000
        || coordinates.len() % 2 != 0
        || coordinates.iter().any(|n| !n.is_finite())
        || rings.iter().any(|n| *n < 3)
        || polygons.contains(&0)
        || rings.iter().map(|n| *n as usize).sum::<usize>() * 2 != coordinates.len()
        || polygons.iter().map(|n| *n as usize).sum::<usize>() != rings.len()
    {
        return Err("Invalid coverage polygon".into());
    }
    let origin = [
        *coordinates.first().unwrap_or(&0.),
        *coordinates.get(1).unwrap_or(&0.),
    ];
    let mut output = Vec::new();
    let (mut ring_offset, mut point_offset) = (0, 0);
    for count in polygons {
        let sizes = &rings[ring_offset..ring_offset + *count as usize];
        let points = sizes.iter().map(|n| *n as usize).sum::<usize>();
        let data = &coordinates[point_offset * 2..(point_offset + points) * 2];
        let mut holes = Vec::new();
        let mut offset = sizes[0] as usize;
        for size in &sizes[1..] {
            holes.push(offset);
            offset += *size as usize;
        }
        let local: Vec<f64> = data
            .iter()
            .enumerate()
            .map(|(i, n)| n - origin[i % 2])
            .collect();
        for index in earcutr::earcut(&local, &holes, 2).map_err(|e| e.to_string())? {
            output.extend_from_slice(&[local[index * 2] as f32, local[index * 2 + 1] as f32]);
        }
        ring_offset += *count as usize;
        point_offset += points;
    }
    Ok((origin, output))
}

fn hash_clip(coordinates: &[f64], rings: &[u32], polygons: &[u32]) -> u64 {
    let mut hasher = DefaultHasher::new();
    coordinates.len().hash(&mut hasher);
    for &c in coordinates {
        c.to_bits().hash(&mut hasher);
    }
    rings.hash(&mut hasher);
    polygons.hash(&mut hasher);
    hasher.finish()
}

struct Tile {
    z: u32,
    x: u32,
    y: u32,
    vao: Option<WebGlVertexArrayObject>,
    vbo: Option<WebGlBuffer>,
    ibo: Option<WebGlBuffer>,
    index_gl_type: u32,
    gpu_bytes: u32,
    layers: [LayerRange; LAYER_COUNT],
    clip: u32,
}

struct ClipGeom {
    hash: u64,
    coordinates: Vec<f64>,
    rings: Vec<u32>,
    polygons: Vec<u32>,
    origin: [f64; 2],
    vao: WebGlVertexArrayObject,
    buffer: WebGlBuffer,
    count: i32,
}

struct ProgramHandles {
    program: WebGlProgram,
    origin: WebGlUniformLocation,
    scale: WebGlUniformLocation,
    view: WebGlUniformLocation,
    paint: WebGlUniformLocation,
    stroke: WebGlUniformLocation,
    rotation: WebGlUniformLocation,
    scene: WebGlUniformLocation,
    depth: WebGlUniformLocation,
    fallback: WebGlUniformLocation,
}

fn init_program(gl: &Gl) -> Result<ProgramHandles, JsValue> {
    let vs = compile(
        gl,
        Gl::VERTEX_SHADER,
        r#"#version 300 es
        precision highp float;
        layout(location=0) in vec2 a_position;
        layout(location=1) in vec2 a_offset;
        layout(location=2) in vec2 a_normal;
        // Height in 1/16 meters (negative = unknown roof above base); paint is never baked into vertices.
        layout(location=3) in float a_height;
        uniform vec2 u_origin; uniform float u_scale; uniform vec2 u_view;
        uniform vec3 u_paint; uniform float u_stroke; uniform vec2 u_rotation;
        // sin(pitch), cos(pitch), pixels per height-meter, shading strength
        uniform vec4 u_scene; uniform float u_depth; uniform float u_fallback;
        out vec3 color;
        void main() {
          vec2 p = u_origin + a_position * u_scale + (a_offset * 8.0) * u_stroke;
          vec2 q = vec2(u_rotation.y * p.x + u_rotation.x * p.y,
                       -u_rotation.x * p.x + u_rotation.y * p.y);
          float h = a_height * 0.0625;
          float z = (h < 0.0 ? -h - 1.0 + u_fallback : h) * u_scene.z;
          float y = q.y * u_scene.y - z * u_scene.x;
          float depth = -(q.y * u_scene.x + z * u_scene.y) / u_depth;
          gl_Position = vec4(q.x / u_view.x * 2.0, -y / u_view.y * 2.0, depth, 1.0);
          float light = length(a_normal) > 0.5 ? 0.68 + 0.24 * dot(a_normal, normalize(vec2(-0.6, -0.8))) : 1.0;
          color = u_paint * mix(1.0, light, u_scene.w);
        }
    "#,
    )?;
    let fs = compile(
        gl,
        Gl::FRAGMENT_SHADER,
        r#"#version 300 es
        precision mediump float; in vec3 color; out vec4 out_color;
        void main() { out_color = vec4(color, 1.0); }
    "#,
    )?;
    let program = gl
        .create_program()
        .ok_or_else(|| JsValue::from_str("Cannot create program"))?;
    gl.attach_shader(&program, &vs);
    gl.attach_shader(&program, &fs);
    gl.link_program(&program);
    gl.delete_shader(Some(&vs));
    gl.delete_shader(Some(&fs));
    if !gl
        .get_program_parameter(&program, Gl::LINK_STATUS)
        .as_bool()
        .unwrap_or(false)
    {
        return Err(JsValue::from_str(
            &gl.get_program_info_log(&program).unwrap_or_default(),
        ));
    }
    let uniform = |name| {
        gl.get_uniform_location(&program, name)
            .ok_or_else(|| JsValue::from_str("Missing shader uniform"))
    };
    let handles = ProgramHandles {
        origin: uniform("u_origin")?,
        scale: uniform("u_scale")?,
        view: uniform("u_view")?,
        paint: uniform("u_paint")?,
        stroke: uniform("u_stroke")?,
        rotation: uniform("u_rotation")?,
        scene: uniform("u_scene")?,
        depth: uniform("u_depth")?,
        fallback: uniform("u_fallback")?,
        program,
    };
    gl.use_program(Some(&handles.program));
    gl.disable(Gl::DEPTH_TEST);
    gl.disable(Gl::CULL_FACE);
    gl.cull_face(Gl::BACK);
    gl.front_face(Gl::CCW);
    // Default values for disabled attributes in clip VAOs.
    gl.vertex_attrib2f(1, 0.0, 0.0);
    gl.vertex_attrib2f(2, 0.0, 0.0);
    gl.vertex_attrib1f(3, 0.0);
    Ok(handles)
}

#[wasm_bindgen]
pub struct Renderer {
    gl: Gl,
    handles: ProgramHandles,
    colors: [[f32; 3]; 8],
    background: [f32; 3],
    widths: [f32; 8],
    tiles: HashMap<u32, Tile>,
    visible: Vec<u32>,
    mask: u32,
    /// Maps caller clip ID -> deduplicated ClipGeom ID (0 = empty/missing).
    clip_map: HashMap<u32, u32>,
    clip_geoms: HashMap<u32, ClipGeom>,
    next_clip_geom_id: u32,
    active_clip_geom: Cell<u32>,
    depth_enabled: Cell<bool>,
    cull_enabled: Cell<bool>,
    /// Legacy string-key adapter (only populated if string-key methods are called).
    string_ids: HashMap<String, u32>,
    next_string_id: u32,
}

#[wasm_bindgen]
impl Renderer {
    #[wasm_bindgen(constructor)]
    pub fn new(canvas: HtmlCanvasElement) -> Result<Renderer, JsValue> {
        let options = js_sys::Object::new();
        js_sys::Reflect::set(&options, &"stencil".into(), &JsValue::TRUE)?;
        let gl: Gl = canvas
            .get_context_with_context_options("webgl2", &options)?
            .ok_or_else(|| JsValue::from_str("WebGL2 is required"))?
            .dyn_into()?;
        let handles = init_program(&gl)?;
        Ok(Renderer {
            gl,
            handles,
            colors: COLORS,
            background: [0.91, 0.90, 0.84],
            widths: [1.0; 8],
            tiles: HashMap::new(),
            visible: Vec::new(),
            mask: 255,
            clip_map: HashMap::new(),
            clip_geoms: HashMap::new(),
            next_clip_geom_id: 1,
            active_clip_geom: Cell::new(u32::MAX),
            depth_enabled: Cell::new(false),
            cull_enabled: Cell::new(false),
            string_ids: HashMap::new(),
            next_string_id: 0x8000_0000,
        })
    }

    pub fn is_context_lost(&self) -> bool {
        self.gl.is_context_lost()
    }

    /// Re-initializes WebGL2 shader program and state after `webglcontextrestored`.
    /// Existing style/layer state is preserved; caller re-uploads clips and live tiles.
    pub fn restore(&mut self) -> Result<(), JsValue> {
        self.tiles.clear();
        self.visible.clear();
        self.clip_map.clear();
        self.clip_geoms.clear();
        self.string_ids.clear();
        self.next_clip_geom_id = 1;
        self.active_clip_geom.set(u32::MAX);
        self.depth_enabled.set(false);
        self.cull_enabled.set(false);
        self.handles = init_program(&self.gl)?;
        Ok(())
    }

    /// Uploads a pre-meshed `MSH1` tile payload produced by `mesh_tile` (e.g. in a Web Worker)
    /// into a single VBO + single IBO + single VAO using zero-copy typed-array views.
    pub fn upload_tile(
        &mut self,
        id: u32,
        z: u32,
        x: u32,
        y: u32,
        packed: &[u8],
    ) -> Result<u32, JsValue> {
        if z > 18 || x >= (1 << z) || y >= (1 << z) {
            return Err(JsValue::from_str("Invalid tile address"));
        }
        let parsed = parse_packed_mesh(packed).map_err(|e| JsValue::from_str(&e))?;
        let (vao, vbo, ibo, gpu_bytes) = if parsed.vertex_count == 0 || parsed.total_indices == 0 {
            (None, None, None, 0)
        } else {
            let vao = self
                .gl
                .create_vertex_array()
                .ok_or_else(|| JsValue::from_str("Cannot allocate VAO"))?;
            let vbo = self
                .gl
                .create_buffer()
                .ok_or_else(|| JsValue::from_str("Cannot allocate vertex buffer"))?;
            let ibo = self
                .gl
                .create_buffer()
                .ok_or_else(|| JsValue::from_str("Cannot allocate index buffer"))?;
            self.gl.bind_vertex_array(Some(&vao));
            self.gl.bind_buffer(Gl::ARRAY_BUFFER, Some(&vbo));
            // SAFETY: No Rust allocations occur while `view` is alive, so WASM memory cannot move.
            unsafe {
                let view = js_sys::Uint8Array::view(parsed.vertex_bytes);
                self.gl.buffer_data_with_array_buffer_view(
                    Gl::ARRAY_BUFFER,
                    &view,
                    Gl::STATIC_DRAW,
                );
            }
            self.gl.enable_vertex_attrib_array(0);
            self.gl.vertex_attrib_pointer_with_i32(
                0,
                2,
                Gl::UNSIGNED_SHORT,
                true,
                VERTEX_STRIDE as i32,
                0,
            );
            self.gl.enable_vertex_attrib_array(1);
            self.gl.vertex_attrib_pointer_with_i32(
                1,
                2,
                Gl::SHORT,
                true,
                VERTEX_STRIDE as i32,
                4,
            );
            self.gl.enable_vertex_attrib_array(2);
            self.gl.vertex_attrib_pointer_with_i32(
                2,
                2,
                Gl::BYTE,
                true,
                VERTEX_STRIDE as i32,
                8,
            );
            self.gl.enable_vertex_attrib_array(3);
            self.gl.vertex_attrib_pointer_with_i32(
                3,
                1,
                Gl::SHORT,
                false,
                VERTEX_STRIDE as i32,
                10,
            );
            self.gl.bind_buffer(Gl::ELEMENT_ARRAY_BUFFER, Some(&ibo));
            // SAFETY: No Rust allocations occur while `view` is alive, so WASM memory cannot move.
            unsafe {
                let view = js_sys::Uint8Array::view(parsed.index_bytes);
                self.gl.buffer_data_with_array_buffer_view(
                    Gl::ELEMENT_ARRAY_BUFFER,
                    &view,
                    Gl::STATIC_DRAW,
                );
            }
            self.gl.bind_vertex_array(None);
            let bytes = (parsed.vertex_bytes.len() + parsed.index_bytes.len()) as u32;
            (Some(vao), Some(vbo), Some(ibo), bytes)
        };

        if let Some(old) = self.tiles.remove(&id) {
            self.delete_tile_gpu(&old);
        }
        self.tiles.insert(
            id,
            Tile {
                z,
                x,
                y,
                vao,
                vbo,
                ibo,
                index_gl_type: if parsed.use_u32 {
                    Gl::UNSIGNED_INT
                } else {
                    Gl::UNSIGNED_SHORT
                },
                gpu_bytes,
                layers: parsed.layers,
                clip: 0,
            },
        );
        Ok(parsed.feature_count)
    }

    pub fn add_tile_id(
        &mut self,
        id: u32,
        z: u32,
        x: u32,
        y: u32,
        bytes: &[u8],
    ) -> Result<u32, JsValue> {
        let packed = mesh_tile_bytes(bytes).map_err(|e| JsValue::from_str(&e))?;
        self.upload_tile(id, z, x, y, &packed)
    }

    pub fn tile_bytes_id(&self, id: u32) -> u32 {
        self.tiles.get(&id).map(|t| t.gpu_bytes).unwrap_or(0)
    }

    pub fn remove_tile_id(&mut self, id: u32) {
        if let Some(tile) = self.tiles.remove(&id) {
            self.delete_tile_gpu(&tile);
        }
    }

    pub fn set_visible_ids(&mut self, ids: &[u32]) {
        self.visible.clear();
        self.visible.extend_from_slice(ids);
    }

    pub fn set_tile_clip_id(&mut self, id: u32, clip: u32) {
        if let Some(tile) = self.tiles.get_mut(&id) {
            tile.clip = clip;
        }
    }

    // --- Backwards-compatible string-key adapters ---
    pub fn add_tile(&mut self, z: u32, x: u32, y: u32, bytes: &[u8]) -> Result<u32, JsValue> {
        self.add_tile_part(&format!("tile/{z}/{x}/{y}"), z, x, y, bytes)
    }

    pub fn add_tile_part(
        &mut self,
        key: &str,
        z: u32,
        x: u32,
        y: u32,
        bytes: &[u8],
    ) -> Result<u32, JsValue> {
        let id = self.intern_string_id(key);
        self.add_tile_id(id, z, x, y, bytes)
    }

    /// Exact vertex+index buffer bytes retained on the GPU (driver overhead excluded).
    pub fn tile_bytes(&self, key: &str) -> u32 {
        self.string_ids
            .get(key)
            .map(|&id| self.tile_bytes_id(id))
            .unwrap_or(0)
    }

    pub fn remove_tile(&mut self, key: &str) {
        if let Some(id) = self.string_ids.remove(key) {
            self.remove_tile_id(id);
        }
    }

    pub fn set_visible(&mut self, keys: &str) {
        self.visible.clear();
        for key in keys.split(',').filter(|s| !s.is_empty()) {
            if let Some(&id) = self.string_ids.get(key) {
                self.visible.push(id);
            }
        }
    }

    pub fn set_tile_clip(&mut self, key: &str, clip: u32) {
        if let Some(&id) = self.string_ids.get(key) {
            self.set_tile_clip_id(id, clip);
        }
    }

    /// A composition owns coverage per source/layer. Coordinates are normalized
    /// Mercator; subtract the origin in f64 before uploading to preserve detail.
    /// Identical source clip polygons are deduplicated so multiple channels share one GPU mask.
    pub fn set_clip(
        &mut self,
        id: u32,
        coordinates: &[f64],
        rings: &[u32],
        polygons: &[u32],
    ) -> Result<(), JsValue> {
        if id == 0 {
            return Err(JsValue::from_str("Clip zero is reserved"));
        }
        let hash = hash_clip(coordinates, rings, polygons);
        if let Some((&geom_id, _)) = self.clip_geoms.iter().find(|(_, g)| {
            g.hash == hash
                && g.coordinates == coordinates
                && g.rings == rings
                && g.polygons == polygons
        }) {
            self.clip_map.insert(id, geom_id);
            return Ok(());
        }
        let (origin, vertices) =
            clip_vertices(coordinates, rings, polygons).map_err(|e| JsValue::from_str(&e))?;
        let vao = self
            .gl
            .create_vertex_array()
            .ok_or_else(|| JsValue::from_str("Cannot allocate clip VAO"))?;
        let buffer = self
            .gl
            .create_buffer()
            .ok_or_else(|| JsValue::from_str("Cannot allocate clip"))?;
        self.gl.bind_vertex_array(Some(&vao));
        self.gl.bind_buffer(Gl::ARRAY_BUFFER, Some(&buffer));
        // SAFETY: No Rust allocations occur while `view` is alive.
        unsafe {
            let view = js_sys::Float32Array::view(vertices.as_slice());
            self.gl
                .buffer_data_with_array_buffer_view(Gl::ARRAY_BUFFER, &view, Gl::STATIC_DRAW);
        }
        self.gl.enable_vertex_attrib_array(0);
        self.gl
            .vertex_attrib_pointer_with_i32(0, 2, Gl::FLOAT, false, 8, 0);
        self.gl.disable_vertex_attrib_array(1);
        self.gl.disable_vertex_attrib_array(2);
        self.gl.disable_vertex_attrib_array(3);
        self.gl.bind_vertex_array(None);

        let geom_id = self.next_clip_geom_id;
        self.next_clip_geom_id = self.next_clip_geom_id.wrapping_add(1).max(1);
        self.clip_geoms.insert(
            geom_id,
            ClipGeom {
                hash,
                coordinates: coordinates.to_vec(),
                rings: rings.to_vec(),
                polygons: polygons.to_vec(),
                origin,
                vao,
                buffer,
                count: (vertices.len() / 2) as i32,
            },
        );
        self.clip_map.insert(id, geom_id);
        Ok(())
    }

    pub fn unique_clip_count(&self) -> u32 {
        self.clip_geoms.len() as u32
    }

    pub fn clear_clips(&mut self) {
        for clip in self.clip_geoms.values() {
            self.gl.delete_vertex_array(Some(&clip.vao));
            self.gl.delete_buffer(Some(&clip.buffer));
        }
        self.clip_geoms.clear();
        self.clip_map.clear();
        self.next_clip_geom_id = 1;
    }

    pub fn set_layers(&mut self, mask: u32) {
        self.mask = mask;
    }

    pub fn set_style(
        &mut self,
        background: &[f32],
        colors: &[f32],
        widths: &[f32],
    ) -> Result<(), JsValue> {
        if background.len() != 3
            || colors.len() != 24
            || widths.len() != 8
            || background
                .iter()
                .chain(colors)
                .any(|v| !v.is_finite() || !(0. ..=1.).contains(v))
            || widths.iter().enumerate().any(|(i, v)| {
                !v.is_finite()
                    || if i == 2 {
                        !(0. ..=2.).contains(v)
                    } else if i == 3 || i == 4 {
                        // Road style 1x compiles to the slimmer 0.5 GPU multiplier.
                        !(0.125..=2.).contains(v)
                    } else {
                        !(0.25..=4.).contains(v)
                    }
            })
        {
            return Err(JsValue::from_str("Invalid style uniforms"));
        }
        self.background.copy_from_slice(background);
        for (target, color) in self.colors.iter_mut().zip(colors.chunks_exact(3)) {
            target.copy_from_slice(color);
        }
        self.widths.copy_from_slice(widths);
        Ok(())
    }

    pub fn clear(&mut self) {
        let tiles: Vec<Tile> = self.tiles.drain().map(|(_, t)| t).collect();
        for tile in &tiles {
            self.delete_tile_gpu(tile);
        }
        self.visible.clear();
        self.string_ids.clear();
    }

    pub fn render(
        &self,
        cx: f64,
        cy: f64,
        zoom: f64,
        width: f64,
        height: f64,
        pixel_ratio: f64,
        pitch: f64,
        bearing: f64,
        height_scale: f64,
        fallback_height: f64,
        shading: f64,
    ) -> u32 {
        if self.gl.is_context_lost() {
            return 0;
        }
        self.active_clip_geom.set(u32::MAX);
        self.depth_enabled.set(false);
        self.gl.disable(Gl::STENCIL_TEST);
        self.gl.disable(Gl::DEPTH_TEST);
        self.gl.disable(Gl::CULL_FACE);
        self.gl.viewport(
            0,
            0,
            (width * pixel_ratio) as i32,
            (height * pixel_ratio) as i32,
        );
        self.gl.clear_color(
            self.background[0],
            self.background[1],
            self.background[2],
            1.0,
        );

        let world = 256.0 * 2.0_f64.powf(zoom);
        let pitch_deg = pitch.clamp(0.0, 65.0);
        let pitch_rad = pitch_deg.to_radians();
        let bearing_rad = bearing.to_radians();
        let latitude = (std::f64::consts::PI * (1.0 - 2.0 * cy)).sinh().atan();
        let height_px =
            (height_scale.clamp(0.0, 3.0) * world / (40075016.686 * latitude.cos())) as f32;
        let extruded = height_px > 0.0;
        let use_3d = extruded && pitch_deg > 0.0;

        // Skip depth clear in 2D (pitch == 0 or unextruded).
        if use_3d {
            self.gl.depth_mask(true);
            self.gl.clear(Gl::COLOR_BUFFER_BIT | Gl::DEPTH_BUFFER_BIT);
        } else {
            self.gl.clear(Gl::COLOR_BUFFER_BIT);
        }

        self.depth_enabled.set(false);
        self.cull_enabled.set(false);
        self.gl.use_program(Some(&self.handles.program));
        self.gl
            .uniform2f(Some(&self.handles.view), width as f32, height as f32);
        self.gl.uniform1f(
            Some(&self.handles.fallback),
            fallback_height.clamp(1.0, 100.0) as f32,
        );
        self.gl.uniform2f(
            Some(&self.handles.rotation),
            bearing_rad.sin() as f32,
            bearing_rad.cos() as f32,
        );
        self.gl.uniform4f(
            Some(&self.handles.scene),
            pitch_rad.sin() as f32,
            pitch_rad.cos() as f32,
            if use_3d { height_px } else { 0.0 },
            if use_3d {
                shading.clamp(0.0, 1.0) as f32
            } else {
                0.0
            },
        );
        self.gl.uniform1f(
            Some(&self.handles.depth),
            width.max(height) as f32 * 8.0 + height_px * 2100.0 * 4.0,
        );

        // Group visible tiles by deduplicated clip geometry ID so draws batch cleanly by clip mask.
        let mut groups: Vec<(u32, Vec<&Tile>)> = Vec::new();
        for &tile_id in &self.visible {
            let Some(tile) = self.tiles.get(&tile_id) else {
                continue;
            };
            let geom_id = if tile.clip == 0 {
                0
            } else {
                // Missing clip IDs resolve to u32::MAX - 1 (intentionally invisible empty mask).
                self.clip_map
                    .get(&tile.clip)
                    .copied()
                    .unwrap_or(u32::MAX - 1)
            };
            if let Some(group) = groups.iter_mut().find(|(g, _)| *g == geom_id) {
                group.1.push(tile);
            } else {
                groups.push((geom_id, vec![tile]));
            }
        }

        // Fast path: <= 8 unique clip masks -> populate 8 stencil bitplanes ONCE for the whole frame!
        let mut bitplane_slots: Vec<(u32, u32)> = Vec::new();
        let nonzero_geoms: Vec<u32> = groups
            .iter()
            .map(|(g, _)| *g)
            .filter(|&g| g != 0)
            .collect();
        let use_bitplanes = !nonzero_geoms.is_empty() && nonzero_geoms.len() <= 8;
        if use_bitplanes {
            self.gl.enable(Gl::STENCIL_TEST);
            self.gl.stencil_mask(0xFF);
            self.gl.clear_stencil(0);
            self.gl.clear(Gl::STENCIL_BUFFER_BIT);
            self.gl.color_mask(false, false, false, false);
            for (slot, &geom_id) in nonzero_geoms.iter().enumerate() {
                let bit = 1u32 << slot;
                bitplane_slots.push((geom_id, bit));
                if let Some(clip) = self.clip_geoms.get(&geom_id) {
                    self.gl.stencil_mask(bit);
                    self.gl.stencil_func(Gl::ALWAYS, bit as i32, bit);
                    self.gl.stencil_op(Gl::KEEP, Gl::KEEP, Gl::REPLACE);
                    self.draw_clip_geom(clip, cx, cy, world);
                }
            }
            self.gl.color_mask(true, true, true, true);
            self.gl.stencil_mask(0);
            self.gl.stencil_op(Gl::KEEP, Gl::KEEP, Gl::KEEP);
            self.gl.disable(Gl::STENCIL_TEST);
        }

        let order = if use_3d {
            [0, 1, 5, 6, 3, 4, 7, 2]
        } else {
            [0, 1, 2, 5, 6, 3, 4, 7]
        };
        let mut triangles = 0;

        for layer_id in order {
            if layer_id == 3 {
                for class in [3, 4] {
                    if self.mask & (1 << class) == 0 {
                        continue;
                    }
                    let border = ((zoom - 11.0) / 5.0).clamp(0.0, 1.0) as f32 * 0.65;
                    if border == 0.0 {
                        continue;
                    }
                    let color = self.colors[class];
                    self.gl.uniform3f(
                        Some(&self.handles.paint),
                        color[0] * 0.8,
                        color[1] * 0.8,
                        color[2] * 0.8,
                    );
                    self.gl.uniform1f(
                        Some(&self.handles.stroke),
                        (line_width(class, zoom) + 2.0 * border) * self.widths[class]
                            / base_line_width(class),
                    );
                    triangles += self.draw_pass(
                        &groups,
                        class,
                        cx,
                        cy,
                        world,
                        use_3d,
                        use_bitplanes,
                        &bitplane_slots,
                    );
                }
            }
            if self.mask & (1 << layer_id) == 0 {
                continue;
            }
            if layer_id == 5 {
                // A narrow casing separates footways/trails from similarly colored land.
                let border = ((zoom - 13.0) / 3.0).clamp(0.0, 1.0) as f32 * 0.4;
                if border > 0.0 {
                    let color = self.colors[5];
                    self.gl.uniform3f(
                        Some(&self.handles.paint),
                        color[0] * 0.8,
                        color[1] * 0.8,
                        color[2] * 0.8,
                    );
                    self.gl.uniform1f(
                        Some(&self.handles.stroke),
                        (line_width(5, zoom) + 2.0 * border) * self.widths[5] / base_line_width(5),
                    );
                    triangles += self.draw_pass(
                        &groups,
                        5,
                        cx,
                        cy,
                        world,
                        use_3d,
                        use_bitplanes,
                        &bitplane_slots,
                    );
                }
            }
            if layer_id == 2 && use_3d {
                self.gl.enable(Gl::DEPTH_TEST);
                self.depth_enabled.set(true);
                self.gl.depth_func(Gl::LEQUAL);
                self.gl.enable(Gl::CULL_FACE);
                self.cull_enabled.set(true);
                // Push filled faces slightly back so coplanar roof edges remain stable.
                self.gl.enable(Gl::POLYGON_OFFSET_FILL);
                self.gl.polygon_offset(1.0, 1.0);
            }
            let color = self.colors[layer_id];
            self.gl
                .uniform3f(Some(&self.handles.paint), color[0], color[1], color[2]);
            let stroke = if matches!(layer_id, 1 | 3..=6) {
                self.widths[layer_id] * line_width(layer_id, zoom) / base_line_width(layer_id)
            } else {
                self.widths[layer_id]
            };
            self.gl.uniform1f(Some(&self.handles.stroke), stroke);
            triangles += self.draw_pass(
                &groups,
                layer_id,
                cx,
                cy,
                world,
                use_3d,
                use_bitplanes,
                &bitplane_slots,
            );
            if layer_id == 6 {
                // Railways are stored as centerlines. A lighter inset leaves two dark rails.
                let inset = ((zoom - 13.0) / 3.0).clamp(0.0, 1.0) as f32;
                if inset > 0.0 {
                    let color = self.colors[6].map(|c| c + (1.0 - c) * 0.7 * inset);
                    self.gl
                        .uniform3f(Some(&self.handles.paint), color[0], color[1], color[2]);
                    self.gl
                        .uniform1f(Some(&self.handles.stroke), stroke * 0.45);
                    triangles += self.draw_pass(
                        &groups,
                        6,
                        cx,
                        cy,
                        world,
                        use_3d,
                        use_bitplanes,
                        &bitplane_slots,
                    );
                }
            }
            if layer_id == 2 {
                if use_3d {
                    self.gl.disable(Gl::POLYGON_OFFSET_FILL);
                    self.gl.disable(Gl::CULL_FACE);
                    self.cull_enabled.set(false);
                }
                // Draw after all building fills, so hidden roof edges stay occluded in 3D.
                let contrast = ((zoom - 13.0) / 2.0).clamp(0.0, 1.0) as f32 * 0.24;
                if self.widths[2] > 0.0 && contrast > 0.0 {
                    self.gl.uniform3f(
                        Some(&self.handles.paint),
                        color[0] * (1.0 - contrast),
                        color[1] * (1.0 - contrast),
                        color[2] * (1.0 - contrast),
                    );
                    if use_3d {
                        self.gl.depth_mask(false);
                    }
                    triangles += self.draw_pass(
                        &groups,
                        8,
                        cx,
                        cy,
                        world,
                        true,
                        use_bitplanes,
                        &bitplane_slots,
                    );
                    if use_3d {
                        self.gl.depth_mask(true);
                    }
                }
            }
        }
        self.gl.bind_vertex_array(None);
        self.gl.disable(Gl::DEPTH_TEST);
        self.gl.disable(Gl::CULL_FACE);
        self.gl.disable(Gl::STENCIL_TEST);
        self.depth_enabled.set(false);
        self.cull_enabled.set(false);
        triangles
    }
}

impl Renderer {
    fn intern_string_id(&mut self, key: &str) -> u32 {
        if let Some(&id) = self.string_ids.get(key) {
            return id;
        }
        let id = self.next_string_id;
        self.next_string_id = self.next_string_id.wrapping_add(1);
        self.string_ids.insert(key.to_owned(), id);
        id
    }

    fn delete_tile_gpu(&self, tile: &Tile) {
        self.gl.delete_vertex_array(tile.vao.as_ref());
        self.gl.delete_buffer(tile.vbo.as_ref());
        self.gl.delete_buffer(tile.ibo.as_ref());
    }

    fn draw_clip_geom(&self, clip: &ClipGeom, cx: f64, cy: f64, world: f64) {
        self.gl.uniform2f(
            Some(&self.handles.origin),
            ((clip.origin[0] - cx) * world) as f32,
            ((clip.origin[1] - cy) * world) as f32,
        );
        self.gl
            .uniform1f(Some(&self.handles.scale), world as f32);
        self.gl.bind_vertex_array(Some(&clip.vao));
        self.gl.draw_arrays(Gl::TRIANGLES, 0, clip.count);
    }

    fn activate_clip_geom(
        &self,
        geom_id: u32,
        cx: f64,
        cy: f64,
        world: f64,
        use_bitplanes: bool,
        bitplane_slots: &[(u32, u32)],
    ) {
        if self.active_clip_geom.get() == geom_id {
            return;
        }
        self.active_clip_geom.set(geom_id);
        if geom_id == 0 {
            self.gl.disable(Gl::STENCIL_TEST);
            return;
        }
        if use_bitplanes {
            let bit = bitplane_slots
                .iter()
                .find(|(g, _)| *g == geom_id)
                .map(|(_, b)| *b)
                .unwrap_or(0);
            self.gl.enable(Gl::STENCIL_TEST);
            self.gl.stencil_func(Gl::EQUAL, bit as i32, bit);
            return;
        }
        // Fallback for >8 unique clip masks: single clear per clip group using tracked depth flag
        // (never calls synchronous gl.is_enabled()).
        self.gl.enable(Gl::STENCIL_TEST);
        self.gl.stencil_mask(0xFF);
        self.gl.clear_stencil(0);
        self.gl.clear(Gl::STENCIL_BUFFER_BIT);
        self.gl.stencil_func(Gl::ALWAYS, 1, 0xFF);
        self.gl.stencil_op(Gl::KEEP, Gl::KEEP, Gl::REPLACE);
        let depth = self.depth_enabled.get();
        let cull = self.cull_enabled.get();
        if depth {
            self.gl.disable(Gl::DEPTH_TEST);
        }
        if cull {
            self.gl.disable(Gl::CULL_FACE);
        }
        self.gl.color_mask(false, false, false, false);
        if let Some(clip) = self.clip_geoms.get(&geom_id) {
            self.draw_clip_geom(clip, cx, cy, world);
        }
        self.gl.color_mask(true, true, true, true);
        if depth {
            self.gl.enable(Gl::DEPTH_TEST);
        }
        if cull {
            self.gl.enable(Gl::CULL_FACE);
        }
        self.gl.stencil_mask(0);
        self.gl.stencil_func(Gl::EQUAL, 1, 0xFF);
        self.gl.stencil_op(Gl::KEEP, Gl::KEEP, Gl::KEEP);
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_pass(
        &self,
        groups: &[(u32, Vec<&Tile>)],
        layer_idx: usize,
        cx: f64,
        cy: f64,
        world: f64,
        extruded: bool,
        use_bitplanes: bool,
        bitplane_slots: &[(u32, u32)],
    ) -> u32 {
        let mut triangles = 0;
        // Visit the currently active clip group first to maximize stencil reuse in overflow mode.
        let active = self.active_clip_geom.get();
        let active_pos = groups.iter().position(|(g, _)| *g == active);
        let iter_order = active_pos.into_iter().chain(
            (0..groups.len()).filter(move |&idx| Some(idx) != active_pos),
        );
        for idx in iter_order {
            let (geom_id, tiles) = &groups[idx];
            let mut activated = false;
            for tile in tiles {
                let layer = &tile.layers[layer_idx];
                let count = if extruded {
                    layer.index_count
                } else {
                    layer.flat_index_count
                };
                if count == 0 {
                    continue;
                }
                let Some(vao) = tile.vao.as_ref() else {
                    continue;
                };
                if !activated {
                    self.activate_clip_geom(
                        *geom_id,
                        cx,
                        cy,
                        world,
                        use_bitplanes,
                        bitplane_slots,
                    );
                    activated = true;
                }
                let n = 2.0_f64.powi(tile.z as i32);
                self.gl.uniform2f(
                    Some(&self.handles.origin),
                    ((tile.x as f64 / n - cx) * world) as f32,
                    ((tile.y as f64 / n - cy) * world) as f32,
                );
                self.gl
                    .uniform1f(Some(&self.handles.scale), (world / n) as f32);
                self.gl.bind_vertex_array(Some(vao));
                self.gl.draw_elements_with_i32(
                    Gl::TRIANGLES,
                    count,
                    tile.index_gl_type,
                    layer.index_offset_bytes,
                );
                triangles += count as u32 / 3;
            }
        }
        triangles
    }
}

impl Drop for Renderer {
    fn drop(&mut self) {
        self.clear();
        self.clear_clips();
        self.gl.delete_program(Some(&self.handles.program));
    }
}

fn compile(gl: &Gl, kind: u32, source: &str) -> Result<WebGlShader, JsValue> {
    let shader = gl
        .create_shader(kind)
        .ok_or_else(|| JsValue::from_str("Cannot create shader"))?;
    gl.shader_source(&shader, source);
    gl.compile_shader(&shader);
    if gl
        .get_shader_parameter(&shader, Gl::COMPILE_STATUS)
        .as_bool()
        .unwrap_or(false)
    {
        Ok(shader)
    } else {
        Err(JsValue::from_str(
            &gl.get_shader_info_log(&shader).unwrap_or_default(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct UnpackedVertex {
        x: f32,
        y: f32,
        ox: f32,
        oy: f32,
        nx: f32,
        ny: f32,
        h: f32,
    }

    fn unpack_layer(packed: &[u8], layer_idx: usize, extruded: bool) -> Vec<UnpackedVertex> {
        let parsed = parse_packed_mesh(packed).unwrap();
        let range = parsed.layers[layer_idx];
        let count = if extruded {
            range.index_count
        } else {
            range.flat_index_count
        } as usize;
        let stride = if parsed.use_u32 { 4 } else { 2 };
        let start = range.index_offset_bytes as usize;
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let off = start + i * stride;
            let idx = if parsed.use_u32 {
                u32::from_le_bytes(parsed.index_bytes[off..off + 4].try_into().unwrap()) as usize
            } else {
                u16::from_le_bytes(parsed.index_bytes[off..off + 2].try_into().unwrap()) as usize
            };
            let v = &parsed.vertex_bytes[idx * VERTEX_STRIDE..(idx + 1) * VERTEX_STRIDE];
            let x = u16::from_le_bytes([v[0], v[1]]) as f32 / 65535.0;
            let y = u16::from_le_bytes([v[2], v[3]]) as f32 / 65535.0;
            let ox = (i16::from_le_bytes([v[4], v[5]]) as f32 / 32767.0) * OFFSET_SCALE;
            let oy = (i16::from_le_bytes([v[6], v[7]]) as f32 / 32767.0) * OFFSET_SCALE;
            let nx = (v[8] as i8) as f32 / 127.0;
            let ny = (v[9] as i8) as f32 / 127.0;
            let h = i16::from_le_bytes([v[10], v[11]]) as f32 / HEIGHT_SCALE;
            out.push(UnpackedVertex {
                x,
                y,
                ox,
                oy,
                nx,
                ny,
                h,
            });
        }
        out
    }

    fn ndc_project(v: &UnpackedVertex, bearing_deg: f64, pitch_deg: f64) -> [f64; 2] {
        let b = bearing_deg.to_radians();
        let p = pitch_deg.to_radians();
        let qx = b.cos() * v.x as f64 + b.sin() * v.y as f64;
        let qy = -b.sin() * v.x as f64 + b.cos() * v.y as f64;
        let z = v.h.max(0.0) as f64 * 0.01;
        let y = qy * p.cos() - z * p.sin();
        [qx, -y]
    }

    #[test]
    fn u16_position_roundtrips_losslessly_across_full_range() {
        for raw in 0u16..=u16::MAX {
            let f = raw as f32 / 65535.0;
            assert_eq!(encode_pos(f), raw);
        }
    }

    #[test]
    fn composition_clip_preserves_holes_and_local_precision() {
        let coordinates = [
            0.5, 0.5, 0.51, 0.5, 0.51, 0.51, 0.5, 0.51, 0.502, 0.502, 0.508, 0.502, 0.508, 0.508,
            0.502, 0.508, 0.7, 0.7, 0.702, 0.7, 0.702, 0.702, 0.7, 0.702,
        ];
        let (origin, vertices) = clip_vertices(&coordinates, &[4, 4, 4], &[2, 1]).unwrap();
        assert_eq!(origin, [0.5, 0.5]);
        let area: f32 = vertices
            .chunks_exact(6)
            .map(|t| ((t[2] - t[0]) * (t[5] - t[1]) - (t[4] - t[0]) * (t[3] - t[1])).abs() / 2.)
            .sum();
        assert!((area - (0.01 * 0.01 - 0.006 * 0.006 + 0.002 * 0.002)).abs() < 1e-9);
        assert!(clip_vertices(&coordinates, &[4, 4, 4], &[1]).is_err());
        assert!(clip_vertices(&[f64::NAN, 0.], &[1], &[1]).is_err());
        let tiny = [0.5, 0.5, 0.500000001, 0.5, 0.5, 0.500000001];
        let (_, vertices) = clip_vertices(&tiny, &[3], &[1]).unwrap();
        assert_eq!(vertices.len(), 6);
        assert!(vertices.iter().any(|n| *n > 0. && *n < 0.00000001));
    }

    #[test]
    fn linear_feature_bends_are_filled_and_duplicate_points_are_safe() {
        for class in [1, 3, 4, 5, 6] {
            let feature = Feature {
                class,
                kind: 2,
                height: -1.,
                min_height: 0.,
                rings: vec![vec![[0., 0.], [1., 0.], [1., 0.], [1., 1.]]],
            };
            let packed = mesh_features_packed(&[feature]).unwrap();
            let verts = unpack_layer(&packed, class, false);
            assert!(!verts.is_empty());
            let point = [1.05, -0.05];
            let covers = verts.chunks_exact(3).any(|t| {
                let p: Vec<_> = t
                    .iter()
                    .map(|v| {
                        [
                            v.x + v.ox * 0.4 / base_line_width(class),
                            v.y + v.oy * 0.4 / base_line_width(class),
                        ]
                    })
                    .collect();
                let signs: Vec<_> = (0..3)
                    .map(|i| {
                        let a = p[i];
                        let b = p[(i + 1) % 3];
                        (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0])
                    })
                    .collect();
                signs.iter().all(|x| *x >= 0.) || signs.iter().all(|x| *x <= 0.)
            });
            assert!(
                covers,
                "Class {class} must not leave a gap at the outer corner"
            );
        }
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        line_indexed(&mut verts, &mut indices, &[[0., 0.], [0., 0.]], 1., true);
        assert!(indices.is_empty());
    }

    #[test]
    fn water_area_vertices_are_unaffected_by_stroke_width() {
        let feature = Feature {
            class: 1,
            kind: 3,
            height: -1.,
            min_height: 0.,
            rings: vec![vec![[0., 0.], [1., 0.], [1., 1.], [0., 1.], [0., 0.]]],
        };
        let packed = mesh_features_packed(&[feature]).unwrap();
        let verts = unpack_layer(&packed, 1, false);
        assert!(!verts.is_empty());
        assert!(verts.iter().all(|v| v.ox == 0.0 && v.oy == 0.0));
    }

    #[test]
    fn road_widths_are_continuous_and_preserve_class_hierarchy() {
        for z in [12., 14., 15., 16., 18., 20.] {
            assert!(line_width(4, z) > line_width(3, z));
            assert!(line_width(3, z) > line_width(5, z));
            assert!((line_width(3, z - 0.0001) - line_width(3, z + 0.0001)).abs() < 0.001);
        }
        assert_eq!(line_width(3, 16.), 6.);
        assert_eq!(line_width(4, 16.), 10.);
        assert_eq!(line_width(5, 16.), 2.2);
        for class in [1, 5, 6] {
            for z in [9., 12., 13., 14., 15., 16., 18., 20.] {
                assert!(
                    (line_width(class, z - 0.0001) - line_width(class, z + 0.0001)).abs() < 0.001
                );
            }
            assert!(line_width(class, 20.) > line_width(class, 16.));
            assert!(line_width(class, 16.) > line_width(class, 14.));
        }
    }

    #[test]
    fn building_edges_and_walls_omit_tile_clip_borders() {
        let f = Feature {
            class: 2,
            kind: 3,
            height: 24.,
            min_height: 6.,
            rings: vec![
                vec![[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9], [0.1, 0.1]],
                vec![[0.3, 0.3], [0.3, 0.7], [0.7, 0.7], [0.7, 0.3], [0.3, 0.3]],
            ],
        };
        let packed = mesh_features_packed(&[f]).unwrap();
        let edges = unpack_layer(&packed, 8, true);
        assert_eq!(edges.len(), 8 * 6);
        assert!(edges
            .iter()
            .all(|v| (v.h - 24.0).abs() < 1e-4 && (v.ox.hypot(v.oy) - 0.5).abs() < 2e-3));

        // Building clipped along x=0 and y=0 borders: only 2 interior segments produce walls & edges.
        let cut = Feature {
            class: 2,
            kind: 3,
            height: -1.,
            min_height: 3.,
            rings: vec![vec![[0., 0.], [0.5, 0.], [0.5, 0.5], [0., 0.5], [0., 0.]]],
        };
        let packed_cut = mesh_features_packed(&[cut]).unwrap();
        let edges_cut = unpack_layer(&packed_cut, 8, true);
        assert_eq!(edges_cut.len(), 2 * 6);
        assert!(edges_cut.iter().all(|v| (v.h - -4.0).abs() < 1e-4));
        let parsed_cut = parse_packed_mesh(&packed_cut).unwrap();
        let wall_indices = parsed_cut.layers[2].index_count - parsed_cut.layers[2].flat_index_count;
        assert_eq!(wall_indices, 2 * 6);

        let water = Feature {
            class: 1,
            kind: 3,
            height: -1.,
            min_height: 0.,
            rings: vec![vec![[0., 0.], [0.5, 0.], [0.5, 0.5], [0., 0.]]],
        };
        let packed_water = mesh_features_packed(&[water]).unwrap();
        assert!(unpack_layer(&packed_water, 8, true).is_empty());
    }

    #[test]
    fn heights_survive_decode_into_roofs_and_elevated_wall_bases() {
        let mut bytes = b"TIL2".to_vec();
        bytes.extend(1_u32.to_le_bytes());
        bytes.extend([2, 3, 1, 0]);
        bytes.extend(24_f32.to_le_bytes());
        bytes.extend(6_f32.to_le_bytes());
        bytes.push(5);
        bytes.extend(5_u32.to_le_bytes());
        for p in [
            [6554_u16, 6554],
            [58981, 6554],
            [58981, 58981],
            [6554, 58981],
            [6554, 6554],
        ] {
            bytes.extend(p[0].to_le_bytes());
            bytes.extend(p[1].to_le_bytes());
        }
        let packed = mesh_tile_bytes(&bytes).unwrap();
        let parsed = parse_packed_mesh(&packed).unwrap();
        let roofs = unpack_layer(&packed, 2, false);
        let all = unpack_layer(&packed, 2, true);
        let walls = &all[roofs.len()..];
        assert!(!roofs.is_empty());
        assert_eq!(walls.len(), 4 * 6);
        assert!(roofs.iter().all(|v| (v.h - 24.0).abs() < 1e-4));
        assert!(walls
            .iter()
            .all(|v| (v.h - 6.0).abs() < 1e-4 || (v.h - 24.0).abs() < 1e-4));
        let edges = unpack_layer(&packed, 8, true);
        let legacy_bytes = (all.len() + edges.len()) * 28;
        let packed_bytes = parsed.vertex_bytes.len() + parsed.index_bytes.len();
        assert!(
            packed_bytes * 2 < legacy_bytes,
            "Packed indexed GPU bytes ({packed_bytes}) should cut >50% vs legacy unindexed ({legacy_bytes})"
        );

        bytes[12..16].copy_from_slice(&(-1_f32).to_le_bytes());
        bytes[20] = 4;
        let unknown = decode(&bytes).unwrap();
        assert_eq!(roof_height(&unknown[0]), -7.); // Shader adds the fallback above this 6 m base.
        bytes[12..16].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(decode(&bytes).is_err());
        bytes[12..16].copy_from_slice(&24_f32.to_le_bytes());
        bytes[20] = 5;
        bytes[16..20].copy_from_slice(&25_f32.to_le_bytes());
        assert!(decode(&bytes).is_err());
    }

    #[test]
    fn rejects_truncated_and_unknown_tiles() {
        assert!(decode(b"TIL1").is_err());
        assert!(decode(b"MVT10000").is_err());
        assert!(decode(&[84, 73, 76, 49, 1, 0, 0, 0, 9, 1, 0, 0]).is_err());
        assert!(parse_packed_mesh(b"BAD1").is_err());
    }

    #[test]
    fn decodes_and_meshes_a_line() {
        let bytes = [
            84, 73, 76, 49, 1, 0, 0, 0, 4, 2, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255,
        ];
        let packed = mesh_tile_bytes(&bytes).unwrap();
        let parsed = parse_packed_mesh(&packed).unwrap();
        assert_eq!(parsed.layers[4].index_count, 6);
        // 4 unique vertices * 12 B + 6 u16 indices * 2 B = 60 B (vs 168 B legacy = 64% reduction)
        assert_eq!(parsed.vertex_bytes.len(), 4 * 12);
        assert_eq!(parsed.index_bytes.len(), 6 * 2);
    }

    #[test]
    fn building_roofs_and_walls_have_consistent_ccw_ndc_winding_for_cull_face() {
        for reversed in [false, true] {
            let mut outer = vec![[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9], [0.1, 0.1]];
            let mut hole = vec![
                [0.3, 0.3],
                [0.3, 0.7],
                [0.7, 0.7],
                [0.7, 0.3],
                [0.3, 0.3],
            ];
            if reversed {
                outer.reverse();
                hole.reverse();
            }
            let features = vec![Feature {
                class: 2,
                kind: 3,
                height: 20.0,
                min_height: 0.0,
                rings: vec![outer, hole],
            }];
            let packed = mesh_features_packed(&features).unwrap();
            let roofs = unpack_layer(&packed, 2, false);
            let all = unpack_layer(&packed, 2, true);
            let walls = &all[roofs.len()..];
            assert_eq!(walls.len(), 8 * 6);

            let area: f32 = roofs
                .chunks_exact(3)
                .map(|t| {
                    ((t[1].x - t[0].x) * (t[2].y - t[0].y) - (t[2].x - t[0].x) * (t[1].y - t[0].y))
                        .abs()
                        / 2.0
                })
                .sum();
            assert!((area - (0.8 * 0.8 - 0.4 * 0.4)).abs() < 1e-3);

            for bearing in [-135.0, -37.0, 0.0, 45.0, 90.0, 180.0] {
                for pitch in [15.0, 45.0, 65.0] {
                    // Every roof triangle must be front-facing (CCW in NDC -> cross > 0).
                    for tri in roofs.chunks_exact(3) {
                        let a = ndc_project(&tri[0], bearing, pitch);
                        let b = ndc_project(&tri[1], bearing, pitch);
                        let c = ndc_project(&tri[2], bearing, pitch);
                        let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                        assert!(
                            cross > 0.0,
                            "Roof triangle must be CCW in NDC (reversed={reversed}, bearing={bearing}, pitch={pitch})"
                        );
                    }
                    // Every wall facing the viewer (rotated outward normal.y > 0) must be CCW;
                    // every back-facing wall (rotated outward normal.y < 0) must be CW (culled).
                    let br = bearing.to_radians();
                    for tri in walls.chunks_exact(3) {
                        let a = ndc_project(&tri[0], bearing, pitch);
                        let b = ndc_project(&tri[1], bearing, pitch);
                        let c = ndc_project(&tri[2], bearing, pitch);
                        let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                        let rotated_ny = -br.sin() * tri[0].nx as f64 + br.cos() * tri[0].ny as f64;
                        if rotated_ny > 0.05 {
                            assert!(
                                cross > 0.0,
                                "Front wall must be CCW in NDC (reversed={reversed}, bearing={bearing}, pitch={pitch}, ny={rotated_ny}, cross={cross})"
                            );
                        } else if rotated_ny < -0.05 {
                            assert!(
                                cross < 0.0,
                                "Back wall must be CW in NDC so CULL_FACE culls it (reversed={reversed}, bearing={bearing}, pitch={pitch}, ny={rotated_ny}, cross={cross})"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn polygon_hole_does_not_get_filled() {
        let features = vec![Feature {
            class: 0,
            kind: 3,
            height: -1.,
            min_height: 0.,
            rings: vec![
                vec![[0., 0.], [1., 0.], [1., 1.], [0., 1.], [0., 0.]],
                vec![
                    [0.25, 0.25],
                    [0.25, 0.75],
                    [0.75, 0.75],
                    [0.75, 0.25],
                    [0.25, 0.25],
                ],
            ],
        }];
        let packed = mesh_features_packed(&features).unwrap();
        let verts = unpack_layer(&packed, 0, false);
        let mut total = 0.;
        for t in verts.chunks_exact(3) {
            total += ((t[1].x - t[0].x) * (t[2].y - t[0].y)
                - (t[2].x - t[0].x) * (t[1].y - t[0].y))
            .abs()
                / 2.;
        }
        assert!((total - 0.75).abs() < 1e-4);
    }

    #[test]
    fn clip_hash_deduplicates_identical_polygons_and_distinguishes_different_ones() {
        let a = [0.1, 0.2, 0.3, 0.2, 0.3, 0.4];
        let b = [0.1, 0.2, 0.3, 0.2, 0.3, 0.4];
        let c = [0.1, 0.2, 0.35, 0.2, 0.3, 0.4];
        assert_eq!(hash_clip(&a, &[3], &[1]), hash_clip(&b, &[3], &[1]));
        assert_ne!(hash_clip(&a, &[3], &[1]), hash_clip(&c, &[3], &[1]));
    }
}
