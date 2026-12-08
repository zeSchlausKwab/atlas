//! Read-only adapter for the running Atlas host's existing publication indexes.
//! No map copy, re-index, network proxy or access to the host's private identities.
use crate::{
    MAX_BLOB,
    atlas_v4::{ATLAS_VERSION_4, AtlasV4Archive, DataFamilyV4, open_v4_archive, peek_header},
    policy::hash,
    verify,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json as json_val};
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct V4BlockLoc {
    file_id: u32,
    offset: u64,
    length: u64,
}

enum V4IndexEntry {
    Single(V4BlockLoc),
    Multiple(Vec<V4BlockLoc>),
}

fn is_valid_hosted_map_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn extract_v4_spatial_tags(
    manifest: &Value,
    file_len: u64,
    families: &[DataFamilyV4],
    optional_pub: Option<&Value>,
) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut push_tag = |k: &str, v: String| {
        if seen.insert((k.to_owned(), v.clone())) {
            out.push(vec![k.to_owned(), v]);
        }
    };

    if let Some(b) = manifest["bounds"].as_array() {
        if b.len() == 4
            && let (Some(w), Some(s), Some(e), Some(n)) =
                (b[0].as_f64(), b[1].as_f64(), b[2].as_f64(), b[3].as_f64())
        {
            push_tag("bbox", format!("{w},{s},{e},{n}"));
        }
    }
    push_tag("bytes", file_len.to_string());
    if let Some(shard) = manifest.get("shard").and_then(Value::as_str)
        && !shard.is_empty()
    {
        push_tag("t", format!("atlas-{}", shard.replace('/', "-")));
    }
    if let Some(date) = manifest["source"]["extraction"]["sourceDate"].as_str()
        && !date.is_empty()
    {
        push_tag("source-date", date.to_owned());
    }
    let has_tiles = families.iter().any(|f| f.id.starts_with("tile:"));
    if has_tiles {
        push_tag("cap", "vector".to_owned());
    }
    for fam in families {
        if fam.id.starts_with("routing:")
            || fam.id.starts_with("dem:")
            || fam.id.starts_with("transit:")
            || fam.id.starts_with("raster:")
            || matches!(fam.id.as_str(), "ai-scene" | "poi-meta" | "knowledge")
        {
            push_tag("cap", fam.id.clone());
        }
    }
    if let Some(pub_val) = optional_pub {
        for tag in extract_spatial_tags(pub_val) {
            if tag.len() == 2 && seen.insert((tag[0].clone(), tag[1].clone())) {
                out.push(tag);
            }
        }
    }
    out
}

struct V4Map {
    id: String,
    snapshot: String,
    family_roots: Vec<String>,
    offer: Value,
    extra_tags: Vec<Vec<String>>,
    path: PathBuf,
    file: File,
    file_len: u64,
    fingerprint: String,
    job_stamp: Option<FileStamp>,
    job_live: bool,
    pub_stamp: Option<FileStamp>,
    archive_stamp: Option<FileStamp>,
    fingerprint_ok: bool,
}

