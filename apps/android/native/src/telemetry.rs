//! Unified identity key loading, server profile metadata, live atomic telemetry counters,
//! bounded recent-events ring buffer, and atomic `--status-file` JSON snapshots.
use crate::{datagram_v3::V3_DATAGRAM_PORT, rpc::FIPS_RPC_PORT, uplinks::Uplink};
use anyhow::{Context, Result, bail, ensure};
use fips_core::{FipsEndpointPeer, Identity, decode_nsec, decode_secret};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicU16, AtomicU64, AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

/// Maximum number of recent operational events retained in `NativeStatusSnapshot::recent_events`.
pub const MAX_RECENT_EVENTS: usize = 50;

const MAX_IDENTITY_FILE_BYTES: u64 = 4096;
const MAX_PROFILE_FILE_BYTES: u64 = 64 * 1024;
const MAX_PROFILE_FIELD_CHARS: usize = 2048;

/// Derived public identifiers for a unified Nostr/FIPS secret key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IdentityInfo {
    pub npub: String,
    pub pubkey_hex: String,
    pub fips_address: String,
}

/// Parse a unified server Nostr private key from either 64-char hex or Bech32 `nsec1...`,
/// trimming surrounding whitespace and newlines.
pub fn parse_identity_secret(raw: &str) -> Result<[u8; 32]> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "Identity key is empty");

    let bytes = if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("nsec1") {
        let sk = decode_nsec(trimmed).context("Invalid Bech32 nsec identity key")?;
        sk.secret_bytes()
    } else if trimmed.len() == 64 {
        let lower = trimmed.to_ascii_lowercase();
        let sk = decode_secret(&lower).context("Invalid 64-char hex identity key")?;
        sk.secret_bytes()
    } else {
        bail!(
            "Identity key must be a 64-character hex secret or Bech32 nsec1... key (got {} chars)",
            trimmed.len()
        );
    };

    // Also validate against this crate's secp256k1 context used for Schnorr catalog signing.
    secp256k1::SecretKey::from_slice(&bytes).context("Secret key outside secp256k1 curve order")?;
    Ok(bytes)
}

/// Read and parse a unified server Nostr private key file (`--identity-key <path>`).
pub fn load_identity_key_file(path: &Path) -> Result<[u8; 32]> {
    let meta = fs::metadata(path)
        .with_context(|| format!("Failed to stat identity key file {}", path.display()))?;
    ensure!(
        meta.is_file(),
        "Identity key path is not a regular file: {}",
        path.display()
    );
    ensure!(
        meta.len() <= MAX_IDENTITY_FILE_BYTES,
        "Identity key file {} exceeds {} bytes",
        path.display(),
        MAX_IDENTITY_FILE_BYTES
    );
    let raw = fs::read_to_string(path)
        .with_context(|| format!("Failed to read identity key file {}", path.display()))?;
    parse_identity_secret(&raw)
        .with_context(|| format!("Failed to parse identity key from {}", path.display()))
}

/// Derive canonical `npub`, 64-char lowercase x-only `pubkeyHex`, and `fd...` `fipsAddress`.
pub fn derive_identity_info(secret: &[u8; 32]) -> Result<IdentityInfo> {
    let identity = Identity::from_secret_bytes(secret).context("Invalid secret key bytes")?;
    Ok(IdentityInfo {
        npub: identity.npub(),
        pubkey_hex: identity.pubkey().to_string(),
        fips_address: identity.address().to_string(),
    })
}

/// Optional server profile metadata loaded from `--server-profile <path>` (`server-profile.json`)
/// and embedded as `"server": { ... }` inside signed FIPS catalog announcements.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

fn clean_profile_field(value: Option<String>) -> Option<String> {
    let s = value?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= MAX_PROFILE_FIELD_CHARS {
        Some(trimmed.to_owned())
    } else {
        Some(trimmed.chars().take(MAX_PROFILE_FIELD_CHARS).collect())
    }
}

impl ServerProfile {
    /// Trim whitespace and drop empty fields; returns `None` when no fields are populated.
    pub fn normalized(self) -> Option<Self> {
        let profile = Self {
            name: clean_profile_field(self.name),
            image: clean_profile_field(self.image),
            description: clean_profile_field(self.description),
            website: clean_profile_field(self.website),
            region: clean_profile_field(self.region),
        };
        if profile.is_empty() {
            None
        } else {
            Some(profile)
        }
    }

