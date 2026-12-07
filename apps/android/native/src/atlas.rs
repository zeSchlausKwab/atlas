//! Foreground native session. One authenticated physical connection, many blob streams.
use crate::{
    Request, SERVICE_PORT, config, download, download_frame, milliseconds,
    policy::{Policy, hash, now},
    pump,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use fips_core::{FipsEndpoint, PeerIdentity};
use fips_tcp_endpoint::FipsTcpEndpoint;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::Receiver,
    },
    time::{Duration, Instant},
};
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub transport: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub address: String,
    pub peer: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub catalog: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub publisher: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap: Option<Bootstrap>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bootstrap {
    pub peer: String,
    pub address: String,
}
impl Settings {
    pub fn validate(&self) -> Result<PeerIdentity> {
        let target = PeerIdentity::from_npub(&self.peer).context("Invalid map host npub")?;
        if let Some(seed) = &self.bootstrap {
            ensure!(
                self.address.is_empty() && self.catalog.is_empty() && self.publisher.is_empty(),
                "Choose npub discovery or legacy direct settings, not both"
            );
            Request {
                transport: self.transport.clone(),
                address: seed.address.clone(),
                peer: seed.peer.clone(),
                hash: "00".repeat(32),
            }
            .validate()?;
        } else {
            hash(&self.publisher)?;
            Request {
                transport: self.transport.clone(),
                address: self.address.clone(),
                peer: self.peer.clone(),
                hash: self.catalog.clone(),
            }
            .validate()?;
        }
        Ok(target)
    }
    pub fn trusted_publisher(&self) -> Result<String> {
        Ok(if self.bootstrap.is_some() {
            self.validate()?.pubkey().to_string()
        } else {
            self.publisher.clone()
        })
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Command {
    pub id: u64,
    pub root: String,
    pub hash: String,
}
pub enum Input {
    Select(String),
    Blob(Command),
}
pub struct Link {
    endpoint: Arc<FipsEndpoint>,
    tcp: FipsTcpEndpoint,
    peer: PeerIdentity,
    start: Instant,
    pub bytes: u64,
    pub blobs: u64,
}
impl Link {
    pub async fn open(
        settings: &Settings,
        cancel: &AtomicBool,
        report: &mut impl FnMut(Value),
    ) -> Result<Self> {
        let peer = settings.validate()?;
        ensure!(!cancel.load(Ordering::Relaxed), "Cancelled");
        let mut c = config(&settings.transport, None)?;
        let seed_peer = settings
            .bootstrap
            .as_ref()
            .map_or(&settings.peer, |b| &b.peer);
        let seed_address = settings
            .bootstrap
            .as_ref()
            .map_or(&settings.address, |b| &b.address);
        let mut remote =
            fips_core::config::PeerConfig::new(seed_peer, &settings.transport, seed_address);
        remote.auto_reconnect = false;
        c.peers.push(remote);
        let endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(c)
                .without_system_tun()
                .bind()
                .await?,
        );
        report(
            json!({"stage":"connecting","message":"Joining native FIPS through the pinned entry peer","carrier":settings.transport,"endpoint":seed_address,"bootstrap":seed_peer,"peer":settings.peer}),
        );
        let connected = bounded(cancel, async {
            loop {
                if let Some(p) = endpoint
                    .peers()
                    .await?
                    .into_iter()
                    .find(|p| p.connected && p.npub == *seed_peer)
                {
                    ensure!(
                        p.transport_type.as_deref() == Some(&settings.transport),
                        "Unexpected physical transport; no fallback allowed"
                    );
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            if settings.bootstrap.is_some() {
                report(json!({"stage":"resolving", "message":"Finding the map host by npub through FIPS", "peer":settings.peer}));
                endpoint.register_peer_identity(peer).await?;
                loop {
                    if let Some(next) = endpoint.resolve_next_hop(peer, None).await? {
                        report(json!({"stage":"route", "message":"Mesh route found; verifying the host's signed catalog", "peer":settings.peer,"nextHop":next.npub(),"carrier":settings.transport}));
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
            FipsTcpEndpoint::bind(
                endpoint.clone(),
                SERVICE_PORT,
                crate::mux::fips_tcp_config(),
                0x41544c43,
            )
            .await
            .context("Open FIPS blob service")
        })
        .await;
        match connected {
            Ok(tcp) => {
                report(
                    json!({"stage":"connected","carrier":settings.transport,"peer":settings.peer,"message":"Native FIPS transport ready"}),
                );
                Ok(Self {
                    endpoint,
                    tcp,
                    peer,
                    start: Instant::now(),
                    bytes: 0,
                    blobs: 0,
                })
            }
            Err(e) => {
                let _ = tokio::time::timeout(Duration::from_secs(2), endpoint.shutdown()).await;
                Err(e)
            }
        }
    }
    pub async fn get(
        &mut self,
        h: &str,
        cancel: &AtomicBool,
        report: &mut impl FnMut(Value),
    ) -> Result<Vec<u8>> {
        let digest = hash(h)?;
        // Immutable, hash-pinned GETs may be replayed after a deadline. A fresh
        // stream discards partial bytes; integrity/policy failures never retry.
        for attempt in 0..2 {
            let id = self
                .tcp
                .connect(self.peer, milliseconds(self.start))
                .await?;
            let data = bounded_for(
                cancel,
                Duration::from_secs(90),
                download(&mut self.tcp, id, &digest, self.start, report),
            )
            .await;
            match data {
                Ok(data) => {
                    self.tcp.close(id, milliseconds(self.start)).await?;
                    self.bytes += data.len() as u64;
                    self.blobs += 1;
                    return Ok(data);
                }
                Err(e) => {
                    let _ = self.tcp.abort(id).await;
                    if attempt == 0
                        && e.downcast_ref::<tokio::time::error::Elapsed>().is_some()
                        && !cancel.load(Ordering::Relaxed)
                    {
                        report(
                            json!({"stage":"retrying", "message":"Public path read timed out; retrying this verified blob once", "attempt":2}),
                        );
                    } else {
                        return Err(e);
                    }
                }
            }
        }
        unreachable!()
    }
    /// A well-known service request, validated against the host npub before it
    /// can create any resource grant. Ordinary blob reads always require SHA-256.
    pub async fn discover(
        &mut self,
        settings: &Settings,
        cancel: &AtomicBool,
        report: &mut impl FnMut(Value),
    ) -> Result<Policy> {
        if settings.bootstrap.is_none() {
            let bytes = self.get(&settings.catalog, cancel, report).await?;
            return Policy::discover(&bytes, &settings.publisher, &settings.peer, now());
        }
        let id = self
            .tcp
            .connect(self.peer, milliseconds(self.start))
            .await?;
        let result = bounded(cancel, async {
            let bytes = download_frame(&mut self.tcp, id, &[0; 32], 2, self.start, report).await?;
            let policy = Policy::discover(
                &bytes,
                &settings.trusted_publisher()?,
                &settings.peer,
                now(),
            )?;
            self.bytes += bytes.len() as u64;
            // Catalog signatures are verified, but this is not a content-addressed blob.
            Ok(policy)
        })
        .await;
        if result.is_ok() {
            self.tcp.close(id, milliseconds(self.start)).await?;
        } else {
            let _ = self.tcp.abort(id).await;
        }
        result
    }
    pub fn endpoint(&self) -> Arc<FipsEndpoint> {
        self.endpoint.clone()
    }
    pub fn peer(&self) -> PeerIdentity {
        self.peer
    }
    /// Open one persistent MuxStream v2 blob & catalog session on port 39018.
    pub async fn open_v2_session(&mut self, cancel: &AtomicBool) -> Result<V2BlobSession<'_>> {
        let id = self
            .tcp
            .connect(self.peer, milliseconds(self.start))
            .await
            .context("Open FIPS v2 MuxStream")?;
        let mut poll_tick =
            tokio::time::interval(Duration::from_millis(crate::mux::FIPS_TCP_POLL_INTERVAL_MS));
        poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let established = bounded(cancel, async {
            loop {
                match self.tcp.state(id) {
                    Some(fips_tcp::State::Established) => return Ok(()),
                    Some(fips_tcp::State::SynSent) | Some(fips_tcp::State::SynReceived) => {}
                    other => anyhow::bail!("FIPS v2 stream closed during handshake ({other:?})"),
                }
                tokio::select! {
                    res = self.tcp.receive(milliseconds(self.start)) => { res?; }
                    _ = poll_tick.tick() => { self.tcp.poll(milliseconds(self.start)).await?; }
                }
            }
        })
        .await;
        if let Err(e) = established {
            let _ = self.tcp.abort(id).await;
            return Err(e);
        }
        Ok(V2BlobSession {
            tcp: &mut self.tcp,
            id,
            start: self.start,
            next_req_id: 1,
            reader: crate::mux::FrameReader::default(),
            write_queue: crate::mux::FrameWriteQueue::default(),
            bytes: &mut self.bytes,
            blobs: &mut self.blobs,
        })
    }
    pub async fn close(&self) {
        let _ = tokio::time::timeout(Duration::from_secs(2), self.endpoint.shutdown()).await;
    }
}

/// Persistent MuxStream v2 client session over a single warm FIPS/TCP stream (port 39018).
pub struct V2BlobSession<'a> {
    tcp: &'a mut FipsTcpEndpoint,
    id: fips_tcp::ConnectionId,
    start: Instant,
    next_req_id: u32,
    reader: crate::mux::FrameReader,
    write_queue: crate::mux::FrameWriteQueue,
    bytes: &'a mut u64,
    blobs: &'a mut u64,
}

impl<'a> V2BlobSession<'a> {
    fn alloc_req_id(&mut self) -> u32 {
        let id = self.next_req_id;
        self.next_req_id = if id >= 0x3fff_fffe { 1 } else { id + 1 };
        id
    }

    /// Request the peer's signed `kind:30064` catalog via `CATALOG_REQ (kind=6)`.
    pub async fn catalog(&mut self, cancel: &AtomicBool) -> Result<Vec<u8>> {
        let req_id = self.alloc_req_id();
        self.write_queue.push(
            Some(req_id),
            crate::mux::encode_mux_frame(req_id, crate::mux::BLOB_KIND_CATALOG_REQ, &[]),
        );
        let mut poll_tick =
            tokio::time::interval(Duration::from_millis(crate::mux::FIPS_TCP_POLL_INTERVAL_MS));
        poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let data = bounded(cancel, async {
            loop {
                let now_ms = milliseconds(self.start);
                self.write_queue
                    .flush_to_tcp(self.tcp, self.id, now_ms)
                    .await?;
                loop {
                    let chunk = self
                        .tcp
                        .read(self.id, crate::mux::MUX_IO_CHUNK_BYTES, now_ms)
                        .await?;
                    if chunk.is_empty() {
                        break;
                    }
                    self.reader.push(&chunk);
                }
                while let Some((hdr, payload)) = self.reader.next_frame(crate::MAX_BLOB)? {
                    if hdr.req_id != req_id {
                        continue;
                    }
                    return match hdr.kind {
                        crate::mux::BLOB_KIND_FOUND => Ok(payload),
                        crate::mux::BLOB_KIND_MISSING => {
                            anyhow::bail!("Peer returned MISSING for catalog")
                        }
                        crate::mux::BLOB_KIND_ERROR => {
                            anyhow::bail!(
                                "Peer catalog error: {}",
                                String::from_utf8_lossy(&payload)
                            )
                        }
                        other => anyhow::bail!("Unexpected v2 catalog response kind {other}"),
                    };
                }
                ensure!(
                    !self.tcp.is_read_closed(self.id),
                    "Peer closed v2 stream before catalog response"
                );
                tokio::select! {
                    res = self.tcp.receive(milliseconds(self.start)) => { res?; }
                    _ = poll_tick.tick() => { self.tcp.poll(milliseconds(self.start)).await?; }
                }
            }
        })
        .await?;
        *self.bytes += data.len() as u64;
        Ok(data)
    }

    /// Fetch multiple SHA-256 verified blobs concurrently over this persistent MuxStream v2.
    pub async fn get_batch(
        &mut self,
        hashes: &[String],
        concurrency: usize,
        cancel: &AtomicBool,
    ) -> Result<Vec<Vec<u8>>> {
        let concurrency = concurrency.clamp(1, crate::mux::MAX_SERVER_CONCURRENT_PER_CONN);
        let parsed: Vec<[u8; 32]> = hashes.iter().map(|h| hash(h)).collect::<Result<_>>()?;
        let mut results: Vec<Option<Vec<u8>>> = vec![None; parsed.len()];
        let mut pending: std::collections::HashMap<u32, (usize, [u8; 32])> =
            std::collections::HashMap::new();
        let mut next_idx = 0usize;
        let mut completed = 0usize;
        let mut poll_tick =
            tokio::time::interval(Duration::from_millis(crate::mux::FIPS_TCP_POLL_INTERVAL_MS));
        poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        bounded_for(cancel, Duration::from_secs(120), async {
            while completed < parsed.len() {
                while next_idx < parsed.len() && pending.len() < concurrency {
                    let req_id = self.alloc_req_id();
                    let mut payload = [0u8; crate::mux::BLOB_GET_PAYLOAD_BYTES];
                    payload[0] = 1; // HTL 1
                    payload[1..33].copy_from_slice(&parsed[next_idx]);
                    self.write_queue.push(
                        Some(req_id),
                        crate::mux::encode_mux_frame(req_id, crate::mux::BLOB_KIND_GET, &payload),
                    );
                    pending.insert(req_id, (next_idx, parsed[next_idx]));
                    next_idx += 1;
                }

                let now_ms = milliseconds(self.start);
                self.write_queue
                    .flush_to_tcp(self.tcp, self.id, now_ms)
                    .await?;
                loop {
                    let chunk = self
                        .tcp
                        .read(self.id, crate::mux::MUX_IO_CHUNK_BYTES, now_ms)
                        .await?;
                    if chunk.is_empty() {
                        break;
                    }
                    self.reader.push(&chunk);
                }

                while let Some((hdr, payload)) = self.reader.next_frame(crate::MAX_BLOB)? {
                    let Some((idx, expected)) = pending.remove(&hdr.req_id) else {
                        continue;
                    };
                    match hdr.kind {
                        crate::mux::BLOB_KIND_FOUND => {
                            crate::verify(&payload, &expected)?;
                            *self.bytes += payload.len() as u64;
                            *self.blobs += 1;
                            results[idx] = Some(payload);
                            completed += 1;
                        }
                        crate::mux::BLOB_KIND_MISSING => {
                            anyhow::bail!("Peer does not have blob {}", hashes[idx]);
                        }
                        crate::mux::BLOB_KIND_ERROR => {
                            anyhow::bail!(
                                "Peer error for blob {}: {}",
                                hashes[idx],
                                String::from_utf8_lossy(&payload)
                            );
                        }
                        other => anyhow::bail!("Unexpected v2 blob response kind {other}"),
                    }
                }

                if completed >= parsed.len() {
                    break;
                }
                ensure!(
                    !self.tcp.is_read_closed(self.id),
                    "Peer closed v2 stream with {} requests still pending",
                    pending.len()
                );

                // If we can queue more requests immediately, loop without waiting.
                if next_idx < parsed.len() && pending.len() < concurrency {
                    continue;
                }
                tokio::select! {
                    res = self.tcp.receive(milliseconds(self.start)) => { res?; }
                    _ = poll_tick.tick() => { self.tcp.poll(milliseconds(self.start)).await?; }
                }
            }
            Ok(())
        })
        .await?;

        Ok(results.into_iter().map(Option::unwrap).collect())
    }

    pub async fn close(self) {
        let _ = self.tcp.close(self.id, milliseconds(self.start)).await;
    }
}
async fn bounded<T>(
    cancel: &AtomicBool,
    f: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    bounded_for(cancel, Duration::from_secs(25), f).await
}
async fn bounded_for<T>(
    cancel: &AtomicBool,
    deadline: Duration,
    f: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    ensure!(!cancel.load(Ordering::Relaxed), "Cancelled");
    tokio::select! {
        r=tokio::time::timeout(deadline,f)=>r.with_context(||format!("Native FIPS timed out after {} seconds. Check the entry peer, network and transport; no fallback was used.",deadline.as_secs()))?,
        _=async {while !cancel.load(Ordering::Relaxed){tokio::time::sleep(Duration::from_millis(20)).await;}}=>anyhow::bail!("Cancelled; native connection closed")
    }
}
pub async fn run(
    settings: Settings,
    receiver: Receiver<Input>,
    cancel: &AtomicBool,
    mut report: impl FnMut(Value),
) -> Result<()> {
    let mut link = Link::open(&settings, cancel, &mut report).await?;
    let operation=async {
        let mut policy=link.discover(&settings,cancel,&mut report).await?;
        report(json!({"stage":"catalog","offers":policy.offers,"carrier":settings.transport,"peer":settings.peer,"bytes":link.bytes,"blobs":link.blobs,"message":"Host identity and signed catalog verified. Choose a map to grant access."}));
        loop {
            ensure!(!cancel.load(Ordering::Relaxed),"Cancelled; native connection closed");
            match receiver.try_recv() {
                Ok(Input::Select(root))=>{policy.select(&root,now())?; let offer=policy.offers.iter().find(|o| if o.get("formatVersion").and_then(Value::as_u64) == Some(4) { o["manifest"]["snapshot"] == root } else { o["hashtree"]["root"] == root }).unwrap(); report(json!({"stage":"selected","offer":offer,"message":"Map resource grant active"}));},
                Ok(Input::Blob(command))=>{
                    if let Err(e)=policy.check(&command.root,&command.hash,now()) {
                        report(json!({"stage":"blob","id":command.id,"error":format!("{e:#}")}));continue;
                    }
                    let result=async {
                        let data=link.get(&command.hash,cancel,&mut report).await?;
                        policy.accept(&command.root,&command.hash,&data,now())?;
                        ensure!(!cancel.load(Ordering::Relaxed),"Cancelled");
                        Ok::<_,anyhow::Error>(data)
                    }.await;
                    match result {
                        Ok(data)=>report(json!({"stage":"blob","id":command.id,"data":STANDARD.encode(data),"bytes":link.bytes,"blobs":link.blobs,"carrier":settings.transport})),
                        Err(e)=>{report(json!({"stage":"blob","id":command.id,"error":format!("{e:#}")}));return Err(e);}
                    }
                },
                Err(std::sync::mpsc::TryRecvError::Disconnected)=>break,
                Err(std::sync::mpsc::TryRecvError::Empty)=>{pump(&mut link.tcp,link.start).await?;}
            }
        }
        Ok(())
    }.await;
    link.close().await;
    operation
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn read_deadline_preserves_retry_classification_and_validation_errors() {
        let cancel = AtomicBool::new(false);
        let timeout = bounded_for(
            &cancel,
            Duration::from_millis(1),
            std::future::pending::<Result<()>>(),
        )
        .await
        .unwrap_err();
        assert!(
            timeout
                .downcast_ref::<tokio::time::error::Elapsed>()
                .is_some()
        );
        let integrity = bounded_for(&cancel, Duration::from_secs(90), async {
            anyhow::bail!("SHA-256 mismatch")
        })
        .await as Result<()>;
        let integrity = integrity.unwrap_err();
        assert!(
            integrity
                .downcast_ref::<tokio::time::error::Elapsed>()
                .is_none()
        );
        assert_eq!(integrity.to_string(), "SHA-256 mismatch");
    }

    #[tokio::test]
    async fn cancellation_interrupts_the_longer_read_window() {
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let trigger = cancel.clone();
        let task = tokio::spawn(async move {
            tokio::task::yield_now().await;
            trigger.store(true, Ordering::Relaxed);
        });
        let error = tokio::time::timeout(
            Duration::from_secs(1),
            bounded_for(
                &cancel,
                Duration::from_secs(90),
                std::future::pending::<Result<()>>(),
            ),
        )
        .await
        .expect("Cancellation must not wait for the read deadline")
        .unwrap_err();
        task.await.unwrap();
        assert!(error.to_string().contains("Cancelled"));
        assert!(
            error
                .downcast_ref::<tokio::time::error::Elapsed>()
                .is_none()
        );
    }

    #[tokio::test]
    async fn npub_discovery_pins_catalog_signer_and_rejects_mixed_trust() {
        let endpoint = FipsEndpoint::builder()
            .config(config("tcp", None).unwrap())
            .without_system_tun()
            .bind()
            .await
            .unwrap();
        let peer = endpoint.npub().to_string();
        endpoint.shutdown().await.unwrap();
        let mut s = Settings {
            transport: "tcp".into(),
            peer: peer.clone(),
            address: String::new(),
            catalog: String::new(),
            publisher: String::new(),
            bootstrap: Some(Bootstrap {
                peer: peer.clone(),
                address: "127.0.0.1:42131".into(),
            }),
        };
        assert_eq!(
            s.trusted_publisher().unwrap(),
            PeerIdentity::from_npub(&peer).unwrap().pubkey().to_string()
        );
        s.publisher = "00".repeat(32);
        assert!(s.validate().is_err());
        s.publisher.clear();
        s.address = "127.0.0.1:42141".into();
        assert!(s.validate().is_err());
        s.address.clear();
        s.bootstrap.as_mut().unwrap().address = "host.example:1234".into();
        assert!(s.validate().is_err());
        s.bootstrap.as_mut().unwrap().address = "127.0.0.1:42131".into();
        s.transport = "websocket".into();
        assert!(s.validate().is_err());
        let mut value = serde_json::to_value(&s).unwrap();
        value["nsec"] = json!("not permitted");
        assert!(serde_json::from_value::<Settings>(value).is_err());
    }
}
