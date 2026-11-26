import { resolve, dirname, basename, sep } from "node:path";
import { mkdir, readdir, rename, unlink } from "node:fs/promises";
import entries from "../atlas.plugins";
import type { Plugin } from "../packages/operations/src/registry";

export interface PluginAsset {
  url: string;
  implementation: string;
}

interface PluginManifest {
  version: 1;
  entries: string[];
  assets: PluginAsset[];
}

const HASH_RE = /^[a-f0-9]{64}$/;
const MANIFEST_NAME = "manifest.json";

function verifyAssetPath(pluginDir: string, asset: PluginAsset): string {
  if (
    !asset ||
    typeof asset.implementation !== "string" ||
    !HASH_RE.test(asset.implementation) ||
    asset.url !== `/plugins/${asset.implementation}.js`
  )
    throw new Error("Invalid pre-built plugin asset descriptor");
  const target = resolve(pluginDir, `${asset.implementation}.js`);
  const base = resolve(pluginDir);
  if (!target.startsWith(base + sep))
    throw new Error("Pre-built plugin path escapes dist/plugins");
  return target;
}

/** Build once; native host and browser worker execute identical immutable JS bytes. */
export async function buildPlugins(root: string): Promise<PluginAsset[]> {
  const assets: PluginAsset[] = [];
  const keep = new Set<string>([MANIFEST_NAME]);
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
  const manifest: PluginManifest = {
    version: 1,
    entries: [...entries],
    assets,
  };
  const manifestPath = resolve(pluginDir, MANIFEST_NAME);
  const tmpPath = `${manifestPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await Bun.write(tmpPath, JSON.stringify(manifest, null, 2));
  await rename(tmpPath, manifestPath);
  for (const name of await readdir(pluginDir)) {
    if (!keep.has(name) && name.endsWith(".js"))
      await unlink(resolve(pluginDir, name)).catch(() => {});
  }
  return assets;
}

/** Read and hash-verify pre-built trusted local plugins from `dist/plugins` without running Bun.build. */
export async function readPrebuiltPlugins(
  root: string,
): Promise<PluginAsset[] | null> {
  const pluginDir = resolve(root, "dist/plugins");
  const manifestFile = Bun.file(resolve(pluginDir, MANIFEST_NAME));
  let assets: PluginAsset[] | undefined;

  if (await manifestFile.exists()) {
    const parsed = (await manifestFile.json()) as Partial<PluginManifest>;
    if (
      parsed?.version !== 1 ||
      !Array.isArray(parsed.assets) ||
      !Array.isArray(parsed.entries) ||
      parsed.entries.length !== entries.length ||
      parsed.entries.some((e, i) => e !== entries[i])
    )
      throw new Error(
        "Pre-built plugin manifest is invalid or out of sync with atlas.plugins.ts",
      );
    assets = parsed.assets;
  } else {
    const names = await readdir(pluginDir).catch(() => [] as string[]);
    const hashed = names
      .filter((name) => /^[a-f0-9]{64}\.js$/.test(name))
      .sort();
    if (!hashed.length || hashed.length !== entries.length) return null;
    assets = hashed.map((name) => {
      const implementation = name.slice(0, -3);
      return { url: `/plugins/${name}`, implementation };
    });
  }

  for (const asset of assets) {
    const file = verifyAssetPath(pluginDir, asset);
    const handle = Bun.file(file);
    if (!(await handle.exists()))
      throw new Error(`Missing pre-built plugin bundle: ${asset.url}`);
    const digest = new Bun.CryptoHasher("sha256")
      .update(await handle.arrayBuffer())
      .digest("hex");
    if (digest !== asset.implementation)
      throw new Error(
        `Pre-built plugin integrity check failed for ${asset.url}`,
      );
  }
  return assets;
}

/** Resolve server plugin assets: load verified pre-built assets by default; only invoke Bun.build when requested or allowed on first boot. */
export async function resolvePlugins(
  root: string,
  options: {
    rebuild?: boolean;
    allowBuildIfMissing?: boolean;
  } = {},
): Promise<PluginAsset[]> {
  if (options.rebuild) return buildPlugins(root);
  const prebuilt = await readPrebuiltPlugins(root);
  if (prebuilt) return prebuilt;
  if (options.allowBuildIfMissing === false)
    throw new Error(
      "Pre-built plugins not found in dist/plugins. Run bun run build:web (or set ATLAS_REBUILD_PLUGINS=1 in dev).",
    );
  return buildPlugins(root);
}

export async function loadPlugins(root: string, assets: PluginAsset[]) {
  const pluginDir = resolve(root, "dist/plugins");
  return Promise.all(
    assets.map(async (a) => {
      const target = verifyAssetPath(pluginDir, a);
      return {
        plugin: (await import(target)).default as Plugin,
        implementation: a.implementation,
      };
    }),
  );
}
