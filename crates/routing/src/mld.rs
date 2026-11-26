//! MLD/CRP multi-level macro-cell overlay (z11 and z8) aligned with Atlas's tile grid.
//!
//! Each macro-cell (`MLD1` codec, block keys `routing/{mode}/cells/{11|8}/{x}/{y}`) stores:
//! - Boundary nodes inside the macro-cell (nodes with cross-boundary entering or exiting edges)
//! - Exact turn-aware boundary-to-boundary internal shortcuts (`from_portal -> to_portal`)
//!   carrying `first_portal` for exact bidirectional turn-restricted reverse traversal
//! - Exiting and entering cross-boundary base edges
//! - Turn restriction rules at boundary nodes inside the macro-cell.
use crate::{
    cells::{cell, cell_at, key_at, Cell, CellAddr, Key},
    distance,
    hash::{FastMap, FastSet},
    valid_position, Turn,
};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BinaryHeap},
};

pub const MLD_ZOOM_L1: u8 = 11;
pub const MLD_ZOOM_L2: u8 = 8;
pub const MLD_MAGIC: &[u8; 4] = b"MLD1";

const MAX_MLD_NODES: usize = 200_000;
const MAX_MLD_PORTALS: usize = 400_000;
const MAX_MLD_SHORTCUTS: usize = 2_000_000;
const MAX_MLD_CROSS: usize = 200_000;
const MAX_MLD_TURNS: usize = 50_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoundaryNode {
    pub id: i64,
    pub position: [f64; 2],
    pub restricted: bool,
    pub is_entry: bool,
    pub is_exit: bool,
}

