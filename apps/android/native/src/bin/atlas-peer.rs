//! Isolated Atlas snapshot provider. Direct native TCP/UDP; no HTTP or WebSocket hop on data plane.
//! Port 39018: auto-detecting v1 single-shot + persistent MuxStream v2 blob & catalog server.
//! Port 39019: persistent MuxStream Atlas FIPS RPC server (when `--rpc-upstream` is configured).
//! Port 39020: paced Selective-Repeat + optional XOR-8 FEC Atlas v3 Datagram blob & catalog server.
use anyhow::{Context, Result, ensure};
use fips_core::FipsEndpoint;
use serde_json::json;
use sha2::{Digest, Sha256};
use soy_fips_demo::{
    Request, SERVICE_PORT, config,
    datagram_v3::{V3_DATAGRAM_PORT, run_datagram_v3_server},
    host_store::{CatalogOffer, HostStore},
    rpc::{FIPS_RPC_PORT, RpcUpstream},
    server::{BlobServerConfig, run_blob_server, run_rpc_server, signed_catalog_with_tags},
};
use std::{
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("gateway") => {
            let tcp = args.get(2).context("gateway TCP bind")?;
            let udp = args.get(3).context("gateway UDP bind")?;
            let directory = args.get(4).context("gateway state directory")?;
            gateway(tcp, udp, directory).await?;
        }
        Some("serve") => {
            let transport = args.get(2).map(String::as_str).unwrap_or("udp");
            let bind = args.get(3).map(String::as_str).unwrap_or("127.0.0.1:42121");
            let address = args.get(4).map(String::as_str).unwrap_or(bind);
            let corrupt = args.iter().any(|a| a == "--corrupt");
            serve(transport, bind, address, corrupt).await?;
        }
        _ => anyhow::bail!(
            "Usage: atlas-peer serve tcp|udp bind-IP:port visible-IP:port state-directory [--corrupt] [--host-data /path/to/atlas/data] [--rpc-upstream http://127.0.0.1:3100] [--bootstrap public-seed.json] [--uplinks native-entries.json]"
        ),
    }
    Ok(())
}

fn arg_value(flag: &str) -> Result<Option<String>> {
    let args: Vec<String> = std::env::args().collect();
    if let Some(pos) = args.iter().position(|a| a == flag) {
        let value = args
            .get(pos + 1)
            .cloned()
            .with_context(|| format!("{flag} requires a value"))?;
        Ok(Some(value))
    } else {
        Ok(None)
    }
}

