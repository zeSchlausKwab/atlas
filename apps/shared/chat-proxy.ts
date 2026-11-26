import {
  MAX_CHAT_IMAGES,
  validInlineImage,
} from "../../packages/chat/src/image";

export const DEFAULT_CHAT_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_CHAT_MODEL = "deepseek-flash";
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_MESSAGES = 200;
export const DEFAULT_RATE_LIMIT = {
  maxRequests: 60,
  windowMs: 60_000,
} as const;

const MAX_ERROR_BODY_BYTES = 4096;
const MAX_ERROR_DETAIL_CHARS = 220;

export interface ChatProxyRateLimit {
  maxRequests?: number;
  windowMs?: number;
}

export interface ChatProxyOptions {
  key?: string;
  baseUrl?: string;
  model?: string;
  thinking?: boolean;
  env?: Record<string, string | undefined>;
  maxBodyBytes?: number;
  maxMessages?: number;
  rateLimit?: ChatProxyRateLimit | false;
  trustProxy?: boolean;
  clientIp?: (request: Request) => string;
  now?: () => number;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

export interface ResolvedChatProxyConfig {
  key?: string;
  baseUrl: string;
  completionsUrl: string;
  model: string;
  thinking: boolean;
  provider: string;
}

export interface RequestServer {
  requestIP?(request: Request): { address: string } | null;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Chat request body exceeds maximum size limit.");
  }
}

function parseThinkingEnv(
  raw: string | undefined,
  completionsUrl: string,
): boolean {
  const value = raw?.trim().toLowerCase();
  if (value) {
    if (["1", "true", "yes", "on", "enabled"].includes(value)) return true;
    if (["0", "false", "no", "off", "disabled"].includes(value)) return false;
  }
  return new URL(completionsUrl).hostname === "api.deepseek.com";
}