#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq, Ord, PartialOrd)]
pub struct Portal {
    pub node_idx: u32,
    pub way: i64,
    pub before: i64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shortcut {
    pub from_portal: u32,
    pub to_portal: u32,
    pub first_portal: u32,
    pub seconds: f64,
    pub meters: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CrossOutEdge {
    pub from_idx: u32,
    pub to_id: i64,
    pub to_position: [f64; 2],
    pub way: i64,
    pub seconds: f64,
    pub meters: f64,
    pub to_restricted: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CrossInEdge {
    pub to_idx: u32,
    pub from_id: i64,
    pub from_position: [f64; 2],
    pub way: i64,
    pub seconds: f64,
    pub meters: f64,
    pub from_restricted: bool,
}

#[derive(Clone, Debug)]
pub struct MldCell {
    pub address: CellAddr,
    pub profile: u32,
    pub nodes: Vec<BoundaryNode>,
    pub portals: Vec<Portal>,
    pub shortcuts: Vec<Shortcut>,
    pub cross_out: Vec<CrossOutEdge>,
    pub cross_in: Vec<CrossInEdge>,
    pub turns: Vec<Turn>,
    pub(crate) by_id: FastMap<i64, usize>,
    pub(crate) turns_by_node: FastMap<i64, Vec<Turn>>,
    pub(crate) fwd_shortcuts: FastMap<Key, Vec<usize>>,
    pub(crate) rev_shortcuts_by_node: Vec<Vec<usize>>,
    pub(crate) out_by_node: Vec<Vec<usize>>,
    pub(crate) in_by_node: Vec<Vec<usize>>,
}

impl MldCell {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        address: CellAddr,
        profile: u32,
        nodes: Vec<BoundaryNode>,
        portals: Vec<Portal>,
        shortcuts: Vec<Shortcut>,
        cross_out: Vec<CrossOutEdge>,
        cross_in: Vec<CrossInEdge>,
        turns: Vec<Turn>,
    ) -> Result<Self, String> {
        if (address.z != MLD_ZOOM_L1 && address.z != MLD_ZOOM_L2)
            || address.x >= (1 << address.z)
            || address.y >= (1 << address.z)
            || profile > 2
            || nodes.len() > MAX_MLD_NODES
            || portals.len() > MAX_MLD_PORTALS
            || shortcuts.len() > MAX_MLD_SHORTCUTS
            || cross_out.len() > MAX_MLD_CROSS
            || cross_in.len() > MAX_MLD_CROSS
            || turns.len() > MAX_MLD_TURNS
        {
            return Err("Invalid MLD macro-cell header or bounds".into());
        }
        let max_speed = [4.8 / 3.6, 25.0 / 3.6, 200.0 / 3.6][profile as usize];
        let mut by_id = FastMap::with_capacity_and_hasher(nodes.len(), Default::default());
        for (i, n) in nodes.iter().enumerate() {
            if !valid_position(n.position) || by_id.insert(n.id, i).is_some() {
                return Err("Invalid or duplicate MLD boundary node".into());
            }
        }
        for p in &portals {
            if p.node_idx as usize >= nodes.len() {
                return Err("Invalid MLD portal node index".into());
            }
        }
        let mut fwd_shortcuts = FastMap::<Key, Vec<usize>>::default();
        let mut rev_shortcuts_by_node = vec![Vec::new(); nodes.len()];
        for (idx, sc) in shortcuts.iter().enumerate() {
            if sc.from_portal as usize >= portals.len()
                || sc.to_portal as usize >= portals.len()
                || sc.first_portal as usize >= portals.len()
                || !sc.seconds.is_finite()
                || !sc.meters.is_finite()
                || sc.seconds < 0.0
                || sc.meters < 0.0
            {
                return Err("Invalid MLD shortcut".into());
            }
            let fp = portals[sc.from_portal as usize];
            let tp = portals[sc.to_portal as usize];
            let a = nodes[fp.node_idx as usize].position;
            let b = nodes[tp.node_idx as usize].position;
            if sc.seconds + 1e-4 < distance(a, b) / max_speed {
                return Err("Inadmissible MLD shortcut duration".into());
            }
            let from_key = Key {
                node: nodes[fp.node_idx as usize].id,
                way: fp.way,
                before: fp.before,
            };
            fwd_shortcuts.entry(from_key).or_default().push(idx);
            rev_shortcuts_by_node[tp.node_idx as usize].push(idx);
        }
        let mut out_by_node = vec![Vec::new(); nodes.len()];
        for (idx, e) in cross_out.iter().enumerate() {
            if e.from_idx as usize >= nodes.len()
                || !valid_position(e.to_position)
                || !e.seconds.is_finite()
                || !e.meters.is_finite()
                || e.seconds < 0.0
                || e.meters < 0.0
                || e.seconds + 1e-4
                    < distance(nodes[e.from_idx as usize].position, e.to_position) / max_speed
            {
                return Err("Invalid MLD exiting cross-boundary edge".into());
            }
            out_by_node[e.from_idx as usize].push(idx);
        }
        let mut in_by_node = vec![Vec::new(); nodes.len()];
        for (idx, e) in cross_in.iter().enumerate() {
            if e.to_idx as usize >= nodes.len()
                || !valid_position(e.from_position)
                || !e.seconds.is_finite()
                || !e.meters.is_finite()
                || e.seconds < 0.0
                || e.meters < 0.0
                || e.seconds + 1e-4
                    < distance(e.from_position, nodes[e.to_idx as usize].position) / max_speed
            {
                return Err("Invalid MLD entering cross-boundary edge".into());
            }
            in_by_node[e.to_idx as usize].push(idx);
        }
        let mut external_ids = FastSet::<i64>::default();
        for e in &cross_out {
            external_ids.insert(e.to_id);
        }
        for e in &cross_in {
            external_ids.insert(e.from_id);
        }
        let mut turns_by_node = FastMap::<i64, Vec<Turn>>::default();
        for t in &turns {
            if t.kind > 3 || (!by_id.contains_key(&t.via) && !external_ids.contains(&t.via)) {
                return Err("Invalid MLD turn restriction".into());
            }
            turns_by_node.entry(t.via).or_default().push(*t);
        }
        Ok(Self {
            address,
            profile,
            nodes,
            portals,
            shortcuts,
            cross_out,
            cross_in,
            turns,
            by_id,
            turns_by_node,
            fwd_shortcuts,
            rev_shortcuts_by_node,
            out_by_node,
            in_by_node,
        })
    }

    #[inline]
    pub(crate) fn portal_key(&self, idx: u32) -> Key {
        let p = self.portals[idx as usize];
        Key {
            node: self.nodes[p.node_idx as usize].id,
            way: p.way,
            before: p.before,
        }
    }

    #[inline]
    pub(crate) fn allowed(&self, from: Key, to: i64, next: i64) -> bool {
        if from.way == 0 {
            return true;
        }
        let Some(turns) = self.turns_by_node.get(&from.node) else {
            return true;
        };
        let mut only = false;
        let mut allowed = false;
        for t in turns.iter().filter(|t| t.from == from.way) {
            let matches = t.to == to && (t.kind < 2 || next == from.before);
            if t.kind % 2 == 0 && matches {
                return false;
            }
            if t.kind % 2 == 1 {
                only = true;
                allowed |= matches;
            }
        }
        !only || allowed
    }

    pub fn key(&self) -> String {
        key_at(self.address)
    }

    pub fn mode_key(&self, mode: &str) -> String {
        format!(
            "routing/{mode}/cells/{}/{}/{}",
            self.address.z, self.address.x, self.address.y
        )
    }

    pub fn encode(&self) -> Vec<u8> {
        let size = 44
            + self.nodes.len() * 25
            + self.portals.len() * 20
            + self.shortcuts.len() * 28
            + self.cross_out.len() * 53
            + self.cross_in.len() * 53
            + self.turns.len() * 32;
        let mut out = Vec::with_capacity(size);
        out.extend_from_slice(MLD_MAGIC);
        out.extend_from_slice(&(self.address.z as u32).to_le_bytes());
        out.extend_from_slice(&self.address.x.to_le_bytes());
        out.extend_from_slice(&self.address.y.to_le_bytes());
        out.extend_from_slice(&self.profile.to_le_bytes());
        out.extend_from_slice(&(self.nodes.len() as u32).to_le_bytes());
        out.extend_from_slice(&(self.portals.len() as u32).to_le_bytes());
        out.extend_from_slice(&(self.shortcuts.len() as u32).to_le_bytes());
        out.extend_from_slice(&(self.cross_out.len() as u32).to_le_bytes());
        out.extend_from_slice(&(self.cross_in.len() as u32).to_le_bytes());
        out.extend_from_slice(&(self.turns.len() as u32).to_le_bytes());
        for n in &self.nodes {
            out.extend_from_slice(&n.id.to_le_bytes());
            out.extend_from_slice(&n.position[0].to_le_bytes());
            out.extend_from_slice(&n.position[1].to_le_bytes());
            let flags = u8::from(n.restricted)
                | (u8::from(n.is_entry) << 1)
                | (u8::from(n.is_exit) << 2);
            out.push(flags);
        }
        for p in &self.portals {
            out.extend_from_slice(&p.node_idx.to_le_bytes());
            out.extend_from_slice(&p.way.to_le_bytes());
            out.extend_from_slice(&p.before.to_le_bytes());
        }
        for s in &self.shortcuts {
            out.extend_from_slice(&s.from_portal.to_le_bytes());
            out.extend_from_slice(&s.to_portal.to_le_bytes());
            out.extend_from_slice(&s.first_portal.to_le_bytes());
            out.extend_from_slice(&s.seconds.to_le_bytes());
            out.extend_from_slice(&s.meters.to_le_bytes());
        }
        for e in &self.cross_out {
            out.extend_from_slice(&e.from_idx.to_le_bytes());
            out.extend_from_slice(&e.to_id.to_le_bytes());
            out.extend_from_slice(&e.to_position[0].to_le_bytes());
            out.extend_from_slice(&e.to_position[1].to_le_bytes());
            out.extend_from_slice(&e.way.to_le_bytes());
            out.extend_from_slice(&e.seconds.to_le_bytes());
            out.extend_from_slice(&e.meters.to_le_bytes());
            out.push(u8::from(e.to_restricted));
        }
        for e in &self.cross_in {
            out.extend_from_slice(&e.to_idx.to_le_bytes());
            out.extend_from_slice(&e.from_id.to_le_bytes());
            out.extend_from_slice(&e.from_position[0].to_le_bytes());
            out.extend_from_slice(&e.from_position[1].to_le_bytes());
            out.extend_from_slice(&e.way.to_le_bytes());
            out.extend_from_slice(&e.seconds.to_le_bytes());
            out.extend_from_slice(&e.meters.to_le_bytes());
            out.push(u8::from(e.from_restricted));
        }
        for t in &self.turns {
            out.extend_from_slice(&t.via.to_le_bytes());
            out.extend_from_slice(&t.from.to_le_bytes());
            out.extend_from_slice(&t.to.to_le_bytes());
            out.extend_from_slice(&[t.kind, 0, 0, 0, 0, 0, 0, 0]);
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 44 || &bytes[..4] != MLD_MAGIC {
            return Err("Invalid MLD1 header".into());
        }
        let u = |p: usize| u32::from_le_bytes(bytes[p..p + 4].try_into().unwrap());
        let z = u(4);
        if z != MLD_ZOOM_L1 as u32 && z != MLD_ZOOM_L2 as u32 {
            return Err("Unsupported MLD1 zoom".into());
        }
        let address = CellAddr::new(z as u8, u(8), u(12));
        let profile = u(16);
        let node_count = u(20) as usize;
        let portal_count = u(24) as usize;
        let shortcut_count = u(28) as usize;
        let cross_out_count = u(32) as usize;
        let cross_in_count = u(36) as usize;
        let turn_count = u(40) as usize;
        if node_count > MAX_MLD_NODES
            || portal_count > MAX_MLD_PORTALS
            || shortcut_count > MAX_MLD_SHORTCUTS
            || cross_out_count > MAX_MLD_CROSS
            || cross_in_count > MAX_MLD_CROSS
            || turn_count > MAX_MLD_TURNS
        {
            return Err("MLD1 cell exceeds limits".into());
        }
        let expected = 44
            + node_count * 25
            + portal_count * 20
            + shortcut_count * 28
            + cross_out_count * 53
            + cross_in_count * 53
            + turn_count * 32;
        if bytes.len() != expected {
            return Err("Invalid MLD1 cell length".into());
        }
        let mut pos = 44;
        let mut nodes = Vec::with_capacity(node_count);
        for _ in 0..node_count {
            let flags = bytes[pos + 24];
            if flags & !0b111 != 0 {
                return Err("Invalid MLD1 node flags".into());
            }
            nodes.push(BoundaryNode {
                id: i64::from_le_bytes(bytes[pos..pos + 8].try_into().unwrap()),
                position: [
                    f64::from_le_bytes(bytes[pos + 8..pos + 16].try_into().unwrap()),
                    f64::from_le_bytes(bytes[pos + 16..pos + 24].try_into().unwrap()),
                ],
                restricted: flags & 1 != 0,
                is_entry: flags & 2 != 0,
                is_exit: flags & 4 != 0,
            });
            pos += 25;
        }
        let mut portals = Vec::with_capacity(portal_count);
        for _ in 0..portal_count {
            portals.push(Portal {
                node_idx: u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()),
                way: i64::from_le_bytes(bytes[pos + 4..pos + 12].try_into().unwrap()),
                before: i64::from_le_bytes(bytes[pos + 12..pos + 20].try_into().unwrap()),
            });
            pos += 20;
        }
        let mut shortcuts = Vec::with_capacity(shortcut_count);
        for _ in 0..shortcut_count {
            shortcuts.push(Shortcut {
                from_portal: u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()),
                to_portal: u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()),
                first_portal: u32::from_le_bytes(bytes[pos + 8..pos + 12].try_into().unwrap()),
                seconds: f64::from_le_bytes(bytes[pos + 12..pos + 20].try_into().unwrap()),
                meters: f64::from_le_bytes(bytes[pos + 20..pos + 28].try_into().unwrap()),
            });
            pos += 28;
        }
        let mut cross_out = Vec::with_capacity(cross_out_count);
        for _ in 0..cross_out_count {
            let flags = bytes[pos + 52];
            if flags & !1 != 0 {
                return Err("Invalid MLD1 cross-out flags".into());
            }
            cross_out.push(CrossOutEdge {
                from_idx: u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()),
                to_id: i64::from_le_bytes(bytes[pos + 4..pos + 12].try_into().unwrap()),
                to_position: [
                    f64::from_le_bytes(bytes[pos + 12..pos + 20].try_into().unwrap()),
                    f64::from_le_bytes(bytes[pos + 20..pos + 28].try_into().unwrap()),
                ],
                way: i64::from_le_bytes(bytes[pos + 28..pos + 36].try_into().unwrap()),
                seconds: f64::from_le_bytes(bytes[pos + 36..pos + 44].try_into().unwrap()),
                meters: f64::from_le_bytes(bytes[pos + 44..pos + 52].try_into().unwrap()),
                to_restricted: flags & 1 != 0,
            });
            pos += 53;
        }
        let mut cross_in = Vec::with_capacity(cross_in_count);
        for _ in 0..cross_in_count {
            let flags = bytes[pos + 52];
            if flags & !1 != 0 {
                return Err("Invalid MLD1 cross-in flags".into());
            }
            cross_in.push(CrossInEdge {
                to_idx: u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()),
                from_id: i64::from_le_bytes(bytes[pos + 4..pos + 12].try_into().unwrap()),
                from_position: [
                    f64::from_le_bytes(bytes[pos + 12..pos + 20].try_into().unwrap()),
                    f64::from_le_bytes(bytes[pos + 20..pos + 28].try_into().unwrap()),
                ],
                way: i64::from_le_bytes(bytes[pos + 28..pos + 36].try_into().unwrap()),
                seconds: f64::from_le_bytes(bytes[pos + 36..pos + 44].try_into().unwrap()),
                meters: f64::from_le_bytes(bytes[pos + 44..pos + 52].try_into().unwrap()),
                from_restricted: flags & 1 != 0,
            });
            pos += 53;
        }
        let mut turns = Vec::with_capacity(turn_count);
        for _ in 0..turn_count {
            if bytes[pos + 25..pos + 32] != [0; 7] {
                return Err("Invalid MLD1 turn padding".into());
            }
            turns.push(Turn {
                via: i64::from_le_bytes(bytes[pos..pos + 8].try_into().unwrap()),
                from: i64::from_le_bytes(bytes[pos + 8..pos + 16].try_into().unwrap()),
                to: i64::from_le_bytes(bytes[pos + 16..pos + 24].try_into().unwrap()),
                kind: bytes[pos + 24],
            });
            pos += 32;
        }
        Self::new(
            address, profile, nodes, portals, shortcuts, cross_out, cross_in, turns,
        )
    }

    pub(crate) fn memory(&self) -> usize {
        self.nodes.len() * 128
            + self.portals.len() * 48
            + self.shortcuts.len() * 64
            + (self.cross_out.len() + self.cross_in.len()) * 80
            + self.turns.len() * 64
            + 512
    }
}

