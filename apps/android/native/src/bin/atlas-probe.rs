//! CLI acceptance & benchmark probe for native FIPS v1, MuxStream v2 (port 39018), and RPC (port 39019).
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use soy_fips_demo::{
    atlas::{Link, Settings},
    policy::{Policy, now},
    rpc::{RpcRequest, RpcResponseBody, call_rpc},
};
use std::{
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

struct Cli {
    settings: Settings,
    map_index: usize,
    v1: bool,
    v2: bool,
    bench: bool,
    count: usize,
    concurrency: usize,
    rpc_path: Option<String>,
    rpc_method: Option<String>,
    rpc_body: Option<Value>,
    rpc_root: Option<String>,
}

fn parse_cli() -> Result<Cli> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        bail!(
            "Usage: atlas-probe '<connection JSON>' [mapIndex] [--v1] [--v2] [--bench] [--count N] [--concurrency C] [--rpc <op>] [--method GET|POST] [--body '<JSON>'] [--root <64-hex>]"
        );
    }
    let settings: Settings = serde_json::from_str(&args[0])
        .context("First argument must be valid connection JSON")?;
    let mut map_index = 0usize;
    let mut v1 = false;
    let mut v2 = false;
    let mut bench = false;
    let mut count = 16usize;
    let mut concurrency = 12usize;
    let mut rpc_path = None;
    let mut rpc_method = None;
    let mut rpc_body = None;
    let mut rpc_root = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--v1" => v1 = true,
            "--v2" => v2 = true,
            "--bench" => bench = true,
            "--map" => {
                i += 1;
                map_index = args.get(i).context("--map needs an index")?.parse()?;
            }
            "--count" => {
                i += 1;
                count = args.get(i).context("--count needs a number")?.parse()?;
                ensure!(count >= 1 && count <= 256, "--count must be 1..=256");
            }
            "--concurrency" => {
                i += 1;
                concurrency = args
                    .get(i)
                    .context("--concurrency needs a number")?
                    .parse()?;
                ensure!(
                    (1..=64).contains(&concurrency),
                    "--concurrency must be 1..=64"
                );
            }
            "--rpc" => {
                i += 1;
                rpc_path = Some(args.get(i).context("--rpc needs an operation path")?.clone());
            }
            "--method" => {
                i += 1;
                rpc_method = Some(
                    args.get(i)
                        .context("--method needs GET or POST")?
                        .to_ascii_uppercase(),
                );
            }
            "--body" => {
                i += 1;
                let raw = args.get(i).context("--body needs JSON")?;
                rpc_body = Some(serde_json::from_str(raw).context("Invalid --body JSON")?);
            }
            "--root" => {
                i += 1;
                rpc_root = Some(args.get(i).context("--root needs 64-hex hash")?.clone());
            }
            positional if !positional.starts_with('-') && i == 1 => {
                map_index = positional.parse().context("Invalid map index")?;
            }
            other => bail!("Unknown flag: {other}"),
        }
        i += 1;
    }

    if !v1 && !v2 && !bench && rpc_path.is_none() {
        v1 = true;
    }
    Ok(Cli {
        settings,
        map_index,
        v1,
        v2,
        bench,
        count,
        concurrency,
        rpc_path,
        rpc_method,
        rpc_body,
        rpc_root,
    })
}

#[derive(serde::Deserialize)]
struct MerkleNode {
    l: Vec<MerkleChild>,
}
#[derive(serde::Deserialize)]
struct MerkleChild {
    #[serde(with = "serde_bytes")]
    h: Vec<u8>,
}

