//! Isolated Atlas snapshot provider. Direct native TCP/UDP; no HTTP or WebSocket hop on data plane.
//! Port 39018: auto-detecting v1 single-shot + persistent MuxStream v2 blob & catalog server.
//! Port 39019: persistent MuxStream Atlas FIPS RPC server (when `--rpc-upstream` is configured).
//! Port 39020: paced Selective-Repeat + optional XOR-8 FEC Atlas v3 Datagram blob & catalog server.
use anyhow::{Context, Result, bail, ensure};
use fips_core::FipsEndpoint;
use serde_json::json;
use sha2::{Digest, Sha256};
use soy_fips_demo::{
    Request, SERVICE_PORT, config,
    datagram_v3::{V3_DATAGRAM_PORT, run_datagram_v3_server},
    host_store::{CatalogOffer, HostStore},
    rpc::{FIPS_RPC_PORT, RpcUpstream},
    server::{
        BlobServerConfig, run_blob_server, run_rpc_server_with_telemetry,
        signed_catalog_with_profile,
    },
    telemetry::{
        IdentityInfo, MapsStatusSnapshot, PeerTelemetry, ServerProfile, SharedServerProfile,
        UplinkStatusEntry, build_uplink_status_entries, derive_identity_info,
        load_identity_key_file, load_server_profile, now_iso8601, write_status_file_atomic,
    },
    uplinks::Uplinks,
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime},
};
use tokio::sync::Notify;

const STATUS_WRITE_INTERVAL: Duration = Duration::from_secs(5);
const CONFIG_POLL_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
struct ServeArgs {
    transport: String,
    bind: String,
    address: String,
    directory: PathBuf,
    corrupt: bool,
    host_data: Option<PathBuf>,
    rpc_upstream: Option<String>,
    bootstrap: Option<PathBuf>,
    uplinks: Option<PathBuf>,
    identity_key: Option<PathBuf>,
    status_file: Option<PathBuf>,
    server_profile: Option<PathBuf>,
}

