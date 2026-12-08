import { Database } from "bun:sqlite";
import { lstat, mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileHash } from "../../cli/src/source";
import { formatByteSize } from "./compiler-progress";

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
export type LeaseMode = "shared" | "exclusive";
export interface PreparedLease {
  path: string;
  receipt: PreparationReceipt;
  reused: boolean;
  lease: LeaseMode;
  release(): void;
}
export interface ScratchStoreEntrySummary {
  id: string;
  stage?: string;
  bytes: number;
  locked: boolean;
  protected: boolean;
  createdAt?: string;
}

export interface ScratchStoreInspection {
  root: string;
  totalBytes: number;
  prunableBytes: number;
  protectedBytes: number;
  entries: ScratchStoreEntrySummary[];
}

export interface ScratchPruneResult {
  prunedBytes: number;
  prunedEntries: number;
  skippedProtected: number;
}

export async function directorySizeBytes(
  dirPath: string,
  excludeNames?: ReadonlySet<string>,
): Promise<number> {
  let total = 0;
  let items: string[];
  try {
    items = await readdir(dirPath);
  } catch {
    return 0;
  }
  for (const name of items) {
    if (excludeNames?.has(name)) continue;
    const full = join(dirPath, name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        total += await directorySizeBytes(full);
      } else if (st.isFile()) {
        total += st.size;
      }
    } catch {
      /* Ignore concurrently removed files. */
    }
  }
  return total;
}

const LEASE_FILES = new Set(["lease.sqlite", "lease.sqlite-journal"]);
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

interface InternalLease {
  directory: string;
  mode: LeaseMode;
  db: Database;
  release(): void;
}

/** Local-disk store. SQLite rollback-journal locks are released by the OS after a worker crash.
 * Concurrent readers hold shared read leases (preventing eviction without blocking each other);
 * builders and eviction hold exclusive write leases. */
