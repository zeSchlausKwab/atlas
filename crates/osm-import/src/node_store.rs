//! Page-aligned coordinates with a small resident fence index. Each lookup touches one data page.
use memmap2::Mmap;
use osmpbfreader::NodeId;
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const WIDTH: usize = 17;
const PAGE: usize = 4096;
const ROWS: usize = PAGE / WIDTH;
const FENCE_MAGIC: &[u8; 8] = b"ATNF0001";
const FENCE_HEADER: usize = 16;

fn offset(row: usize) -> usize {
    row / ROWS * PAGE + row % ROWS * WIDTH
}

fn fence_count(count: usize) -> usize {
    count.div_ceil(ROWS)
}

pub fn fence_path(path: &Path) -> PathBuf {
    let mut name: OsString = path.as_os_str().to_os_string();
    name.push(".fences");
    PathBuf::from(name)
}

fn write_fence_header(file: &mut File) -> io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    file.write_all(FENCE_MAGIC)?;
    file.write_all(&(ROWS as u64).to_le_bytes())?;
    Ok(())
}

fn read_fence_key_from_data(file: &mut File, row: usize) -> io::Result<i64> {
    file.seek(SeekFrom::Start(offset(row) as u64))?;
    let mut bytes = [0u8; 8];
    file.read_exact(&mut bytes)?;
    Ok(i64::from_le_bytes(bytes))
}

fn open_or_rebuild_fence_writer(
    path: &Path,
    data_file: &mut File,
    count: usize,
) -> io::Result<BufWriter<File>> {
    let fpath = fence_path(path);
    let expected = fence_count(count);
    let expected_bytes = (FENCE_HEADER + expected * 8) as u64;

    let mut ffile = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&fpath)?;

    let mut valid = false;
    if ffile.metadata()?.len() >= expected_bytes {
        let mut header = [0u8; FENCE_HEADER];
        ffile.seek(SeekFrom::Start(0))?;
        if ffile.read_exact(&mut header).is_ok()
            && &header[..8] == FENCE_MAGIC
            && u64::from_le_bytes(header[8..16].try_into().unwrap()) == ROWS as u64
        {
            if expected == 0 {
                valid = true;
            } else {
                let mut first = [0u8; 8];
                let mut last = [0u8; 8];
                let ok_first = ffile.read_exact(&mut first).is_ok();
                let ok_last = ffile
                    .seek(SeekFrom::Start((FENCE_HEADER + (expected - 1) * 8) as u64))
                    .and_then(|_| ffile.read_exact(&mut last))
                    .is_ok();
                if ok_first && ok_last {
                    let data_first = read_fence_key_from_data(data_file, 0)?;
                    let data_last = read_fence_key_from_data(data_file, (expected - 1) * ROWS)?;
                    valid = i64::from_le_bytes(first) == data_first
                        && i64::from_le_bytes(last) == data_last;
                }
            }
        }
    }

    if valid {
        ffile.set_len(expected_bytes)?;
        ffile.seek(SeekFrom::End(0))?;
        Ok(BufWriter::new(ffile))
    } else {
        ffile.set_len(0)?;
        write_fence_header(&mut ffile)?;
        let mut writer = BufWriter::new(ffile);
        for page in 0..expected {
            let key = read_fence_key_from_data(data_file, page * ROWS)?;
            writer.write_all(&key.to_le_bytes())?;
        }
        writer.flush()?;
        Ok(writer)
    }
}

