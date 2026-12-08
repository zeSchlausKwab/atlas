//! Non-Android FIPS sidecar services:
//! - Port 39018: Auto-detecting legacy v1 single-shot + persistent MuxStream v2 blob & catalog server
//! - Port 39019: Persistent MuxStream Atlas FIPS RPC server proxying to `--rpc-upstream`
use crate::{
    MAX_BLOB,
    host_store::{CatalogOffer, HostStore},
    milliseconds,
    mux::{
        BLOB_GET_PAYLOAD_BYTES, BLOB_KIND_CANCEL, BLOB_KIND_CATALOG_REQ, BLOB_KIND_ERROR,
        BLOB_KIND_FOUND, BLOB_KIND_GET, BLOB_KIND_MISSING, BLOB_MAX_HTL,
        FIPS_TCP_POLL_INTERVAL_MS, FrameReader, FrameWriteQueue, MAX_ERROR_BYTES,
        MAX_SERVER_CONCURRENT_PER_CONN, MUX_IO_CHUNK_BYTES, StreamProtocol, V1_REQUEST_BYTES,
        detect_stream_protocol, encode_mux_frame, fips_tcp_config,
    },
    policy::{Event, now},
    rpc::{
        FIPS_RPC_PORT, FIPS_RPC_TIMEOUT, RPC_KIND_CANCEL, RPC_KIND_REQUEST, RPC_MAX_REQUEST,
        RPC_MAX_SERVER_ACTIVE, RpcRequest, RpcResponse, RpcUpstream, encode_rpc_response_payload,
        validate_rpc_request,
    },
    telemetry::{PeerTelemetry, ServerProfile, SharedServerProfile},
};
use anyhow::{Context, Result, bail, ensure};
use fips_core::FipsEndpoint;
use fips_tcp::ConnectionId;
use fips_tcp_endpoint::FipsTcpEndpoint;
use secp256k1::{Keypair, Message, Secp256k1, SecretKey};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, task::AbortHandle};

const MAX_ACTIVE_BLOB_CONNS: usize = 64;
const MAX_ACTIVE_RPC_CONNS: usize = 32;
const V1_TRANSFER_TIMEOUT: Duration = Duration::from_secs(60);
const V2_IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// Sign a slice of map offers (preserving optional spatial Nostr tags and optional server profile
/// metadata) into a `kind:30064` catalog.
pub fn signed_catalog_with_profile(
    offers: &[CatalogOffer],
    peer: &str,
    secret: [u8; 32],
    server_profile: Option<&ServerProfile>,
) -> Result<(String, Vec<u8>)> {
    let secp = Secp256k1::new();
    let key = Keypair::from_secret_key(&secp, &SecretKey::from_slice(&secret)?);
    let publisher = key.x_only_public_key().0.to_string();
    let time = now();
    let server_json = server_profile.and_then(ServerProfile::to_catalog_json);
    let events: Vec<Event> = offers
        .iter()
        .map(|entry| -> Result<Event> {
            let offer = &entry.offer;
            let is_v4 = offer.get("formatVersion").and_then(Value::as_u64) == Some(4);
            let mut tags = if is_v4 {
                let snapshot = offer["manifest"]["snapshot"]
                    .as_str()
                    .context("Missing v4 manifest snapshot")?;
                let mut t = vec![
                    vec![
                        "d".into(),
                        format!("atlas/{}", offer["id"].as_str().context("Missing map id")?),
                    ],
                    vec!["l".into(), "atlas-v4".into()],
                    vec!["t".into(), "atlas-map".into()],
                    vec!["hash".into(), snapshot.into()],
                    vec!["expiration".into(), (time + 7 * 86400).to_string()],
                    vec!["native-peer".into(), peer.into()],
                ];
                if let Some(families) = offer["families"].as_array() {
                    for fam in families {
                        if let (Some(fid), Some(mroot)) = (
                            fam.get("id").and_then(Value::as_str),
                            fam.get("merkleRoot").and_then(Value::as_str),
                        ) {
                            t.push(vec!["family-root".into(), fid.into(), mroot.into()]);
                        }
                    }
                }
                t
            } else {
                vec![
                    vec![
                        "d".into(),
                        format!("atlas/{}", offer["id"].as_str().context("Missing map id")?),
                    ],
                    vec!["l".into(), "hashtree".into()],
                    vec!["t".into(), "atlas-map".into()],
                    vec![
                        "hash".into(),
                        offer["hashtree"]["root"]
                            .as_str()
                            .context("Missing root")?
                            .into(),
                    ],
                    vec!["expiration".into(), (time + 7 * 86400).to_string()],
                    vec!["native-peer".into(), peer.into()],
                ]
            };
            let mut seen: HashSet<(String, String)> = tags
                .iter()
                .filter(|t| t.len() >= 2)
                .map(|t| (t[0].clone(), t[1].clone()))
                .collect();
            for extra in &entry.extra_tags {
                if extra.len() == 2 && seen.insert((extra[0].clone(), extra[1].clone())) {
                    tags.push(extra.clone());
                }
            }
            let mut content = json!({
                "version": 1,
                "nativeProfile": "atlas-native-v1",
                "map": offer
            });
            if let Some(ref srv) = server_json {
                content["server"] = srv.clone();
            }
            let mut event = Event {
                id: String::new(),
                pubkey: publisher.clone(),
                created_at: time,
                kind: 30064,
                tags,
                content: content.to_string(),
                sig: String::new(),
            };
            let digest = event.digest()?;
            event.id = hex::encode(digest);
            event.sig = secp
                .sign_schnorr_no_aux_rand(&Message::from_digest(digest), &key)
                .to_string();
            Ok(event)
        })
        .collect::<Result<_>>()?;
    Ok((publisher, serde_json::to_vec(&events)?))
}

/// Sign a slice of map offers (preserving optional spatial Nostr tags) into a `kind:30064` catalog.
pub fn signed_catalog_with_tags(
    offers: &[CatalogOffer],
    peer: &str,
    secret: [u8; 32],
) -> Result<(String, Vec<u8>)> {
    signed_catalog_with_profile(offers, peer, secret, None)
}

pub fn signed_catalog(offers: &[Value], peer: &str, secret: [u8; 32]) -> Result<(String, Vec<u8>)> {
    let wrapped: Vec<CatalogOffer> = offers
        .iter()
        .cloned()
        .map(|offer| CatalogOffer {
            offer,
            extra_tags: Vec::new(),
        })
        .collect();
    signed_catalog_with_tags(&wrapped, peer, secret)
}

#[derive(Clone)]
pub struct BlobServerConfig {
    pub service_port: u16,
    pub directory: PathBuf,
    pub transport_label: String,
    pub host_store: Option<Arc<Mutex<HostStore>>>,
    pub static_offers: Vec<CatalogOffer>,
    pub static_catalog_hash: String,
    pub static_catalog_payload: Vec<u8>,
    pub catalog_secret: [u8; 32],
    pub corrupt: bool,
    pub server_profile: Option<SharedServerProfile>,
    pub telemetry: Option<Arc<PeerTelemetry>>,
}

pub(crate) enum BlobSource {
    Catalog,
    Blob(String),
}

struct BlobWorkOutcome {
    conn_id: ConnectionId,
    req_id: Option<u32>, // None for v1 single-shot, Some(id) for v2 Mux
    is_catalog: bool,
    hash_label: String,
    result: Result<Option<Vec<u8>>>,
}

