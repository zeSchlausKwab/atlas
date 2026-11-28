//! Read-only adapter for the running Atlas host's existing publication indexes.
//! No map copy, re-index, network proxy or access to the host's private identities.
use crate::{MAX_BLOB, policy::hash, verify};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, Metadata},
    os::unix::fs::{FileExt, MetadataExt},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const DEFAULT_REFRESH_TTL: Duration = Duration::from_secs(2);

fn json(path: &Path) -> Result<Value> {
    ensure!(
        fs::metadata(path)?.len() <= 4 * 1024 * 1024,
        "Oversized host record"
    );
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime_ns: i128,
    ctime_ns: i128,
}

impl FileStamp {
    fn from_meta(m: &Metadata) -> Self {
        Self {
            dev: m.dev(),
            ino: m.ino(),
            len: m.len(),
            mtime_ns: m.mtime() as i128 * 1_000_000_000 + m.mtime_nsec() as i128,
            ctime_ns: m.ctime() as i128 * 1_000_000_000 + m.ctime_nsec() as i128,
        }
    }
    fn of(path: &Path) -> Option<Self> {
        fs::metadata(path).ok().map(|m| Self::from_meta(&m))
    }
}

fn fingerprint(m: &Metadata) -> String {
    let s = FileStamp::from_meta(m);
    format!("{}:{}:{}:{}:{}", s.dev, s.ino, s.len, s.mtime_ns, s.ctime_ns)
}

/// Normalize a 64-hex Nostr x-only pubkey or 66-hex compressed secp256k1 pubkey (`02`/`03` prefix).
pub fn normalize_pubkey(key: &str) -> Option<String> {
    let normalized = key.trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    let is_hex = |slice: &[u8]| {
        slice
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
    };
    if bytes.len() == 64 && is_hex(bytes) {
        Some(normalized)
    } else if bytes.len() == 66
        && (&bytes[..2] == b"02" || &bytes[..2] == b"03")
        && is_hex(&bytes[2..])
    {
        Some(normalized)
    } else {
        None
    }
}

/// Match two pubkeys by exact equality or compressed secp256k1 <-> x-only Nostr correspondence,
/// matching `apps/server/map-access.ts`.
pub fn pubkey_matches(candidate: &str, allowed: &str) -> bool {
    let Some(c) = normalize_pubkey(candidate) else {
        return false;
    };
    let Some(a) = normalize_pubkey(allowed) else {
        return false;
    };
    if c == a {
        return true;
    }
    if c.len() == 66 && a.len() == 64 {
        return &c[2..] == a;
    }
    if c.len() == 64 && a.len() == 66 {
        return &a[2..] == c;
    }
    false
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Visibility {
    Public,
    Private,
}

#[derive(Clone, Debug)]
struct MapAccessPolicy {
    visibility: Visibility,
    allowed_pubkeys: Vec<String>,
}

#[derive(Clone, Debug, Default)]
struct AccessPolicies {
    /// If `map-access.json` exists but is unreadable or malformed, fail closed for all maps.
    fail_closed: bool,
    maps: HashMap<String, MapAccessPolicy>,
}

impl AccessPolicies {
    fn parse_file(path: &Path) -> Self {
        let bytes = match fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(e) => {
                eprintln!("Failed reading {}: {e}; failing closed", path.display());
                return Self {
                    fail_closed: true,
                    maps: HashMap::new(),
                };
            }
        };
        match Self::parse_bytes(&bytes) {
            Ok(policies) => policies,
            Err(e) => {
                eprintln!("Invalid {}: {e}; failing closed", path.display());
                Self {
                    fail_closed: true,
                    maps: HashMap::new(),
                }
            }
        }
    }

    fn parse_bytes(bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() <= 4 * 1024 * 1024, "Oversized map-access.json");
        let root: Value = serde_json::from_slice(bytes)?;
        ensure!(root["version"] == 1, "Unsupported map-access.json version");
        let maps_obj = root["maps"]
            .as_object()
            .context("Missing maps object in map-access.json")?;
        let mut maps = HashMap::new();
        for (map_id, entry) in maps_obj {
            let entry_obj = entry
                .as_object()
                .with_context(|| format!("Invalid access policy for map {map_id}"))?;
            let visibility = match entry_obj.get("visibility").and_then(Value::as_str) {
                Some("public") => Visibility::Public,
                Some("private") => Visibility::Private,
                _ => anyhow::bail!("Invalid visibility for map {map_id}"),
            };
            let mut allowed_pubkeys = Vec::new();
            if let Some(arr) = entry_obj.get("allowedPubkeys") {
                let list = arr
                    .as_array()
                    .with_context(|| format!("Invalid allowedPubkeys for map {map_id}"))?;
                for raw in list {
                    let s = raw
                        .as_str()
                        .with_context(|| format!("Invalid pubkey entry for map {map_id}"))?;
                    let norm = normalize_pubkey(s)
                        .with_context(|| format!("Malformed pubkey in map {map_id}"))?;
                    allowed_pubkeys.push(norm);
                }
            }
            maps.insert(
                map_id.clone(),
                MapAccessPolicy {
                    visibility,
                    allowed_pubkeys,
                },
            );
        }
        Ok(Self {
            fail_closed: false,
            maps,
        })
    }

    fn is_private(&self, map_id: &str) -> bool {
        if self.fail_closed {
            return true;
        }
        self.maps
            .get(map_id)
            .is_some_and(|p| p.visibility == Visibility::Private)
    }

    fn can_access(&self, map_id: &str, peer_pubkey: Option<&str>) -> bool {
        if self.fail_closed {
            return false;
        }
        let Some(policy) = self.maps.get(map_id) else {
            return true;
        };
        if policy.visibility == Visibility::Public {
            return true;
        }
        let Some(peer) = peer_pubkey else {
            return false;
        };
        policy
            .allowed_pubkeys
            .iter()
            .any(|allowed| pubkey_matches(peer, allowed))
    }
}

