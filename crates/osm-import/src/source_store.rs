//! Disk-backed semantic source. No continent-sized feature, relation, or member-way collection.
use crate::{
    areas, display,
    graph_checkpoint::ParallelBlockReader,
    node_store::{fence_path, NodeStore, NodeWriter},
    objects,
    source_checkpoint::{discard_legacy, Progress, State},
    til3,
    world::WorldProfile,
};
use flate2::Crc;
use osmpbfreader::{blocks, NodeId, OsmId, OsmObj, Relation, RelationId, WayId};
use rayon::prelude::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, io::Read, path::Path};

type Error = Box<dyn std::error::Error>;

const MAX_UNPACK_BYTES: usize = 128 * 1024 * 1024;

fn verify_zstd_blob(compressed: &[u8], expected_crc: u32, expected_len: usize) -> bool {
    if !til3::is_zstd(compressed) {
        return false;
    }
    // Verify the compressed zstd stream round-trips cleanly to the exact CRC & length,
    // catching transient non-ECC RAM bit-flips before SQLite commit.
    let Ok(mut decoder) = zstd::stream::read::Decoder::new(compressed) else {
        return false;
    };
    let mut check_crc = Crc::new();
    let mut total = 0usize;
    let mut buf = [0u8; 8192];
    loop {
        match decoder.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                check_crc.update(&buf[..n]);
                total += n;
                if total > expected_len {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    total == expected_len && check_crc.sum() == expected_crc
}

fn pack(value: &impl Serialize) -> Result<Vec<u8>, Error> {
    let raw = serde_json::to_vec(value)?;
    let mut crc = Crc::new();
    crc.update(&raw);
    let expected_crc = crc.sum();
    for attempt in 0..3 {
        let out = til3::compress_zstd(&raw, til3::SOURCE_STORE_ZSTD_LEVEL)?;
        if verify_zstd_blob(&out, expected_crc, raw.len()) {
            return Ok(out);
        }
        if attempt == 2 {
            return Err(format!(
                "Zstd integrity verification failed after 3 attempts (expected crc {expected_crc:#010x}, len {}); possible hardware memory error",
                raw.len()
            )
            .into());
        }
    }
    unreachable!()
}

fn unpack<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, Error> {
    let raw = til3::decompress_auto_bounded(bytes, MAX_UNPACK_BYTES)?;
    Ok(serde_json::from_slice(&raw)?)
}

struct PackedFeature {
    id: String,
    class: Option<i64>,
    data: Vec<u8>,
    cell: i64,
}

struct PackedObject {
    id: Option<String>,
    data: Vec<u8>,
    cell: i64,
    bbox: String,
}

fn feature_cell(feature: &Value) -> i64 {
    fn bounds(v: &Value, b: &mut [f64; 4]) {
        if let Some(a) = v.as_array() {
            if a.len() >= 2 && a[0].is_number() {
                let x = a[0].as_f64().unwrap();
                let y = a[1].as_f64().unwrap();
                b[0] = b[0].min(x);
                b[1] = b[1].min(y);
                b[2] = b[2].max(x);
                b[3] = b[3].max(y);
            } else {
                for c in a {
                    bounds(c, b);
                }
            }
        }
    }
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    bounds(&feature["geometry"]["coordinates"], &mut b);
    let lon = (b[0] + b[2]) / 2.;
    let lat = ((b[1] + b[3]) / 2.).clamp(-85., 85.).to_radians();
    let x = (((lon + 180.) / 360. * 512.).floor() as i64).clamp(0, 511);
    let y = (((1. - (lat.tan() + 1. / lat.cos()).ln() / std::f64::consts::PI) / 2. * 512.).floor()
        as i64)
        .clamp(0, 511);
    x * 512 + y
}

fn pack_feature(feature: &Value) -> Result<PackedFeature, Error> {
    let id = feature["properties"]["id"]
        .as_str()
        .ok_or("Missing feature ID")?
        .to_owned();
    Ok(PackedFeature {
        id,
        class: feature["properties"]["class"].as_i64(),
        data: pack(feature)?,
        cell: feature_cell(feature),
    })
}

fn insert_packed_feature(db: &Connection, f: &PackedFeature) -> Result<(), Error> {
    db.prepare_cached("INSERT INTO features VALUES(?,?,?,?)")?
        .execute(params![&f.id, f.class, &f.data, f.cell])?;
    Ok(())
}

fn store_feature(
    db: &Connection,
    feature: &Value,
    profile: Option<&WorldProfile>,
    state: &mut State,
) -> Result<(), Error> {
    if let Some(profile) = profile {
        state.input_points += crate::world::points(&feature["geometry"]["coordinates"]);
        if let Some(reduced) = profile.reduce(feature)? {
            state.stored_points += crate::world::points(&reduced["geometry"]["coordinates"]);
            insert_packed_feature(db, &pack_feature(&reduced)?)?;
        } else {
            state.omitted_overview += 1;
        }
        Ok(())
    } else {
        insert_packed_feature(db, &pack_feature(feature)?)
    }
}

fn object_bounds(v: &Value) -> Option<[f64; 4]> {
    fn visit(v: &Value, b: &mut [f64; 4]) {
        if let Some(a) = v.as_array() {
            if a.len() >= 2 && a[0].is_number() {
                let x = a[0].as_f64().unwrap();
                let y = a[1].as_f64().unwrap();
                b[0] = b[0].min(x);
                b[1] = b[1].min(y);
                b[2] = b[2].max(x);
                b[3] = b[3].max(y);
            } else {
                for x in a {
                    visit(x, b);
                }
            }
        }
    }
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    visit(&v["geometry"]["coordinates"], &mut b);
    b.iter().all(|x| x.is_finite()).then_some(b)
}

fn pack_object(v: &Value) -> Result<PackedObject, Error> {
    let bbox = object_bounds(v);
    let cell = bbox
        .map(|b| {
            (((b[0] + b[2]) / 2. + 180.) * 8.).floor() as i64 * 1441
                + (((b[1] + b[3]) / 2. + 90.) * 8.).floor() as i64
        })
        .unwrap_or(-1);
    Ok(PackedObject {
        id: v["id"].as_str().map(str::to_owned),
        data: pack(v)?,
        cell,
        bbox: serde_json::to_string(&bbox)?,
    })
}

fn insert_packed_object(db: &Connection, obj: &PackedObject) -> Result<(), Error> {
    db.prepare_cached("INSERT OR REPLACE INTO source_objects VALUES(?,?,?,?)")?
        .execute(params![obj.id.as_deref(), &obj.data, obj.cell, &obj.bbox])?;
    Ok(())
}

fn put_object(db: &Connection, v: &Value) -> Result<(), Error> {
    insert_packed_object(db, &pack_object(v)?)
}

fn load_relations(
    db: &Connection,
    id: RelationId,
    depth: usize,
    loaded: &mut HashMap<RelationId, Relation>,
    bytes: &mut usize,
) -> Result<(), Error> {
    if depth >= 32 || loaded.len() >= 100000 {
        return Err("Area relation nesting limit".into());
    }
    if loaded.contains_key(&id) {
        return Ok(());
    } // flatten diagnoses cycles with role/path semantics.
    let data: Option<Vec<u8>> = db
        .prepare_cached("SELECT data FROM relations WHERE id=?")?
        .query_row([id.0], |r| r.get(0))
        .optional()?;
    let Some(data) = data else {
        return Ok(());
    };
    *bytes += data.len();
    if *bytes > 64 * 1024 * 1024 {
        return Err("Area relation working set exceeds 64 MiB".into());
    }
    let relation: Relation = unpack(&data)?;
    let children: Vec<_> = relation
        .refs
        .iter()
        .filter(|r| ["outer", "inner", ""].contains(&r.role.as_str()))
        .filter_map(|r| {
            if let OsmId::Relation(id) = r.member {
                Some(id)
            } else {
                None
            }
        })
        .collect();
    loaded.insert(id, relation);
    for child in children {
        load_relations(db, child, depth + 1, loaded, bytes)?;
    }
    Ok(())
}

fn create_store(output: &str, compact_world: bool) -> Result<Connection, Error> {
    let db = Connection::open(output)?;
    let initialized: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='source_checkpoint')",
        [],
        |r| r.get(0),
    )?;
    if !initialized && compact_world {
        db.execute_batch("PRAGMA auto_vacuum=INCREMENTAL;")?;
    }
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=FILE; PRAGMA cache_size=-65536; PRAGMA mmap_size=0; BEGIN IMMEDIATE;",
    )?;
    if initialized {
        return Ok(db);
    }
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS source_objects(id TEXT PRIMARY KEY,data BLOB,cell INTEGER,bbox TEXT);
      CREATE TABLE IF NOT EXISTS features(id TEXT PRIMARY KEY,class INTEGER,data BLOB,cell INTEGER);
      CREATE TABLE IF NOT EXISTS locations(id INTEGER PRIMARY KEY,x REAL,y REAL,category TEXT,kind TEXT,json TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS places USING rtree(id,x0,x1,y0,y1);
      CREATE TABLE IF NOT EXISTS peaks(id INTEGER PRIMARY KEY,json TEXT);
      CREATE TABLE IF NOT EXISTS relations(id INTEGER PRIMARY KEY,class INTEGER,data BLOB);
      CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY,data BLOB);
      CREATE TABLE IF NOT EXISTS outer_classes(id TEXT PRIMARY KEY,class INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,json TEXT) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS source_checkpoint(id INTEGER PRIMARY KEY,state TEXT);",
    )?;
    Ok(db)
}

