import type { MapLayer, TransportMode } from "../../../packages/format/src/index";
import type { FeatureKind } from "../../../packages/features/src/index";
import type { Polygon } from "../../../packages/offline/src/geometry";
import {
  isCanonicalZ5ShardId,
  shardPolygon,
  shardsForBounds,
} from "../../../packages/provisioning/src/shards";
import {
  CONTINENTS,
  z5LandMaskSummary,
  type ContinentId,
} from "../../../packages/provisioning/src/z5-land-mask";
import type { SourceJob } from "../../../packages/provisioning/src/source-cache";
import {
  apiJson,
  copyToClipboard,
  createEl,
  fetchCanonicalSnapshot,
  getCanonicalSnapshotCache,
  onCanonicalSnapshotChange,
  publishLocalSources,
  type CachedSourceSummary,
  type CanonicalSnapshotAdminResponse,
  type CoverageCell,
  type NetworkCoverageResponse,
  type PreparationsPayload,
} from "./host-api";
import { storageSize } from "./host-budget";
import { patchKeyedList, setText } from "./host-dom";
import { createPreview, type HostPreview } from "./host-preview";
import {
  openActivityDrawer,
  publishActivityGroup,
  switchTab,
  type DrawerHandle,
} from "./host-shell";
import { storageRequest } from "./host-storage";
import { reportHostError, reportHostNotice } from "./host-toast";
import {
  buildCogImportCommand,
  buildDemImportCommand,
  buildGtfsImportCommand,
  buildPoiImportCommand,
  describeCanonicalZ5Shard,
  shortHash,
} from "./host-v4-helpers";
import type { ValidationController } from "./host-validation";

export type CreateTemplateId =
  | "world-overview"
  | "world-ocean"
  | "world-geometry"
  | "world-geometry-driving"
  | "world-nav-driving"
  | "regional-nav"
  | "regional-full"
  | "optional-upload";

export type OceanScopeOptionId =
  | "world"
  | "europe"
  | "emea"
  | "north-america"
  | "asia"
  | "south-america"
  | "africa"
  | "oceania";

const OCEAN_SCOPE_META: Record<
  OceanScopeOptionId,
  { label: string; defaultName: string; estimate: string }
> = {
  world: {
    label: "All World",
    defaultName: "Global Ocean & Coastlines (z0–14)",
    estimate: "~1.2 GiB",
  },
  europe: {
    label: "Europe",
    defaultName: "Europe Ocean & Coastlines (z0–14)",
    estimate: "~250 MiB",
  },
  emea: {
    label: "EMEA",
    defaultName: "EMEA Ocean & Coastlines (z0–14)",
    estimate: "~420 MiB",
  },
  "north-america": {
    label: "North America",
    defaultName: "North America Ocean & Coastlines (z0–14)",
    estimate: "~380 MiB",
  },
  asia: {
    label: "Asia",
    defaultName: "Asia Ocean & Coastlines (z0–14)",
    estimate: "~420 MiB",
  },
  "south-america": {
    label: "South America",
    defaultName: "South America Ocean & Coastlines (z0–14)",
    estimate: "~180 MiB",
  },
  africa: {
    label: "Africa",
    defaultName: "Africa Ocean & Coastlines (z0–14)",
    estimate: "~140 MiB",
  },
  oceania: {
    label: "Oceania",
    defaultName: "Oceania Ocean & Coastlines (z0–14)",
    estimate: "~240 MiB",
  },
};

export type SourceMode = "compile" | "mirror";
type AreaPickMode = "shard" | "rect" | "polygon";

export interface CreateCanonicalBannerState {
  visible: boolean;
  state: "unpinned" | "cached" | "missing" | "regional";
  pillText: string;
  pillClass: string;
  pillHidden: boolean;
  regionalBadgeText?: string;
  note: string;
  showDownloadButton: boolean;
  showUseBasecaseButton: boolean;
  showConfigureLink: boolean;
  canonicalSourceId?: string;
  revision?: string;
}

export function resolveCreateCanonicalState(args: {
  activeTemplate: CreateTemplateId;
  sourceMode: SourceMode;
  snapshot: CanonicalSnapshotAdminResponse | null;
  selectedSourceValue: string;
  cachedSources: readonly CachedSourceSummary[];
  userExplicitlyPickedSource: boolean;
}): CreateCanonicalBannerState {
  const visible =
    args.sourceMode === "compile" &&
    args.activeTemplate !== "optional-upload" &&
    args.activeTemplate !== "world-ocean";

  if (!visible) {
    return {
      visible: false,
      state: "unpinned",
      pillText: "",
      pillClass: "hc-pill",
      pillHidden: true,
      note: "",
      showDownloadButton: false,
      showUseBasecaseButton: false,
      showConfigureLink: false,
    };
  }

  const active = args.snapshot?.active ?? null;
  if (!active) {
    return {
      visible: true,
      state: "unpinned",
      pillText: "No monthly basecase pinned",
      pillClass: "hc-pill",
      pillHidden: false,
      note: "Pin or publish a kind:30066 monthly PBF snapshot in Server & Delivery so independent builders produce compatible z5 Merkle roots.",
      showDownloadButton: false,
      showUseBasecaseButton: false,
      showConfigureLink: true,
    };
  }

  const revision = active.content.revision;
  const expectedSha = active.content.planet.sha256.toLowerCase();
  const matchedBySha = args.cachedSources.find(
    (s) => s.sha256?.toLowerCase() === expectedSha,
  );
  const canonicalSourceId =
    (args.snapshot?.canonicalCached ? args.snapshot.cachedSourceId : undefined) ??
    matchedBySha?.id;
  const isCanonicalCached = Boolean(
    args.snapshot?.canonicalCached || canonicalSourceId,
  );

  const selectedCachedId = args.selectedSourceValue.startsWith("cached:")
    ? args.selectedSourceValue.slice("cached:".length)
    : undefined;
  const selectedSource = selectedCachedId
    ? args.cachedSources.find((s) => s.id === selectedCachedId)
    : undefined;
  const selectedMatchesCanonical = Boolean(
    isCanonicalCached &&
      ((canonicalSourceId && selectedCachedId === canonicalSourceId) ||
        (selectedSource?.sha256 &&
          selectedSource.sha256.toLowerCase() === expectedSha)),
  );

  if (isCanonicalCached && selectedMatchesCanonical) {
    const labelSuffix = active.content.planet.sourceLabel
      ? ` · ${active.content.planet.sourceLabel}`
      : "";
    return {
      visible: true,
      state: "cached",
      pillText: `Monthly Basecase ${revision} · Cached locally (compatible Merkle roots)`,
      pillClass: "hc-pill hc-pill-ok",
      pillHidden: false,
      note: `Using verified canonical PBF (SHA-256 ${shortHash(expectedSha, 10, 6)}${labelSuffix}) as default build source.`,
      showDownloadButton: false,
      showUseBasecaseButton: false,
      showConfigureLink: false,
      canonicalSourceId,
      revision,
    };
  }

  if (isCanonicalCached && !selectedMatchesCanonical) {
    return {
      visible: true,
      state: "regional",
      pillText: `Monthly Basecase ${revision} · Cached locally (compatible Merkle roots)`,
      pillClass: "hc-pill hc-pill-ok",
      pillHidden: true,
      regionalBadgeText: `Regional extract — visually composable; Merkle roots & border seams differ from ${revision} basecase`,
      note: `Cached ${revision} canonical PBF is ready locally whenever you want cross-builder identical Merkle roots.`,
      showDownloadButton: false,
      showUseBasecaseButton: Boolean(canonicalSourceId),
      showConfigureLink: false,
      canonicalSourceId,
      revision,
    };
  }

  if (args.userExplicitlyPickedSource || Boolean(selectedCachedId)) {
    return {
      visible: true,
      state: "regional",
      pillText: `Monthly Basecase ${revision} not cached locally`,
      pillClass: "hc-pill hc-pill-warn",
      pillHidden: false,
      regionalBadgeText: `Regional extract — visually composable; Merkle roots & border seams differ from ${revision} basecase`,
      note: `Download the ${revision} canonical PBF (SHA-256 ${shortHash(expectedSha, 10, 6)}) to match cross-builder Merkle roots.`,
      showDownloadButton: true,
      showUseBasecaseButton: false,
      showConfigureLink: false,
      revision,
    };
  }

  return {
    visible: true,
    state: "missing",
    pillText: `Monthly Basecase ${revision} not cached locally`,
    pillClass: "hc-pill hc-pill-warn",
    pillHidden: false,
    note: "Selecting a regional Geofabrik PBF is still visually composable over the same basemap; Merkle roots will differ from the monthly basecase.",
    showDownloadButton: true,
    showUseBasecaseButton: false,
    showConfigureLink: false,
    revision,
  };
}

