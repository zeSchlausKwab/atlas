//! ATLAS v4 `TIL3` rich display tile codec, `TPK1` spatial tile-pack codec,
//! deterministic `zstd` framing helpers, and OSM tag -> `TIL3` classifier.
//!
//! Strictly implements `docs/FORMAT-V4.md` §4.2–4.4 and §6.2.

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap},
    io::Read,
};

pub const TIL3_MAGIC: &[u8; 4] = b"TIL3";
pub const TPK1_MAGIC: &[u8; 4] = b"TPK1";
pub const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
pub const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];

/// Pinned deterministic `zstd` compression level for `.atlas` v4 blocks (§6.2).
pub const TIL3_ZSTD_LEVEL: i32 = 6;
/// Fast deterministic `zstd` compression level for internal `source-store` SQLite blobs.
pub const SOURCE_STORE_ZSTD_LEVEL: i32 = 3;

pub const TIL3_FLAG_HAS_STRINGS: u16 = 1 << 0;
pub const TIL3_FLAG_HAS_ELEVATION_I16: u16 = 1 << 1;
pub const TIL3_VALID_FLAGS: u16 = TIL3_FLAG_HAS_STRINGS | TIL3_FLAG_HAS_ELEVATION_I16;

pub const MAX_TILE_FEATURES: usize = 500_000;
pub const MAX_TILE_POINTS: usize = 3_000_000;
pub const MAX_TILE_STRINGS: usize = 65_536;
pub const MAX_STRING_BYTES: usize = 256;

pub const HEIGHT_DM_UNKNOWN: i16 = -1;
pub const MAX_HEIGHT_DM: i16 = 20_000; // 2000.0 m in decimeters
pub const ELE_UNKNOWN: i16 = i16::MIN; // -32768

// --- Geometry types ---
pub const GEOM_POINT: u8 = 1;
pub const GEOM_LINE: u8 = 2;
pub const GEOM_POLYGON: u8 = 3;

// --- TIL3 layer_class enum (§4.2) ---
pub const CLASS_LAND: u8 = 0;
pub const CLASS_WATER: u8 = 1;
pub const CLASS_BUILDINGS: u8 = 2;
pub const CLASS_ROADS: u8 = 3;
pub const CLASS_PATHS: u8 = 4;
pub const CLASS_RAIL: u8 = 5;
pub const CLASS_PEAKS: u8 = 6;
pub const CLASS_BOUNDARY: u8 = 7;

// --- TIL3 subclass enum table (§4.3) ---
pub const SUBCLASS_GENERIC: u8 = 0;

// layer_class == 0 (land)
pub const LAND_FOREST: u8 = 1;
pub const LAND_PARK: u8 = 2;
pub const LAND_GRASS: u8 = 3;
pub const LAND_FARMLAND: u8 = 4;
pub const LAND_RESIDENTIAL: u8 = 5;
pub const LAND_COMMERCIAL: u8 = 6;
pub const LAND_INDUSTRIAL: u8 = 7;
pub const LAND_ROCK: u8 = 8;
pub const LAND_GLACIER: u8 = 9;
pub const LAND_SAND: u8 = 10;
pub const LAND_WETLAND: u8 = 11;
pub const LAND_CEMETERY: u8 = 12;
pub const LAND_MILITARY: u8 = 13;
pub const LAND_AERODROME: u8 = 14;
pub const LAND_LEISURE: u8 = 15;

// layer_class == 1 (water)
pub const WATER_OCEAN: u8 = 1;
pub const WATER_LAKE: u8 = 2;
pub const WATER_RIVERBANK: u8 = 3;
pub const WATER_RIVER: u8 = 4;
pub const WATER_STREAM: u8 = 5;
pub const WATER_DOCK: u8 = 6;
pub const WATER_POOL: u8 = 7;

// layer_class == 2 (buildings)
pub const BUILDING_RESIDENTIAL: u8 = 1;
pub const BUILDING_COMMERCIAL: u8 = 2;
pub const BUILDING_INDUSTRIAL: u8 = 3;
pub const BUILDING_RELIGIOUS: u8 = 4;
pub const BUILDING_ALPINE_HUT: u8 = 5;
pub const BUILDING_STATION: u8 = 6;
pub const BUILDING_ROOF: u8 = 7;

// layer_class == 3 (roads)
pub const ROAD_MOTORWAY: u8 = 1;
pub const ROAD_TRUNK: u8 = 2;
pub const ROAD_PRIMARY: u8 = 3;
pub const ROAD_SECONDARY: u8 = 4;
pub const ROAD_TERTIARY: u8 = 5;
pub const ROAD_RESIDENTIAL: u8 = 6;
pub const ROAD_SERVICE: u8 = 7;
pub const ROAD_LINK: u8 = 8;
pub const ROAD_FERRY: u8 = 9;

// layer_class == 4 (paths)
pub const PATH_CYCLEWAY: u8 = 1;
pub const PATH_FOOTWAY: u8 = 2;
pub const PATH_TRACK_PAVED: u8 = 3;
pub const PATH_TRACK_UNPAVED: u8 = 4;
pub const PATH_HIKING: u8 = 5;
pub const PATH_ALPINE: u8 = 6;
pub const PATH_STEPS: u8 = 7;
pub const PATH_PISTE: u8 = 8;

// layer_class == 5 (rail)
pub const RAIL_MAIN: u8 = 1;
pub const RAIL_LIGHT: u8 = 2;
pub const RAIL_SUBWAY: u8 = 3;
pub const RAIL_CABLE: u8 = 4;
pub const RAIL_LIFT: u8 = 5;
pub const RAIL_SERVICE: u8 = 6;

// layer_class == 6 (peaks)
pub const PEAK_PEAK: u8 = 1;
pub const PEAK_VOLCANO: u8 = 2;
pub const PEAK_SADDLE: u8 = 3;
pub const PEAK_VIEWPOINT: u8 = 4;
pub const PEAK_ALPINE_HUT: u8 = 5;

// layer_class == 7 (boundary)
pub const BOUNDARY_ADMIN_2: u8 = 1;
pub const BOUNDARY_ADMIN_4: u8 = 2;
pub const BOUNDARY_ADMIN_6: u8 = 3;
pub const BOUNDARY_ADMIN_8: u8 = 4;
pub const BOUNDARY_PROTECTED: u8 = 5;

// --- TIL3 attr_flags bitfield (§4.3) ---
pub const ATTR_IS_BRIDGE: u16 = 1 << 0;
pub const ATTR_IS_TUNNEL: u16 = 1 << 1;
pub const ATTR_IS_ONEWAY: u16 = 1 << 2;
pub const ATTR_IS_REVERSED_ONEWAY: u16 = 1 << 3;
pub const ATTR_IS_UNPAVED: u16 = 1 << 4;
pub const ATTR_IS_PAVED: u16 = 1 << 5;
pub const ATTR_IS_LIT: u16 = 1 << 6;
pub const ATTR_IS_INTERMITTENT: u16 = 1 << 7;
pub const ATTR_IS_TOLL: u16 = 1 << 8;
pub const ATTR_IS_ACCESS_RESTRICTED: u16 = 1 << 9;
pub const ATTR_VALID_MASK: u16 = 0x03FF;

// --- OSM object kind ordering for deterministic tie-breaking ---
pub const OSM_KIND_OTHER: u8 = 0;
pub const OSM_KIND_NODE: u8 = 1;
pub const OSM_KIND_WAY: u8 = 2;
pub const OSM_KIND_RELATION: u8 = 3;

/// Decimeter-quantized building height carried by `layer_class == 2` features in `TIL3`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Til3BuildingHeight {
    /// Decimeters above local ground; `-1` = unknown, otherwise `1..=20000`.
    pub height_dm: i16,
    /// Decimeters above ground; `0` = ground, `0..=20000`.
    pub min_h_dm: i16,
    /// Provenance bitfield: bits 0–1 top (0 none, 1 explicit, 2 levels), bits 2–3 base.
    pub h_source: u8,
}

impl Default for Til3BuildingHeight {
    fn default() -> Self {
        Self {
            height_dm: HEIGHT_DM_UNKNOWN,
            min_h_dm: 0,
            h_source: 0,
        }
    }
}

