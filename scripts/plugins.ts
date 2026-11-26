import { resolve, dirname, basename } from "node:path";
import { mkdir, readdir, unlink } from "node:fs/promises";
import entries from "../atlas.plugins";
import type { Plugin } from "../packages/operations/src/registry";
export interface PluginAsset {
  url: string;
  implementation: string;
}
/** Build once; native host and browser worker execute identical immutable JS bytes. */
export async function buildPlugins(root: string) {
  const assets: PluginAsset[] = [];
  const keep = new Set<string>();
  const pluginDir = resolve(root, "dist/plugins");
  await mkdir(pluginDir, { recursive: true });
  for (const entry of entries) {
    const built = await Bun.build({
      entrypoints: [resolve(root, entry)],
      target: "browser",
      minify: true,
    });
    if (!built.success || built.outputs.length !== 1)
      throw new Error(`Plugin build failed: ${entry}: ${built.logs}`);
    const bytes = await built.outputs[0]!.arrayBuffer();
    const implementation = new Bun.CryptoHasher("sha256")
      .update(bytes)
      .digest("hex");
    const url = `/plugins/${implementation}.js`,
      file = resolve(root, `dist${url}`);
    keep.add(basename(file));
    await mkdir(dirname(file), { recursive: true });
    await Bun.write(file, bytes);
    assets.push({ url, implementation });
  }
  for (const name of await readdir(pluginDir)) {
    if (!keep.has(name) && name.endsWith(".js"))
      await unlink(resolve(pluginDir, name)).catch(() => {});
  }
  return assets;
}
export async function loadPlugins(root: string, assets: PluginAsset[]) {
  return Promise.all(
    assets.map(async (a) => ({
      plugin: (await import(resolve(root, `dist${a.url}`))).default as Plugin,
      implementation: a.implementation,
    })),
  );
}
