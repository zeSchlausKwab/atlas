//! Atlas v3 Datagram protocol (port 39020): paced Selective-Repeat + optional XOR-8 FEC
//! over raw `FipsEndpoint` service datagrams.
//!
//! Eliminates TCP-over-UDP head-of-line blocking and exponential RTO stalls on lossy cellular
//! links while keeping every packet <= 1040 bytes of FSP payload (zero IP fragmentation).

use crate::{MAX_BLOB, mux::BLOB_MAX_HTL};
use anyhow::{Result, bail, ensure};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::{Duration, Instant},
};

#[cfg(not(target_os = "android"))]
use crate::{
    server::{BlobServerConfig, BlobSource, load_blob_or_catalog},
    telemetry::PeerTelemetry,
};
#[cfg(not(target_os = "android"))]
use anyhow::Context;
#[cfg(not(target_os = "android"))]
use fips_core::{
    FipsEndpoint, FipsEndpointError, FipsEndpointOutboundDatagram, FipsEndpointServiceDatagram,
    PeerIdentity,
};
#[cfg(not(target_os = "android"))]
use serde_json::json;
#[cfg(not(target_os = "android"))]
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
#[cfg(not(target_os = "android"))]
use tokio::sync::mpsc;

/// FIPS service port for Atlas v3 Datagram blob & catalog transfers.
pub const V3_DATAGRAM_PORT: u16 = 39020;
/// Data chunk size in bytes (16 B header + 1024 B payload = 1040 B FSP payload).
pub const V3_CHUNK_BYTES: usize = 1024;
/// Number of data chunks covered by one XOR-8 parity packet.
pub const V3_FEC_STRIPE: usize = 8;
/// Protocol magic bytes (`"A3"`).
pub const V3_MAGIC: [u8; 2] = [0x41, 0x33];

/// Client flag requesting XOR-8 parity packets after each stripe.
pub const V3_FLAG_FEC_XOR8: u8 = 0x01;
/// Server flag marking the final packet of an initial or NACK repair burst.
pub const V3_FLAG_LAST_IN_BURST: u8 = 0x02;

/// Client -> Server: request blob by SHA-256 (41 B).
pub const V3_MSG_GET: u8 = 0x01;
/// Client -> Server: request signed catalog for authenticated peer (8 B).
pub const V3_MSG_CATALOG_REQ: u8 = 0x02;
/// Client -> Server: selective-repeat missing chunk bitmask (18 B).
pub const V3_MSG_NACK: u8 = 0x03;
/// Client -> Server: transfer completion confirmation or cancellation (8 B).
pub const V3_MSG_DONE: u8 = 0x04;

/// Server -> Client: one data chunk (16 + slice_len B).
pub const V3_MSG_DATA: u8 = 0x10;
/// Server -> Client: one XOR-8 stripe parity packet (16 + 1024 = 1040 B).
pub const V3_MSG_PARITY: u8 = 0x11;
/// Server -> Client: requested blob is absent or unauthorized (8 B).
pub const V3_MSG_MISSING: u8 = 0x12;
/// Server -> Client: UTF-8 error message (8 + msg_len B, max 512 B total).
pub const V3_MSG_ERROR: u8 = 0x13;

pub const V3_HEADER_COMMON_BYTES: usize = 8;
pub const V3_GET_BYTES: usize = 41;
pub const V3_CATALOG_REQ_BYTES: usize = 8;
pub const V3_NACK_BYTES: usize = 18;
pub const V3_DONE_BYTES: usize = 8;
pub const V3_DATA_HEADER_BYTES: usize = 16;
pub const V3_PARITY_BYTES: usize = 16 + V3_CHUNK_BYTES;
pub const V3_MISSING_BYTES: usize = 8;
pub const V3_ERROR_MAX_PACKET_BYTES: usize = 512;
pub const V3_ERROR_MAX_MSG_BYTES: usize = V3_ERROR_MAX_PACKET_BYTES - V3_HEADER_COMMON_BYTES;

/// Bounded transfer-cache and scheduler limits.
pub const V3_MAX_ACTIVE_PER_PEER: usize = 64;
pub const V3_MAX_PEERS: usize = 128;
pub const V3_TRANSFER_IDLE_TTL: Duration = Duration::from_secs(30);
pub const V3_MAX_BATCH_PER_TICK: usize = 4;

/// Adaptive AIMD pacer parameters (bytes/sec).
pub const V3_PACER_INIT_BPS: u64 = 400_000;
pub const V3_PACER_STEP_BPS: u64 = 80_000;
pub const V3_PACER_MAX_BPS: u64 = 4_000_000;
pub const V3_PACER_MIN_BPS: u64 = 120_000;
pub const V3_PACER_NACK_BACKOFF_THRESHOLD: u32 = 2;
pub const V3_PACER_BURST_BYTES: usize = V3_MAX_BATCH_PER_TICK * V3_PARITY_BYTES;

/// Compute `total_chunks = max(1, ceil(total_bytes / 1024))` for a valid Atlas payload.
pub fn chunk_count(total_bytes: usize) -> Result<u16> {
    ensure!(
        total_bytes <= MAX_BLOB,
        "Atlas v3 payload {total_bytes} exceeds MAX_BLOB ({MAX_BLOB})"
    );
    let count = if total_bytes == 0 {
        1
    } else {
        total_bytes.div_ceil(V3_CHUNK_BYTES)
    };
    u16::try_from(count).map_err(|_| anyhow::anyhow!("Atlas v3 chunk count overflow"))
}

/// Expected payload byte length for `chunk_idx` inside a blob of `total_bytes`.
pub fn expected_chunk_len(total_bytes: usize, chunk_idx: u16) -> Result<usize> {
    let total_chunks = chunk_count(total_bytes)?;
    ensure!(
        chunk_idx < total_chunks,
        "Atlas v3 chunk_idx {chunk_idx} out of range (total_chunks={total_chunks})"
    );
    if total_bytes == 0 {
        return Ok(0);
    }
    let start = (chunk_idx as usize) * V3_CHUNK_BYTES;
    Ok((total_bytes - start).min(V3_CHUNK_BYTES))
}

/// Slice a single data chunk out of a contiguous blob buffer.
pub fn chunk_slice(blob: &[u8], chunk_idx: u16) -> Result<&[u8]> {
    let len = expected_chunk_len(blob.len(), chunk_idx)?;
    if blob.is_empty() {
        return Ok(&[]);
    }
    let start = (chunk_idx as usize) * V3_CHUNK_BYTES;
    Ok(&blob[start..start + len])
}

/// Compute the 1024-byte XOR parity block for `stripe_len` chunks starting at `stripe_start`.
/// Any final chunk shorter than 1024 bytes is zero-padded to 1024 bytes before XOR.
pub fn compute_xor_parity(
    blob: &[u8],
    stripe_start: u16,
    stripe_len: u16,
) -> Result<[u8; V3_CHUNK_BYTES]> {
    let total_chunks = chunk_count(blob.len())?;
    ensure!(
        stripe_len >= 2 && (stripe_len as usize) <= V3_FEC_STRIPE,
        "Invalid XOR-8 stripe_len {stripe_len}"
    );
    ensure!(
        (stripe_start as usize) + (stripe_len as usize) <= total_chunks as usize,
        "XOR-8 stripe [{stripe_start}..+{stripe_len}) exceeds total_chunks {total_chunks}"
    );
    let mut parity = [0u8; V3_CHUNK_BYTES];
    for offset in 0..stripe_len {
        let slice = chunk_slice(blob, stripe_start + offset)?;
        for (p, &b) in parity.iter_mut().zip(slice.iter()) {
            *p ^= b;
        }
    }
    Ok(parity)
}

/// Decode a NACK `(base_chunk, missing_mask)` into sorted chunk indices `< total_chunks`.
pub fn decode_nack_chunks(base_chunk: u16, missing_mask: u64, total_chunks: u16) -> Vec<u16> {
    let mut out = Vec::new();
    if base_chunk % 64 != 0 || missing_mask == 0 {
        return out;
    }
    let mut mask = missing_mask;
    while mask != 0 {
        let bit = mask.trailing_zeros() as u32;
        mask &= mask - 1;
        let idx = (base_chunk as u32) + bit;
        if idx < total_chunks as u32 {
            out.push(idx as u16);
        }
    }
    out
}

/// Decoded Atlas v3 Datagram wire packet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum V3Packet {
    Get {
        flags: u8,
        req_id: u32,
        htl: u8,
        hash: [u8; 32],
    },
    CatalogReq {
        flags: u8,
        req_id: u32,
    },
    Nack {
        flags: u8,
        req_id: u32,
        base_chunk: u16,
        missing_mask: u64,
    },
    Done {
        req_id: u32,
    },
    Data {
        flags: u8,
        req_id: u32,
        total_bytes: u32,
        total_chunks: u16,
        chunk_idx: u16,
        payload: Vec<u8>,
    },
    Parity {
        flags: u8,
        req_id: u32,
        total_bytes: u32,
        stripe_start: u16,
        stripe_len: u16,
        parity: [u8; V3_CHUNK_BYTES],
    },
    Missing {
        req_id: u32,
    },
    Error {
        req_id: u32,
        message: String,
    },
}

pub fn encode_v3_get(flags: u8, req_id: u32, htl: u8, hash: &[u8; 32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_GET_BYTES);
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_GET);
    out.push(flags);
    out.extend_from_slice(&req_id.to_be_bytes());
    out.push(htl);
    out.extend_from_slice(hash);
    out
}

pub fn encode_v3_catalog_req(flags: u8, req_id: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_CATALOG_REQ_BYTES);
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_CATALOG_REQ);
    out.push(flags);
    out.extend_from_slice(&req_id.to_be_bytes());
    out
}

pub fn encode_v3_nack(flags: u8, req_id: u32, base_chunk: u16, missing_mask: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_NACK_BYTES);
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_NACK);
    out.push(flags);
    out.extend_from_slice(&req_id.to_be_bytes());
    out.extend_from_slice(&base_chunk.to_be_bytes());
    out.extend_from_slice(&missing_mask.to_be_bytes());
    out
}

pub fn encode_v3_done(req_id: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_DONE_BYTES);
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_DONE);
    out.push(0);
    out.extend_from_slice(&req_id.to_be_bytes());
    out
}

pub fn encode_v3_data(
    flags: u8,
    req_id: u32,
    total_bytes: u32,
    total_chunks: u16,
    chunk_idx: u16,
    payload: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_DATA_HEADER_BYTES + payload.len());
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_DATA);
    out.push(flags);
    out.extend_from_slice(&req_id.to_be_bytes());
    out.extend_from_slice(&total_bytes.to_be_bytes());
    out.extend_from_slice(&total_chunks.to_be_bytes());
    out.extend_from_slice(&chunk_idx.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn encode_v3_parity(
    flags: u8,
    req_id: u32,
    total_bytes: u32,
    stripe_start: u16,
    stripe_len: u16,
    parity: &[u8; V3_CHUNK_BYTES],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_PARITY_BYTES);
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_PARITY);
    out.push(flags);
    out.extend_from_slice(&req_id.to_be_bytes());
    out.extend_from_slice(&total_bytes.to_be_bytes());
    out.extend_from_slice(&stripe_start.to_be_bytes());
    out.extend_from_slice(&stripe_len.to_be_bytes());
    out.extend_from_slice(parity);
    out
}

pub fn encode_v3_missing(req_id: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(V3_MISSING_BYTES);
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_MISSING);
    out.push(0);
    out.extend_from_slice(&req_id.to_be_bytes());
    out
}

fn truncate_utf8(msg: &str, max_bytes: usize) -> &str {
    if msg.len() <= max_bytes {
        return msg;
    }
    let mut end = max_bytes;
    while end > 0 && !msg.is_char_boundary(end) {
        end -= 1;
    }
    &msg[..end]
}

pub fn encode_v3_error(req_id: u32, message: &str) -> Vec<u8> {
    let clipped = truncate_utf8(message, V3_ERROR_MAX_MSG_BYTES);
    let mut out = Vec::with_capacity(V3_HEADER_COMMON_BYTES + clipped.len());
    out.extend_from_slice(&V3_MAGIC);
    out.push(V3_MSG_ERROR);
    out.push(0);
    out.extend_from_slice(&req_id.to_be_bytes());
    out.extend_from_slice(clipped.as_bytes());
    out
}

pub fn encode_v3_packet(pkt: &V3Packet) -> Vec<u8> {
    match pkt {
        V3Packet::Get {
            flags,
            req_id,
            htl,
            hash,
        } => encode_v3_get(*flags, *req_id, *htl, hash),
        V3Packet::CatalogReq { flags, req_id } => encode_v3_catalog_req(*flags, *req_id),
        V3Packet::Nack {
            flags,
            req_id,
            base_chunk,
            missing_mask,
        } => encode_v3_nack(*flags, *req_id, *base_chunk, *missing_mask),
        V3Packet::Done { req_id } => encode_v3_done(*req_id),
        V3Packet::Data {
            flags,
            req_id,
            total_bytes,
            total_chunks,
            chunk_idx,
            payload,
        } => encode_v3_data(
            *flags,
            *req_id,
            *total_bytes,
            *total_chunks,
            *chunk_idx,
            payload,
        ),
        V3Packet::Parity {
            flags,
            req_id,
            total_bytes,
            stripe_start,
            stripe_len,
            parity,
        } => encode_v3_parity(
            *flags,
            *req_id,
            *total_bytes,
            *stripe_start,
            *stripe_len,
            parity,
        ),
        V3Packet::Missing { req_id } => encode_v3_missing(*req_id),
        V3Packet::Error { req_id, message } => encode_v3_error(*req_id, message),
    }
}

