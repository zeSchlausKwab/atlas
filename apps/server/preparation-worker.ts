import { buildWorldOverview } from "../../packages/provisioning/src/world-overview";
import {
  initializeWorkspace,
  checkWorkspace,
  removeWorkspace,
  type BuildWorkspace,
} from "../../packages/provisioning/src/work-storage";
import { publishPrepared } from "../../packages/provisioning/src/publish-prepared";
import { packComposition } from "../../packages/provisioning/src/composition";
import type { OceanBasemapPlan } from "../../packages/provisioning/src/batch-shards";
import { buildOceanBasemap } from "../../packages/cli/src/ocean-basemap";
import type { CompositionExport } from "./preparations";
import { importArchive, type ArchiveImport } from "./archive-import";
import {
  amendRasters,
  type RasterAmendment,
} from "../../packages/provisioning/src/raster-amend";
import { importImage } from "../../packages/raster/src/image-import";
import type { ImageImport } from "../../packages/raster/src/image-plan";
import { buildCapabilities } from "../../packages/provisioning/src/build-capabilities";
import {
  composeCapabilities,
  type CapabilityChange,
} from "../../packages/provisioning/src/compose-capabilities";
import { familySelection } from "../../packages/provisioning/src/families";
import { downloadPbf } from "../../packages/provisioning/src/download";
import { stat } from "node:fs/promises";
import { createBuildMemoryWatchdog } from "./memory-guard";
import { readStorage } from "./storage";
import { DISK_RESERVE } from "../../packages/provisioning/src/capacity";
import {
  amendRouting,
  type RoutingAmendment,
} from "../../packages/provisioning/src/amend";
import {
  importCachedPbf,
  usesPartitionedCachedBuild,
  type VerifiedBuildSource,
} from "../../packages/provisioning/src/cached-build";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PackageSource } from "./package-source";
import { AtlasReader } from "../../packages/format/src/reader";
import { preparePackage } from "../../packages/provisioning/src/prepare";
import { importPbf } from "../../packages/provisioning/src/import-pbf";
import { ProgressRate } from "../../packages/provisioning/src/compiler-progress";
import type { PbfPlan } from "../../packages/provisioning/src/global-source";
import type {
  PackageSelection,
  PreparationProgress,
} from "../../packages/provisioning/src/selection";

const abort = new AbortController();
let started = false;
process.on("disconnect", () => abort.abort());
process.on("SIGTERM", () => abort.abort());

