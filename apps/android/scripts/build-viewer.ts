import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

const root = resolve(import.meta.dir, "../../..");
const result = await Bun.build({
  entrypoints: [resolve(root, "apps/android/viewer/main.ts")],
  target: "browser",
  format: "iife",
  minify: true,
  plugins: [
    {
      name: "embedded-atlas-wasm",
      setup(build) {
        build.onResolve(
          { filter: /^atlas-(renderer|spatial)-wasm$/ },
          (args) => ({
            path: args.path,
            namespace: "embedded",
          }),
        );
        build.onLoad({ filter: /.*/, namespace: "embedded" }, async (args) => {
          const wasmFile =
            args.path === "atlas-spatial-wasm"
              ? resolve(
                  root,
                  "packages/spatial/pkg/atlas_spatial_wasm_bg.wasm",
                )
              : resolve(
                  root,
                  "packages/renderer/pkg/atlas_renderer_bg.wasm",
                );
          return {
            contents: `export default ${JSON.stringify(Buffer.from(await Bun.file(wasmFile).arrayBuffer()).toString("base64"))}`,
            loader: "js",
          };
        });
      },
    },
  ],
});
if (!result.success)
  throw new AggregateError(result.logs, "Build Android renderer");
const js = await result.outputs[0]!.text();
if (/\bfrom\s*["'](?:node|bun):|\brequire\s*\(\s*["'](?:node|bun):/.test(js))
  throw new Error("Android WebView bundle leaked a node:/bun: import");
const integrity = createHash("sha256").update(js).digest("base64");
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${integrity}' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'"><title>Atlas native viewer</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#f3f1e9;font:14px system-ui;color:#263c32}#map,.map-overlay,.composition-overlay,.raster-plane{position:absolute;inset:0;width:100%;height:100%;touch-action:none}.map-overlay,.composition-overlay,.raster-plane{pointer-events:none}nav{position:absolute;right:12px;top:12px;display:grid;gap:6px}button{background:#fffdf5;color:#315d70;border:1px solid #bdc9c9;border-radius:8px;min-width:48px;min-height:48px;font-size:24px}#status{position:absolute;bottom:26px;left:10px;right:10px;padding:8px;background:#fffdf5e8;border-radius:6px;pointer-events:none}footer{position:absolute;bottom:2px;right:5px;font-size:10px;background:#fffdf5d9}</style><canvas id="map" aria-label="Atlas map. Drag to pan and pinch to zoom."></canvas><nav><button id="plus" aria-label="Zoom in">+</button><button id="minus" aria-label="Zoom out">−</button><button id="fit" aria-label="Fit map">⌖</button></nav><div id="status" role="status">Choose maps in Android</div><footer>© OpenStreetMap contributors · ODbL</footer><script type="module">${js}</script></html>`;
const dir = resolve(root, "apps/android/app/build/viewer-assets");
await mkdir(dir, { recursive: true });
await Bun.write(resolve(dir, "viewer.html"), html);
console.log(`Embedded v4 composition renderer: ${html.length} bytes; no remote assets`);

// Public FIPS npub connection profiles only (legacy v1/v3 direct-catalog profiles removed).
// Native Rust repeats full identity and numeric-endpoint validation.
function validatePublicProfile(c: any) {
  const npub = (value: unknown) =>
    typeof value === "string" &&
    /^npub1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(value);
  if (!c || !["tcp", "udp"].includes(c.transport) || !npub(c.peer))
    throw new Error("Invalid public native connection profile");
  const keys = Object.keys(c).sort().join(",");
  if (
    keys !== "bootstrap,peer,transport" ||
    !c.bootstrap ||
    Object.keys(c.bootstrap).sort().join(",") !== "address,peer" ||
    !npub(c.bootstrap.peer) ||
    typeof c.bootstrap.address !== "string" ||
    c.bootstrap.address.length > 128
  ) {
    throw new Error("Expected a public FIPS entry peer and numeric endpoint");
  }
  return c;
}
const preset = process.env.ATLAS_NATIVE_CONNECTION_FILE;
if (preset) {
  const c = validatePublicProfile(await Bun.file(resolve(preset)).json());
  const profiles = [c];
  if (process.env.ATLAS_NATIVE_ALTERNATE_CONNECTION_FILE) {
    const other = validatePublicProfile(
      await Bun.file(
        resolve(process.env.ATLAS_NATIVE_ALTERNATE_CONNECTION_FILE),
      ).json(),
    );
    if (other.transport === c.transport)
      throw new Error("Alternate profile must use the other carrier");
    profiles.push(other);
  }
  await Bun.write(resolve(dir, "connections.json"), JSON.stringify(profiles));
  await Bun.write(resolve(dir, "connection.json"), JSON.stringify(c));
} else {
  const { rm } = await import("node:fs/promises");
  await rm(resolve(dir, "connections.json"), { force: true });
  await rm(resolve(dir, "connection.json"), { force: true });
}