const LAND_SUMMARY = z5LandMaskSummary();
const CONTINENT_LABELS: Record<string, string> = {
  all: "All Inhabited",
  ...Object.fromEntries(CONTINENTS.map((c) => [c.id, c.label])),
};

function isContinentTemplate(
  template: CreateTemplateId,
): template is "world-geometry" | "world-geometry-driving" | "world-nav-driving" {
  return (
    template === "world-geometry" ||
    template === "world-geometry-driving" ||
    template === "world-nav-driving"
  );
}

function continentStatsFor(
  template: CreateTemplateId,
  scope: string,
): { label: string; cells: number; bytes: number } {
  const pickBytes = (bucket: {
    geometryBytes: number;
    geometryDrivingBytes: number;
    navDrivingBytes: number;
  }) =>
    template === "world-geometry-driving"
      ? bucket.geometryDrivingBytes
      : template === "world-nav-driving"
        ? bucket.navDrivingBytes
        : bucket.geometryBytes;

  if (scope === "all") {
    return {
      label: CONTINENT_LABELS.all!,
      cells: LAND_SUMMARY.totalCells,
      bytes: pickBytes({
        geometryBytes: LAND_SUMMARY.totalGeometryBytes,
        geometryDrivingBytes: LAND_SUMMARY.totalGeometryDrivingBytes,
        navDrivingBytes: LAND_SUMMARY.totalNavDrivingBytes,
      }),
    };
  }
  const bucket = LAND_SUMMARY.byContinent[scope as ContinentId];
  if (bucket) {
    return {
      label: CONTINENT_LABELS[scope] ?? scope,
      cells: bucket.cells,
      bytes: pickBytes(bucket),
    };
  }
  return {
    label: scope,
    cells: LAND_SUMMARY.totalCells,
    bytes: LAND_SUMMARY.totalGeometryBytes,
  };
}

const TEMPLATE_DEFAULTS: Record<
  Exclude<CreateTemplateId, "optional-upload">,
  {
    minZoom: number;
    maxZoom: number;
    ocean: boolean;
    props: Record<string, boolean>;
  }
> = {
  "world-overview": {
    minZoom: 0,
    maxZoom: 6,
    ocean: false,
    props: {
      "layer-land": true,
      "layer-water": true,
      "layer-roads": false,
      "layer-railways": false,
      "layer-buildings": false,
      "layer-peaks": false,
      places: true,
      streets: false,
      pois: false,
      search: false,
      reverse: false,
      "query-peaks": false,
      "profile-walking": false,
      "profile-cycling": false,
      "profile-driving": false,
      "ai-scene": false,
      "feature-boundaries": true,
      "feature-objects": false,
    },
  },
  "world-ocean": {
    minZoom: 0,
    maxZoom: 14,
    ocean: true,
    props: {
      "layer-land": false,
      "layer-water": true,
      "layer-roads": false,
      "layer-railways": false,
      "layer-buildings": false,
      "layer-peaks": false,
      places: false,
      streets: false,
      pois: false,
      search: false,
      reverse: false,
      "query-peaks": false,
      "profile-walking": false,
      "profile-cycling": false,
      "profile-driving": false,
      "ai-scene": false,
      "feature-boundaries": false,
      "feature-objects": false,
    },
  },
  "world-geometry": {
    minZoom: 5,
    maxZoom: 16,
    ocean: false,
    props: {
      "layer-land": true,
      "layer-water": true,
      "layer-roads": true,
      "layer-railways": true,
      "layer-buildings": true,
      "layer-peaks": true,
      places: true,
      streets: true,
      pois: true,
      search: false,
      reverse: false,
      "query-peaks": false,
      "profile-walking": false,
      "profile-cycling": false,
      "profile-driving": false,
      "ai-scene": false,
      "feature-boundaries": false,
      "feature-objects": false,
    },
  },
  "world-geometry-driving": {
    minZoom: 5,
    maxZoom: 16,
    ocean: false,
    props: {
      "layer-land": true,
      "layer-water": true,
      "layer-roads": true,
      "layer-railways": true,
      "layer-buildings": true,
      "layer-peaks": true,
      places: true,
      streets: true,
      pois: true,
      search: false,
      reverse: false,
      "query-peaks": false,
      "profile-walking": false,
      "profile-cycling": false,
      "profile-driving": true,
      "ai-scene": false,
      "feature-boundaries": false,
      "feature-objects": false,
    },
  },
  "world-nav-driving": {
    minZoom: 5,
    maxZoom: 16,
    ocean: false,
    props: {
      "layer-land": true,
      "layer-water": true,
      "layer-roads": true,
      "layer-railways": true,
      "layer-buildings": true,
      "layer-peaks": true,
      places: true,
      streets: true,
      pois: true,
      search: true,
      reverse: true,
      "query-peaks": true,
      "profile-walking": false,
      "profile-cycling": false,
      "profile-driving": true,
      "ai-scene": false,
      "feature-boundaries": false,
      "feature-objects": false,
    },
  },
  "regional-nav": {
    minZoom: 5,
    maxZoom: 16,
    ocean: false,
    props: {
      "layer-land": true,
      "layer-water": true,
      "layer-roads": true,
      "layer-railways": true,
      "layer-buildings": true,
      "layer-peaks": true,
      places: true,
      streets: true,
      pois: true,
      search: true,
      reverse: true,
      "query-peaks": true,
      "profile-walking": true,
      "profile-cycling": true,
      "profile-driving": true,
      "ai-scene": false,
      "feature-boundaries": false,
      "feature-objects": false,
    },
  },
  "regional-full": {
    minZoom: 5,
    maxZoom: 16,
    ocean: false,
    props: {
      "layer-land": true,
      "layer-water": true,
      "layer-roads": true,
      "layer-railways": true,
      "layer-buildings": true,
      "layer-peaks": true,
      places: true,
      streets: true,
      pois: true,
      search: true,
      reverse: true,
      "query-peaks": true,
      "profile-walking": true,
      "profile-cycling": true,
      "profile-driving": true,
      "ai-scene": true,
      "feature-boundaries": true,
      "feature-objects": true,
    },
  },
};