process.on(
  "message",
  async (data: {
    type: string;
    workspace?: BuildWorkspace;
    source: string;
    output: string;
    selection: PackageSelection;
    naturalEarth?: boolean;
    oceanBasemap?: OceanBasemapPlan & {
      oceanZipPath: string;
      oceanSource: { url: string; sha256: string; bytes: number };
    };
    autoPruneScratch?: boolean;
    sourcePlan?: PbfPlan;
    cachedSource?: VerifiedBuildSource;
    imageImport?: ImageImport;
    archiveImport?: ArchiveImport;
    compositionExport?: { request: CompositionExport; paths: string[] };
    rasterAmendment?: {
      request: RasterAmendment;
      target: string;
      sources: Record<string, string>;
    };
    amendment?: { request: RoutingAmendment; target: string };
    capabilityChange?: {
      request: CapabilityChange;
      target: string;
      source?: VerifiedBuildSource;
      donor?: string;
      download?: PbfPlan;
      cache: string;
      rebuild: string[];
    };
  }) => {
    if (data.type === "cancel") {
      abort.abort();
      return;
    }
    if (data.type !== "start" || started) return;
    started = true;
    const { output } = data,
      work = data.workspace?.work ?? output.replace(/\.atlas$/, ".work");
    let targetFile: PackageSource | undefined;
    let file: PackageSource | undefined,
      result: PackageSource | undefined,
      final: Record<string, unknown>;
    let last = 0,
      lastPhase = "",
      lastStage = "";
    let stageStartMs = performance.now();
    // Shorter warmup (1s) for fast stages (downloads, imagery, archive import, amendments)
    // while keeping native compiler ETA untouched when already provided.
    const rate = new ProgressRate(1);
    const enrich = (p: PreparationProgress): PreparationProgress => {
      const stageKey = `${p.phase}:${p.stage ?? ""}`;
      if (p.phase !== lastPhase || (p.stage ?? "") !== lastStage) {
        stageStartMs = performance.now();
      }
      const elapsedSeconds =
        p.elapsedSeconds ?? (performance.now() - stageStartMs) / 1000;
      const stagePercent =
        p.stagePercent ??
        (p.total > 0
          ? Math.min(100, Math.max(0, (100 * p.completed) / p.total))
          : undefined);
      let etaSeconds = p.etaSeconds;
      if (etaSeconds === undefined && p.total > 0 && p.completed > 0) {
        if (p.completed >= p.total) {
          etaSeconds = 0;
        } else {
          const estimated = rate.estimate(stageKey, p.completed, p.total);
          if (estimated !== undefined) {
            etaSeconds = estimated;
          } else if (elapsedSeconds >= 1) {
            etaSeconds = Math.max(
              0,
              (elapsedSeconds / p.completed) * (p.total - p.completed),
            );
          }
        }
      }
      return {
        ...p,
        stage: p.stage ?? p.phase,
        stagePercent,
        elapsedSeconds,
        ...(etaSeconds !== undefined && Number.isFinite(etaSeconds)
          ? { etaSeconds }
          : {}),
      };
    };
    const report = (raw: PreparationProgress) => {
      const p = enrich(raw);
      const stageChanged =
        p.phase !== lastPhase || (p.stage ?? "") !== lastStage;
      if (
        performance.now() - last > 150 ||
        stageChanged ||
        (p.total > 0 && p.completed === p.total)
      ) {
        if (process.connected)
          process.send?.({ type: "progress", progress: p });
        last = performance.now();
        lastPhase = p.phase;
        lastStage = p.stage ?? "";
      }
    };
    let guardError: Error | undefined,
      checkingDisk = false;
    const checkDisk = async () => {
      if (checkingDisk || abort.signal.aborted) return;
      checkingDisk = true;
      try {
        if (data.workspace)
          await checkWorkspace(data.workspace, undefined, dirname(output));
        const storage = await readStorage(dirname(output));
        if (storage.availableBytes < DISK_RESERVE)
          throw new Error(
            `Preparation stopped to preserve ${DISK_RESERVE / 1024 ** 3} GiB free. Source files and reusable checkpoints are retained.`,
          );
      } catch (e) {
        guardError ??= e instanceof Error ? e : new Error(String(e));
        abort.abort(guardError);
      } finally {
        checkingDisk = false;
      }
    };
    const diskTimer = setInterval(() => void checkDisk(), 1000);
    // Guard heavy PBF/compiler builds from pushing a shared systemd cgroup past MemoryHigh
    // and stalling the live HTTP server. Archive imports & small exports skip this guard.
    const isCompilerBuild = Boolean(
      data.cachedSource ||
        data.sourcePlan ||
        data.capabilityChange ||
        data.amendment,
    );
    const memoryWatchdog = isCompilerBuild
      ? createBuildMemoryWatchdog((err) => {
          if (abort.signal.aborted) return;
          guardError ??= err;
          abort.abort(err);
        })
      : undefined;
    memoryWatchdog?.start();
    try {
      if (data.workspace) {
        await initializeWorkspace(data.workspace, dirname(output));
        process.env.TMPDIR = work;
        process.env.SQLITE_TMPDIR = work;
      }
      await checkDisk();
      abort.signal.throwIfAborted();
      if (data.naturalEarth) {
        await buildWorldOverview(
          join(dirname(output), ".natural-earth"),
          output,
          data.selection.name,
          abort.signal,
          report,
        );
      } else if (data.oceanBasemap) {
        const ob = data.oceanBasemap;
        const startedMs = performance.now();
        let stepCount = 0;
        report({
          phase: "extracting",
          stage: "ocean-clip",
          message: `Starting Ocean & Coastlines build (z${ob.minZoom}–${ob.maxZoom})…`,
          completed: 0,
          total: 0,
          unit: "stages",
          readBytes: ob.oceanSource.bytes,
          writtenBytes: 0,
        });
        const built = await buildOceanBasemap({
          oceanZipPath: ob.oceanZipPath,
          oceanSource: ob.oceanSource,
          outputPath: output,
          workDir: work,
          name: data.selection.name,
          bounds: ob.bounds,
          minZoom: ob.minZoom,
          maxZoom: ob.maxZoom,
          signal: abort.signal,
          progress: (message: string) => {
            stepCount++;
            const lower = message.toLowerCase();
            const phase: PreparationProgress["phase"] =
              /pack|tpk1|writing|final|assembl/.test(lower)
                ? "packing"
                : /verif/.test(lower)
                  ? "verifying"
                  : /clip|extract|chunk/.test(lower)
                    ? "extracting"
                    : "compiling";
            const stage =
              phase === "packing"
                ? "ocean-pack"
                : phase === "verifying"
                  ? "verify-archive"
                  : phase === "extracting"
                    ? "ocean-clip"
                    : "ocean-tiles";
            const frac = message.match(/\b(\d+)\s*\/\s*(\d+)\b/);
            const completed = frac ? Number(frac[1]) : stepCount;
            const total = frac ? Number(frac[2]) : 0;
            report({
              phase,
              stage,
              message,
              completed,
              total,
              unit: frac ? "cells" : "stages",
              readBytes: ob.oceanSource.bytes,
              writtenBytes: Bun.file(output).size || 0,
              elapsedSeconds: (performance.now() - startedMs) / 1000,
            });
          },
        });
        report({
          phase: "packing",
          stage: "ocean-pack",
          message: `Built ${built.coastalTiles.toLocaleString()} coastal tiles, ${built.solidLeaves.toLocaleString()} solid ocean leaves (${built.packedBlocks.toLocaleString()} packed blocks)`,
          completed: 1,
          total: 1,
          unit: "stages",
          readBytes: ob.oceanSource.bytes,
          writtenBytes: built.bytes,
          elapsedSeconds: (performance.now() - startedMs) / 1000,
        });
      } else if (data.compositionExport) {
        const files: PackageSource[] = [],
          readers: AtlasReader[] = [];
        try {
          for (const [i, path] of data.compositionExport.paths.entries()) {
            report({
              phase: "verifying",
              stage: "opening-members",
              message: `Opening member ${i + 1} of ${data.compositionExport.paths.length}`,
              completed: i,
              total: data.compositionExport.paths.length,
              unit: "stages",
              readBytes: 0,
              writtenBytes: 0,
            });
            const f = await PackageSource.open(path);
            files.push(f);
            const reader = await new AtlasReader(f).open();
            readers.push(reader);
            if (
              reader.index.manifest.snapshot !==
              data.compositionExport.request.inputs[i]!.snapshot
            )
              throw new Error("Composition source snapshot changed");
          }
          await packComposition(
            readers,
            data.selection.name,
            output,
            data.selection.maxBytes,
            abort.signal,
            report,
          );
        } finally {
          readers.forEach((r) => r.dispose());
          await Promise.all(files.map((f) => f.close()));
        }
      } else if (data.archiveImport) {
        await importArchive(
          join(work, `input.${data.archiveImport.format}`),
          output,
          data.archiveImport,
          abort.signal,
          report,
        );
      } else if (data.rasterAmendment) {
        const a = data.rasterAmendment,
          files: PackageSource[] = [],
          readers: AtlasReader[] = [];
        const read = async (path: string) => {
          const f = await PackageSource.open(path);
          files.push(f);
          const r = await new AtlasReader(f).open();
          readers.push(r);
          return r;
        };
        try {
          report({
            phase: "planning",
            stage: "amend-plan",
            message: "Reading target and imagery sources…",
            completed: 0,
            total: Object.keys(a.sources).length + 1,
            unit: "stages",
            readBytes: 0,
            writtenBytes: 0,
          });
          const target = await read(a.target),
            sources = new Map<string, AtlasReader>();
          for (const [id, path] of Object.entries(a.sources))
            sources.set(id, await read(path));
          await amendRasters(
            target,
            sources,
            a.request,
            output,
            abort.signal,
            report,
            async () => {
              await checkDisk();
              abort.signal.throwIfAborted();
            },
          );
        } finally {
          readers.forEach((r) => r.dispose());
          await Promise.all(files.map((f) => f.close()));
        }
      } else if (data.imageImport) {
        await importImage(data.imageImport, work, output, abort.signal, report);
      } else if (data.capabilityChange) {
        const change = data.capabilityChange;
        targetFile = await PackageSource.open(change.target);
        const target = await new AtlasReader(targetFile).open();
        let addition: AtlasReader | undefined;
        try {
          let additionPath: string | undefined;
          if (change.rebuild.length) {
            let source = change.source;
            if (change.download) {
              const downloaded = await downloadPbf(
                change.download,
                join(change.cache, "regional"),
                abort.signal,
                (completed, cached) =>
                  report({
                    phase: "downloading",
                    stage: "download-pbf",
                    message: `${cached ? "Reusing" : "Downloading"} pinned ${change.download!.region.name} PBF`,
                    completed,
                    total: change.download!.bytes,
                    unit: "bytes",
                    readBytes: completed,
                    writtenBytes: 0,
                  }),
              );
              if (downloaded.receipt.sha256 !== change.request.sourceSnapshot)
                throw new Error(
                  "Downloaded PBF does not match the original source snapshot",
                );
              source = {
                id: change.request.sourceId!,
                kind: "regional",
                name: change.download.region.name,
                url: downloaded.receipt.url,
                bytes: downloaded.receipt.bytes,
                sha256: downloaded.receipt.sha256,
                path: downloaded.path,
                mtimeMs: (await stat(downloaded.path)).mtimeMs,
                etag: downloaded.receipt.etag ?? "",
                md5: "",
                lastModified: downloaded.receipt.lastModified,
                inspectedAt: downloaded.receipt.fetchedAt,
              };
            }
            if (source)
              additionPath = await buildCapabilities(
                source,
                target.index.manifest,
                change.request,
                change.rebuild,
                work,
                abort.signal,
                report,
              );
            else if (change.donor) {
              file = await PackageSource.open(change.donor);
              const donor = await new AtlasReader(file).open();
              try {
                if (
                  donor.index.manifest.snapshot !==
                  change.request.sourceSnapshot
                )
                  throw new Error("Donor snapshot changed");
                const s = familySelection(
                  target.index.manifest,
                  change.rebuild,
                  change.request.name,
                  change.request.maxBytes,
                  change.request.paddingCells,
                );
                s.snapshot = donor.index.manifest.snapshot;
                // Grouped families only import categories actually retained in this donor.
                s.featureKinds = s.featureKinds.filter((k) =>
                  donor.index.manifest.featureKinds?.includes(k),
                );
                additionPath = output + ".addition.atlas";
                await preparePackage(
                  donor,
                  s,
                  additionPath,
                  abort.signal,
                  report,
                );
              } finally {
                donor.dispose();
                await file.close();
                file = undefined;
              }
            } else throw new Error("Missing amendment source");
            file = await PackageSource.open(additionPath!);
            addition = await new AtlasReader(file).open();
          }
          await composeCapabilities(
            target,
            addition,
            change.request,
            change.rebuild,
            output,
            abort.signal,
            report,
            async () => {
              const storage = await readStorage(dirname(output));
              if (storage.availableBytes < DISK_RESERVE)
                throw new Error(
                  "Amendment stopped at the free-space reserve. Original files and checkpoints are retained.",
                );
            },
          );
        } finally {
          target.dispose();
          addition?.dispose();
          await file?.close();
          file = undefined;
          await rm(output + ".addition.atlas", { force: true });
        }
      } else if (data.amendment) {
        file = await PackageSource.open(data.source);
        targetFile = await PackageSource.open(data.amendment.target);
        const target = await new AtlasReader(targetFile).open(),
          source = await new AtlasReader(file).open();
        try {
          await amendRouting(
            target,
            source,
            data.amendment.request,
            output,
            abort.signal,
            report,
            async () => {
              const storage = await readStorage(dirname(output));
              if (storage.availableBytes < DISK_RESERVE)
                throw new Error(
                  "Amendment stopped to preserve server free space. Original files are unchanged; free space and queue again.",
                );
            },
          );
        } finally {
          target.dispose();
          source.dispose();
        }
      } else {
        const source = data.cachedSource
          ? await importCachedPbf(
              data.cachedSource,
              data.selection,
              work,
              abort.signal,
              report,
              data.workspace?.artifacts,
            )
          : data.sourcePlan
            ? await importPbf(
                data.sourcePlan,
                data.selection,
                join(dirname(output), "../sources/regional"),
                work,
                abort.signal,
                report,
              )
            : data.source;
        if (
          (data.cachedSource ||
            (data.sourcePlan &&
              (data.selection.aiScene ||
                process.env.ATLAS_PREPARATION_STORE !== "off"))) &&
          (await usesPartitionedCachedBuild(
            data.selection,
            work,
            data.workspace?.artifacts,
          ))
        ) {
          abort.signal.throwIfAborted();
          await publishPrepared(
            source,
            output,
            abort.signal,
            (completed, total) =>
              report({
                phase: "verifying",
                stage: "publish-prepared",
                message:
                  "Copying and verifying the finished map on the map disk",
                completed,
                total,
                unit: "bytes",
                readBytes: completed,
                writtenBytes: completed,
              }),
          );
        } else {
          file = await PackageSource.open(source);
          abort.signal.throwIfAborted();
          const reader = await new AtlasReader(file).open();
          const selection =
            data.sourcePlan || data.cachedSource
              ? { ...data.selection, snapshot: reader.index.manifest.snapshot }
              : data.selection;
          const prepared = await preparePackage(
            reader,
            selection,
            output,
            abort.signal,
            report,
          );
          report({
            phase: "verifying",
            stage: "finalizing",
            message: "Verifying the finalized v3 package footer…",
            completed: 0,
            total: 1,
            unit: "stages",
            readBytes: reader.bytesRead,
            writtenBytes: prepared.size,
          });
        }
      }
      report({
        phase: "verifying",
        stage: "verify-archive",
        message: "Verifying finished archive header and manifest…",
        completed: 0,
        total: 1,
        unit: "stages",
        readBytes: 0,
        writtenBytes: Bun.file(output).size,
      });
      result = await PackageSource.open(output);
      const verified = await new AtlasReader(result).open();
      abort.signal.throwIfAborted();
      report({
        phase: "verifying",
        stage: "verify-archive",
        message: "Archive verified",
        completed: 1,
        total: 1,
        unit: "stages",
        readBytes: 0,
        writtenBytes: result.size,
      });
      final = {
        type: "ready",
        size: result.size,
        manifest: verified.index.manifest,
      };
    } catch (error) {
      for (const path of [
        output,
        output + ".part",
        output + ".payload.part",
        output + ".directory.part",
      ])
        await rm(path, { force: true }).catch(() => {});
      final = {
        type: abort.signal.aborted && !guardError ? "cancelled" : "failed",
        error: guardError
          ? guardError.message
          : abort.signal.aborted
            ? "Preparation cancelled."
            : String(error),
      };
    } finally {
      clearInterval(diskTimer);
      memoryWatchdog?.stop();
      await result?.close();
      await file?.close();
      await targetFile?.close();
      const keepOceanScratch =
        Boolean(data.oceanBasemap) &&
        data.autoPruneScratch === false &&
        final!.type === "ready";
      if (
        !keepOceanScratch &&
        ((!data.cachedSource &&
          !data.capabilityChange &&
          !data.imageImport &&
          !data.archiveImport) ||
          (final!.type === "ready" && !data.archiveImport))
      ) {
        if (data.workspace) {
          try {
            await removeWorkspace(data.workspace, dirname(output));
            await rm(work, { recursive: true, force: true });
          } catch (e) {
            console.error(
              "Finished map retained; working files could not be cleaned:",
              e,
            );
          }
        } else await rm(work, { recursive: true, force: true });
      }
    }
    // A large manifest can still be buffered when send() returns. Do not exit
    // until the IPC write completes, or the host can mistake success for failure.
    if (process.connected)
      await new Promise<void>((resolve, reject) => {
        process.send!(final, (error: Error | null) =>
          error ? reject(error) : resolve(),
        );
      });
    process.exit(0);
  },
);