struct BlobConnection {
    peer_pubkey: String,
    protocol: Option<StreamProtocol>,
    reader: FrameReader,
    write_queue: FrameWriteQueue,
    active_v2: HashMap<u32, Arc<AtomicBool>>,
    v1_dispatched: bool,
    v1_closing: bool,
    v2_blobs_served: u64,
    v2_bytes_served: u64,
    opened: Instant,
    last_activity: Instant,
}

impl BlobConnection {
    fn new(peer_pubkey: String) -> Self {
        let now = Instant::now();
        Self {
            peer_pubkey,
            protocol: None,
            reader: FrameReader::default(),
            write_queue: FrameWriteQueue::default(),
            active_v2: HashMap::new(),
            v1_dispatched: false,
            v1_closing: false,
            v2_blobs_served: 0,
            v2_bytes_served: 0,
            opened: now,
            last_activity: now,
        }
    }

    fn cancel_all(&mut self) {
        for flag in self.active_v2.values() {
            flag.store(true, Ordering::SeqCst);
        }
        self.active_v2.clear();
    }

    fn record_v2_blob_served(&mut self, bytes: usize) {
        self.v2_blobs_served += 1;
        self.v2_bytes_served += bytes as u64;
    }

    fn v2_closed_summary(&self) -> Option<Value> {
        if self.protocol == Some(StreamProtocol::V2Mux) {
            Some(json!({
                "stage": "v2-closed",
                "blobs": self.v2_blobs_served,
                "bytes": self.v2_bytes_served
            }))
        } else {
            None
        }
    }

    fn log_v2_closed(&self) {
        if let Some(summary) = self.v2_closed_summary() {
            eprintln!("{summary}");
        }
    }
}

async fn apply_blob_work_outcome(
    outcome: BlobWorkOutcome,
    active: &mut HashMap<ConnectionId, BlobConnection>,
    tcp: &mut FipsTcpEndpoint,
    cfg: &BlobServerConfig,
) {
    let Some(conn) = active.get_mut(&outcome.conn_id) else {
        return;
    };
    conn.last_activity = Instant::now();
    match outcome.req_id {
        None => {
            // Legacy v1 single-shot reply: [0x48, 0x01, found(0|1), u32be len, bytes]
            match outcome.result {
                Ok(opt) => {
                    let data = opt.unwrap_or_default();
                    let found = !data.is_empty();
                    let mut resp = Vec::with_capacity(7 + data.len());
                    resp.extend_from_slice(&[0x48, 0x01, if found { 1 } else { 0 }]);
                    resp.extend_from_slice(&(data.len() as u32).to_be_bytes());
                    resp.extend_from_slice(&data);
                    if let Some(t) = &cfg.telemetry {
                        t.record_blob_bytes_sent(resp.len());
                    }
                    conn.write_queue.push(None, resp);
                    eprintln!(
                        "{}",
                        json!({
                            "stage": "served",
                            "protocol": "v1",
                            "listenerTransport": cfg.transport_label,
                            "hash": outcome.hash_label,
                            "bytes": data.len(),
                            "found": found
                        })
                    );
                }
                Err(err) => {
                    eprintln!(
                        "{}",
                        json!({"stage": "client-error", "protocol": "v1", "message": err.to_string()})
                    );
                    let _ = tcp.abort(outcome.conn_id).await;
                    conn.cancel_all();
                    active.remove(&outcome.conn_id);
                }
            }
        }
        Some(req_id) => {
            let Some(flag) = conn.active_v2.remove(&req_id) else {
                // Already cancelled by peer; drop bytes without sending.
                return;
            };
            if flag.load(Ordering::Relaxed) {
                return;
            }
            let frame = match outcome.result {
                Ok(Some(bytes)) => {
                    if outcome.is_catalog {
                        eprintln!(
                            "{}",
                            json!({
                                "stage": "served-catalog",
                                "protocol": "v2",
                                "bytes": bytes.len()
                            })
                        );
                    }
                    if bytes.len() > MAX_BLOB {
                        encode_mux_frame(
                            req_id,
                            BLOB_KIND_ERROR,
                            b"Atlas blob exceeds 2 MiB limit",
                        )
                    } else {
                        if !outcome.is_catalog {
                            conn.record_v2_blob_served(bytes.len());
                        }
                        if let Some(t) = &cfg.telemetry {
                            t.record_blob_bytes_sent(bytes.len());
                        }
                        encode_mux_frame(req_id, BLOB_KIND_FOUND, &bytes)
                    }
                }
                Ok(None) => encode_mux_frame(req_id, BLOB_KIND_MISSING, &[]),
                Err(err) => {
                    let msg = err.to_string();
                    let truncated = &msg.as_bytes()[..msg.len().min(MAX_ERROR_BYTES)];
                    encode_mux_frame(req_id, BLOB_KIND_ERROR, truncated)
                }
            };
            conn.write_queue.push(Some(req_id), frame);
        }
    }
}

pub(crate) fn load_blob_or_catalog(
    cfg: &BlobServerConfig,
    peer_npub: &str,
    peer_pubkey: &str,
    source: BlobSource,
) -> Result<Option<Vec<u8>>> {
    match source {
        BlobSource::Catalog => {
            let offers = if let Some(store) = &cfg.host_store {
                let mut guard = store
                    .lock()
                    .map_err(|_| anyhow::anyhow!("HostStore mutex poisoned"))?;
                guard.catalog_offers_for_peer(Some(peer_pubkey))
            } else {
                cfg.static_offers.clone()
            };
            let profile = cfg
                .server_profile
                .as_ref()
                .and_then(|p| p.read().ok().and_then(|g| g.clone()));
            Ok(Some(
                signed_catalog_with_profile(
                    &offers,
                    peer_npub,
                    cfg.catalog_secret,
                    profile.as_ref(),
                )?
                .1,
            ))
        }
        BlobSource::Blob(requested) => {
            if !cfg.static_catalog_hash.is_empty() && requested == cfg.static_catalog_hash {
                return Ok(Some(cfg.static_catalog_payload.clone()));
            }
            let data = if let Some(store) = &cfg.host_store {
                let mut guard = store
                    .lock()
                    .map_err(|_| anyhow::anyhow!("HostStore mutex poisoned"))?;
                guard.get_for_peer(&requested, Some(peer_pubkey))?
            } else {
                let path = cfg.directory.join("blobs").join(&requested);
                match std::fs::metadata(&path) {
                    Ok(meta) if meta.is_file() && meta.len() <= MAX_BLOB as u64 => {
                        Some(std::fs::read(path)?)
                    }
                    _ => None,
                }
            };
            let mut data = match data {
                Some(d) => d,
                None => return Ok(None),
            };
            if cfg.corrupt && !data.is_empty() {
                data[0] ^= 1;
            }
            Ok(Some(data))
        }
    }
}

