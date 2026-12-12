import { readFile } from "node:fs/promises";
import { join } from "node:path";

const MIB = 1024 * 1024;
const GIB = 1024 ** 3;

export interface MemorySnapshot {
  cgroupLimitBytes?: number;
  cgroupCurrentBytes?: number;
  cgroupAnonBytes?: number;
  cgroupShmemBytes?: number;
  cgroupFileBytes?: number;
  cgroupSwapBytes?: number;
  hostMemTotalBytes?: number;
  hostMemAvailableBytes?: number;
  hostSwapTotalBytes?: number;
  hostSwapFreeBytes?: number;
}

export interface MemoryPressureBreach {
  kind: "cgroup" | "host";
  usedBytes: number;
  limitBytes: number;
  message: string;
}

export interface MemoryGuardOptions {
  /** Fraction of cgroup MemoryHigh/MemoryMax anonymous working-set ceiling before aborting (default 0.85). */
  cgroupRatio?: number;
  /** Minimum headroom reserved below cgroup limit when limit > 1 GiB (default 512 MiB). */
  cgroupHeadroomBytes?: number;
  /** Minimum host MemAvailable before swap-exhaustion guard triggers (default 512 MiB). */
  hostMinAvailableBytes?: number;
  /** SwapFree threshold under which low MemAvailable triggers abort (default 256 MiB). */
  hostMinSwapFreeBytes?: number;
  /** Consecutive breached samples required before aborting (default 2). */
  consecutiveBreaches?: number;
  /** Poll interval in ms (default 2000). */
  intervalMs?: number;
  /** Optional custom snapshot reader for testing. */
  readSnapshot?: () => Promise<MemorySnapshot | null>;
}

