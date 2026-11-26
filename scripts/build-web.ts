import { mkdir, cp, rm } from "node:fs/promises";
import { resolve, dirname, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugins, loadPlugins } from "./plugins";
import { serverAddress } from "../apps/shared/urls";
const root = fileURLToPath(new URL("../", import.meta.url));
export async function buildBrowserApp(kind: "client" | "host") {
  const directory = resolve(root, "dist", kind);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const assets = kind === "client" ? await buildPlugins(root) : [];
  const plugins = kind === "client" ? await loadPlugins(root, assets) : [];
  const installed = assets.map((asset, i) => ({
    ...asset,
    descriptor: plugins[i]!.plugin.descriptor,
  }));
  const entries =
    kind === "client"
      ? [
          "main",
          "mesh-worker",
          "offline-worker",
          "routing-worker",
          "plugin-worker",
          "compose",
          "chat-data-worker",
          "spreadsheet-worker",
          "chat-code-worker",
          "acquisition-worker",
        ].map((n) => `apps/web/src/${n}.ts`)
      : ["apps/host/src/host.ts"];
  const allEntries = [
    ...entries,
    ...(kind === "client" ? ["apps/web/src/chat-panel.tsx"] : []),
  ];
  const result = await Bun.build({
    entrypoints: allEntries.map((p) => resolve(root, p)),
    outdir: directory,
    target: "browser",
    splitting: kind === "client",
    naming: "[name].[ext]",
    minify: true,
    sourcemap: "external",
    define: {
      ATLAS_PLUGIN_ASSETS: JSON.stringify(installed),
      "process.env.NODE_ENV": '"production"',
    },
  });
  if (!result.success)
    throw new AggregateError(result.logs, `${kind} build failed`);
  for (const entry of allEntries) {
    const name = basename(entry).replace(/\.tsx?$/, ".js");
    if (!(await Bun.file(resolve(directory, name)).exists()))
      throw new Error(`Missing browser entrypoint ${name}`);
  }
  const cssEntries =
    kind === "client"
      ? ["apps/shared/tokens.css", "apps/shared/client.css"]
      : ["apps/shared/styles.css", "apps/host/workbench.css"];
  const cssResult = await Bun.build({
    entrypoints: cssEntries.map((p) => resolve(root, p)),
    outdir: directory,
    target: "browser",
    naming: "[name].[ext]",
    minify: true,
  });
  if (!cssResult.success)
    throw new AggregateError(cssResult.logs, `${kind} CSS build failed`);
  const files = [
    [
      kind === "client" ? "apps/web/index.html" : "apps/host/index.html",
      "index.html",
    ],
    ["apps/shared/atlas-meridian.svg", "atlas-meridian.svg"],
    [
      "packages/renderer/pkg/atlas_renderer_bg.wasm",
      "wasm/atlas_renderer_bg.wasm",
    ],
    ...(kind === "client"
      ? [
          [
            "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm",
            "wasm/quickjs.wasm",
          ],
          ["apps/web/compose.html", "compose.html"],
          [
            "packages/routing/pkg/atlas_routing_wasm_bg.wasm",
            "wasm/atlas_routing_wasm_bg.wasm",
          ],
          [
            "packages/spatial/pkg/atlas_spatial_wasm_bg.wasm",
            "wasm/atlas_spatial_wasm_bg.wasm",
          ],
          ...assets.map((a) => [`dist${a.url}`, a.url.slice(1)]),
        ]
      : [
          ["node_modules/maplibre-gl/dist/maplibre-gl.css", "maplibre.css"],
          [
            "node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs",
            "maplibre/maplibre-gl-worker.mjs",
          ],
          [
            "node_modules/maplibre-gl/dist/maplibre-gl-shared.mjs",
            "maplibre/maplibre-gl-shared.mjs",
          ],
        ]),
  ];
  for (const [from, to] of files) {
    const destination = resolve(directory, to!);
    await mkdir(dirname(destination), { recursive: true });
    await cp(resolve(root, from!), destination, { recursive: true });
  }
  if (kind === "client") {
    await Bun.write(
      resolve(directory, "client-config.json"),
      JSON.stringify(
        {
          serverUrl: serverAddress(
            process.env.ATLAS_SERVER_URL ?? "http://127.0.0.1:3100/",
          ),
          transport: process.env.ATLAS_CLIENT_TRANSPORT ?? "fips",
        },
        null,
        2,
      ),
    );
    const chunks = result.outputs
      .filter((o) => o.kind === "chunk" && o.path.endsWith(".js"))
      .map((o) => "/" + relative(directory, o.path).replaceAll("\\", "/"))
      .sort();
    const shellAssets = [
      "/",
      "/tokens.css",
      "/client.css",
      "/atlas-meridian.svg",
      "/client-config.json",
      "/main.js",
      "/mesh-worker.js",
      "/offline-worker.js",
      "/acquisition-worker.js",
      "/routing-worker.js",
      "/plugin-worker.js",
      "/wasm/atlas_renderer_bg.wasm",
      "/wasm/atlas_routing_wasm_bg.wasm",
      ...chunks,
    ];
    const lazyAssets = [
      "/compose.html",
      "/compose.js",
      "/chat-panel.js",
      "/spreadsheet-worker.js",
      "/chat-data-worker.js",
      "/chat-code-worker.js",
      "/wasm/quickjs.wasm",
      "/wasm/atlas_spatial_wasm_bg.wasm",
      ...assets.map((a) => a.url),
    ];
    const hasher = new Bun.CryptoHasher("sha256");
    for (const rel of [...shellAssets, ...lazyAssets]) {
      const disk = resolve(directory, rel === "/" ? "index.html" : rel.slice(1));
      if (await Bun.file(disk).exists()) {
        hasher.update(rel);
        hasher.update(await Bun.file(disk).arrayBuffer());
      }
    }
    const cacheName = `atlas-shell-${hasher.digest("hex").slice(0, 12)}`;
    const swTemplate = await Bun.file(resolve(root, "apps/web/sw.js")).text();
    const swBuilt = swTemplate
      .replace(
        /\/\*__ATLAS_SW_CACHE__\*\/\s*[^;]+/,
        JSON.stringify(cacheName),
      )
      .replace(
        /\/\*__ATLAS_SW_SHELL__\*\/\s*\[[\s\S]*?\]/,
        JSON.stringify(shellAssets, null, 2),
      )
      .replace(
        /\/\*__ATLAS_SW_LAZY__\*\/\s*\[[\s\S]*?\]/,
        JSON.stringify(lazyAssets, null, 2),
      );
    await Bun.write(resolve(directory, "sw.js"), swBuilt);
  }
  console.log(`Built standalone ${kind} assets in ${directory}`);
  return directory;
}
if (import.meta.main) {
  const kind = process.argv[2];
  if (kind && !["client", "host"].includes(kind))
    throw new Error("Use client or host");
  if (!kind || kind === "client") await buildBrowserApp("client");
  if (!kind || kind === "host") await buildBrowserApp("host");
}
