import { access, chmod, constants, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decode as nip19Decode } from "nostr-tools/nip19";
import {
  FORMAT_VERSION,
  HEADER_SIZE,
  decodeIndex,
  parseHeader,
} from "../../packages/format/src/index";
import type { MapOffer } from "../../packages/format/src/catalog";
import type { ServerIdentity } from "./identity";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const STATUS_STALE_MS = 20_000;
const MAX_LOG_LINES = 100;

export type NativeFipsMode = "supervised" | "sidecar";

export interface NativeFipsAdvertisedPeer {
  npub: string;
  fipsAddr?: string;
}

/**
 * Returns true iff `addr` is a strictly numeric public unicast `IPv4:port` or
 * `[IPv6]:port` safe to advertise on public Nostr relays (rejects DNS names,
 * unspecified `0.0.0.0`/`::`, loopback, RFC1918 LAN, CGNAT, link-local, ULA, and multicast).
 */
export function isPublicUnicastSocketAddr(addr: string): boolean {
  const trimmed = addr.trim();
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(
    trimmed,
  );
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    const port = Number(ipv4Match[5]);
    if (
      a > 255 ||
      b > 255 ||
      c > 255 ||
      d > 255 ||
      port < 1 ||
      port > 65535
    ) {
      return false;
    }
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return false; // Link-local
    if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
    if (a === 192 && b === 168) return false; // RFC1918
    if (a >= 224) return false; // Multicast / reserved
    return true;
  }
  const ipv6Match = /^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/.exec(trimmed);
  if (ipv6Match) {
    const host = ipv6Match[1]!.toLowerCase();
    const port = Number(ipv6Match[2]);
    if (port < 1 || port > 65535 || !host.includes(":")) return false;
    if (host === "::" || host === "::1") return false;
    if (host.startsWith("fc") || host.startsWith("fd")) return false; // ULA
    if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
      return false; // Link-local fe80::/10
    }
    if (host.startsWith("ff")) return false; // Multicast
    return true;
  }
  return false;
}

export function formatAdvertisedFipsAddr(
  transport: "udp" | "tcp",
  rawAddress: string | undefined,
): string | undefined {
  if (!rawAddress) return undefined;
  const trimmed = rawAddress.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^(udp|tcp):\/\//i, "");
  if (!isPublicUnicastSocketAddr(stripped)) return undefined;
  return `${transport}://${stripped.toLowerCase()}`;
}

export interface NativeFipsUplinkConfig {
  npub: string;
  address: string;
  transport: "udp" | "tcp";
  label?: string;
}

export interface NativeFipsConfig {
  enabled: boolean;
  autoStart: boolean;
  transport: "udp" | "tcp";
  bindAddress: string;
  uplinks: NativeFipsUplinkConfig[];
}

export interface NativeFipsUplinkTelemetry {
  address: string;
  npub: string;
  transport?: string;
  connected: boolean;
  rttMs?: number | null;
  lastSeenAt?: string | null;
}

export interface NativeFipsStatusFile {
  version: 1;
  updatedAt: string;
  pid: number;
  npub: string;
  pubkeyHex: string;
  fipsAddress: string;
  state: "online" | "degraded" | "starting" | "offline";
  uplinks: NativeFipsUplinkTelemetry[];
  maps: {
    readyCount: number;
    v4Count: number;
    indexedBlocks: number;
    totalBytes: number;
  };
  datagram: {
    port: number;
    requests: number;
    chunksSent: number;
    fecRecoveries: number;
    bytesSent: number;
    activePeers: number;
  };
  rpc: {
    port: number;
    requests: number;
    errors: number;
  };
  recentEvents?: Array<{ at: string; level: string; message: string }>;
}

export interface FipsHealthSummary {
  status: "online" | "degraded" | "offline" | "starting";
  headline: string;
  detail: string;
  hints: string[];
}

export interface FipsProbeCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  latencyMs: number;
}

export interface FipsProbeResult {
  ok: boolean;
  checkedAt: string;
  checks: FipsProbeCheck[];
}

export interface NativeFipsView {
  engine: "native";
  mode: NativeFipsMode;
  running: boolean;
  managedExternally: boolean;
  binaryPath: string | null;
  statusFilePath: string;
  statusFresh: boolean;
  lastError: string | null;
  identity: {
    npub: string;
    pubkeyHex: string;
    fipsNpub: string | null;
    fipsKeyMatch: boolean;
  };
  health: FipsHealthSummary;
  config: NativeFipsConfig;
  telemetry: NativeFipsStatusFile | null;
  logs: string[];
}

export interface SpawnedPeerHandle {
  pid: number;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals | number): void;
}

export interface NativeFipsManagerOptions {
  dataDir: string;
  identity: ServerIdentity;
  rpcUpstream: string;
  maps: () => Array<{ id: string; path: string; offer: MapOffer }>;
  mode?: NativeFipsMode;
  binaryPath?: string | null;
  statusStaleMs?: number;
  /** Disable auto-spawning on open (useful in tests or when explicitly controlled). */
  autoStartOnOpen?: boolean;
  /** Injectable process spawner for deterministic supervision tests. */
  spawnPeer?: (
    binary: string,
    args: string[],
    onLog: (line: string) => void,
  ) => SpawnedPeerHandle;
  onChange?: (reason: string) => void;
}

async function writeAtomicJson(
  filePath: string,
  payload: unknown,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode });
    await chmod(tmpPath, mode);
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

