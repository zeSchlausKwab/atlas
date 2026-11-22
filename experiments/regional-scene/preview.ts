import { resolve } from "node:path";
import { clientHandler } from "../../apps/web/server";
import { servePackage } from "../../apps/server/ranges";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import { hasRegion } from "../../packages/scene/src/regional";

const path = process.argv[2] ?? "data/regional-scene/danube-lake.atlas";
const file = Bun.file(resolve(path)),
  reader = await new AtlasReader(new FileSource(file)).open();
if (!hasRegion(reader.index.manifest))
  throw Error("Choose the prepared regional archive");
const etag = '"' + reader.index.manifest.snapshot + '"';
reader.dispose();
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
    if (url.pathname === "/region.atlas")
      return servePackage(request, file, etag);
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
console.log("Regional Atlas preview", server.url.href);