impl ServeArgs {
    fn parse(args: &[String]) -> Result<Self> {
        let mut positional = Vec::new();
        let mut flag_transport: Option<String> = None;
        let mut flag_bind: Option<String> = None;
        let mut flag_address: Option<String> = None;
        let mut flag_state_dir: Option<PathBuf> = None;
        let mut corrupt = false;
        let mut host_data: Option<PathBuf> = None;
        let mut rpc_upstream: Option<String> = None;
        let mut bootstrap: Option<PathBuf> = None;
        let mut uplinks: Option<PathBuf> = None;
        let mut identity_key: Option<PathBuf> = None;
        let mut status_file: Option<PathBuf> = None;
        let mut server_profile: Option<PathBuf> = None;

        let mut i = 0;
        while i < args.len() {
            let arg = args[i].as_str();
            let mut next_val = |flag: &str| -> Result<String> {
                i += 1;
                args.get(i)
                    .cloned()
                    .with_context(|| format!("{flag} requires a value"))
            };
            match arg {
                "--corrupt" => corrupt = true,
                "--transport" => flag_transport = Some(next_val("--transport")?),
                "--bind" => flag_bind = Some(next_val("--bind")?),
                "--address" => flag_address = Some(next_val("--address")?),
                "--state-dir" => flag_state_dir = Some(PathBuf::from(next_val("--state-dir")?)),
                "--host-data" => host_data = Some(PathBuf::from(next_val("--host-data")?)),
                "--rpc-upstream" => rpc_upstream = Some(next_val("--rpc-upstream")?),
                "--bootstrap" => bootstrap = Some(PathBuf::from(next_val("--bootstrap")?)),
                "--uplinks" => uplinks = Some(PathBuf::from(next_val("--uplinks")?)),
                "--identity-key" => {
                    identity_key = Some(PathBuf::from(next_val("--identity-key")?))
                }
                "--status-file" => status_file = Some(PathBuf::from(next_val("--status-file")?)),
                "--server-profile" => {
                    server_profile = Some(PathBuf::from(next_val("--server-profile")?))
                }
                other if other.starts_with('-') => bail!("Unknown flag: {other}"),
                pos => {
                    ensure!(
                        positional.len() < 4,
                        "Unexpected extra positional argument: {pos}"
                    );
                    positional.push(pos.to_owned());
                }
            }
            i += 1;
        }

        let transport = flag_transport
            .or_else(|| positional.first().cloned())
            .unwrap_or_else(|| "udp".to_owned());
        let bind = flag_bind
            .or_else(|| positional.get(1).cloned())
            .unwrap_or_else(|| {
                if positional.is_empty() && host_data.is_some() {
                    "0.0.0.0:42132".to_owned()
                } else {
                    "127.0.0.1:42121".to_owned()
                }
            });
        let address = flag_address
            .or_else(|| positional.get(2).cloned())
            .unwrap_or_else(|| bind.clone());
        let directory = flag_state_dir
            .or_else(|| positional.get(3).map(PathBuf::from))
            .or_else(|| host_data.as_ref().map(|d| d.join("fips")))
            .context("provide state/exported directory after visible endpoint (or via --state-dir / --host-data)")?;

        Ok(Self {
            transport,
            bind,
            address,
            directory,
            corrupt,
            host_data,
            rpc_upstream,
            bootstrap,
            uplinks,
            identity_key,
            status_file,
            server_profile,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WatchStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    mtime_ns: i128,
}

impl WatchStamp {
    fn of(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Some(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                ino: meta.ino(),
                mtime_ns: meta.mtime() as i128 * 1_000_000_000 + meta.mtime_nsec() as i128,
            })
        }
        #[cfg(not(unix))]
        {
            Some(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
            })
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("gateway") => {
            let tcp = args.get(2).context("gateway TCP bind")?;
            let udp = args.get(3).context("gateway UDP bind")?;
            let directory = args.get(4).context("gateway state directory")?;
            let identity_key = if let Some(pos) = args.iter().position(|a| a == "--identity-key") {
                Some(PathBuf::from(
                    args.get(pos + 1)
                        .context("--identity-key requires a value")?,
                ))
            } else {
                None
            };
            gateway(tcp, udp, directory, identity_key.as_deref()).await?;
        }
        Some("serve") => {
            let cli = ServeArgs::parse(&args[2..])?;
            serve(cli).await?;
        }
        _ => bail!(
            "Usage: atlas-peer serve [tcp|udp bind-IP:port visible-IP:port state-directory] [--state-dir <path>] [--transport tcp|udp] [--bind IP:port] [--address IP:port] [--identity-key <path>] [--status-file <path>] [--server-profile <path>] [--corrupt] [--host-data /path/to/atlas/data] [--rpc-upstream http://127.0.0.1:3100] [--bootstrap public-seed.json] [--uplinks native-entries.json]"
        ),
    }
    Ok(())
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

fn static_offers_stats(offers: &[CatalogOffer]) -> MapsStatusSnapshot {
    let mut v4_count = 0usize;
    let mut total_bytes = 0u64;
    for entry in offers {
        if entry
            .offer
            .get("formatVersion")
            .and_then(serde_json::Value::as_u64)
            == Some(4)
        {
            v4_count += 1;
        }
        if let Some(bytes) = entry
            .offer
            .get("bytes")
            .and_then(serde_json::Value::as_u64)
        {
            total_bytes = total_bytes.saturating_add(bytes);
        }
    }
    MapsStatusSnapshot {
        ready_count: offers.len(),
        v4_count,
        indexed_blocks: 0,
        total_bytes,
    }
}

fn apply_server_profile_reload(
    path: &Path,
    shared_profile: &SharedServerProfile,
    telemetry: &PeerTelemetry,
    force: bool,
) -> bool {
    match load_server_profile(path) {
        Ok(next) => {
            if let Ok(mut guard) = shared_profile.write()
                && (force || *guard != next)
            {
                let changed = *guard != next;
                *guard = next.clone();
                let desc = match &next {
                    Some(p) => format!(
                        "Reloaded server profile ({})",
                        p.name.as_deref().unwrap_or("unnamed")
                    ),
                    None => "Cleared server profile (file missing or empty)".to_owned(),
                };
                if changed || force {
                    telemetry.push_event("info", desc);
                }
                return true;
            }
            false
        }
        Err(err) => {
            telemetry.push_event(
                "warn",
                format!("Failed reloading server profile {}: {err}", path.display()),
            );
            eprintln!(
                "{}",
                json!({"stage": "server-profile-reload-error", "message": err.to_string()})
            );
            false
        }
    }
}

async fn apply_uplinks_reload(
    path: &Path,
    bootstrap: Option<&soy_fips_demo::atlas::Bootstrap>,
    primary_transport: &str,
    endpoint: &FipsEndpoint,
    current_uplinks: &mut Uplinks,
    telemetry: &PeerTelemetry,
    force: bool,
) -> bool {
    let next = match Uplinks::load_optional_file(path) {
        Ok(maybe) => maybe.unwrap_or_default(),
        Err(err) => {
            telemetry.push_event(
                "warn",
                format!("Failed reloading uplinks {}: {err}", path.display()),
            );
            eprintln!(
                "{}",
                json!({"stage": "uplinks-reload-error", "message": err.to_string()})
            );
            return false;
        }
    };
    if !force && next == *current_uplinks {
        return false;
    }
    let peer_configs = match next.to_peer_configs(bootstrap, primary_transport) {
        Ok(list) => list,
        Err(err) => {
            telemetry.push_event("warn", format!("Invalid uplinks config on reload: {err}"));
            return false;
        }
    };
    match endpoint.update_peers(peer_configs).await {
        Ok(outcome) => {
            *current_uplinks = next;
            telemetry.push_event(
                "info",
                format!(
                    "Reloaded uplinks (added={}, removed={}, updated={}, unchanged={})",
                    outcome.added, outcome.removed, outcome.updated, outcome.unchanged
                ),
            );
            true
        }
        Err(err) => {
            telemetry.push_event("warn", format!("Failed updating live FIPS uplinks: {err}"));
            eprintln!(
                "{}",
                json!({"stage": "uplinks-update-error", "message": err.to_string()})
            );
            false
        }
    }
}

async fn serve(cli: ServeArgs) -> Result<()> {
    // Validate before binding; this fixture never accepts hostname-based discovery.
    let _: std::net::SocketAddr = cli
        .bind
        .parse()
        .context("Fixture bind must be numeric IP:port")?;
    std::fs::create_dir_all(&cli.directory)?;

    let bootstrap: Option<soy_fips_demo::atlas::Bootstrap> = cli
        .bootstrap
        .as_ref()
        .map(|p| -> Result<_> { Ok(serde_json::from_slice(&std::fs::read(p)?)?) })
        .transpose()?;

    let peer_secret = match &cli.identity_key {
        Some(path) => load_identity_key_file(path)?,
        None => persistent_secret(
            &cli.directory,
            if bootstrap.is_some() {
                "peer-mesh.key"
            } else if cli.transport == "tcp" {
                "peer-tcp.key"
            } else {
                "peer-udp.key"
            },
        )?,
    };
    let identity_info: IdentityInfo = derive_identity_info(&peer_secret)?;
    let telemetry = Arc::new(PeerTelemetry::new(V3_DATAGRAM_PORT, FIPS_RPC_PORT));
    telemetry.push_event(
        "info",
        match &cli.identity_key {
            Some(path) => format!(
                "Starting atlas-peer with unified identity {} from {}",
                identity_info.npub,
                path.display()
            ),
            None => format!(
                "Starting atlas-peer with state-dir identity {}",
                identity_info.npub
            ),
        },
    );

    let mut c = config(&cli.transport, Some(&cli.bind))?;
    // The provider joins the entry peer outbound; it need not have a public address.
    if let Some(seed) = &bootstrap {
        Request {
            transport: cli.transport.clone(),
            address: seed.address.clone(),
            peer: seed.peer.clone(),
            hash: "00".repeat(32),
        }
        .validate()?;
        c.peers.push(fips_core::config::PeerConfig::new(
            &seed.peer,
            &cli.transport,
            &seed.address,
        ));
    }

    let uplinks = match &cli.uplinks {
        Some(path) => match Uplinks::load_optional_file(path)? {
            Some(parsed) => parsed,
            None => {
                telemetry.push_event(
                    "warn",
                    format!(
                        "Uplinks file {} not found yet; running standalone until created",
                        path.display()
                    ),
                );
                Uplinks::default()
            }
        },
        None => Uplinks::default(),
    };
    let c = uplinks.apply(c)?;

    // Write initial "starting" telemetry snapshot as soon as identity and uplinks are parsed.
    if let Some(status_path) = &cli.status_file {
        let starting_uplinks: Vec<UplinkStatusEntry> = uplinks
            .combined_uplinks(bootstrap.as_ref(), &cli.transport)
            .into_iter()
            .map(|u| UplinkStatusEntry {
                address: u.address,
                npub: u.peer,
                connected: false,
                rtt_ms: None,
                last_seen_at: None,
            })
            .collect();
        let starting_snap = telemetry.build_snapshot(
            &identity_info,
            true,
            starting_uplinks,
            MapsStatusSnapshot::default(),
        );
        if let Err(err) = write_status_file_atomic(status_path, &starting_snap) {
            eprintln!(
                "{}",
                json!({"stage": "status-file-error", "message": err.to_string()})
            );
        }
    }

    let endpoint = Arc::new(
        FipsEndpoint::builder()
            .config(c)
            .identity_nsec(hex::encode(peer_secret))
            .without_system_tun()
            .bind()
            .await?,
    );

    let rpc_upstream = cli
        .rpc_upstream
        .as_ref()
        .map(|u| RpcUpstream::parse(u))
        .transpose()?;
    if rpc_upstream.is_some() {
        ensure!(
            cli.host_data.is_some(),
            "--rpc-upstream requires --host-data so root authorization can be enforced"
        );
    }

    let initial_profile: Option<ServerProfile> = match &cli.server_profile {
        Some(path) => match load_server_profile(path) {
            Ok(profile) => {
                if let Some(ref p) = profile {
                    telemetry.push_event(
                        "info",
                        format!(
                            "Loaded server profile ({})",
                            p.name.as_deref().unwrap_or("unnamed")
                        ),
                    );
                }
                profile
            }
            Err(err) => {
                telemetry.push_event(
                    "warn",
                    format!(
                        "Ignoring invalid server profile {}: {err}",
                        path.display()
                    ),
                );
                eprintln!(
                    "{}",
                    json!({"stage": "server-profile-warn", "message": err.to_string()})
                );
                None
            }
        },
        None => None,
    };
    let shared_profile: SharedServerProfile = Arc::new(RwLock::new(initial_profile.clone()));

    let mut host_store = cli
        .host_data
        .as_ref()
        .map(|p| HostStore::open_allow_empty(p))
        .transpose()?;
    let catalog_offers: Vec<CatalogOffer> = if let Some(store) = &mut host_store {
        store.catalog_offers_for_peer(None)
    } else {
        let raw: Vec<serde_json::Value> = serde_json::from_slice(&std::fs::read(
            cli.directory.join("offers.json"),
        )?)?;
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

    let secret = if cli.identity_key.is_some() || bootstrap.is_some() {
        peer_secret
    } else {
        persistent_secret(&cli.directory, &format!("publisher-{}.key", cli.transport))?
    };

    let expected_server_json = initial_profile
        .as_ref()
        .and_then(ServerProfile::to_catalog_json);
    let time = soy_fips_demo::policy::now();
    let (publisher, payload, hash) = if !catalog_offers.is_empty() {
        let (publisher, new_payload) = signed_catalog_with_profile(
            &catalog_offers,
            endpoint.npub(),
            secret,
            initial_profile.as_ref(),
        )?;
        let catalog_path = cli.directory.join(format!("catalog-{}.json", cli.transport));
        let previous = std::fs::read(&catalog_path).ok().filter(|b| {
            soy_fips_demo::policy::Policy::discover(b, &publisher, endpoint.npub(), time)
                .is_ok_and(|p| p.offers == offers && p.server == expected_server_json)
        });
        let payload = previous.unwrap_or(new_payload);
        std::fs::write(&catalog_path, &payload)?;
        soy_fips_demo::policy::Policy::discover(&payload, &publisher, endpoint.npub(), time)?;
        let hash = hex::encode(Sha256::digest(&payload));
        (publisher, payload, hash)
    } else {
        // Fresh or private-only host: no public catalog events for anonymous peers yet, still valid mesh peer.
        let (publisher, empty_payload) =
            signed_catalog_with_profile(&[], endpoint.npub(), secret, initial_profile.as_ref())?;
        (publisher, empty_payload, "00".repeat(32))
    };

    let address_is_unicast = cli
        .address
        .parse::<std::net::SocketAddr>()
        .is_ok_and(|a| a.port() != 0 && !a.ip().is_unspecified() && !a.ip().is_multicast());
    let public_config = if bootstrap.is_some() || address_is_unicast {
        let settings = soy_fips_demo::atlas::Settings {
            transport: cli.transport.clone(),
            address: if bootstrap.is_some() {
                String::new()
            } else {
                cli.address.clone()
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
        serde_json::to_string(&settings)?
    } else if let Some(first_uplink) = uplinks.peers.first() {
        let settings = soy_fips_demo::atlas::Settings {
            transport: first_uplink.transport.clone(),
            address: String::new(),
            peer: endpoint.npub().into(),
            catalog: String::new(),
            publisher: String::new(),
            bootstrap: Some(soy_fips_demo::atlas::Bootstrap {
                peer: first_uplink.peer.clone(),
                address: first_uplink.address.clone(),
            }),
        };
        settings.validate()?;
        serde_json::to_string(&settings)?
    } else {
        json!({
            "transport": cli.transport,
            "bind": cli.bind,
            "peer": endpoint.npub(),
            "publisher": publisher,
            "fipsAddress": identity_info.fips_address,
        })
        .to_string()
    };

    std::fs::write(
        cli.directory
            .join(format!("connection-{}.json", cli.transport)),
        &public_config,
    )?;
    println!("{public_config}");

    let initial_map_stats = match &mut host_store {
        Some(store) => store.stats(),
        None => static_offers_stats(&catalog_offers),
    };
    telemetry.push_event(
        "info",
        format!(
            "Bound FIPS endpoint {} ({}) with {} ready maps ({} v4, {} indexed blocks)",
            identity_info.npub,
            identity_info.fips_address,
            initial_map_stats.ready_count,
            initial_map_stats.v4_count,
            initial_map_stats.indexed_blocks
        ),
    );

    let shared_store = host_store.map(|s| Arc::new(Mutex::new(s)));
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_notify = Arc::new(Notify::new());

    let static_maps_snapshot = static_offers_stats(&catalog_offers);
    let blob_cfg = BlobServerConfig {
        service_port: SERVICE_PORT,
        directory: cli.directory.clone(),
        transport_label: cli.transport.clone(),
        host_store: shared_store.clone(),
        static_offers: catalog_offers,
        static_catalog_hash: if bootstrap.is_some() {
            String::new()
        } else {
            hash
        },
        static_catalog_payload: payload,
        catalog_secret: secret,
        corrupt: cli.corrupt,
        server_profile: Some(shared_profile.clone()),
        telemetry: Some(telemetry.clone()),
    };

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

    let rpc_task = match (rpc_upstream, shared_store.clone()) {
        (Some(upstream), Some(store)) => {
            telemetry.push_event(
                "info",
                format!("Enabled FIPS RPC proxy on port {FIPS_RPC_PORT}"),
            );
            eprintln!(
                "{}",
                json!({
                    "stage": "rpc-enabled",
                    "port": FIPS_RPC_PORT,
                    "peer": endpoint.npub()
                })
            );
            Some(tokio::spawn(run_rpc_server_with_telemetry(
                endpoint.clone(),
                FIPS_RPC_PORT,
                upstream,
                store,
                Some(telemetry.clone()),
                shutdown.clone(),
            )))
        }
        _ => None,
    };

    // Live telemetry writer (startup + reload + every ~5s) AND config/profile live reloader
    // (Unix SIGHUP + ~10s mtime polling of --server-profile and --uplinks).
    let status_endpoint = endpoint.clone();
    let status_dir = cli.directory.clone();
    let status_file_path = cli.status_file.clone();
    let profile_path = cli.server_profile.clone();
    let uplinks_path = cli.uplinks.clone();
    let status_store = shared_store.clone();
    let status_profile = shared_profile.clone();
    let status_telemetry = telemetry.clone();
    let status_identity = identity_info.clone();
    let status_shutdown = shutdown.clone();
    let status_notify = shutdown_notify.clone();
    let status_bootstrap = bootstrap.clone();
    let status_transport = cli.transport.clone();

    let status_task = tokio::spawn(async move {
        let mut current_uplinks = uplinks;
        let mut last_profile_stamp = profile_path.as_deref().and_then(WatchStamp::of);
        let mut last_uplinks_stamp = uplinks_path.as_deref().and_then(WatchStamp::of);
        let mut last_seen: HashMap<String, String> = HashMap::new();
        let mut prev_connected: HashMap<String, bool> = HashMap::new();
        let mut last_map_stats = initial_map_stats;

        let flush_status = |endpoint: Arc<FipsEndpoint>,
                            current_uplinks: Uplinks,
                            status_dir: PathBuf,
                            status_file_path: Option<PathBuf>,
                            status_store: Option<Arc<Mutex<HostStore>>>,
                            static_maps_snapshot: MapsStatusSnapshot,
                            telemetry: Arc<PeerTelemetry>,
                            identity: IdentityInfo,
                            bootstrap: Option<soy_fips_demo::atlas::Bootstrap>,
                            transport: String,
                            mut last_seen: HashMap<String, String>,
                            mut prev_connected: HashMap<String, bool>,
                            mut last_map_stats: MapsStatusSnapshot| async move {
            let observed = match endpoint.peers().await {
                Ok(p) => p,
                Err(_) => Vec::new(),
            };
            let now_iso = now_iso8601();
            let combined = current_uplinks.combined_uplinks(bootstrap.as_ref(), &transport);
            let uplink_entries = build_uplink_status_entries(
                &combined,
                &observed,
                &mut last_seen,
                &mut prev_connected,
                &telemetry,
                &now_iso,
            );
            let maps = if let Some(store_arc) = status_store {
                let fallback_stats = last_map_stats.clone();
                tokio::task::spawn_blocking(move || match store_arc.try_lock() {
                    Ok(mut s) => s.stats(),
                    Err(_) => fallback_stats,
                })
                .await
                .unwrap_or(last_map_stats.clone())
            } else {
                static_maps_snapshot
            };
            if maps != last_map_stats {
                telemetry.push_event(
                    "info",
                    format!(
                        "Host library updated: {} ready maps ({} v4, {} indexed blocks)",
                        maps.ready_count, maps.v4_count, maps.indexed_blocks
                    ),
                );
                last_map_stats = maps.clone();
            }
            if let Some(ref path) = status_file_path {
                let snapshot =
                    telemetry.build_snapshot(&identity, false, uplink_entries, maps);
                if let Err(err) = write_status_file_atomic(path, &snapshot) {
                    eprintln!(
                        "{}",
                        json!({"stage": "status-file-error", "message": err.to_string()})
                    );
                }
            }
            if let Err(err) = current_uplinks.write_status(&endpoint, &status_dir).await {
                eprintln!(
                    "{}",
                    json!({"stage": "uplink-status-error", "message": err.to_string()})
                );
            }
            (last_seen, prev_connected, last_map_stats)
        };

        // Initial post-startup status write (transitions "starting" -> "online"/"degraded").
        (last_seen, prev_connected, last_map_stats) = flush_status(
            status_endpoint.clone(),
            current_uplinks.clone(),
            status_dir.clone(),
            status_file_path.clone(),
            status_store.clone(),
            static_maps_snapshot.clone(),
            status_telemetry.clone(),
            status_identity.clone(),
            status_bootstrap.clone(),
            status_transport.clone(),
            last_seen,
            prev_connected,
            last_map_stats,
        )
        .await;

        let mut status_tick = tokio::time::interval(STATUS_WRITE_INTERVAL);
        status_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        status_tick.tick().await; // consume immediate tick since we just flushed

        let mut reload_tick = tokio::time::interval(CONFIG_POLL_INTERVAL);
        reload_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        reload_tick.tick().await; // consume immediate tick

        #[cfg(unix)]
        let mut sighup =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).ok();

        while !status_shutdown.load(Ordering::Relaxed) {
            let mut should_flush = false;
            #[cfg(unix)]
            tokio::select! {
                _ = status_notify.notified() => break,
                _ = status_tick.tick() => {
                    should_flush = true;
                }
                _ = reload_tick.tick() => {
                    if let Some(ref p) = profile_path {
                        let cur = WatchStamp::of(p);
                        if cur != last_profile_stamp {
                            last_profile_stamp = cur;
                            if apply_server_profile_reload(p, &status_profile, &status_telemetry, false) {
                                should_flush = true;
                            }
                        }
                    }
                    if let Some(ref u) = uplinks_path {
                        let cur = WatchStamp::of(u);
                        if cur != last_uplinks_stamp {
                            last_uplinks_stamp = cur;
                            if apply_uplinks_reload(
                                u,
                                status_bootstrap.as_ref(),
                                &status_transport,
                                &status_endpoint,
                                &mut current_uplinks,
                                &status_telemetry,
                                false,
                            ).await {
                                should_flush = true;
                            }
                        }
                    }
                }
                _ = async {
                    if let Some(s) = sighup.as_mut() {
                        s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    status_telemetry.push_event("info", "Received SIGHUP; reloading config and host library");
                    if let Some(ref p) = profile_path {
                        last_profile_stamp = WatchStamp::of(p);
                        apply_server_profile_reload(p, &status_profile, &status_telemetry, true);
                    }
                    if let Some(ref u) = uplinks_path {
                        last_uplinks_stamp = WatchStamp::of(u);
                        apply_uplinks_reload(
                            u,
                            status_bootstrap.as_ref(),
                            &status_transport,
                            &status_endpoint,
                            &mut current_uplinks,
                            &status_telemetry,
                            true,
                        ).await;
                    }
                    if let Some(ref store_arc) = status_store {
                        let store_clone = store_arc.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            if let Ok(mut s) = store_clone.lock() {
                                s.force_rescan();
                            }
                        })
                        .await;
                    }
                    should_flush = true;
                }
            }

            #[cfg(not(unix))]
            tokio::select! {
                _ = status_notify.notified() => break,
                _ = status_tick.tick() => {
                    should_flush = true;
                }
                _ = reload_tick.tick() => {
                    if let Some(ref p) = profile_path {
                        let cur = WatchStamp::of(p);
                        if cur != last_profile_stamp {
                            last_profile_stamp = cur;
                            if apply_server_profile_reload(p, &status_profile, &status_telemetry, false) {
                                should_flush = true;
                            }
                        }
                    }
                    if let Some(ref u) = uplinks_path {
                        let cur = WatchStamp::of(u);
                        if cur != last_uplinks_stamp {
                            last_uplinks_stamp = cur;
                            if apply_uplinks_reload(
                                u,
                                status_bootstrap.as_ref(),
                                &status_transport,
                                &status_endpoint,
                                &mut current_uplinks,
                                &status_telemetry,
                                false,
                            ).await {
                                should_flush = true;
                            }
                        }
                    }
                }
            }

            if status_shutdown.load(Ordering::Relaxed) {
                break;
            }
            if should_flush {
                (last_seen, prev_connected, last_map_stats) = flush_status(
                    status_endpoint.clone(),
                    current_uplinks.clone(),
                    status_dir.clone(),
                    status_file_path.clone(),
                    status_store.clone(),
                    static_maps_snapshot.clone(),
                    status_telemetry.clone(),
                    status_identity.clone(),
                    status_bootstrap.clone(),
                    status_transport.clone(),
                    last_seen,
                    prev_connected,
                    last_map_stats,
                )
                .await;
            }
        }
    });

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
    shutdown_notify.notify_waiters();
    let _ = tokio::time::timeout(Duration::from_secs(2), status_task).await;
    endpoint.shutdown().await?;
    eprintln!("{}", json!({"stage":"closed"}));
    result
}

fn persistent_secret(directory: &Path, name: &str) -> Result<[u8; 32]> {
    use std::io::{Read, Write};
    use std::os::unix::fs::OpenOptionsExt;
    let path = directory.join(name);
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
async fn gateway(tcp: &str, udp: &str, directory: &str, identity_key: Option<&Path>) -> Result<()> {
    let _: std::net::SocketAddr = tcp.parse()?;
    let _: std::net::SocketAddr = udp.parse()?;
    std::fs::create_dir_all(directory)?;
    let secret = match identity_key {
        Some(path) => load_identity_key_file(path)?,
        None => persistent_secret(Path::new(directory), "gateway.key")?,
    };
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

#[cfg(test)]
mod tests {
    use super::*;

    fn vec_args(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn parses_legacy_positional_and_new_flag_serve_args() {
        // Legacy positional invocation with optional flags.
        let legacy = ServeArgs::parse(&vec_args(&[
            "tcp",
            "127.0.0.1:42141",
            "192.168.1.20:42141",
            "/srv/atlas/state",
            "--host-data",
            "/srv/atlas/data",
            "--bootstrap",
            "/srv/atlas/seed.json",
            "--corrupt",
        ]))
        .unwrap();
        assert_eq!(legacy.transport, "tcp");
        assert_eq!(legacy.bind, "127.0.0.1:42141");
        assert_eq!(legacy.address, "192.168.1.20:42141");
        assert_eq!(legacy.directory, PathBuf::from("/srv/atlas/state"));
        assert!(legacy.corrupt);
        assert_eq!(legacy.host_data, Some(PathBuf::from("/srv/atlas/data")));
        assert_eq!(legacy.bootstrap, Some(PathBuf::from("/srv/atlas/seed.json")));

        // Full Host Console v4 systemd/supervised invocation.
        let v4 = ServeArgs::parse(&vec_args(&[
            "udp",
            "0.0.0.0:42132",
            "0.0.0.0:42132",
            "/var/lib/atlas/fips",
            "--identity-key",
            "/var/lib/atlas/identity.key",
            "--host-data",
            "/var/lib/atlas",
            "--rpc-upstream",
            "http://127.0.0.1:3100",
            "--status-file",
            "/var/lib/atlas/fips/native-status.json",
            "--server-profile",
            "/var/lib/atlas/server-profile.json",
            "--uplinks",
            "/var/lib/atlas/fips/uplinks.json",
        ]))
        .unwrap();
        assert_eq!(v4.transport, "udp");
        assert_eq!(v4.bind, "0.0.0.0:42132");
        assert_eq!(v4.address, "0.0.0.0:42132");
        assert_eq!(v4.directory, PathBuf::from("/var/lib/atlas/fips"));
        assert_eq!(
            v4.identity_key,
            Some(PathBuf::from("/var/lib/atlas/identity.key"))
        );
        assert_eq!(
            v4.status_file,
            Some(PathBuf::from("/var/lib/atlas/fips/native-status.json"))
        );
        assert_eq!(
            v4.server_profile,
            Some(PathBuf::from("/var/lib/atlas/server-profile.json"))
        );
        assert_eq!(
            v4.uplinks,
            Some(PathBuf::from("/var/lib/atlas/fips/uplinks.json"))
        );

        // Flag-only invocation deriving state-dir from --host-data.
        let flag_only = ServeArgs::parse(&vec_args(&[
            "--identity-key",
            "/var/lib/atlas/identity.key",
            "--host-data",
            "/var/lib/atlas",
            "--status-file",
            "/var/lib/atlas/fips/native-status.json",
        ]))
        .unwrap();
        assert_eq!(flag_only.transport, "udp");
        assert_eq!(flag_only.bind, "0.0.0.0:42132");
        assert_eq!(flag_only.directory, PathBuf::from("/var/lib/atlas/fips"));

        // Rejects unknown flags and missing values.
        assert!(ServeArgs::parse(&vec_args(&["--unknown-flag"])).is_err());
        assert!(ServeArgs::parse(&vec_args(&["--identity-key"])).is_err());
    }
}
