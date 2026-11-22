import type { AtlasReader } from "../../packages/format/src/reader";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { buildPilot, lookups, openArchive, recipe } from "./fixture";
import {
  readScene,
  readPath,
  prepareReach,
  type PreparedReach,
} from "../../packages/scene/src/reach";
import {
  flowLines,
  walkStatus,
  waterTimes,
} from "../../packages/scene/src/operations";
import { drawComparison } from "./drawing";

const out = process.argv[2] ?? "data/river-reach";
await mkdir(out, { recursive: true });
const baseline = await buildPilot(false),
  prepared = await buildPilot(true);
await Bun.write(join(out, "reach-features.atlas"), baseline);
await Bun.write(join(out, "reach-scene.atlas"), prepared);
type Arm = "lookup" | "scene";
async function readResult(
  reader: AtlasReader,
  arm: Arm,
): Promise<PreparedReach> {
  if (arm === "lookup")
    return prepareReach(
      await lookups(reader),
      recipe,
      reader.index.manifest.source.sha256,
    );
  const scene = await readScene(reader);
  const [walk, west, east] = await Promise.all([
    readPath(reader, "walk"),
    readPath(reader, "west"),
    readPath(reader, "east"),
  ]);
  return { scene, lines: { walk, west, east } };
}
async function run(arm: Arm, repeat = false) {
  const reader = await openArchive(arm === "lookup" ? baseline : prepared);
  try {
    const openBytes = reader.bytesRead,
      start = performance.now();
    const result = await readResult(reader, arm);
    const ms = performance.now() - start,
      totalBytes = reader.bytesRead,
      requests = reader.requests;
    let warm;
    if (repeat) {
      const again = performance.now();
      const repeated = await readResult(reader, arm);
      warm = {
        newBytes: reader.bytesRead - totalBytes,
        ms: +(performance.now() - again).toFixed(2),
      };
      if (JSON.stringify(result) !== JSON.stringify(repeated))
        throw Error("Warm reader changed geometry");
    }
    return {
      result,
      totalBytes,
      openBytes,
      taskBytes: totalBytes - openBytes,
      requests,
      ms,
      warm,
    };
  } finally {
    reader.dispose();
  }
}
const timings: { lookup: number[]; scene: number[] } = {
  lookup: [],
  scene: [],
};
for (let i = 0; i < 7; i++) {
  for (const arm of (i % 2 ? ["scene", "lookup"] : ["lookup", "scene"]) as (
    | "scene"
    | "lookup"
  )[])
    timings[arm].push((await run(arm)).ms);
}
const base = await run("lookup", true),
  ai = await run("scene", true);
if (JSON.stringify(base.result) !== JSON.stringify(ai.result))
  throw Error("Prepared and reconstructed paths differ");
const { scene, lines } = ai.result;
const flows = [
  flowLines(lines, { west: 80, east: 40 }),
  flowLines(lines, { west: 160, east: 40 }),
];
for (const [i, features] of flows.entries())
  await Bun.write(
    join(out, "flows-" + (i ? "changed" : "initial") + ".geojson"),
    JSON.stringify({ type: "FeatureCollection", features }),
  );
// Resolve the model's actual width choices onto the same path handles. Never
// substitute the reference drawing for an invalid or missing model answer.
if (process.argv[3]) {
  const evaluation = await Bun.file(process.argv[3]).json();
  for (const arm of ["lookup", "scene"]) {
    const trial = evaluation.trials.find(
      (r: { task: string; arm: string }) => r.task === "flow" && r.arm === arm,
    );
    const geometry = arm === "scene" ? ai.result.lines : base.result.lines;
    const features = (["west", "east"] as const).flatMap((side) => {
      const width = trial?.answer?.[side + "Pixels"];
      if (!["2", "4", "8"].includes(width)) return [];
      return [
        {
          type: "Feature",
          id: side,
          geometry: geometry[side],
          properties: {
            passage: side,
            model: evaluation.model,
            evidence: arm,
            modelDescribedAsObserved: trial.answer.observed,
            schematic: true,
            stroke: side === "west" ? "#007686" : "#ad4c25",
            "stroke-width": Number(width),
          },
        },
      ];
    });
    await Bun.write(
      join(out, "flows-model-" + arm + ".geojson"),
      JSON.stringify({ type: "FeatureCollection", features }),
    );
  }
}
await Bun.write(
  join(out, "paths.geojson"),
  JSON.stringify({
    type: "FeatureCollection",
    features: Object.entries(lines).map(([id, geometry]) => ({
      type: "Feature",
      id,
      properties: {
        id,
        mode: id === "walk" ? "point walker" : "candidate water passage",
      },
      geometry,
    })),
  }),
);
const map = await openArchive(baseline);
await Bun.write(
  join(out, "comparison.svg"),
  drawComparison(await lookups(map), ai.result, flows),
);
map.dispose();
const metrics = (v: typeof ai, arm: "scene" | "lookup") => ({
  archiveBytes: arm === "scene" ? prepared.length : baseline.length,
  openBytes: v.openBytes,
  taskBytes: v.taskBytes,
  totalBytes: v.totalBytes,
  requests: v.requests,
  repeatOnWarmReader: v.warm,
  medianLocalMs: +timings[arm].sort((a, b) => a - b)[3].toFixed(2),
});
const report = {
  method:
    "Seven interleaved local runs per arm with new Atlas readers, open time excluded; archive I/O in memory. Both arms produce identical relationships and paths.",
  lookup: metrics(base, "lookup"),
  prepared: metrics(ai, "scene"),
  scene,
  walking: {
    customerOpen: walkStatus(scene, true, true),
    customerClosed: walkStatus(scene, true, false),
    noncustomerOpen: walkStatus(scene, false, true),
  },
  water: {
    speedMetersPerSecond: 1.8,
    secondsScenarioA: waterTimes(scene, 1.8, { west: 0.5, east: -0.5 }),
    secondsReversed: waterTimes(scene, 1.8, { west: -0.5, east: 0.5 }),
  },
  drawing: {
    initial: flows[0].map((f) => f.properties),
    changed: flows[1].map((f) => f.properties),
  },
};
await Bun.write(join(out, "comparison.json"), JSON.stringify(report, null, 2));
console.log(
  JSON.stringify(
    {
      lookup: report.lookup,
      prepared: report.prepared,
      walking: report.walking,
      water: report.water,
      directory: out,
    },
    null,
    2,
  ),
);
