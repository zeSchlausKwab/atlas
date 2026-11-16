//! Select roots before resolving geometry. Relation dependency closure follows
//! geometric members only: country `subarea` links must not pull in every town.
use crate::{graph_checkpoint::next_block, world::WorldProfile};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use osmpbfreader::{blocks, OsmId, OsmObj, Relation};
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    fs::File,
    io::{BufWriter, Seek, Write},
    time::Instant,
};
type Error = Box<dyn std::error::Error>;
fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
pub fn select(input: &str, directory: &str, value: &str) -> Result<(), Error> {
    let profile = WorldProfile::parse(value)?;
    let scratch = tempfile::NamedTempFile::new_in(directory)?;
    let db = Connection::open(scratch.path())?;
    db.execute_batch("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-16384; PRAGMA temp_store=FILE;
      CREATE TABLE relations(id INTEGER PRIMARY KEY, data BLOB); CREATE TABLE wanted(id INTEGER PRIMARY KEY, done INTEGER DEFAULT 0); CREATE INDEX pending ON wanted(id) WHERE done=0; BEGIN;")?;
    let mut ids = BufWriter::new(File::create(format!("{directory}/roots.ids"))?);
    let mut reader = File::open(input)?;
    let size = reader.metadata()?.len();
    let mut progress = SelectionProgress::new();
    let mut selected = 0_u64;
    while let Some(block) = next_block(&mut reader)? {
        for object in blocks::iter(&block) {
            if let OsmObj::Relation(r) = &object {
                // Store skeletons, never coordinates or resolved feature geometry.
                let mut skeleton = r.clone();
                skeleton.refs.retain(|m| geometry_member(m));
                let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
                serde_json::to_writer(&mut encoder, &skeleton)?;
                db.prepare_cached("INSERT INTO relations VALUES(?,?)")?
                    .execute(params![r.id.0, encoder.finish()?])?;
            }
            if profile.selected(&object) {
                selected += 1;
                match object.id() {
                    OsmId::Node(id) => writeln!(ids, "n{}", id.0)?,
                    OsmId::Way(id) => writeln!(ids, "w{}", id.0)?,
                    OsmId::Relation(id) => {
                        db.prepare_cached("INSERT OR IGNORE INTO wanted(id) VALUES(?)")?
                            .execute([id.0])?;
                    }
                }
            }
        }
        if progress.due() {
            db.execute_batch("COMMIT; BEGIN;")?;
            progress.report(
                "world-selection",
                &format!("Selecting compact world objects: {selected} roots"),
                reader.stream_position()?,
                size,
                "bytes",
            );
        }
    }
    db.execute_batch("COMMIT;")?;
    progress.report(
        "world-selection",
        &format!("Selected {selected} compact world roots"),
        size,
        size,
        "bytes",
    );
    let mut relations = BufWriter::new(File::create(format!("{directory}/relations.osm"))?);
    writeln!(
        relations,
        "<osm version=\"0.6\" generator=\"Atlas compact world\">"
    )?;
    let mut expanded = 0_u64;
    let mut progress = SelectionProgress::new();
    db.execute_batch("BEGIN;")?;
    while let Some(id) = db
        .query_row("SELECT id FROM wanted WHERE done=0 LIMIT 1", [], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?
    {
        let data: Vec<u8> = db
            .query_row("SELECT data FROM relations WHERE id=?", [id], |r| r.get(0))
            .map_err(|e| format!("Missing world geometry relation {id}: {e}"))?;
        let r: Relation = serde_json::from_reader(GzDecoder::new(&data[..]))?;
        writeln!(relations, "<relation id=\"{}\">", r.id.0)?;
        for member in r.refs {
            let geometry = matches!(member.role.as_str(), "outer" | "inner" | "");
            let place = matches!(member.role.as_str(), "label" | "admin_centre");
            match member.member {
                OsmId::Way(w) if geometry => {
                    writeln!(ids, "w{}", w.0)?;
                    writeln!(
                        relations,
                        "<member type=\"way\" ref=\"{}\" role=\"{}\"/>",
                        w.0,
                        xml(&member.role)
                    )?;
                }
                OsmId::Relation(child) if geometry => {
                    db.execute("INSERT OR IGNORE INTO wanted(id) VALUES(?)", [child.0])?;
                    writeln!(
                        relations,
                        "<member type=\"relation\" ref=\"{}\" role=\"{}\"/>",
                        child.0,
                        xml(&member.role)
                    )?;
                }
                OsmId::Node(n) if place => {
                    writeln!(ids, "n{}", n.0)?;
                    writeln!(
                        relations,
                        "<member type=\"node\" ref=\"{}\" role=\"{}\"/>",
                        n.0,
                        xml(&member.role)
                    )?;
                }
                _ => {}
            }
        }
        for (k, v) in r.tags.iter() {
            writeln!(relations, "<tag k=\"{}\" v=\"{}\"/>", xml(k), xml(v))?;
        }
        writeln!(relations, "</relation>")?;
        db.execute("UPDATE wanted SET done=1 WHERE id=?", [id])?;
        expanded += 1;
        if progress.due() {
            db.execute_batch("COMMIT; BEGIN;")?;
            progress.report(
                "world-relations",
                "Resolving selected administrative and water relations",
                expanded,
                0,
                "objects",
            );
        }
    }
    db.execute_batch("COMMIT;")?;
    writeln!(relations, "</osm>")?;
    relations.flush()?;
    ids.flush()?;
    Ok(())
}

fn geometry_member(m: &osmpbfreader::Ref) -> bool {
    match m.member {
        OsmId::Way(_) | OsmId::Relation(_) => matches!(m.role.as_str(), "outer" | "inner" | ""),
        OsmId::Node(_) => matches!(m.role.as_str(), "label" | "admin_centre"),
    }
}

// Selection restarts after interruption; these updates must not claim a durable
// native checkpoint. The shared-store receipt is the publication boundary.
struct SelectionProgress {
    start: Instant,
    last: Instant,
    blocks: usize,
}
impl SelectionProgress {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            last: Instant::now(),
            blocks: 0,
        }
    }
    fn due(&mut self) -> bool {
        self.blocks += 1;
        if self.blocks < 128 && self.last.elapsed().as_secs() < 5 {
            return false;
        }
        self.blocks = 0;
        self.last = Instant::now();
        true
    }
    fn report(&self, stage: &str, message: &str, completed: u64, total: u64, unit: &str) {
        let elapsed = self.start.elapsed().as_secs_f64();
        let eta = (elapsed >= 5. && completed > 0 && total > completed)
            .then(|| (total - completed) as f64 * elapsed / completed as f64);
        eprintln!(
            "ATLAS_PROGRESS {}",
            serde_json::json!({"stage":stage,"message":message,"completed":completed,"total":total,"unit":unit,"elapsedSeconds":elapsed,"etaSeconds":eta})
        );
    }
}