async fn wait_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(s) = sigterm.as_mut() {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn serve(transport: &str, bind: &str, address: &str, corrupt: bool) -> Result<()> {
    // Validate before binding; this fixture never accepts hostname-based discovery.
    let _: std::net::SocketAddr = bind
        .parse()
        .context("Fixture bind must be numeric IP:port")?;
    let directory = std::env::args()
        .nth(5)
        .context("provide state/exported directory after visible endpoint")?;
    std::fs::create_dir_all(&directory)?;

    let bootstrap: Option<soy_fips_demo::atlas::Bootstrap> = arg_value("--bootstrap")?
        .map(|p| -> Result<_> { Ok(serde_json::from_slice(&std::fs::read(p)?)?) })
        .transpose()?;
    let peer_secret = persistent_secret(
        &directory,
        if bootstrap.is_some() {
            "peer-mesh.key"
        } else if transport == "tcp" {
            "peer-tcp.key"
        } else {
            "peer-udp.key"
        },
    )?;

    let mut c = config(transport, Some(bind))?;
    // The provider joins the entry peer outbound; it need not have a public address.
    if let Some(seed) = &bootstrap {
        Request {
            transport: transport.into(),
            address: seed.address.clone(),
            peer: seed.peer.clone(),
            hash: "00".repeat(32),
        }
        .validate()?;
        c.peers.push(fips_core::config::PeerConfig::new(
            &seed.peer,
            transport,
            &seed.address,
        ));
    }

    let uplinks = arg_value("--uplinks")?
        .map(|path| -> Result<soy_fips_demo::uplinks::Uplinks> {
            ensure!(
                bootstrap.is_some(),
                "--uplinks requires mesh mode (--bootstrap)"
            );
            Ok(serde_json::from_slice(&std::fs::read(path)?)?)
        })
        .transpose()?
        .unwrap_or_default();
    let c = uplinks.apply(c)?;

    let endpoint = Arc::new(
        FipsEndpoint::builder()
            .config(c)
            .identity_nsec(hex::encode(peer_secret))
            .without_system_tun()
            .bind()
            .await?,
    );

    let host_arg = arg_value("--host-data")?;
    let rpc_upstream = arg_value("--rpc-upstream")?
        .map(|u| RpcUpstream::parse(&u))
        .transpose()?;
    if rpc_upstream.is_some() {
        ensure!(
            host_arg.is_some(),
            "--rpc-upstream requires --host-data so root authorization can be enforced"
        );
    }

    let mut host_store = host_arg
        .as_ref()
        .map(|p| HostStore::open(Path::new(p)))
        .transpose()?;
    let catalog_offers: Vec<CatalogOffer> = if let Some(store) = &mut host_store {
        store.catalog_offers_for_peer(None)
    } else {
        let raw: Vec<serde_json::Value> =
            serde_json::from_slice(&std::fs::read(Path::new(&directory).join("offers.json"))?)?;
        raw.into_iter()
            .map(|offer| CatalogOffer {
                offer,
                extra_tags: Vec::new(),
            })
            .collect()
    };
    let offers: Vec<serde_json::Value> = catalog_offers.iter().map(|c| c.offer.clone()).collect();
    if host_store.is_none() {
        ensure!(
            !offers.is_empty() && offers.len() <= 16,
            "Expected 1–16 exported maps"
        );
    }

    let secret = if bootstrap.is_some() {
        peer_secret
    } else {
        persistent_secret(&directory, &format!("publisher-{transport}.key"))?
    };

    let time = soy_fips_demo::policy::now();
    let (publisher, payload, hash) = if !catalog_offers.is_empty() {
        let (publisher, new_payload) =
            signed_catalog_with_tags(&catalog_offers, &endpoint.npub(), secret)?;
        let catalog_path = Path::new(&directory).join(format!("catalog-{transport}.json"));
        let previous = std::fs::read(&catalog_path).ok().filter(|b| {
            soy_fips_demo::policy::Policy::discover(b, &publisher, &endpoint.npub(), time)
                .is_ok_and(|p| p.offers == offers)
        });
        let payload = previous.unwrap_or(new_payload);
        std::fs::write(&catalog_path, &payload)?;
        soy_fips_demo::policy::Policy::discover(&payload, &publisher, &endpoint.npub(), time)?;
        let hash = hex::encode(Sha256::digest(&payload));
        (publisher, payload, hash)
    } else {
        // Private-only host: no public catalog events for anonymous peers, still valid mesh peer.
        let (publisher, empty_payload) = signed_catalog_with_tags(&[], &endpoint.npub(), secret)?;
        (publisher, empty_payload, "00".repeat(32))
    };

    let settings = soy_fips_demo::atlas::Settings {
        transport: transport.into(),
        address: if bootstrap.is_some() {
            String::new()
        } else {
            address.into()
        },
        peer: endpoint.npub().into(),
        catalog: if bootstrap.is_some() {
            String::new()
        } else {
            hash.clone()
        },
        publisher: if bootstrap.is_some() {
            String::new()
        } else {
            publisher.clone()
        },
        bootstrap: bootstrap.clone(),
    };
    settings.validate()?;

    let public_config = serde_json::to_string(&settings)?;
    std::fs::write(
        Path::new(&directory).join(format!("connection-{transport}.json")),
        &public_config,
    )?;
    println!("{}", public_config);

    let shared_store = host_store.map(|s| Arc::new(Mutex::new(s)));
    let shutdown = Arc::new(AtomicBool::new(false));

    let blob_cfg = BlobServerConfig {
        service_port: SERVICE_PORT,
        directory: Path::new(&directory).to_path_buf(),
        transport_label: transport.into(),
        host_store: shared_store.clone(),
        static_offers: catalog_offers,
        static_catalog_hash: if bootstrap.is_some() {
            String::new()
        } else {
            hash
        },
        static_catalog_payload: payload,
        catalog_secret: secret,
        corrupt,
    };

    let status_endpoint = endpoint.clone();
    let status_dir = Path::new(&directory).to_path_buf();
    let status_shutdown = shutdown.clone();
    let status_task = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while !status_shutdown.load(Ordering::Relaxed) {
            tick.tick().await;
            if status_shutdown.load(Ordering::Relaxed) {
                break;
            }
            if let Err(err) = uplinks.write_status(&status_endpoint, &status_dir).await {
                eprintln!("{}", json!({"stage": "uplink-status-error", "message": err.to_string()}));
            }
        }
    });

    let blob_task = tokio::spawn(run_blob_server(
        endpoint.clone(),
        blob_cfg.clone(),
        shutdown.clone(),
    ));

    let mut v3_cfg = blob_cfg;
    v3_cfg.service_port = V3_DATAGRAM_PORT;
    let datagram_v3_task = tokio::spawn(run_datagram_v3_server(
        endpoint.clone(),
        v3_cfg,
        shutdown.clone(),
    ));

    let rpc_task = match (rpc_upstream, shared_store) {
        (Some(upstream), Some(store)) => {
            eprintln!(
                "{}",
                json!({
                    "stage": "rpc-enabled",
                    "port": FIPS_RPC_PORT,
                    "peer": endpoint.npub()
                })
            );
            Some(tokio::spawn(run_rpc_server(
                endpoint.clone(),
                FIPS_RPC_PORT,
                upstream,
                store,
                shutdown.clone(),
            )))
        }
        _ => None,
    };

    let result: Result<()> = tokio::select! {
        res = blob_task => res.context("Blob service task panicked")?,
        res = datagram_v3_task => res.context("Datagram v3 service task panicked")?,
        res = async {
            if let Some(task) = rpc_task {
                task.await.context("RPC service task panicked")?
            } else {
                std::future::pending::<Result<()>>().await
            }
        } => res,
        _ = wait_shutdown_signal() => Ok(()),
    };

    shutdown.store(true, Ordering::SeqCst);
    status_task.abort();
    endpoint.shutdown().await?;
    eprintln!("{}", json!({"stage":"closed"}));
    result
}

