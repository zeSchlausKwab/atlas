#!/usr/bin/env bash
# Bare-metal Ubuntu 22.04/24.04 & Debian 12+ installer for Atlas Host Console v4
# No Docker — installs native Bun, Rust binaries (display-tiles, source-store,
# transport-partitioned, atlas-peer), hardened systemd units, and optional Caddy
# automatic Let's Encrypt HTTPS.
#
# Modes:
#   Interactive (30-second bootstrap): sudo bash deploy/install-ubuntu.sh
#   Non-interactive / cloud-init:      sudo ATLAS_PUBLIC_DOMAIN=eu.example.com bash deploy/install-ubuntu.sh --yes
#   Dry-run (validate & preview):      bash deploy/install-ubuntu.sh --dry-run --yes
set -euo pipefail

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
fi

# ---------------------------------------------------------------------------
# Defaults (overridable via environment variables or CLI flags)
# ---------------------------------------------------------------------------
DRY_RUN=0
ASSUME_YES=0

ATLAS_SERVER_NAME="${ATLAS_SERVER_NAME:-}"
ATLAS_SERVER_DESCRIPTION="${ATLAS_SERVER_DESCRIPTION:-}"
ATLAS_SERVER_IMAGE="${ATLAS_SERVER_IMAGE:-}"
ATLAS_SERVER_WEBSITE="${ATLAS_SERVER_WEBSITE:-}"
ATLAS_SERVER_REGION="${ATLAS_SERVER_REGION:-}"
PROFILE_EXPLICIT=0
if [[ -n "${ATLAS_SERVER_NAME}" || -n "${ATLAS_SERVER_DESCRIPTION}" || -n "${ATLAS_SERVER_IMAGE}" || -n "${ATLAS_SERVER_WEBSITE}" || -n "${ATLAS_SERVER_REGION}" ]]; then
  PROFILE_EXPLICIT=1
fi
ATLAS_PUBLIC_DOMAIN="${ATLAS_PUBLIC_DOMAIN:-}"
ATLAS_TLS_EMAIL="${ATLAS_TLS_EMAIL:-}"
ATLAS_CADDY_MODE="${ATLAS_CADDY_MODE:-auto}"
ATLAS_CADDYFILE="${ATLAS_CADDYFILE:-/etc/caddy/Caddyfile}"
ATLAS_SERVER_NSEC="${ATLAS_SERVER_NSEC:-}"
ATLAS_ADMIN_TOKEN="${ATLAS_ADMIN_TOKEN:-}"
ATLAS_ADMIN_ORIGINS="${ATLAS_ADMIN_ORIGINS:-}"
ATLAS_ADMIN_SUBNETS="${ATLAS_ADMIN_SUBNETS:-}"

ATLAS_DATA_DIR="${ATLAS_DATA_DIR:-/var/lib/atlas}"
ATLAS_INSTALL_DIR="${ATLAS_INSTALL_DIR:-/opt/atlas}"
ATLAS_USER="${ATLAS_USER:-atlas}"
ATLAS_GROUP="${ATLAS_GROUP:-atlas}"
ATLAS_PORT="${ATLAS_PORT:-3100}"
ATLAS_BIND="${ATLAS_BIND:-}"
ATLAS_BIND_EXPLICIT=0
if [[ -n "${ATLAS_BIND}" ]]; then
  ATLAS_BIND_EXPLICIT=1
fi

ATLAS_HTTP_DELIVERY="${ATLAS_HTTP_DELIVERY:-}"
ATLAS_HTTP_DELIVERY_EXPLICIT=0
if [[ -n "${ATLAS_HTTP_DELIVERY}" ]]; then
  ATLAS_HTTP_DELIVERY_EXPLICIT=1
fi
ATLAS_EMBED_CLIENT="${ATLAS_EMBED_CLIENT:-1}"
ATLAS_PUBLIC_URL="${ATLAS_PUBLIC_URL:-}"

ATLAS_FIPS_TRANSPORT="${ATLAS_FIPS_TRANSPORT:-udp}"
ATLAS_FIPS_PORT="${ATLAS_FIPS_PORT:-42132}"
ATLAS_FIPS_TCP_PORT="${ATLAS_FIPS_TCP_PORT:-42131}"
ATLAS_FIPS_BIND="${ATLAS_FIPS_BIND:-}"
ATLAS_FIPS_VISIBLE="${ATLAS_FIPS_VISIBLE:-}"
ATLAS_FIPS_UPLINKS="${ATLAS_FIPS_UPLINKS:-}"
UPLINKS_EXPLICIT=0
if [[ -n "${ATLAS_FIPS_UPLINKS}" ]]; then
  UPLINKS_EXPLICIT=1
fi

ATLAS_REPO_URL="${ATLAS_REPO_URL:-https://github.com/zeSchlausKwab/atlas.git}"
ATLAS_REPO_REF="${ATLAS_REPO_REF:-main}"
ATLAS_SOURCE_DIR="${ATLAS_SOURCE_DIR:-}"
ATLAS_SKIP_BUILD="${ATLAS_SKIP_BUILD:-0}"
ATLAS_PRUNE_BUILD_CACHE="${ATLAS_PRUNE_BUILD_CACHE:-0}"
ATLAS_COMPILER_WORKERS="${ATLAS_COMPILER_WORKERS:-}"
ATLAS_BUN_VERSION_EXPLICIT=0
if [[ -n "${ATLAS_BUN_VERSION:-}" ]]; then
  ATLAS_BUN_VERSION_EXPLICIT=1
fi
ATLAS_BUN_VERSION="${ATLAS_BUN_VERSION:-1.3.11}"
ATLAS_BUN_LEGACY_SSE_VERSION="${ATLAS_BUN_LEGACY_SSE_VERSION:-1.3.8}"
ATLAS_MEMORY_HIGH="${ATLAS_MEMORY_HIGH:-80%}"
ATLAS_PEER_MEMORY_HIGH="${ATLAS_PEER_MEMORY_HIGH:-2G}"

DEFAULT_HOSTNAME="$(hostname -s 2>/dev/null || echo atlas)"
GENERATED_TOKEN=0
PRESERVED_TOKEN=0
IDENTITY_SOURCE="generate"
IDENTITY_FORMAT="64-hex"
IDENTITY_VALUE=""
UPLINKS_JSON=""
DERIVED_NPUB=""

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
log()  { printf '[atlas-install] %s\n' "$*"; }
warn() { printf '[atlas-install] WARNING: %s\n' "$*" >&2; }
die()  { printf '[atlas-install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: install-ubuntu.sh [OPTIONS]

Bare-metal Ubuntu 22.04/24.04 & Debian 12+ installer for Atlas + native atlas-peer + optional Caddy Auto-HTTPS.

Options:
  -y, --yes, --non-interactive  Run without interactive prompts (cloud-init / CI mode)
  --dry-run                     Validate inputs and print rendered configs without touching the host
  --name <name>                 Server display name (ATLAS_SERVER_NAME)
  --description <text>          Server description (ATLAS_SERVER_DESCRIPTION)
  --image <url>                 Server avatar/banner image URL (ATLAS_SERVER_IMAGE)
  --website <url>               Server website URL (ATLAS_SERVER_WEBSITE)
  --region <region>             Server region label (ATLAS_SERVER_REGION)
  --domain <domain>             Public domain for Caddy Auto-HTTPS (ATLAS_PUBLIC_DOMAIN)
  --tls-email <email>           Optional Let's Encrypt ACME email (ATLAS_TLS_EMAIL)
  --caddy-mode <mode>           Caddyfile mode: auto|replace|append|skip (default: auto)
  --caddyfile <path>            Caddyfile path (default: /etc/caddy/Caddyfile)
  --data-dir <path>             Persistent data directory (default: /var/lib/atlas)
  --install-dir <path>          Application install directory (default: /opt/atlas)
  --port <port>                 Internal Atlas HTTP port (default: 3100)
  --bind <ip>                   Atlas HTTP bind IP (default: 127.0.0.1 with Caddy, else 0.0.0.0)
  --fips-visible <ip:port>      Publicly advertised FIPS socket (ATLAS_FIPS_VISIBLE)
  --uplinks <spec>              FIPS uplinks (npub1...@udp://IP:PORT[,...] or JSON/file path)
  --repo-url <url>              Git repository URL (ATLAS_REPO_URL)
  --repo-ref <ref>              Git branch/tag/commit (ATLAS_REPO_REF)
  --skip-build                  Skip git clone and Bun/Rust/WASM builds (ATLAS_SKIP_BUILD=1)
  --prune-build-cache           Remove Cargo intermediate caches after build (ATLAS_PRUNE_BUILD_CACHE=1)
  -h, --help                    Show this help text

Environment variables:
  ATLAS_SERVER_NAME, ATLAS_SERVER_DESCRIPTION, ATLAS_SERVER_IMAGE,
  ATLAS_SERVER_WEBSITE, ATLAS_SERVER_REGION, ATLAS_PUBLIC_DOMAIN,
  ATLAS_TLS_EMAIL, ATLAS_SERVER_NSEC, ATLAS_ADMIN_TOKEN, ATLAS_DATA_DIR,
  ATLAS_INSTALL_DIR, ATLAS_PORT, ATLAS_BIND, ATLAS_FIPS_UPLINKS,
  ATLAS_REPO_URL, ATLAS_REPO_REF, ATLAS_SKIP_BUILD, ATLAS_BUN_VERSION
EOF
}

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

to_lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

json_escape() {
  local s="$1"
  local i ch out=""
  local len=${#s}
  for ((i = 0; i < len; i++)); do
    ch="${s:i:1}"
    case "$ch" in
      '\')   out="${out}\\\\" ;;
      '"')   out="${out}\\\"" ;;
      $'\t') out="${out}\\t" ;;
      $'\r') out="${out}\\r" ;;
      $'\n') out="${out}\\n" ;;
      *)     out="${out}${ch}" ;;
    esac
  done
  printf '%s' "$out"
}

