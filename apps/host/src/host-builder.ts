import { canCompactWorld } from "../../../packages/provisioning/src/world-profile";
import {
  PREPARATION_PRESETS,
  preparationPreset,
} from "../../../packages/provisioning/src/presets";
import {
  estimatePreparation,
  type EstimateSource,
  type ByteRange,
} from "../../../packages/provisioning/src/estimate";
import { isWorldSelection } from "../../../packages/provisioning/src/world-selection";
import {
  activeHostTab,
  hostActivity,
  showHostSection,
} from "./host-workbench";
import type { CoverageRequest } from "../../../packages/coverage/src/index";
import { openRasterAmendment } from "./host-raster-amend";
import { capabilityPanel } from "./host-capabilities";
import { AtlasReader, HttpSource } from "../../../packages/format/src/reader";
import { objectCatalog } from "../../../packages/objects/src/index";
import { publishMap } from "./host-discovery";
import {
  formatAccessBadge,
  getMapAccessPolicy,
  onMapAccessChange,
  openAccessDrawer,
} from "./host-access";
import {
  currentObservation,
  type CompilerObservation,
} from "../../../packages/provisioning/src/compiler-observation";
import { CompilerPassHistory } from "../../../packages/provisioning/src/compiler-pass-history";
import {
  buildProgressPanel,
  orderBuildJobs,
  updateProgressPanel,
} from "./host-build-progress";
import { project } from "../../../packages/format/src/index";
import { clientLinks, onClientDeliveryChange } from "./client-link";
import { storageSize } from "./host-budget";
import { storageRequest } from "./host-storage";
import { patchKeyedList, setText } from "./host-dom";
import { onAdminEvent, onAdminEventsFallback } from "./host-events";
import { reportHostError, reportHostNotice } from "./host-toast";
import {
  hostPreparationSpace,
  NO_SIZE_LIMIT,
  type StorageInfo,
} from "../../../packages/provisioning/src/capacity";
import { createPreview, type HostPreview } from "./host-preview";
import {
  validatePolygon,
  type Polygon,
} from "../../../packages/offline/src/geometry";
import type {
  Manifest,
  MapLayer,
  TransportMode,
} from "../../../packages/format/src/index";
import type { FeatureKind } from "../../../packages/features/src/index";
import type { PbfPlan } from "../../../packages/provisioning/src/global-source";
import type { SelectionScope } from "../../../packages/provisioning/src/selection";
import type { PackageSelection } from "../../../packages/provisioning/src/selection";
import type {
  ArchiveV4FamilySummary,
  PreparationJob,
} from "../../server/preparations";
import {
  CANONICAL_Z5_QUICK_PRESETS,
  V4_CAPABILITY_PROFILES,
  createCopyControl,
  describeCanonicalZ5Shard,
  formatArchiveBadge,
  formatDirectFipsStatus,
  formatTilePackBadge,
  formatValidityBadge,
  matchV4CapabilityProfile,
  nextCopyTargetId,
  shortHash,
  v4CapabilityProfile,
} from "./host-v4-helpers";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(`prepare-${id}`) as T;
const bytes = (n: number) => storageSize(n);
const text = (tag: string, value: string, cls?: string) => {
  const e = document.createElement(tag);
  e.textContent = value;
  if (cls) e.className = cls;
  return e;
};

let baseSourceBytes = 0;
let source: Manifest | null = null,
  preview: HostPreview | undefined,
  previewLoaded = false,
  points: Polygon = [],
  closed = false,
  mode: "rect" | "polygon" | null = null,
  loading = false;
let installedScope: SelectionScope | null = null,
  globalScope: SelectionScope,
  sourcePlan: PbfPlan | undefined;
let storage: StorageInfo | undefined;
let lastAutoName = "";
let activeShard: string | undefined;

type CachedChoice = {
  id: string;
  name: string;
  kind: string;
  bytes: number;
  sha256?: string;
};
type AtlasChoice = {
  id: string;
  manifest: Manifest;
  available: SelectionScope["available"];
  bytes?: number;
};
let oceanSource: { url: string; sha256: string } | undefined;
let cachedSources: CachedChoice[] = [],
  atlasSources: AtlasChoice[] = [];
let activeBuild = false,
  compilerReady = false,
  initialized = false;

const sourceKind = () =>
  document.querySelector<HTMLInputElement>(
    'input[name="build-source-kind"]:checked',
  )!.value;
const sourceValue = () => el<HTMLSelectElement>("data-source").value;
const atlasSource = () =>
  atlasSources.find((s) => `atlas:${s.id}` === sourceValue());
const cachedSource = () =>
  cachedSources.find((s) => `cached:${s.id}` === sourceValue());
const selectedManifest = (): Manifest | null =>
  atlasSource()?.manifest ?? source;

function populateSources() {
  const select = el<HTMLSelectElement>("data-source"),
    saved = select.value;
  select.replaceChildren();
  if (cached()) {
    for (const item of [...cachedSources].sort(
      (a, b) => Number(b.kind === "planet") - Number(a.kind === "planet"),
    ))
      select.append(
        new Option(
          `${item.name} · ${storageSize(item.bytes)}`,
          `cached:${item.id}`,
        ),
      );
    if (!cachedSources.length)
      select.append(new Option("No verified PBF available yet", ""));
  } else if (remotePbf())
    select.append(new Option("Find a covering Geofabrik region", "global"));
  else {
    if (source)
      select.append(
        new Option(`${source.name} · installed`, "installed"),
      );
    for (const item of atlasSources)
      select.append(new Option(item.manifest.name, `atlas:${item.id}`));
    if (!source && !atlasSources.length)
      select.append(new Option("No Atlas maps available yet", ""));
  }
  if ([...select.options].some((o) => o.value === saved)) select.value = saved;
  el("source-select-label").hidden = remotePbf();
  el("source-select-title").textContent = cached()
    ? "Verified PBF file"
    : "Atlas dataset";
}

const sourceReady = () =>
  global()
    ? compilerReady && (!cached() || !!cachedSource())
    : (sourceValue() === "installed" && !!source) || !!atlasSource();

function largeSelection() {
  if (points.length < 3) return false;
  const p = points.map(([x, y]) => project(x, y));
  const xs = p.map((v) => Math.floor(v[0] * 512)),
    ys = p.map((v) => Math.floor(v[1] * 512));
  return (
    (Math.max(...xs) - Math.min(...xs) + 1) *
      (Math.max(...ys) - Math.min(...ys) + 1) >
    16
  );
}

function estimateSource(): EstimateSource | undefined {
  const file = cachedSource();
  if (cached())
    return file
      ? {
          kind: file.kind === "planet" ? "planet" : "regional",
          bytes: file.bytes,
        }
      : undefined;
  if (remotePbf())
    return sourcePlan
      ? {
          kind: "regional",
          bytes: sourcePlan.bytes,
          bounds: sourcePlan.region.bounds,
          download: true,
        }
      : undefined;
  const m = selectedManifest();
  if (!m) return undefined;
  return {
    kind: "atlas",
    bytes: atlasSource()?.bytes ?? baseSourceBytes,
    bounds: m.bounds,
  };
}

function spaceNeeded() {
  return hostPreparationSpace(NO_SIZE_LIMIT, {
    selection: selection(),
    estimateSource: estimateSource(),
    cached: cached(),
    partitioned: largeSelection(),
    sourceBytes: remotePbf() ? sourcePlan?.bytes : undefined,
    atlasBytes: atlasSource()?.bytes ?? baseSourceBytes,
  });
}

function worldSourceMissing() {
  return (
    isWorldSelection(points) && !(cached() && cachedSource()?.kind === "planet")
  );
}

function polygonOutsideScope(): boolean {
  if (!closed || points.length < 3) return false;
  const b = scope().bounds;
  return points.some(
    ([x, y]) => x < b[0] || x > b[2] || y < b[1] || y > b[3],
  );
}

function estimateRange(value: ByteRange) {
  const units = ["MiB", "GiB", "TiB", "PiB"];
  const unit = Math.min(
    units.length - 1,
    Math.max(
      0,
      Math.floor(
        Math.log(Math.max(value.high, 1024 ** 2) / 1024 ** 2) / Math.log(1024),
      ),
    ),
  );
  const scale = 1024 ** (unit + 2);
  const rounded = (n: number) =>
    (n / scale).toLocaleString(undefined, { maximumSignificantDigits: 2 });
  return `${rounded(value.low)}–${rounded(value.high)} ${units[unit]}`;
}

function renderEstimate() {
  if (!initialized) {
    el("estimate-breakdown").hidden = true;
    return;
  }
  const src = estimateSource(),
    s = selection();
  const valid =
    closed &&
    src &&
    [s.minZoom, s.maxZoom].every(
      (z) => Number.isInteger(z) && z >= 0 && z <= 16,
    ) &&
    s.minZoom <= s.maxZoom;
  el("estimate-breakdown").hidden = !valid;
  if (!valid) return;
  const estimate = estimatePreparation(s, src);
  const totals = el("estimate-totals"),
    components = el("estimate-components"),
    notes = el("estimate-notes");
  totals.replaceChildren();
  components.replaceChildren();
  notes.replaceChildren();
  const row = (target: HTMLElement, label: string, value: string) =>
    target.append(text("dt", label), text("dd", value));
  row(
    totals,
    src.kind === "atlas"
      ? "Finished archive · coarse allowance"
      : "Finished archive · modeled range",
    estimateRange(estimate.output),
  );
  row(
    totals,
    "Temporary files & checkpoints",
    estimateRange(estimate.temporary),
  );
  row(
    totals,
    "New source download",
    estimate.downloadBytes
      ? storageSize(estimate.downloadBytes)
      : "None · source already on server",
  );
  row(
    totals,
    "Source that must be read",
    storageSize(estimate.sourceReadBytes),
  );
  row(totals, "Disk reserve & stopping buffer", "12 GiB");
  for (const c of estimate.components)
    row(components, c.name, estimateRange(c.bytes));
  if (estimate.candidateTiles)
    row(
      components,
      "Candidate tile cells per layer · includes empty cells",
      estimate.candidateTiles.toLocaleString(),
    );
  for (const note of estimate.notes) notes.append(text("li", note));
}

