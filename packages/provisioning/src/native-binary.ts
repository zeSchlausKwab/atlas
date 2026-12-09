import { accessSync, constants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCompiler } from "./process";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function candidatePaths(bin: string): string[] {
  const candidates: string[] = [];
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(join(process.env.CARGO_TARGET_DIR, "release", bin));
  }
  candidates.push(join(ROOT, "target/release", bin));
  return candidates;
}

/** Synchronously check whether all required pre-built native compiler binaries are executable. */
export function hasPrebuiltBinariesSync(
  bins: readonly string[] = [
    "source-store",
    "display-tiles",
    "transport-partitioned",
  ],
): boolean {
  for (const bin of bins) {
    let ok = false;
    for (const path of candidatePaths(bin)) {
      try {
        accessSync(path, constants.X_OK);
        ok = true;
        break;
      } catch {}
    }
    if (!ok) return false;
  }
  return true;
}

/** Return the path to an existing executable release binary, if present. */
export async function findPrebuiltBinary(
  bin: string,
): Promise<string | undefined> {
  for (const path of candidatePaths(bin)) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {}
  }
  return undefined;
}

/** Resolve a release binary, using pre-built target/release artifacts directly
 * and only falling back to `cargo build --release` when missing. */
export async function ensureNativeBinary(
  bin: string,
  options: {
    pkg?: string;
    allBins?: boolean;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  } = {},
): Promise<string> {
  const existing = await findPrebuiltBinary(bin);
  if (existing) return existing;

  const pkg = options.pkg ?? "atlas-osm-import";
  const log = options.progress ?? console.log;
  const expected = candidatePaths(bin)[0]!;
  log(
    `Pre-built release binary "${bin}" not found at ${expected}; building ${pkg} with cargo build --release…`,
  );
  const args = [
    "cargo",
    "build",
    "--release",
    "--locked",
    "-p",
    pkg,
    ...(options.allBins ? ["--bins"] : ["--bin", bin]),
  ];
  if (options.signal) {
    await runCompiler(args, ROOT, options.signal, log);
  } else {
    const proc = Bun.spawn(args, {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await proc.exited) !== 0)
      throw new Error(`Native compiler build failed for ${bin}`);
  }
  const built = await findPrebuiltBinary(bin);
  if (!built)
    throw new Error(`Native binary "${bin}" was not produced at ${expected}`);
  return built;
}

/** Ensure multiple release binaries exist, invoking cargo at most once if any are missing. */
export async function ensureNativeBinaries(
  bins: readonly string[],
  options: {
    pkg?: string;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  } = {},
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const missing: string[] = [];
  for (const bin of bins) {
    const p = await findPrebuiltBinary(bin);
    if (p) found[bin] = p;
    else missing.push(bin);
  }
  if (!missing.length) return found;

  const pkg = options.pkg ?? "atlas-osm-import";
  const log = options.progress ?? console.log;
  log(
    `Pre-built release binaries missing (${missing.join(", ")}); building ${pkg} with cargo build --release…`,
  );
  const args = ["cargo", "build", "--release", "--locked", "-p", pkg, "--bins"];
  if (options.signal) {
    await runCompiler(args, ROOT, options.signal, log);
  } else {
    const proc = Bun.spawn(args, {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await proc.exited) !== 0)
      throw new Error(`Native compiler build failed for ${pkg}`);
  }
  for (const bin of missing) {
    const p = await findPrebuiltBinary(bin);
    if (!p) throw new Error(`Native binary "${bin}" missing after cargo build`);
    found[bin] = p;
  }
  return found;
}