function resolveCompletionsUrl(rawBaseUrl: string): {
  baseUrl: string;
  completionsUrl: string;
  provider: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new Error(`Invalid ATLAS_CHAT_BASE_URL: ${rawBaseUrl}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol))
    throw new Error("ATLAS_CHAT_BASE_URL must use http or https");
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  const completionsPath = normalizedPath.endsWith("/chat/completions")
    ? normalizedPath
    : `${normalizedPath}/chat/completions`;
  const completions = new URL(parsed.origin + completionsPath + parsed.search);
  const base = parsed.origin + normalizedPath;
  const provider =
    parsed.hostname === "api.deepseek.com"
      ? "DeepSeek"
      : parsed.hostname === "api.openai.com"
        ? "OpenAI"
        : parsed.host;
  return { baseUrl: base, completionsUrl: completions.href, provider };
}

export function resolveChatProxyConfig(
  options: ChatProxyOptions = {},
  env: Record<string, string | undefined> = options.env ?? process.env,
): ResolvedChatProxyConfig {
  const key =
    "key" in options
      ? options.key?.trim() || undefined
      : env.ATLAS_CHAT_API_KEY?.trim() || env.DS_API_KEY?.trim() || undefined;
  const rawBaseUrl =
    options.baseUrl?.trim() ||
    env.ATLAS_CHAT_BASE_URL?.trim() ||
    DEFAULT_CHAT_BASE_URL;
  const { baseUrl, completionsUrl, provider } =
    resolveCompletionsUrl(rawBaseUrl);
  const model =
    options.model?.trim() || env.ATLAS_CHAT_MODEL?.trim() || DEFAULT_CHAT_MODEL;
  const thinking =
    typeof options.thinking === "boolean"
      ? options.thinking
      : parseThinkingEnv(env.ATLAS_CHAT_THINKING, completionsUrl);
  return { key, baseUrl, completionsUrl, model, thinking, provider };
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readBoundedJson(
  request: Request,
  maxBodyBytes: number,
): Promise<any> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLength = Number(declared);
    if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes)
      throw new PayloadTooLargeError();
  }
  const bytes = request.body
    ? await readBoundedBytes(request.body, maxBodyBytes)
    : new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBodyBytes) throw new PayloadTooLargeError();
  return JSON.parse(new TextDecoder().decode(bytes));
}

function scrubCredentials(text: string, apiKey?: string): string {
  let out = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (apiKey && apiKey.length >= 4) out = out.replaceAll(apiKey, "[redacted]");
  out = out
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[redacted]")
    .replace(
      /\b(api[_-]?key|secret|token|authorization)\s*[:=]\s*[^\s"',;]+/gi,
      "$1=[redacted]",
    );
  return out.length > MAX_ERROR_DETAIL_CHARS
    ? out.slice(0, MAX_ERROR_DETAIL_CHARS - 1) + "…"
    : out;
}

async function extractUpstreamErrorDetail(
  response: Response,
  apiKey?: string,
): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, MAX_ERROR_BODY_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!total) return undefined;
  const raw = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    raw.set(c, offset);
    offset += c.byteLength;
  }
  let parsed: any;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    // Never forward raw unstructured upstream response text.
    return undefined;
  }
  const msg =
    typeof parsed?.error === "string"
      ? parsed.error
      : typeof parsed?.error?.message === "string"
        ? parsed.error.message
        : typeof parsed?.message === "string"
          ? parsed.message
          : undefined;
  if (!msg) return undefined;
  const cleaned = scrubCredentials(msg, apiKey);
  return cleaned || undefined;
}

async function summarizeUpstreamError(
  response: Response,
  config: ResolvedChatProxyConfig,
): Promise<string> {
  const status = response.status;
  // Never echo body details on 401/403 authentication errors.
  if (status === 401 || status === 403) {
    await response.body?.cancel().catch(() => {});
    return `${config.provider} rejected credentials (HTTP ${status}). Check ATLAS_CHAT_API_KEY or DS_API_KEY.`;
  }
  const detail = await extractUpstreamErrorDetail(response, config.key);
  if (status === 404)
    return `${config.provider} model or endpoint not found (HTTP 404). Check ATLAS_CHAT_BASE_URL and ATLAS_CHAT_MODEL.${detail ? " " + detail : ""}`;
  if (status === 429)
    return `${config.provider} rate limit or quota exceeded (HTTP 429).${detail ? " " + detail : " Retry shortly."}`;
  if (status === 400 || status === 422)
    return `${config.provider} rejected the request (HTTP ${status})${detail ? ": " + detail : "."}`;
  if (status >= 500)
    return `${config.provider} server error (HTTP ${status}). Retry shortly.`;
  return `${config.provider} returned HTTP ${status}${detail ? ": " + detail : ". Check provider access or retry."}`;
}

export function chatProxy(options: ChatProxyOptions = {}) {
  const config = resolveChatProxyConfig(options);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const rateLimit =
    options.rateLimit === false
      ? null
      : {
          maxRequests:
            options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT.maxRequests,
          windowMs: options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
        };
  const nowFn = options.now ?? Date.now;
  const hits = new Map<string, number[]>();

  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const fail = (
    error: string,
    status: number,
    extraHeaders?: Record<string, string>,
  ) => Response.json({ error }, { status, headers: { ...headers, ...extraHeaders } });

  const resolveIp = (request: Request, server?: RequestServer): string => {
    if (options.clientIp) return options.clientIp(request) || "local";
    if (options.trustProxy) {
      const forwarded = request.headers
        .get("x-forwarded-for")
        ?.split(",")[0]
        ?.trim();
      if (forwarded) return forwarded;
      const realIp = request.headers.get("x-real-ip")?.trim();
      if (realIp) return realIp;
    }
    const direct = server?.requestIP?.(request)?.address;
    if (direct) return direct;
    return "local";
  };

  const checkRateLimit = (
    ip: string,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number } => {
    if (!rateLimit) return { allowed: true };
    const now = nowFn();
    const cutoff = now - rateLimit.windowMs;
    const recent = (hits.get(ip) ?? []).filter((t) => t > cutoff);
    if (recent.length >= rateLimit.maxRequests) {
      hits.set(ip, recent);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((recent[0]! + rateLimit.windowMs - now) / 1000),
      );
      return { allowed: false, retryAfterSeconds };
    }
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 1024) {
      for (const [k, list] of hits) {
        const kept = list.filter((t) => t > cutoff);
        if (kept.length) hits.set(k, kept);
        else hits.delete(k);
      }
    }
    return { allowed: true };
  };

  return async (
    request: Request,
    server?: RequestServer,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (url.pathname === "/api/chat/status" && request.method === "GET")
      return Response.json(
        {
          available: !!config.key,
          model: config.model,
          provider: config.provider,
          thinking: config.thinking,
          tools: "device",
        },
        { headers },
      );
    if (url.pathname !== "/api/chat/completions") return;
    if (request.method !== "POST") return fail("POST required", 405);
    if (
      request.headers.get("origin") !== url.origin ||
      !["same-origin", "none", null].includes(
        request.headers.get("sec-fetch-site"),
      )
    )
      return fail("Same-origin chat requests only", 403);
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return fail("JSON required", 415);
    if (!config.key)
      return fail(
        "Add ATLAS_CHAT_API_KEY (or DS_API_KEY) to the client server environment and restart it.",
        503,
      );
    const limit = checkRateLimit(resolveIp(request, server));
    if (!limit.allowed)
      return fail("Too many chat requests. Please wait before retrying.", 429, {
        "Retry-After": String(limit.retryAfterSeconds),
      });

    const signal = request.signal;
    try {
      const input = await readBoundedJson(request, maxBodyBytes);
      if (!Array.isArray(input?.messages) || input.messages.length < 1)
        return fail("Invalid chat messages or tool schemas", 400);
      if (input.messages.length > maxMessages)
        return fail(
          `Too many messages in chat request (limit ${maxMessages}). Start a new chat.`,
          400,
        );
      let images = 0,
        screenshots = 0;
      const pendingScreenshots = new Set<string>();
      if (
        !input.messages.every((m: any) => {
          if (!["system", "user", "assistant", "tool"].includes(m?.role))
            return false;
          if (m.role !== "tool") pendingScreenshots.clear();
          if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
            for (const call of m.tool_calls)
              if (
                call?.function?.name === "map_screenshot" &&
                typeof call.id === "string" &&
                call.id
              )
                pendingScreenshots.add(call.id);
          }
          const isScreenshot =
            m.role === "tool" && pendingScreenshots.delete(m.tool_call_id);
          if (m.content === null || typeof m.content === "string") return true;
          const allowed =
            m.role === "user"
              ? ++images <= MAX_CHAT_IMAGES
              : isScreenshot && ++screenshots === 1;
          return (
            allowed &&
            Array.isArray(m.content) &&
            m.content.length === 2 &&
            m.content[0]?.type === "text" &&
            typeof m.content[0].text === "string" &&
            m.content[1]?.type === "image_url" &&
            m.content[1].image_url?.detail === "high" &&
            validInlineImage(m.content[1].image_url.url)
          );
        }) ||
        !Array.isArray(input.tools) ||
        !input.tools.every(
          (t: any) =>
            t?.type === "function" &&
            /^[a-z][a-z0-9_]{0,63}$/.test(t.function?.name) &&
            t.function?.parameters?.type === "object",
        )
      )
        return fail("Invalid chat messages or tool schemas", 400);

      const upstreamBody: Record<string, unknown> = {
        model: config.model,
        messages: input.messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(input.tools.length ? { tools: input.tools } : {}),
        ...(config.thinking ? { thinking: { type: "enabled" } } : {}),
      };
      const response = await (options.fetch ?? fetch)(config.completionsUrl, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + config.key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(upstreamBody),
        signal,
      });
      if (!response.ok || !response.body) {
        return fail(await summarizeUpstreamError(response, config), 502);
      }
      return new Response(response.body, {
        headers: {
          ...headers,
          "Content-Type": "text/event-stream",
          "X-Accel-Buffering": "no",
        },
      });
    } catch (e) {
      if (e instanceof PayloadTooLargeError) return fail(e.message, 413);
      return fail(
        signal.aborted
          ? "Model request was cancelled"
          : "Could not complete model request",
        signal.aborted ? 504 : 400,
      );
    }
  };
}
