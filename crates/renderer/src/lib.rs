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

// --- Legacy 8-class Paper base colors (backward compatible with set_style) ---
const COLORS: [[f32; 3]; 8] = [
    [0.79, 0.85, 0.72], // 0: land
    [0.41, 0.66, 0.74], // 1: water
    [0.81, 0.75, 0.67], // 2: buildings
    [1.00, 0.99, 0.97], // 3: roads (minor)
    [0.88, 0.52, 0.28], // 4: majorRoads
    [0.65, 0.58, 0.42], // 5: paths
    [0.40, 0.44, 0.43], // 6: railways
    [0.30, 0.35, 0.28], // 7: peaks
];

const DEFAULT_BACKGROUND: [f32; 3] = [0.94, 0.92, 0.87];

// --- MSH2 binary mesh format ---
const PACKED_MAGIC: &[u8; 4] = b"MSH2";
pub const PALETTE_SIZE: usize = 64;

// Cartographic draw-pass buckets inside MSH2 (single VAO per tile, zero per-subclass explosion)
const PASS_LAND: usize = 0;
const PASS_WATER_AREA: usize = 1;
const PASS_WATER_LINE: usize = 2;
const PASS_TUNNEL_ROAD: usize = 3;
const PASS_TUNNEL_RAIL: usize = 4;
const PASS_BUILDINGS: usize = 5;
const PASS_BUILDING_EDGES: usize = 6;
const PASS_PATH_SURFACE: usize = 7;
const PASS_ROAD_MINOR: usize = 8;
const PASS_ROAD_MAJOR: usize = 9;
const PASS_RAIL_SURFACE: usize = 10;
const PASS_BRIDGE_ROAD: usize = 11;
const PASS_BRIDGE_RAIL: usize = 12;
const PASS_BOUNDARY: usize = 13;
const PASS_PEAKS: usize = 14;
const PASS_COUNT: usize = 15;

const HEADER_BYTES: usize = 16 + PASS_COUNT * 12; // 196 bytes (4-byte aligned)

/// Packed 16-byte GPU vertex layout (4-byte aligned, zero-copy VBO upload):
///   offset  0..4:  a_position = [u16; 2] (UNSIGNED_SHORT, normalized -> [0, 1])
///   offset  4..8:  a_offset   = [i16; 2] (SHORT, normalized -> [-1, 1], shader * 8.0)
///   offset  8..10: a_normal   = [i8; 2]  (BYTE, normalized -> [-1, 1]; 3D wall normal or line edge [-1, +1])
///   offset 10..12: a_height   = i16      (SHORT, unnormalized -> shader * 1/16 m)
///   offset 12..16: a_style    = [u8; 4]  (UNSIGNED_BYTE: [palette_idx, flags, dash_dist, roof_seed])
const VERTEX_STRIDE: usize = 16;
const OFFSET_SCALE: f32 = 8.0;
const HEIGHT_SCALE: f32 = 16.0;
const DASH_UNITS_PER_TILE: f32 = 128.0;
const DASH_WRAP_PERIOD: f32 = 16.0;

// --- TIL3 constants matching docs/FORMAT-V4.md §4.2-4.3 & crates/osm-import/src/til3.rs ---
const TIL3_FLAG_HAS_STRINGS: u16 = 1 << 0;
const TIL3_FLAG_HAS_ELEVATION_I16: u16 = 1 << 1;
const TIL3_VALID_FLAGS: u16 = TIL3_FLAG_HAS_STRINGS | TIL3_FLAG_HAS_ELEVATION_I16;

const MAX_TILE_FEATURES: usize = 500_000;
const MAX_TILE_POINTS: usize = 3_000_000;
const MAX_TILE_STRINGS: usize = 65_536;
const HEIGHT_DM_UNKNOWN: i16 = -1;
const MAX_HEIGHT_DM: i16 = 20_000;
const ELE_UNKNOWN: i16 = i16::MIN;

const CLASS_LAND: u8 = 0;
const CLASS_WATER: u8 = 1;
const CLASS_BUILDINGS: u8 = 2;
const CLASS_ROADS: u8 = 3;
const CLASS_PATHS: u8 = 4;
const CLASS_RAIL: u8 = 5;
const CLASS_PEAKS: u8 = 6;
const CLASS_BOUNDARY: u8 = 7;

// TIL3 attr_flags bits
const ATTR_IS_BRIDGE: u16 = 1 << 0;
const ATTR_IS_TUNNEL: u16 = 1 << 1;
const ATTR_IS_UNPAVED: u16 = 1 << 4;
const ATTR_IS_INTERMITTENT: u16 = 1 << 7;
const ATTR_VALID_MASK: u16 = 0x03FF;

// TIL3 subclass enums (§4.3)
const LAND_FOREST: u8 = 1;
const LAND_PARK: u8 = 2;
const LAND_GRASS: u8 = 3;
const LAND_FARMLAND: u8 = 4;
const LAND_RESIDENTIAL: u8 = 5;
const LAND_COMMERCIAL: u8 = 6;
const LAND_INDUSTRIAL: u8 = 7;
const LAND_ROCK: u8 = 8;
const LAND_GLACIER: u8 = 9;
const LAND_SAND: u8 = 10;
const LAND_WETLAND: u8 = 11;
const LAND_CEMETERY: u8 = 12;
const LAND_MILITARY: u8 = 13;
const LAND_AERODROME: u8 = 14;
const LAND_LEISURE: u8 = 15;

const WATER_OCEAN: u8 = 1;
const WATER_LAKE: u8 = 2;
const WATER_RIVERBANK: u8 = 3;
const WATER_RIVER: u8 = 4;
const WATER_STREAM: u8 = 5;
const WATER_DOCK: u8 = 6;
const WATER_POOL: u8 = 7;

const BUILDING_RESIDENTIAL: u8 = 1;
const BUILDING_COMMERCIAL: u8 = 2;
const BUILDING_INDUSTRIAL: u8 = 3;
const BUILDING_RELIGIOUS: u8 = 4;
const BUILDING_ALPINE_HUT: u8 = 5;
const BUILDING_STATION: u8 = 6;
const BUILDING_ROOF: u8 = 7;

const ROAD_MOTORWAY: u8 = 1;
const ROAD_TRUNK: u8 = 2;
const ROAD_PRIMARY: u8 = 3;
const ROAD_SECONDARY: u8 = 4;
const ROAD_TERTIARY: u8 = 5;
const ROAD_RESIDENTIAL: u8 = 6;
const ROAD_SERVICE: u8 = 7;
const ROAD_LINK: u8 = 8;
const ROAD_FERRY: u8 = 9;

const PATH_CYCLEWAY: u8 = 1;
const PATH_FOOTWAY: u8 = 2;
const PATH_TRACK_PAVED: u8 = 3;
const PATH_TRACK_UNPAVED: u8 = 4;
const PATH_HIKING: u8 = 5;
const PATH_ALPINE: u8 = 6;
const PATH_STEPS: u8 = 7;
const PATH_PISTE: u8 = 8;

const RAIL_MAIN: u8 = 1;
const RAIL_LIGHT: u8 = 2;
const RAIL_SUBWAY: u8 = 3;
const RAIL_CABLE: u8 = 4;
const RAIL_LIFT: u8 = 5;
const RAIL_SERVICE: u8 = 6;

const PEAK_PEAK: u8 = 1;
const PEAK_VOLCANO: u8 = 2;
const PEAK_SADDLE: u8 = 3;
const PEAK_VIEWPOINT: u8 = 4;
const PEAK_ALPINE_HUT: u8 = 5;

const BOUNDARY_ADMIN_2: u8 = 1;
const BOUNDARY_ADMIN_4: u8 = 2;
const BOUNDARY_ADMIN_6: u8 = 3;
const BOUNDARY_ADMIN_8: u8 = 4;
const BOUNDARY_PROTECTED: u8 = 5;

// --- Vertex a_style.y flags ---
const STYLE_FLAG_TUNNEL: u8 = 1 << 0;
const STYLE_FLAG_BRIDGE: u8 = 1 << 1;
const STYLE_FLAG_DASHED: u8 = 1 << 2;
const STYLE_FLAG_SUBTLE_TINT: u8 = 1 << 3;
const STYLE_FLAG_MINOR_FADE: u8 = 1 << 4;
const STYLE_FLAG_RAIL_TIE: u8 = 1 << 5;
const STYLE_FLAG_LONG_DASH: u8 = 1 << 6;
const STYLE_FLAG_NO_CASING: u8 = 1 << 7;

// --- 64-slot semantic GPU palette indices (mirrored in packages/renderer/src/style.ts) ---
const PAL_LAND_GENERIC: u8 = 0;
const PAL_LAND_FOREST: u8 = 1;
const PAL_LAND_PARK: u8 = 2;
const PAL_LAND_GRASS: u8 = 3;
const PAL_LAND_FARMLAND: u8 = 4;
const PAL_LAND_RESIDENTIAL: u8 = 5;
const PAL_LAND_COMMERCIAL: u8 = 6;
const PAL_LAND_INDUSTRIAL: u8 = 7;
const PAL_LAND_ROCK: u8 = 8;
const PAL_LAND_GLACIER: u8 = 9;
const PAL_LAND_SAND: u8 = 10;
const PAL_LAND_WETLAND: u8 = 11;
const PAL_LAND_CEMETERY: u8 = 12;
const PAL_LAND_MILITARY: u8 = 13;
const PAL_LAND_AERODROME: u8 = 14;
const PAL_LAND_LEISURE: u8 = 15;

const PAL_WATER_GENERIC: u8 = 16;
const PAL_WATER_OCEAN: u8 = 17;
const PAL_WATER_LAKE: u8 = 18;
const PAL_WATER_RIVERBANK: u8 = 19;
const PAL_WATER_RIVER: u8 = 20;
const PAL_WATER_STREAM: u8 = 21;
const PAL_WATER_DOCK: u8 = 22;
const PAL_WATER_POOL: u8 = 23;

const PAL_BLDG_GENERIC: u8 = 24;
const PAL_BLDG_RESIDENTIAL: u8 = 25;
const PAL_BLDG_COMMERCIAL: u8 = 26;
const PAL_BLDG_INDUSTRIAL: u8 = 27;
const PAL_BLDG_RELIGIOUS: u8 = 28;
const PAL_BLDG_ALPINE_HUT: u8 = 29;
const PAL_BLDG_STATION: u8 = 30;
const PAL_BLDG_ROOF: u8 = 31;

const PAL_ROAD_MOTORWAY: u8 = 32;
const PAL_ROAD_TRUNK: u8 = 33;
const PAL_ROAD_PRIMARY: u8 = 34;
const PAL_ROAD_SECONDARY: u8 = 35;
const PAL_ROAD_TERTIARY: u8 = 36;
const PAL_ROAD_RESIDENTIAL: u8 = 37;
const PAL_ROAD_SERVICE: u8 = 38;
const PAL_ROAD_LINK: u8 = 39;
const PAL_ROAD_FERRY: u8 = 40;

const PAL_PATH_CYCLEWAY: u8 = 41;
const PAL_PATH_FOOTWAY: u8 = 42;
const PAL_PATH_TRACK_PAVED: u8 = 43;
const PAL_PATH_TRACK_UNPAVED: u8 = 44;
const PAL_PATH_HIKING: u8 = 45;
const PAL_PATH_ALPINE: u8 = 46;
const PAL_PATH_STEPS: u8 = 47;
const PAL_PATH_PISTE: u8 = 48;

const PAL_RAIL_MAIN: u8 = 49;
const PAL_RAIL_LIGHT: u8 = 50;
const PAL_RAIL_SUBWAY: u8 = 51;
const PAL_RAIL_CABLE: u8 = 52;
const PAL_RAIL_LIFT: u8 = 53;
const PAL_RAIL_SERVICE: u8 = 54;

const PAL_PEAK_PEAK: u8 = 55;
const PAL_PEAK_VOLCANO: u8 = 56;
const PAL_PEAK_SADDLE: u8 = 57;
const PAL_PEAK_VIEWPOINT: u8 = 58;
const PAL_PEAK_ALPINE_HUT: u8 = 59;

const PAL_BOUNDARY_ADMIN_2: u8 = 60;
const PAL_BOUNDARY_ADMIN_4: u8 = 61;
const PAL_BOUNDARY_ADMIN_68: u8 = 62;
const PAL_BOUNDARY_PROTECTED: u8 = 63;

// Shader pass mode values
const MODE_FILL: f32 = 0.0;
const MODE_CASING: f32 = 1.0;
const MODE_BRIDGE_CASING: f32 = 2.0;
const MODE_SHADOW_2D: f32 = 3.0;
const MODE_BUILDING_EDGE: f32 = 4.0;
const MODE_TUNNEL: f32 = 5.0;

#[derive(Clone, Debug)]
struct Feature {
    layer_class: u8,
    subclass: u8,
    kind: u8,
    attr_flags: u16,
    z_layer: i8,
    grade_rank: u8,
    height: f32,
    min_height: f32,
    ele_m: Option<i16>,
    rings: Vec<Vec<[f32; 2]>>,
}

struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> Cursor<'a> {
    #[inline]
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.pos.checked_add(n).ok_or("Tile length overflow")?;
        let value = self.bytes.get(self.pos..end).ok_or("Truncated tile")?;
        self.pos = end;
        Ok(value)
    }
    #[inline]
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    #[inline]
    fn i8(&mut self) -> Result<i8, String> {
        Ok(self.u8()? as i8)
    }
    #[inline]
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    #[inline]
    fn i16(&mut self) -> Result<i16, String> {
        Ok(i16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    #[inline]
    fn f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    #[inline]
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
}

#[inline]
fn zigzag_decode(value: u32) -> i32 {
    ((value >> 1) as i32) ^ -((value & 1) as i32)
}

#[inline]
fn read_uleb128(bytes: &[u8], pos: &mut usize) -> Result<u32, String> {
    let mut result = 0u32;
    let mut shift = 0u32;
    for _ in 0..5 {
        let byte = *bytes
            .get(*pos)
            .ok_or_else(|| "Truncated LEB128 varint in TIL3".to_owned())?;
        *pos += 1;
        if shift == 28 && (byte & 0xF0) != 0 {
            return Err("LEB128 varint overflow in TIL3".to_owned());
        }
        result |= ((byte & 0x7F) as u32) << shift;
        if (byte & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
    }
    Err("LEB128 varint exceeds 5 bytes in TIL3".to_owned())
}

fn decode_til3(bytes: &[u8]) -> Result<Vec<Feature>, String> {
    let mut c = Cursor { bytes, pos: 4 };
    let flags = c.u16()?;
    if (flags & !TIL3_VALID_FLAGS) != 0 {
        return Err(format!("Unsupported TIL3 flags: {flags:#06x}"));
    }
    let feature_count = c.u32()? as usize;
    if feature_count > MAX_TILE_FEATURES {
        return Err("Tile feature limit exceeded".into());
    }
    let has_strings = (flags & TIL3_FLAG_HAS_STRINGS) != 0;
    let has_elevation = (flags & TIL3_FLAG_HAS_ELEVATION_I16) != 0;

    let mut string_count = 0usize;
    if has_strings {
        string_count = c.u32()? as usize;
        if string_count > MAX_TILE_STRINGS {
            return Err("TIL3 string table limit exceeded".into());
        }
        for _ in 0..string_count {
            let len = c.u16()? as usize;
            let raw = c.take(len)?;
            if std::str::from_utf8(raw).is_err() {
                return Err("Invalid UTF-8 in TIL3 string table".into());
            }
        }
    }

    let mut features = Vec::with_capacity(feature_count.min(4096));
    let mut total_points = 0usize;

    for _ in 0..feature_count {
        let layer_class = c.u8()?;
        let subclass = c.u8()?;
        let geometry = c.u8()?;
        if layer_class > CLASS_BOUNDARY || !(1..=3).contains(&geometry) {
            return Err("Invalid TIL3 feature type".into());
        }
        let attr_flags = c.u16()?;
        if (attr_flags & !ATTR_VALID_MASK) != 0 {
            return Err(format!("Invalid TIL3 attr_flags: {attr_flags:#06x}"));
        }
        let z_layer = c.i8()?;
        if !(-5..=5).contains(&z_layer) {
            return Err(format!("Invalid TIL3 z_layer: {z_layer}"));
        }
        let grade_rank = c.u8()?;
        let part_count = c.u16()? as usize;

        if has_strings {
            let name_idx = c.u32()? as usize;
            let ref_idx = c.u32()? as usize;
            if name_idx > string_count || ref_idx > string_count {
                return Err("TIL3 string index out of bounds".into());
            }
        }

        let (height, min_height) = if layer_class == CLASS_BUILDINGS {
            let height_dm = c.i16()?;
            let min_h_dm = c.i16()?;
            let h_source = c.u8()?;
            let top_src = h_source & 3;
            let base_src = (h_source >> 2) & 3;
            if h_source > 10
                || top_src > 2
                || base_src > 2
                || (height_dm != HEIGHT_DM_UNKNOWN && !(1..=MAX_HEIGHT_DM).contains(&height_dm))
                || !(0..=MAX_HEIGHT_DM).contains(&min_h_dm)
                || (height_dm != HEIGHT_DM_UNKNOWN && min_h_dm >= height_dm)
                || (top_src == 0) != (height_dm == HEIGHT_DM_UNKNOWN)
            {
                return Err("Invalid TIL3 building height".into());
            }
            let h = if height_dm == HEIGHT_DM_UNKNOWN {
                -1.0
            } else {
                height_dm as f32 / 10.0
            };
            (h, min_h_dm as f32 / 10.0)
        } else {
            (-1.0, 0.0)
        };

        let ele_m = if layer_class == CLASS_PEAKS && has_elevation {
            let raw = c.i16()?;
            (raw != ELE_UNKNOWN).then_some(raw)
        } else {
            None
        };

        let mut rings = Vec::with_capacity(part_count);
        for _ in 0..part_count {
            let point_count = c.u32()? as usize;
            if point_count == 0 {
                return Err("TIL3 part has 0 points".into());
            }
            total_points = total_points
                .checked_add(point_count)
                .ok_or("Tile vertex limit overflow")?;
            if total_points > MAX_TILE_POINTS {
                return Err("Tile vertex limit exceeded".into());
            }
            let first_x = c.u16()?;
            let first_y = c.u16()?;
            let mut ring = Vec::with_capacity(point_count.min(4096));
            ring.push([first_x as f32 / 65535.0, first_y as f32 / 65535.0]);
            let mut cur_x = first_x as i32;
            let mut cur_y = first_y as i32;
            for _ in 1..point_count {
                let dx = zigzag_decode(read_uleb128(c.bytes, &mut c.pos)?);
                let dy = zigzag_decode(read_uleb128(c.bytes, &mut c.pos)?);
                cur_x += dx;
                cur_y += dy;
                if !(0..=65535).contains(&cur_x) || !(0..=65535).contains(&cur_y) {
                    return Err("TIL3 delta coordinate out of bounds".into());
                }
                ring.push([cur_x as f32 / 65535.0, cur_y as f32 / 65535.0]);
            }
            rings.push(ring);
        }

        features.push(Feature {
            layer_class,
            subclass,
            kind: geometry,
            attr_flags,
            z_layer,
            grade_rank,
            height,
            min_height,
            ele_m,
            rings,
        });
    }

    if c.pos != bytes.len() {
        return Err("Trailing tile data".into());
    }
    Ok(features)
}

fn decode_legacy_til12(bytes: &[u8], with_heights: bool) -> Result<Vec<Feature>, String> {
    let mut c = Cursor { bytes, pos: 4 };
    let count = c.u32()? as usize;
    if count > MAX_TILE_FEATURES {
        return Err("Tile feature limit exceeded".into());
    }
    let mut features = Vec::with_capacity(count.min(4096));
    let mut points = 0usize;
    for _ in 0..count {
        let class = c.u8()?;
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
            points = points
                .checked_add(count)
                .ok_or("Tile vertex limit overflow")?;
            if points > MAX_TILE_POINTS {
                return Err("Tile vertex limit exceeded".into());
            }
            let mut ring = Vec::with_capacity(count.min(4096));
            for _ in 0..count {
                ring.push([c.u16()? as f32 / 65535.0, c.u16()? as f32 / 65535.0]);
            }
            rings.push(ring);
        }
        // Map legacy 8-class TIL1/TIL2 onto unified TIL3 (layer_class, subclass)
        let (layer_class, subclass) = match class {
            0 => (CLASS_LAND, 0),
            1 => (CLASS_WATER, 0),
            2 => (CLASS_BUILDINGS, 0),
            3 => (CLASS_ROADS, ROAD_RESIDENTIAL),
            4 => (CLASS_ROADS, ROAD_MOTORWAY),
            5 => (CLASS_PATHS, PATH_FOOTWAY),
            6 => (CLASS_RAIL, RAIL_MAIN),
            7 => (CLASS_PEAKS, PEAK_PEAK),
            _ => unreachable!(),
        };
        features.push(Feature {
            layer_class,
            subclass,
            kind,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 0,
            height,
            min_height,
            ele_m: None,
            rings,
        });
    }
    if c.pos != bytes.len() {
        return Err("Trailing tile data".into());
    }
    Ok(features)
}

fn decode(bytes: &[u8]) -> Result<Vec<Feature>, String> {
    if bytes.len() < 4 {
        return Err("Truncated tile".into());
    }
    match &bytes[0..4] {
        b"TIL3" => decode_til3(bytes),
        b"TIL2" => decode_legacy_til12(bytes, true),
        b"TIL1" => decode_legacy_til12(bytes, false),
        _ => Err("Invalid tile magic".into()),
    }
}

// --- Semantic palette & cartographic metadata helpers ---

fn palette_index_for(f: &Feature) -> u8 {
    match f.layer_class {
        CLASS_LAND => match f.subclass {
            LAND_FOREST => PAL_LAND_FOREST,
            LAND_PARK => PAL_LAND_PARK,
            LAND_GRASS => PAL_LAND_GRASS,
            LAND_FARMLAND => PAL_LAND_FARMLAND,
            LAND_RESIDENTIAL => PAL_LAND_RESIDENTIAL,
            LAND_COMMERCIAL => PAL_LAND_COMMERCIAL,
            LAND_INDUSTRIAL => PAL_LAND_INDUSTRIAL,
            LAND_ROCK => PAL_LAND_ROCK,
            LAND_GLACIER => PAL_LAND_GLACIER,
            LAND_SAND => PAL_LAND_SAND,
            LAND_WETLAND => PAL_LAND_WETLAND,
            LAND_CEMETERY => PAL_LAND_CEMETERY,
            LAND_MILITARY => PAL_LAND_MILITARY,
            LAND_AERODROME => PAL_LAND_AERODROME,
            LAND_LEISURE => PAL_LAND_LEISURE,
            _ => PAL_LAND_GENERIC,
        },
        CLASS_WATER => match f.subclass {
            WATER_OCEAN => PAL_WATER_OCEAN,
            WATER_LAKE => PAL_WATER_LAKE,
            WATER_RIVERBANK => PAL_WATER_RIVERBANK,
            WATER_RIVER => PAL_WATER_RIVER,
            WATER_STREAM => PAL_WATER_STREAM,
            WATER_DOCK => PAL_WATER_DOCK,
            WATER_POOL => PAL_WATER_POOL,
            _ => {
                if f.kind == 2 {
                    PAL_WATER_RIVER
                } else {
                    PAL_WATER_GENERIC
                }
            }
        },
        CLASS_BUILDINGS => match f.subclass {
            BUILDING_RESIDENTIAL => PAL_BLDG_RESIDENTIAL,
            BUILDING_COMMERCIAL => PAL_BLDG_COMMERCIAL,
            BUILDING_INDUSTRIAL => PAL_BLDG_INDUSTRIAL,
            BUILDING_RELIGIOUS => PAL_BLDG_RELIGIOUS,
            BUILDING_ALPINE_HUT => PAL_BLDG_ALPINE_HUT,
            BUILDING_STATION => PAL_BLDG_STATION,
            BUILDING_ROOF => PAL_BLDG_ROOF,
            _ => PAL_BLDG_GENERIC,
        },
        CLASS_ROADS => match f.subclass {
            ROAD_MOTORWAY => PAL_ROAD_MOTORWAY,
            ROAD_TRUNK => PAL_ROAD_TRUNK,
            ROAD_PRIMARY => PAL_ROAD_PRIMARY,
            ROAD_SECONDARY => PAL_ROAD_SECONDARY,
            ROAD_TERTIARY => PAL_ROAD_TERTIARY,
            ROAD_RESIDENTIAL => PAL_ROAD_RESIDENTIAL,
            ROAD_SERVICE => PAL_ROAD_SERVICE,
            ROAD_LINK => PAL_ROAD_LINK,
            ROAD_FERRY => PAL_ROAD_FERRY,
            _ => PAL_ROAD_RESIDENTIAL,
        },
        CLASS_PATHS => match f.subclass {
            PATH_CYCLEWAY => PAL_PATH_CYCLEWAY,
            PATH_FOOTWAY => PAL_PATH_FOOTWAY,
            PATH_TRACK_PAVED => PAL_PATH_TRACK_PAVED,
            PATH_TRACK_UNPAVED => PAL_PATH_TRACK_UNPAVED,
            PATH_HIKING => PAL_PATH_HIKING,
            PATH_ALPINE => PAL_PATH_ALPINE,
            PATH_STEPS => PAL_PATH_STEPS,
            PATH_PISTE => PAL_PATH_PISTE,
            _ => PAL_PATH_FOOTWAY,
        },
        CLASS_RAIL => match f.subclass {
            RAIL_MAIN => PAL_RAIL_MAIN,
            RAIL_LIGHT => PAL_RAIL_LIGHT,
            RAIL_SUBWAY => PAL_RAIL_SUBWAY,
            RAIL_CABLE => PAL_RAIL_CABLE,
            RAIL_LIFT => PAL_RAIL_LIFT,
            RAIL_SERVICE => PAL_RAIL_SERVICE,
            _ => PAL_RAIL_MAIN,
        },
        CLASS_PEAKS => match f.subclass {
            PEAK_PEAK => PAL_PEAK_PEAK,
            PEAK_VOLCANO => PAL_PEAK_VOLCANO,
            PEAK_SADDLE => PAL_PEAK_SADDLE,
            PEAK_VIEWPOINT => PAL_PEAK_VIEWPOINT,
            PEAK_ALPINE_HUT => PAL_PEAK_ALPINE_HUT,
            _ => PAL_PEAK_PEAK,
        },
        CLASS_BOUNDARY => match f.subclass {
            BOUNDARY_ADMIN_2 => PAL_BOUNDARY_ADMIN_2,
            BOUNDARY_ADMIN_4 => PAL_BOUNDARY_ADMIN_4,
            BOUNDARY_ADMIN_6 | BOUNDARY_ADMIN_8 => PAL_BOUNDARY_ADMIN_68,
            BOUNDARY_PROTECTED => PAL_BOUNDARY_PROTECTED,
            _ => PAL_BOUNDARY_ADMIN_4,
        },
        _ => PAL_LAND_GENERIC,
    }
}

/// Visual precedence for land polygons before tessellation:
/// base landuse (0) -> natural biomes (1) -> parks & accent overlays (2).
fn land_precedence(subclass: u8) -> u8 {
    match subclass {
        0 | LAND_FARMLAND | LAND_RESIDENTIAL | LAND_COMMERCIAL | LAND_INDUSTRIAL
        | LAND_MILITARY | LAND_AERODROME => 0,
        LAND_FOREST | LAND_GRASS | LAND_ROCK | LAND_GLACIER | LAND_SAND => 1,
        LAND_PARK | LAND_LEISURE | LAND_WETLAND | LAND_CEMETERY => 2,
        _ => 0,
    }
}

/// Ascending visual draw hierarchy for linear roads & paths so intersections fuse seamlessly.
fn linear_hierarchy_rank(f: &Feature) -> u8 {
    match f.layer_class {
        CLASS_PATHS => match f.subclass {
            PATH_PISTE => 1,
            PATH_STEPS => 2,
            PATH_FOOTWAY => 3,
            PATH_TRACK_UNPAVED => 4,
            PATH_HIKING => 5,
            PATH_ALPINE => 6,
            PATH_TRACK_PAVED => 7,
            PATH_CYCLEWAY => 8,
            _ => 3,
        },
        CLASS_ROADS => match f.subclass {
            ROAD_FERRY => 10,
            ROAD_SERVICE => 11,
            ROAD_RESIDENTIAL => 12,
            ROAD_TERTIARY => 13,
            ROAD_SECONDARY => 14,
            ROAD_LINK => 15,
            ROAD_PRIMARY => 16,
            ROAD_TRUNK => 17,
            ROAD_MOTORWAY => 18,
            _ => 12,
        },
        CLASS_RAIL => match f.subclass {
            RAIL_SERVICE => 20,
            RAIL_SUBWAY => 21,
            RAIL_LIGHT => 22,
            RAIL_MAIN => 23,
            RAIL_LIFT => 24,
            RAIL_CABLE => 25,
            _ => 23,
        },
        _ => 0,
    }
}

#[inline]
fn is_tunnel_feature(f: &Feature) -> bool {
    (f.attr_flags & ATTR_IS_TUNNEL) != 0 || f.z_layer < 0
}

#[inline]
fn is_bridge_feature(f: &Feature) -> bool {
    !is_tunnel_feature(f) && ((f.attr_flags & ATTR_IS_BRIDGE) != 0 || f.z_layer > 0)
}

#[inline]
fn is_major_road_subclass(subclass: u8) -> bool {
    matches!(
        subclass,
        ROAD_MOTORWAY | ROAD_TRUNK | ROAD_PRIMARY | ROAD_SECONDARY | ROAD_LINK
    )
}

fn style_flags_for(f: &Feature) -> u8 {
    let mut flags = 0u8;
    let tunnel = is_tunnel_feature(f);
    let bridge = is_bridge_feature(f);
    if tunnel {
        flags |= STYLE_FLAG_TUNNEL | STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
    }
    if bridge {
        flags |= STYLE_FLAG_BRIDGE;
    }
    match f.layer_class {
        CLASS_BUILDINGS => {
            flags |= STYLE_FLAG_SUBTLE_TINT;
        }
        CLASS_WATER => {
            if f.kind == 2 && (f.attr_flags & ATTR_IS_INTERMITTENT) != 0 {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
            }
        }
        CLASS_ROADS => {
            if f.subclass == ROAD_SERVICE {
                flags |= STYLE_FLAG_MINOR_FADE;
            } else if f.subclass == ROAD_FERRY {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_LONG_DASH | STYLE_FLAG_NO_CASING;
            } else if (f.attr_flags & ATTR_IS_UNPAVED) != 0 && !is_major_road_subclass(f.subclass) {
                flags |= STYLE_FLAG_DASHED;
            }
        }
        CLASS_PATHS => match f.subclass {
            PATH_TRACK_UNPAVED => {
                flags |= STYLE_FLAG_DASHED;
            }
            PATH_HIKING => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
            }
            PATH_ALPINE => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
            }
            PATH_STEPS => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_MINOR_FADE | STYLE_FLAG_NO_CASING;
            }
            PATH_PISTE => {
                flags |= STYLE_FLAG_NO_CASING;
            }
            PATH_FOOTWAY => {
                flags |= STYLE_FLAG_MINOR_FADE;
                if (f.attr_flags & ATTR_IS_UNPAVED) != 0 {
                    flags |= STYLE_FLAG_DASHED;
                }
            }
            _ => {
                if (f.attr_flags & ATTR_IS_UNPAVED) != 0 {
                    flags |= STYLE_FLAG_DASHED;
                }
            }
        },
        CLASS_RAIL => match f.subclass {
            RAIL_MAIN | RAIL_LIGHT | RAIL_SUBWAY | 0 => {
                flags |= STYLE_FLAG_RAIL_TIE;
            }
            RAIL_SERVICE => {
                flags |= STYLE_FLAG_RAIL_TIE | STYLE_FLAG_MINOR_FADE;
            }
            RAIL_CABLE => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_LONG_DASH | STYLE_FLAG_NO_CASING;
            }
            RAIL_LIFT => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
            }
            _ => {
                flags |= STYLE_FLAG_RAIL_TIE;
            }
        },
        CLASS_BOUNDARY => match f.subclass {
            BOUNDARY_ADMIN_2 | BOUNDARY_ADMIN_4 | 0 => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_LONG_DASH | STYLE_FLAG_NO_CASING;
            }
            BOUNDARY_ADMIN_6 | BOUNDARY_ADMIN_8 => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_MINOR_FADE | STYLE_FLAG_NO_CASING;
            }
            BOUNDARY_PROTECTED => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
            }
            _ => {
                flags |= STYLE_FLAG_DASHED | STYLE_FLAG_NO_CASING;
            }
        },
        _ => {}
    }
    flags
}