/// Event-driven port 39018 server supporting both legacy v1 single-shot and persistent MuxStream v2.
pub async fn run_blob_server(
    endpoint: Arc<FipsEndpoint>,
    cfg: BlobServerConfig,
    shutdown: Arc<AtomicBool>,
) -> Result<()> {
    let mut tcp = FipsTcpEndpoint::bind(
        endpoint.clone(),
        cfg.service_port,
        fips_tcp_config(),
        0x534f5953,
    )
    .await
    .context("Bind FIPS blob service port")?;
    let host_npub = endpoint.npub().to_string();
    let cfg = Arc::new(cfg);
    let start = Instant::now();
    let mut active: HashMap<ConnectionId, BlobConnection> = HashMap::new();
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<BlobWorkOutcome>();
    let mut poll_tick = tokio::time::interval(Duration::from_millis(FIPS_TCP_POLL_INTERVAL_MS));
    poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    while !shutdown.load(Ordering::Relaxed) {
        // 1. Accept any newly established incoming FIPS/TCP streams.
        while let Some(id) = tcp.accept() {
            if active.len() >= MAX_ACTIVE_BLOB_CONNS {
                let _ = tcp.abort(id).await;
                continue;
            }
            let Some(peer) = tcp.peer(id) else {
                let _ = tcp.abort(id).await;
                continue;
            };
            active.insert(id, BlobConnection::new(peer.pubkey().to_string()));
            if let Some(t) = &cfg.telemetry {
                t.set_blob_active_conns(active.len());
            }
        }

        // 2. Drain any completed background disk/catalog lookups immediately.
        while let Ok(outcome) = done_rx.try_recv() {
            apply_blob_work_outcome(outcome, &mut active, &mut tcp, &cfg).await;
        }

        // 3. Drive reads, frame parsing, and 64 KiB writes across all active streams.
        let mut remove = Vec::new();
        let now_ms = milliseconds(start);
        for (&id, conn) in active.iter_mut() {
            if tcp.state(id).is_none() {
                remove.push(id);
                continue;
            }
            let timed_out = match conn.protocol {
                Some(StreamProtocol::V2Mux) => conn.last_activity.elapsed() > V2_IDLE_TIMEOUT,
                Some(StreamProtocol::V1SingleShot) | None => {
                    conn.opened.elapsed() > V1_TRANSFER_TIMEOUT
                }
            };
            if timed_out {
                let _ = tcp.abort(id).await;
                remove.push(id);
                continue;
            }

            let step: Result<bool> = async {
                // Drain all currently buffered inbound bytes from TCP in 64 KiB slices.
                loop {
                    let chunk = tcp.read(id, MUX_IO_CHUNK_BYTES, now_ms).await?;
                    if chunk.is_empty() {
                        break;
                    }
                    conn.last_activity = Instant::now();
                    conn.reader.push(&chunk);
                }

                // Detect stream protocol from first 2 bytes.
                if conn.protocol.is_none() {
                    conn.protocol = detect_stream_protocol(conn.reader.peek());
                }

                match conn.protocol {
                    Some(StreamProtocol::V1SingleShot) => {
                        if !conn.v1_dispatched && conn.reader.available() >= V1_REQUEST_BYTES {
                            let req = conn.reader.take_exact(V1_REQUEST_BYTES).unwrap();
                            let is_catalog =
                                req[..4] == [0x48, 0x01, 0x02, 0x00] && req[4..] == [0u8; 32];
                            let is_get = req[..4] == [0x48, 0x01, 0x01, 0x00];
                            ensure!(
                                is_get || is_catalog,
                                "Unsupported native v1 resource request"
                            );
                            conn.v1_dispatched = true;
                            if let Some(t) = &cfg.telemetry {
                                t.record_blob_request();
                            }
                            let hash_label = hex::encode(&req[4..]);
                            let source = if is_catalog {
                                BlobSource::Catalog
                            } else {
                                BlobSource::Blob(hash_label.clone())
                            };
                            let cfg_c = cfg.clone();
                            let host_npub_c = host_npub.clone();
                            let peer_pk = conn.peer_pubkey.clone();
                            let tx = done_tx.clone();
                            tokio::task::spawn_blocking(move || {
                                let res =
                                    load_blob_or_catalog(&cfg_c, &host_npub_c, &peer_pk, source);
                                let _ = tx.send(BlobWorkOutcome {
                                    conn_id: id,
                                    req_id: None,
                                    is_catalog,
                                    hash_label,
                                    result: res,
                                });
                            });
                        }
                    }
                    Some(StreamProtocol::V2Mux) => {
                        // Parse all complete incoming MuxStream v2 frames.
                        while let Some((hdr, payload)) =
                            conn.reader.next_frame(MAX_ERROR_BYTES)?
                        {
                            conn.last_activity = Instant::now();
                            match hdr.kind {
                                BLOB_KIND_CANCEL => {
                                    ensure!(
                                        payload.is_empty(),
                                        "Malformed CANCEL frame with non-empty payload"
                                    );
                                    if let Some(flag) = conn.active_v2.remove(&hdr.req_id) {
                                        flag.store(true, Ordering::SeqCst);
                                    }
                                    conn.write_queue.cancel_req(hdr.req_id);
                                }
                                BLOB_KIND_GET => {
                                    ensure!(
                                        payload.len() == BLOB_GET_PAYLOAD_BYTES,
                                        "Invalid BLOB_GET payload length"
                                    );
                                    let htl = payload[0];
                                    ensure!(htl <= BLOB_MAX_HTL, "Invalid BLOB_GET HTL");
                                    if conn.active_v2.contains_key(&hdr.req_id)
                                        || conn.active_v2.len() >= MAX_SERVER_CONCURRENT_PER_CONN
                                    {
                                        conn.write_queue.push(
                                            Some(hdr.req_id),
                                            encode_mux_frame(
                                                hdr.req_id,
                                                BLOB_KIND_ERROR,
                                                b"TCP/FIPS server request limit exceeded",
                                            ),
                                        );
                                        continue;
                                    }
                                    let requested = hex::encode(&payload[1..33]);
                                    if let Some(t) = &cfg.telemetry {
                                        t.record_blob_request();
                                    }
                                    let cancel_flag = Arc::new(AtomicBool::new(false));
                                    conn.active_v2.insert(hdr.req_id, cancel_flag.clone());
                                    let cfg_c = cfg.clone();
                                    let host_npub_c = host_npub.clone();
                                    let peer_pk = conn.peer_pubkey.clone();
                                    let tx = done_tx.clone();
                                    let req_id = hdr.req_id;
                                    tokio::task::spawn_blocking(move || {
                                        if cancel_flag.load(Ordering::Relaxed) {
                                            return;
                                        }
                                        let res = load_blob_or_catalog(
                                            &cfg_c,
                                            &host_npub_c,
                                            &peer_pk,
                                            BlobSource::Blob(requested.clone()),
                                        );
                                        if cancel_flag.load(Ordering::Relaxed) {
                                            return;
                                        }
                                        let _ = tx.send(BlobWorkOutcome {
                                            conn_id: id,
                                            req_id: Some(req_id),
                                            is_catalog: false,
                                            hash_label: requested,
                                            result: res,
                                        });
                                    });
                                }
                                BLOB_KIND_CATALOG_REQ => {
                                    ensure!(
                                        payload.is_empty(),
                                        "Invalid CATALOG_REQ payload length"
                                    );
                                    if conn.active_v2.contains_key(&hdr.req_id)
                                        || conn.active_v2.len() >= MAX_SERVER_CONCURRENT_PER_CONN
                                    {
                                        conn.write_queue.push(
                                            Some(hdr.req_id),
                                            encode_mux_frame(
                                                hdr.req_id,
                                                BLOB_KIND_ERROR,
                                                b"TCP/FIPS server request limit exceeded",
                                            ),
                                        );
                                        continue;
                                    }
                                    let cancel_flag = Arc::new(AtomicBool::new(false));
                                    if let Some(t) = &cfg.telemetry {
                                        t.record_blob_request();
                                    }
                                    conn.active_v2.insert(hdr.req_id, cancel_flag.clone());
                                    let cfg_c = cfg.clone();
                                    let host_npub_c = host_npub.clone();
                                    let peer_pk = conn.peer_pubkey.clone();
                                    let tx = done_tx.clone();
                                    let req_id = hdr.req_id;
                                    tokio::task::spawn_blocking(move || {
                                        if cancel_flag.load(Ordering::Relaxed) {
                                            return;
                                        }
                                        let res = load_blob_or_catalog(
                                            &cfg_c,
                                            &host_npub_c,
                                            &peer_pk,
                                            BlobSource::Catalog,
                                        );
                                        if cancel_flag.load(Ordering::Relaxed) {
                                            return;
                                        }
                                        let _ = tx.send(BlobWorkOutcome {
                                            conn_id: id,
                                            req_id: Some(req_id),
                                            is_catalog: true,
                                            hash_label: "catalog".into(),
                                            result: res,
                                        });
                                    });
                                }
                                other => bail!("Unsupported MuxStream v2 blob kind {other}"),
                            }
                        }
                    }
                    None => {}
                }

                // Flush outbound frames in 64 KiB slices until empty or TCP window full.
                let wrote = conn.write_queue.flush_to_tcp(&mut tcp, id, now_ms).await?;
                if wrote > 0 {
                    conn.last_activity = Instant::now();
                }

                // Close v1 streams once their single reply is handed to TCP; close v2 only on peer EOF.
                if conn.protocol == Some(StreamProtocol::V1SingleShot)
                    && conn.v1_dispatched
                    && !conn.v1_closing
                    && wrote > 0
                    && conn.write_queue.is_empty()
                {
                    tcp.close(id, now_ms).await?;
                    conn.v1_closing = true;
                    return Ok(true);
                }

                if tcp.is_read_closed(id)
                    && conn.reader.available() == 0
                    && conn.active_v2.is_empty()
                    && conn.write_queue.is_empty()
                    && (conn.protocol != Some(StreamProtocol::V1SingleShot) || !conn.v1_dispatched)
                {
                    let _ = tcp.close(id, now_ms).await;
                    return Ok(true);
                }
                Ok(false)
            }
            .await;

            match step {
                Ok(true) => remove.push(id),
                Ok(false) => {}
                Err(e) => {
                    eprintln!(
                        "{}",
                        json!({"stage": "client-error", "message": e.to_string()})
                    );
                    let _ = tcp.abort(id).await;
                    remove.push(id);
                }
            }
        }
        if !remove.is_empty() {
            for id in remove {
                if let Some(mut conn) = active.remove(&id) {
                    conn.log_v2_closed();
                    conn.cancel_all();
                }
            }
            if let Some(t) = &cfg.telemetry {
                t.set_blob_active_conns(active.len());
            }
        }

        // 4. Event-driven wait: wakes immediately on inbound datagrams or finished blob reads!
        tokio::select! {
            res = tcp.receive(milliseconds(start)) => {
                if let Err(err) = res {
                    if shutdown.load(Ordering::Relaxed) {
                        break;
                    }
                    return Err(err).context("Receive FIPS blob service stream");
                }
            }
            maybe_done = done_rx.recv() => {
                if let Some(outcome) = maybe_done {
                    apply_blob_work_outcome(outcome, &mut active, &mut tcp, &cfg).await;
                }
            }
            _ = poll_tick.tick() => {
                tcp.poll(milliseconds(start)).await.context("Poll FIPS blob service")?;
            }
        }
    }

    for (id, mut conn) in active.drain() {
        conn.log_v2_closed();
        conn.cancel_all();
        let _ = tcp.abort(id).await;
    }
    if let Some(t) = &cfg.telemetry {
        t.set_blob_active_conns(0);
    }
    Ok(())
}

