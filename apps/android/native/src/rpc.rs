//! Atlas FIPS RPC protocol (port 39019) and HTTP/1.1 upstream proxy.
//! Matches `packages/fips/src/rpc.ts` and `apps/server/fips-hosting.ts` byte-for-byte.
use crate::{
    milliseconds,
    mux::{
        FIPS_TCP_POLL_INTERVAL_MS, FrameReader, FrameWriteQueue, MUX_IO_CHUNK_BYTES,
        encode_mux_frame, fips_tcp_config,
    },
    policy::hash,
};
use anyhow::{Context, Result, bail, ensure};
use fips_core::{FipsEndpoint, PeerIdentity};
use fips_tcp::State;
use fips_tcp_endpoint::FipsTcpEndpoint;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

pub const FIPS_RPC_PORT: u16 = 39019;
pub const FIPS_RPC_TIMEOUT: Duration = Duration::from_secs(10 * 60);
pub const RPC_MAX_REQUEST: usize = 2 * 1024 * 1024;
pub const RPC_MAX_JSON: usize = 64 * 1024 * 1024;
pub const RPC_MAX_BINARY: usize = 256 * 1024 * 1024;
pub const RPC_MAX_FRAME_RESPONSE: usize = 4 + RPC_MAX_REQUEST + RPC_MAX_BINARY;
pub const RPC_MAX_SERVER_ACTIVE: usize = 16;

pub const RPC_KIND_REQUEST: u8 = 1;
pub const RPC_KIND_RESPONSE_JSON: u8 = 2;
pub const RPC_KIND_RESPONSE_BYTES: u8 = 3;
pub const RPC_KIND_CANCEL: u8 = 5;