function renderStorage() {
  renderEstimate();
  const available = storage?.availableBytes;
  el("storage-meter").hidden = available === undefined;
  if (available !== undefined) {
    el("storage-free").textContent =
      `${storageSize(available)} available of ${storageSize(storage!.totalBytes)}`;
    const meter = el<HTMLMeterElement>("storage-meter");
    meter.max = storage!.totalBytes || 1;
    meter.value = available;
  }
  const estimate = el("storage-estimate");
  estimate.dataset.insufficient = "false";
  if (!closed || !estimateSource() || el("estimate-breakdown").hidden) {
    estimate.textContent = remotePbf()
      ? "Choose an area and find its covering download to check the source size."
      : "Choose an area and capabilities. The finished file size depends on the selected data.";
    return;
  }
  const needed = spaceNeeded(),
    risk = available !== undefined && needed > available;
  estimate.dataset.insufficient = String(risk);
  estimate.textContent = `${remotePbf() ? `${storageSize(sourcePlan!.bytes)} source PBF · ` : ""}${storageSize(needed)} upper planning scenario for output, temporary files and reserve combined across the map and working disks. It is not a reservation or a guarantee.${risk ? " This might exceed free space. You can review the warning and start anyway." : ""}`;
}

let checking = false,
  submitting = false,
  planKey = "";
const global = () => sourceKind() !== "atlas";
const cached = () => sourceKind() === "cached";
const remotePbf = () => sourceKind() === "geofabrik";
const scope = (): SelectionScope => {
  if (global()) return globalScope;
  const atlas = atlasSource();
  if (atlas) return { ...atlas.manifest, available: atlas.available };
  return installedScope ?? globalScope;
};
const sourceArea = () => ({
  polygon: points,
  paddingCells: Number(el<HTMLSelectElement>("padding").value),
  profiles: selection().profiles,
  maxSourceBytes: NO_SIZE_LIMIT,
});
const sourceKey = () => {
  const a = sourceArea();
  return JSON.stringify({ ...a, profiles: !!a.profiles.length });
};
const fields = new Map<string, HTMLInputElement>();
function checked(k: string) {
  return fields.get(k)?.checked ?? false;
}
function checkbox(
  group: string,
  key: string,
  label: string,
  enabled: boolean,
  on: boolean,
) {
  const row = document.createElement("label"),
    input = document.createElement("input");
  input.type = "checkbox";
  input.disabled = !enabled;
  input.checked = enabled && on;
  fields.set(key, input);
  input.onchange = () => {
    el<HTMLSelectElement>("preset").value = "custom";
    update();
  };
  row.append(input, text("span", label));
  el(group).append(row);
}

function update() {
  preview?.selection(points, closed);
  preview?.picking(!!mode);
  el<HTMLButtonElement>("finish").disabled =
    mode !== "polygon" || points.length < 3;
  el<HTMLButtonElement>("undo").disabled = !points.length;
  if (
    sourcePlan &&
    (planKey !== sourceKey() || sourcePlan.expiresAt <= Date.now())
  ) {
    sourcePlan = undefined;
    el("source-plan").textContent =
      "Selection changed or source plan expired. Check the PBF source again.";
  }
  const outOfBounds = polygonOutsideScope();
  el<HTMLButtonElement>("check-source").disabled = !closed || checking;
  el<HTMLButtonElement>("submit").disabled =
    !closed ||
    submitting ||
    !sourceReady() ||
    worldSourceMissing() ||
    outOfBounds ||
    (remotePbf() && !sourcePlan);
  el("submit").textContent = submitting
    ? "Starting…"
    : activeBuild
      ? "Add to build queue ↗"
      : cached()
        ? "Build & host map ↗"
        : remotePbf()
          ? "Download, build & host ↗"
          : "Prepare & host map ↗";
  if (initialized) {
    const s = selection();
    el("routing-summary").textContent =
      `Routing & isochrones · ${s.profiles.length ? s.profiles.join(", ") : "off"}`;
    const queries = [
      s.search && "search",
      s.reverse && "nearest street",
      s.peaks && "peak queries",
      s.aiScene && "AI scene",
    ].filter(Boolean);
    el("search-summary").textContent =
      `Search & queries · ${queries.length ? queries.join(", ") : "off"}`;
    el("extract-summary").textContent =
      `Selectable source features · ${s.featureKinds.length ? s.featureKinds.join(", ") : "off"}`;
    const preset = preparationPreset(el<HTMLSelectElement>("preset").value);
    el("preset-note").textContent =
      preset?.description ??
      "Your individual choices below define the package.";
    el("boundary-depth-row").hidden = !s.featureKinds.includes("boundaries");
    el("compact-world-row").hidden =
      !canCompactWorld(s) || !sourceValue().startsWith("cached:");
    const unavailable =
      preset && preset.fields !== "all"
        ? preset.fields.filter((key) => fields.get(key)?.disabled)
        : [];
    el("preset-status").textContent = worldSourceMissing()
      ? "A world map requires a verified planet PBF. Add one in Prepare → Source files & downloads, then choose this preset again. A regional file cannot supply worldwide coverage."
      : `${isWorldSelection(points) ? "Whole world · 85°S–85°N. " : "Uses your drawn area. "}Display z${s.minZoom}–${s.maxZoom}. ${unavailable.length ? `Unavailable in this source: ${unavailable.map((key) => fields.get(key)?.parentElement?.textContent?.trim() ?? key).join(", ")}.` : "Adjust any choice below; nothing starts until you submit."}`;
    if (isWorldSelection(points) && s.ocean)
      el("preset-status").textContent +=
        " For worldwide sea fill, use a generalized coastline source: the current importer accepts at most 512 MiB / 25 million points after clipping. Otherwise uncheck Sea polygons and compose an ocean base separately.";
    el("summary").textContent = !sourceReady()
      ? "Choose an available source to continue."
      : outOfBounds
        ? "Your preserved polygon extends outside this Atlas map’s bounds. Switch back to a PBF source or draw a new area inside the blue dashed extent."
        : !closed
          ? global()
            ? "Draw an area, pick a canonical z5 shard, or use the Britain rectangle, then choose its capabilities."
            : "Draw an area inside the selected Atlas map, then choose its capabilities."
          : `${cached() ? cachedSource()!.name : remotePbf() ? (sourcePlan?.region.name ?? "Geofabrik") : (selectedManifest()?.name ?? "Atlas")} → ${s.name || "Untitled map"}${activeShard ? ` · shard ${activeShard}` : ""} · z${s.minZoom}–${s.maxZoom} · ${s.layers.length} geometry layers · ${s.profiles.length ? s.profiles.join(" / ") + " routing" : "routing off"} · ${queries.length ? queries.join(" / ") : "search & queries off"} · ${s.featureKinds.length} selectable feature types.`;
    syncV4ProfileChips();
  }
  const shardPreviewEl = document.getElementById("prepare-shard-preview");
  const shardClearBtn = document.getElementById(
    "prepare-shard-clear",
  ) as HTMLButtonElement | null;
  const padSelect = el<HTMLSelectElement>("padding");
  if (activeShard) {
    const info = describeCanonicalZ5Shard(activeShard);
    if (info && shardPreviewEl) {
      shardPreviewEl.hidden = false;
      shardPreviewEl.dataset.active = "true";
      setText(
        shardPreviewEl,
        `Active shard ${info.shard}${info.preset ? ` (${info.preset.title})` : ""} · Bounds: ${info.boundsText} · ${info.contractText}`,
      );
    }
    if (shardClearBtn) shardClearBtn.hidden = false;
    if (padSelect.value !== "1") padSelect.value = "1";
    padSelect.disabled = true;
  } else {
    padSelect.disabled = false;
    if (shardClearBtn) shardClearBtn.hidden = true;
    const typed = (
      document.getElementById("prepare-shard-input") as HTMLInputElement | null
    )?.value.trim();
    const typedInfo = typed ? describeCanonicalZ5Shard(typed) : null;
    if (shardPreviewEl) {
      if (typedInfo) {
        shardPreviewEl.hidden = false;
        shardPreviewEl.dataset.active = "false";
        setText(
          shardPreviewEl,
          `Preview ${typedInfo.shard}${typedInfo.preset ? ` (${typedInfo.preset.title})` : ""} · Bounds: ${typedInfo.boundsText} · Click Apply z5 shard to lock polygon & paddingCells: 1.`,
        );
      } else {
        shardPreviewEl.hidden = true;
        shardPreviewEl.dataset.active = "false";
        setText(shardPreviewEl, "");
      }
    }
  }
  for (const chip of document.querySelectorAll<HTMLButtonElement>(
    "#prepare-shard-presets button[data-shard]",
  )) {
    chip.setAttribute("aria-pressed", String(chip.dataset.shard === activeShard));
  }
  el("area").textContent = closed
    ? outOfBounds
      ? `${points.length} corners · outside selected Atlas bounds`
      : activeShard
        ? `Canonical shard ${activeShard} · exact z5 grid cell ready (paddingCells: 1)`
        : `${points.length} corners · area ready`
    : mode === "rect"
      ? `Click ${points.length ? "the opposite" : "the first"} corner of your rectangle.`
      : mode === "polygon"
        ? `${points.length} corners · click to add, then Finish polygon.`
        : "Choose Rectangle, Polygon, or a Canonical z5 Shard to define an area.";
  renderStorage();
  for (const k of ["rect", "polygon"])
    el(k).setAttribute("aria-pressed", String(mode === k));
}

function syncV4ProfileChips() {
  const container = document.getElementById("prepare-v4-profiles");
  if (!container) return;
  const enabledKeys = new Set<string>();
  const checkedKeys = new Set<string>();
  for (const [k, input] of fields) {
    if (!input.disabled) {
      enabledKeys.add(k);
      if (input.checked) checkedKeys.add(k);
    }
  }
  const matched = matchV4CapabilityProfile(checkedKeys, enabledKeys);
  for (const btn of container.querySelectorAll<HTMLButtonElement>(
    "button[data-v4-profile]",
  )) {
    btn.setAttribute("aria-pressed", String(btn.dataset.v4Profile === matched));
  }
}

function applyV4CapabilityProfile(profileId: string) {
  const profile = v4CapabilityProfile(profileId);
  if (!profile) return;
  for (const [key, input] of fields) {
    input.checked =
      !input.disabled &&
      (profile.fields === "all" || profile.fields.includes(key));
  }
  const current = scope();
  const minZoom = activeShard
    ? Math.max(current.minZoom, 5)
    : current.minZoom;
  el<HTMLInputElement>("min").value = String(minZoom);
  el<HTMLInputElement>("max").value = String(
    Math.max(minZoom, Math.min(current.maxZoom, profile.maxZoom)),
  );
  el<HTMLSelectElement>("padding").value = String(profile.paddingCells);
  el<HTMLInputElement>("compact-world").checked = false;
  el<HTMLSelectElement>("boundary-depth").value = "";
  el<HTMLSelectElement>("preset").value = profile.presetFallback;
  el("message").textContent =
    `Applied ${profile.label} profile. ${profile.subtitle}.`;
  update();
}

