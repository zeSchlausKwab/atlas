//! Construct RCL2/RCL3 directly in 2 PBF passes, streaming encoded cells without a
//! gzip+SQLite+gunzip round-trip or stop-and-wait 1 MiB ACK stalls.
//! Segment IDs follow the canonical source-way order, exactly like the regional importer.
use crate::{
    graph_checkpoint::{ParallelBlockReader, Progress, State},
    node_store::{NodeStore, NodeWriter},
    transport,
    transport_import::{restriction, turn_kind},
};
use atlas_routing::{
    cells::{cell, Cell},
    distance,
    hash::FastMap,
    mld::{
        build_mld_cell_z11_checked, build_mld_cell_z8_checked, MldBuildOutcome, MldCell,
    },
    Graph, Node, RoadClass, Segment, Turn, WayMeta,
};
use osmpbfreader::{blocks, NodeId, OsmId};
use rayon::prelude::*;
use rusqlite::{params, Connection};
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::{BufWriter, Read, Write},
    path::Path,
};

type Error = Box<dyn std::error::Error>;

// Output is a backpressured framed stream: u32 key length, u32 payload length, key, payload.
fn frame(out: &mut impl Write, key: &str, bytes: &[u8]) -> Result<(), Error> {
    out.write_all(&(u32::try_from(key.len())?).to_le_bytes())?;
    out.write_all(&(u32::try_from(bytes.len())?).to_le_bytes())?;
    out.write_all(key.as_bytes())?;
    out.write_all(bytes)?;
    Ok(())
}

// Pipelined sliding credit window (4 x 4 MiB = 16 MiB max in-flight) eliminates
// stop-and-wait 1 MiB stalls while keeping compiler memory tightly bounded.
const OUTPUT_WINDOW: usize = 4 * 1024 * 1024;
const OUTPUT_CREDITS: usize = 4;

struct RoutingOutput<W: Write, R: Read> {
    output: W,
    acknowledgments: Option<R>,
    pending: usize,
    in_flight: usize,
    credits: usize,
}

impl<W: Write, R: Read> RoutingOutput<W, R> {
    fn new(mut output: W, acknowledgments: Option<R>) -> Result<Self, Error> {
        if acknowledgments.is_some() {
            let header = format!(
                r#"{{"version":2,"windowBytes":{OUTPUT_WINDOW},"credits":{OUTPUT_CREDITS}}}"#
            );
            frame(&mut output, "protocol", header.as_bytes())?;
            output.flush()?;
        }
        Ok(Self {
            output,
            acknowledgments,
            pending: 0,
            in_flight: 0,
            credits: OUTPUT_CREDITS,
        })
    }