/// Complete built MLD overlay hierarchy (z11 and z8) for one transport profile.
#[derive(Clone, Debug)]
pub struct MldOverlay {
    pub profile: u32,
    pub level_11: BTreeMap<(u32, u32), MldCell>,
    pub level_8: BTreeMap<(u32, u32), MldCell>,
}

impl MldOverlay {
    /// Return encoded `(block_key, bytes)` pairs using `routing/{mode}/cells/{z}/{x}/{y}`.
    pub fn blocks(&self, mode: &str) -> Vec<(String, Vec<u8>)> {
        let mut out = Vec::with_capacity(self.level_11.len() + self.level_8.len());
        for c in self.level_11.values() {
            out.push((c.mode_key(mode), c.encode()));
        }
        for c in self.level_8.values() {
            out.push((c.mode_key(mode), c.encode()));
        }
        out
    }

    /// Return encoded `(block_key, bytes)` pairs using the default `routing/cells/{z}/{x}/{y}` prefix.
    pub fn default_blocks(&self) -> Vec<(String, Vec<u8>)> {
        let mut out = Vec::with_capacity(self.level_11.len() + self.level_8.len());
        for c in self.level_11.values() {
            out.push((c.key(), c.encode()));
        }
        for c in self.level_8.values() {
            out.push((c.key(), c.encode()));
        }
        out
    }