function applyCanonicalZ5Shard(rawShard: string): boolean {
  const info = describeCanonicalZ5Shard(rawShard);
  if (!info) {
    const msg =
      "Enter a valid canonical z5 shard ID (for example z5/17/11, with x and y from 0 to 31).";
    el("message").textContent = msg;
    reportHostError(msg, "Canonical z5 shard");
    return false;
  }
  activeShard = info.shard;
  points = structuredClone(info.polygon);
  closed = true;
  mode = null;
  const shardInput = document.getElementById(
    "prepare-shard-input",
  ) as HTMLInputElement | null;
  if (shardInput) {
    shardInput.value = info.shard;
    shardInput.setAttribute("aria-invalid", "false");
  }
  const current = scope();
  const minInput = el<HTMLInputElement>("min");
  const maxInput = el<HTMLInputElement>("max");
  minInput.value = String(
    Math.max(current.minZoom, Math.min(current.maxZoom, info.minZoom)),
  );
  maxInput.value = String(
    Math.max(Number(minInput.value), Math.min(current.maxZoom, info.maxZoom)),
  );
  el<HTMLSelectElement>("padding").value = String(info.paddingCells);

  const nameInput = el<HTMLInputElement>("name");
  const currentName = nameInput.value.trim();
  const nextShardName = info.preset
    ? `Shard ${info.shard} · ${info.preset.title}`
    : `Shard ${info.shard}`;
  if (
    !currentName ||
    currentName === lastAutoName ||
    currentName.startsWith("Shard z5/")
  ) {
    nameInput.value = nextShardName;
    lastAutoName = nextShardName;
  }

  preview?.fitArea(info.bounds);
  el("message").textContent =
    `Selected canonical shard ${info.shard} (${info.boundsText}) with deterministic paddingCells: ${info.paddingCells}.`;
  update();
  return true;
}

function finish() {
  try {
    validatePolygon(points);
    closed = true;
    mode = null;
    update();
    el("message").textContent = cached()
      ? "Area ready. Choose capabilities, then build from the verified PBF already on this server."
      : global()
        ? "Area ready. Choose the data to keep, then check the PBF source."
        : "Area ready. Choose the data to keep, then prepare your map.";
  } catch (e) {
    if (mode === "rect") {
      points = points.slice(0, 1);
      update();
    }
    el("message").textContent = String(e);
    reportHostError(e, "Area drawing");
  }
}

function clear() {
  activeShard = undefined;
  const shardInput = document.getElementById(
    "prepare-shard-input",
  ) as HTMLInputElement | null;
  if (shardInput) shardInput.value = "";
  points = [];
  mode = null;
  closed = false;
  update();
  el("message").textContent = global()
    ? "Draw an area, pick a canonical z5 shard, or use the Britain rectangle. Choose capabilities before starting."
    : "Draw an area within this Atlas map. Only its available data can be included.";
}

function pick(p: [number, number]) {
  if (!mode) return;
  const src = scope();
  if (
    p[0] < src.bounds[0] ||
    p[0] > src.bounds[2] ||
    p[1] < src.bounds[1] ||
    p[1] > src.bounds[3]
  ) {
    const msg =
      "Choose a point inside the source bounds. The world preview is separate from available source data.";
    el("message").textContent = msg;
    reportHostError(msg, "Area drawing");
    return;
  }
  if (mode === "rect" && points.length === 1) {
    const a = points[0]!;
    points = [
      [Math.min(a[0], p[0]), Math.min(a[1], p[1])],
      [Math.max(a[0], p[0]), Math.min(a[1], p[1])],
      [Math.max(a[0], p[0]), Math.max(a[1], p[1])],
      [Math.min(a[0], p[0]), Math.max(a[1], p[1])],
    ];
    finish();
  } else if (points.length < 128) {
    points.push(p);
    update();
  }
}

async function switchPreview() {
  if (!initialized) return;
  previewLoaded = true;
  const select = el<HTMLSelectElement>("provider");
  select.disabled = true;
  preview?.destroy();
  preview = undefined;
  el("preview-status").textContent = "Loading preview…";
  try {
    const provider =
      select.value === "local" && !selectedManifest()
        ? "openfreemap"
        : select.value;
    preview = await createPreview(
      el("map"),
      provider,
      scope().bounds,
      pick,
      finish,
      () => {
        mode = null;
        update();
      },
      (s) => (el("preview-status").textContent = s),
      global(),
      atlasSource() ? `/maps/${atlasSource()!.id}.atlas` : "/maps/demo.atlas",
    );
    if (closed) {
      const xs = points.map((p) => p[0]),
        ys = points.map((p) => p[1]);
      preview.fitArea([
        Math.min(...xs),
        Math.min(...ys),
        Math.max(...xs),
        Math.max(...ys),
      ]);
    }
    update();
  } catch (e) {
    const msg = `Preview unavailable: ${String(e)}. Try the other preview.`;
    el("preview-status").textContent = msg;
    reportHostError(msg, "Map preview");
  } finally {
    select.disabled = false;
  }
}

export async function ensureBuilderPreview() {
  if (!initialized || previewLoaded) return;
  await switchPreview();
}

function selection(): PackageSelection {
  const s: PackageSelection = {
    ...(checked("feature-boundaries") &&
    el<HTMLSelectElement>("boundary-depth").value
      ? {
          boundaryMaxAdminLevel: Number(
            el<HTMLSelectElement>("boundary-depth").value,
          ),
        }
      : {}),
    ...(sourceValue().startsWith("cached:") && oceanSource && checked("ocean")
      ? { ocean: { sha256: oceanSource.sha256 } }
      : {}),
    snapshot: scope().snapshot,
    name: el<HTMLInputElement>("name").value,
    polygon: points,
    minZoom: Number(el<HTMLInputElement>("min").value),
    maxZoom: Number(el<HTMLInputElement>("max").value),
    layers: ["land", "water", "roads", "railways", "buildings", "peaks"].filter(
      (k) => checked(`layer-${k}`),
    ) as MapLayer[],
    placeNames: checked("places"),
    streetNames: checked("streets"),
    pois: checked("pois"),
    profiles: ["walking", "cycling", "driving"].filter((k) =>
      checked(`profile-${k}`),
    ) as TransportMode[],
    search: checked("search"),
    reverse: checked("reverse"),
    peaks: checked("query-peaks"),
    ...(checked("ai-scene") ? { aiScene: true } : {}),
    featureKinds: [
      "water",
      "buildings",
      "railways",
      "roads",
      "land",
      "boundaries",
      "objects",
    ].filter((k) => checked(`feature-${k}`)) as FeatureKind[],
    paddingCells: Number(el<HTMLSelectElement>("padding").value),
    maxBytes: NO_SIZE_LIMIT,
  };
  if (
    el<HTMLInputElement>("compact-world").checked &&
    canCompactWorld(s) &&
    sourceValue().startsWith("cached:")
  )
    s.compactWorld = true;
  return s;
}

const request = storageRequest;
const composition = new Set<string>();
function updateComposition() {
  const launches = clientLinks(
    composition.size ? { maps: [...composition] } : {},
  );
  for (const [index, id] of ["compose", "compose-fips"].entries()) {
    const link = el<HTMLAnchorElement>(id),
      launch = launches[index];
    link.hidden = !launch;
    if (!launch) {
      link.removeAttribute("href");
      continue;
    }
    link.href = launch.url;
    link.textContent = composition.size
      ? `Compose ${composition.size} selected maps · ${launch.transport.toUpperCase()} ↗`
      : `Open library · ${launch.transport.toUpperCase()} ↗`;
  }
  el<HTMLButtonElement>("export").disabled = !composition.size;
  el("compose-count").textContent = launches.some((l) => l.transport === "http")
    ? "HTTP inspects maps directly from this server. FIPS uses the peer network. Both read only the selected data."
    : "Enable HTTP delivery in the FIPS tab for direct server inspection.";
}

let exportJobs: PreparationJob[] = [];
el<HTMLFormElement>("export-form").onsubmit = async (event) => {
  event.preventDefault();
  el<HTMLButtonElement>("export").disabled = true;
  try {
    await request("/admin/preparations/composition", {
      name: el<HTMLInputElement>("export-name").value,
      inputs: [...composition].map((id) => ({
        id,
        snapshot: exportJobs.find((j) => j.id === id)!.manifest!.snapshot,
      })),
    });
    el("library-message").textContent =
      "Combined file queued. Follow packing progress in Builds & checkpoints.";
    await refresh();
  } catch (error) {
    el("library-message").textContent = String(error);
    reportHostError(error, "Map composition");
  } finally {
    updateComposition();
  }
};

let lastJobs = "";
onClientDeliveryChange(() => {
  lastJobs = "";
  jobs(exportJobs);
});
onMapAccessChange(() => {
  lastJobs = "";
  jobs(exportJobs);
});
let observations = new Map<string, CompilerObservation>();
let nextObservationRead = 0;
const passHistories = new Map<string, CompilerPassHistory>();

type JobCardState = {
  job: PreparationJob;
  view?: CompilerObservation;
  previousPasses?: ReturnType<CompilerPassHistory["previous"]>;
  allReady: Array<{ id: string; manifest: Manifest }>;
};