/// Sanitized map offer plus optional spatial Nostr tags extracted from the host's publication event.
#[derive(Clone, Debug)]
pub struct CatalogOffer {
    pub offer: Value,
    pub extra_tags: Vec<Vec<String>>,
}

fn extract_spatial_tags(publication: &Value) -> Vec<Vec<String>> {
    let Some(tags) = publication["event"]["tags"].as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for tag in tags {
        let Some(arr) = tag.as_array() else {
            continue;
        };
        if arr.len() != 2 {
            continue;
        }
        let (Some(k), Some(v)) = (arr[0].as_str(), arr[1].as_str()) else {
            continue;
        };
        let keep = match k {
            "g" | "cap" | "bbox" | "bytes" | "epoch" | "source-date" => true,
            "t" if v != "atlas-map" => true,
            _ => false,
        };
        if keep {
            out.push(vec![k.to_owned(), v.to_owned()]);
        }
    }
    out
}

fn sanitize_offer(raw_offer: &Value, root: &str) -> Result<Value> {
    let mut offer = raw_offer.clone();
    // A separate pinned native identity signs the same immutable root. No HTTP/WS hint.
    let object = offer.as_object_mut().context("Invalid offer")?;
    object.remove("api");
    object.insert("url".into(), format!("htree://{root}").into());
    let tree = offer["hashtree"].as_object_mut().context("Invalid tree")?;
    tree.remove("fips");
    tree.insert("providers".into(), serde_json::json!([]));
    Ok(offer)
}

struct Map {
    id: String,
    root: String,
    snapshot: String,
    offer: Value,
    extra_tags: Vec<Vec<String>>,
    db: Connection,
    path: PathBuf,
    file: File,
    file_len: u64,
    fingerprint: String,
    // Cached live state refreshed on TTL or mtime change
    job_stamp: Option<FileStamp>,
    job_live: bool,
    pub_stamp: Option<FileStamp>,
    pub_live: bool,
    pub_has_event: bool,
    archive_stamp: Option<FileStamp>,
    fingerprint_ok: bool,
}