export function createBuilderController(options: {
  validation: ValidationController;
  sourcesDrawer: DrawerHandle;
  refreshPreparations: () => Promise<void>;
}) {
  let activeTemplate: CreateTemplateId = "regional-nav";
  let sourceMode: SourceMode = "compile";
  let selectedContinent = "europe";
  let selectedOceanScope: OceanScopeOptionId = "world";
  let oceanNameTouched = false;
  let oceanSourceInfo: PreparationsPayload["oceanSource"] = null;
  let oceanSourceLoaded = false;
  let pickMode: AreaPickMode = "shard";
  let selectedShard: string | null = "z5/17/11";
  let points: Polygon = shardPolygon(5, 17, 11);
  let closed = true;
  let rectCorner: [number, number] | null = null;
  let preview: HostPreview | undefined;
  let previewInitialized = false;
  let coverageData: NetworkCoverageResponse | null = null;
  let cachedSources: CachedSourceSummary[] = [];
  let canonicalSnapshot: CanonicalSnapshotAdminResponse | null =
    getCanonicalSnapshotCache();
  let userExplicitlyPickedSource = false;
  let lastCachedSourceSignature = "";
  let sourcePlanInspect: { id: string; name: string; bytes: number } | null =
    null;

  const templateButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-template]"),
  );
  const sourceModeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-source-mode]"),
  );
  const continentButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-continent]"),
  );
  const oceanScopeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-ocean-scope]"),
  );

  const buildForm = document.getElementById(
    "create-build-form",
  ) as HTMLFormElement | null;
  const optionalPanel = document.getElementById("create-optional-panel");
  const worldOverviewBox = document.getElementById("create-world-overview-box");
  const oceanBasemapBox = document.getElementById("create-ocean-basemap-box");
  const continentBox = document.getElementById("create-continent-box");
  const mirrorBox = document.getElementById("create-mirror-box");
  const areaBox = document.getElementById("create-area-box");
  const customizeDetails = document.getElementById(
    "create-customize",
  ) as HTMLDetailsElement | null;
  const submitBtn = document.getElementById(
    "create-submit-btn",
  ) as HTMLButtonElement | null;
  const buildMessage = document.getElementById("create-build-message");
  const storageSummary = document.getElementById("create-storage-summary");
  const continentEstimateEl = document.getElementById(
    "create-continent-estimate",
  );
  const oceanEstimateEl = document.getElementById("create-ocean-estimate");
  const oceanSourceStatusEl = document.getElementById(
    "create-ocean-source-status",
  );
  const mirrorCountEl = document.getElementById("create-mirror-count");
  const mirrorPeersEl = document.getElementById("create-mirror-peers");
  const canonicalStripEl = document.getElementById("create-canonical-strip");
  const canonicalPillEl = document.getElementById("create-canonical-pill");
  const canonicalRegionalBadgeEl = document.getElementById(
    "create-canonical-regional-badge",
  );
  const canonicalNoteEl = document.getElementById("create-canonical-note");
  const canonicalActionsEl = document.getElementById(
    "create-canonical-actions",
  );

  const mapNameInput = document.getElementById(
    "create-map-name",
  ) as HTMLInputElement | null;
  const worldNameInput = document.getElementById(
    "create-world-name",
  ) as HTMLInputElement | null;
  const oceanNameInput = document.getElementById(
    "create-ocean-name",
  ) as HTMLInputElement | null;
  const oceanAutoPruneToggle = document.getElementById(
    "create-ocean-auto-prune",
  ) as HTMLInputElement | null;
  const shardInput = document.getElementById(
    "create-shard-input",
  ) as HTMLInputElement | null;
  const sourceSelect = document.getElementById(
    "create-source-select",
  ) as HTMLSelectElement | null;
  const minZoomInput = document.getElementById(
    "create-min-zoom",
  ) as HTMLInputElement | null;
  const maxZoomInput = document.getElementById(
    "create-max-zoom",
  ) as HTMLInputElement | null;
  const paddingSelect = document.getElementById(
    "create-padding",
  ) as HTMLSelectElement | null;
  const oceanToggle = document.getElementById(
    "create-ocean-toggle",
  ) as HTMLInputElement | null;
  const autoPruneToggle = document.getElementById(
    "create-auto-prune",
  ) as HTMLInputElement | null;
  const autoManifestToggle = document.getElementById(
    "create-auto-manifest",
  ) as HTMLInputElement | null;

  const modeShardBtn = document.getElementById("create-mode-shard");
  const modeRectBtn = document.getElementById("create-mode-rect");
  const modePolyBtn = document.getElementById("create-mode-poly");
  const areaFitBtn = document.getElementById("create-area-fit");
  const areaClearBtn = document.getElementById("create-area-clear");
  const previewContainer = document.getElementById("create-map-preview");
  const previewStatusEl = document.getElementById("create-preview-status");
  const previewProvider = document.getElementById(
    "create-preview-provider",
  ) as HTMLSelectElement | null;

  function applyTemplateDefaults(template: CreateTemplateId) {
    if (template === "optional-upload") return;
    const def = TEMPLATE_DEFAULTS[template];
    if (minZoomInput) minZoomInput.value = String(def.minZoom);
    if (maxZoomInput) maxZoomInput.value = String(def.maxZoom);
    if (oceanToggle) oceanToggle.checked = def.ocean;
    for (const [key, checked] of Object.entries(def.props)) {
      const cb = document.querySelector<HTMLInputElement>(
        `input[data-prop="${key}"]`,
      );
      if (cb) cb.checked = checked;
    }
  }

  function mirrorableCells(): CoverageCell[] {
    return (coverageData?.cells ?? []).filter(
      (c) => c.canMirror && !c.localHosted,
    );
  }

  function updateMirrorSummary() {
    const mirrorable = mirrorableCells();
    if (mirrorCountEl) {
      mirrorCountEl.hidden = mirrorable.length === 0;
      setText(mirrorCountEl, `${mirrorable.length} peers`);
    }
    if (!mirrorPeersEl) return;
    if (selectedShard) {
      const cell = coverageData?.cells?.find((c) => c.shard === selectedShard);
      if (cell && cell.canMirror) {
        const names = cell.hosters
          .filter((h) => !h.local)
          .map((h) => h.name || h.npub.slice(0, 12))
          .slice(0, 3)
          .join(", ");
        setText(
          mirrorPeersEl,
          `Shard ${selectedShard} (${cell.label}) available from ${cell.hosterCount} ${cell.hosterCount === 1 ? "hoster" : "hosters"}${names ? `: ${names}` : ""}.`,
        );
        return;
      }
      setText(
        mirrorPeersEl,
        `No remote peer currently offers ${selectedShard}. Switch to "Compile from OSM PBF" or pick a shard offered on Network & Contribute.`,
      );
    } else if (isContinentTemplate(activeTemplate)) {
      const scopeCells = mirrorable.filter(
        (c) => selectedContinent === "all" || c.continent === selectedContinent,
      );
      setText(
        mirrorPeersEl,
        `${scopeCells.length} canonical z5 shards in ${selectedContinent === "all" ? "all continents" : selectedContinent} can be mirrored immediately via Merkle Delta-Sync.`,
      );
    } else {
      setText(
        mirrorPeersEl,
        mirrorable.length
          ? `${mirrorable.length} canonical z5 shards available for instant Merkle Delta-Sync mirroring.`
          : "No remote mirror peers discovered yet. You can compile from OSM PBF now.",
      );
    }
  }

  function resolveCanonicalSourceId(): string | undefined {
    const active = canonicalSnapshot?.active;
    if (!active) return undefined;
    if (canonicalSnapshot?.canonicalCached && canonicalSnapshot.cachedSourceId) {
      return canonicalSnapshot.cachedSourceId;
    }
    const expectedSha = active.content.planet.sha256.toLowerCase();
    return cachedSources.find((s) => s.sha256?.toLowerCase() === expectedSha)
      ?.id;
  }

  function rebuildSourceSelectOptions() {
    if (!sourceSelect) return;
    const prev = sourceSelect.value;
    const active = canonicalSnapshot?.active ?? null;
    const canonicalId = resolveCanonicalSourceId();
    const revision = active?.content.revision;

    sourceSelect.replaceChildren();
    const sorted = [...cachedSources].sort((a, b) => {
      if (canonicalId) {
        const aCanon = Number(a.id === canonicalId);
        const bCanon = Number(b.id === canonicalId);
        if (aCanon !== bCanon) return bCanon - aCanon;
      }
      return Number(b.kind === "planet") - Number(a.kind === "planet");
    });

    const addedIds = new Set<string>();
    for (const s of sorted) {
      addedIds.add(s.id);
      const isCanon = Boolean(canonicalId && s.id === canonicalId);
      const tag = isCanon && revision ? `canonical ${revision}` : "cached PBF";
      sourceSelect.add(
        new Option(`${s.name} · ${storageSize(s.bytes)} (${tag})`, `cached:${s.id}`),
      );
    }

    if (canonicalId && !addedIds.has(canonicalId)) {
      const label = active?.content.planet.sourceLabel || "Canonical Planet PBF";
      sourceSelect.add(
        new Option(
          `${label} (canonical ${revision ?? "monthly"})`,
          `cached:${canonicalId}`,
        ),
      );
    }

    sourceSelect.add(
      new Option("Auto-select covering Geofabrik PBF", "geofabrik"),
    );

    const canonicalOptionValue = canonicalId ? `cached:${canonicalId}` : null;
    if (
      canonicalOptionValue &&
      !userExplicitlyPickedSource &&
      [...sourceSelect.options].some((o) => o.value === canonicalOptionValue)
    ) {
      sourceSelect.value = canonicalOptionValue;
    } else if ([...sourceSelect.options].some((o) => o.value === prev)) {
      sourceSelect.value = prev;
    }
  }

  function renderCanonicalStrip() {
    if (!canonicalStripEl) return;
    const state = resolveCreateCanonicalState({
      activeTemplate,
      sourceMode,
      snapshot: canonicalSnapshot,
      selectedSourceValue: sourceSelect?.value ?? "geofabrik",
      cachedSources,
      userExplicitlyPickedSource,
    });

    canonicalStripEl.hidden = !state.visible;
    if (!state.visible) return;

    canonicalStripEl.dataset.state = state.state;
    if (canonicalPillEl) {
      canonicalPillEl.hidden = state.pillHidden;
      canonicalPillEl.className = state.pillClass;
      setText(canonicalPillEl, state.pillText);
    }
    if (canonicalRegionalBadgeEl) {
      canonicalRegionalBadgeEl.hidden = !state.regionalBadgeText;
      setText(canonicalRegionalBadgeEl, state.regionalBadgeText ?? "");
    }
    setText(canonicalNoteEl, state.note);

    if (canonicalActionsEl) {
      canonicalActionsEl.replaceChildren();
      if (state.showDownloadButton) {
        const dlBtn = createEl(
          "button",
          "Download Canonical PBF",
          "hc-btn hc-btn-primary hc-btn-sm",
        );
        dlBtn.id = "create-canonical-download-btn";
        dlBtn.type = "button";
        dlBtn.onclick = async () => {
          const planet = canonicalSnapshot?.active?.content.planet;
          if (!planet) return;
          dlBtn.disabled = true;
          dlBtn.textContent = "Starting download…";
          try {
            const inspected = await storageRequest("/admin/sources/inspect", {
              kind: "planet",
              url: planet.url,
              sha256: planet.sha256,
            });
            await storageRequest("/admin/sources/start", {
              id: inspected.id,
              url: planet.url,
              sha256: planet.sha256,
            });
            reportHostNotice(
              `Started downloading canonical PBF (${state.revision ?? "monthly"}).`,
              "Canonical Basecase",
            );
            setText(
              canonicalNoteEl,
              "Canonical PBF download started. Track progress in Source Files or Activity.",
            );
            void refreshSourcesDrawer();
          } catch (err) {
            reportHostError(err, "Download Canonical PBF");
            setText(canonicalNoteEl, String(err));
          } finally {
            dlBtn.disabled = false;
            dlBtn.textContent = "Download Canonical PBF";
          }
        };
        canonicalActionsEl.append(dlBtn);
      }

      if (state.showUseBasecaseButton && state.canonicalSourceId) {
        const useBaseBtn = createEl(
          "button",
          `Use ${state.revision ?? "Monthly"} Basecase`,
          "hc-btn hc-btn-secondary hc-btn-sm",
        );
        useBaseBtn.id = "create-canonical-use-btn";
        useBaseBtn.type = "button";
        useBaseBtn.onclick = () => {
          userExplicitlyPickedSource = false;
          if (sourceSelect) {
            sourceSelect.value = `cached:${state.canonicalSourceId}`;
          }
          renderCanonicalStrip();
        };
        canonicalActionsEl.append(useBaseBtn);
      }

      if (state.showConfigureLink) {
        const cfgBtn = createEl(
          "button",
          "Pin or Publish in Server & Delivery",
          "hc-btn hc-btn-secondary hc-btn-sm",
        );
        cfgBtn.id = "create-canonical-configure-btn";
        cfgBtn.type = "button";
        cfgBtn.onclick = () => {
          switchTab("server", "srv-canonical-card");
        };
        canonicalActionsEl.append(cfgBtn);
      }
    }
  }

  function applyCanonicalSnapshot(next: CanonicalSnapshotAdminResponse | null) {
    const prevEventId = canonicalSnapshot?.active?.eventId ?? null;
    const nextEventId = next?.active?.eventId ?? null;
    if (prevEventId !== nextEventId) {
      userExplicitlyPickedSource = false;
    }
    canonicalSnapshot = next;
    rebuildSourceSelectOptions();
    renderCanonicalStrip();
  }

  function updateOceanSourceStatus() {
    if (!oceanSourceStatusEl) return;
    if (!oceanSourceLoaded) {
      oceanSourceStatusEl.className = "hc-inline-alert";
      setText(
        oceanSourceStatusEl,
        "Checking server ATLAS_OCEAN_SOURCE availability…",
      );
      return;
    }
    if (oceanSourceInfo) {
      oceanSourceStatusEl.className = "hc-inline-alert";
      const sizeText =
        typeof oceanSourceInfo.bytes === "number" && oceanSourceInfo.bytes > 0
          ? ` · ${storageSize(oceanSourceInfo.bytes)}`
          : "";
      setText(
        oceanSourceStatusEl,
        `ATLAS_OCEAN_SOURCE configured (SHA-256 ${oceanSourceInfo.sha256.slice(0, 12)}…${sizeText}). Ready to compile with zero OSM PBF.`,
      );
    } else {
      oceanSourceStatusEl.className = "hc-inline-alert hc-inline-alert-warn";
      setText(
        oceanSourceStatusEl,
        "ATLAS_OCEAN_SOURCE (water-polygons-split-4326.zip) or GDAL (ogr2ogr) is not configured on this server. Configure ATLAS_OCEAN_SOURCE to build Ocean & Coastlines archives.",
      );
    }
  }

  function syncViewState() {
    const isOptional = activeTemplate === "optional-upload";
    const isWorldOverview = activeTemplate === "world-overview";
    const isWorldOcean = activeTemplate === "world-ocean";
    const isContinent = isContinentTemplate(activeTemplate);
    const isRegional =
      activeTemplate === "regional-nav" || activeTemplate === "regional-full";

    for (const btn of templateButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.template === activeTemplate));
    }
    for (const btn of sourceModeButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.sourceMode === sourceMode));
    }
    for (const btn of continentButtons) {
      const scope = btn.dataset.continent ?? "all";
      btn.setAttribute("aria-pressed", String(scope === selectedContinent));
      if (isContinent) {
        const stats = continentStatsFor(activeTemplate, scope);
        setText(btn, `${stats.label} (~${storageSize(stats.bytes)})`);
      }
    }
    for (const btn of oceanScopeButtons) {
      const scope = btn.dataset.oceanScope as OceanScopeOptionId | undefined;
      btn.setAttribute("aria-pressed", String(scope === selectedOceanScope));
    }

    if (buildForm) buildForm.hidden = isOptional;
    if (optionalPanel) optionalPanel.hidden = !isOptional;
    if (worldOverviewBox) worldOverviewBox.hidden = !isWorldOverview;
    if (oceanBasemapBox) oceanBasemapBox.hidden = !isWorldOcean;
    if (continentBox) continentBox.hidden = !isContinent;
    if (areaBox) areaBox.hidden = !isRegional;
    if (mirrorBox) mirrorBox.hidden = isOptional || isWorldOcean || sourceMode !== "mirror";
    if (customizeDetails)
      customizeDetails.hidden = isOptional || isWorldOverview || isWorldOcean;

    if (oceanEstimateEl && isWorldOcean) {
      const meta = OCEAN_SCOPE_META[selectedOceanScope];
      setText(oceanEstimateEl, `${meta.label} · z0–14 · ${meta.estimate}`);
    }
    if (isWorldOcean) updateOceanSourceStatus();

    if (continentEstimateEl && isContinent) {
      const stats = continentStatsFor(activeTemplate, selectedContinent);
      const recipeTag =
        activeTemplate === "world-geometry-driving"
          ? "Geometry + Driving"
          : activeTemplate === "world-nav-driving"
            ? "Driving + Search"
            : "Geometry";
      setText(
        continentEstimateEl,
        `${stats.label} · ${stats.cells} shards · ${recipeTag} · ~${storageSize(stats.bytes)}`,
      );
    }

    if (submitBtn) {
      if (isWorldOcean) {
        submitBtn.textContent = "Queue Ocean Basemap";
      } else if (sourceMode === "mirror") {
        submitBtn.textContent = isContinent
          ? "Mirror Continent Shards"
          : "Mirror Selected Shard";
      } else if (isWorldOverview) {
        submitBtn.textContent = "Queue World Overview";
      } else if (isContinent) {
        submitBtn.textContent = "Queue Continent Batch";
      } else {
        submitBtn.textContent = "Queue Build";
      }
    }

    updateMirrorSummary();
    renderCanonicalStrip();
    if (isRegional && previewInitialized) {
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    }
  }

  function applyShardSelection(shard: string, fit = true) {
    const desc = describeCanonicalZ5Shard(shard);
    if (!desc) return;
    selectedShard = desc.shard;
    points = desc.polygon;
    closed = true;
    rectCorner = null;
    if (shardInput) shardInput.value = desc.shard;
    if (mapNameInput) {
      mapNameInput.value = desc.preset
        ? `${desc.preset.title} (${desc.shard})`
        : `Shard ${desc.shard}`;
    }
    setText(
      document.getElementById("create-area-summary"),
      `${desc.shard} · ${desc.boundsText} · ${desc.contractText}`,
    );
    preview?.selection(points, true);
    if (fit) preview?.fitArea(desc.bounds);
    updateMirrorSummary();
  }

  function setPickMode(next: AreaPickMode) {
    pickMode = next;
    rectCorner = null;
    modeShardBtn?.setAttribute("aria-pressed", String(next === "shard"));
    modeRectBtn?.setAttribute("aria-pressed", String(next === "rect"));
    modePolyBtn?.setAttribute("aria-pressed", String(next === "polygon"));
    preview?.picking(true);
    setText(
      previewStatusEl,
      next === "shard"
        ? "Click anywhere on the map to snap to a canonical z5 shard."
        : next === "rect"
          ? "Click two opposite corners to draw a rectangle."
          : "Click corners to trace a polygon; press Enter to close.",
    );
  }

  async function initMapPreview() {
    if (!previewContainer) return;
    preview?.destroy();
    preview = undefined;
    previewInitialized = true;
    const initialBounds: [number, number, number, number] = [5, 45, 20, 52];
    try {
      preview = await createPreview(
        previewContainer,
        previewProvider?.value ?? "openfreemap",
        initialBounds,
        (pos) => {
          if (pickMode === "shard") {
            const [lon, lat] = pos;
            const hit = shardsForBounds([lon, lat, lon, lat], 5)[0];
            if (hit) applyShardSelection(hit, false);
          } else if (pickMode === "rect") {
            if (!rectCorner) {
              rectCorner = pos;
              selectedShard = null;
              if (shardInput) shardInput.value = "";
              setText(previewStatusEl, "Click the opposite corner to finish rectangle.");
            } else {
              const w = Math.min(rectCorner[0], pos[0]);
              const e = Math.max(rectCorner[0], pos[0]);
              const s = Math.min(rectCorner[1], pos[1]);
              const n = Math.max(rectCorner[1], pos[1]);
              points = [
                [w, s],
                [e, s],
                [e, n],
                [w, n],
              ];
              closed = true;
              rectCorner = null;
              preview?.selection(points, true);
              setText(
                document.getElementById("create-area-summary"),
                `Custom rectangle: ${w.toFixed(2)}° to ${e.toFixed(2)}°, ${s.toFixed(2)}° to ${n.toFixed(2)}°`,
              );
              setText(previewStatusEl, "Rectangle set. Click again to redraw.");
            }
          } else {
            selectedShard = null;
            if (shardInput) shardInput.value = "";
            if (closed) {
              points = [];
              closed = false;
            }
            points.push(pos);
            preview?.selection(points, false);
            setText(
              previewStatusEl,
              `${points.length} ${points.length === 1 ? "vertex" : "vertices"} placed. Press Enter to close polygon.`,
            );
          }
        },
        () => {
          if (pickMode === "polygon" && points.length >= 3) {
            closed = true;
            preview?.selection(points, true);
            setText(previewStatusEl, `Polygon closed (${points.length} vertices).`);
          }
        },
        () => {
          rectCorner = null;
          setText(previewStatusEl, "Drawing cancelled.");
        },
        (msg) => setText(previewStatusEl, msg),
        true,
      );
      preview.picking(true);
      if (points.length) {
        preview.selection(points, closed);
        if (selectedShard) {
          const desc = describeCanonicalZ5Shard(selectedShard);
          if (desc) preview.fitArea(desc.bounds);
        }
      }
    } catch (err) {
      setText(previewStatusEl, `Preview unavailable: ${String(err)}`);
    }
  }

  function collectOverrides() {
    const prop = (key: string) =>
      Boolean(
        document.querySelector<HTMLInputElement>(`input[data-prop="${key}"]`)
          ?.checked,
      );
    const layers: MapLayer[] = [];
    for (const l of [
      "land",
      "water",
      "roads",
      "railways",
      "buildings",
      "peaks",
    ] as const) {
      if (prop(`layer-${l}`)) layers.push(l);
    }
    const profiles: TransportMode[] = [];
    for (const p of ["walking", "cycling", "driving"] as const) {
      if (prop(`profile-${p}`)) profiles.push(p);
    }
    const featureKinds: FeatureKind[] = [];
    if (prop("feature-boundaries")) featureKinds.push("boundaries");
    if (prop("feature-objects")) featureKinds.push("objects");

    return {
      minZoom: Number(minZoomInput?.value ?? 5),
      maxZoom: Number(maxZoomInput?.value ?? 16),
      paddingCells: Number(paddingSelect?.value ?? 1),
      layers,
      profiles,
      featureKinds,
      placeNames: prop("places"),
      streetNames: prop("streets"),
      pois: prop("pois"),
      search: prop("search"),
      reverse: prop("reverse"),
      peaks: prop("query-peaks"),
      aiScene: prop("ai-scene"),
    };
  }

  // Event listeners for template / mode / continent / area
  for (const btn of templateButtons) {
    btn.addEventListener("click", () => {
      activeTemplate = btn.dataset.template as CreateTemplateId;
      applyTemplateDefaults(activeTemplate);
      syncViewState();
    });
  }

  for (const btn of sourceModeButtons) {
    btn.addEventListener("click", () => {
      sourceMode = btn.dataset.sourceMode as SourceMode;
      syncViewState();
    });
  }

  for (const btn of continentButtons) {
    btn.addEventListener("click", () => {
      selectedContinent = btn.dataset.continent ?? "europe";
      syncViewState();
    });
  }

  for (const btn of oceanScopeButtons) {
    btn.addEventListener("click", () => {
      const scope = btn.dataset.oceanScope as OceanScopeOptionId | undefined;
      if (!scope || !(scope in OCEAN_SCOPE_META)) return;
      selectedOceanScope = scope;
      if (oceanNameInput && !oceanNameTouched) {
        oceanNameInput.value = OCEAN_SCOPE_META[scope].defaultName;
      }
      syncViewState();
    });
  }

  oceanNameInput?.addEventListener("input", () => {
    oceanNameTouched = oceanNameInput.value.trim().length > 0;
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>(
    "[data-quick-shard]",
  )) {
    btn.addEventListener("click", () => {
      const shard = btn.dataset.quickShard;
      if (shard) applyShardSelection(shard, true);
    });
  }

  shardInput?.addEventListener("change", () => {
    const raw = shardInput.value.trim();
    if (isCanonicalZ5ShardId(raw)) {
      applyShardSelection(raw, true);
    }
  });

  modeShardBtn?.addEventListener("click", () => setPickMode("shard"));
  modeRectBtn?.addEventListener("click", () => setPickMode("rect"));
  modePolyBtn?.addEventListener("click", () => setPickMode("polygon"));
  areaFitBtn?.addEventListener("click", () => preview?.fit());
  areaClearBtn?.addEventListener("click", () => {
    selectedShard = null;
    points = [];
    closed = false;
    rectCorner = null;
    if (shardInput) shardInput.value = "";
    preview?.selection([], false);
    setText(
      document.getElementById("create-area-summary"),
      "Area cleared. Click a z5 shard or draw a region.",
    );
  });
  previewProvider?.addEventListener("change", () => {
    void initMapPreview();
  });

  sourceSelect?.addEventListener("change", () => {
    const canonicalId = resolveCanonicalSourceId();
    const isCanonicalSelected = Boolean(
      canonicalId && sourceSelect.value === `cached:${canonicalId}`,
    );
    userExplicitlyPickedSource = !isCanonicalSelected;
    renderCanonicalStrip();
  });

  // Main build/mirror submission
  buildForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!submitBtn || submitBtn.disabled) return;
    if (!options.validation.validateForm(buildForm)) return;

    const cachedValue = sourceSelect?.value ?? "";
    const cachedSourceId = cachedValue.startsWith("cached:")
      ? cachedValue.slice("cached:".length)
      : undefined;
    const includeOcean = Boolean(oceanToggle?.checked);
    const autoPruneScratch = autoPruneToggle ? autoPruneToggle.checked : true;
    const autoUpdateManifest = autoManifestToggle
      ? autoManifestToggle.checked
      : true;

    submitBtn.disabled = true;
    setText(buildMessage, "Submitting to server queue…");

    try {
      if (activeTemplate === "world-ocean") {
        const meta = OCEAN_SCOPE_META[selectedOceanScope];
        const name = oceanNameInput?.value.trim() || meta.defaultName;
        const pruneScratch = oceanAutoPruneToggle
          ? oceanAutoPruneToggle.checked
          : autoPruneScratch;
        await storageRequest("/admin/preparations/batch", {
          template: "world-ocean",
          scope: selectedOceanScope,
          name,
          autoPruneScratch: pruneScratch,
        });
        setText(buildMessage, `Queued "${name}" (${meta.label}).`);
        reportHostNotice(`Queued "${name}".`, "Create");
        await options.refreshPreparations();
        openActivityDrawer();
        return;
      }

      if (sourceMode === "mirror") {
        const mirrorable = mirrorableCells();
        const targetItems =
          isContinentTemplate(activeTemplate)
            ? mirrorable
                .filter(
                  (c) =>
                    selectedContinent === "all" ||
                    c.continent === selectedContinent,
                )
                .map((c) => ({
                  shard: c.shard,
                  action: "mirror" as const,
                  sourceId: c.mirrorSourceId,
                }))
            : selectedShard
              ? (() => {
                  const hit = coverageData?.cells?.find(
                    (c) => c.shard === selectedShard && c.canMirror,
                  );
                  return hit
                    ? [
                        {
                          shard: hit.shard,
                          action: "mirror" as const,
                          sourceId: hit.mirrorSourceId,
                        },
                      ]
                    : [];
                })()
              : [];

        if (!targetItems.length) {
          throw new Error(
            "No mirrorable remote shard matched your current selection. Switch to Compile from OSM PBF or choose a covered shard.",
          );
        }

        await storageRequest("/admin/network/contribute", {
          items: targetItems,
          autoPruneScratch,
          autoUpdateManifest,
        });
        setText(
          buildMessage,
          `Queued ${targetItems.length} mirror ${targetItems.length === 1 ? "shard" : "shards"} via Merkle Delta-Sync.`,
        );
        reportHostNotice(
          `Queued ${targetItems.length} mirror ${targetItems.length === 1 ? "shard" : "shards"}.`,
          "Mirror",
        );
        await options.refreshPreparations();
        openActivityDrawer();
        return;
      }

      if (activeTemplate === "world-overview") {
        const name =
          worldNameInput?.value.trim() || "World Overview (z0–6)";
        await storageRequest("/admin/preparations/batch", {
          template: "world-overview",
          name,
          cachedSourceId,
          autoPruneScratch,
          autoUpdateManifest,
        });
        setText(buildMessage, "Queued World Overview (z0–6).");
        reportHostNotice("World Overview queued.", "Create");
      } else if (isContinentTemplate(activeTemplate)) {
        const batchPayload = {
          template: activeTemplate,
          scope: selectedContinent === "all" ? "world" : "continent",
          continent:
            selectedContinent === "all" ? undefined : selectedContinent,
          cachedSourceId,
          includeOcean,
          autoPruneScratch,
          autoUpdateManifest,
          skipExistingShards: true,
          overrides: collectOverrides(),
        };
        let res;
        try {
          res = await storageRequest("/admin/preparations/batch", batchPayload);
        } catch (err) {
          if (
            activeTemplate !== "world-geometry" &&
            /Unsupported batch template/i.test(String(err))
          ) {
            const suffix = activeTemplate.replace(/^world-/, "");
            res = await storageRequest("/admin/preparations/batch", {
              ...batchPayload,
              template: "world-geometry",
              manifestCollection:
                selectedContinent === "all"
                  ? activeTemplate
                  : `${selectedContinent}-${suffix}`,
            });
          } else {
            throw err;
          }
        }
        const count = res?.queuedCount ?? res?.jobs?.length ?? 0;
        setText(
          buildMessage,
          `Queued ${count} canonical z5 shards (${selectedContinent} · ${activeTemplate}).`,
        );
        reportHostNotice(`Queued ${count} batch shards.`, "Create");
      } else {
        if (!selectedShard && (!closed || points.length < 3)) {
          throw new Error("Select a canonical z5 shard or close an area first.");
        }
        const name =
          mapNameInput?.value.trim() ||
          (selectedShard ? `Shard ${selectedShard}` : "Regional Map");
        await storageRequest("/admin/preparations/batch", {
          template: activeTemplate,
          shards: selectedShard ? [selectedShard] : undefined,
          polygon: selectedShard ? undefined : points,
          name,
          cachedSourceId,
          includeOcean,
          autoPruneScratch,
          autoUpdateManifest,
          overrides: collectOverrides(),
        });
        setText(buildMessage, `Queued "${name}".`);
        reportHostNotice(`Queued "${name}".`, "Create");
      }

      await options.refreshPreparations();
      openActivityDrawer();
    } catch (err) {
      setText(buildMessage, String(err));
      reportHostError(err, "Create map");
    } finally {
      submitBtn.disabled = false;
    }
  });

  // =========================================================================
  // Template 5: Optional Family Upload (.atlas / MBTiles) & v4 CLI Importers
  // =========================================================================
  function initOptionalUploadsAndImporters() {
    const fileInput = document.getElementById(
      "opt-upload-input",
    ) as HTMLInputElement | null;
    const startBtn = document.getElementById(
      "opt-upload-start",
    ) as HTMLButtonElement | null;
    const statusEl = document.getElementById("opt-upload-status");
    const listEl = document.getElementById("opt-upload-list");

    type QueueRow = {
      file: File;
      progress: number;
      status: string;
      done?: boolean;
      error?: boolean;
    };
    const rows: QueueRow[] = [];
    let uploading = false;

    const renderUploads = () => {
      if (startBtn) {
        startBtn.disabled = uploading || !rows.some((r) => !r.done);
      }
      if (!listEl) return;
      listEl.replaceChildren();
      for (const row of rows) {
        const card = createEl("div", undefined, "hc-job-card");
        card.append(
          createEl(
            "strong",
            `${row.file.name} (${storageSize(row.file.size)})`,
          ),
          createEl(
            "p",
            row.status,
            row.error ? "hc-inline-alert hc-inline-alert-danger" : "hc-muted hc-text-sm",
          ),
        );
        const prog = document.createElement("progress");
        prog.max = row.file.size || 1;
        prog.value = row.progress;
        card.append(prog);
        listEl.append(card);
      }
      publishActivityGroup(
        "Upload",
        rows
          .filter((r) => !r.done)
          .map((r, i) => ({
            id: `${r.file.name}-${i}`,
            group: "Upload",
            name: r.file.name,
            state: r.error ? "failed" : uploading ? "uploading" : "waiting",
            message: r.status,
            percent: r.file.size ? (100 * r.progress) / r.file.size : 0,
          })),
      );
    };

    fileInput?.addEventListener("change", () => {
      for (const file of Array.from(fileInput.files ?? [])) {
        if (!/\.(atlas|mbtiles)$/i.test(file.name)) {
          setText(
            statusEl,
            `Unsupported file "${file.name}". Select .atlas or .mbtiles archives.`,
          );
          continue;
        }
        rows.push({ file, progress: 0, status: "Ready to upload" });
      }
      fileInput.value = "";
      renderUploads();
    });

    startBtn?.addEventListener("click", async () => {
      if (uploading) return;
      uploading = true;
      renderUploads();
      try {
        for (const row of rows.filter((r) => !r.done)) {
          row.error = false;
          row.status = "Initializing upload…";
          renderUploads();
          try {
            const init = await storageRequest("/admin/imports", {
              filename: row.file.name,
              size: row.file.size,
              modified: row.file.lastModified,
            });
            let offset = Number(init.offset ?? 0);
            const chunkBytes = Number(init.chunkBytes ?? 4 * 1024 * 1024);
            while (offset < row.file.size) {
              const slice = row.file.slice(offset, offset + chunkBytes);
              const putRes = await fetch(
                `/admin/imports/${encodeURIComponent(init.id)}?offset=${offset}`,
                {
                  method: "PUT",
                  headers: { "Content-Type": "application/octet-stream" },
                  body: slice,
                },
              );
              const putData = await putRes.json().catch(() => ({}));
              if (!putRes.ok) {
                throw new Error(putData.error ?? `Upload failed (${putRes.status})`);
              }
              offset = Number(putData.offset ?? offset + slice.size);
              row.progress = offset;
              row.status = `Uploaded ${storageSize(offset)} / ${storageSize(row.file.size)}`;
              renderUploads();
            }
            const fin = await fetch(
              `/admin/imports/${encodeURIComponent(init.id)}/finish`,
              { method: "POST" },
            );
            if (!fin.ok) throw new Error("Could not finalize archive import.");
            row.done = true;
            row.progress = row.file.size;
            row.status = "Imported and queued for checksum verification.";
            reportHostNotice(`Uploaded ${row.file.name}.`, "Upload");
            await options.refreshPreparations();
          } catch (err) {
            row.error = true;
            row.status = String(err);
            reportHostError(err, "Upload");
          }
          renderUploads();
        }
      } finally {
        uploading = false;
        renderUploads();
      }
    });

    // Optional v4 family CLI cards (DEM1, POI1/KNO1, COG WebP/AVIF, GTF1)
    const grid = document.getElementById("opt-importers-grid");
    if (!grid) return;
    grid.replaceChildren();
    const recipes = [
      {
        badge: "DEM1 · Terrain",
        title: "GeoTIFF Terrain (Copernicus GLO-30)",
        summary:
          "Build 1px-overlapped DEM1 terrain tiles for 3D elevation, contours, hillshade, and slope-aware routing.",
        cmd: buildDemImportCommand({
          input: "data/copernicus-glo30.tif",
          output: "data/terrain-glo30.atlas",
          id: "glo30",
          maxZoom: "12",
          shard: "z5/17/11",
        }),
      },
      {
        badge: "POI1 / KNO1",
        title: "Rich POI Metadata & Wikidata",
        summary:
          "Extract opening hours, phone, website, wheelchair, alpine huts, and offline multilingual Wikidata summaries.",
        cmd: buildPoiImportCommand({
          source: "data/source.sqlite",
          wikidata: "data/wikidata-summaries.jsonl",
          output: "data/poi-knowledge.atlas",
          shard: "z5/17/11",
        }),
      },
      {
        badge: "COG · WebP / AVIF",
        title: "Satellite & Aerial Imagery (GeoTIFF/COG)",
        summary:
          "Tile EPSG:4326/3857/UTM GeoTIFFs (e.g. Sentinel-2 Cloudless) into compact WebP/AVIF raster layers.",
        cmd: buildCogImportCommand({
          preset: "sentinel2",
          input: "data/sentinel2-cloudless.tif",
          output: "data/sentinel2-cloudless.atlas",
          encoding: "webp",
        }),
      },
      {
        badge: "GTF1 · Transit",
        title: "Public Transit Timetables (GTFS)",
        summary:
          "Compile GTFS feeds with validUntil rotation for offline RAPTOR transit routing without touching OSM roots.",
        cmd: buildGtfsImportCommand({
          input: "data/wiener-linien-gtfs.zip",
          output: "data/transit-vienna.atlas",
          feed: "wiener-linien",
          attribution: "Wiener Linien",
          license: "CC-BY-4.0",
        }),
      },
    ];

    for (const r of recipes) {
      const card = createEl("article", undefined, "hc-card hc-card-compact");
      card.append(
        createEl("span", r.badge, "hc-pill hc-pill-info"),
        createEl("strong", r.title),
        createEl("p", r.summary, "hc-muted hc-text-sm"),
        createEl("pre", r.cmd, "hc-code-block"),
      );
      const copyBtn = createEl(
        "button",
        "Copy CLI Command",
        "hc-btn hc-btn-secondary hc-btn-sm",
      );
      copyBtn.type = "button";
      copyBtn.onclick = async () => {
        if (await copyToClipboard(r.cmd)) {
          copyBtn.textContent = "Copied";
          setTimeout(() => {
            copyBtn.textContent = "Copy CLI Command";
          }, 1800);
        }
      };
      card.append(copyBtn);
      grid.append(card);
    }
  }

  // =========================================================================
  // Slide-over Source Files Drawer (#hc-sources-drawer)
  // =========================================================================
  async function refreshSourcesDrawer() {
    const spaceEl = document.getElementById("src-space");
    const jobsEl = document.getElementById("src-jobs");
    const locSelect = document.getElementById(
      "src-location-id",
    ) as HTMLSelectElement | null;
    try {
      const data = await apiJson<{
        storage?: { availableBytes: number };
        reserveBytes?: number;
        jobs?: SourceJob[];
      }>("/admin/sources");
      if (data.storage) {
        setText(
          spaceEl,
          `${storageSize(data.storage.availableBytes)} free on server (${storageSize(data.reserveBytes ?? 0)} reserve).`,
        );
      }
      const list = data.jobs ?? [];
      publishActivityGroup(
        "Source",
        list
          .filter((j) => j.state !== "ready")
          .map((j) => ({
            id: j.id,
            group: "Source",
            name: j.name,
            state: j.state,
            message: j.error ?? j.message,
            percent: j.bytes ? (100 * j.completed) / j.bytes : undefined,
          })),
      );
      if (jobsEl) {
        patchKeyedList(jobsEl, list, {
          key: (j) => j.id,
          create: () => createEl("div", undefined, "hc-job-card"),
          update: (node, job) => {
            node.replaceChildren();
            const head = createEl("div", undefined, "hc-card-head");
            head.append(
              createEl("strong", job.name),
              createEl(
                "span",
                job.state.toUpperCase(),
                job.state === "ready" ? "hc-pill hc-pill-ok" : "hc-pill",
              ),
            );
            node.append(
              head,
              createEl(
                "p",
                job.state === "ready"
                  ? `${storageSize(job.bytes)} · verified reusable PBF`
                  : `${job.error ?? job.message} · ${storageSize(job.completed)} / ${storageSize(job.bytes)}`,
                "hc-muted hc-text-sm",
              ),
            );
            const actions = createEl("div", undefined, "hc-row");
            if (job.state === "ready") {
              const useBtn = createEl(
                "button",
                "Use in Create",
                "hc-btn hc-btn-primary hc-btn-sm",
              );
              useBtn.type = "button";
              useBtn.onclick = () => {
                if (sourceSelect) sourceSelect.value = `cached:${job.id}`;
                const canonicalId = resolveCanonicalSourceId();
                userExplicitlyPickedSource = !(canonicalId && job.id === canonicalId);
                renderCanonicalStrip();
                options.sourcesDrawer.close();
              };
              actions.append(useBtn);
            } else {
              const isPaused = ["paused", "failed"].includes(job.state);
              const toggleBtn = createEl(
                "button",
                isPaused ? "Resume" : "Pause",
                "hc-btn hc-btn-secondary hc-btn-sm",
              );
              toggleBtn.type = "button";
              toggleBtn.onclick = async () => {
                await storageRequest(
                  `/admin/sources/${isPaused ? "resume" : "pause"}`,
                  { id: job.id },
                );
                await refreshSourcesDrawer();
              };
              actions.append(toggleBtn);
            }
            if (["ready", "paused", "failed"].includes(job.state)) {
              const delBtn = createEl(
                "button",
                "Delete",
                "hc-btn hc-btn-danger hc-btn-sm",
              );
              delBtn.type = "button";
              delBtn.onclick = async () => {
                await storageRequest("/admin/sources/delete", { id: job.id });
                await refreshSourcesDrawer();
                await options.refreshPreparations();
              };
              actions.append(delBtn);
            }
            node.append(actions);
          },
          empty: () =>
            createEl(
              "p",
              "No cached PBF files yet. Inspect and download one above, or let Geofabrik fetch regional extracts automatically.",
              "hc-muted hc-text-sm",
            ),
        });
      }
      if (locSelect) {
        const ready = list.filter((j) => j.state === "ready");
        locSelect.replaceChildren(
          ...ready.map((j) => new Option(j.name, j.id)),
        );
      }
    } catch (err) {
      setText(spaceEl, String(err));
    }
  }

  function wireSourcesDrawer() {
    const kindSel = document.getElementById(
      "src-kind",
    ) as HTMLSelectElement | null;
    const inspectBtn = document.getElementById(
      "src-inspect",
    ) as HTMLButtonElement | null;
    const startBtn = document.getElementById(
      "src-start",
    ) as HTMLButtonElement | null;
    const planEl = document.getElementById("src-plan");
    const regBtn = document.getElementById(
      "src-location-register",
    ) as HTMLButtonElement | null;
    const locIdSel = document.getElementById(
      "src-location-id",
    ) as HTMLSelectElement | null;
    const locPathInput = document.getElementById(
      "src-location-path",
    ) as HTMLInputElement | null;
    const locStatusEl = document.getElementById("src-location-status");

    inspectBtn?.addEventListener("click", async () => {
      if (!kindSel) return;
      inspectBtn.disabled = true;
      sourcePlanInspect = null;
      if (startBtn) startBtn.disabled = true;
      setText(planEl, "Inspecting dated source checksum…");
      try {
        const res = await storageRequest("/admin/sources/inspect", {
          kind: kindSel.value,
        });
        sourcePlanInspect = res;
        setText(
          planEl,
          `${res.name} · ${storageSize(res.bytes)} · ready to download.`,
        );
        if (startBtn) startBtn.disabled = false;
      } catch (err) {
        setText(planEl, String(err));
        reportHostError(err, "Inspect source");
      } finally {
        inspectBtn.disabled = false;
      }
    });

    startBtn?.addEventListener("click", async () => {
      if (!sourcePlanInspect) return;
      startBtn.disabled = true;
      try {
        await storageRequest("/admin/sources/start", {
          id: sourcePlanInspect.id,
        });
        setText(planEl, "Download started on server.");
        await refreshSourcesDrawer();
      } catch (err) {
        setText(planEl, String(err));
        reportHostError(err, "Start download");
        startBtn.disabled = false;
      }
    });

    regBtn?.addEventListener("click", async () => {
      if (!locIdSel || !locPathInput) return;
      regBtn.disabled = true;
      try {
        const res = await storageRequest("/admin/sources/location", {
          id: locIdSel.value,
          path: locPathInput.value.trim(),
        });
        setText(locStatusEl, res.message ?? "Registered.");
        await refreshSourcesDrawer();
      } catch (err) {
        setText(locStatusEl, String(err));
        reportHostError(err, "Register PBF");
      } finally {
        regBtn.disabled = false;
      }
    });

    document
      .getElementById("create-sources-trigger")
      ?.addEventListener("click", () => {
        void refreshSourcesDrawer();
      });
  }

  function updateFromPreparations(data: PreparationsPayload) {
    cachedSources = data.cachedSources ?? [];
    oceanSourceInfo = data.oceanSource ?? null;
    oceanSourceLoaded = true;
    publishLocalSources({
      cachedSources,
      oceanSource: oceanSourceInfo,
    });
    updateOceanSourceStatus();
    rebuildSourceSelectOptions();
    renderCanonicalStrip();
    const sig = cachedSources.map((s) => `${s.id}:${s.sha256 ?? ""}`).join("|");
    const sourcesChanged = sig !== lastCachedSourceSignature;
    lastCachedSourceSignature = sig;
    if (!canonicalSnapshot || sourcesChanged) {
      void fetchCanonicalSnapshot({ force: sourcesChanged }).catch(() => null);
    }
    if (data.storage) {
      setText(
        storageSummary,
        `${storageSize(data.storage.availableBytes)} free of ${storageSize(data.storage.totalBytes)}`,
      );
    }
  }

  function updateFromCoverage(data: NetworkCoverageResponse) {
    coverageData = data;
    syncViewState();
  }

  function preloadShardForCompile(shard: string, template: CreateTemplateId = "regional-nav") {
    activeTemplate = template;
    sourceMode = "compile";
    applyTemplateDefaults(template);
    applyShardSelection(shard, true);
    syncViewState();
    switchTab("create");
    void ensurePreview();
  }

  async function ensurePreview() {
    void fetchCanonicalSnapshot().catch(() => null);
    if (!previewInitialized) {
      await initMapPreview();
    } else {
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    }
  }

  onCanonicalSnapshotChange((next) => {
    applyCanonicalSnapshot(next);
  });

  initOptionalUploadsAndImporters();
  wireSourcesDrawer();
  applyTemplateDefaults(activeTemplate);
  applyShardSelection("z5/17/11", false);
  syncViewState();

  return {
    updateFromPreparations,
    updateFromCoverage,
    applyCanonicalSnapshot,
    refreshSourcesDrawer,
    preloadShardForCompile,
    ensurePreview,
  };
}