/// Deterministic 0..255 roof tint variation seed derived from the feature's footprint coordinates.
fn deterministic_roof_seed(f: &Feature) -> u8 {
    let Some(first) = f.rings.first().and_then(|r| r.first()) else {
        return 128;
    };
    let qx = (first[0] * 65535.0).round() as u32;
    let qy = (first[1] * 65535.0).round() as u32;
    let mut h = qx
        .wrapping_mul(0x9E37_79B1)
        .xor_hash(qy.wrapping_mul(0x85EB_CA77))
        .wrapping_add((f.subclass as u32).wrapping_mul(0xC2B2_AE3D));
    h ^= h >> 16;
    h = h.wrapping_mul(0x7FEB_352D);
    h ^= h >> 15;
    (h & 0xFF) as u8
}

trait XorHash {
    fn xor_hash(self, other: Self) -> Self;
}
impl XorHash for u32 {
    #[inline]
    fn xor_hash(self, other: Self) -> Self {
        self ^ other
    }
}

// --- Base stroke width tables & per-subclass relative width multipliers ---

fn base_line_width(class: usize) -> f32 {
    match class {
        1 => 1.3,
        3 => 1.5,
        4 => 2.8,
        5 => 1.0,
        6 => 1.0,
        7 => 1.0,
        _ => 1.0,
    }
}

/// Baked per-subclass stroke width inside its assigned pass bucket.
/// Values stay well within OFFSET_SCALE (8.0) even with square end-caps & bevels.
fn feature_baked_width(f: &Feature, pass: usize) -> f32 {
    match pass {
        PASS_WATER_LINE => match f.subclass {
            WATER_RIVER => base_line_width(1) * 1.35,
            WATER_STREAM => base_line_width(1) * 0.56,
            _ => base_line_width(1),
        },
        PASS_PATH_SURFACE => match f.subclass {
            PATH_TRACK_PAVED => 1.12,
            PATH_PISTE => 1.05,
            PATH_TRACK_UNPAVED => 1.00,
            PATH_CYCLEWAY => 0.96,
            PATH_ALPINE => if f.grade_rank >= 4 { 0.98 } else { 0.90 },
            PATH_STEPS => 0.86,
            PATH_HIKING => if f.grade_rank >= 2 { 0.86 } else { 0.80 },
            PATH_FOOTWAY => 0.74,
            _ => 0.78,
        },
        PASS_ROAD_MINOR => match f.subclass {
            ROAD_TERTIARY => base_line_width(3) * 1.08,
            ROAD_RESIDENTIAL => base_line_width(3) * 0.86,
            ROAD_FERRY => base_line_width(3) * 0.72,
            ROAD_SERVICE => base_line_width(3) * 0.56,
            _ => base_line_width(3) * 0.86,
        },
        PASS_ROAD_MAJOR => match f.subclass {
            ROAD_MOTORWAY => base_line_width(4) * 1.28,
            ROAD_TRUNK => base_line_width(4) * 1.08,
            ROAD_PRIMARY => base_line_width(4) * 0.93,
            ROAD_SECONDARY => base_line_width(4) * 0.76,
            ROAD_LINK => base_line_width(4) * 0.70,
            _ => base_line_width(4) * 0.93,
        },
        PASS_TUNNEL_ROAD | PASS_BRIDGE_ROAD => {
            // Unified scale matching PASS_ROAD_MAJOR (2.8 base) so bridges/tunnels join surface
            // roads seamlessly with exact proportional widths across all tiers!
            let b = base_line_width(4);
            match f.layer_class {
                CLASS_ROADS => match f.subclass {
                    ROAD_MOTORWAY => b * 1.28,
                    ROAD_TRUNK => b * 1.08,
                    ROAD_PRIMARY => b * 0.93,
                    ROAD_SECONDARY => b * 0.76,
                    ROAD_LINK => b * 0.70,
                    ROAD_TERTIARY => b * 0.65,
                    ROAD_RESIDENTIAL => b * 0.52,
                    ROAD_SERVICE => b * 0.34,
                    ROAD_FERRY => b * 0.42,
                    _ => b * 0.52,
                },
                CLASS_PATHS => match f.subclass {
                    PATH_CYCLEWAY | PATH_TRACK_PAVED => b * 0.38,
                    PATH_TRACK_UNPAVED | PATH_ALPINE => b * 0.34,
                    _ => b * 0.30,
                },
                _ => b * 0.50,
            }
        }
        PASS_RAIL_SURFACE | PASS_TUNNEL_RAIL | PASS_BRIDGE_RAIL => match f.subclass {
            RAIL_MAIN => 1.00,
            RAIL_LIGHT => 0.78,
            RAIL_SUBWAY => 0.76,
            RAIL_CABLE => 0.78,
            RAIL_LIFT => 0.66,
            RAIL_SERVICE => 0.58,
            _ => 1.00,
        },
        PASS_BOUNDARY => match f.subclass {
            BOUNDARY_ADMIN_2 => 1.65,
            BOUNDARY_ADMIN_4 => 1.20,
            BOUNDARY_PROTECTED => 1.25,
            BOUNDARY_ADMIN_6 | BOUNDARY_ADMIN_8 => 0.85,
            _ => 1.10,
        },
        _ => 1.0,
    }
}

/// Cartographic widths in CSS pixels, continuously interpolated across fractional zooms.
fn line_width(class: usize, zoom: f64) -> f32 {
    let stops: &[(f64, f32)] = match class {
        1 => &[
            (6., 0.8),
            (9., 1.1),
            (12., 1.7),
            (14., 2.4),
            (16., 3.6),
            (18., 6.0),
            (20., 9.5),
        ],
        3 => &[
            (10., 0.7),
            (12., 1.4),
            (14., 3.0),
            (16., 6.0),
            (18., 12.0),
            (20., 20.0),
        ],
        4 => &[
            (0., 0.9),
            (6., 1.3),
            (8., 1.6),
            (10., 2.1),
            (12., 3.0),
            (14., 5.0),
            (16., 10.0),
            (18., 18.0),
            (20., 28.0),
        ],
        5 => &[(11., 0.6), (12., 0.8), (14., 1.25), (16., 2.2), (18., 4.0), (20., 7.0)],
        6 => &[
            (8., 0.6),
            (12., 1.1),
            (14., 1.9),
            (16., 3.5),
            (18., 6.0),
            (20., 9.0),
        ],
        7 => &[(4., 1.0), (8., 1.3), (12., 1.6), (16., 2.0)],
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

// --- Vertex encoding helpers ---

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
    style: [u8; 4],
) -> u32 {
    let idx = (verts.len() / VERTEX_STRIDE) as u32;
    verts.extend_from_slice(&encode_pos(p[0]).to_le_bytes());
    verts.extend_from_slice(&encode_pos(p[1]).to_le_bytes());
    verts.extend_from_slice(&encode_offset(offset[0]).to_le_bytes());
    verts.extend_from_slice(&encode_offset(offset[1]).to_le_bytes());
    verts.push(encode_normal(normal[0]) as u8);
    verts.push(encode_normal(normal[1]) as u8);
    verts.extend_from_slice(&encode_height(height).to_le_bytes());
    verts.extend_from_slice(&style);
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
    style: [u8; 4],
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
            style,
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
    style: [u8; 4],
) {
    let sign = rings
        .first()
        .map(|r| if area(r) < 0.0 { -1.0_f32 } else { 1.0_f32 })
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
            let v_ab = push_vertex(verts, a, [0.0, 0.0], base, normal, style);
            let v_bb = push_vertex(verts, b, [0.0, 0.0], base, normal, style);
            let v_at = push_vertex(verts, a, [0.0, 0.0], top, normal, style);
            let v_bt = push_vertex(verts, b, [0.0, 0.0], top, normal, style);
            if sign >= 0.0 {
                indices.extend_from_slice(&[v_ab, v_at, v_bb, v_bb, v_at, v_bt]);
            } else {
                indices.extend_from_slice(&[v_ab, v_bb, v_at, v_at, v_bb, v_bt]);
            }
        }
    }
}

fn roof_height(f: &Feature) -> f32 {
    if f.layer_class != CLASS_BUILDINGS {
        0.0
    } else if f.height < 0.0 {
        -f.min_height - 1.0
    } else {
        f.height
    }
}

/// Tessellate a polyline into screen-space extruded quads with bevel joins, perpendicular
/// edge distance in `a_normal.x` (`±1.0` at outer edge, `0.0` at center), and monotonic
/// cumulative dash distance in `a_style[2]` (phase-continuous across joints, zero wrap glitches).
fn line_indexed(
    verts: &mut Vec<u8>,
    indices: &mut Vec<u32>,
    points: &[[f32; 2]],
    width: f32,
    joined: bool,
    base_style: [u8; 4],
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

    let mut cum_dist = 0.0_f32;
    let mut joint_dash: Vec<u8> = Vec::with_capacity(path.len());
    joint_dash.push(0);

    for (i, segment) in path.windows(2).enumerate() {
        let (a, b) = (segment[0], segment[1]);
        let seg_len_units = (b[0] - a[0]).hypot(b[1] - a[1]) * DASH_UNITS_PER_TILE;
        let start_mod = cum_dist.rem_euclid(DASH_WRAP_PERIOD);
        let d_start = start_mod.round().clamp(0.0, 255.0) as u8;
        let d_end = (start_mod + seg_len_units).round().clamp(0.0, 255.0) as u8;
        cum_dist += seg_len_units;
        joint_dash.push(cum_dist.rem_euclid(DASH_WRAP_PERIOD).round().clamp(0.0, 255.0) as u8);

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

        let st_a = [base_style[0], base_style[1], d_start, base_style[3]];
        let st_b = [base_style[0], base_style[1], d_end, base_style[3]];

        let v0 = push_vertex(verts, a, an, 0.0, [1.0, 0.0], st_a);
        let v1 = push_vertex(verts, a, am, 0.0, [-1.0, 0.0], st_a);
        let v2 = push_vertex(verts, b, bn, 0.0, [1.0, 0.0], st_b);
        let v3 = push_vertex(verts, b, bm, 0.0, [-1.0, 0.0], st_b);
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
            let d = joint_dash[i % joint_dash.len()];
            let st = [base_style[0], base_style[1], d, base_style[3]];
            let v0 = push_vertex(verts, path[i], [0.0, 0.0], 0.0, [0.0, 0.0], st);
            let v1 = push_vertex(
                verts,
                path[i],
                [prev[0] * sign, prev[1] * sign],
                0.0,
                [sign, 0.0],
                st,
            );
            let v2 = push_vertex(
                verts,
                path[i],
                [next[0] * sign, next[1] * sign],
                0.0,
                [sign, 0.0],
                st,
            );
            indices.extend_from_slice(&[v0, v1, v2]);
        }
    }
}