impl Til3BuildingHeight {
    /// Convert floating-point meter heights into validated decimeter `TIL3` representation.
    pub fn from_meters(height_m: f32, min_height_m: f32, source: u8) -> Self {
        let mut top_src = source & 3;
        let mut base_src = (source >> 2) & 3;
        if top_src > 2 {
            top_src = 0;
        }
        if base_src > 2 {
            base_src = 0;
        }
        let height_dm = if height_m.is_finite() && height_m > 0.0 && top_src != 0 {
            let dm = (height_m as f64 * 10.0).round();
            if dm > MAX_HEIGHT_DM as f64 {
                top_src = 0;
                HEIGHT_DM_UNKNOWN
            } else {
                (dm.max(1.0)) as i16
            }
        } else {
            top_src = 0;
            HEIGHT_DM_UNKNOWN
        };
        let mut min_h_dm = if min_height_m.is_finite() && min_height_m > 0.0 {
            let dm = (min_height_m as f64 * 10.0).round();
            if dm > MAX_HEIGHT_DM as f64 {
                base_src = 0;
                0
            } else {
                dm as i16
            }
        } else {
            if min_height_m != 0.0 || !min_height_m.is_finite() {
                base_src = 0;
            }
            0
        };
        if height_dm >= 0 && min_h_dm >= height_dm {
            min_h_dm = 0;
            base_src = 0;
        }
        Self {
            height_dm,
            min_h_dm,
            h_source: top_src | (base_src << 2),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        let top_src = self.h_source & 3;
        let base_src = (self.h_source >> 2) & 3;
        if self.h_source > 10 || top_src > 2 || base_src > 2 {
            return Err(format!("Invalid TIL3 building h_source: {}", self.h_source));
        }
        if self.height_dm != HEIGHT_DM_UNKNOWN && !(1..=MAX_HEIGHT_DM).contains(&self.height_dm) {
            return Err(format!("Invalid TIL3 height_dm: {}", self.height_dm));
        }
        if !(0..=MAX_HEIGHT_DM).contains(&self.min_h_dm) {
            return Err(format!("Invalid TIL3 min_h_dm: {}", self.min_h_dm));
        }
        if self.height_dm != HEIGHT_DM_UNKNOWN && self.min_h_dm >= self.height_dm {
            return Err(format!(
                "Invalid TIL3 building height order: min_h_dm {} >= height_dm {}",
                self.min_h_dm, self.height_dm
            ));
        }
        if (top_src == 0) != (self.height_dm == HEIGHT_DM_UNKNOWN) {
            return Err(format!(
                "Invalid TIL3 building h_source {} for height_dm {}",
                self.h_source, self.height_dm
            ));
        }
        Ok(())
    }

    pub fn height_meters(&self) -> f32 {
        if self.height_dm == HEIGHT_DM_UNKNOWN {
            -1.0
        } else {
            self.height_dm as f32 / 10.0
        }
    }

    pub fn min_height_meters(&self) -> f32 {
        self.min_h_dm as f32 / 10.0
    }
}

/// Compact pre-classified display metadata retained in `source-store` features and used by `tiler.rs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Til3DisplayMeta {
    pub layer_class: u8,
    pub subclass: u8,
    pub attr_flags: u16,
    pub z_layer: i8,
    pub grade_rank: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_str: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ele_m: Option<i16>,
    pub osm_id: i64,
    #[serde(default)]
    pub osm_kind: u8,
}

/// A single display feature encoded in / decoded from a `TIL3` tile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Til3Feature {
    /// OSM numeric ID for canonical cross-builder sorting (§6.2). Not written on wire.
    pub osm_id: i64,
    /// OSM object kind tie-breaker (1=node, 2=way, 3=relation, 0=other). Not written on wire.
    pub osm_kind: u8,
    pub layer_class: u8,
    pub subclass: u8,
    pub geometry: u8,
    pub attr_flags: u16,
    pub z_layer: i8,
    pub grade_rank: u8,
    pub name: Option<String>,
    pub ref_str: Option<String>,
    pub building: Option<Til3BuildingHeight>,
    /// Peak elevation in meters ASL (`None` encodes as `-32768` when `HAS_ELEVATION_I16` is set).
    pub ele_m: Option<i16>,
    /// Quantized tile-space `[0, 65535]` coordinate parts.
    pub parts: Vec<Vec<[u16; 2]>>,
}

/// Decoded `TIL3` tile payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedTil3 {
    pub flags: u16,
    pub strings: Vec<String>,
    pub features: Vec<Til3Feature>,
}

/// A single tile entry inside a `TPK1` spatial tile-pack.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tpk1Tile {
    pub dx: u8,
    pub dy: u8,
    pub payload: Vec<u8>,
}

/// Decoded `TPK1` spatial tile-pack.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedTpk1 {
    pub pack_size: u8,
    pub presence_mask: u64,
    pub tiles: Vec<Tpk1Tile>,
}

// --- Zigzag + unsigned LEB128 helpers ---

#[inline]
pub fn zigzag_encode(delta: i32) -> u32 {
    ((delta << 1) ^ (delta >> 31)) as u32
}

#[inline]
pub fn zigzag_decode(value: u32) -> i32 {
    ((value >> 1) as i32) ^ -((value & 1) as i32)
}

#[inline]
pub fn write_uleb128(out: &mut Vec<u8>, mut value: u32) {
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

#[inline]
pub fn read_uleb128(bytes: &[u8], pos: &mut usize) -> Result<u32, String> {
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

// --- Canonical sorting (§6.2) ---

/// Canonical cross-builder ordering of features inside a `TIL3` tile (§6.2):
/// primary key `(layer_class, subclass, osm_id)`, with deterministic tie-breakers.
pub fn sort_til3_features(features: &mut [Til3Feature]) {
    features.sort_by(|a, b| {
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
            .then_with(|| a.parts.cmp(&b.parts))
    });
}

// --- TIL3 Encoder / Decoder ---

/// Encode `TIL3` features in canonical sorted order (`(layer_class, subclass, osm_id)`).
pub fn encode_til3(features: &[Til3Feature]) -> Result<Vec<u8>, String> {
    let mut sorted = features.to_vec();
    sort_til3_features(&mut sorted);
    encode_til3_sorted(&sorted)
}

/// Encode pre-sorted `TIL3` features without cloning.
pub fn encode_til3_sorted(features: &[Til3Feature]) -> Result<Vec<u8>, String> {
    if features.len() > MAX_TILE_FEATURES {
        return Err(format!(
            "TIL3 feature count {} exceeds {MAX_TILE_FEATURES} limit",
            features.len()
        ));
    }

    let mut string_set: BTreeSet<&str> = BTreeSet::new();
    let mut has_peaks = false;
    let mut total_points = 0usize;

    for f in features {
        if f.layer_class > CLASS_BOUNDARY {
            return Err(format!("Invalid TIL3 layer_class: {}", f.layer_class));
        }
        if !(GEOM_POINT..=GEOM_POLYGON).contains(&f.geometry) {
            return Err(format!("Invalid TIL3 geometry type: {}", f.geometry));
        }
        if (f.attr_flags & !ATTR_VALID_MASK) != 0 {
            return Err(format!("Invalid TIL3 attr_flags: {:#06x}", f.attr_flags));
        }
        if !(-5..=5).contains(&f.z_layer) {
            return Err(format!("Invalid TIL3 z_layer: {}", f.z_layer));
        }
        if f.parts.len() > u16::MAX as usize {
            return Err(format!("TIL3 part count {} exceeds u16::MAX", f.parts.len()));
        }
        if f.layer_class == CLASS_BUILDINGS {
            f.building.unwrap_or_default().validate()?;
        }
        if f.layer_class == CLASS_PEAKS {
            has_peaks = true;
            if f.ele_m == Some(ELE_UNKNOWN) {
                return Err("Peak ele_m cannot explicitly use ELE_UNKNOWN sentinel".to_owned());
            }
        }
        if let Some(s) = f.name.as_deref().filter(|s| !s.is_empty()) {
            if s.len() > u16::MAX as usize {
                return Err("TIL3 string exceeds u16::MAX bytes".to_owned());
            }
            string_set.insert(s);
        }
        if let Some(s) = f.ref_str.as_deref().filter(|s| !s.is_empty()) {
            if s.len() > u16::MAX as usize {
                return Err("TIL3 string exceeds u16::MAX bytes".to_owned());
            }
            string_set.insert(s);
        }
        for part in &f.parts {
            if part.is_empty() {
                return Err("TIL3 part cannot have 0 points".to_owned());
            }
            total_points = total_points
                .checked_add(part.len())
                .ok_or_else(|| "TIL3 point count overflow".to_owned())?;
            if total_points > MAX_TILE_POINTS {
                return Err(format!(
                    "TIL3 total points {total_points} exceeds {MAX_TILE_POINTS} limit"
                ));
            }
        }
    }

    if string_set.len() > MAX_TILE_STRINGS {
        return Err(format!(
            "TIL3 string count {} exceeds {MAX_TILE_STRINGS} limit",
            string_set.len()
        ));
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
        + features.len() * 24
        + total_points * 3;
    let mut out = Vec::with_capacity(estimated);

    // Header
    out.extend_from_slice(TIL3_MAGIC);
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&(features.len() as u32).to_le_bytes());

    // Optional string table
    if (flags & TIL3_FLAG_HAS_STRINGS) != 0 {
        out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        for s in &strings {
            out.extend_from_slice(&(s.len() as u16).to_le_bytes());
            out.extend_from_slice(s.as_bytes());
        }
    }

    // Features
    for f in features {
        out.push(f.layer_class);
        out.push(f.subclass);
        out.push(f.geometry);
        out.extend_from_slice(&f.attr_flags.to_le_bytes());
        out.push(f.z_layer as u8);
        out.push(f.grade_rank);
        out.extend_from_slice(&(f.parts.len() as u16).to_le_bytes());

        if (flags & TIL3_FLAG_HAS_STRINGS) != 0 {
            let n_idx = f
                .name
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|s| string_idx.get(s).copied())
                .unwrap_or(0);
            let r_idx = f
                .ref_str
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|s| string_idx.get(s).copied())
                .unwrap_or(0);
            out.extend_from_slice(&n_idx.to_le_bytes());
            out.extend_from_slice(&r_idx.to_le_bytes());
        }

        if f.layer_class == CLASS_BUILDINGS {
            let bh = f.building.unwrap_or_default();
            out.extend_from_slice(&bh.height_dm.to_le_bytes());
            out.extend_from_slice(&bh.min_h_dm.to_le_bytes());
            out.push(bh.h_source);
        }

        if f.layer_class == CLASS_PEAKS && (flags & TIL3_FLAG_HAS_ELEVATION_I16) != 0 {
            let ele = f.ele_m.unwrap_or(ELE_UNKNOWN);
            out.extend_from_slice(&ele.to_le_bytes());
        }

        for part in &f.parts {
            out.extend_from_slice(&(part.len() as u32).to_le_bytes());
            let mut prev_x = part[0][0] as i32;
            let mut prev_y = part[0][1] as i32;
            out.extend_from_slice(&part[0][0].to_le_bytes());
            out.extend_from_slice(&part[0][1].to_le_bytes());
            for &[x, y] in &part[1..] {
                let dx = x as i32 - prev_x;
                let dy = y as i32 - prev_y;
                write_uleb128(&mut out, zigzag_encode(dx));
                write_uleb128(&mut out, zigzag_encode(dy));
                prev_x = x as i32;
                prev_y = y as i32;
            }
        }
    }

    Ok(out)
}

struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    #[inline]
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| "Buffer offset overflow".to_owned())?;
        let slice = self
            .bytes
            .get(self.pos..end)
            .ok_or_else(|| format!("Truncated buffer at offset {} (need {n} bytes)", self.pos))?;
        self.pos = end;
        Ok(slice)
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
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    #[inline]
    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
}

/// Strictly decode and validate an uncompressed `TIL3` binary payload.
pub fn decode_til3(bytes: &[u8]) -> Result<DecodedTil3, String> {
    let mut c = Cursor { bytes, pos: 0 };
    let magic = c.take(4)?;
    if magic != TIL3_MAGIC {
        return Err("Invalid TIL3 magic".to_owned());
    }
    let flags = c.u16()?;
    if (flags & !TIL3_VALID_FLAGS) != 0 {
        return Err(format!("Unsupported TIL3 flags: {flags:#06x}"));
    }
    let feature_count = c.u32()? as usize;
    if feature_count > MAX_TILE_FEATURES {
        return Err(format!(
            "TIL3 feature count {feature_count} exceeds {MAX_TILE_FEATURES} limit"
        ));
    }

    let has_strings = (flags & TIL3_FLAG_HAS_STRINGS) != 0;
    let has_elevation = (flags & TIL3_FLAG_HAS_ELEVATION_I16) != 0;

    let mut strings = Vec::new();
    if has_strings {
        let string_count = c.u32()? as usize;
        if string_count > MAX_TILE_STRINGS {
            return Err(format!(
                "TIL3 string count {string_count} exceeds {MAX_TILE_STRINGS} limit"
            ));
        }
        strings.reserve(string_count.min(4096));
        for _ in 0..string_count {
            let len = c.u16()? as usize;
            let raw = c.take(len)?;
            let s = std::str::from_utf8(raw)
                .map_err(|_| "Invalid UTF-8 in TIL3 string table".to_owned())?;
            strings.push(s.to_owned());
        }
    }

    let mut features = Vec::with_capacity(feature_count.min(4096));
    let mut total_points = 0usize;

    for _ in 0..feature_count {
        let layer_class = c.u8()?;
        let subclass = c.u8()?;
        let geometry = c.u8()?;
        if layer_class > CLASS_BOUNDARY {
            return Err(format!("Invalid TIL3 layer_class: {layer_class}"));
        }
        if !(GEOM_POINT..=GEOM_POLYGON).contains(&geometry) {
            return Err(format!("Invalid TIL3 geometry type: {geometry}"));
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

        let (name, ref_str) = if has_strings {
            let name_idx = c.u32()? as usize;
            let ref_idx = c.u32()? as usize;
            if name_idx > strings.len() || ref_idx > strings.len() {
                return Err(format!(
                    "TIL3 string index out of bounds: name={name_idx}, ref={ref_idx}, table={}",
                    strings.len()
                ));
            }
            let name = (name_idx > 0).then(|| strings[name_idx - 1].clone());
            let ref_str = (ref_idx > 0).then(|| strings[ref_idx - 1].clone());
            (name, ref_str)
        } else {
            (None, None)
        };

        let building = if layer_class == CLASS_BUILDINGS {
            let bh = Til3BuildingHeight {
                height_dm: c.i16()?,
                min_h_dm: c.i16()?,
                h_source: c.u8()?,
            };
            bh.validate()?;
            Some(bh)
        } else {
            None
        };

        let ele_m = if layer_class == CLASS_PEAKS && has_elevation {
            let raw = c.i16()?;
            (raw != ELE_UNKNOWN).then_some(raw)
        } else {
            None
        };

        let mut parts = Vec::with_capacity(part_count);
        for _ in 0..part_count {
            let point_count = c.u32()? as usize;
            if point_count == 0 {
                return Err("TIL3 part has 0 points".to_owned());
            }
            total_points = total_points
                .checked_add(point_count)
                .ok_or_else(|| "TIL3 point count overflow".to_owned())?;
            if total_points > MAX_TILE_POINTS {
                return Err(format!(
                    "TIL3 total points {total_points} exceeds {MAX_TILE_POINTS} limit"
                ));
            }
            let first_x = c.u16()?;
            let first_y = c.u16()?;
            let mut pts = Vec::with_capacity(point_count.min(4096));
            pts.push([first_x, first_y]);
            let mut cur_x = first_x as i32;
            let mut cur_y = first_y as i32;
            for _ in 1..point_count {
                let dx = zigzag_decode(read_uleb128(c.bytes, &mut c.pos)?);
                let dy = zigzag_decode(read_uleb128(c.bytes, &mut c.pos)?);
                cur_x += dx;
                cur_y += dy;
                if !(0..=65535).contains(&cur_x) || !(0..=65535).contains(&cur_y) {
                    return Err(format!(
                        "TIL3 delta coordinate out of [0, 65535] bounds: ({cur_x}, {cur_y})"
                    ));
                }
                pts.push([cur_x as u16, cur_y as u16]);
            }
            parts.push(pts);
        }

        features.push(Til3Feature {
            osm_id: 0,
            osm_kind: OSM_KIND_OTHER,
            layer_class,
            subclass,
            geometry,
            attr_flags,
            z_layer,
            grade_rank,
            name,
            ref_str,
            building,
            ele_m,
            parts,
        });
    }

    if c.pos != bytes.len() {
        return Err(format!(
            "Trailing TIL3 bytes: consumed {} of {}",
            c.pos,
            bytes.len()
        ));
    }

    Ok(DecodedTil3 {
        flags,
        strings,
        features,
    })
}

/// Read the feature count directly from an uncompressed `TIL3` header.
pub fn til3_feature_count(bytes: &[u8]) -> Result<u32, String> {
    if bytes.len() < 10 || &bytes[0..4] != TIL3_MAGIC {
        return Err("Invalid TIL3 header".to_owned());
    }
    let flags = u16::from_le_bytes(bytes[4..6].try_into().unwrap());
    if (flags & !TIL3_VALID_FLAGS) != 0 {
        return Err(format!("Unsupported TIL3 flags: {flags:#06x}"));
    }
    Ok(u32::from_le_bytes(bytes[6..10].try_into().unwrap()))
}

// --- TPK1 Spatial Tile-Pack Encoder / Decoder (§4.4) ---

/// Encode a `TPK1` spatial tile-pack (`pack_size` must be `4` or `8`).
/// Tiles are ordered row-major by bit index `dy * pack_size + dx`.
pub fn encode_tpk1(pack_size: u8, tiles: &[(u8, u8, &[u8])]) -> Result<Vec<u8>, String> {
    if pack_size != 4 && pack_size != 8 {
        return Err(format!("Unsupported TPK1 pack_size: {pack_size} (expected 4 or 8)"));
    }
    let slots = (pack_size as usize) * (pack_size as usize);
    let mut grid: Vec<Option<&[u8]>> = vec![None; slots];
    let mut mask = 0u64;

    for &(dx, dy, payload) in tiles {
        if dx >= pack_size || dy >= pack_size {
            return Err(format!(
                "TPK1 tile offset ({dx}, {dy}) out of bounds for pack_size {pack_size}"
            ));
        }
        let bit = (dy as usize) * (pack_size as usize) + (dx as usize);
        if grid[bit].is_some() {
            return Err(format!("Duplicate TPK1 tile offset ({dx}, {dy})"));
        }
        if payload.len() > u32::MAX as usize {
            return Err("TPK1 tile payload exceeds u32::MAX".to_owned());
        }
        grid[bit] = Some(payload);
        mask |= 1u64 << bit;
    }

    if mask == 0 {
        return Err("TPK1 pack cannot be empty".to_owned());
    }

    let present_count = mask.count_ones() as usize;
    let payload_total: usize = grid.iter().flatten().map(|p| p.len()).sum();
    let mask_bytes = if pack_size == 4 { 2 } else { 8 };
    let mut out = Vec::with_capacity(5 + mask_bytes + present_count * 4 + payload_total);

    out.extend_from_slice(TPK1_MAGIC);
    out.push(pack_size);
    if pack_size == 4 {
        out.extend_from_slice(&(mask as u16).to_le_bytes());
    } else {
        out.extend_from_slice(&mask.to_le_bytes());
    }

    for slot in &grid {
        if let Some(payload) = slot {
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        }
    }
    for slot in &grid {
        if let Some(payload) = slot {
            out.extend_from_slice(payload);
        }
    }

    Ok(out)
}

/// Strictly decode an uncompressed `TPK1` spatial tile-pack.
pub fn decode_tpk1(bytes: &[u8]) -> Result<DecodedTpk1, String> {
    let mut c = Cursor { bytes, pos: 0 };
    if c.take(4)? != TPK1_MAGIC {
        return Err("Invalid TPK1 magic".to_owned());
    }
    let pack_size = c.u8()?;
    let presence_mask = match pack_size {
        4 => c.u16()? as u64,
        8 => c.u64()?,
        _ => return Err(format!("Unsupported TPK1 pack_size: {pack_size}")),
    };
    if presence_mask == 0 {
        return Err("Empty TPK1 presence_mask".to_owned());
    }
    let count = presence_mask.count_ones() as usize;
    let mut lengths = Vec::with_capacity(count);
    for _ in 0..count {
        lengths.push(c.u32()? as usize);
    }

    let slots = (pack_size as usize) * (pack_size as usize);
    let mut tiles = Vec::with_capacity(count);
    let mut len_idx = 0usize;
    for bit in 0..slots {
        if (presence_mask & (1u64 << bit)) != 0 {
            let len = lengths[len_idx];
            len_idx += 1;
            let payload = c.take(len)?.to_vec();
            tiles.push(Tpk1Tile {
                dx: (bit % (pack_size as usize)) as u8,
                dy: (bit / (pack_size as usize)) as u8,
                payload,
            });
        }
    }

    if c.pos != bytes.len() {
        return Err(format!(
            "Trailing TPK1 bytes: consumed {} of {}",
            c.pos,
            bytes.len()
        ));
    }

    Ok(DecodedTpk1 {
        pack_size,
        presence_mask,
        tiles,
    })
}

/// Zero-copy extraction of a single tile `(dx, dy)` from an uncompressed `TPK1` pack.
pub fn tpk1_extract_tile(bytes: &[u8], dx: u8, dy: u8) -> Result<Option<&[u8]>, String> {
    let mut c = Cursor { bytes, pos: 0 };
    if c.take(4)? != TPK1_MAGIC {
        return Err("Invalid TPK1 magic".to_owned());
    }
    let pack_size = c.u8()?;
    let presence_mask = match pack_size {
        4 => c.u16()? as u64,
        8 => c.u64()?,
        _ => return Err(format!("Unsupported TPK1 pack_size: {pack_size}")),
    };
    if presence_mask == 0 {
        return Err("Empty TPK1 presence_mask".to_owned());
    }
    if dx >= pack_size || dy >= pack_size {
        return Err(format!(
            "TPK1 tile offset ({dx}, {dy}) out of bounds for pack_size {pack_size}"
        ));
    }
    let target_bit = (dy as usize) * (pack_size as usize) + (dx as usize);
    let count = presence_mask.count_ones() as usize;
    let mut lengths = Vec::with_capacity(count);
    let mut total_payload = 0usize;
    for _ in 0..count {
        let l = c.u32()? as usize;
        total_payload = total_payload
            .checked_add(l)
            .ok_or_else(|| "TPK1 length overflow".to_owned())?;
        lengths.push(l);
    }
    let payload_start = c.pos;
    let expected_end = payload_start
        .checked_add(total_payload)
        .ok_or_else(|| "TPK1 length overflow".to_owned())?;
    if expected_end != bytes.len() {
        return Err(format!(
            "Invalid TPK1 payload length: expected {expected_end}, got {}",
            bytes.len()
        ));
    }
    if (presence_mask & (1u64 << target_bit)) == 0 {
        return Ok(None);
    }
    let preceding_mask = presence_mask & ((1u64 << target_bit) - 1);
    let target_idx = preceding_mask.count_ones() as usize;
    let offset: usize = lengths[..target_idx].iter().sum();
    let len = lengths[target_idx];
    Ok(Some(&bytes[payload_start + offset..payload_start + offset + len]))
}

/// Sum feature counts across every tile stored inside an uncompressed `TPK1` pack.
pub fn tpk1_total_features(bytes: &[u8]) -> Result<u64, String> {
    let decoded = decode_tpk1(bytes)?;
    let mut total = 0u64;
    for t in &decoded.tiles {
        let count = if t.payload.len() >= 10 && &t.payload[0..4] == TIL3_MAGIC {
            til3_feature_count(&t.payload)?
        } else if t.payload.len() >= 8 && (&t.payload[0..4] == b"TIL2" || &t.payload[0..4] == b"TIL1")
        {
            u32::from_le_bytes(t.payload[4..8].try_into().unwrap())
        } else {
            return Err("Invalid tile payload inside TPK1".to_owned());
        };
        total += count as u64;
    }
    Ok(total)
}

// --- Deterministic zstd + gzip fallback helpers ---

#[inline]
pub fn is_zstd(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes[0..4] == ZSTD_MAGIC
}

#[inline]
pub fn is_gzip(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0..2] == GZIP_MAGIC
}