    pub fn all_cells(&self) -> impl Iterator<Item = &MldCell> {
        self.level_11.values().chain(self.level_8.values())
    }
}

/// Build the complete z11 and z8 MLD/CRP macro-cell overlay from base z14 cells.
/// Designed to be invoked directly by `crates/osm-import` after cell partitioning/merge.
pub fn build_mld_overlay(base_cells: &[Cell], profile: u32) -> Result<MldOverlay, String> {
    if profile > 2 {
        return Err("Unknown transport profile".into());
    }
    let mut groups_11 = BTreeMap::<(u32, u32), Vec<&Cell>>::new();
    for c in base_cells {
        if c.graph.profile.unwrap_or(0) != profile {
            return Err("Base cell profile mismatch while building MLD overlay".into());
        }
        let m11 = (c.address.0 >> 3, c.address.1 >> 3);
        groups_11.entry(m11).or_default().push(c);
    }

    let mut level_11 = BTreeMap::new();
    for (addr_11, cells) in groups_11 {
        if let Some(mld) = build_mld_cell_z11(addr_11, &cells, profile)? {
            level_11.insert(addr_11, mld);
        }
    }

    let mut groups_8 = BTreeMap::<(u32, u32), Vec<&MldCell>>::new();
    for (&addr_11, mld_cell) in &level_11 {
        let m8 = (addr_11.0 >> 3, addr_11.1 >> 3);
        groups_8.entry(m8).or_default().push(mld_cell);
    }

    let mut level_8 = BTreeMap::new();
    for (addr_8, cells) in groups_8 {
        if let Some(mld) = build_mld_cell_z8(addr_8, &cells, profile)? {
            level_8.insert(addr_8, mld);
        }
    }

    Ok(MldOverlay {
        profile,
        level_11,
        level_8,
    })
}

#[derive(Clone, Copy)]
struct LocalArc {
    to: usize,
    way: i64,
    seconds: f64,
    meters: f64,
}

#[derive(Clone, Copy)]
struct DijkEntry {
    seconds: f64,
    meters: f64,
    key: Key,
    via_shortcut: bool,
}