function validateNpub(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed.startsWith("npub1")) {
    throw new Error(`Invalid FIPS uplink npub: ${value}`);
  }
  try {
    const decoded = nip19Decode(trimmed);
    if (decoded.type !== "npub") {
      throw new Error("Expected npub1...");
    }
  } catch {
    throw new Error(`Invalid Bech32 npub: ${value}`);
  }
  return trimmed;
}

function parseHostPort(
  value: string,
  label: string,
): { host: string; port: number; ipVersion: 0 | 4 | 6 } {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255 || /\s/.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  const match = /^(\[([0-9a-fA-F:]+)\]|([^:\s]+)):(\d{1,5})$/.exec(trimmed);
  if (!match) {
    throw new Error(`${label} must be IP:port (got "${value}")`);
  }
  const port = Number(match[4]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port in ${label}: "${value}"`);
  }
  const rawHost = match[2] ?? match[3]!;
  const ipVersion = isIP(rawHost) as 0 | 4 | 6;
  return { host: rawHost, port, ipVersion };
}

function validateUplinkAddress(value: string): string {
  const trimmed = value.trim();
  const { host, ipVersion } = parseHostPort(trimmed, "uplink address");
  if (ipVersion !== 4 && ipVersion !== 6) {
    throw new Error(
      `Uplink address must use a numeric IPv4 or [IPv6]:port address (hostnames are rejected): "${value}"`,
    );
  }
  const lower = host.toLowerCase();
  if (
    lower === "0.0.0.0" ||
    lower === "::" ||
    lower === "0:0:0:0:0:0:0:0"
  ) {
    throw new Error(
      `Uplink address cannot be an unspecified wildcard address (${host})`,
    );
  }
  return trimmed;
}

function validateBindAddress(value: string): string {
  const trimmed = value.trim();
  const { ipVersion } = parseHostPort(trimmed, "bind address");
  if (ipVersion !== 4 && ipVersion !== 6) {
    throw new Error(
      `Bind address must be numeric IPv4:port or [IPv6]:port (got "${value}")`,
    );
  }
  return trimmed;
}

function parseSingleUplink(raw: unknown): NativeFipsUplinkConfig {
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) throw new Error("Empty uplink entry");
    // Format 1: udp://ip:port#npub1... or tcp://ip:port#npub1...
    const schemeHash = /^(udp|tcp):\/\/([^#\s]+)#(npub1[a-z0-9]+)$/i.exec(s);
    if (schemeHash) {
      return {
        transport: schemeHash[1]!.toLowerCase() as "udp" | "tcp",
        address: validateUplinkAddress(schemeHash[2]!),
        npub: validateNpub(schemeHash[3]!),
      };
    }
    // Format 2: npub1...@udp://ip:port or npub1...@ip:port
    const atFormat = /^(npub1[a-z0-9]+)@(?:(udp|tcp):\/\/)?([^\s]+)$/i.exec(s);
    if (atFormat) {
      return {
        npub: validateNpub(atFormat[1]!),
        transport: ((atFormat[2] ?? "udp").toLowerCase()) as "udp" | "tcp",
        address: validateUplinkAddress(atFormat[3]!),
      };
    }
    throw new Error(
      `Unsupported uplink string "${s}". Use "udp://<ip>:<port>#<npub>" or { npub, address, transport }.`,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Each uplink must be an object or uplink URI string");
  }
  const obj = raw as Record<string, unknown>;
  const rawNpub = typeof obj.npub === "string" ? obj.npub : obj.peer;
  if (typeof rawNpub !== "string") {
    throw new Error("Uplink requires an npub");
  }
  const npub = validateNpub(rawNpub);
  if (typeof obj.address !== "string") {
    throw new Error("Uplink requires an address (ip:port)");
  }
  const address = validateUplinkAddress(obj.address);
  const rawTransport =
    obj.transport === undefined ? "udp" : String(obj.transport).toLowerCase();
  if (rawTransport !== "udp" && rawTransport !== "tcp") {
    throw new Error('Uplink transport must be "udp" or "tcp"');
  }
  let label: string | undefined;
  if (typeof obj.label === "string" && obj.label.trim()) {
    label = obj.label.trim().slice(0, 80);
  }
  return {
    npub,
    address,
    transport: rawTransport,
    ...(label ? { label } : {}),
  };
}

export function parseNativeFipsUplinks(raw: unknown): NativeFipsUplinkConfig[] {
  if (!Array.isArray(raw)) {
    throw new Error("uplinks must be an array");
  }
  if (raw.length > 8) {
    throw new Error("Configure at most 8 native FIPS uplinks");
  }
  const seen = new Set<string>();
  const out: NativeFipsUplinkConfig[] = [];
  for (const item of raw) {
    const parsed = parseSingleUplink(item);
    if (seen.has(parsed.npub)) {
      throw new Error(`Duplicate uplink npub: ${parsed.npub}`);
    }
    seen.add(parsed.npub);
    out.push(parsed);
  }
  return out;
}

function parseEnvUplinks(): NativeFipsUplinkConfig[] {
  const raw = process.env.ATLAS_FIPS_UPLINKS?.trim();
  if (!raw) return [];
  try {
    if (raw.startsWith("[")) {
      return parseNativeFipsUplinks(JSON.parse(raw));
    }
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw) as { peers?: unknown };
      if (Array.isArray(parsed.peers)) {
        return parseNativeFipsUplinks(parsed.peers);
      }
    }
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return parseNativeFipsUplinks(items);
  } catch {
    return [];
  }
}

export async function findAtlasPeerBinary(
  explicit?: string | null,
): Promise<string | null> {
  if (explicit === null) return null;
  const candidates: string[] = [];
  if (explicit && explicit.trim()) candidates.push(explicit.trim());
  if (process.env.ATLAS_PEER_BIN?.trim()) {
    candidates.push(process.env.ATLAS_PEER_BIN.trim());
  }
  if (process.env.CARGO_TARGET_DIR?.trim()) {
    candidates.push(join(process.env.CARGO_TARGET_DIR.trim(), "release", "atlas-peer"));
  }
  candidates.push(
    join(ROOT, "apps/android/native/target/release/atlas-peer"),
    join(ROOT, "target/release/atlas-peer"),
    "/opt/atlas/bin/atlas-peer",
    "/usr/local/bin/atlas-peer",
  );
  const onPath = Bun.which("atlas-peer");
  if (onPath) candidates.push(onPath);

  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* Try next candidate. */
    }
  }
  return null;
}

export function buildAtlasPeerArgs(params: {
  transport: "udp" | "tcp";
  bindAddress: string;
  stateDir: string;
  identityKeyPath: string;
  dataDir: string;
  rpcUpstream: string;
  statusFilePath: string;
  serverProfilePath: string;
  uplinksPath: string;
}): string[] {
  return [
    "serve",
    params.transport,
    params.bindAddress,
    params.bindAddress,
    params.stateDir,
    "--identity-key",
    params.identityKeyPath,
    "--host-data",
    params.dataDir,
    "--rpc-upstream",
    params.rpcUpstream,
    "--status-file",
    params.statusFilePath,
    "--server-profile",
    params.serverProfilePath,
    "--uplinks",
    params.uplinksPath,
  ];
}

export function translateNativeFipsHealth(input: {
  mode: NativeFipsMode;
  config: NativeFipsConfig;
  running: boolean;
  binaryPath: string | null;
  telemetry: NativeFipsStatusFile | null;
  statusFresh: boolean;
  serverNpub: string;
  keyPath: string;
  statusFilePath: string;
  localV4Count: number;
  lastError: string | null;
}): FipsHealthSummary {
  const {
    mode,
    config,
    running,
    binaryPath,
    telemetry,
    statusFresh,
    serverNpub,
    keyPath,
    statusFilePath,
    localV4Count,
    lastError,
  } = input;

  if (mode === "supervised" && !config.enabled && !running) {
    return {
      status: "offline",
      headline: "FIPS Node Disabled",
      detail:
        "Native FIPS mesh delivery is disabled in your server settings. Clients can only fetch maps if HTTPS delivery is enabled.",
      hints: [
        "Turn on Native FIPS below to let clients stream your maps directly by npub with no DNS or port forwarding.",
      ],
    };
  }

  if (mode === "sidecar" && (!telemetry || !statusFresh)) {
    return {
      status: "offline",
      headline: "Sidecar FIPS Daemon Not Reporting",
      detail: telemetry
        ? `Last telemetry heartbeat from atlas-peer.service was at ${telemetry.updatedAt} (stale).`
        : `ATLAS_FIPS_MODE=sidecar is active, but no telemetry file was found at ${statusFilePath}.`,
      hints: [
        "Check systemd service health: sudo systemctl status atlas-peer.service",
        `Ensure atlas-peer is started with --status-file ${statusFilePath} and --identity-key ${keyPath}.`,
      ],
    };
  }

  if (mode === "supervised" && !running && !statusFresh) {
    if (!binaryPath) {
      return {
        status: "offline",
        headline: "Native atlas-peer Binary Not Found",
        detail:
          "atlas-server could not locate the native Rust atlas-peer executable to supervise.",
        hints: [
          "Build atlas-peer with: cargo build --release --manifest-path apps/android/native/Cargo.toml --bin atlas-peer",
          "Set ATLAS_PEER_BIN=/path/to/atlas-peer, or use systemd sidecar mode (ATLAS_FIPS_MODE=sidecar).",
        ],
      };
    }
    return {
      status: "offline",
      headline: "FIPS Node Stopped",
      detail: lastError
        ? `Native atlas-peer is stopped (${lastError}).`
        : "Native atlas-peer is currently stopped.",
      hints: [
        "Click Start FIPS Node to resume serving maps over the FIPS mesh.",
      ],
    };
  }

  if (!telemetry || !statusFresh || telemetry.state === "starting") {
    return {
      status: "starting",
      headline: "Starting Native FIPS Node…",
      detail:
        "atlas-peer is booting and indexing your local v4 .atlas library. Telemetry updates every 5 seconds.",
      hints: [],
    };
  }

  if (telemetry.npub && telemetry.npub !== serverNpub) {
    return {
      status: "degraded",
      headline: "Identity Key Mismatch",
      detail: `atlas-peer is advertising ${telemetry.npub.slice(0, 18)}…, which does not match atlas-server's unified key (${serverNpub.slice(0, 18)}…).`,
      hints: [
        mode === "sidecar"
          ? `Restart atlas-peer.service with --identity-key ${keyPath} so both processes share one npub.`
          : "Click Restart FIPS Node to reload the unified identity.key.",
      ],
    };
  }

  const uplinks = telemetry.uplinks ?? [];
  const connected = uplinks.filter((u) => u.connected);
  const configuredCount = Math.max(config.uplinks.length, uplinks.length);
  const v4Count = Math.max(telemetry.maps?.v4Count ?? 0, localV4Count);
  const mapPhrase =
    v4Count === 0
      ? "no v4 maps yet"
      : `${v4Count} v4 map${v4Count === 1 ? "" : "s"}`;

  if (configuredCount > 0 && connected.length === 0) {
    return {
      status: "degraded",
      headline: "No Uplinks Connected",
      detail: `Native atlas-peer is running (${mapPhrase}), but 0 of ${configuredCount} configured uplinks are currently reachable.`,
      hints: [
        "Check outbound UDP/TCP firewall rules for your configured uplink addresses.",
        "Verify each uplink peer npub and IP:port below, or add a working public FIPS uplink.",
      ],
    };
  }

  if (connected.length > 0) {
    const rtts = connected
      .map((u) => u.rttMs)
      .filter((r): r is number => typeof r === "number" && Number.isFinite(r));
    const avgRtt = rtts.length
      ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length)
      : null;
    const rttSuffix = avgRtt !== null ? ` (${avgRtt} ms RTT)` : "";
    return {
      status: "online",
      headline: "Online & Reachable",
      detail: `Connected to ${connected.length} public uplink${connected.length === 1 ? "" : "s"}${rttSuffix}. Clients can stream your ${mapPhrase} by npub with no DNS or open firewall ports.`,
      hints:
        v4Count === 0
          ? ["Create or mirror a v4 map in the Create tab to start serving tiles over FIPS."]
          : [],
    };
  }

  return {
    status: "online",
    headline: "Running Locally (No Uplinks)",
    detail: `Native atlas-peer is online (${mapPhrase}), listening on ${config.bindAddress} without remote uplinks configured.`,
    hints: [
      "Add at least one public FIPS uplink below so remote clients can reach this server through NAT.",
    ],
  };
}