pub fn decode_v3_packet(bytes: &[u8]) -> Result<V3Packet> {
    ensure!(
        bytes.len() >= V3_HEADER_COMMON_BYTES,
        "Atlas v3 packet too short ({} B)",
        bytes.len()
    );
    ensure!(bytes[0..2] == V3_MAGIC, "Invalid Atlas v3 magic");
    let msg_type = bytes[2];
    let flags = bytes[3];
    let req_id = u32::from_be_bytes(bytes[4..8].try_into().unwrap());
    ensure!(req_id != 0, "Atlas v3 req_id must be non-zero");

    match msg_type {
        V3_MSG_GET => {
            ensure!(
                bytes.len() == V3_GET_BYTES,
                "Invalid V3_MSG_GET length {}",
                bytes.len()
            );
            let htl = bytes[8];
            ensure!(htl <= BLOB_MAX_HTL, "Invalid V3_MSG_GET htl {htl}");
            let mut hash = [0u8; 32];
            hash.copy_from_slice(&bytes[9..41]);
            Ok(V3Packet::Get {
                flags,
                req_id,
                htl,
                hash,
            })
        }
        V3_MSG_CATALOG_REQ => {
            ensure!(
                bytes.len() == V3_CATALOG_REQ_BYTES,
                "Invalid V3_MSG_CATALOG_REQ length {}",
                bytes.len()
            );
            Ok(V3Packet::CatalogReq { flags, req_id })
        }
        V3_MSG_NACK => {
            ensure!(
                bytes.len() == V3_NACK_BYTES,
                "Invalid V3_MSG_NACK length {}",
                bytes.len()
            );
            let base_chunk = u16::from_be_bytes(bytes[8..10].try_into().unwrap());
            ensure!(
                base_chunk % 64 == 0,
                "V3_MSG_NACK base_chunk {base_chunk} is not a multiple of 64"
            );
            let missing_mask = u64::from_be_bytes(bytes[10..18].try_into().unwrap());
            Ok(V3Packet::Nack {
                flags,
                req_id,
                base_chunk,
                missing_mask,
            })
        }
        V3_MSG_DONE => {
            ensure!(
                bytes.len() == V3_DONE_BYTES,
                "Invalid V3_MSG_DONE length {}",
                bytes.len()
            );
            Ok(V3Packet::Done { req_id })
        }
        V3_MSG_DATA => {
            ensure!(
                bytes.len() >= V3_DATA_HEADER_BYTES,
                "Truncated V3_MSG_DATA header"
            );
            let total_bytes = u32::from_be_bytes(bytes[8..12].try_into().unwrap());
            let total_chunks = u16::from_be_bytes(bytes[12..14].try_into().unwrap());
            let chunk_idx = u16::from_be_bytes(bytes[14..16].try_into().unwrap());
            let expected_chunks = chunk_count(total_bytes as usize)?;
            ensure!(
                total_chunks == expected_chunks,
                "V3_MSG_DATA total_chunks mismatch: got {total_chunks}, expected {expected_chunks}"
            );
            let expected_len = expected_chunk_len(total_bytes as usize, chunk_idx)?;
            let payload = &bytes[V3_DATA_HEADER_BYTES..];
            ensure!(
                payload.len() == expected_len,
                "V3_MSG_DATA chunk {chunk_idx} payload length {} != expected {expected_len}",
                payload.len()
            );
            Ok(V3Packet::Data {
                flags,
                req_id,
                total_bytes,
                total_chunks,
                chunk_idx,
                payload: payload.to_vec(),
            })
        }
        V3_MSG_PARITY => {
            ensure!(
                bytes.len() == V3_PARITY_BYTES,
                "Invalid V3_MSG_PARITY length {}",
                bytes.len()
            );
            let total_bytes = u32::from_be_bytes(bytes[8..12].try_into().unwrap());
            let stripe_start = u16::from_be_bytes(bytes[12..14].try_into().unwrap());
            let stripe_len = u16::from_be_bytes(bytes[14..16].try_into().unwrap());
            let total_chunks = chunk_count(total_bytes as usize)?;
            ensure!(
                stripe_len >= 2 && (stripe_len as usize) <= V3_FEC_STRIPE,
                "Invalid V3_MSG_PARITY stripe_len {stripe_len}"
            );
            ensure!(
                (stripe_start as usize) + (stripe_len as usize) <= total_chunks as usize,
                "V3_MSG_PARITY stripe out of bounds"
            );
            let mut parity = [0u8; V3_CHUNK_BYTES];
            parity.copy_from_slice(&bytes[16..V3_PARITY_BYTES]);
            Ok(V3Packet::Parity {
                flags,
                req_id,
                total_bytes,
                stripe_start,
                stripe_len,
                parity,
            })
        }
        V3_MSG_MISSING => {
            ensure!(
                bytes.len() == V3_MISSING_BYTES,
                "Invalid V3_MSG_MISSING length {}",
                bytes.len()
            );
            Ok(V3Packet::Missing { req_id })
        }
        V3_MSG_ERROR => {
            ensure!(
                bytes.len() <= V3_ERROR_MAX_PACKET_BYTES,
                "V3_MSG_ERROR exceeds max length {}",
                V3_ERROR_MAX_PACKET_BYTES
            );
            let message = std::str::from_utf8(&bytes[V3_HEADER_COMMON_BYTES..])
                .map_err(|_| anyhow::anyhow!("Invalid UTF-8 in V3_MSG_ERROR"))?
                .to_string();
            Ok(V3Packet::Error { req_id, message })
        }
        other => bail!("Unsupported Atlas v3 message type 0x{other:02x}"),
    }
}

/// Outbound packet descriptor queued for a single transfer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutboundItem {
    Data {
        chunk_idx: u16,
        last_in_burst: bool,
    },
    Parity {
        stripe_start: u16,
        stripe_len: u16,
        last_in_burst: bool,
    },
}

impl OutboundItem {
    fn set_last_in_burst(&mut self, value: bool) {
        match self {
            Self::Data { last_in_burst, .. } | Self::Parity { last_in_burst, .. } => {
                *last_in_burst = value;
            }
        }
    }

    pub fn is_last_in_burst(&self) -> bool {
        match self {
            Self::Data { last_in_burst, .. } | Self::Parity { last_in_burst, .. } => *last_in_burst,
        }
    }
}

/// Build the initial burst packet schedule for a transfer.
pub fn build_initial_burst(total_chunks: u16, fec_enabled: bool) -> VecDeque<OutboundItem> {
    let mut queue = VecDeque::with_capacity(
        total_chunks as usize
            + if fec_enabled {
                (total_chunks as usize).div_ceil(V3_FEC_STRIPE)
            } else {
                0
            },
    );
    for chunk_idx in 0..total_chunks {
        queue.push_back(OutboundItem::Data {
            chunk_idx,
            last_in_burst: false,
        });
        if fec_enabled {
            let next_count = (chunk_idx as usize) + 1;
            if next_count % V3_FEC_STRIPE == 0 {
                queue.push_back(OutboundItem::Parity {
                    stripe_start: (next_count - V3_FEC_STRIPE) as u16,
                    stripe_len: V3_FEC_STRIPE as u16,
                    last_in_burst: false,
                });
            } else if next_count == total_chunks as usize {
                let rem = (total_chunks as usize % V3_FEC_STRIPE) as u16;
                if rem >= 2 {
                    queue.push_back(OutboundItem::Parity {
                        stripe_start: total_chunks - rem,
                        stripe_len: rem,
                        last_in_burst: false,
                    });
                }
            }
        }
    }
    if let Some(last) = queue.back_mut() {
        last.set_last_in_burst(true);
    }
    queue
}

/// Per-peer adaptive AIMD token-bucket pacer.
#[derive(Clone, Debug)]
pub struct AdaptivePacer {
    rate_bps: u64,
    tokens_bytes: f64,
    burst_cap_bytes: f64,
    last_refill: Instant,
}

impl AdaptivePacer {
    pub fn new(now: Instant) -> Self {
        let burst = V3_PACER_BURST_BYTES as f64;
        Self {
            rate_bps: V3_PACER_INIT_BPS,
            tokens_bytes: burst,
            burst_cap_bytes: burst,
            last_refill: now,
        }
    }

    pub fn rate_bps(&self) -> u64 {
        self.rate_bps
    }

    pub fn tokens_bytes(&self) -> f64 {
        self.tokens_bytes
    }

    /// Refill available byte tokens according to elapsed wall time.
    pub fn refill(&mut self, now: Instant) {
        if now <= self.last_refill {
            return;
        }
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        self.last_refill = now;
        let added = elapsed * (self.rate_bps as f64);
        self.tokens_bytes = (self.tokens_bytes + added).min(self.burst_cap_bytes);
    }

    /// Attempt to consume `packet_bytes` tokens; returns `true` if allowed immediately.
    pub fn try_consume(&mut self, packet_bytes: usize, now: Instant) -> bool {
        self.refill(now);
        let need = packet_bytes as f64;
        if self.tokens_bytes + 1e-6 >= need {
            self.tokens_bytes = (self.tokens_bytes - need).max(0.0);
            true
        } else {
            false
        }
    }

    /// Wait duration until `packet_bytes` tokens will be available.
    pub fn time_until_ready(&mut self, packet_bytes: usize, now: Instant) -> Duration {
        self.refill(now);
        let need = packet_bytes as f64;
        if self.tokens_bytes + 1e-6 >= need {
            return Duration::ZERO;
        }
        let deficit = need - self.tokens_bytes;
        let secs = deficit / (self.rate_bps as f64);
        Duration::from_secs_f64(secs) + Duration::from_micros(50)
    }

    /// Additive increase on clean `V3_MSG_DONE` (+80 KB/s, capped at 4_000 KB/s).
    pub fn on_clean_done(&mut self) {
        self.rate_bps = self
            .rate_bps
            .saturating_add(V3_PACER_STEP_BPS)
            .min(V3_PACER_MAX_BPS);
    }

    /// Multiplicative decrease on significant `V3_MSG_NACK` (x 0.80, floor 120 KB/s).
    pub fn on_nack(&mut self, missing_mask: u64) {
        if missing_mask.count_ones() > V3_PACER_NACK_BACKOFF_THRESHOLD {
            self.rate_bps = ((self.rate_bps * 4) / 5).max(V3_PACER_MIN_BPS);
        }
    }
}

/// Identifies what resource a v3 `req_id` is transferring so idempotent retries can be validated.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum V3RequestKey {
    Catalog,
    Blob([u8; 32]),
}

/// Encoded outbound v3 datagram together with telemetry classification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EmittedV3Packet {
    pub bytes: Vec<u8>,
    pub is_parity: bool,
    pub is_repair: bool,
}

/// Active cached transfer for one `(peer, req_id)`.
#[derive(Debug)]
pub struct TransferState {
    pub req_id: u32,
    pub key: V3RequestKey,
    pub data: Vec<u8>,
    pub total_chunks: u16,
    pub fec_enabled: bool,
    pub outbound: VecDeque<OutboundItem>,
    pub nack_repair_chunks: HashSet<u16>,
    pub packets_sent: usize,
    pub had_nack: bool,
    pub last_activity: Instant,
}

impl TransferState {
    pub fn new(
        req_id: u32,
        key: V3RequestKey,
        data: Vec<u8>,
        fec_enabled: bool,
        now: Instant,
    ) -> Result<Self> {
        let total_chunks = chunk_count(data.len())?;
        let outbound = build_initial_burst(total_chunks, fec_enabled);
        Ok(Self {
            req_id,
            key,
            data,
            total_chunks,
            fec_enabled,
            outbound,
            nack_repair_chunks: HashSet::new(),
            packets_sent: 0,
            had_nack: false,
            last_activity: now,
        })
    }

    /// Re-queue the entire initial burst on idempotent `GET` / `CATALOG_REQ` retry.
    pub fn requeue_initial(&mut self, fec_enabled: bool, now: Instant) {
        self.fec_enabled = fec_enabled;
        self.outbound = build_initial_burst(self.total_chunks, fec_enabled);
        self.nack_repair_chunks.clear();
        self.last_activity = now;
    }

    /// Queue missing chunks from a `V3_MSG_NACK`, ensuring `V3_FLAG_LAST_IN_BURST` marks the tail.
    pub fn enqueue_nack(&mut self, base_chunk: u16, missing_mask: u64, now: Instant) -> usize {
        self.last_activity = now;
        if missing_mask != 0 {
            self.had_nack = true;
        }
        let requested = decode_nack_chunks(base_chunk, missing_mask, self.total_chunks);
        if requested.is_empty() {
            return 0;
        }
        let already_queued: HashSet<u16> = self
            .outbound
            .iter()
            .filter_map(|item| match *item {
                OutboundItem::Data { chunk_idx, .. } => Some(chunk_idx),
                OutboundItem::Parity { .. } => None,
            })
            .collect();
        if let Some(prev_tail) = self.outbound.back_mut() {
            prev_tail.set_last_in_burst(false);
        }
        let mut added = 0usize;
        for chunk_idx in requested {
            if !already_queued.contains(&chunk_idx) {
                self.outbound.push_back(OutboundItem::Data {
                    chunk_idx,
                    last_in_burst: false,
                });
                self.nack_repair_chunks.insert(chunk_idx);
                added += 1;
            }
        }
        if let Some(tail) = self.outbound.back_mut() {
            tail.set_last_in_burst(true);
        }
        added
    }

    /// Wire byte length of the next queued packet without allocating.
    pub fn peek_next_wire_len(&self) -> Option<usize> {
        match *self.outbound.front()? {
            OutboundItem::Data { chunk_idx, .. } => {
                let slice_len = expected_chunk_len(self.data.len(), chunk_idx).ok()?;
                Some(V3_DATA_HEADER_BYTES + slice_len)
            }
            OutboundItem::Parity { .. } => Some(V3_PARITY_BYTES),
        }
    }

