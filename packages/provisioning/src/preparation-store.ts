import { Database } from "bun:sqlite";
import { mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileHash } from "../../cli/src/source";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** A recipe describes inputs, never an output map's name, style or selection. */
export interface PreparationRecipe {
  stage: string;
  version: number;
  source: string;
  implementation: string;
  inputs: Record<string, string>;
  parameters: Record<string, Json>;
  retention: Record<string, Json>;
}
export interface PreparationReceipt {
  schema: "atlas-preparation-v1";
  id: string;
  recipe: PreparationRecipe;
  bytes: number;
  sha256: string;
  createdAt: string;
}
export interface PreparedLease {
  path: string;
  receipt: PreparationReceipt;
  reused: boolean;
  release(): void;
}
const digest = /^[a-f0-9]{64}$/;
function canonical(value: Json): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("Non-finite preparation parameter");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
    .join(",")}}`;
}
export function preparationIdentity(recipe: PreparationRecipe) {
  if (
    !/^[a-z][a-z0-9.-]+$/.test(recipe.stage) ||
    !Number.isSafeInteger(recipe.version) ||
    recipe.version < 1 ||
    !digest.test(recipe.source) ||
    !digest.test(recipe.implementation) ||
    !Object.values(recipe.inputs).every((s) => digest.test(s))
  )
    throw new Error("Invalid preparation recipe");
  return new Bun.CryptoHasher("sha256")
    .update(canonical(recipe as unknown as Json))
    .digest("hex");
}
function validateReceipt(value: PreparationReceipt, id: string) {
  if (
    value?.schema !== "atlas-preparation-v1" ||
    value.id !== id ||
    preparationIdentity(value.recipe) !== id ||
    !digest.test(value.sha256) ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 0 ||
    !Number.isFinite(Date.parse(value.createdAt))
  )
    throw new Error(`Invalid preparation receipt: ${id}`);
  return value;
}

/** Local-disk store. SQLite leases are released by the OS after a worker crash.
 * Readers hold the lease too: explicit eviction cannot remove an active input.
 * There is no automatic eviction and no deletion of the original source PBF.
 */
export class PreparationStore {
  constructor(
    readonly root: string,
    readonly reserveBytes = 0,
  ) {}
  private directory(id: string) {
    if (!digest.test(id)) throw new Error("Invalid preparation identity");
    return join(this.root, id);
  }
  private async lock(
    id: string,
    signal: AbortSignal,
    wait: boolean,
    progress: (message: string) => void,
  ) {
    const directory = this.directory(id);
    await mkdir(directory, { recursive: true });
    const db = new Database(join(directory, "lease.sqlite"));
    try {
      let reported = false;
      for (;;) {
        signal.throwIfAborted();
        try {
          db.run("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if (!/locked|busy/i.test(String(error))) throw error;
          if (!wait)
            throw new Error(
              "Preparation is in use; try again when its build finishes",
            );
          if (!reported)
            progress(
              "Waiting for another build using this shared preparation…",
            );
          reported = true;
          await delay(100, undefined, { signal });
        }
      }
      return { directory, release: () => db.close() };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  async list(): Promise<
    Array<{ id: string; receipt?: PreparationReceipt; error?: string }>
  > {
    const names = await readdir(this.root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    const entries = [];
    for (const id of names.sort().filter((name) => digest.test(name))) {
      const file = Bun.file(join(this.directory(id), "receipt.json"));
      try {
        entries.push({
          id,
          receipt: (await file.exists())
            ? validateReceipt(await file.json(), id)
            : undefined,
        });
      } catch (error) {
        entries.push({ id, error: String(error) });
      }
    }
    return entries;
  }
  async acquire(
    recipe: PreparationRecipe,
    build: (path: string, work: string, signal: AbortSignal) => Promise<void>,
    signal = new AbortController().signal,
    progress: (message: string) => void = () => {},
  ): Promise<PreparedLease> {
    const id = preparationIdentity(recipe);
    const lease = await this.lock(id, signal, true, progress);
    const path = join(lease.directory, "artifact"),
      receiptPath = join(lease.directory, "receipt.json");
    let timer: ReturnType<typeof setInterval> | undefined;
    let failure: Error | undefined;
    const abort = new AbortController();
    const combined = AbortSignal.any([signal, abort.signal]);
    const space = async () => {
      const fs = await statfs(this.root);
      if (fs.bavail * fs.bsize < this.reserveBytes)
        throw new Error(
          "Shared preparation paused at the free-space reserve; completed data and resumable stages are retained",
        );
    };
    const hash = (target: string) =>
      fileHash(
        target,
        (completed, total) =>
          progress(
            "ATLAS_PROGRESS " +
              JSON.stringify({
                stage: `shared-${recipe.stage}-verification`,
                message: `Verifying shared ${recipe.stage}`,
                completed,
                total,
                unit: "bytes",
              }),
          ),
        combined,
      );
    try {
      if (await Bun.file(receiptPath).exists()) {
        const receipt = validateReceipt(await Bun.file(receiptPath).json(), id);
        if (
          (await stat(path)).size !== receipt.bytes ||
          (await hash(path)) !== receipt.sha256
        )
          throw new Error(
            `Shared preparation ${id} changed on disk; remove this derived entry before retrying`,
          );
        progress(
          `Reusing shared ${recipe.stage} (${(receipt.bytes / 1024 ** 2).toFixed(1)} MiB)`,
        );
        return { path, receipt, reused: true, release: lease.release };
      }
      await space();
      timer = setInterval(
        () =>
          void space().catch((error) => {
            failure ??=
              error instanceof Error ? error : new Error(String(error));
            abort.abort();
          }),
        2000,
      );
      const work = join(lease.directory, "work");
      await mkdir(work, { recursive: true });
      progress(
        `Preparing shared ${recipe.stage}; subsequent builds can reuse it`,
      );
      // The stage owns its resumable work. Only a complete artifact gets a receipt.
      await build(path, work, combined);
      combined.throwIfAborted();
      const receipt: PreparationReceipt = {
        schema: "atlas-preparation-v1",
        id,
        recipe,
        bytes: (await stat(path)).size,
        sha256: await hash(path),
        createdAt: new Date().toISOString(),
      };
      await space();
      combined.throwIfAborted();
      await Bun.write(receiptPath + ".part", JSON.stringify(receipt, null, 2));
      await rename(receiptPath + ".part", receiptPath);
      await rm(work, { recursive: true, force: true });
      progress(`Saved shared ${recipe.stage}`);
      return { path, receipt, reused: false, release: lease.release };
    } catch (error) {
      lease.release();
      throw failure ?? error;
    } finally {
      if (timer) clearInterval(timer);
    }
  }
  async remove(id: string) {
    const lease = await this.lock(
      id,
      new AbortController().signal,
      false,
      () => {},
    );
    try {
      for (const name of await readdir(lease.directory))
        if (name !== "lease.sqlite")
          await rm(join(lease.directory, name), {
            force: true,
            recursive: true,
          });
      // Keep the lease inode: deleting it would allow competing lock domains.
    } finally {
      lease.release();
    }
  }
}