export class PreparationStore {
  constructor(
    readonly root: string,
    readonly reserveBytes = 0,
  ) {}
  private directory(id: string) {
    if (!digest.test(id)) throw new Error("Invalid preparation identity");
    return join(this.root, id);
  }
  private async ensureLeaseDb(directory: string): Promise<string> {
    await mkdir(directory, { recursive: true });
    const dbPath = join(directory, "lease.sqlite");
    if (!(await Bun.file(dbPath).exists())) {
      const init = new Database(dbPath);
      try {
        init.run(
          "PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY);",
        );
      } catch (error) {
        if (!/locked|busy/i.test(String(error))) throw error;
      } finally {
        init.close();
      }
    }
    return dbPath;
  }
  private async lock(
    id: string,
    mode: LeaseMode,
    signal: AbortSignal,
    wait: boolean,
    progress: (message: string) => void,
  ): Promise<InternalLease> {
    const directory = this.directory(id);
    const dbPath = await this.ensureLeaseDb(directory);
    const db = new Database(dbPath);
    let closed = false;
    const release = () => {
      if (closed) return;
      closed = true;
      try {
        db.run("ROLLBACK");
      } catch {}
      db.close();
    };
    try {
      db.run("PRAGMA busy_timeout=0;");
      let reported = false;
      for (;;) {
        signal.throwIfAborted();
        try {
          if (mode === "exclusive") {
            db.run("BEGIN EXCLUSIVE");
          } else {
            db.run("BEGIN DEFERRED");
            // A read inside DEFERRED acquires a POSIX SHARED lock on the rollback-journal DB.
            // Multiple shared readers succeed concurrently while blocking BEGIN EXCLUSIVE.
            db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
          }
          break;
        } catch (error) {
          try {
            db.run("ROLLBACK");
          } catch {}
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
          await delay(50, undefined, { signal });
        }
      }
      return { directory, mode, db, release };
    } catch (error) {
      release();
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
  /** Acquire a shared read lease on an already-verified preparation without taking an exclusive write lock. */
  async acquireRead(
    recipe: PreparationRecipe,
    signal = new AbortController().signal,
    progress: (message: string) => void = () => {},
  ): Promise<PreparedLease | undefined> {
    const id = preparationIdentity(recipe);
    const directory = this.directory(id);
    const receiptPath = join(directory, "receipt.json");
    if (!(await Bun.file(receiptPath).exists())) return undefined;
    const lease = await this.lock(id, "shared", signal, true, progress);
    const path = join(lease.directory, "artifact");
    try {
      if (!(await Bun.file(receiptPath).exists())) {
        lease.release();
        return undefined;
      }
      const receipt = validateReceipt(await Bun.file(receiptPath).json(), id);
      const actualHash = await fileHash(
        path,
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
        signal,
      );
      if ((await stat(path)).size !== receipt.bytes || actualHash !== receipt.sha256)
        throw new Error(
          `Shared preparation ${id} changed on disk; remove this derived entry before retrying`,
        );
      progress(
        `Reusing shared ${recipe.stage} (${formatByteSize(receipt.bytes)})`,
      );
      return {
        path,
        receipt,
        reused: true,
        lease: "shared",
        release: lease.release,
      };
    } catch (error) {
      lease.release();
      throw error;
    }
  }
  async acquire(
    recipe: PreparationRecipe,
    build: (path: string, work: string, signal: AbortSignal) => Promise<void>,
    signal = new AbortController().signal,
    progress: (message: string) => void = () => {},
  ): Promise<PreparedLease> {
    const id = preparationIdentity(recipe);
    // Fast path: if the immutable receipt already exists, take a shared read lease immediately.
    const existing = await this.acquireRead(recipe, signal, progress);
    if (existing) return existing;

    const lease = await this.lock(id, "exclusive", signal, true, progress);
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
        // Another builder finished while we waited; downgrade to a shared read lease.
        lease.release();
        const shared = await this.acquireRead(recipe, signal, progress);
        if (shared) return shared;
        return this.acquire(recipe, build, signal, progress);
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
      // Downgrade from exclusive write lease to shared read lease once immutable receipt is durable,
      // so concurrent consumers can immediately read while eviction remains blocked.
      lease.release();
      const readLease = await this.lock(id, "shared", signal, true, progress);
      if (!(await Bun.file(receiptPath).exists())) {
        readLease.release();
        return this.acquire(recipe, build, signal, progress);
      }
      return {
        path,
        receipt,
        reused: false,
        lease: "shared",
        release: readLease.release,
      };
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
      "exclusive",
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
  /** Non-blocking probe checking whether another process currently holds a shared or exclusive lease on `id`. */
  private async isEntryLocked(id: string): Promise<boolean> {
    const dbPath = join(this.directory(id), "lease.sqlite");
    if (!(await Bun.file(dbPath).exists())) return false;
    const db = new Database(dbPath);
    try {
      db.run("PRAGMA busy_timeout=0;");
      db.run("BEGIN EXCLUSIVE");
      db.run("ROLLBACK");
      return false;
    } catch (error) {
      try {
        db.run("ROLLBACK");
      } catch {}
      return /locked|busy/i.test(String(error));
    } finally {
      db.close();
    }
  }
  /** Inspect `.osm-preparation` scratch entries, distinguishing active/protected vs prunable bytes. */
  async inspectScratch(
    options: { keepIds?: ReadonlySet<string> } = {},
  ): Promise<ScratchStoreInspection> {
    const names = await readdir(this.root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    const entries: ScratchStoreEntrySummary[] = [];
    let totalBytes = 0;
    let prunableBytes = 0;
    let protectedBytes = 0;

    for (const id of names.sort().filter((name) => digest.test(name))) {
      const dir = this.directory(id);
      const bytes = await directorySizeBytes(dir, LEASE_FILES);
      if (bytes === 0) continue;
      const locked = await this.isEntryLocked(id);
      const isProtected = locked || Boolean(options.keepIds?.has(id));
      let stage: string | undefined;
      let createdAt: string | undefined;
      try {
        const receipt = await Bun.file(join(dir, "receipt.json")).json();
        if (typeof receipt?.recipe?.stage === "string") {
          stage = receipt.recipe.stage;
        }
        if (typeof receipt?.createdAt === "string") {
          createdAt = receipt.createdAt;
        }
      } catch {
        /* Unfinished/work-only entry has no receipt.json yet. */
      }
      entries.push({
        id,
        ...(stage ? { stage } : {}),
        bytes,
        locked,
        protected: isProtected,
        ...(createdAt ? { createdAt } : {}),
      });
      totalBytes += bytes;
      if (isProtected) protectedBytes += bytes;
      else prunableBytes += bytes;
    }

    return {
      root: this.root,
      totalBytes,
      prunableBytes,
      protectedBytes,
      entries,
    };
  }
  /** Safely prune unused `.osm-preparation` scratch entries while NEVER touching locked or protected entries. */
  async pruneUnused(
    options: { keepIds?: ReadonlySet<string> } = {},
  ): Promise<ScratchPruneResult> {
    const names = await readdir(this.root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    let prunedBytes = 0;
    let prunedEntries = 0;
    let skippedProtected = 0;

    for (const id of names.sort().filter((name) => digest.test(name))) {
      const dir = this.directory(id);
      const bytes = await directorySizeBytes(dir, LEASE_FILES);
      if (bytes === 0) continue;
      if (options.keepIds?.has(id)) {
        skippedProtected++;
        continue;
      }
      let lease: InternalLease | undefined;
      try {
        lease = await this.lock(
          id,
          "exclusive",
          new AbortController().signal,
          false,
          () => {},
        );
      } catch {
        // Actively held by a running build; never touch it.
        skippedProtected++;
        continue;
      }
      try {
        const currentBytes = await directorySizeBytes(
          lease.directory,
          LEASE_FILES,
        );
        for (const name of await readdir(lease.directory)) {
          if (LEASE_FILES.has(name)) continue;
          await rm(join(lease.directory, name), {
            force: true,
            recursive: true,
          });
        }
        if (currentBytes > 0) {
          prunedBytes += currentBytes;
          prunedEntries++;
        }
      } finally {
        lease.release();
      }
    }

    return { prunedBytes, prunedEntries, skippedProtected };
  }
}
