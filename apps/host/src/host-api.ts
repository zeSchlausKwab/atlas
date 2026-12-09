import type { PreparationJob } from "../../server/preparations";

export type MapExposure = "fips+https" | "fips-only" | "private";

export interface ServerProfile {
  npub?: string;
  pubkeyHex?: string;
  name: string;
  description: string;
  image: string;
  website?: string;
  region?: string;
  updatedAt?: string;
}

export interface IdentityResponse {
  npub: string;
  pubkeyHex: string;
  keyPath?: string;
  keySource?: string;
  migratedFromLegacy?: boolean;
  profile: ServerProfile;
  kind0Event?: SignedNostrEvent | null;
  relayResults?: RelayStatus[];
  fipsKeyMatch?: boolean;
  fipsNpub?: string | null;
  backupNsec?: string;
}

export interface SignedNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface RelayStatus {
  relay: string;
  status: "ok" | "pending" | "error";
  error?: string;
}

export interface FipsUplinkConfig {
  npub: string;
  address: string;
  transport: "udp" | "tcp";
  label?: string;
}

export interface FipsRecentEvent {
  at?: string;
  level?: string;
  message?: string;
}

export interface NativeFipsTelemetry {
  version?: number;
  updatedAt?: string;
  pid?: number;
  npub?: string;
  pubkeyHex?: string;
  fipsAddress?: string;
  state?: string;
  uplinks?: Array<{
    peer?: string;
    npub?: string;
    address?: string;
    transport?: string;
    connected?: boolean;
    rttMs?: number;
    label?: string;
  }>;
  maps?: {
    readyCount?: number;
    v4Count?: number;
    count?: number;
    indexedBlocks?: number;
    blocks?: number;
  };
  datagram?: {
    requests?: number;
    chunksSent?: number;
    received?: number;
    sent?: number;
    datagramsReceived?: number;
    fecRecovered?: number;
    fecRecoveries?: number;
    bytesServed?: number;
    bytesSent?: number;
    activePeers?: number;
  };
  rpc?: {
    requests?: number;
    calls?: number;
    errors?: number;
  };
  recentEvents?: Array<string | FipsRecentEvent>;
}

export function formatFipsLogEntry(
  entry: string | FipsRecentEvent,
): string {
  if (typeof entry === "string") return entry;
  const at = entry.at ? `[${entry.at}] ` : "";
  const level = entry.level ? `[${entry.level}] ` : "";
  return `${at}${level}${entry.message ?? ""}`.trim();
}

export interface FipsStatusResponse {
  engine?: string;
  mode?: "supervised" | "sidecar" | string;
  running?: boolean;
  managedExternally?: boolean;
  identity?: {
    npub?: string;
    pubkeyHex?: string;
    fipsKeyMatch?: boolean;
  };
  health?: {
    status: "online" | "degraded" | "offline" | "starting";
    headline: string;
    detail: string;
    hints?: string[];
  };
  config?: {
    enabled?: boolean;
    autoStart?: boolean;
    transport?: string;
    bindAddress?: string;
    uplinks?: FipsUplinkConfig[];
  };
  telemetry?: NativeFipsTelemetry | null;
  statusFresh?: boolean;
  logs?: string[];
}

export interface FipsProbeResponse {
  ok: boolean;
  checkedAt: string;
  checks: Array<{
    id: string;
    label: string;
    ok: boolean;
    detail: string;
    latencyMs?: number;
  }>;
}

export interface HttpsTestCheck {
  id: "tlsHealth" | "cors" | "range206V4" | "clientUi" | string;
  label: string;
  ok: boolean;
  status?: number | string;
  detail: string;
  hint?: string;
  latencyMs?: number;
}

export interface HttpsTestResponse {
  ok: boolean;
  url: string;
  checkedAt: string;
  checks: HttpsTestCheck[];
}

export interface HttpsConfigResponse {
  config: {
    enabled: boolean;
    publicUrl: string;
    defaultExposure: MapExposure;
    updatedAt?: string;
  };
  effectivePublicUrl?: string;
  caddyfile?: string;
  mapsExposureSummary?: {
    total: number;
    fipsPlusHttps: number;
    fipsOnly: number;
    private: number;
  };
  lastTest?: HttpsTestResponse | null;
}

export interface AnnouncementRecord {
  id: string;
  kind: number;
  dTag?: string;
  mapId?: string;
  title: string;
  summary: string;
  createdAt: number;
  expiresAt?: number;
  relayStatuses?: RelayStatus[];
  event?: SignedNostrEvent;
}

export interface AnnouncementsResponse {
  npub: string;
  pubkeyHex?: string;
  relays: string[];
  kind0: AnnouncementRecord | null;
  maps: AnnouncementRecord[];
  rootManifests: AnnouncementRecord[];
  lastPublishedAt?: string | null;
}

