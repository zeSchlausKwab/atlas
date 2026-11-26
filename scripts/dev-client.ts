import { watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBrowserApp } from "./build-web";
import { clientHandler } from "../apps/web/server";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = resolve(root, process.env.ATLAS_CLIENT_DIR ?? "dist/client");

await buildBrowserApp("client");

const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 5173),
  idleTimeout: 0,
  fetch: clientHandler(
    dir,
    process.env.ATLAS_SERVER_URL,
    process.env.DS_API_KEY,
    process.env.ATLAS_CLIENT_TRANSPORT as "fips" | "http" | undefined,
  ),
});

console.log(
  `ATLAS client dev → ${server.url} (auto-rebuilding on edits in apps/web, apps/shared, packages, plugins)`,
);

let timer: ReturnType<typeof setTimeout> | undefined;
let building = false;
let dirty = false;

async function rebuild() {
  if (building) {
    dirty = true;
    return;
  }
  building = true;
  try {
    const start = performance.now();
    await buildBrowserApp("client");
    console.log(`Rebuilt client in ${Math.round(performance.now() - start)} ms`);
  } catch (e) {
    console.error("Client rebuild failed:", e);
  } finally {
    building = false;
    if (dirty) {
      dirty = false;
      void rebuild();
    }
  }
}

const watchers: FSWatcher[] = [];
for (const sub of ["apps/web", "apps/shared", "packages", "plugins"]) {
  try {
    watchers.push(
      watch(resolve(root, sub), { recursive: true }, (_event, name) => {
        if (!name || name.includes("pkg/") || name.endsWith(".wasm")) return;
        clearTimeout(timer);
        timer = setTimeout(() => void rebuild(), 120);
      }),
    );
  } catch {
    /* Optional directory */
  }
}

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    for (const w of watchers) w.close();
    server.stop(true);
    process.exit(0);
  });
}
