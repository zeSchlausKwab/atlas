# Atlas 3-Server Bare-Metal Fleet Runbook

Production operator guide for running an **Atlas v4** multi-server fleet on bare-metal Linux (**no Docker** — direct NVMe I/O, native Rust `atlas-peer` UDP/TCP FIPS mesh, systemd hardening, and automatic Let's Encrypt HTTPS via Caddy).

---

## 1. Fleet Topology

| Role | Host | OS / Installer | Primary Workload | Delivery |
| :--- | :--- | :--- | :--- | :--- |
| **Server 1 — Home Node** | Home Mini-PC + NAS | NixOS (`bun run deploy`) | Heavy local Planet/Regional PBF compilation, Alpine & Danube Full-Stack v4 slices, local mirrors | Native FIPS outbound uplink + LAN `/host` |
| **Server 2 — Public VPS** | EU VPS (4–8 vCPU, 8–16 GiB RAM, 200+ GiB NVMe) | Ubuntu 22.04/24.04 or Debian 12+ (`deploy/install-ubuntu.sh`) | Public HTTPS map host (`https://eu.yourdomain.com`), **public FIPS uplink/seed**, Merkle-synced EU & Alpine mirror | Caddy Auto-HTTPS (`443`) + Native FIPS (`42132/udp`) |
| **Server 3 — Global Compiler** | Google Cloud VM (`n2-standard-8` / `c3-standard-8`, 250+ GiB SSD/NVMe) | Ubuntu 24.04 LTS (`deploy/install-ubuntu.sh` via cloud-init) | Compiles **World Overview (`z0–6`)** + **World Full Geometry (`z5` shards)** with auto-prune scratch, publishes signed **`kind:30065` Global Root Manifest** | Caddy Auto-HTTPS (`443`) + Native FIPS (`42132/udp`) |

> **Important:** Each server runs its **own unique unified Nostr/FIPS identity** (`/var/lib/atlas/identity.key`). Never share one `nsec` across two live servers.

---

## 2. Quickstart: Bare-Metal Ubuntu / Debian Installer

`deploy/install-ubuntu.sh` targets **Ubuntu 22.04 LTS, Ubuntu 24.04 LTS, and Debian 12+**. It is idempotent and supports three modes:

### A. Preview Any Configuration First (`--dry-run`)

Validates all arguments, domains, uplinks, and key formats and prints every rendered artifact (`server.env`, `server-profile.json`, `uplinks.json`, `atlas.service`, `atlas-peer.service`, `Caddyfile`) without touching the host:

```bash
ATLAS_SERVER_NAME="Atlas EU Node" \
ATLAS_PUBLIC_DOMAIN="eu.yourdomain.com" \
  bash deploy/install-ubuntu.sh --dry-run --yes
```

### B. 30-Second Interactive Bootstrap

Prompts cleanly for Server Name, Description, Avatar URL, Public Domain (or blank for FIPS/LAN-only), Identity choice (generate new key or paste existing `nsec`/64-hex), optional FIPS uplinks, and storage directory:

```bash
git clone https://github.com/zeSchlausKwab/atlas.git
cd atlas
sudo bash deploy/install-ubuntu.sh
```

### C. Server 2 (Public VPS) — Single-Command Non-Interactive Install

Point an `A`/`AAAA` DNS record for `eu.yourdomain.com` to your VPS public IP first, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/zeSchlausKwab/atlas/main/deploy/install-ubuntu.sh \
  | sudo \
      ATLAS_SERVER_NAME="Atlas EU Mirror" \
      ATLAS_SERVER_DESCRIPTION="Public European Atlas v4 mirror & FIPS node" \
      ATLAS_SERVER_REGION="eu-central" \
      ATLAS_PUBLIC_DOMAIN="eu.yourdomain.com" \
      ATLAS_TLS_EMAIL="ops@yourdomain.com" \
      ATLAS_FIPS_UPLINKS="npub1zv3qmj7xz7znehyqwzpc26fcjxtcf7tpxeevxx93ymgm6kw7gjpqp9npvh@udp://65.109.48.91:51820" \
      bash -s -- --yes
```

Save the one-time **`ATLAS_ADMIN_TOKEN`** printed in the summary box (it is stored `0600` at `/var/lib/atlas/server.env`) and sign in at `https://eu.yourdomain.com/host`.

### D. Server 3 (Google Cloud VM) — Provisioning & Cloud-Init One-Liner

Create the GCP firewall rules once (tagged `atlas-node`), then launch an Ubuntu 24.04 VM with a 250 GiB balanced/SSD disk and cloud-init bootstrap:

```bash
# 1. Create VPC firewall rules (TCP 80/443 for Caddy Auto-HTTPS, UDP 42132 + optional TCP 42131 for FIPS)
gcloud compute firewall-rules create atlas-https \
  --allow=tcp:80,tcp:443 \
  --target-tags=atlas-node \
  --description="Atlas Caddy Auto-HTTPS"

gcloud compute firewall-rules create atlas-fips \
  --allow=udp:42132,tcp:42131 \
  --target-tags=atlas-node \
  --description="Atlas Native FIPS"

# 2. Reserve a static IPv4 address (bind your DNS A record global.yourdomain.com to this IP)
gcloud compute addresses create atlas-global-ip --region=europe-west3
gcloud compute addresses describe atlas-global-ip --region=europe-west3 --format='get(address)'

# 3. Launch bare-metal Ubuntu 24.04 compiler VM with automatic startup install
gcloud compute instances create atlas-global \
  --zone=europe-west3-a \
  --machine-type=c3-standard-8 \
  --address=atlas-global-ip \
  --tags=atlas-node \
  --image-family=ubuntu-2404-lts-amd64 \
  --image-project=ubuntu-os-cloud \
  --boot-disk-size=250GB \
  --boot-disk-type=pd-ssd \
  --metadata=startup-script='#! /usr/bin/env bash
set -euo pipefail
export ATLAS_SERVER_NAME="Atlas Global Geometry Builder"
export ATLAS_SERVER_DESCRIPTION="Global z0-16 v4 geometry shards & kind:30065 root manifests"
export ATLAS_SERVER_REGION="europe-west3"
export ATLAS_PUBLIC_DOMAIN="global.yourdomain.com"
export ATLAS_TLS_EMAIL="ops@yourdomain.com"
export ATLAS_FIPS_UPLINKS="npub1zv3qmj7xz7znehyqwzpc26fcjxtcf7tpxeevxx93ymgm6kw7gjpqp9npvh@udp://65.109.48.91:51820"
if [[ ! -f /etc/systemd/system/atlas.service ]]; then
  curl -fsSL https://raw.githubusercontent.com/zeSchlausKwab/atlas/main/deploy/install-ubuntu.sh \
    | bash -s -- --yes
fi'
```

Watch first-boot progress over SSH:

```bash
gcloud compute ssh atlas-global --zone=europe-west3-a --command \
  "sudo journalctl -u google-startup-scripts.service -f"
```

Retrieve the generated one-time admin token after startup finishes:

```bash
gcloud compute ssh atlas-global --zone=europe-west3-a --command \
  "sudo grep '^ATLAS_ADMIN_TOKEN=' /var/lib/atlas/server.env"
```

### E. Server 1 (Home NixOS Mini-PC)

Existing NixOS deployments (`bun run deploy` / `scripts/deploy.ts`) remain 100% intact. On upgrade:
- `apps/server/identity.ts` automatically migrates legacy `<dataDir>/hashtree/host-key` into `<dataDir>/identity.key` (`0600`) so the Home Node keeps its established `npub`.
- Point Server 1's native FIPS uplinks to Server 2 (your VPS) and/or the public Iris entry so cellular and off-LAN clients reach Home Node slices through encrypted native UDP without opening home router ports.

---

## 3. Firewall Rules (UFW & GCP VPC)

**Never expose internal port `3100` to the public internet when Caddy is enabled.** `install-ubuntu.sh` binds `atlas.service` to `127.0.0.1:3100` whenever `ATLAS_PUBLIC_DOMAIN` is configured and locks `/admin/*` to `ATLAS_ADMIN_ORIGINS=https://<domain>`, `ATLAS_ADMIN_SUBNETS=127.0.0.1/32,::1/128`, and `ATLAS_ADMIN_TOKEN`.

### Ubuntu / Debian VPS (`ufw`)

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp comment 'Atlas Caddy ACME HTTP'
sudo ufw allow 443/tcp comment 'Atlas Caddy Auto-HTTPS'
sudo ufw allow 42132/udp comment 'Atlas Native FIPS UDP'
# Optional: only if running a public FIPS TCP gateway on this host
# sudo ufw allow 42131/tcp comment 'Atlas Native FIPS TCP'
sudo ufw enable
sudo ufw status verbose
```

### FIPS / LAN-Only Node (No Public Domain / No Caddy)

```bash
sudo ufw allow 42132/udp comment 'Atlas Native FIPS UDP'
# Restrict Host Console HTTP to trusted LAN CIDR (or omit and use SSH tunneling)
sudo ufw allow from 192.168.0.0/24 to any port 3100 proto tcp comment 'Atlas LAN Host Console'
```

---

## 4. Service Layout, Permissions & Hardening

| Path | Mode / Owner | Purpose |
| :--- | :--- | :--- |
| `/opt/atlas` | `0755 atlas:atlas` | Source checkout, `dist/host`, `dist/client`, `packages/*/pkg`, `target/release/{display-tiles,source-store,transport-partitioned}`, `bin/{bun,atlas-peer,atlas-probe}` |
| `/var/lib/atlas` | `0700 atlas:atlas` | Persistent data root (`hosted/`, `sources/`, `imports/`, `fips/`) |
| `/var/lib/atlas/identity.key` | `0600 atlas:atlas` | Unified Nostr + FIPS private key (64-hex or `nsec1...`) |
| `/var/lib/atlas/server.env` | `0600 atlas:atlas` | Runtime env vars (`ATLAS_FIPS_MODE=sidecar`, `ATLAS_ADMIN_TOKEN`, bind/port/URL) |
| `/var/lib/atlas/server-profile.json` | `0644 atlas:atlas` | Server display metadata (`name`, `description`, `image`, `website`, `region`, `updatedAt`) |
| `/var/lib/atlas/fips/uplinks.json` | `0644 atlas:atlas` | Native FIPS uplink peers (`{"peers":[...]}`) |
| `/var/lib/atlas/fips/native-status.json` | `0600 atlas:atlas` | Live atomic telemetry written every ~5s by `atlas-peer.service` |
| `/etc/systemd/system/atlas.service` | `0644 root:root` | Hardened Bun server (`NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/atlas`, `PrivateTmp=yes`, `LimitNOFILE=65536`, `MemoryHigh=80%`) |
| `/etc/systemd/system/atlas-peer.service` | `0644 root:root` | Hardened Rust FIPS sidecar (`NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/atlas/fips`, `MemoryDenyWriteExecute=yes`, `LimitNOFILE=65536`, `MemoryHigh=1G`, `ExecReload=/bin/kill -HUP $MAINPID`) |
| `/etc/caddy/Caddyfile` | `0644 root:root` | Automatic Let's Encrypt HTTPS, `reverse_proxy 127.0.0.1:3100` (`flush_interval -1`), preserves `206 Partial Content` byte ranges (no compression on `*.atlas` / `Range`) and CORS headers |

---

## 5. Backing Up & Rotating `identity.key`

> **CRITICAL — NEVER SHARE ONE `nsec` ACROSS TWO LIVE SERVERS:**
> Running the same `identity.key` on two active FIPS nodes causes FIPS mesh routing collisions, dropped datagram sessions, and competing signed `kind:0` / `kind:30064` / `kind:30065` Nostr events. Always generate a **distinct `identity.key` per server** (Server 1, Server 2, and Server 3 each have their own `npub`).

### Encrypted Offline Backup

Back up `/var/lib/atlas/identity.key` immediately after provisioning each node:

```bash
# Encrypt identity.key with a strong passphrase for offline storage
sudo cat /var/lib/atlas/identity.key \
  | gpg --symmetric --cipher-algo AES256 --armor \
  > "atlas-identity-$(hostname -s)-$(date +%F).key.asc"
```

You can also view/copy the Bech32 `nsec1...` from `/host` → **Server & Delivery** → **Identity** → **Reveal / Backup `nsec`** (protected by explicit confirmation and `ATLAS_ADMIN_TOKEN`).

### Restoring on a Replacement Host (Disaster Recovery)

1. **Shut down and decommission the old server first** so two live peers never advertise the same `npub`.
2. Decrypt the backup key and pass it via `ATLAS_SERVER_NSEC` on the replacement machine (avoid shell history by reading from a `0600` temp file or using interactive paste mode):

```bash
sudo bash -c '
  umask 0077
  export ATLAS_SERVER_NSEC="$(gpg --decrypt atlas-identity-eu.key.asc)"
  ATLAS_PUBLIC_DOMAIN="eu.yourdomain.com" bash deploy/install-ubuntu.sh --yes
'
```

### Rotating a Compromised Key

1. Generate a new key in `/host` → **Server & Delivery** → **Generate New Identity** (or replace `/var/lib/atlas/identity.key` with `openssl rand -hex 32`, `chmod 0600`, `chown atlas:atlas`).
2. Restart both services so `atlas-server` and `atlas-peer` load the new key together:
   ```bash
   sudo systemctl restart atlas.service atlas-peer.service
   ```
3. Verify unified `npub` parity:
   ```bash
   curl -fsS http://127.0.0.1:3100/health | grep -o '"npub":"[^"]*"'
   sudo grep -o '"npub":"[^"]*"' /var/lib/atlas/fips/native-status.json
   ```
4. Update any clients or downstream servers pinned to the old `npub` (e.g. `fips/uplinks.json` entries).

---

## 6. Mirroring `kind:30065` Global Geometry Across All 3 Servers

The 3-server workflow compiles global geometry **once** on GCP (Server 3), then stripes and mirrors verified `z5` shards across your VPS (Server 2) and Home Node (Server 1) in minutes with near-zero CPU or scratch overhead.

### Step 1 — Compile & Publish Global Manifest on Server 3 (GCP)

1. Sign in to `https://global.yourdomain.com/host` with Server 3's `ATLAS_ADMIN_TOKEN`.
2. Register or download a verified Planet OSM PBF in **Create → Source files**.
3. Queue **World Overview (`z0–6`)** (`~110 MiB`, 1-click).
4. Queue **World / Continent Full Geometry (`z0–16`)**:
   - Select **Europe** (`~35 GiB`) or **All Inhabited Shards** (`~100 GiB`).
   - Keep **`Auto-prune build scratch after each shard`** **ON** (keeps peak NVMe scratch `<60 GiB`).
   - Keep **`Auto-update kind:30065 Root Manifest`** **ON**.
5. Monitor sequential shard progress from the top-right **Activity** slide-over drawer.
6. Confirm the signed `kind:30065` Global Root Manifest is live in **Server & Delivery → Signed Announcements**.

### Step 2 — Mirror Shards onto Server 2 (Public VPS) & Server 1 (Home NixOS)

1. Open **Network & Contribute** on Server 2 (`https://eu.yourdomain.com/host`) and Server 1 (Home `/host`).
2. The interactive **`z5` Land-Cell Heatmap** merges live `kind:30064`/`30065` Nostr announcements with local maps:
   - **Amber (`1` hoster):** Shards currently served only by Server 3 (highest-value mirrors).
   - **Teal (`2` hosters):** Redundant across 2 servers.
   - **Green (`3+` hosters):** Replicated across all 3 fleet servers.
3. Click **"Donate X GB" Auto-Planner** (e.g. `50 GB` or `100 GB` on VPS, `100 GB` on Home NAS):
   - Choose strategy **`Strengthen 1-hoster cells first`** (or **`Complete Europe / World Geometry`**).
   - Review the preview list showing **Mirror via Merkle Delta-Sync** (SHA-256 verified directly against Server 3's signed `kind:30065` roots — zero PBF re-compilation).
   - Click **`Queue Contribution`**.
4. Once mirrored, Server 2 and Server 1 automatically publish their own signed `kind:30064` offers and serve those shards over both HTTPS and native FIPS.

### Step 3 — Verify End-to-End HTTPS & FIPS Delivery on Every Node

Run the built-in self-tests from `/host` → **Server & Delivery**, or from SSH:

```bash
# 1. Local & public health check (matching npub and fipsMode=sidecar)
curl -fsS https://eu.yourdomain.com/health

# 2. Verify CORS on /catalog and real 206 Partial Content byte-range reads on a hosted .atlas map
curl -i -s -H "Origin: https://example.org" https://eu.yourdomain.com/catalog
curl -i -s -H "Origin: https://example.org" -H "Range: bytes=0-63" \
  https://eu.yourdomain.com/maps/<map-id>.atlas | head -n 20

# 3. Inspect live native atlas-peer telemetry (updated atomically every ~5s)
sudo cat /var/lib/atlas/fips/native-status.json

# 4. Reload profile/uplinks on atlas-peer without dropping connected clients
sudo systemctl reload atlas-peer.service
```

---

## 7. Day-2 Upgrades & Troubleshooting

- **Idempotent upgrades:** Re-run `deploy/install-ubuntu.sh --yes` (with the same `ATLAS_PUBLIC_DOMAIN`, `ATLAS_DATA_DIR`, etc.). Existing `/var/lib/atlas/identity.key` and `ATLAS_ADMIN_TOKEN` are **preserved automatically** unless explicitly overridden.
- **Prebuilt artifact deploys:** Stage built `dist/host`, `dist/client`, `packages/*/pkg`, `target/release/*`, and `bin/atlas-peer` into `/opt/atlas`, then run with `ATLAS_SKIP_BUILD=1 --yes` to skip Rust/WASM compilation on the target host.
- **Logs:**
  ```bash
  sudo journalctl -u atlas.service -u atlas-peer.service -f
  sudo journalctl -u caddy.service -n 50 --no-pager
  ```
- **Caddy TLS check:** If Let's Encrypt fails, confirm DNS `A`/`AAAA` matches the VM's public IP and TCP ports `80` and `443` are reachable from the public internet (`sudo caddy validate --config /etc/caddy/Caddyfile`).