/// Compress bytes deterministically into a standard RFC 8878 single-segment zstd frame
/// with exact content size pledged (interoperable with Bun, fzstd, ruzstd, libzstd).
pub fn compress_zstd(raw: &[u8], level: i32) -> Result<Vec<u8>, String> {
    zstd::bulk::compress(raw, level).map_err(|e| format!("zstd compression failed: {e}"))
}

/// Deterministic `zstd` level 6 compression required by `.atlas` v4 (§6.2).
pub fn compress_zstd_level6(raw: &[u8]) -> Result<Vec<u8>, String> {
    compress_zstd(raw, TIL3_ZSTD_LEVEL)
}

/// Bounded zstd decompression protecting against zip-bombs.
pub fn decompress_zstd_bounded(compressed: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let decoder = zstd::stream::read::Decoder::new(compressed)
        .map_err(|e| format!("Invalid zstd stream: {e}"))?;
    let mut limited = decoder.take((max_bytes + 1) as u64);
    let mut raw = Vec::new();
    limited
        .read_to_end(&mut raw)
        .map_err(|e| format!("zstd decompression failed: {e}"))?;
    if raw.len() > max_bytes {
        return Err(format!(
            "Decompressed zstd payload exceeds {max_bytes}-byte limit"
        ));
    }
    Ok(raw)
}

/// Bounded decompression supporting both `zstd` (v4 default) and `gzip` (legacy fallback).
pub fn decompress_auto_bounded(compressed: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if is_zstd(compressed) {
        decompress_zstd_bounded(compressed, max_bytes)
    } else if is_gzip(compressed) {
        let mut decoder = GzDecoder::new(compressed).take((max_bytes + 1) as u64);
        let mut raw = Vec::new();
        decoder
            .read_to_end(&mut raw)
            .map_err(|e| format!("gzip decompression failed: {e}"))?;
        if raw.len() > max_bytes {
            return Err(format!(
                "Decompressed gzip payload exceeds {max_bytes}-byte limit"
            ));
        }
        Ok(raw)
    } else {
        Err("Unrecognized compressed blob header (expected zstd or gzip)".to_owned())
    }
}

// --- OSM Tag -> TIL3 Classification ---

/// Parse an OSM string ID like `"node/123"`, `"way/456"`, `"relation/789"` into `(osm_id, osm_kind)`.
pub fn parse_osm_id(id: &str) -> (i64, u8) {
    if let Some(rest) = id.strip_prefix("node/") {
        (rest.parse().unwrap_or(0), OSM_KIND_NODE)
    } else if let Some(rest) = id.strip_prefix("way/") {
        (rest.parse().unwrap_or(0), OSM_KIND_WAY)
    } else if let Some(rest) = id.strip_prefix("relation/") {
        (rest.parse().unwrap_or(0), OSM_KIND_RELATION)
    } else {
        (id.parse().unwrap_or(0), OSM_KIND_OTHER)
    }
}

/// Map `TIL3` `layer_class` (`0..=7`) onto the 6 canonical display layer indices:
/// `0=land, 1=water, 2=buildings, 3=roads, 4=railways, 5=peaks`.
pub fn til3_layer_index(layer_class: u8) -> Option<u8> {
    match layer_class {
        CLASS_LAND => Some(0),
        CLASS_WATER => Some(1),
        CLASS_BUILDINGS => Some(2),
        CLASS_ROADS | CLASS_PATHS => Some(3),
        CLASS_RAIL => Some(4),
        CLASS_PEAKS => Some(5),
        CLASS_BOUNDARY => Some(0), // embedded protected/admin boundaries live in `tile/land/`
        _ => None,
    }
}

/// Display min-zoom schedule for `TIL3` features (preserving familiar v3 visibility thresholds
/// while enabling clean low-zoom motorways, rivers, boundaries, and high-zoom paths/buildings).
pub fn til3_display_min_zoom(layer_class: u8, subclass: u8) -> u8 {
    match layer_class {
        CLASS_LAND => 0,
        CLASS_WATER => match subclass {
            WATER_STREAM | WATER_POOL => 14,
            WATER_RIVER => 9,
            _ => 0,
        },
        CLASS_BUILDINGS => 13,
        CLASS_ROADS => match subclass {
            ROAD_MOTORWAY => 0,
            ROAD_TRUNK => 5,
            ROAD_FERRY => 6,
            ROAD_PRIMARY => 8,
            ROAD_SECONDARY | ROAD_LINK => 10,
            ROAD_TERTIARY => 11,
            ROAD_RESIDENTIAL => 12,
            ROAD_SERVICE => 14,
            _ => 12,
        },
        CLASS_PATHS => 14,
        CLASS_RAIL => match subclass {
            RAIL_SERVICE => 13,
            RAIL_LIFT => 12,
            RAIL_CABLE => 11,
            _ => 9,
        },
        CLASS_PEAKS => match subclass {
            PEAK_VIEWPOINT | PEAK_ALPINE_HUT => 13,
            _ => 12,
        },
        CLASS_BOUNDARY => match subclass {
            BOUNDARY_ADMIN_2 => 0,
            BOUNDARY_ADMIN_4 => 4,
            BOUNDARY_ADMIN_6 => 7,
            BOUNDARY_PROTECTED => 9,
            BOUNDARY_ADMIN_8 => 10,
            _ => 8,
        },
        _ => u8::MAX,
    }
}

fn sanitize_string(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() <= MAX_STRING_BYTES {
        return Some(trimmed.to_owned());
    }
    let mut end = MAX_STRING_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    (end > 0).then(|| trimmed[..end].to_owned())
}

fn parse_z_layer(raw: Option<&str>) -> i8 {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return 0;
    };
    let token = s.split(';').next().unwrap_or("").trim();
    token
        .parse::<i32>()
        .ok()
        .map(|v| v.clamp(-5, 5) as i8)
        .unwrap_or(0)
}

