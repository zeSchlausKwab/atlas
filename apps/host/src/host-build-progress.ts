import type { PreparationJob } from "../../server/preparations";
import type { CompilerObservation } from "../../../packages/provisioning/src/compiler-observation";
import { approximateDuration } from "../../../packages/provisioning/src/compiler-progress";
import { storageSize } from "./host-budget";
import type { CompilerPassCounter } from "../../../packages/provisioning/src/compiler-pass-history";

type Stage = { label: string; state: "done" | "active" | "pending" };

/** Keep the running work in view; queue order is FIFO, not reverse creation time. */
export function orderBuildJobs<
  T extends Pick<PreparationJob, "state" | "createdAt">,
>(jobs: T[]): T[] {
  const rank = (s: T["state"]) =>
    ["running", "cancelling"].includes(s)
      ? 0
      : s === "failed"
        ? 1
        : s === "queued"
          ? 2
          : s === "ready"
            ? 4
            : 3;
  return [...jobs].sort(
    (a, b) =>
      rank(a.state) - rank(b.state) ||
      (a.state === "queued" && b.state === "queued"
        ? a.createdAt.localeCompare(b.createdAt)
        : 0),
  );
}

function stagesWithActive(names: string[], activeIndex: number): Stage[] {
  return names.map((label, i) => ({
    label,
    state:
      activeIndex < 0
        ? "pending"
        : i < activeIndex
          ? "done"
          : i === activeIndex
            ? "active"
            : "pending",
  }));
}