fn persistent_secret(directory: &str, name: &str) -> Result<[u8; 32]> {
    use std::io::{Read, Write};
    use std::os::unix::fs::OpenOptionsExt;
    let path = Path::new(directory).join(name);
    if path.exists() {
        let v = std::fs::read(&path)?;
        ensure!(v.len() == 32, "Invalid provider identity file");
        return Ok(v.try_into().unwrap());
    }
    let mut secret = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut secret)?;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(&secret)?;
    f.sync_all()?;
    Ok(secret)
}

/// FIPS transit only. No Atlas files, HTTP proxy, catalog signer or blob service.
async fn gateway(tcp: &str, udp: &str, directory: &str) -> Result<()> {
    let _: std::net::SocketAddr = tcp.parse()?;
    let _: std::net::SocketAddr = udp.parse()?;
    let secret = persistent_secret(directory, "gateway.key")?;
    let mut value = serde_json::to_value(config("tcp", Some(tcp))?)?;
    value["node"]["leaf_only"] = json!(false);
    value["transports"]["udp"] =
        json!({"bind_addr":udp,"outbound_only":false,"advertise_on_nostr":false});
    let endpoint = FipsEndpoint::builder()
        .config(serde_json::from_value(value)?)
        .identity_nsec(hex::encode(secret))
        .without_system_tun()
        .bind()
        .await?;
    let public = json!({"peer":endpoint.npub(),"tcp":tcp,"udp":udp});
    std::fs::write(
        Path::new(directory).join("gateway.json"),
        serde_json::to_vec(&public)?,
    )?;
    println!("{public}");
    wait_shutdown_signal().await;
    endpoint.shutdown().await?;
    Ok(())
}