function defaultSpawnPeer(
  binary: string,
  args: string[],
  onLog: (line: string) => void,
): SpawnedPeerHandle {
  const proc = Bun.spawn([binary, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const pump = async (
    stream: ReadableStream<Uint8Array> | number | null | undefined,
    prefix: string,
  ) => {
    if (!stream || typeof stream === "number") return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) onLog(`${prefix}${line}`);
        }
      }
      if (buf.trim()) onLog(`${prefix}${buf}`);
    } catch {
      /* Ignore stream closure on termination. */
    } finally {
      reader.releaseLock();
    }
  };
  void pump(proc.stdout, "");
  void pump(proc.stderr, "");
  return {
    pid: proc.pid,
    exited: proc.exited,
    kill: (signal) => {
      try {
        proc.kill(signal as number | undefined);
      } catch {}
    },
  };
}

function parseStatusFile(raw: unknown): NativeFipsStatusFile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (v.version !== 1 || typeof v.updatedAt !== "string") return null;
  const mapsObj = (v.maps ?? {}) as Record<string, unknown>;
  const dgObj = (v.datagram ?? {}) as Record<string, unknown>;
  const rpcObj = (v.rpc ?? {}) as Record<string, unknown>;
  const rawUplinks = Array.isArray(v.uplinks) ? v.uplinks : [];
  const uplinks: NativeFipsUplinkTelemetry[] = rawUplinks
    .filter((u): u is Record<string, unknown> => Boolean(u) && typeof u === "object")
    .map((u) => ({
      address: String(u.address ?? ""),
      npub: String(u.npub ?? u.peer ?? ""),
      ...(typeof u.transport === "string" ? { transport: u.transport } : {}),
      connected: u.connected === true,
      rttMs: typeof u.rttMs === "number" ? u.rttMs : null,
      lastSeenAt: typeof u.lastSeenAt === "string" ? u.lastSeenAt : null,
    }));
  const rawEvents = Array.isArray(v.recentEvents) ? v.recentEvents : [];
  const recentEvents = rawEvents
    .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object")
    .slice(-50)
    .map((e) => ({
      at: String(e.at ?? ""),
      level: String(e.level ?? "info"),
      message: String(e.message ?? ""),
    }));
  const stateRaw = String(v.state ?? "starting");
  const state: NativeFipsStatusFile["state"] =
    stateRaw === "online" ||
    stateRaw === "degraded" ||
    stateRaw === "starting" ||
    stateRaw === "offline"
      ? stateRaw
      : "starting";
  return {
    version: 1,
    updatedAt: v.updatedAt,
    pid: typeof v.pid === "number" ? v.pid : 0,
    npub: typeof v.npub === "string" ? v.npub : "",
    pubkeyHex: typeof v.pubkeyHex === "string" ? v.pubkeyHex : "",
    fipsAddress: typeof v.fipsAddress === "string" ? v.fipsAddress : "",
    state,
    uplinks,
    maps: {
      readyCount: Number(mapsObj.readyCount ?? 0) || 0,
      v4Count: Number(mapsObj.v4Count ?? 0) || 0,
      indexedBlocks: Number(mapsObj.indexedBlocks ?? 0) || 0,
      totalBytes: Number(mapsObj.totalBytes ?? 0) || 0,
    },
    datagram: {
      port: Number(dgObj.port ?? 39020) || 39020,
      requests: Number(dgObj.requests ?? 0) || 0,
      chunksSent: Number(dgObj.chunksSent ?? 0) || 0,
      fecRecoveries: Number(dgObj.fecRecoveries ?? 0) || 0,
      bytesSent: Number(dgObj.bytesSent ?? 0) || 0,
      activePeers: Number(dgObj.activePeers ?? 0) || 0,
    },
    rpc: {
      port: Number(rpcObj.port ?? 39019) || 39019,
      requests: Number(rpcObj.requests ?? 0) || 0,
      errors: Number(rpcObj.errors ?? 0) || 0,
    },
    recentEvents,
  };
}