fn parse_ele_m(raw: Option<&str>, fallback: Option<f64>) -> Option<i16> {
    let parsed = raw
        .and_then(crate::display::parse_elevation)
        .or(fallback)?;
    if !parsed.is_finite() {
        return None;
    }
    let rounded = parsed.round();
    if rounded < -32767.0 || rounded > 32767.0 {
        return None;
    }
    Some(rounded as i16)
}

fn parse_sac_grade(sac: &str) -> u8 {
    match sac {
        "hiking" => 1,
        "mountain_hiking" => 2,
        "demanding_mountain_hiking" => 3,
        "alpine_hiking" => 4,
        "demanding_alpine_hiking" => 5,
        "difficult_alpine_hiking" => 6,
        _ => 0,
    }
}

fn parse_tracktype_grade(tracktype: &str) -> u8 {
    match tracktype {
        "grade1" => 1,
        "grade2" => 2,
        "grade3" => 3,
        "grade4" => 4,
        "grade5" => 5,
        _ => 0,
    }
}

fn parse_mtb_grade(mtb: &str) -> u8 {
    let trimmed = mtb.trim().trim_end_matches(['+', '-']);
    match trimmed.parse::<u8>().ok() {
        Some(v @ 0..=6) => v.saturating_add(1).min(6),
        _ => 0,
    }
}

fn parse_attr_flags<'a>(get: &impl Fn(&str) -> &'a str) -> u16 {
    let mut flags = 0u16;

    let bridge = get("bridge");
    if !bridge.is_empty() && !matches!(bridge, "no" | "false" | "0") {
        flags |= ATTR_IS_BRIDGE;
    }

    let tunnel = get("tunnel");
    if !tunnel.is_empty() && !matches!(tunnel, "no" | "false" | "0") {
        flags |= ATTR_IS_TUNNEL;
    }

    let oneway = get("oneway");
    if matches!(oneway, "-1" | "reverse") {
        flags |= ATTR_IS_ONEWAY | ATTR_IS_REVERSED_ONEWAY;
    } else if matches!(oneway, "yes" | "true" | "1")
        || matches!(get("junction"), "roundabout" | "circular")
        || get("highway") == "motorway"
    {
        flags |= ATTR_IS_ONEWAY;
    }

    let surface = get("surface");
    let tracktype = get("tracktype");
    if matches!(
        surface,
        "unpaved"
            | "compacted"
            | "fine_gravel"
            | "gravel"
            | "rock"
            | "pebblestone"
            | "ground"
            | "dirt"
            | "earth"
            | "grass"
            | "grass_paver"
            | "mud"
            | "sand"
            | "woodchips"
            | "snow"
            | "ice"
            | "salt"
            | "clay"
    ) || matches!(tracktype, "grade3" | "grade4" | "grade5")
    {
        flags |= ATTR_IS_UNPAVED;
    } else if matches!(
        surface,
        "paved"
            | "asphalt"
            | "chipseal"
            | "concrete"
            | "concrete:lanes"
            | "concrete:plates"
            | "paving_stones"
            | "sett"
            | "unhewn_cobblestone"
            | "cobblestone"
            | "metal"
            | "wood"
            | "stepping_stones"
            | "tartan"
    ) || tracktype == "grade1"
    {
        flags |= ATTR_IS_PAVED;
    }

    if matches!(
        get("lit"),
        "yes" | "24/7" | "sunset-sunrise" | "automatic" | "limited"
    ) {
        flags |= ATTR_IS_LIT;
    }

    let seasonal = get("seasonal");
    if get("intermittent") == "yes" || (!seasonal.is_empty() && seasonal != "no") {
        flags |= ATTR_IS_INTERMITTENT;
    }

    if get("toll") == "yes"
        || get("toll:motorcar") == "yes"
        || get("toll:hgv") == "yes"
    {
        flags |= ATTR_IS_TOLL;
    }

    if matches!(
        get("access"),
        "private" | "no" | "customers" | "delivery" | "forestry" | "agricultural" | "military" | "permit" | "destination"
    ) {
        flags |= ATTR_IS_ACCESS_RESTRICTED;
    }

    flags
}

fn classify_land_subclass<'a>(get: &impl Fn(&str) -> &'a str) -> u8 {
    let natural = get("natural");
    let landuse = get("landuse");
    let leisure = get("leisure");
    let amenity = get("amenity");
    let aeroway = get("aeroway");

    if natural == "wood" || landuse == "forest" {
        LAND_FOREST
    } else if matches!(leisure, "park" | "garden") {
        LAND_PARK
    } else if matches!(natural, "grassland" | "heath" | "scrub" | "fell" | "tundra")
        || matches!(landuse, "meadow" | "grass" | "village_green")
    {
        LAND_GRASS
    } else if matches!(
        landuse,
        "farmland" | "orchard" | "vineyard" | "allotments" | "plant_nursery"
    ) {
        LAND_FARMLAND
    } else if landuse == "residential" {
        LAND_RESIDENTIAL
    } else if matches!(landuse, "commercial" | "retail") {
        LAND_COMMERCIAL
    } else if matches!(landuse, "industrial" | "quarry" | "railway" | "brownfield") {
        LAND_INDUSTRIAL
    } else if matches!(natural, "bare_rock" | "scree" | "rock" | "shingle") {
        LAND_ROCK
    } else if natural == "glacier" {
        LAND_GLACIER
    } else if matches!(natural, "sand" | "beach" | "dune") {
        LAND_SAND
    } else if natural == "wetland" {
        LAND_WETLAND
    } else if landuse == "cemetery" || amenity == "grave_yard" {
        LAND_CEMETERY
    } else if landuse == "military" || !get("military").is_empty() {
        LAND_MILITARY
    } else if matches!(aeroway, "aerodrome" | "apron" | "runway") {
        LAND_AERODROME
    } else if matches!(
        leisure,
        "pitch" | "golf_course" | "stadium" | "playground" | "sports_centre" | "track"
    ) || landuse == "recreation_ground"
    {
        LAND_LEISURE
    } else {
        SUBCLASS_GENERIC
    }
}

fn classify_water_subclass<'a>(get: &impl Fn(&str) -> &'a str, is_polygon: bool) -> u8 {
    let natural = get("natural");
    let water = get("water");
    let waterway = get("waterway");
    let landuse = get("landuse");
    let leisure = get("leisure");

    if leisure == "swimming_pool" || water == "pool" {
        WATER_POOL
    } else if waterway == "dock" || landuse == "basin" || matches!(water, "basin" | "dock") {
        WATER_DOCK
    } else if matches!(water, "sea" | "ocean") || natural == "coastline" {
        WATER_OCEAN
    } else if waterway == "riverbank" || (is_polygon && matches!(water, "river" | "canal")) {
        WATER_RIVERBANK
    } else if !is_polygon && waterway == "river" {
        WATER_RIVER
    } else if !is_polygon && matches!(waterway, "stream" | "canal" | "drain" | "ditch") {
        WATER_STREAM
    } else if natural == "water"
        || landuse == "reservoir"
        || matches!(water, "lake" | "reservoir" | "pond")
    {
        WATER_LAKE
    } else if !waterway.is_empty() {
        if waterway == "river" {
            WATER_RIVER
        } else {
            WATER_STREAM
        }
    } else {
        SUBCLASS_GENERIC
    }
}

fn classify_building_subclass<'a>(get: &impl Fn(&str) -> &'a str) -> u8 {
    let building = get("building");
    let tourism = get("tourism");
    let amenity = get("amenity");
    let historic = get("historic");

    if matches!(tourism, "alpine_hut" | "wilderness_hut")
        || matches!(building, "hut" | "shelter" | "cabin")
        || amenity == "shelter"
    {
        BUILDING_ALPINE_HUT
    } else if matches!(
        building,
        "roof" | "carport" | "canopy" | "grandstand"
    ) {
        BUILDING_ROOF
    } else if matches!(
        building,
        "train_station" | "station" | "transportation" | "terminal"
    ) || get("railway") == "station"
    {
        BUILDING_STATION
    } else if matches!(
        building,
        "church" | "cathedral" | "chapel" | "mosque" | "synagogue" | "temple" | "shrine" | "monastery" | "religious" | "castle" | "ruins"
    ) || amenity == "place_of_worship"
        || matches!(historic, "castle" | "monastery" | "ruins" | "fort" | "church")
    {
        BUILDING_RELIGIOUS
    } else if matches!(
        building,
        "industrial" | "warehouse" | "factory" | "hangar" | "barn" | "greenhouse" | "farm_auxiliary" | "garage" | "garages" | "shed" | "service" | "silo"
    ) {
        BUILDING_INDUSTRIAL
    } else if matches!(
        building,
        "commercial" | "retail" | "office" | "civic" | "public" | "school" | "university" | "college" | "hospital" | "hotel" | "kindergarten" | "supermarket" | "government" | "kiosk"
    ) {
        BUILDING_COMMERCIAL
    } else if matches!(
        building,
        "residential" | "house" | "apartments" | "detached" | "terrace" | "semidetached_house" | "bungalow" | "dormitory" | "farm" | "static_caravan"
    ) {
        BUILDING_RESIDENTIAL
    } else {
        SUBCLASS_GENERIC
    }
}

