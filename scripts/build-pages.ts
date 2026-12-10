#!/usr/bin/env bun
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBrowserApp } from "./build-web";
import { buildWorldOverview } from "../packages/provisioning/src/world-overview";

const root = fileURLToPath(new URL("../", import.meta.url));
const outDir = resolve(root, "dist/pages");
const appDir = resolve(outDir, "app");

async function copyDirWithoutMaps(src: string, dest: string) {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.endsWith(".map")) continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirWithoutMaps(from, to);
    } else {
      await cp(from, to);
    }
  }
}

async function ensureSymbolicOverview(): Promise<string> {
  const cached = resolve(root, "data/symbolic-world-overview.atlas");
  try {
    const info = await stat(cached);
    if (info.size > 100_000) {
      return cached;
    }
  } catch {
    /* build fresh below */
  }
  console.log("Building 0.88 MiB Tier 0 symbolic-world-overview.atlas…");
  await mkdir(dirname(cached), { recursive: true });
  const cacheDir = resolve(root, "data/natural-earth");
  const result = await buildWorldOverview(
    cacheDir,
    cached,
    "Symbolic World Overview · Natural Earth",
    new AbortController().signal,
    () => {},
    { symbolic: true },
  );
  console.log(
    `Built ${cached} (${(result.size / (1024 * 1024)).toFixed(2)} MiB)`,
  );
  return cached;
}

export async function buildPages() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // 1. Build standalone full Atlas web workspace in pure Federated Nostr-first mode
  //    (zero hardcoded HTTP map servers — discovers all global HTTPS/Blossom contributors live).
  const prevTransport = process.env.ATLAS_CLIENT_TRANSPORT;
  process.env.ATLAS_CLIENT_TRANSPORT = "http";
  let clientDist: string;
  try {
    clientDist = await buildBrowserApp("client");
  } finally {
    if (prevTransport === undefined) delete process.env.ATLAS_CLIENT_TRANSPORT;
    else process.env.ATLAS_CLIENT_TRANSPORT = prevTransport;
  }
  await copyDirWithoutMaps(clientDist, appDir);
  await Bun.write(
    resolve(appDir, "client-config.json"),
    JSON.stringify(
      {
        communityRelays: [
          "wss://relay.primal.net/",
          "wss://relay.snort.social/",
          "wss://relay.earthly.city/",
        ],
        bundledOverview: "../symbolic-world-overview.atlas",
        transport: "http",
      },
      null,
      2,
    ),
  );

  // 2. Build showcase landing page JS + worker + CSS
  const jsResult = await Bun.build({
    entrypoints: [
      resolve(root, "apps/demo/src/demo.ts"),
      resolve(root, "apps/web/src/mesh-worker.ts"),
    ],
    outdir: outDir,
    target: "browser",
    splitting: true,
    naming: "[name].[ext]",
    minify: true,
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });
  if (!jsResult.success) {
    throw new AggregateError(jsResult.logs, "Demo JS build failed");
  }

  const cssResult = await Bun.build({
    entrypoints: [resolve(root, "apps/demo/demo.css")],
    outdir: outDir,
    target: "browser",
    naming: "[name].[ext]",
    minify: true,
  });
  if (!cssResult.success) {
    throw new AggregateError(cssResult.logs, "Demo CSS build failed");
  }

  // 3. Copy static HTML, icons, renderer WASM, media screenshots, and bundled world overview
  const symbolicAtlas = await ensureSymbolicOverview();
  const copies: Array<[string, string]> = [
    [resolve(root, "apps/demo/index.html"), resolve(outDir, "index.html")],
    [
      resolve(root, "apps/shared/atlas-meridian.svg"),
      resolve(outDir, "atlas-meridian.svg"),
    ],
    [
      resolve(root, "packages/renderer/pkg/atlas_renderer_bg.wasm"),
      resolve(outDir, "wasm/atlas_renderer_bg.wasm"),
    ],
    [
      resolve(root, "packages/spatial/pkg/atlas_spatial_wasm_bg.wasm"),
      resolve(outDir, "wasm/atlas_spatial_wasm_bg.wasm"),
    ],
    [symbolicAtlas, resolve(outDir, "symbolic-world-overview.atlas")],
    [
      resolve(root, "apps/demo/media/phone-fips-world.jpg"),
      resolve(outDir, "media/phone-fips-world.jpg"),
    ],
    [
      resolve(root, "apps/demo/media/phone-fips-britain.jpg"),
      resolve(outDir, "media/phone-fips-britain.jpg"),
    ],
    [
      resolve(root, "docs/assets/screenshot-3d-buildings.png"),
      resolve(outDir, "media/screenshot-3d-buildings.png"),
    ],
  ];

  for (const [from, to] of copies) {
    await mkdir(dirname(to), { recursive: true });
    await cp(from, to);
  }

  await Bun.write(resolve(outDir, ".nojekyll"), "");

  // Report total output size
  let totalBytes = 0;
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else totalBytes += (await stat(full)).size;
    }
  };
  await walk(outDir);
  console.log(
    `Built GitHub Pages site in ${outDir} (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB total)`,
  );
  return outDir;
}

if (import.meta.main) {
  await buildPages();
}