/**
 * Primary native Rust `atlas-peer` supervisor & sidecar telemetry manager.
 *
 * - `supervised` mode (default): spawns `atlas-peer` with unified `--identity-key`,
 *   `--host-data`, `--rpc-upstream`, `--status-file`, `--server-profile`, and `--uplinks`.
 * - `sidecar` mode: reads `<dataDir>/fips/native-status.json` written by systemd
 *   `atlas-peer.service` without spawning a second daemon.
 */
export class NativeFipsManager {
  readonly mode: NativeFipsMode;
  readonly fipsDir: string;
  readonly configPath: string;
  readonly uplinksPath: string;
  readonly statusFilePath: string;
  private rpcUpstream: string;
  private binaryPath: string | null;
  private statusStaleMs: number;
  private config: NativeFipsConfig;
  private child: SpawnedPeerHandle | null = null;
  private logs: string[] = [];
  private lastError: string | null = null;
  private lastTelemetry: NativeFipsStatusFile | null = null;
  private stopping = false;
  private closed = false;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private spawnPeer: NonNullable<NativeFipsManagerOptions["spawnPeer"]>;
  private readonly identity: ServerIdentity;
  private readonly dataDir: string;
  private readonly maps: NativeFipsManagerOptions["maps"];
  private readonly onChange?: (reason: string) => void;