function createLibraryCard(item: JobCardState): HTMLElement {
  const card = text("article", "", "preparation-card");
  const heading = text("div", "", "preparation-card-heading");
  const badges = text("div", "", "card-badge-group");
  badges.append(
    text("span", "Public", "access-badge"),
    text("span", "", "state-badge"),
  );
  heading.append(text("h3", ""), badges);
  const v4Strip = text("div", "", "card-v4-strip");
  const formatBadge = text("span", "", "v4-format-badge");
  const shardBadge = text("span", "", "v4-shard-badge");
  shardBadge.hidden = true;
  const fipsBadge = text("span", "", "v4-fips-badge");
  v4Strip.append(formatBadge, shardBadge, fipsBadge);
  const workspaceNote = text("p", "", "quiet card-workspace-note");
  const sourceNote = text("p", "", "quiet card-source-note");
  const stats = text("p", "", "card-stats");
  const caps = text("p", "", "quiet card-caps");
  const servedNote = text("p", "", "quiet card-served-note");
  const links = text("div", "", "host-actions card-links");
  const retentionHost = text("div", "", "card-retention-host");
  const capHost = text("div", "", "card-capability-host");

  const familyDetails = document.createElement("details");
  familyDetails.className = "card-families-details v4-accordion";
  familyDetails.hidden = true;
  const familySummary = text("summary", "Family Merkle Roots");
  const familyList = text("div", "", "v4-family-list");
  familyDetails.append(familySummary, familyList);

  const details = document.createElement("details");
  details.className = "card-manifest-details v4-accordion";
  const manifestPre = text("pre", "");
  details.append(text("summary", "Package manifest"), manifestPre);

  const select = document.createElement("label");
  select.className = "host-compose-select";
  const check = document.createElement("input");
  check.type = "checkbox";
  const checkText = text("span", "");
  select.append(check, checkText);

  const actions = text("div", "", "host-actions host-card-actions");
  const accessBtn = text("button", "Access", "card-access-btn") as HTMLButtonElement;
  accessBtn.type = "button";
  const reuse = text("button", "Use as source", "card-reuse-btn") as HTMLButtonElement;
  reuse.type = "button";
  const imagery = text("button", "Manage imagery", "card-imagery-btn") as HTMLButtonElement;
  imagery.type = "button";
  const serve = text("button", "", "card-serve-btn") as HTMLButtonElement;
  serve.type = "button";
  const remove = deleteButton(item.job);
  remove.classList.add("card-delete-btn");
  actions.append(accessBtn, reuse, imagery, serve, remove);

  card.append(
    heading,
    v4Strip,
    workspaceNote,
    sourceNote,
    stats,
    caps,
    servedNote,
    links,
    retentionHost,
    capHost,
    familyDetails,
    details,
    select,
    actions,
  );
  return card;
}

function renderFamilyMerkleList(
  container: HTMLElement,
  jobId: string,
  families: readonly ArchiveV4FamilySummary[],
) {
  container.replaceChildren();
  for (const fam of families) {
    const row = text("div", "", "v4-family-row");
    const header = text("div", "", "v4-family-row-head");
    const idTag = text("code", fam.id, "v4-family-id");
    const metrics = text(
      "span",
      `${bytes(fam.bytes)} · ${fam.blockCount.toLocaleString()} ${fam.blockCount === 1 ? "block" : "blocks"}`,
      "v4-family-metrics",
    );
    header.append(idTag, metrics);

    const rootLine = text("div", "", "v4-family-root-line");
    const rootLabel = text("span", "merkleRoot", "v4-family-root-label");
    const hashId = nextCopyTargetId(`fam-root-${jobId.slice(0, 8)}`);
    const hashCode = text("code", shortHash(fam.merkleRoot, 12, 8), "v4-family-hash");
    hashCode.id = hashId;
    hashCode.title = fam.merkleRoot;
    hashCode.dataset.copyValue = fam.merkleRoot;
    const copyControl = createCopyControl(
      hashId,
      `Copy ${fam.id} Merkle root`,
    );
    rootLine.append(rootLabel, hashCode, copyControl);

    const pills = text("div", "", "v4-family-pills");
    const packLabel = formatTilePackBadge(fam.tilePack);
    if (packLabel) {
      const tp = text("span", `TPK1 ${packLabel}`, "v4-meta-chip v4-chip-pack");
      pills.append(tp);
    }
    const validity = formatValidityBadge(fam.validUntil);
    if (validity) {
      const vp = text("span", validity.text, "v4-meta-chip v4-chip-validity");
      vp.dataset.validity = validity.state;
      pills.append(vp);
    }
    if (fam.encoding) {
      pills.append(text("span", fam.encoding, "v4-meta-chip v4-chip-codec"));
    }

    row.append(header, rootLine);
    if (pills.childElementCount > 0) row.append(pills);
    container.append(row);
  }
}

function updateLibraryCard(card: HTMLElement, item: JobCardState) {
  const { job } = item;
  const m = job.manifest!;
  const visibleState = job.served === false ? "retained" : job.state;
  if (card.dataset.state !== visibleState) card.dataset.state = visibleState;
  setText(card.querySelector(".preparation-card-heading h3"), job.name);
  setText(card.querySelector(".preparation-card-heading .state-badge"), visibleState);

  const accessBadge = card.querySelector<HTMLElement>(".access-badge");
  if (accessBadge) {
    const info = formatAccessBadge(getMapAccessPolicy(job.id));
    if (accessBadge.dataset.visibility !== info.visibility) {
      accessBadge.dataset.visibility = info.visibility;
    }
    setText(accessBadge, info.text);
  }

  const archiveMeta = job.archiveMeta;
  const fmtBadge = card.querySelector<HTMLElement>(".v4-format-badge");
  if (fmtBadge) {
    const fmt = formatArchiveBadge(archiveMeta, m);
    fmtBadge.dataset.format = fmt.isV4 ? "v4" : "v3";
    fmtBadge.title = fmt.detail;
    setText(fmtBadge, fmt.text);
  }
  const shardId = archiveMeta?.shard ?? m.shard ?? job.shard;
  const shardBadge = card.querySelector<HTMLElement>(".v4-shard-badge");
  if (shardBadge) {
    shardBadge.hidden = !shardId;
    if (shardId) {
      shardBadge.title = `Canonical z5 grid shard ${shardId}`;
      setText(shardBadge, shardId);
    }
  }
  const fipsBadge = card.querySelector<HTMLElement>(".v4-fips-badge");
  if (fipsBadge) {
    const fipsInfo = formatDirectFipsStatus(archiveMeta, job.served !== false);
    fipsBadge.dataset.tone = fipsInfo.tone;
    setText(fipsBadge, fipsInfo.text);
  }

  const familyDetails = card.querySelector<HTMLDetailsElement>(
    ".card-families-details",
  );
  if (familyDetails) {
    const families = archiveMeta?.families ?? [];
    familyDetails.hidden = families.length === 0;
    if (families.length > 0) {
      setText(
        familyDetails.querySelector("summary"),
        `Family Merkle Roots · ${families.length} ${families.length === 1 ? "family" : "families"}`,
      );
      const famSig = JSON.stringify(
        families.map((f) => [
          f.id,
          f.merkleRoot,
          f.bytes,
          f.blockCount,
          f.tilePack,
          f.validUntil,
        ]),
      );
      if (familyDetails.dataset.sig !== famSig) {
        familyDetails.dataset.sig = famSig;
        renderFamilyMerkleList(
          familyDetails.querySelector<HTMLElement>(".v4-family-list")!,
          job.id,
          families,
        );
      }
    }
  }

  const wsNote = card.querySelector<HTMLElement>(".card-workspace-note")!;
  wsNote.hidden = !job.workspace;
  if (job.workspace)
    setText(
      wsNote,
      `${job.workspace.mode === "nas-assisted" ? "NAS-assisted build" : "Working disk"} · ${job.workspace.location.label} · ${job.workspace.reason === "low-space" ? "selected for extra space" : "preferred workspace"}`,
    );

  const srcNote = card.querySelector<HTMLElement>(".card-source-note")!;
  srcNote.hidden = !job.sourcePlan;
  if (job.sourcePlan)
    setText(
      srcNote,
      `OSM source: ${job.sourcePlan.region.name} · ${bytes(job.sourcePlan.bytes)} PBF`,
    );

  setText(
    card.querySelector(".card-stats"),
    `${bytes(job.size!)} · z${m.minZoom}–${m.maxZoom} · ${[...(m.tileLayers ?? []), ...(m.rasters ?? []).map((r) => r.name)].join(", ") || "no display geometry"}`,
  );
  setText(card.querySelector(".card-caps"), m.capabilities.join(" · "));

  const servedNote = card.querySelector<HTMLElement>(".card-served-note")!;
  servedNote.hidden = job.served !== false;
  if (job.served === false)
    setText(
      servedNote,
      job.supersededBy
        ? "Replaced by a newer revision. File retained locally; no longer advertised or served."
        : "Not served. File retained locally.",
    );

  const links = card.querySelector<HTMLElement>(".card-links")!;
  const linkSpec =
    job.served === false
      ? []
      : [
          ...clientLinks({ maps: [job.id] }).map((link) => [
            `${link.label} ↗`,
            link.url,
          ]),
          ["Download .atlas", `/admin/maps/${job.id}.atlas`],
          ["Capabilities ↗", `/admin/maps/${job.id}/api/capabilities`],
        ];
  const linksSig = JSON.stringify([linkSpec, job.served !== false]);
  if (links.dataset.sig !== linksSig) {
    links.dataset.sig = linksSig;
    links.replaceChildren();
    for (const [label, url] of linkSpec) {
      const a = document.createElement("a");
      a.href = url!;
      a.textContent = label!;
      if (label!.startsWith("Download")) a.download = job.name + ".atlas";
      else {
        a.target = "_blank";
        a.rel = "noopener";
      }
      links.append(a);
    }
    if (job.served !== false) {
      const publish = document.createElement("button");
      publish.type = "button";
      publish.textContent = "Publish / retry Hashtree";
      publish.onclick = () => void publishMap(job.id);
      links.append(publish);
    }
  }

  // Source retention report <details> is created once and preserved open across updates.
  const retentionHost = card.querySelector<HTMLElement>(".card-retention-host")!;
  if (m.capabilities.includes("source-objects")) {
    if (!retentionHost.querySelector("details")) {
      const report = document.createElement("details");
      report.append(text("summary", "Source retention report"));
      let loaded = false;
      report.ontoggle = () => {
        if (!report.open || loaded) return;
        loaded = true;
        const body = text("p", "Reading report…", "quiet");
        report.append(body);
        void (async () => {
          const reader = new AtlasReader(
            new HttpSource(`/admin/maps/${job.id}.atlas`),
          );
          try {
            await reader.open();
            const c = await objectCatalog(reader);
            body.textContent = `${c.count.toLocaleString()} retained objects · ${Object.entries(
              c.report.counts,
            )
              .map(([k, n]) => `${n.toLocaleString()} ${k}`)
              .join(" · ")}. Source completeness: unknown.`;
            report.append(text("pre", JSON.stringify(c.report, null, 2)));
          } catch (e) {
            body.textContent = String(e);
            reportHostError(e, "Source retention report");
          } finally {
            reader.dispose();
          }
        })();
      };
      retentionHost.append(report);
    }
  } else {
    retentionHost.replaceChildren();
  }

  // Keep capabilityPanel mounted in place (it caches its own DOM element per snapshot).
  const capHost = card.querySelector<HTMLElement>(".card-capability-host")!;
  if (!m.composition) {
    const panel = capabilityPanel(job, cachedSources, async () => {
      await refresh();
    });
    if (capHost.firstElementChild !== panel) {
      capHost.replaceChildren(panel);
    }
  } else {
    capHost.replaceChildren();
  }

  // Update Package manifest <pre> ONLY when snapshot changed (never tears down open <details>).
  const manifestDetails = card.querySelector<HTMLDetailsElement>(
    ".card-manifest-details",
  )!;
  if (manifestDetails.dataset.snapshot !== m.snapshot) {
    manifestDetails.dataset.snapshot = m.snapshot;
    setText(manifestDetails.querySelector("pre"), JSON.stringify(m, null, 2));
  }

  const select = card.querySelector<HTMLLabelElement>(".host-compose-select")!;
  const check = select.querySelector<HTMLInputElement>("input")!;
  check.checked = composition.has(job.id);
  check.disabled = !!m.composition || job.served === false;
  if (m.composition)
    select.title =
      "Already a combined file; compose its original members to export again";
  else select.removeAttribute("title");
  check.onchange = () => {
    if (check.checked) composition.add(job.id);
    else composition.delete(job.id);
    updateComposition();
  };
  setText(select.querySelector("span"), `Compose ${job.name}`);

  const accessBtn = card.querySelector<HTMLButtonElement>(".card-access-btn");
  const reuse = card.querySelector<HTMLButtonElement>(".card-reuse-btn");
  const imagery = card.querySelector<HTMLButtonElement>(".card-imagery-btn");
  const serve = card.querySelector<HTMLButtonElement>(".card-serve-btn");
  const removeBtn = card.querySelector<HTMLButtonElement>(".card-delete-btn");
  if (accessBtn) {
    accessBtn.onclick = () => void openAccessDrawer(job.id, job.name);
  }
  if (reuse) {
    reuse.hidden = !!job.imageImport || !m.tileLayers?.length;
    reuse.onclick = () => void chooseSource("atlas", `atlas:${job.id}`);
  }
  if (imagery) {
    imagery.hidden = !!m.composition;
    imagery.onclick = () =>
      openRasterAmendment(
        job,
        [...(source ? [{ id: "demo", manifest: source }] : []), ...item.allReady],
        async () => {
          await refresh();
        },
      );
  }
  if (serve) {
    const serveLabel =
      job.served === false ? "Serve this revision again" : "Stop serving";
    if (!serve.disabled) setText(serve, serveLabel);
    serve.onclick = async () => {
      serve.disabled = true;
      try {
        await request("/admin/preparations/serve", {
          id: job.id,
          served: job.served === false,
        });
        await refresh();
      } catch (e) {
        serve.disabled = false;
        setText(serve, serveLabel);
        reportHostError(e, "Map library");
      }
    };
  }
  if (removeBtn) {
    updateDeleteButton(removeBtn, job);
  }
}