struct RpcWorkOutcome {
    conn_id: ConnectionId,
    req_id: u32,
    path: String,
    response: RpcResponse,
}

struct RpcConnection {
    peer_pubkey: String,
    reader: FrameReader,
    write_queue: FrameWriteQueue,
    active: HashMap<u32, AbortHandle>,
    last_activity: Instant,
}

impl RpcConnection {
    fn new(peer_pubkey: String) -> Self {
        Self {
            peer_pubkey,
            reader: FrameReader::default(),
            write_queue: FrameWriteQueue::default(),
            active: HashMap::new(),
            last_activity: Instant::now(),
        }
    }

    fn abort_all(&mut self) -> usize {
        let count = self.active.len();
        for (_, handle) in self.active.drain() {
            handle.abort();
        }
        count
    }
}

/// Event-driven port 39019 Atlas FIPS RPC server speaking exact `packages/fips/src/rpc.ts` framing.
pub async fn run_rpc_server(
    endpoint: Arc<FipsEndpoint>,
    rpc_port: u16,
    upstream: RpcUpstream,
    host_store: Arc<Mutex<HostStore>>,
    shutdown: Arc<AtomicBool>,
) -> Result<()> {
    run_rpc_server_with_telemetry(endpoint, rpc_port, upstream, host_store, None, shutdown).await
}