  private constructor(
    options: NativeFipsManagerOptions,
    mode: NativeFipsMode,
    binaryPath: string | null,
    config: NativeFipsConfig,
  ) {
    this.dataDir = resolve(options.dataDir);
    this.fipsDir = join(this.dataDir, "fips");
    this.configPath = join(this.fipsDir, "native-config.json");
    this.uplinksPath = join(this.fipsDir, "uplinks.json");
    this.statusFilePath = join(this.fipsDir, "native-status.json");
    this.identity = options.identity;
    this.rpcUpstream = options.rpcUpstream;
    this.maps = options.maps;
    this.mode = mode;
    this.binaryPath = binaryPath;
    this.statusStaleMs = options.statusStaleMs ?? STATUS_STALE_MS;
    this.config = config;
    this.spawnPeer = options.spawnPeer ?? defaultSpawnPeer;
    this.onChange = options.onChange;
  }

  static async open(
    options: NativeFipsManagerOptions,
  ): Promise<NativeFipsManager> {
    const modeEnv = (process.env.ATLAS_FIPS_MODE ?? "").trim().toLowerCase();
    const mode: NativeFipsMode =
      options.mode ?? (modeEnv === "sidecar" ? "sidecar" : "supervised");
    const fipsDir = join(resolve(options.dataDir), "fips");
    await mkdir(fipsDir, { recursive: true });
    const configPath = join(fipsDir, "native-config.json");
    const uplinksPath = join(fipsDir, "uplinks.json");

    let config: NativeFipsConfig = {
      enabled: process.env.ATLAS_FIPS_ENABLED !== "0",
      autoStart: process.env.ATLAS_FIPS_AUTOSTART !== "0",
      transport:
        process.env.ATLAS_FIPS_TRANSPORT === "tcp" ? "tcp" : "udp",
      bindAddress: process.env.ATLAS_FIPS_BIND?.trim() || "0.0.0.0:42132",
      uplinks: parseEnvUplinks(),
    };

    let hadNativeConfig = false;
    try {
      const saved = JSON.parse(await readFile(configPath, "utf8")) as Partial<
        NativeFipsConfig
      >;
      hadNativeConfig = true;
      config = {
        enabled:
          typeof saved.enabled === "boolean" ? saved.enabled : config.enabled,
        autoStart:
          typeof saved.autoStart === "boolean"
            ? saved.autoStart
            : config.autoStart,
        transport:
          saved.transport === "tcp" || saved.transport === "udp"
            ? saved.transport
            : config.transport,
        bindAddress:
          typeof saved.bindAddress === "string" && saved.bindAddress.trim()
            ? saved.bindAddress.trim()
            : config.bindAddress,
        uplinks: Array.isArray(saved.uplinks)
          ? parseNativeFipsUplinks(saved.uplinks)
          : config.uplinks,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        /* Fall back to defaults on corrupt config. */
      }
    }

    // Preserve installer/operator-written `<dataDir>/fips/uplinks.json` when native-config.json does not exist yet.
    let hadExistingUplinksFile = false;
    try {
      const existingRaw = await readFile(uplinksPath, "utf8");
      hadExistingUplinksFile = true;
      if (!hadNativeConfig && config.uplinks.length === 0) {
        const parsed = JSON.parse(existingRaw) as { peers?: unknown };
        if (Array.isArray(parsed?.peers) && parsed.peers.length > 0) {
          config.uplinks = parseNativeFipsUplinks(parsed.peers);
        }
      }
    } catch {
      /* Missing or unreadable uplinks.json; handled cleanly below. */
    }

    const binaryPath =
      mode === "supervised"
        ? await findAtlasPeerBinary(options.binaryPath)
        : null;

    const manager = new NativeFipsManager(options, mode, binaryPath, config);
    // In sidecar mode without native-config.json, never overwrite an installer-managed uplinks.json on startup.
    if (
      hadNativeConfig ||
      !hadExistingUplinksFile ||
      (mode === "supervised" && config.uplinks.length > 0)
    ) {
      await manager.writeUplinksFile();
    }
    await manager.readTelemetry().catch(() => null);

    if (
      mode === "supervised" &&
      options.autoStartOnOpen !== false &&
      config.enabled &&
      config.autoStart &&
      binaryPath
    ) {
      await manager.start().catch((err) => {
        manager.lastError = err instanceof Error ? err.message : String(err);
      });
    }
    return manager;
  }