fn read_fences_from_sidecar(path: &Path, count: usize, map: &Mmap) -> Option<Vec<i64>> {
    let expected = fence_count(count);
    let expected_bytes = (FENCE_HEADER + expected * 8) as u64;
    let mut file = File::open(path).ok()?;
    if file.metadata().ok()?.len() != expected_bytes {
        return None;
    }
    let mut header = [0u8; FENCE_HEADER];
    file.read_exact(&mut header).ok()?;
    if &header[..8] != FENCE_MAGIC
        || u64::from_le_bytes(header[8..16].try_into().unwrap()) != ROWS as u64
    {
        return None;
    }
    let mut raw = vec![0u8; expected * 8];
    file.read_exact(&mut raw).ok()?;
    let fences: Vec<i64> = raw
        .chunks_exact(8)
        .map(|chunk| i64::from_le_bytes(chunk.try_into().unwrap()))
        .collect();
    if expected > 0 {
        let first_key = i64::from_le_bytes(map[0..8].try_into().unwrap());
        let last_off = offset((expected - 1) * ROWS);
        let last_key = i64::from_le_bytes(map[last_off..last_off + 8].try_into().unwrap());
        if fences[0] != first_key || fences[expected - 1] != last_key {
            return None;
        }
    }
    Some(fences)
}

pub struct NodeWriter {
    file: BufWriter<File>,
    fence_file: Option<BufWriter<File>>,
    fence_path: Option<PathBuf>,
    fences: Vec<i64>,
    last: Option<i64>,
    count: usize,
}

#[cfg(test)]
thread_local! {
    static LOOKUP_PAGES: std::cell::RefCell<std::collections::BTreeSet<usize>> = Default::default();
}

pub struct NodeStore {
    map: Option<Mmap>,
    count: usize,
    fences: Vec<i64>,
    #[cfg(test)]
    fences_loaded_from_sidecar: bool,
}

impl NodeWriter {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            file: BufWriter::new(tempfile::tempfile()?),
            fence_file: None,
            fence_path: None,
            fences: Vec::new(),
            last: None,
            count: 0,
        })
    }

    /// Restore only committed records; an interrupted append is discarded.
    pub fn resume(path: &Path, count: usize) -> io::Result<Self> {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        if file.metadata()?.len() < offset(count) as u64 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Coordinate checkpoint is truncated",
            ));
        }
        file.set_len(offset(count) as u64)?;
        let last = if count == 0 {
            None
        } else {
            file.seek(SeekFrom::Start(offset(count - 1) as u64))?;
            let mut bytes = [0; 8];
            file.read_exact(&mut bytes)?;
            Some(i64::from_le_bytes(bytes))
        };
        let fence_file = open_or_rebuild_fence_writer(path, &mut file, count)?;
        file.seek(SeekFrom::End(0))?;
        Ok(Self {
            file: BufWriter::new(file),
            fence_file: Some(fence_file),
            fence_path: Some(fence_path(path)),
            fences: Vec::new(),
            count,
            last,
        })
    }

    pub fn checkpoint(&mut self) -> io::Result<usize> {
        self.file.flush()?;
        self.file.get_ref().sync_all()?;
        if let Some(ff) = &mut self.fence_file {
            ff.flush()?;
            ff.get_ref().sync_all()?;
        }
        Ok(self.count)
    }

    pub fn push(&mut self, id: NodeId, position: [i32; 2], blocked: [bool; 3]) -> io::Result<()> {
        if self.last.is_some_and(|last| id.0 <= last) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "PBF nodes must have unique, ascending IDs; run osmium sort first",
            ));
        }
        if self.count % ROWS == 0 {
            if let Some(ff) = &mut self.fence_file {
                ff.write_all(&id.0.to_le_bytes())?;
            } else {
                self.fences.push(id.0);
            }
        }
        let mut record = [0u8; WIDTH];
        record[..8].copy_from_slice(&id.0.to_le_bytes());
        record[8..12].copy_from_slice(&position[0].to_le_bytes());
        record[12..16].copy_from_slice(&position[1].to_le_bytes());
        record[16] = blocked
            .iter()
            .enumerate()
            .fold(0, |bits, (i, b)| bits | (u8::from(*b) << i));
        self.file.write_all(&record)?;
        self.last = Some(id.0);
        self.count += 1;
        if self.count % ROWS == 0 {
            self.file.write_all(&[0; PAGE - ROWS * WIDTH])?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<NodeStore> {
        self.file.flush()?;
        if let Some(ff) = &mut self.fence_file {
            ff.flush()?;
            NodeStore::from_file(self.file.get_ref(), self.count, self.fence_path.as_deref(), None)
        } else {
            NodeStore::from_file(self.file.get_ref(), self.count, None, Some(self.fences))
        }
    }
}