    /// Pop and encode the next queued packet for wire transmission.
    pub fn pop_next_packet(&mut self, now: Instant) -> Option<Vec<u8>> {
        self.pop_next_packet_with_meta(now).map(|p| p.bytes)
    }

    /// Pop and encode the next queued packet together with parity/repair telemetry flags.
    pub fn pop_next_packet_with_meta(&mut self, now: Instant) -> Option<EmittedV3Packet> {
        let item = self.outbound.pop_front()?;
        self.packets_sent += 1;
        self.last_activity = now;
        let total_bytes = self.data.len() as u32;
        match item {
            OutboundItem::Data {
                chunk_idx,
                last_in_burst,
            } => {
                let is_repair = self.nack_repair_chunks.remove(&chunk_idx);
                let flags = if last_in_burst {
                    V3_FLAG_LAST_IN_BURST
                } else {
                    0
                };
                let payload = chunk_slice(&self.data, chunk_idx).ok()?;
                Some(EmittedV3Packet {
                    bytes: encode_v3_data(
                        flags,
                        self.req_id,
                        total_bytes,
                        self.total_chunks,
                        chunk_idx,
                        payload,
                    ),
                    is_parity: false,
                    is_repair,
                })
            }
            OutboundItem::Parity {
                stripe_start,
                stripe_len,
                last_in_burst,
            } => {
                let flags = if last_in_burst {
                    V3_FLAG_LAST_IN_BURST
                } else {
                    0
                };
                let parity = compute_xor_parity(&self.data, stripe_start, stripe_len).ok()?;
                Some(EmittedV3Packet {
                    bytes: encode_v3_parity(
                        flags,
                        self.req_id,
                        total_bytes,
                        stripe_start,
                        stripe_len,
                        &parity,
                    ),
                    is_parity: true,
                    is_repair: false,
                })
            }
        }
    }
}

/// Pure transfer-cache + round-robin paced scheduler for one authenticated peer.
#[derive(Debug)]
pub struct PeerScheduler {
    pub transfers: HashMap<u32, TransferState>,
    pub rr_queue: VecDeque<u32>,
    pub rr_member: HashSet<u32>,
    pub pacer: AdaptivePacer,
    pub last_activity: Instant,
}

impl PeerScheduler {
    pub fn new(now: Instant) -> Self {
        Self {
            transfers: HashMap::new(),
            rr_queue: VecDeque::new(),
            rr_member: HashSet::new(),
            pacer: AdaptivePacer::new(now),
            last_activity: now,
        }
    }

    pub fn has_pending_outbound(&self) -> bool {
        !self.rr_queue.is_empty()
    }

    pub fn ensure_scheduled(&mut self, req_id: u32) {
        if self.rr_member.insert(req_id) {
            self.rr_queue.push_back(req_id);
        }
    }

    fn unschedule(&mut self, req_id: u32) {
        if self.rr_member.remove(&req_id) {
            self.rr_queue.retain(|&id| id != req_id);
        }
    }

    /// Evict expired transfers (> 30s idle). Returns number of transfers evicted.
    pub fn evict_expired(&mut self, now: Instant) -> usize {
        let expired: Vec<u32> = self
            .transfers
            .iter()
            .filter_map(|(&id, t)| {
                (now.saturating_duration_since(t.last_activity) >= V3_TRANSFER_IDLE_TTL)
                    .then_some(id)
            })
            .collect();
        for id in &expired {
            self.transfers.remove(id);
            self.unschedule(*id);
        }
        expired.len()
    }

    /// Attempt to free one cache slot by evicting the oldest quiescent transfer (`outbound.is_empty()`).
    pub fn evict_oldest_quiescent(&mut self) -> bool {
        let candidate = self
            .transfers
            .iter()
            .filter(|(_, t)| t.outbound.is_empty())
            .min_by_key(|(_, t)| t.last_activity)
            .map(|(&id, _)| id);
        if let Some(id) = candidate {
            self.transfers.remove(&id);
            self.unschedule(id);
            true
        } else {
            false
        }
    }

    /// Insert a newly loaded transfer and schedule it for round-robin paced emission.
    pub fn insert_transfer(&mut self, transfer: TransferState) {
        let req_id = transfer.req_id;
        self.last_activity = transfer.last_activity;
        let has_work = !transfer.outbound.is_empty();
        self.transfers.insert(req_id, transfer);
        if has_work {
            self.ensure_scheduled(req_id);
        }
    }

    /// Handle `V3_MSG_NACK` for an active cached transfer.
    pub fn handle_nack(&mut self, req_id: u32, base_chunk: u16, missing_mask: u64, now: Instant) {
        self.last_activity = now;
        let has_work = if let Some(transfer) = self.transfers.get_mut(&req_id) {
            self.pacer.on_nack(missing_mask);
            transfer.enqueue_nack(base_chunk, missing_mask, now);
            !transfer.outbound.is_empty()
        } else {
            false
        };
        if has_work {
            self.ensure_scheduled(req_id);
        }
    }

    /// Handle `V3_MSG_DONE`: immediately evict transfer buffer, stop sending remaining packets,
    /// and ramp up pacer on clean completion.
    pub fn handle_done(&mut self, req_id: u32, now: Instant) -> bool {
        self.last_activity = now;
        self.unschedule(req_id);
        if let Some(transfer) = self.transfers.remove(&req_id) {
            let clean_completion = !transfer.had_nack
                && (transfer.outbound.is_empty()
                    || transfer.packets_sent >= transfer.total_chunks as usize);
            if clean_completion {
                self.pacer.on_clean_done();
            }
            true
        } else {
            false
        }
    }

    /// Pop up to `max_packets` outbound packets round-robin across active `req_id`s,
    /// strictly honoring the peer's token-bucket pacer.
    pub fn drain_paced_batch(&mut self, max_packets: usize, now: Instant) -> Vec<Vec<u8>> {
        self.drain_paced_batch_with_meta(max_packets, now)
            .into_iter()
            .map(|p| p.bytes)
            .collect()
    }

    /// Pop up to `max_packets` outbound packets with parity/repair telemetry metadata.
    pub fn drain_paced_batch_with_meta(
        &mut self,
        max_packets: usize,
        now: Instant,
    ) -> Vec<EmittedV3Packet> {
        let mut batch = Vec::with_capacity(max_packets);
        while batch.len() < max_packets {
            let Some(req_id) = self.rr_queue.pop_front() else {
                break;
            };
            self.rr_member.remove(&req_id);
            let Some(transfer) = self.transfers.get_mut(&req_id) else {
                continue;
            };
            let Some(wire_len) = transfer.peek_next_wire_len() else {
                continue;
            };
            if !self.pacer.try_consume(wire_len, now) {
                // Keep this req_id at the head of the RR ring until tokens refill.
                self.rr_queue.push_front(req_id);
                self.rr_member.insert(req_id);
                break;
            }
            if let Some(pkt) = transfer.pop_next_packet_with_meta(now) {
                self.last_activity = now;
                batch.push(pkt);
            }
            if !transfer.outbound.is_empty() {
                self.ensure_scheduled(req_id);
            }
        }
        batch
    }

    /// Compute when this peer can emit its next queued packet, or `None` if idle.
    pub fn next_send_delay(&mut self, now: Instant) -> Option<Duration> {
        while let Some(&req_id) = self.rr_queue.front() {
            match self
                .transfers
                .get(&req_id)
                .and_then(|t| t.peek_next_wire_len())
            {
                Some(wire_len) => return Some(self.pacer.time_until_ready(wire_len, now)),
                None => {
                    self.rr_queue.pop_front();
                    self.rr_member.remove(&req_id);
                }
            }
        }
        None
    }
}

/// Client-side reassembler with 0-RTT XOR-8 FEC single-loss recovery and NACK bitmask builder.
#[derive(Clone, Debug)]
pub struct V3TransferReassembler {
    total_bytes: Option<usize>,
    total_chunks: u16,
    buf: Vec<u8>,
    received: Vec<bool>,
    received_count: usize,
    parities: HashMap<u16, (u16, [u8; V3_CHUNK_BYTES])>,
    fec_recovered_chunks: usize,
}

impl Default for V3TransferReassembler {
    fn default() -> Self {
        Self::new()
    }
}

impl V3TransferReassembler {
    pub fn new() -> Self {
        Self {
            total_bytes: None,
            total_chunks: 0,
            buf: Vec::new(),
            received: Vec::new(),
            received_count: 0,
            parities: HashMap::new(),
            fec_recovered_chunks: 0,
        }
    }

    fn init_or_check_meta(&mut self, total_bytes: u32) -> Result<()> {
        let total = total_bytes as usize;
        let chunks = chunk_count(total)?;
        match self.total_bytes {
            None => {
                self.total_bytes = Some(total);
                self.total_chunks = chunks;
                self.buf = vec![0u8; total];
                self.received = vec![false; chunks as usize];
                self.received_count = 0;
                Ok(())
            }
            Some(existing) => {
                ensure!(
                    existing == total && self.total_chunks == chunks,
                    "Inconsistent Atlas v3 metadata: existing {existing} vs {total}"
                );
                Ok(())
            }
        }
    }

    pub fn is_complete(&self) -> bool {
        self.total_bytes.is_some() && self.received_count == self.total_chunks as usize
    }

    pub fn received_count(&self) -> usize {
        self.received_count
    }

    pub fn fec_recovered_chunks(&self) -> usize {
        self.fec_recovered_chunks
    }

    pub fn total_chunks(&self) -> u16 {
        self.total_chunks
    }

    /// Feed a decoded `V3_MSG_DATA` packet; attempts immediate XOR-8 stripe recovery.
    pub fn on_data(
        &mut self,
        total_bytes: u32,
        total_chunks: u16,
        chunk_idx: u16,
        payload: &[u8],
    ) -> Result<bool> {
        self.init_or_check_meta(total_bytes)?;
        ensure!(
            total_chunks == self.total_chunks,
            "Mismatched total_chunks {total_chunks} != {}",
            self.total_chunks
        );
        let expected = expected_chunk_len(total_bytes as usize, chunk_idx)?;
        ensure!(
            payload.len() == expected,
            "Invalid chunk {chunk_idx} len {} != expected {expected}",
            payload.len()
        );
        let idx = chunk_idx as usize;
        if !self.received[idx] {
            if expected > 0 {
                let start = idx * V3_CHUNK_BYTES;
                self.buf[start..start + expected].copy_from_slice(payload);
            }
            self.received[idx] = true;
            self.received_count += 1;
            let stripe_start = (chunk_idx / V3_FEC_STRIPE as u16) * (V3_FEC_STRIPE as u16);
            self.try_recover_stripe(stripe_start);
        }
        Ok(self.is_complete())
    }

    /// Feed a decoded `V3_MSG_PARITY` packet; attempts immediate XOR-8 single-loss recovery.
    pub fn on_parity(
        &mut self,
        total_bytes: u32,
        stripe_start: u16,
        stripe_len: u16,
        parity: [u8; V3_CHUNK_BYTES],
    ) -> Result<bool> {
        self.init_or_check_meta(total_bytes)?;
        ensure!(
            stripe_len >= 2 && (stripe_len as usize) <= V3_FEC_STRIPE,
            "Invalid parity stripe_len {stripe_len}"
        );
        ensure!(
            (stripe_start as usize) + (stripe_len as usize) <= self.total_chunks as usize,
            "Parity stripe out of range"
        );
        self.parities
            .entry(stripe_start)
            .or_insert((stripe_len, parity));
        self.try_recover_stripe(stripe_start);
        Ok(self.is_complete())
    }

    fn try_recover_stripe(&mut self, stripe_start: u16) {
        let Some(&(stripe_len, parity)) = self.parities.get(&stripe_start) else {
            return;
        };
        let Some(total_bytes) = self.total_bytes else {
            return;
        };
        let mut missing_idx: Option<u16> = None;
        let mut missing_count = 0usize;
        for offset in 0..stripe_len {
            let idx = stripe_start + offset;
            if !self.received[idx as usize] {
                missing_idx = Some(idx);
                missing_count += 1;
                if missing_count > 1 {
                    return;
                }
            }
        }
        let Some(target) = missing_idx else {
            // Stripe already complete; discard unneeded parity buffer.
            self.parities.remove(&stripe_start);
            return;
        };
        let mut recovered = parity;
        for offset in 0..stripe_len {
            let idx = stripe_start + offset;
            if idx == target {
                continue;
            }
            let start = (idx as usize) * V3_CHUNK_BYTES;
            let len = (total_bytes - start).min(V3_CHUNK_BYTES);
            for (r, &b) in recovered.iter_mut().zip(&self.buf[start..start + len]) {
                *r ^= b;
            }
        }
        let target_start = (target as usize) * V3_CHUNK_BYTES;
        let target_len = if total_bytes == 0 {
            0
        } else {
            (total_bytes - target_start).min(V3_CHUNK_BYTES)
        };
        if target_len > 0 {
            self.buf[target_start..target_start + target_len]
                .copy_from_slice(&recovered[..target_len]);
        }
        self.received[target as usize] = true;
        self.received_count += 1;
        self.fec_recovered_chunks += 1;
        self.parities.remove(&stripe_start);
    }

    /// Build all non-zero `(base_chunk, missing_mask)` windows for `V3_MSG_NACK`.
    pub fn missing_nack_windows(&self) -> Vec<(u16, u64)> {
        if self.total_bytes.is_none() || self.is_complete() {
            return Vec::new();
        }
        let mut windows = Vec::new();
        let mut base = 0usize;
        while base < self.total_chunks as usize {
            let mut mask = 0u64;
            let end = (base + 64).min(self.total_chunks as usize);
            for idx in base..end {
                if !self.received[idx] {
                    mask |= 1u64 << (idx - base);
                }
            }
            if mask != 0 {
                windows.push((base as u16, mask));
            }
            base += 64;
        }
        windows
    }