    pub fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.image.is_none()
            && self.description.is_none()
            && self.website.is_none()
            && self.region.is_none()
    }

    /// Serialize into the `"server"` JSON object embedded inside catalog announcements.
    pub fn to_catalog_json(&self) -> Option<Value> {
        let normalized = self.clone().normalized()?;
        serde_json::to_value(normalized).ok()
    }
}

/// Shared live-reloadable server profile holder.
pub type SharedServerProfile = Arc<RwLock<Option<ServerProfile>>>;

/// Load optional `server-profile.json`. Missing files return `Ok(None)` cleanly.
pub fn load_server_profile(path: &Path) -> Result<Option<ServerProfile>> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(err)
                .with_context(|| format!("Failed reading server profile {}", path.display()));
        }
    };
    ensure!(
        bytes.len() as u64 <= MAX_PROFILE_FILE_BYTES,
        "Server profile {} exceeds {} bytes",
        path.display(),
        MAX_PROFILE_FILE_BYTES
    );
    let parsed: ServerProfile = serde_json::from_slice(&bytes)
        .with_context(|| format!("Invalid JSON in server profile {}", path.display()))?;
    Ok(parsed.normalized())
}

/// Convert Unix epoch milliseconds into ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_unix_millis_iso8601(millis: u128) -> String {
    let total_secs = (millis / 1000) as u64;
    let ms = (millis % 1000) as u32;
    let days = (total_secs / 86_400) as i64;
    let rem_secs = (total_secs % 86_400) as u32;
    let hour = rem_secs / 3600;
    let minute = (rem_secs % 3600) / 60;
    let second = rem_secs % 60;

    // Howard Hinnant's civil_from_days algorithm (proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

/// Format a `SystemTime` as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_iso8601_utc(ts: SystemTime) -> String {
    let millis = ts
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    format_unix_millis_iso8601(millis)
}

/// Current wall-clock timestamp formatted as ISO-8601 UTC.
pub fn now_iso8601() -> String {
    format_iso8601_utc(SystemTime::now())
}