fn collect_child_hashes(bytes: &[u8]) -> Option<Vec<String>> {
    let node: MerkleNode = rmp_serde::from_slice(bytes).ok()?;
    if node.l.is_empty() {
        return None;
    }
    Some(node.l.iter().map(|c| hex::encode(&c.h)).collect())
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = parse_cli()?;
    let cancel = AtomicBool::new(false);
    let mut link = Link::open(&cli.settings, &cancel, &mut |e| println!("{e}")).await?;

    let result = async {
        // Discover catalog using v2 if requested (or v1 otherwise) so we have offers, root, snapshot.
        let mut policy: Option<Policy> = None;

        if cli.v1 || cli.bench {
            let t0 = Instant::now();
            let mut p = link.discover(&cli.settings, &cancel, &mut |_| {}).await?;
            let cat_ms = t0.elapsed().as_millis() as u64;
            ensure!(cli.map_index < p.offers.len(), "Map index out of range");
            let offer = p.offers[cli.map_index].clone();
            let root = offer["hashtree"]["root"].as_str().unwrap().to_owned();
            println!(
                "{}",
                json!({
                    "stage": "catalog-v1",
                    "maps": p.offers.len(),
                    "selected": offer["manifest"]["name"],
                    "root": root,
                    "elapsed_ms": cat_ms
                })
            );
            ensure!(
                p.check(&root, &root, now()).is_err(),
                "Resource allowed before user grant"
            );
            p.select(&root, now())?;
            ensure!(
                p.check(&root, &"00".repeat(32), now()).is_err(),
                "Unrelated blob was authorized"
            );

            // Walk down Merkle tree to first leaf blob and collect child hashes for benchmarking.
            let mut hash = root.clone();
            let mut bench_hashes: Vec<String> = Vec::new();
            let walk_start = Instant::now();
            loop {
                p.check(&root, &hash, now())?;
                let bytes = link.get(&hash, &cancel, &mut |_| {}).await?;
                p.accept(&root, &hash, &bytes, now())?;
                if let Some(children) = collect_child_hashes(&bytes) {
                    if bench_hashes.len() < cli.count {
                        for c in &children {
                            if bench_hashes.len() < cli.count {
                                bench_hashes.push(c.clone());
                            }
                        }
                    }
                    hash = children[0].clone();
                } else {
                    println!(
                        "{}",
                        json!({
                            "stage": "atlas-header-v1",
                            "carrier": cli.settings.transport,
                            "bytes": link.bytes,
                            "blobs": link.blobs,
                            "root": root,
                            "elapsed_ms": walk_start.elapsed().as_millis() as u64,
                            "headerHex": hex::encode(&bytes[..bytes.len().min(32)])
                        })
                    );
                    break;
                }
            }
            if bench_hashes.is_empty() {
                bench_hashes.push(root.clone());
            }
            let base_len = bench_hashes.len();
            while bench_hashes.len() < cli.count {
                let next = bench_hashes[bench_hashes.len() % base_len].clone();
                bench_hashes.push(next);
            }

            let bytes_before = link.bytes;
            let t_v1 = Instant::now();
            for h in &bench_hashes {
                let data = link.get(h, &cancel, &mut |_| {}).await?;
                p.accept(&root, h, &data, now())?;
            }
            let v1_ms = t_v1.elapsed().as_millis() as u64;
            let v1_bytes = link.bytes - bytes_before;
            println!(
                "{}",
                json!({
                    "stage": "repeated-reads-v1",
                    "count": bench_hashes.len(),
                    "bytes": v1_bytes,
                    "elapsed_ms": v1_ms,
                    "kib_per_s": if v1_ms > 0 { (v1_bytes as f64 / 1024.0) / (v1_ms as f64 / 1000.0) } else { 0.0 }
                })
            );

            if cli.bench {
                let bytes_before_v2 = link.bytes;
                let t_v2_open = Instant::now();
                let mut v2 = link.open_v2_session(&cancel).await?;
                let v2_connect_ms = t_v2_open.elapsed().as_millis() as u64;
                let t_v2 = Instant::now();
                let batch = v2
                    .get_batch(&bench_hashes, cli.concurrency, &cancel)
                    .await?;
                let v2_ms = t_v2.elapsed().as_millis() as u64;
                v2.close().await;
                for (h, data) in bench_hashes.iter().zip(batch.iter()) {
                    p.accept(&root, h, data, now())?;
                }
                let v2_bytes = link.bytes - bytes_before_v2;
                println!(
                    "{}",
                    json!({
                        "stage": "benchmark-v1-vs-v2",
                        "count": bench_hashes.len(),
                        "concurrency": cli.concurrency,
                        "bytes": v2_bytes,
                        "v1_ms": v1_ms,
                        "v2_connect_ms": v2_connect_ms,
                        "v2_ms": v2_ms,
                        "speedup": if v2_ms > 0 { (v1_ms as f64 / v2_ms as f64 * 100.0).round() / 100.0 } else { 0.0 },
                        "v1_kib_per_s": if v1_ms > 0 { ((v1_bytes as f64 / 1024.0) / (v1_ms as f64 / 1000.0) * 10.0).round() / 10.0 } else { 0.0 },
                        "v2_kib_per_s": if v2_ms > 0 { ((v2_bytes as f64 / 1024.0) / (v2_ms as f64 / 1000.0) * 10.0).round() / 10.0 } else { 0.0 }
                    })
                );
            }
            policy = Some(p);
        }

        if cli.v2 {
            let t_open = Instant::now();
            let mut v2 = link.open_v2_session(&cancel).await?;
            let connect_ms = t_open.elapsed().as_millis() as u64;

            let t_cat = Instant::now();
            let cat_bytes = v2.catalog(&cancel).await?;
            let cat_ms = t_cat.elapsed().as_millis() as u64;
            let mut p = Policy::discover(
                &cat_bytes,
                &cli.settings.trusted_publisher()?,
                &cli.settings.peer,
                now(),
            )?;
            ensure!(cli.map_index < p.offers.len(), "Map index out of range");
            let offer = p.offers[cli.map_index].clone();
            let root = offer["hashtree"]["root"].as_str().unwrap().to_owned();
            println!(
                "{}",
                json!({
                    "stage": "catalog-v2",
                    "connect_ms": connect_ms,
                    "elapsed_ms": cat_ms,
                    "maps": p.offers.len(),
                    "selected": offer["manifest"]["name"],
                    "root": root,
                    "allMaps": p.offers.iter().map(|o| json!({
                        "id": o["id"],
                        "name": o["manifest"]["name"],
                        "root": o["hashtree"]["root"],
                        "bytes": o["bytes"]
                    })).collect::<Vec<_>>()
                })
            );
            p.select(&root, now())?;

            // Walk Merkle tree over the same persistent v2 stream
            let mut hash = root.clone();
            let mut sample_hashes = Vec::new();
            let walk_start = Instant::now();
            loop {
                p.check(&root, &hash, now())?;
                let batch = v2.get_batch(std::slice::from_ref(&hash), 1, &cancel).await?;
                let bytes = &batch[0];
                p.accept(&root, &hash, bytes, now())?;
                if let Some(children) = collect_child_hashes(bytes) {
                    if sample_hashes.len() < cli.count {
                        for c in &children {
                            if sample_hashes.len() < cli.count {
                                sample_hashes.push(c.clone());
                            }
                        }
                    }
                    hash = children[0].clone();
                } else {
                    println!(
                        "{}",
                        json!({
                            "stage": "atlas-header-v2",
                            "root": root,
                            "elapsed_ms": walk_start.elapsed().as_millis() as u64,
                            "headerHex": hex::encode(&bytes[..bytes.len().min(32)])
                        })
                    );
                    break;
                }
            }
            if sample_hashes.is_empty() {
                sample_hashes.push(root.clone());
            }

            let t_batch = Instant::now();
            let batch = v2
                .get_batch(&sample_hashes, cli.concurrency, &cancel)
                .await?;
            let batch_ms = t_batch.elapsed().as_millis() as u64;
            let batch_bytes: usize = batch.iter().map(Vec::len).sum();
            for (h, data) in sample_hashes.iter().zip(batch.iter()) {
                p.accept(&root, h, data, now())?;
            }
            v2.close().await;
            println!(
                "{}",
                json!({
                    "stage": "mux-batch-v2",
                    "count": sample_hashes.len(),
                    "concurrency": cli.concurrency,
                    "bytes": batch_bytes,
                    "elapsed_ms": batch_ms,
                    "kib_per_s": if batch_ms > 0 { ((batch_bytes as f64 / 1024.0) / (batch_ms as f64 / 1000.0) * 10.0).round() / 10.0 } else { 0.0 }
                })
            );
            policy = Some(p);
        }

        if let Some(rpc_path) = cli.rpc_path {
            // Ensure we have catalog metadata if root or snapshot is needed.
            if policy.is_none() && cli.rpc_root.is_none() {
                let mut v2 = link.open_v2_session(&cancel).await?;
                let cat_bytes = v2.catalog(&cancel).await?;
                v2.close().await;
                let p = Policy::discover(
                    &cat_bytes,
                    &cli.settings.trusted_publisher()?,
                    &cli.settings.peer,
                    now(),
                )?;
                ensure!(cli.map_index < p.offers.len(), "Map index out of range");
                policy = Some(p);
            }
            let selected_offer = policy.as_ref().map(|p| &p.offers[cli.map_index]);
            let root = match cli.rpc_root {
                Some(r) => r,
                None => selected_offer
                    .context("Missing discovered map offer")?["hashtree"]["root"]
                    .as_str()
                    .context("Missing map root")?
                    .to_owned(),
            };
            let snapshot = selected_offer
                .and_then(|o| o["manifest"]["snapshot"].as_str())
                .map(str::to_owned);
            let clean_path = rpc_path.trim_start_matches('/');
            let method = cli.rpc_method.unwrap_or_else(|| {
                if clean_path == "capabilities" {
                    "GET".into()
                } else {
                    "POST".into()
                }
            });
            let body = if method == "POST" {
                let mut v = match cli.rpc_body {
                    Some(b) => b,
                    None => match clean_path {
                        "peak" => json!({ "input": {} }),
                        "search" => json!({ "input": { "query": "Lilienfeld", "limit": 5 } }),
                        _ => json!({ "input": {} }),
                    },
                };
                if let (Some(obj), Some(snap)) = (v.as_object_mut(), snapshot) {
                    obj.entry("snapshot").or_insert_with(|| Value::String(snap));
                }
                Some(v)
            } else {
                None
            };

            let t_rpc = Instant::now();
            let resp = call_rpc(
                link.endpoint(),
                link.peer(),
                RpcRequest {
                    root: root.clone(),
                    path: clean_path.into(),
                    method: method.clone(),
                    body,
                },
                Duration::from_secs(30),
            )
            .await?;
            let rpc_ms = t_rpc.elapsed().as_millis() as u64;
            match resp.body {
                RpcResponseBody::Json(bytes) => {
                    let parsed: Value = serde_json::from_slice(&bytes)?;
                    println!(
                        "{}",
                        json!({
                            "stage": "rpc-response",
                            "path": clean_path,
                            "method": method,
                            "root": root,
                            "status": resp.status,
                            "elapsed_ms": rpc_ms,
                            "bytes": bytes.len(),
                            "headers": resp.headers,
                            "body": parsed
                        })
                    );
                }
                RpcResponseBody::Bytes(bytes) => {
                    println!(
                        "{}",
                        json!({
                            "stage": "rpc-response",
                            "path": clean_path,
                            "method": method,
                            "root": root,
                            "status": resp.status,
                            "elapsed_ms": rpc_ms,
                            "bytes": bytes.len(),
                            "headers": resp.headers,
                            "previewHex": hex::encode(&bytes[..bytes.len().min(32)])
                        })
                    );
                }
            }
        }

        Ok::<_, anyhow::Error>(())
    }
    .await;
    link.close().await;
    result
}