function createBuildCard(): HTMLElement {
  const card = text("article", "", "preparation-card build-job-card");
  const heading = text("div", "", "preparation-card-heading");
  heading.append(text("h3", ""), text("span", "", "state-badge"));
  const workspaceNote = text("p", "", "quiet build-workspace-note");
  const parkingBox = text("div", "", "build-parking-box");
  const message = text("p", "", "build-message");
  const retryNote = text("p", "", "quiet build-retry-note");
  const recoveryDetails = document.createElement("details");
  recoveryDetails.className = "build-recovery-details";
  recoveryDetails.append(text("summary", ""), text("div", "", "build-recovery-items"));
  const progressHost = text("div", "", "build-progress-host");
  const actions = text("div", "", "host-actions build-actions");
  const resumeBtn = text("button", "") as HTMLButtonElement;
  resumeBtn.type = "button";
  resumeBtn.className = "build-resume-btn";
  const cancelBtn = text("button", "") as HTMLButtonElement;
  cancelBtn.type = "button";
  cancelBtn.className = "build-cancel-btn";
  const deleteBtn = text("button", "", "host-danger build-delete-btn") as HTMLButtonElement;
  deleteBtn.type = "button";
  actions.append(resumeBtn, cancelBtn, deleteBtn);

  card.append(
    heading,
    workspaceNote,
    parkingBox,
    message,
    retryNote,
    recoveryDetails,
    progressHost,
    actions,
  );
  return card;
}

function updateBuildCard(card: HTMLElement, item: JobCardState) {
  const { job, view, previousPasses } = item;
  const visibleState = job.checkpointParking
    ? job.checkpointParking.phase === "parked"
      ? "paused · NAS"
      : "checkpoint transfer"
    : job.state;
  const dataState = job.checkpointParking ? "cancelled" : visibleState;
  if (card.dataset.state !== dataState) card.dataset.state = dataState;

  setText(card.querySelector(".preparation-card-heading h3"), job.name);
  setText(card.querySelector(".preparation-card-heading .state-badge"), visibleState);

  const wsNote = card.querySelector<HTMLElement>(".build-workspace-note")!;
  wsNote.hidden = !job.workspace;
  if (job.workspace)
    setText(
      wsNote,
      `${job.workspace.mode === "nas-assisted" ? "NAS-assisted build" : "Working disk"} · ${job.workspace.location.label} · ${job.workspace.reason === "low-space" ? "selected for extra space" : "preferred workspace"}`,
    );

  const parkingBox = card.querySelector<HTMLElement>(".build-parking-box")!;
  const msgEl = card.querySelector<HTMLElement>(".build-message")!;
  const retryNote = card.querySelector<HTMLElement>(".build-retry-note")!;
  const recoveryDetails = card.querySelector<HTMLDetailsElement>(
    ".build-recovery-details",
  )!;
  const progressHost = card.querySelector<HTMLElement>(".build-progress-host")!;
  const resumeBtn = card.querySelector<HTMLButtonElement>(".build-resume-btn")!;
  const cancelBtn = card.querySelector<HTMLButtonElement>(".build-cancel-btn")!;
  const deleteBtn = card.querySelector<HTMLButtonElement>(".build-delete-btn")!;

  if (job.checkpointParking) {
    const p = job.checkpointParking;
    parkingBox.hidden = false;
    msgEl.hidden = true;
    retryNote.hidden = true;
    recoveryDetails.hidden = true;
    progressHost.hidden = true;
    resumeBtn.hidden = true;
    cancelBtn.hidden = true;
    deleteBtn.hidden = true;

    let statusP = parkingBox.querySelector<HTMLParagraphElement>(".parking-status");
    let bar = parkingBox.querySelector<HTMLProgressElement>("progress");
    let errP = parkingBox.querySelector<HTMLParagraphElement>(".parking-err");
    let noteP = parkingBox.querySelector<HTMLParagraphElement>(".parking-note");
    if (!statusP) {
      statusP = text("p", "", "parking-status") as HTMLParagraphElement;
      bar = document.createElement("progress");
      errP = text("p", "", "parking-err") as HTMLParagraphElement;
      noteP = text(
        "p",
        "Local data is reclaimed only after SHA-256 verification. Resume and delete remain locked until checkpoints are restored.",
        "quiet parking-note",
      ) as HTMLParagraphElement;
      parkingBox.append(statusP, bar, errP, noteP);
    }
    setText(
      statusP,
      p.phase === "parked"
        ? "Build paused. Verified checkpoints are retained on the NAS. Restore them to the SSD before resuming."
        : `${p.phase === "verifying" ? "Verifying the NAS copy" : p.phase === "error" ? "Checkpoint transfer needs attention" : "Copying checkpoints to the NAS"} · ${bytes(p.completed)} / ${bytes(p.total)}${p.total ? ` · ${((100 * p.completed) / p.total).toFixed(1)}%` : ""}`,
    );
    bar!.max = p.total || 1;
    bar!.value = p.completed;
    bar!.setAttribute("aria-label", `${p.phase} checkpoints for ${job.name}`);
    errP!.hidden = !p.error;
    if (p.error) setText(errP, p.error);
    return;
  }

  parkingBox.hidden = true;
  msgEl.hidden = false;
  setText(
    msgEl,
    job.recovery?.nextAttemptAt
      ? job.progress.message
      : (job.error ?? job.progress.message),
  );

  retryNote.hidden = !job.recovery?.nextAttemptAt;
  if (job.recovery?.nextAttemptAt)
    setText(
      retryNote,
      `Retry scheduled ${new Date(job.recovery.nextAttemptAt).toLocaleString()}. You can stop this recovery with Remove from queue.`,
    );

  // Preserve open <details> for Recovery history across ticks!
  const hist = job.recovery?.history ?? [];
  recoveryDetails.hidden = !hist.length;
  if (hist.length) {
    setText(
      recoveryDetails.querySelector("summary"),
      `Recovery history · ${hist.length} failures`,
    );
    const itemsHost = recoveryDetails.querySelector<HTMLElement>(
      ".build-recovery-items",
    )!;
    const histSig = String(hist.length);
    if (itemsHost.dataset.sig !== histSig) {
      itemsHost.dataset.sig = histSig;
      itemsHost.replaceChildren(
        ...hist.map((attempt) =>
          text(
            "p",
            `${new Date(attempt.at).toLocaleString()} · ${attempt.action} · ${attempt.stage ?? "preparation"}${attempt.checkpointAt ? ` · checkpoint ${attempt.checkpointAt}` : ""}\n${attempt.error}`,
          ),
        ),
      );
    }
  }

  const isRunning = job.state === "running" || job.state === "cancelling";
  progressHost.hidden = !isRunning;
  if (isRunning) {
    let panel = progressHost.querySelector<HTMLElement>(".build-progress-panel");
    if (!panel) {
      panel = buildProgressPanel(job, view, previousPasses);
      progressHost.append(panel);
    } else {
      updateProgressPanel(panel, job, view, previousPasses);
    }
  } else {
    progressHost.replaceChildren();
  }

  const canResume = ["failed", "cancelled"].includes(job.state);
  resumeBtn.hidden = !canResume;
  if (canResume) {
    setText(
      resumeBtn,
      job.cachedSource || job.imageImport || job.archiveImport
        ? "Resume saved build"
        : "Queue again",
    );
    resumeBtn.disabled = false;
    resumeBtn.onclick = async () => {
      resumeBtn.disabled = true;
      try {
        await request(`/admin/preparations/${job.id}/resume`, {});
        await refresh();
      } catch (e) {
        el("message").textContent = String(e);
        reportHostError(e, "Build queue");
        resumeBtn.disabled = false;
      }
    };
  }

  const canCancel = isRunning || job.state === "queued";
  cancelBtn.hidden = !canCancel;
  if (canCancel) {
    setText(
      cancelBtn,
      job.state === "queued"
        ? "Remove from queue"
        : job.state === "cancelling"
          ? "Stopping…"
          : job.cachedSource || job.imageImport || job.archiveImport
            ? "Stop & keep checkpoints"
            : "Cancel preparation",
    );
    cancelBtn.disabled = job.state === "cancelling";
    cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      try {
        await request(`/admin/preparations/${job.id}/cancel`, {});
        await refresh();
      } catch (e) {
        el("message").textContent = String(e);
        reportHostError(e, "Build queue");
        cancelBtn.disabled = false;
      }
    };
  }

  const canDelete = ["cancelled", "failed", "deleting"].includes(job.state);
  deleteBtn.hidden = !canDelete;
  if (canDelete) updateDeleteButton(deleteBtn, job);
}

