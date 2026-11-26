//! Routing cell layout, validation, RCL1–RCL4 codecs, 8x8 snapping grid, and graph partitioning.
use crate::{
    hash::{FastMap, FastSet},
    *,
};
use std::collections::BTreeMap;

pub const CELL_ZOOM: u32 = 14;
pub const SNAP_GRID_DIM: usize = 8;
pub const SNAP_GRID_BUCKETS: usize = SNAP_GRID_DIM * SNAP_GRID_DIM;

#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq, Ord, PartialOrd)]
pub struct CellAddr {
    pub z: u8,
    pub x: u32,
    pub y: u32,
}

impl CellAddr {
    #[inline]
    pub const fn base(x: u32, y: u32) -> Self {
        Self {
            z: CELL_ZOOM as u8,
            x,
            y,
        }
    }

    #[inline]
    pub const fn new(z: u8, x: u32, y: u32) -> Self {
        Self { z, x, y }
    }

    #[inline]
    pub fn for_pos(z: u8, p: [f64; 2]) -> Self {
        let (x, y) = cell_at(z, p);
        Self { z, x, y }
    }

    #[inline]
    pub const fn parent_at(self, target_z: u8) -> Self {
        let shift = self.z.saturating_sub(target_z);
        Self {
            z: target_z,
            x: self.x >> shift,
            y: self.y >> shift,
        }
    }
}

#[inline]
pub fn mercator(p: [f64; 2]) -> [f64; 2] {
    let lat = p[1].clamp(-85.051_128_78, 85.051_128_78).to_radians();
    [
        (p[0] + 180.0) / 360.0,
        (1.0 - (lat.tan() + 1.0 / lat.cos()).ln() / std::f64::consts::PI) / 2.0,
    ]
}

#[inline]
pub fn cell_at(z: u8, p: [f64; 2]) -> (u32, u32) {
    let n = (1_u32 << z) as f64;
    let m = mercator(p);
    (
        (m[0] * n).floor().clamp(0.0, n - 1.0) as u32,
        (m[1] * n).floor().clamp(0.0, n - 1.0) as u32,
    )
}

pub fn cell(p: [f64; 2]) -> (u32, u32) {
    cell_at(CELL_ZOOM as u8, p)
}

pub fn key(c: (u32, u32)) -> String {
    format!("routing/cells/{}/{}/{}", CELL_ZOOM, c.0, c.1)
}

pub fn key_at(addr: CellAddr) -> String {
    format!("routing/cells/{}/{}/{}", addr.z, addr.x, addr.y)
}

/// Compact CSR uniform 8x8 spatial grid over a z14 cell's Web Mercator extent.
#[derive(Clone, Debug)]
pub struct SnapGrid {
    pub offsets: [u32; SNAP_GRID_BUCKETS + 1],
    pub entries: Vec<u32>,
}

