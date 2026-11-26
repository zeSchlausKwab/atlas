import Ajv from "ajv";
import type { AtlasEngine } from "../../operations/src/index";
import {
  OperationError,
  objectSchema,
  type Plugin,
} from "../../operations/src/registry";
import { ChatDataRuntime } from "./data";
import { automaticSceneSpecs } from "../../scene/src/tools";
import { hasAutoScene } from "../../scene/src/automatic";
import { chatSpecs } from "./tool-specs";
import { collection } from "./geometry";

export const CHAT_IMPLEMENTATION = "atlas-chat-1";
export const CHAT_VERSION = "1.0.0";
const local = new Set([
  "run_code",
  "map_context",
  "map_draw",
  "map_view",
  "map_style",
  "map_screenshot",
  "map_undo",
  "chart_show",
  "chart_remove",
]);
const ttl = 30 * 60_000;

/** Per-browser result namespaces. No code evaluation, filesystem paths, URLs or arbitrary RPC. */
export class ChatServer {
  private sessions = new Map<
    string,
    { runtime: ChatDataRuntime; expires: number; calls: number }
  >();
  private timer = setInterval(() => this.sweep(), 60_000);
  constructor(private engine: AtlasEngine) {
    this.timer.unref?.();
  }
  private release(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.runtime.clear();
    for (const r of s.runtime.readers) r.dispose();
    this.sessions.delete(id);
  }
  private sweep() {
    for (const [id, s] of this.sessions)
      if (s.expires < Date.now()) this.release(id);
  }
  destroy() {
    clearInterval(this.timer);
    for (const id of this.sessions.keys()) this.release(id);
  }
  plugin(): Plugin {
    const ajv = new Ajv({ strict: false, ownProperties: true });
    const schemas = new Map(
      [
        ...chatSpecs,
        ...(hasAutoScene(this.engine.reader.index.manifest)
          ? automaticSceneSpecs
          : []),
      ]
        .filter(([id]) => !local.has(id) && !id.startsWith("acquisition_"))
        .map(([id, , schema]) => [id, ajv.compile(schema)]),
    );
    for (const d of this.engine.registry
      .catalog()
      .filter((d) => d.id.startsWith("workspace_")))
      schemas.set(d.id, ajv.compile(d.inputSchema));
    const reference = objectSchema(
      { result: { type: "string", minLength: 1, maxLength: 100 } },
      ["result"],
    );
    for (const name of ["__snapshot", "__resolve"])
      schemas.set(name, ajv.compile(reference));
    for (const name of ["__catalog", "__clear"])
      schemas.set(name, ajv.compile(objectSchema({})));
    schemas.set(
      "__save",
      ajv.compile(
        objectSchema(
          { collection: { type: "object" }, meta: { type: "object" } },
          ["collection", "meta"],
        ),
      ),
    );
    schemas.set(
      "__select",
      ajv.compile(
        objectSchema(
          {
            result: reference.properties.result,
            indexes: {
              type: "array",
              maxItems: 10000,
              items: { type: "integer", minimum: 0 },
            },
          },
          ["result", "indexes"],
        ),
      ),
    );
    const chart = chatSpecs.find(([id]) => id === "chart_show")!;
    schemas.set("__chart", ajv.compile(chart[2]));
    return {
      descriptor: {
        id: "chat_tools",
        version: CHAT_VERSION,
        title: "Chat tools on this server",
        description:
          "Isolated, expiring chat workspace and analysis session for this map. Drawings and custom JavaScript stay on the client. Server workspace limits apply.",
        inputSchema: objectSchema(
          {
            session: { type: "string", pattern: "^[a-f0-9-]{36}$" },
            tool: { enum: [...schemas.keys()] },
            input: { type: "object" },
          },
          ["session", "tool", "input"],
        ),
        outputSchema: { type: "object" },
        requirements: [],
        purposes: [],
        result: "json",
        execution: ["server"],
        federation: "single-executor",
      },
      run: async ({ session, tool, input }, { signal }) => {
        const validate = schemas.get(tool);
        if (!validate?.(input))
          throw new OperationError("Invalid chat tool arguments", 400);
        const args: any = input;
        this.sweep();
        if (tool === "__clear") {
          this.release(session);
          return { cleared: true };
        }
        // Respect the same operator switches as the standalone tools, on every call.
        const dependencies =
          tool === "street_pattern"
            ? ["search", "features", "workspace_prepare", "workspace_query"]
            : tool === "workspace_prepare"
              ? [
                  tool,
                  ...args.families.map((f: string) =>
                    f === "locations"
                      ? "search"
                      : f === "objects"
                        ? "source_catalog"
                        : f === "boundaries"
                          ? "boundary_search"
                          : "features",
                  ),
                ]
              : tool === "query_peaks"
                ? ["peak"]
                : this.engine.registry.describe(tool)
                  ? [tool]
                  : tool === "place_geometry"
                    ? [
                        args.family === "boundaries"
                          ? "boundary_search"
                          : "features",
                      ]
                    : tool === "__catalog"
                      ? ["workspace_catalog"]
                      : ["workspace_query"];
        for (const id of dependencies) {
          const d = this.engine.registry.describe(id);
          if (!d?.enabled)
            throw new OperationError(`${id} is disabled by this host.`, 403);
          if (!d.available)
            throw new OperationError(
              `${id} data is unavailable in this map.`,
              422,
            );
        }
        let s = this.sessions.get(session);
        if (!s) {
          if (tool !== "__catalog")
            throw new OperationError(
              "Server chat session expired. Start a new chat to reconnect.",
              410,
            );
          if (this.sessions.size >= 2)
            throw new OperationError(
              "Server chat is busy. Retry after another chat is closed or expires.",
              429,
            );
          const readers = this.engine.readers.map((r) => r.fork());
          s = {
            runtime: new ChatDataRuntime(readers, "bounded"),
            expires: Date.now() + ttl,
            calls: 0,
          };
          this.sessions.set(session, s);
        }
        s.expires = Date.now() + ttl;
        if (++s.calls > 256)
          throw new OperationError(
            "Server chat session limit reached. Start a new chat to release its results.",
            429,
          );
        signal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        const engineBytes = () =>
          this.engine.readers.reduce((n, rd) => n + rd.bytesRead, 0);
        const r = s.runtime,
          before = r.bytesRead + engineBytes(),
          start = performance.now();
        let result: any;
        if (tool === "__catalog")
          result = {
            definitions: r.definitions(),
            tools: [...schemas.keys()],
            expiresAt: s.expires,
          };
        else if (tool === "__snapshot") result = r.snapshot(args.result);
        else if (tool === "__resolve") result = await r.resolve(args.result);
        else if (tool === "__save") {
          const metaBytes = new TextEncoder().encode(
            JSON.stringify(args.meta),
          ).length;
          if (metaBytes > 64 * 1024)
            throw new OperationError("Result metadata exceeds 64 KiB limit", 400);
          result = r.results.save(args.collection, args.meta);
        }
        else if (tool === "__chart") result = r.chart(args);
        else if (tool === "__select")
          result = r.select(args.result, args.indexes);
        else if (tool === "route" || tool === "isochrone") {
          const d = this.engine.registry.describe(tool)!;
          const v: any = await this.engine.registry.invoke(d, input, signal);
          if (v.status === "found")
            result = {
              ...r.results.save(
                collection({ type: "LineString", coordinates: v.coordinates }),
                { ...v, coordinates: undefined },
              ),
              ...v,
              coordinates: undefined,
            };
          else if (v.status === "reachable")
            result = {
              ...r.results.save(v.contours, { ...v, contours: undefined }),
              ...v,
              contours: undefined,
            };
          else result = v;
        } else result = await r.invoke(tool, input, signal);
        signal.throwIfAborted();
        // Bound retained derived geometry separately from bounded source workspaces.
        return {
          ...result,
          execution: {
            side: "server",
            computeMs: performance.now() - start,
            sourceBytes: r.bytesRead + engineBytes() - before,
          },
        };
      },
    };
  }
}