# Pure-bash exact token replacement (immune to sed delimiters, '&', and bash 5.2 patsub_replacement)
replace_all() {
  local content="$1"
  local token="$2"
  local replacement="$3"
  local result=""
  while [[ "$content" == *"$token"* ]]; do
    result="${result}${content%%"$token"*}${replacement}"
    content="${content#*"$token"}"
  done
  printf '%s' "${result}${content}"
}

read_file_preserve_newlines() {
  local path="$1"
  local data
  data="$(cat "$path"; printf x)"
  printf '%s' "${data%x}"
}

generate_random_hex32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    printf '\n'
  fi
}

validate_abs_dir() {
  local label="$1"
  local value="$2"
  [[ -n "$value" ]] || die "${label} must not be empty"
  [[ "$value" == /* ]] || die "${label} must be an absolute path: ${value}"
  [[ "$value" != "/" ]] || die "${label} must not be /"
  [[ "$value" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "${label} contains unsupported characters: ${value}"
  case "/$value/" in
    */../*) die "${label} must not contain '..' path traversal: ${value}" ;;
  esac
}

validate_port() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^[0-9]+$ ]] || die "${label} must be an integer: ${value}"
  (( value >= 1024 && value <= 65535 )) || die "${label} must be between 1024 and 65535: ${value}"
}

validate_bind_ip() {
  local label="$1"
  local value="$2"
  if [[ "$value" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    local IFS='.'
    local o1 o2 o3 o4
    read -r o1 o2 o3 o4 <<< "$value"
    (( o1 <= 255 && o2 <= 255 && o3 <= 255 && o4 <= 255 )) || die "Invalid IPv4 address for ${label}: ${value}"
    return 0
  fi
  if [[ "$value" == *:* && "$value" =~ ^[0-9a-fA-F:]+$ ]]; then
    return 0
  fi
  die "${label} must be a numeric IPv4 or IPv6 address: ${value}"
}

normalize_and_validate_domain() {
  local raw="$1"
  raw="$(trim "$raw")"
  if [[ -z "$raw" ]]; then
    printf ''
    return 0
  fi
  raw="$(to_lower "$raw")"
  raw="${raw#https://}"
  raw="${raw#http://}"
  raw="${raw%/}"
  if [[ ! "$raw" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]]; then
    die "Invalid ATLAS_PUBLIC_DOMAIN '${1}': expected a DNS hostname such as maps.example.com"
  fi
  printf '%s' "$raw"
}

validate_optional_http_url() {
  local label="$1"
  local value="$2"
  [[ -z "$value" ]] && return 0
  if [[ ! "$value" =~ ^https?://[^[:space:]]+$ ]]; then
    die "${label} must be an http:// or https:// URL without spaces: ${value}"
  fi
}

validate_identity_secret() {
  local raw="$1"
  local cleaned
  cleaned="$(trim "$raw")"
  if [[ "$cleaned" =~ ^nsec1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$ ]]; then
    IDENTITY_FORMAT="nsec"
    IDENTITY_VALUE="$cleaned"
    return 0
  fi
  if [[ "$cleaned" =~ ^[0-9a-fA-F]{64}$ ]]; then
    local lower
    lower="$(to_lower "$cleaned")"
    if [[ "$lower" == "0000000000000000000000000000000000000000000000000000000000000000" ]]; then
      die "ATLAS_SERVER_NSEC must not be all zeros"
    fi
    IDENTITY_FORMAT="64-hex"
    IDENTITY_VALUE="$lower"
    return 0
  fi
  die "Invalid ATLAS_SERVER_NSEC: expected Bech32 nsec1... (63 chars) or 64-character hex private key"
}

validate_socket_addr() {
  local addr="$1"
  local host port
  if [[ "$addr" =~ ^\[([0-9a-fA-F:]+)\]:([0-9]+)$ ]]; then
    host="${BASH_REMATCH[1]}"
    port="${BASH_REMATCH[2]}"
    validate_bind_ip "FIPS uplink IPv6" "$host"
    (( port >= 1 && port <= 65535 )) || die "Invalid uplink port: ${addr}"
    return 0
  fi
  if [[ "$addr" =~ ^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([0-9]+)$ ]]; then
    host="${BASH_REMATCH[1]}"
    port="${BASH_REMATCH[2]}"
    validate_bind_ip "FIPS uplink IPv4" "$host"
    [[ "$host" != "0.0.0.0" ]] || die "FIPS uplink address must not be 0.0.0.0: ${addr}"
    (( port >= 1 && port <= 65535 )) || die "Invalid uplink port: ${addr}"
    return 0
  fi
  die "FIPS uplink address must be numeric IP:port (no hostnames): ${addr}"
}

build_uplinks_json() {
  local spec
  spec="$(trim "$1")"
  if [[ -z "$spec" ]]; then
    printf '{\n  "peers": []\n}\n'
    return 0
  fi
  # Existing JSON file path
  if [[ -f "$spec" ]]; then
    local content
    content="$(cat "$spec")"
    [[ "$content" == *'"peers"'* ]] || die "Uplinks file does not contain a \"peers\" array: ${spec}"
    printf '%s\n' "$content"
    return 0
  fi
  # Raw JSON payload
  if [[ "$spec" == \{* ]]; then
    [[ "$spec" == *'"peers"'* ]] || die "Raw ATLAS_FIPS_UPLINKS JSON must contain a \"peers\" key"
    printf '%s\n' "$spec"
    return 0
  fi

  # Comma-separated shorthand: npub1...@udp://IP:PORT or udp://npub1...@IP:PORT
  local entries=()
  local IFS=','
  read -r -a entries <<< "$spec"
  local json_items=""
  local count=0
  local raw item npub transport address
  for raw in "${entries[@]}"; do
    item="$(trim "$raw")"
    [[ -z "$item" ]] && continue
    if [[ "$item" =~ ^(npub1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58})@(udp|tcp)://(.+)$ ]]; then
      npub="${BASH_REMATCH[1]}"
      transport="${BASH_REMATCH[2]}"
      address="${BASH_REMATCH[3]}"
    elif [[ "$item" =~ ^(udp|tcp)://(npub1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58})@(.+)$ ]]; then
      transport="${BASH_REMATCH[1]}"
      npub="${BASH_REMATCH[2]}"
      address="${BASH_REMATCH[3]}"
    elif [[ "$item" =~ ^(npub1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58})\|(udp|tcp)\|(.+)$ ]]; then
      npub="${BASH_REMATCH[1]}"
      transport="${BASH_REMATCH[2]}"
      address="${BASH_REMATCH[3]}"
    else
      die "Invalid ATLAS_FIPS_UPLINKS entry '${item}'. Expected npub1...@udp://IP:PORT, npub1...@tcp://IP:PORT, JSON, or file path."
    fi
    validate_socket_addr "$address"
    if (( count > 0 )); then
      json_items="${json_items},
"
    fi
    json_items="${json_items}    {
      \"peer\": \"${npub}\",
      \"transport\": \"${transport}\",
      \"address\": \"$(json_escape "$address")\"
    }"
    count=$((count + 1))
  done

  if (( count == 0 )); then
    printf '{\n  "peers": []\n}\n'
  else
    printf '{\n  "peers": [\n%s\n  ]\n}\n' "$json_items"
  fi
}

find_template() {
  local rel="$1"
  if [[ -n "$SCRIPT_DIR" && -f "${SCRIPT_DIR}/${rel}" ]]; then
    printf '%s' "${SCRIPT_DIR}/${rel}"
  elif [[ -f "${ATLAS_INSTALL_DIR}/deploy/${rel}" ]]; then
    printf '%s' "${ATLAS_INSTALL_DIR}/deploy/${rel}"
  else
    die "Required template not found: deploy/${rel} (run from an Atlas checkout or without --skip-build)"
  fi
}

validate_unix_name() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "${label} must be a valid POSIX user/group name: ${value}"
}

validate_bind_socket_addr() {
  local label="$1"
  local addr="$2"
  local host port
  if [[ "$addr" =~ ^\[([0-9a-fA-F:]+)\]:([0-9]+)$ ]]; then
    host="${BASH_REMATCH[1]}"
    port="${BASH_REMATCH[2]}"
    validate_bind_ip "$label" "$host"
    (( port >= 1 && port <= 65535 )) || die "Invalid port in ${label}: ${addr}"
    return 0
  fi
  if [[ "$addr" =~ ^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([0-9]+)$ ]]; then
    host="${BASH_REMATCH[1]}"
    port="${BASH_REMATCH[2]}"
    validate_bind_ip "$label" "$host"
    (( port >= 1 && port <= 65535 )) || die "Invalid port in ${label}: ${addr}"
    return 0
  fi
  die "${label} must be numeric IP:port (e.g. 0.0.0.0:42132): ${addr}"
}

validate_memory_limit() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^[0-9]+(%|[KMGT])?$ ]] || die "${label} must be a systemd memory value like 80%, 1G, or 512M: ${value}"
}

validate_bool_flag() {
  local label="$1"
  local value="$2"
  [[ "$value" == "0" || "$value" == "1" ]] || die "${label} must be 0 or 1: ${value}"
}

prompt_value() {
  local label="$1"
  local default_val="$2"
  local secret_mode="${3:-0}"
  local reply=""
  if [[ -n "$default_val" && "$secret_mode" == "0" ]]; then
    printf '%s [%s]: ' "$label" "$default_val" >&2
  else
    printf '%s: ' "$label" >&2
  fi
  if [[ "$secret_mode" == "1" && -t 0 ]]; then
    IFS= read -rs reply || true
    printf '\n' >&2
  else
    IFS= read -r reply || true
  fi
  reply="$(trim "$reply")"
  if [[ -z "$reply" ]]; then
    printf '%s' "$default_val"
  else
    printf '%s' "$reply"
  fi
}

# ---------------------------------------------------------------------------
# Parse CLI arguments
# ---------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes|--non-interactive)
      ASSUME_YES=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --name)
      [[ $# -ge 2 ]] || die "--name requires a value"
      ATLAS_SERVER_NAME="$2"
      PROFILE_EXPLICIT=1
      shift 2
      ;;
    --name=*)
      ATLAS_SERVER_NAME="${1#*=}"
      PROFILE_EXPLICIT=1
      shift
      ;;
    --description)
      [[ $# -ge 2 ]] || die "--description requires a value"
      ATLAS_SERVER_DESCRIPTION="$2"
      PROFILE_EXPLICIT=1
      shift 2
      ;;
    --description=*)
      ATLAS_SERVER_DESCRIPTION="${1#*=}"
      PROFILE_EXPLICIT=1
      shift
      ;;
    --image)
      [[ $# -ge 2 ]] || die "--image requires a value"
      ATLAS_SERVER_IMAGE="$2"
      PROFILE_EXPLICIT=1
      shift 2
      ;;
    --image=*)
      ATLAS_SERVER_IMAGE="${1#*=}"
      PROFILE_EXPLICIT=1
      shift
      ;;
    --website)
      [[ $# -ge 2 ]] || die "--website requires a value"
      ATLAS_SERVER_WEBSITE="$2"
      PROFILE_EXPLICIT=1
      shift 2
      ;;
    --website=*)
      ATLAS_SERVER_WEBSITE="${1#*=}"
      PROFILE_EXPLICIT=1
      shift
      ;;
    --region)
      [[ $# -ge 2 ]] || die "--region requires a value"
      ATLAS_SERVER_REGION="$2"
      PROFILE_EXPLICIT=1
      shift 2
      ;;
    --region=*)
      ATLAS_SERVER_REGION="${1#*=}"
      PROFILE_EXPLICIT=1
      shift
      ;;
    --domain)
      [[ $# -ge 2 ]] || die "--domain requires a value"
      ATLAS_PUBLIC_DOMAIN="$2"
      shift 2
      ;;
    --domain=*)
      ATLAS_PUBLIC_DOMAIN="${1#*=}"
      shift
      ;;
    --tls-email)
      [[ $# -ge 2 ]] || die "--tls-email requires a value"
      ATLAS_TLS_EMAIL="$2"
      shift 2
      ;;
    --tls-email=*)
      ATLAS_TLS_EMAIL="${1#*=}"
      shift
      ;;
    --caddy-mode)
      [[ $# -ge 2 ]] || die "--caddy-mode requires a value"
      ATLAS_CADDY_MODE="$2"
      shift 2
      ;;
    --caddy-mode=*)
      ATLAS_CADDY_MODE="${1#*=}"
      shift
      ;;
    --caddyfile)
      [[ $# -ge 2 ]] || die "--caddyfile requires a value"
      ATLAS_CADDYFILE="$2"
      shift 2
      ;;
    --caddyfile=*)
      ATLAS_CADDYFILE="${1#*=}"
      shift
      ;;
    --fips-visible)
      [[ $# -ge 2 ]] || die "--fips-visible requires a value"
      ATLAS_FIPS_VISIBLE="$2"
      shift 2
      ;;
    --fips-visible=*)
      ATLAS_FIPS_VISIBLE="${1#*=}"
      shift
      ;;
    --data-dir)
      [[ $# -ge 2 ]] || die "--data-dir requires a value"
      ATLAS_DATA_DIR="$2"
      shift 2
      ;;
    --data-dir=*)
      ATLAS_DATA_DIR="${1#*=}"
      shift
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || die "--install-dir requires a value"
      ATLAS_INSTALL_DIR="$2"
      shift 2
      ;;
    --install-dir=*)
      ATLAS_INSTALL_DIR="${1#*=}"
      shift
      ;;
    --port)
      [[ $# -ge 2 ]] || die "--port requires a value"
      ATLAS_PORT="$2"
      shift 2
      ;;
    --port=*)
      ATLAS_PORT="${1#*=}"
      shift
      ;;
    --bind)
      [[ $# -ge 2 ]] || die "--bind requires a value"
      ATLAS_BIND="$2"
      ATLAS_BIND_EXPLICIT=1
      shift 2
      ;;
    --bind=*)
      ATLAS_BIND="${1#*=}"
      ATLAS_BIND_EXPLICIT=1
      shift
      ;;
    --uplinks)
      [[ $# -ge 2 ]] || die "--uplinks requires a value"
      ATLAS_FIPS_UPLINKS="$2"
      UPLINKS_EXPLICIT=1
      shift 2
      ;;
    --uplinks=*)
      ATLAS_FIPS_UPLINKS="${1#*=}"
      UPLINKS_EXPLICIT=1
      shift
      ;;
    --repo-url)
      [[ $# -ge 2 ]] || die "--repo-url requires a value"
      ATLAS_REPO_URL="$2"
      shift 2
      ;;
    --repo-url=*)
      ATLAS_REPO_URL="${1#*=}"
      shift
      ;;
    --repo-ref)
      [[ $# -ge 2 ]] || die "--repo-ref requires a value"
      ATLAS_REPO_REF="$2"
      shift 2
      ;;
    --repo-ref=*)
      ATLAS_REPO_REF="${1#*=}"
      shift
      ;;
    --skip-build)
      ATLAS_SKIP_BUILD=1
      shift
      ;;
    --prune-build-cache)
      ATLAS_PRUNE_BUILD_CACHE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

# ---------------------------------------------------------------------------
# 30-second interactive bootstrap (skipped when --yes / --non-interactive)
# ---------------------------------------------------------------------------
run_interactive_prompts() {
  printf '\n' >&2
  printf '=== Atlas Bare-Metal Ubuntu/Debian Setup ===\n' >&2
  printf 'Press Enter to accept any [default].\n\n' >&2

  local default_name="${ATLAS_SERVER_NAME:-Atlas Node (${DEFAULT_HOSTNAME})}"
  local default_desc="${ATLAS_SERVER_DESCRIPTION:-Self-hosted Atlas v4 map server}"

  ATLAS_SERVER_NAME="$(prompt_value "1/7 Server Name" "$default_name")"
  ATLAS_SERVER_DESCRIPTION="$(prompt_value "2/7 Server Description" "$default_desc")"
  ATLAS_SERVER_IMAGE="$(prompt_value "3/7 Avatar/Banner Image URL (optional)" "$ATLAS_SERVER_IMAGE")"
  ATLAS_PUBLIC_DOMAIN="$(prompt_value "4/7 Public Domain for Caddy Auto-HTTPS (blank for FIPS/LAN-only)" "$ATLAS_PUBLIC_DOMAIN")"

  if [[ -z "$ATLAS_SERVER_NSEC" ]]; then
    local id_choice
    id_choice="$(prompt_value "5/7 Identity Key — (1) Generate new key or (2) Paste existing nsec/64-hex" "1")"
    if [[ "$id_choice" == "2" || "$id_choice" == "import" || "$id_choice" == "paste" ]]; then
      ATLAS_SERVER_NSEC="$(prompt_value "    Paste existing nsec1... or 64-hex private key (never share across live nodes)" "" 1)"
      [[ -n "$ATLAS_SERVER_NSEC" ]] || die "No private key provided for identity import"
    fi
  fi

  ATLAS_FIPS_UPLINKS="$(prompt_value "6/7 Optional FIPS Uplinks (npub1...@udp://IP:PORT, comma-separated, or blank)" "$ATLAS_FIPS_UPLINKS")"
  ATLAS_DATA_DIR="$(prompt_value "7/7 Persistent Storage Directory" "$ATLAS_DATA_DIR")"
  printf '\n' >&2
}

if (( ASSUME_YES == 0 )); then
  run_interactive_prompts
fi

# ---------------------------------------------------------------------------
# Normalize defaults & validate all inputs (fail closed before touching disk)
# ---------------------------------------------------------------------------
ATLAS_SERVER_NAME="$(trim "${ATLAS_SERVER_NAME:-Atlas Node (${DEFAULT_HOSTNAME})}")"
ATLAS_SERVER_DESCRIPTION="$(trim "${ATLAS_SERVER_DESCRIPTION:-Self-hosted Atlas v4 map server}")"
ATLAS_SERVER_IMAGE="$(trim "$ATLAS_SERVER_IMAGE")"
ATLAS_SERVER_REGION="$(trim "$ATLAS_SERVER_REGION")"
ATLAS_PUBLIC_DOMAIN="$(normalize_and_validate_domain "$ATLAS_PUBLIC_DOMAIN")"
ATLAS_TLS_EMAIL="$(trim "$ATLAS_TLS_EMAIL")"

validate_unix_name "ATLAS_USER" "$ATLAS_USER"
validate_unix_name "ATLAS_GROUP" "$ATLAS_GROUP"
validate_abs_dir "ATLAS_DATA_DIR" "$ATLAS_DATA_DIR"
validate_abs_dir "ATLAS_INSTALL_DIR" "$ATLAS_INSTALL_DIR"
validate_port "ATLAS_PORT" "$ATLAS_PORT"
validate_port "ATLAS_FIPS_PORT" "$ATLAS_FIPS_PORT"
validate_port "ATLAS_FIPS_TCP_PORT" "$ATLAS_FIPS_TCP_PORT"
validate_bool_flag "ATLAS_SKIP_BUILD" "$ATLAS_SKIP_BUILD"
validate_bool_flag "ATLAS_PRUNE_BUILD_CACHE" "$ATLAS_PRUNE_BUILD_CACHE"
validate_bool_flag "ATLAS_EMBED_CLIENT" "$ATLAS_EMBED_CLIENT"
validate_abs_dir "ATLAS_CADDYFILE" "$ATLAS_CADDYFILE"
case "$ATLAS_CADDY_MODE" in
  auto|replace|append|skip) ;;
  *) die "ATLAS_CADDY_MODE must be one of auto, replace, append, skip: ${ATLAS_CADDY_MODE}" ;;
esac
if [[ -n "$ATLAS_COMPILER_WORKERS" ]]; then
  [[ "$ATLAS_COMPILER_WORKERS" =~ ^[1-8]$ ]] || die "ATLAS_COMPILER_WORKERS must be an integer 1..8: ${ATLAS_COMPILER_WORKERS}"
fi
validate_memory_limit "ATLAS_MEMORY_HIGH" "$ATLAS_MEMORY_HIGH"
validate_memory_limit "ATLAS_PEER_MEMORY_HIGH" "$ATLAS_PEER_MEMORY_HIGH"

if [[ -n "$ATLAS_TLS_EMAIL" ]]; then
  [[ "$ATLAS_TLS_EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || \
    die "Invalid ATLAS_TLS_EMAIL: ${ATLAS_TLS_EMAIL}"
fi

if [[ "$ATLAS_FIPS_TRANSPORT" != "udp" && "$ATLAS_FIPS_TRANSPORT" != "tcp" ]]; then
  die "ATLAS_FIPS_TRANSPORT must be 'udp' or 'tcp': ${ATLAS_FIPS_TRANSPORT}"
fi

if (( ATLAS_BIND_EXPLICIT == 0 )); then
  if [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then
    ATLAS_BIND="127.0.0.1"
  else
    ATLAS_BIND="0.0.0.0"
  fi
fi
validate_bind_ip "ATLAS_BIND" "$ATLAS_BIND"

if (( ATLAS_HTTP_DELIVERY_EXPLICIT == 0 )); then
  if [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then
    ATLAS_HTTP_DELIVERY="1"
  else
    ATLAS_HTTP_DELIVERY="0"
  fi
fi
validate_bool_flag "ATLAS_HTTP_DELIVERY" "$ATLAS_HTTP_DELIVERY"

if [[ -z "$ATLAS_PUBLIC_URL" && -n "$ATLAS_PUBLIC_DOMAIN" ]]; then
  ATLAS_PUBLIC_URL="https://${ATLAS_PUBLIC_DOMAIN}"
fi
if [[ -z "$ATLAS_SERVER_WEBSITE" && -n "$ATLAS_PUBLIC_URL" ]]; then
  ATLAS_SERVER_WEBSITE="$ATLAS_PUBLIC_URL"
fi

validate_optional_http_url "ATLAS_SERVER_IMAGE" "$ATLAS_SERVER_IMAGE"
validate_optional_http_url "ATLAS_SERVER_WEBSITE" "$ATLAS_SERVER_WEBSITE"
validate_optional_http_url "ATLAS_PUBLIC_URL" "$ATLAS_PUBLIC_URL"

if [[ -n "$ATLAS_ADMIN_ORIGINS" || -n "$ATLAS_ADMIN_SUBNETS" ]]; then
  [[ -n "$ATLAS_ADMIN_ORIGINS" && -n "$ATLAS_ADMIN_SUBNETS" ]] || \
    die "Set both ATLAS_ADMIN_ORIGINS and ATLAS_ADMIN_SUBNETS together"
elif [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then
  ATLAS_ADMIN_ORIGINS="https://${ATLAS_PUBLIC_DOMAIN}"
  ATLAS_ADMIN_SUBNETS="127.0.0.1/32,::1/128"
fi

if [[ -z "$ATLAS_FIPS_BIND" ]]; then
  if [[ "$ATLAS_FIPS_TRANSPORT" == "tcp" ]]; then
    ATLAS_FIPS_BIND="0.0.0.0:${ATLAS_FIPS_TCP_PORT}"
  else
    ATLAS_FIPS_BIND="0.0.0.0:${ATLAS_FIPS_PORT}"
  fi
fi
if [[ -z "$ATLAS_FIPS_VISIBLE" ]]; then
  ATLAS_FIPS_VISIBLE="$ATLAS_FIPS_BIND"
fi
validate_bind_socket_addr "ATLAS_FIPS_BIND" "$ATLAS_FIPS_BIND"
validate_bind_socket_addr "ATLAS_FIPS_VISIBLE" "$ATLAS_FIPS_VISIBLE"

# Identity key resolution
if [[ -n "$ATLAS_SERVER_NSEC" ]]; then
  validate_identity_secret "$ATLAS_SERVER_NSEC"
  IDENTITY_SOURCE="import"
elif (( DRY_RUN == 0 )) && [[ -s "${ATLAS_DATA_DIR}/identity.key" ]]; then
  IDENTITY_SOURCE="existing"
  IDENTITY_FORMAT="existing"
else
  IDENTITY_SOURCE="generate"
  IDENTITY_FORMAT="64-hex"
  IDENTITY_VALUE="$(generate_random_hex32)"
fi

# Admin token resolution (preserve existing token on idempotent re-run unless overridden)
if [[ -n "$ATLAS_ADMIN_TOKEN" ]]; then
  ATLAS_ADMIN_TOKEN="$(trim "$ATLAS_ADMIN_TOKEN")"
  (( ${#ATLAS_ADMIN_TOKEN} >= 16 )) || die "ATLAS_ADMIN_TOKEN must be at least 16 characters"
  if [[ "$ATLAS_ADMIN_TOKEN" == *$'\n'* || "$ATLAS_ADMIN_TOKEN" == *$'\r'* ]]; then
    die "ATLAS_ADMIN_TOKEN must not contain newline characters"
  fi
elif (( DRY_RUN == 0 )) && [[ -f "${ATLAS_DATA_DIR}/server.env" ]]; then
  existing_token="$(awk '/^ATLAS_ADMIN_TOKEN=/{sub(/^ATLAS_ADMIN_TOKEN=/, ""); print; exit}' "${ATLAS_DATA_DIR}/server.env" || true)"
  existing_token="$(trim "$existing_token")"
  if [[ -n "$existing_token" ]]; then
    ATLAS_ADMIN_TOKEN="$existing_token"
    PRESERVED_TOKEN=1
  else
    ATLAS_ADMIN_TOKEN="$(generate_random_hex32)"
    GENERATED_TOKEN=1
  fi
else
  ATLAS_ADMIN_TOKEN="$(generate_random_hex32)"
  GENERATED_TOKEN=1
fi

UPLINKS_JSON="$(build_uplinks_json "$ATLAS_FIPS_UPLINKS")"

# ---------------------------------------------------------------------------
# Render configuration artifacts in memory
# ---------------------------------------------------------------------------
NOW_UTC="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
ATLAS_BIN_DIR="${ATLAS_INSTALL_DIR}/bin"
ATLAS_BUN_BIN="${ATLAS_BIN_DIR}/bun"
ATLAS_PEER_BIN="${ATLAS_BIN_DIR}/atlas-peer"

render_server_env() {
  cat <<EOF
# Managed by Atlas bare-metal installer (deploy/install-ubuntu.sh)
# Permissions: 0600 (${ATLAS_USER}:${ATLAS_GROUP}) — keep ATLAS_ADMIN_TOKEN private.
ATLAS_FIPS_MODE=sidecar
ATLAS_DATA_DIR=${ATLAS_DATA_DIR}
ATLAS_PORT=${ATLAS_PORT}
PORT=${ATLAS_PORT}
ATLAS_BIND=${ATLAS_BIND}
HOST=${ATLAS_BIND}
ATLAS_HTTP_DELIVERY=${ATLAS_HTTP_DELIVERY}
ATLAS_EMBED_CLIENT=${ATLAS_EMBED_CLIENT}
ATLAS_ADMIN_TOKEN=${ATLAS_ADMIN_TOKEN}
ATLAS_PEER_BIN=${ATLAS_PEER_BIN}
EOF
  if [[ -n "$ATLAS_PUBLIC_URL" ]]; then
    printf 'ATLAS_PUBLIC_URL=%s\n' "$ATLAS_PUBLIC_URL"
  fi
  if [[ -n "$ATLAS_FIPS_TRANSPORT" ]]; then
    printf 'ATLAS_FIPS_TRANSPORT=%s\n' "$ATLAS_FIPS_TRANSPORT"
  fi
  if [[ -n "$ATLAS_FIPS_VISIBLE" ]]; then
    printf 'ATLAS_FIPS_VISIBLE=%s\n' "$ATLAS_FIPS_VISIBLE"
  fi
  if [[ -n "$ATLAS_COMPILER_WORKERS" ]]; then
    printf 'ATLAS_COMPILER_WORKERS=%s\n' "$ATLAS_COMPILER_WORKERS"
  fi
  if [[ -n "$ATLAS_ADMIN_ORIGINS" && -n "$ATLAS_ADMIN_SUBNETS" ]]; then
    cat <<EOF
ATLAS_ADMIN_ORIGINS=${ATLAS_ADMIN_ORIGINS}
ATLAS_ADMIN_SUBNETS=${ATLAS_ADMIN_SUBNETS}
EOF
  fi
}

render_server_profile_json() {
  local e_name e_desc e_image e_website e_region
  e_name="$(json_escape "$ATLAS_SERVER_NAME")"
  e_desc="$(json_escape "$ATLAS_SERVER_DESCRIPTION")"
  e_image="$(json_escape "$ATLAS_SERVER_IMAGE")"
  e_website="$(json_escape "$ATLAS_SERVER_WEBSITE")"
  e_region="$(json_escape "$ATLAS_SERVER_REGION")"
  cat <<EOF
{
  "name": "${e_name}",
  "description": "${e_desc}",
  "image": "${e_image}",
  "website": "${e_website}",
  "region": "${e_region}",
  "updatedAt": "${NOW_UTC}"
}
EOF
}

render_atlas_service() {
  local tmpl
  tmpl="$(read_file_preserve_newlines "$(find_template "systemd/atlas.service.tmpl")")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_USER}}" "$ATLAS_USER")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_GROUP}}" "$ATLAS_GROUP")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_INSTALL_DIR}}" "$ATLAS_INSTALL_DIR")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_DATA_DIR}}" "$ATLAS_DATA_DIR")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_BIN_DIR}}" "$ATLAS_BIN_DIR")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_BUN_BIN}}" "$ATLAS_BUN_BIN")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_MEMORY_HIGH}}" "$ATLAS_MEMORY_HIGH")"
  printf '%s' "$tmpl"
}

render_atlas_peer_service() {
  local tmpl
  tmpl="$(read_file_preserve_newlines "$(find_template "systemd/atlas-peer.service.tmpl")")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_USER}}" "$ATLAS_USER")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_GROUP}}" "$ATLAS_GROUP")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_INSTALL_DIR}}" "$ATLAS_INSTALL_DIR")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_DATA_DIR}}" "$ATLAS_DATA_DIR")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PEER_BIN}}" "$ATLAS_PEER_BIN")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PORT}}" "$ATLAS_PORT")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_FIPS_TRANSPORT}}" "$ATLAS_FIPS_TRANSPORT")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_FIPS_BIND}}" "$ATLAS_FIPS_BIND")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_FIPS_VISIBLE}}" "$ATLAS_FIPS_VISIBLE")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PEER_MEMORY_HIGH}}" "$ATLAS_PEER_MEMORY_HIGH")"
  printf '%s' "$tmpl"
}

resolve_effective_caddy_mode() {
  if [[ -z "$ATLAS_PUBLIC_DOMAIN" || "$ATLAS_CADDY_MODE" == "skip" ]]; then
    printf 'skip'
    return 0
  fi
  if [[ "$ATLAS_CADDY_MODE" == "replace" || "$ATLAS_CADDY_MODE" == "append" ]]; then
    printf '%s' "$ATLAS_CADDY_MODE"
    return 0
  fi
  # auto: preserve any pre-existing multi-site Caddyfile (e.g., shared VPS hosting other apps)
  if [[ -s "$ATLAS_CADDYFILE" ]]; then
    if grep -qF "# BEGIN atlas (" "$ATLAS_CADDYFILE" 2>/dev/null || \
       ! grep -qF "# Managed by Atlas bare-metal installer" "$ATLAS_CADDYFILE" 2>/dev/null; then
      printf 'append'
      return 0
    fi
  fi
  printf 'replace'
}

render_caddy_site_block() {
  local tmpl site_body begin_marker end_marker
  tmpl="$(read_file_preserve_newlines "$(find_template "Caddyfile.tmpl")")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_CADDY_GLOBAL_BLOCK}}" "")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PUBLIC_DOMAIN}}" "$ATLAS_PUBLIC_DOMAIN")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PORT}}" "$ATLAS_PORT")"
  # Strip leading standalone-file header comments and blank lines when embedding in a shared Caddyfile
  site_body="$(printf '%s\n' "$tmpl" | awk 'started || !/^[[:space:]]*(#|$)/ { started=1; print }')"
  begin_marker="# BEGIN atlas (${ATLAS_PUBLIC_DOMAIN})"
  end_marker="# END atlas (${ATLAS_PUBLIC_DOMAIN})"
  printf '%s\n%s\n%s\n' "$begin_marker" "$site_body" "$end_marker"
}

merge_caddyfile_with_block() {
  local existing_path="$1"
  local domain="$2"
  local block_text="$3"
  local begin_marker="# BEGIN atlas (${domain})"
  local end_marker="# END atlas (${domain})"

  if [[ ! -s "$existing_path" ]]; then
    printf '%s\n' "$block_text"
    return 0
  fi

  if grep -qF "$begin_marker" "$existing_path" 2>/dev/null; then
    local line in_block=0
    while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$line" == "$begin_marker" ]]; then
        printf '%s\n' "$block_text"
        in_block=1
        continue
      fi
      if (( in_block == 1 )); then
        if [[ "$line" == "$end_marker" ]]; then
          in_block=0
        fi
        continue
      fi
      printf '%s\n' "$line"
    done < "$existing_path"
  else
    cat "$existing_path"
    printf '\n%s\n' "$block_text"
  fi
}

render_caddyfile() {
  local mode="$1"
  if [[ "$mode" == "append" ]]; then
    local site_block
    site_block="$(render_caddy_site_block)"
    merge_caddyfile_with_block "$ATLAS_CADDYFILE" "$ATLAS_PUBLIC_DOMAIN" "$site_block"
    return 0
  fi
  local tmpl global_block=""
  tmpl="$(read_file_preserve_newlines "$(find_template "Caddyfile.tmpl")")"
  if [[ -n "$ATLAS_TLS_EMAIL" ]]; then
    global_block=$'\n{\n    email '"${ATLAS_TLS_EMAIL}"$'\n}\n'
  fi
  tmpl="$(replace_all "$tmpl" "{{ATLAS_CADDY_GLOBAL_BLOCK}}" "$global_block")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PUBLIC_DOMAIN}}" "$ATLAS_PUBLIC_DOMAIN")"
  tmpl="$(replace_all "$tmpl" "{{ATLAS_PORT}}" "$ATLAS_PORT")"
  printf '%s' "$tmpl"
}

print_firewall_hints() {
  printf 'Firewall rules (do NOT expose internal port %s publicly when using Caddy):\n' "$ATLAS_PORT"
  if [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then
    cat <<EOF
  UFW (VPS / Ubuntu / Debian):
    sudo ufw allow 80/tcp comment 'Atlas Caddy ACME HTTP'
    sudo ufw allow 443/tcp comment 'Atlas Caddy Auto-HTTPS'
    sudo ufw allow ${ATLAS_FIPS_PORT}/udp comment 'Atlas FIPS UDP'
    # Optional if also running a public FIPS TCP gateway:
    # sudo ufw allow ${ATLAS_FIPS_TCP_PORT}/tcp comment 'Atlas FIPS TCP'

  Google Cloud VPC Firewall:
    gcloud compute firewall-rules create atlas-https \\
      --allow=tcp:80,tcp:443 --target-tags=atlas-node --description="Atlas Caddy Auto-HTTPS"
    gcloud compute firewall-rules create atlas-fips \\
      --allow=udp:${ATLAS_FIPS_PORT},tcp:${ATLAS_FIPS_TCP_PORT} --target-tags=atlas-node --description="Atlas Native FIPS"
EOF
  else
    cat <<EOF
  UFW (FIPS / LAN-only mode):
    sudo ufw allow ${ATLAS_FIPS_PORT}/udp comment 'Atlas FIPS UDP'
    # Restrict HTTP port ${ATLAS_PORT} to trusted LAN subnet only (or SSH tunnel):
    # sudo ufw allow from 192.168.0.0/24 to any port ${ATLAS_PORT} proto tcp comment 'Atlas LAN'

  Google Cloud VPC Firewall (FIPS-only):
    gcloud compute firewall-rules create atlas-fips \\
      --allow=udp:${ATLAS_FIPS_PORT},tcp:${ATLAS_FIPS_TCP_PORT} --target-tags=atlas-node --description="Atlas Native FIPS"
EOF
  fi
}

print_final_summary() {
  local host_url map_url npub_display token_note
  if [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then
    host_url="https://${ATLAS_PUBLIC_DOMAIN}/host"
    map_url="https://${ATLAS_PUBLIC_DOMAIN}/"
  else
    host_url="http://<server-ip>:${ATLAS_PORT}/host  (or SSH tunnel: ssh -L ${ATLAS_PORT}:127.0.0.1:${ATLAS_PORT} <host>)"
    map_url="http://<server-ip>:${ATLAS_PORT}/  (FIPS mesh delivery active)"
  fi

  if [[ -n "$DERIVED_NPUB" ]]; then
    npub_display="$DERIVED_NPUB"
  else
    npub_display="(available after start: curl -s http://127.0.0.1:${ATLAS_PORT}/health | grep npub)"
  fi

  if (( PRESERVED_TOKEN == 1 )); then
    token_note="(preserved existing token in ${ATLAS_DATA_DIR}/server.env)"
  else
    token_note="${ATLAS_ADMIN_TOKEN}  [SAVE ONCE — stored 0600 in ${ATLAS_DATA_DIR}/server.env]"
  fi

  cat <<EOF

+------------------------------------------------------------------------------+
| Atlas Bare-Metal Node Ready                                                  |
+------------------------------------------------------------------------------+
  Server Name   : ${ATLAS_SERVER_NAME}
  Host Console  : ${host_url}
  Public Map    : ${map_url}
  Admin Token   : ${token_note}
  Server npub   : ${npub_display}
  Identity Key  : ${ATLAS_DATA_DIR}/identity.key (mode 0600, ${ATLAS_USER}:${ATLAS_GROUP})
                  WARNING: Back up identity.key safely and NEVER run the same
                  nsec simultaneously on two live FIPS servers.
  FIPS Mode     : sidecar (atlas-peer.service -> ${ATLAS_DATA_DIR}/fips/native-status.json)
  Caddy HTTPS   : $(if [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then printf 'enabled (%s -> 127.0.0.1:%s)' "$ATLAS_PUBLIC_DOMAIN" "$ATLAS_PORT"; else printf 'disabled (FIPS/LAN-only)'; fi)

  Health Checks :
    curl -fsS http://127.0.0.1:${ATLAS_PORT}/health
    sudo systemctl status atlas.service atlas-peer.service$(if [[ -n "$ATLAS_PUBLIC_DOMAIN" ]]; then printf ' caddy.service'; fi) --no-pager
    sudo cat ${ATLAS_DATA_DIR}/fips/native-status.json
    sudo journalctl -u atlas.service -u atlas-peer.service -f
+------------------------------------------------------------------------------+
EOF
}

RENDERED_SERVER_ENV="$(render_server_env)"
RENDERED_SERVER_PROFILE="$(render_server_profile_json)"
RENDERED_ATLAS_SERVICE=""
RENDERED_ATLAS_PEER_SERVICE=""
RENDERED_CADDYFILE=""

EFFECTIVE_CADDY_MODE="$(resolve_effective_caddy_mode)"

render_templates() {
  RENDERED_ATLAS_SERVICE="$(render_atlas_service)"
  RENDERED_ATLAS_PEER_SERVICE="$(render_atlas_peer_service)"
  if [[ "$EFFECTIVE_CADDY_MODE" != "skip" ]]; then
    RENDERED_CADDYFILE="$(render_caddyfile "$EFFECTIVE_CADDY_MODE")"
  else
    RENDERED_CADDYFILE=""
  fi
}

# ---------------------------------------------------------------------------
# Dry-run mode: print plan + every rendered file without mutating the host
# ---------------------------------------------------------------------------
if (( DRY_RUN == 1 )); then
  render_templates
  cat <<EOF
=== PLAN SUMMARY ===
mode=dry-run
user=${ATLAS_USER}:${ATLAS_GROUP}
install_dir=${ATLAS_INSTALL_DIR}
data_dir=${ATLAS_DATA_DIR} (mode 0700)
fips_dir=${ATLAS_DATA_DIR}/fips (mode 0700)
identity_key=${ATLAS_DATA_DIR}/identity.key (mode 0600, source=${IDENTITY_SOURCE}, format=${IDENTITY_FORMAT})
server_env=${ATLAS_DATA_DIR}/server.env (mode 0600)
server_profile=${ATLAS_DATA_DIR}/server-profile.json (mode 0644)
bun_version=${ATLAS_BUN_VERSION}
skip_build=${ATLAS_SKIP_BUILD}
caddy_enabled=$(if [[ "$EFFECTIVE_CADDY_MODE" != "skip" ]]; then printf 'yes'; else printf 'no'; fi)
caddy_mode=${EFFECTIVE_CADDY_MODE}
caddyfile=${ATLAS_CADDYFILE}
prune_build_cache=${ATLAS_PRUNE_BUILD_CACHE}
public_domain=${ATLAS_PUBLIC_DOMAIN}

=== BEGIN FILE: ${ATLAS_DATA_DIR}/server.env (mode 0600, owner ${ATLAS_USER}:${ATLAS_GROUP}) ===
${RENDERED_SERVER_ENV}
=== END FILE: ${ATLAS_DATA_DIR}/server.env ===

=== BEGIN FILE: ${ATLAS_DATA_DIR}/server-profile.json (mode 0644, owner ${ATLAS_USER}:${ATLAS_GROUP}) ===
${RENDERED_SERVER_PROFILE}
=== END FILE: ${ATLAS_DATA_DIR}/server-profile.json ===

=== BEGIN FILE: ${ATLAS_DATA_DIR}/identity.key (mode 0600, owner ${ATLAS_USER}:${ATLAS_GROUP}) ===
# [${IDENTITY_SOURCE} ${IDENTITY_FORMAT} key — secret redacted in --dry-run; written 0600 ${ATLAS_USER}:${ATLAS_GROUP}]
=== END FILE: ${ATLAS_DATA_DIR}/identity.key ===

=== BEGIN FILE: ${ATLAS_DATA_DIR}/fips/uplinks.json (mode 0644, owner ${ATLAS_USER}:${ATLAS_GROUP}) ===
${UPLINKS_JSON}
=== END FILE: ${ATLAS_DATA_DIR}/fips/uplinks.json ===

=== BEGIN FILE: /etc/systemd/system/atlas.service (mode 0644, owner root:root) ===
${RENDERED_ATLAS_SERVICE}
=== END FILE: /etc/systemd/system/atlas.service ===

=== BEGIN FILE: /etc/systemd/system/atlas-peer.service (mode 0644, owner root:root) ===
${RENDERED_ATLAS_PEER_SERVICE}
=== END FILE: /etc/systemd/system/atlas-peer.service ===
EOF

  if [[ "$EFFECTIVE_CADDY_MODE" != "skip" ]]; then
    cat <<EOF

=== BEGIN FILE: ${ATLAS_CADDYFILE} (mode 0644, owner root:root, caddy_mode=${EFFECTIVE_CADDY_MODE}) ===
${RENDERED_CADDYFILE}
=== END FILE: ${ATLAS_CADDYFILE} ===
EOF
  else
    cat <<'EOF'

=== CADDY SKIPPED ===
# Caddy apt repo & /etc/caddy/Caddyfile skipped (ATLAS_PUBLIC_DOMAIN not set or --caddy-mode=skip)
EOF
  fi

  printf '\n=== FIREWALL HINTS ===\n'
  print_firewall_hints
  print_final_summary
  exit 0
fi

# ---------------------------------------------------------------------------
# Real bare-metal installation (Ubuntu 22.04/24.04 & Debian 12+)
# ---------------------------------------------------------------------------
write_atomic() {
  local dest="$1"
  local mode="$2"
  local owner="$3"
  local content="$4"
  local dir tmp
  dir="$(dirname "$dest")"
  tmp="$(mktemp "${dir}/.atlas-install.XXXXXX")"
  (
    umask 0077
    printf '%s\n' "$content" > "$tmp"
  )
  chmod "$mode" "$tmp"
  chown "$owner" "$tmp"
  mv -f "$tmp" "$dest"
}

run_as_atlas() {
  local atlas_cache="${ATLAS_INSTALL_DIR}/.cache"
  local atlas_config="${ATLAS_INSTALL_DIR}/.config"
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$ATLAS_USER" -- env \
      HOME="$ATLAS_DATA_DIR" \
      XDG_CACHE_HOME="$atlas_cache" \
      XDG_CONFIG_HOME="$atlas_config" \
      BUN_INSTALL_CACHE_DIR="${atlas_cache}/bun" \
      TMPDIR="/tmp" \
      "$@"
  else
    su -s /bin/bash "$ATLAS_USER" -c "HOME=$(printf '%q' "$ATLAS_DATA_DIR") XDG_CACHE_HOME=$(printf '%q' "$atlas_cache") XDG_CONFIG_HOME=$(printf '%q' "$atlas_config") BUN_INSTALL_CACHE_DIR=$(printf '%q' "${atlas_cache}/bun") TMPDIR=/tmp $(printf '%q ' "$@")"
  fi
}

# Step 1: Preflight checks (root, Ubuntu/Debian apt, systemd, disk space)
preflight_checks() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "This installer must run as root. Re-run with: sudo -E bash $0"
  fi
  command -v apt-get >/dev/null 2>&1 || die "apt-get not found; this installer targets Ubuntu 22.04/24.04 and Debian 12+."
  command -v systemctl >/dev/null 2>&1 || die "systemctl not found; systemd is required."

  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    case "${ID:-unknown}" in
      ubuntu|debian)
        log "Detected OS: ${PRETTY_NAME:-${ID} ${VERSION_ID:-}}"
        ;;
      *)
        warn "Detected '${PRETTY_NAME:-${ID:-unknown}}' (tested on Ubuntu 22.04/24.04 & Debian 12+). Continuing with apt-get."
        ;;
    esac
  fi

  local check_path="$ATLAS_DATA_DIR"
  while [[ ! -d "$check_path" && "$check_path" != "/" ]]; do
    check_path="$(dirname "$check_path")"
  done
  local avail_gb
  avail_gb="$(df -BG --output=avail "$check_path" 2>/dev/null | tail -n 1 | tr -dc '0-9' || echo 0)"
  if [[ -n "$avail_gb" && "$avail_gb" =~ ^[0-9]+$ ]]; then
    if (( avail_gb < 30 )); then
      warn "Only ${avail_gb} GiB free on ${check_path}. Recommend >= 30 GiB for regional mirrors and >= 120 GiB for Planet/Europe z5 compilation."
    else
      log "Available storage on ${check_path}: ${avail_gb} GiB"
    fi
  fi
}

# Step 2: System dependencies (+ official Caddy apt repo ONLY when domain is set)
install_system_deps() {
  log "Installing Ubuntu/Debian system packages..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq

  local pkgs=(
    curl
    unzip
    git
    ca-certificates
    gnupg
    openssl
    osmium-tool
    gdal-bin
  )
  if [[ "$ATLAS_SKIP_BUILD" != "1" ]]; then
    pkgs+=(
      build-essential
      pkg-config
      libssl-dev
      clang
      libclang-dev
      libdbus-1-dev
      libmnl-dev
      libnftnl-dev
      libsqlite3-dev
    )
  fi
  apt-get install -y -qq --no-install-recommends "${pkgs[@]}"

  if [[ "$EFFECTIVE_CADDY_MODE" != "skip" ]]; then
    if ! command -v caddy >/dev/null 2>&1; then
      log "Installing Caddy from official Cloudsmith apt repository for ${ATLAS_PUBLIC_DOMAIN}..."
      apt-get install -y -qq --no-install-recommends debian-keyring debian-archive-keyring apt-transport-https
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
        | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
        -o /etc/apt/sources.list.d/caddy-stable.list
      chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -qq
      apt-get install -y -qq caddy
    else
      log "Caddy already installed: $(caddy version 2>/dev/null || echo present)"
    fi
  else
    log "Skipping Caddy install (no ATLAS_PUBLIC_DOMAIN configured)."
  fi
}

# Step 3: Dedicated unprivileged user & directory layout
setup_user_and_dirs() {
  if ! getent group "$ATLAS_GROUP" >/dev/null 2>&1; then
    groupadd --system "$ATLAS_GROUP"
  fi
  if ! id -u "$ATLAS_USER" >/dev/null 2>&1; then
    log "Creating system user '${ATLAS_USER}'..."
    useradd --system --gid "$ATLAS_GROUP" --home-dir "$ATLAS_DATA_DIR" \
      --no-create-home --shell /usr/sbin/nologin "$ATLAS_USER"
  fi

  install -d -m 0700 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "$ATLAS_DATA_DIR"
  install -d -m 0700 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_DATA_DIR}/fips"
  install -d -m 0700 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_DATA_DIR}/hosted"
  install -d -m 0700 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_DATA_DIR}/sources"
  install -d -m 0700 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_DATA_DIR}/imports"

  install -d -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "$ATLAS_INSTALL_DIR"
  install -d -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "$ATLAS_BIN_DIR"
  install -d -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_INSTALL_DIR}/.cache"
  install -d -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_INSTALL_DIR}/.config"
}

# Step 4: Pinned Bun, source sync, Rust toolchain, WASM & native binaries
install_bun_archive() {
  local bun_arch="$1"
  log "Installing pinned Bun v${ATLAS_BUN_VERSION} (${bun_arch}) into ${ATLAS_BUN_BIN}..."
  ATLAS_BUN_TMP="$(mktemp -d)"
  trap 'rm -rf -- "${ATLAS_BUN_TMP:-}"' EXIT
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${ATLAS_BUN_VERSION}/bun-linux-${bun_arch}.zip" \
    -o "${ATLAS_BUN_TMP}/bun.zip"
  unzip -q "${ATLAS_BUN_TMP}/bun.zip" -d "$ATLAS_BUN_TMP"
  install -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" "${ATLAS_BUN_TMP}/bun-linux-${bun_arch}/bun" "$ATLAS_BUN_BIN"
  rm -rf -- "$ATLAS_BUN_TMP"
  ATLAS_BUN_TMP=""
  trap - EXIT
}

install_pinned_bun() {
  local bun_arch
  case "$(uname -m)" in
    x86_64|amd64)
      if [[ -r /proc/cpuinfo ]] && grep -qE '(^|[[:space:]])avx2([[:space:]]|$)' /proc/cpuinfo; then
        bun_arch="x64"
      else
        bun_arch="x64-baseline"
        # Bun 1.3.10+ has a Bun.build() segfault/loop on x86_64 CPUs lacking SSE4.2
        # (common on QEMU Virtual CPU 2.5+ VPS hosts) and Bun 1.4+ dropped non-SSE4.2.
        if [[ -r /proc/cpuinfo ]] && ! grep -qE '(^|[[:space:]])sse4_2([[:space:]]|$)' /proc/cpuinfo; then
          if (( ATLAS_BUN_VERSION_EXPLICIT == 0 )) && [[ "$ATLAS_BUN_VERSION" != "$ATLAS_BUN_LEGACY_SSE_VERSION" ]]; then
            warn "CPU lacks sse4_2 (e.g. QEMU Virtual CPU); pinning Bun to v${ATLAS_BUN_LEGACY_SSE_VERSION} (${bun_arch}) for Bun.build() stability."
            ATLAS_BUN_VERSION="$ATLAS_BUN_LEGACY_SSE_VERSION"
          fi
        fi
      fi
      ;;
    aarch64|arm64) bun_arch="aarch64" ;;
    *) die "Unsupported CPU architecture for Bun: $(uname -m)" ;;
  esac

  if [[ -x "$ATLAS_BUN_BIN" ]]; then
    local current_ver
    current_ver="$("$ATLAS_BUN_BIN" --version 2>/dev/null || true)"
    if [[ "$current_ver" == "$ATLAS_BUN_VERSION" ]]; then
      log "Pinned Bun v${ATLAS_BUN_VERSION} already present at ${ATLAS_BUN_BIN}"
      return 0
    fi
  fi

  install_bun_archive "$bun_arch"
  if ! "$ATLAS_BUN_BIN" --version >/dev/null 2>&1; then
    if [[ "$bun_arch" == "x64" ]]; then
      warn "Bun (${bun_arch}) failed self-check on this CPU (likely missing AVX2); retrying with x64-baseline..."
      install_bun_archive "x64-baseline"
      "$ATLAS_BUN_BIN" --version >/dev/null 2>&1 || die "Installed Bun binary (${ATLAS_BUN_BIN}) failed --version self-check."
    else
      die "Installed Bun binary (${ATLAS_BUN_BIN}) failed --version self-check."
    fi
  fi
}

sync_source_tree() {
  if [[ "$ATLAS_SKIP_BUILD" == "1" && -f "${ATLAS_INSTALL_DIR}/apps/server/index.ts" ]]; then
    log "ATLAS_SKIP_BUILD=1 and existing source found in ${ATLAS_INSTALL_DIR}; skipping repo sync."
    return 0
  fi

  if [[ -n "$ATLAS_SOURCE_DIR" ]]; then
    [[ -f "${ATLAS_SOURCE_DIR}/package.json" ]] || die "ATLAS_SOURCE_DIR is missing package.json: ${ATLAS_SOURCE_DIR}"
    if [[ "$(cd "$ATLAS_SOURCE_DIR" && pwd)" != "$(cd "$ATLAS_INSTALL_DIR" && pwd)" ]]; then
      log "Syncing local Atlas checkout from ${ATLAS_SOURCE_DIR} to ${ATLAS_INSTALL_DIR}..."
      tar -C "$ATLAS_SOURCE_DIR" --exclude='.git' --exclude='node_modules' --exclude='target' --exclude='data' -cf - . \
        | tar -C "$ATLAS_INSTALL_DIR" -xf -
      chown -R "${ATLAS_USER}:${ATLAS_GROUP}" "$ATLAS_INSTALL_DIR"
    fi
    return 0
  fi

  if [[ -d "${ATLAS_INSTALL_DIR}/.git" ]]; then
    log "Updating Atlas repository in ${ATLAS_INSTALL_DIR} (ref: ${ATLAS_REPO_REF})..."
    run_as_atlas git -C "$ATLAS_INSTALL_DIR" fetch --depth 1 origin "$ATLAS_REPO_REF"
    run_as_atlas git -C "$ATLAS_INSTALL_DIR" checkout -q -B atlas-deploy FETCH_HEAD
  elif [[ -f "${ATLAS_INSTALL_DIR}/package.json" ]]; then
    log "Using existing Atlas checkout in ${ATLAS_INSTALL_DIR}"
  else
    log "Cloning ${ATLAS_REPO_URL} (${ATLAS_REPO_REF}) into ${ATLAS_INSTALL_DIR}..."
    local tmp_clone
    tmp_clone="$(mktemp -d "${ATLAS_INSTALL_DIR}/.clone.XXXXXX")"
    chown "${ATLAS_USER}:${ATLAS_GROUP}" "$tmp_clone"
    run_as_atlas git clone --depth 1 --branch "$ATLAS_REPO_REF" "$ATLAS_REPO_URL" "$tmp_clone"
    cp -a "${tmp_clone}/." "$ATLAS_INSTALL_DIR"/
    chmod 0755 "$ATLAS_INSTALL_DIR"
    rm -rf "$tmp_clone"
    chown -R "${ATLAS_USER}:${ATLAS_GROUP}" "$ATLAS_INSTALL_DIR"
  fi
}

install_rust_and_build() {
  if [[ "$ATLAS_SKIP_BUILD" == "1" ]]; then
    log "ATLAS_SKIP_BUILD=1 — skipping Bun/WASM/Rust compilation."
    return 0
  fi

  local rustup_home="${ATLAS_INSTALL_DIR}/.rustup"
  local cargo_home="${ATLAS_INSTALL_DIR}/.cargo"
  install -d -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" \
    "$rustup_home" "$cargo_home" "${ATLAS_INSTALL_DIR}/.cache" "${ATLAS_INSTALL_DIR}/.config"

  if [[ ! -x "${cargo_home}/bin/cargo" ]]; then
    log "Installing Rust toolchain for '${ATLAS_USER}' under ${cargo_home}..."
    run_as_atlas env RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home" \
      bash -c 'curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain stable'
  fi

  local build_path="${ATLAS_BIN_DIR}:${cargo_home}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  local jobs
  jobs="${CARGO_BUILD_JOBS:-$(nproc 2>/dev/null || echo 2)}"
  if (( jobs > 4 )); then
    jobs=4
  fi

  log "Ensuring wasm32-unknown-unknown target and wasm-pack..."
  run_as_atlas env PATH="$build_path" RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home" \
    rustup target add wasm32-unknown-unknown
  if [[ ! -x "${cargo_home}/bin/wasm-pack" && ! -x "${ATLAS_BIN_DIR}/wasm-pack" ]]; then
    run_as_atlas env PATH="$build_path" RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home" \
      cargo install --locked wasm-pack
  fi

  log "Installing JavaScript dependencies (bun install --frozen-lockfile)..."
  run_as_atlas env PATH="$build_path" bash -c "cd $(printf '%q' "$ATLAS_INSTALL_DIR") && $(printf '%q' "$ATLAS_BUN_BIN") install --frozen-lockfile"

  log "Building WASM packages (packages/*/pkg), Host Console (dist/host), and Client Demo (dist/client)..."
  run_as_atlas env PATH="$build_path" RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home" \
    bash -c "cd $(printf '%q' "$ATLAS_INSTALL_DIR") && $(printf '%q' "$ATLAS_BUN_BIN") run build:wasm && $(printf '%q' "$ATLAS_BUN_BIN") run build:host && $(printf '%q' "$ATLAS_BUN_BIN") run build:client"

  log "Building native compiler binaries (display-tiles, source-store, transport-partitioned, world-select, partition-routing)..."
  run_as_atlas env PATH="$build_path" RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home" CARGO_BUILD_JOBS="$jobs" \
    bash -c "cd $(printf '%q' "$ATLAS_INSTALL_DIR") && cargo build --release --locked -p atlas-osm-import -p atlas-routing --bins"

  log "Building native FIPS peer binary (atlas-peer & atlas-probe)..."
  run_as_atlas env PATH="$build_path" RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home" CARGO_BUILD_JOBS="$jobs" \
    bash -c "cd $(printf '%q' "$ATLAS_INSTALL_DIR") && cargo build --manifest-path apps/android/native/Cargo.toml --target-dir apps/android/native/target --release --locked --bin atlas-peer --bin atlas-probe"

  install -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" \
    "${ATLAS_INSTALL_DIR}/apps/android/native/target/release/atlas-peer" "$ATLAS_PEER_BIN"
  if [[ -x "${ATLAS_INSTALL_DIR}/apps/android/native/target/release/atlas-probe" ]]; then
    install -m 0755 -o "$ATLAS_USER" -g "$ATLAS_GROUP" \
      "${ATLAS_INSTALL_DIR}/apps/android/native/target/release/atlas-probe" "${ATLAS_BIN_DIR}/atlas-probe"
  fi

  if [[ "$ATLAS_PRUNE_BUILD_CACHE" == "1" ]]; then
    log "Pruning Cargo & Bun intermediate build caches (ATLAS_PRUNE_BUILD_CACHE=1)..."
    rm -rf \
      "${ATLAS_INSTALL_DIR}/target/release/deps" \
      "${ATLAS_INSTALL_DIR}/target/release/build" \
      "${ATLAS_INSTALL_DIR}/target/release/incremental" \
      "${ATLAS_INSTALL_DIR}/target/release/.fingerprint" \
      "${ATLAS_INSTALL_DIR}/target/wasm32-unknown-unknown" \
      "${ATLAS_INSTALL_DIR}/apps/android/native/target" \
      "${ATLAS_INSTALL_DIR}/.cache"
  fi
}

# Step 5: Unified identity.key (0600), server-profile.json, uplinks.json, server.env (0600)
write_runtime_config() {
  local key_path="${ATLAS_DATA_DIR}/identity.key"
  if [[ "$IDENTITY_SOURCE" == "existing" ]]; then
    log "Preserving existing unified identity key at ${key_path}"
    chmod 0600 "$key_path"
    chown "${ATLAS_USER}:${ATLAS_GROUP}" "$key_path"
  else
    log "Writing unified identity key (${IDENTITY_SOURCE}, ${IDENTITY_FORMAT}) to ${key_path} (mode 0600)..."
    write_atomic "$key_path" 0600 "${ATLAS_USER}:${ATLAS_GROUP}" "$IDENTITY_VALUE"
  fi

  if (( ASSUME_YES == 1 && PROFILE_EXPLICIT == 0 )) && [[ -s "${ATLAS_DATA_DIR}/server-profile.json" ]]; then
    log "Preserving existing ${ATLAS_DATA_DIR}/server-profile.json (pass --name/--description or ATLAS_SERVER_* to overwrite)"
  else
    log "Writing ${ATLAS_DATA_DIR}/server-profile.json..."
    write_atomic "${ATLAS_DATA_DIR}/server-profile.json" 0644 "${ATLAS_USER}:${ATLAS_GROUP}" "$RENDERED_SERVER_PROFILE"
  fi

  if (( ASSUME_YES == 1 && UPLINKS_EXPLICIT == 0 )) && [[ -s "${ATLAS_DATA_DIR}/fips/uplinks.json" ]]; then
    log "Preserving existing ${ATLAS_DATA_DIR}/fips/uplinks.json (pass --uplinks or ATLAS_FIPS_UPLINKS to overwrite)"
  else
    log "Writing ${ATLAS_DATA_DIR}/fips/uplinks.json..."
    write_atomic "${ATLAS_DATA_DIR}/fips/uplinks.json" 0644 "${ATLAS_USER}:${ATLAS_GROUP}" "$UPLINKS_JSON"
  fi

  log "Writing ${ATLAS_DATA_DIR}/server.env (mode 0600)..."
  write_atomic "${ATLAS_DATA_DIR}/server.env" 0600 "${ATLAS_USER}:${ATLAS_GROUP}" "$RENDERED_SERVER_ENV"
}

derive_npub_best_effort() {
  if [[ -x "$ATLAS_BUN_BIN" && -d "${ATLAS_INSTALL_DIR}/node_modules/nostr-tools" && -r "${ATLAS_DATA_DIR}/identity.key" ]]; then
    DERIVED_NPUB="$(
      cd "$ATLAS_INSTALL_DIR" && \
      ATLAS_KEY_FILE="${ATLAS_DATA_DIR}/identity.key" "$ATLAS_BUN_BIN" -e '
        import { readFileSync } from "node:fs";
        import { getPublicKey, nip19 } from "nostr-tools";
        const raw = readFileSync(process.env.ATLAS_KEY_FILE!, "utf8").trim();
        let bytes: Uint8Array;
        if (raw.startsWith("nsec1")) {
          const decoded = nip19.decode(raw);
          if (decoded.type !== "nsec") process.exit(1);
          bytes = decoded.data;
        } else {
          bytes = new Uint8Array(Buffer.from(raw, "hex"));
        }
        console.log(nip19.npubEncode(getPublicKey(bytes)));
      ' 2>/dev/null || true
    )"
  fi
}