export interface CoverageHoster {
  pubkeyHex: string;
  npub: string;
  name: string;
  image?: string;
  local: boolean;
  mapId?: string;
  sourceId?: string;
  families: string[];
  bytes?: number;
  canMirror: boolean;
}

export interface CoverageCell {
  shard: string;
  x: number;
  y: number;
  continent: string;
  label: string;
  bounds: [number, number, number, number];
  hosterCount: number;
  tier: string | number;
  localHosted: boolean;
  localMapId?: string;
  estimatedBytes: number;
  estimatedGeometryBytes: number;
  estimatedFullStackBytes: number;
  canMirror: boolean;
  canCompile: boolean;
  mirrorSourceId?: string;
  hosters: CoverageHoster[];
}

export interface CoverageContinentSummary {
  id: string;
  label?: string;
  name?: string;
  totalCells?: number;
  coveredCells?: number;
  estimatedGeometryBytes?: number;
  estimatedFullStackBytes?: number;
}

export interface NetworkCoverageResponse {
  family: string;
  updatedAt?: string;
  localNpub?: string;
  summary: {
    totalInhabitedCells: number;
    coveredCells: number;
    uncoveredCells: number;
    fragileCells: number;
    growingCells: number;
    healthyCells: number;
    localHostedShards: number;
    localHostedBytes: number;
    singleHosterReliantCells: number;
  };
  continents: CoverageContinentSummary[];
  cells: CoverageCell[];
  localPlanetPbfAvailable?: boolean;
  localPbfSources?: Array<{
    id: string;
    name: string;
    kind: string;
    bytes: number;
  }>;
}

export interface ContributePlanItem {
  shard: string;
  label?: string;
  continent?: string;
  action: "mirror" | "compile";
  estimatedBytes: number;
  hosterCount?: number;
  sourceId?: string;
  reason?: string;
}

export interface ContributePlanResponse {
  budgetGb: number;
  budgetBytes: number;
  strategy: string;
  family: string;
  continent?: string | null;
  totalEstimatedBytes: number;
  totalEstimatedGb: number;
  mirrorCount: number;
  compileCount: number;
  freeDiskBytes?: number;
  items: ContributePlanItem[];
  impactSummary?: string;
}

export interface ScratchStorageResponse {
  autoPruneScratch: boolean;
  disk?: {
    availableBytes: number;
    totalBytes: number;
  };
  mapsBytes: number;
  mapsCount: number;
  scratchBytes: number;
  prunableBytes: number;
  activeProtectedBytes: number;
  activeJobCount: number;
  queuedJobCount: number;
  directories?: Array<{
    path: string;
    bytes: number;
    protected: boolean;
    jobId?: string;
  }>;
}

export interface PreparationsPayload {
  jobs: PreparationJob[];
  cachedSources?: Array<{
    id: string;
    name: string;
    kind: string;
    bytes: number;
    sha256?: string;
  }>;
  atlasSources?: Array<{
    id: string;
    manifest: any;
    available: any;
    bytes?: number;
  }>;
  oceanSource?: { url: string; sha256: string; bytes?: number } | null;
  globalSource?: { ready: boolean };
  storage?: { availableBytes: number; totalBytes: number };
  workStorage?: { policy: string; location?: { label: string; kind: string } };
}

export interface HostConfigPayload {
  clientUrl?: string;
  serverProfile?: ServerProfile;
  discovery?: { pubkey?: string; npub?: string; relays?: string[] };
  delivery?: { fips?: boolean; http?: boolean };
  administration?: {
    allowed?: boolean;
    networkAllowed?: boolean;
    authRequired?: boolean;
    authenticated?: boolean;
    message?: string;
    mode?: string;
  };
}

/** Strictly allow only http: or https: URLs (blocks javascript:, data:, vbscript:, etc.). */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

export function truncateNpub(npub: string | undefined | null): string {
  if (!npub) return "uninitialized";
  if (npub.length <= 20) return npub;
  return `${npub.slice(0, 11)}…${npub.slice(-6)}`;
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export async function apiJson<T = any>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store",
    ...init,
  });
  if (response.status === 401) {
    if (typeof document !== "undefined") {
      document.dispatchEvent(new Event("atlas-admin-auth-required"));
    }
    throw new Error("Administrator sign-in required.");
  }
  const text = await response.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${response.status}` };
  }
  if (!response.ok) {
    throw new Error(data?.error ?? `Request failed (HTTP ${response.status})`);
  }
  return data as T;
}

export async function apiPost<T = any>(url: string, body: unknown): Promise<T> {
  return apiJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  if (typeof document === "undefined") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText =
    "position:fixed;inset-block-start:0;inset-inline-start:0;opacity:0;pointer-events:none";
  document.body.append(ta);
  ta.select();
  try {
    return (
      typeof document.execCommand === "function" &&
      document.execCommand("copy")
    );
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}
