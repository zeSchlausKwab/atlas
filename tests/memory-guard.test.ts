import { describe, expect, test } from "bun:test";
import {
  createBuildMemoryWatchdog,
  evaluateMemoryPressure,
  parseCgroupLimit,
  parseCgroupV2Path,
  parseMemoryStat,
  parseProcMeminfo,
  type MemorySnapshot,
} from "../apps/server/memory-guard";
import { retryableFailure } from "../apps/server/preparation-recovery";

const MIB = 1024 * 1024;
const GIB = 1024 ** 3;

describe("compiler memory guard", () => {
  test("parses Linux cgroup v2 path, limits, memory.stat, and /proc/meminfo", () => {
    expect(
      parseCgroupV2Path("0::/system.slice/atlas.service\n"),
    ).toBe("/system.slice/atlas.service");
    expect(parseCgroupV2Path("0::/../escape\n")).toBeNull();
    expect(parseCgroupLimit("6442450944\n")).toBe(6442450944);
    expect(parseCgroupLimit("max\n")).toBeUndefined();

    const stat = parseMemoryStat(
      "anon 3267924000\nfile 2400000000\nshmem 123456\nslab 99999\n",
    );
    expect(stat.anon).toBe(3267924000);
    expect(stat.file).toBe(2400000000);
    expect(stat.shmem).toBe(123456);

    const meminfo = parseProcMeminfo(
      [
        "MemTotal:       11534336 kB",
        "MemFree:          147456 kB",
        "MemAvailable:     400000 kB",
        "SwapTotal:       4194304 kB",
        "SwapFree:             80 kB",
      ].join("\n"),
    );
    expect(meminfo.memTotal).toBe(11534336 * 1024);
    expect(meminfo.memAvailable).toBe(400000 * 1024);
    expect(meminfo.swapTotal).toBe(4194304 * 1024);
    expect(meminfo.swapFree).toBe(80 * 1024);
  });

  test("ignores clean page cache and only triggers when anonymous RAM approaches cgroup MemoryHigh", () => {
    // 6 GiB MemoryHigh, 5.8 GiB total memory.current, but 3.0 GiB is reclaimable PBF file cache -> safe
    const pageCacheHeavy: MemorySnapshot = {
      cgroupLimitBytes: 6 * GIB,
      cgroupCurrentBytes: Math.round(5.8 * GIB),
      cgroupAnonBytes: Math.round(2.8 * GIB),
      cgroupShmemBytes: 0,
      cgroupFileBytes: 3 * GIB,
    };
    expect(evaluateMemoryPressure(pageCacheHeavy)).toBeNull();

    // Earthly VPS failure reproduction: 6 GiB MemoryHigh, 5.2 GiB anon RSS -> proactive abort BEFORE Dsl stall!
    const anonOverload: MemorySnapshot = {
      cgroupLimitBytes: 6 * GIB,
      cgroupCurrentBytes: Math.round(5.9 * GIB),
      cgroupAnonBytes: Math.round(5.2 * GIB),
      cgroupShmemBytes: 0,
      cgroupFileBytes: Math.round(0.7 * GIB),
    };
    const breach = evaluateMemoryPressure(anonOverload);
    expect(breach).not.toBeNull();
    expect(breach!.kind).toBe("cgroup");
    expect(breach!.message).toContain("memory guard");
    expect(breach!.message).toContain("cgroup memory limit");
    // Must NOT be auto-retried by preparation-recovery!
    expect(retryableFailure(breach!.message)).toBe(false);
  });

  test("triggers host guard only when both MemAvailable and SwapFree are exhausted", () => {
    const lowMemWithSwapFree: MemorySnapshot = {
      hostMemAvailableBytes: 350 * MIB,
      hostSwapTotalBytes: 4 * GIB,
      hostSwapFreeBytes: 2 * GIB,
    };
    expect(evaluateMemoryPressure(lowMemWithSwapFree)).toBeNull();

    const swapExhausted: MemorySnapshot = {
      hostMemAvailableBytes: 350 * MIB,
      hostSwapTotalBytes: 4 * GIB,
      hostSwapFreeBytes: 64 * MIB,
    };
    const breach = evaluateMemoryPressure(swapExhausted);
    expect(breach).not.toBeNull();
    expect(breach!.kind).toBe("host");
    expect(retryableFailure(breach!.message)).toBe(false);
  });

  test("watchdog requires consecutive breached samples before aborting", async () => {
    const samples: Array<MemorySnapshot | null> = [
      { cgroupLimitBytes: 6 * GIB, cgroupAnonBytes: Math.round(5.3 * GIB) },
      { cgroupLimitBytes: 6 * GIB, cgroupAnonBytes: Math.round(3.1 * GIB) }, // transient recovered
      { cgroupLimitBytes: 6 * GIB, cgroupAnonBytes: Math.round(5.4 * GIB) },
      { cgroupLimitBytes: 6 * GIB, cgroupAnonBytes: Math.round(5.5 * GIB) }, // 2nd consecutive breach -> trip!
      { cgroupLimitBytes: 6 * GIB, cgroupAnonBytes: Math.round(5.6 * GIB) }, // already tripped -> ignored
    ];
    let idx = 0;
    const errors: Error[] = [];
    const watchdog = createBuildMemoryWatchdog(
      (err) => errors.push(err),
      {
        consecutiveBreaches: 2,
        readSnapshot: async () => samples[idx++] ?? null,
      },
    );

    expect(await watchdog.checkOnce()).toBeNull();
    expect(await watchdog.checkOnce()).toBeNull();
    expect(await watchdog.checkOnce()).toBeNull();
    const tripped = await watchdog.checkOnce();
    expect(tripped).not.toBeNull();
    expect(errors).toHaveLength(1);
    expect(await watchdog.checkOnce()).toBeNull();
    expect(errors).toHaveLength(1);
  });
});
