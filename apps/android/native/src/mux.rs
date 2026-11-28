//! Multiplexed v2 framing and v1 stream auto-detection over FIPS/TCP.
//! Matches `packages/fips/src/mux.ts` and `packages/fips/src/vendor/tcpBlobTransport.ts` byte-for-byte.
use anyhow::{Result, bail, ensure};
use fips_tcp::{Config as TcpConfig, ConnectionId};
use fips_tcp_endpoint::FipsTcpEndpoint;
use std::collections::VecDeque;

/// Multiplexed frame header: `[u32be reqId, u8 kind, u32be payloadLen]`.
pub const MUX_HEADER_BYTES: usize = 9;
/// Read/write slice granularity (64 KiB, matching TS `MUX_IO_CHUNK_BYTES`).
pub const MUX_IO_CHUNK_BYTES: usize = 64 * 1024;
/// Slow retransmit/keepalive poll cadence for `FipsTcpEndpoint::poll()` (`min_rto_ms` is 150 ms).
pub const FIPS_TCP_POLL_INTERVAL_MS: u64 = 50;

/// Legacy single-shot v1 request magic bytes (`0x48 0x01`).
pub const V1_MAGIC: [u8; 2] = [0x48, 0x01];
/// Legacy single-shot v1 request length (`48 01 <op> 00 + 32B hash`).
pub const V1_REQUEST_BYTES: usize = 36;

/// Blob service (port 39018) MuxStream v2 frame kinds.
pub const BLOB_KIND_GET: u8 = 1;
pub const BLOB_KIND_FOUND: u8 = 2;
pub const BLOB_KIND_MISSING: u8 = 3;
pub const BLOB_KIND_ERROR: u8 = 4;
pub const BLOB_KIND_CANCEL: u8 = 5;
pub const BLOB_KIND_CATALOG_REQ: u8 = 6;

pub const BLOB_GET_PAYLOAD_BYTES: usize = 33; // [u8 htl, 32-byte sha256]
pub const BLOB_MAX_HTL: u8 = 16;
pub const MAX_ERROR_BYTES: usize = 4096;
pub const MAX_SERVER_CONCURRENT_PER_CONN: usize = 64;

