#!/usr/bin/env bun
import { resolve, dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import { buildWorldOverview } from "../packages/provisioning/src/world-overview";

const args = process.argv.slice(2);
const positional: string[] = [];
let symbolic = false;
let maxZoom: number | undefined;
for (const arg of args) {
  if (arg === "--symbolic") {
    symbolic = true;
  } else if (arg.startsWith("--max-zoom=")) {
    maxZoom = Number(arg.slice("--max-zoom=".length));
  } else {
    positional.push(arg);
  }
}
const output = resolve(
  positional[0] ??
    (symbolic
      ? "data/symbolic-world-overview.atlas"
      : "data/world-overview.atlas"),
);
const cacheDir = resolve(positional[1] ?? "data/natural-earth");
await mkdir(dirname(output), { recursive: true });
const abort = new AbortController();
process.on("SIGINT", () => abort.abort());
process.on("SIGTERM", () => abort.abort());
let last = 0;
const started = performance.now();
const result = await buildWorldOverview(
  cacheDir,
  output,
  symbolic
    ? "Symbolic World Overview · Natural Earth"
    : "World overview · Natural Earth",
  abort.signal,
  (p) => {
    if (
      performance.now() - last > 1000 ||
      (p.total && p.total === p.completed)
    ) {
      console.log(`${p.message}: ${p.completed}/${p.total || "?"}`);
      last = performance.now();
    }
  },
  { symbolic, maxZoom },
);
console.log(
  JSON.stringify({
    output,
    bytes: result.size,
    mib: Number((result.size / (1024 * 1024)).toFixed(2)),
    maxZoom: result.manifest.maxZoom,
    capabilities: result.manifest.capabilities,
    snapshot: result.manifest.snapshot,
    seconds: Number(((performance.now() - started) / 1000).toFixed(2)),
  }),
);