  private pushLog(line: string) {
    const stamped = `[${new Date().toISOString()}] ${line.slice(0, 512)}`;
    this.logs.push(stamped);
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
  }

  private async writeUplinksFile(): Promise<void> {
    // Emit only `peer` (never both `peer` and `npub`) because Rust atlas-peer uses
    // `#[serde(deny_unknown_fields)]` with `#[serde(alias = "npub")] pub peer: String`.
    const payload = {
      peers: this.config.uplinks.map((u) => ({
        peer: u.npub,
        transport: u.transport,
        address: u.address,
        ...(u.label ? { label: u.label } : {}),
      })),
    };
    await writeAtomicJson(this.uplinksPath, payload, 0o644);
  }

  private async persistConfig(): Promise<void> {
    await writeAtomicJson(this.configPath, this.config, 0o600);
    await this.writeUplinksFile();
  }

  updateRpcUpstream(url: string) {
    if (url === this.rpcUpstream) return;
    this.rpcUpstream = url;
  }

  async readTelemetry(): Promise<NativeFipsStatusFile | null> {
    try {
      const raw = JSON.parse(await readFile(this.statusFilePath, "utf8"));
      const parsed = parseStatusFile(raw);
      this.lastTelemetry = parsed;
      return parsed;
    } catch {
      return null;
    }
  }

  isStatusFresh(telemetry: NativeFipsStatusFile | null, nowMs = Date.now()): boolean {
    if (!telemetry?.updatedAt) return false;
    const ts = Date.parse(telemetry.updatedAt);
    if (!Number.isFinite(ts)) return false;
    return nowMs - ts <= this.statusStaleMs;
  }

  get observedFipsNpub(): string | null {
    if (this.lastTelemetry?.npub) return this.lastTelemetry.npub;
    return null;
  }

  /**
   * Public FIPS peer descriptor advertised in Nostr `kind:30064` announcements
   * (`["native-peer", npub]` and optional `["fips-addr", "udp://ip:port"]`).
   * Private/LAN/loopback bind addresses are never leaked onto public relays.
   */
  get advertisedNativePeer(): NativeFipsAdvertisedPeer | null {
    if (this.mode !== "sidecar" && !this.config.enabled) {
      return null;
    }
    const npub = (this.observedFipsNpub ?? this.identity.npub).trim().toLowerCase();
    if (!/^npub1[02-9ac-hj-np-z]{58}$/.test(npub)) {
      return null;
    }
    const transportEnv = (process.env.ATLAS_FIPS_TRANSPORT ?? "")
      .trim()
      .toLowerCase();
    const transport: "udp" | "tcp" =
      transportEnv === "tcp"
        ? "tcp"
        : transportEnv === "udp"
          ? "udp"
          : this.config.transport;
    const fipsAddr =
      formatAdvertisedFipsAddr(transport, process.env.ATLAS_FIPS_VISIBLE) ??
      formatAdvertisedFipsAddr(this.config.transport, this.config.bindAddress);
    return fipsAddr ? { npub, fipsAddr } : { npub };
  }

  get isRunning(): boolean {
    if (this.mode === "sidecar") {
      return this.isStatusFresh(this.lastTelemetry);
    }
    return this.child !== null;
  }

  /** Build the exact CLI args passed to supervised `atlas-peer`. */
  spawnArgs(): string[] {
    return buildAtlasPeerArgs({
      transport: this.config.transport,
      bindAddress: this.config.bindAddress,
      stateDir: this.fipsDir,
      identityKeyPath: this.identity.keyPath,
      dataDir: this.dataDir,
      rpcUpstream: this.rpcUpstream,
      statusFilePath: this.statusFilePath,
      serverProfilePath: this.identity.profilePath,
      uplinksPath: this.uplinksPath,
    });
  }

  async start(): Promise<NativeFipsView> {
    if (this.mode === "sidecar") {
      throw new Error(
        "Native FIPS is running in systemd sidecar mode (ATLAS_FIPS_MODE=sidecar). Manage it with: sudo systemctl start atlas-peer.service",
      );
    }
    if (this.closed) throw new Error("Native FIPS manager is closed");
    if (this.child) return this.view();
    if (!this.binaryPath) {
      this.binaryPath = await findAtlasPeerBinary();
    }
    if (!this.binaryPath) {
      this.lastError = "atlas-peer binary not found";
      throw new Error(
        "Native atlas-peer binary not found. Build apps/android/native or set ATLAS_PEER_BIN.",
      );
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    await this.writeUplinksFile();
    this.stopping = false;
    this.lastError = null;
    const args = this.spawnArgs();
    this.pushLog(`Starting ${this.binaryPath} ${args.join(" ")}`);
    const handle = this.spawnPeer(this.binaryPath, args, (line) =>
      this.pushLog(line),
    );
    this.child = handle;
    this.onChange?.("started");

    void handle.exited.then((code) => {
      if (this.child !== handle) return;
      this.child = null;
      this.pushLog(`atlas-peer exited with code ${code}`);
      if (!this.stopping && !this.closed && this.config.enabled && this.config.autoStart) {
        this.lastError = `Exited unexpectedly (code ${code})`;
        this.restartTimer = setTimeout(() => {
          this.restartTimer = undefined;
          if (!this.closed && !this.stopping && this.config.enabled) {
            void this.start().catch((err) => {
              this.lastError = err instanceof Error ? err.message : String(err);
            });
          }
        }, 3000);
        this.restartTimer.unref?.();
      }
      this.onChange?.("exited");
    });

    return this.view();
  }

  async stop(): Promise<NativeFipsView> {
    if (this.mode === "sidecar") {
      throw new Error(
        "Native FIPS is running in systemd sidecar mode (ATLAS_FIPS_MODE=sidecar). Manage it with: sudo systemctl stop atlas-peer.service",
      );
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const handle = this.child;
    if (!handle) return this.view();
    this.stopping = true;
    this.pushLog("Stopping atlas-peer (SIGTERM)…");
    handle.kill("SIGTERM");
    const exited = await Promise.race([
      handle.exited.then(() => true),
      new Promise<boolean>((resolvePromise) =>
        setTimeout(() => resolvePromise(false), 3000),
      ),
    ]);
    if (!exited) {
      this.pushLog("atlas-peer did not exit after SIGTERM; sending SIGKILL");
      handle.kill("SIGKILL");
      await Promise.race([
        handle.exited,
        new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 1000)),
      ]);
    }
    if (this.child === handle) this.child = null;
    this.onChange?.("stopped");
    return this.view();
  }

