import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BATCH_TEMPLATE_IDS,
  buildBatchPlan,
  oceanBoundsForScope,
} from "../packages/provisioning/src/batch-shards";
import {
  PREPARATION_PRESETS,
  preparationPreset,
} from "../packages/provisioning/src/presets";
import { validateSelectionScope } from "../packages/provisioning/src/selection";
import { WORLD_SOURCE } from "../packages/provisioning/src/global-source";
import {
  CONTINENT_IDS,
  z5CellsByContinent,
} from "../packages/provisioning/src/z5-land-mask";
import { adminAccess } from "../apps/server/admin-access";
import { Preparations, laneForJob } from "../apps/server/preparations";
import { buildProgressModel } from "../apps/host/src/host-build-progress";
import { summarizeMapProfile } from "../apps/host/src/host-maps";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const OCEAN_SHA = "e".repeat(64);
const PBF_SHA = "c".repeat(64);
const ORIGIN = "http://127.0.0.1:3100";

function sameOriginJson(pathname: string, body: unknown): Request {
  return new Request(`${ORIGIN}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
    },
    body: JSON.stringify(body),
  });
}

async function waitFor<T>(
  check: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

describe("world-ocean batch provisioning plan & presets", () => {
  test("BATCH_TEMPLATE_IDS and PREPARATION_PRESETS expose world-ocean cleanly", () => {
    expect(BATCH_TEMPLATE_IDS).toContain("world-ocean");

    expect(new Set(PREPARATION_PRESETS.map((p) => p.id)).size).toBe(
      PREPARATION_PRESETS.length,
    );
    const preset = preparationPreset("world-ocean");
    expect(preset).toBeDefined();
    expect(preset!.group).toBe("World");
    expect(preset!.world).toBe(true);
    expect(preset!.maxZoom).toBe(14);
    expect(preset!.fields).toContain("layer-water");
    expect(preset!.fields).toContain("ocean");
    expect(preset!.description).toMatch(/water-polygons-split-4326\.zip/i);
  });

  test("buildBatchPlan expands world-ocean for world and all scopes without requiring a PBF snapshot", () => {
    for (const scope of ["world", "all"] as const) {
      const plan = buildBatchPlan({
        template: "world-ocean",
        scope,
        ocean: { sha256: OCEAN_SHA },
      });

      expect(plan.template).toBe("world-ocean");
      expect(plan.scope).toBe("world");
      expect(plan.autoPruneScratch).toBe(true);
      expect(plan.autoUpdateManifest).toBe(false);
      expect(plan.manifestCollection).toBe("world-ocean");
      expect(plan.skippedShards).toEqual([]);
      expect(plan.items).toHaveLength(1);
      expect(plan.estimatedTotalBytes).toBeGreaterThanOrEqual(
        Math.round(1.15 * GIB),
      );
      expect(plan.estimatedTotalBytes).toBeLessThanOrEqual(
        Math.round(1.25 * GIB),
      );

      const item = plan.items[0]!;
      expect(item.name).toBe("Global Ocean & Coastlines (z0–14)");
      expect(item.shard).toBeUndefined();
      expect(item.naturalEarth).toBeUndefined();
      expect(item.oceanBasemap).toEqual({
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        oceanSha256: OCEAN_SHA,
      });
      expect(item.selection.snapshot).toBe(OCEAN_SHA);
      expect(item.selection.ocean).toEqual({ sha256: OCEAN_SHA });
      expect(item.selection.layers).toEqual(["water"]);
      expect(item.selection.minZoom).toBe(0);
      expect(item.selection.maxZoom).toBe(14);
      expect(item.selection.profiles).toEqual([]);
      expect(item.selection.search).toBe(false);
      expect(item.selection.reverse).toBe(false);
      expect(item.selection.paddingCells).toBe(0);

      expect(() =>
        validateSelectionScope(item.selection, {
          ...WORLD_SOURCE,
          snapshot: OCEAN_SHA,
        }),
      ).not.toThrow();
    }

    // Also works when neither snapshot nor ocean is passed (plan-only preview)
    const minimal = buildBatchPlan({
      template: "world-ocean",
      scope: "world",
    });
    expect(minimal.items[0]!.oceanBasemap?.oceanSha256).toBe("0".repeat(64));
  });

  test("buildBatchPlan expands world-ocean for europe, emea, and every continent ID covering all continent z5 cells", () => {
    const euPlan = buildBatchPlan({
      template: "world-ocean",
      scope: "europe",
      ocean: { sha256: OCEAN_SHA },
    });
    expect(euPlan.scope).toBe("europe");
    expect(euPlan.manifestCollection).toBe("europe-ocean");
    expect(euPlan.items).toHaveLength(1);
    expect(euPlan.items[0]!.name).toBe("Europe Ocean & Coastlines (z0–14)");
    expect(euPlan.estimatedTotalBytes).toBe(250 * MIB);

    const euBounds = euPlan.items[0]!.oceanBasemap!.bounds;
    // Covers core Europe [-12, 34, 46, 72] AND every European z5 land cell
    expect(euBounds[0]).toBeLessThanOrEqual(-12);
    expect(euBounds[1]).toBeLessThanOrEqual(34);
    expect(euBounds[2]).toBeGreaterThanOrEqual(46);
    expect(euBounds[3]).toBeGreaterThanOrEqual(72);
    for (const cell of z5CellsByContinent("europe")) {
      expect(euBounds[0]).toBeLessThanOrEqual(cell.bounds[0] + 1e-6);
      expect(euBounds[1]).toBeLessThanOrEqual(cell.bounds[1] + 1e-6);
      expect(euBounds[2]).toBeGreaterThanOrEqual(cell.bounds[2] - 1e-6);
      expect(euBounds[3]).toBeGreaterThanOrEqual(cell.bounds[3] - 1e-6);
    }

    // All continents + emea produce valid bounded selections
    for (const scope of [...CONTINENT_IDS, "emea" as const]) {
      const plan = buildBatchPlan({
        template: "world-ocean",
        scope,
        ocean: { sha256: OCEAN_SHA },
      });
      const item = plan.items[0]!;
      expect(plan.scope).toBe(scope);
      expect(plan.manifestCollection).toBe(`${scope}-ocean`);
      const [w, s, e, n] = item.oceanBasemap!.bounds;
      expect(w).toBeGreaterThanOrEqual(-180);
      expect(e).toBeLessThanOrEqual(180);
      expect(w).toBeLessThan(e);
      expect(s).toBeGreaterThanOrEqual(-85);
      expect(n).toBeLessThanOrEqual(85);
      expect(s).toBeLessThan(n);
      expect(() =>
        validateSelectionScope(item.selection, {
          ...WORLD_SOURCE,
          snapshot: OCEAN_SHA,
        }),
      ).not.toThrow();
    }

    // EMEA bounds strictly contain both Europe and Africa bounds
    const emea = oceanBoundsForScope("emea");
    const africa = oceanBoundsForScope("africa");
    expect(emea[0]).toBeLessThanOrEqual(euBounds[0]);
    expect(emea[1]).toBeLessThanOrEqual(africa[1]);
    expect(emea[2]).toBeGreaterThanOrEqual(Math.max(euBounds[2], africa[2]));
    expect(emea[3]).toBeGreaterThanOrEqual(euBounds[3]);
  });

  test("buildBatchPlan expands world-ocean for custom polygon and shard bounds and validates invalid inputs", () => {
    // Unclosed 4-point polygon
    const medPlan = buildBatchPlan({
      template: "world-ocean",
      scope: "custom",
      polygon: [
        [-6, 35],
        [36, 35],
        [36, 46],
        [-6, 46],
      ],
      name: "Mediterranean Ocean",
      ocean: { sha256: OCEAN_SHA },
      autoPruneScratch: false,
      overrides: { minZoom: 2, maxZoom: 13 },
    });
    expect(medPlan.scope).toBe("custom");
    expect(medPlan.manifestCollection).toBe("regional-ocean");
    expect(medPlan.autoPruneScratch).toBe(false);
    expect(medPlan.items[0]!.name).toBe("Mediterranean Ocean");
    expect(medPlan.items[0]!.oceanBasemap).toEqual({
      bounds: [-6, 35, 36, 46],
      minZoom: 2,
      maxZoom: 13,
      oceanSha256: OCEAN_SHA,
    });
    expect(() =>
      validateSelectionScope(medPlan.items[0]!.selection, {
        ...WORLD_SOURCE,
        snapshot: OCEAN_SHA,
      }),
    ).not.toThrow();

    // Closed 5-point GeoJSON ring is normalized cleanly
    const closedPlan = buildBatchPlan({
      template: "world-ocean",
      polygon: [
        [-10, 48],
        [2, 48],
        [2, 59],
        [-10, 59],
        [-10, 48],
      ],
      ocean: { sha256: OCEAN_SHA },
    });
    expect(closedPlan.items[0]!.oceanBasemap!.bounds).toEqual([-10, 48, 2, 59]);
    expect(() =>
      validateSelectionScope(closedPlan.items[0]!.selection, {
        ...WORLD_SOURCE,
        snapshot: OCEAN_SHA,
      }),
    ).not.toThrow();

    // Canonical z5 shards union bounds
    const shardPlan = buildBatchPlan({
      template: "world-ocean",
      shards: ["z5/15/11", "z5/16/11"],
      ocean: { sha256: OCEAN_SHA },
    });
    expect(shardPlan.scope).toBe("custom");
    expect(shardPlan.items[0]!.oceanBasemap!.bounds[0]).toBeCloseTo(-11.25, 4);
    expect(shardPlan.items[0]!.oceanBasemap!.bounds[2]).toBeCloseTo(11.25, 4);

    // Invalid inputs throw clear errors
    expect(() =>
      buildBatchPlan({
        template: "world-ocean",
        scope: "custom",
        ocean: { sha256: OCEAN_SHA },
      }),
    ).toThrow(/polygon|shards/i);

    expect(() =>
      buildBatchPlan({
        template: "world-ocean",
        scope: "atlantis" as any,
        ocean: { sha256: OCEAN_SHA },
      }),
    ).toThrow(/Invalid scope/i);

    expect(() =>
      buildBatchPlan({
        template: "world-ocean",
        scope: "world",
        ocean: { sha256: "not-hex" },
      }),
    ).toThrow(/Invalid ocean source fingerprint/i);

    expect(() =>
      buildBatchPlan({
        template: "world-ocean",
        scope: "world",
        ocean: { sha256: OCEAN_SHA },
        overrides: { minZoom: 15, maxZoom: 14 },
      }),
    ).toThrow(/zoom range/i);
  });

  test("existing naturalEarth, world-geometry, world-geometry-driving, world-nav-driving, regional-nav, and regional-full plans remain unaffected", () => {
    const ne = buildBatchPlan({
      template: "world-overview",
      snapshot: PBF_SHA,
      useNaturalEarth: true,
    });
    expect(ne.items).toHaveLength(1);
    expect(ne.items[0]!.naturalEarth).toBe(true);
    expect(ne.items[0]!.oceanBasemap).toBeUndefined();
    expect(ne.autoUpdateManifest).toBe(false);

    const geom = buildBatchPlan({
      template: "world-geometry",
      continent: "europe",
      snapshot: PBF_SHA,
      existingShards: ["z5/17/11"],
    });
    expect(geom.items.length).toBe(z5CellsByContinent("europe").length - 1);
    expect(geom.manifestCollection).toBe("europe-geometry");
    expect(geom.autoUpdateManifest).toBe(true);
    expect(geom.items.every((i) => i.selection.ocean === undefined)).toBe(true);
    expect(geom.items.every((i) => i.oceanBasemap === undefined)).toBe(true);
    expect(geom.items.every((i) => i.selection.paddingCells === 1)).toBe(true);

    const driving = buildBatchPlan({
      template: "world-geometry-driving",
      continent: "europe",
      snapshot: PBF_SHA,
    });
    expect(driving.manifestCollection).toBe("europe-geometry-driving");
    expect(driving.items[0]!.selection.profiles).toEqual(["driving"]);
    expect(driving.items[0]!.selection.search).toBe(false);
    expect(driving.items[0]!.oceanBasemap).toBeUndefined();

    const navDriving = buildBatchPlan({
      template: "world-nav-driving",
      shards: ["z5/17/11"],
      snapshot: PBF_SHA,
    });
    expect(navDriving.manifestCollection).toBe("world-nav-driving");
    expect(navDriving.items[0]!.selection.profiles).toEqual(["driving"]);
    expect(navDriving.items[0]!.selection.search).toBe(true);
    expect(navDriving.items[0]!.selection.reverse).toBe(true);
    expect(navDriving.items[0]!.oceanBasemap).toBeUndefined();

    const regNav = buildBatchPlan({
      template: "regional-nav",
      shards: ["z5/17/11"],
      snapshot: PBF_SHA,
    });
    expect(regNav.items[0]!.selection.profiles).toEqual([
      "walking",
      "cycling",
      "driving",
    ]);
    expect(regNav.items[0]!.oceanBasemap).toBeUndefined();

    const regFull = buildBatchPlan({
      template: "regional-full",
      shards: ["z5/17/11"],
      snapshot: PBF_SHA,
    });
    expect(regFull.items[0]!.selection.aiScene).toBe(true);
    expect(regFull.items[0]!.oceanBasemap).toBeUndefined();

    // PBF templates still reject omitted snapshot
    expect(() =>
      buildBatchPlan({
        template: "world-geometry",
        continent: "europe",
      }),
    ).toThrow(/snapshot/i);
  });
});

describe("server Preparations world-ocean execution, validation, publishing & scratch pruning", () => {
  test("POST /admin/preparations/batch fails clearly with HTTP 400 when ATLAS_OCEAN_SOURCE is not configured", async () => {
    const dir = await mkdtemp("/tmp/atlas-ocean-missing-");
    const prevOcean = process.env.ATLAS_OCEAN_SOURCE;
    delete process.env.ATLAS_OCEAN_SOURCE;
    try {
      const preparations = await Preparations.open(
        join(dir, "hosted"),
        undefined,
        undefined,
        adminAccess(),
      );
      try {
        const res = await preparations.handle(
          sameOriginJson("/admin/preparations/batch", {
            template: "world-ocean",
            scope: "europe",
          }),
          "127.0.0.1",
        );
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toMatch(/ATLAS_OCEAN_SOURCE/i);
      } finally {
        await preparations.close();
      }
    } finally {
      if (prevOcean === undefined) delete process.env.ATLAS_OCEAN_SOURCE;
      else process.env.ATLAS_OCEAN_SOURCE = prevOcean;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POST /admin/preparations/batch queues and runs world-ocean without any PBF snapshot, streams progress, publishes to catalog, and honors autoPruneScratch", async () => {
    const dir = await mkdtemp("/tmp/atlas-ocean-run-");
    const prevOcean = process.env.ATLAS_OCEAN_SOURCE;
    try {
      const hostedDir = join(dir, "hosted");
      await mkdir(hostedDir, { recursive: true });

      // Configure a valid ATLAS_OCEAN_SOURCE fixture (zero PBFs present!)
      const oceanZipPath = join(dir, "water-polygons-split-4326.zip");
      const fakeZipBytes = new Uint8Array(4096);
      fakeZipBytes.fill(0x50);
      await writeFile(oceanZipPath, fakeZipBytes);
      const oceanSha = new Bun.CryptoHasher("sha256")
        .update(fakeZipBytes)
        .digest("hex");
      await writeFile(
        oceanZipPath + ".source.json",
        JSON.stringify({
          url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
          sha256: oceanSha,
          bytes: fakeZipBytes.byteLength,
        }),
      );
      process.env.ATLAS_OCEAN_SOURCE = oceanZipPath;

      // Capture worker IPC payloads and simulate buildOceanBasemap progress + archive write + scratch file
      const receivedPayloadsPath = join(dir, "received.jsonl");
      const mockWorkerPath = join(dir, "mock-ocean-worker.ts");
      await writeFile(
        mockWorkerPath,
        `import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

process.on("message", async (msg: any) => {
  if (msg.type !== "start") return;
  await appendFile(${JSON.stringify(receivedPayloadsPath)}, JSON.stringify(msg) + "\\n");
  const work = msg.output.replace(/\\.atlas$/, ".work");
  await mkdir(work, { recursive: true });
  await writeFile(join(work, "chunk-0.geojson"), "scratch-chunk-data");

  process.send?.({
    type: "progress",
    progress: {
      phase: "extracting",
      stage: "ocean-clip",
      message: "Clipping chunk 1/2…",
      completed: 1,
      total: 2,
      unit: "cells",
      readBytes: msg.oceanBasemap?.oceanSource?.bytes ?? 0,
      writtenBytes: 0,
    },
  });
  await Bun.sleep(20);
  process.send?.({
    type: "progress",
    progress: {
      phase: "compiling",
      stage: "ocean-tiles",
      message: "Adaptive tiling chunk 2/2…",
      completed: 2,
      total: 2,
      unit: "cells",
      readBytes: msg.oceanBasemap?.oceanSource?.bytes ?? 0,
      writtenBytes: 1024,
    },
  });

  const atlasBytes = new Uint8Array(2048);
  await writeFile(msg.output, atlasBytes);
  process.send?.({
    type: "ready",
    size: atlasBytes.byteLength,
    manifest: {
      format: "atlas",
      version: 1,
      name: msg.selection.name,
      snapshot: msg.selection.snapshot,
      source: {
        url: msg.oceanBasemap.oceanSource.url,
        sha256: msg.oceanBasemap.oceanSource.sha256,
        attribution: "OSMData water polygons",
      },
      bounds: msg.oceanBasemap.bounds,
      minZoom: msg.oceanBasemap.minZoom,
      maxZoom: msg.oceanBasemap.maxZoom,
      tileLayers: ["water"],
      features: 0,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "ocean-basemap"],
    },
  });
  process.exit(0);
});
`,
      );

      const preparations = await Preparations.open(
        hostedDir,
        undefined, // NO base map
        undefined,
        adminAccess(),
        { workerPath: mockWorkerPath, persistDebounceMs: 0 },
      );

      try {
        // 1) Queue Europe ocean basemap with autoPruneScratch: true (default)
        const res1 = await preparations.handle(
          sameOriginJson("/admin/preparations/batch", {
            template: "world-ocean",
            scope: "europe",
            allowStorageRisk: true,
          }),
          "127.0.0.1",
        );
        expect(res1.status).toBe(202);
        const batch1 = await res1.json();
        expect(batch1.template).toBe("world-ocean");
        expect(batch1.scope).toBe("europe");
        expect(batch1.queuedCount).toBe(1);
        expect(batch1.autoPruneScratch).toBe(true);
        expect(batch1.jobs).toHaveLength(1);

        const jobId1 = batch1.jobs[0].id as string;
        const job1 = preparations.jobs.get(jobId1)!;
        expect(laneForJob(job1)).toBe("heavy");
        expect(job1.oceanBasemap?.oceanSha256).toBe(oceanSha);
        expect(job1.cachedSource).toBeUndefined();

        // Wait for ready & catalog indexing
        await waitFor(() =>
          preparations.jobs.get(jobId1)?.state === "ready" ? true : undefined,
        );

        const catalog = preparations.catalog();
        const entry = catalog.find((m) => m.id === jobId1);
        expect(entry).toBeDefined();
        expect(entry!.name).toBe("Europe Ocean & Coastlines (z0–14)");
        expect(entry!.manifest?.capabilities).toContain("ocean-basemap");
        expect(entry!.manifest?.tileLayers).toEqual(["water"]);

        // Scratch directory MUST be pruned because autoPruneScratch === true
        const workDir1 = join(hostedDir, `${jobId1}.work`);
        await waitFor(async () =>
          !(await Bun.file(join(workDir1, "chunk-0.geojson")).exists())
            ? true
            : undefined,
        );
        expect(await Bun.file(join(workDir1, "chunk-0.geojson")).exists()).toBe(
          false,
        );

        // 2) Queue custom polygon ocean basemap with autoPruneScratch: false
        const res2 = await preparations.handle(
          sameOriginJson("/admin/preparations/batch", {
            template: "world-ocean",
            polygon: [
              [-5, 47],
              [0, 47],
              [0, 50],
              [-5, 50],
            ],
            name: "Brittany Coast",
            autoPruneScratch: false,
            allowStorageRisk: true,
          }),
          "127.0.0.1",
        );
        expect(res2.status).toBe(202);
        const batch2 = await res2.json();
        const jobId2 = batch2.jobs[0].id as string;

        await waitFor(() =>
          preparations.jobs.get(jobId2)?.state === "ready" ? true : undefined,
        );

        // Scratch directory MUST be preserved when autoPruneScratch === false
        const workDir2 = join(hostedDir, `${jobId2}.work`);
        expect(await Bun.file(join(workDir2, "chunk-0.geojson")).exists()).toBe(
          true,
        );

        // Inspect worker IPC payloads to confirm exact OceanBasemapOptions contract fields
        const lines = (await readFile(receivedPayloadsPath, "utf8"))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        expect(lines).toHaveLength(2);
        expect(lines[0].oceanBasemap.oceanZipPath).toBe(oceanZipPath);
        expect(lines[0].oceanBasemap.oceanSource).toEqual({
          url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
          sha256: oceanSha,
          bytes: fakeZipBytes.byteLength,
        });
        expect(lines[0].oceanBasemap.minZoom).toBe(0);
        expect(lines[0].oceanBasemap.maxZoom).toBe(14);
        expect(lines[0].autoPruneScratch).toBe(true);
        expect(lines[1].oceanBasemap.bounds).toEqual([-5, 47, 0, 50]);
        expect(lines[1].autoPruneScratch).toBe(false);

        // 3) Rejects oceanBasemap with mismatched SHA-256 (changed ATLAS_OCEAN_SOURCE)
        const plan = buildBatchPlan({
          template: "world-ocean",
          scope: "europe",
          ocean: { sha256: "f".repeat(64) },
        }).items[0]!;
        const mismatchRes = await preparations.handle(
          sameOriginJson("/admin/preparations", {
            ...plan.selection,
            oceanBasemap: plan.oceanBasemap,
            allowStorageRisk: true,
          }),
          "127.0.0.1",
        );
        expect(mismatchRes.status).toBe(400);
        expect((await mismatchRes.json()).error).toMatch(
          /ocean source changed/i,
        );

        // 4) Rejects mixing oceanBasemap with cachedSourceId
        const validPlan = buildBatchPlan({
          template: "world-ocean",
          scope: "europe",
          ocean: { sha256: oceanSha },
        }).items[0]!;
        const mixedRes = await preparations.handle(
          sameOriginJson("/admin/preparations", {
            ...validPlan.selection,
            oceanBasemap: validPlan.oceanBasemap,
            cachedSourceId: "fake-pbf",
            allowStorageRisk: true,
          }),
          "127.0.0.1",
        );
        expect(mixedRes.status).toBe(400);
        expect((await mixedRes.json()).error).toMatch(
          /Choose one preparation type/i,
        );
      } finally {
        await preparations.close();
      }
    } finally {
      if (prevOcean === undefined) delete process.env.ATLAS_OCEAN_SOURCE;
      else process.env.ATLAS_OCEAN_SOURCE = prevOcean;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("multiple world-ocean jobs execute sequentially in the heavy lane without overlapping", async () => {
    const dir = await mkdtemp("/tmp/atlas-ocean-seq-");
    const prevOcean = process.env.ATLAS_OCEAN_SOURCE;
    try {
      const hostedDir = join(dir, "hosted");
      await mkdir(hostedDir, { recursive: true });
      const oceanZipPath = join(dir, "water-polygons-split-4326.zip");
      const bytes = new Uint8Array(1024).fill(0x41);
      await writeFile(oceanZipPath, bytes);
      const oceanSha = new Bun.CryptoHasher("sha256")
        .update(bytes)
        .digest("hex");
      await writeFile(
        oceanZipPath + ".source.json",
        JSON.stringify({
          url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
          sha256: oceanSha,
          bytes: bytes.byteLength,
        }),
      );
      process.env.ATLAS_OCEAN_SOURCE = oceanZipPath;

      const eventsPath = join(dir, "events.jsonl");
      const seqWorker = join(dir, "seq-worker.ts");
      await writeFile(
        seqWorker,
        `import { appendFile, writeFile } from "node:fs/promises";
process.on("message", async (msg: any) => {
  if (msg.type !== "start") return;
  await appendFile(${JSON.stringify(eventsPath)}, JSON.stringify({ ev: "start", name: msg.selection.name }) + "\\n");
  await Bun.sleep(60);
  await writeFile(msg.output, new Uint8Array(512));
  await appendFile(${JSON.stringify(eventsPath)}, JSON.stringify({ ev: "end", name: msg.selection.name }) + "\\n");
  process.send?.({
    type: "ready",
    size: 512,
    manifest: {
      format: "atlas",
      version: 1,
      name: msg.selection.name,
      snapshot: msg.selection.snapshot,
      source: {
        url: msg.oceanBasemap.oceanSource.url,
        sha256: msg.oceanBasemap.oceanSource.sha256,
        attribution: "OSMData",
      },
      bounds: msg.oceanBasemap.bounds,
      minZoom: msg.oceanBasemap.minZoom,
      maxZoom: msg.oceanBasemap.maxZoom,
      tileLayers: ["water"],
      features: 0,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "ocean-basemap"],
    },
  });
  process.exit(0);
});
`,
      );

      const preparations = await Preparations.open(
        hostedDir,
        undefined,
        undefined,
        adminAccess(),
        { workerPath: seqWorker, heavyConcurrency: 1, persistDebounceMs: 0 },
      );

      try {
        const r1 = await preparations.handle(
          sameOriginJson("/admin/preparations/batch", {
            template: "world-ocean",
            scope: "europe",
            name: "Ocean A",
            allowStorageRisk: true,
          }),
          "127.0.0.1",
        );
        const r2 = await preparations.handle(
          sameOriginJson("/admin/preparations/batch", {
            template: "world-ocean",
            scope: "africa",
            name: "Ocean B",
            allowStorageRisk: true,
          }),
          "127.0.0.1",
        );
        expect(r1.status).toBe(202);
        expect(r2.status).toBe(202);
        const id1 = (await r1.json()).jobs[0].id as string;
        const id2 = (await r2.json()).jobs[0].id as string;

        await waitFor(() =>
          preparations.jobs.get(id1)?.state === "ready" &&
          preparations.jobs.get(id2)?.state === "ready"
            ? true
            : undefined,
        );

        const trace = (await readFile(eventsPath, "utf8"))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { ev: string; name: string });
        // First job MUST finish before second job starts (strictly sequential!)
        expect(trace).toEqual([
          { ev: "start", name: "Ocean A" },
          { ev: "end", name: "Ocean A" },
          { ev: "start", name: "Ocean B" },
          { ev: "end", name: "Ocean B" },
        ]);
      } finally {
        await preparations.close();
      }
    } finally {
      if (prevOcean === undefined) delete process.env.ATLAS_OCEAN_SOURCE;
      else process.env.ATLAS_OCEAN_SOURCE = prevOcean;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Host Console UI integration for Ocean & Coastlines template", () => {
  test("index.html and host-create.ts expose world-ocean card, scope chips, ATLAS_OCEAN_SOURCE hint, and Queue Ocean Basemap action", async () => {
    const repoRoot = join(import.meta.dir, "..");
    const html = await readFile(join(repoRoot, "apps/host/index.html"), "utf8");
    const createSrc = await readFile(
      join(repoRoot, "apps/host/src/host-create.ts"),
      "utf8",
    );

    expect(html).toContain('data-template="world-ocean"');
    expect(html).toContain("Ocean &amp; Coastlines (z0–14)");
    expect(html).toContain('id="create-ocean-basemap-box"');
    expect(html).toContain('id="create-ocean-source-status"');
    expect(html).toContain('data-ocean-scope="world"');
    expect(html).toContain('data-ocean-scope="europe"');
    expect(html).toContain('data-ocean-scope="emea"');
    expect(html).toContain('id="create-ocean-name"');
    expect(html).toContain('data-error="create-ocean-name-error"');
    expect(html).toContain('aria-describedby="create-ocean-name-hint"');

    expect(createSrc).toContain('"world-ocean"');
    expect(createSrc).toContain("Queue Ocean Basemap");
    expect(createSrc).toContain('template: "world-ocean"');
    expect(createSrc).not.toMatch(/\binnerHTML\b/);
    expect(createSrc).not.toMatch(/\binsertAdjacentHTML\b/);
  });

  test("summarizeMapProfile and buildProgressModel recognize ocean-basemap archives and build stages", () => {
    expect(
      summarizeMapProfile({
        minZoom: 0,
        maxZoom: 14,
        capabilities: ["vector-rendering", "ocean-basemap"],
      } as any),
    ).toBe("Ocean z0–14");

    const model = buildProgressModel({
      id: "ocean-1",
      name: "Global Ocean & Coastlines (z0–14)",
      createdAt: new Date().toISOString(),
      state: "running",
      oceanBasemap: {
        bounds: [-180, -85, 180, 85],
        minZoom: 0,
        maxZoom: 14,
        oceanSha256: OCEAN_SHA,
      },
      selection: buildBatchPlan({
        template: "world-ocean",
        scope: "world",
        ocean: { sha256: OCEAN_SHA },
      }).items[0]!.selection,
      progress: {
        phase: "compiling",
        stage: "ocean-tiles",
        message: "Adaptive tiling chunk 4/16…",
        completed: 4,
        total: 16,
        unit: "cells",
        readBytes: 865 * MIB,
        writtenBytes: 120 * MIB,
      },
    });

    expect(model.stages.map((s) => s.label)).toEqual([
      "Clipping ocean polygons",
      "Adaptive coastline tiling",
      "Packing v4 archive",
      "Verifying archive",
    ]);
    expect(model.stages[0]!.state).toBe("done");
    expect(model.stages[1]!.state).toBe("active");
    expect(model.stages[2]!.state).toBe("pending");
    expect(model.stages[3]!.state).toBe("pending");
  });
});