impl NodeStore {
    pub fn open(path: &Path, count: usize) -> io::Result<Self> {
        let fpath = fence_path(path);
        Self::from_file(&File::open(path)?, count, Some(&fpath), None)
    }

    fn from_file(
        file: &File,
        count: usize,
        sidecar: Option<&Path>,
        precomputed_fences: Option<Vec<i64>>,
    ) -> io::Result<Self> {
        if file.metadata()?.len() != offset(count) as u64 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Coordinate checkpoint size mismatch",
            ));
        }
        // SAFETY: private compiler workspace; the writer is finished before mapping.
        // Callers must hold the workspace exclusively and never mutate a live mapping.
        let map = if count == 0 {
            None
        } else {
            Some(unsafe { Mmap::map(file)? })
        };
        #[cfg(test)]
        let mut fences_loaded_from_sidecar = false;
        let fences = if let Some(f) = precomputed_fences {
            f
        } else if let Some(m) = map.as_ref() {
            if let Some(loaded) = sidecar.and_then(|p| read_fences_from_sidecar(p, count, m)) {
                #[cfg(test)]
                {
                    fences_loaded_from_sidecar = true;
                }
                loaded
            } else {
                (0..count)
                    .step_by(ROWS)
                    .map(|i| i64::from_le_bytes(m[offset(i)..offset(i) + 8].try_into().unwrap()))
                    .collect()
            }
        } else {
            Vec::new()
        };
        #[cfg(unix)]
        if let Some(m) = &map {
            m.advise(memmap2::Advice::Random)?;
        }
        Ok(Self {
            map,
            count,
            fences,
            #[cfg(test)]
            fences_loaded_from_sidecar,
        })
    }

    pub fn get(&self, id: &NodeId) -> Option<([f64; 2], [bool; 3])> {
        let map = self.map.as_ref()?;
        let page = self
            .fences
            .partition_point(|key| key <= &id.0)
            .checked_sub(1)?;
        let (mut lo, mut hi) = (page * ROWS, ((page + 1) * ROWS).min(self.count));
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            #[cfg(test)]
            LOOKUP_PAGES.with(|p| {
                p.borrow_mut().insert(offset(mid) / PAGE);
            });
            let row = &map[offset(mid)..offset(mid) + WIDTH];
            let key = i64::from_le_bytes(row[..8].try_into().unwrap());
            match key.cmp(&id.0) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    return Some((
                        [
                            i32::from_le_bytes(row[8..12].try_into().unwrap()) as f64 * 1e-7,
                            i32::from_le_bytes(row[12..16].try_into().unwrap()) as f64 * 1e-7,
                        ],
                        [row[16] & 1 != 0, row[16] & 2 != 0, row[16] & 4 != 0],
                    ))
                }
            }
        }
        None
    }

    pub fn contains_key(&self, id: &NodeId) -> bool {
        self.get(id).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn durable_records_resume_at_page_boundaries_and_reject_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("coordinates");
        let mut w = NodeWriter::resume(&path, 0).unwrap();
        for id in 0..480 {
            w.push(NodeId(id), [id as i32, 0], [false; 3]).unwrap();
        }
        assert_eq!(w.checkpoint().unwrap(), 480);
        w.push(NodeId(480), [0, 0], [false; 3]).unwrap();
        w.checkpoint().unwrap();
        drop(w);
        let mut w = NodeWriter::resume(&path, 480).unwrap();
        w.push(NodeId(482), [1, 0], [true; 3]).unwrap();
        w.checkpoint().unwrap();
        drop(w);
        let store = NodeStore::open(&path, 481).unwrap();
        assert!(store.fences_loaded_from_sidecar);
        for id in [0, 239, 240, 479, 482] {
            assert!(store.get(&NodeId(id)).is_some());
        }
        assert!(store.get(&NodeId(480)).is_none());
        drop(store);
        assert!(NodeWriter::resume(&path, 482).is_err());
    }

    #[test]
    fn persisted_fences_load_from_sidecar_and_fallback_when_absent_or_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("coords.bin");
        let mut w = NodeWriter::resume(&path, 0).unwrap();
        for i in 0..1000 {
            w.push(NodeId(i * 17 + 5), [i as i32, -i as i32], [true, false, true])
                .unwrap();
        }
        w.checkpoint().unwrap();
        drop(w);

        let fpath = fence_path(&path);
        assert!(fpath.exists());
        let store = NodeStore::open(&path, 1000).unwrap();
        assert!(store.fences_loaded_from_sidecar);
        assert_eq!(
            store.get(&NodeId(500 * 17 + 5)),
            Some(([500_f64 * 1e-7, -500_f64 * 1e-7], [true, false, true]))
        );
        drop(store);

        // Corrupt sidecar -> fallback rebuild from mmap must still succeed and match.
        std::fs::write(&fpath, b"corrupt").unwrap();
        let fallback = NodeStore::open(&path, 1000).unwrap();
        assert!(!fallback.fences_loaded_from_sidecar);
        assert_eq!(
            fallback.get(&NodeId(500 * 17 + 5)),
            Some(([500_f64 * 1e-7, -500_f64 * 1e-7], [true, false, true]))
        );
        drop(fallback);

        // Missing sidecar -> fallback rebuild must also succeed.
        std::fs::remove_file(&fpath).unwrap();
        let absent = NodeStore::open(&path, 1000).unwrap();
        assert!(!absent.fences_loaded_from_sidecar);
        assert_eq!(
            absent.get(&NodeId(999 * 17 + 5)),
            Some(([999_f64 * 1e-7, -999_f64 * 1e-7], [true, false, true]))
        );
    }

    #[test]
    fn coordinate_lookup_touches_at_most_one_disk_page() {
        let mut w = NodeWriter::new().unwrap();
        for i in 0..250_000 {
            w.push(NodeId(i * 101), [0, 0], [false; 3]).unwrap();
        }
        let s = w.finish().unwrap();
        LOOKUP_PAGES.with(|p| p.borrow_mut().clear());
        assert!(s.get(&NodeId(12345 * 101)).is_some());
        LOOKUP_PAGES.with(|p| {
            assert!(
                p.borrow().len() <= 1,
                "lookup faulted across {} disk pages",
                p.borrow().len()
            )
        });
    }

    #[test]
    fn sparse_ids_coordinates_and_barriers_survive_disk_index() {
        let mut w = NodeWriter::new().unwrap();
        for i in 0..10000 {
            w.push(
                NodeId(i * 100003),
                [i as i32, -480000000],
                [i % 2 == 0, false, true],
            )
            .unwrap();
        }
        let s = w.finish().unwrap();
        for i in [0, 1, 200, 5001, 9999] {
            assert_eq!(
                s.get(&NodeId(i * 100003)),
                Some(([i as f64 * 1e-7, -48.], [i % 2 == 0, false, true]))
            );
        }
        assert!(s.get(&NodeId(2)).is_none());
        assert!(s.get(&NodeId(-1)).is_none());
        assert!(s.get(&NodeId(i64::MAX)).is_none());
    }

    #[test]
    fn rejects_duplicates_and_unsorted_input() {
        let mut w = NodeWriter::new().unwrap();
        w.push(NodeId(2), [0, 0], [false; 3]).unwrap();
        assert!(w.push(NodeId(2), [0, 0], [false; 3]).is_err());
        assert!(w.push(NodeId(1), [0, 0], [false; 3]).is_err());
        assert!(NodeWriter::new()
            .unwrap()
            .finish()
            .unwrap()
            .get(&NodeId(0))
            .is_none());
    }
}