struct Stage0Block {
    start: u64,
    end: u64,
    objects: u64,
    has_way: bool,
    nodes: Vec<(NodeId, [i32; 2])>,
    source_objects: Vec<PackedObject>,
    locations: Vec<(i64, f64, f64, Option<String>, Option<String>, String, bool)>,
    peaks: Vec<(i64, Option<String>, PackedFeature)>,
    member_ways: Vec<i64>,
    relations: Vec<(i64, Option<u8>, Vec<u8>)>,
}

struct Stage1Block {
    end: u64,
    ways: u64,
    skipped_ways: u64,
    input_points: u64,
    stored_points: u64,
    omitted_overview: u64,
    member_updates: Vec<(i64, Vec<u8>)>,
    member_candidates: Vec<(i64, Vec<NodeId>)>,
    source_objects: Vec<PackedObject>,
    features: Vec<PackedFeature>,
}

pub fn import(source: &str, output: &str) -> Result<(), Error> {
    let profile = WorldProfile::env()?;
    let objects_enabled = objects::enabled();
    if profile.is_some() && objects_enabled {
        return Err("Compact world sources cannot claim full object retention".into());
    }
    discard_legacy(output)?;
    let db = create_store(output, profile.is_some())?;
    let mut state = State::open(&db, source, objects_enabled, profile.as_ref())?;
    state.commit(&db)?;
    let source_bytes = std::fs::metadata(source)?.len();
    let node_path = format!("{output}.coordinates");

    if state.stage == 0 {
        let mut nodes = NodeWriter::resume(Path::new(&node_path), state.coordinates)?;
        let mut progress = Progress::new(state.offset);
        let batch_size = ParallelBlockReader::default_batch_size(progress.limit());
        let mut reader = ParallelBlockReader::open(source, state.offset, batch_size)?;
        progress.report(
            "source-references",
            "Reading source coordinates and relations",
            state.offset,
            source_bytes,
            "bytes",
        );
        loop {
            let batch = reader.next_batch()?;
            if batch.is_empty() {
                break;
            }
            let prepared: Vec<Stage0Block> = batch
                .into_par_iter()
                .map(|(start, end, block)| -> Result<Stage0Block, String> {
                    let mut out = Stage0Block {
                        start,
                        end,
                        objects: 0,
                        has_way: false,
                        nodes: Vec::new(),
                        source_objects: Vec::new(),
                        locations: Vec::new(),
                        peaks: Vec::new(),
                        member_ways: Vec::new(),
                        relations: Vec::new(),
                    };
                    for obj in blocks::iter(&block) {
                        out.objects += 1;
                        let object_id = obj.id();
                        let res = (|| -> Result<(), Error> {
                            if objects_enabled {
                                if let OsmObj::Relation(ref r) = obj {
                                    out.source_objects.push(pack_object(&objects::relation(r))?);
                                }
                            }
                            match obj {
                                OsmObj::Node(node) => {
                                    let p = [node.lon(), node.lat()];
                                    out.nodes
                                        .push((node.id, [node.decimicro_lon, node.decimicro_lat]));
                                    if objects_enabled {
                                        if let Some(v) = objects::node(&node) {
                                            out.source_objects.push(pack_object(&v)?);
                                        }
                                    }
                                    if profile.as_ref().is_none_or(|pr| pr.selected_node(&node)) {
                                        if let Some(location) = display::node_location(&node) {
                                            let category =
                                                location["category"].as_str().map(str::to_owned);
                                            let kind =
                                                location["kind"].as_str().map(str::to_owned);
                                            let is_place = kind.as_deref() == Some("place")
                                                && matches!(
                                                    category.as_deref(),
                                                    Some("city" | "town" | "village" | "hamlet")
                                                );
                                            out.locations.push((
                                                node.id.0,
                                                p[0],
                                                p[1],
                                                category,
                                                kind,
                                                location.to_string(),
                                                is_place,
                                            ));
                                        }
                                    }
                                    if profile.is_none() && til3::is_display_peak_node(&node.tags) {
                                        let elevation = node
                                            .tags
                                            .get("ele")
                                            .and_then(|v| display::parse_elevation(v));
                                        let is_peak = node.tags.get("natural").map(|v| v.as_str())
                                            == Some("peak");
                                        let peak_json = is_peak.then(|| {
                                            json!({
                                                "id": format!("node/{}", node.id.0),
                                                "name": node.tags.get("name").map(|v| v.as_str()).unwrap_or("Unnamed peak"),
                                                "coordinates": p,
                                                "elevation": elevation
                                            })
                                            .to_string()
                                        });
                                        let node_id = format!("node/{}", node.id.0);
                                        let tags: serde_json::Map<String, Value> = node
                                            .tags
                                            .iter()
                                            .map(|(k, v)| (k.to_string(), json!(v.as_str())))
                                            .collect();
                                        let til3_meta = til3::classify_osm_tags(
                                            7,
                                            false,
                                            &node_id,
                                            node.tags.get("name").map(|v| v.as_str()),
                                            elevation,
                                            &node.tags,
                                        );
                                        let feat = json!({
                                            "type": "Feature",
                                            "geometry": {"type": "Point", "coordinates": p},
                                            "properties": {
                                                "id": node_id,
                                                "class": 7,
                                                "name": node.tags.get("name").map(|v| v.as_str()),
                                                "elevation": elevation,
                                                "tags": tags,
                                                "til3": til3_meta
                                            }
                                        });
                                        out.peaks.push((
                                            node.id.0,
                                            peak_json,
                                            pack_feature(&feat)?,
                                        ));
                                    }
                                }
                                OsmObj::Way(_) => {
                                    out.has_way = true;
                                }
                                OsmObj::Relation(r)
                                    if matches!(
                                        r.tags.get("type").map(|v| v.as_str()),
                                        Some("multipolygon" | "boundary")
                                    ) =>
                                {
                                    for member in &r.refs {
                                        if let OsmId::Way(id) = member.member {
                                            out.member_ways.push(id.0);
                                        }
                                    }
                                    let class = if profile
                                        .as_ref()
                                        .is_none_or(|pr| pr.selected_relation(&r))
                                    {
                                        areas::class(&r.tags).or_else(|| objects_enabled.then_some(8))
                                    } else {
                                        None
                                    };
                                    out.relations.push((r.id.0, class, pack(&r)?));
                                }
                                _ => {}
                            }
                            Ok(())
                        })();
                        res.map_err(|e| format!("Source references {object_id:?}: {e}"))?;
                    }
                    Ok(out)
                })
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| -> Error { e.into() })?;

            for blk in prepared {
                state.objects += blk.objects;
                if blk.has_way && state.first_way.is_none() {
                    state.first_way = Some(blk.start);
                }
                for (id, pos) in blk.nodes {
                    nodes.push(id, pos, [false; 3])?;
                }
                for obj in &blk.source_objects {
                    insert_packed_object(&db, obj)?;
                }
                if !blk.locations.is_empty() {
                    let mut loc_stmt =
                        db.prepare_cached("INSERT INTO locations VALUES(?,?,?,?,?,?)")?;
                    let mut place_stmt =
                        db.prepare_cached("INSERT INTO places VALUES(?,?,?,?,?)")?;
                    for (id, x, y, cat, kind, json_str, is_place) in &blk.locations {
                        loc_stmt.execute(params![
                            id,
                            x,
                            y,
                            cat.as_deref(),
                            kind.as_deref(),
                            json_str
                        ])?;
                        if *is_place {
                            place_stmt.execute(params![id, x, x, y, y])?;
                        }
                    }
                }
                if !blk.peaks.is_empty() {
                    let mut peak_stmt = db.prepare_cached("INSERT INTO peaks VALUES(?,?)")?;
                    for (id, peak_json, feat) in &blk.peaks {
                        if let Some(pj) = peak_json {
                            peak_stmt.execute(params![id, pj])?;
                        }
                        insert_packed_feature(&db, feat)?;
                    }
                }
                if !blk.member_ways.is_empty() {
                    let mut mem_stmt =
                        db.prepare_cached("INSERT OR IGNORE INTO members(id) VALUES(?)")?;
                    for way_id in blk.member_ways {
                        mem_stmt.execute([way_id])?;
                    }
                }
                if !blk.relations.is_empty() {
                    let mut rel_stmt = db.prepare_cached("INSERT INTO relations VALUES(?,?,?)")?;
                    for (id, class, data) in &blk.relations {
                        rel_stmt.execute(params![id, class, data])?;
                    }
                }
                state.offset = blk.end;
                if progress.due() {
                    state.coordinates = nodes.checkpoint()?;
                    state.commit(&db)?;
                    progress.report(
                        "source-references",
                        &format!(
                            "Source coordinates and relations: {} objects",
                            state.objects
                        ),
                        state.offset,
                        source_bytes,
                        "bytes",
                    );
                }
            }
        }
        state.coordinates = nodes.checkpoint()?;
        state.stage = 1;
        state.offset = state.first_way.unwrap_or(source_bytes);
        state.commit(&db)?;
    }

    if state.stage <= 2 {
        // Also truncate any append made before the last durable coordinate cursor.
        drop(NodeWriter::resume(
            Path::new(&node_path),
            state.coordinates,
        )?);
        let nodes = NodeStore::open(Path::new(&node_path), state.coordinates)?;

        if state.stage == 1 {
            let member_count: u64 =
                db.query_row("SELECT count(*) FROM members", [], |r| r.get(0))?;
            // Keep member way IDs as a sorted Vec<i64> (8 bytes/ID) when bounded so
            // rayon workers avoid per-way SQLite lookups and pack member node lists in parallel.
            let member_set: Option<Vec<i64>> = if member_count <= 25_000_000 {
                let mut stmt = db.prepare("SELECT id FROM members ORDER BY id")?;
                let ids: Vec<i64> = stmt
                    .query_map([], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                Some(ids)
            } else {
                None
            };
            let first = state.first_way.unwrap_or(source_bytes);
            let mut progress = Progress::new(state.offset - first);
            let batch_size = ParallelBlockReader::default_batch_size(progress.limit());
            let mut reader = ParallelBlockReader::open(source, state.offset, batch_size)?;
            progress.report(
                "source-ways",
                "Building source geometry",
                state.offset - first,
                source_bytes - first,
                "bytes",
            );
            loop {
                let batch = reader.next_batch()?;
                if batch.is_empty() {
                    break;
                }
                let prepared: Vec<Stage1Block> = batch
                    .into_par_iter()
                    .map(|(_start, end, block)| -> Result<Stage1Block, String> {
                        let mut out = Stage1Block {
                            end,
                            ways: 0,
                            skipped_ways: 0,
                            input_points: 0,
                            stored_points: 0,
                            omitted_overview: 0,
                            member_updates: Vec::new(),
                            member_candidates: Vec::new(),
                            source_objects: Vec::new(),
                            features: Vec::new(),
                        };
                        for way in blocks::ways(&block) {
                            out.ways += 1;
                            let res = (|| -> Result<(), Error> {
                                if let Some(ids) = member_set.as_ref() {
                                    if ids.binary_search(&way.id.0).is_ok() {
                                        out.member_updates.push((way.id.0, pack(&way.nodes)?));
                                    }
                                } else {
                                    out.member_candidates.push((way.id.0, way.nodes.clone()));
                                }
                                let display_class = if profile
                                    .as_ref()
                                    .is_none_or(|pr| pr.selected_way(&way))
                                {
                                    display::way_class(&way)
                                } else {
                                    None
                                };
                                // Resolve node coordinates at most ONCE per way even when
                                // both ATLAS_SOURCE_OBJECTS=1 and display features are active.
                                if objects_enabled || display_class.is_some() {
                                    let coords: Option<Vec<[f64; 2]>> = way
                                        .nodes
                                        .iter()
                                        .map(|id| nodes.get(id).map(|n| n.0))
                                        .collect();
                                    if objects_enabled {
                                        out.source_objects.push(pack_object(
                                            &objects::way_with_coords(&way, coords.as_deref()),
                                        )?);
                                    }
                                    if let Some(cp) = display_class {
                                        match display::way_feature_with_coords(
                                            &way,
                                            cp,
                                            coords.as_deref(),
                                        ) {
                                            Ok(Some(f)) => {
                                                if let Some(pr) = profile.as_ref() {
                                                    out.input_points += crate::world::points(
                                                        &f["geometry"]["coordinates"],
                                                    );
                                                    if let Some(reduced) = pr.reduce(&f)? {
                                                        out.stored_points += crate::world::points(
                                                            &reduced["geometry"]["coordinates"],
                                                        );
                                                        out.features.push(pack_feature(&reduced)?);
                                                    } else {
                                                        out.omitted_overview += 1;
                                                    }
                                                } else {
                                                    out.features.push(pack_feature(&f)?);
                                                }
                                            }
                                            Ok(None) => {}
                                            Err(()) => out.skipped_ways += 1,
                                        }
                                    }
                                }
                                Ok(())
                            })();
                            res.map_err(|e| format!("Source geometry way {}: {e}", way.id.0))?;
                        }
                        Ok(out)
                    })
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| -> Error { e.into() })?;

                for blk in prepared {
                    state.ways += blk.ways;
                    state.skipped_ways += blk.skipped_ways;
                    state.input_points += blk.input_points;
                    state.stored_points += blk.stored_points;
                    state.omitted_overview += blk.omitted_overview;
                    if !blk.member_updates.is_empty() {
                        let mut stmt =
                            db.prepare_cached("UPDATE members SET data=? WHERE id=?")?;
                        for (id, data) in &blk.member_updates {
                            stmt.execute(params![data, id])?;
                        }
                    }
                    if !blk.member_candidates.is_empty() {
                        let mut exists_stmt = db
                            .prepare_cached("SELECT EXISTS(SELECT 1 FROM members WHERE id=?)")?;
                        let mut upd_stmt =
                            db.prepare_cached("UPDATE members SET data=? WHERE id=?")?;
                        for (id, node_ids) in &blk.member_candidates {
                            let is_member: bool = exists_stmt.query_row([id], |r| r.get(0))?;
                            if is_member {
                                upd_stmt.execute(params![pack(node_ids)?, id])?;
                            }
                        }
                    }
                    for obj in &blk.source_objects {
                        insert_packed_object(&db, obj)?;
                    }
                    for feat in &blk.features {
                        insert_packed_feature(&db, feat)?;
                    }
                    state.offset = blk.end;
                    if progress.due() {
                        state.commit(&db)?;
                        progress.report(
                            "source-ways",
                            &format!("Source geometry: {} ways", state.ways),
                            state.offset - first,
                            source_bytes - first,
                            "bytes",
                        );
                    }
                }
            }
            state.stage = 2;
            state.commit(&db)?;
        }

        let total: u64 = db.query_row(
            "SELECT count(*) FROM relations WHERE class IS NOT NULL",
            [],
            |r| r.get(0),
        )?;
        let mut progress = Progress::new(state.relations);
        progress.report(
            "source-areas",
            "Assembling source multipolygons",
            state.relations,
            total,
            "objects",
        );
        loop {
            let batch_ids: Vec<i64> = {
                let mut stmt = db.prepare_cached(
                    "SELECT id FROM relations WHERE id>? AND class IS NOT NULL ORDER BY id LIMIT 256",
                )?;
                let rows = stmt
                    .query_map([state.last_relation], |r| r.get(0))?
                    .collect::<Result<Vec<i64>, _>>()?;
                rows
            };
            if batch_ids.is_empty() {
                break;
            }
            for id in batch_ids {
                state.last_relation = id;
                state.relations += 1;
                let result = (|| -> Result<(), Error> {
                    let mut relations = HashMap::new();
                    load_relations(&db, RelationId(id), 0, &mut relations, &mut 0)?;
                    let root = relations.get(&RelationId(id)).ok_or("Missing area root")?;
                    let class = areas::class(&root.tags).unwrap_or(8);
                    let object = objects_enabled.then(|| objects::relation(root));
                    let boundary_refs = areas::place_members(root);
                    let relation = match areas::flatten(root, &relations) {
                        Ok(r) => r,
                        Err(_) => {
                            if let Some(mut v) = object {
                                v["geometryStatus"] = json!("incomplete-area");
                                put_object(&db, &v)?;
                            }
                            state.skipped += 1;
                            return Ok(());
                        }
                    };
                    drop(relations);
                    let mut members: HashMap<WayId, Vec<NodeId>> = HashMap::new();
                    let mut points = 0usize;
                    for r in &relation.refs {
                        if let OsmId::Way(way_id) = r.member {
                            let data: Option<Vec<u8>> = db
                                .prepare_cached("SELECT data FROM members WHERE id=?")?
                                .query_row([way_id.0], |r| r.get(0))
                                .optional()?
                                .flatten();
                            if let Some(data) = data {
                                let ids: Vec<NodeId> = unpack(&data)?;
                                points += ids.len();
                                if points > 3000000 {
                                    return Err(
                                        "Area relation exceeds 3 million member points".into(),
                                    );
                                }
                                members.insert(way_id, ids);
                            }
                        }
                    }
                    match areas::assemble(&relation, &members, &|id| nodes.get(id).map(|n| n.0)) {
                        Ok(coordinates) => {
                            if let Some(mut v) = object {
                                v["geometry"] =
                                    json!({"type":"MultiPolygon","coordinates":coordinates});
                                v["geometryStatus"] = json!("complete");
                                put_object(&db, &v)?;
                            }
                            for r in &relation.refs {
                                if r.role == "outer" || r.role.is_empty() {
                                    if let OsmId::Way(way_id) = r.member {
                                        db.prepare_cached("INSERT INTO outer_classes VALUES(?,?) ON CONFLICT(id) DO UPDATE SET class=excluded.class")?
                                            .execute(params![format!("way/{}", way_id.0), class])?;
                                    }
                                }
                            }
                            let tags: serde_json::Map<String, Value> = relation
                                .tags
                                .iter()
                                .map(|(k, v)| (k.to_string(), json!(v.as_str())))
                                .collect();
                            let rel_id = format!("relation/{id}");
                            let til3_meta = til3::classify_osm_tags(
                                class,
                                true,
                                &rel_id,
                                relation.tags.get("name").map(|v| v.as_str()),
                                None,
                                &relation.tags,
                            );
                            store_feature(
                                &db,
                                &json!({
                                    "type": "Feature",
                                    "geometry": {"type": "MultiPolygon", "coordinates": coordinates},
                                    "properties": {
                                        "id": rel_id,
                                        "class": class,
                                        "boundaryRefs": boundary_refs,
                                        "name": relation.tags.get("name").map(|v| v.as_str()).unwrap_or(""),
                                        "tags": tags,
                                        "til3": til3_meta
                                    }
                                }),
                                profile.as_ref(),
                                &mut state,
                            )?;
                            state.assembled += 1;
                        }
                        Err(_) => {
                            if let Some(mut v) = object {
                                v["geometryStatus"] = json!("incomplete-area");
                                put_object(&db, &v)?;
                            }
                            state.skipped += 1;
                        }
                    }
                    Ok(())
                })();
                result.map_err(|e| format!("Source area relation {id}: {e}"))?;
                if progress.due() {
                    state.commit(&db)?;
                    progress.report(
                        "source-areas",
                        &format!(
                            "Source areas: {} assembled, {} skipped",
                            state.assembled, state.skipped
                        ),
                        state.relations,
                        total,
                        "objects",
                    );
                }
            }
        }

        if objects_enabled {
            loop {
                let batch_rows: Vec<(i64, Vec<u8>)> = {
                    let mut stmt = db.prepare_cached(
                        "SELECT rowid,data FROM source_objects WHERE rowid>? AND id LIKE 'relation/%' ORDER BY rowid LIMIT 256",
                    )?;
                    let rows = stmt
                        .query_map([state.last_object_relation], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect::<Result<Vec<(i64, Vec<u8>)>, _>>()?;
                    rows
                };
                if batch_rows.is_empty() {
                    break;
                }
                for (ordinal, data) in batch_rows {
                    let mut v: Value = unpack(&data)?;
                    let mut members = v["members"].as_array().cloned().unwrap_or_default();
                    let mut unavailable = Vec::new();
                    for m in &mut members {
                        let id = m["id"].as_str().unwrap().to_owned();
                        if let Some(n) = id.strip_prefix("node/") {
                            if let Some(node) = nodes.get(&NodeId(n.parse()?)) {
                                m["coordinates"] = json!(node.0);
                            } else {
                                unavailable.push(id);
                            }
                        } else {
                            let exists: bool = db
                                .prepare_cached(
                                    "SELECT EXISTS(SELECT 1 FROM source_objects WHERE id=?)",
                                )?
                                .query_row([&id], |r| r.get(0))?;
                            if !exists {
                                unavailable.push(id);
                            }
                        }
                    }
                    v["members"] = json!(members);
                    v["unavailableMembers"] = json!(unavailable);
                    // UPDATE preserves rowid for the durable progress cursor.
                    db.prepare_cached("UPDATE source_objects SET data=? WHERE rowid=?")?
                        .execute(params![pack(&v)?, ordinal])?;
                    state.last_object_relation = ordinal;
                    if progress.due() {
                        state.commit(&db)?;
                        progress.report(
                            "source-relationships",
                            "Checking retained relation members",
                            ordinal as u64,
                            0,
                            "objects",
                        );
                    }
                }
            }
        }
        state.stage = 3;
        state.commit(&db)?;
    }

    // Coordinates and fence sidecar are no longer needed once area assembly has committed.
    if Path::new(&node_path).exists() {
        std::fs::remove_file(&node_path)?;
    }
    let fpath = fence_path(Path::new(&node_path));
    if fpath.exists() {
        std::fs::remove_file(&fpath)?;
    }

    if state.stage == 3 {
        let remaining: u64 =
            db.query_row("SELECT count(*) FROM outer_classes", [], |r| r.get(0))?;
        let total = state.pruned + remaining;
        let mut progress = Progress::new(state.pruned);
        loop {
            let ids: Vec<String> = db
                .prepare_cached("SELECT id FROM outer_classes ORDER BY id LIMIT 10000")?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            let Some(last) = ids.last() else {
                break;
            };
            {
                let mut del_feat = db.prepare_cached(
                    "DELETE FROM features WHERE id=?1 AND class=(SELECT class FROM outer_classes WHERE id=?1)",
                )?;
                for id in &ids {
                    del_feat.execute([id])?;
                }
            }
            db.prepare_cached("DELETE FROM outer_classes WHERE id<=?")?
                .execute([last])?;
            state.pruned += ids.len() as u64;
            state.commit(&db)?;
            progress.report(
                "source-pruning",
                "Removing duplicate outer geometries",
                state.pruned,
                total,
                "objects",
            );
        }
        state.stage = 4;
        state.commit(&db)?;
    }

    let mut progress = Progress::new(0);
    let steps = [
        (
            "Removing temporary source relations",
            "DROP TABLE outer_classes; DROP TABLE members; DROP TABLE relations;",
        ),
        (
            "Indexing source geometry cells",
            "CREATE INDEX IF NOT EXISTS feature_cells ON features(cell); CREATE INDEX IF NOT EXISTS feature_classes ON features(class); CREATE INDEX IF NOT EXISTS source_object_cells ON source_objects(cell)",
        ),
    ];
    while state.stage < 6 {
        let (message, sql) = steps[state.stage - 4];
        progress.report(
            "source-finalization",
            message,
            (state.stage - 4) as u64,
            2,
            "blocks",
        );
        db.execute_batch(sql)
            .map_err(|e| format!("{message}: {e}"))?;
        state.stage += 1;
        state.commit(&db)?;
    }
    if state.stage == 6 {
        progress.report(
            "source-validation",
            "Checking source database integrity",
            0,
            0,
            "blocks",
        );
        let check: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
        if check != "ok" {
            return Err(format!("Source database integrity check failed: {check}").into());
        }
        let stats = json!({
            "schema": "atlas-source-sqlite-v5",
            "blobCodec": "zstd",
            "coordinates": state.coordinates,
            "skippedWays": state.skipped_ways,
            "assembledRelations": state.assembled,
            "skippedRelations": state.skipped,
            "worldProfile": profile,
            "inputPoints": state.input_points,
            "storedPoints": state.stored_points,
            "omittedOverviewFeatures": state.omitted_overview
        });
        db.execute(
            "INSERT INTO metadata VALUES('stats',?)",
            [stats.to_string()],
        )?;
        state.stage = 7;
        state.commit(&db)?;
        eprintln!("Source store complete: {stats}");
    }
    db.execute_batch("COMMIT; PRAGMA wal_checkpoint(TRUNCATE);")?;
    if profile.is_some() {
        progress.report(
            "source-compaction",
            "Reclaiming compact world preparation scratch pages",
            0,
            0,
            "bytes",
        );
        db.execute_batch("PRAGMA incremental_vacuum;")?;
    }
    // Fold WAL back into a single self-contained file for read-only consumers.
    db.execute_batch("PRAGMA journal_mode=DELETE;")?;
    drop(db);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_transaction_preserves_committed_source_geometry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.sqlite");
        let db = create_store(path.to_str().unwrap(), false).unwrap();
        db.execute_batch("PRAGMA cache_size=4").unwrap();
        for i in 0..1000 {
            db.execute(
                "INSERT INTO features VALUES(?,1,zeroblob(1200),0)",
                [format!("saved/{i}")],
            )
            .unwrap();
        }
        db.execute_batch("COMMIT; BEGIN IMMEDIATE").unwrap();
        // Force dirty pages to spill, then drop an unfinished transaction as on a failure.
        for i in 0..1000 {
            db.execute(
                "UPDATE features SET data=zeroblob(12000),class=2 WHERE id=?",
                [format!("saved/{i}")],
            )
            .unwrap();
        }
        drop(db);
        let db = Connection::open(path).unwrap();
        let check: String = db
            .query_row("PRAGMA quick_check(1)", [], |r| r.get(0))
            .unwrap();
        assert_eq!(check, "ok");
        let count: i64 = db
            .query_row(
                "SELECT count(*) FROM features WHERE class=1 AND length(data)=1200",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1000, "uncommitted geometry must be rolled back");
    }

    #[test]
    fn pack_verifies_zstd_crc_detects_bit_flip_and_reads_legacy_gzip() {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;
        let payload = json!({
            "id": "way/472281608",
            "coords": [[15.0690731, 48.5247527], [15.069266, 48.5248]],
            "tags": { "landuse": "meadow" }
        });
        let raw = serde_json::to_vec(&payload).unwrap();
        let mut crc = Crc::new();
        crc.update(&raw);
        let packed = pack(&payload).unwrap();
        assert!(til3::is_zstd(&packed));
        assert!(verify_zstd_blob(&packed, crc.sum(), raw.len()));
        let decoded: Value = unpack(&packed).unwrap();
        assert_eq!(decoded, payload);
        let mut corrupted = packed.clone();
        let last = corrupted.len() - 1;
        corrupted[last] ^= 0x01;
        assert!(!verify_zstd_blob(&corrupted, crc.sum(), raw.len()));

        // Legacy gzip blobs remain transparently readable via unpack()
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(&raw).unwrap();
        let gz_bytes = gz.finish().unwrap();
        assert!(til3::is_gzip(&gz_bytes));
        let decoded_gz: Value = unpack(&gz_bytes).unwrap();
        assert_eq!(decoded_gz, payload);
    }
}
