import {
  prepareWorldInput,
  usesWorldInput,
  WORLD_INPUT_FILTERS,
  prepareCompactWorldInput,
} from "./world-input";
import { worldProfile } from "./world-profile";
import { PreparationStore, type PreparedLease } from "./preparation-store";
import { preparedInput } from "./prepared-input";
import type { SourceInputScope } from "./prepared-source";
import { prepareOcean } from "./ocean-source";
import { BUILD_DISK_FLOOR, DISK_RESERVE, BUILD_STOP_MARGIN } from "./capacity";
import { mkdir, rename, rm, statfs } from "node:fs/promises";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BuildCheckpoints,
  cachedSourceDate,
  type VerifiedBuildSource,
} from "./cached-build";
import { compilePartitioned } from "../../cli/src/partitioned";
import { ensureNativeBinaries } from "./native-binary";
import { runCompiler } from "./process";
import type { PackageSelection, PreparationProgress } from "./selection";
import { compilerProgress } from "./compiler-progress";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export async function importPartitionedCached(
  source: VerifiedBuildSource,
  s: PackageSelection,
  work: string,
  bounds: [number, number, number, number],
  signal: AbortSignal,
  report: (p: PreparationProgress) => void,
  artifacts = work,
) {
  await mkdir(work, { recursive: true });
  await mkdir(artifacts, { recursive: true });
  const identity = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify({
        version: 1,
        source: source.sha256,
        selection: s,
        bounds,
      }),
    )
    .digest("hex");
  const cp = await new BuildCheckpoints(
      join(artifacts, "extraction"),
      identity,
    ).open(),
    name = "area.osm.pbf",
    partial = join(cp.directory, name) + ".part.osm.pbf";
  let area = join(cp.directory, name);
  const configuredStore = process.env.ATLAS_PREPARATION_STORE;
  const storeRoot =
    configuredStore === "off"
      ? undefined
      : resolve(configuredStore || join(dirname(work), ".osm-preparation"));
  if (
    storeRoot &&
    [work, artifacts].some((p) => {
      const child = relative(resolve(p), storeRoot);
      return (
        child === "" ||
        (child !== ".." && !child.startsWith("../") && !child.startsWith("/"))
      );
    })
  )
    throw new Error(
      "Shared preparation store must be outside individual job workspaces",
    );
  let sharedInput: PreparedLease | undefined;
  let inputScope: SourceInputScope = { kind: "regional-extract", bounds };
  const filteredWorld = source.kind === "planet" && usesWorldInput(s);
  const compact = worldProfile(s);
  if (compact && source.kind !== "planet")
    throw new Error(
      "Compact world preparation requires the verified planet source",
    );
  let completed = 0;
  let lastMeasured: Partial<PreparationProgress> | undefined;
  const progress = (
    message: string,
    phase: PreparationProgress["phase"] = "compiling",
  ) => {
    const measured = compilerProgress(message);
    if (measured && measured.stage === lastMeasured?.stage) {
      for (const key of [
        "checkpointAt",
        "stagingBytes",
        "indexBytes",
        "etaSeconds",
        "elapsedSeconds",
      ] as const)
        if (measured[key] === undefined && lastMeasured?.[key] !== undefined)
          (measured as any)[key] = lastMeasured[key];
    }
    lastMeasured = measured;
    report({
      phase,
      message,
      completed,
      total: 0,
      unit: "stages",
      readBytes: 0,
      writtenBytes: cp.savedBytes,
      ...measured,
    });
  };
  const abort = new AbortController();
  let failure: Error | undefined;
  const check = async () => {
    const disks = await Promise.all(
      [...new Set([work, artifacts])].map((p) => statfs(p)),
    );
    if (
      Math.min(...disks.map((fs) => fs.bavail * fs.bsize)) < BUILD_DISK_FLOOR
    ) {
      failure = new Error(
        `Preparation paused to preserve ${DISK_RESERVE / 1024 ** 3} GiB free plus a ${BUILD_STOP_MARGIN / 1024 ** 3} GiB stopping buffer. Free space and resume the saved stages.`,
      );
      abort.abort();
      throw failure;
    }
  };
  const timer = setInterval(() => void check().catch(() => {}), 2000);
  try {
    const ocean = await prepareOcean(
      s,
      join(artifacts, "ocean"),
      AbortSignal.any([signal, abort.signal]),
      progress,
    );
    progress("Verifying the saved extraction before reuse…", "verifying");
    const hashProgress = (done: number, total: number) =>
      report({
        phase: "verifying",
        message: "Verifying saved extraction checksum",
        completed: done,
        total,
        unit: "bytes",
        readBytes: done,
        writtenBytes: cp.savedBytes,
      });
    if (filteredWorld) {
      if (compact) {
        sharedInput = await prepareCompactWorldInput(
          source,
          new PreparationStore(
            storeRoot ?? join(work, "compact-input"),
            BUILD_DISK_FLOOR,
          ),
          compact,
          AbortSignal.any([signal, abort.signal]),
          (line) => progress(line, "extracting"),
          s.compactInputId,
        );
        area = sharedInput.path;
        inputScope = {
          kind: "filtered-world",
          filters: ["compact-world-v1"],
          worldProfile: compact,
        };
      } else {
        area = await prepareWorldInput(
          source,
          join(dirname(work), ".world-inputs"),
          AbortSignal.any([signal, abort.signal]),
          (line) => progress(line, "extracting"),
        );
        inputScope = {
          kind: "filtered-world",
          filters: [...WORLD_INPUT_FILTERS],
        };
      }
    } else if (!(await cp.reusable(name, hashProgress, signal))) {
      await check();
      if (storeRoot) {
        sharedInput = await preparedInput({
          store: new PreparationStore(storeRoot, BUILD_DISK_FLOOR),
          source,
          bounds,
          pin: join(work, "shared-input.json"),
          signal: AbortSignal.any([signal, abort.signal]),
          progress: (line) => progress(line, "extracting"),
        });
        area = sharedInput.path;
        inputScope = {
          kind: "regional-extract",
          bounds: sharedInput.receipt.recipe.parameters.bounds as typeof bounds,
        };
      } else {
        progress(
          "Extracting selected area from the verified local PBF (three passes)…",
          "extracting",
        );
        await runCompiler(
          [
            "osmium",
            "extract",
            "--input-format=pbf",
            source.path,
            `--bbox=${bounds.join(",")}`,
            "--strategy=smart",
            "-S",
            s.featureKinds.includes("boundaries")
              ? "types=multipolygon,restriction,boundary"
              : "types=multipolygon,restriction",
            "--set-bounds",
            "--overwrite",
            "--progress",
            "-o",
            partial,
          ],
          ROOT,
          AbortSignal.any([signal, abort.signal]),
          (line) => progress(line, "extracting"),
        );
        await runCompiler(
          ["osmium", "check-refs", partial],
          ROOT,
          signal,
          (line) => progress(line, "extracting"),
        );
        await rename(partial, area);
        await cp.complete(name);
      }
    }
    progress("Verified regional PBF is ready; compiling bounded stages…");
    await ensureNativeBinaries(
      ["source-store", "transport-partitioned", "display-tiles"],
      { signal, progress: (line) => progress(line) },
    );
    return await compilePartitioned({
      ocean,
      input: area,
      output: join(artifacts, "source.atlas"),
      artifacts: join(artifacts, "compiler"),
      work: join(work, "compiler"),
      preparationStore: storeRoot,
      inputScope,
      selection: s,
      signal: AbortSignal.any([signal, abort.signal]),
      reserveBytes: BUILD_DISK_FLOOR,
      progress: (message) => {
        if (message.startsWith("Saved")) completed++;
        progress(message);
      },
      source: {
        url: source.url,
        sha256: source.sha256,
        attribution: "© OpenStreetMap contributors · ODbL",
        inputs: [
          { url: source.url, bytes: source.bytes, sha256: source.sha256 },
        ],
        extraction: {
          bounds: inputScope.bounds ?? bounds,
          strategy: filteredWorld
            ? compact
              ? `compact-world-v1; selected OSM roots and geometry dependencies; early generalized source geometry; original OSM IDs and tags; input receipt ${sharedInput!.receipt.id}; input SHA-256 ${sharedInput!.receipt.sha256}; selector ${sharedInput!.receipt.recipe.implementation}`
              : "world-families-v1; osmium tags-filter with referenced geometry; original OSM identities; display/labels clipped to supported world extent"
            : sharedInput || s.featureKinds.includes("boundaries")
              ? "smart; types=multipolygon,restriction,boundary; partitioned-build-v1"
              : "smart; types=multipolygon,restriction; partitioned-build-v1",
          sourceDate: cachedSourceDate(source),
        },
      },
    });
  } catch (e) {
    throw failure ?? e;
  } finally {
    clearInterval(timer);
    sharedInput?.release();
    await rm(partial, { force: true });
  }
}
