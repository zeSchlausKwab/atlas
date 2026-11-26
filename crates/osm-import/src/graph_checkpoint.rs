//! Durable blob-boundary cursors and parallel PBF blob decoding.
//! Data is flushed before the matching SQLite commit.
use osmpbfreader::{osmformat::PrimitiveBlock, primitive_block_from_blob, OsmPbfReader};
use rayon::prelude::*;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom},
    rc::Rc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub type Error = Box<dyn std::error::Error>;

#[derive(Default, Serialize, Deserialize)]
pub struct State {
    pub identity: String,
    pub stage: usize,
    pub offset: u64,
    pub max_node: i64,
    pub first_way: Option<u64>,
    pub node_end: u64,
    pub totals: [u64; 3],
    pub unsupported: [u64; 3],
    pub coordinates: usize,
    pub ids: [u64; 3],
    pub skipped: [u64; 3],
    pub ways: u64,
    pub counts: [[u64; 4]; 3],
}

impl State {
    pub fn open(db: &Connection, source: &str) -> Result<Self, Error> {
        let meta = std::fs::metadata(source)?;
        let identity = serde_json::to_string(&(
            if std::env::var("ATLAS_ROUTING_IDS").as_deref() == Ok("osm-way-segment-v1") {
                5
            } else {
                4
            },
            std::fs::canonicalize(source)?,
            meta.len(),
            meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos(),
            std::env::var("ATLAS_GRAPH_SOURCE_HASH").unwrap_or_default(),
        ))?;
        let old: Option<String> = db
            .query_row("SELECT state FROM checkpoint WHERE id=1", [], |r| r.get(0))
            .optional()?;
        if let Some(old) = old {
            let state: Self = serde_json::from_str(&old)?;
            if state.identity != identity {
                return Err("Graph checkpoint belongs to a different source or compiler".into());
            }
            Ok(state)
        } else {
            Ok(Self {
                identity,
                ..Self::default()
            })
        }
    }
    pub fn commit(&self, db: &Connection) -> Result<(), Error> {
        db.prepare_cached("INSERT OR REPLACE INTO checkpoint VALUES(1,?)")?
            .execute([serde_json::to_string(self)?])?;
        db.execute_batch("COMMIT; BEGIN IMMEDIATE;")?;
        Ok(())
    }
}

struct CountingReader<R> {
    inner: R,
    pos: Rc<Cell<u64>>,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.pos.set(self.pos.get() + n as u64);
        Ok(n)
    }
}

/// Reads compressed PBF blob frames sequentially while decompressing and decoding
/// PrimitiveBlocks across CPU cores with rayon, yielding blocks in exact file order
/// with exact `[start, end)` byte offsets for durable checkpoints.
pub struct ParallelBlockReader {
    reader: OsmPbfReader<CountingReader<BufReader<File>>>,
    pos: Rc<Cell<u64>>,
    stop_at: Option<u64>,
    batch_size: usize,
}

impl ParallelBlockReader {
    pub fn open(source: &str, offset: u64, batch_size: usize) -> Result<Self, Error> {
        Self::open_bounded(source, offset, None, batch_size)
    }

    pub fn open_bounded(
        source: &str,
        offset: u64,
        stop_at: Option<u64>,
        batch_size: usize,
    ) -> Result<Self, Error> {
        let mut file = File::open(source)?;
        file.seek(SeekFrom::Start(offset))?;
        let pos = Rc::new(Cell::new(offset));
        let counting = CountingReader {
            inner: BufReader::with_capacity(256 * 1024, file),
            pos: Rc::clone(&pos),
        };
        Ok(Self {
            reader: OsmPbfReader::new(counting),
            pos,
            stop_at,
            batch_size: batch_size.max(1),
        })
    }

    pub fn default_batch_size(max_limit: usize) -> usize {
        (rayon::current_num_threads() * 4)
            .clamp(8, 64)
            .min(max_limit.max(1))
    }

    pub fn next_batch(&mut self) -> Result<Vec<(u64, u64, PrimitiveBlock)>, Error> {
        let mut raw = Vec::with_capacity(self.batch_size);
        while raw.len() < self.batch_size {
            let start = self.pos.get();
            if self.stop_at.is_some_and(|end| start >= end) {
                break;
            }
            let Some(blob) = self.reader.blobs().next().transpose()? else {
                break;
            };
            let end = self.pos.get();
            raw.push((start, end, blob));
        }
        if raw.is_empty() {
            return Ok(Vec::new());
        }
        if raw.len() == 1 {
            let (start, end, blob) = raw.pop().unwrap();
            let block = primitive_block_from_blob(&blob)?;
            return Ok(vec![(start, end, block)]);
        }
        raw.into_par_iter()
            .map(|(start, end, blob)| {
                primitive_block_from_blob(&blob)
                    .map(|block| (start, end, block))
                    .map_err(|e| e.to_string())
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| -> Error { e.into() })
    }
}

pub struct Progress {
    start: Instant,
    saved: Instant,
    blocks: usize,
    initial: u64,
    limit: usize,
}

impl Progress {
    pub fn new(initial: u64) -> Self {
        let limit = std::env::var("ATLAS_GRAPH_CHECKPOINT_BLOBS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(128)
            .max(1);
        Self {
            start: Instant::now(),
            saved: Instant::now(),
            blocks: 0,
            initial,
            limit,
        }
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    pub fn due(&mut self) -> bool {
        self.blocks += 1;
        self.blocks >= self.limit || self.saved.elapsed().as_secs() >= 5
    }

    pub fn report(
        &mut self,
        stage: &str,
        message: &str,
        completed: u64,
        total: u64,
        unit: &str,
        stage_index: usize,
    ) {
        self.saved = Instant::now();
        self.blocks = 0;
        let elapsed = self.start.elapsed().as_secs_f64();
        let rate = completed.saturating_sub(self.initial) as f64 / elapsed.max(0.001);
        let eta = if elapsed >= 5. && rate > 0. && completed < total {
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
                "stageIndex": stage_index,
                "stageCount": 4,
                "elapsedSeconds": elapsed,
                "etaSeconds": eta,
                "rate": rate,
                "checkpointAt": SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
            })
        );
    }
}