impl Map {
    fn load(directory: &Path, id: &str, pub_path: &Path) -> Result<Self> {
        let pub_stamp = FileStamp::of(pub_path);
        let publication = json(pub_path)?;
        ensure!(
            publication["state"] == "ready" && publication["offer"].is_object(),
            "Not published"
        );
        let pub_has_event = publication["event"].is_object();
        let extra_tags = extract_spatial_tags(&publication);
        let raw_offer = &publication["offer"];
        let root = raw_offer["hashtree"]["root"]
            .as_str()
            .context("Missing root")?
            .to_owned();
        hash(&root)?;
        let snapshot = raw_offer["manifest"]["snapshot"]
            .as_str()
            .context("Missing snapshot")?
            .to_owned();
        ensure!(
            raw_offer["manifest"].get("composition").is_none(),
            "Compound archives need a composition reader"
        );
        let db = Connection::open_with_flags(
            pub_path.with_extension("sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.execute_batch("PRAGMA query_only=ON; PRAGMA cache_size=-2048;")?;
        let meta: String = db.query_row("SELECT json FROM meta LIMIT 1", [], |r| r.get(0))?;
        let info: Value = serde_json::from_str(&meta)?;
        ensure!(
            info["version"] == 1
                && info["root"] == root
                && info["bytes"] == raw_offer["bytes"]
                && info["chunkBytes"] == raw_offer["hashtree"]["chunkBytes"],
            "Publication/index mismatch"
        );
        let path = PathBuf::from(info["path"].as_str().context("Missing indexed path")?);
        ensure!(
            path.canonicalize()?
                == directory
                    .join("hosted")
                    .join(format!("{id}.atlas"))
                    .canonicalize()?,
            "Index points outside this hosted map"
        );
        let file = File::open(&path)?;
        let file_meta = file.metadata()?;
        let fp = info["fingerprint"]
            .as_str()
            .context("Missing fingerprint")?
            .to_owned();
        ensure!(fingerprint(&file_meta) == fp, "Indexed map changed");
        let offer = sanitize_offer(raw_offer, &root)?;
        let mut map = Self {
            id: id.into(),
            root,
            snapshot,
            offer,
            extra_tags,
            db,
            path,
            file,
            file_len: file_meta.len(),
            fingerprint: fp,
            job_stamp: None,
            job_live: false,
            pub_stamp,
            pub_live: true,
            pub_has_event,
            archive_stamp: Some(FileStamp::from_meta(&file_meta)),
            fingerprint_ok: true,
        };
        map.refresh_metadata(directory, true);
        Ok(map)
    }

    fn refresh_metadata(&mut self, directory: &Path, force: bool) {
        let job_path = directory.join("hosted").join(format!("{}.json", self.id));
        let cur_job_stamp = FileStamp::of(&job_path);
        if force || cur_job_stamp != self.job_stamp {
            self.job_stamp = cur_job_stamp;
            self.job_live = cur_job_stamp.is_some()
                && json(&job_path)
                    .map(|job| {
                        job["state"] == "ready"
                            && job["served"] != false
                            && job["manifest"]["snapshot"] == self.snapshot
                    })
                    .unwrap_or(false);
        }

        let pub_path = directory.join("hashtree").join(format!("{}.json", self.id));
        let cur_pub_stamp = FileStamp::of(&pub_path);
        if force || cur_pub_stamp != self.pub_stamp {
            self.pub_stamp = cur_pub_stamp;
            match cur_pub_stamp.and_then(|_| json(&pub_path).ok()) {
                Some(publication) => {
                    let ok = publication["state"] == "ready"
                        && publication["offer"].is_object()
                        && publication["offer"]["hashtree"]["root"] == self.root
                        && publication["offer"]["manifest"]["snapshot"] == self.snapshot;
                    self.pub_live = ok;
                    self.pub_has_event = ok && publication["event"].is_object();
                    if ok {
                        self.extra_tags = extract_spatial_tags(&publication);
                        if let Ok(sanitized) = sanitize_offer(&publication["offer"], &self.root) {
                            self.offer = sanitized;
                        }
                    }
                }
                None => {
                    self.pub_live = false;
                    self.pub_has_event = false;
                }
            }
        }

        let cur_archive_stamp = FileStamp::of(&self.path);
        if force || cur_archive_stamp != self.archive_stamp {
            self.archive_stamp = cur_archive_stamp;
            self.fingerprint_ok = fs::metadata(&self.path)
                .ok()
                .zip(self.file.metadata().ok())
                .is_some_and(|(pm, fm)| {
                    self.file_len = fm.len();
                    fingerprint(&pm) == self.fingerprint && fingerprint(&fm) == self.fingerprint
                });
        }
    }

    fn is_live_for(&self, fips_enabled: bool, access: &AccessPolicies, peer: Option<&str>) -> bool {
        if !fips_enabled || !self.job_live || !self.pub_live {
            return false;
        }
        if access.is_private(&self.id) {
            access.can_access(&self.id, peer)
        } else {
            self.pub_has_event
        }
    }
}

pub struct HostStore {
    directory: PathBuf,
    maps: Vec<Map>,
    hashtree_dir_stamp: Option<FileStamp>,
    settings_stamp: Option<FileStamp>,
    fips_enabled: bool,
    access_stamp: Option<FileStamp>,
    access: AccessPolicies,
    last_checked: Instant,
    refresh_ttl: Duration,
    verify_served_blobs: bool,
}

impl HostStore {
    pub fn open(directory: &Path) -> Result<Self> {
        let directory = directory.canonicalize()?;
        let mut store = Self {
            directory,
            maps: Vec::new(),
            hashtree_dir_stamp: None,
            settings_stamp: None,
            fips_enabled: false,
            access_stamp: None,
            access: AccessPolicies::default(),
            last_checked: Instant::now() - DEFAULT_REFRESH_TTL,
            refresh_ttl: DEFAULT_REFRESH_TTL,
            verify_served_blobs: false,
        };
        store.scan_maps()?;
        store.refresh_now();
        let has_any_live = store.maps.iter().any(|m| {
            store.fips_enabled
                && m.job_live
                && m.pub_live
                && m.fingerprint_ok
                && (m.pub_has_event || store.access.is_private(&m.id))
        });
        ensure!(
            has_any_live,
            "No currently served, published maps have usable indexes"
        );
        Ok(store)
    }

    pub fn with_verify_served_blobs(mut self, verify: bool) -> Self {
        self.verify_served_blobs = verify;
        self
    }

    pub fn with_refresh_ttl(mut self, ttl: Duration) -> Self {
        self.refresh_ttl = ttl;
        self
    }

    fn scan_maps(&mut self) -> Result<()> {
        let hashtree_dir = self.directory.join("hashtree");
        self.hashtree_dir_stamp = FileStamp::of(&hashtree_dir);
        let existing_ids: HashSet<String> = self.maps.iter().map(|m| m.id.clone()).collect();
        let mut added = false;
        for entry in fs::read_dir(&hashtree_dir)? {
            let path = entry?.path();
            let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if path.extension().and_then(|s| s.to_str()) != Some("json")
                || id.len() != 36
                || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
            {
                continue;
            }
            if existing_ids.contains(id) {
                continue;
            }
            match Map::load(&self.directory, id, &path) {
                Ok(map) => {
                    self.maps.push(map);
                    added = true;
                }
                Err(e) => eprintln!("Skipping hosted map {id}: {e}"),
            }
        }
        if added {
            self.sort_maps();
        }
        Ok(())
    }

    fn sort_maps(&mut self) {
        // Geometry maps first; stable name/ID order makes the automatic default deterministic.
        self.maps.sort_by_key(|m| {
            (
                m.offer["manifest"]["rasters"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty()),
                m.offer["manifest"]["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
                m.id.clone(),
            )
        });
    }

    /// Refresh cached metadata from disk only if the TTL has elapsed.
    /// Within the TTL window this performs zero syscalls.
    pub fn refresh_if_stale(&mut self) {
        if self.last_checked.elapsed() >= self.refresh_ttl {
            self.refresh_now();
        }
    }

    /// Check file stamps and re-parse only files whose mtime/size/inode changed.
    pub fn refresh_now(&mut self) {
        let settings_path = self.directory.join("fips/settings.json");
        let cur_settings_stamp = FileStamp::of(&settings_path);
        if cur_settings_stamp != self.settings_stamp || self.settings_stamp.is_none() {
            self.settings_stamp = cur_settings_stamp;
            self.fips_enabled = cur_settings_stamp
                .and_then(|_| json(&settings_path).ok())
                .is_some_and(|s| s["enabled"] == true);
        }

        let access_path = self.directory.join("map-access.json");
        let cur_access_stamp = FileStamp::of(&access_path);
        if cur_access_stamp != self.access_stamp {
            self.access_stamp = cur_access_stamp;
            self.access = AccessPolicies::parse_file(&access_path);
        }

        let hashtree_dir = self.directory.join("hashtree");
        let cur_dir_stamp = FileStamp::of(&hashtree_dir);
        if cur_dir_stamp != self.hashtree_dir_stamp {
            let _ = self.scan_maps();
        }

        for m in &mut self.maps {
            m.refresh_metadata(&self.directory, false);
        }
        self.last_checked = Instant::now();
    }

    pub fn offers(&mut self) -> Vec<Value> {
        self.offers_for_peer(None)
    }

    pub fn offers_for_peer(&mut self, peer_pubkey: Option<&str>) -> Vec<Value> {
        self.catalog_offers_for_peer(peer_pubkey)
            .into_iter()
            .map(|c| c.offer)
            .collect()
    }

    pub fn catalog_offers_for_peer(&mut self, peer_pubkey: Option<&str>) -> Vec<CatalogOffer> {
        self.refresh_now();
        self.maps
            .iter()
            .filter(|m| {
                m.fingerprint_ok && m.is_live_for(self.fips_enabled, &self.access, peer_pubkey)
            })
            .map(|m| CatalogOffer {
                offer: m.offer.clone(),
                extra_tags: m.extra_tags.clone(),
            })
            .collect()
    }

    /// Resolve an authorized hosted map ID for a Hashtree root (public maps preferred first,
    /// then private maps authorized for `peer_pubkey` in `map-access.json`).
    pub fn resolve_map_id_for_root(
        &mut self,
        root: &str,
        peer_pubkey: Option<&str>,
    ) -> Option<String> {
        if hash(root).is_err() {
            return None;
        }
        self.refresh_if_stale();
        if let Some(id) = self.find_map_id_for_root(root, peer_pubkey) {
            return Some(id);
        }
        // Check once on miss in case a newly published map or updated access policy just landed.
        self.refresh_now();
        self.find_map_id_for_root(root, peer_pubkey)
    }

    fn find_map_id_for_root(&self, root: &str, peer_pubkey: Option<&str>) -> Option<String> {
        if !self.fips_enabled {
            return None;
        }
        // Prefer public published maps first, matching apps/server/discovery.ts liveMapsByRoot().
        if let Some(m) = self.maps.iter().find(|m| {
            m.root == root
                && m.fingerprint_ok
                && m.job_live
                && m.pub_live
                && m.pub_has_event
                && !self.access.is_private(&m.id)
        }) {
            return Some(m.id.clone());
        }
        self.maps
            .iter()
            .find(|m| {
                m.root == root
                    && m.fingerprint_ok
                    && m.job_live
                    && m.pub_live
                    && self.access.is_private(&m.id)
                    && self.access.can_access(&m.id, peer_pubkey)
            })
            .map(|m| m.id.clone())
    }

    pub fn get(&mut self, digest: &str) -> Result<Option<Vec<u8>>> {
        self.get_for_peer(digest, None)
    }

    pub fn get_for_peer(
        &mut self,
        digest: &str,
        peer_pubkey: Option<&str>,
    ) -> Result<Option<Vec<u8>>> {
        let expected = hash(digest)?;
        self.refresh_if_stale();
        if !self.fips_enabled {
            return Ok(None);
        }
        for m in &mut self.maps {
            if !m.is_live_for(self.fips_enabled, &self.access, peer_pubkey) {
                continue;
            }
            ensure!(
                m.fingerprint_ok,
                "Hosted map changed; republish before reading"
            );
            let row: Option<(Option<u64>, u64, Option<Vec<u8>>)> =
                m.db.prepare_cached("SELECT start,length,data FROM blobs WHERE hash=?")?
                    .query_row([digest], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .optional()?;
            let Some((start, length, data)) = row else {
                continue;
            };
            ensure!(
                length > 0 && length <= MAX_BLOB as u64,
                "Indexed blob exceeds native bound"
            );
            let data = if let Some(data) = data {
                data
            } else {
                let start = start.context("Missing leaf offset")?;
                ensure!(
                    start
                        .checked_add(length)
                        .is_some_and(|n| n <= m.file_len),
                    "Indexed range exceeds file"
                );
                let mut data = vec![0; length as usize];
                if let Err(err) = m.file.read_exact_at(&mut data, start) {
                    m.fingerprint_ok = false;
                    return Err(err).context("Hosted map archive read failed; file may have changed");
                }
                data
            };
            ensure!(
                data.len() == length as usize,
                "Indexed blob length mismatch"
            );
            if self.verify_served_blobs {
                verify(&data, &expected)?;
            }
            return Ok(Some(data));
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    const ID: &str = "12345678-1234-1234-1234-123456789abc";
    const ID2: &str = "22345678-1234-1234-1234-123456789abc";

    struct Fixture {
        dir: PathBuf,
        root: String,
        bytes: Vec<u8>,
    }
    impl Fixture {
        fn new() -> Self {
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "atlas-host-store-{}-{}-{}",
                std::process::id(),
                seq,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            for p in ["hashtree", "hosted", "fips"] {
                fs::create_dir_all(dir.join(p)).unwrap();
            }
            let bytes = b"ATLAS001 readonly host fixture".to_vec();
            let root = Self::write_map(&dir, ID, "Test", &bytes, true);
            fs::write(
                dir.join("fips/settings.json"),
                json!({"enabled":true}).to_string(),
            )
            .unwrap();
            Self { dir, root, bytes }
        }

        fn write_map(dir: &Path, id: &str, name: &str, bytes: &[u8], with_event: bool) -> String {
            let root = hex::encode(Sha256::digest(bytes));
            let path = dir.join(format!("hosted/{id}.atlas"));
            fs::write(&path, bytes).unwrap();
            let manifest = json!({"snapshot":format!("snapshot-{id}"),"name":name,"tileLayers":["water"]});
            let offer = json!({"id":id,"bytes":bytes.len(),"manifest":manifest,"url":"http://do-not-use","api":"http://do-not-use","hashtree":{"root":root,"chunkBytes":65536,"providers":["http://do-not-use"],"fips":{"peer":"do-not-use"}}});
            let pub_record = if with_event {
                json!({"state":"ready","event":{"tags":[["g","u2"],["t","atlas-z5-17-11"],["cap","vector"]]},"offer":offer})
            } else {
                json!({"state":"ready","offer":offer})
            };
            fs::write(
                dir.join(format!("hashtree/{id}.json")),
                pub_record.to_string(),
            )
            .unwrap();
            fs::write(
                dir.join(format!("hosted/{id}.json")),
                json!({"state":"ready","served":true,"manifest":manifest}).to_string(),
            )
            .unwrap();
            let db = Connection::open(dir.join(format!("hashtree/{id}.sqlite"))).unwrap();
            db.execute_batch("CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY,start INTEGER,length INTEGER,data BLOB); CREATE TABLE IF NOT EXISTS meta(json TEXT);").unwrap();
            db.execute("DELETE FROM blobs", []).unwrap();
            db.execute("DELETE FROM meta", []).unwrap();
            db.execute(
                "INSERT INTO blobs VALUES (?,0,?,NULL)",
                rusqlite::params![root, bytes.len()],
            )
            .unwrap();
            let meta = json!({"version":1,"root":root,"bytes":bytes.len(),"chunkBytes":65536,"path":path,"fingerprint":fingerprint(&fs::metadata(&path).unwrap())});
            db.execute("INSERT INTO meta VALUES (?)", [meta.to_string()])
                .unwrap();
            root
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn reads_existing_leaf_and_internal_node_without_copying_archive() {
        let f = Fixture::new();
        let node = b"index-inline-node";
        let digest = hex::encode(Sha256::digest(node));
        let db = Connection::open(f.dir.join(format!("hashtree/{ID}.sqlite"))).unwrap();
        db.execute(
            "INSERT INTO blobs VALUES (?,NULL,?,?)",
            rusqlite::params![digest, node.len(), node],
        )
        .unwrap();
        let mut store = HostStore::open(&f.dir).unwrap();
        assert_eq!(store.get(&f.root).unwrap().unwrap(), f.bytes);
        assert_eq!(store.get(&digest).unwrap().unwrap(), node);
        assert!(store.get(&"00".repeat(32)).unwrap().is_none());
        let catalog = store.catalog_offers_for_peer(None);
        let offer = &catalog[0].offer;
        assert!(offer.get("api").is_none());
        assert_eq!(offer["hashtree"]["providers"], json!([]));
        assert!(offer["hashtree"].get("fips").is_none());
        assert_eq!(
            catalog[0].extra_tags,
            vec![
                vec!["g".to_string(), "u2".to_string()],
                vec!["t".to_string(), "atlas-z5-17-11".to_string()],
                vec!["cap".to_string(), "vector".to_string()],
            ]
        );
    }

    #[test]
    fn withdrawals_and_master_switch_take_effect_without_provider_restart() {
        for mode in ["unserve", "unpublish", "fips-off"] {
            let f = Fixture::new();
            let mut store = HostStore::open(&f.dir).unwrap();
            match mode {
                "unserve" => {
                    let p = f.dir.join(format!("hosted/{ID}.json"));
                    let mut job = json(&p).unwrap();
                    job["served"] = false.into();
                    fs::write(p, job.to_string()).unwrap();
                }
                "unpublish" => fs::remove_file(f.dir.join(format!("hashtree/{ID}.json"))).unwrap(),
                _ => fs::write(f.dir.join("fips/settings.json"), r#"{"enabled":false}"#).unwrap(),
            }
            assert!(store.offers().is_empty());
            assert!(store.get(&f.root).unwrap().is_none());
        }
    }

    #[test]
    fn changed_archive_and_mismatched_index_fail_closed() {
        let f = Fixture::new();
        let mut store = HostStore::open(&f.dir).unwrap();
        fs::write(f.dir.join(format!("hosted/{ID}.atlas")), b"changed").unwrap();
        assert!(store.get(&f.root).is_err());
        assert!(HostStore::open(&f.dir).is_err());
        let f = Fixture::new();
        let db = Connection::open(f.dir.join(format!("hashtree/{ID}.sqlite"))).unwrap();
        db.execute(
            "UPDATE meta SET json=?",
            [json!({"version":1,"root":"wrong"}).to_string()],
        )
        .unwrap();
        assert!(HostStore::open(&f.dir).is_err());
    }

    #[test]
    fn skips_server_rehash_by_default_and_verifies_when_opted_in() {
        let f = Fixture::new();
        let bad = vec![0u8; f.bytes.len()];
        let db = Connection::open(f.dir.join(format!("hashtree/{ID}.sqlite"))).unwrap();
        db.execute("UPDATE blobs SET data=?", [&bad]).unwrap();

        let mut fast_store = HostStore::open(&f.dir).unwrap();
        assert_eq!(fast_store.get(&f.root).unwrap().unwrap(), bad);

        let mut verifying_store = HostStore::open(&f.dir)
            .unwrap()
            .with_verify_served_blobs(true);
        assert!(verifying_store.get(&f.root).is_err());
    }

    #[test]
    fn pubkey_matching_supports_compressed_and_x_only_hex() {
        let xonly = "ab".repeat(32);
        let even = format!("02{xonly}");
        let odd = format!("03{xonly}");
        let other = "cd".repeat(32);
        assert!(pubkey_matches(&xonly, &xonly));
        assert!(pubkey_matches(&xonly, &even));
        assert!(pubkey_matches(&xonly, &odd));
        assert!(pubkey_matches(&even, &xonly));
        assert!(pubkey_matches(&odd, &xonly));
        assert!(pubkey_matches(&even.to_uppercase(), &xonly));
        assert!(pubkey_matches(&even, &even));
        assert!(!pubkey_matches(&even, &odd));
        assert!(!pubkey_matches(&xonly, &other));
        assert!(!pubkey_matches("not-hex", &xonly));
        assert!(!pubkey_matches(&format!("04{xonly}"), &xonly));
    }

    #[test]
    fn map_access_hides_private_maps_and_allows_authorized_fips_peers() {
        let f = Fixture::new();
        let secret_bytes = b"ATLAS001 private map content!!".to_vec();
        // Private maps in Atlas discovery have no public Nostr event!
        let private_root = Fixture::write_map(&f.dir, ID2, "Private Map", &secret_bytes, false);

        let peer_xonly = "11".repeat(32);
        let peer_compressed = format!("02{}", "22".repeat(32));
        let peer2_xonly = "22".repeat(32);
        let stranger = "ff".repeat(32);

        fs::write(
            f.dir.join("map-access.json"),
            json!({
                "version": 1,
                "maps": {
                    ID2: {
                        "visibility": "private",
                        "allowedPubkeys": [peer_xonly, peer_compressed],
                        "tokens": []
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let mut store = HostStore::open(&f.dir)
            .unwrap()
            .with_refresh_ttl(Duration::from_millis(10));

        // Anonymous peer sees only public map.
        assert_eq!(store.offers_for_peer(None).len(), 1);
        assert_eq!(store.offers_for_peer(None)[0]["id"], ID);
        assert!(store.get_for_peer(&private_root, None).unwrap().is_none());
        assert_eq!(store.resolve_map_id_for_root(&private_root, None), None);
        assert_eq!(
            store.resolve_map_id_for_root(&f.root, None).as_deref(),
            Some(ID)
        );

        // Unauthorized peer sees only public map and cannot read private blobs or RPC.
        assert_eq!(store.offers_for_peer(Some(&stranger)).len(), 1);
        assert!(
            store
                .get_for_peer(&private_root, Some(&stranger))
                .unwrap()
                .is_none()
        );
        assert_eq!(
            store.resolve_map_id_for_root(&private_root, Some(&stranger)),
            None
        );

        // Peer 1 (64-hex x-only match, also tested via 66-hex compressed candidate) sees BOTH maps.
        assert_eq!(store.offers_for_peer(Some(&peer_xonly)).len(), 2);
        assert_eq!(
            store
                .get_for_peer(&private_root, Some(&format!("03{peer_xonly}")))
                .unwrap()
                .unwrap(),
            secret_bytes
        );
        assert_eq!(
            store
                .resolve_map_id_for_root(&private_root, Some(&peer_xonly))
                .as_deref(),
            Some(ID2)
        );

        // Peer 2 (66-hex in map-access.json matched by 64-hex x-only PeerIdentity) sees BOTH maps.
        assert_eq!(store.offers_for_peer(Some(&peer2_xonly)).len(), 2);
        assert_eq!(
            store
                .get_for_peer(&private_root, Some(&peer2_xonly))
                .unwrap()
                .unwrap(),
            secret_bytes
        );
        assert_eq!(
            store
                .resolve_map_id_for_root(&private_root, Some(&peer2_xonly))
                .as_deref(),
            Some(ID2)
        );

        // Corrupted map-access.json fails closed for ALL maps.
        fs::write(f.dir.join("map-access.json"), b"{invalid json").unwrap();
        std::thread::sleep(Duration::from_millis(15));
        assert!(store.offers_for_peer(Some(&peer_xonly)).is_empty());
        assert!(
            store
                .get_for_peer(&f.root, Some(&peer_xonly))
                .unwrap()
                .is_none()
        );
        assert_eq!(
            store.resolve_map_id_for_root(&f.root, Some(&peer_xonly)),
            None
        );
    }

    #[test]
    fn caches_metadata_within_ttl_and_refreshes_after_ttl() {
        let f = Fixture::new();
        let mut store = HostStore::open(&f.dir)
            .unwrap()
            .with_refresh_ttl(Duration::from_millis(50));

        // Flip fips/settings.json off; within TTL, cached get() still succeeds without re-reading disk.
        fs::write(f.dir.join("fips/settings.json"), r#"{"enabled":false}"#).unwrap();
        assert_eq!(store.get(&f.root).unwrap().unwrap(), f.bytes);

        // After TTL expires, get() refreshes and immediately stops serving.
        std::thread::sleep(Duration::from_millis(60));
        assert!(store.get(&f.root).unwrap().is_none());
    }
}