/// Recommended FIPS/TCP configuration for multiplexed streams (1 MiB send buffer, 64 KiB recv).
/// Keep high `max_connections_per_peer` so legacy v1 single-shot bursts in `TIME_WAIT` (30s)
/// never starve new streams from the same peer, and bound RTO backoff/retries for lossy
/// cellular and residential ISP links without SACK.
pub fn fips_tcp_config() -> TcpConfig {
    TcpConfig {
        send_buffer: 1024 * 1024,
        receive_buffer: u16::MAX as usize,
        max_connections: 1024,
        max_connections_per_peer: 256,
        initial_rto_ms: 400,
        min_rto_ms: 150,
        max_rto_ms: 2_500,
        max_retransmissions: 20,
        ..TcpConfig::default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamProtocol {
    V1SingleShot,
    V2Mux,
}

/// Auto-detect legacy v1 (`[0x48, 0x01]`) vs persistent MuxStream v2 from the first 2 bytes.
pub fn detect_stream_protocol(prefix: &[u8]) -> Option<StreamProtocol> {
    if prefix.len() < 2 {
        return None;
    }
    if prefix[0] == V1_MAGIC[0] && prefix[1] == V1_MAGIC[1] {
        Some(StreamProtocol::V1SingleShot)
    } else {
        Some(StreamProtocol::V2Mux)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MuxHeader {
    pub req_id: u32,
    pub kind: u8,
    pub payload_len: u32,
}

pub fn encode_mux_header(req_id: u32, kind: u8, payload_len: u32) -> [u8; MUX_HEADER_BYTES] {
    let mut header = [0u8; MUX_HEADER_BYTES];
    header[0..4].copy_from_slice(&req_id.to_be_bytes());
    header[4] = kind;
    header[5..9].copy_from_slice(&payload_len.to_be_bytes());
    header
}

pub fn decode_mux_header(header: &[u8]) -> Result<MuxHeader> {
    ensure!(header.len() >= MUX_HEADER_BYTES, "Truncated mux header");
    let req_id = u32::from_be_bytes(header[0..4].try_into().unwrap());
    let kind = header[4];
    let payload_len = u32::from_be_bytes(header[5..9].try_into().unwrap());
    Ok(MuxHeader {
        req_id,
        kind,
        payload_len,
    })
}

pub fn encode_mux_frame(req_id: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let payload_len = u32::try_from(payload.len()).expect("Mux payload exceeds u32");
    let header = encode_mux_header(req_id, kind, payload_len);
    let mut frame = Vec::with_capacity(MUX_HEADER_BYTES + payload.len());
    frame.extend_from_slice(&header);
    frame.extend_from_slice(payload);
    frame
}

/// Incremental byte buffer that decodes complete MuxStream frames without quadratic copies.
#[derive(Default)]
pub struct FrameReader {
    buf: Vec<u8>,
    pos: usize,
}

impl FrameReader {
    pub fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        }
        self.buf.extend_from_slice(bytes);
    }

    pub fn available(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    pub fn peek(&self) -> &[u8] {
        &self.buf[self.pos..]
    }

    pub fn take_exact(&mut self, len: usize) -> Option<Vec<u8>> {
        if self.available() < len {
            return None;
        }
        let out = self.buf[self.pos..self.pos + len].to_vec();
        self.pos += len;
        self.maybe_compact();
        Some(out)
    }

    pub fn next_frame(&mut self, max_payload: usize) -> Result<Option<(MuxHeader, Vec<u8>)>> {
        if self.available() < MUX_HEADER_BYTES {
            return Ok(None);
        }
        let header = decode_mux_header(self.peek())?;
        let payload_len = header.payload_len as usize;
        if payload_len > max_payload {
            bail!(
                "Mux frame payload {} exceeds limit {}",
                payload_len,
                max_payload
            );
        }
        let total = MUX_HEADER_BYTES
            .checked_add(payload_len)
            .ok_or_else(|| anyhow::anyhow!("Mux frame length overflow"))?;
        if self.available() < total {
            return Ok(None);
        }
        let start = self.pos + MUX_HEADER_BYTES;
        let payload = self.buf[start..start + payload_len].to_vec();
        self.pos += total;
        self.maybe_compact();
        Ok(Some((header, payload)))
    }

    fn maybe_compact(&mut self) {
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        } else if self.pos >= MUX_IO_CHUNK_BYTES {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
    }
}

struct QueuedFrame {
    req_id: Option<u32>,
    bytes: Vec<u8>,
    offset: usize,
    priority: bool,
    started: bool,
}

/// Outbound frame queue supporting priority frames (e.g. CANCEL) and cancellation of unstarted frames.
#[derive(Default)]
pub struct FrameWriteQueue {
    queue: VecDeque<QueuedFrame>,
}

impl FrameWriteQueue {
    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    pub fn len(&self) -> usize {
        self.queue.len()
    }

    pub fn push(&mut self, req_id: Option<u32>, bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        self.queue.push_back(QueuedFrame {
            req_id,
            bytes,
            offset: 0,
            priority: false,
            started: false,
        });
    }

    /// Insert a priority frame ahead of normal queued frames, but never splitting a started frame.
    pub fn push_priority(&mut self, req_id: Option<u32>, bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        let mut insert_at = 0;
        while insert_at < self.queue.len() {
            let item = &self.queue[insert_at];
            if item.started || item.priority {
                insert_at += 1;
            } else {
                break;
            }
        }
        self.queue.insert(
            insert_at,
            QueuedFrame {
                req_id,
                bytes,
                offset: 0,
                priority: true,
                started: false,
            },
        );
    }

    /// Remove any queued (not yet started on the wire) frames belonging to `req_id`.
    pub fn cancel_req(&mut self, req_id: u32) -> bool {
        let before = self.queue.len();
        self.queue
            .retain(|item| item.started || item.req_id != Some(req_id));
        self.queue.len() != before
    }

    /// Push as many 64 KiB slices into the FIPS/TCP send buffer as currently accepted.
    pub async fn flush_to_tcp(
        &mut self,
        tcp: &mut FipsTcpEndpoint,
        id: ConnectionId,
        now_ms: u64,
    ) -> Result<usize> {
        let mut total = 0usize;
        while let Some(front) = self.queue.front_mut() {
            let end = (front.offset + MUX_IO_CHUNK_BYTES).min(front.bytes.len());
            let written = tcp.write(id, &front.bytes[front.offset..end], now_ms).await?;
            if written == 0 {
                break;
            }
            front.started = true;
            front.offset += written;
            total += written;
            if front.offset == front.bytes.len() {
                self.queue.pop_front();
            }
        }
        Ok(total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_detects_v1_magic_vs_v2_mux_header() {
        assert_eq!(detect_stream_protocol(&[0x48]), None);
        assert_eq!(
            detect_stream_protocol(&[0x48, 0x01, 0x01, 0x00]),
            Some(StreamProtocol::V1SingleShot)
        );
        // v2 reqId=1 starts with 0x00, 0x00, 0x00, 0x01
        let v2 = encode_mux_header(1, BLOB_KIND_GET, 33);
        assert_eq!(detect_stream_protocol(&v2), Some(StreamProtocol::V2Mux));
        let v2_high = encode_mux_header(0x3fff_ffff, BLOB_KIND_CATALOG_REQ, 0);
        assert_eq!(
            detect_stream_protocol(&v2_high),
            Some(StreamProtocol::V2Mux)
        );
    }

    #[test]
    fn encodes_and_decodes_mux_frames_across_arbitrary_chunk_splits() {
        let f1 = encode_mux_frame(1, BLOB_KIND_CATALOG_REQ, &[]);
        let mut get_payload = vec![1u8];
        get_payload.extend_from_slice(&[0xab; 32]);
        let f2 = encode_mux_frame(2, BLOB_KIND_GET, &get_payload);
        let f3 = encode_mux_frame(2, BLOB_KIND_CANCEL, &[]);

        let mut wire = Vec::new();
        wire.extend_from_slice(&f1);
        wire.extend_from_slice(&f2);
        wire.extend_from_slice(&f3);

        let mut reader = FrameReader::default();
        let mut decoded = Vec::new();
        for chunk in wire.chunks(3) {
            reader.push(chunk);
            while let Some(frame) = reader.next_frame(1024).unwrap() {
                decoded.push(frame);
            }
        }
        assert_eq!(decoded.len(), 3);
        assert_eq!(
            decoded[0].0,
            MuxHeader {
                req_id: 1,
                kind: BLOB_KIND_CATALOG_REQ,
                payload_len: 0
            }
        );
        assert!(decoded[0].1.is_empty());
        assert_eq!(
            decoded[1].0,
            MuxHeader {
                req_id: 2,
                kind: BLOB_KIND_GET,
                payload_len: 33
            }
        );
        assert_eq!(decoded[1].1, get_payload);
        assert_eq!(
            decoded[2].0,
            MuxHeader {
                req_id: 2,
                kind: BLOB_KIND_CANCEL,
                payload_len: 0
            }
        );
    }

    #[test]
    fn write_queue_prioritizes_cancel_and_drops_unstarted_cancelled_frames() {
        let mut q = FrameWriteQueue::default();
        q.push(Some(1), vec![1; 10]);
        q.push(Some(2), vec![2; 10]);
        q.push(Some(3), vec![3; 10]);
        // Simulate frame 1 partially written on the wire
        q.queue[0].started = true;

        // Priority cancel jumps right behind started frame 1, ahead of unstarted frames 2 and 3
        q.push_priority(Some(99), vec![99; 9]);
        assert_eq!(q.queue[0].req_id, Some(1));
        assert_eq!(q.queue[1].req_id, Some(99));
        assert_eq!(q.queue[2].req_id, Some(2));
        assert_eq!(q.queue[3].req_id, Some(3));

        // Cancelling started req 1 must NOT split the frame on wire
        assert!(!q.cancel_req(1));
        assert_eq!(q.len(), 4);

        // Cancelling unstarted req 2 removes it immediately
        assert!(q.cancel_req(2));
        assert_eq!(q.len(), 3);
        assert_eq!(q.queue[2].req_id, Some(3));
    }

    #[test]
    fn fips_tcp_config_bounds_rto_and_retries_for_lossy_links() {
        let cfg = fips_tcp_config();
        assert_eq!(cfg.send_buffer, 1024 * 1024);
        assert_eq!(cfg.receive_buffer, u16::MAX as usize);
        assert_eq!(cfg.max_connections, 1024);
        assert_eq!(cfg.max_connections_per_peer, 256);
        assert_eq!(cfg.initial_rto_ms, 400);
        assert_eq!(cfg.min_rto_ms, 150);
        assert_eq!(cfg.max_rto_ms, 2_500);
        assert_eq!(cfg.max_retransmissions, 20);
    }
}
