import { BlockList, isIP } from "node:net";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface AdminAccessOptions {
  token?: string;
  sessionSecret?: string;
  sessionTtlMs?: number;
}

export interface AdminAccess {
  (request: Request, remoteAddress?: string): boolean;
  readonly authRequired?: boolean;
  readonly hasLanPolicy?: boolean;
  networkAllowed?(request: Request, remoteAddress?: string): boolean;
  isAllowedOrigin?(origin: string): boolean;
  isAuthenticated?(request: Request): boolean;
  hasValidBearer?(request: Request): boolean;
  verifyToken?(candidate: string): boolean;
  createSessionCookie?(request: Request): string;
  clearSessionCookie?(request: Request): string;
  handleAuth?(
    request: Request,
    remoteAddress?: string,
  ): Promise<Response | undefined>;
}

export interface AdminAccessController extends AdminAccess {
  readonly authRequired: boolean;
  readonly hasLanPolicy: boolean;
  networkAllowed(request: Request, remoteAddress?: string): boolean;
  isAllowedOrigin(origin: string): boolean;
  isAuthenticated(request: Request): boolean;
  hasValidBearer(request: Request): boolean;
  verifyToken(candidate: string): boolean;
  createSessionCookie(request: Request): string;
  clearSessionCookie(request: Request): string;
  handleAuth(
    request: Request,
    remoteAddress?: string,
  ): Promise<Response | undefined>;
}

const SESSION_COOKIE = "atlas_admin_session";
const DEFAULT_SESSION_TTL_MS = 12 * 3600 * 1000;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;

function sha256Bytes(value: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value).digest());
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Bytes(a), sha256Bytes(b));
}

function normalizePeer(remoteAddress?: string): string {
  if (!remoteAddress) return "";
  const stripped = remoteAddress.replace(/^::ffff:/i, "");
  const zoneIndex = stripped.indexOf("%");
  return zoneIndex >= 0 ? stripped.slice(0, zoneIndex) : stripped;
}

function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) cookies.set(key, val);
  }
  return cookies;
}

function signSession(payloadB64: string, secret: Uint8Array): string {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

function parseSessionCookie(
  value: string,
  secret: Uint8Array,
  now = Date.now(),
): boolean {
  const dot = value.indexOf(".");
  if (dot <= 0 || dot !== value.lastIndexOf(".")) return false;
  const payloadB64 = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!payloadB64 || !sig) return false;
  const expected = signSession(payloadB64, secret);
  if (!safeEqual(sig, expected)) return false;
  try {
    const decoded = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as { v?: unknown; exp?: unknown };
    return (
      decoded?.v === 1 &&
      typeof decoded.exp === "number" &&
      Number.isFinite(decoded.exp) &&
      decoded.exp > now
    );
  } catch {
    return false;
  }
}

/** Trust the socket peer and an exact host origin; never forwarding headers.
 * Supports IPv4 + IPv6 CIDRs, plus optional Bearer token & signed HttpOnly session cookies. */