    /// Consume the reassembler and return the assembled payload if complete.
    pub fn into_bytes(self) -> Option<Vec<u8>> {
        if self.is_complete() {
            Some(self.buf)
        } else {
            None
        }
    }
}

#[cfg(not(target_os = "android"))]
struct PendingLookup {
    key: V3RequestKey,
    want_fec: bool,
    cancelled: Arc<AtomicBool>,
}

#[cfg(not(target_os = "android"))]
struct PeerServerState {
    identity: PeerIdentity,
    peer_pubkey_hex: String,
    pending_lookups: HashMap<u32, PendingLookup>,
    scheduler: PeerScheduler,
}

#[cfg(not(target_os = "android"))]
impl PeerServerState {
    fn new(identity: PeerIdentity, now: Instant) -> Self {
        let peer_pubkey_hex = identity.pubkey().to_string();
        Self {
            identity,
            peer_pubkey_hex,
            pending_lookups: HashMap::new(),
            scheduler: PeerScheduler::new(now),
        }
    }

    fn active_count(&self) -> usize {
        self.pending_lookups.len() + self.scheduler.transfers.len()
    }

    fn cancel_all(&mut self) {
        for lookup in self.pending_lookups.values() {
            lookup.cancelled.store(true, Ordering::SeqCst);
        }
        self.pending_lookups.clear();
        self.scheduler.transfers.clear();
        self.scheduler.rr_queue.clear();
        self.scheduler.rr_member.clear();
    }
}

#[cfg(not(target_os = "android"))]
struct V3LookupOutcome {
    peer_key: [u8; 32],
    req_id: u32,
    is_catalog: bool,
    result: Result<Option<Vec<u8>>>,
}

#[cfg(not(target_os = "android"))]
async fn send_v3_control(
    endpoint: &FipsEndpoint,
    peer: PeerIdentity,
    payload: Vec<u8>,
    telemetry: Option<&PeerTelemetry>,
) {
    let payload_len = payload.len();
    match endpoint
        .send_datagram(peer, V3_DATAGRAM_PORT, V3_DATAGRAM_PORT, payload)
        .await
    {
        Ok(()) => {
            if let Some(t) = telemetry {
                t.record_datagram_control_sent(payload_len);
            }
        }
        Err(err) => {
            if !matches!(err, FipsEndpointError::Closed) {
                if let Some(t) = telemetry {
                    t.push_event("warn", format!("Datagram v3 control send error: {err}"));
                }
                eprintln!(
                    "{}",
                    json!({
                        "stage": "v3-send-error",
                        "port": V3_DATAGRAM_PORT,
                        "message": err.to_string()
                    })
                );
            }
        }
    }
}

#[cfg(not(target_os = "android"))]
fn sweep_idle_peers(peers: &mut HashMap<[u8; 32], PeerServerState>, now: Instant) {
    for peer in peers.values_mut() {
        peer.scheduler.evict_expired(now);
    }
    peers.retain(|_, peer| {
        !peer.pending_lookups.is_empty()
            || !peer.scheduler.transfers.is_empty()
            || now.saturating_duration_since(peer.scheduler.last_activity) < V3_TRANSFER_IDLE_TTL
    });
}

#[cfg(not(target_os = "android"))]
fn ensure_peer_slot<'a>(
    peers: &'a mut HashMap<[u8; 32], PeerServerState>,
    peer_key: [u8; 32],
    identity: PeerIdentity,
    now: Instant,
) -> Option<&'a mut PeerServerState> {
    if !peers.contains_key(&peer_key) {
        if peers.len() >= V3_MAX_PEERS {
            sweep_idle_peers(peers, now);
        }
        if peers.len() >= V3_MAX_PEERS {
            // Prefer evicting an idle peer without pending outbound packets before rejecting.
            let candidate = peers
                .iter()
                .filter(|(_, p)| p.pending_lookups.is_empty() && !p.scheduler.has_pending_outbound())
                .min_by_key(|(_, p)| p.scheduler.last_activity)
                .map(|(&k, _)| k);
            if let Some(evict_key) = candidate {
                if let Some(mut evicted) = peers.remove(&evict_key) {
                    evicted.cancel_all();
                }
            } else {
                return None;
            }
        }
        peers.insert(peer_key, PeerServerState::new(identity, now));
    }
    peers.get_mut(&peer_key)
}

#[cfg(not(target_os = "android"))]
async fn apply_lookup_outcome(
    outcome: V3LookupOutcome,
    peers: &mut HashMap<[u8; 32], PeerServerState>,
    endpoint: &FipsEndpoint,
    telemetry: Option<&PeerTelemetry>,
) {
    let now = Instant::now();
    let Some(peer) = peers.get_mut(&outcome.peer_key) else {
        return;
    };
    let Some(pending) = peer.pending_lookups.remove(&outcome.req_id) else {
        return;
    };
    if pending.cancelled.load(Ordering::Relaxed) {
        return;
    }
    let identity = peer.identity;
    match outcome.result {
        Ok(Some(bytes)) => {
            if outcome.is_catalog {
                eprintln!(
                    "{}",
                    json!({
                        "stage": "served-catalog",
                        "protocol": "v3",
                        "bytes": bytes.len()
                    })
                );
            }
            if bytes.len() > MAX_BLOB {
                send_v3_control(
                    endpoint,
                    identity,
                    encode_v3_error(outcome.req_id, "Atlas blob exceeds 2 MiB limit"),
                    telemetry,
                )
                .await;
                return;
            }
            match TransferState::new(outcome.req_id, pending.key, bytes, pending.want_fec, now) {
                Ok(transfer) => peer.scheduler.insert_transfer(transfer),
                Err(err) => {
                    send_v3_control(
                        endpoint,
                        identity,
                        encode_v3_error(outcome.req_id, &err.to_string()),
                        telemetry,
                    )
                    .await;
                }
            }
        }
        Ok(None) => {
            send_v3_control(
                endpoint,
                identity,
                encode_v3_missing(outcome.req_id),
                telemetry,
            )
            .await;
        }
        Err(err) => {
            send_v3_control(
                endpoint,
                identity,
                encode_v3_error(outcome.req_id, &err.to_string()),
                telemetry,
            )
            .await;
        }
    }
}

#[cfg(not(target_os = "android"))]
async fn handle_inbound_datagram(
    datagram: FipsEndpointServiceDatagram,
    peers: &mut HashMap<[u8; 32], PeerServerState>,
    endpoint: &FipsEndpoint,
    cfg: &Arc<BlobServerConfig>,
    host_npub: &str,
    done_tx: &mpsc::UnboundedSender<V3LookupOutcome>,
) {
    let Ok(pkt) = decode_v3_packet(datagram.data.as_slice()) else {
        return;
    };
    let now = Instant::now();
    let peer_key = datagram.source_peer.pubkey().serialize();
    let telemetry = cfg.telemetry.as_deref();

    match pkt {
        V3Packet::Get {
            flags,
            req_id,
            hash,
            ..
        } => {
            if let Some(t) = telemetry {
                t.record_datagram_request();
            }
            let want_fec = (flags & V3_FLAG_FEC_XOR8) != 0;
            let req_key = V3RequestKey::Blob(hash);
            let Some(peer) = ensure_peer_slot(peers, peer_key, datagram.source_peer, now) else {
                send_v3_control(
                    endpoint,
                    datagram.source_peer,
                    encode_v3_error(req_id, "Atlas v3 peer table full"),
                    telemetry,
                )
                .await;
                return;
            };
            peer.scheduler.last_activity = now;

            // Idempotent retry against cached active transfer.
            if let Some(existing) = peer.scheduler.transfers.get_mut(&req_id) {
                if existing.key == req_key {
                    existing.requeue_initial(want_fec, now);
                    peer.scheduler.ensure_scheduled(req_id);
                } else {
                    send_v3_control(
                        endpoint,
                        peer.identity,
                        encode_v3_error(req_id, "Conflicting Atlas v3 req_id already active"),
                        telemetry,
                    )
                    .await;
                }
                if let Some(t) = telemetry {
                    t.set_datagram_active_peers(peers.len());
                }
                return;
            }
            // Idempotent retry while blocking disk lookup is still in flight.
            if let Some(pending) = peer.pending_lookups.get_mut(&req_id) {
                if pending.key == req_key {
                    pending.want_fec = want_fec;
                } else {
                    send_v3_control(
                        endpoint,
                        peer.identity,
                        encode_v3_error(req_id, "Conflicting Atlas v3 req_id in flight"),
                        telemetry,
                    )
                    .await;
                }
                if let Some(t) = telemetry {
                    t.set_datagram_active_peers(peers.len());
                }
                return;
            }

            if peer.active_count() >= V3_MAX_ACTIVE_PER_PEER {
                peer.scheduler.evict_expired(now);
            }
            if peer.active_count() >= V3_MAX_ACTIVE_PER_PEER
                && !peer.scheduler.evict_oldest_quiescent()
            {
                send_v3_control(
                    endpoint,
                    peer.identity,
                    encode_v3_error(req_id, "Atlas v3 per-peer request limit exceeded"),
                    telemetry,
                )
                .await;
                if let Some(t) = telemetry {
                    t.set_datagram_active_peers(peers.len());
                }
                return;
            }

            let cancelled = Arc::new(AtomicBool::new(false));
            peer.pending_lookups.insert(
                req_id,
                PendingLookup {
                    key: req_key,
                    want_fec,
                    cancelled: cancelled.clone(),
                },
            );
            let cfg_c = cfg.clone();
            let host_npub_c = host_npub.to_string();
            let peer_pk = peer.peer_pubkey_hex.clone();
            let hash_hex = hex::encode(hash);
            let tx = done_tx.clone();
            if let Some(t) = telemetry {
                t.set_datagram_active_peers(peers.len());
            }
            tokio::task::spawn_blocking(move || {
                if cancelled.load(Ordering::Relaxed) {
                    return;
                }
                let res = load_blob_or_catalog(
                    &cfg_c,
                    &host_npub_c,
                    &peer_pk,
                    BlobSource::Blob(hash_hex),
                );
                if cancelled.load(Ordering::Relaxed) {
                    return;
                }
                let _ = tx.send(V3LookupOutcome {
                    peer_key,
                    req_id,
                    is_catalog: false,
                    result: res,
                });
            });
        }
        V3Packet::CatalogReq { flags, req_id } => {
            if let Some(t) = telemetry {
                t.record_datagram_request();
            }
            let want_fec = (flags & V3_FLAG_FEC_XOR8) != 0;
            let req_key = V3RequestKey::Catalog;
            let Some(peer) = ensure_peer_slot(peers, peer_key, datagram.source_peer, now) else {
                send_v3_control(
                    endpoint,
                    datagram.source_peer,
                    encode_v3_error(req_id, "Atlas v3 peer table full"),
                    telemetry,
                )
                .await;
                return;
            };
            peer.scheduler.last_activity = now;

            if let Some(existing) = peer.scheduler.transfers.get_mut(&req_id) {
                if existing.key == req_key {
                    existing.requeue_initial(want_fec, now);
                    peer.scheduler.ensure_scheduled(req_id);
                } else {
                    send_v3_control(
                        endpoint,
                        peer.identity,
                        encode_v3_error(req_id, "Conflicting Atlas v3 req_id already active"),
                        telemetry,
                    )
                    .await;
                }
                if let Some(t) = telemetry {
                    t.set_datagram_active_peers(peers.len());
                }
                return;
            }
            if let Some(pending) = peer.pending_lookups.get_mut(&req_id) {
                if pending.key == req_key {
                    pending.want_fec = want_fec;
                } else {
                    send_v3_control(
                        endpoint,
                        peer.identity,
                        encode_v3_error(req_id, "Conflicting Atlas v3 req_id in flight"),
                        telemetry,
                    )
                    .await;
                }
                if let Some(t) = telemetry {
                    t.set_datagram_active_peers(peers.len());
                }
                return;
            }

            if peer.active_count() >= V3_MAX_ACTIVE_PER_PEER {
                peer.scheduler.evict_expired(now);
            }
            if peer.active_count() >= V3_MAX_ACTIVE_PER_PEER
                && !peer.scheduler.evict_oldest_quiescent()
            {
                send_v3_control(
                    endpoint,
                    peer.identity,
                    encode_v3_error(req_id, "Atlas v3 per-peer request limit exceeded"),
                    telemetry,
                )
                .await;
                if let Some(t) = telemetry {
                    t.set_datagram_active_peers(peers.len());
                }
                return;
            }

            let cancelled = Arc::new(AtomicBool::new(false));
            peer.pending_lookups.insert(
                req_id,
                PendingLookup {
                    key: req_key,
                    want_fec,
                    cancelled: cancelled.clone(),
                },
            );
            let cfg_c = cfg.clone();
            let host_npub_c = host_npub.to_string();
            let peer_pk = peer.peer_pubkey_hex.clone();
            let tx = done_tx.clone();
            if let Some(t) = telemetry {
                t.set_datagram_active_peers(peers.len());
            }
            tokio::task::spawn_blocking(move || {
                if cancelled.load(Ordering::Relaxed) {
                    return;
                }
                let res =
                    load_blob_or_catalog(&cfg_c, &host_npub_c, &peer_pk, BlobSource::Catalog);
                if cancelled.load(Ordering::Relaxed) {
                    return;
                }
                let _ = tx.send(V3LookupOutcome {
                    peer_key,
                    req_id,
                    is_catalog: true,
                    result: res,
                });
            });
        }
        V3Packet::Nack {
            req_id,
            base_chunk,
            missing_mask,
            ..
        } => {
            if let Some(peer) = peers.get_mut(&peer_key) {
                peer.scheduler
                    .handle_nack(req_id, base_chunk, missing_mask, now);
            }
        }
        V3Packet::Done { req_id } => {
            if let Some(peer) = peers.get_mut(&peer_key) {
                if let Some(pending) = peer.pending_lookups.remove(&req_id) {
                    pending.cancelled.store(true, Ordering::SeqCst);
                }
                peer.scheduler.handle_done(req_id, now);
            }
        }
        // Server ignores server->client packet types.
        V3Packet::Data { .. }
        | V3Packet::Parity { .. }
        | V3Packet::Missing { .. }
        | V3Packet::Error { .. } => {}
    }
}