impl SnapGrid {
    pub fn build(address: (u32, u32), graph: &Graph) -> Self {
        let n = (1_u32 << CELL_ZOOM) as f64;
        let ox = address.0 as f64;
        let oy = address.1 as f64;
        let mut counts = [0u32; SNAP_GRID_BUCKETS];
        let mut ranges = Vec::with_capacity(graph.segments.len());

        for seg in &graph.segments {
            let ma = mercator(graph.nodes[seg.a as usize].position);
            let mb = mercator(graph.nodes[seg.b as usize].position);
            let ax = (ma[0] * n - ox).clamp(0.0, 1.0);
            let ay = (ma[1] * n - oy).clamp(0.0, 1.0);
            let bx = (mb[0] * n - ox).clamp(0.0, 1.0);
            let by = (mb[1] * n - oy).clamp(0.0, 1.0);
            let x0 = ((ax.min(bx) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
            let x1 = ((ax.max(bx) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
            let y0 = ((ay.min(by) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
            let y1 = ((ay.max(by) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
            ranges.push((x0 as u8, x1 as u8, y0 as u8, y1 as u8));
            for by_i in y0..=y1 {
                for bx_i in x0..=x1 {
                    counts[by_i * SNAP_GRID_DIM + bx_i] += 1;
                }
            }
        }

        let mut offsets = [0u32; SNAP_GRID_BUCKETS + 1];
        for i in 0..SNAP_GRID_BUCKETS {
            offsets[i + 1] = offsets[i] + counts[i];
        }
        let mut cursor = offsets;
        let mut entries = vec![0u32; offsets[SNAP_GRID_BUCKETS] as usize];
        for (seg_idx, (x0, x1, y0, y1)) in ranges.into_iter().enumerate() {
            for by_i in y0 as usize..=y1 as usize {
                for bx_i in x0 as usize..=x1 as usize {
                    let b = by_i * SNAP_GRID_DIM + bx_i;
                    let dst = cursor[b] as usize;
                    entries[dst] = seg_idx as u32;
                    cursor[b] += 1;
                }
            }
        }
        Self { offsets, entries }
    }

    #[inline]
    pub fn bucket_range(
        address: (u32, u32),
        p: [f64; 2],
        limit_meters: f64,
    ) -> ((usize, usize), (usize, usize)) {
        let dlat = (limit_meters / 6_371_000.0).to_degrees() + 1e-8;
        let dlon = dlat / (p[1].abs() + dlat).min(85.0).to_radians().cos().max(1e-6);
        let top_left = mercator([p[0] - dlon, (p[1] + dlat).min(85.05)]);
        let bot_right = mercator([p[0] + dlon, (p[1] - dlat).max(-85.05)]);
        let n = (1_u32 << CELL_ZOOM) as f64;
        let ox = address.0 as f64;
        let oy = address.1 as f64;
        let fx0 = (top_left[0] * n - ox).clamp(0.0, 1.0);
        let fx1 = (bot_right[0] * n - ox).clamp(0.0, 1.0);
        let fy0 = (top_left[1] * n - oy).clamp(0.0, 1.0);
        let fy1 = (bot_right[1] * n - oy).clamp(0.0, 1.0);
        let x0 = ((fx0.min(fx1) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
        let x1 = ((fx0.max(fx1) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
        let y0 = ((fy0.min(fy1) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
        let y1 = ((fy0.max(fy1) * SNAP_GRID_DIM as f64).floor() as usize).min(SNAP_GRID_DIM - 1);
        ((x0, x1), (y0, y1))
    }

    #[inline]
    pub fn bucket(&self, bx: usize, by: usize) -> &[u32] {
        let idx = by * SNAP_GRID_DIM + bx;
        let start = self.offsets[idx] as usize;
        let end = self.offsets[idx + 1] as usize;
        &self.entries[start..end]
    }

    pub fn encode(&self, out: &mut Vec<u8>) {
        out.push(SNAP_GRID_DIM as u8);
        for &o in &self.offsets {
            out.extend_from_slice(&o.to_le_bytes());
        }
        for &e in &self.entries {
            out.extend_from_slice(&e.to_le_bytes());
        }
    }

    pub fn decode(bytes: &[u8], segment_count: usize) -> Result<(Self, usize), String> {
        let header_bytes = 1 + (SNAP_GRID_BUCKETS + 1) * 4;
        if bytes.len() < header_bytes {
            return Err("Truncated RCL4 snapping grid".into());
        }
        if bytes[0] as usize != SNAP_GRID_DIM {
            return Err("Unsupported RCL4 snapping grid dimension".into());
        }
        let mut offsets = [0u32; SNAP_GRID_BUCKETS + 1];
        for (i, slot) in offsets.iter_mut().enumerate() {
            let p = 1 + i * 4;
            *slot = u32::from_le_bytes(bytes[p..p + 4].try_into().unwrap());
        }
        if offsets[0] != 0 || offsets.windows(2).any(|w| w[0] > w[1]) {
            return Err("Invalid RCL4 snapping grid offsets".into());
        }
        let entry_count = offsets[SNAP_GRID_BUCKETS] as usize;
        if entry_count > segment_count.saturating_mul(SNAP_GRID_BUCKETS).max(SNAP_GRID_BUCKETS) {
            return Err("Oversized RCL4 snapping grid".into());
        }
        let total = header_bytes + entry_count * 4;
        if bytes.len() < total {
            return Err("Truncated RCL4 snapping grid entries".into());
        }
        let mut entries = Vec::with_capacity(entry_count);
        for chunk in bytes[header_bytes..total].chunks_exact(4) {
            let idx = u32::from_le_bytes(chunk.try_into().unwrap());
            if idx as usize >= segment_count {
                return Err("Out-of-bounds RCL4 snapping grid segment".into());
            }
            entries.push(idx);
        }
        Ok((Self { offsets, entries }, total))
    }

    pub fn memory(&self) -> usize {
        std::mem::size_of::<Self>() + self.entries.len() * 4
    }
}

pub struct Cell {
    pub address: (u32, u32),
    pub graph: Graph,
    pub ids: Vec<u128>,
    pub stable_ids: bool,
    pub version: u8,
    pub way_meta: FastMap<i64, WayMeta>,
    pub snap_grid: SnapGrid,
    pub(crate) incoming: Vec<Vec<Arc>>,
    pub(crate) by_id: FastMap<i64, usize>,
    pub(crate) turns_by_node: FastMap<i64, Vec<Turn>>,
}

const RCL4_FLAG_WAY_META: u32 = 1;
const RCL4_FLAG_SNAP_GRID: u32 = 2;
pub const MAX_RCL4_NAME_BYTES: usize = 256;

#[inline]
fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

impl Cell {
    pub fn new(address: (u32, u32), graph: Graph, ids: Vec<u32>) -> Result<Self, String> {
        let version = if graph.profile.is_some() { 2 } else { 1 };
        Self::build(
            address,
            graph,
            ids.into_iter().map(u128::from).collect(),
            false,
            version,
            FastMap::default(),
            None,
        )
    }

    /// OSM way ID plus the segment's index in the complete original way (RCL3).
    /// Independent of extract extent, accepted-profile filtering and compiler order.
    pub fn osm(address: (u32, u32), graph: Graph, ids: Vec<u128>) -> Result<Self, String> {
        Self::build(address, graph, ids, true, 3, FastMap::default(), None)
    }

    /// Upgraded RCL4 z14 base cell with stable OSM segment identities, optional way metadata
    /// (street names, road classes, roundabouts), and embedded 8x8 spatial snapping grid.
    pub fn v4(
        address: (u32, u32),
        graph: Graph,
        ids: Vec<u128>,
        way_meta: FastMap<i64, WayMeta>,
    ) -> Result<Self, String> {
        Self::build(address, graph, ids, true, 4, way_meta, None)
    }

    fn build(
        address: (u32, u32),
        graph: Graph,
        ids: Vec<u128>,
        stable_ids: bool,
        version: u8,
        way_meta: FastMap<i64, WayMeta>,
        decoded_grid: Option<SnapGrid>,
    ) -> Result<Self, String> {
        if address.0 >= 1 << CELL_ZOOM
            || address.1 >= 1 << CELL_ZOOM
            || graph.nodes.len() > 200_000
            || graph.segments.len() > 300_000
            || graph.turns.len() > 50_000
            || ids.len() != graph.segments.len()
            || ids.windows(2).any(|v| v[0] >= v[1])
            || (stable_ids
                && (graph.profile.is_none()
                    || ids
                        .iter()
                        .zip(&graph.segments)
                        .any(|(id, segment)| segment.way <= 0 || *id >> 32 != segment.way as u128)))
        {
            return Err("Invalid routing cell".into());
        }
        let mut by_id = FastMap::with_capacity_and_hasher(graph.nodes.len(), Default::default());
        for (i, n) in graph.nodes.iter().enumerate() {
            by_id.insert(n.id, i);
        }
        let mut turns_by_node = FastMap::<i64, Vec<Turn>>::default();
        for t in &graph.turns {
            turns_by_node.entry(t.via).or_default().push(*t);
        }
        let mut incoming = vec![Vec::new(); graph.nodes.len()];
        for (from, arcs) in graph.adjacency.iter().enumerate() {
            for arc in arcs {
                incoming[arc.to].push(Arc {
                    to: from,
                    segment: arc.segment,
                    meters: arc.meters,
                    seconds: arc.seconds,
                });
            }
        }
        let mut way_meta = way_meta;
        for meta in way_meta.values_mut() {
            if let Some(name) = meta.name.as_mut() {
                if name.len() > MAX_RCL4_NAME_BYTES {
                    let truncated = truncate_utf8(name, MAX_RCL4_NAME_BYTES).to_string();
                    *name = truncated;
                }
            }
        }
        let snap_grid = decoded_grid.unwrap_or_else(|| SnapGrid::build(address, &graph));
        Ok(Self {
            incoming,
            turns_by_node,
            address,
            graph,
            ids,
            stable_ids,
            version,
            way_meta,
            snap_grid,
            by_id,
        })
    }

    pub fn encode(&self) -> Vec<u8> {
        let magic = match self.version {
            4 => b"RCL4",
            3 => b"RCL3",
            2 => b"RCL2",
            _ => {
                if self.stable_ids {
                    b"RCL3"
                } else if self.graph.profile.is_some() {
                    b"RCL2"
                } else {
                    b"RCL1"
                }
            }
        };
        let mut out = magic.to_vec();
        for v in [CELL_ZOOM, self.address.0, self.address.1] {
            out.extend(v.to_le_bytes());
        }
        out.extend(self.graph.encode());
        for id in &self.ids {
            if self.stable_ids {
                out.extend(id.to_le_bytes());
            } else {
                out.extend((*id as u32).to_le_bytes());
            }
        }
        if magic == b"RCL4" {
            let mut flags = RCL4_FLAG_SNAP_GRID;
            if !self.way_meta.is_empty() {
                flags |= RCL4_FLAG_WAY_META;
            }
            out.extend_from_slice(&flags.to_le_bytes());
            if flags & RCL4_FLAG_WAY_META != 0 {
                // Deterministic ordering by way ID and deduplicated string table.
                let mut sorted: Vec<(i64, &WayMeta)> =
                    self.way_meta.iter().map(|(&w, m)| (w, m)).collect();
                sorted.sort_by_key(|(w, _)| *w);
                let mut strings: Vec<&str> = Vec::new();
                let mut string_idx = FastMap::<&str, u32>::default();
                let mut encoded_entries = Vec::with_capacity(sorted.len());
                for (way, meta) in sorted {
                    let name_idx = if let Some(name) = meta.name.as_deref() {
                        let safe = truncate_utf8(name, MAX_RCL4_NAME_BYTES);
                        *string_idx.entry(safe).or_insert_with(|| {
                            let idx = strings.len() as u32;
                            strings.push(safe);
                            idx
                        })
                    } else {
                        u32::MAX
                    };
                    encoded_entries.push((
                        way,
                        name_idx,
                        meta.road_class as u8,
                        u8::from(meta.roundabout),
                    ));
                }
                out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
                for s in strings {
                    let bytes = s.as_bytes();
                    out.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
                    out.extend_from_slice(bytes);
                }
                out.extend_from_slice(&(encoded_entries.len() as u32).to_le_bytes());
                for (way, name_idx, road_class, way_flags) in encoded_entries {
                    out.extend_from_slice(&way.to_le_bytes());
                    out.extend_from_slice(&name_idx.to_le_bytes());
                    out.push(road_class);
                    out.push(way_flags);
                }
            }
            self.snap_grid.encode(&mut out);
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 28 {
            return Err("Invalid routing cell header".into());
        }
        let version = match &bytes[..4] {
            b"RCL1" => 1u8,
            b"RCL2" => 2u8,
            b"RCL3" => 3u8,
            b"RCL4" => 4u8,
            _ => return Err("Invalid routing cell header".into()),
        };
        let u = |i| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
        if u(4) != CELL_ZOOM {
            return Err("Unsupported routing cell zoom".into());
        }
        let (n, e) = (u(20) as usize, u(24) as usize);
        if n > 200_000 || e > 300_000 {
            return Err("Invalid routing cell size".into());
        }
        let stable_ids = version >= 3;
        let graph_end = if version >= 2 {
            if bytes.len() < 36 || &bytes[16..20] != b"RTE2" {
                return Err("Invalid profiled cell".into());
            }
            let t = u(28) as usize;
            if t > 50_000 {
                return Err("Routing cell has too many restrictions".into());
            }
            36 + n * 24 + e * 28 + t * 32
        } else {
            28 + n * 24 + e * 20
        };
        let ids_end = graph_end + e * if stable_ids { 16 } else { 4 };
        if version < 4 {
            if bytes.len() != ids_end {
                return Err("Invalid routing cell size".into());
            }
        } else if bytes.len() < ids_end + 4 {
            return Err("Invalid RCL4 routing cell size".into());
        }
        let graph = Graph::decode(&bytes[16..graph_end])?;
        let ids = bytes[graph_end..ids_end]
            .chunks_exact(if stable_ids { 16 } else { 4 })
            .map(|v| {
                if stable_ids {
                    u128::from_le_bytes(v.try_into().unwrap())
                } else {
                    u32::from_le_bytes(v.try_into().unwrap()) as u128
                }
            })
            .collect();
        let mut way_meta = FastMap::default();
        let mut decoded_grid = None;
        if version == 4 {
            let mut pos = ids_end;
            let flags = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap());
            pos += 4;
            if flags & !(RCL4_FLAG_WAY_META | RCL4_FLAG_SNAP_GRID) != 0 {
                return Err("Unsupported RCL4 flags".into());
            }
            if flags & RCL4_FLAG_WAY_META != 0 {
                if pos + 4 > bytes.len() {
                    return Err("Truncated RCL4 string table".into());
                }
                let str_count = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                if str_count > 100_000 {
                    return Err("Oversized RCL4 string table".into());
                }
                let mut strings = Vec::with_capacity(str_count);
                for _ in 0..str_count {
                    if pos + 2 > bytes.len() {
                        return Err("Truncated RCL4 string".into());
                    }
                    let len = u16::from_le_bytes(bytes[pos..pos + 2].try_into().unwrap()) as usize;
                    pos += 2;
                    if len > MAX_RCL4_NAME_BYTES || pos + len > bytes.len() {
                        return Err("Invalid RCL4 string length".into());
                    }
                    let s = std::str::from_utf8(&bytes[pos..pos + len])
                        .map_err(|_| "Invalid UTF-8 in RCL4 street name".to_string())?
                        .to_string();
                    pos += len;
                    strings.push(s);
                }
                if pos + 4 > bytes.len() {
                    return Err("Truncated RCL4 way metadata".into());
                }
                let meta_count = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                if meta_count > 100_000 || pos + meta_count * 14 > bytes.len() {
                    return Err("Invalid RCL4 way metadata length".into());
                }
                way_meta.reserve(meta_count);
                for _ in 0..meta_count {
                    let way = i64::from_le_bytes(bytes[pos..pos + 8].try_into().unwrap());
                    let name_idx = u32::from_le_bytes(bytes[pos + 8..pos + 12].try_into().unwrap());
                    let road_class = RoadClass::from_u8(bytes[pos + 12])?;
                    let way_flags = bytes[pos + 13];
                    if way_flags & !1 != 0 {
                        return Err("Invalid RCL4 way flags".into());
                    }
                    let name = if name_idx == u32::MAX {
                        None
                    } else {
                        Some(
                            strings
                                .get(name_idx as usize)
                                .ok_or("Out-of-bounds RCL4 street name index")?
                                .clone(),
                        )
                    };
                    way_meta.insert(
                        way,
                        WayMeta {
                            name,
                            road_class,
                            roundabout: way_flags & 1 != 0,
                        },
                    );
                    pos += 14;
                }
            }
            if flags & RCL4_FLAG_SNAP_GRID != 0 {
                let (grid, consumed) = SnapGrid::decode(&bytes[pos..], e)?;
                pos += consumed;
                decoded_grid = Some(grid);
            }
            if pos != bytes.len() {
                return Err("Trailing bytes in RCL4 cell".into());
            }
        }
        Self::build(
            (u(8), u(12)),
            graph,
            ids,
            stable_ids,
            version,
            way_meta,
            decoded_grid,
        )
    }

    pub(crate) fn memory(&self) -> usize {
        self.graph.nodes.len() * 128
            + self.graph.segments.len() * 272
            + self.graph.turns.len() * 96
            + self.way_meta.len() * 64
            + self.snap_grid.memory()
            + 256
    }
}

/// Conservative segment bounding-box coverage supports snapping even when neither
/// endpoint is in the clicked cell. Geometry and direction flags are never clipped.
pub fn partition(graph: &Graph) -> Result<BTreeMap<(u32, u32), Vec<u32>>, String> {
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for (i, s) in graph.segments.iter().enumerate() {
        let a = cell(graph.nodes[s.a as usize].position);
        let b = cell(graph.nodes[s.b as usize].position);
        let (xmin, xmax, ymin, ymax) = (a.0.min(b.0), a.0.max(b.0), a.1.min(b.1), a.1.max(b.1));
        if (xmax - xmin + 1) as u64 * (ymax - ymin + 1) as u64 > 4096 {
            return Err("Routing segment spans too many cells (dateline/invalid extract)".into());
        }
        for x in xmin..=xmax {
            for y in ymin..=ymax {
                groups.entry((x, y)).or_default().push(i as u32);
            }
        }
    }
    Ok(groups)
}

pub fn extract_cell(graph: &Graph, address: (u32, u32), ids: Vec<u32>) -> Result<Cell, String> {
    let mut nodes = Vec::new();
    let mut indices = FastMap::default();
    let mut segments = Vec::new();
    for id in &ids {
        let s = &graph.segments[*id as usize];
        let mut add = |i: u32| {
            *indices.entry(i).or_insert_with(|| {
                let v = nodes.len() as u32;
                nodes.push(graph.nodes[i as usize].clone());
                v
            })
        };
        segments.push(Segment {
            a: add(s.a),
            b: add(s.b),
            way: s.way,
            directions: s.directions,
        });
    }
    let mut local = Graph::new(nodes, segments)?;
    if let Some(profile) = graph.profile {
        let node_ids: FastSet<_> = local.nodes.iter().map(|n| n.id).collect();
        local = local.with_costs(
            profile,
            ids.iter().map(|id| graph.costs[*id as usize]).collect(),
            graph
                .turns
                .iter()
                .filter(|t| node_ids.contains(&t.via))
                .copied()
                .collect(),
        )?;
    }
    let mut cell = Cell::new(address, local, ids)?;
    if !graph.way_meta.is_empty() {
        for s in &cell.graph.segments {
            if let Some(meta) = graph.way_meta.get(&s.way) {
                cell.way_meta.insert(s.way, meta.clone());
            }
        }
    }
    Ok(cell)
}

/// Extract an RCL4 cell with stable OSM segment identities `(way << 32) | ordinal` and way metadata.
pub fn extract_cell_v4(
    graph: &Graph,
    address: (u32, u32),
    ids: Vec<u32>,
) -> Result<Cell, String> {
    let mut nodes = Vec::new();
    let mut indices = FastMap::default();
    let mut segments = Vec::new();
    let mut stable_ids = Vec::with_capacity(ids.len());
    let mut way_meta = FastMap::default();

    // Sort by (way, segment_index) so stable u128 IDs are strictly increasing.
    let mut ordered = ids;
    ordered.sort_by_key(|&id| (graph.segments[id as usize].way, id));

    for id in &ordered {
        let s = &graph.segments[*id as usize];
        if s.way <= 0 {
            return Err("RCL4 requires positive OSM way IDs".into());
        }
        let mut add = |i: u32| {
            *indices.entry(i).or_insert_with(|| {
                let v = nodes.len() as u32;
                nodes.push(graph.nodes[i as usize].clone());
                v
            })
        };
        segments.push(Segment {
            a: add(s.a),
            b: add(s.b),
            way: s.way,
            directions: s.directions,
        });
        stable_ids.push(((s.way as u128) << 32) | (*id as u128));
        if let Some(meta) = graph.way_meta.get(&s.way) {
            way_meta.insert(s.way, meta.clone());
        }
    }
    let profile = graph.profile.unwrap_or(0);
    let node_ids: FastSet<_> = nodes.iter().map(|n| n.id).collect();
    let local = Graph::new(nodes, segments)?.with_costs(
        profile,
        ordered.iter().map(|id| graph.costs[*id as usize]).collect(),
        graph
            .turns
            .iter()
            .filter(|t| node_ids.contains(&t.via))
            .copied()
            .collect(),
    )?;
    Cell::v4(address, local, stable_ids, way_meta)
}