function jobs(values: PreparationJob[]) {
  exportJobs = values;
  const views = new Map<string, CompilerObservation>();
  values = orderBuildJobs(values).map((job) => {
    const view = currentObservation(observations.get(job.id), job);
    const key = `${job.id}:${job.createdAt}`;
    if (!["running", "cancelling"].includes(job.state)) {
      passHistories.delete(key);
      return job;
    }
    const history = passHistories.get(key) ?? new CompilerPassHistory();
    passHistories.set(key, history);
    for (const pass of view?.previousPasses ?? []) history.record(pass);
    const progress = view?.progress ?? job.progress;
    history.record(progress);
    if (view) views.set(job.id, view);
    return { ...job, progress };
  });
  hostActivity(
    "Build",
    "builds",
    values.map((j) => ({
      id: j.id,
      name: j.name,
      state: j.checkpointParking
        ? j.checkpointParking.phase === "parked"
          ? "cancelled"
          : j.checkpointParking.phase === "error"
            ? "failed"
            : "running"
        : j.state,
      message: j.error ?? j.progress.message,
    })),
  );
  activeBuild = values.some((j) => ["running", "cancelling"].includes(j.state));
  for (const id of composition)
    if (
      !values.some(
        (j) => j.id === id && j.state === "ready" && j.served !== false,
      )
    )
      composition.delete(id);
  updateComposition();
  const identity = JSON.stringify([values, cachedSources]);
  if (identity === lastJobs) return;
  lastJobs = identity;

  const allReady = values
    .filter((j) => j.state === "ready" && j.manifest)
    .map((j) => ({ id: j.id, manifest: j.manifest! }));

  const readyItems: JobCardState[] = [];
  const activeItems: JobCardState[] = [];
  for (const job of values) {
    const state: JobCardState = {
      job,
      view: views.get(job.id),
      previousPasses: passHistories
        .get(`${job.id}:${job.createdAt}`)
        ?.previous(job.progress.stage),
      allReady,
    };
    if (job.state === "ready" && job.manifest) readyItems.push(state);
    else activeItems.push(state);
  }

  const list = el("jobs"),
    library = el("library");

  patchKeyedList(list, activeItems, {
    key: (item) => item.job.id,
    create: () => createBuildCard(),
    update: updateBuildCard,
    empty: () =>
      text(
        "p",
        "No queued or running preparations. Fast imports and excerpts run alongside long PBF builds and continue when you leave this page.",
        "quiet",
      ),
  });

  patchKeyedList(library, readyItems, {
    key: (item) => item.job.id,
    create: createLibraryCard,
    update: updateLibraryCard,
    empty: () =>
      text(
        "p",
        "Your prepared excerpts will appear here, ready to serve and download.",
        "quiet",
      ),
  });

  setText(
    el("library-count"),
    String(readyItems.length).padStart(2, "0"),
  );
}

async function refresh() {
  if (loading) return;
  loading = true;
  try {
    const r = await fetch("/admin/preparations", { cache: "no-store" });
    if (r.status === 401) {
      document.dispatchEvent(new Event("atlas-admin-auth-required"));
      return;
    }
    if (!r.ok) throw new Error(await r.text());
    const data = await r.json();
    // An optional read-only bridge can observe a compiler started before structured progress existed.
    if (
      Date.now() >= nextObservationRead &&
      data.jobs.some((j: PreparationJob) => j.state === "running")
    ) {
      nextObservationRead = Date.now() + 15000;
      try {
        const obs = await fetch("/compiler-progress.json", {
          signal: AbortSignal.timeout(2500),
        });
        if (obs.status === 404) nextObservationRead = Date.now() + 60000;
        if (obs.ok) {
          const value = await obs.json();
          if (value.schema === 1 && Array.isArray(value.observations))
            observations = new Map(
              value.observations.map((v: CompilerObservation) => [v.id, v]),
            );
        }
      } catch {
        /* Native job progress remains available. */
      }
    }
    baseSourceBytes = data.sourceBytes ?? 0;
    const identity = JSON.stringify([cachedSources, atlasSources]);
    oceanSource = data.oceanSource ?? undefined;
    cachedSources = data.cachedSources ?? [];
    atlasSources = data.atlasSources ?? [];
    jobs(data.jobs);
    compilerReady = data.globalSource.ready;
    if (identity !== JSON.stringify([cachedSources, atlasSources])) {
      const previous = sourceValue();
      populateSources();
      if (initialized && sourceValue() !== previous) {
        configureSource(true);
        if (previewLoaded) void switchPreview();
      }
    }
    storage =
      typeof data.storage?.availableBytes === "number"
        ? data.storage
        : undefined;
    if (!storage)
      el("storage-free").textContent =
        "Server disk information is unavailable. Preparation will check again before starting.";
    renderStorage();
    el("work-storage").textContent =
      data.workStorage?.policy !== "map-disk" && data.workStorage?.location
        ? `New cached-PBF builds: ${data.workStorage.policy === "always" ? "always use" : "overflow to"} ${data.workStorage.location.label}${data.workStorage.location.kind === "network" ? " · NAS assistance; databases stay on the map disk" : ""}. Server checks both locations before starting.`
        : "New builds use the map disk for temporary files.";
    return data;
  } catch (e) {
    el("message").textContent = String(e);
    reportHostError(e, "Preparations");
  } finally {
    loading = false;
  }
}

/** Configure checkboxes & defaults for the selected source.
 * When `preserveEdits` is true (switching source types), preserve the user's map name & drawn polygon! */
function configureSource(preserveEdits = false) {
  const current = scope(),
    a = current.available;
  const previousChecked = new Map<string, boolean>();
  if (preserveEdits) {
    for (const [k, input] of fields) previousChecked.set(k, input.checked);
  }
  for (const k of ["layers", "labels", "profiles", "queries", "features"])
    for (const row of el(k).querySelectorAll("label")) row.remove();
  fields.clear();
  el<HTMLSelectElement>("boundary-depth").value = "";
  el<HTMLInputElement>("compact-world").checked = false;
  el("source").textContent = cached()
    ? (cachedSource()?.name ?? "No verified PBF yet")
    : remotePbf()
      ? "Geofabrik regional download"
      : (selectedManifest()?.name ?? "No Atlas map available");
  el("source-note").textContent = cached()
    ? "Extract any area covered by this file. The planet covers the world; a regional PBF only covers its region. No download is needed. Larger builds use disk-backed, resumable stages."
    : remotePbf()
      ? "Draw your area. We find and download one covering regional PBF, then crop and compile it on this server."
      : "Create a smaller package from this Atlas map. Only its existing area, zoom levels and capabilities are available; missing data cannot be added.";
  if (global() && !compilerReady)
    el("source-note").textContent +=
      " PBF tools (Osmium and Cargo) are unavailable on this server.";

  const nameInput = el<HTMLInputElement>("name");
  const nextDefaultName = global()
    ? "My OSM excerpt"
    : `${selectedManifest()?.name ?? "Atlas"} excerpt`;
  const currentName = nameInput.value.trim();
  if (!preserveEdits || !currentName || currentName === lastAutoName) {
    nameInput.value = nextDefaultName;
  }
  lastAutoName = nextDefaultName;

  for (const k of ["min", "max"]) {
    const input = el<HTMLInputElement>(k);
    input.min = String(current.minZoom);
    input.max = String(current.maxZoom);
    if (preserveEdits && input.value) {
      const clamped = Math.max(
        current.minZoom,
        Math.min(current.maxZoom, Number(input.value)),
      );
      input.value = String(clamped);
    } else {
      input.value = String(k === "min" ? current.minZoom : current.maxZoom);
    }
  }
  for (const [k, label] of [
    ["land", "Landscape"],
    ["water", "Lakes & rivers"],
    ["roads", "Roads & paths"],
    ["railways", "Railways"],
    ["buildings", "Buildings & heights"],
    ["peaks", "Mountain geometry"],
  ]) {
    const key = `layer-${k}`;
    checkbox(
      "layers",
      key,
      label!,
      a.layers.includes(k as MapLayer),
      previousChecked.get(key) ?? true,
    );
  }
  checkbox(
    "layers",
    "ocean",
    "Sea polygons · separate coastline snapshot",
    !!oceanSource && sourceValue().startsWith("cached:"),
    previousChecked.get("ocean") ?? true,
  );
  const oceanNote = text(
    "p",
    sourceValue().startsWith("cached:") && oceanSource
      ? "Sea polygons fill the ocean around coasts and islands. They use the separate coastline snapshot; keep this checked for blue seas."
      : global()
        ? oceanSource
          ? "Lakes and rivers are included above. For blue seas, use a retained PBF from Prepare → Source files & downloads with Sea polygons enabled."
          : "Lakes and rivers are included above. Blue seas need an assembled coastline source configured on this server; coastline lines alone do not fill the ocean."
        : "This excerpt reuses the source map’s water data. It includes sea fill only if the source map already contains it.",
  );
  oceanNote.id = "build-ocean-note";
  el("layers").querySelector("#build-ocean-note")?.remove();
  oceanNote.className = "hint";
  el("layers").append(oceanNote);
  for (const [k, label] of [
    ["places", "Cities & villages"],
    ["streets", "Street names"],
    ["pois", "POI labels"],
  ])
    checkbox("labels", k!, label!, a.labels, previousChecked.get(k!) ?? true);
  for (const [k, label] of [
    ["walking", "Walking"],
    ["cycling", "Cycling"],
    ["driving", "Driving"],
  ]) {
    const key = `profile-${k}`;
    checkbox(
      "profiles",
      key,
      label!,
      a.profiles.includes(k as TransportMode),
      previousChecked.get(key) ?? false,
    );
  }
  checkbox(
    "queries",
    "search",
    "Location search",
    a.search,
    previousChecked.get("search") ?? false,
  );
  checkbox(
    "queries",
    "reverse",
    "Nearest street / reverse geocoding",
    a.reverse,
    previousChecked.get("reverse") ?? false,
  );
  checkbox(
    "queries",
    "ai-scene",
    "AI scene · bridges, islands & water relationships",
    !!a.aiScene,
    previousChecked.get("ai-scene") ?? false,
  );
  checkbox(
    "queries",
    "query-peaks",
    "Peak queries",
    a.peaks,
    previousChecked.get("query-peaks") ?? false,
  );
  for (const [k, label] of [
    ["water", "Lakes & water"],
    ["buildings", "Buildings"],
    ["railways", "Railways"],
    ["roads", "Roads & paths"],
    ["land", "Landscape"],
    [
      "objects",
      "Analysis source · tagged objects, site outlines, coasts & relationships",
    ],
    [
      "boundaries",
      "Administrative areas · countries, municipalities & districts",
    ],
  ]) {
    const key = `feature-${k}`;
    checkbox(
      "features",
      key,
      label!,
      a.featureKinds.includes(k as FeatureKind),
      previousChecked.get(key) ?? false,
    );
  }
  el("global-controls").hidden = !remotePbf();
  el("britain").hidden = !global();
  el("fit").textContent = global() ? "Fit world" : "Fit source";
  const local = el<HTMLSelectElement>(
    "provider",
  ).querySelector<HTMLOptionElement>('option[value="local"]')!;
  local.disabled = global() || !selectedManifest();
  if (global() || !selectedManifest())
    el<HTMLSelectElement>("provider").value = "openfreemap";
  if (!preserveEdits) el<HTMLSelectElement>("preset").value = "view";
  sourcePlan = undefined;
  el("source-plan").textContent = "Draw an area to find its source.";
  if (preserveEdits) {
    if (polygonOutsideScope()) {
      const msg =
        "Preserved your drawn polygon, but it lies outside this Atlas map’s bounds. Switch back to a PBF source or draw a new area inside the blue dashed outline.";
      el("message").textContent = msg;
      reportHostNotice(msg, "Source changed");
    }
    update();
  } else {
    clear();
  }
}