export function adminAccess(
  origins = "",
  subnets = "",
  options: AdminAccessOptions = {},
): AdminAccessController {
  const allowed = new Set(
    origins
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const networks = new BlockList();
  const ranges = subnets
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!!allowed.size !== !!ranges.length)
    throw new Error(
      "Set both ATLAS_ADMIN_ORIGINS and ATLAS_ADMIN_SUBNETS for LAN administration",
    );
  for (const origin of allowed) {
    const url = new URL(origin);
    if (url.origin !== origin || !["http:", "https:"].includes(url.protocol))
      throw new Error("Admin origins must be exact HTTP(S) origins");
  }
  for (const range of ranges) {
    const [address, prefix, extra] = range.split("/");
    const ipVersion = address ? isIP(address) : 0;
    const maxPrefix = ipVersion === 6 ? 128 : 32;
    if (
      extra ||
      !address ||
      (ipVersion !== 4 && ipVersion !== 6) ||
      !/^\d+$/.test(prefix ?? "") ||
      Number(prefix) < 1 ||
      Number(prefix) > maxPrefix
    )
      throw new Error(
        "Admin subnets must be explicit IPv4 (prefix 1–32) or IPv6 (prefix 1–128) CIDRs",
      );
    networks.addSubnet(
      address,
      Number(prefix),
      ipVersion === 6 ? "ipv6" : "ipv4",
    );
  }

  const token = (options.token ?? "").trim();
  const authRequired = token.length > 0;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const sessionSecret = authRequired
    ? sha256Bytes(
        `atlas-admin-session-v1:${options.sessionSecret ?? ""}:${token}`,
      )
    : new Uint8Array(32);

  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  const checkRateLimit = (peer: string): boolean => {
    const now = Date.now();
    const record = loginFailures.get(peer);
    if (!record || record.resetAt <= now) return true;
    return record.count < LOGIN_MAX_FAILURES;
  };

  const recordLoginFailure = (peer: string) => {
    const now = Date.now();
    const existing = loginFailures.get(peer);
    if (!existing || existing.resetAt <= now) {
      loginFailures.set(peer, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      existing.count++;
    }
    if (loginFailures.size > 1024) {
      for (const [k, v] of loginFailures)
        if (v.resetAt <= now) loginFailures.delete(k);
    }
  };

  const isAllowedOrigin = (origin: string) => allowed.has(origin);

  const effectiveRequestOrigin = (url: URL, peer: string): string => {
    if (
      url.protocol === "http:" &&
      !allowed.has(url.origin) &&
      ["127.0.0.1", "::1"].includes(peer) &&
      allowed.has(`https://${url.host}`)
    ) {
      return `https://${url.host}`;
    }
    return url.origin;
  };

  const networkAllowed = (request: Request, remoteAddress?: string) => {
    const url = new URL(request.url);
    const peer = normalizePeer(remoteAddress);
    const effectiveOrigin = effectiveRequestOrigin(url, peer);
    const origin = request.headers.get("Origin");
    if (origin && origin !== effectiveOrigin) return false;
    if (
      ["127.0.0.1", "::1"].includes(peer) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
      return true;
    const version = isIP(peer);
    if (!allowed.has(effectiveOrigin) || (version !== 4 && version !== 6))
      return false;
    return networks.check(peer, version === 6 ? "ipv6" : "ipv4");
  };

  const verifyToken = (candidate: string) => {
    if (!authRequired || !candidate) return false;
    return safeEqual(candidate, token);
  };

  const hasValidBearer = (request: Request) => {
    if (!authRequired) return false;
    const header = request.headers.get("Authorization");
    if (!header) return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match?.[1]) return false;
    return verifyToken(match[1].trim());
  };

  const isAuthenticated = (request: Request) => {
    if (!authRequired) return true;
    if (hasValidBearer(request)) return true;
    const cookies = parseCookies(request.headers.get("Cookie"));
    const session = cookies.get(SESSION_COOKIE);
    if (!session) return false;
    return parseSessionCookie(session, sessionSecret);
  };

  const isSecureRequest = (request: Request) => {
    const url = new URL(request.url);
    return (
      url.protocol === "https:" ||
      allowed.has(`https://${url.host}`) ||
      request.headers.get("Origin") === `https://${url.host}`
    );
  };

  const createSessionCookie = (request: Request) => {
    const now = Date.now();
    const payloadB64 = Buffer.from(
      JSON.stringify({ v: 1, iat: now, exp: now + sessionTtlMs }),
    ).toString("base64url");
    const sig = signSession(payloadB64, sessionSecret);
    const secure = isSecureRequest(request) ? "; Secure" : "";
    const maxAge = Math.max(1, Math.floor(sessionTtlMs / 1000));
    return `${SESSION_COOKIE}=${payloadB64}.${sig}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
  };

  const clearSessionCookie = (request: Request) => {
    const secure = isSecureRequest(request) ? "; Secure" : "";
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
  };

  const check = ((request: Request, remoteAddress?: string) => {
    if (!networkAllowed(request, remoteAddress)) return false;
    return isAuthenticated(request);
  }) as AdminAccessController;

  Object.defineProperties(check, {
    authRequired: { value: authRequired, enumerable: true },
    hasLanPolicy: { value: allowed.size > 0, enumerable: true },
    networkAllowed: { value: networkAllowed },
    isAllowedOrigin: { value: isAllowedOrigin },
    isAuthenticated: { value: isAuthenticated },
    hasValidBearer: { value: hasValidBearer },
    verifyToken: { value: verifyToken },
    createSessionCookie: { value: createSessionCookie },
    clearSessionCookie: { value: clearSessionCookie },
    handleAuth: {
      value: async (
        request: Request,
        remoteAddress?: string,
      ): Promise<Response | undefined> => {
        const url = new URL(request.url);
        if (!url.pathname.startsWith("/admin/auth")) return undefined;
        const json = (
          body: unknown,
          status = 200,
          extraHeaders?: Record<string, string>,
        ) =>
          Response.json(body, {
            status,
            headers: { "Cache-Control": "no-store", ...extraHeaders },
          });

        if (url.pathname === "/admin/auth/status" && request.method === "GET") {
          const net = networkAllowed(request, remoteAddress);
          return json({
            authRequired,
            networkAllowed: net,
            authenticated: net && isAuthenticated(request),
          });
        }

        if (!networkAllowed(request, remoteAddress))
          return json({ error: ADMIN_DENIED }, 403);

        if (request.method !== "POST")
          return json({ error: "Method not allowed" }, 405);

        const origin = request.headers.get("Origin");
        const expectedOrigin = effectiveRequestOrigin(
          url,
          normalizePeer(remoteAddress),
        );
        if (origin !== expectedOrigin)
          return json({ error: "Same-origin request required" }, 403);

        if (url.pathname === "/admin/auth/logout") {
          return json(
            { ok: true, authenticated: !authRequired },
            200,
            { "Set-Cookie": clearSessionCookie(request) },
          );
        }

        if (url.pathname === "/admin/auth/login") {
          if (!authRequired)
            return json({ ok: true, authenticated: true, authRequired: false });
          const peer = normalizePeer(remoteAddress) || "unknown";
          if (!checkRateLimit(peer))
            return json(
              { error: "Too many failed sign-in attempts. Try again shortly." },
              429,
              { "Retry-After": "60" },
            );
          const contentType = (request.headers.get("Content-Type") ?? "")
            .split(";")[0]
            ?.trim()
            .toLowerCase();
          if (contentType !== "application/json")
            return json({ error: "Same-origin JSON request required" }, 403);
          let body: { token?: unknown };
          try {
            body = await request.json();
          } catch {
            return json({ error: "Invalid JSON body" }, 400);
          }
          if (typeof body?.token !== "string" || !verifyToken(body.token.trim())) {
            recordLoginFailure(peer);
            return json({ error: "Invalid admin token" }, 401);
          }
          loginFailures.delete(peer);
          return json(
            { ok: true, authenticated: true, authRequired: true },
            200,
            { "Set-Cookie": createSessionCookie(request) },
          );
        }

        return json({ error: "Not found" }, 404);
      },
    },
  });

  return check;
}

/** Check whether a mutating admin request satisfies CSRF protection (exact same-origin, or non-browser Bearer auth with no mismatched Origin). */
export function isSameOriginMutation(
  access: AdminAccess,
  request: Request,
): boolean {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin === url.origin) return true;
  if (
    origin &&
    url.protocol === "http:" &&
    origin === `https://${url.host}` &&
    access.isAllowedOrigin?.(origin)
  ) {
    return true;
  }
  if (origin) return false;
  return Boolean(access.hasValidBearer?.(request));
}

/** Distinguish 401 Unauthorized (token/session needed on allowed network) from 403 Forbidden (disallowed network/origin). */
export function unauthorizedResponse(
  access: AdminAccess,
  request: Request,
  remoteAddress?: string,
  deniedMessage = ADMIN_DENIED,
  asJson = false,
): Response {
  const needsAuth =
    Boolean(access.authRequired) &&
    Boolean(access.networkAllowed?.(request, remoteAddress)) &&
    !access.isAuthenticated?.(request);
  if (needsAuth) {
    const headers: Record<string, string> = {
      "Cache-Control": "no-store",
      "WWW-Authenticate": 'Bearer realm="atlas-admin"',
    };
    return asJson
      ? Response.json({ error: ADMIN_AUTH_REQUIRED, authRequired: true }, { status: 401, headers })
      : new Response(ADMIN_AUTH_REQUIRED, { status: 401, headers });
  }
  const headers = { "Cache-Control": "no-store" };
  return asJson
    ? Response.json({ error: deniedMessage }, { status: 403, headers })
    : new Response(deniedMessage, { status: 403, headers });
}

export const ADMIN_DENIED =
  "Administration is not enabled for this address. Use the SSH tunnel, or configure this server’s trusted LAN origins and subnets.";
export const ADMIN_AUTH_REQUIRED =
  "Administrator sign-in is required. Provide a valid Bearer token or sign in through the Host Console.";
