import { AsyncLocalStorage } from "node:async_hooks";
import { WorkspaceError } from "../../packages/workspace/src/index";
import { AtlasEngine } from "../../packages/operations/src/index";
import { OperationHost } from "../../packages/operations/src/host";
import {
  OperationError,
  type Plugin,
} from "../../packages/operations/src/registry";
import { ChatServer, CHAT_IMPLEMENTATION } from "../../packages/chat/src/server";

export interface ChatQuotaOptions {
  maxGlobalSessions?: number;
  maxSessionsPerIp?: number;
  sessionTtlMs?: number;
}

const DEFAULT_MAX_GLOBAL_SESSIONS = 32;
const DEFAULT_MAX_SESSIONS_PER_IP = 4;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;

const clientIpContext = new AsyncLocalStorage<string>();

function normalizeClientIp(remoteAddress?: string): string {
  if (!remoteAddress) return "local";
  return remoteAddress.replace(/^::ffff:/i, "");
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Replace the 2-global-slot ChatServer cap with per-IP quotas and higher bounded global
 * concurrency, delegating tool validation and execution to isolated per-session ChatServer instances. */
export function installChatSessionPool(
  engine: AtlasEngine,
  options: ChatQuotaOptions = {},
) {
  if (engine.registry.describe("chat_tools")) return;
  const maxGlobalSessions =
    options.maxGlobalSessions ??
    parsePositiveInt(
      process.env.ATLAS_CHAT_MAX_SESSIONS,
      DEFAULT_MAX_GLOBAL_SESSIONS,
    );
  const maxSessionsPerIp =
    options.maxSessionsPerIp ??
    parsePositiveInt(
      process.env.ATLAS_CHAT_MAX_SESSIONS_PER_IP,
      DEFAULT_MAX_SESSIONS_PER_IP,
    );
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  const template = new ChatServer(engine);
  const templatePlugin = template.plugin();
  template.destroy();

  const sessions = new Map<
    string,
    { server: ChatServer; plugin: Plugin; ip: string; expires: number }
  >();

  const release = (id: string) => {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    entry.server.destroy();
  };

  const sweep = () => {
    const now = Date.now();
    for (const [id, entry] of sessions) {
      if (entry.expires < now) release(id);
    }
  };

  const timer = setInterval(sweep, 60_000);
  timer.unref?.();

  const destroy = () => {
    clearInterval(timer);
    for (const id of [...sessions.keys()]) release(id);
  };

  const pooledPlugin: Plugin = {
    descriptor: {
      ...templatePlugin.descriptor,
      limits: {
        maxGlobalSessions,
        maxSessionsPerIp,
      },
    },
    run: async (payload, context) => {
      const { session, tool } = payload as {
        session: string;
        tool: string;
        input: unknown;
      };
      sweep();
      if (tool === "__clear") {
        release(session);
        return { cleared: true };
      }
      const ip = clientIpContext.getStore() ?? "local";
      let entry = sessions.get(session);
      if (!entry) {
        if (tool !== "__catalog") {
          throw new OperationError(
            "Server chat session expired. Start a new chat to reconnect.",
            410,
          );
        }
        let ipCount = 0;
        for (const active of sessions.values()) {
          if (active.ip === ip) ipCount++;
        }
        if (ipCount >= maxSessionsPerIp) {
          throw new OperationError(
            `Too many active chat sessions for this address (limit ${maxSessionsPerIp}). Close an existing chat or wait for it to expire.`,
            429,
          );
        }
        if (sessions.size >= maxGlobalSessions) {
          throw new OperationError(
            "Server chat capacity reached. Retry after another chat is closed or expires.",
            429,
          );
        }
        const server = new ChatServer(engine);
        const plugin = server.plugin();
        entry = {
          server,
          plugin,
          ip,
          expires: Date.now() + sessionTtlMs,
        };
        sessions.set(session, entry);
      }
      entry.expires = Date.now() + sessionTtlMs;
      try {
        return await entry.plugin.run(payload, context);
      } catch (error) {
        if (tool === "__catalog") release(session);
        throw error;
      }
    },
  };

  engine.registry.register(pooledPlugin, CHAT_IMPLEMENTATION);
  engine.cleanups.add(destroy);
}

export function createApiHandler(
  engine: AtlasEngine,
  host?: OperationHost,
  options: { chatQuotas?: ChatQuotaOptions } = {},
) {
  if (!host) installChatSessionPool(engine, options.chatQuotas);
  const operationHost = host ?? new OperationHost(engine);
  return async (
    request: Request,
    remoteAddress?:
      | string
      | { requestIP?(request: Request): { address: string } | null },
  ): Promise<Response> => {
    const resolvedRemoteAddress =
      typeof remoteAddress === "string"
        ? remoteAddress
        : remoteAddress && typeof remoteAddress.requestIP === "function"
          ? remoteAddress.requestIP(request)?.address
          : undefined;
    const operation = new URL(request.url).pathname.split("/api/").at(-1)!;
    const headers = {
      "Cache-Control": "no-store",
      "X-Atlas-Snapshot": engine.reader.index.manifest.snapshot,
    };
    const error = (message: string, status = 400) =>
      Response.json({ error: message }, { status, headers });
    if (operation === "capabilities" && request.method === "GET")
      return Response.json(operationHost.catalog(), { headers });
    const descriptor = engine.registry.describe(operation);
    if (!descriptor) return error("Unknown operation", 404);
    if (request.method !== "POST")
      return error("Use POST for map operations", 405);
    let body: any;
    const maxBody = operation === "chat_tools" ? 2 * 1024 * 1024 : 16384;
    try {
      if (Number(request.headers.get("Content-Length")) > maxBody)
        return error("Request too large", 413);
      const raw = await request.text();
      if (new TextEncoder().encode(raw).length > maxBody)
        return error("Request too large", 413);
      body = JSON.parse(raw);
      // Keep v1 built-in URLs compatible. Extensions must pin their contract and code identity.
      body = {
        ...body,
        id: operation,
        version:
          body.version ??
          (descriptor.implementation === "atlas-core-1"
            ? descriptor.version
            : undefined),
        implementation:
          body.implementation ??
          (descriptor.implementation === "atlas-core-1"
            ? descriptor.implementation
            : undefined),
      };
      operationHost.validate(body);
    } catch (e) {
      if (e instanceof WorkspaceError)
        return Response.json(
          { error: e.message, code: e.code, details: e.details },
          { status: 422, headers },
        );
      return error(
        e instanceof Error ? e.message : "Invalid request",
        e instanceof OperationError ? e.status : 400,
      );
    }
    try {
      const clientKey = normalizeClientIp(resolvedRemoteAddress);
      const response = await clientIpContext.run(clientKey, () =>
        operationHost.invoke(body, request.signal),
      );
      if (response.result instanceof Blob)
        return new Response(response.result, {
          headers: {
            ...headers,
            "Content-Type": "application/octet-stream",
            "Content-Disposition": 'attachment; filename="offline.atlas"',
            "X-Atlas-Compute-Ms": String(response.execution.computeMs),
            "X-Atlas-Source-Bytes": String(response.execution.sourceBytes),
          },
        });
      return Response.json(response, { headers });
    } catch (e) {
      if (e instanceof WorkspaceError)
        return Response.json(
          { error: e.message, code: e.code, details: e.details },
          { status: 422, headers },
        );
      return error(
        e instanceof Error ? e.message : "Operation failed",
        e instanceof OperationError
          ? e.status
          : request.signal.aborted
            ? 499
            : 422,
      );
    }
  };
}
