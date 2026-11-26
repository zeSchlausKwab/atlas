import {
  adminAccess,
  ADMIN_DENIED,
  isSameOriginMutation,
  unauthorizedResponse,
  type AdminAccess,
} from "./admin-access";
import { rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { OperationHost } from "../../packages/operations/src/host";

export interface HostPolicyHandler {
  (request: Request, remoteAddress: string | undefined): Promise<Response>;
  disabledIds(): string[];
}

export async function hostPolicy(
  host: OperationHost | undefined,
  path: string,
  onChange = () => {},
  access: AdminAccess = adminAccess(),
): Promise<HostPolicyHandler> {
  const registry = host?.engine.registry;
  const disabledSet = new Set<string>();
  if (await Bun.file(path).exists()) {
    const stored = await Bun.file(path).json();
    if (
      !Array.isArray(stored.disabled) ||
      !stored.disabled.every((id: unknown) => typeof id === "string")
    )
      throw new Error("Invalid host policy file");
    for (const id of stored.disabled) {
      disabledSet.add(id);
      if (registry?.describe(id)) registry.setEnabled(id, false);
    }
  }
  let tail = Promise.resolve();
  const handler = async (
    request: Request,
    remoteAddress: string | undefined,
  ) => {
    if (!access(request, remoteAddress))
      return unauthorizedResponse(access, request, remoteAddress, ADMIN_DENIED);
    if (request.method === "GET")
      return Response.json(
        host
          ? host.catalog()
          : {
              snapshot: "",
              coverage: { completeness: "empty" },
              plugins: [],
            },
        {
          headers: { "Cache-Control": "no-store" },
        },
      );
    if (request.method !== "POST")
      return new Response("Use POST", { status: 405 });
    if (
      !isSameOriginMutation(access, request) ||
      request.headers.get("Content-Type") !== "application/json"
    )
      return new Response("Same-origin JSON request required", { status: 403 });
    if (!host || !registry)
      return new Response("No base map loaded", { status: 404 });
    let body: any;
    try {
      body = await request.json();
      if (
        typeof body.id !== "string" ||
        typeof body.enabled !== "boolean" ||
        registry.describe(body.id)?.implementation !== body.implementation
      )
        throw new Error();
    } catch {
      return new Response("Invalid or stale policy update", { status: 400 });
    }
    const work = tail.then(async () => {
      const disabled = new Set(registry.disabledIds);
      body.enabled ? disabled.delete(body.id) : disabled.add(body.id);
      await mkdir(dirname(path), { recursive: true });
      await Bun.write(
        `${path}.tmp`,
        JSON.stringify({ disabled: [...disabled].sort() }, null, 2),
      );
      await rename(`${path}.tmp`, path);
      registry.setEnabled(body.id, body.enabled);
      disabledSet.clear();
      for (const id of disabled) disabledSet.add(id);
      onChange();
    });
    tail = work.catch(() => {});
    try {
      await work;
      return Response.json(host.catalog());
    } catch {
      return new Response("Could not persist host policy", { status: 500 });
    }
  };
  handler.disabledIds = () =>
    registry ? registry.disabledIds : [...disabledSet].sort();
  return handler;
}
