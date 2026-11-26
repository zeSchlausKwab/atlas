import { resolve } from "node:path";
import { clientHandler } from "../../apps/web/server";
import { regionalArchive } from "./archive-host";
import { hasRegion } from "../../packages/scene/src/regional";
import { hasAutoScene } from "../../packages/scene/src/automatic";

const path = process.argv[2] ?? "data/regional-scene/danube-lake.atlas";
const archive = await regionalArchive(path, "/region.atlas", new Set());
if (!hasRegion(archive.manifest) && !hasAutoScene(archive.manifest)) {
  await archive.close();
  throw Error("Choose the prepared regional archive");
}
const root = resolve(process.env.ATLAS_CLIENT_DIR ?? "dist/client");
if (!(await Bun.file(resolve(root, "main.js")).exists()))
  throw Error("Run bun run build:client first");
const client = clientHandler(root, undefined, process.env.DS_API_KEY);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 5186),
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const resource = archive.fetch(request);
    if (resource) return resource;
    if (url.pathname === "/client-config.json")
      return Response.json({ transport: "http" });
    if (url.pathname === "/" && !url.searchParams.has("source")) {
      url.searchParams.set("source", new URL("/region.atlas", url).href);
      url.hash = "tab=chat";
      return Response.redirect(url.href, 302);
    }
    return client(request);
  },
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    await server.stop(true);
    await archive.close();
    process.exit(0);
  });
console.log("Regional Atlas preview", server.url.href);
