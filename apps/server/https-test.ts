import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import {
  FORMAT_VERSION,
  HEADER_SIZE,
  parseHeader,
} from "../../packages/format/src/index";
import type { MapOffer } from "../../packages/format/src/catalog";
import {
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import {
  validateMapExposure,
  type MapAccessStore,
  type MapExposure,
} from "./map-access";

export interface HttpsDeliveryConfig {
  enabled: boolean;
  publicUrl: string;
  defaultExposure: MapExposure;
  updatedAt: string;
}

export interface HttpsMapsExposureSummary {
  total: number;
  fipsPlusHttps: number;
  fipsOnly: number;
  private: number;
}

export interface HttpsSelfTestCheck {
  id: "tlsHealth" | "cors" | "range206V4" | "clientUi";
  label: string;
  ok: boolean;
  status: number | null;
  detail: string;
  hint: string | null;
  latencyMs: number;
}

export interface HttpsSelfTestResult {
  ok: boolean;
  url: string;
  checkedAt: string;
  checks: HttpsSelfTestCheck[];
}

export interface HttpsAdminView {
  config: HttpsDeliveryConfig;
  effectivePublicUrl: string;
  caddyfile: string;
  mapsExposureSummary: HttpsMapsExposureSummary;
  lastTest: HttpsSelfTestResult | null;
}

export interface HttpsDeliveryManagerOptions {
  dataDir: string;
  port: number;
  fallbackOrigin: string;
  mapAccess: MapAccessStore;
  maps: () => Array<{ id: string; path: string; offer: MapOffer }>;
  expectedNpub?: () => string;
  onConfigChange?: (config: HttpsDeliveryConfig) => void | Promise<void>;
  /** Custom fetch implementation for deterministic self-test unit tests. */
  fetchFn?: typeof fetch;
  /** Timeout per self-test HTTP probe in ms (default 10_000). */
  timeoutMs?: number;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "fd00:ec2::254",
]);

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isLoopbackHost(hostname: string): boolean {
  const clean = stripBrackets(hostname.toLowerCase());
  return (
    clean === "127.0.0.1" ||
    clean === "localhost" ||
    clean === "::1" ||
    clean.endsWith(".localhost")
  );
}

/** Safely validate a public/self-test HTTP(S) base URL (blocking non-HTTP schemes, credentials, and metadata hosts). */
export function validateHttpsBaseUrl(raw: string): URL {
  if (typeof raw !== "string") {
    throw new Error("Public URL must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error("Provide a valid http:// or https:// URL");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `Disallowed URL scheme "${url.protocol}". Only http:// and https:// URLs are supported.`,
    );
  }
  if (url.username || url.password) {
    throw new Error("URL must not contain embedded credentials");
  }
  if (url.hash || url.search) {
    throw new Error("Base URL must not include a query string or fragment");
  }
  const host = stripBrackets(url.hostname.toLowerCase());
  if (!host) {
    throw new Error("URL must include a hostname");
  }
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:")
  ) {
    throw new Error(`Blocked cloud metadata or link-local address: ${host}`);
  }
  return url;
}