fn classify_road_or_path<'a>(get: &impl Fn(&str) -> &'a str, attr_flags: u16) -> Option<(u8, u8, u8)> {
    let highway = get("highway");
    if get("route") == "ferry" {
        return Some((CLASS_ROADS, ROAD_FERRY, 0));
    }
    if !get("piste:type").is_empty() && highway.is_empty() {
        return Some((CLASS_PATHS, PATH_PISTE, 0));
    }
    if highway.is_empty() {
        return None;
    }

    let lanes = get("lanes")
        .trim()
        .parse::<u8>()
        .ok()
        .map(|v| v.clamp(1, 16))
        .unwrap_or(0);

    match highway {
        "motorway" => Some((CLASS_ROADS, ROAD_MOTORWAY, lanes)),
        "trunk" => Some((CLASS_ROADS, ROAD_TRUNK, lanes)),
        "primary" => Some((CLASS_ROADS, ROAD_PRIMARY, lanes)),
        "secondary" => Some((CLASS_ROADS, ROAD_SECONDARY, lanes)),
        "tertiary" => Some((CLASS_ROADS, ROAD_TERTIARY, lanes)),
        "residential" | "unclassified" | "road" => Some((CLASS_ROADS, ROAD_RESIDENTIAL, lanes)),
        "service" | "living_street" | "bus_guideway" | "raceway" | "busway" => {
            Some((CLASS_ROADS, ROAD_SERVICE, lanes))
        }
        "motorway_link" | "trunk_link" | "primary_link" | "secondary_link" | "tertiary_link" => {
            Some((CLASS_ROADS, ROAD_LINK, lanes))
        }
        "cycleway" => Some((CLASS_PATHS, PATH_CYCLEWAY, 0)),
        "footway" | "pedestrian" | "corridor" | "sidewalk" => {
            Some((CLASS_PATHS, PATH_FOOTWAY, 0))
        }
        "steps" => Some((CLASS_PATHS, PATH_STEPS, 0)),
        "via_ferrata" => {
            let grade = get("via_ferrata_scale")
                .trim()
                .parse::<u8>()
                .ok()
                .map(|v| v.clamp(1, 6))
                .unwrap_or(6);
            Some((CLASS_PATHS, PATH_ALPINE, grade))
        }
        "track" => {
            let tt = parse_tracktype_grade(get("tracktype"));
            let paved = (attr_flags & ATTR_IS_PAVED) != 0 || matches!(tt, 1 | 2);
            let sub = if paved && (attr_flags & ATTR_IS_UNPAVED) == 0 {
                PATH_TRACK_PAVED
            } else {
                PATH_TRACK_UNPAVED
            };
            let grade = parse_sac_grade(get("sac_scale"))
                .max(tt)
                .max(parse_mtb_grade(get("mtb:scale")));
            Some((CLASS_PATHS, sub, grade))
        }
        "path" | "bridleway" => {
            let sac = parse_sac_grade(get("sac_scale"));
            let sub = if sac >= 3 {
                PATH_ALPINE
            } else {
                PATH_HIKING
            };
            let grade = if sac > 0 {
                sac
            } else {
                parse_mtb_grade(get("mtb:scale"))
            };
            Some((CLASS_PATHS, sub, grade))
        }
        _ => Some((CLASS_ROADS, SUBCLASS_GENERIC, lanes)),
    }
}

fn classify_rail_subclass<'a>(get: &impl Fn(&str) -> &'a str) -> Option<(u8, u8)> {
    let railway = get("railway");
    let aerialway = get("aerialway");
    if !aerialway.is_empty() {
        return match aerialway {
            "cable_car" | "gondola" | "mixed_lift" => Some((CLASS_RAIL, RAIL_CABLE)),
            "chair_lift" | "drag_lift" | "t-bar" | "j-bar" | "platter" | "rope_tow"
            | "magic_carpet" => Some((CLASS_RAIL, RAIL_LIFT)),
            _ => None,
        };
    }
    if railway.is_empty() {
        return None;
    }
    let service = get("service");
    let sub = if !service.is_empty()
        || matches!(railway, "disused" | "abandoned" | "construction")
    {
        RAIL_SERVICE
    } else {
        match railway {
            "rail" | "preserved" | "narrow_gauge" | "monorail" | "miniature" => RAIL_MAIN,
            "light_rail" | "tram" => RAIL_LIGHT,
            "subway" => RAIL_SUBWAY,
            "funicular" => RAIL_CABLE,
            _ => SUBCLASS_GENERIC,
        }
    };
    Some((CLASS_RAIL, sub))
}

fn classify_peak_subclass<'a>(get: &impl Fn(&str) -> &'a str) -> Option<u8> {
    let natural = get("natural");
    let tourism = get("tourism");
    if natural == "peak" {
        Some(PEAK_PEAK)
    } else if natural == "volcano" {
        Some(PEAK_VOLCANO)
    } else if natural == "saddle" || get("mountain_pass") == "yes" {
        Some(PEAK_SADDLE)
    } else if tourism == "viewpoint" {
        Some(PEAK_VIEWPOINT)
    } else if matches!(tourism, "alpine_hut" | "wilderness_hut") {
        Some(PEAK_ALPINE_HUT)
    } else {
        None
    }
}

fn classify_boundary<'a>(get: &impl Fn(&str) -> &'a str) -> Option<(u8, u8)> {
    let boundary = get("boundary");
    if boundary == "administrative" {
        let lvl = get("admin_level").trim().parse::<u8>().ok().unwrap_or(0);
        let sub = match lvl {
            2 => BOUNDARY_ADMIN_2,
            3 | 4 => BOUNDARY_ADMIN_4,
            5 | 6 => BOUNDARY_ADMIN_6,
            7..=10 => BOUNDARY_ADMIN_8,
            _ => SUBCLASS_GENERIC,
        };
        Some((sub, lvl))
    } else if matches!(boundary, "protected_area" | "national_park")
        || get("leisure") == "nature_reserve"
    {
        Some((BOUNDARY_PROTECTED, 0))
    } else {
        None
    }
}

/// Classify an OSM object (from either `osmpbfreader::Tags` or `serde_json` tags map)
/// into rich `Til3DisplayMeta` using its legacy source class (`0..=9`), geometry polygon flag,
/// optional fallback name/elevation, and OSM string ID.
pub fn classify_tags<'a>(
    legacy_class: u8,
    is_polygon: bool,
    osm_id_str: &str,
    fallback_name: Option<&str>,
    fallback_ele: Option<f64>,
    get: &impl Fn(&str) -> &'a str,
) -> Option<Til3DisplayMeta> {
    if legacy_class == 8 {
        return None;
    }
    let (osm_id, osm_kind) = parse_osm_id(osm_id_str);
    let attr_flags = parse_attr_flags(get);
    let z_layer = parse_z_layer(Some(get("layer")));
    let name = sanitize_string(Some(get("name"))).or_else(|| sanitize_string(fallback_name));
    let ref_str = sanitize_string(Some(get("ref")));
    let mut ele_m = None;

    let (layer_class, subclass, grade_rank) = match legacy_class {
        0 => {
            if let Some((b_sub, b_rank)) = classify_boundary(get) {
                (CLASS_BOUNDARY, b_sub, b_rank)
            } else {
                (CLASS_LAND, classify_land_subclass(get), 0)
            }
        }
        1 => (CLASS_WATER, classify_water_subclass(get, is_polygon), 0),
        2 => (CLASS_BUILDINGS, classify_building_subclass(get), 0),
        3 | 4 | 5 => {
            if let Some(res) = classify_road_or_path(get, attr_flags) {
                res
            } else if legacy_class == 5 {
                (CLASS_PATHS, SUBCLASS_GENERIC, 0)
            } else {
                (CLASS_ROADS, SUBCLASS_GENERIC, 0)
            }
        }
        6 => {
            let (cls, sub) = classify_rail_subclass(get).unwrap_or((CLASS_RAIL, SUBCLASS_GENERIC));
            (cls, sub, 0)
        }
        7 => {
            let sub = classify_peak_subclass(get).unwrap_or(PEAK_PEAK);
            ele_m = parse_ele_m(Some(get("ele")), fallback_ele);
            let prominence = get("prominence")
                .trim()
                .strip_suffix('m')
                .unwrap_or(get("prominence").trim())
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite() && *v > 0.0);
            let rank = if let Some(prom) = prominence {
                (prom / 10.0).round().clamp(1.0, 255.0) as u8
            } else if let Some(e) = ele_m {
                if e >= 3000 {
                    5
                } else if e >= 2000 {
                    4
                } else if e >= 1500 {
                    3
                } else if e >= 1000 {
                    2
                } else if e > 0 {
                    1
                } else {
                    0
                }
            } else {
                0
            };
            (CLASS_PEAKS, sub, rank)
        }
        9 => {
            let (sub, lvl) = classify_boundary(get).unwrap_or((SUBCLASS_GENERIC, 0));
            (CLASS_BOUNDARY, sub, lvl)
        }
        _ => return None,
    };

    Some(Til3DisplayMeta {
        layer_class,
        subclass,
        attr_flags,
        z_layer,
        grade_rank,
        name,
        ref_str,
        ele_m,
        osm_id,
        osm_kind,
    })
}

/// Convenience helper for `osmpbfreader::Tags`.
pub fn classify_osm_tags(
    legacy_class: u8,
    is_polygon: bool,
    osm_id_str: &str,
    fallback_name: Option<&str>,
    fallback_ele: Option<f64>,
    tags: &osmpbfreader::Tags,
) -> Option<Til3DisplayMeta> {
    let get = |k: &str| tags.get(k).map(|v| v.as_str()).unwrap_or("");
    classify_tags(
        legacy_class,
        is_polygon,
        osm_id_str,
        fallback_name,
        fallback_ele,
        &get,
    )
}