# Step 6: Render & enable systemd units + optional Caddyfile
install_services_and_caddy() {
  render_templates
  log "Installing systemd units (atlas.service & atlas-peer.service)..."
  write_atomic "/etc/systemd/system/atlas.service" 0644 "root:root" "$RENDERED_ATLAS_SERVICE"
  write_atomic "/etc/systemd/system/atlas-peer.service" 0644 "root:root" "$RENDERED_ATLAS_PEER_SERVICE"

  systemctl daemon-reload
  systemctl enable atlas.service atlas-peer.service
  systemctl restart atlas.service
  systemctl restart atlas-peer.service

  if [[ "$EFFECTIVE_CADDY_MODE" != "skip" ]]; then
    local caddy_dir caddy_tmp caddy_backup
    caddy_dir="$(dirname "$ATLAS_CADDYFILE")"
    install -d -m 0755 "$caddy_dir"
    if [[ "$EFFECTIVE_CADDY_MODE" == "append" && -s "$ATLAS_CADDYFILE" ]]; then
      caddy_backup="${ATLAS_CADDYFILE}.before-atlas-$(date -u +%Y%m%dT%H%M%SZ)"
      cp -a "$ATLAS_CADDYFILE" "$caddy_backup"
      log "Backed up existing ${ATLAS_CADDYFILE} -> ${caddy_backup}"
      log "Upserting '# BEGIN atlas (${ATLAS_PUBLIC_DOMAIN})' block into ${ATLAS_CADDYFILE}..."
    else
      log "Writing ${ATLAS_CADDYFILE} for ${ATLAS_PUBLIC_DOMAIN} (mode=${EFFECTIVE_CADDY_MODE})..."
    fi
    caddy_tmp="$(mktemp "${caddy_dir}/.atlas-caddyfile.XXXXXX")"
    printf '%s\n' "$RENDERED_CADDYFILE" > "$caddy_tmp"
    if command -v caddy >/dev/null 2>&1; then
      if ! caddy validate --config "$caddy_tmp" --adapter caddyfile >/dev/null; then
        rm -f "$caddy_tmp"
        die "Merged Caddyfile failed validation; left existing ${ATLAS_CADDYFILE} untouched."
      fi
    fi
    chmod 0644 "$caddy_tmp"
    chown root:root "$caddy_tmp"
    mv -f "$caddy_tmp" "$ATLAS_CADDYFILE"
    if command -v caddy >/dev/null 2>&1; then
      systemctl enable caddy.service
      systemctl reload-or-restart caddy.service
    fi
  fi

  # Brief local readiness check
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS "http://127.0.0.1:${ATLAS_PORT}/health" >/dev/null 2>&1; then
      log "Local health check passed: http://127.0.0.1:${ATLAS_PORT}/health"
      return 0
    fi
    sleep 1
  done
  warn "Atlas server did not answer http://127.0.0.1:${ATLAS_PORT}/health within 10s; check: journalctl -u atlas.service -n 50"
}

preflight_checks
install_system_deps
setup_user_and_dirs
install_pinned_bun
sync_source_tree
install_rust_and_build
write_runtime_config
install_services_and_caddy
derive_npub_best_effort

printf '\n'
print_firewall_hints
print_final_summary