/// Event-driven port 39019 Atlas FIPS RPC server with optional live `PeerTelemetry` counters.
pub async fn run_rpc_server_with_telemetry(
    endpoint: Arc<FipsEndpoint>,
    rpc_port: u16,
    upstream: RpcUpstream,
    host_store: Arc<Mutex<HostStore>>,
    telemetry: Option<Arc<PeerTelemetry>>,
    shutdown: Arc<AtomicBool>,
) -> Result<()> {
    let mut tcp = FipsTcpEndpoint::bind(
        endpoint.clone(),
        rpc_port,
        fips_tcp_config(),
        0x41525053,
    )
    .await
    .context("Bind FIPS RPC service port")?;
    let start = Instant::now();
    let mut active_conns: HashMap<ConnectionId, RpcConnection> = HashMap::new();
    let mut total_active_rpcs: usize = 0;
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<RpcWorkOutcome>();
    let mut poll_tick = tokio::time::interval(Duration::from_millis(FIPS_TCP_POLL_INTERVAL_MS));
    poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let enqueue_rpc_response =
        |conn: &mut RpcConnection, req_id: u32, resp: &RpcResponse| -> Result<()> {
            let (kind, payload) = encode_rpc_response_payload(resp)?;
            conn.write_queue
                .push(Some(req_id), encode_mux_frame(req_id, kind, &payload));
            Ok(())
        };

    while !shutdown.load(Ordering::Relaxed) {
        while let Some(id) = tcp.accept() {
            if active_conns.len() >= MAX_ACTIVE_RPC_CONNS {
                let _ = tcp.abort(id).await;
                continue;
            }
            let Some(peer) = tcp.peer(id) else {
                let _ = tcp.abort(id).await;
                continue;
            };
            active_conns.insert(id, RpcConnection::new(peer.pubkey().to_string()));
        }

        while let Ok(outcome) = done_rx.try_recv() {
            let Some(conn) = active_conns.get_mut(&outcome.conn_id) else {
                continue;
            };
            if conn.active.remove(&outcome.req_id).is_none() {
                // Already cancelled; active counter already decremented on CANCEL.
                continue;
            }
            total_active_rpcs = total_active_rpcs.saturating_sub(1);
            conn.last_activity = Instant::now();
            if outcome.response.status >= 400
                && let Some(t) = &telemetry
            {
                t.record_rpc_error();
            }
            eprintln!(
                "{}",
                json!({
                    "stage": "rpc-served",
                    "port": rpc_port,
                    "path": outcome.path,
                    "status": outcome.response.status
                })
            );
            let _ = enqueue_rpc_response(conn, outcome.req_id, &outcome.response);
        }

        let mut remove = Vec::new();
        let now_ms = milliseconds(start);
        for (&id, conn) in active_conns.iter_mut() {
            if tcp.state(id).is_none() {
                remove.push(id);
                continue;
            }
            if conn.active.is_empty() && conn.last_activity.elapsed() > V2_IDLE_TIMEOUT {
                let _ = tcp.abort(id).await;
                remove.push(id);
                continue;
            }

            let step: Result<bool> = async {
                loop {
                    let chunk = tcp.read(id, MUX_IO_CHUNK_BYTES, now_ms).await?;
                    if chunk.is_empty() {
                        break;
                    }
                    conn.last_activity = Instant::now();
                    conn.reader.push(&chunk);
                }

                while let Some((hdr, payload)) = conn.reader.next_frame(RPC_MAX_REQUEST)? {
                    conn.last_activity = Instant::now();
                    match hdr.kind {
                        RPC_KIND_CANCEL => {
                            ensure!(payload.is_empty(), "Invalid RPC CANCEL payload");
                            if let Some(handle) = conn.active.remove(&hdr.req_id) {
                                handle.abort();
                                total_active_rpcs = total_active_rpcs.saturating_sub(1);
                            }
                            conn.write_queue.cancel_req(hdr.req_id);
                        }
                        RPC_KIND_REQUEST => {
                            if let Some(t) = &telemetry {
                                t.record_rpc_request();
                            }
                            if conn.active.contains_key(&hdr.req_id)
                                || total_active_rpcs >= RPC_MAX_SERVER_ACTIVE
                            {
                                if let Some(t) = &telemetry {
                                    t.record_rpc_error();
                                }
                                let busy = RpcResponse::json_error(
                                    503,
                                    "FIPS server operation queue is full",
                                );
                                enqueue_rpc_response(conn, hdr.req_id, &busy)?;
                                continue;
                            }
                            let parsed = std::str::from_utf8(&payload)
                                .context("Invalid UTF-8 RPC payload")
                                .and_then(|s| {
                                    serde_json::from_str::<RpcRequest>(s)
                                        .context("Invalid JSON RPC payload")
                                })
                                .and_then(validate_rpc_request);
                            let req = match parsed {
                                Ok(v) => v,
                                Err(err) => {
                                    if let Some(t) = &telemetry {
                                        t.record_rpc_error();
                                    }
                                    let bad = RpcResponse::json_error(400, err.to_string());
                                    enqueue_rpc_response(conn, hdr.req_id, &bad)?;
                                    continue;
                                }
                            };

                            let store_c = host_store.clone();
                            let upstream_c = upstream.clone();
                            let peer_pk = conn.peer_pubkey.clone();
                            let tx = done_tx.clone();
                            let req_id = hdr.req_id;
                            let path_label = req.path.clone();

                            let task = tokio::spawn(async move {
                                let root = req.root.clone();
                                let authorized_map = tokio::task::spawn_blocking(move || {
                                    store_c
                                        .lock()
                                        .ok()
                                        .and_then(|mut s| s.resolve_map_id_for_root(&root, Some(&peer_pk)))
                                })
                                .await
                                .ok()
                                .flatten();

                                let response = match authorized_map {
                                    None => RpcResponse::json_error(404, "Map is not published"),
                                    Some(map_id) => {
                                        match tokio::time::timeout(
                                            FIPS_RPC_TIMEOUT,
                                            upstream_c.proxy(&map_id, &req),
                                        )
                                        .await
                                        {
                                            Ok(Ok(resp)) => resp,
                                            Ok(Err(err)) => {
                                                RpcResponse::json_error(502, err.to_string())
                                            }
                                            Err(_) => RpcResponse::json_error(
                                                504,
                                                "FIPS operation timed out",
                                            ),
                                        }
                                    }
                                };
                                let _ = tx.send(RpcWorkOutcome {
                                    conn_id: id,
                                    req_id,
                                    path: path_label,
                                    response,
                                });
                            });
                            conn.active.insert(hdr.req_id, task.abort_handle());
                            total_active_rpcs += 1;
                        }
                        other => bail!("Unsupported FIPS RPC frame kind {other}"),
                    }
                }

                let wrote = conn.write_queue.flush_to_tcp(&mut tcp, id, now_ms).await?;
                if wrote > 0 {
                    conn.last_activity = Instant::now();
                }

                if tcp.is_read_closed(id)
                    && conn.reader.available() == 0
                    && conn.active.is_empty()
                    && conn.write_queue.is_empty()
                {
                    let _ = tcp.close(id, now_ms).await;
                    return Ok(true);
                }
                Ok(false)
            }
            .await;

            match step {
                Ok(true) => remove.push(id),
                Ok(false) => {}
                Err(e) => {
                    if let Some(t) = &telemetry {
                        t.record_rpc_error();
                        t.push_event("warn", format!("RPC client error: {e}"));
                    }
                    eprintln!(
                        "{}",
                        json!({"stage": "rpc-client-error", "message": e.to_string()})
                    );
                    let _ = tcp.abort(id).await;
                    remove.push(id);
                }
            }
        }
        for id in remove {
            if let Some(mut conn) = active_conns.remove(&id) {
                total_active_rpcs = total_active_rpcs.saturating_sub(conn.abort_all());
            }
        }

        tokio::select! {
            res = tcp.receive(milliseconds(start)) => {
                if let Err(err) = res {
                    if shutdown.load(Ordering::Relaxed) {
                        break;
                    }
                    return Err(err).context("Receive FIPS RPC service stream");
                }
            }
            maybe_done = done_rx.recv() => {
                if let Some(outcome) = maybe_done {
                    if let Some(conn) = active_conns.get_mut(&outcome.conn_id) {
                        if conn.active.remove(&outcome.req_id).is_some() {
                            total_active_rpcs = total_active_rpcs.saturating_sub(1);
                            conn.last_activity = Instant::now();
                            if outcome.response.status >= 400
                                && let Some(t) = &telemetry
                            {
                                t.record_rpc_error();
                            }
                            eprintln!(
                                "{}",
                                json!({
                                    "stage": "rpc-served",
                                    "port": rpc_port,
                                    "path": outcome.path,
                                    "status": outcome.response.status
                                })
                            );
                            let _ = enqueue_rpc_response(conn, outcome.req_id, &outcome.response);
                        }
                    }
                }
            }
            _ = poll_tick.tick() => {
                tcp.poll(milliseconds(start)).await.context("Poll FIPS RPC service")?;
            }
        }
    }

    for (id, mut conn) in active_conns.drain() {
        conn.abort_all();
        let _ = tcp.abort(id).await;
    }
    Ok(())
}