export function normalizeHttpsBaseUrl(raw: string): string {
  const url = validateHttpsBaseUrl(raw);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

export function generateCaddyfileSnippet(
  publicUrl: string,
  port: number,
): string {
  let siteAddress = "maps.example.com";
  if (publicUrl.trim()) {
    try {
      const parsed = new URL(publicUrl);
      siteAddress =
        parsed.protocol === "http:"
          ? `http://${parsed.host}`
          : parsed.host;
    } catch {
      /* Keep placeholder domain. */
    }
  }
  return [
    `${siteAddress} {`,
    `    # Only compress non-binary, non-range, non-SSE responses so .atlas 206 byte ranges stay intact`,
    `    @compressible {`,
    `        not path *.atlas`,
    `        not path /admin/events`,
    `        not header Range *`,
    `    }`,
    `    encode @compressible zstd gzip`,
    ``,
    `    # Pass byte-range (.atlas) and CORS headers transparently without buffering`,
    `    reverse_proxy 127.0.0.1:${port} {`,
    `        flush_interval -1`,
    `        header_up Host {host}`,
    `        header_up X-Forwarded-Proto {scheme}`,
    `    }`,
    ``,
    `    header {`,
    `        Strict-Transport-Security "max-age=31536000; includeSubDomains"`,
    `        X-Content-Type-Options "nosniff"`,
    `    }`,
    `}`,
  ].join("\n");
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

function isJsonContentType(request: Request): boolean {
  const ct = request.headers.get("Content-Type");
  if (!ct) return false;
  return ct.split(";")[0]?.trim().toLowerCase() === "application/json";
}

export class HttpsDeliveryManager {
  readonly configPath: string;
  private _config: HttpsDeliveryConfig;
  private lastTest: HttpsSelfTestResult | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  private fallbackOrigin: string;
  private readonly port: number;
  private readonly mapAccess: MapAccessStore;
  private readonly maps: HttpsDeliveryManagerOptions["maps"];
  private readonly expectedNpub?: () => string;
  private readonly onConfigChange?: HttpsDeliveryManagerOptions["onConfigChange"];
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  private constructor(
    options: HttpsDeliveryManagerOptions,
    configPath: string,
    config: HttpsDeliveryConfig,
  ) {
    this.configPath = configPath;
    this._config = config;
    this.port = options.port;
    this.fallbackOrigin = options.fallbackOrigin;
    this.mapAccess = options.mapAccess;
    this.maps = options.maps;
    this.expectedNpub = options.expectedNpub;
    this.onConfigChange = options.onConfigChange;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  static async open(
    options: HttpsDeliveryManagerOptions,
  ): Promise<HttpsDeliveryManager> {
    await mkdir(options.dataDir, { recursive: true });
    const configPath = join(options.dataDir, "https-config.json");
    const envPublicUrl = process.env.ATLAS_PUBLIC_URL?.trim() || "";
    // Web consumers stream .atlas maps over classic HTTPS/HTTP by default
    // unless explicitly disabled via ATLAS_HTTP_DELIVERY=0.
    const envEnabled = process.env.ATLAS_HTTP_DELIVERY !== "0";
    let normalizedEnvUrl = "";
    if (envPublicUrl) {
      try {
        normalizedEnvUrl = normalizeHttpsBaseUrl(envPublicUrl);
      } catch {
        normalizedEnvUrl = "";
      }
    }

    let config: HttpsDeliveryConfig = {
      enabled: envEnabled,
      publicUrl: normalizedEnvUrl,
      defaultExposure: envEnabled ? "fips+https" : "fips-only",
      updatedAt: new Date().toISOString(),
    };

    try {
      const saved = JSON.parse(await readFile(configPath, "utf8")) as Partial<
        HttpsDeliveryConfig
      >;
      config = {
        enabled:
          typeof saved.enabled === "boolean" ? saved.enabled : config.enabled,
        publicUrl:
          typeof saved.publicUrl === "string" && saved.publicUrl.trim()
            ? normalizeHttpsBaseUrl(saved.publicUrl)
            : "",
        defaultExposure:
          saved.defaultExposure !== undefined
            ? validateMapExposure(saved.defaultExposure)
            : config.defaultExposure,
        updatedAt:
          typeof saved.updatedAt === "string" &&
          Number.isFinite(Date.parse(saved.updatedAt))
            ? saved.updatedAt
            : new Date().toISOString(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        /* Keep safe defaults on corrupt config. */
      }
    }

    const manager = new HttpsDeliveryManager(options, configPath, config);
    options.mapAccess.defaultExposureProvider = () =>
      manager._config.defaultExposure;
    return manager;
  }

  get config(): HttpsDeliveryConfig {
    return { ...this._config };
  }

  get effectivePublicUrl(): string {
    return this._config.publicUrl || this.fallbackOrigin;
  }

  updateFallbackOrigin(origin: string) {
    this.fallbackOrigin = origin;
  }

  mapsExposureSummary(): HttpsMapsExposureSummary {
    let total = 0;
    let fipsPlusHttps = 0;
    let fipsOnly = 0;
    let priv = 0;
    for (const m of this.maps()) {
      total++;
      const exp = this.mapAccess.getExposure(m.id, this._config.defaultExposure);
      if (exp === "private") priv++;
      else if (exp === "fips-only") fipsOnly++;
      else fipsPlusHttps++;
    }
    return {
      total,
      fipsPlusHttps,
      fipsOnly,
      private: priv,
    };
  }

  view(): HttpsAdminView {
    return {
      config: this.config,
      effectivePublicUrl: this.effectivePublicUrl,
      caddyfile: generateCaddyfileSnippet(this._config.publicUrl, this.port),
      mapsExposureSummary: this.mapsExposureSummary(),
      lastTest: this.lastTest ? structuredClone(this.lastTest) : null,
    };
  }

  async updateConfig(patch: {
    enabled?: unknown;
    publicUrl?: unknown;
    defaultExposure?: unknown;
  }): Promise<HttpsAdminView> {
    const next: HttpsDeliveryConfig = {
      ...this._config,
      updatedAt: new Date().toISOString(),
    };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      next.enabled = patch.enabled;
    }
    if (patch.publicUrl !== undefined) {
      if (typeof patch.publicUrl !== "string") {
        throw new Error("publicUrl must be a string");
      }
      next.publicUrl = patch.publicUrl.trim()
        ? normalizeHttpsBaseUrl(patch.publicUrl)
        : "";
    }
    if (patch.defaultExposure !== undefined) {
      next.defaultExposure = validateMapExposure(patch.defaultExposure);
    }

    const work = this.writes.then(async () => {
      await writeAtomicJson(this.configPath, next, 0o600);
      this._config = next;
      await this.onConfigChange?.(this.config);
    });
    this.writes = work.catch(() => {});
    await work;
    return this.view();
  }

  /** Run live 4-check HTTPS delivery self-test against the configured or supplied URL. */
  async runSelfTest(rawUrl?: string): Promise<HttpsSelfTestResult> {
    const targetInput =
      rawUrl !== undefined && rawUrl.trim()
        ? rawUrl
        : this._config.publicUrl || this.fallbackOrigin;
    const parsedUrl = validateHttpsBaseUrl(targetInput);
    const baseUrl = normalizeHttpsBaseUrl(parsedUrl.href);
    const checkedAt = new Date().toISOString();
    const checks: HttpsSelfTestCheck[] = [];
    const expectedNpub = this.expectedNpub?.();

    // 1. TLS & /health check
    {
      const start = performance.now();
      try {
        const res = await this.fetchFn(`${baseUrl}/health`, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: "follow",
        });
        const latencyMs = Math.max(0, Math.round(performance.now() - start));
        const body = (await res.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        const isAtlasHealth =
          res.ok && body?.ok === true && body?.service === "atlas-server";
        const isHttps = parsedUrl.protocol === "https:";
        const isLoopback = isLoopbackHost(parsedUrl.hostname);
        const npubMatches =
          !expectedNpub || !body?.npub || body.npub === expectedNpub;

        if (!isAtlasHealth) {
          checks.push({
            id: "tlsHealth",
            label: "TLS & /health endpoint",
            ok: false,
            status: res.status,
            detail: `GET ${baseUrl}/health returned HTTP ${res.status} without a valid atlas-server health payload.`,
            hint: "Verify your DNS record points to this server and Caddy reverse_proxy forwards traffic to 127.0.0.1:" + this.port + ".",
            latencyMs,
          });
        } else if (!isHttps && !isLoopback) {
          checks.push({
            id: "tlsHealth",
            label: "TLS & /health endpoint",
            ok: false,
            status: res.status,
            detail: `Reached atlas-server over plain HTTP (no TLS) at ${baseUrl}/health.`,
            hint: "Switch your Public URL to https:// and run Caddy Auto-HTTPS so browsers and mobile apps trust the connection.",
            latencyMs,
          });
        } else if (!npubMatches) {
          checks.push({
            id: "tlsHealth",
            label: "TLS & /health endpoint",
            ok: false,
            status: res.status,
            detail: `Reached another Atlas server (${String(body?.npub).slice(0, 18)}…), not this server (${expectedNpub?.slice(0, 18)}…).`,
            hint: "Check your DNS A/AAAA record and Caddy upstream port so this URL routes to this Atlas server.",
            latencyMs,
          });
        } else {
          checks.push({
            id: "tlsHealth",
            label: "TLS & /health endpoint",
            ok: true,
            status: res.status,
            detail: isHttps
              ? `HTTPS reachable (HTTP ${res.status}, atlas-server identity verified).`
              : `Loopback HTTP reachable (HTTP ${res.status}, atlas-server identity verified).`,
            hint: isHttps
              ? null
              : "Loopback HTTP succeeded. Use an https:// domain with Caddy Auto-HTTPS for public internet delivery.",
            latencyMs,
          });
        }
      } catch (error) {
        checks.push({
          id: "tlsHealth",
          label: "TLS & /health endpoint",
          ok: false,
          status: null,
          detail: `Could not reach ${baseUrl}/health: ${error instanceof Error ? error.message : String(error)}`,
          hint: "Ensure ports 80 and 443 are open in your VPS/cloud firewall and Caddy has finished issuing a Let's Encrypt certificate.",
          latencyMs: Math.max(0, Math.round(performance.now() - start)),
        });
      }
    }

    // 2. CORS headers check
    {
      const start = performance.now();
      try {
        const res = await this.fetchFn(`${baseUrl}/catalog`, {
          method: "GET",
          headers: { Origin: "https://atlas-cors-check.example" },
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: "follow",
        });
        const latencyMs = Math.max(0, Math.round(performance.now() - start));
        const acao = res.headers.get("access-control-allow-origin");
        const ok = res.ok && Boolean(acao);
        checks.push({
          id: "cors",
          label: "CORS headers",
          ok,
          status: res.status,
          detail: ok
            ? `Access-Control-Allow-Origin: ${acao}`
            : `Missing Access-Control-Allow-Origin header on /catalog (HTTP ${res.status}).`,
          hint: ok
            ? null
            : "Ensure your reverse proxy does not strip Access-Control-Allow-Origin and check ATLAS_CORS_ORIGINS.",
          latencyMs,
        });
      } catch (error) {
        checks.push({
          id: "cors",
          label: "CORS headers",
          ok: false,
          status: null,
          detail: `CORS probe failed: ${error instanceof Error ? error.message : String(error)}`,
          hint: "Fix TLS/network reachability first, then re-run the self-test.",
          latencyMs: Math.max(0, Math.round(performance.now() - start)),
        });
      }
    }

    // 3. HTTP 206 byte-range read on a hosted v4 `.atlas` header
    {
      const start = performance.now();
      const allMaps = this.maps();
      const publicHttpsMaps = allMaps.filter(
        (m) =>
          this.mapAccess.getExposure(m.id, this._config.defaultExposure) ===
          "fips+https",
      );
      const targetMap = publicHttpsMaps[0] ?? allMaps[0];
      if (!targetMap) {
        checks.push({
          id: "range206V4",
          label: "HTTP 206 byte-range v4 .atlas read",
          ok: false,
          status: null,
          detail: "No hosted .atlas maps exist on this server yet.",
          hint: "Create, import, or mirror a v4 map in the Create tab, then re-run the HTTPS self-test.",
          latencyMs: 0,
        });
      } else {
        const mapUrl = `${baseUrl}/maps/${targetMap.id}.atlas`;
        try {
          const res = await this.fetchFn(mapUrl, {
            method: "GET",
            headers: { Range: `bytes=0-${HEADER_SIZE - 1}` },
            signal: AbortSignal.timeout(this.timeoutMs),
            redirect: "follow",
          });
          const latencyMs = Math.max(0, Math.round(performance.now() - start));
          const bytes = new Uint8Array(await res.arrayBuffer());
          const contentRange = res.headers.get("content-range");
          if (res.status === 403) {
            checks.push({
              id: "range206V4",
              label: "HTTP 206 byte-range v4 .atlas read",
              ok: false,
              status: 403,
              detail: `HTTP 403 when reading ${targetMap.offer.manifest.name} over HTTPS.`,
              hint: "Enable Public HTTPS Delivery and ensure at least one map has exposure set to FIPS + HTTPS.",
              latencyMs,
            });
          } else if (res.status !== 206) {
            checks.push({
              id: "range206V4",
              label: "HTTP 206 byte-range v4 .atlas read",
              ok: false,
              status: res.status,
              detail: `Expected HTTP 206 Partial Content for Range: bytes=0-63, got HTTP ${res.status}.`,
              hint: "Check that your reverse proxy forwards Range and Accept-Ranges headers without buffering or compressing .atlas responses.",
              latencyMs,
            });
          } else if (bytes.length < HEADER_SIZE) {
            checks.push({
              id: "range206V4",
              label: "HTTP 206 byte-range v4 .atlas read",
              ok: false,
              status: 206,
              detail: `Range read returned only ${bytes.length} bytes (expected ${HEADER_SIZE}).`,
              hint: "Verify the reverse proxy is not truncating or re-encoding binary Range responses.",
              latencyMs,
            });
          } else {
            let parsedVersion: number | null = null;
            let magicOk = false;
            try {
              const header = parseHeader(bytes.subarray(0, HEADER_SIZE));
              parsedVersion = header.version;
              magicOk = true;
            } catch {
              magicOk = false;
            }
            const isV4 = magicOk && parsedVersion === FORMAT_VERSION;
            checks.push({
              id: "range206V4",
              label: "HTTP 206 byte-range v4 .atlas read",
              ok: isV4,
              status: 206,
              detail: isV4
                ? `HTTP 206 OK (${contentRange ?? "bytes 0-63"}) · verified ATLAS001 v4 magic on "${targetMap.offer.manifest.name}".`
                : magicOk
                  ? `HTTP 206 OK, but "${targetMap.offer.manifest.name}" is ATLAS v${parsedVersion} (expected v4).`
                  : `HTTP 206 received, but first 64 bytes did not match ATLAS001 header magic.`,
              hint: isV4
                ? null
                : magicOk
                  ? "Rebuild or import an ATLAS v4 archive for v4 tile-pack and Merkle support."
                  : "Ensure Caddy/CDN does not apply gzip/brotli transformation to application/vnd.atlas byte ranges.",
              latencyMs,
            });
          }
        } catch (error) {
          checks.push({
            id: "range206V4",
            label: "HTTP 206 byte-range v4 .atlas read",
            ok: false,
            status: null,
            detail: `Byte-range request to ${mapUrl} failed: ${error instanceof Error ? error.message : String(error)}`,
            hint: "Ensure Public HTTPS Delivery is enabled and the URL is reachable.",
            latencyMs: Math.max(0, Math.round(performance.now() - start)),
          });
        }
      }
    }

    // 4. Embedded Client UI (/) check
    {
      const start = performance.now();
      try {
        const res = await this.fetchFn(`${baseUrl}/`, {
          method: "GET",
          headers: { Accept: "text/html,application/json" },
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: "follow",
        });
        const latencyMs = Math.max(0, Math.round(performance.now() - start));
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        const isHtml = ct.includes("text/html");
        const ok = res.ok;
        checks.push({
          id: "clientUi",
          label: "Embedded Client UI (/)",
          ok,
          status: res.status,
          detail: ok
            ? isHtml
              ? `HTTP ${res.status} · Embedded interactive map client is live at ${baseUrl}/.`
              : `HTTP ${res.status} · Atlas JSON discovery root responded (embedded HTML client disabled).`
            : `GET ${baseUrl}/ returned HTTP ${res.status}.`,
          hint: !ok
            ? "Check Caddy reverse_proxy routing for /."
            : !isHtml
              ? "Build dist/client (bun run build:client) and set ATLAS_EMBED_CLIENT=1 to serve the interactive map at /."
              : null,
          latencyMs,
        });
      } catch (error) {
        checks.push({
          id: "clientUi",
          label: "Embedded Client UI (/)",
          ok: false,
          status: null,
          detail: `Could not load ${baseUrl}/: ${error instanceof Error ? error.message : String(error)}`,
          hint: "Ensure Caddy/TLS is active and forwarding / to atlas-server.",
          latencyMs: Math.max(0, Math.round(performance.now() - start)),
        });
      }
    }

    const result: HttpsSelfTestResult = {
      ok: checks.every((c) => c.ok),
      url: baseUrl,
      checkedAt,
      checks,
    };
    this.lastTest = result;
    return result;
  }

  async handle(
    request: Request,
    remoteAddress: string | undefined,
    access: AdminAccess,
  ): Promise<Response | undefined> {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/admin/https" && !pathname.startsWith("/admin/https/")) {
      return undefined;
    }
    const json = (body: unknown, status = 200) =>
      Response.json(body, {
        status,
        headers: { "Cache-Control": "no-store" },
      });

    if (!access(request, remoteAddress)) {
      return unauthorizedResponse(
        access,
        request,
        remoteAddress,
        ADMIN_DENIED,
        true,
      );
    }

    if (pathname === "/admin/https") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      return json(this.view());
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    if (!isSameOriginMutation(access, request)) {
      return json({ error: "Same-origin request required" }, 403);
    }

    if (pathname === "/admin/https/config") {
      if (!isJsonContentType(request)) {
        return json({ error: "Same-origin JSON request required" }, 403);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json({ error: "Request body must be a JSON object" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      try {
        return json(await this.updateConfig(body));
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    if (pathname === "/admin/https/test") {
      let targetUrl: string | undefined;
      try {
        const raw = await request.text();
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (parsed.url !== undefined && parsed.url !== null) {
              if (typeof parsed.url !== "string") {
                return json({ error: "url must be a string" }, 400);
              }
              targetUrl = parsed.url;
            }
          }
        }
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      try {
        return json(await this.runSelfTest(targetUrl));
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    return json({ error: "Not found" }, 404);
  }

  async close(): Promise<void> {
    await this.writes;
  }
}