/** Ordered stage pipeline across ALL job types (cached PBF, Geofabrik, imagery, archives, amendments, compositions). */
function inferredStages(job: PreparationJob): Stage[] {
  const p = job.progress;
  const detail = `${p.stage ?? ""} ${p.message}`.toLowerCase();
  const isQueued = job.state === "queued";

  if (job.cachedSource) {
    const s = job.selection;
    const semantic =
      s.featureKinds.length ||
      s.search ||
      s.reverse ||
      s.placeNames ||
      s.streetNames ||
      s.pois ||
      s.peaks;
    const names = [
      "PBF extraction",
      ...(s.profiles.length ? ["Routing graphs"] : []),
      ...(semantic || s.layers.length ? ["Source geometry"] : []),
      ...(semantic ? ["Search, labels & features"] : []),
      ...(s.layers.length ? ["Display tiles"] : []),
      "Assembly & verification",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    let label: string | undefined;
    if (
      ["planning", "downloading", "extracting"].includes(p.phase) ||
      /saved extraction|ocean source|ocean input|sea polygons/.test(detail)
    )
      label = names[0];
    else if (
      /semantic|search|labels|source objects|object-|tag.value|named street|location/.test(
        detail,
      )
    )
      label = "Search, labels & features";
    else if (/display|tiling|tile|building heights/.test(detail))
      label = "Display tiles";
    else if (
      /source.*(?:sqlite|geometry|nodes|ways|relations)|source-/.test(detail)
    )
      label = "Source geometry";
    else if (/routing|graph|transport|partitioning|restriction/.test(detail))
      label = "Routing graphs";
    else if (
      /assembly|final|packing|verifying|indexing|publish-copy/.test(
        `${p.phase} ${detail}`,
      )
    )
      label = "Assembly & verification";
    return stagesWithActive(names, label ? names.indexOf(label) : -1);
  }

  if (job.sourcePlan) {
    const names = [
      "Downloading regional PBF",
      "Extracting & compiling",
      "Packing archive",
      "Verifying archive",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const active =
      p.phase === "downloading" || /download|reusing pinned/.test(detail)
        ? 0
        : p.phase === "extracting" || p.phase === "compiling"
          ? 1
          : p.phase === "packing" || p.phase === "indexing"
            ? 2
            : p.phase === "verifying"
              ? 3
              : 0;
    return stagesWithActive(names, active);
  }

  if (job.imageImport) {
    const names = [
      "Decoding image",
      "Building image tiles",
      "Packing imagery archive",
      "Verifying archive",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const active =
      p.phase === "planning"
        ? 0
        : p.phase === "compiling" || /image-tiles|tile/.test(detail)
          ? 1
          : p.phase === "packing" || p.phase === "indexing"
            ? 2
            : p.phase === "verifying"
              ? 3
              : 0;
    return stagesWithActive(names, active);
  }

  if (job.archiveImport) {
    if (job.archiveImport.format === "mbtiles") {
      const names = [
        "Fingerprinting source",
        "Importing raster tiles",
        "Packing tile directory",
        "Writing Atlas archive",
        "Verifying archive",
      ];
      if (isQueued) return stagesWithActive(names, -1);
      const active =
        p.stage === "fingerprint" || p.stage === "opening" || p.phase === "planning"
          ? 0
          : p.stage === "tiles" || p.phase === "compiling"
            ? 1
            : p.stage === "directory"
              ? 2
              : p.stage === "payload" || p.phase === "packing"
                ? 3
                : p.phase === "verifying"
                  ? 4
                  : 0;
      return stagesWithActive(names, active);
    }
    const names = [
      "Inspecting archive",
      "Verifying block checksums",
      "Registering map",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const active =
      p.stage === "opening" || p.phase === "planning"
        ? 0
        : p.stage === "blocks"
          ? 1
          : p.stage === "published" || p.stage === "verifying"
            ? 2
            : 1;
    return stagesWithActive(names, active);
  }

  if (job.amendment || job.rasterAmendment || job.capabilityChange) {
    const names = [
      "Planning amendment",
      ...(job.capabilityChange?.sourceKind === "download"
        ? ["Downloading pinned PBF"]
        : []),
      "Copying & building data",
      "Finalizing archive",
      "Verifying archive",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const hasDownload = job.capabilityChange?.sourceKind === "download";
    const offset = hasDownload ? 1 : 0;
    const active =
      p.phase === "planning"
        ? 0
        : hasDownload && p.phase === "downloading"
          ? 1
          : p.phase === "compiling" || p.phase === "extracting"
            ? 1 + offset
            : p.phase === "packing" || p.phase === "indexing"
              ? 2 + offset
              : p.phase === "verifying"
                ? 3 + offset
                : 0;
    return stagesWithActive(names, active);
  }

  if (job.compositionExport) {
    const names = [
      "Opening member maps",
      "Packing composition",
      "Verifying archive",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const active =
      p.stage === "opening-members" || p.phase === "planning"
        ? 0
        : p.phase === "packing"
          ? 1
          : 2;
    return stagesWithActive(names, active);
  }

  if (job.naturalEarth) {
    const names = [
      "Downloading Natural Earth",
      "Building overview",
      "Packing archive",
      "Verifying archive",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const active =
      p.phase === "downloading" || p.phase === "planning"
        ? 0
        : p.phase === "compiling" || p.phase === "extracting"
          ? 1
          : p.phase === "packing"
            ? 2
            : 3;
    return stagesWithActive(names, active);
  }

  if (job.oceanBasemap) {
    const names = [
      "Clipping ocean polygons",
      "Adaptive coastline tiling",
      "Packing v4 archive",
      "Verifying archive",
    ];
    if (isQueued) return stagesWithActive(names, -1);
    const active =
      p.stage === "ocean-clip" || p.phase === "extracting" || p.phase === "planning"
        ? 0
        : p.stage === "ocean-tiles" || p.phase === "compiling"
          ? 1
          : p.stage === "ocean-pack" || p.phase === "packing" || p.phase === "indexing"
            ? 2
            : 3;
    return stagesWithActive(names, active);
  }

  return [];
}

/** Add thousands separators to raw 5+ digit counters inside compiler messages (e.g. "56456000 ways"). */
export function formatProgressMessage(message: string): string {
  return message.replace(
    /(?<=[:·\s])(\d{5,})(?=\s+(?:nodes|ways|relations|objects|tiles|cells|records|terms|blocks|edges|vertices|features|items)\b)/gi,
    (digits) => Number(digits).toLocaleString(),
  );
}

const STAGE_LABELS: Record<string, string> = {
  "download-pbf": "Downloading regional PBF",
  download: "Downloading source",
  extract: "Extracting area",
  "image-tiles": "Building image tiles",
  fingerprint: "Fingerprinting source",
  tiles: "Importing raster tiles",
  directory: "Packing tile directory",
  payload: "Writing Atlas archive",
  blocks: "Verifying block checksums",
  "opening-members": "Opening member maps",
  "ocean-clip": "Clipping ocean polygons",
  "ocean-tiles": "Adaptive coastline tiling",
  "ocean-pack": "Packing v4 archive",
  "publish-copy": "Copying & verifying on map disk",
  finalizing: "Finalizing archive footer",
  packing: "Packing archive",
  indexing: "Indexing archive",
  verifying: "Verifying archive",
};

export function stageDisplayLabel(
  stage: string | undefined,
  phase: PreparationJob["progress"]["phase"],
): string {
  if (stage && STAGE_LABELS[stage]) return STAGE_LABELS[stage]!;
  return phase.charAt(0).toUpperCase() + phase.slice(1);
}

export function buildProgressModel(
  job: PreparationJob,
  view?: CompilerObservation,
  previousPasses: CompilerPassCounter[] = view?.previousPasses ?? [],
) {
  const p = view?.progress ?? job.progress;
  const stages = view?.stages ?? inferredStages({ ...job, progress: p });
  const legacy = p.message.match(
    /(?:·|:)\s*([\d,]+)\s*(nodes|ways|relations|objects|tiles|cells|records|terms|blocks)\s*$/i,
  );
  const total = p.total > 0 ? p.total : undefined;
  const hasStructuredUnit = Boolean(total && p.unit);
  const count =
    !hasStructuredUnit && legacy
      ? Number(legacy[1]!.replaceAll(",", ""))
      : p.completed;
  const unit = !hasStructuredUnit && legacy ? legacy[2]! : (p.unit ?? "blocks");
  const extraCountSuffix =
    hasStructuredUnit && p.unit === "bytes" && legacy
      ? ` · ${Number(legacy[1]!.replaceAll(",", "")).toLocaleString()} ${legacy[2]}`
      : "";
  const percent =
    p.stagePercent ?? (total ? (100 * p.completed) / total : undefined);
  const clampedPercent =
    percent !== undefined && Number.isFinite(percent)
      ? Math.min(100, Math.max(0, percent))
      : undefined;
  const elapsed = p.elapsedSeconds;
  const eta = p.etaSeconds;
  const active = stages.findIndex((s) => s.state === "active");
  const overallPercent =
    stages.length > 0 && active >= 0
      ? Math.min(
          100,
          Math.max(
            0,
            ((active + (clampedPercent !== undefined ? clampedPercent / 100 : 0)) /
              stages.length) *
              100,
          ),
        )
      : clampedPercent;
  const stageLabel =
    active >= 0 ? stages[active]!.label : stageDisplayLabel(p.stage, p.phase);

  return {
    stages,
    activeIndex: active,
    previousPasses: previousPasses
      .filter((c) => c.stage !== p.stage)
      .map((c) => ({
        label: formatProgressMessage(c.message),
        counter:
          c.unit === "bytes"
            ? `${storageSize(c.completed)} / ${c.total > 0 ? storageSize(c.total) : "?"}`
            : `${c.completed.toLocaleString()} / ${c.total > 0 ? c.total.toLocaleString() : "?"} ${c.unit}`,
        status:
          c.total > 0 && c.completed === c.total ? "Complete" : "Last reported",
      })),
    step:
      active >= 0
        ? `Step ${active + 1} of ${stages.length}`
        : stageDisplayLabel(p.stage, p.phase),
    title: stageLabel,
    percent: clampedPercent,
    overallPercent,
    counter: total
      ? unit === "bytes"
        ? `${storageSize(p.completed)} / ${storageSize(total)}${extraCountSuffix}`
        : `${p.completed.toLocaleString()} / ${total.toLocaleString()} ${unit}`
      : count > 0 && unit !== "stages"
        ? unit === "bytes"
          ? `${storageSize(count)} processed`
          : `${count.toLocaleString()} / ? ${unit} processed`
        : undefined,
    elapsed:
      Number.isFinite(elapsed) && elapsed! >= 0
        ? approximateDuration(elapsed!)
        : undefined,
    observed:
      elapsed === undefined && view?.observedElapsedSeconds !== undefined
        ? approximateDuration(view.observedElapsedSeconds)
        : undefined,
    eta:
      Number.isFinite(eta) && eta! >= 0 ? approximateDuration(eta!) : undefined,
    checkpoint:
      p.checkpointAt && Number.isFinite(Date.parse(p.checkpointAt))
        ? new Date(p.checkpointAt).toLocaleTimeString()
        : undefined,
    read: p.readBytes > 0 ? storageSize(p.readBytes) : undefined,
    saved: storageSize(p.writtenBytes),
    staging:
      p.stagingBytes === undefined ? undefined : storageSize(p.stagingBytes),
    index: p.indexBytes === undefined ? undefined : storageSize(p.indexBytes),
    substep:
      p.stageIndex && p.stageCount
        ? `Routing pass ${p.stageIndex} of ${p.stageCount}`
        : undefined,
  };
}

const element = (tag: string, value: string, className = "") => {
  const e = document.createElement(tag);
  e.textContent = value;
  e.className = className;
  return e;
};

export function buildProgressPanel(
  job: PreparationJob,
  view?: CompilerObservation,
  previousPasses?: CompilerPassCounter[],
) {
  const panel = element("section", "", "build-progress-panel");
  panel.setAttribute("aria-label", `Build progress for ${job.name}`);
  updateProgressPanel(panel, job, view, previousPasses);
  return panel;
}

/** Patch a build progress panel cleanly in place without replacing its host card or dropping focus. */
export function updateProgressPanel(
  panel: HTMLElement,
  job: PreparationJob,
  view?: CompilerObservation,
  previousPasses?: CompilerPassCounter[],
) {
  const m = buildProgressModel(job, view, previousPasses);
  panel.setAttribute("aria-label", `Build progress for ${job.name}`);

  let heading = panel.querySelector<HTMLElement>(".build-progress-heading");
  if (!heading) {
    heading = element("div", "", "build-progress-heading");
    heading.append(element("span", ""), element("strong", ""));
    panel.append(heading);
  }
  heading.children[0]!.textContent = m.stages.length
    ? `${m.step} · ${m.title}`
    : m.step;
  heading.children[1]!.textContent =
    m.percent === undefined ? "Working…" : `${m.percent.toFixed(1)}%`;

  let stagesList = panel.querySelector<HTMLOListElement>(".build-stage-list");
  if (m.stages.length) {
    if (!stagesList) {
      stagesList = element("ol", "", "build-stage-list") as HTMLOListElement;
      stagesList.setAttribute("aria-label", "Preparation stages");
      heading.after(stagesList);
    }
    while (stagesList.children.length > m.stages.length)
      stagesList.lastElementChild?.remove();
    for (let i = 0; i < m.stages.length; i++) {
      const stage = m.stages[i]!;
      let item = stagesList.children[i] as HTMLLIElement | undefined;
      if (!item) {
        item = document.createElement("li");
        stagesList.append(item);
      }
      const nextText = `${stage.state === "done" ? "✓" : stage.state === "active" ? "●" : "○"} ${stage.label}`;
      if (item.textContent !== nextText) item.textContent = nextText;
      if (item.dataset.state !== stage.state) item.dataset.state = stage.state;
      if (stage.state === "active") item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    }
  } else {
    stagesList?.remove();
  }

  let bar = panel.querySelector<HTMLProgressElement>("progress");
  if (!bar) {
    bar = document.createElement("progress");
    bar.max = 100;
    bar.setAttribute("aria-label", `Current pass for ${job.name}`);
    (stagesList ?? heading).after(bar);
  }
  if (m.percent !== undefined) bar.value = m.percent;
  else bar.removeAttribute("value");

  let substep = panel.querySelector<HTMLParagraphElement>(
    ".build-progress-substep",
  );
  if (m.substep) {
    if (!substep) {
      substep = element(
        "p",
        "",
        "build-progress-counter build-progress-substep",
      ) as HTMLParagraphElement;
      bar.after(substep);
    }
    if (substep.textContent !== m.substep) substep.textContent = m.substep;
  } else {
    substep?.remove();
  }

  let counter = panel.querySelector<HTMLParagraphElement>(
    ".build-progress-main-counter",
  );
  if (!counter) {
    counter = element(
      "p",
      "",
      "build-progress-counter build-progress-main-counter",
    ) as HTMLParagraphElement;
    (substep ?? bar).after(counter);
  }
  const counterText = m.counter ?? "Item count not reported for this pass";
  if (counter.textContent !== counterText) counter.textContent = counterText;

  let history = panel.querySelector<HTMLElement>(".build-pass-history");
  if (m.previousPasses.length) {
    if (!history) {
      history = element("section", "", "build-pass-history");
      history.setAttribute("aria-label", "Previous pass counts");
      history.append(element("h4", "Previous pass counts"), element("ul", ""));
      counter.after(history);
    }
    const rows = history.querySelector("ul")!;
    while (rows.children.length > m.previousPasses.length)
      rows.lastElementChild?.remove();
    for (let i = 0; i < m.previousPasses.length; i++) {
      const pass = m.previousPasses[i]!;
      let row = rows.children[i] as HTMLLIElement | undefined;
      if (!row) {
        row = document.createElement("li");
        row.append(element("span", ""), element("strong", ""));
        rows.append(row);
      }
      const left = `${pass.label} · ${pass.status}`;
      if (row.children[0]!.textContent !== left)
        row.children[0]!.textContent = left;
      if (row.children[1]!.textContent !== pass.counter)
        row.children[1]!.textContent = pass.counter;
    }
  } else {
    history?.remove();
  }

  const metricPairs: Array<[string, string]> = [
    [
      "This pass remaining",
      m.eta
        ? `≈ ${m.eta}`
        : m.percent !== undefined
          ? "Estimating…"
          : "Total not reported yet",
    ],
  ];
  if (m.elapsed) metricPairs.push(["This pass elapsed", m.elapsed]);
  else if (m.observed) metricPairs.push(["Observed this pass", m.observed]);
  if (m.stages.length > 1 && m.overallPercent !== undefined)
    metricPairs.push(["End-to-end estimate", `${m.overallPercent.toFixed(0)}%`]);
  if (m.read) metricPairs.push(["Source read", m.read]);
  metricPairs.push([
    job.cachedSource ? "Saved stage data" : "Atlas written",
    m.saved,
  ]);
  if (m.checkpoint) metricPairs.push(["Last checkpoint", m.checkpoint]);
  if (m.staging) metricPairs.push(["Source payload · workspace", m.staging]);
  if (m.index) metricPairs.push(["Source index · local disk", m.index]);

  let metrics = panel.querySelector<HTMLDListElement>(".build-progress-metrics");
  if (!metrics) {
    metrics = element("dl", "", "build-progress-metrics") as HTMLDListElement;
    (history ?? counter).after(metrics);
  }
  while (metrics.children.length > metricPairs.length)
    metrics.lastElementChild?.remove();
  for (let i = 0; i < metricPairs.length; i++) {
    const [label, value] = metricPairs[i]!;
    let item = metrics.children[i] as HTMLDivElement | undefined;
    if (!item) {
      item = document.createElement("div");
      item.append(element("dt", ""), element("dd", ""));
      metrics.append(item);
    }
    if (item.children[0]!.textContent !== label)
      item.children[0]!.textContent = label;
    if (item.children[1]!.textContent !== value)
      item.children[1]!.textContent = value;
  }

  let note = panel.querySelector<HTMLParagraphElement>(
    ".build-progress-pass-note",
  );
  if (!note) {
    note = element(
      "p",
      "Progress and ETA describe the current pass; stage progress reflects completed steps.",
      "build-progress-note build-progress-pass-note",
    ) as HTMLParagraphElement;
    metrics.after(note);
  }

  let checkpointNote = panel.querySelector<HTMLParagraphElement>(
    ".build-progress-checkpoint-note",
  );
  if (job.cachedSource) {
    const cpText = m.checkpoint
      ? "Saved checkpoints can be reused; unfinished work may repeat after a stop."
      : "Checkpoint details have not been reported for this step. Completed stages are kept when stopped.";
    if (!checkpointNote) {
      checkpointNote = element(
        "p",
        cpText,
        "build-progress-note build-progress-checkpoint-note",
      ) as HTMLParagraphElement;
      note.after(checkpointNote);
    } else if (checkpointNote.textContent !== cpText) {
      checkpointNote.textContent = cpText;
    }
  } else {
    checkpointNote?.remove();
  }
}