async function chooseSource(kind: string, value: string) {
  await refresh();
  document.querySelector<HTMLInputElement>(
    `input[name="build-source-kind"][value="${kind}"]`,
  )!.checked = true;
  populateSources();
  const select = el<HTMLSelectElement>("data-source");
  if (![...select.options].some((o) => o.value === value)) {
    configureSource(true);
    const msg = "This source is no longer available.";
    el("message").textContent = msg;
    reportHostError(msg, "Build source");
    return;
  }
  select.value = value;
  configureSource(true);
  showHostSection("prepare");
  await switchPreview();
}

function updateDeleteButton(button: HTMLButtonElement, job: PreparationJob) {
  setText(
    button,
    job.state === "ready" ? "Delete dataset…" : "Delete build…",
  );
  button.onclick = () => {
    pendingDelete = job;
    document.getElementById("dataset-delete-description")!.textContent =
      `${job.name}${job.size ? " · " + storageSize(job.size) : " · saved build and checkpoints"}`;
    document.getElementById("dataset-delete-error")!.textContent = "";
    (
      document.getElementById("dataset-delete-dialog") as HTMLDialogElement
    ).showModal();
  };
}

function deleteButton(job: PreparationJob) {
  const button = text(
    "button",
    job.state === "ready" ? "Delete dataset…" : "Delete build…",
    "host-danger",
  ) as HTMLButtonElement;
  button.type = "button";
  updateDeleteButton(button, job);
  return button;
}

let pendingDelete: PreparationJob | undefined;
function setupDeletion() {
  const dialog = document.getElementById(
    "dataset-delete-dialog",
  ) as HTMLDialogElement;
  const button = document.getElementById(
    "dataset-delete-confirm",
  ) as HTMLButtonElement;
  button.onclick = async () => {
    if (!pendingDelete) return;
    const job = pendingDelete;
    button.disabled = true;
    try {
      await request(`/admin/preparations/${job.id}/delete`, {});
      dialog.close();
      pendingDelete = undefined;
      el("library-message").textContent =
        `Deleted ${job.name}. Source PBF files were kept.`;
      await refresh();
      update();
    } catch (error) {
      document.getElementById("dataset-delete-error")!.textContent =
        String(error);
      reportHostError(error, "Delete dataset");
    } finally {
      button.disabled = false;
    }
  };
}

