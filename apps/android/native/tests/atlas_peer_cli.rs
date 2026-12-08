#![cfg(all(unix, not(target_os = "android")))]
//! End-to-end integration test for the compiled `atlas-peer` binary covering:
//! - `--identity-key` (both Bech32 `nsec1...` and 64-char hex, trimmed of whitespace/newlines)
//! - `--status-file` atomic JSON output, live map/datagram counters, and state transitions
//! - `--server-profile` catalog embedding & live `SIGHUP` reload without restarting
//! - Dynamic `HostStore` refresh of a newly completed v4 `.atlas` archive
//! - Standalone `--uplinks` live reload (`online` -> `degraded`) without `--bootstrap`

use fips_core::{FipsEndpoint, PeerIdentity, decode_secret, encode_nsec};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use soy_fips_demo::{
    atlas_v4::{
        ATLAS_HEADER_SIZE, ATLAS_VERSION_4, BlockDescriptor, CODEC_RAW, CODEC_ZSTD, DataFamilyV4,
        Fam1PageEntry, Fam1Root, FamilyCoverage, FamilySchema, HEADER_FLAG_ZSTD_INDEX,
        PAGE_KIND_ROOT, Pag1Entry, Pag1Page, compress_zstd, compute_family_merkle_root,
        encode_fam1, encode_header, encode_pag1,
    },
    config,
    datagram_v3::{
        V3_DATAGRAM_PORT, V3_FLAG_LAST_IN_BURST, V3Packet, V3TransferReassembler, decode_v3_packet,
        encode_v3_catalog_req, encode_v3_done,
    },
    policy::{Policy, now},
    telemetry::{derive_identity_info, status_tmp_path},
};
use std::{
    fs,
    io::{BufRead, BufReader},
    net::UdpSocket,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn pid(&self) -> u32 {
        self.0.as_ref().unwrap().id()
    }

    fn send_signal(&self, sig: &str) {
        let status = Command::new("kill")
            .args([sig, &self.pid().to_string()])
            .status()
            .expect("invoke kill");
        assert!(status.success(), "kill {sig} failed");
    }

    fn terminate_and_wait(&mut self) -> std::process::ExitStatus {
        self.send_signal("-TERM");
        let mut child = self.0.take().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = child.try_wait().expect("try_wait") {
                return status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                return child.wait().expect("wait after kill");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "atlas-peer-cli-{name}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn free_udp_bind() -> String {
    let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
    sock.local_addr().unwrap().to_string()
}

/// Build a minimal valid v4 `.atlas` archive (`search` family, 1 block, zstd footer/FAM1/PAG1).
fn build_minimal_v4_archive(name: &str) -> (Vec<u8>, String) {
    let payload = br#"{"places":["Vienna","Graz"]}"#.to_vec();
    let payload_hash: [u8; 32] = Sha256::digest(&payload).into();
    let mut body = Vec::new();
    let payload_offset = 0u64;
    body.extend_from_slice(&payload);

    let root_blocks = vec![BlockDescriptor {
        key: "search/locations".into(),
        offset: payload_offset,
        length: payload.len() as u64,
        hash: hex::encode(payload_hash),
        features: 2,
        codec: None,
        raw_length: None,
        z: None,
        x: None,
        y: None,
    }];

    let pag = Pag1Page {
        page_key: "root/search/0".into(),
        entries: vec![Pag1Entry {
            key: "search/locations".into(),
            codec: CODEC_RAW,
            stored_length: payload.len() as u64,
            raw_length: payload.len() as u64,
            features: 2,
            z: None,
            x: None,
            y: None,
            payload_hash,
        }],
    };
    let page_content_hash = pag.content_hash();
    let pag_raw = encode_pag1(&pag).unwrap();
    let pag_stored = compress_zstd(&pag_raw);
    let pag_blob_hash: [u8; 32] = Sha256::digest(&pag_stored).into();
    body.extend_from_slice(&pag_stored);

    let merkle_root = compute_family_merkle_root("search", "atlas/search", 1, &[page_content_hash]);
    let fam1 = Fam1Root {
        family_id: "search".into(),
        schema_id: "atlas/search".into(),
        schema_version: 1,
        merkle_root,
        total_bytes: payload.len() as u64,
        total_blocks: 1,
        tile_pack: None,
        pages: vec![Fam1PageEntry {
            page_key: "root/search/0".into(),
            page_kind: PAGE_KIND_ROOT,
            z: None,
            px: None,
            py: None,
            page_codec: CODEC_ZSTD,
            block_count: 1,
            page_blob_length: pag_stored.len() as u32,
            page_raw_length: pag_raw.len() as u32,
            page_blob_hash: pag_blob_hash,
            page_content_hash,
        }],
    };
    let fam1_raw = encode_fam1(&fam1).unwrap();
    let fam1_stored = compress_zstd(&fam1_raw);
    let fam1_offset = body.len() as u64;
    let fam1_hash: [u8; 32] = Sha256::digest(&fam1_stored).into();
    body.extend_from_slice(&fam1_stored);

    let family = DataFamilyV4 {
        id: "search".into(),
        version: 1,
        schema: FamilySchema {
            id: "atlas/search".into(),
            version: 1,
        },
        encoding: "atlas-search".into(),
        block_prefix: "search/".into(),
        coverage: FamilyCoverage {
            bounds: [15.3, 47.6, 16.5, 48.3],
            min_zoom: None,
            max_zoom: None,
        },
        merkle_root: hex::encode(merkle_root),
        bytes: payload.len() as u64,
        block_count: 1,
        directory_root_hash: hex::encode(fam1_hash),
        directory_root_offset: fam1_offset,
        directory_root_length: fam1_stored.len() as u64,
        directory_root_codec: "zstd".into(),
        tile_pack: None,
    };

    let snapshot = hex::encode(Sha256::digest(format!("{name}:{}", family.merkle_root)));
    let manifest = json!({
        "format": "atlas",
        "version": 1,
        "name": name,
        "bounds": [15.3, 47.6, 16.5, 48.3],
        "minZoom": 0,
        "maxZoom": 16,
        "features": 2,
        "peaks": 0,
        "places": [],
        "capabilities": ["search"],
        "limitations": [],
        "snapshot": snapshot,
        "tileLayers": [],
        "source": {
            "url": "https://example.invalid/austria.osm.pbf",
            "sha256": "aa".repeat(32),
            "attribution": "Test"
        }
    });
    let footer_json = serde_json::to_vec(&json!({
        "manifest": manifest,
        "families": [family],
        "blocks": root_blocks,
        "pages": [],
    }))
    .unwrap();
    let footer_stored = compress_zstd(&footer_json);
    let index_offset = ATLAS_HEADER_SIZE + body.len() as u64;
    let file_length = index_offset + footer_stored.len() as u64;
    let header = encode_header(
        ATLAS_VERSION_4,
        HEADER_FLAG_ZSTD_INDEX,
        index_offset,
        file_length,
    )
    .unwrap();

    let mut bytes = Vec::with_capacity(file_length as usize);
    bytes.extend_from_slice(&header);
    bytes.extend_from_slice(&body);
    bytes.extend_from_slice(&footer_stored);
    (bytes, snapshot)
}

fn wait_for_status<F>(path: &Path, timeout: Duration, predicate: F) -> Value
where
    F: Fn(&Value) -> bool,
{
    let deadline = Instant::now() + timeout;
    let mut last: Option<Value> = None;
    while Instant::now() < deadline {
        if let Ok(bytes) = fs::read(path)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
        {
            if predicate(&val) {
                return val;
            }
            last = Some(val);
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    panic!(
        "Timed out waiting for status file {} predicate; last value: {last:?}",
        path.display()
    );
}

async fn fetch_catalog_over_v3(bind: &str, server_npub: &str) -> Vec<u8> {
    let mut client_cfg = config("udp", None).unwrap();
    let mut remote = fips_core::config::PeerConfig::new(server_npub, "udp", bind);
    remote.auto_reconnect = false;
    client_cfg.peers.push(remote);
    let client_ep = Arc::new(
        FipsEndpoint::builder()
            .config(client_cfg)
            .without_system_tun()
            .bind()
            .await
            .unwrap(),
    );
    let rx = client_ep
        .register_service_receiver(V3_DATAGRAM_PORT)
        .await
        .unwrap();
    let server_peer = PeerIdentity::from_npub(server_npub).unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    while !client_ep
        .peers()
        .await
        .unwrap()
        .iter()
        .any(|p| p.connected && p.npub == server_npub)
    {
        assert!(Instant::now() < deadline, "FIPS UDP client connect timeout");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    client_ep
        .send_datagram(
            server_peer,
            V3_DATAGRAM_PORT,
            V3_DATAGRAM_PORT,
            encode_v3_catalog_req(0, 1),
        )
        .await
        .unwrap();

    let mut reassembler = V3TransferReassembler::new();
    let mut batch = Vec::new();
    let read_deadline = Instant::now() + Duration::from_secs(10);
    while !reassembler.is_complete() {
        assert!(Instant::now() < read_deadline, "Catalog v3 read timeout");
        let n = tokio::time::timeout(Duration::from_secs(2), rx.recv_batch_into(&mut batch, 32))
            .await
            .expect("recv timeout")
            .expect("receiver open");
        assert!(n > 0);
        for d in batch.drain(..) {
            if let Ok(V3Packet::Data {
                flags,
                req_id: 1,
                total_bytes,
                total_chunks,
                chunk_idx,
                payload,
            }) = decode_v3_packet(d.data.as_slice())
            {
                let done = reassembler
                    .on_data(total_bytes, total_chunks, chunk_idx, &payload)
                    .unwrap();
                if done || (flags & V3_FLAG_LAST_IN_BURST) != 0 {
                    let _ = client_ep
                        .send_datagram(
                            server_peer,
                            V3_DATAGRAM_PORT,
                            V3_DATAGRAM_PORT,
                            encode_v3_done(1),
                        )
                        .await;
                }
            }
        }
    }
    let _ = client_ep.shutdown().await;
    reassembler.into_bytes().unwrap()
}

#[tokio::test]
async fn atlas_peer_cli_identity_status_profile_dynamic_v4_and_sighup_reload() {
    let bin = env!("CARGO_BIN_EXE_atlas-peer");
    let root = temp_dir("e2e");
    let state_dir = root.join("fips");
    let status_file = state_dir.join("native-status.json");
    let profile_path = root.join("server-profile.json");
    let uplinks_path = state_dir.join("uplinks.json");
    fs::create_dir_all(&state_dir).unwrap();

    // Prepare unified key in BOTH Bech32 nsec1... and 64-hex formats.
    let secret_bytes: [u8; 32] = [0x42; 32];
    let expected_id = derive_identity_info(&secret_bytes).unwrap();
    let hex_key = hex::encode(secret_bytes);
    let nsec_key = encode_nsec(&decode_secret(&hex_key).unwrap());

    let nsec_key_path = root.join("identity-nsec.key");
    let hex_key_path = root.join("identity-hex.key");
    fs::write(&nsec_key_path, format!("  {nsec_key}\n")).unwrap();
    fs::write(&hex_key_path, format!("{}\r\n", hex_key.to_ascii_uppercase())).unwrap();

    // Initial server profile + empty uplinks (standalone online mode).
    fs::write(
        &profile_path,
        json!({
            "name": "Fleet Node One",
            "description": "Initial profile",
            "image": "https://maps.example.com/one.png",
            "website": "https://maps.example.com",
            "region": "eu-central",
            "updatedAt": "2026-12-08T08:00:00Z"
        })
        .to_string(),
    )
    .unwrap();
    fs::write(&uplinks_path, r#"{"peers":[]}"#).unwrap();

    // 1. Start atlas-peer with Bech32 nsec --identity-key and an EMPTY --host-data dir.
    let bind = free_udp_bind();
    let mut child = Command::new(bin)
        .args([
            "serve",
            "udp",
            &bind,
            &bind,
            state_dir.to_str().unwrap(),
            "--identity-key",
            nsec_key_path.to_str().unwrap(),
            "--host-data",
            root.to_str().unwrap(),
            "--status-file",
            status_file.to_str().unwrap(),
            "--server-profile",
            profile_path.to_str().unwrap(),
            "--uplinks",
            uplinks_path.to_str().unwrap(),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn atlas-peer");

    let mut stdout_reader = BufReader::new(child.stdout.take().unwrap());
    let mut first_line = String::new();
    stdout_reader.read_line(&mut first_line).unwrap();
    let announced: Value = serde_json::from_str(&first_line).expect("startup JSON line");
    assert_eq!(announced["peer"], expected_id.npub);

    let mut guard = ChildGuard(Some(child));
    let original_pid = guard.pid();

    // Verify atomic status file reached "online" with exact identity & 0 maps.
    let st1 = wait_for_status(&status_file, Duration::from_secs(5), |v| {
        v["state"] == "online"
    });
    assert!(!status_tmp_path(&status_file).exists());
    assert_eq!(st1["version"], 1);
    assert_eq!(st1["pid"], original_pid);
    assert_eq!(st1["npub"], expected_id.npub);
    assert_eq!(st1["pubkeyHex"], expected_id.pubkey_hex);
    assert_eq!(st1["fipsAddress"], expected_id.fips_address);
    assert_eq!(st1["maps"]["readyCount"], 0);
    assert_eq!(st1["maps"]["v4Count"], 0);
    assert_eq!(st1["datagram"]["port"], V3_DATAGRAM_PORT);
    assert_eq!(st1["rpc"]["port"], 39019);
    assert!(!st1["recentEvents"].as_array().unwrap().is_empty());

    // 2. Dynamically land a newly completed v4 `.atlas` map, edit `server-profile.json`,
    //    AND send real SIGHUP — zero process restart!
    fs::create_dir_all(root.join("hosted")).unwrap();
    let (v4_bytes, snapshot) = build_minimal_v4_archive("Live Reloaded V4 Map");
    let map_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    fs::write(root.join(format!("hosted/{map_id}.atlas")), &v4_bytes).unwrap();
    fs::write(
        root.join(format!("hosted/{map_id}.json")),
        json!({
            "state": "ready",
            "served": true,
            "manifest": { "snapshot": snapshot }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        &profile_path,
        json!({
            "name": "Fleet Node Reloaded",
            "description": "Updated live via SIGHUP",
            "image": "https://maps.example.com/reloaded.png",
            "website": "https://maps.example.com/v4",
            "region": "eu-north"
        })
        .to_string(),
    )
    .unwrap();

    guard.send_signal("-HUP");

    let st2 = wait_for_status(&status_file, Duration::from_secs(5), |v| {
        v["maps"]["readyCount"] == 1
            && v["maps"]["v4Count"] == 1
            && v["recentEvents"]
                .as_array()
                .is_some_and(|ev| ev.iter().any(|e| {
                    e["message"]
                        .as_str()
                        .is_some_and(|m| m.contains("Fleet Node Reloaded"))
                }))
    });
    assert_eq!(st2["pid"], original_pid);
    assert!(st2["maps"]["indexedBlocks"].as_u64().unwrap() >= 3);
    assert_eq!(st2["maps"]["totalBytes"], v4_bytes.len() as u64);

    // 3. Connect a real FIPS client over port 39020 and verify the served signed catalog
    //    uses the unified identity key, lists the newly added v4 map, AND embeds the
    //    SIGHUP-reloaded `server` profile!
    let cat_bytes = fetch_catalog_over_v3(&bind, &expected_id.npub).await;
    let policy = Policy::discover(
        &cat_bytes,
        &expected_id.pubkey_hex,
        &expected_id.npub,
        now(),
    )
    .unwrap();
    assert_eq!(policy.offers.len(), 1);
    assert_eq!(policy.offers[0]["id"], map_id);
    assert_eq!(policy.offers[0]["formatVersion"], 4);
    let srv = policy.server.as_ref().expect("embedded server profile");
    assert_eq!(srv["name"], "Fleet Node Reloaded");
    assert_eq!(srv["description"], "Updated live via SIGHUP");
    assert_eq!(srv["region"], "eu-north");

    // 4. Add an unreachable uplink to `uplinks.json` (using `"npub"` alias + `"label"`) and
    //    SIGHUP -> state transitions live from `"online"` to `"degraded"` and datagram counters > 0!
    let dummy_uplink_id = derive_identity_info(&[0x99; 32]).unwrap();
    fs::write(
        &uplinks_path,
        json!({
            "peers": [{
                "npub": dummy_uplink_id.npub,
                "transport": "udp",
                "address": "127.0.0.1:9",
                "label": "Unreachable Test Seed"
            }]
        })
        .to_string(),
    )
    .unwrap();
    guard.send_signal("-HUP");

    let st3 = wait_for_status(&status_file, Duration::from_secs(5), |v| {
        v["state"] == "degraded"
    });
    assert_eq!(st3["uplinks"].as_array().unwrap().len(), 1);
    assert_eq!(st3["uplinks"][0]["npub"], dummy_uplink_id.npub);
    assert_eq!(st3["uplinks"][0]["connected"], false);
    assert!(st3["datagram"]["requests"].as_u64().unwrap() >= 1);
    assert!(st3["datagram"]["chunksSent"].as_u64().unwrap() >= 1);
    assert!(st3["datagram"]["bytesSent"].as_u64().unwrap() > 0);

    // 5. Clean SIGTERM shutdown.
    let exit1 = guard.terminate_and_wait();
    assert!(exit1.success(), "atlas-peer should exit cleanly on SIGTERM");

    // 6. Restart with 64-char HEX `--identity-key` and verify exact same `npub`!
    let bind2 = free_udp_bind();
    let status_file2 = state_dir.join("native-status-hex.json");
    let mut child2 = Command::new(bin)
        .args([
            "serve",
            "udp",
            &bind2,
            &bind2,
            state_dir.to_str().unwrap(),
            "--identity-key",
            hex_key_path.to_str().unwrap(),
            "--host-data",
            root.to_str().unwrap(),
            "--status-file",
            status_file2.to_str().unwrap(),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn atlas-peer with hex key");

    let mut reader2 = BufReader::new(child2.stdout.take().unwrap());
    let mut line2 = String::new();
    reader2.read_line(&mut line2).unwrap();
    let announced2: Value = serde_json::from_str(&line2).expect("startup JSON line 2");
    assert_eq!(announced2["peer"], expected_id.npub);

    let mut guard2 = ChildGuard(Some(child2));
    let st_hex = wait_for_status(&status_file2, Duration::from_secs(5), |v| {
        v["state"] == "online"
    });
    assert_eq!(st_hex["npub"], expected_id.npub);
    assert_eq!(st_hex["pubkeyHex"], expected_id.pubkey_hex);
    assert_eq!(st_hex["fipsAddress"], expected_id.fips_address);
    assert_eq!(st_hex["maps"]["readyCount"], 1);
    assert_eq!(st_hex["maps"]["v4Count"], 1);

    let exit2 = guard2.terminate_and_wait();
    assert!(exit2.success(), "second atlas-peer should exit cleanly");

    let _ = fs::remove_dir_all(&root);
}