/// Event-driven port 39020 Atlas v3 Datagram server with round-robin per-peer pacing & XOR-8 FEC.
#[cfg(not(target_os = "android"))]
pub async fn run_datagram_v3_server(
    endpoint: Arc<FipsEndpoint>,
    cfg: BlobServerConfig,
    shutdown: Arc<AtomicBool>,
) -> Result<()> {
    let receiver = endpoint
        .register_service_receiver(V3_DATAGRAM_PORT)
        .await
        .context("Register FIPS v3 datagram service port 39020")?;
    let host_npub = endpoint.npub().to_string();
    eprintln!(
        "{}",
        json!({
            "stage": "v3-datagram-enabled",
            "port": V3_DATAGRAM_PORT,
            "peer": host_npub
        })
    );

    let cfg = Arc::new(cfg);
    let telemetry = cfg.telemetry.clone();
    let mut peers: HashMap<[u8; 32], PeerServerState> = HashMap::new();
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<V3LookupOutcome>();
    let mut inbound_batch: Vec<FipsEndpointServiceDatagram> = Vec::with_capacity(64);
    let mut cleanup_tick = tokio::time::interval(Duration::from_secs(1));
    cleanup_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    while !shutdown.load(Ordering::Relaxed) {
        // 1. Drain any completed background HostStore/catalog reads immediately.
        while let Ok(outcome) = done_rx.try_recv() {
            apply_lookup_outcome(outcome, &mut peers, &endpoint, telemetry.as_deref()).await;
        }

        // 2. Emit paced round-robin batches for every peer with queued packets.
        let now = Instant::now();
        let mut min_next_delay: Option<Duration> = None;
        for peer in peers.values_mut() {
            if !peer.scheduler.has_pending_outbound() {
                continue;
            }
            let raw_batch = peer
                .scheduler
                .drain_paced_batch_with_meta(V3_MAX_BATCH_PER_TICK, now);
            if !raw_batch.is_empty() {
                let mut sent_stats = Vec::with_capacity(raw_batch.len());
                let outbound: Vec<FipsEndpointOutboundDatagram> = raw_batch
                    .into_iter()
                    .map(|pkt| {
                        sent_stats.push((pkt.bytes.len(), pkt.is_parity || pkt.is_repair));
                        FipsEndpointOutboundDatagram::new(
                            V3_DATAGRAM_PORT,
                            V3_DATAGRAM_PORT,
                            pkt.bytes,
                        )
                    })
                    .collect();
                match endpoint
                    .send_datagram_batch_to_peer(peer.identity, outbound)
                    .await
                {
                    Ok(()) => {
                        if let Some(t) = telemetry.as_deref() {
                            for (wire_bytes, is_fec_or_repair) in sent_stats {
                                t.record_datagram_chunk_sent(wire_bytes, is_fec_or_repair);
                            }
                        }
                    }
                    Err(err) => {
                        if matches!(err, FipsEndpointError::Closed)
                            && shutdown.load(Ordering::Relaxed)
                        {
                            break;
                        }
                        if let Some(t) = telemetry.as_deref() {
                            t.push_event("warn", format!("Datagram v3 send error: {err}"));
                        }
                        eprintln!(
                            "{}",
                            json!({
                                "stage": "v3-send-error",
                                "port": V3_DATAGRAM_PORT,
                                "message": err.to_string()
                            })
                        );
                    }
                }
            }
            if let Some(delay) = peer.scheduler.next_send_delay(Instant::now()) {
                min_next_delay = Some(match min_next_delay {
                    Some(curr) => curr.min(delay),
                    None => delay,
                });
            }
        }

        if shutdown.load(Ordering::Relaxed) {
            break;
        }

        // 3. Event-driven wait: wakes immediately on inbound datagram, completed disk read,
        //    next pacer refill instant (only when active), or 1s idle-TTL sweep.
        let pace_sleep = async {
            match min_next_delay {
                Some(delay) => tokio::time::sleep(delay).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            maybe_count = receiver.recv_batch_into(&mut inbound_batch, 64) => {
                match maybe_count {
                    Some(_) => {
                        for datagram in inbound_batch.drain(..) {
                            handle_inbound_datagram(
                                datagram,
                                &mut peers,
                                &endpoint,
                                &cfg,
                                &host_npub,
                                &done_tx,
                            )
                            .await;
                        }
                    }
                    None => {
                        if shutdown.load(Ordering::Relaxed) {
                            break;
                        }
                        bail!("FIPS v3 datagram service receiver closed unexpectedly");
                    }
                }
            }
            maybe_done = done_rx.recv() => {
                if let Some(outcome) = maybe_done {
                    apply_lookup_outcome(outcome, &mut peers, &endpoint, telemetry.as_deref()).await;
                }
            }
            _ = pace_sleep => {}
            _ = cleanup_tick.tick() => {
                sweep_idle_peers(&mut peers, Instant::now());
                if let Some(t) = telemetry.as_deref() {
                    t.set_datagram_active_peers(peers.len());
                }
            }
        }
    }

    for peer in peers.values_mut() {
        peer.cancel_all();
    }
    if let Some(t) = telemetry.as_deref() {
        t.set_datagram_active_peers(0);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codec_roundtrip_all_message_types_and_rejects_invalid() {
        let hash = [0xab; 32];
        let parity = [0x5c; V3_CHUNK_BYTES];
        let cases = vec![
            V3Packet::Get {
                flags: V3_FLAG_FEC_XOR8,
                req_id: 1,
                htl: 4,
                hash,
            },
            V3Packet::CatalogReq {
                flags: V3_FLAG_FEC_XOR8,
                req_id: 2,
            },
            V3Packet::Nack {
                flags: 0,
                req_id: 3,
                base_chunk: 64,
                missing_mask: 0x0000_0001_0000_0005,
            },
            V3Packet::Done { req_id: 4 },
            V3Packet::Data {
                flags: V3_FLAG_LAST_IN_BURST,
                req_id: 5,
                total_bytes: 1500,
                total_chunks: 2,
                chunk_idx: 1,
                payload: vec![0x33; 476],
            },
            V3Packet::Data {
                flags: V3_FLAG_LAST_IN_BURST,
                req_id: 6,
                total_bytes: 0,
                total_chunks: 1,
                chunk_idx: 0,
                payload: Vec::new(),
            },
            V3Packet::Parity {
                flags: V3_FLAG_LAST_IN_BURST,
                req_id: 7,
                total_bytes: 2500,
                stripe_start: 0,
                stripe_len: 3,
                parity,
            },
            V3Packet::Missing { req_id: 8 },
            V3Packet::Error {
                req_id: 9,
                message: "Map unauthorized".into(),
            },
        ];

        for pkt in cases {
            let wire = encode_v3_packet(&pkt);
            // Verify exact wire sizes from spec.
            match &pkt {
                V3Packet::Get { .. } => assert_eq!(wire.len(), 41),
                V3Packet::CatalogReq { .. } => assert_eq!(wire.len(), 8),
                V3Packet::Nack { .. } => assert_eq!(wire.len(), 18),
                V3Packet::Done { .. } => assert_eq!(wire.len(), 8),
                V3Packet::Data { payload, .. } => assert_eq!(wire.len(), 16 + payload.len()),
                V3Packet::Parity { .. } => assert_eq!(wire.len(), 1040),
                V3Packet::Missing { .. } => assert_eq!(wire.len(), 8),
                V3Packet::Error { message, .. } => assert_eq!(wire.len(), 8 + message.len()),
            }
            assert_eq!(decode_v3_packet(&wire).unwrap(), pkt);
        }

        // Long error messages are cleanly UTF-8 truncated to <= 512 B total.
        let long_err = "ä".repeat(400);
        let wire_err = encode_v3_error(10, &long_err);
        assert!(wire_err.len() <= V3_ERROR_MAX_PACKET_BYTES);
        assert!(matches!(decode_v3_packet(&wire_err), Ok(V3Packet::Error { req_id: 10, .. })));

        // Reject bad magic, req_id == 0, htl > 16, non-multiple-of-64 base_chunk, bad lengths.
        assert!(decode_v3_packet(&[0x48, 0x33, V3_MSG_DONE, 0, 0, 0, 0, 1]).is_err());
        assert!(decode_v3_packet(&encode_v3_get(0, 0, 1, &hash)).is_err());
        assert!(decode_v3_packet(&encode_v3_get(0, 1, 17, &hash)).is_err());
        assert!(decode_v3_packet(&encode_v3_catalog_req(0, 0)).is_err());
        assert!(decode_v3_packet(&encode_v3_nack(0, 1, 32, 1)).is_err());
        assert!(decode_v3_packet(&encode_v3_done(0)).is_err());
        assert!(decode_v3_packet(&[0x41, 0x33, V3_MSG_DONE, 0, 0, 0, 0]).is_err());
        assert!(decode_v3_packet(&encode_v3_parity(0, 1, 2048, 0, 1, &parity)).is_err());
    }

    #[test]
    fn xor8_parity_encoding_and_recovery_full_and_partial_stripes() {
        // 11 chunks: full stripe [0..8) + partial stripe [8..11) with short final chunk (317 B).
        let total_bytes = 10 * V3_CHUNK_BYTES + 317;
        let blob: Vec<u8> = (0..total_bytes)
            .map(|i| ((i * 31 + 17) & 0xff) as u8)
            .collect();
        let total_chunks = chunk_count(blob.len()).unwrap();
        assert_eq!(total_chunks, 11);

        let p0 = compute_xor_parity(&blob, 0, 8).unwrap();
        let p1 = compute_xor_parity(&blob, 8, 3).unwrap();

        // Case A: Lose one chunk in full stripe (chunk 3) AND lose the short final chunk (chunk 10).
        let mut r_a = V3TransferReassembler::new();
        for idx in 0..total_chunks {
            if idx == 3 || idx == 10 {
                continue;
            }
            r_a.on_data(
                total_bytes as u32,
                total_chunks,
                idx,
                chunk_slice(&blob, idx).unwrap(),
            )
            .unwrap();
        }
        assert!(!r_a.is_complete());
        assert!(!r_a.on_parity(total_bytes as u32, 0, 8, p0).unwrap());
        assert!(r_a.on_parity(total_bytes as u32, 8, 3, p1).unwrap());
        assert_eq!(r_a.fec_recovered_chunks(), 2);
        assert_eq!(r_a.into_bytes().unwrap(), blob);

        // Case B: Parity arrives FIRST, and we lose a FULL 1024 B chunk (chunk 8) inside the partial
        // stripe while keeping the shorter 317 B final chunk (chunk 10).
        let mut r_b = V3TransferReassembler::new();
        r_b.on_parity(total_bytes as u32, 8, 3, p1).unwrap();
        for idx in 0..total_chunks {
            if idx == 8 {
                continue;
            }
            r_b.on_data(
                total_bytes as u32,
                total_chunks,
                idx,
                chunk_slice(&blob, idx).unwrap(),
            )
            .unwrap();
        }
        assert!(r_b.is_complete());
        assert_eq!(r_b.fec_recovered_chunks(), 1);
        assert_eq!(r_b.into_bytes().unwrap(), blob);
    }

    #[test]
    fn nack_bitmask_decoding_multi_window_over_64kib() {
        // 135 KiB + 123 B = 136 chunks (spans base_chunk = 0, 64, 128).
        let total_bytes = 135 * V3_CHUNK_BYTES + 123;
        let total_chunks = chunk_count(total_bytes).unwrap();
        assert_eq!(total_chunks, 136);

        let dropped: HashSet<u16> = [0, 5, 63, 64, 65, 127, 128, 135].into_iter().collect();
        let mut r = V3TransferReassembler::new();
        for idx in 0..total_chunks {
            if dropped.contains(&idx) {
                continue;
            }
            let len = expected_chunk_len(total_bytes, idx).unwrap();
            r.on_data(total_bytes as u32, total_chunks, idx, &vec![0x11; len])
                .unwrap();
        }
        let windows = r.missing_nack_windows();
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0].0, 0);
        assert_eq!(windows[1].0, 64);
        assert_eq!(windows[2].0, 128);

        let mut decoded = Vec::new();
        for (base, mask) in windows {
            decoded.extend(decode_nack_chunks(base, mask, total_chunks));
        }
        let mut expected: Vec<u16> = dropped.into_iter().collect();
        expected.sort_unstable();
        assert_eq!(decoded, expected);

        // Out-of-range bits in the final window must be safely ignored.
        let decoded_clipped = decode_nack_chunks(128, u64::MAX, total_chunks);
        assert_eq!(decoded_clipped, vec![128, 129, 130, 131, 132, 133, 134, 135]);
    }

    #[test]
    fn adaptive_pacer_aimd_math_and_refill() {
        let t0 = Instant::now();
        let mut pacer = AdaptivePacer::new(t0);
        assert_eq!(pacer.rate_bps(), V3_PACER_INIT_BPS);

        // Clean DONE ramps +80 KB/s up to 4_000 KB/s.
        pacer.on_clean_done();
        assert_eq!(pacer.rate_bps(), 480_000);
        for _ in 0..100 {
            pacer.on_clean_done();
        }
        assert_eq!(pacer.rate_bps(), V3_PACER_MAX_BPS);

        // Small NACK (<= 2 missing chunks) does NOT reduce rate.
        pacer.on_nack(0b11);
        assert_eq!(pacer.rate_bps(), V3_PACER_MAX_BPS);

        // NACK with > 2 missing chunks backs off x 0.80 down to 120 KB/s floor.
        pacer.on_nack(0b111);
        assert_eq!(pacer.rate_bps(), 3_200_000);
        for _ in 0..50 {
            pacer.on_nack(0b1111);
        }
        assert_eq!(pacer.rate_bps(), V3_PACER_MIN_BPS);

        // Token bucket allows initial 4-packet burst, then enforces refill wait.
        let mut pacer2 = AdaptivePacer::new(t0);
        for _ in 0..V3_MAX_BATCH_PER_TICK {
            assert!(pacer2.try_consume(V3_PARITY_BYTES, t0));
        }
        assert!(!pacer2.try_consume(V3_PARITY_BYTES, t0));
        let delay = pacer2.time_until_ready(V3_PARITY_BYTES, t0);
        assert!(delay > Duration::from_millis(2) && delay < Duration::from_millis(4));
        assert!(pacer2.try_consume(V3_PARITY_BYTES, t0 + delay));
    }

    #[test]
    fn scheduler_round_robin_last_in_burst_idempotent_retry_and_done_eviction() {
        let t0 = Instant::now();
        let mut sched = PeerScheduler::new(t0);
        let big = vec![0xaa; 10 * V3_CHUNK_BYTES];
        let small = vec![0xbb; 2 * V3_CHUNK_BYTES];

        sched.insert_transfer(
            TransferState::new(1, V3RequestKey::Blob([1; 32]), big, true, t0).unwrap(),
        );
        sched.insert_transfer(
            TransferState::new(2, V3RequestKey::Blob([2; 32]), small, false, t0).unwrap(),
        );

        // First 4 packets must interleave req 1 and req 2 round-robin (1, 2, 1, 2).
        let batch = sched.drain_paced_batch(4, t0);
        assert_eq!(batch.len(), 4);
        let decoded: Vec<V3Packet> = batch.iter().map(|b| decode_v3_packet(b).unwrap()).collect();
        assert!(matches!(
            decoded[0],
            V3Packet::Data {
                req_id: 1,
                chunk_idx: 0,
                flags: 0,
                ..
            }
        ));
        assert!(matches!(
            decoded[1],
            V3Packet::Data {
                req_id: 2,
                chunk_idx: 0,
                flags: 0,
                ..
            }
        ));
        assert!(matches!(
            decoded[2],
            V3Packet::Data {
                req_id: 1,
                chunk_idx: 1,
                flags: 0,
                ..
            }
        ));
        // req 2's 2nd and final chunk carries V3_FLAG_LAST_IN_BURST!
        assert!(matches!(
            decoded[3],
            V3Packet::Data {
                req_id: 2,
                chunk_idx: 1,
                flags,
                ..
            } if flags == V3_FLAG_LAST_IN_BURST
        ));

        // Clean DONE on req 2 immediately evicts it and ramps pacer (+80 KB/s).
        assert!(sched.handle_done(2, t0 + Duration::from_millis(5)));
        assert!(!sched.transfers.contains_key(&2));
        assert_eq!(sched.pacer.rate_bps(), V3_PACER_INIT_BPS + V3_PACER_STEP_BPS);

        // DONE on req 1 mid-flight immediately stops sending remaining packets and evicts buffer
        // without falsely ramping up pacer (was cancelled early).
        let rate_before = sched.pacer.rate_bps();
        assert!(sched.handle_done(1, t0 + Duration::from_millis(6)));
        assert!(!sched.transfers.contains_key(&1));
        assert!(!sched.has_pending_outbound());
        assert_eq!(sched.pacer.rate_bps(), rate_before);

        // NACK repair burst sets V3_FLAG_LAST_IN_BURST on its final repair chunk.
        let t1 = t0 + Duration::from_millis(50);
        sched.insert_transfer(
            TransferState::new(3, V3RequestKey::Blob([3; 32]), vec![0xcc; 3 * V3_CHUNK_BYTES], false, t1)
                .unwrap(),
        );
        // Drain initial 3 packets.
        let initial = sched.drain_paced_batch(4, t1);
        assert_eq!(initial.len(), 3);
        // NACK chunks 0 and 2.
        let t2 = t1 + Duration::from_millis(50);
        sched.handle_nack(3, 0, 0b101, t2);
        let repair = sched.drain_paced_batch(4, t2);
        assert_eq!(repair.len(), 2);
        assert!(matches!(
            decode_v3_packet(&repair[0]).unwrap(),
            V3Packet::Data { chunk_idx: 0, flags: 0, .. }
        ));
        assert!(matches!(
            decode_v3_packet(&repair[1]).unwrap(),
            V3Packet::Data { chunk_idx: 2, flags, .. } if flags == V3_FLAG_LAST_IN_BURST
        ));

        // Idle TTL eviction cleans up after 30s.
        assert_eq!(sched.evict_expired(t2 + V3_TRANSFER_IDLE_TTL), 1);
        assert!(sched.transfers.is_empty());
    }

    #[cfg(not(target_os = "android"))]
    mod e2e {
        use super::*;
        use crate::{
            config,
            host_store::HostStore,
            policy::{Policy, now},
            server::BlobServerConfig,
        };
        use fips_core::FipsEndpointServiceReceiver;
        use rusqlite::Connection;
        use sha2::{Digest, Sha256};
        use std::os::unix::fs::MetadataExt;
        use std::path::Path;
        use std::sync::Mutex;

        const PUBLIC_ID: &str = "33333333-3333-3333-3333-333333333333";
        const PRIVATE_ID: &str = "44444444-4444-4444-4444-444444444444";

        fn fp(path: &Path) -> String {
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

        fn write_test_map(
            dir: &Path,
            id: &str,
            name: &str,
            blobs: &[&[u8]],
            with_event: bool,
        ) -> (String, Vec<String>) {
            let mut archive = Vec::new();
            let mut offsets = Vec::new();
            let mut hashes = Vec::new();
            for data in blobs {
                let start = archive.len() as u64;
                archive.extend_from_slice(data);
                let h = hex::encode(Sha256::digest(data));
                offsets.push((h.clone(), start, data.len() as u64));
                hashes.push(h);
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
                            ["cap", "vector"]
                        ]
                    },
                    "offer": offer
                })
            } else {
                json!({"state": "ready", "offer": offer})
            };
            std::fs::write(
                dir.join(format!("hashtree/{id}.json")),
                pub_json.to_string(),
            )
            .unwrap();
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
            (root, hashes)
        }

        struct TestFetchStats {
            bytes: Option<Vec<u8>>,
            nacks_sent: usize,
            fec_recovered: usize,
            dropped_packets: usize,
        }

        /// Minimal v3 client helper with injectable synthetic packet drop predicate.
        async fn fetch_v3_with_drop<F>(
            client_ep: &FipsEndpoint,
            client_rx: &FipsEndpointServiceReceiver,
            server_peer: PeerIdentity,
            req_id: u32,
            req_pkt: Vec<u8>,
            mut should_drop: F,
        ) -> Result<TestFetchStats>
        where
            F: FnMut(usize, &V3Packet) -> bool,
        {
            client_ep
                .send_datagram(
                    server_peer,
                    V3_DATAGRAM_PORT,
                    V3_DATAGRAM_PORT,
                    req_pkt.clone(),
                )
                .await?;

            let mut reasm = V3TransferReassembler::new();
            let mut batch = Vec::with_capacity(64);
            let mut seen_packets = 0usize;
            let mut dropped_packets = 0usize;
            let mut nacks_sent = 0usize;
            let mut retries = 0usize;
            let mut last_rx = Instant::now();
            let mut last_nack = Instant::now() - Duration::from_secs(1);
            let deadline = Instant::now() + Duration::from_secs(15);

            loop {
                ensure!(Instant::now() < deadline, "v3 test fetch timed out");
                match tokio::time::timeout(
                    Duration::from_millis(40),
                    client_rx.recv_batch_into(&mut batch, 64),
                )
                .await
                {
                    Ok(Some(_)) => {
                        for d in batch.drain(..) {
                            if d.source_peer.pubkey() != server_peer.pubkey() {
                                continue;
                            }
                            let Ok(pkt) = decode_v3_packet(d.data.as_slice()) else {
                                continue;
                            };
                            let pkt_req_id = match &pkt {
                                V3Packet::Data { req_id, .. }
                                | V3Packet::Parity { req_id, .. }
                                | V3Packet::Missing { req_id }
                                | V3Packet::Error { req_id, .. } => *req_id,
                                _ => continue,
                            };
                            if pkt_req_id != req_id {
                                continue;
                            }
                            seen_packets += 1;
                            if should_drop(seen_packets, &pkt) {
                                dropped_packets += 1;
                                continue;
                            }
                            last_rx = Instant::now();
                            match pkt {
                                V3Packet::Missing { .. } => {
                                    return Ok(TestFetchStats {
                                        bytes: None,
                                        nacks_sent,
                                        fec_recovered: 0,
                                        dropped_packets,
                                    });
                                }
                                V3Packet::Error { message, .. } => {
                                    bail!("Server V3_MSG_ERROR: {message}");
                                }
                                V3Packet::Data {
                                    flags,
                                    total_bytes,
                                    total_chunks,
                                    chunk_idx,
                                    payload,
                                    ..
                                } => {
                                    reasm.on_data(total_bytes, total_chunks, chunk_idx, &payload)?;
                                    if reasm.is_complete() {
                                        client_ep
                                            .send_datagram(
                                                server_peer,
                                                V3_DATAGRAM_PORT,
                                                V3_DATAGRAM_PORT,
                                                encode_v3_done(req_id),
                                            )
                                            .await?;
                                        let fec_recovered = reasm.fec_recovered_chunks();
                                        return Ok(TestFetchStats {
                                            bytes: reasm.into_bytes(),
                                            nacks_sent,
                                            fec_recovered,
                                            dropped_packets,
                                        });
                                    }
                                    if (flags & V3_FLAG_LAST_IN_BURST) != 0
                                        && last_nack.elapsed() >= Duration::from_millis(80)
                                    {
                                        for (base, mask) in reasm.missing_nack_windows() {
                                            client_ep
                                                .send_datagram(
                                                    server_peer,
                                                    V3_DATAGRAM_PORT,
                                                    V3_DATAGRAM_PORT,
                                                    encode_v3_nack(0, req_id, base, mask),
                                                )
                                                .await?;
                                            nacks_sent += 1;
                                        }
                                        last_nack = Instant::now();
                                    }
                                }
                                V3Packet::Parity {
                                    flags,
                                    total_bytes,
                                    stripe_start,
                                    stripe_len,
                                    parity,
                                    ..
                                } => {
                                    reasm.on_parity(
                                        total_bytes,
                                        stripe_start,
                                        stripe_len,
                                        parity,
                                    )?;
                                    if reasm.is_complete() {
                                        client_ep
                                            .send_datagram(
                                                server_peer,
                                                V3_DATAGRAM_PORT,
                                                V3_DATAGRAM_PORT,
                                                encode_v3_done(req_id),
                                            )
                                            .await?;
                                        let fec_recovered = reasm.fec_recovered_chunks();
                                        return Ok(TestFetchStats {
                                            bytes: reasm.into_bytes(),
                                            nacks_sent,
                                            fec_recovered,
                                            dropped_packets,
                                        });
                                    }
                                    if (flags & V3_FLAG_LAST_IN_BURST) != 0
                                        && last_nack.elapsed() >= Duration::from_millis(80)
                                    {
                                        for (base, mask) in reasm.missing_nack_windows() {
                                            client_ep
                                                .send_datagram(
                                                    server_peer,
                                                    V3_DATAGRAM_PORT,
                                                    V3_DATAGRAM_PORT,
                                                    encode_v3_nack(0, req_id, base, mask),
                                                )
                                                .await?;
                                            nacks_sent += 1;
                                        }
                                        last_nack = Instant::now();
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Ok(None) => bail!("Client receiver closed"),
                    Err(_) => {
                        // Tail timer fallback if LAST_IN_BURST or entire initial burst was lost.
                        if reasm.received_count() == 0 {
                            if last_rx.elapsed() >= Duration::from_millis(200) && retries < 6 {
                                retries += 1;
                                last_rx = Instant::now();
                                client_ep
                                    .send_datagram(
                                        server_peer,
                                        V3_DATAGRAM_PORT,
                                        V3_DATAGRAM_PORT,
                                        req_pkt.clone(),
                                    )
                                    .await?;
                            }
                        } else if last_rx.elapsed() >= Duration::from_millis(160)
                            && last_nack.elapsed() >= Duration::from_millis(120)
                        {
                            for (base, mask) in reasm.missing_nack_windows() {
                                client_ep
                                    .send_datagram(
                                        server_peer,
                                        V3_DATAGRAM_PORT,
                                        V3_DATAGRAM_PORT,
                                        encode_v3_nack(0, req_id, base, mask),
                                    )
                                    .await?;
                                nacks_sent += 1;
                            }
                            last_nack = Instant::now();
                        }
                    }
                }
            }
        }

        #[tokio::test]
        async fn loopback_fips_v3_datagram_clean_catalog_missing_large_and_15pct_loss() {
            let dir = std::env::temp_dir().join(format!(
                "atlas-v3-e2e-{}-{}",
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

            // Small blob (2500 B), exact stripe blob (8192 B), and >64 KiB blob (100_123 B = 98 chunks!).
            let small_blob: Vec<u8> = (0..2500usize).map(|i| ((i * 13 + 7) & 0xff) as u8).collect();
            let stripe_blob: Vec<u8> = (0..8192usize).map(|i| ((i * 29 + 3) & 0xff) as u8).collect();
            let large_blob: Vec<u8> = (0..100_123usize)
                .map(|i| ((i * 53 + 11) & 0xff) as u8)
                .collect();
            let (public_root, leaf_hashes) = write_test_map(
                &dir,
                PUBLIC_ID,
                "Public V3 Map",
                &[&small_blob, &stripe_blob, &large_blob],
                true,
            );

            let priv_blob = vec![0xee; 4096];
            let (private_root, _) =
                write_test_map(&dir, PRIVATE_ID, "Private V3 Map", &[&priv_blob], false);
            std::fs::write(
                dir.join("map-access.json"),
                json!({
                    "version": 1,
                    "maps": {
                        PRIVATE_ID: {
                            "visibility": "private",
                            "allowedPubkeys": [format!("02{}", "99".repeat(32))],
                            "tokens": []
                        }
                    }
                })
                .to_string(),
            )
            .unwrap();

            // Bind ephemeral UDP port for real FIPS UDP loopback transport.
            let probe = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            let server_bind = probe.local_addr().unwrap().to_string();
            drop(probe);

            let server_secret = [33u8; 32];
            let server_ep = Arc::new(
                FipsEndpoint::builder()
                    .config(config("udp", Some(&server_bind)).unwrap())
                    .identity_nsec(hex::encode(server_secret))
                    .without_system_tun()
                    .bind()
                    .await
                    .unwrap(),
            );
            let server_npub = server_ep.npub().to_string();
            let server_peer = PeerIdentity::from_npub(&server_npub).unwrap();

            let store = Arc::new(Mutex::new(HostStore::open(&dir).unwrap()));
            let shutdown = Arc::new(AtomicBool::new(false));
            let cfg = BlobServerConfig {
                service_port: V3_DATAGRAM_PORT,
                directory: dir.clone(),
                transport_label: "udp".into(),
                host_store: Some(store),
                static_offers: Vec::new(),
                static_catalog_hash: String::new(),
                static_catalog_payload: Vec::new(),
                catalog_secret: server_secret,
                corrupt: false,
                server_profile: None,
                telemetry: None,
            };
            let srv_task = tokio::spawn(run_datagram_v3_server(
                server_ep.clone(),
                cfg,
                shutdown.clone(),
            ));
            tokio::time::sleep(Duration::from_millis(50)).await;

            // Connect client endpoint over real FIPS UDP.
            let mut client_cfg = config("udp", None).unwrap();
            let mut remote = fips_core::config::PeerConfig::new(&server_npub, "udp", &server_bind);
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
            let client_rx = client_ep
                .register_service_receiver(V3_DATAGRAM_PORT)
                .await
                .unwrap();

            // Wait for FIPS handshake authentication.
            let wait_deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if client_ep
                    .peers()
                    .await
                    .unwrap()
                    .iter()
                    .any(|p| p.connected && p.npub == server_npub)
                {
                    break;
                }
                assert!(Instant::now() < wait_deadline, "FIPS UDP loopback connect timed out");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            let small_hash: [u8; 32] = hex::decode(&leaf_hashes[0]).unwrap().try_into().unwrap();
            let large_hash: [u8; 32] = hex::decode(&leaf_hashes[2]).unwrap().try_into().unwrap();
            let private_hash: [u8; 32] = hex::decode(&private_root).unwrap().try_into().unwrap();
            let nonexistent_hash = [0xde; 32];

            // 1. Clean catalog fetch & signature/access verification.
            let cat_stats = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                1,
                encode_v3_catalog_req(0, 1),
                |_, _| false,
            )
            .await
            .unwrap();
            let cat_bytes = cat_stats.bytes.expect("catalog bytes");
            let publisher = server_peer.pubkey().to_string();
            let policy = Policy::discover(&cat_bytes, &publisher, &server_npub, now()).unwrap();
            assert_eq!(policy.offers.len(), 1, "private map must be hidden");
            assert_eq!(policy.offers[0]["id"], PUBLIC_ID);
            assert_eq!(policy.offers[0]["hashtree"]["root"], public_root);

            // 2. Clean small blob fetch.
            let small_stats = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                2,
                encode_v3_get(0, 2, 1, &small_hash),
                |_, _| false,
            )
            .await
            .unwrap();
            assert_eq!(small_stats.bytes.unwrap(), small_blob);
            assert_eq!(small_stats.nacks_sent, 0);

            // 3. Missing blob AND unauthorized private blob both return V3_MSG_MISSING.
            let miss1 = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                3,
                encode_v3_get(0, 3, 1, &nonexistent_hash),
                |_, _| false,
            )
            .await
            .unwrap();
            assert!(miss1.bytes.is_none());

            let miss2 = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                4,
                encode_v3_get(0, 4, 1, &private_hash),
                |_, _| false,
            )
            .await
            .unwrap();
            assert!(miss2.bytes.is_none());

            // 4. Clean >64 KiB blob fetch (98 chunks -> > 1 NACK window).
            let large_clean = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                5,
                encode_v3_get(0, 5, 1, &large_hash),
                |_, _| false,
            )
            .await
            .unwrap();
            assert_eq!(large_clean.bytes.unwrap(), large_blob);
            assert_eq!(large_clean.nacks_sent, 0);

            // 5. Synthetic loss recovered 100% via 0-RTT XOR-8 FEC (zero NACKs!).
            // Drop 1 data chunk in EVERY 8-chunk stripe (12.5% data loss across 12 stripes + partial tail).
            let fec_0rtt = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                6,
                encode_v3_get(V3_FLAG_FEC_XOR8, 6, 1, &large_hash),
                |_, pkt| match pkt {
                    V3Packet::Data { chunk_idx, .. } => {
                        // Drop 1 data chunk per full stripe AND drop the short final chunk 97!
                        (*chunk_idx < 96 && (*chunk_idx % 8 == 3)) || *chunk_idx == 97
                    }
                    _ => false,
                },
            )
            .await
            .unwrap();
            assert_eq!(fec_0rtt.bytes.unwrap(), large_blob);
            assert_eq!(fec_0rtt.dropped_packets, 13);
            assert_eq!(fec_0rtt.fec_recovered, 13);
            assert_eq!(
                fec_0rtt.nacks_sent, 0,
                "Single loss per stripe must recover with 0-RTT XOR-8 FEC and ZERO NACKs"
            );

            // 6. Synthetic ~15% drop across ALL packet types (including multi-loss stripes,
            //    dropped parity packets, and dropped LAST_IN_BURST) -> recovered via FEC + NACK!
            let lossy_15 = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                7,
                encode_v3_get(V3_FLAG_FEC_XOR8, 7, 1, &large_hash),
                |seq, _| {
                    // Deterministic ~15% drop pattern (3 out of every 20 packets) with clustered losses.
                    matches!(seq % 20, 2 | 3 | 13)
                },
            )
            .await
            .unwrap();
            assert_eq!(lossy_15.bytes.unwrap(), large_blob);
            assert!(lossy_15.dropped_packets >= 15);
            assert!(lossy_15.nacks_sent >= 1, "Clustered 15% loss must trigger NACK repair");
            assert!(lossy_15.fec_recovered >= 1, "Isolated losses in 15% drop must recover via FEC");

            // 7. Pure NACK selective-repeat across >64 KiB (no FEC, 15% drop across both windows).
            let nack_only = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                8,
                encode_v3_get(0, 8, 1, &large_hash),
                |seq, _| matches!(seq % 20, 1 | 7 | 19),
            )
            .await
            .unwrap();
            assert_eq!(nack_only.bytes.unwrap(), large_blob);
            assert_eq!(nack_only.fec_recovered, 0);
            assert!(nack_only.dropped_packets >= 14);
            assert!(nack_only.nacks_sent >= 2, "Must NACK across both base_chunk=0 and base_chunk=64");

            // 8. Idempotent GET retry: drop the entire first burst, client retries GET(req_id=9).
            let idempotent = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                9,
                encode_v3_get(V3_FLAG_FEC_XOR8, 9, 1, &small_hash),
                |seq, _| seq <= 4,
            )
            .await
            .unwrap();
            assert_eq!(idempotent.bytes.unwrap(), small_blob);
            assert_eq!(idempotent.dropped_packets, 4);

            // 9. Authorize client peer in map-access.json and confirm private map becomes visible
            //    and fetchable over v3 datagram port 39020!
            let client_xonly = PeerIdentity::from_npub(client_ep.npub())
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

            let cat_authed = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                10,
                encode_v3_catalog_req(0, 10),
                |_, _| false,
            )
            .await
            .unwrap();
            let policy_authed =
                Policy::discover(&cat_authed.bytes.unwrap(), &publisher, &server_npub, now())
                    .unwrap();
            assert_eq!(policy_authed.offers.len(), 2);

            let priv_root_fetch = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                11,
                encode_v3_get(0, 11, 1, &private_hash),
                |_, _| false,
            )
            .await
            .unwrap();
            assert!(priv_root_fetch.bytes.is_some());

            shutdown.store(true, Ordering::SeqCst);
            let _ = client_ep.shutdown().await;
            let _ = server_ep.shutdown().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), srv_task).await;
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn loopback_fips_v3_datagram_serves_atlas_v4_catalog_fam1_pag1_and_payload_blocks() {
            use crate::atlas_v4::{
                IndexCodec, TilePackDescriptor, compress_zstd, decode_fam1, decode_pag1,
                decompress_bounded,
                test_builder::{TestFamilySpec, TestInputBlock, build_v4_archive},
            };

            let dir = std::env::temp_dir().join(format!(
                "atlas-v4-dgram-e2e-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            // Zero `hashtree/` directory and zero SQLite database required for v4 archives!
            for p in ["hosted", "fips"] {
                std::fs::create_dir_all(dir.join(p)).unwrap();
            }
            std::fs::write(dir.join("fips/settings.json"), r#"{"enabled":true}"#).unwrap();

            // Include the exact canonical TPK1 zstd(L6) vector from `osm-import`/Bun (#234),
            // plus a multi-chunk (~20 KiB) TIL3 payload block to exercise XOR-8 FEC over port 39020,
            // plus a non-spatial `search` family!
            let canonical_tpk1_raw = hex::decode(
                "54504b310442008e0000001e00000054494c3303000300000003000000020041310a005363686e6565626572670c00576573746175746f6261686e0201034000000001000000000000000000b9001e000504000000e803d007c8010000ac02c701ab020301022500010401000300000001000000030000006400f401c00263e0030006010100000004010002000000000000001c08010000000080004054494c3300000100000004060210000004010002000000a00fa00f63a001",
            )
            .unwrap();
            let canonical_tpk1_zstd = hex::decode(
                "28b52ffd20bbb5040002081e298055690cd303d4244318e2515071e076081a4fa86ddbfde838aa7244ebad230e198646df4ada9652a6199f14a568d0c8556306073d5d466fe869270396ece97284e6aa263dbaf9fc08400bf0bbc0d39cf3af3655cb2e8cb25daecd02231726158841a8650f328152acbf6fc2c1b0fee9cfbc7054e361050a004815b23a206231acb85809496e5aae5890a8f23b8e1e5f6e0c",
            )
            .unwrap();
            let mut prng: u64 = 0x9e37_79b9_7f4a_7c15;
            let multi_chunk_til3: Vec<u8> = (0..18_500usize)
                .map(|_| {
                    prng ^= prng << 13;
                    prng ^= prng >> 7;
                    prng ^= prng << 17;
                    (prng & 0xff) as u8
                })
                .collect();
            let multi_chunk_zstd = compress_zstd(&multi_chunk_til3);
            assert!(
                multi_chunk_zstd.len() > 10 * V3_CHUNK_BYTES,
                "multi-chunk v4 test block must span multiple FEC stripes"
            );
            let search_payload = br#"{"index":"pst3-v4-locations","count":42}"#.to_vec();

            let built = build_v4_archive(
                "Alps V4 Live",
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
                                stored_bytes: multi_chunk_zstd.clone(),
                                codec: IndexCodec::Zstd,
                                raw_length: multi_chunk_til3.len() as u64,
                                features: 25,
                                spatial: Some(("tile/roads".into(), 10, 556, 356)),
                            },
                            TestInputBlock {
                                key: "tile/roads/14/p/2224/1424".into(),
                                stored_bytes: canonical_tpk1_zstd.clone(),
                                codec: IndexCodec::Zstd,
                                raw_length: canonical_tpk1_raw.len() as u64,
                                features: 4,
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
                            stored_bytes: search_payload.clone(),
                            codec: IndexCodec::Raw,
                            raw_length: search_payload.len() as u64,
                            features: 42,
                            spatial: None,
                        }],
                    },
                ],
                true,
            )
            .unwrap();

            std::fs::write(dir.join(format!("hosted/{PUBLIC_ID}.atlas")), &built.bytes).unwrap();
            std::fs::write(
                dir.join(format!("hosted/{PUBLIC_ID}.json")),
                json!({
                    "state": "ready",
                    "served": true,
                    "manifest": { "snapshot": built.snapshot }
                })
                .to_string(),
            )
            .unwrap();

            // Also host a private v4 map to verify per-peer access enforcement on port 39020.
            let priv_payload = b"private-v4-secret-block".to_vec();
            let priv_built = build_v4_archive(
                "Private V4 Map",
                [15.3, 47.6, 15.72, 48.12],
                0,
                16,
                vec![TestFamilySpec {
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
                        key: "search/private".into(),
                        stored_bytes: priv_payload.clone(),
                        codec: IndexCodec::Raw,
                        raw_length: priv_payload.len() as u64,
                        features: 1,
                        spatial: None,
                    }],
                }],
                true,
            )
            .unwrap();
            std::fs::write(
                dir.join(format!("hosted/{PRIVATE_ID}.atlas")),
                &priv_built.bytes,
            )
            .unwrap();
            std::fs::write(
                dir.join(format!("hosted/{PRIVATE_ID}.json")),
                json!({
                    "state": "ready",
                    "served": true,
                    "manifest": { "snapshot": priv_built.snapshot }
                })
                .to_string(),
            )
            .unwrap();
            std::fs::write(
                dir.join("map-access.json"),
                json!({
                    "version": 1,
                    "maps": {
                        PRIVATE_ID: {
                            "visibility": "private",
                            "allowedPubkeys": [format!("02{}", "88".repeat(32))],
                            "tokens": []
                        }
                    }
                })
                .to_string(),
            )
            .unwrap();

            // Bind ephemeral UDP port for real FIPS loopback transport on port 39020.
            let probe = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            let server_bind = probe.local_addr().unwrap().to_string();
            drop(probe);

            let server_secret = [44u8; 32];
            let server_ep = Arc::new(
                FipsEndpoint::builder()
                    .config(config("udp", Some(&server_bind)).unwrap())
                    .identity_nsec(hex::encode(server_secret))
                    .without_system_tun()
                    .bind()
                    .await
                    .unwrap(),
            );
            let server_npub = server_ep.npub().to_string();
            let server_peer = PeerIdentity::from_npub(&server_npub).unwrap();

            let store = Arc::new(Mutex::new(
                HostStore::open(&dir)
                    .unwrap()
                    .with_verify_served_blobs(true)
                    .with_refresh_ttl(Duration::from_millis(10)),
            ));
            let shutdown = Arc::new(AtomicBool::new(false));
            let telemetry = Arc::new(PeerTelemetry::default());
            let shared_profile = Arc::new(std::sync::RwLock::new(Some(
                crate::telemetry::ServerProfile {
                    name: Some("V3 Datagram Host".into()),
                    image: Some("https://maps.example.com/v3.png".into()),
                    description: Some("Native UDP FEC v4 server".into()),
                    website: Some("https://maps.example.com".into()),
                    region: Some("eu-central".into()),
                },
            )));
            let cfg = BlobServerConfig {
                service_port: V3_DATAGRAM_PORT,
                directory: dir.clone(),
                transport_label: "udp".into(),
                host_store: Some(store),
                static_offers: Vec::new(),
                static_catalog_hash: String::new(),
                static_catalog_payload: Vec::new(),
                catalog_secret: server_secret,
                corrupt: false,
                server_profile: Some(shared_profile),
                telemetry: Some(telemetry.clone()),
            };
            let srv_task = tokio::spawn(run_datagram_v3_server(
                server_ep.clone(),
                cfg,
                shutdown.clone(),
            ));
            tokio::time::sleep(Duration::from_millis(50)).await;

            // Connect client endpoint over real FIPS UDP.
            let mut client_cfg = config("udp", None).unwrap();
            let mut remote = fips_core::config::PeerConfig::new(&server_npub, "udp", &server_bind);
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
            let client_rx = client_ep
                .register_service_receiver(V3_DATAGRAM_PORT)
                .await
                .unwrap();

            let wait_deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if client_ep
                    .peers()
                    .await
                    .unwrap()
                    .iter()
                    .any(|p| p.connected && p.npub == server_npub)
                {
                    break;
                }
                assert!(
                    Instant::now() < wait_deadline,
                    "FIPS UDP loopback connect timed out"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            // 1. Request catalog over V3_MSG_CATALOG_REQ (port 39020) and verify v4 offer + signature.
            let cat_stats = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                1,
                encode_v3_catalog_req(0, 1),
                |_, _| false,
            )
            .await
            .unwrap();
            let cat_bytes = cat_stats.bytes.expect("v4 catalog bytes");
            let publisher = server_peer.pubkey().to_string();
            let policy = Policy::discover(&cat_bytes, &publisher, &server_npub, now()).unwrap();
            assert_eq!(policy.offers.len(), 1, "private v4 map must be hidden");
            let offer = &policy.offers[0];
            assert_eq!(offer["id"], PUBLIC_ID);
            assert_eq!(offer["formatVersion"], 4);
            assert_eq!(offer["url"], format!("atlas-v4://{}", built.snapshot));
            assert!(offer.get("hashtree").is_none());

            let families = offer["families"].as_array().unwrap();
            assert_eq!(families.len(), 2);
            let roads_fam = families
                .iter()
                .find(|f| f["id"] == "tile:roads")
                .expect("tile:roads family in catalog");
            assert_eq!(roads_fam["schema"]["id"], "atlas/tile");
            assert_eq!(roads_fam["schema"]["version"], 3);
            assert_eq!(roads_fam["merkleRoot"], built.families[0].merkle_root);
            assert_eq!(roads_fam["directoryRootCodec"], "zstd");
            assert_eq!(roads_fam["tilePack"], json!({"minZoom": 14, "packSize": 4}));
            assert!(roads_fam.get("directoryRootOffset").is_none());

            // 2. Fetch `FAM1` root blob by `directoryRootHash` over V3_MSG_GET (zero overfetch!).
            let fam1_hash_hex = roads_fam["directoryRootHash"].as_str().unwrap();
            let fam1_len = roads_fam["directoryRootLength"].as_u64().unwrap() as usize;
            let fam1_hash: [u8; 32] = hex::decode(fam1_hash_hex).unwrap().try_into().unwrap();
            let fam1_wire = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                2,
                encode_v3_get(0, 2, 1, &fam1_hash),
                |_, _| false,
            )
            .await
            .unwrap()
            .bytes
            .expect("FAM1 bytes over port 39020");
            assert_eq!(
                fam1_wire.len(),
                fam1_len,
                "FAM1 response must be exact compressed length with zero 64 KiB overfetch"
            );
            assert_eq!(Sha256::digest(&fam1_wire).as_slice(), fam1_hash.as_slice());
            let fam1_raw =
                decompress_bounded(&fam1_wire, IndexCodec::Zstd, 1024 * 1024).unwrap();
            let fam1 = decode_fam1(&fam1_raw).unwrap();
            assert_eq!(
                hex::encode(fam1.merkle_root),
                roads_fam["merkleRoot"].as_str().unwrap()
            );
            assert_eq!(fam1.pages.len(), 2);

            // 3. Walk every `PAG1` page from `FAM1`, fetch via V3_MSG_GET, verify content hash,
            //    and fetch every exact payload block via V3_MSG_GET with zero overfetch!
            let mut next_req_id = 3u32;
            let mut fetched_tpk1 = false;
            let mut fetched_large_til3 = false;
            for fam_page in &fam1.pages {
                let req_id = next_req_id;
                next_req_id += 1;
                let pag_wire = fetch_v3_with_drop(
                    &client_ep,
                    &client_rx,
                    server_peer,
                    req_id,
                    encode_v3_get(0, req_id, 1, &fam_page.page_blob_hash),
                    |_, _| false,
                )
                .await
                .unwrap()
                .bytes
                .expect("PAG1 bytes over port 39020");
                assert_eq!(
                    pag_wire.len(),
                    fam_page.page_blob_length as usize,
                    "PAG1 must match exact stored length (zero overfetch)"
                );
                assert_eq!(
                    Sha256::digest(&pag_wire).as_slice(),
                    fam_page.page_blob_hash.as_slice()
                );
                let pag_raw = decompress_bounded(
                    &pag_wire,
                    IndexCodec::from_u8(fam_page.page_codec).unwrap(),
                    fam_page.page_raw_length as usize,
                )
                .unwrap();
                let pag = decode_pag1(&pag_raw).unwrap();
                assert_eq!(pag.content_hash(), fam_page.page_content_hash);

                for entry in &pag.entries {
                    let blk_req_id = next_req_id;
                    next_req_id += 1;
                    // Exercise XOR-8 FEC single-loss recovery on the multi-chunk TIL3 block!
                    let is_multi_chunk = entry.key == "tile/roads/10/556/356";
                    let flags = if is_multi_chunk { V3_FLAG_FEC_XOR8 } else { 0 };
                    let stats = fetch_v3_with_drop(
                        &client_ep,
                        &client_rx,
                        server_peer,
                        blk_req_id,
                        encode_v3_get(flags, blk_req_id, 1, &entry.payload_hash),
                        |_, pkt| {
                            is_multi_chunk
                                && matches!(pkt, V3Packet::Data { chunk_idx: 3, .. })
                        },
                    )
                    .await
                    .unwrap();
                    let blk_wire = stats.bytes.expect("payload block over port 39020");
                    assert_eq!(
                        blk_wire.len() as u64,
                        entry.stored_length,
                        "Payload block '{}' must transfer exact bytes with zero 64 KiB overfetch",
                        entry.key
                    );
                    assert_eq!(
                        Sha256::digest(&blk_wire).as_slice(),
                        entry.payload_hash.as_slice()
                    );
                    let decoded = decompress_bounded(
                        &blk_wire,
                        IndexCodec::from_u8(entry.codec).unwrap(),
                        entry.raw_length as usize,
                    )
                    .unwrap();
                    if entry.key == "tile/roads/14/p/2224/1424" {
                        assert_eq!(blk_wire, canonical_tpk1_zstd);
                        assert_eq!(decoded, canonical_tpk1_raw);
                        fetched_tpk1 = true;
                    } else if is_multi_chunk {
                        assert_eq!(decoded, multi_chunk_til3);
                        assert_eq!(stats.fec_recovered, 1);
                        assert_eq!(stats.nacks_sent, 0);
                        fetched_large_til3 = true;
                    }
                }
            }
            assert!(fetched_tpk1, "must fetch canonical TPK1 block");
            assert!(fetched_large_til3, "must fetch multi-chunk TIL3 block via FEC");

            // 4. Also verify non-spatial `search` family (`FAM1` -> `PAG1` -> raw payload).
            let search_fam = families
                .iter()
                .find(|f| f["id"] == "search")
                .expect("search family in catalog");
            let sf_hash: [u8; 32] = hex::decode(search_fam["directoryRootHash"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let sf_wire = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                next_req_id,
                encode_v3_get(0, next_req_id, 1, &sf_hash),
                |_, _| false,
            )
            .await
            .unwrap()
            .bytes
            .unwrap();
            next_req_id += 1;
            let sf = decode_fam1(
                &decompress_bounded(&sf_wire, IndexCodec::Zstd, 65536).unwrap(),
            )
            .unwrap();
            let sp_wire = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                next_req_id,
                encode_v3_get(0, next_req_id, 1, &sf.pages[0].page_blob_hash),
                |_, _| false,
            )
            .await
            .unwrap()
            .bytes
            .unwrap();
            next_req_id += 1;
            let sp = decode_pag1(
                &decompress_bounded(&sp_wire, IndexCodec::Zstd, 65536).unwrap(),
            )
            .unwrap();
            let sblk_wire = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                next_req_id,
                encode_v3_get(0, next_req_id, 1, &sp.entries[0].payload_hash),
                |_, _| false,
            )
            .await
            .unwrap()
            .bytes
            .unwrap();
            next_req_id += 1;
            assert_eq!(sblk_wire, search_payload);

            // 5. Private v4 map's FAM1 returns V3_MSG_MISSING before authorization,
            //    and succeeds cleanly once authorized in map-access.json!
            let priv_fam1_hash = priv_built.fam1_hashes[0];
            let denied = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                next_req_id,
                encode_v3_get(0, next_req_id, 1, &priv_fam1_hash),
                |_, _| false,
            )
            .await
            .unwrap();
            next_req_id += 1;
            assert!(denied.bytes.is_none());

            let client_xonly = PeerIdentity::from_npub(client_ep.npub())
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
            tokio::time::sleep(Duration::from_millis(20)).await;

            let cat_authed = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                next_req_id,
                encode_v3_catalog_req(0, next_req_id),
                |_, _| false,
            )
            .await
            .unwrap();
            next_req_id += 1;
            let policy_authed =
                Policy::discover(&cat_authed.bytes.unwrap(), &publisher, &server_npub, now())
                    .unwrap();
            assert_eq!(policy_authed.offers.len(), 2);
            assert_eq!(
                policy_authed.server.as_ref().unwrap()["name"],
                "V3 Datagram Host"
            );
            assert_eq!(
                policy_authed.server.as_ref().unwrap()["region"],
                "eu-central"
            );

            let allowed_fam1 = fetch_v3_with_drop(
                &client_ep,
                &client_rx,
                server_peer,
                next_req_id,
                encode_v3_get(0, next_req_id, 1, &priv_fam1_hash),
                |_, _| false,
            )
            .await
            .unwrap()
            .bytes
            .expect("authorized peer must fetch private v4 FAM1");
            assert_eq!(
                Sha256::digest(&allowed_fam1).as_slice(),
                priv_fam1_hash.as_slice()
            );

            // Verify live atomic datagram telemetry counters before shutdown.
            let dg = telemetry.datagram_snapshot();
            assert_eq!(dg.port, V3_DATAGRAM_PORT);
            assert!(dg.requests >= 10, "expected >=10 datagram requests, got {}", dg.requests);
            assert!(dg.chunks_sent >= 20, "expected >=20 chunks sent, got {}", dg.chunks_sent);
            assert!(
                dg.fec_recoveries >= 1,
                "expected >=1 FEC parity/repair count, got {}",
                dg.fec_recoveries
            );
            assert!(dg.bytes_sent > 10_000, "expected >10KB bytesSent, got {}", dg.bytes_sent);
            assert_eq!(dg.active_peers, 1);

            shutdown.store(true, Ordering::SeqCst);
            let _ = client_ep.shutdown().await;
            let _ = server_ep.shutdown().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), srv_task).await;
            assert_eq!(telemetry.datagram_snapshot().active_peers, 0);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