/// Default RPC port exported for binaries.
pub const DEFAULT_RPC_PORT: u16 = FIPS_RPC_PORT;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        SERVICE_PORT,
        atlas::{Link, Settings},
        config,
        policy::Policy,
        rpc::{FipsRpcClient, RpcResponseBody},
    };
    use rusqlite::Connection;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::MetadataExt;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    const PUBLIC_ID: &str = "11111111-1111-1111-1111-111111111111";
    const PRIVATE_ID: &str = "22222222-2222-2222-2222-222222222222";

    fn fp(path: &std::path::Path) -> String {
        let m = std::fs::metadata(path).unwrap();
        format!(
            "{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime() as i128 * 1_000_000_000 + m.mtime_nsec() as i128,
            m.ctime() as i128 * 1_000_000_000 + m.ctime_nsec() as i128
        )
    }

    fn write_host_map(
        dir: &std::path::Path,
        id: &str,
        name: &str,
        blobs: &[(&[u8], bool)],
        with_event: bool,
    ) -> (String, Vec<String>) {
        // Build a simple valid 1-level Hashtree root node referencing all blobs as leaves
        // OR if single blob <= 65536, store directly as root.
        let mut archive = Vec::new();
        let mut offsets = Vec::new();
        let mut leaf_hashes = Vec::new();
        for (data, _) in blobs {
            let start = archive.len() as u64;
            archive.extend_from_slice(data);
            let h = hex::encode(Sha256::digest(data));
            offsets.push((h.clone(), start, data.len() as u64));
            leaf_hashes.push(h);
        }
        let archive_path = dir.join(format!("hosted/{id}.atlas"));
        std::fs::write(&archive_path, &archive).unwrap();

        #[derive(serde::Serialize)]
        struct Child {
            #[serde(with = "serde_bytes")]
            h: Vec<u8>,
            s: u64,
            t: u8,
        }
        #[derive(serde::Serialize)]
        struct Parent {
            l: Vec<Child>,
            t: u8,
        }
        let root_node = rmp_serde::to_vec_named(&Parent {
            l: offsets
                .iter()
                .map(|(h, _, len)| Child {
                    h: hex::decode(h).unwrap(),
                    s: *len,
                    t: 0,
                })
                .collect(),
            t: 1,
        })
        .unwrap();
        let root = hex::encode(Sha256::digest(&root_node));

        let snapshot = hex::encode(Sha256::digest(id.as_bytes()));
        let manifest = json!({
            "snapshot": snapshot,
            "name": name,
            "bounds": [15.3, 47.6, 15.72, 48.12],
            "minZoom": 0,
            "maxZoom": 16,
            "tileLayers": ["land", "water"]
        });
        let offer = json!({
            "id": id,
            "bytes": archive.len(),
            "manifest": manifest,
            "url": format!("htree://{root}"),
            "hashtree": {
                "version": 1,
                "root": root,
                "bytes": archive.len(),
                "chunkBytes": 16384,
                "providers": []
            }
        });
        let pub_json = if with_event {
            json!({
                "state": "ready",
                "event": {
                    "tags": [
                        ["g", "u2"],
                        ["g", "u2d"],
                        ["t", "atlas-z5-17-11"],
                        ["cap", "vector"],
                        ["cap", "ai-scene"],
                        ["bbox", "15.3,47.6,15.72,48.12"],
                        ["bytes", archive.len().to_string()],
                        ["source-date", "2026-10-06"]
                    ]
                },
                "offer": offer
            })
        } else {
            json!({"state": "ready", "offer": offer})
        };
        std::fs::write(dir.join(format!("hashtree/{id}.json")), pub_json.to_string()).unwrap();
        std::fs::write(
            dir.join(format!("hosted/{id}.json")),
            json!({"state": "ready", "served": true, "manifest": manifest}).to_string(),
        )
        .unwrap();

        let db = Connection::open(dir.join(format!("hashtree/{id}.sqlite"))).unwrap();
        db.execute_batch("CREATE TABLE blobs(hash TEXT PRIMARY KEY,start INTEGER,length INTEGER,data BLOB); CREATE TABLE meta(json TEXT);").unwrap();
        db.execute(
            "INSERT INTO blobs VALUES (?,NULL,?,?)",
            rusqlite::params![root, root_node.len(), root_node],
        )
        .unwrap();
        for (h, start, len) in offsets {
            db.execute(
                "INSERT INTO blobs VALUES (?,?,?,NULL)",
                rusqlite::params![h, start, len],
            )
            .unwrap();
        }
        let meta = json!({
            "version": 1,
            "root": root,
            "bytes": archive.len(),
            "chunkBytes": 16384,
            "path": archive_path,
            "fingerprint": fp(&archive_path)
        });
        db.execute("INSERT INTO meta VALUES (?)", [meta.to_string()])
            .unwrap();
        (root, leaf_hashes)
    }

    #[tokio::test]
    async fn end_to_end_v1_v2_mux_cancel_access_and_rpc_over_loopback_fips() {
        let dir = std::env::temp_dir().join(format!(
            "atlas-e2e-fips-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        for p in ["hashtree", "hosted", "fips"] {
            std::fs::create_dir_all(dir.join(p)).unwrap();
        }
        std::fs::write(dir.join("fips/settings.json"), r#"{"enabled":true}"#).unwrap();

        // 20 distinct blobs (each 2000 bytes -> total 40000 > chunkBytes 16384 so root is Merkle node!)
        let blob_data: Vec<Vec<u8>> = (0..20u8)
            .map(|i| vec![i.wrapping_mul(17).wrapping_add(3); 2000])
            .collect();
        let blob_refs: Vec<(&[u8], bool)> = blob_data.iter().map(|b| (b.as_slice(), false)).collect();
        let (public_root, leaf_hashes) =
            write_host_map(&dir, PUBLIC_ID, "Public Alps", &blob_refs, true);

        let priv_blob = vec![0xee; 20000];
        let (private_root, _priv_leaves) =
            write_host_map(&dir, PRIVATE_ID, "Private Map", &[(&priv_blob, false)], false);

        // Bind a mock HTTP Atlas upstream server.
        let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_addr = http_listener.local_addr().unwrap();
        let http_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let http_hits_srv = http_hits.clone();
        let http_task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = http_listener.accept().await else {
                    break;
                };
                let hits = http_hits_srv.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    hits.fetch_add(1, Ordering::SeqCst);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    if first_line.contains("/api/capabilities") {
                        let body = r#"{"version":1,"operations":["search","peak","route"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else if first_line.contains("/api/search") {
                        let body = r#"{"result":{"hits":[{"name":"Lilienfeld"}]}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Atlas-Snapshot: snap-1\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let body = r#"{"error":"Unknown operation"}"#;
                        let resp = format!(
                            "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        // Pick an ephemeral free TCP port for the FIPS server listener.
        let probe_sock = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let fips_bind = probe_sock.local_addr().unwrap().to_string();
        drop(probe_sock);

        let server_secret = [42u8; 32];
        let server_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(config("tcp", Some(&fips_bind)).unwrap())
                .identity_nsec(hex::encode(server_secret))
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let server_npub = server_endpoint.npub().to_string();

        // Restrict PRIVATE_ID to a specific peer (not our unauthorized test client!)
        let allowed_peer = "77".repeat(32);
        std::fs::write(
            dir.join("map-access.json"),
            json!({
                "version": 1,
                "maps": {
                    PRIVATE_ID: {
                        "visibility": "private",
                        "allowedPubkeys": [format!("02{allowed_peer}")],
                        "tokens": []
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let store = Arc::new(Mutex::new(HostStore::open(&dir).unwrap()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let blob_cfg = BlobServerConfig {
            service_port: SERVICE_PORT,
            directory: dir.clone(),
            transport_label: "tcp".into(),
            host_store: Some(store.clone()),
            static_offers: Vec::new(),
            static_catalog_hash: String::new(),
            static_catalog_payload: Vec::new(),
            catalog_secret: server_secret,
            corrupt: false,
            server_profile: None,
            telemetry: None,
        };
        let blob_task = tokio::spawn(run_blob_server(
            server_endpoint.clone(),
            blob_cfg,
            shutdown.clone(),
        ));
        let upstream = RpcUpstream::parse(&format!("http://{http_addr}")).unwrap();
        let rpc_task = tokio::spawn(run_rpc_server(
            server_endpoint.clone(),
            FIPS_RPC_PORT,
            upstream,
            store.clone(),
            shutdown.clone(),
        ));

        // Wait briefly for listeners to bind.
        tokio::time::sleep(Duration::from_millis(50)).await;

        // Open client via Link using direct TCP + bootstrap=None (wait: use bootstrap=Some pointing to server itself for mesh catalog discovery!).
        let settings = Settings {
            transport: "tcp".into(),
            address: String::new(),
            peer: server_npub.clone(),
            catalog: String::new(),
            publisher: String::new(),
            bootstrap: Some(crate::atlas::Bootstrap {
                peer: server_npub.clone(),
                address: fips_bind.clone(),
            }),
        };
        let cancel = AtomicBool::new(false);
        let mut link = Link::open(&settings, &cancel, &mut |_| {}).await.unwrap();

        // 1. Test legacy v1 catalog discovery + v1 blob fetch!
        let mut policy_v1 = link.discover(&settings, &cancel, &mut |_| {}).await.unwrap();
        assert_eq!(policy_v1.offers.len(), 1, "Private map must be hidden from unauthorized peer");
        assert_eq!(policy_v1.offers[0]["id"], PUBLIC_ID);
        policy_v1.select(&public_root, now()).unwrap();
        let root_bytes_v1 = link.get(&public_root, &cancel, &mut |_| {}).await.unwrap();
        policy_v1.accept(&public_root, &public_root, &root_bytes_v1, now()).unwrap();

        // 2. Test MuxStream v2 catalog (spatial tags verified by Policy::discover!) + 20 pipelined blobs!
        let mut v2 = link.open_v2_session(&cancel).await.unwrap();
        let cat_bytes = v2.catalog(&cancel).await.unwrap();
        let mut policy_v2 = Policy::discover(
            &cat_bytes,
            &settings.trusted_publisher().unwrap(),
            &settings.peer,
            now(),
        )
        .unwrap();
        assert_eq!(policy_v2.offers.len(), 1);
        policy_v2.select(&public_root, now()).unwrap();

        let root_bytes_v2 = v2.get_batch(&[public_root.clone()], 1, &cancel).await.unwrap();
        assert_eq!(root_bytes_v2[0], root_bytes_v1);
        policy_v2
            .accept(&public_root, &public_root, &root_bytes_v2[0], now())
            .unwrap();

        // Pipeline all 20 leaf blobs concurrently (concurrency=16) over ONE persistent v2 stream!
        let leaves_v2 = v2.get_batch(&leaf_hashes, 16, &cancel).await.unwrap();
        assert_eq!(leaves_v2.len(), 20);
        for (i, bytes) in leaves_v2.iter().enumerate() {
            assert_eq!(bytes, &blob_data[i]);
            policy_v2
                .accept(&public_root, &leaf_hashes[i], bytes, now())
                .unwrap();
        }

        // Private blob must return MISSING (error in get_batch) to unauthorized peer!
        assert!(v2.get_batch(&[private_root.clone()], 1, &cancel).await.is_err());

        // Close v2 session cleanly.
        v2.close().await;

        // 3. Test Port 39019 FIPS RPC over a single persistent MuxStream:
        //    GET capabilities, POST search, private map (404 without hitting upstream),
        //    authorized private map (200), malformed path (400 keeping stream open), and CANCEL!
        let mut rpc = FipsRpcClient::open(link.endpoint(), link.peer(), Duration::from_secs(10))
            .await
            .unwrap();

        let cap_resp = rpc
            .request(
                RpcRequest {
                    root: public_root.clone(),
                    path: "capabilities".into(),
                    method: "GET".into(),
                    body: None,
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(cap_resp.status, 200);
        assert_eq!(cap_resp.json_value().unwrap()["version"], 1);

        let search_resp = rpc
            .request(
                RpcRequest {
                    root: public_root.clone(),
                    path: "search".into(),
                    method: "POST".into(),
                    body: Some(json!({"snapshot": format!("snap-{PUBLIC_ID}"), "input": {"query": "Lilienfeld"}})),
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(search_resp.status, 200);
        assert_eq!(
            search_resp.json_value().unwrap()["result"]["hits"][0]["name"],
            "Lilienfeld"
        );
        assert!(matches!(search_resp.body, RpcResponseBody::Json(_)));

        let hits_before_private = http_hits.load(Ordering::SeqCst);
        let priv_resp = rpc
            .request(
                RpcRequest {
                    root: private_root.clone(),
                    path: "capabilities".into(),
                    method: "GET".into(),
                    body: None,
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(priv_resp.status, 404);
        assert_eq!(
            http_hits.load(Ordering::SeqCst),
            hits_before_private,
            "Unauthorized RPC for private root must NOT touch upstream HTTP server"
        );

        // 4. Now authorize this client's pubkey (using 66-hex compressed form in map-access.json!)
        //    and verify the same peer can immediately discover private map via v2 CATALOG_REQ,
        //    fetch its blobs via v2 BLOB_GET, AND execute port 39019 RPC on the private root!
        let client_xonly = fips_core::PeerIdentity::from_npub(link.endpoint().npub())
            .unwrap()
            .pubkey()
            .to_string();
        std::fs::write(
            dir.join("map-access.json"),
            json!({
                "version": 1,
                "maps": {
                    PRIVATE_ID: {
                        "visibility": "private",
                        "allowedPubkeys": [format!("03{client_xonly}")],
                        "tokens": []
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let mut v2_authed = link.open_v2_session(&cancel).await.unwrap();
        let cat_authed = v2_authed.catalog(&cancel).await.unwrap();
        let policy_authed = Policy::discover(
            &cat_authed,
            &settings.trusted_publisher().unwrap(),
            &settings.peer,
            now(),
        )
        .unwrap();
        assert_eq!(
            policy_authed.offers.len(),
            2,
            "Authorized peer must see both public and private maps"
        );
        let priv_root_bytes = v2_authed
            .get_batch(std::slice::from_ref(&private_root), 1, &cancel)
            .await
            .unwrap();
        assert!(!priv_root_bytes[0].is_empty());
        v2_authed.close().await;

        let priv_rpc_ok = rpc
            .request(
                RpcRequest {
                    root: private_root.clone(),
                    path: "capabilities".into(),
                    method: "GET".into(),
                    body: None,
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(priv_rpc_ok.status, 200);

        // 5. On the SAME persistent RPC stream: invalid request gets 400 (stream stays alive),
        //    CANCEL works cleanly, and a subsequent valid request succeeds!
        let bad_id = rpc.alloc_req_id();
        let bad_json = br#"{"root":"0000000000000000000000000000000000000000000000000000000000000000","path":"../admin","method":"GET"}"#;
        rpc.queue_raw_frame(bad_id, RPC_KIND_REQUEST, bad_json);

        let cancel_id = rpc.alloc_req_id();
        let good_json = serde_json::to_vec(&RpcRequest {
            root: public_root.clone(),
            path: "capabilities".into(),
            method: "GET".into(),
            body: None,
        })
        .unwrap();
        rpc.queue_raw_frame(cancel_id, RPC_KIND_REQUEST, &good_json);
        rpc.queue_raw_frame(cancel_id, RPC_KIND_CANCEL, &[]);

        let bad_resp = rpc
            .wait_response(bad_id, Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(bad_resp.status, 400);

        let after_cancel_resp = rpc
            .request(
                RpcRequest {
                    root: public_root.clone(),
                    path: "capabilities".into(),
                    method: "GET".into(),
                    body: None,
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(after_cancel_resp.status, 200);

        rpc.close().await;
        link.close().await;
        shutdown.store(true, Ordering::SeqCst);
        let _ = server_endpoint.shutdown().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), blob_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), rpc_task).await;
        http_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn blob_connection_tracks_v2_closed_summary_only_for_v2_streams() {
        let mut v1 = BlobConnection::new("peer-v1".into());
        v1.protocol = Some(StreamProtocol::V1SingleShot);
        assert_eq!(v1.v2_closed_summary(), None);

        let mut undetected = BlobConnection::new("peer-none".into());
        assert_eq!(undetected.v2_closed_summary(), None);
        undetected.record_v2_blob_served(128);
        assert_eq!(undetected.v2_closed_summary(), None);

        let mut v2 = BlobConnection::new("peer-v2".into());
        v2.protocol = Some(StreamProtocol::V2Mux);
        assert_eq!(
            v2.v2_closed_summary(),
            Some(json!({"stage": "v2-closed", "blobs": 0, "bytes": 0}))
        );
        v2.record_v2_blob_served(4096);
        v2.record_v2_blob_served(16384);
        assert_eq!(
            v2.v2_closed_summary(),
            Some(json!({"stage": "v2-closed", "blobs": 2, "bytes": 20480}))
        );
    }

    #[tokio::test]
    async fn server_profile_catalog_embedding_live_reload_and_rpc_telemetry() {
        let dir = std::env::temp_dir().join(format!(
            "atlas-srv-profile-tel-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        for p in ["hashtree", "hosted", "fips"] {
            std::fs::create_dir_all(dir.join(p)).unwrap();
        }
        std::fs::write(dir.join("fips/settings.json"), r#"{"enabled":true}"#).unwrap();

        let blob = vec![0x5a; 20_000];
        let (public_root, _) = write_host_map(&dir, PUBLIC_ID, "Alpine Node Map", &[(&blob, false)], true);

        // Verify signed_catalog_with_profile embeds "server" cleanly and omits it when None.
        let secret = [51u8; 32];
        let mut store_check = HostStore::open(&dir).unwrap();
        let offers = store_check.catalog_offers_for_peer(None);
        let initial_profile = ServerProfile {
            name: Some("Alpine Host".into()),
            image: Some("https://maps.example.com/alpine.png".into()),
            description: Some("European v4 mirror".into()),
            website: Some("https://maps.example.com".into()),
            region: Some("eu-central".into()),
        };
        let (pub_hex, with_srv_bytes) =
            signed_catalog_with_profile(&offers, "npub1peer", secret, Some(&initial_profile))
                .unwrap();
        let policy_with = Policy::discover(&with_srv_bytes, &pub_hex, "npub1peer", now()).unwrap();
        let srv = policy_with.server.as_ref().expect("embedded server profile");
        assert_eq!(srv["name"], "Alpine Host");
        assert_eq!(srv["image"], "https://maps.example.com/alpine.png");
        assert_eq!(srv["description"], "European v4 mirror");
        assert_eq!(srv["website"], "https://maps.example.com");
        assert_eq!(srv["region"], "eu-central");

        let (_, without_srv_bytes) =
            signed_catalog_with_profile(&offers, "npub1peer", secret, None).unwrap();
        let policy_without =
            Policy::discover(&without_srv_bytes, &pub_hex, "npub1peer", now()).unwrap();
        assert_eq!(policy_without.server, None);

        // Now verify live server profile reload over a single persistent v2 connection
        // AND real RPC request/error counters via run_rpc_server_with_telemetry!
        let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_addr = http_listener.local_addr().unwrap();
        let http_task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = http_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    if sock.read(&mut buf).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let body = r#"{"version":1,"operations":["search"]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        let probe_sock = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let fips_bind = probe_sock.local_addr().unwrap().to_string();
        drop(probe_sock);

        let server_ep = Arc::new(
            FipsEndpoint::builder()
                .config(config("tcp", Some(&fips_bind)).unwrap())
                .identity_nsec(hex::encode(secret))
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let server_npub = server_ep.npub().to_string();

        let shared_profile: SharedServerProfile =
            Arc::new(std::sync::RwLock::new(Some(initial_profile)));
        let telemetry = Arc::new(PeerTelemetry::default());
        let store = Arc::new(Mutex::new(HostStore::open(&dir).unwrap()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let blob_cfg = BlobServerConfig {
            service_port: SERVICE_PORT,
            directory: dir.clone(),
            transport_label: "tcp".into(),
            host_store: Some(store.clone()),
            static_offers: Vec::new(),
            static_catalog_hash: String::new(),
            static_catalog_payload: Vec::new(),
            catalog_secret: secret,
            corrupt: false,
            server_profile: Some(shared_profile.clone()),
            telemetry: Some(telemetry.clone()),
        };
        let blob_task = tokio::spawn(run_blob_server(
            server_ep.clone(),
            blob_cfg,
            shutdown.clone(),
        ));
        let upstream = RpcUpstream::parse(&format!("http://{http_addr}")).unwrap();
        let rpc_task = tokio::spawn(run_rpc_server_with_telemetry(
            server_ep.clone(),
            FIPS_RPC_PORT,
            upstream,
            store,
            Some(telemetry.clone()),
            shutdown.clone(),
        ));
        tokio::time::sleep(Duration::from_millis(50)).await;

        let settings = Settings {
            transport: "tcp".into(),
            address: String::new(),
            peer: server_npub.clone(),
            catalog: String::new(),
            publisher: String::new(),
            bootstrap: Some(crate::atlas::Bootstrap {
                peer: server_npub.clone(),
                address: fips_bind,
            }),
        };
        let cancel = AtomicBool::new(false);
        let mut link = Link::open(&settings, &cancel, &mut |_| {}).await.unwrap();
        let mut v2 = link.open_v2_session(&cancel).await.unwrap();

        let cat1 = v2.catalog(&cancel).await.unwrap();
        let p1 = Policy::discover(
            &cat1,
            &settings.trusted_publisher().unwrap(),
            &settings.peer,
            now(),
        )
        .unwrap();
        assert_eq!(p1.server.as_ref().unwrap()["name"], "Alpine Host");

        // Live-update profile without dropping the active v2 session!
        *shared_profile.write().unwrap() = Some(ServerProfile {
            name: Some("Danube Reloaded".into()),
            image: None,
            description: Some("Updated live without restart".into()),
            website: None,
            region: Some("eu-west".into()),
        });

        let cat2 = v2.catalog(&cancel).await.unwrap();
        let p2 = Policy::discover(
            &cat2,
            &settings.trusted_publisher().unwrap(),
            &settings.peer,
            now(),
        )
        .unwrap();
        assert_eq!(p2.server.as_ref().unwrap()["name"], "Danube Reloaded");
        assert_eq!(p2.server.as_ref().unwrap()["region"], "eu-west");
        assert!(telemetry.blob_requests() >= 2);
        assert!(telemetry.blob_bytes_sent() >= (cat1.len() + cat2.len()) as u64);
        v2.close().await;

        // Exercise RPC success (200) and error (404 unknown root) and check atomic counters.
        let mut rpc = FipsRpcClient::open(link.endpoint(), link.peer(), Duration::from_secs(10))
            .await
            .unwrap();
        let ok_resp = rpc
            .request(
                RpcRequest {
                    root: public_root,
                    path: "capabilities".into(),
                    method: "GET".into(),
                    body: None,
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(ok_resp.status, 200);
        let err_resp = rpc
            .request(
                RpcRequest {
                    root: "99".repeat(32),
                    path: "capabilities".into(),
                    method: "GET".into(),
                    body: None,
                },
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(err_resp.status, 404);
        let rpc_stats = telemetry.rpc_snapshot();
        assert_eq!(rpc_stats.port, FIPS_RPC_PORT);
        assert_eq!(rpc_stats.requests, 2);
        assert_eq!(rpc_stats.errors, 1);

        rpc.close().await;
        link.close().await;
        shutdown.store(true, Ordering::SeqCst);
        let _ = server_ep.shutdown().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), blob_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), rpc_task).await;
        http_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