  async restart(): Promise<NativeFipsView> {
    if (this.mode === "sidecar") {
      throw new Error(
        "Native FIPS is running in systemd sidecar mode (ATLAS_FIPS_MODE=sidecar). Manage it with: sudo systemctl restart atlas-peer.service",
      );
    }
    await this.stop();
    return this.start();
  }

  /** Signal live config/profile reload (`SIGHUP`) to supervised `atlas-peer` without dropping clients. */
  reload(): boolean {
    if (this.mode === "supervised" && this.child) {
      this.pushLog("Sending SIGHUP to atlas-peer for live profile/config reload");
      this.child.kill("SIGHUP");
      return true;
    }
    return false;
  }

  /** Update native FIPS config (`enabled`, `autoStart`, `uplinks`, `transport`, `bindAddress`). */
  async updateConfig(patch: {
    enabled?: unknown;
    autoStart?: unknown;
    uplinks?: unknown;
    transport?: unknown;
    bindAddress?: unknown;
  }): Promise<NativeFipsView> {
    const next: NativeFipsConfig = {
      ...this.config,
      uplinks: [...this.config.uplinks],
    };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      next.enabled = patch.enabled;
    }
    if (patch.autoStart !== undefined) {
      if (typeof patch.autoStart !== "boolean") {
        throw new Error("autoStart must be a boolean");
      }
      next.autoStart = patch.autoStart;
    }
    if (patch.transport !== undefined) {
      if (patch.transport !== "udp" && patch.transport !== "tcp") {
        throw new Error('transport must be "udp" or "tcp"');
      }
      next.transport = patch.transport;
    }
    if (patch.bindAddress !== undefined) {
      if (typeof patch.bindAddress !== "string") {
        throw new Error("bindAddress must be a host:port string");
      }
      next.bindAddress = validateBindAddress(patch.bindAddress);
    }
    if (patch.uplinks !== undefined) {
      next.uplinks = parseNativeFipsUplinks(patch.uplinks);
    }

    const transportOrBindChanged =
      next.transport !== this.config.transport ||
      next.bindAddress !== this.config.bindAddress;
    this.config = next;
    await this.persistConfig();