/// One operational event in the bounded `recentEvents` ring buffer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelemetryEvent {
    pub at: String,
    pub level: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UplinkStatusEntry {
    pub address: String,
    pub npub: String,
    pub connected: bool,
    pub rtt_ms: Option<u64>,
    pub last_seen_at: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapsStatusSnapshot {
    pub ready_count: usize,
    pub v4_count: usize,
    pub indexed_blocks: usize,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatagramStatusSnapshot {
    pub port: u16,
    pub requests: u64,
    pub chunks_sent: u64,
    pub fec_recoveries: u64,
    pub bytes_sent: u64,
    pub active_peers: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcStatusSnapshot {
    pub port: u16,
    pub requests: u64,
    pub errors: u64,
}

/// Exact version-1 JSON payload atomically written to `--status-file <path>`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatusSnapshot {
    pub version: u32,
    pub updated_at: String,
    pub pid: u32,
    pub npub: String,
    pub pubkey_hex: String,
    pub fips_address: String,
    pub state: String,
    pub uplinks: Vec<UplinkStatusEntry>,
    pub maps: MapsStatusSnapshot,
    pub datagram: DatagramStatusSnapshot,
    pub rpc: RpcStatusSnapshot,
    pub recent_events: Vec<TelemetryEvent>,
}

/// Shared lock-free atomic counters + bounded event ring buffer for `atlas-peer`.
pub struct PeerTelemetry {
    datagram_port: AtomicU16,
    datagram_requests: AtomicU64,
    datagram_chunks_sent: AtomicU64,
    datagram_fec_recoveries: AtomicU64,
    datagram_bytes_sent: AtomicU64,
    datagram_active_peers: AtomicUsize,

    blob_requests: AtomicU64,
    blob_bytes_sent: AtomicU64,
    blob_active_conns: AtomicUsize,

    rpc_port: AtomicU16,
    rpc_requests: AtomicU64,
    rpc_errors: AtomicU64,

    events: Mutex<VecDeque<TelemetryEvent>>,
}

impl Default for PeerTelemetry {
    fn default() -> Self {
        Self::new(V3_DATAGRAM_PORT, FIPS_RPC_PORT)
    }
}

impl PeerTelemetry {
    pub fn new(datagram_port: u16, rpc_port: u16) -> Self {
        Self {
            datagram_port: AtomicU16::new(datagram_port),
            datagram_requests: AtomicU64::new(0),
            datagram_chunks_sent: AtomicU64::new(0),
            datagram_fec_recoveries: AtomicU64::new(0),
            datagram_bytes_sent: AtomicU64::new(0),
            datagram_active_peers: AtomicUsize::new(0),
            blob_requests: AtomicU64::new(0),
            blob_bytes_sent: AtomicU64::new(0),
            blob_active_conns: AtomicUsize::new(0),
            rpc_port: AtomicU16::new(rpc_port),
            rpc_requests: AtomicU64::new(0),
            rpc_errors: AtomicU64::new(0),
            events: Mutex::new(VecDeque::with_capacity(MAX_RECENT_EVENTS)),
        }
    }

    pub fn record_datagram_request(&self) {
        self.datagram_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_datagram_chunk_sent(&self, wire_bytes: usize, is_fec_or_repair: bool) {
        self.datagram_chunks_sent.fetch_add(1, Ordering::Relaxed);
        self.datagram_bytes_sent
            .fetch_add(wire_bytes as u64, Ordering::Relaxed);
        if is_fec_or_repair {
            self.datagram_fec_recoveries.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn record_datagram_control_sent(&self, wire_bytes: usize) {
        self.datagram_bytes_sent
            .fetch_add(wire_bytes as u64, Ordering::Relaxed);
    }

    pub fn set_datagram_active_peers(&self, active: usize) {
        self.datagram_active_peers.store(active, Ordering::Relaxed);
    }

    pub fn record_blob_request(&self) {
        self.blob_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_blob_bytes_sent(&self, bytes: usize) {
        self.blob_bytes_sent
            .fetch_add(bytes as u64, Ordering::Relaxed);
    }

    pub fn set_blob_active_conns(&self, active: usize) {
        self.blob_active_conns.store(active, Ordering::Relaxed);
    }

    pub fn blob_requests(&self) -> u64 {
        self.blob_requests.load(Ordering::Relaxed)
    }

    pub fn blob_bytes_sent(&self) -> u64 {
        self.blob_bytes_sent.load(Ordering::Relaxed)
    }

    pub fn blob_active_conns(&self) -> usize {
        self.blob_active_conns.load(Ordering::Relaxed)
    }

    pub fn record_rpc_request(&self) {
        self.rpc_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_rpc_error(&self) {
        self.rpc_errors.fetch_add(1, Ordering::Relaxed);
    }

    pub fn push_event(&self, level: &str, message: impl Into<String>) {
        self.push_event_at(now_iso8601(), level, message);
    }

    pub fn push_event_at(&self, at: String, level: &str, message: impl Into<String>) {
        let Ok(mut guard) = self.events.lock() else {
            return;
        };
        if guard.len() >= MAX_RECENT_EVENTS {
            guard.pop_front();
        }
        guard.push_back(TelemetryEvent {
            at,
            level: level.to_owned(),
            message: message.into(),
        });
    }

    pub fn recent_events(&self) -> Vec<TelemetryEvent> {
        self.events
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn datagram_snapshot(&self) -> DatagramStatusSnapshot {
        DatagramStatusSnapshot {
            port: self.datagram_port.load(Ordering::Relaxed),
            requests: self.datagram_requests.load(Ordering::Relaxed),
            chunks_sent: self.datagram_chunks_sent.load(Ordering::Relaxed),
            fec_recoveries: self.datagram_fec_recoveries.load(Ordering::Relaxed),
            bytes_sent: self.datagram_bytes_sent.load(Ordering::Relaxed),
            active_peers: self.datagram_active_peers.load(Ordering::Relaxed),
        }
    }

    pub fn rpc_snapshot(&self) -> RpcStatusSnapshot {
        RpcStatusSnapshot {
            port: self.rpc_port.load(Ordering::Relaxed),
            requests: self.rpc_requests.load(Ordering::Relaxed),
            errors: self.rpc_errors.load(Ordering::Relaxed),
        }
    }

    pub fn build_snapshot(
        &self,
        identity: &IdentityInfo,
        is_starting: bool,
        uplinks: Vec<UplinkStatusEntry>,
        maps: MapsStatusSnapshot,
    ) -> NativeStatusSnapshot {
        let state = compute_peer_state(is_starting, &uplinks).to_owned();
        NativeStatusSnapshot {
            version: 1,
            updated_at: now_iso8601(),
            pid: std::process::id(),
            npub: identity.npub.clone(),
            pubkey_hex: identity.pubkey_hex.clone(),
            fips_address: identity.fips_address.clone(),
            state,
            uplinks,
            maps,
            datagram: self.datagram_snapshot(),
            rpc: self.rpc_snapshot(),
            recent_events: self.recent_events(),
        }
    }
}

/// Compute `state` per Host Console v4 spec:
/// - `"starting"` during boot
/// - `"online"` when running with >= 1 connected uplink OR standalone (0 uplinks configured)
/// - `"degraded"` when >= 1 uplinks are configured but none are currently connected
pub fn compute_peer_state(is_starting: bool, uplinks: &[UplinkStatusEntry]) -> &'static str {
    if is_starting {
        return "starting";
    }
    if uplinks.is_empty() || uplinks.iter().any(|u| u.connected) {
        "online"
    } else {
        "degraded"
    }
}

/// Map configured uplinks against live `FipsEndpoint::peers()` observations, updating
/// `last_seen_at` for connected peers and recording connection state transitions.
pub fn build_uplink_status_entries(
    configured: &[Uplink],
    observed: &[FipsEndpointPeer],
    last_seen: &mut HashMap<String, String>,
    prev_connected: &mut HashMap<String, bool>,
    telemetry: &PeerTelemetry,
    now_iso: &str,
) -> Vec<UplinkStatusEntry> {
    let mut entries = Vec::with_capacity(configured.len());
    for uplink in configured {
        let active = observed
            .iter()
            .find(|p| p.npub == uplink.peer && p.connected);
        let connected = active.is_some();
        let rtt_ms = active.and_then(|p| p.srtt_ms);
        if connected {
            last_seen.insert(uplink.peer.clone(), now_iso.to_owned());
        }
        let was_connected = prev_connected.insert(uplink.peer.clone(), connected);
        if was_connected != Some(connected) {
            if connected {
                let rtt_note = rtt_ms
                    .map(|ms| format!(" ({ms} ms RTT)"))
                    .unwrap_or_default();
                telemetry.push_event(
                    "info",
                    format!(
                        "Connected to uplink {} ({}){}",
                        uplink.address, uplink.peer, rtt_note
                    ),
                );
            } else if was_connected == Some(true) {
                telemetry.push_event(
                    "warn",
                    format!("Disconnected from uplink {} ({})", uplink.address, uplink.peer),
                );
            }
        }
        entries.push(UplinkStatusEntry {
            address: uplink.address.clone(),
            npub: uplink.peer.clone(),
            connected,
            rtt_ms,
            last_seen_at: last_seen.get(&uplink.peer).cloned(),
        });
    }
    entries
}

/// Companion temporary path `<path>.tmp` used for atomic status-file replacement.
pub fn status_tmp_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".tmp");
    PathBuf::from(os)
}

/// Atomically serialize `NativeStatusSnapshot` to `<path>.tmp`, sync, and rename onto `<path>`.
pub fn write_status_file_atomic(path: &Path, snapshot: &NativeStatusSnapshot) -> Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .with_context(|| format!("Create status directory {}", parent.display()))?;
    }
    let bytes = serde_json::to_vec_pretty(snapshot)?;
    let tmp = status_tmp_path(path);
    let mut file = fs::File::create(&tmp)
        .with_context(|| format!("Create temp status file {}", tmp.display()))?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp, path)
        .with_context(|| format!("Rename {} to {}", tmp.display(), path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use fips_core::encode_nsec;

    fn temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "atlas-telemetry-{tag}-{}-{n}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn identity_key_parses_64_hex_and_bech32_nsec_with_whitespace_and_matches_npub() {
        let raw_bytes: [u8; 32] = [
            0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee,
            0xff, 0x01, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0,
            0xd0, 0xe0, 0xf0, 0x02,
        ];
        let hex_lower = hex::encode(raw_bytes);
        let hex_upper_padded = format!("  \n{}\r\n\t", hex_lower.to_ascii_uppercase());
        let fips_sk = decode_secret(&hex_lower).unwrap();
        let nsec = encode_nsec(&fips_sk);
        let nsec_padded = format!("  {nsec}\n");
        let nsec_upper = format!("{}\n", nsec.to_ascii_uppercase());

        assert_eq!(parse_identity_secret(&hex_lower).unwrap(), raw_bytes);
        assert_eq!(parse_identity_secret(&hex_upper_padded).unwrap(), raw_bytes);
        assert_eq!(parse_identity_secret(&nsec).unwrap(), raw_bytes);
        assert_eq!(parse_identity_secret(&nsec_padded).unwrap(), raw_bytes);
        assert_eq!(parse_identity_secret(&nsec_upper).unwrap(), raw_bytes);

        // Verify file loader for both 64-hex and nsec1... and verify identical npub + pubkeyHex.
        let dir = temp_dir("identity");
        let hex_path = dir.join("hex.key");
        let nsec_path = dir.join("nsec.key");
        fs::write(&hex_path, &hex_upper_padded).unwrap();
        fs::write(&nsec_path, &nsec_padded).unwrap();

        let from_hex = load_identity_key_file(&hex_path).unwrap();
        let from_nsec = load_identity_key_file(&nsec_path).unwrap();
        assert_eq!(from_hex, raw_bytes);
        assert_eq!(from_nsec, raw_bytes);

        let info_hex = derive_identity_info(&from_hex).unwrap();
        let info_nsec = derive_identity_info(&from_nsec).unwrap();
        assert_eq!(info_hex, info_nsec);
        assert!(info_hex.npub.starts_with("npub1"));
        assert_eq!(info_hex.pubkey_hex.len(), 64);
        assert!(info_hex.fips_address.starts_with("fd"));

        // Confirm x-only pubkey matches secp256k1 catalog signer keypair identically.
        let secp = secp256k1::Secp256k1::new();
        let kp = secp256k1::Keypair::from_secret_key(
            &secp,
            &secp256k1::SecretKey::from_slice(&raw_bytes).unwrap(),
        );
        assert_eq!(info_hex.pubkey_hex, kp.x_only_public_key().0.to_string());

        // Reject invalid inputs: empty, wrong length, zero scalar, bad checksum, npub instead of nsec.
        assert!(parse_identity_secret("").is_err());
        assert!(parse_identity_secret("   \n").is_err());
        assert!(parse_identity_secret("abcd").is_err());
        assert!(parse_identity_secret(&"00".repeat(32)).is_err());
        assert!(parse_identity_secret(&info_hex.npub).is_err());
        assert!(parse_identity_secret("nsec1invalidchecksum0000000000000000000000").is_err());
        assert!(load_identity_key_file(&dir.join("missing.key")).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_profile_loads_normalizes_ignores_unknown_fields_and_missing_files() {
        let dir = temp_dir("profile");
        // Missing file returns Ok(None).
        assert_eq!(
            load_server_profile(&dir.join("server-profile.json")).unwrap(),
            None
        );

        let path = dir.join("server-profile.json");
        fs::write(
            &path,
            serde_json::json!({
                "name": "  Alpine Atlas Node  ",
                "description": "Community Europe v4 host",
                "image": "https://maps.example.com/logo.png",
                "website": "https://maps.example.com",
                "region": "eu-central",
                "updatedAt": "2026-12-08T08:00:00Z"
            })
            .to_string(),
        )
        .unwrap();

        let profile = load_server_profile(&path).unwrap().expect("profile loaded");
        assert_eq!(profile.name.as_deref(), Some("Alpine Atlas Node"));
        assert_eq!(
            profile.description.as_deref(),
            Some("Community Europe v4 host")
        );
        assert_eq!(
            profile.image.as_deref(),
            Some("https://maps.example.com/logo.png")
        );
        assert_eq!(profile.website.as_deref(), Some("https://maps.example.com"));
        assert_eq!(profile.region.as_deref(), Some("eu-central"));

        let embedded = profile.to_catalog_json().unwrap();
        assert_eq!(embedded["name"], "Alpine Atlas Node");
        assert!(embedded.get("updatedAt").is_none());

        // All-blank fields normalize to None.
        fs::write(&path, r#"{"name":"   ","description":"","image":null}"#).unwrap();
        assert_eq!(load_server_profile(&path).unwrap(), None);

        // Corrupt JSON returns Err.
        fs::write(&path, b"{not valid json").unwrap();
        assert!(load_server_profile(&path).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn formats_iso8601_utc_accurately_across_epochs_and_leap_years() {
        assert_eq!(format_unix_millis_iso8601(0), "1970-01-01T00:00:00.000Z");
        // 2000-02-29T12:34:56.789Z (leap day on century divisible by 400)
        // Days from 1970-01-01 to 2000-02-29 = 11016
        let leap_ms = (11_016u128 * 86_400 + 12 * 3600 + 34 * 60 + 56) * 1000 + 789;
        assert_eq!(
            format_unix_millis_iso8601(leap_ms),
            "2000-02-29T12:34:56.789Z"
        );
        // 2024-02-29T23:59:59.001Z (19782 days)
        let leap_2024_ms = (19_782u128 * 86_400 + 23 * 3600 + 59 * 60 + 59) * 1000 + 1;
        assert_eq!(
            format_unix_millis_iso8601(leap_2024_ms),
            "2024-02-29T23:59:59.001Z"
        );
    }

    #[test]
    fn telemetry_counters_ring_buffer_state_machine_and_atomic_status_file() {
        let tel = PeerTelemetry::default();
        tel.record_datagram_request();
        tel.record_datagram_request();
        tel.record_datagram_chunk_sent(1040, false);
        tel.record_datagram_chunk_sent(1040, true);
        tel.record_datagram_control_sent(8);
        tel.set_datagram_active_peers(3);
        tel.record_rpc_request();
        tel.record_rpc_request();
        tel.record_rpc_error();

        // Push 65 events -> ring buffer stays capped at 50 with oldest evicted.
        for i in 0..65 {
            tel.push_event("info", format!("evt-{i}"));
        }
        let events = tel.recent_events();
        assert_eq!(events.len(), MAX_RECENT_EVENTS);
        assert_eq!(events.first().unwrap().message, "evt-15");
        assert_eq!(events.last().unwrap().message, "evt-64");

        // State machine tests.
        assert_eq!(compute_peer_state(true, &[]), "starting");
        assert_eq!(compute_peer_state(false, &[]), "online"); // standalone
        let disconnected = vec![UplinkStatusEntry {
            address: "1.2.3.4:51820".into(),
            npub: "npub1test".into(),
            connected: false,
            rtt_ms: None,
            last_seen_at: None,
        }];
        assert_eq!(compute_peer_state(true, &disconnected), "starting");
        assert_eq!(compute_peer_state(false, &disconnected), "degraded");
        let mixed = vec![
            disconnected[0].clone(),
            UplinkStatusEntry {
                address: "5.6.7.8:51820".into(),
                npub: "npub1live".into(),
                connected: true,
                rtt_ms: Some(24),
                last_seen_at: Some("2026-12-08T08:30:00.000Z".into()),
            },
        ];
        assert_eq!(compute_peer_state(false, &mixed), "online");

        // Write atomic status JSON and inspect exact schema keys.
        let id = derive_identity_info(&[7u8; 32]).unwrap();
        let snap = tel.build_snapshot(
            &id,
            false,
            mixed,
            MapsStatusSnapshot {
                ready_count: 7,
                v4_count: 7,
                indexed_blocks: 142_000,
                total_bytes: 35_000_000_000,
            },
        );
        let dir = temp_dir("status-file");
        let status_path = dir.join("nested/native-status.json");
        write_status_file_atomic(&status_path, &snap).unwrap();

        // `.tmp` must be renamed away cleanly.
        assert!(status_path.exists());
        assert!(!status_tmp_path(&status_path).exists());

        let raw: Value = serde_json::from_slice(&fs::read(&status_path).unwrap()).unwrap();
        assert_eq!(raw["version"], 1);
        assert!(raw["updatedAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(raw["pid"], std::process::id());
        assert_eq!(raw["npub"], id.npub);
        assert_eq!(raw["pubkeyHex"], id.pubkey_hex);
        assert_eq!(raw["fipsAddress"], id.fips_address);
        assert_eq!(raw["state"], "online");
        assert_eq!(raw["uplinks"].as_array().unwrap().len(), 2);
        assert_eq!(raw["uplinks"][1]["connected"], true);
        assert_eq!(raw["uplinks"][1]["rttMs"], 24);
        assert_eq!(raw["maps"]["readyCount"], 7);
        assert_eq!(raw["maps"]["v4Count"], 7);
        assert_eq!(raw["maps"]["indexedBlocks"], 142_000);
        assert_eq!(raw["maps"]["totalBytes"], 35_000_000_000u64);
        assert_eq!(raw["datagram"]["port"], V3_DATAGRAM_PORT);
        assert_eq!(raw["datagram"]["requests"], 2);
        assert_eq!(raw["datagram"]["chunksSent"], 2);
        assert_eq!(raw["datagram"]["fecRecoveries"], 1);
        assert_eq!(raw["datagram"]["bytesSent"], 2088);
        assert_eq!(raw["datagram"]["activePeers"], 3);
        assert_eq!(raw["rpc"]["port"], FIPS_RPC_PORT);
        assert_eq!(raw["rpc"]["requests"], 2);
        assert_eq!(raw["rpc"]["errors"], 1);
        assert_eq!(raw["recentEvents"].as_array().unwrap().len(), 50);

        let _ = fs::remove_dir_all(&dir);
    }
}