function fmtGiB(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GiB`;
  return `${Math.round(bytes / MIB)} MiB`;
}

export function parseCgroupV2Path(procCgroupText: string): string | null {
  const match = /^0::([^\r\n]*)$/m.exec(procCgroupText);
  if (!match) return null;
  const rel = match[1]!.trim();
  if (!rel || rel.includes("\0") || rel.split("/").includes("..")) return null;
  return rel.startsWith("/") ? rel : `/${rel}`;
}

export function parseCgroupLimit(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "max") return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parseMemoryStat(text: string): {
  anon?: number;
  shmem?: number;
  file?: number;
} {
  const out: { anon?: number; shmem?: number; file?: number } = {};
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const val = Number(parts[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    if (parts[0] === "anon") out.anon = val;
    else if (parts[0] === "shmem") out.shmem = val;
    else if (parts[0] === "file") out.file = val;
  }
  return out;
}

export function parseProcMeminfo(text: string): {
  memTotal?: number;
  memAvailable?: number;
  swapTotal?: number;
  swapFree?: number;
} {
  const out: {
    memTotal?: number;
    memAvailable?: number;
    swapTotal?: number;
    swapFree?: number;
  } = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB$/i.exec(line.trim());
    if (!m) continue;
    const bytes = Number(m[2]) * 1024;
    if (!Number.isFinite(bytes)) continue;
    if (m[1] === "MemTotal") out.memTotal = bytes;
    else if (m[1] === "MemAvailable") out.memAvailable = bytes;
    else if (m[1] === "SwapTotal") out.swapTotal = bytes;
    else if (m[1] === "SwapFree") out.swapFree = bytes;
  }
  return out;
}

async function readTextOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

export async function readLinuxMemorySnapshot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemorySnapshot | null> {
  if (process.platform !== "linux") return null;

  const snapshot: MemorySnapshot = {};

  const meminfoRaw = await readTextOptional("/proc/meminfo");
  if (meminfoRaw) {
    const m = parseProcMeminfo(meminfoRaw);
    snapshot.hostMemTotalBytes = m.memTotal;
    snapshot.hostMemAvailableBytes = m.memAvailable;
    snapshot.hostSwapTotalBytes = m.swapTotal;
    snapshot.hostSwapFreeBytes = m.swapFree;
  }

  const procCgroup = await readTextOptional("/proc/self/cgroup");
  const cgroupRel = procCgroup ? parseCgroupV2Path(procCgroup) : null;
  if (cgroupRel) {
    const dir = join("/sys/fs/cgroup", cgroupRel);
    const [curRaw, highRaw, maxRaw, swapRaw, statRaw] = await Promise.all([
      readTextOptional(join(dir, "memory.current")),
      readTextOptional(join(dir, "memory.high")),
      readTextOptional(join(dir, "memory.max")),
      readTextOptional(join(dir, "memory.swap.current")),
      readTextOptional(join(dir, "memory.stat")),
    ]);
    if (curRaw) snapshot.cgroupCurrentBytes = parseCgroupLimit(curRaw);
    if (swapRaw) snapshot.cgroupSwapBytes = parseCgroupLimit(swapRaw) ?? 0;
    const high = highRaw ? parseCgroupLimit(highRaw) : undefined;
    const max = maxRaw ? parseCgroupLimit(maxRaw) : undefined;
    const limits = [high, max].filter(
      (v): v is number => typeof v === "number" && v > 0,
    );
    if (limits.length) snapshot.cgroupLimitBytes = Math.min(...limits);
    if (statRaw) {
      const st = parseMemoryStat(statRaw);
      snapshot.cgroupAnonBytes = st.anon;
      snapshot.cgroupShmemBytes = st.shmem;
      snapshot.cgroupFileBytes = st.file;
    }
  }

  const envLimit = env.ATLAS_BUILD_MEMORY_HIGH_BYTES
    ? parseCgroupLimit(env.ATLAS_BUILD_MEMORY_HIGH_BYTES)
    : undefined;
  if (envLimit) {
    snapshot.cgroupLimitBytes = snapshot.cgroupLimitBytes
      ? Math.min(snapshot.cgroupLimitBytes, envLimit)
      : envLimit;
  }

  return Object.keys(snapshot).length ? snapshot : null;
}

/**
 * Evaluate whether compiler memory usage threatens to stall the parent HTTP server
 * via Linux cgroup v2 `MemoryHigh` throttling or host-wide swap exhaustion.
 *
 * Uses non-reclaimable anonymous working set (`anon + shmem`) rather than raw
 * `memory.current` so clean PBF page cache never causes false aborts.
 */
export function evaluateMemoryPressure(
  snapshot: MemorySnapshot,
  options: MemoryGuardOptions = {},
): MemoryPressureBreach | null {
  const ratio = options.cgroupRatio ?? 0.85;
  const headroom = options.cgroupHeadroomBytes ?? 512 * MIB;
  const hostMinAvail = options.hostMinAvailableBytes ?? 512 * MIB;
  const hostMinSwapFree = options.hostMinSwapFreeBytes ?? 256 * MIB;

  if (snapshot.cgroupLimitBytes && snapshot.cgroupLimitBytes > 0) {
    const limit = snapshot.cgroupLimitBytes;
    const workingSet =
      snapshot.cgroupAnonBytes !== undefined
        ? snapshot.cgroupAnonBytes + (snapshot.cgroupShmemBytes ?? 0)
        : snapshot.cgroupCurrentBytes !== undefined &&
            snapshot.cgroupFileBytes !== undefined
          ? Math.max(0, snapshot.cgroupCurrentBytes - snapshot.cgroupFileBytes)
          : snapshot.cgroupCurrentBytes;
    const softCeiling =
      limit > GIB
        ? Math.min(limit * ratio, Math.max(0, limit - headroom))
        : limit * ratio;

    if (workingSet !== undefined && workingSet >= softCeiling) {
      return {
        kind: "cgroup",
        usedBytes: workingSet,
        limitBytes: limit,
        message: `Build paused by memory guard to protect live map serving: anonymous RAM reached ${fmtGiB(workingSet)} against the ${fmtGiB(limit)} cgroup memory limit. Compile large continent or planet PBFs on a higher-RAM host and sync the finished .atlas shard.`,
      };
    }
  }

  if (
    snapshot.hostMemAvailableBytes !== undefined &&
    snapshot.hostMemAvailableBytes < hostMinAvail
  ) {
    const swapExhausted =
      snapshot.hostSwapTotalBytes === 0 ||
      (snapshot.hostSwapFreeBytes !== undefined &&
        snapshot.hostSwapFreeBytes < hostMinSwapFree);
    if (swapExhausted) {
      return {
        kind: "host",
        usedBytes: snapshot.hostMemAvailableBytes,
        limitBytes: hostMinAvail,
        message: `Build paused by memory guard to protect live map serving: only ${fmtGiB(snapshot.hostMemAvailableBytes)} host RAM available with swap exhausted (memory limit). Compile large continent or planet PBFs on a higher-RAM host and sync the finished .atlas shard.`,
      };
    }
  }

  return null;
}

export interface BuildMemoryWatchdog {
  checkOnce(): Promise<MemoryPressureBreach | null>;
  start(): void;
  stop(): void;
}

export function createBuildMemoryWatchdog(
  onBreach: (error: Error, breach: MemoryPressureBreach) => void,
  options: MemoryGuardOptions = {},
): BuildMemoryWatchdog {
  const required = Math.max(1, options.consecutiveBreaches ?? 2);
  const intervalMs = options.intervalMs ?? 2000;
  const reader = options.readSnapshot ?? readLinuxMemorySnapshot;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let tripped = false;
  let streak = 0;

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const checkOnce = async (): Promise<MemoryPressureBreach | null> => {
    if (checking || tripped) return null;
    checking = true;
    try {
      const snap = await reader();
      if (!snap) {
        streak = 0;
        return null;
      }
      const breach = evaluateMemoryPressure(snap, options);
      if (!breach) {
        streak = 0;
        return null;
      }
      streak++;
      if (streak >= required) {
        tripped = true;
        stop();
        onBreach(new Error(breach.message), breach);
        return breach;
      }
      return null;
    } finally {
      checking = false;
    }
  };

  return {
    checkOnce,
    start() {
      if (timer || tripped) return;
      timer = setInterval(() => void checkOnce(), intervalMs);
    },
    stop,
  };
}