const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RpcRequest {
    pub root: String,
    pub path: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RpcResponseMeta {
    pub status: u16,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RpcResponseBody {
    Json(Vec<u8>),
    Bytes(Vec<u8>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RpcResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: RpcResponseBody,
}

impl RpcResponse {
    pub fn json_error(status: u16, message: impl Into<String>) -> Self {
        let bytes = serde_json::to_vec(&json!({ "error": message.into() })).unwrap_or_default();
        Self {
            status,
            headers: BTreeMap::new(),
            body: RpcResponseBody::Json(bytes),
        }
    }

    pub fn json_value(&self) -> Result<Value> {
        match &self.body {
            RpcResponseBody::Json(bytes) => Ok(serde_json::from_slice(bytes)?),
            RpcResponseBody::Bytes(_) => bail!("RPC response is binary, not JSON"),
        }
    }
}

/// Exact match to `packages/fips/src/rpc.ts` path grammar:
/// `^/?(?:members/m[0-9]{1,3}/)?[a-z][a-z0-9_.-]{0,100}$` (plus no `..`).
pub fn is_valid_rpc_path(raw: &str) -> bool {
    let path = raw.strip_prefix('/').unwrap_or(raw);
    if path.contains("..") {
        return false;
    }
    let rest = if let Some(after_members) = path.strip_prefix("members/m") {
        let Some((digits, tail)) = after_members.split_once('/') else {
            return false;
        };
        if !(1..=3).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        tail
    } else {
        path
    };
    let bytes = rest.as_bytes();
    if bytes.is_empty() || bytes.len() > 101 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..].iter().all(|b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
    })
}

pub fn validate_rpc_request(req: RpcRequest) -> Result<RpcRequest> {
    if hash(&req.root).is_err()
        || !matches!(req.method.as_str(), "GET" | "POST")
        || !is_valid_rpc_path(&req.path)
    {
        bail!("Invalid Atlas FIPS operation request");
    }
    let normalized_path = req.path.strip_prefix('/').unwrap_or(&req.path).to_owned();
    Ok(RpcRequest {
        root: req.root,
        path: normalized_path,
        method: req.method,
        body: req.body,
    })
}

fn is_valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

pub fn sanitize_headers(raw: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in raw {
        if !is_valid_header_name(k)
            || is_hop_by_hop_header(k)
            || v.len() > 4096
            || v.contains('\r')
            || v.contains('\n')
        {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

/// Encode an `RpcResponse` into `(frame_kind, payload)` matching `packages/fips/src/rpc.ts`.
pub fn encode_rpc_response_payload(resp: &RpcResponse) -> Result<(u8, Vec<u8>)> {
    let (status, headers, kind, body_bytes): (u16, BTreeMap<String, String>, u8, Vec<u8>) =
        match &resp.body {
            RpcResponseBody::Json(bytes) => {
                if bytes.len() > RPC_MAX_JSON {
                    let err = serde_json::to_vec(&json!({
                        "error": "Operation response exceeds the FIPS transfer limit; narrow the selection"
                    }))?;
                    (413, BTreeMap::new(), RPC_KIND_RESPONSE_JSON, err)
                } else {
                    (
                        resp.status,
                        sanitize_headers(&resp.headers),
                        RPC_KIND_RESPONSE_JSON,
                        bytes.clone(),
                    )
                }
            }
            RpcResponseBody::Bytes(bytes) => {
                if bytes.len() > RPC_MAX_BINARY {
                    let err = serde_json::to_vec(&json!({
                        "error": "Operation response exceeds the FIPS transfer limit; narrow the selection"
                    }))?;
                    (413, BTreeMap::new(), RPC_KIND_RESPONSE_JSON, err)
                } else {
                    (
                        resp.status,
                        sanitize_headers(&resp.headers),
                        RPC_KIND_RESPONSE_BYTES,
                        bytes.clone(),
                    )
                }
            }
        };
    ensure!(
        (200..=599).contains(&status),
        "Invalid Atlas FIPS response status"
    );
    let meta_bytes = serde_json::to_vec(&RpcResponseMeta { status, headers })?;
    ensure!(
        !meta_bytes.is_empty() && meta_bytes.len() <= RPC_MAX_REQUEST,
        "Atlas FIPS frame exceeds its size limit"
    );
    let meta_len = u32::try_from(meta_bytes.len()).context("Meta length overflow")?;
    let mut payload = Vec::with_capacity(4 + meta_bytes.len() + body_bytes.len());
    payload.extend_from_slice(&meta_len.to_be_bytes());
    payload.extend_from_slice(&meta_bytes);
    payload.extend_from_slice(&body_bytes);
    Ok((kind, payload))
}

/// Decode a port 39019 response frame payload matching `packages/fips/src/rpc.ts`.
pub fn decode_rpc_response_payload(kind: u8, payload: &[u8]) -> Result<RpcResponse> {
    ensure!(payload.len() >= 4, "Invalid Atlas FIPS response");
    let meta_len = u32::from_be_bytes(payload[0..4].try_into().unwrap()) as usize;
    ensure!(
        meta_len > 0 && meta_len <= RPC_MAX_REQUEST && 4 + meta_len <= payload.len(),
        "Invalid Atlas FIPS response"
    );
    let meta_str = std::str::from_utf8(&payload[4..4 + meta_len])
        .context("Invalid UTF-8 in Atlas FIPS response metadata")?;
    let meta: RpcResponseMeta =
        serde_json::from_str(meta_str).context("Invalid Atlas FIPS response metadata")?;
    ensure!(
        (200..=599).contains(&meta.status),
        "Invalid Atlas FIPS response status"
    );
    for (k, v) in &meta.headers {
        ensure!(
            is_valid_header_name(k) && v.len() <= 4096 && !v.contains('\r') && !v.contains('\n'),
            "Invalid FIPS response header"
        );
    }
    let body_slice = &payload[4 + meta_len..];
    match kind {
        RPC_KIND_RESPONSE_JSON => {
            ensure!(
                body_slice.len() <= RPC_MAX_JSON,
                "Atlas FIPS frame exceeds its size limit"
            );
            let _ = std::str::from_utf8(body_slice).context("Invalid UTF-8 JSON body")?;
            let _: Value = serde_json::from_slice(body_slice)
                .context("Invalid JSON in Atlas FIPS response body")?;
            Ok(RpcResponse {
                status: meta.status,
                headers: meta.headers,
                body: RpcResponseBody::Json(body_slice.to_vec()),
            })
        }
        RPC_KIND_RESPONSE_BYTES => {
            ensure!(
                body_slice.len() <= RPC_MAX_BINARY,
                "Atlas FIPS frame exceeds its size limit"
            );
            Ok(RpcResponse {
                status: meta.status,
                headers: meta.headers,
                body: RpcResponseBody::Bytes(body_slice.to_vec()),
            })
        }
        _ => bail!("Invalid Atlas FIPS response kind {kind}"),
    }
}

/// Validated HTTP upstream target (e.g. `http://127.0.0.1:3100`) for proxying Atlas map operations.
#[derive(Clone, Debug)]
pub struct RpcUpstream {
    connect_addr: String,
    host_header: String,
    base_path: String,
}

impl RpcUpstream {
    pub fn parse(url: &str) -> Result<Self> {
        let trimmed = url.trim();
        let rest = trimmed
            .strip_prefix("http://")
            .context("--rpc-upstream must start with http://")?;
        ensure!(
            !rest.contains('@') && !rest.contains('?') && !rest.contains('#'),
            "--rpc-upstream must not contain credentials, query, or fragment"
        );
        let (authority, path_part) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        ensure!(!authority.is_empty(), "--rpc-upstream missing host");
        let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
            let (ipv6, tail) = after_open
                .split_once(']')
                .context("Invalid IPv6 host in --rpc-upstream")?;
            let port = if let Some(p) = tail.strip_prefix(':') {
                p.parse::<u16>().context("Invalid port in --rpc-upstream")?
            } else {
                ensure!(tail.is_empty(), "Invalid authority in --rpc-upstream");
                80
            };
            (format!("[{ipv6}]"), port)
        } else if let Some((h, p)) = authority.rsplit_once(':') {
            let port = p.parse::<u16>().context("Invalid port in --rpc-upstream")?;
            (h.to_owned(), port)
        } else {
            (authority.to_owned(), 80)
        };
        ensure!(
            !host.is_empty() && port != 0,
            "Invalid host or port in --rpc-upstream"
        );
        let base_path = path_part.trim_end_matches('/').to_owned();
        let connect_addr = format!("{host}:{port}");
        let host_header = if port == 80 {
            host
        } else {
            format!("{host}:{port}")
        };
        Ok(Self {
            connect_addr,
            host_header,
            base_path,
        })
    }

    pub fn map_operation_path(&self, map_id: &str, op_path: &str) -> String {
        let clean_op = op_path.strip_prefix('/').unwrap_or(op_path);
        format!("{}/maps/{}/api/{}", self.base_path, map_id, clean_op)
    }

    /// Forward an already-validated and access-checked RPC request to the Atlas HTTP server.
    pub async fn proxy(&self, map_id: &str, req: &RpcRequest) -> Result<RpcResponse> {
        let target_path = self.map_operation_path(map_id, &req.path);
        let body_bytes = if req.method == "POST" {
            match &req.body {
                Some(v) => serde_json::to_vec(v)?,
                None => Vec::new(),
            }
        } else {
            Vec::new()
        };

        let mut stream = TcpStream::connect(&self.connect_addr)
            .await
            .with_context(|| format!("Connect to RPC upstream {}", self.connect_addr))?;

        let mut head = format!(
            "{} {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json, application/octet-stream, */*\r\nConnection: close\r\n",
            req.method, target_path, self.host_header
        );
        if req.method == "POST" {
            head.push_str("Content-Type: application/json\r\n");
            head.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
        }
        head.push_str("\r\n");

        stream.write_all(head.as_bytes()).await?;
        if !body_bytes.is_empty() {
            stream.write_all(&body_bytes).await?;
        }
        stream.flush().await?;

        read_http_response(&mut stream).await
    }
}

async fn read_http_response(stream: &mut TcpStream) -> Result<RpcResponse> {
    let mut raw = Vec::with_capacity(4096);
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        if let Some(pos) = find_header_end(&raw) {
            break pos;
        }
        ensure!(
            raw.len() <= MAX_HTTP_HEADER_BYTES,
            "Upstream HTTP headers too large"
        );
        let n = stream.read(&mut tmp).await?;
        ensure!(n > 0, "Upstream closed connection before response headers");
        raw.extend_from_slice(&tmp[..n]);
    };

    let header_bytes = &raw[..header_end];
    let body_prefix = raw[header_end + 4..].to_vec();
    let header_text =
        std::str::from_utf8(header_bytes).context("Non-UTF-8 upstream HTTP headers")?;
    let mut lines = header_text.split("\r\n");
    let status_line = lines.next().context("Missing HTTP status line")?;
    let mut parts = status_line.split_whitespace();
    let http_ver = parts.next().context("Missing HTTP version")?;
    ensure!(
        http_ver.starts_with("HTTP/1."),
        "Unsupported upstream HTTP version: {http_ver}"
    );
    let status: u16 = parts
        .next()
        .context("Missing HTTP status code")?
        .parse()
        .context("Invalid HTTP status code")?;
    ensure!(
        (200..=599).contains(&status),
        "Unsupported upstream HTTP status: {status}"
    );

    let mut headers = BTreeMap::new();
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut content_type = String::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            continue;
        };
        let key_lower = name.trim().to_ascii_lowercase();
        let val_trimmed = val.trim().to_owned();
        if key_lower == "content-length" {
            if let Ok(len) = val_trimmed.parse::<usize>() {
                content_length = Some(len);
            }
        } else if key_lower == "transfer-encoding"
            && val_trimmed.to_ascii_lowercase().contains("chunked")
        {
            chunked = true;
        } else if key_lower == "content-type" {
            content_type = val_trimmed.clone();
        }
        headers.insert(key_lower, val_trimmed);
    }

    let max_body = RPC_MAX_BINARY + 1;
    let body = if chunked {
        read_chunked_body(stream, body_prefix, max_body).await?
    } else if let Some(len) = content_length {
        if len > max_body {
            // Avoid OOM on huge upstream responses; let encoder return 413 cleanly.
            return Ok(RpcResponse::json_error(
                413,
                "Operation response exceeds the FIPS transfer limit; narrow the selection",
            ));
        }
        let mut buf = Vec::with_capacity(len);
        let take = body_prefix.len().min(len);
        buf.extend_from_slice(&body_prefix[..take]);
        if buf.len() < len {
            let need = len - buf.len();
            let old_len = buf.len();
            buf.resize(len, 0);
            stream
                .read_exact(&mut buf[old_len..old_len + need])
                .await
                .context("Upstream closed before Content-Length bytes arrived")?;
        }
        buf
    } else {
        let mut buf = body_prefix;
        loop {
            if buf.len() > max_body {
                return Ok(RpcResponse::json_error(
                    413,
                    "Operation response exceeds the FIPS transfer limit; narrow the selection",
                ));
            }
            let n = stream.read(&mut tmp).await?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        buf
    };

    let clean_headers = sanitize_headers(&headers);
    let is_json = content_type.to_ascii_lowercase().contains("application/json");
    if is_json {
        if serde_json::from_slice::<Value>(&body).is_ok() {
            Ok(RpcResponse {
                status,
                headers: clean_headers,
                body: RpcResponseBody::Json(body),
            })
        } else {
            Ok(RpcResponse::json_error(
                502,
                "Upstream returned invalid JSON body",
            ))
        }
    } else {
        Ok(RpcResponse {
            status,
            headers: clean_headers,
            body: RpcResponseBody::Bytes(body),
        })
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    mut buf: Vec<u8>,
    max_body: usize,
) -> Result<Vec<u8>> {
    let mut pos = 0usize;
    let mut out = Vec::new();
    let mut tmp = [0u8; 8192];

    loop {
        // Read chunk-size line ending with \r\n
        let line_end = loop {
            if let Some(rel) = buf[pos..].windows(2).position(|w| w == b"\r\n") {
                break pos + rel;
            }
            if pos >= 65536 {
                buf.drain(..pos);
                pos = 0;
            }
            let n = stream.read(&mut tmp).await?;
            ensure!(n > 0, "Unexpected EOF reading chunk size");
            buf.extend_from_slice(&tmp[..n]);
        };
        let size_line = std::str::from_utf8(&buf[pos..line_end])
            .context("Invalid chunk size line")?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_len = usize::from_str_radix(size_line, 16)
            .with_context(|| format!("Invalid hex chunk size: {size_line}"))?;
        pos = line_end + 2;
        if chunk_len == 0 {
            break;
        }
        ensure!(
            out.len().saturating_add(chunk_len) <= max_body,
            "Chunked upstream response exceeds limit"
        );
        while buf.len() - pos < chunk_len + 2 {
            if pos >= 65536 {
                buf.drain(..pos);
                pos = 0;
            }
            let n = stream.read(&mut tmp).await?;
            ensure!(n > 0, "Unexpected EOF reading chunk payload");
            buf.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&buf[pos..pos + chunk_len]);
        ensure!(
            &buf[pos + chunk_len..pos + chunk_len + 2] == b"\r\n",
            "Malformed chunk terminator"
        );
        pos += chunk_len + 2;
    }
    Ok(out)
}

/// Persistent multiplexed FIPS RPC client over port 39019 (reuses one FSP registration & stream).
pub struct FipsRpcClient {
    tcp: FipsTcpEndpoint,
    id: fips_tcp::ConnectionId,
    start: Instant,
    next_req_id: u32,
    reader: FrameReader,
    write_queue: FrameWriteQueue,
}

impl FipsRpcClient {
    pub async fn open(
        endpoint: Arc<FipsEndpoint>,
        peer: PeerIdentity,
        timeout: Duration,
    ) -> Result<Self> {
        let mut tcp = FipsTcpEndpoint::bind(endpoint, FIPS_RPC_PORT, fips_tcp_config(), 0x41525043)
            .await
            .context("Bind FIPS RPC client port 39019")?;
        let start = Instant::now();
        let id = tcp
            .connect(peer, milliseconds(start))
            .await
            .context("Open FIPS RPC stream")?;
        let mut poll_tick =
            tokio::time::interval(Duration::from_millis(FIPS_TCP_POLL_INTERVAL_MS));
        poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let connected = tokio::time::timeout(timeout, async {
            loop {
                match tcp.state(id) {
                    Some(State::Established) => return Ok(()),
                    Some(State::SynSent) | Some(State::SynReceived) => {}
                    other => bail!("FIPS RPC stream closed during handshake ({other:?})"),
                }
                tokio::select! {
                    res = tcp.receive(milliseconds(start)) => {
                        res.context("Receive FIPS RPC handshake")?;
                    }
                    _ = poll_tick.tick() => {
                        tcp.poll(milliseconds(start)).await.context("Poll FIPS RPC handshake")?;
                    }
                }
            }
        })
        .await
        .context("FIPS RPC handshake timed out")?;
        if let Err(err) = connected {
            let _ = tcp.abort(id).await;
            return Err(err);
        }

        Ok(Self {
            tcp,
            id,
            start,
            next_req_id: 1,
            reader: FrameReader::default(),
            write_queue: FrameWriteQueue::default(),
        })
    }

    pub fn alloc_req_id(&mut self) -> u32 {
        let id = self.next_req_id;
        self.next_req_id = if id >= 0x3fff_fffe { 1 } else { id + 1 };
        id
    }

    pub async fn request(&mut self, request: RpcRequest, timeout: Duration) -> Result<RpcResponse> {
        let valid = validate_rpc_request(request)?;
        let encoded_req = serde_json::to_vec(&valid)?;
        ensure!(
            encoded_req.len() <= RPC_MAX_REQUEST,
            "FIPS operation request is too large"
        );
        let req_id = self.alloc_req_id();
        self.write_queue.push(
            Some(req_id),
            encode_mux_frame(req_id, RPC_KIND_REQUEST, &encoded_req),
        );
        self.wait_response(req_id, timeout).await
    }

    /// Send raw unvalidated frame bytes (useful for protocol conformance tests).
    pub fn queue_raw_frame(&mut self, req_id: u32, kind: u8, payload: &[u8]) {
        self.write_queue
            .push(Some(req_id), encode_mux_frame(req_id, kind, payload));
    }

    pub async fn wait_response(&mut self, req_id: u32, timeout: Duration) -> Result<RpcResponse> {
        let mut poll_tick =
            tokio::time::interval(Duration::from_millis(FIPS_TCP_POLL_INTERVAL_MS));
        poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        tokio::time::timeout(timeout, async {
            loop {
                let now_ms = milliseconds(self.start);
                self.write_queue
                    .flush_to_tcp(&mut self.tcp, self.id, now_ms)
                    .await?;
                loop {
                    let chunk = self.tcp.read(self.id, MUX_IO_CHUNK_BYTES, now_ms).await?;
                    if chunk.is_empty() {
                        break;
                    }
                    self.reader.push(&chunk);
                }
                while let Some((hdr, payload)) = self.reader.next_frame(RPC_MAX_FRAME_RESPONSE)? {
                    if hdr.req_id == req_id {
                        return decode_rpc_response_payload(hdr.kind, &payload);
                    }
                }
                if self.tcp.is_read_closed(self.id) {
                    bail!("FIPS RPC peer closed stream before response");
                }
                tokio::select! {
                    res = self.tcp.receive(milliseconds(self.start)) => {
                        res.context("Receive FIPS RPC stream")?;
                    }
                    _ = poll_tick.tick() => {
                        self.tcp.poll(milliseconds(self.start)).await.context("Poll FIPS RPC stream")?;
                    }
                }
            }
        })
        .await
        .context("FIPS RPC request timed out")?
    }

    pub async fn close(mut self) {
        let _ = self.tcp.close(self.id, milliseconds(self.start)).await;
    }
}

/// Perform a single FIPS RPC call on port 39019 using an already-connected `FipsEndpoint`.
pub async fn call_rpc(
    endpoint: Arc<FipsEndpoint>,
    peer: PeerIdentity,
    request: RpcRequest,
    timeout: Duration,
) -> Result<RpcResponse> {
    let mut client = FipsRpcClient::open(endpoint, peer, timeout).await?;
    let outcome = client.request(request, timeout).await;
    client.close().await;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn validates_rpc_requests_matching_ts_contract() {
        let root = "ab".repeat(32);
        for ok_path in [
            "capabilities",
            "/capabilities",
            "search",
            "reverse",
            "route",
            "isochrone",
            "matrix",
            "peak",
            "features",
            "boundary_search",
            "boundary_lookup",
            "object_search",
            "object_get",
            "object_members",
            "scene_find",
            "scene_sketch",
            "chat_tools",
            "members/m0/search",
            "/members/m12/route",
        ] {
            let v = validate_rpc_request(RpcRequest {
                root: root.clone(),
                path: ok_path.into(),
                method: "POST".into(),
                body: Some(json!({"input":{}})),
            })
            .unwrap_or_else(|e| panic!("Expected path {ok_path} valid: {e}"));
            assert!(!v.path.starts_with('/'));
        }

        for bad_path in [
            "",
            "../admin/fips",
            "admin/fips",
            "members/m1234/search",
            "members/x0/search",
            "Search",
            "search?q=1",
            "a/b",
            "foo..bar",
        ] {
            assert!(
                validate_rpc_request(RpcRequest {
                    root: root.clone(),
                    path: bad_path.into(),
                    method: "GET".into(),
                    body: None,
                })
                .is_err(),
                "Expected path {bad_path} rejected"
            );
        }

        assert!(
            validate_rpc_request(RpcRequest {
                root: "not-a-hash".into(),
                path: "search".into(),
                method: "POST".into(),
                body: None,
            })
            .is_err()
        );
        assert!(
            validate_rpc_request(RpcRequest {
                root,
                path: "search".into(),
                method: "DELETE".into(),
                body: None,
            })
            .is_err()
        );
    }

    #[test]
    fn round_trips_json_and_binary_rpc_response_payloads() {
        let mut headers = BTreeMap::new();
        headers.insert("x-atlas-snapshot".into(), "snap1".into());
        headers.insert("transfer-encoding".into(), "chunked".into()); // stripped hop-by-hop

        let json_resp = RpcResponse {
            status: 200,
            headers: headers.clone(),
            body: RpcResponseBody::Json(br#"{"ok":true,"count":2}"#.to_vec()),
        };
        let (kind, payload) = encode_rpc_response_payload(&json_resp).unwrap();
        assert_eq!(kind, RPC_KIND_RESPONSE_JSON);
        let decoded = decode_rpc_response_payload(kind, &payload).unwrap();
        assert_eq!(decoded.status, 200);
        assert_eq!(decoded.headers.get("x-atlas-snapshot").map(String::as_str), Some("snap1"));
        assert!(!decoded.headers.contains_key("transfer-encoding"));
        assert_eq!(decoded.json_value().unwrap(), json!({"ok": true, "count": 2}));

        let bin_resp = RpcResponse {
            status: 200,
            headers,
            body: RpcResponseBody::Bytes(vec![0, 1, 2, 255]),
        };
        let (kind, payload) = encode_rpc_response_payload(&bin_resp).unwrap();
        assert_eq!(kind, RPC_KIND_RESPONSE_BYTES);
        let decoded = decode_rpc_response_payload(kind, &payload).unwrap();
        assert_eq!(decoded.body, RpcResponseBody::Bytes(vec![0, 1, 2, 255]));
    }

    #[tokio::test]
    async fn proxies_json_chunked_and_binary_responses_from_http_upstream() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for idx in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = vec![0u8; 4096];
                let n = sock.read(&mut req_buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&req_buf[..n]);
                if idx == 0 {
                    assert!(req_str.starts_with(
                        "POST /maps/12345678-1234-1234-1234-123456789abc/api/search HTTP/1.1"
                    ));
                    assert!(req_str.contains(r#"{"input":{"query":"Wien"}}"#));
                    let body = r#"{"result":[{"name":"Wien"}]}"#;
                    let part1 = &body[..10];
                    let part2 = &body[10..];
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nX-Atlas-Snapshot: snap-1\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                        part1.len(),
                        part1,
                        part2.len(),
                        part2
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    assert!(req_str.starts_with(
                        "GET /maps/12345678-1234-1234-1234-123456789abc/api/extract HTTP/1.1"
                    ));
                    let raw = b"ATLAS001\x00\x01\x02";
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\n\r\n",
                        raw.len()
                    );
                    sock.write_all(head.as_bytes()).await.unwrap();
                    sock.write_all(raw).await.unwrap();
                }
            }
        });

        let upstream = RpcUpstream::parse(&format!("http://{addr}")).unwrap();
        let res1 = upstream
            .proxy(
                "12345678-1234-1234-1234-123456789abc",
                &RpcRequest {
                    root: "00".repeat(32),
                    path: "search".into(),
                    method: "POST".into(),
                    body: Some(json!({"input": {"query": "Wien"}})),
                },
            )
            .await
            .unwrap();
        assert_eq!(res1.status, 200);
        assert_eq!(
            res1.headers.get("x-atlas-snapshot").map(String::as_str),
            Some("snap-1")
        );
        assert_eq!(
            res1.json_value().unwrap(),
            json!({"result": [{"name": "Wien"}]})
        );

        let res2 = upstream
            .proxy(
                "12345678-1234-1234-1234-123456789abc",
                &RpcRequest {
                    root: "00".repeat(32),
                    path: "extract".into(),
                    method: "GET".into(),
                    body: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(res2.status, 200);
        assert_eq!(
            res2.body,
            RpcResponseBody::Bytes(b"ATLAS001\x00\x01\x02".to_vec())
        );

        server.await.unwrap();
    }
}