    if (this.mode === "supervised") {
      if (!next.enabled && this.child) {
        await this.stop();
      } else if (next.enabled && this.child) {
        if (transportOrBindChanged) {
          await this.restart();
        } else {
          this.reload();
        }
      } else if (next.enabled && next.autoStart && !this.child && this.binaryPath) {
        await this.start().catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        });
      }
    }
    this.onChange?.("config-updated");
    return this.view();
  }

  /** Build live diagnostic snapshot including plain-English health summary. */
  async view(): Promise<NativeFipsView> {
    const telemetry = await this.readTelemetry();
    const fresh = this.isStatusFresh(telemetry);
    const fipsNpub = telemetry?.npub || null;
    const fipsKeyMatch = fipsNpub ? fipsNpub === this.identity.npub : true;
    const running = this.mode === "sidecar" ? fresh : this.child !== null;
    const localV4Count = this.maps().length;
    const health = translateNativeFipsHealth({
      mode: this.mode,
      config: this.config,
      running,
      binaryPath: this.binaryPath,
      telemetry,
      statusFresh: fresh,
      serverNpub: this.identity.npub,
      keyPath: this.identity.keyPath,
      statusFilePath: this.statusFilePath,
      localV4Count,
      lastError: this.lastError,
    });
    const recentLogs =
      telemetry?.recentEvents?.length
        ? [
            ...this.logs,
            ...telemetry.recentEvents.map(
              (e) => `[${e.at}] [${e.level}] ${e.message}`,
            ),
          ].slice(-MAX_LOG_LINES)
        : [...this.logs];

    return {
      engine: "native",
      mode: this.mode,
      running,
      managedExternally: this.mode === "sidecar",
      binaryPath: this.binaryPath,
      statusFilePath: this.statusFilePath,
      statusFresh: fresh,
      lastError: this.lastError,
      identity: {
        npub: this.identity.npub,
        pubkeyHex: this.identity.pubkeyHex,
        fipsNpub,
        fipsKeyMatch,
      },
      health,
      config: {
        ...this.config,
        uplinks: this.config.uplinks.map((u) => ({ ...u })),
      },
      telemetry,
      logs: recentLogs,
    };
  }

  /** Run live native FIPS reachability & v4 archive verification probe. */
  async probe(): Promise<FipsProbeResult> {
    const checkedAt = new Date().toISOString();
    const checks: FipsProbeCheck[] = [];

    // 1. Daemon status & identity match check
    const t0 = performance.now();
    const telemetry = await this.readTelemetry();
    const fresh = this.isStatusFresh(telemetry);
    const keyMatches = !telemetry?.npub || telemetry.npub === this.identity.npub;
    const daemonOk = Boolean(telemetry && fresh && keyMatches);
    checks.push({
      id: "daemonStatus",
      label: "Native atlas-peer daemon & identity",
      ok: daemonOk,
      detail: !telemetry
        ? `No native telemetry found at ${this.statusFilePath}.`
        : !fresh
          ? `Telemetry is stale (last updated ${telemetry.updatedAt}).`
          : !keyMatches
            ? `Key mismatch: atlas-peer uses ${telemetry.npub.slice(0, 18)}… instead of ${this.identity.npub.slice(0, 18)}….`
            : `Online (PID ${telemetry.pid}, ${telemetry.npub.slice(0, 18)}…, updated ${telemetry.updatedAt}).`,
      latencyMs: Math.max(0, Math.round(performance.now() - t0)),
    });

    // 2. Uplinks connectivity check
    const t1 = performance.now();
    const uplinks = telemetry?.uplinks ?? [];
    const connected = uplinks.filter((u) => u.connected);
    const configured = Math.max(this.config.uplinks.length, uplinks.length);
    const rtts = connected
      .map((u) => u.rttMs)
      .filter((r): r is number => typeof r === "number" && Number.isFinite(r));
    const avgRtt = rtts.length
      ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length)
      : null;
    const uplinksOk = connected.length > 0;
    checks.push({
      id: "uplinksConnected",
      label: "Public FIPS uplinks",
      ok: uplinksOk,
      detail: uplinksOk
        ? `${connected.length}/${configured} uplinks connected${avgRtt !== null ? ` (avg ${avgRtt} ms RTT)` : ""}.`
        : configured === 0
          ? "No public FIPS uplinks configured. Add an uplink to accept remote clients through NAT."
          : `0/${configured} configured uplinks connected. Check outbound UDP/TCP firewall rules.`,
      latencyMs: Math.max(0, Math.round(performance.now() - t1)),
    });

    // 3. v4 catalog presence check
    const t2 = performance.now();
    const servedMaps = this.maps();
    const reportedV4 = telemetry?.maps?.v4Count ?? 0;
    const reportedBlocks = telemetry?.maps?.indexedBlocks ?? 0;
    const catalogOk = reportedV4 > 0 || servedMaps.length > 0;
    checks.push({
      id: "v4Catalog",
      label: "ATLAS v4 catalog indexed",
      ok: catalogOk,
      detail: reportedV4 > 0
        ? `${reportedV4} v4 archive${reportedV4 === 1 ? "" : "s"} indexed (${reportedBlocks.toLocaleString()} blocks).`
        : servedMaps.length > 0
          ? `${servedMaps.length} local map${servedMaps.length === 1 ? "" : "s"} present (awaiting native atlas-peer index report).`
          : "No hosted maps available yet. Create or mirror a v4 map first.",
      latencyMs: Math.max(0, Math.round(performance.now() - t2)),
    });

    // 4. Real v4 `.atlas` header, index & block read check
    const t3 = performance.now();
    let v4ReadOk = false;
    let v4Detail = "No hosted .atlas archive found to verify.";
    for (const candidate of servedMaps) {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(candidate.path, "r");
        const st = await handle.stat();
        if (!st.isFile() || st.size < HEADER_SIZE) continue;
        const headerBuf = new Uint8Array(HEADER_SIZE);
        const { bytesRead } = await handle.read(headerBuf, 0, HEADER_SIZE, 0);
        if (bytesRead < HEADER_SIZE) continue;
        const header = parseHeader(headerBuf);
        if (header.version !== FORMAT_VERSION) {
          v4Detail = `Found "${candidate.offer.manifest.name}" (format v${header.version}), but expected ATLAS v4.`;
          continue;
        }
        const footerLen = header.fileLength - header.indexOffset;
        const footerBuf = new Uint8Array(footerLen);
        let at = 0;
        while (at < footerLen) {
          const r = await handle.read(
            footerBuf,
            at,
            footerLen - at,
            header.indexOffset + at,
          );
          if (!r.bytesRead) break;
          at += r.bytesRead;
        }
        const index = await decodeIndex(header, footerBuf);
        // Also read the first family's directory root blob bytes to verify block I/O.
        const firstFam = index.families[0];
        let verifiedBytes = 0;
        if (firstFam && firstFam.directoryRootLength > 0) {
          const sampleBuf = new Uint8Array(
            Math.min(firstFam.directoryRootLength, 4096),
          );
          const r = await handle.read(
            sampleBuf,
            0,
            sampleBuf.length,
            firstFam.directoryRootOffset,
          );
          verifiedBytes = r.bytesRead;
        }
        v4ReadOk = true;
        v4Detail = `Verified ATLAS001 v4 header & index on "${candidate.offer.manifest.name}" (${index.families.length} families, ${verifiedBytes} B block read OK).`;
        break;
      } catch (error) {
        v4Detail = `Archive read failed for "${candidate.offer.manifest.name}": ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    checks.push({
      id: "v4ArchiveRead",
      label: "ATLAS v4 header & block read",
      ok: v4ReadOk,
      detail: v4Detail,
      latencyMs: Math.max(0, Math.round(performance.now() - t3)),
    });

    return {
      ok: checks.every((c) => c.ok),
      checkedAt,
      checks,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    if (this.mode === "supervised" && this.child) {
      await this.stop().catch(() => {});
    }
  }
}