/// Emit crisp GPU point geometry for peaks, volcanos, mountain passes, viewpoints, and alpine huts.
/// Prominent / high-elevation summits scale slightly bolder so alpine landmarks read clearly.
fn peak_icon_indexed(
    verts: &mut Vec<u8>,
    indices: &mut Vec<u32>,
    p: [f32; 2],
    subclass: u8,
    ele_m: Option<i16>,
    grade_rank: u8,
    style: [u8; 4],
) {
    let scale = match subclass {
        PEAK_PEAK | PEAK_VOLCANO => {
            if ele_m.is_some_and(|e| e >= 2000) || grade_rank == 1 {
                1.18_f32
            } else if ele_m.is_some_and(|e| e >= 1000) {
                1.05_f32
            } else {
                0.95_f32
            }
        }
        _ => 1.0_f32,
    };
    let s = |x: f32, y: f32| [x * scale, y * scale];
    match subclass {
        PEAK_VIEWPOINT => {
            // Crisp diamond icon
            let v0 = push_vertex(verts, p, s(0.0, -4.4), 0.0, [0.0, 0.0], style);
            let v1 = push_vertex(verts, p, s(4.0, 0.0), 0.0, [0.0, 0.0], style);
            let v2 = push_vertex(verts, p, s(0.0, 4.4), 0.0, [0.0, 0.0], style);
            let v3 = push_vertex(verts, p, s(-4.0, 0.0), 0.0, [0.0, 0.0], style);
            indices.extend_from_slice(&[v0, v1, v2, v0, v2, v3]);
        }
        PEAK_ALPINE_HUT => {
            // Crisp pitched alpine shelter house icon (roof triangle + square base)
            let r0 = push_vertex(verts, p, s(0.0, -4.6), 0.0, [0.0, 0.0], style);
            let r1 = push_vertex(verts, p, s(-4.2, -0.6), 0.0, [0.0, 0.0], style);
            let r2 = push_vertex(verts, p, s(4.2, -0.6), 0.0, [0.0, 0.0], style);
            let b0 = push_vertex(verts, p, s(-3.0, -0.6), 0.0, [0.0, 0.0], style);
            let b1 = push_vertex(verts, p, s(3.0, -0.6), 0.0, [0.0, 0.0], style);
            let b2 = push_vertex(verts, p, s(3.0, 3.6), 0.0, [0.0, 0.0], style);
            let b3 = push_vertex(verts, p, s(-3.0, 3.6), 0.0, [0.0, 0.0], style);
            indices.extend_from_slice(&[r0, r1, r2, b0, b1, b2, b0, b2, b3]);
        }
        PEAK_SADDLE => {
            // Crisp opposing pass chevrons
            let a0 = push_vertex(verts, p, s(-3.8, -3.2), 0.0, [0.0, 0.0], style);
            let a1 = push_vertex(verts, p, s(-0.6, 0.0), 0.0, [0.0, 0.0], style);
            let a2 = push_vertex(verts, p, s(-3.8, 3.2), 0.0, [0.0, 0.0], style);
            let b0 = push_vertex(verts, p, s(3.8, -3.2), 0.0, [0.0, 0.0], style);
            let b1 = push_vertex(verts, p, s(0.6, 0.0), 0.0, [0.0, 0.0], style);
            let b2 = push_vertex(verts, p, s(3.8, 3.2), 0.0, [0.0, 0.0], style);
            indices.extend_from_slice(&[a0, a1, a2, b0, b2, b1]);
        }
        PEAK_VOLCANO => {
            let v0 = push_vertex(verts, p, s(0.0, -5.4), 0.0, [0.0, 0.0], style);
            let v1 = push_vertex(verts, p, s(-4.5, 3.4), 0.0, [0.0, 0.0], style);
            let v2 = push_vertex(verts, p, s(4.5, 3.4), 0.0, [0.0, 0.0], style);
            indices.extend_from_slice(&[v0, v1, v2]);
        }
        _ => {
            // Classic cartographic summit triangle
            let v0 = push_vertex(verts, p, s(0.0, -4.6), 0.0, [0.0, 0.0], style);
            let v1 = push_vertex(verts, p, s(-3.9, 3.1), 0.0, [0.0, 0.0], style);
            let v2 = push_vertex(verts, p, s(3.9, 3.1), 0.0, [0.0, 0.0], style);
            indices.extend_from_slice(&[v0, v1, v2]);
        }
    }
}

/// Roof/footprint outlines, including courtyard rims, with a one-pixel unit width.
/// Boundaries introduced by tile clipping are omitted to avoid drawing the tile grid.
fn building_edges_indexed(verts: &mut Vec<u8>, indices: &mut Vec<u32>, features: &[Feature]) {
    for f in features
        .iter()
        .filter(|f| f.layer_class == CLASS_BUILDINGS && f.kind == 3)
    {
        let h = roof_height(f);
        let style = [
            palette_index_for(f),
            STYLE_FLAG_SUBTLE_TINT,
            0,
            deterministic_roof_seed(f),
        ];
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
                let v0 = push_vertex(verts, a, n, h, [1.0, 0.0], style);
                let v1 = push_vertex(verts, a, m, h, [-1.0, 0.0], style);
                let v2 = push_vertex(verts, b, n, h, [1.0, 0.0], style);
                let v3 = push_vertex(verts, b, m, h, [-1.0, 0.0], style);
                indices.extend_from_slice(&[v0, v1, v2, v2, v1, v3]);
            }
        }
    }
}

fn tessellate_feature_polygons(
    verts: &mut Vec<u8>,
    out: &mut Vec<u32>,
    f: &Feature,
    height: f32,
    style: [u8; 4],
) -> Result<(), String> {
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
            polygon_indexed(verts, out, &group, height, style)?;
            group.clear();
        }
        group.push(ring.clone());
    }
    polygon_indexed(verts, out, &group, height, style)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct LayerRange {
    index_offset_bytes: i32,
    index_count: i32,
    flat_index_count: i32,
}

fn target_pass_for(f: &Feature) -> usize {
    match f.layer_class {
        CLASS_LAND => PASS_LAND,
        CLASS_WATER => {
            if f.kind == 2 {
                PASS_WATER_LINE
            } else {
                PASS_WATER_AREA
            }
        }
        CLASS_BUILDINGS => PASS_BUILDINGS,
        CLASS_ROADS => {
            if is_tunnel_feature(f) {
                PASS_TUNNEL_ROAD
            } else if is_bridge_feature(f) {
                PASS_BRIDGE_ROAD
            } else if is_major_road_subclass(f.subclass) {
                PASS_ROAD_MAJOR
            } else {
                PASS_ROAD_MINOR
            }
        }
        CLASS_PATHS => {
            if is_tunnel_feature(f) {
                PASS_TUNNEL_ROAD
            } else if is_bridge_feature(f) {
                PASS_BRIDGE_ROAD
            } else {
                PASS_PATH_SURFACE
            }
        }
        CLASS_RAIL => {
            if is_tunnel_feature(f) {
                PASS_TUNNEL_RAIL
            } else if is_bridge_feature(f) {
                PASS_BRIDGE_RAIL
            } else {
                PASS_RAIL_SURFACE
            }
        }
        CLASS_PEAKS => PASS_PEAKS,
        CLASS_BOUNDARY => PASS_BOUNDARY,
        _ => PASS_LAND,
    }
}