export async function startBuilder(options: { lazyPreview?: boolean } = {}) {
  document.addEventListener("atlas-jobs-changed", () => void refresh());
  updateComposition();
  el("storage-refresh").onclick = async () => {
    const button = el<HTMLButtonElement>("storage-refresh");
    button.disabled = true;
    try {
      await refresh();
      update();
    } finally {
      button.disabled = false;
    }
  };
  const data = await refresh();
  if (!data) return;
  source = data.source ?? null;
  installedScope =
    source && data.available
      ? { ...source, available: data.available }
      : null;
  globalScope = data.globalSource;

  // Choose sensible initial source kind (handles both base-map and cold-start empty-library modes).
  if (!cachedSources.length) {
    const initialKind = source || atlasSources.length ? "atlas" : "geofabrik";
    document.querySelector<HTMLInputElement>(
      `input[name="build-source-kind"][value="${initialKind}"]`,
    )!.checked = true;
  }
  if (sourceKind() === "atlas" && selectedManifest())
    el<HTMLSelectElement>("provider").value = "local";
  populateSources();
  const presetSelect = el<HTMLSelectElement>("preset");
  presetSelect.replaceChildren();
  for (const group of ["World", "Your area"] as const) {
    const groupEl = document.createElement("optgroup");
    groupEl.label = group;
    for (const preset of PREPARATION_PRESETS.filter((p) => p.group === group))
      groupEl.append(new Option(preset.label, preset.id));
    presetSelect.append(groupEl);
  }
  presetSelect.append(new Option("Custom selection", "custom"));
  const v4ProfilesHost = document.getElementById("prepare-v4-profiles");
  if (v4ProfilesHost) {
    v4ProfilesHost.replaceChildren();
    for (const profile of V4_CAPABILITY_PROFILES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "v4-profile-chip";
      btn.dataset.v4Profile = profile.id;
      btn.setAttribute("aria-pressed", "false");
      btn.title = profile.subtitle;
      const titleSpan = text("strong", profile.label);
      const subSpan = text("small", profile.subtitle);
      btn.append(titleSpan, subSpan);
      btn.onclick = () => applyV4CapabilityProfile(profile.id);
      v4ProfilesHost.append(btn);
    }
  }

  const shardPresetsHost = document.getElementById("prepare-shard-presets");
  if (shardPresetsHost) {
    shardPresetsHost.replaceChildren();
    for (const preset of CANONICAL_Z5_QUICK_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "shard-preset-chip";
      btn.dataset.shard = preset.shard;
      btn.setAttribute("aria-pressed", "false");
      btn.title = preset.regionNote;
      const code = text("code", preset.shard);
      const name = text("span", preset.title);
      btn.append(code, name);
      btn.onclick = () => applyCanonicalZ5Shard(preset.shard);
      shardPresetsHost.append(btn);
    }
  }

  const shardInput = document.getElementById(
    "prepare-shard-input",
  ) as HTMLInputElement | null;
  const shardApply = document.getElementById(
    "prepare-shard-apply",
  ) as HTMLButtonElement | null;
  const shardClear = document.getElementById(
    "prepare-shard-clear",
  ) as HTMLButtonElement | null;
  if (shardInput) {
    shardInput.addEventListener("input", () => {
      if (activeShard && shardInput.value.trim() !== activeShard) {
        activeShard = undefined;
      }
      update();
    });
    shardInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyCanonicalZ5Shard(shardInput.value);
      }
    });
  }
  if (shardApply && shardInput) {
    shardApply.onclick = () => applyCanonicalZ5Shard(shardInput.value);
  }
  if (shardClear) {
    shardClear.onclick = () => {
      activeShard = undefined;
      if (shardInput) shardInput.value = "";
      el("message").textContent =
        "Cleared canonical z5 shard lock. Draw or adjust a custom polygon above.";
      update();
    };
  }
  initialized = true;
  configureSource(false);
  setupDeletion();

  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    'a[href="#sources"]',
  ))
    link.onclick = () => {
      (document.getElementById("sources") as HTMLDetailsElement).open = true;
    };
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    'input[name="build-source-kind"]',
  ))
    radio.onchange = async () => {
      populateSources();
      configureSource(true);
      if (previewLoaded) await switchPreview();
    };
  el("britain").onclick = () => {
    activeShard = undefined;
    points = [
      [-8.5, 49.75],
      [2, 49.75],
      [2, 61],
      [-8.5, 61],
    ];
    closed = true;
    mode = null;
    el<HTMLInputElement>("name").value = "Britain area";
    preview?.fitArea([-8.5, 49.75, 2, 61]);
    el("message").textContent =
      "Britain starter rectangle: includes Ireland and nearby coasts. Refine the area or draw a polygon, choose capabilities, then start when ready.";
    update();
  };
  for (const k of ["rect", "polygon"] as const)
    el(k).onclick = () => {
      activeShard = undefined;
      mode = k;
      points = [];
      closed = false;
      update();
      el("map").querySelector("canvas")?.focus();
    };
  el("finish").onclick = finish;
  el("clear").onclick = clear;
  el("undo").onclick = () => {
    points.pop();
    closed = false;
    mode = "polygon";
    update();
  };
  el("fit").onclick = () => preview?.fit();
  el("view").onclick = () => {
    if (!preview) return;
    const b = preview.view(),
      s = scope().bounds,
      w = Math.max(b[0], s[0]),
      south = Math.max(b[1], s[1]),
      e = Math.min(b[2], s[2]),
      n = Math.min(b[3], s[3]);
    if (w >= e || south >= n) {
      const msg = "This view is outside the installed source.";
      el("message").textContent = msg;
      reportHostError(msg, "Area drawing");
      return;
    }
    activeShard = undefined;
    points = [
      [w, south],
      [e, south],
      [e, n],
      [w, n],
    ];
    finish();
  };
  el("provider").onchange = () => void switchPreview();
  el("preset").onchange = async () => {
    const preset = preparationPreset(el<HTMLSelectElement>("preset").value);
    if (!preset) {
      update();
      return;
    }
    if (preset.world) {
      activeShard = undefined;
      const planet = cachedSources.find((s) => s.kind === "planet");
      if (planet) {
        document.querySelector<HTMLInputElement>(
          'input[name="build-source-kind"][value="cached"]',
        )!.checked = true;
        populateSources();
        el<HTMLSelectElement>("data-source").value = `cached:${planet.id}`;
        configureSource(true);
      }
      points = [
        [-180, -85],
        [180, -85],
        [180, 85],
        [-180, 85],
      ];
      closed = true;
      mode = null;
      el<HTMLInputElement>("name").value = preset.label;
    }
    for (const [key, input] of fields)
      input.checked =
        !input.disabled &&
        (preset.fields === "all" || preset.fields.includes(key));
    const current = scope();
    el<HTMLInputElement>("min").value = String(current.minZoom);
    el<HTMLInputElement>("max").value = String(
      Math.max(current.minZoom, Math.min(current.maxZoom, preset.maxZoom)),
    );
    el<HTMLSelectElement>("boundary-depth").value = String(
      preset.boundaryMaxAdminLevel ?? "",
    );
    el<HTMLInputElement>("compact-world").checked = !!preset.compactWorld;
    el<HTMLSelectElement>("preset").value = preset.id;
    update();
    if (preset.world && previewLoaded) await switchPreview();
  };
  for (const id of ["min", "max", "boundary-depth", "compact-world"])
    el(id).addEventListener("input", () => {
      el<HTMLSelectElement>("preset").value = "custom";
      update();
    });
  el<HTMLFormElement>("form").onsubmit = async (event) => {
    event.preventDefault();
    if (el<HTMLButtonElement>("submit").disabled) return;
    if (remotePbf() && (!sourcePlan || planKey !== sourceKey())) return;
    submitting = true;
    update();
    try {
      await request("/admin/preparations", {
        ...selection(),
        ...(activeShard ? { shard: activeShard } : {}),
        ...(atlasSource() ? { sourceAtlasId: atlasSource()!.id } : {}),
        ...(cached()
          ? {
              cachedSourceId:
                el<HTMLSelectElement>("data-source").value.slice(7),
            }
          : {}),
        ...(remotePbf()
          ? {
              sourcePlanId: sourcePlan!.id,
              maxSourceBytes: sourceArea().maxSourceBytes,
            }
          : {}),
      });
      el("message").textContent =
        "Preparation queued. Fast jobs run concurrently with long PBF builds and continue when you leave this page.";
      await refresh();
    } catch (e) {
      el("message").textContent = String(e);
      reportHostError(e, "Start preparation");
    } finally {
      submitting = false;
      update();
    }
  };
  el("data-source").onchange = async () => {
    configureSource(true);
    if (previewLoaded) await switchPreview();
  };
  document.addEventListener(
    "atlas-source-prepare",
    (event) =>
      void chooseSource("cached", `cached:${(event as CustomEvent).detail.id}`),
  );
  document.addEventListener("atlas-coverage-prepare", (event) => {
    void (async () => {
      type CoveragePrepareDetail = Partial<CoverageRequest> & {
        polygon: Polygon;
        families?: string[];
        family?: string;
        paddingCells?: number;
        suggestedName?: string;
        cachedSourceId?: string;
        zoom?: number;
      };
      const req = (event as CustomEvent<CoveragePrepareDetail>).detail;
      if (!req?.polygon?.length) return;
      await refresh();
      showHostSection("prepare");

      const matchedCached = req.cachedSourceId
        ? cachedSources.find((s) => s.id === req.cachedSourceId)
        : undefined;
      const planet = cachedSources.find((s) => s.kind === "planet");
      const chosenCached = matchedCached ?? planet;
      await chooseSource(
        chosenCached ? "cached" : "geofabrik",
        chosenCached ? `cached:${chosenCached.id}` : "global",
      );

      for (const field of fields.values()) field.checked = false;
      const requestedFamilies = req.families?.length
        ? req.families
        : req.family
          ? [req.family]
          : [];
      const keysForFamily = (family: string): string[] =>
        family.startsWith("tile:")
          ? [`layer-${family.slice(5)}`]
          : family.startsWith("routing:")
            ? [`profile-${family.slice(8)}`]
            : family === "labels"
              ? ["places", "streets", "pois"]
              : family === "search" || family === "addresses"
                ? ["search", "reverse"]
                : family === "ai-scene"
                  ? ["ai-scene"]
                  : family === "query" || family === "peaks"
                    ? ["query-peaks"]
                    : family.startsWith("features:")
                      ? [`feature-${family.slice(9)}`]
                      : family === "features"
                        ? [
                            "feature-water",
                            "feature-buildings",
                            "feature-roads",
                            "feature-railways",
                            "feature-land",
                          ]
                        : [`feature-${family}`];

      for (const family of requestedFamilies) {
        for (const key of keysForFamily(family)) {
          const field = fields.get(key);
          if (field && !field.disabled) field.checked = true;
        }
      }
      if (requestedFamilies.includes("tile:water")) {
        const oceanField = fields.get("ocean");
        if (oceanField && !oceanField.disabled) oceanField.checked = true;
      }

      activeShard = undefined;
      points = structuredClone(req.polygon);
      closed = true;
      mode = null;

      if (typeof req.paddingCells === "number" && Number.isFinite(req.paddingCells)) {
        const padSelect = el<HTMLSelectElement>("padding");
        const exact = String(Math.max(0, Math.round(req.paddingCells)));
        if ([...padSelect.options].some((o) => o.value === exact)) {
          padSelect.value = exact;
        } else {
          padSelect.value = req.paddingCells >= 3 ? "4" : req.paddingCells >= 2 ? "2" : req.paddingCells >= 1 ? "1" : "0";
        }
      }

      const singleFamily =
        requestedFamilies.length === 1 ? requestedFamilies[0]! : undefined;
      el<HTMLInputElement>("name").value =
        req.suggestedName?.trim() ||
        (singleFamily ? `Coverage · ${singleFamily}` : "Volunteer contribution chunk");
      el<HTMLSelectElement>("preset").value = "custom";
      el<HTMLInputElement>("min").value = "0";
      const targetMaxZoom =
        typeof req.zoom === "number" && Number.isFinite(req.zoom)
          ? Math.max(0, Math.min(16, Math.round(req.zoom)))
          : 16;
      el<HTMLInputElement>("max").value = String(
        singleFamily?.startsWith("tile:") || typeof req.zoom === "number"
          ? targetMaxZoom
          : 16,
      );

      showHostSection("prepare");
      await ensureBuilderPreview();
      const bbox: [number, number, number, number] = [
        Math.min(...points.map((p) => p[0])),
        Math.min(...points.map((p) => p[1])),
        Math.max(...points.map((p) => p[0])),
        Math.max(...points.map((p) => p[1])),
      ];
      preview?.fitArea(bbox);
      requestAnimationFrame(() => preview?.fitArea(bbox));
      update();
      el("message").textContent = req.suggestedName
        ? "Volunteer contribution chunk loaded in Prepare with z11-aligned bounds, capabilities, and seam padding. Review the PBF source before starting."
        : "Area and capability copied from coverage planning. Review the source and options before starting. A different source snapshot may not stitch with existing routing.";
      reportHostNotice(
        `Loaded "${el<HTMLInputElement>("name").value}" into Prepare.`,
        "Prepare",
      );
    })().catch((e) => {
      el("message").textContent = String(e);
      reportHostError(e, "Coverage transfer");
    });
  });
  el("form").addEventListener("input", update);
  el("form").addEventListener("change", update);
  el("jump").onclick = () => {
    const parts = el<HTMLInputElement>("coordinates")
      .value.split(",")
      .map((v) => v.trim());
    const [lat, lon] = parts.map(Number);
    if (
      parts.length !== 2 ||
      parts.some((v) => !v) ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat!) > 85 ||
      Math.abs(lon!) > 180
    ) {
      const msg = "Enter latitude, longitude; for example 43.735, 7.423.";
      el("message").textContent = msg;
      reportHostError(msg, "Coordinates");
      return;
    }
    preview?.focus([lon!, lat!]);
  };
  el("check-source").onclick = async () => {
    checking = true;
    const key = sourceKey();
    update();
    el("source-plan").textContent =
      "Finding a covering region and checking download size…";
    try {
      const plan = (await request(
        "/admin/preparations/source-plan",
        sourceArea(),
      )) as PbfPlan;
      if (!remotePbf() || key !== sourceKey()) {
        el("source-plan").textContent =
          "Selection changed or source plan expired. Check the PBF source again.";
        return;
      }
      sourcePlan = plan;
      planKey = key;
      const card = el("source-plan"),
        link = document.createElement("a");
      link.href = plan.region.url;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "Source PBF ↗";
      card.replaceChildren(
        text("h3", plan.region.name),
        text(
          "p",
          `${bytes(plan.bytes)} source download · published ${new Date(plan.lastModified).toLocaleDateString()}`,
        ),
        text(
          "p",
          "The entire regional PBF is needed before cropping. A verified copy already on this server will be reused. This plan is valid for 30 minutes.",
        ),
        link,
      );
    } catch (e) {
      sourcePlan = undefined;
      el("source-plan").textContent = String(e);
      reportHostError(e, "Geofabrik source");
    } finally {
      checking = false;
      update();
    }
  };

  // Lazy preview: only create MapLibre when #prepare tab is actually active!
  if (!options.lazyPreview || activeHostTab() === "prepare") {
    await switchPreview();
  }
  if (
    new URL(location.href).searchParams.get("area") === "britain" &&
    cachedSource()?.kind === "planet"
  )
    el<HTMLButtonElement>("britain").click();

  // SSE push updates instead of a perpetual 1.5s polling loop!
  const triggerRefresh = () => {
    void refresh().then(() => update());
  };
  onAdminEvent("preparations", triggerRefresh);
  onAdminEvent("sources", triggerRefresh);
  onAdminEventsFallback(triggerRefresh);
}
