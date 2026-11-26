import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createApiHandler } from "../../apps/server/api";
import { corsPolicy, mapCors } from "../../apps/server/cors";
import { PackageSource } from "../../apps/server/package-source";
import { servePackage } from "../../apps/server/ranges";
import { AtlasReader } from "../../packages/format/src/reader";
import { AtlasEngine } from "../../packages/operations/src/index";
import initRouting from "../../packages/routing/pkg/atlas_routing_wasm";

/** Range reads and operations share the same open file and manifest identity. */
export async function regionalArchive(
  path: string,
  archivePath: string,
  origins: Set<string>,
) {
  if (!archivePath.startsWith("/") || !archivePath.endsWith(".atlas"))
    throw new Error("Choose an archive URL ending in .atlas");
  const apiPrefix = archivePath.slice(0, -".atlas".length) + "/api/";
  const source = await PackageSource.open(path);
  const reader = new AtlasReader(source);
  try {
    await reader.open();
    const wasm =
      process.env.ATLAS_ROUTING_WASM ??
      fileURLToPath(
        new URL(
          "../../packages/routing/pkg/atlas_routing_wasm_bg.wasm",
          import.meta.url,
        ),
      );
    const engine = new AtlasEngine(reader, async () =>
      initRouting({ module_or_path: await Bun.file(wasm).arrayBuffer() }),
    );
    const api = createApiHandler(engine);
    const etag = '"' + reader.index.manifest.snapshot + '"';
    return {
      manifest: reader.index.manifest,
      fetch(request: Request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === archivePath)
          return servePackage(request, source, etag);
        if (
          pathname.startsWith(apiPrefix) &&
          /^[a-z][a-z0-9_.-]{0,63}$/.test(pathname.slice(apiPrefix.length))
        )
          return mapCors(request, origins, () => api(request));
      },
      async close() {
        engine.destroy();
        reader.dispose();
        await source.close();
      },
    };
  } catch (error) {
    reader.dispose();
    await source.close();
    throw error;
  }
}

/** Standalone archive server for the private tunnel. The web client runs separately. */
export async function serveRegionalArchive(
  path: string,
  port = Number(process.env.PORT ?? 25189),
) {
  const archive = await regionalArchive(
    path,
    "/" + encodeURIComponent(basename(path)),
    corsPolicy(
      process.env.ATLAS_PREVIEW_ORIGINS ??
        "http://127.0.0.1:5186,http://localhost:5186",
    ),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    fetch: (request) =>
      archive.fetch(request) ?? new Response("Not found", { status: 404 }),
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, async () => {
      await server.stop(true);
      await archive.close();
      process.exit(0);
    });
  console.log(
    "Regional map and tools",
    server.url.href,
    archive.manifest.snapshot,
  );
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error("Pass the regional .atlas file to serve");
  await serveRegionalArchive(path);
}