fn mesh_features_packed(features: &[Feature]) -> Result<Vec<u8>, String> {
    let mut verts = Vec::<u8>::new();
    let mut pass_indices: [Vec<u32>; PASS_COUNT] = Default::default();

    // Group feature references by draw pass so we can sort land precedence & road hierarchy
    // before tessellating, ensuring clean painter's order inside every single-VAO pass!
    let mut grouped: [Vec<&Feature>; PASS_COUNT] = Default::default();
    for f in features {
        grouped[target_pass_for(f)].push(f);
    }

    // Pass 0: Sort land polygons by visual precedence: base landuse -> biomes -> parks/accents.
    grouped[PASS_LAND].sort_by_key(|f| (land_precedence(f.subclass), f.subclass));

    // Pass 1: Sort water areas so pools/docks sit cleanly above riverbanks/lakes/ocean.
    grouped[PASS_WATER_AREA].sort_by_key(|f| match f.subclass {
        WATER_OCEAN => 0,
        WATER_LAKE => 1,
        WATER_RIVERBANK => 2,
        WATER_DOCK => 3,
        WATER_POOL => 4,
        _ => 1,
    });

    // Pass 2: Streams before rivers so rivers stay dominant at confluences.
    grouped[PASS_WATER_LINE].sort_by_key(|f| match f.subclass {
        WATER_STREAM => 0,
        WATER_RIVER => 2,
        _ => 1,
    });

    // Tunnels: ascending (z_layer, hierarchy)
    grouped[PASS_TUNNEL_ROAD].sort_by_key(|f| (f.z_layer, linear_hierarchy_rank(f)));
    grouped[PASS_TUNNEL_RAIL].sort_by_key(|f| (f.z_layer, linear_hierarchy_rank(f)));

    // Surface paths, minor roads, major roads, rails: ascending visual hierarchy
    grouped[PASS_PATH_SURFACE].sort_by_key(|f| linear_hierarchy_rank(f));
    grouped[PASS_ROAD_MINOR].sort_by_key(|f| linear_hierarchy_rank(f));
    grouped[PASS_ROAD_MAJOR].sort_by_key(|f| linear_hierarchy_rank(f));
    grouped[PASS_RAIL_SURFACE].sort_by_key(|f| linear_hierarchy_rank(f));

    // Bridges: ascending (z_layer, hierarchy) so higher overpasses draw cleanly on top
    grouped[PASS_BRIDGE_ROAD].sort_by_key(|f| (f.z_layer, linear_hierarchy_rank(f)));
    grouped[PASS_BRIDGE_RAIL].sort_by_key(|f| (f.z_layer, linear_hierarchy_rank(f)));

    // Boundaries: lower admin first, country & national parks on top
    grouped[PASS_BOUNDARY].sort_by_key(|f| match f.subclass {
        BOUNDARY_ADMIN_8 => 0,
        BOUNDARY_ADMIN_6 => 1,
        BOUNDARY_ADMIN_4 => 2,
        BOUNDARY_PROTECTED => 3,
        BOUNDARY_ADMIN_2 => 4,
        _ => 2,
    });

    for (pass, list) in grouped.iter().enumerate() {
        let out = &mut pass_indices[pass];
        for &f in list {
            let pal = palette_index_for(f);
            let flags = style_flags_for(f);
            let seed = if f.layer_class == CLASS_BUILDINGS {
                deterministic_roof_seed(f)
            } else {
                128
            };
            let style = [pal, flags, 0, seed];

            if f.kind == 3 {
                tessellate_feature_polygons(&mut verts, out, f, roof_height(f), style)?;
            } else if f.kind == 2 {
                let width = feature_baked_width(f, pass);
                let joined = !matches!(pass, PASS_LAND | PASS_BUILDINGS);
                for ring in &f.rings {
                    line_indexed(&mut verts, out, ring, width, joined, style);
                }
            } else {
                for ring in &f.rings {
                    for p in ring {
                        peak_icon_indexed(
                            &mut verts,
                            out,
                            *p,
                            f.subclass,
                            f.ele_m,
                            f.grade_rank,
                            style,
                        );
                    }
                }
            }
        }
    }

    // Extrude 3D building walls after roofs inside PASS_BUILDINGS so flat_index_count = roofs only
    let roof_indices = pass_indices[PASS_BUILDINGS].len() as u32;
    for &f in &grouped[PASS_BUILDINGS] {
        if f.kind == 3 {
            let style = [
                palette_index_for(f),
                STYLE_FLAG_SUBTLE_TINT,
                0,
                deterministic_roof_seed(f),
            ];
            walls_indexed(
                &mut verts,
                &mut pass_indices[PASS_BUILDINGS],
                &f.rings,
                f.min_height,
                roof_height(f),
                style,
            );
        }
    }

    // Crisp building roof outlines in PASS_BUILDING_EDGES
    building_edges_indexed(&mut verts, &mut pass_indices[PASS_BUILDING_EDGES], features);

    let vertex_count = (verts.len() / VERTEX_STRIDE) as u32;
    let use_u32 = vertex_count > u16::MAX as u32;
    let total_indices: usize = pass_indices.iter().map(Vec::len).sum();
    let index_elem_bytes = if use_u32 { 4 } else { 2 };
    let mut packed =
        Vec::with_capacity(HEADER_BYTES + verts.len() + total_indices * index_elem_bytes);

    packed.extend_from_slice(PACKED_MAGIC);
    packed.extend_from_slice(&(features.len() as u32).to_le_bytes());
    packed.extend_from_slice(&vertex_count.to_le_bytes());
    packed.push(if use_u32 { 1 } else { 0 });
    packed.push(PASS_COUNT as u8);
    packed.push(VERTEX_STRIDE as u8);
    packed.push(0u8);

    let mut elem_offset = 0u32;
    for (pass, list) in pass_indices.iter().enumerate() {
        let count = list.len() as u32;
        let flat_count = if pass == PASS_BUILDINGS {
            roof_indices
        } else {
            count
        };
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
        for list in &pass_indices {
            for &idx in list {
                packed.extend_from_slice(&idx.to_le_bytes());
            }
        }
    } else {
        for list in &pass_indices {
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

/// Worker-safe WASM entrypoint: decodes TIL1/TIL2/TIL3 natively, tessellates, extrudes,
/// and packs into a compact 16-byte-vertex transferrable binary buffer (`MSH2`).
#[wasm_bindgen]
pub fn mesh_tile(bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
    mesh_tile_bytes(bytes).map_err(|e| JsValue::from_str(&e))
}

struct ParsedPackedMesh<'a> {
    feature_count: u32,
    vertex_count: u32,
    use_u32: bool,
    total_indices: u32,
    layers: [LayerRange; PASS_COUNT],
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
    let pass_count = packed[13] as usize;
    let vertex_stride = packed[14] as usize;
    if index_type > 1 || pass_count != PASS_COUNT || vertex_stride != VERTEX_STRIDE {
        return Err("Invalid packed mesh header metadata".into());
    }
    let use_u32 = index_type == 1;
    let index_elem_bytes: usize = if use_u32 { 4 } else { 2 };
    let mut layers = [LayerRange::default(); PASS_COUNT];
    let mut total_indices: u32 = 0;
    for i in 0..PASS_COUNT {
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

// --- Palette derivation fallback when set_style is called without set_palette ---

#[inline]
fn mix3(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    let k = t.clamp(0.0, 1.0);
    [
        a[0] + (b[0] - a[0]) * k,
        a[1] + (b[1] - a[1]) * k,
        a[2] + (b[2] - a[2]) * k,
    ]
}

#[inline]
fn luminance(c: [f32; 3]) -> f32 {
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

fn derive_palette_from_base(colors: &[[f32; 3]; 8], bg: &[f32; 3]) -> [f32; PALETTE_SIZE * 3] {
    let dark = luminance(*bg) < 0.35;
    let mut pal = [[0.0_f32; 3]; PALETTE_SIZE];
    let land = colors[0];
    let water = colors[1];
    let bldg = colors[2];
    let road = colors[3];
    let major = colors[4];
    let path = colors[5];
    let rail = colors[6];
    let peak = colors[7];
    let bg_c = *bg;

    // Land (0..15)
    pal[PAL_LAND_GENERIC as usize] = land;
    pal[PAL_LAND_FOREST as usize] = mix3(land, [0.18, 0.38, 0.22], if dark { 0.32 } else { 0.16 });
    pal[PAL_LAND_PARK as usize] = mix3(land, [0.35, 0.72, 0.38], if dark { 0.22 } else { 0.26 });
    pal[PAL_LAND_GRASS as usize] = mix3(land, bg_c, 0.30);
    pal[PAL_LAND_FARMLAND as usize] = mix3(land, bg_c, 0.55);
    pal[PAL_LAND_RESIDENTIAL as usize] = mix3(bg_c, bldg, if dark { 0.18 } else { 0.14 });
    pal[PAL_LAND_COMMERCIAL as usize] = mix3(bg_c, major, if dark { 0.10 } else { 0.12 });
    pal[PAL_LAND_INDUSTRIAL as usize] = mix3(bg_c, rail, if dark { 0.14 } else { 0.14 });
    pal[PAL_LAND_ROCK as usize] = mix3(bg_c, rail, 0.28);
    pal[PAL_LAND_GLACIER as usize] = if dark {
        mix3(water, [0.55, 0.78, 0.90], 0.32)
    } else {
        mix3([0.85, 0.95, 0.99], water, 0.18)
    };
    pal[PAL_LAND_SAND as usize] = mix3(bg_c, [0.92, 0.85, 0.62], if dark { 0.18 } else { 0.42 });
    pal[PAL_LAND_WETLAND as usize] = mix3(land, water, 0.35);
    pal[PAL_LAND_CEMETERY as usize] = mix3(land, rail, 0.18);
    pal[PAL_LAND_MILITARY as usize] = mix3(bg_c, [0.75, 0.56, 0.54], if dark { 0.16 } else { 0.22 });
    pal[PAL_LAND_AERODROME as usize] = mix3(bg_c, rail, 0.22);
    pal[PAL_LAND_LEISURE as usize] = mix3(land, [0.38, 0.74, 0.45], if dark { 0.20 } else { 0.22 });

    // Water (16..23)
    pal[PAL_WATER_GENERIC as usize] = water;
    pal[PAL_WATER_OCEAN as usize] = mix3(water, [0.05, 0.16, 0.28], 0.15);
    pal[PAL_WATER_LAKE as usize] = water;
    pal[PAL_WATER_RIVERBANK as usize] = mix3(water, bg_c, if dark { 0.05 } else { 0.08 });
    pal[PAL_WATER_RIVER as usize] = mix3(water, [0.05, 0.22, 0.35], 0.12);
    pal[PAL_WATER_STREAM as usize] = mix3(water, bg_c, if dark { 0.0 } else { 0.10 });
    pal[PAL_WATER_DOCK as usize] = mix3(water, rail, 0.15);
    pal[PAL_WATER_POOL as usize] = mix3(water, [0.40, 0.84, 0.94], 0.28);

    // Buildings (24..31)
    pal[PAL_BLDG_GENERIC as usize] = bldg;
    pal[PAL_BLDG_RESIDENTIAL as usize] = bldg;
    pal[PAL_BLDG_COMMERCIAL as usize] = mix3(bldg, rail, 0.16);
    pal[PAL_BLDG_INDUSTRIAL as usize] = mix3(bldg, rail, 0.28);
    pal[PAL_BLDG_RELIGIOUS as usize] = mix3(bldg, [0.76, 0.40, 0.30], if dark { 0.34 } else { 0.38 });
    pal[PAL_BLDG_ALPINE_HUT as usize] = mix3(bldg, [0.85, 0.55, 0.18], 0.55);
    pal[PAL_BLDG_STATION as usize] = mix3(bldg, rail, 0.42);
    pal[PAL_BLDG_ROOF as usize] = mix3(bldg, bg_c, 0.25);

    // Roads (32..40)
    pal[PAL_ROAD_MOTORWAY as usize] = major;
    pal[PAL_ROAD_TRUNK as usize] = mix3(major, [0.94, 0.68, 0.32], 0.28);
    pal[PAL_ROAD_PRIMARY as usize] = mix3(major, [0.95, 0.80, 0.36], 0.52);
    pal[PAL_ROAD_SECONDARY as usize] = mix3(road, pal[PAL_ROAD_PRIMARY as usize], 0.48);
    pal[PAL_ROAD_TERTIARY as usize] = mix3(road, pal[PAL_ROAD_SECONDARY as usize], 0.28);
    pal[PAL_ROAD_RESIDENTIAL as usize] = road;
    pal[PAL_ROAD_SERVICE as usize] = mix3(road, bg_c, 0.25);
    pal[PAL_ROAD_LINK as usize] = mix3(major, pal[PAL_ROAD_TRUNK as usize], 0.45);
    pal[PAL_ROAD_FERRY as usize] = mix3(water, [0.16, 0.52, 0.72], 0.45);

    // Paths (41..48)
    pal[PAL_PATH_CYCLEWAY as usize] = if dark {
        [0.24, 0.65, 0.70]
    } else {
        [0.14, 0.56, 0.62]
    };
    pal[PAL_PATH_FOOTWAY as usize] = path;
    pal[PAL_PATH_TRACK_PAVED as usize] = mix3(path, road, 0.25);
    pal[PAL_PATH_TRACK_UNPAVED as usize] = mix3(path, [0.58, 0.44, 0.25], 0.35);
    pal[PAL_PATH_HIKING as usize] = mix3(path, [0.72, 0.36, 0.20], 0.42);
    pal[PAL_PATH_ALPINE as usize] = if dark {
        [0.88, 0.36, 0.36]
    } else {
        [0.76, 0.20, 0.19]
    };
    pal[PAL_PATH_STEPS as usize] = mix3(path, rail, 0.22);
    pal[PAL_PATH_PISTE as usize] = if dark {
        [0.35, 0.64, 0.88]
    } else {
        [0.24, 0.52, 0.78]
    };

    // Rail (49..54)
    pal[PAL_RAIL_MAIN as usize] = rail;
    pal[PAL_RAIL_LIGHT as usize] = mix3(rail, water, 0.16);
    pal[PAL_RAIL_SUBWAY as usize] = mix3(rail, [0.28, 0.45, 0.64], 0.35);
    pal[PAL_RAIL_CABLE as usize] = if dark {
        [0.76, 0.42, 0.38]
    } else {
        [0.62, 0.24, 0.22]
    };
    pal[PAL_RAIL_LIFT as usize] = mix3(pal[PAL_RAIL_CABLE as usize], major, 0.25);
    pal[PAL_RAIL_SERVICE as usize] = mix3(rail, bg_c, 0.25);

    // Peaks (55..59)
    pal[PAL_PEAK_PEAK as usize] = peak;
    pal[PAL_PEAK_VOLCANO as usize] = if dark {
        [0.88, 0.42, 0.34]
    } else {
        [0.68, 0.22, 0.18]
    };
    pal[PAL_PEAK_SADDLE as usize] = mix3(peak, land, 0.22);
    pal[PAL_PEAK_VIEWPOINT as usize] = if dark {
        [0.42, 0.74, 0.84]
    } else {
        [0.18, 0.45, 0.58]
    };
    pal[PAL_PEAK_ALPINE_HUT as usize] = if dark {
        [0.88, 0.64, 0.30]
    } else {
        [0.74, 0.42, 0.12]
    };

    // Boundaries (60..63)
    pal[PAL_BOUNDARY_ADMIN_2 as usize] = if dark {
        [0.54, 0.45, 0.60]
    } else {
        [0.48, 0.34, 0.46]
    };
    pal[PAL_BOUNDARY_ADMIN_4 as usize] = mix3(pal[PAL_BOUNDARY_ADMIN_2 as usize], bg_c, 0.25);
    pal[PAL_BOUNDARY_ADMIN_68 as usize] = mix3(pal[PAL_BOUNDARY_ADMIN_2 as usize], bg_c, 0.45);
    pal[PAL_BOUNDARY_PROTECTED as usize] = if dark {
        [0.25, 0.54, 0.40]
    } else {
        [0.26, 0.52, 0.32]
    };

    let mut flat = [0.0_f32; PALETTE_SIZE * 3];
    for (i, c) in pal.iter().enumerate() {
        flat[i * 3] = c[0];
        flat[i * 3 + 1] = c[1];
        flat[i * 3 + 2] = c[2];
    }
    flat
}

// --- Coverage clip tessellation ---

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
    layers: [LayerRange; PASS_COUNT],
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
    palette: WebGlUniformLocation,
    background: WebGlUniformLocation,
    stroke: WebGlUniformLocation,
    casing_px: WebGlUniformLocation,
    casing_darken: WebGlUniformLocation,
    minor_scale: WebGlUniformLocation,
    screen_offset: WebGlUniformLocation,
    pass_mode: WebGlUniformLocation,
    zoom: WebGlUniformLocation,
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
        layout(location=3) in float a_height;
        layout(location=4) in vec4 a_style;

        uniform vec2 u_origin;
        uniform float u_scale;
        uniform vec2 u_view;
        uniform vec3 u_palette[64];
        uniform vec3 u_background;
        uniform float u_stroke;
        uniform float u_casing_px;
        uniform float u_casing_darken;
        uniform float u_minor_scale;
        uniform vec2 u_screen_offset;
        uniform float u_pass_mode;
        uniform vec2 u_rotation;
        // sin(pitch), cos(pitch), pixels per height-meter, shading strength
        uniform vec4 u_scene;
        uniform float u_depth;
        uniform float u_fallback;

        out vec3 v_color;
        out float v_alpha;
        out float v_dash;
        out float v_edge;
        flat out float v_flags;

        void main() {
          int pal_idx = clamp(int(a_style.x + 0.5), 0, 63);
          int flags = int(a_style.y + 0.5);
          bool is_subtle_tint = (flags & 8) != 0;
          bool is_minor_fade = (flags & 16) != 0;
          bool is_no_casing = (flags & 128) != 0;

          vec2 off = a_offset * 8.0;
          float off_len = length(off);
          float stroke_eff = u_stroke;
          float alpha = 1.0;

          if (is_minor_fade && u_stroke > 0.0) {
            stroke_eff *= u_minor_scale;
            alpha = smoothstep(0.05, 0.55, u_minor_scale);
          }

          // Skip solid casing pass on features flagged NO_CASING (ferries, alpine dashed trails, pistes, cable cars)
          float casing_eff = u_casing_px;
          if ((u_pass_mode == 1.0 || u_pass_mode == 2.0) && (is_no_casing || alpha < 0.05)) {
            off = vec2(0.0);
            off_len = 0.0;
            casing_eff = 0.0;
            alpha = 0.0;
          }

          vec2 expanded = off * stroke_eff + (off_len > 1e-4 ? (off / off_len) * casing_eff : vec2(0.0));
          vec2 p = u_origin + a_position * u_scale + expanded;

          // Subtle 2D SE ground shadow offset applies strictly to buildings (never clip polygons)
          if (u_pass_mode == 3.0 && is_subtle_tint) {
            p += u_screen_offset;
          }

          vec2 q = vec2(u_rotation.y * p.x + u_rotation.x * p.y,
                       -u_rotation.x * p.x + u_rotation.y * p.y);
          float h = a_height * 0.0625;
          float z = (h < 0.0 ? -h - 1.0 + u_fallback : h) * u_scene.z;
          float y = q.y * u_scene.y - z * u_scene.x;
          float depth = -(q.y * u_scene.x + z * u_scene.y) / u_depth;
          gl_Position = vec4(q.x / u_view.x * 2.0, -y / u_view.y * 2.0, depth, 1.0);

          vec3 col = u_palette[pal_idx];

          // Subtle deterministic ±4% warmth/coolness on buildings so urban blocks feel sculpted
          if (is_subtle_tint && u_pass_mode != 3.0) {
            float v = (a_style.w / 255.0) * 2.0 - 1.0;
            col = clamp(col * (1.0 + v * 0.036) + vec3(v * 0.011, v * 0.004, -v * 0.009), 0.0, 1.0);
          }

          if (u_pass_mode == 1.0) {
            // Road/path casing smoothly darkened from each feature's own palette color
            float bg_lum = dot(u_background, vec3(0.2126, 0.7152, 0.0722));
            vec3 dark_target = bg_lum < 0.35 ? u_background * 0.45 : col * 0.62;
            col = mix(col, dark_target, u_casing_darken);
          } else if (u_pass_mode == 2.0) {
            // Crisp darker bridge parapet casing
            float bg_lum = dot(u_background, vec3(0.2126, 0.7152, 0.0722));
            vec3 parapet = bg_lum < 0.35 ? vec3(0.03, 0.05, 0.08) : col * 0.42;
            col = mix(col, parapet, 0.68);
          } else if (u_pass_mode == 3.0) {
            // Soft 2D building drop shadow
            float bg_lum = dot(u_background, vec3(0.2126, 0.7152, 0.0722));
            col = bg_lum < 0.35 ? u_background * 0.32 : mix(u_background, vec3(0.08, 0.10, 0.14), 0.42);
            alpha = u_casing_darken;
          } else if (u_pass_mode == 4.0) {
            // Crisp building roof outline (darkened rim in 2D, subtle sunlit rim in 3D)
            if (u_scene.w > 0.001) {
              col = mix(col * 0.78, min(col * 1.14 + vec3(0.03, 0.025, 0.015), vec3(1.0)), 0.35);
            } else {
              col = col * (1.0 - u_casing_darken);
            }
          } else if (u_pass_mode == 5.0) {
            // Recessed tunnels blended ~45% toward background
            col = mix(col, u_background, 0.46);
            alpha *= 0.85;
          } else if (u_stroke == 0.0 && u_scene.w > 0.001) {
            // 3D building warm directional sunlight + cool sky ambient shading + roof lift
            if (length(a_normal) > 0.5) {
              float ndl = dot(normalize(a_normal), normalize(vec2(-0.62, -0.78)));
              float sun = clamp(ndl * 0.5 + 0.5, 0.0, 1.0);
              vec3 cool_sky = vec3(0.62, 0.68, 0.79);
              vec3 warm_sun = vec3(1.06, 1.03, 0.96);
              col = clamp(mix(col, col * mix(cool_sky, warm_sun, sun), u_scene.w), 0.0, 1.0);
            } else if (a_height != 0.0) {
              vec3 roof_lift = min(col * 1.05 + vec3(0.014, 0.011, 0.005), vec3(1.0));
              col = mix(col, roof_lift, u_scene.w * 0.55);
            }
          }

          v_color = col;
          v_alpha = alpha;
          v_dash = a_style.z;
          v_edge = (u_stroke > 0.0) ? a_normal.x : 0.0;
          v_flags = a_style.y;
        }
    "#,
    )?;
    let fs = compile(
        gl,
        Gl::FRAGMENT_SHADER,
        r#"#version 300 es
        precision highp float;
        in vec3 v_color;
        in float v_alpha;
        in float v_dash;
        in float v_edge;
        flat in float v_flags;
        uniform vec3 u_background;
        uniform float u_pass_mode;
        uniform float u_zoom;
        out vec4 out_color;

        void main() {
          if (v_alpha < 0.02) discard;

          int flags = int(v_flags + 0.5);
          bool is_tunnel = (flags & 1) != 0;
          bool is_dashed = (flags & 4) != 0;
          bool is_minor_fade = (flags & 16) != 0;
          bool is_rail_tie = (flags & 32) != 0;
          bool is_long_dash = (flags & 64) != 0;

          vec3 col = v_color;
          float alpha = v_alpha;

          // Screen-space dashed strokes (all periods evenly divide DASH_WRAP_PERIOD=16.0 for seamless joints)
          if (is_dashed && u_pass_mode != 1.0 && u_pass_mode != 2.0 && u_pass_mode != 3.0) {
            float period = is_long_dash ? 16.0 : ((is_minor_fade && !is_tunnel) ? 4.0 : 8.0);
            float duty = is_long_dash ? 0.56 : (is_tunnel ? 0.54 : 0.58);
            float phase = fract(v_dash / period);
            float fw = clamp(fwidth(v_dash / period), 0.03, 0.25);
            float on_dash = smoothstep(0.0, fw, phase) * (1.0 - smoothstep(duty - fw, duty + fw, phase));
            if (on_dash < 0.08) discard;
            alpha *= on_dash;
          }

          // Crisp double-rail + sleeper cross-ties on railways at z >= 12.5
          if (is_rail_tie && u_pass_mode == 0.0 && u_zoom >= 12.5) {
            float rail_blend = clamp((u_zoom - 12.5) / 2.5, 0.0, 1.0);
            float edge_abs = abs(v_edge);
            float tie_phase = fract(v_dash / 4.0);
            float is_tie = step(0.46, tie_phase);
            float inside_bed = 1.0 - smoothstep(0.44, 0.62, edge_abs);
            vec3 bed_light = mix(u_background, vec3(1.0), 0.30);
            col = mix(col, bed_light, inside_bed * (1.0 - is_tie) * 0.72 * rail_blend);
          }

          // Subtle anti-aliased edges on linear strokes
          if (abs(v_edge) > 0.001 && u_pass_mode != 3.0) {
            float edge_abs = abs(v_edge);
            float fw = clamp(fwidth(edge_abs), 0.02, 0.35);
            float edge_aa = 1.0 - smoothstep(1.0 - fw, 1.0 + fw * 0.25, edge_abs);
            alpha *= clamp(edge_aa, 0.0, 1.0);
            if (alpha < 0.02) discard;
          }

          out_color = vec4(col, alpha);
        }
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
            .ok_or_else(|| JsValue::from_str(&format!("Missing shader uniform: {name}")))
    };
    let palette_loc = gl
        .get_uniform_location(&program, "u_palette")
        .or_else(|| gl.get_uniform_location(&program, "u_palette[0]"))
        .ok_or_else(|| JsValue::from_str("Missing shader uniform: u_palette"))?;
    let handles = ProgramHandles {
        origin: uniform("u_origin")?,
        scale: uniform("u_scale")?,
        view: uniform("u_view")?,
        palette: palette_loc,
        background: uniform("u_background")?,
        stroke: uniform("u_stroke")?,
        casing_px: uniform("u_casing_px")?,
        casing_darken: uniform("u_casing_darken")?,
        minor_scale: uniform("u_minor_scale")?,
        screen_offset: uniform("u_screen_offset")?,
        pass_mode: uniform("u_pass_mode")?,
        zoom: uniform("u_zoom")?,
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
    gl.vertex_attrib4f(4, 0.0, 0.0, 0.0, 0.0);
    Ok(handles)
}

#[wasm_bindgen]
pub struct Renderer {
    gl: Gl,
    handles: ProgramHandles,
    colors: [[f32; 3]; 8],
    background: [f32; 3],
    palette: [f32; PALETTE_SIZE * 3],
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
        let palette = derive_palette_from_base(&COLORS, &DEFAULT_BACKGROUND);
        Ok(Renderer {
            gl,
            handles,
            colors: COLORS,
            background: DEFAULT_BACKGROUND,
            palette,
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
    /// Existing style/palette/layer state is preserved; caller re-uploads clips and live tiles.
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

    /// Uploads a pre-meshed `MSH2` tile payload produced by `mesh_tile` (e.g. in a Web Worker)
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
            // location 0: a_position [u16; 2] normalized (0..4)
            self.gl.enable_vertex_attrib_array(0);
            self.gl.vertex_attrib_pointer_with_i32(
                0,
                2,
                Gl::UNSIGNED_SHORT,
                true,
                VERTEX_STRIDE as i32,
                0,
            );
            // location 1: a_offset [i16; 2] normalized (4..8)
            self.gl.enable_vertex_attrib_array(1);
            self.gl.vertex_attrib_pointer_with_i32(
                1,
                2,
                Gl::SHORT,
                true,
                VERTEX_STRIDE as i32,
                4,
            );
            // location 2: a_normal [i8; 2] normalized (8..10)
            self.gl.enable_vertex_attrib_array(2);
            self.gl.vertex_attrib_pointer_with_i32(
                2,
                2,
                Gl::BYTE,
                true,
                VERTEX_STRIDE as i32,
                8,
            );
            // location 3: a_height i16 unnormalized (10..12)
            self.gl.enable_vertex_attrib_array(3);
            self.gl.vertex_attrib_pointer_with_i32(
                3,
                1,
                Gl::SHORT,
                false,
                VERTEX_STRIDE as i32,
                10,
            );
            // location 4: a_style [u8; 4] unnormalized (12..16)
            self.gl.enable_vertex_attrib_array(4);
            self.gl.vertex_attrib_pointer_with_i32(
                4,
                4,
                Gl::UNSIGNED_BYTE,
                false,
                VERTEX_STRIDE as i32,
                12,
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
        self.gl.disable_vertex_attrib_array(4);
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

    /// Sets the 8-class base style uniforms and refreshes the derived 64-slot fallback palette.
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
        self.palette = derive_palette_from_base(&self.colors, &self.background);
        Ok(())
    }

    /// Sets the curated 64-entry RGB semantic palette (`192` floats in `[0, 1]`).
    pub fn set_palette(&mut self, palette: &[f32]) -> Result<(), JsValue> {
        if palette.len() != PALETTE_SIZE * 3
            || palette.iter().any(|v| !v.is_finite() || !(0. ..=1.).contains(v))
        {
            return Err(JsValue::from_str("Invalid 64-slot palette uniforms"));
        }
        self.palette.copy_from_slice(palette);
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

    #[allow(clippy::too_many_arguments)]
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
        self.cull_enabled.set(false);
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
        let dark_theme = luminance(self.background) < 0.35;

        if use_3d {
            self.gl.depth_mask(true);
            self.gl.clear(Gl::COLOR_BUFFER_BIT | Gl::DEPTH_BUFFER_BIT);
        } else {
            self.gl.clear(Gl::COLOR_BUFFER_BIT);
        }

        // Keep destination alpha pinned at 1.0 while smoothly blending dashes, AA edges & 2D shadows
        self.gl.enable(Gl::BLEND);
        self.gl.blend_func_separate(
            Gl::SRC_ALPHA,
            Gl::ONE_MINUS_SRC_ALPHA,
            Gl::ZERO,
            Gl::ONE,
        );

        self.gl.use_program(Some(&self.handles.program));
        self.gl
            .uniform2f(Some(&self.handles.view), width as f32, height as f32);
        self.gl
            .uniform3fv_with_f32_array(Some(&self.handles.palette), &self.palette);
        self.gl.uniform3f(
            Some(&self.handles.background),
            self.background[0],
            self.background[1],
            self.background[2],
        );
        self.gl.uniform1f(Some(&self.handles.zoom), zoom as f32);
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

        // Smooth zoom-based thinning for service roads & minor paths below z14
        let minor_scale = ((zoom - 12.2) / 1.8).clamp(0.0, 1.0) as f32;
        self.gl
            .uniform1f(Some(&self.handles.minor_scale), minor_scale);
        self.gl
            .uniform2f(Some(&self.handles.screen_offset), 0.0, 0.0);
        self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
        self.gl
            .uniform1f(Some(&self.handles.casing_darken), 0.25);
        self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
        self.gl.uniform1f(Some(&self.handles.stroke), 0.0);

        // Group visible tiles by deduplicated clip geometry ID so draws batch cleanly by clip mask.
        let mut groups: Vec<(u32, Vec<&Tile>)> = Vec::new();
        for &tile_id in &self.visible {
            let Some(tile) = self.tiles.get(&tile_id) else {
                continue;
            };
            let geom_id = if tile.clip == 0 {
                0
            } else {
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

        let water_stroke = self.widths[1] * line_width(1, zoom) / base_line_width(1);
        let minor_stroke = self.widths[3] * line_width(3, zoom) / base_line_width(3);
        let major_stroke = self.widths[4] * line_width(4, zoom) / base_line_width(4);
        let path_stroke = self.widths[5] * line_width(5, zoom) / base_line_width(5);
        let rail_stroke = self.widths[6] * line_width(6, zoom) / base_line_width(6);
        let unified_road_stroke =
            self.widths[3].max(self.widths[4]) * line_width(4, zoom) / base_line_width(4);
        let boundary_stroke = line_width(7, zoom) / base_line_width(7);

        let casing_darken = if dark_theme { 0.56 } else { 0.30 };
        let mut triangles = 0u32;

        // Helper closure-like calls via uniform setup + draw_pass
        let draw = |pass: usize, extruded_flag: bool| -> u32 {
            self.draw_pass(
                &groups,
                pass,
                cx,
                cy,
                world,
                extruded_flag,
                use_bitplanes,
                &bitplane_slots,
            )
        };

        // --- Pass 0: Land (sorted base landuse -> biomes -> parks/accents) ---
        if (self.mask & 1) != 0 {
            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl.uniform1f(Some(&self.handles.stroke), 0.0);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_LAND, false);
        }

        // --- Pass 1: Water (lakes/riverbanks/docks/pools + rivers & streams) ---
        if (self.mask & 2) != 0 {
            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl.uniform1f(Some(&self.handles.stroke), 0.0);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_WATER_AREA, false);

            self.gl.uniform1f(Some(&self.handles.stroke), water_stroke);
            triangles += draw(PASS_WATER_LINE, false);
        }

        // --- Pass 2: Tunnels (drawn recessed & dashed UNDER surface roads and buildings) ---
        if (self.mask & 56) != 0 {
            self.gl
                .uniform1f(Some(&self.handles.pass_mode), MODE_TUNNEL);
            self.gl
                .uniform1f(Some(&self.handles.stroke), unified_road_stroke);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_TUNNEL_ROAD, false);
        }
        if (self.mask & 64) != 0 {
            self.gl
                .uniform1f(Some(&self.handles.pass_mode), MODE_TUNNEL);
            self.gl.uniform1f(Some(&self.handles.stroke), rail_stroke);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_TUNNEL_RAIL, false);
        }

        // --- Pass 3 (2D mode): Buildings (soft ground shadow + architectural fills + roof outlines) ---
        if !use_3d && (self.mask & 4) != 0 {
            let shadow_alpha = ((zoom - 12.5) / 1.8).clamp(0.0, 1.0) as f32
                * if dark_theme { 0.42 } else { 0.34 };
            if shadow_alpha > 0.01 {
                let offset_px = (1.1 + ((zoom - 14.0).clamp(0.0, 4.0) as f32) * 0.25).min(2.1);
                self.gl
                    .uniform1f(Some(&self.handles.pass_mode), MODE_SHADOW_2D);
                self.gl.uniform1f(Some(&self.handles.stroke), 0.0);
                self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
                self.gl
                    .uniform1f(Some(&self.handles.casing_darken), shadow_alpha);
                self.gl
                    .uniform2f(Some(&self.handles.screen_offset), offset_px, offset_px);
                triangles += draw(PASS_BUILDINGS, false);
                self.gl
                    .uniform2f(Some(&self.handles.screen_offset), 0.0, 0.0);
            }

            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl.uniform1f(Some(&self.handles.stroke), 0.0);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_BUILDINGS, false);

            let edge_contrast = ((zoom - 13.0) / 2.0).clamp(0.0, 1.0) as f32
                * if dark_theme { 0.32 } else { 0.22 };
            if self.widths[2] > 0.0 && edge_contrast > 0.0 {
                self.gl
                    .uniform1f(Some(&self.handles.pass_mode), MODE_BUILDING_EDGE);
                self.gl
                    .uniform1f(Some(&self.handles.stroke), self.widths[2]);
                self.gl
                    .uniform1f(Some(&self.handles.casing_darken), edge_contrast);
                triangles += draw(PASS_BUILDING_EDGES, true);
            }
        }

        // --- Pass 4: Surface Linear — MERGED casings first, then ascending fills! ---
        // 4a. Merged Casings (so road intersections fuse seamlessly with zero end-cap seams)
        self.gl
            .uniform1f(Some(&self.handles.pass_mode), MODE_CASING);
        self.gl
            .uniform1f(Some(&self.handles.casing_darken), casing_darken);

        if (self.mask & 32) != 0 {
            let path_border = ((zoom - 13.0) / 3.0).clamp(0.0, 1.0) as f32 * 0.45;
            if path_border > 0.0 {
                self.gl.uniform1f(Some(&self.handles.stroke), path_stroke);
                self.gl
                    .uniform1f(Some(&self.handles.casing_px), path_border);
                triangles += draw(PASS_PATH_SURFACE, false);
            }
        }
        if (self.mask & 8) != 0 {
            let minor_border = ((zoom - 11.2) / 4.2).clamp(0.0, 1.0) as f32 * 0.95;
            if minor_border > 0.0 {
                self.gl.uniform1f(Some(&self.handles.stroke), minor_stroke);
                self.gl
                    .uniform1f(Some(&self.handles.casing_px), minor_border);
                triangles += draw(PASS_ROAD_MINOR, false);
            }
        }
        if (self.mask & 16) != 0 {
            let major_border = ((zoom - 9.5) / 5.0).clamp(0.0, 1.0) as f32 * 1.15;
            if major_border > 0.0 {
                self.gl.uniform1f(Some(&self.handles.stroke), major_stroke);
                self.gl
                    .uniform1f(Some(&self.handles.casing_px), major_border);
                triangles += draw(PASS_ROAD_MAJOR, false);
            }
        }

        // 4b. Surface Fills in ascending hierarchy (paths -> minor roads -> major roads -> railways)
        self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
        self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);

        if (self.mask & 32) != 0 {
            self.gl.uniform1f(Some(&self.handles.stroke), path_stroke);
            triangles += draw(PASS_PATH_SURFACE, false);
        }
        if (self.mask & 8) != 0 {
            self.gl.uniform1f(Some(&self.handles.stroke), minor_stroke);
            triangles += draw(PASS_ROAD_MINOR, false);
        }
        if (self.mask & 16) != 0 {
            self.gl.uniform1f(Some(&self.handles.stroke), major_stroke);
            triangles += draw(PASS_ROAD_MAJOR, false);
        }
        if (self.mask & 64) != 0 {
            self.gl.uniform1f(Some(&self.handles.stroke), rail_stroke);
            triangles += draw(PASS_RAIL_SURFACE, false);
        }

        // --- Pass 5: Bridges (drawn ON TOP of water, rail, and surface roads with parapet casings) ---
        let parapet_px = (0.75 + ((zoom - 11.0) / 5.0).clamp(0.0, 1.0) as f32 * 0.85).min(1.6);
        if (self.mask & 64) != 0 {
            self.gl
                .uniform1f(Some(&self.handles.pass_mode), MODE_BRIDGE_CASING);
            self.gl.uniform1f(Some(&self.handles.stroke), rail_stroke);
            self.gl
                .uniform1f(Some(&self.handles.casing_px), parapet_px);
            triangles += draw(PASS_BRIDGE_RAIL, false);

            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_BRIDGE_RAIL, false);
        }
        if (self.mask & 56) != 0 {
            self.gl
                .uniform1f(Some(&self.handles.pass_mode), MODE_BRIDGE_CASING);
            self.gl
                .uniform1f(Some(&self.handles.stroke), unified_road_stroke);
            self.gl
                .uniform1f(Some(&self.handles.casing_px), parapet_px);
            triangles += draw(PASS_BRIDGE_ROAD, false);

            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_BRIDGE_ROAD, false);
        }

        // --- Pass 6: Boundaries & Peaks ---
        if (self.mask & 1) != 0 {
            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl
                .uniform1f(Some(&self.handles.stroke), boundary_stroke);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_BOUNDARY, false);
        }
        if (self.mask & 128) != 0 {
            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl
                .uniform1f(Some(&self.handles.stroke), self.widths[7]);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_PEAKS, false);
        }

        // --- Pass 3 (3D mode): Extruded 3D buildings with directional sunlight & depth occlusion ---
        if use_3d && (self.mask & 4) != 0 {
            self.gl.disable(Gl::BLEND);
            self.gl.enable(Gl::DEPTH_TEST);
            self.depth_enabled.set(true);
            self.gl.depth_func(Gl::LEQUAL);
            self.gl.enable(Gl::CULL_FACE);
            self.cull_enabled.set(true);
            self.gl.enable(Gl::POLYGON_OFFSET_FILL);
            self.gl.polygon_offset(1.0, 1.0);

            self.gl.uniform1f(Some(&self.handles.pass_mode), MODE_FILL);
            self.gl.uniform1f(Some(&self.handles.stroke), 0.0);
            self.gl.uniform1f(Some(&self.handles.casing_px), 0.0);
            triangles += draw(PASS_BUILDINGS, true);

            self.gl.disable(Gl::POLYGON_OFFSET_FILL);
            self.gl.disable(Gl::CULL_FACE);
            self.cull_enabled.set(false);
            self.gl.enable(Gl::BLEND);

            let edge_contrast = ((zoom - 13.0) / 2.0).clamp(0.0, 1.0) as f32 * 0.26;
            if self.widths[2] > 0.0 && edge_contrast > 0.0 {
                self.gl
                    .uniform1f(Some(&self.handles.pass_mode), MODE_BUILDING_EDGE);
                self.gl
                    .uniform1f(Some(&self.handles.stroke), self.widths[2]);
                self.gl
                    .uniform1f(Some(&self.handles.casing_darken), edge_contrast);
                self.gl.depth_mask(false);
                triangles += draw(PASS_BUILDING_EDGES, true);
                self.gl.depth_mask(true);
            }
        }

        self.gl.bind_vertex_array(None);
        self.gl.disable(Gl::BLEND);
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
        // Fallback for >8 unique clip masks: single clear per clip group using tracked flags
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
        let active = self.active_clip_geom.get();
        let active_pos = groups.iter().position(|(g, _)| *g == active);
        let iter_order = active_pos
            .into_iter()
            .chain((0..groups.len()).filter(move |&idx| Some(idx) != active_pos));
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
        palette: u8,
        flags: u8,
        dash: u8,
        seed: u8,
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
                palette: v[12],
                flags: v[13],
                dash: v[14],
                seed: v[15],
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

    fn zigzag_encode(delta: i32) -> u32 {
        ((delta << 1) ^ (delta >> 31)) as u32
    }

    fn write_uleb128(out: &mut Vec<u8>, mut value: u32) {
        loop {
            let mut byte = (value & 0x7F) as u8;
            value >>= 7;
            if value != 0 {
                byte |= 0x80;
                out.push(byte);
            } else {
                out.push(byte);
                break;
            }
        }
    }

    struct TestTil3Feature<'a> {
        layer_class: u8,
        subclass: u8,
        geometry: u8,
        attr_flags: u16,
        z_layer: i8,
        grade_rank: u8,
        name: Option<&'a str>,
        ref_str: Option<&'a str>,
        height_dm: Option<(i16, i16, u8)>,
        ele_m: Option<i16>,
        parts: Vec<Vec<[u16; 2]>>,
    }

    fn build_til3(features: &[TestTil3Feature<'_>]) -> Vec<u8> {
        let mut strings: Vec<&str> = Vec::new();
        let mut has_peaks = false;
        for f in features {
            if let Some(s) = f.name {
                if !strings.contains(&s) {
                    strings.push(s);
                }
            }
            if let Some(s) = f.ref_str {
                if !strings.contains(&s) {
                    strings.push(s);
                }
            }
            if f.layer_class == CLASS_PEAKS {
                has_peaks = true;
            }
        }
        let mut flags = 0u16;
        if !strings.is_empty() {
            flags |= TIL3_FLAG_HAS_STRINGS;
        }
        if has_peaks {
            flags |= TIL3_FLAG_HAS_ELEVATION_I16;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"TIL3");
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&(features.len() as u32).to_le_bytes());
        if (flags & TIL3_FLAG_HAS_STRINGS) != 0 {
            out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
            for s in &strings {
                out.extend_from_slice(&(s.len() as u16).to_le_bytes());
                out.extend_from_slice(s.as_bytes());
            }
        }
        for f in features {
            out.push(f.layer_class);
            out.push(f.subclass);
            out.push(f.geometry);
            out.extend_from_slice(&f.attr_flags.to_le_bytes());
            out.push(f.z_layer as u8);
            out.push(f.grade_rank);
            out.extend_from_slice(&(f.parts.len() as u16).to_le_bytes());
            if (flags & TIL3_FLAG_HAS_STRINGS) != 0 {
                let ni = f
                    .name
                    .and_then(|s| strings.iter().position(|&x| x == s).map(|i| (i + 1) as u32))
                    .unwrap_or(0);
                let ri = f
                    .ref_str
                    .and_then(|s| strings.iter().position(|&x| x == s).map(|i| (i + 1) as u32))
                    .unwrap_or(0);
                out.extend_from_slice(&ni.to_le_bytes());
                out.extend_from_slice(&ri.to_le_bytes());
            }
            if f.layer_class == CLASS_BUILDINGS {
                let (h, mh, src) = f.height_dm.unwrap_or((HEIGHT_DM_UNKNOWN, 0, 0));
                out.extend_from_slice(&h.to_le_bytes());
                out.extend_from_slice(&mh.to_le_bytes());
                out.push(src);
            }
            if f.layer_class == CLASS_PEAKS && has_peaks {
                out.extend_from_slice(&f.ele_m.unwrap_or(ELE_UNKNOWN).to_le_bytes());
            }
            for part in &f.parts {
                out.extend_from_slice(&(part.len() as u32).to_le_bytes());
                out.extend_from_slice(&part[0][0].to_le_bytes());
                out.extend_from_slice(&part[0][1].to_le_bytes());
                let mut px = part[0][0] as i32;
                let mut py = part[0][1] as i32;
                for &[x, y] in &part[1..] {
                    write_uleb128(&mut out, zigzag_encode(x as i32 - px));
                    write_uleb128(&mut out, zigzag_encode(y as i32 - py));
                    px = x as i32;
                    py = y as i32;
                }
            }
        }
        out
    }

    fn make_feature(layer_class: u8, subclass: u8, kind: u8, rings: Vec<Vec<[f32; 2]>>) -> Feature {
        Feature {
            layer_class,
            subclass,
            kind,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 0,
            height: -1.0,
            min_height: 0.0,
            ele_m: None,
            rings,
        }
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
        let specs = [
            (CLASS_WATER, WATER_RIVER, PASS_WATER_LINE),
            (CLASS_ROADS, ROAD_RESIDENTIAL, PASS_ROAD_MINOR),
            (CLASS_ROADS, ROAD_MOTORWAY, PASS_ROAD_MAJOR),
            (CLASS_PATHS, PATH_CYCLEWAY, PASS_PATH_SURFACE),
            (CLASS_RAIL, RAIL_MAIN, PASS_RAIL_SURFACE),
        ];
        for (layer_class, subclass, pass) in specs {
            let feature = make_feature(
                layer_class,
                subclass,
                2,
                vec![vec![[0., 0.], [1., 0.], [1., 0.], [1., 1.]]],
            );
            let baked = feature_baked_width(&feature, pass);
            let packed = mesh_features_packed(&[feature]).unwrap();
            let verts = unpack_layer(&packed, pass, false);
            assert!(!verts.is_empty());
            let point = [1.05, -0.05];
            let covers = verts.chunks_exact(3).any(|t| {
                let p: Vec<_> = t
                    .iter()
                    .map(|v| [v.x + v.ox * 0.4 / baked, v.y + v.oy * 0.4 / baked])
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
                "Pass {pass} must not leave a gap at the outer corner"
            );
        }
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        line_indexed(
            &mut verts,
            &mut indices,
            &[[0., 0.], [0., 0.]],
            1.,
            true,
            [0, 0, 0, 128],
        );
        assert!(indices.is_empty());
    }

    #[test]
    fn water_area_vertices_are_unaffected_by_stroke_width() {
        let feature = make_feature(
            CLASS_WATER,
            WATER_LAKE,
            3,
            vec![vec![[0., 0.], [1., 0.], [1., 1.], [0., 1.], [0., 0.]]],
        );
        let packed = mesh_features_packed(&[feature]).unwrap();
        let verts = unpack_layer(&packed, PASS_WATER_AREA, false);
        assert!(!verts.is_empty());
        assert!(verts.iter().all(|v| v.ox == 0.0 && v.oy == 0.0));
        assert!(verts.iter().all(|v| v.palette == PAL_WATER_LAKE));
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

        // Verify strict monotonic road hierarchy at z16 across TIL3 subclasses
        let major_scale = 0.5 * line_width(4, 16.) / base_line_width(4);
        let minor_scale = 0.5 * line_width(3, 16.) / base_line_width(3);
        let px = |sub: u8, pass: usize, scale: f32| {
            feature_baked_width(&make_feature(CLASS_ROADS, sub, 2, vec![]), pass) * scale
        };
        let mw = px(ROAD_MOTORWAY, PASS_ROAD_MAJOR, major_scale);
        let tr = px(ROAD_TRUNK, PASS_ROAD_MAJOR, major_scale);
        let pr = px(ROAD_PRIMARY, PASS_ROAD_MAJOR, major_scale);
        let sc = px(ROAD_SECONDARY, PASS_ROAD_MAJOR, major_scale);
        let te = px(ROAD_TERTIARY, PASS_ROAD_MINOR, minor_scale);
        let re = px(ROAD_RESIDENTIAL, PASS_ROAD_MINOR, minor_scale);
        let sv = px(ROAD_SERVICE, PASS_ROAD_MINOR, minor_scale);
        assert!(mw > tr && tr > pr && pr > sc && sc > te && te > re && re > sv);
    }

    #[test]
    fn building_edges_and_walls_omit_tile_clip_borders() {
        let mut f = make_feature(
            CLASS_BUILDINGS,
            BUILDING_RELIGIOUS,
            3,
            vec![
                vec![[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9], [0.1, 0.1]],
                vec![[0.3, 0.3], [0.3, 0.7], [0.7, 0.7], [0.7, 0.3], [0.3, 0.3]],
            ],
        );
        f.height = 24.;
        f.min_height = 6.;
        let packed = mesh_features_packed(&[f]).unwrap();
        let edges = unpack_layer(&packed, PASS_BUILDING_EDGES, true);
        assert_eq!(edges.len(), 8 * 6);
        assert!(edges.iter().all(|v| (v.h - 24.0).abs() < 1e-4
            && (v.ox.hypot(v.oy) - 0.5).abs() < 2e-3
            && v.palette == PAL_BLDG_RELIGIOUS));

        let mut cut = make_feature(
            CLASS_BUILDINGS,
            BUILDING_RESIDENTIAL,
            3,
            vec![vec![[0., 0.], [0.5, 0.], [0.5, 0.5], [0., 0.5], [0., 0.]]],
        );
        cut.height = -1.;
        cut.min_height = 3.;
        let packed_cut = mesh_features_packed(&[cut]).unwrap();
        let edges_cut = unpack_layer(&packed_cut, PASS_BUILDING_EDGES, true);
        assert_eq!(edges_cut.len(), 2 * 6);
        assert!(edges_cut.iter().all(|v| (v.h - -4.0).abs() < 1e-4));
        let parsed_cut = parse_packed_mesh(&packed_cut).unwrap();
        let wall_indices = parsed_cut.layers[PASS_BUILDINGS].index_count
            - parsed_cut.layers[PASS_BUILDINGS].flat_index_count;
        assert_eq!(wall_indices, 2 * 6);

        let water = make_feature(
            CLASS_WATER,
            WATER_LAKE,
            3,
            vec![vec![[0., 0.], [0.5, 0.], [0.5, 0.5], [0., 0.]]],
        );
        let packed_water = mesh_features_packed(&[water]).unwrap();
        assert!(unpack_layer(&packed_water, PASS_BUILDING_EDGES, true).is_empty());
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
        let roofs = unpack_layer(&packed, PASS_BUILDINGS, false);
        let all = unpack_layer(&packed, PASS_BUILDINGS, true);
        let walls = &all[roofs.len()..];
        assert!(!roofs.is_empty());
        assert_eq!(walls.len(), 4 * 6);
        assert!(roofs.iter().all(|v| (v.h - 24.0).abs() < 1e-4));
        assert!(walls
            .iter()
            .all(|v| (v.h - 6.0).abs() < 1e-4 || (v.h - 24.0).abs() < 1e-4));
        let edges = unpack_layer(&packed, PASS_BUILDING_EDGES, true);
        let legacy_bytes = (all.len() + edges.len()) * 28;
        let packed_bytes = parsed.vertex_bytes.len() + parsed.index_bytes.len();
        assert!(
            packed_bytes < legacy_bytes,
            "Packed 16B indexed GPU bytes ({packed_bytes}) should stay compact vs unindexed ({legacy_bytes})"
        );

        bytes[12..16].copy_from_slice(&(-1_f32).to_le_bytes());
        bytes[20] = 4;
        let unknown = decode(&bytes).unwrap();
        assert_eq!(roof_height(&unknown[0]), -7.);
        bytes[12..16].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(decode(&bytes).is_err());
        bytes[12..16].copy_from_slice(&24_f32.to_le_bytes());
        bytes[20] = 5;
        bytes[16..20].copy_from_slice(&25_f32.to_le_bytes());
        assert!(decode(&bytes).is_err());
    }

    #[test]
    fn decodes_til3_natively_with_subclasses_bridges_tunnels_sorting_and_heights() {
        let til3 = build_til3(&[
            // Park placed BEFORE farmland in wire order -> land pass must sort farmland BEFORE park!
            TestTil3Feature {
                layer_class: CLASS_LAND,
                subclass: LAND_PARK,
                geometry: 3,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 0,
                name: Some("Stadtpark"),
                ref_str: None,
                height_dm: None,
                ele_m: None,
                parts: vec![vec![
                    [5000, 5000],
                    [20000, 5000],
                    [20000, 20000],
                    [5000, 20000],
                    [5000, 5000],
                ]],
            },
            TestTil3Feature {
                layer_class: CLASS_LAND,
                subclass: LAND_FARMLAND,
                geometry: 3,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 0,
                name: None,
                ref_str: None,
                height_dm: None,
                ele_m: None,
                parts: vec![vec![
                    [1000, 1000],
                    [30000, 1000],
                    [30000, 30000],
                    [1000, 30000],
                    [1000, 1000],
                ]],
            },
            TestTil3Feature {
                layer_class: CLASS_LAND,
                subclass: LAND_GLACIER,
                geometry: 3,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 0,
                name: None,
                ref_str: None,
                height_dm: None,
                ele_m: None,
                parts: vec![vec![
                    [32000, 2000],
                    [50000, 2000],
                    [50000, 18000],
                    [32000, 18000],
                    [32000, 2000],
                ]],
            },
            // Bridge motorway with ref "A1"
            TestTil3Feature {
                layer_class: CLASS_ROADS,
                subclass: ROAD_MOTORWAY,
                geometry: 2,
                attr_flags: ATTR_IS_BRIDGE,
                z_layer: 1,
                grade_rank: 100,
                name: Some("Westautobahn"),
                ref_str: Some("A1"),
                height_dm: None,
                ele_m: None,
                parts: vec![vec![[4000, 40000], [60000, 40000]]],
            },
            // Tunnel subway
            TestTil3Feature {
                layer_class: CLASS_RAIL,
                subclass: RAIL_SUBWAY,
                geometry: 2,
                attr_flags: ATTR_IS_TUNNEL,
                z_layer: -2,
                grade_rank: 0,
                name: Some("U1"),
                ref_str: None,
                height_dm: None,
                ele_m: None,
                parts: vec![vec![[10000, 10000], [50000, 50000]]],
            },
            // Alpine T4 dashed trail
            TestTil3Feature {
                layer_class: CLASS_PATHS,
                subclass: PATH_ALPINE,
                geometry: 2,
                attr_flags: ATTR_IS_UNPAVED,
                z_layer: 0,
                grade_rank: 4,
                name: None,
                ref_str: None,
                height_dm: None,
                ele_m: None,
                parts: vec![vec![[2000, 55000], [45000, 55000]]],
            },
            // Historic religious building with 18.5 m height
            TestTil3Feature {
                layer_class: CLASS_BUILDINGS,
                subclass: BUILDING_RELIGIOUS,
                geometry: 3,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 0,
                name: Some("Stephansdom"),
                ref_str: None,
                height_dm: Some((185, 0, 1)),
                ele_m: None,
                parts: vec![vec![
                    [25000, 25000],
                    [31000, 25000],
                    [31000, 31000],
                    [25000, 31000],
                    [25000, 25000],
                ]],
            },
            // Peak with elevation 2076 m
            TestTil3Feature {
                layer_class: CLASS_PEAKS,
                subclass: PEAK_PEAK,
                geometry: 1,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 1,
                name: Some("Schneeberg"),
                ref_str: None,
                height_dm: None,
                ele_m: Some(2076),
                parts: vec![vec![[40000, 30000]]],
            },
            // Protected area boundary
            TestTil3Feature {
                layer_class: CLASS_BOUNDARY,
                subclass: BOUNDARY_PROTECTED,
                geometry: 2,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 0,
                name: Some("Nationalpark"),
                ref_str: None,
                height_dm: None,
                ele_m: None,
                parts: vec![vec![[5000, 60000], [60000, 60000]]],
            },
        ]);

        let packed = mesh_tile_bytes(&til3).unwrap();
        assert_eq!(&packed[0..4], b"MSH2");
        assert_eq!(packed[13] as usize, PASS_COUNT);
        assert_eq!(packed[14] as usize, VERTEX_STRIDE);

        // Land sorting order: FARMLAND (prec 0) -> GLACIER (prec 1) -> PARK (prec 2)
        let land = unpack_layer(&packed, PASS_LAND, false);
        let mut seen_order: Vec<u8> = Vec::new();
        for v in &land {
            if seen_order.last().copied() != Some(v.palette) {
                seen_order.push(v.palette);
            }
        }
        assert_eq!(
            seen_order,
            vec![PAL_LAND_FARMLAND, PAL_LAND_GLACIER, PAL_LAND_PARK]
        );

        // Bridge motorway routed to PASS_BRIDGE_ROAD with BRIDGE flag and MOTORWAY palette
        let bridges = unpack_layer(&packed, PASS_BRIDGE_ROAD, false);
        assert!(!bridges.is_empty());
        assert!(bridges
            .iter()
            .all(|v| v.palette == PAL_ROAD_MOTORWAY && (v.flags & STYLE_FLAG_BRIDGE) != 0));

        // Tunnel subway routed to PASS_TUNNEL_RAIL with TUNNEL + DASHED flags
        let tunnels = unpack_layer(&packed, PASS_TUNNEL_RAIL, false);
        assert!(!tunnels.is_empty());
        assert!(tunnels.iter().all(|v| v.palette == PAL_RAIL_SUBWAY
            && (v.flags & STYLE_FLAG_TUNNEL) != 0
            && (v.flags & STYLE_FLAG_DASHED) != 0));

        // Alpine T4 trail routed to PASS_PATH_SURFACE with DASHED + NO_CASING + monotonic dash
        let paths = unpack_layer(&packed, PASS_PATH_SURFACE, false);
        assert!(!paths.is_empty());
        assert!(paths.iter().all(|v| v.palette == PAL_PATH_ALPINE
            && (v.flags & STYLE_FLAG_DASHED) != 0
            && (v.flags & STYLE_FLAG_NO_CASING) != 0));
        assert!(paths.iter().any(|v| v.dash > 0));

        // Historic religious building preserves decimeter height 18.5 m and deterministic roof seed
        let bldgs = unpack_layer(&packed, PASS_BUILDINGS, false);
        assert!(!bldgs.is_empty());
        let expected_seed = bldgs[0].seed;
        assert!(bldgs.iter().all(|v| (v.h - 18.5).abs() < 0.08
            && v.palette == PAL_BLDG_RELIGIOUS
            && (v.flags & STYLE_FLAG_SUBTLE_TINT) != 0
            && v.seed == expected_seed));

        // Peak triangle (scaled for 2076 m alpine summit) + protected boundary present
        let peaks = unpack_layer(&packed, PASS_PEAKS, false);
        assert_eq!(peaks.len(), 3);
        assert!(peaks.iter().all(|v| v.palette == PAL_PEAK_PEAK));
        assert!(peaks[0].oy < -5.0);
        let bounds = unpack_layer(&packed, PASS_BOUNDARY, false);
        assert!(!bounds.is_empty());
        assert!(bounds.iter().all(|v| v.palette == PAL_BOUNDARY_PROTECTED
            && (v.flags & STYLE_FLAG_DASHED) != 0));
    }

    #[test]
    fn rejects_truncated_and_unknown_tiles() {
        assert!(decode(b"TIL1").is_err());
        assert!(decode(b"TIL3").is_err());
        assert!(decode(b"MVT10000").is_err());
        assert!(decode(&[84, 73, 76, 49, 1, 0, 0, 0, 9, 1, 0, 0]).is_err());
        // Unknown TIL3 flags rejected
        assert!(decode(&[84, 73, 76, 51, 0x04, 0x00, 0, 0, 0, 0]).is_err());
        assert!(parse_packed_mesh(b"BAD1").is_err());
    }

    #[test]
    fn decodes_and_meshes_a_legacy_til1_line() {
        let bytes = [
            84, 73, 76, 49, 1, 0, 0, 0, 4, 2, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255,
        ];
        let packed = mesh_tile_bytes(&bytes).unwrap();
        let parsed = parse_packed_mesh(&packed).unwrap();
        assert_eq!(parsed.layers[PASS_ROAD_MAJOR].index_count, 6);
        assert_eq!(parsed.vertex_bytes.len(), 4 * VERTEX_STRIDE);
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
            let mut b = make_feature(CLASS_BUILDINGS, BUILDING_RESIDENTIAL, 3, vec![outer, hole]);
            b.height = 20.0;
            let packed = mesh_features_packed(&[b]).unwrap();
            let roofs = unpack_layer(&packed, PASS_BUILDINGS, false);
            let all = unpack_layer(&packed, PASS_BUILDINGS, true);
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
                    for tri in roofs.chunks_exact(3) {
                        let a = ndc_project(&tri[0], bearing, pitch);
                        let b = ndc_project(&tri[1], bearing, pitch);
                        let c = ndc_project(&tri[2], bearing, pitch);
                        let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                        assert!(cross > 0.0);
                    }
                    let br = bearing.to_radians();
                    for tri in walls.chunks_exact(3) {
                        let a = ndc_project(&tri[0], bearing, pitch);
                        let b = ndc_project(&tri[1], bearing, pitch);
                        let c = ndc_project(&tri[2], bearing, pitch);
                        let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                        let rotated_ny = -br.sin() * tri[0].nx as f64 + br.cos() * tri[0].ny as f64;
                        if rotated_ny > 0.05 {
                            assert!(cross > 0.0);
                        } else if rotated_ny < -0.05 {
                            assert!(cross < 0.0);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn polygon_hole_does_not_get_filled() {
        let features = vec![make_feature(
            CLASS_LAND,
            LAND_FOREST,
            3,
            vec![
                vec![[0., 0.], [1., 0.], [1., 1.], [0., 1.], [0., 0.]],
                vec![
                    [0.25, 0.25],
                    [0.25, 0.75],
                    [0.75, 0.75],
                    [0.75, 0.25],
                    [0.25, 0.25],
                ],
            ],
        )];
        let packed = mesh_features_packed(&features).unwrap();
        let verts = unpack_layer(&packed, PASS_LAND, false);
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

    #[test]
    fn derived_palette_populates_all_64_slots_within_unit_range() {
        let pal = derive_palette_from_base(&COLORS, &DEFAULT_BACKGROUND);
        assert_eq!(pal.len(), PALETTE_SIZE * 3);
        assert!(pal.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
        // Distinct biomes & road tiers must not collapse to identical RGB triples
        let forest = &pal[PAL_LAND_FOREST as usize * 3..PAL_LAND_FOREST as usize * 3 + 3];
        let glacier = &pal[PAL_LAND_GLACIER as usize * 3..PAL_LAND_GLACIER as usize * 3 + 3];
        assert_ne!(forest, glacier);
        let mw = &pal[PAL_ROAD_MOTORWAY as usize * 3..PAL_ROAD_MOTORWAY as usize * 3 + 3];
        let res = &pal[PAL_ROAD_RESIDENTIAL as usize * 3..PAL_ROAD_RESIDENTIAL as usize * 3 + 3];
        assert_ne!(mw, res);
    }
}