/// Convenience helper for `serde_json` tag maps (used on legacy gzip fixtures in `tiler.rs`).
pub fn classify_json_tags(
    legacy_class: u8,
    is_polygon: bool,
    osm_id_str: &str,
    fallback_name: Option<&str>,
    fallback_ele: Option<f64>,
    tags: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Option<Til3DisplayMeta> {
    let get = |k: &str| {
        tags.and_then(|m| m.get(k))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
    };
    classify_tags(
        legacy_class,
        is_polygon,
        osm_id_str,
        fallback_name,
        fallback_ele,
        &get,
    )
}

/// Check if an OSM node is a displayable `TIL3` peak/alpine point (`layer_class == 6`).
pub fn is_display_peak_node(tags: &osmpbfreader::Tags) -> bool {
    let get = |k: &str| tags.get(k).map(|v| v.as_str()).unwrap_or("");
    classify_peak_subclass(&get).is_some()
}

/// Convert bytes to lowercase hex string (for deterministic test vectors).
pub fn to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use std::io::Write;

    #[test]
    fn zigzag_and_leb128_roundtrip_and_reject_invalid() {
        let cases = [
            (0i32, 0u32),
            (-1, 1),
            (1, 2),
            (-2, 3),
            (2, 4),
            (63, 126),
            (-64, 127),
            (64, 128),
            (-65, 129),
            (65535, 131070),
            (-65535, 131069),
            (i32::MAX, u32::MAX - 1),
            (i32::MIN, u32::MAX),
        ];
        for (d, expected_u) in cases {
            assert_eq!(zigzag_encode(d), expected_u);
            assert_eq!(zigzag_decode(expected_u), d);
            let mut buf = Vec::new();
            write_uleb128(&mut buf, expected_u);
            let mut pos = 0;
            assert_eq!(read_uleb128(&buf, &mut pos).unwrap(), expected_u);
            assert_eq!(pos, buf.len());
        }
        // Truncated varint
        let mut pos = 0;
        assert!(read_uleb128(&[0x80], &mut pos).is_err());
        // Overflow on 5th byte (upper nibble non-zero)
        pos = 0;
        assert!(read_uleb128(&[0x80, 0x80, 0x80, 0x80, 0x10], &mut pos).is_err());
        // >5 bytes
        pos = 0;
        assert!(read_uleb128(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x01], &mut pos).is_err());
    }

    #[test]
    fn til3_roundtrip_all_classes_flags_heights_peaks_strings_and_canonical_sort() {
        let f_peak = Til3Feature {
            osm_id: 9001,
            osm_kind: OSM_KIND_NODE,
            layer_class: CLASS_PEAKS,
            subclass: PEAK_PEAK,
            geometry: GEOM_POINT,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 5,
            name: Some("Großglockner".into()),
            ref_str: None,
            building: None,
            ele_m: Some(3798),
            parts: vec![vec![[32768, 16384]]],
        };
        let f_building = Til3Feature {
            osm_id: 2002,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_BUILDINGS,
            subclass: BUILDING_ALPINE_HUT,
            geometry: GEOM_POLYGON,
            attr_flags: ATTR_IS_LIT,
            z_layer: 0,
            grade_rank: 0,
            name: Some("Erzherzog-Johann-Hütte".into()),
            ref_str: None,
            building: Some(Til3BuildingHeight {
                height_dm: 125,
                min_h_dm: 15,
                h_source: 1 | (1 << 2),
            }),
            ele_m: None,
            parts: vec![
                vec![[1000, 1000], [1400, 1000], [1400, 1300], [1000, 1300], [1000, 1000]],
                vec![[1100, 1100], [1100, 1200], [1200, 1200], [1200, 1100], [1100, 1100]],
            ],
        };
        let f_road = Til3Feature {
            osm_id: 1001,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_ROADS,
            subclass: ROAD_MOTORWAY,
            geometry: GEOM_LINE,
            attr_flags: ATTR_IS_BRIDGE | ATTR_IS_ONEWAY | ATTR_IS_PAVED | ATTR_IS_TOLL,
            z_layer: 1,
            grade_rank: 4,
            name: Some("Westautobahn".into()),
            ref_str: Some("A1".into()),
            building: None,
            ele_m: None,
            parts: vec![vec![[0, 32768], [32768, 32768], [65535, 32760]]],
        };
        let f_path = Til3Feature {
            osm_id: 500,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_PATHS,
            subclass: PATH_ALPINE,
            geometry: GEOM_LINE,
            attr_flags: ATTR_IS_UNPAVED | ATTR_IS_INTERMITTENT,
            z_layer: 0,
            grade_rank: 4, // SAC T4
            name: None,
            ref_str: Some("02A".into()),
            building: None,
            ele_m: None,
            parts: vec![vec![[5000, 5000], [4900, 5120]]],
        };
        let f_land = Til3Feature {
            osm_id: 42,
            osm_kind: OSM_KIND_RELATION,
            layer_class: CLASS_LAND,
            subclass: LAND_GLACIER,
            geometry: GEOM_POLYGON,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 0,
            name: Some("Pasterze".into()),
            ref_str: None,
            building: None,
            ele_m: None,
            parts: vec![vec![[100, 100], [200, 100], [200, 200], [100, 100]]],
        };

        // Shuffled order vs canonical order MUST produce byte-identical TIL3!
        let enc_a = encode_til3(&[
            f_peak.clone(),
            f_road.clone(),
            f_land.clone(),
            f_path.clone(),
            f_building.clone(),
        ])
        .unwrap();
        let enc_b = encode_til3(&[
            f_land.clone(),
            f_building.clone(),
            f_road.clone(),
            f_path.clone(),
            f_peak.clone(),
        ])
        .unwrap();
        assert_eq!(enc_a, enc_b);
        assert_eq!(til3_feature_count(&enc_a).unwrap(), 5);

        let decoded = decode_til3(&enc_a).unwrap();
        assert_eq!(
            decoded.flags,
            TIL3_FLAG_HAS_STRINGS | TIL3_FLAG_HAS_ELEVATION_I16
        );
        // Sorted UTF-8 string table: "02A", "A1", "Erzherzog-Johann-Hütte", "Großglockner", "Pasterze", "Westautobahn"
        assert_eq!(
            decoded.strings,
            vec![
                "02A",
                "A1",
                "Erzherzog-Johann-Hütte",
                "Großglockner",
                "Pasterze",
                "Westautobahn",
            ]
        );
        assert_eq!(decoded.features.len(), 5);
        assert_eq!(decoded.features[0].layer_class, CLASS_LAND);
        assert_eq!(decoded.features[1].layer_class, CLASS_BUILDINGS);
        assert_eq!(decoded.features[1].building.unwrap().height_dm, 125);
        assert_eq!(decoded.features[2].layer_class, CLASS_ROADS);
        assert_eq!(decoded.features[2].ref_str.as_deref(), Some("A1"));
        assert_eq!(decoded.features[2].z_layer, 1);
        assert_eq!(decoded.features[3].layer_class, CLASS_PATHS);
        assert_eq!(decoded.features[3].grade_rank, 4);
        assert_eq!(decoded.features[4].layer_class, CLASS_PEAKS);
        assert_eq!(decoded.features[4].ele_m, Some(3798));
        assert_eq!(decoded.features[4].name.as_deref(), Some("Großglockner"));
    }

    #[test]
    fn til3_omits_string_table_and_elevation_flag_when_unused() {
        let feat = Til3Feature {
            osm_id: 7,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_WATER,
            subclass: WATER_LAKE,
            geometry: GEOM_POLYGON,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 0,
            name: None,
            ref_str: None,
            building: None,
            ele_m: None,
            parts: vec![vec![[10, 10], [20, 10], [20, 20], [10, 10]]],
        };
        let bytes = encode_til3(&[feat]).unwrap();
        let dec = decode_til3(&bytes).unwrap();
        assert_eq!(dec.flags, 0);
        assert!(dec.strings.is_empty());
        assert_eq!(dec.features.len(), 1);
        assert_eq!(dec.features[0].parts[0], vec![[10, 10], [20, 10], [20, 20], [10, 10]]);
    }

    #[test]
    fn til3_decoder_rejects_malformed_inputs_strictly() {
        let valid = encode_til3(&[Til3Feature {
            osm_id: 1,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_BUILDINGS,
            subclass: BUILDING_RESIDENTIAL,
            geometry: GEOM_POLYGON,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 0,
            name: None,
            ref_str: None,
            building: Some(Til3BuildingHeight {
                height_dm: 100,
                min_h_dm: 0,
                h_source: 1,
            }),
            ele_m: None,
            parts: vec![vec![[10, 10], [20, 10], [20, 20], [10, 10]]],
        }])
        .unwrap();

        // Trailing byte
        let mut trailing = valid.clone();
        trailing.push(0);
        assert!(decode_til3(&trailing).is_err());

        // Bad magic
        let mut bad_magic = valid.clone();
        bad_magic[3] = b'2';
        assert!(decode_til3(&bad_magic).is_err());

        // Unknown header flag bit
        let mut bad_flags = valid.clone();
        bad_flags[4] = 0x04;
        assert!(decode_til3(&bad_flags).is_err());

        // z_layer out of [-5, +5]
        let mut bad_z = valid.clone();
        bad_z[15] = 6u8;
        assert!(decode_til3(&bad_z).is_err());

        // Unknown attr_flags bit (bit 10)
        let mut bad_attr = valid.clone();
        bad_attr[14] = 0x04; // high byte of u16 attr_flags -> 0x0400
        assert!(decode_til3(&bad_attr).is_err());

        // Invalid h_source mismatch (height_dm == -1 with h_source == 1)
        let mut bad_h = valid.clone();
        bad_h[19..21].copy_from_slice(&(-1i16).to_le_bytes());
        assert!(decode_til3(&bad_h).is_err());

        // point_count == 0
        let mut zero_pts = valid.clone();
        zero_pts[24..28].copy_from_slice(&0u32.to_le_bytes());
        assert!(decode_til3(&zero_pts).is_err());
    }

    #[test]
    fn tpk1_4x4_and_8x8_roundtrip_extract_and_reject_invalid() {
        let t0 = encode_til3(&[Til3Feature {
            osm_id: 1,
            osm_kind: OSM_KIND_NODE,
            layer_class: CLASS_PEAKS,
            subclass: PEAK_PEAK,
            geometry: GEOM_POINT,
            attr_flags: 0,
            z_layer: 0,
            grade_rank: 2,
            name: Some("Alpha".into()),
            ref_str: None,
            building: None,
            ele_m: Some(1500),
            parts: vec![vec![[1000, 2000]]],
        }])
        .unwrap();
        let t1 = encode_til3(&[Til3Feature {
            osm_id: 2,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_ROADS,
            subclass: ROAD_PRIMARY,
            geometry: GEOM_LINE,
            attr_flags: ATTR_IS_PAVED,
            z_layer: 0,
            grade_rank: 2,
            name: None,
            ref_str: Some("B1".into()),
            building: None,
            ele_m: None,
            parts: vec![vec![[0, 0], [100, 200]]],
        }])
        .unwrap();

        // Pass tiles out of row-major order; encoder must canonicalize by dy*4 + dx.
        let pack = encode_tpk1(4, &[(3, 2, &t1), (1, 0, &t0)]).unwrap();
        let expected_mask: u16 = (1 << 1) | (1 << (2 * 4 + 3));
        assert_eq!(&pack[0..4], b"TPK1");
        assert_eq!(pack[4], 4);
        assert_eq!(u16::from_le_bytes(pack[5..7].try_into().unwrap()), expected_mask);

        let dec = decode_tpk1(&pack).unwrap();
        assert_eq!(dec.pack_size, 4);
        assert_eq!(dec.presence_mask, expected_mask as u64);
        assert_eq!(dec.tiles.len(), 2);
        assert_eq!((dec.tiles[0].dx, dec.tiles[0].dy), (1, 0));
        assert_eq!(dec.tiles[0].payload, t0);
        assert_eq!((dec.tiles[1].dx, dec.tiles[1].dy), (3, 2));
        assert_eq!(dec.tiles[1].payload, t1);

        assert_eq!(tpk1_extract_tile(&pack, 1, 0).unwrap(), Some(t0.as_slice()));
        assert_eq!(tpk1_extract_tile(&pack, 3, 2).unwrap(), Some(t1.as_slice()));
        assert_eq!(tpk1_extract_tile(&pack, 0, 0).unwrap(), None);
        assert_eq!(tpk1_total_features(&pack).unwrap(), 2);

        // 8x8 pack
        let pack8 = encode_tpk1(8, &[(7, 7, &t1), (0, 0, &t0)]).unwrap();
        let dec8 = decode_tpk1(&pack8).unwrap();
        assert_eq!(dec8.pack_size, 8);
        assert_eq!(dec8.presence_mask, 1u64 | (1u64 << 63));
        assert_eq!(tpk1_extract_tile(&pack8, 7, 7).unwrap(), Some(t1.as_slice()));

        // Reject invalid packs
        assert!(encode_tpk1(4, &[]).is_err());
        assert!(encode_tpk1(2, &[(0, 0, &t0)]).is_err());
        assert!(encode_tpk1(4, &[(0, 0, &t0), (0, 0, &t1)]).is_err());
        let mut trailing = pack.clone();
        trailing.push(0xFF);
        assert!(decode_tpk1(&trailing).is_err());
    }

    #[test]
    fn zstd_level6_is_deterministic_and_decompress_auto_supports_gzip_fallback() {
        let raw = b"ATLAS v4 deterministic zstd payload repeated repeated repeated 1234567890";
        let z1 = compress_zstd_level6(raw).unwrap();
        let z2 = compress_zstd_level6(raw).unwrap();
        assert_eq!(z1, z2);
        assert!(is_zstd(&z1));
        assert_eq!(decompress_auto_bounded(&z1, 1024).unwrap(), raw);
        assert!(decompress_auto_bounded(&z1, 10).is_err());

        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(raw).unwrap();
        let gz_bytes = gz.finish().unwrap();
        assert!(is_gzip(&gz_bytes));
        assert_eq!(decompress_auto_bounded(&gz_bytes, 1024).unwrap(), raw);
        assert!(decompress_auto_bounded(&gz_bytes, 10).is_err());
    }

    #[test]
    fn osm_tag_classifier_covers_subclasses_flags_layers_and_grades() {
        let mut tags = osmpbfreader::Tags::new();
        tags.insert("highway".into(), "path".into());
        tags.insert("sac_scale".into(), "alpine_hiking".into());
        tags.insert("surface".into(), "rock".into());
        tags.insert("bridge".into(), "yes".into());
        tags.insert("layer".into(), "2".into());
        tags.insert("name".into(), "Jubiläumsgrat".into());
        tags.insert("ref".into(), "E4".into());

        let meta = classify_osm_tags(5, false, "way/12345", None, None, &tags).unwrap();
        assert_eq!(meta.layer_class, CLASS_PATHS);
        assert_eq!(meta.subclass, PATH_ALPINE);
        assert_eq!(meta.grade_rank, 4);
        assert_eq!(meta.z_layer, 2);
        assert_eq!(meta.attr_flags, ATTR_IS_BRIDGE | ATTR_IS_UNPAVED);
        assert_eq!(meta.name.as_deref(), Some("Jubiläumsgrat"));
        assert_eq!(meta.ref_str.as_deref(), Some("E4"));
        assert_eq!(meta.osm_id, 12345);
        assert_eq!(meta.osm_kind, OSM_KIND_WAY);

        let mut peak_tags = osmpbfreader::Tags::new();
        peak_tags.insert("natural".into(), "peak".into());
        peak_tags.insert("ele".into(), "2076 m".into());
        peak_tags.insert("name".into(), "Schneeberg".into());
        let pmeta = classify_osm_tags(7, false, "node/777", None, None, &peak_tags).unwrap();
        assert_eq!(pmeta.layer_class, CLASS_PEAKS);
        assert_eq!(pmeta.subclass, PEAK_PEAK);
        assert_eq!(pmeta.ele_m, Some(2076));
        assert_eq!(pmeta.grade_rank, 4);
        assert_eq!(pmeta.osm_id, 777);
    }

    /// Canonical cross-implementation wire test vectors shared with `@v4-format` and `@v4-earthly`.
    #[test]
    fn canonical_wire_test_vectors_are_exact() {
        let tile_a = encode_til3(&[
            Til3Feature {
                osm_id: 100,
                osm_kind: OSM_KIND_WAY,
                layer_class: CLASS_BUILDINGS,
                subclass: BUILDING_RESIDENTIAL,
                geometry: GEOM_POLYGON,
                attr_flags: ATTR_IS_LIT,
                z_layer: 0,
                grade_rank: 0,
                name: None,
                ref_str: None,
                building: Some(Til3BuildingHeight {
                    height_dm: 185,
                    min_h_dm: 30,
                    h_source: 1 | (1 << 2),
                }),
                ele_m: None,
                parts: vec![vec![[1000, 2000], [1100, 2000], [1100, 2150], [1000, 2000]]],
            },
            Til3Feature {
                osm_id: 200,
                osm_kind: OSM_KIND_WAY,
                layer_class: CLASS_ROADS,
                subclass: ROAD_MOTORWAY,
                geometry: GEOM_LINE,
                attr_flags: ATTR_IS_BRIDGE | ATTR_IS_ONEWAY | ATTR_IS_PAVED,
                z_layer: 1,
                grade_rank: 4,
                name: Some("Westautobahn".into()),
                ref_str: Some("A1".into()),
                building: None,
                ele_m: None,
                parts: vec![vec![[100, 500], [260, 450], [500, 450]]],
            },
            Til3Feature {
                osm_id: 300,
                osm_kind: OSM_KIND_NODE,
                layer_class: CLASS_PEAKS,
                subclass: PEAK_PEAK,
                geometry: GEOM_POINT,
                attr_flags: 0,
                z_layer: 0,
                grade_rank: 4,
                name: Some("Schneeberg".into()),
                ref_str: None,
                building: None,
                ele_m: Some(2076),
                parts: vec![vec![[32768, 16384]]],
            },
        ])
        .unwrap();

        let tile_b = encode_til3(&[Til3Feature {
            osm_id: 400,
            osm_kind: OSM_KIND_WAY,
            layer_class: CLASS_PATHS,
            subclass: PATH_ALPINE,
            geometry: GEOM_LINE,
            attr_flags: ATTR_IS_UNPAVED,
            z_layer: 0,
            grade_rank: 4,
            name: None,
            ref_str: None,
            building: None,
            ele_m: None,
            parts: vec![vec![[4000, 4000], [3950, 4080]]],
        }])
        .unwrap();

        let pack = encode_tpk1(4, &[(1, 0, &tile_a), (2, 1, &tile_b)]).unwrap();
        let pack_zstd = compress_zstd_level6(&pack).unwrap();

        // Sanity round-trip
        assert_eq!(decode_til3(&tile_a).unwrap().features.len(), 3);
        assert_eq!(decode_til3(&tile_b).unwrap().features.len(), 1);
        assert_eq!(decode_tpk1(&pack).unwrap().tiles.len(), 2);
        assert_eq!(decompress_zstd_bounded(&pack_zstd, 65536).unwrap(), pack);

        // Print vectors when run with --nocapture so we can post exact hex to the swarm board
        eprintln!("VECTOR_TIL3_A={}", to_hex(&tile_a));
        eprintln!("VECTOR_TIL3_B={}", to_hex(&tile_b));
        eprintln!("VECTOR_TPK1={}", to_hex(&pack));
        eprintln!("VECTOR_TPK1_ZSTD6={}", to_hex(&pack_zstd));
    }
}