impl V4Map {
    /// Load and directly index an `.atlas` v4 archive without any Hashtree SQLite database.
    /// Returns `Ok(None)` when the archive is not version 4 (e.g. legacy v3).
    fn load(directory: &Path, id: &str, atlas_path: &Path) -> Result<Option<(Self, AtlasV4Archive)>> {
        let header = match peek_header(atlas_path) {
            Ok(h) => h,
            Err(_) => return Ok(None),
        };
        if header.version != ATLAS_VERSION_4 {
            return Ok(None);
        }
        let canonical = atlas_path.canonicalize()?;
        let expected_path = directory
            .join("hosted")
            .join(format!("{id}.atlas"))
            .canonicalize()?;
        ensure!(
            canonical == expected_path,
            "v4 archive points outside hosted directory"
        );

        let job_path = directory.join("hosted").join(format!("{id}.json"));
        let job_stamp = FileStamp::of(&job_path);
        ensure!(job_stamp.is_some(), "Missing hosted job metadata");
        let job = json(&job_path)?;
        ensure!(job["state"] == "ready", "Hosted v4 map is not ready");

        let file = File::open(&canonical)?;
        let file_meta = file.metadata()?;
        let fp = fingerprint(&file_meta);
        let archive = open_v4_archive(&file, file_meta.len())?;

        ensure!(
            job["manifest"]["snapshot"] == archive.snapshot,
            "Hosted v4 job metadata snapshot mismatch"
        );

        let pub_path = directory.join("hashtree").join(format!("{id}.json"));
        let pub_stamp = FileStamp::of(&pub_path);
        let optional_pub = pub_stamp.and_then(|_| json(&pub_path).ok());

        let families_json: Vec<Value> = archive
            .families
            .iter()
            .map(DataFamilyV4::to_catalog_json)
            .collect();
        let family_roots: Vec<String> = archive
            .families
            .iter()
            .map(|f| f.merkle_root.clone())
            .collect();
        let extra_tags = extract_v4_spatial_tags(
            &archive.manifest,
            archive.header.file_length,
            &archive.families,
            optional_pub.as_ref(),
        );
        let offer = json_val!({
            "id": id,
            "formatVersion": 4,
            "url": format!("atlas-v4://{}", archive.snapshot),
            "bytes": archive.header.file_length,
            "manifest": archive.manifest.clone(),
            "families": families_json,
        });

        let job_live = job["served"] != false;
        let map = Self {
            id: id.to_owned(),
            snapshot: archive.snapshot.clone(),
            family_roots,
            offer,
            extra_tags,
            path: canonical,
            file,
            file_len: file_meta.len(),
            fingerprint: fp,
            job_stamp,
            job_live,
            pub_stamp,
            archive_stamp: Some(FileStamp::from_meta(&file_meta)),
            fingerprint_ok: true,
        };
        Ok(Some((map, archive)))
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
        if cur_pub_stamp != self.pub_stamp {
            self.pub_stamp = cur_pub_stamp;
            if let Some(pub_val) = cur_pub_stamp.and_then(|_| json(&pub_path).ok()) {
                let mut seen: HashSet<(String, String)> = self
                    .extra_tags
                    .iter()
                    .filter(|t| t.len() == 2)
                    .map(|t| (t[0].clone(), t[1].clone()))
                    .collect();
                for tag in extract_spatial_tags(&pub_val) {
                    if tag.len() == 2 && seen.insert((tag[0].clone(), tag[1].clone())) {
                        self.extra_tags.push(tag);
                    }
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
        if !fips_enabled || !self.job_live {
            return false;
        }
        access.can_access(&self.id, peer)
    }

    fn matches_root(&self, root: &str) -> bool {
        self.snapshot == root || self.family_roots.iter().any(|r| r == root)
    }
}

pub struct HostStore {
    directory: PathBuf,
    maps: Vec<Map>,
    v4_maps: Vec<V4Map>,
    v4_block_index: HashMap<[u8; 32], V4IndexEntry>,
    hosted_dir_stamp: Option<FileStamp>,
    hashtree_dir_stamp: Option<FileStamp>,
    settings_stamp: Option<FileStamp>,
    fips_enabled: bool,
    allow_missing_settings: bool,
    had_skipped_maps: bool,
    access_stamp: Option<FileStamp>,
    access: AccessPolicies,
    last_checked: Instant,
    refresh_ttl: Duration,
    verify_served_blobs: bool,
}

impl HostStore {
    pub fn open(directory: &Path) -> Result<Self> {
        Self::open_internal(directory, false)
    }

    /// Open a host data directory allowing zero hosted maps at startup (for fresh installs)
    /// and treating a not-yet-created `fips/settings.json` as enabled until explicitly written.
    pub fn open_allow_empty(directory: &Path) -> Result<Self> {
        Self::open_internal(directory, true)
    }

    fn open_internal(directory: &Path, allow_empty: bool) -> Result<Self> {
        let directory = directory.canonicalize()?;
        let mut store = Self {
            directory,
            maps: Vec::new(),
            v4_maps: Vec::new(),
            v4_block_index: HashMap::new(),
            hosted_dir_stamp: None,
            hashtree_dir_stamp: None,
            settings_stamp: None,
            fips_enabled: allow_empty,
            allow_missing_settings: allow_empty,
            had_skipped_maps: false,
            access_stamp: None,
            access: AccessPolicies::default(),
            last_checked: Instant::now() - DEFAULT_REFRESH_TTL,
            refresh_ttl: DEFAULT_REFRESH_TTL,
            verify_served_blobs: false,
        };
        store.scan_maps()?;
        store.refresh_now();
        if !allow_empty {
            let has_any_v3_live = store.maps.iter().any(|m| {
                store.fips_enabled
                    && m.job_live
                    && m.pub_live
                    && m.fingerprint_ok
                    && (m.pub_has_event || store.access.is_private(&m.id))
            });
            let has_any_v4_live = store
                .v4_maps
                .iter()
                .any(|m| store.fips_enabled && m.job_live && m.fingerprint_ok);
            ensure!(
                has_any_v3_live || has_any_v4_live,
                "No currently served, published maps have usable indexes"
            );
        }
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

    pub fn v4_map_count(&self) -> usize {
        self.v4_maps.len()
    }

    pub fn v4_indexed_block_count(&self) -> usize {
        self.v4_block_index.len()
    }

    fn insert_v4_block(&mut self, digest: [u8; 32], loc: V4BlockLoc) {
        match self.v4_block_index.entry(digest) {
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert(V4IndexEntry::Single(loc));
            }
            std::collections::hash_map::Entry::Occupied(mut o) => match o.get_mut() {
                V4IndexEntry::Single(existing) => {
                    if existing.file_id != loc.file_id {
                        let prev = *existing;
                        *o.get_mut() = V4IndexEntry::Multiple(vec![prev, loc]);
                    }
                }
                V4IndexEntry::Multiple(list) => {
                    if !list.iter().any(|e| e.file_id == loc.file_id) {
                        list.push(loc);
                    }
                }
            },
        }
    }

    fn scan_maps(&mut self) -> Result<()> {
        self.had_skipped_maps = false;
        // 1. Scan `hosted/*.atlas` for `.atlas` v4 archives (zero Hashtree SQLite DB needed).
        let hosted_dir = self.directory.join("hosted");
        self.hosted_dir_stamp = FileStamp::of(&hosted_dir);
        let mut loaded_v4_ids: HashSet<String> =
            self.v4_maps.iter().map(|m| m.id.clone()).collect();
        if let Ok(entries) = fs::read_dir(&hosted_dir) {
            for entry in entries {
                let path = entry?.path();
                if path.extension().and_then(|s| s.to_str()) != Some("atlas") {
                    continue;
                }
                let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if !is_valid_hosted_map_id(id) || loaded_v4_ids.contains(id) {
                    continue;
                }
                match V4Map::load(&self.directory, id, &path) {
                    Ok(Some((map, archive))) => {
                        let file_id = self.v4_maps.len() as u32;
                        for blk in &archive.indexed_blobs {
                            self.insert_v4_block(
                                blk.hash,
                                V4BlockLoc {
                                    file_id,
                                    offset: blk.abs_offset,
                                    length: blk.length,
                                },
                            );
                        }
                        loaded_v4_ids.insert(map.id.clone());
                        self.v4_maps.push(map);
                    }
                    Ok(None) => {}
                    Err(e) => {
                        self.had_skipped_maps = true;
                        eprintln!("Skipping hosted v4 map {id}: {e}");
                    }
                }
            }
        }

        // 2. Scan `hashtree/*.json` for legacy v3 Hashtree archives (optional when hosting v4-only).
        let hashtree_dir = self.directory.join("hashtree");
        self.hashtree_dir_stamp = FileStamp::of(&hashtree_dir);
        let existing_v3_ids: HashSet<String> = self.maps.iter().map(|m| m.id.clone()).collect();
        let mut added_v3 = false;
        match fs::read_dir(&hashtree_dir) {
            Ok(entries) => {
                for entry in entries {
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
                    if existing_v3_ids.contains(id) || loaded_v4_ids.contains(id) {
                        continue;
                    }
                    match Map::load(&self.directory, id, &path) {
                        Ok(map) => {
                            self.maps.push(map);
                            added_v3 = true;
                        }
                        Err(e) => {
                            self.had_skipped_maps = true;
                            eprintln!("Skipping hosted map {id}: {e}");
                        }
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        if added_v3 {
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
            self.fips_enabled = match cur_settings_stamp {
                None => self.allow_missing_settings,
                Some(_) => json(&settings_path)
                    .ok()
                    .is_some_and(|s| s["enabled"] == true),
            };
        }

        let access_path = self.directory.join("map-access.json");
        let cur_access_stamp = FileStamp::of(&access_path);
        if cur_access_stamp != self.access_stamp {
            self.access_stamp = cur_access_stamp;
            self.access = AccessPolicies::parse_file(&access_path);
        }

        let hosted_dir = self.directory.join("hosted");
        let cur_hosted_stamp = FileStamp::of(&hosted_dir);
        let hashtree_dir = self.directory.join("hashtree");
        let cur_hashtree_stamp = FileStamp::of(&hashtree_dir);
        if cur_hosted_stamp != self.hosted_dir_stamp
            || cur_hashtree_stamp != self.hashtree_dir_stamp
            || self.had_skipped_maps
        {
            let _ = self.scan_maps();
        }

        for m in &mut self.v4_maps {
            m.refresh_metadata(&self.directory, false);
        }
        for m in &mut self.maps {
            m.refresh_metadata(&self.directory, false);
        }
        self.last_checked = Instant::now();
    }

    /// Force an immediate rescan of `hosted/` and `hashtree/` directories plus live metadata refresh
    /// (invoked on `SIGHUP` or explicit reload).
    pub fn force_rescan(&mut self) {
        let _ = self.scan_maps();
        self.refresh_now();
    }

    /// Refresh live state and return current ready/v4 map, indexed block, and byte totals
    /// for `--status-file` telemetry.
    pub fn stats(&mut self) -> crate::telemetry::MapsStatusSnapshot {
        self.refresh_now();
        let mut v4_live_flags = Vec::with_capacity(self.v4_maps.len());
        let mut v4_count = 0usize;
        let mut total_bytes = 0u64;
        let mut all_v4_live = true;
        for m in &self.v4_maps {
            let live = m.job_live && m.fingerprint_ok;
            v4_live_flags.push(live);
            if live {
                v4_count += 1;
                total_bytes = total_bytes.saturating_add(m.file_len);
            } else {
                all_v4_live = false;
            }
        }
        let mut v3_count = 0usize;
        for m in &self.maps {
            if m.job_live && m.pub_live && m.fingerprint_ok {
                v3_count += 1;
                total_bytes = total_bytes.saturating_add(m.file_len);
            }
        }
        let indexed_blocks = if all_v4_live {
            self.v4_block_index.len()
        } else {
            self.v4_block_index
                .values()
                .filter(|entry| match entry {
                    V4IndexEntry::Single(loc) => v4_live_flags
                        .get(loc.file_id as usize)
                        .copied()
                        .unwrap_or(false),
                    V4IndexEntry::Multiple(list) => list.iter().any(|loc| {
                        v4_live_flags
                            .get(loc.file_id as usize)
                            .copied()
                            .unwrap_or(false)
                    }),
                })
                .count()
        };
        crate::telemetry::MapsStatusSnapshot {
            ready_count: v4_count + v3_count,
            v4_count,
            indexed_blocks,
            total_bytes,
        }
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
        let mut combined: Vec<CatalogOffer> = self
            .v4_maps
            .iter()
            .filter(|m| {
                m.fingerprint_ok && m.is_live_for(self.fips_enabled, &self.access, peer_pubkey)
            })
            .map(|m| CatalogOffer {
                offer: m.offer.clone(),
                extra_tags: m.extra_tags.clone(),
            })
            .chain(
                self.maps
                    .iter()
                    .filter(|m| {
                        m.fingerprint_ok
                            && m.is_live_for(self.fips_enabled, &self.access, peer_pubkey)
                    })
                    .map(|m| CatalogOffer {
                        offer: m.offer.clone(),
                        extra_tags: m.extra_tags.clone(),
                    }),
            )
            .collect();
        combined.sort_by_key(|c| {
            (
                c.offer["manifest"]["rasters"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty()),
                c.offer["manifest"]["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
                c.offer["id"].as_str().unwrap_or("").to_owned(),
            )
        });
        combined
    }

    /// Resolve an authorized hosted map ID for a Hashtree root or v4 snapshot/family Merkle root
    /// (public maps preferred first, then private maps authorized for `peer_pubkey` in `map-access.json`).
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
        // Prefer public maps first (v4 then v3), matching apps/server/discovery.ts liveMapsByRoot().
        if let Some(m) = self.v4_maps.iter().find(|m| {
            m.matches_root(root)
                && m.fingerprint_ok
                && m.job_live
                && !self.access.is_private(&m.id)
        }) {
            return Some(m.id.clone());
        }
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
        if let Some(m) = self.v4_maps.iter().find(|m| {
            m.matches_root(root)
                && m.fingerprint_ok
                && m.job_live
                && self.access.is_private(&m.id)
                && self.access.can_access(&m.id, peer_pubkey)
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

        // Fast path: direct O(1) sha256 -> (fileId, offset, length) lookup across `.atlas` v4 archives.
        if let Some(entry) = self.v4_block_index.get(&expected) {
            let locs: Vec<V4BlockLoc> = match entry {
                V4IndexEntry::Single(loc) => vec![*loc],
                V4IndexEntry::Multiple(list) => list.clone(),
            };
            let mut saw_tampered_live = false;
            for loc in locs {
                let m = &mut self.v4_maps[loc.file_id as usize];
                if !m.is_live_for(self.fips_enabled, &self.access, peer_pubkey) {
                    continue;
                }
                if !m.fingerprint_ok {
                    saw_tampered_live = true;
                    continue;
                }
                ensure!(
                    loc.length > 0 && loc.length <= MAX_BLOB as u64,
                    "Indexed blob exceeds native bound"
                );
                ensure!(
                    loc.offset
                        .checked_add(loc.length)
                        .is_some_and(|n| n <= m.file_len),
                    "Indexed range exceeds file"
                );
                let mut data = vec![0u8; loc.length as usize];
                if let Err(err) = m.file.read_exact_at(&mut data, loc.offset) {
                    m.fingerprint_ok = false;
                    return Err(err).context("Hosted map archive read failed; file may have changed");
                }
                if self.verify_served_blobs {
                    verify(&data, &expected)?;
                }
                return Ok(Some(data));
            }
            ensure!(
                !saw_tampered_live,
                "Hosted map changed; republish before reading"
            );
        }

        // Legacy v3 fallback via Hashtree SQLite index.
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

    #[test]
    fn indexes_v4_archive_directly_with_zero_hashtree_sqlite_and_coexists_with_v3() {
        use crate::atlas_v4::{
            IndexCodec, TilePackDescriptor, compress_zstd,
            test_builder::{TestFamilySpec, TestInputBlock, build_v4_archive},
        };

        let dir = std::env::temp_dir().join(format!(
            "atlas-host-store-v4-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        // Deliberately DO NOT create `hashtree/` directory or any SQLite database!
        for p in ["hosted", "fips"] {
            fs::create_dir_all(dir.join(p)).unwrap();
        }
        fs::write(
            dir.join("fips/settings.json"),
            json!({"enabled": true}).to_string(),
        )
        .unwrap();

        let shared_til3 = compress_zstd(b"TIL3\x00\x00\x00\x00\x00\x00shared-roads-tile");
        let tpk1_block = compress_zstd(b"TPK1\x04\x01\x00\x0a\x00\x00\x00TIL3-pack!");
        let search_block = br#"{"places":["Vienna"]}"#.to_vec();

        let pub_v4 = build_v4_archive(
            "V4 Public Alps",
            [15.3, 47.6, 15.72, 48.12],
            0,
            16,
            vec![
                TestFamilySpec {
                    id: "tile:roads".into(),
                    schema_id: "atlas/tile".into(),
                    schema_version: 3,
                    encoding: "atlas-til3".into(),
                    block_prefix: "tile/roads/".into(),
                    bounds: [15.3, 47.6, 15.72, 48.12],
                    min_zoom: Some(0),
                    max_zoom: Some(16),
                    tile_pack: Some(TilePackDescriptor {
                        min_zoom: 14,
                        pack_size: 4,
                    }),
                    blocks: vec![
                        TestInputBlock {
                            key: "tile/roads/10/556/356".into(),
                            stored_bytes: shared_til3.clone(),
                            codec: IndexCodec::Zstd,
                            raw_length: 27,
                            features: 3,
                            spatial: Some(("tile/roads".into(), 10, 556, 356)),
                        },
                        TestInputBlock {
                            key: "tile/roads/14/p/2224/1424".into(),
                            stored_bytes: tpk1_block.clone(),
                            codec: IndexCodec::Zstd,
                            raw_length: 21,
                            features: 12,
                            spatial: Some(("tile/roads/p".into(), 14, 2224, 1424)),
                        },
                    ],
                },
                TestFamilySpec {
                    id: "search".into(),
                    schema_id: "atlas/search".into(),
                    schema_version: 1,
                    encoding: "atlas-search".into(),
                    block_prefix: "search/".into(),
                    bounds: [15.3, 47.6, 15.72, 48.12],
                    min_zoom: None,
                    max_zoom: None,
                    tile_pack: None,
                    blocks: vec![TestInputBlock {
                        key: "search/locations".into(),
                        stored_bytes: search_block.clone(),
                        codec: IndexCodec::Raw,
                        raw_length: search_block.len() as u64,
                        features: 1,
                        spatial: None,
                    }],
                },
            ],
            true,
        )
        .unwrap();

        fs::write(dir.join(format!("hosted/{ID}.atlas")), &pub_v4.bytes).unwrap();
        fs::write(
            dir.join(format!("hosted/{ID}.json")),
            json!({
                "state": "ready",
                "served": true,
                "manifest": { "snapshot": pub_v4.snapshot }
            })
            .to_string(),
        )
        .unwrap();

        // Also add a PRIVATE v4 map sharing `shared_til3` plus a private-only block.
        let priv_only = compress_zstd(b"TIL3\x00\x00\x00\x00\x00\x00private-secret-tile");
        let priv_v4 = build_v4_archive(
            "V4 Private Topo",
            [15.3, 47.6, 15.72, 48.12],
            0,
            16,
            vec![TestFamilySpec {
                id: "tile:roads".into(),
                schema_id: "atlas/tile".into(),
                schema_version: 3,
                encoding: "atlas-til3".into(),
                block_prefix: "tile/roads/".into(),
                bounds: [15.3, 47.6, 15.72, 48.12],
                min_zoom: Some(0),
                max_zoom: Some(16),
                tile_pack: None,
                blocks: vec![
                    TestInputBlock {
                        key: "tile/roads/10/556/356".into(),
                        stored_bytes: shared_til3.clone(),
                        codec: IndexCodec::Zstd,
                        raw_length: 27,
                        features: 3,
                        spatial: Some(("tile/roads".into(), 10, 556, 356)),
                    },
                    TestInputBlock {
                        key: "tile/roads/10/557/356".into(),
                        stored_bytes: priv_only.clone(),
                        codec: IndexCodec::Zstd,
                        raw_length: 29,
                        features: 2,
                        spatial: Some(("tile/roads".into(), 10, 557, 356)),
                    },
                ],
            }],
            true,
        )
        .unwrap();
        fs::write(dir.join(format!("hosted/{ID2}.atlas")), &priv_v4.bytes).unwrap();
        fs::write(
            dir.join(format!("hosted/{ID2}.json")),
            json!({
                "state": "ready",
                "served": true,
                "manifest": { "snapshot": priv_v4.snapshot }
            })
            .to_string(),
        )
        .unwrap();

        let authed_peer = "44".repeat(32);
        let stranger = "55".repeat(32);
        fs::write(
            dir.join("map-access.json"),
            json!({
                "version": 1,
                "maps": {
                    ID2: {
                        "visibility": "private",
                        "allowedPubkeys": [format!("02{authed_peer}")],
                        "tokens": []
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        assert!(!dir.join("hashtree").exists());
        let mut store = HostStore::open(&dir)
            .unwrap()
            .with_verify_served_blobs(true)
            .with_refresh_ttl(Duration::from_millis(10));
        assert_eq!(store.v4_map_count(), 2);
        assert!(store.v4_indexed_block_count() >= 9);

        // Anonymous peer sees ONLY the public v4 map, with exact v4 catalog JSON fields!
        let offers_anon = store.offers_for_peer(None);
        assert_eq!(offers_anon.len(), 1);
        assert_eq!(offers_anon[0]["id"], ID);
        assert_eq!(offers_anon[0]["formatVersion"], 4);
        assert_eq!(offers_anon[0]["url"], format!("atlas-v4://{}", pub_v4.snapshot));
        assert!(offers_anon[0].get("hashtree").is_none());
        let fams = offers_anon[0]["families"].as_array().unwrap();
        assert_eq!(fams.len(), 2);
        assert_eq!(fams[0]["id"], "tile:roads");
        assert_eq!(fams[0]["merkleRoot"], pub_v4.families[0].merkle_root);
        assert_eq!(
            fams[0]["directoryRootHash"],
            pub_v4.families[0].directory_root_hash
        );
        assert!(fams[0].get("directoryRootOffset").is_none());
        assert_eq!(fams[0]["tilePack"], json!({"minZoom": 14, "packSize": 4}));

        // Fetch every public FAM1, PAG1, and payload block directly by sha256 (zero overfetch!).
        for fam1_h in &pub_v4.fam1_hashes {
            let h = hex::encode(fam1_h);
            let bytes = store.get(&h).unwrap().expect("FAM1 must resolve");
            assert_eq!(Sha256::digest(&bytes).as_slice(), fam1_h);
        }
        for pag1_h in &pub_v4.pag1_hashes {
            let h = hex::encode(pag1_h);
            let bytes = store.get(&h).unwrap().expect("PAG1 must resolve");
            assert_eq!(Sha256::digest(&bytes).as_slice(), pag1_h);
        }
        for (_k, pay_h, expected) in &pub_v4.payload_hashes {
            let h = hex::encode(pay_h);
            let bytes = store.get(&h).unwrap().expect("payload must resolve");
            assert_eq!(&bytes, expected);
        }

        // Shared block resolves even for unauthorized peer (via public map),
        // while private-only block is denied to unauthorized peer and served to authorized peer!
        let shared_hash = hex::encode(Sha256::digest(&shared_til3));
        let priv_only_hash = hex::encode(Sha256::digest(&priv_only));
        assert_eq!(
            store.get_for_peer(&shared_hash, Some(&stranger)).unwrap().unwrap(),
            shared_til3
        );
        assert!(
            store
                .get_for_peer(&priv_only_hash, Some(&stranger))
                .unwrap()
                .is_none()
        );
        assert_eq!(store.offers_for_peer(Some(&authed_peer)).len(), 2);
        assert_eq!(
            store
                .get_for_peer(&priv_only_hash, Some(&authed_peer))
                .unwrap()
                .unwrap(),
            priv_only
        );

        // `resolve_map_id_for_root` matches both v4 snapshot and family merkleRoot cleanly.
        assert_eq!(
            store.resolve_map_id_for_root(&pub_v4.snapshot, None).as_deref(),
            Some(ID)
        );
        assert_eq!(
            store
                .resolve_map_id_for_root(&pub_v4.families[0].merkle_root, None)
                .as_deref(),
            Some(ID)
        );
        assert_eq!(store.resolve_map_id_for_root(&priv_v4.snapshot, None), None);
        assert_eq!(
            store
                .resolve_map_id_for_root(&priv_v4.snapshot, Some(&authed_peer))
                .as_deref(),
            Some(ID2)
        );

        // Hot-adding a legacy v3 map in `hashtree/` coexists seamlessly alongside v4!
        fs::create_dir_all(dir.join("hashtree")).unwrap();
        let v3_id = "33333333-3333-3333-3333-333333333333";
        let v3_bytes = b"ATLAS001 legacy v3 coexistence blob".to_vec();
        let v3_root = Fixture::write_map(&dir, v3_id, "Legacy V3", &v3_bytes, true);
        std::thread::sleep(Duration::from_millis(15));
        assert_eq!(store.offers_for_peer(None).len(), 2);
        assert_eq!(store.get(&v3_root).unwrap().unwrap(), v3_bytes);

        // Withdrawing v4 via `served: false` takes effect without restart!
        fs::write(
            dir.join(format!("hosted/{ID}.json")),
            json!({
                "state": "ready",
                "served": false,
                "manifest": { "snapshot": pub_v4.snapshot }
            })
            .to_string(),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(15));
        let fam1_hex = hex::encode(pub_v4.fam1_hashes[0]);
        assert!(store.get(&fam1_hex).unwrap().is_none());

        // Re-enable and tamper archive on disk -> must fail closed!
        fs::write(
            dir.join(format!("hosted/{ID}.json")),
            json!({
                "state": "ready",
                "served": true,
                "manifest": { "snapshot": pub_v4.snapshot }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(dir.join(format!("hosted/{ID}.atlas")), b"corrupted").unwrap();
        std::thread::sleep(Duration::from_millis(15));
        assert!(store.get(&fam1_hex).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_allow_empty_and_dynamic_v4_stats_pick_up_newly_completed_map() {
        use crate::atlas_v4::{
            IndexCodec, compress_zstd,
            test_builder::{TestFamilySpec, TestInputBlock, build_v4_archive},
        };

        let dir = std::env::temp_dir().join(format!(
            "atlas-host-store-empty-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        // Fresh server: neither `hosted/` nor `fips/settings.json` exist yet.
        let mut store = HostStore::open_allow_empty(&dir)
            .unwrap()
            .with_refresh_ttl(Duration::from_millis(10));
        let empty = store.stats();
        assert_eq!(empty.ready_count, 0);
        assert_eq!(empty.v4_count, 0);
        assert_eq!(empty.indexed_blocks, 0);
        assert_eq!(empty.total_bytes, 0);
        assert!(store.offers_for_peer(None).is_empty());

        // Map starts building (archive written, job JSON still state="building").
        fs::create_dir_all(dir.join("hosted")).unwrap();
        let tile = compress_zstd(b"TIL3\x00\x00\x00\x00\x00\x00dynamic-hot-v4-tile");
        let built = build_v4_archive(
            "Hot Completed V4",
            [15.3, 47.6, 15.72, 48.12],
            0,
            16,
            vec![TestFamilySpec {
                id: "tile:roads".into(),
                schema_id: "atlas/tile".into(),
                schema_version: 3,
                encoding: "atlas-til3".into(),
                block_prefix: "tile/roads/".into(),
                bounds: [15.3, 47.6, 15.72, 48.12],
                min_zoom: Some(0),
                max_zoom: Some(16),
                tile_pack: None,
                blocks: vec![TestInputBlock {
                    key: "tile/roads/10/556/356".into(),
                    stored_bytes: tile.clone(),
                    codec: IndexCodec::Zstd,
                    raw_length: 29,
                    features: 1,
                    spatial: Some(("tile/roads".into(), 10, 556, 356)),
                }],
            }],
            true,
        )
        .unwrap();
        fs::write(dir.join(format!("hosted/{ID}.atlas")), &built.bytes).unwrap();
        fs::write(
            dir.join(format!("hosted/{ID}.json")),
            json!({
                "state": "building",
                "served": true,
                "manifest": { "snapshot": built.snapshot }
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(store.stats().ready_count, 0);

        // Build finishes and flips state to "ready" in place -> stats() and offers pick it up!
        fs::write(
            dir.join(format!("hosted/{ID}.json")),
            json!({
                "state": "ready",
                "served": true,
                "manifest": { "snapshot": built.snapshot }
            })
            .to_string(),
        )
        .unwrap();
        let live = store.stats();
        assert_eq!(live.ready_count, 1);
        assert_eq!(live.v4_count, 1);
        assert!(live.indexed_blocks >= 3);
        assert_eq!(live.total_bytes, built.bytes.len() as u64);
        assert_eq!(store.offers_for_peer(None).len(), 1);

        // Writing explicit fips/settings.json {"enabled": false} disables serving.
        fs::create_dir_all(dir.join("fips")).unwrap();
        fs::write(dir.join("fips/settings.json"), r#"{"enabled":false}"#).unwrap();
        assert!(store.offers_for_peer(None).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
