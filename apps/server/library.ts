import { MemberSource } from "../../packages/format/src/composition";
import type { Preparations } from "./preparations";
import { PackageSource } from "./package-source";
import { servePackage, type ServePackageOptions } from "./ranges";
import { AtlasReader } from "../../packages/format/src/reader";
import type { AtlasEngine } from "../../packages/operations/src/index";
import { OperationHost } from "../../packages/operations/src/host";
import {
  createApiHandler,
  installChatSessionPool,
  type ChatQuotaOptions,
} from "./api";
import type { AdminAccess } from "./admin-access";
import type { MapAccessStore } from "./map-access";

export interface LibraryHandleOptions extends ServePackageOptions {
  remoteAddress?: string;
  /** True only when invoked via an already-authenticated `/admin/maps/*` route. */
  internalAdmin?: boolean;
}

/** A small bounded pool. Range downloads stream independently of compute engines. */
export class HostedLibrary {
  private files = new Map<string, Promise<PackageSource>>();
  private engines = new Map<
    string,
    {
      busy: number;
      value: Promise<{
        engine: AtlasEngine;
        api: ReturnType<typeof createApiHandler>;
      }>;
    }
  >();
  constructor(
    private preparations: Preparations,
    private createEngine: (reader: AtlasReader) => AtlasEngine,
    private readonly chatQuotas?: ChatQuotaOptions,
    private readonly mapAccess?: MapAccessStore,
    private readonly adminAccess?: AdminAccess,
  ) {
    preparations.beforeDelete = (id) => this.remove(id);
  }
  async remove(id: string) {
    for (const key of [...this.engines.keys()]) {
      if (!key.startsWith(`${id}:`)) continue;
      const member = this.engines.get(key)!;
      this.engines.delete(key);
      const value = await member.value.catch(() => undefined);
      value?.engine.destroy();
      value?.engine.reader.dispose();
    }
    const entry = this.engines.get(id),
      file = this.files.get(id);
    this.engines.delete(id);
    this.files.delete(id);
    try {
      if (entry) {
        const ready = await entry.value.catch(() => undefined);
        ready?.engine.destroy();
        ready?.engine.reader.dispose();
      }
    } finally {
      if (file) await (await file.catch(() => undefined))?.close();
    }
  }
  private source(id: string) {
    let f = this.files.get(id);
    if (!f) {
      f = PackageSource.open(this.preparations.path(id));
      this.files.set(id, f);
      f.catch(() => this.files.delete(id));
    }
    return f;
  }
  async handle(
    request: Request,
    options: LibraryHandleOptions = {},
  ): Promise<Response | undefined> {
    const path = new URL(request.url).pathname,
      match = path.match(
        /^\/maps\/([a-f0-9-]{36})(\.atlas|\/api\/(?:members\/(m[0-9]{1,3})\/)?[^/]+)$/,
      );
    if (!match) return;
    const id = match[1]!;
    if (
      this.preparations.jobs.get(id)?.state !== "ready" ||
      this.preparations.jobs.get(id)?.served === false
    )
      return new Response("Map not found", { status: 404 });
    const isPrivate = Boolean(this.mapAccess?.isPrivate(id));
    const isFipsOnly = Boolean(!isPrivate && this.mapAccess?.isFipsOnly(id));
    const applyPrivateHeaders = (response: Response): Response => {
      if (!isPrivate || !this.mapAccess) return response;
      const existing: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        existing[key] = value;
      });
      const merged = this.mapAccess.privateHeaders(existing);
      const headers = new Headers();
      for (const [k, v] of Object.entries(merged)) {
        headers.set(k, v);
      }
      const nullBody = response.status === 204 || response.status === 304;
      return new Response(nullBody ? null : response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    };
    const bypassPrivate =
      options.internalAdmin === true ||
      Boolean(options.remoteAddress?.startsWith("fips:"));
    if (isFipsOnly && !bypassPrivate) {
      return Response.json(
        {
          error:
            "This map is configured for FIPS-only delivery. Use FIPS or change map exposure to FIPS + HTTPS.",
        },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (isPrivate && !bypassPrivate && this.mapAccess) {
      const explicitAdmin = this.adminAccess?.authRequired
        ? this.adminAccess
        : undefined;
      const check = this.mapAccess.canAccessRequest(
        id,
        request,
        options.remoteAddress,
        explicitAdmin,
      );
      if (!check.allowed) {
        const hasAuth = Boolean(request.headers.get("Authorization")?.trim());
        if (!hasAuth) {
          return Response.json(
            { error: "Authentication required for private map" },
            {
              status: 401,
              headers: this.mapAccess.privateHeaders({
                "WWW-Authenticate": "Bearer, Nostr",
              }),
            },
          );
        }
        return Response.json(
          { error: "Access denied for private map" },
          {
            status: 403,
            headers: this.mapAccess.privateHeaders(),
          },
        );
      }
    }
    try {
      const source = await this.source(id);
      if (
        this.preparations.jobs.get(id)?.state !== "ready" ||
        this.preparations.jobs.get(id)?.served === false
      )
        return new Response("Map not found", { status: 404 });
      await source.assertUnchanged();
      if (match[2] === ".atlas")
        return applyPrivateHeaders(
          servePackage(request, source, source.etag, {
            cors: options.cors,
            allowOrigin: options.allowOrigin,
          }),
        );
      const memberId = match[3],
        engineId = memberId ? `${id}:${memberId}` : id;
      let entry = this.engines.get(engineId);
      if (!entry) {
        if (this.engines.size >= 4) {
          const idle = [...this.engines].find(([, v]) => !v.busy);
          if (!idle)
            return applyPrivateHeaders(
              new Response("Compute pool busy; retry shortly.", {
                status: 429,
              }),
            );
          this.engines.delete(idle[0]);
          void idle[1].value
            .then((old) => {
              old.engine.destroy();
              old.engine.reader.dispose();
            })
            .catch(console.error);
        }
        entry = {
          busy: 0,
          value: (async () => {
            const parent = await new AtlasReader(source).open();
            let reader = parent;
            if (memberId) {
              const member = parent.index.manifest.composition?.members.find(
                (m) => m.id === memberId,
              );
              if (!member) {
                parent.dispose();
                throw new Error("Unknown composition member");
              }
              reader = new AtlasReader(new MemberSource(parent, member));
              try {
                await reader.open();
                if (
                  reader.index.manifest.snapshot !== member.snapshot ||
                  reader.index.header.fileLength !== member.bytes ||
                  reader.index.manifest.composition
                )
                  throw new Error(
                    "Member snapshot mismatch or nested composition",
                  );
              } catch (error) {
                reader.dispose();
                parent.dispose();
                throw error;
              }
              const dispose = reader.dispose.bind(reader);
              reader.dispose = () => {
                dispose();
                parent.dispose();
              };
            }
            const engine = this.createEngine(reader);
            installChatSessionPool(engine, this.chatQuotas);
            return {
              engine,
              api: createApiHandler(engine, new OperationHost(engine)),
            };
          })(),
        };
        this.engines.set(engineId, entry);
        entry.value.catch(() => {
          if (this.engines.get(engineId) === entry)
            this.engines.delete(engineId);
        });
      }
      entry.busy++;
      try {
        if (memberId) {
          const url = new URL(request.url);
          url.pathname = url.pathname.replace(`/members/${memberId}/`, "/");
          request = new Request(url, request);
        }
        return applyPrivateHeaders(
          await (await entry.value).api(request, options.remoteAddress),
        );
      } finally {
        entry.busy--;
      }
    } catch (e) {
      return applyPrivateHeaders(
        Response.json({ error: String(e) }, { status: 503 }),
      );
    }
  }
  async applyPolicy(disabledIds: Iterable<string>) {
    const disabled = new Set(disabledIds);
    await Promise.all(
      [...this.engines.values()].map(async (entry) => {
        const ready = await entry.value.catch(() => undefined);
        if (!ready) return;
        for (const d of ready.engine.registry.catalog())
          ready.engine.registry.setEnabled(d.id, !disabled.has(d.id));
      }),
    );
  }
  async close() {
    for (const entry of this.engines.values()) {
      const ready = await entry.value.catch(() => undefined);
      ready?.engine.destroy();
      ready?.engine.reader.dispose();
    }
    for (const file of this.files.values())
      await (await file.catch(() => undefined))?.close();
  }
}