impl PartialEq for DijkEntry {
    fn eq(&self, o: &Self) -> bool {
        self.key == o.key
            && self.seconds == o.seconds
            && self.meters == o.meters
            && self.via_shortcut == o.via_shortcut
    }
}
impl Eq for DijkEntry {}
impl PartialOrd for DijkEntry {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for DijkEntry {
    fn cmp(&self, o: &Self) -> Ordering {
        o.seconds
            .total_cmp(&self.seconds)
            .then_with(|| o.meters.total_cmp(&self.meters))
            .then_with(|| o.key.cmp(&self.key))
            .then_with(|| self.via_shortcut.cmp(&o.via_shortcut))
    }
}

fn turns_allowed(turns_by_node: &FastMap<i64, Vec<Turn>>, from: Key, to: i64, next: i64) -> bool {
    if from.way == 0 {
        return true;
    }
    let Some(turns) = turns_by_node.get(&from.node) else {
        return true;
    };
    let mut only = false;
    let mut allowed = false;
    for t in turns.iter().filter(|t| t.from == from.way) {
        let matches = t.to == to && (t.kind < 2 || next == from.before);
        if t.kind % 2 == 0 && matches {
            return false;
        }
        if t.kind % 2 == 1 {
            only = true;
            allowed |= matches;
        }
    }
    !only || allowed
}

#[inline]
fn rte2_round(c: f64) -> f64 {
    let mut encoded = c as f32;
    if (encoded as f64) < c {
        encoded = f32::from_bits(encoded.to_bits() + 1);
    }
    encoded as f64
}

/// Build a single z11 macro-cell from all base z14 cells belonging to `macro_addr`.
/// Returns `Ok(None)` when the macro-cell has no boundary nodes.
pub fn build_mld_cell_z11(
    macro_addr: (u32, u32),
    base_cells: &[&Cell],
    profile: u32,
) -> Result<Option<MldCell>, String> {
    if base_cells.is_empty() {
        return Ok(None);
    }

    // Collect every node owned by a z14 cell inside this z11 macro-cell.
    struct LocalNode {
        id: i64,
        position: [f64; 2],
        restricted: bool,
    }
    let mut owned_nodes: Vec<LocalNode> = Vec::new();
    let mut owned_idx = FastMap::<i64, usize>::default();
    let mut turns_by_node = FastMap::<i64, Vec<Turn>>::default();

    // Sort base cells by address for deterministic node/portal/shortcut ordering.
    let mut sorted_cells: Vec<&Cell> = base_cells.to_vec();
    sorted_cells.sort_by_key(|c| c.address);

    for c in &sorted_cells {
        if (c.address.0 >> 3, c.address.1 >> 3) != macro_addr {
            return Err("Base cell does not belong to target z11 macro-cell".into());
        }
        for n in &c.graph.nodes {
            if cell(n.position) != c.address {
                continue;
            }
            if owned_idx.contains_key(&n.id) {
                continue;
            }
            let restricted = c.turns_by_node.contains_key(&n.id);
            let idx = owned_nodes.len();
            owned_idx.insert(n.id, idx);
            owned_nodes.push(LocalNode {
                id: n.id,
                position: n.position,
                restricted,
            });
            if let Some(ts) = c.turns_by_node.get(&n.id) {
                turns_by_node.insert(n.id, ts.clone());
            }
        }
    }

    if owned_nodes.is_empty() {
        return Ok(None);
    }

    let mut internal_adj: Vec<Vec<LocalArc>> = vec![Vec::new(); owned_nodes.len()];
    let mut is_entry = vec![false; owned_nodes.len()];
    let mut is_exit = vec![false; owned_nodes.len()];
    let mut raw_cross_out: Vec<(usize, i64, [f64; 2], i64, f64, f64, bool)> = Vec::new();
    let mut raw_cross_in: Vec<(usize, i64, [f64; 2], i64, f64, f64, bool)> = Vec::new();
    let mut external_turns = FastMap::<i64, Vec<Turn>>::default();

    for c in &sorted_cells {
        for (ni, n) in c.graph.nodes.iter().enumerate() {
            if cell(n.position) != c.address {
                continue;
            }
            let u_local = owned_idx[&n.id];
            for arc in &c.graph.adjacency[ni] {
                let to_node = &c.graph.nodes[arc.to];
                let seg = &c.graph.segments[arc.segment];
                let seconds = rte2_round(arc.seconds);
                let to_m11 = cell_at(MLD_ZOOM_L1, to_node.position);
                if to_m11 == macro_addr {
                    if let Some(&v_local) = owned_idx.get(&to_node.id) {
                        internal_adj[u_local].push(LocalArc {
                            to: v_local,
                            way: seg.way,
                            seconds,
                            meters: arc.meters,
                        });
                    }
                } else {
                    is_exit[u_local] = true;
                    let to_restricted = c.turns_by_node.contains_key(&to_node.id);
                    if to_restricted && !external_turns.contains_key(&to_node.id) {
                        if let Some(ts) = c.turns_by_node.get(&to_node.id) {
                            external_turns.insert(to_node.id, ts.clone());
                        }
                    }
                    raw_cross_out.push((
                        u_local,
                        to_node.id,
                        to_node.position,
                        seg.way,
                        seconds,
                        arc.meters,
                        to_restricted,
                    ));
                }
            }
            for arc in &c.incoming[ni] {
                let from_node = &c.graph.nodes[arc.to];
                let seg = &c.graph.segments[arc.segment];
                let seconds = rte2_round(arc.seconds);
                let from_m11 = cell_at(MLD_ZOOM_L1, from_node.position);
                if from_m11 != macro_addr {
                    is_entry[u_local] = true;
                    let from_restricted = c.turns_by_node.contains_key(&from_node.id);
                    if from_restricted && !external_turns.contains_key(&from_node.id) {
                        if let Some(ts) = c.turns_by_node.get(&from_node.id) {
                            external_turns.insert(from_node.id, ts.clone());
                        }
                    }
                    raw_cross_in.push((
                        u_local,
                        from_node.id,
                        from_node.position,
                        seg.way,
                        seconds,
                        arc.meters,
                        from_restricted,
                    ));
                }
            }
        }
    }

    // Build boundary node list sorted by OSM ID for deterministic output.
    let mut boundary_locals: Vec<usize> = (0..owned_nodes.len())
        .filter(|&i| is_entry[i] || is_exit[i])
        .collect();
    if boundary_locals.is_empty() {
        return Ok(None);
    }
    boundary_locals.sort_by_key(|&i| owned_nodes[i].id);

    let mut local_to_bidx = FastMap::<usize, u32>::default();
    let mut boundary_nodes = Vec::with_capacity(boundary_locals.len());
    let mut boundary_turns = Vec::new();
    for (bidx, &local) in boundary_locals.iter().enumerate() {
        local_to_bidx.insert(local, bidx as u32);
        let ln = &owned_nodes[local];
        boundary_nodes.push(BoundaryNode {
            id: ln.id,
            position: ln.position,
            restricted: ln.restricted,
            is_entry: is_entry[local],
            is_exit: is_exit[local],
        });
        if let Some(ts) = turns_by_node.get(&ln.id) {
            boundary_turns.extend_from_slice(ts);
        }
    }
    for ts in external_turns.values() {
        boundary_turns.extend_from_slice(ts);
    }
    boundary_turns.sort_by_key(|t| (t.via, t.from, t.to, t.kind));
    boundary_turns.dedup_by_key(|t| (t.via, t.from, t.to, t.kind));

    let cross_out: Vec<CrossOutEdge> = raw_cross_out
        .into_iter()
        .map(
            |(u_local, to_id, to_position, way, seconds, meters, to_restricted)| CrossOutEdge {
                from_idx: local_to_bidx[&u_local],
                to_id,
                to_position,
                way,
                seconds,
                meters,
                to_restricted,
            },
        )
        .collect();
    let cross_in: Vec<CrossInEdge> = raw_cross_in
        .into_iter()
        .map(
            |(u_local, from_id, from_position, way, seconds, meters, from_restricted)| {
                CrossInEdge {
                    to_idx: local_to_bidx[&u_local],
                    from_id,
                    from_position,
                    way,
                    seconds,
                    meters,
                    from_restricted,
                }
            },
        )
        .collect();

    // Collect distinct entry portals (local_idx, Key).
    let mut entry_portals: Vec<(usize, Key)> = Vec::new();
    let mut seen_entry = FastSet::<Key>::default();
    for e in &cross_in {
        let local = boundary_locals[e.to_idx as usize];
        let ln = &owned_nodes[local];
        let k = if ln.restricted {
            Key {
                node: ln.id,
                way: e.way,
                before: e.from_id,
            }
        } else {
            Key {
                node: ln.id,
                way: 0,
                before: 0,
            }
        };
        if seen_entry.insert(k) {
            entry_portals.push((local, k));
        }
    }
    entry_portals.sort_by_key(|&(_, k)| k);

    let mut portals: Vec<Portal> = Vec::new();
    let mut portal_map = FastMap::<Portal, u32>::default();
    let mut intern_portal = |bidx: u32, way: i64, before: i64| -> u32 {
        let p = Portal {
            node_idx: bidx,
            way,
            before,
        };
        *portal_map.entry(p).or_insert_with(|| {
            let idx = portals.len() as u32;
            portals.push(p);
            idx
        })
    };

    let mut shortcuts: Vec<Shortcut> = Vec::new();
    let mut dist = FastMap::<Key, (f64, f64, Key)>::default();
    let mut queue = BinaryHeap::<DijkEntry>::new();

    for (start_local, entry_key) in entry_portals {
        dist.clear();
        queue.clear();
        let start_bidx = local_to_bidx[&start_local];
        let start_restricted = owned_nodes[start_local].restricted;
        let from_portal_idx = intern_portal(start_bidx, entry_key.way, entry_key.before);

        // If unrestricted, block useless cycles back to start_local at 0 cost without emitting a 0-edge shortcut.
        if !start_restricted {
            dist.insert(entry_key, (0.0, 0.0, entry_key));
        }

        // Seed 1-hop internal edges from entry_key so every settled state has >= 1 internal edge
        // and carries its exact `first_portal` leaving `start_local`.
        for arc in &internal_adj[start_local] {
            let to_node = &owned_nodes[arc.to];
            if !turns_allowed(&turns_by_node, entry_key, arc.way, to_node.id) {
                continue;
            }
            let first_key = if start_restricted {
                Key {
                    node: entry_key.node,
                    way: arc.way,
                    before: to_node.id,
                }
            } else {
                Key {
                    node: entry_key.node,
                    way: 0,
                    before: 0,
                }
            };
            let next_key = if to_node.restricted {
                Key {
                    node: to_node.id,
                    way: arc.way,
                    before: entry_key.node,
                }
            } else {
                Key {
                    node: to_node.id,
                    way: 0,
                    before: 0,
                }
            };
            let better = dist.get(&next_key).is_none_or(|&(s, m, fk)| {
                (arc.seconds, arc.meters, first_key)
                    .partial_cmp(&(s, m, fk))
                    .is_some_and(|o| o.is_lt())
            });
            if better {
                dist.insert(next_key, (arc.seconds, arc.meters, first_key));
                queue.push(DijkEntry {
                    seconds: arc.seconds,
                    meters: arc.meters,
                    key: next_key,
                    via_shortcut: false,
                });
            }
        }

        while let Some(cur) = queue.pop() {
            let Some(&(best_s, best_m, first_key)) = dist.get(&cur.key) else {
                continue;
            };
            if cur.seconds > best_s || (cur.seconds == best_s && cur.meters > best_m) {
                continue;
            }
            let u_local = owned_idx[&cur.key.node];
            if is_exit[u_local] && (start_restricted || cur.key != entry_key) {
                let to_bidx = local_to_bidx[&u_local];
                let to_portal_idx = intern_portal(to_bidx, cur.key.way, cur.key.before);
                let first_portal_idx =
                    intern_portal(start_bidx, first_key.way, first_key.before);
                shortcuts.push(Shortcut {
                    from_portal: from_portal_idx,
                    to_portal: to_portal_idx,
                    first_portal: first_portal_idx,
                    seconds: best_s,
                    meters: best_m,
                });
            }
            for arc in &internal_adj[u_local] {
                let to_node = &owned_nodes[arc.to];
                if !turns_allowed(&turns_by_node, cur.key, arc.way, to_node.id) {
                    continue;
                }
                let next_s = best_s + arc.seconds;
                let next_m = best_m + arc.meters;
                let next_key = if to_node.restricted {
                    Key {
                        node: to_node.id,
                        way: arc.way,
                        before: cur.key.node,
                    }
                } else {
                    Key {
                        node: to_node.id,
                        way: 0,
                        before: 0,
                    }
                };
                let better = dist.get(&next_key).is_none_or(|&(s, m, fk)| {
                    next_s < s
                        || (next_s == s && (next_m < m || (next_m == m && first_key < fk)))
                });
                if better {
                    dist.insert(next_key, (next_s, next_m, first_key));
                    queue.push(DijkEntry {
                        seconds: next_s,
                        meters: next_m,
                        key: next_key,
                        via_shortcut: false,
                    });
                }
            }
        }
    }

    Ok(Some(MldCell::new(
        CellAddr::new(MLD_ZOOM_L1, macro_addr.0, macro_addr.1),
        profile,
        boundary_nodes,
        portals,
        shortcuts,
        cross_out,
        cross_in,
        boundary_turns,
    )?))
}

/// Build a single z8 macro-cell directly from its child z11 macro-cells.
/// Returns `Ok(None)` when the z8 macro-cell has no boundary nodes.
pub fn build_mld_cell_z8(
    macro_addr: (u32, u32),
    z11_cells: &[&MldCell],
    profile: u32,
) -> Result<Option<MldCell>, String> {
    if z11_cells.is_empty() {
        return Ok(None);
    }
    let mut sorted_children: Vec<&MldCell> = z11_cells.to_vec();
    sorted_children.sort_by_key(|c| (c.address.x, c.address.y));

    // Map each z11 boundary node to its owning child MldCell.
    let mut node_owner = FastMap::<i64, (usize, usize)>::default(); // node_id -> (child_idx, bnode_idx)
    let mut z8_entry = FastSet::<i64>::default();
    let mut z8_exit = FastSet::<i64>::default();
    let mut raw_cross_out: Vec<(i64, i64, [f64; 2], i64, f64, f64, bool)> = Vec::new();
    let mut raw_cross_in: Vec<(i64, i64, [f64; 2], i64, f64, f64, bool)> = Vec::new();
    let mut external_turns = FastMap::<i64, Vec<Turn>>::default();

    for (ci, child) in sorted_children.iter().enumerate() {
        if child.address.z != MLD_ZOOM_L1
            || (child.address.x >> 3, child.address.y >> 3) != macro_addr
        {
            return Err("Child cell does not belong to target z8 macro-cell".into());
        }
        for (bi, bn) in child.nodes.iter().enumerate() {
            node_owner.insert(bn.id, (ci, bi));
        }
        for e in &child.cross_out {
            let from_id = child.nodes[e.from_idx as usize].id;
            if cell_at(MLD_ZOOM_L2, e.to_position) != macro_addr {
                z8_exit.insert(from_id);
                if e.to_restricted && !external_turns.contains_key(&e.to_id) {
                    if let Some(ts) = child.turns_by_node.get(&e.to_id) {
                        external_turns.insert(e.to_id, ts.clone());
                    }
                }
                raw_cross_out.push((
                    from_id,
                    e.to_id,
                    e.to_position,
                    e.way,
                    e.seconds,
                    e.meters,
                    e.to_restricted,
                ));
            }
        }
        for e in &child.cross_in {
            let to_id = child.nodes[e.to_idx as usize].id;
            if cell_at(MLD_ZOOM_L2, e.from_position) != macro_addr {
                z8_entry.insert(to_id);
                if e.from_restricted && !external_turns.contains_key(&e.from_id) {
                    if let Some(ts) = child.turns_by_node.get(&e.from_id) {
                        external_turns.insert(e.from_id, ts.clone());
                    }
                }
                raw_cross_in.push((
                    to_id,
                    e.from_id,
                    e.from_position,
                    e.way,
                    e.seconds,
                    e.meters,
                    e.from_restricted,
                ));
            }
        }
    }

    let mut boundary_ids: Vec<i64> = z8_entry
        .iter()
        .chain(z8_exit.iter())
        .copied()
        .collect::<FastSet<_>>()
        .into_iter()
        .collect();
    if boundary_ids.is_empty() {
        return Ok(None);
    }
    boundary_ids.sort();

    let mut id_to_bidx = FastMap::<i64, u32>::default();
    let mut boundary_nodes = Vec::with_capacity(boundary_ids.len());
    let mut boundary_turns = Vec::new();
    for (bidx, &id) in boundary_ids.iter().enumerate() {
        id_to_bidx.insert(id, bidx as u32);
        let (ci, bi) = node_owner[&id];
        let child = sorted_children[ci];
        let bn = child.nodes[bi];
        boundary_nodes.push(BoundaryNode {
            id: bn.id,
            position: bn.position,
            restricted: bn.restricted,
            is_entry: z8_entry.contains(&id),
            is_exit: z8_exit.contains(&id),
        });
        if let Some(ts) = child.turns_by_node.get(&id) {
            boundary_turns.extend_from_slice(ts);
        }
    }
    for ts in external_turns.values() {
        boundary_turns.extend_from_slice(ts);
    }
    boundary_turns.sort_by_key(|t| (t.via, t.from, t.to, t.kind));
    boundary_turns.dedup_by_key(|t| (t.via, t.from, t.to, t.kind));

    let cross_out: Vec<CrossOutEdge> = raw_cross_out
        .into_iter()
        .map(
            |(from_id, to_id, to_position, way, seconds, meters, to_restricted)| CrossOutEdge {
                from_idx: id_to_bidx[&from_id],
                to_id,
                to_position,
                way,
                seconds,
                meters,
                to_restricted,
            },
        )
        .collect();
    let cross_in: Vec<CrossInEdge> = raw_cross_in
        .into_iter()
        .map(
            |(to_id, from_id, from_position, way, seconds, meters, from_restricted)| CrossInEdge {
                to_idx: id_to_bidx[&to_id],
                from_id,
                from_position,
                way,
                seconds,
                meters,
                from_restricted,
            },
        )
        .collect();

    let mut entry_portals: Vec<Key> = Vec::new();
    let mut seen_entry = FastSet::<Key>::default();
    for e in &cross_in {
        let bn = boundary_nodes[e.to_idx as usize];
        let k = if bn.restricted {
            Key {
                node: bn.id,
                way: e.way,
                before: e.from_id,
            }
        } else {
            Key {
                node: bn.id,
                way: 0,
                before: 0,
            }
        };
        if seen_entry.insert(k) {
            entry_portals.push(k);
        }
    }
    entry_portals.sort();

    let mut portals: Vec<Portal> = Vec::new();
    let mut portal_map = FastMap::<Portal, u32>::default();
    let mut intern_portal = |bidx: u32, way: i64, before: i64| -> u32 {
        let p = Portal {
            node_idx: bidx,
            way,
            before,
        };
        *portal_map.entry(p).or_insert_with(|| {
            let idx = portals.len() as u32;
            portals.push(p);
            idx
        })
    };

    let mut shortcuts = Vec::new();
    // Map (key, via_shortcut) -> (seconds, meters, first_key)
    let mut dist = FastMap::<(Key, bool), (f64, f64, Key)>::default();
    let mut queue = BinaryHeap::<DijkEntry>::new();

    for entry_key in entry_portals {
        dist.clear();
        queue.clear();
        let start_bidx = id_to_bidx[&entry_key.node];
        let start_restricted = boundary_nodes[start_bidx as usize].restricted;
        let from_portal_idx = intern_portal(start_bidx, entry_key.way, entry_key.before);
        let (start_ci, start_bi) = node_owner[&entry_key.node];
        let start_child = sorted_children[start_ci];

        if !start_restricted {
            dist.insert((entry_key, false), (0.0, 0.0, entry_key));
            dist.insert((entry_key, true), (0.0, 0.0, entry_key));
        }

        // 1-step from entry_key: either internal shortcut inside start_child (via_shortcut=true)
        // OR exiting cross-edge of start_child staying inside M8 (via_shortcut=false).
        if let Some(sc_indices) = start_child.fwd_shortcuts.get(&entry_key) {
            for &si in sc_indices {
                let sc = start_child.shortcuts[si];
                let to_key = start_child.portal_key(sc.to_portal);
                let first_key = start_child.portal_key(sc.first_portal);
                let state = (to_key, true);
                let better = dist.get(&state).is_none_or(|&(s, m, fk)| {
                    sc.seconds < s
                        || (sc.seconds == s && (sc.meters < m || (sc.meters == m && first_key < fk)))
                });
                if better {
                    dist.insert(state, (sc.seconds, sc.meters, first_key));
                    queue.push(DijkEntry {
                        seconds: sc.seconds,
                        meters: sc.meters,
                        key: to_key,
                        via_shortcut: true,
                    });
                }
            }
        }
        for &ei in &start_child.out_by_node[start_bi] {
            let e = start_child.cross_out[ei];
            if cell_at(MLD_ZOOM_L2, e.to_position) != macro_addr
                || !node_owner.contains_key(&e.to_id)
                || !start_child.allowed(entry_key, e.way, e.to_id)
            {
                continue;
            }
            let first_key = if start_restricted {
                Key {
                    node: entry_key.node,
                    way: e.way,
                    before: e.to_id,
                }
            } else {
                Key {
                    node: entry_key.node,
                    way: 0,
                    before: 0,
                }
            };
            let to_key = if e.to_restricted {
                Key {
                    node: e.to_id,
                    way: e.way,
                    before: entry_key.node,
                }
            } else {
                Key {
                    node: e.to_id,
                    way: 0,
                    before: 0,
                }
            };
            let state = (to_key, false);
            let better = dist.get(&state).is_none_or(|&(s, m, fk)| {
                e.seconds < s
                    || (e.seconds == s && (e.meters < m || (e.meters == m && first_key < fk)))
            });
            if better {
                dist.insert(state, (e.seconds, e.meters, first_key));
                queue.push(DijkEntry {
                    seconds: e.seconds,
                    meters: e.meters,
                    key: to_key,
                    via_shortcut: false,
                });
            }
        }

        // Best emitted shortcut per exit key `to_key` (since a node could be reached with
        // via_shortcut=true or via_shortcut=false; emit only the overall optimal shortcut per `to_key`).
        let mut best_exit = FastMap::<Key, (f64, f64, Key)>::default();

        while let Some(cur) = queue.pop() {
            let state = (cur.key, cur.via_shortcut);
            let Some(&(best_s, best_m, first_key)) = dist.get(&state) else {
                continue;
            };
            if cur.seconds > best_s || (cur.seconds == best_s && cur.meters > best_m) {
                continue;
            }
            if z8_exit.contains(&cur.key.node) && (start_restricted || cur.key != entry_key) {
                let better = best_exit.get(&cur.key).is_none_or(|&(s, m, fk)| {
                    best_s < s || (best_s == s && (best_m < m || (best_m == m && first_key < fk)))
                });
                if better {
                    best_exit.insert(cur.key, (best_s, best_m, first_key));
                }
            }
            let (ci, bi) = node_owner[&cur.key.node];
            let child = sorted_children[ci];

            // Always relax exiting cross-edges of `child` staying inside M8.
            for &ei in &child.out_by_node[bi] {
                let e = child.cross_out[ei];
                if cell_at(MLD_ZOOM_L2, e.to_position) != macro_addr
                    || !node_owner.contains_key(&e.to_id)
                    || !child.allowed(cur.key, e.way, e.to_id)
                {
                    continue;
                }
                let next_s = best_s + e.seconds;
                let next_m = best_m + e.meters;
                let to_key = if e.to_restricted {
                    Key {
                        node: e.to_id,
                        way: e.way,
                        before: cur.key.node,
                    }
                } else {
                    Key {
                        node: e.to_id,
                        way: 0,
                        before: 0,
                    }
                };
                let next_state = (to_key, false);
                let better = dist.get(&next_state).is_none_or(|&(s, m, fk)| {
                    next_s < s
                        || (next_s == s && (next_m < m || (next_m == m && first_key < fk)))
                });
                if better {
                    dist.insert(next_state, (next_s, next_m, first_key));
                    queue.push(DijkEntry {
                        seconds: next_s,
                        meters: next_m,
                        key: to_key,
                        via_shortcut: false,
                    });
                }
            }

            // Only traverse internal shortcuts of `child` when we entered `child` from outside `child`.
            if !cur.via_shortcut {
                if let Some(sc_indices) = child.fwd_shortcuts.get(&cur.key) {
                    for &si in sc_indices {
                        let sc = child.shortcuts[si];
                        let to_key = child.portal_key(sc.to_portal);
                        let next_s = best_s + sc.seconds;
                        let next_m = best_m + sc.meters;
                        let next_state = (to_key, true);
                        let better = dist.get(&next_state).is_none_or(|&(s, m, fk)| {
                            next_s < s
                                || (next_s == s
                                    && (next_m < m || (next_m == m && first_key < fk)))
                        });
                        if better {
                            dist.insert(next_state, (next_s, next_m, first_key));
                            queue.push(DijkEntry {
                                seconds: next_s,
                                meters: next_m,
                                key: to_key,
                                via_shortcut: true,
                            });
                        }
                    }
                }
            }
        }

        let mut exits: Vec<(Key, (f64, f64, Key))> = best_exit.into_iter().collect();
        exits.sort_by_key(|&(k, _)| k);
        for (to_key, (seconds, meters, first_key)) in exits {
            let to_bidx = id_to_bidx[&to_key.node];
            let to_portal_idx = intern_portal(to_bidx, to_key.way, to_key.before);
            let first_portal_idx = intern_portal(start_bidx, first_key.way, first_key.before);
            shortcuts.push(Shortcut {
                from_portal: from_portal_idx,
                to_portal: to_portal_idx,
                first_portal: first_portal_idx,
                seconds,
                meters,
            });
        }
    }

    Ok(Some(MldCell::new(
        CellAddr::new(MLD_ZOOM_L2, macro_addr.0, macro_addr.1),
        profile,
        boundary_nodes,
        portals,
        shortcuts,
        cross_out,
        cross_in,
        boundary_turns,
    )?))
}