    fn read_ack(&mut self) -> Result<(), Error> {
        if let Some(input) = &mut self.acknowledgments {
            let mut ack = [0u8; 1];
            input.read_exact(&mut ack)?;
            if ack != [1] {
                return Err("Invalid routing output acknowledgment".into());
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

    fn cell(&mut self, key: &str, bytes: &[u8]) -> Result<(), Error> {
        let size = 8 + key.len() + bytes.len();
        if self.pending > 0 && self.pending + size > OUTPUT_WINDOW {
            self.checkpoint()?;
        }
        frame(&mut self.output, key, bytes)?;
        self.pending += size;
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

struct Pass1Block {
    start: u64,
    end: u64,
    has_nodes: bool,
    has_ways: bool,
    max_node: i64,
    nodes: Vec<(NodeId, [i32; 2], [bool; 3])>,
    totals: [u64; 3],
    unsupported: [u64; 3],
    excluded: Vec<(u32, i64)>,
    turns: Vec<(u32, i64, i64, i64, u8)>,
}

struct PreparedSegment {
    mode: usize,
    a_id: i64,
    b_id: i64,
    way: i64,
    flags: u8,
    a_pos: [f64; 2],
    b_pos: [f64; 2],
    c0: f64,
    c1: f64,
    ordinal: u32,
    xmin: u32,
    xmax: u32,
    ymin: u32,
    ymax: u32,
}

struct Pass2Block {
    end: u64,
    has_ways: bool,
    has_relations: bool,
    ways: u64,
    skipped: [u64; 3],
    segments: Vec<PreparedSegment>,
    way_metas: Vec<(i64, WayMeta)>,
}

struct EdgeRow {
    id: u32,
    a: i64,
    b: i64,
    way: i64,
    flags: u8,
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    c0: f64,
    c1: f64,
    ordinal: u32,
}

struct RawCell {
    address: i64,
    rows: Vec<EdgeRow>,
}

struct EncodedCell {
    address: i64,
    nodes: u64,
    segments: u64,
    turns: u64,
    bytes: Vec<u8>,
    cell: Option<Cell>,
}

/// Bounded-memory column-streaming MLD1 overlay builder for x-ordered z14 cells.
/// Flushes completed z11 columns as soon as `x >> 3` advances and z8 columns as soon
/// as `x >> 6` advances, producing bit-identical blocks to `atlas_routing::mld::build_mld_overlay`.
struct MldStreamBuilder {
    profile: u32,
    mode_name: &'static str,
    current_mx11: Option<u32>,
    z11_col: BTreeMap<u32, Vec<Cell>>,
    current_mx8: Option<u32>,
    z8_col: BTreeMap<u32, Vec<MldCell>>,
    poisoned_z8_rows: HashSet<u32>,
    emitted_z11: u64,
    emitted_z8: u64,
    omitted_z11: u64,
    omitted_z8: u64,
}

impl MldStreamBuilder {
    fn new(profile: u32, mode_name: &'static str) -> Self {
        Self {
            profile,
            mode_name,
            current_mx11: None,
            z11_col: BTreeMap::new(),
            current_mx8: None,
            z8_col: BTreeMap::new(),
            poisoned_z8_rows: HashSet::new(),
            emitted_z11: 0,
            emitted_z8: 0,
            omitted_z11: 0,
            omitted_z8: 0,
        }
    }

    fn flush_z8(&mut self, emit: &mut impl FnMut(&str, &[u8]) -> Result<(), Error>) -> Result<(), Error> {
        let Some(mx8) = self.current_mx8.take() else {
            return Ok(());
        };
        let mut col = std::mem::take(&mut self.z8_col);
        let poisoned = std::mem::take(&mut self.poisoned_z8_rows);
        for my8 in &poisoned {
            col.remove(my8);
        }
        self.omitted_z8 += poisoned.len() as u64;
        if col.is_empty() {
            return Ok(());
        }
        let entries: Vec<(u32, Vec<MldCell>)> = col.into_iter().collect();
        let profile = self.profile;
        let built: Vec<MldBuildOutcome> = entries
            .into_par_iter()
            .map(|(my8, cells)| {
                let refs: Vec<&MldCell> = cells.iter().collect();
                build_mld_cell_z8_checked((mx8, my8), &refs, profile)
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| -> Error { e.into() })?;
        for outcome in built {
            match outcome {
                MldBuildOutcome::Built(mld) => {
                    let key = mld.mode_key(self.mode_name);
                    let bytes = mld.encode();
                    emit(&key, &bytes)?;
                    self.emitted_z8 += 1;
                }
                MldBuildOutcome::Empty => {}
                MldBuildOutcome::OmittedOversized { .. } => {
                    self.omitted_z8 += 1;
                }
            }
        }
        Ok(())
    }

    fn flush_z11(&mut self, emit: &mut impl FnMut(&str, &[u8]) -> Result<(), Error>) -> Result<(), Error> {
        let Some(mx11) = self.current_mx11.take() else {
            return Ok(());
        };
        let col = std::mem::take(&mut self.z11_col);
        if col.is_empty() {
            return Ok(());
        }
        let mx8 = mx11 >> 3;
        if let Some(prev_mx8) = self.current_mx8 {
            if prev_mx8 != mx8 {
                self.flush_z8(emit)?;
            }
        }
        self.current_mx8 = Some(mx8);
        let entries: Vec<(u32, Vec<Cell>)> = col.into_iter().collect();
        let profile = self.profile;
        let built: Vec<(u32, MldBuildOutcome)> = entries
            .into_par_iter()
            .map(|(my11, cells)| {
                let refs: Vec<&Cell> = cells.iter().collect();
                build_mld_cell_z11_checked((mx11, my11), &refs, profile).map(|m| (my11, m))
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| -> Error { e.into() })?;
        for (my11, outcome) in built {
            let my8 = my11 >> 3;
            match outcome {
                MldBuildOutcome::Built(mld) => {
                    let key = mld.mode_key(self.mode_name);
                    let bytes = mld.encode();
                    emit(&key, &bytes)?;
                    self.emitted_z11 += 1;
                    if !self.poisoned_z8_rows.contains(&my8) {
                        self.z8_col.entry(my8).or_default().push(mld);
                    }
                }
                MldBuildOutcome::Empty => {}
                MldBuildOutcome::OmittedOversized { .. } => {
                    self.omitted_z11 += 1;
                    self.poisoned_z8_rows.insert(my8);
                    self.z8_col.remove(&my8);
                }
            }
        }
        Ok(())
    }

    fn push(
        &mut self,
        cell_obj: Cell,
        emit: &mut impl FnMut(&str, &[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mx11 = cell_obj.address.0 >> 3;
        let my11 = cell_obj.address.1 >> 3;
        if let Some(prev_mx11) = self.current_mx11 {
            if prev_mx11 != mx11 {
                self.flush_z11(emit)?;
            }
        }
        self.current_mx11 = Some(mx11);
        self.z11_col.entry(my11).or_default().push(cell_obj);
        Ok(())
    }

    fn finish(
        &mut self,
        emit: &mut impl FnMut(&str, &[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        self.flush_z11(emit)?;
        self.flush_z8(emit)?;
        if self.omitted_z11 > 0 || self.omitted_z8 > 0 {
            eprintln!(
                "mld({}): emitted {} z11 and {} z8 macro-cells; omitted {} oversized z11 and {} oversized z8 macro-cells",
                self.mode_name,
                self.emitted_z11,
                self.emitted_z8,
                self.omitted_z11,
                self.omitted_z8
            );
        }
        Ok(())
    }
}

fn load_turns_for_nodes(
    db: &Connection,
    mode: u32,
    node_ids: &[i64],
) -> Result<Vec<Turn>, Error> {
    let mut turns = Vec::new();
    for chunk in node_ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT via,f,t,kind FROM turns WHERE mode=? AND via IN ({placeholders}) ORDER BY via,f,t,kind"
        );
        let mut stmt = db.prepare(&sql)?;
        let iter = stmt.query_map(
            rusqlite::params_from_iter(
                std::iter::once(rusqlite::types::Value::Integer(mode as i64))
                    .chain(chunk.iter().map(|&id| rusqlite::types::Value::Integer(id))),
            ),
            |r| {
                Ok(Turn {
                    via: r.get(0)?,
                    from: r.get(1)?,
                    to: r.get(2)?,
                    kind: r.get(3)?,
                })
            },
        )?;
        for t in iter {
            turns.push(t?);
        }
    }
    Ok(turns)
}

fn encode_raw_cell(
    mode: usize,
    stable_ids: bool,
    emit_rcl4: bool,
    keep_cell: bool,
    raw: RawCell,
    turns_map: Option<&HashMap<i64, Vec<Turn>>>,
    fallback_turns: Option<Vec<Turn>>,
    way_meta_map: Option<&HashMap<i64, WayMeta>>,
) -> Result<EncodedCell, String> {
    let mut graph_nodes = Vec::new();
    let mut lookup = HashMap::new();
    let mut segments = Vec::with_capacity(raw.rows.len());
    let mut costs = Vec::with_capacity(raw.rows.len());
    let mut cell_ids = Vec::new();
    let mut osm_ids = Vec::new();
    let mut local_way_meta: FastMap<i64, WayMeta> = FastMap::default();
    for r in raw.rows {
        if segments.len() >= 300_000 {
            return Err("Routing cell exceeds 300,000 segments".into());
        }
        let mut node = |id: i64, position: [f64; 2]| -> u32 {
            *lookup.entry(id).or_insert_with(|| {
                let n = graph_nodes.len() as u32;
                graph_nodes.push(Node { id, position });
                n
            })
        };
        let a = node(r.a, [r.ax, r.ay]);
        let b = node(r.b, [r.bx, r.by]);
        segments.push(Segment {
            a,
            b,
            way: r.way,
            directions: r.flags,
        });
        costs.push([r.c0, r.c1]);
        if emit_rcl4 {
            if let Some(map) = way_meta_map {
                if !local_way_meta.contains_key(&r.way) {
                    if let Some(meta) = map.get(&r.way) {
                        local_way_meta.insert(r.way, meta.clone());
                    }
                }
            }
        }
        if stable_ids {
            if r.way <= 0 {
                return Err("Federated routing requires positive OSM way IDs".into());
            }
            osm_ids.push(((r.way as u128) << 32) | r.ordinal as u128);
        } else {
            cell_ids.push(r.id);
        }
    }
    let mut turns = if let Some(map) = turns_map {
        let mut collected = Vec::new();
        for n in &graph_nodes {
            if let Some(list) = map.get(&n.id) {
                collected.extend_from_slice(list);
            }
        }
        collected
    } else {
        fallback_turns.unwrap_or_default()
    };
    turns.sort_by_key(|t| (t.via, t.from, t.to, t.kind));
    if turns.len() > 50_000 {
        return Err("Routing cell exceeds turn-rule limit".into());
    }
    let node_count = graph_nodes.len() as u64;
    let seg_count = segments.len() as u64;
    let turn_count = turns.len() as u64;
    let graph = Graph::new(graph_nodes, segments)
        .map_err(|e| e.to_string())?
        .with_costs(mode as u32, costs, turns)
        .map_err(|e| e.to_string())?;
    let (x, y) = ((raw.address / 16384) as u32, (raw.address % 16384) as u32);
    let cell_obj = if emit_rcl4 {
        Cell::v4((x, y), graph, osm_ids, local_way_meta).map_err(|e| e.to_string())?
    } else if stable_ids {
        Cell::osm((x, y), graph, osm_ids).map_err(|e| e.to_string())?
    } else {
        Cell::new((x, y), graph, cell_ids).map_err(|e| e.to_string())?
    };
    let bytes = cell_obj.encode();
    Ok(EncodedCell {
        address: raw.address,
        nodes: node_count,
        segments: seg_count,
        turns: turn_count,
        bytes,
        cell: keep_cell.then_some(cell_obj),
    })
}

pub fn import(source: &str, work: &str) -> Result<(), Error> {
    std::fs::create_dir_all(work)?;
    let work = Path::new(work);
    let emit_rcl4 = std::env::var("ATLAS_ROUTING_CODEC").as_deref() == Ok("rcl4");
    let emit_mld = std::env::var("ATLAS_ROUTING_MLD").as_deref() == Ok("1");
    let stable_ids =
        emit_rcl4 || std::env::var("ATLAS_ROUTING_IDS").as_deref() == Ok("osm-way-segment-v1");
    let path = work.join(if emit_rcl4 {
        "routing-v4.sqlite"
    } else if stable_ids {
        "routing-v3.sqlite"
    } else {
        "routing-v2.sqlite"
    });
    // The old spool has no durable cursor and cannot safely be resumed.
    let legacy = work.join("routing-spool.sqlite");
    if legacy.exists() {
        std::fs::remove_file(legacy)?;
    }
    let db = Connection::open(&path)?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=FILE; PRAGMA cache_size=-65536; PRAGMA mmap_size=0;
        CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY,state TEXT);
        CREATE TABLE IF NOT EXISTS excluded(mode INTEGER,way INTEGER,PRIMARY KEY(mode,way)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS turns(mode INTEGER,via INTEGER,f INTEGER,t INTEGER,kind INTEGER,PRIMARY KEY(mode,via,f,t,kind)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS edges(mode INTEGER,cell INTEGER,id INTEGER,a INTEGER,b INTEGER,way INTEGER,flags INTEGER,ax REAL,ay REAL,bx REAL,by REAL,c0 REAL,c1 REAL,PRIMARY KEY(mode,cell,id)) WITHOUT ROWID;",
    )?;
    if emit_rcl4 {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS way_meta(way INTEGER PRIMARY KEY,name TEXT,road_class INTEGER,roundabout INTEGER) WITHOUT ROWID;",
        )?;
    }
    if stable_ids {
        let has_ordinal: bool = db
            .prepare("PRAGMA table_info(edges)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?
            .iter()
            .any(|c| c == "ordinal");
        if !has_ordinal {
            db.execute_batch("ALTER TABLE edges ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0")?;
        }
    }
    let mut state = State::open(&db, source)?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    state.commit(&db)?;
    let source_bytes = std::fs::metadata(source)?.len();
    let node_path = work.join(if emit_rcl4 {
        "routing-v4-coordinates.bin"
    } else if stable_ids {
        "routing-v3-coordinates.bin"
    } else {
        "routing-coordinates.bin"
    });

    // Pass 1 (Stage 0): Scan node coords/barriers, locate first_way, and collect all
    // turn restrictions & excluded ways in a single parallel-decoded PBF pass.
    if state.stage == 0 {
        let mut nodes = NodeWriter::resume(&node_path, state.coordinates)?;
        let mut progress = Progress::new(state.offset);
        let batch_size = ParallelBlockReader::default_batch_size(progress.limit());
        let mut reader = ParallelBlockReader::open(source, state.offset, batch_size)?;
        progress.report(
            "routing-references",
            "Indexing routing coordinates and turn restrictions",
            state.offset,
            source_bytes,
            "bytes",
            1,
        );
        loop {
            let batch = reader.next_batch()?;
            if batch.is_empty() {
                break;
            }
            let prepared: Vec<Pass1Block> = batch
                .into_par_iter()
                .map(|(start, end, block)| -> Result<Pass1Block, String> {
                    let mut out = Pass1Block {
                        start,
                        end,
                        has_nodes: false,
                        has_ways: false,
                        max_node: 0,
                        nodes: Vec::new(),
                        totals: [0; 3],
                        unsupported: [0; 3],
                        excluded: Vec::new(),
                        turns: Vec::new(),
                    };
                    for group in &block.primitivegroup {
                        if !group.nodes.is_empty()
                            || group.dense.as_ref().is_some_and(|d| !d.id.is_empty())
                        {
                            out.has_nodes = true;
                        }
                        if !group.ways.is_empty() {
                            out.has_ways = true;
                        }
                    }
                    if out.has_nodes {
                        for n in blocks::nodes(&block) {
                            if n.id.0 < 0 {
                                return Err("Routing requires non-negative OSM node IDs".into());
                            }
                            out.max_node = out.max_node.max(n.id.0);
                            out.nodes.push((
                                n.id,
                                [n.decimicro_lon, n.decimicro_lat],
                                [
                                    transport::blocked(&n.tags, 0),
                                    transport::blocked(&n.tags, 1),
                                    transport::blocked(&n.tags, 2),
                                ],
                            ));
                        }
                    }
                    if out.has_ways {
                        for w in blocks::ways(&block) {
                            for mode in 0..3 {
                                if transport::directions(&w.tags, mode) != 0 {
                                    out.totals[mode] += 1;
                                }
                            }
                        }
                    }
                    for r in blocks::relations(&block) {
                        if r.tags.get("type").map(|v| v.as_str()) != Some("restriction") {
                            continue;
                        }
                        for mode in 0..3 {
                            let Some(value) = restriction(&r.tags, mode) else {
                                continue;
                            };
                            let from: Vec<_> = r
                                .refs
                                .iter()
                                .filter(|m| m.role == "from")
                                .filter_map(|m| {
                                    if let OsmId::Way(id) = m.member {
                                        Some(id.0)
                                    } else {
                                        None
                                    }
                                })
                                .collect();
                            let to: Vec<_> = r
                                .refs
                                .iter()
                                .filter(|m| m.role == "to")
                                .filter_map(|m| {
                                    if let OsmId::Way(id) = m.member {
                                        Some(id.0)
                                    } else {
                                        None
                                    }
                                })
                                .collect();
                            let via: Vec<_> = r.refs.iter().filter(|m| m.role == "via").collect();
                            let node = if via.len() == 1 {
                                if let OsmId::Node(n) = via[0].member {
                                    Some(n.0)
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            let conditional = r.tags.keys().any(|k| {
                                k.starts_with("restriction") && k.ends_with(":conditional")
                            });
                            let known = [
                                "no_left_turn",
                                "no_right_turn",
                                "no_straight_on",
                                "no_u_turn",
                                "no_entry",
                                "no_exit",
                                "only_left_turn",
                                "only_right_turn",
                                "only_straight_on",
                                "only_u_turn",
                            ]
                            .contains(&value);
                            if conditional
                                || !known
                                || node.is_none()
                                || from.len() != 1
                                || to.len() != 1
                            {
                                out.unsupported[mode] += 1;
                                for way in from {
                                    out.excluded.push((mode as u32, way));
                                }
                            } else {
                                out.turns.push((
                                    mode as u32,
                                    node.unwrap(),
                                    from[0],
                                    to[0],
                                    turn_kind(value, from[0], to[0]),
                                ));
                            }
                        }
                    }
                    Ok(out)
                })
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| -> Error { e.into() })?;

            for blk in prepared {
                if state.first_way.is_some() && blk.has_nodes {
                    return Err(
                        "Routing requires PBF type order (nodes, ways, relations); run osmium sort"
                            .into(),
                    );
                }
                state.max_node = state.max_node.max(blk.max_node);
                for (id, pos, blocked) in blk.nodes {
                    nodes.push(id, pos, blocked)?;
                }
                if blk.has_ways && state.first_way.is_none() {
                    state.first_way = Some(blk.start);
                    state.node_end = blk.end;
                }
                for m in 0..3 {
                    state.totals[m] += blk.totals[m];
                    state.unsupported[m] += blk.unsupported[m];
                }
                if !blk.excluded.is_empty() {
                    let mut stmt =
                        db.prepare_cached("INSERT OR IGNORE INTO excluded VALUES(?,?)")?;
                    for (mode, way) in blk.excluded {
                        stmt.execute(params![mode, way])?;
                    }
                }
                if !blk.turns.is_empty() {
                    let mut stmt =
                        db.prepare_cached("INSERT OR IGNORE INTO turns VALUES(?,?,?,?,?)")?;
                    for (mode, via, f, t, kind) in blk.turns {
                        stmt.execute(params![mode, via, f, t, kind])?;
                    }
                }
                state.offset = blk.end;
                if progress.due() {
                    state.coordinates = nodes.checkpoint()?;
                    state.commit(&db)?;
                    progress.report(
                        "routing-references",
                        &format!(
                            "Indexed {} routing coordinates and restrictions",
                            state.coordinates
                        ),
                        state.offset,
                        source_bytes,
                        "bytes",
                        1,
                    );
                }
            }
        }
        state.coordinates = nodes.checkpoint()?;
        state.stage = 1;
        state.offset = state.first_way.unwrap_or(source_bytes);
        state.ways = 0;
        state.commit(&db)?;
    }

    // Pass 2 (Stage 1): Scan ways ONCE and fan out walking, cycling, and driving edges
    // simultaneously across CPU cores while preserving exact canonical way/segment order.
    if state.stage == 1 {
        drop(NodeWriter::resume(&node_path, state.coordinates)?);
        let nodes = NodeStore::open(&node_path, state.coordinates)?;
        let mut excluded: [HashSet<i64>; 3] = Default::default();
        {
            let mut stmt = db.prepare("SELECT mode, way FROM excluded")?;
            for row in stmt.query_map([], |r| Ok((r.get::<_, usize>(0)?, r.get::<_, i64>(1)?)))? {
                let (mode, way) = row?;
                if mode < 3 {
                    excluded[mode].insert(way);
                }
            }
        }
        let first = state.first_way.unwrap_or(source_bytes);
        let mut progress = Progress::new(state.offset.saturating_sub(first));
        let batch_size = ParallelBlockReader::default_batch_size(progress.limit());
        let mut reader = ParallelBlockReader::open(source, state.offset, batch_size)?;
        progress.report(
            "routing-ways",
            "Partitioning walking, cycling and driving graphs",
            state.offset.saturating_sub(first),
            source_bytes.saturating_sub(first),
            "bytes",
            2,
        );
        let mut seen_relations = false;
        while !seen_relations {
            let batch = reader.next_batch()?;
            if batch.is_empty() {
                break;
            }
            let prepared: Vec<Pass2Block> = batch
                .into_par_iter()
                .map(|(_start, end, block)| -> Result<Pass2Block, String> {
                    let mut out = Pass2Block {
                        end,
                        has_ways: false,
                        has_relations: false,
                        ways: 0,
                        skipped: [0; 3],
                        segments: Vec::new(),
                        way_metas: Vec::new(),
                    };
                    for group in &block.primitivegroup {
                        if !group.ways.is_empty() {
                            out.has_ways = true;
                        }
                        if !group.relations.is_empty() {
                            out.has_relations = true;
                        }
                    }
                    if !out.has_ways {
                        return Ok(out);
                    }
                    for w in blocks::ways(&block) {
                        let dirs = [
                            transport::directions(&w.tags, 0),
                            transport::directions(&w.tags, 1),
                            transport::directions(&w.tags, 2),
                        ];
                        let active = [
                            dirs[0] != 0 && !excluded[0].contains(&w.id.0),
                            dirs[1] != 0 && !excluded[1].contains(&w.id.0),
                            dirs[2] != 0 && !excluded[2].contains(&w.id.0),
                        ];
                        if !active[0] && !active[1] && !active[2] {
                            continue;
                        }
                        out.ways += 1;
                        let coords: Option<Vec<([f64; 2], [bool; 3])>> =
                            w.nodes.iter().map(|id| nodes.get(id)).collect();
                        let Some(coords) = coords else {
                            for mode in 0..3 {
                                if active[mode] {
                                    out.skipped[mode] += 1;
                                }
                            }
                            continue;
                        };
                        let speeds = [
                            if active[0] {
                                transport::speeds(&w.tags, 0)
                            } else {
                                [1.0, 1.0]
                            },
                            if active[1] {
                                transport::speeds(&w.tags, 1)
                            } else {
                                [1.0, 1.0]
                            },
                            if active[2] {
                                transport::speeds(&w.tags, 2)
                            } else {
                                [1.0, 1.0]
                            },
                        ];
                        let mut added_way = false;
                        for (i, pair) in w.nodes.windows(2).enumerate() {
                            if pair[0] == pair[1] {
                                continue;
                            }
                            let (a, b) = (coords[i], coords[i + 1]);
                            let mut any_mode = false;
                            for mode in 0..3 {
                                if active[mode] && !a.1[mode] && !b.1[mode] {
                                    any_mode = true;
                                    break;
                                }
                            }
                            if !any_mode {
                                continue;
                            }
                            added_way = true;
                            let (ca, cb) = (cell(a.0), cell(b.0));
                            let (xmin, xmax, ymin, ymax) = (
                                ca.0.min(cb.0),
                                ca.0.max(cb.0),
                                ca.1.min(cb.1),
                                ca.1.max(cb.1),
                            );
                            if (xmax - xmin + 1) as u64 * (ymax - ymin + 1) as u64 > 4096 {
                                return Err("Routing segment spans too many cells".into());
                            }
                            let meters = distance(a.0, b.0);
                            let ordinal = u32::try_from(i).map_err(|e| e.to_string())?;
                            for mode in 0..3 {
                                if !active[mode] || a.1[mode] || b.1[mode] {
                                    continue;
                                }
                                out.segments.push(PreparedSegment {
                                    mode,
                                    a_id: pair[0].0,
                                    b_id: pair[1].0,
                                    way: w.id.0,
                                    flags: dirs[mode],
                                    a_pos: a.0,
                                    b_pos: b.0,
                                    c0: meters / speeds[mode][0],
                                    c1: meters / speeds[mode][1],
                                    ordinal,
                                    xmin,
                                    xmax,
                                    ymin,
                                    ymax,
                                });
                            }
                        }
                        if emit_rcl4 && added_way {
                            let meta = transport::way_meta(&w.tags);
                            if meta.name.is_some()
                                || meta.road_class != RoadClass::Unknown
                                || meta.roundabout
                            {
                                out.way_metas.push((w.id.0, meta));
                            }
                        }
                    }
                    Ok(out)
                })
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| -> Error { e.into() })?;

            let insert_sql = if stable_ids {
                "INSERT INTO edges(mode,cell,id,a,b,way,flags,ax,ay,bx,by,c0,c1,ordinal) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
            } else {
                "INSERT INTO edges VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
            };
            for blk in prepared {
                if !blk.has_ways && blk.has_relations {
                    seen_relations = true;
                    break;
                }
                state.ways += blk.ways;
                for m in 0..3 {
                    state.skipped[m] += blk.skipped[m];
                }
                if emit_rcl4 && !blk.way_metas.is_empty() {
                    let mut wstmt = db.prepare_cached(
                        "INSERT OR IGNORE INTO way_meta VALUES(?,?,?,?)",
                    )?;
                    for (way_id, meta) in blk.way_metas {
                        wstmt.execute(params![
                            way_id,
                            meta.name,
                            meta.road_class as i64,
                            i64::from(meta.roundabout),
                        ])?;
                    }
                }
                if !blk.segments.is_empty() {
                    let mut stmt = db.prepare_cached(insert_sql)?;
                    for seg in blk.segments {
                        let id = i64::try_from(state.ids[seg.mode])?;
                        if !stable_ids && id > u32::MAX as i64 {
                            return Err("RCL2 segment identity space exhausted".into());
                        }
                        state.ids[seg.mode] += 1;
                        for x in seg.xmin..=seg.xmax {
                            for y in seg.ymin..=seg.ymax {
                                let cell_addr = (x as i64) * 16384 + y as i64;
                                if stable_ids {
                                    stmt.execute(params![
                                        seg.mode as i64,
                                        cell_addr,
                                        id,
                                        seg.a_id,
                                        seg.b_id,
                                        seg.way,
                                        seg.flags as i64,
                                        seg.a_pos[0],
                                        seg.a_pos[1],
                                        seg.b_pos[0],
                                        seg.b_pos[1],
                                        seg.c0,
                                        seg.c1,
                                        seg.ordinal as i64,
                                    ])?;
                                } else {
                                    stmt.execute(params![
                                        seg.mode as i64,
                                        cell_addr,
                                        id,
                                        seg.a_id,
                                        seg.b_id,
                                        seg.way,
                                        seg.flags as i64,
                                        seg.a_pos[0],
                                        seg.a_pos[1],
                                        seg.b_pos[0],
                                        seg.b_pos[1],
                                        seg.c0,
                                        seg.c1,
                                    ])?;
                                }
                            }
                        }
                    }
                }
                state.offset = blk.end;
                if progress.due() {
                    state.commit(&db)?;
                    progress.report(
                        "routing-ways",
                        &format!(
                            "Partitioned {} ways ({}/{}/{} segments)",
                            state.ways, state.ids[0], state.ids[1], state.ids[2]
                        ),
                        state.offset.saturating_sub(first),
                        source_bytes.saturating_sub(first),
                        "bytes",
                        2,
                    );
                }
            }
        }
        if stable_ids {
            progress.report(
                "routing-index",
                "Indexing routing cell edges",
                0,
                1,
                "steps",
                3,
            );
            db.execute_batch(
                "CREATE INDEX IF NOT EXISTS edges_mode_cell_way_ordinal ON edges(mode,cell,way,ordinal)",
            )?;
        }
        state.stage = 2;
        state.commit(&db)?;
    }

    // Stage 2: Encode cells in parallel batches per mode and stream directly to stdout
    // without gzipping into SQLite and gunzipping back out.
    let ack = std::env::var("ATLAS_GRAPH_OUTPUT_ACK").as_deref() == Ok("1");
    let mut output = RoutingOutput::new(
        BufWriter::with_capacity(256 * 1024, std::io::stdout().lock()),
        if ack {
            Some(std::io::stdin().lock())
        } else {
            None
        },
    )?;
    let mut metadata = serde_json::Map::new();
    let mut counts = [[0u64; 4]; 3];
    let total_cells: u64 = db.query_row(
        "SELECT count(*) FROM (SELECT mode, cell FROM edges GROUP BY mode, cell)",
        [],
        |r| r.get(0),
    )?;
    let mut emitted = 0u64;
    let mut progress = Progress::new(0);
    progress.report(
        "routing-output",
        "Encoding and streaming routing cells",
        0,
        total_cells,
        "cells",
        4,
    );

    let select_sql = if stable_ids {
        "SELECT cell,id,a,b,way,flags,ax,ay,bx,by,c0,c1,ordinal FROM edges WHERE mode=? ORDER BY cell,way,ordinal"
    } else {
        "SELECT cell,id,a,b,way,flags,ax,ay,bx,by,c0,c1 FROM edges WHERE mode=? ORDER BY cell,id"
    };

    let way_meta_map: Option<HashMap<i64, WayMeta>> = if emit_rcl4 {
        let mut map = HashMap::new();
        let mut stmt = db.prepare("SELECT way,name,road_class,roundabout FROM way_meta")?;
        let rows = stmt.query_map([], |r| {
            let way: i64 = r.get(0)?;
            let name: Option<String> = r.get(1)?;
            let rc_raw: u8 = r.get::<_, i64>(2)? as u8;
            let roundabout: bool = r.get::<_, i64>(3)? != 0;
            Ok((way, name, rc_raw, roundabout))
        })?;
        for row in rows {
            let (way, name, rc_raw, roundabout) = row?;
            let road_class = RoadClass::from_u8(rc_raw).unwrap_or(RoadClass::Unknown);
            map.insert(
                way,
                WayMeta {
                    name,
                    road_class,
                    roundabout,
                },
            );
        }
        Some(map)
    } else {
        None
    };

    for mode in 0usize..3 {
        let turn_count: u64 = db.query_row(
            "SELECT count(*) FROM turns WHERE mode=?",
            [mode as u32],
            |r| r.get(0),
        )?;
        // Batch-load all turn rules for this mode once to eliminate N+1 per-node queries.
        let turns_map: Option<HashMap<i64, Vec<Turn>>> = if turn_count <= 5_000_000 {
            let mut map: HashMap<i64, Vec<Turn>> = HashMap::new();
            let mut stmt = db.prepare(
                "SELECT via,f,t,kind FROM turns WHERE mode=? ORDER BY via,f,t,kind",
            )?;
            let rows = stmt.query_map([mode as u32], |r| {
                Ok(Turn {
                    via: r.get(0)?,
                    from: r.get(1)?,
                    to: r.get(2)?,
                    kind: r.get(3)?,
                })
            })?;
            for row in rows {
                let t = row?;
                map.entry(t.via).or_default().push(t);
            }
            Some(map)
        } else {
            None
        };

        let mode_name = transport::MODES[mode];
        let mut mld_builder = emit_mld.then(|| MldStreamBuilder::new(mode as u32, mode_name));

        let mut flush_batch = |batch: &mut Vec<RawCell>| -> Result<(), Error> {
            if batch.is_empty() {
                return Ok(());
            }
            let cells = std::mem::take(batch);
            let encoded: Vec<EncodedCell> = if let Some(ref map) = turns_map {
                cells
                    .into_par_iter()
                    .map(|raw| {
                        encode_raw_cell(
                            mode,
                            stable_ids,
                            emit_rcl4,
                            emit_mld,
                            raw,
                            Some(map),
                            None,
                            way_meta_map.as_ref(),
                        )
                    })
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| -> Error { e.into() })?
            } else {
                let mut out = Vec::with_capacity(cells.len());
                for raw in cells {
                    let mut unique_nodes: Vec<i64> =
                        raw.rows.iter().flat_map(|r| [r.a, r.b]).collect();
                    unique_nodes.sort_unstable();
                    unique_nodes.dedup();
                    let turns = load_turns_for_nodes(&db, mode as u32, &unique_nodes)?;
                    out.push(
                        encode_raw_cell(
                            mode,
                            stable_ids,
                            emit_rcl4,
                            emit_mld,
                            raw,
                            None,
                            Some(turns),
                            way_meta_map.as_ref(),
                        )
                        .map_err(|e| -> Error { e.into() })?,
                    );
                }
                out
            };

            for cell_out in encoded {
                counts[mode][0] += 1;
                counts[mode][1] += cell_out.nodes;
                counts[mode][2] += cell_out.segments;
                counts[mode][3] += cell_out.turns;
                let (x, y) = (cell_out.address / 16384, cell_out.address % 16384);
                output.cell(
                    &format!("routing/{mode_name}/cells/14/{x}/{y}"),
                    &cell_out.bytes,
                )?;
                if let (Some(builder), Some(c)) = (mld_builder.as_mut(), cell_out.cell) {
                    builder.push(c, &mut |key, bytes| {
                        counts[mode][0] += 1;
                        output.cell(key, bytes)
                    })?;
                }
                emitted += 1;
                if progress.due() {
                    progress.report(
                        "routing-output",
                        &format!("Encoding and streaming {mode_name} routing cells"),
                        emitted,
                        total_cells,
                        "cells",
                        4,
                    );
                }
            }
            Ok(())
        };

        let mut stmt = db.prepare(select_sql)?;
        let mut rows = stmt.query([mode as u32])?;
        let mut batch: Vec<RawCell> = Vec::new();
        let mut batch_edges = 0usize;
        let mut current: Option<RawCell> = None;

        while let Some(r) = rows.next()? {
            let cell_addr: i64 = r.get(0)?;
            let row = EdgeRow {
                id: r.get::<_, i64>(1)? as u32,
                a: r.get(2)?,
                b: r.get(3)?,
                way: r.get(4)?,
                flags: r.get(5)?,
                ax: r.get(6)?,
                ay: r.get(7)?,
                bx: r.get(8)?,
                by: r.get(9)?,
                c0: r.get(10)?,
                c1: r.get(11)?,
                ordinal: if stable_ids { r.get(12)? } else { 0 },
            };
            if let Some(ref mut cur) = current {
                if cur.address == cell_addr {
                    cur.rows.push(row);
                    batch_edges += 1;
                    continue;
                }
                batch.push(current.take().unwrap());
                if batch.len() >= 64 || batch_edges >= 256_000 {
                    flush_batch(&mut batch)?;
                    batch_edges = 0;
                }
            }
            current = Some(RawCell {
                address: cell_addr,
                rows: vec![row],
            });
            batch_edges += 1;
        }
        if let Some(cur) = current.take() {
            batch.push(cur);
        }
        flush_batch(&mut batch)?;
        let (emitted_z11, emitted_z8) = if let Some(mut builder) = mld_builder {
            builder.finish(&mut |key, bytes| {
                counts[mode][0] += 1;
                output.cell(key, bytes)
            })?;
            (builder.emitted_z11, builder.emitted_z8)
        } else {
            (0, 0)
        };

        let excluded_count: u64 = db.query_row(
            "SELECT count(*) FROM excluded WHERE mode=?",
            [mode as u32],
            |r| r.get(0),
        )?;
        let c = counts[mode];
        let mut entry = json!({
            "count": c[0],
            "nodes": c[1],
            "segments": c[2],
            "turns": c[3],
            "canonicalSegments": state.ids[mode],
            "skippedWays": state.skipped[mode],
            "unsupportedRestrictions": state.unsupported[mode],
            "excludedRestrictionWays": excluded_count
        });
        if emitted_z11 > 0 || emitted_z8 > 0 {
            let mut zooms = vec![14u32];
            if emitted_z11 > 0 {
                zooms.push(11);
            }
            if emitted_z8 > 0 {
                zooms.push(8);
            }
            let obj = entry.as_object_mut().unwrap();
            obj.insert("zooms".into(), json!(zooms));
            obj.insert("overlayCodec".into(), json!("mld1"));
        }
        metadata.insert(mode_name.into(), entry);
    }

    output.finish(&serde_json::to_vec(&metadata)?)?;
    db.execute_batch("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)")?;
    Ok(())
}

#[cfg(test)]
mod output_tests {
    use super::*;
    use std::io::Cursor;
    #[test]
    fn pipelined_acknowledged_batches_preserve_payload_and_require_credit() {
        let payload = vec![7u8; OUTPUT_WINDOW / 2 + 16];
        let mut bytes = Vec::new();
        // 5 batches -> exceeds OUTPUT_CREDITS (4), exercising both pipelined emission and backpressure.
        let mut output =
            RoutingOutput::new(&mut bytes, Some(Cursor::new(vec![1; 5]))).unwrap();
        for _ in 0..5 {
            output.cell("cell", &payload).unwrap();
        }
        output.finish(b"{}").unwrap();
        let mut input = Cursor::new(bytes);
        let mut keys = Vec::new();
        while (input.position() as usize) < input.get_ref().len() {
            let mut header = [0u8; 8];
            input.read_exact(&mut header).unwrap();
            let mut key = vec![0; u32::from_le_bytes(header[..4].try_into().unwrap()) as usize];
            let mut body = vec![0; u32::from_le_bytes(header[4..].try_into().unwrap()) as usize];
            input.read_exact(&mut key).unwrap();
            input.read_exact(&mut body).unwrap();
            let key = String::from_utf8(key).unwrap();
            if key == "cell" {
                assert_eq!(body, payload);
            }
            keys.push(key);
        }
        assert_eq!(
            keys,
            [
                "protocol", "cell", "ack", "cell", "ack", "cell", "ack", "cell", "ack", "cell",
                "ack", "metadata"
            ]
        );
        // Insufficient credits must fail on finish/exhaustion.
        for credit in [vec![], vec![0], vec![1, 1, 1]] {
            let mut output = RoutingOutput::new(Vec::new(), Some(Cursor::new(credit))).unwrap();
            let mut failed = false;
            for _ in 0..5 {
                if output.cell("cell", &payload).is_err() {
                    failed = true;
                    break;
                }
            }
            if !failed {
                assert!(output.finish(b"{}").is_err());
            }
        }
    }
    #[test]
    fn standalone_stream_remains_byte_identical() {
        let mut bytes = Vec::new();
        let mut output = RoutingOutput::new(&mut bytes, None::<Cursor<Vec<u8>>>).unwrap();
        output.cell("cell", b"payload").unwrap();
        output.finish(b"{}").unwrap();
        let mut expected = Vec::new();
        frame(&mut expected, "cell", b"payload").unwrap();
        frame(&mut expected, "metadata", b"{}").unwrap();
        assert_eq!(bytes, expected);
    }
    #[test]
    fn streaming_mld_builder_matches_batch_build_mld_overlay() {
        use atlas_routing::{cells::extract_cell_v4, mld::build_mld_overlay};
        // Build a 20-node chain spanning multiple z11 and z8 macro-cells.
        let mut nodes = Vec::new();
        let mut segments = Vec::new();
        let mut costs = Vec::new();
        for i in 0..32 {
            nodes.push(Node {
                id: (i + 1) as i64,
                position: [15.0 + i as f64 * 0.06, 48.0],
            });
            if i > 0 {
                let d = distance(nodes[i - 1].position, nodes[i].position);
                let t = d / (50.0 / 3.6);
                segments.push(Segment {
                    a: (i - 1) as u32,
                    b: i as u32,
                    way: (1000 + i) as i64,
                    directions: 3,
                });
                costs.push([t, t]);
            }
        }
        let graph = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, vec![])
            .unwrap();
        let mut by_cell: BTreeMap<(u32, u32), Vec<u32>> = BTreeMap::new();
        for (idx, seg) in graph.segments.iter().enumerate() {
            let a = cell(graph.nodes[seg.a as usize].position);
            let b = cell(graph.nodes[seg.b as usize].position);
            for x in a.0.min(b.0)..=a.0.max(b.0) {
                for y in a.1.min(b.1)..=a.1.max(b.1) {
                    by_cell.entry((x, y)).or_default().push(idx as u32);
                }
            }
        }
        let mut batch_cells = Vec::new();
        let mut stream_cells = Vec::new();
        for (addr, ids) in by_cell {
            batch_cells.push(extract_cell_v4(&graph, addr, ids.clone()).unwrap());
            stream_cells.push(extract_cell_v4(&graph, addr, ids).unwrap());
        }
        let expected: BTreeMap<String, Vec<u8>> = build_mld_overlay(&batch_cells, 2)
            .unwrap()
            .blocks("driving")
            .into_iter()
            .collect();
        let mut streamed: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut builder = MldStreamBuilder::new(2, "driving");
        for c in stream_cells {
            builder
                .push(c, &mut |k, b| {
                    streamed.insert(k.to_string(), b.to_vec());
                    Ok(())
                })
                .unwrap();
        }
        builder
            .finish(&mut |k, b| {
                streamed.insert(k.to_string(), b.to_vec());
                Ok(())
            })
            .unwrap();
        assert!(builder.emitted_z11 >= 2);
        assert!(builder.emitted_z8 >= 1);
        assert_eq!(streamed, expected);
    }

    #[test]
    fn streaming_mld_builder_matches_batch_overlay_when_dense_z8_is_omitted() {
        use atlas_routing::{
            cells::extract_cell_v4,
            mld::{build_mld_overlay, MAX_MLD_Z8_BOUNDARY_NODES},
        };
        // Construct > MAX_MLD_Z8_BOUNDARY_NODES parallel crossings across a single z8 boundary
        // (135/88 <-> 136/88, around lon=16.875°, lat=48.0°) spread across multiple z11 rows so
        // every child z11 stays well under MAX_MLD_Z11_BOUNDARY_NODES while the z8 cell exceeds
        // MAX_MLD_Z8_BOUNDARY_NODES and must be omitted identically in batch and streaming modes.
        let crossings = MAX_MLD_Z8_BOUNDARY_NODES + 24;
        let boundary_lon = (136.0 / 256.0) * 360.0 - 180.0; // exact z8 x=135|136 seam (11.25 deg)
        let mut nodes = Vec::with_capacity(crossings * 2);
        let mut segments = Vec::with_capacity(crossings);
        let mut costs = Vec::with_capacity(crossings);
        for i in 0..crossings {
            // Keep all crossings inside one z8 row (y8=88 spans ~47.99°..48.92°) across
            // multiple child z11 rows (~80 crossings per z11, >512 per z8).
            let lat = 48.05 + (i as f64 / crossings as f64) * 0.80;
            let a_idx = (i * 2) as u32;
            let b_idx = a_idx + 1;
            nodes.push(Node {
                id: (a_idx + 1) as i64,
                position: [boundary_lon - 0.002, lat],
            });
            nodes.push(Node {
                id: (b_idx + 1) as i64,
                position: [boundary_lon + 0.002, lat],
            });
            let d = distance(nodes[a_idx as usize].position, nodes[b_idx as usize].position);
            let t = d / (4.8 / 3.6);
            segments.push(Segment {
                a: a_idx,
                b: b_idx,
                way: (50_000 + i) as i64,
                directions: 3,
            });
            costs.push([t, t]);
        }
        let graph = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(0, costs, vec![])
            .unwrap();
        let mut by_cell: BTreeMap<(u32, u32), Vec<u32>> = BTreeMap::new();
        for (idx, seg) in graph.segments.iter().enumerate() {
            let a = cell(graph.nodes[seg.a as usize].position);
            let b = cell(graph.nodes[seg.b as usize].position);
            for x in a.0.min(b.0)..=a.0.max(b.0) {
                for y in a.1.min(b.1)..=a.1.max(b.1) {
                    by_cell.entry((x, y)).or_default().push(idx as u32);
                }
            }
        }
        let mut batch_cells = Vec::new();
        let mut stream_cells = Vec::new();
        for (addr, ids) in by_cell {
            batch_cells.push(extract_cell_v4(&graph, addr, ids.clone()).unwrap());
            stream_cells.push(extract_cell_v4(&graph, addr, ids).unwrap());
        }
        let overlay = build_mld_overlay(&batch_cells, 0).unwrap();
        assert!(!overlay.level_11.is_empty(), "z11 cells should still be built");
        assert!(
            overlay.level_8.is_empty(),
            "dense z8 cells exceeding MAX_MLD_Z8_BOUNDARY_NODES must be omitted"
        );
        let expected: BTreeMap<String, Vec<u8>> = overlay.blocks("walking").into_iter().collect();

        let mut streamed: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut builder = MldStreamBuilder::new(0, "walking");
        for c in stream_cells {
            builder
                .push(c, &mut |k, b| {
                    streamed.insert(k.to_string(), b.to_vec());
                    Ok(())
                })
                .unwrap();
        }
        builder
            .finish(&mut |k, b| {
                streamed.insert(k.to_string(), b.to_vec());
                Ok(())
            })
            .unwrap();
        assert!(builder.emitted_z11 > 0);
        assert_eq!(builder.emitted_z8, 0);
        assert!(builder.omitted_z8 >= 2);
        assert_eq!(streamed, expected);
    }
}
