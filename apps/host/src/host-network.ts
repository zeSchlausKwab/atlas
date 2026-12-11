import {
  apiJson,
  apiPost,
  createEl,
  safeHttpUrl,
  truncateNpub,
  type ContributePlanItem,
  type ContributePlanResponse,
  type CoverageCell,
  type FederationSummaryResponse,
  type NetworkCoverageResponse,
} from "./host-api";
import { storageSize } from "./host-budget";
import { setText } from "./host-dom";
import { openActivityDrawer } from "./host-shell";
import { storageRequest } from "./host-storage";
import { reportHostError, reportHostNotice } from "./host-toast";
import type { ValidationController } from "./host-validation";

const SVG_NS = "http://www.w3.org/2000/svg";

export type HeatmapTier = 0 | 1 | 2 | 3;

export type CapabilityProfileId =
  | "geometry"
  | "geometry-driving"
  | "nav-driving"
  | "nav-full"
  | "full-stack";

export type CapabilityCreateTemplateId =
  | "world-geometry"
  | "world-geometry-driving"
  | "world-nav-driving"
  | "regional-nav"
  | "regional-full";

export interface CapabilityProfileMeta {
  id: CapabilityProfileId;
  optionLabel: string;
  shortLabel: string;
  ratio: number;
  template: CapabilityCreateTemplateId;
}

export const CAPABILITY_PROFILES: readonly CapabilityProfileMeta[] = [
  {
    id: "geometry",
    optionLabel: "Geometry only (1×)",
    shortLabel: "Geometry",
    ratio: 1.0,
    template: "world-geometry",
  },
  {
    id: "geometry-driving",
    optionLabel: "Geometry + Driving (~1.2×)",
    shortLabel: "Geom + Driving",
    ratio: 1.2,
    template: "world-geometry-driving",
  },
  {
    id: "nav-driving",
    optionLabel: "Nav + Driving + Search (~1.7×)",
    shortLabel: "Nav + Driving",
    ratio: 1.68,
    template: "world-nav-driving",
  },
  {
    id: "nav-full",
    optionLabel: "Full Nav · 3-mode + Search (~2.7×)",
    shortLabel: "Full Nav",
    ratio: 2.7,
    template: "regional-nav",
  },
  {
    id: "full-stack",
    optionLabel: "Full Stack · All Capabilities (~5.5×)",
    shortLabel: "Full Stack",
    ratio: 5.5,
    template: "regional-full",
  },
] as const;

export function normalizeCapabilityProfile(raw: unknown): CapabilityProfileId {
  switch (raw) {
    case "geometry":
    case "geometry-driving":
    case "nav-driving":
    case "nav-full":
    case "full-stack":
      return raw;
    case "routing":
      return "nav-full";
    default:
      return "geometry";
  }
}

export function capabilityProfileMeta(
  capability: string | undefined | null,
): CapabilityProfileMeta {
  const id = normalizeCapabilityProfile(capability);
  return CAPABILITY_PROFILES.find((p) => p.id === id) ?? CAPABILITY_PROFILES[0]!;
}

export function capabilityShortLabel(family: string | undefined | null): string {
  if (!family) return "Geometry";
  if (family === "terrain") return "Terrain";
  if (family === "routing") return "Routing";
  const found = CAPABILITY_PROFILES.find((p) => p.id === family);
  return found ? found.shortLabel : family;
}

export function capabilityToCreateTemplate(
  capability: string | undefined | null,
): CapabilityCreateTemplateId {
  return capabilityProfileMeta(capability).template;
}

export function estimateCellCapabilityBytes(
  cell: Pick<
    CoverageCell,
    | "estimatedBytes"
    | "estimatedGeometryBytes"
    | "estimatedGeometryDrivingBytes"
    | "estimatedNavDrivingBytes"
    | "estimatedNavFullBytes"
    | "estimatedFullStackBytes"
  >,
  capability: string | undefined | null,
): number {
  const profile = capabilityProfileMeta(capability);
  const positive = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
  const baseGeom =
    positive(cell.estimatedGeometryBytes) ?? positive(cell.estimatedBytes) ?? 0;

  switch (profile.id) {
    case "geometry":
      return positive(cell.estimatedGeometryBytes) ?? Math.round(baseGeom * profile.ratio);
    case "geometry-driving":
      return positive(cell.estimatedGeometryDrivingBytes) ?? Math.round(baseGeom * profile.ratio);
    case "nav-driving":
      return positive(cell.estimatedNavDrivingBytes) ?? Math.round(baseGeom * profile.ratio);
    case "nav-full":
      return positive(cell.estimatedNavFullBytes) ?? Math.round(baseGeom * profile.ratio);
    case "full-stack":
      return positive(cell.estimatedFullStackBytes) ?? Math.round(baseGeom * profile.ratio);
  }
}

export function familiesSatisfyCapability(
  families: readonly string[] | undefined,
  capability: CapabilityProfileId,
): boolean {
  if (!families?.length) return false;
  const hasGeometry = families.some(
    (f) => f.startsWith("tile:") || f === "vector-rendering" || f === "geometry",
  );
  const hasDriving = families.some(
    (f) => f === "routing:driving" || f === "routing-driving" || f === "routing",
  );
  const hasCycling = families.some(
    (f) => f === "routing:cycling" || f === "routing-cycling",
  );
  const hasWalking = families.some(
    (f) => f === "routing:walking" || f === "routing-walking",
  );
  const hasThreeModeRouting = hasDriving && hasCycling && hasWalking;
  const hasSearch = families.some(
    (f) => f.startsWith("search") || f === "address-search",
  );
  const hasFullStackExtras = families.some(
    (f) =>
      f === "objects" ||
      f === "source-objects" ||
      f === "ai-scene" ||
      f.startsWith("ai:") ||
      f === "boundaries" ||
      f.startsWith("features:") ||
      f === "feature-extraction",
  );

  switch (capability) {
    case "geometry":
      return hasGeometry;
    case "geometry-driving":
      return hasGeometry && hasDriving;
    case "nav-driving":
      return hasGeometry && hasDriving && hasSearch;
    case "nav-full":
      return hasGeometry && hasThreeModeRouting && hasSearch;
    case "full-stack":
      return hasGeometry && hasThreeModeRouting && hasSearch && hasFullStackExtras;
  }
}

export function canCompileCellForCapability(
  cell: Pick<CoverageCell, "localHosted" | "canCompile" | "canCompileForContinent">,
  coverage: Pick<NetworkCoverageResponse, "localPbfSources"> | null,
): boolean {
  if (typeof cell.canCompileForContinent === "boolean") {
    return cell.canCompileForContinent;
  }
  const hasAnyLocalPbf = (coverage?.localPbfSources?.length ?? 0) > 0;
  if (cell.localHosted) {
    return Boolean(cell.canCompile || hasAnyLocalPbf);
  }
  return Boolean(cell.canCompile ?? hasAnyLocalPbf);
}

export interface CellCompileActionState {
  capability: CapabilityProfileId;
  template: CapabilityCreateTemplateId;
  estimatedBytes: number;
  estimateText: string;
  canCompileLocally: boolean;
  localAlreadyCovers: boolean;
  isUpgrade: boolean;
  shouldCompileDirectly: boolean;
  buttonLabel: string;
}

export function describeCellCompileAction(
  cell: Pick<
    CoverageCell,
    | "localHosted"
    | "canCompile"
    | "canCompileForContinent"
    | "estimatedBytes"
    | "estimatedGeometryBytes"
    | "estimatedGeometryDrivingBytes"
    | "estimatedNavDrivingBytes"
    | "estimatedNavFullBytes"
    | "estimatedFullStackBytes"
    | "hosters"
  >,
  capabilityInput: string | undefined | null,
  coverage: Pick<NetworkCoverageResponse, "localPbfSources"> | null,
): CellCompileActionState {
  const capability = normalizeCapabilityProfile(capabilityInput);
  const template = capabilityToCreateTemplate(capability);
  const estimatedBytes = estimateCellCapabilityBytes(cell, capability);
  const localHoster = cell.hosters.find((h) => h.local);
  const localAlreadyCovers = Boolean(
    cell.localHosted &&
      (localHoster?.families?.length
        ? familiesSatisfyCapability(localHoster.families, capability)
        : capability === "geometry"),
  );
  const isUpgrade = Boolean(cell.localHosted && !localAlreadyCovers);
  const canCompileLocally = canCompileCellForCapability(cell, coverage);
  const shouldCompileDirectly = Boolean(
    canCompileLocally && (!cell.localHosted || isUpgrade),
  );
  const buttonLabel = shouldCompileDirectly
    ? isUpgrade
      ? "Upgrade shard"
      : "Compile this shard"
    : "Open in Create…";
  const estimateText =
    estimatedBytes > 0
      ? localAlreadyCovers
        ? `~${storageSize(estimatedBytes)} · hosted`
        : isUpgrade
          ? `~${storageSize(estimatedBytes)} · upgrade`
          : `~${storageSize(estimatedBytes)}`
      : "";

  return {
    capability,
    template,
    estimatedBytes,
    estimateText,
    canCompileLocally,
    localAlreadyCovers,
    isUpgrade,
    shouldCompileDirectly,
    buttonLabel,
  };
}

export function buildContributeItemsPayload(
  plan: Pick<ContributePlanResponse, "items" | "family">,
  fallbackFamily?: string | null,
): ContributePlanItem[] {
  const defaultFamily = normalizeCapabilityProfile(
    plan.family || fallbackFamily,
  );
  return plan.items.map((item) => ({
    ...item,
    family: item.family || defaultFamily,
  }));
}

export function normalizeCellTier(cell: Pick<CoverageCell, "hosterCount" | "tier">): HeatmapTier {
  if (typeof cell.hosterCount === "number" && Number.isFinite(cell.hosterCount)) {
    if (cell.hosterCount <= 0) return 0;
    if (cell.hosterCount === 1) return 1;
    if (cell.hosterCount === 2) return 2;
    return 3;
  }
  const raw = String(cell.tier ?? "").toLowerCase();
  if (raw === "0" || raw === "gap" || raw === "uncovered") return 0;
  if (raw === "1" || raw === "fragile") return 1;
  if (raw === "2" || raw === "growing") return 2;
  return 3;
}

export function tierLabel(tier: HeatmapTier): string {
  switch (tier) {
    case 0:
      return "Gap (0 hosters)";
    case 1:
      return "Fragile (1 hoster)";
    case 2:
      return "Growing (2 hosters)";
    case 3:
      return "Healthy (3+ hosters)";
  }
}

/**
 * Pure SVG Mercator 32×N grid builder for inhabited z5 land cells.
 * Open-ocean cells are intentionally omitted so ocean never creates false red gaps.
 */
export function buildCoverageHeatmapSvg(
  cells: readonly CoverageCell[],
  selectedShard: string | null,
  onSelect?: (cell: CoverageCell) => void,
): SVGSVGElement {
  let yMin = 3;
  let yMax = 26;
  for (const c of cells) {
    if (c.y < yMin) yMin = c.y;
    if (c.y > yMax) yMax = c.y;
  }
  const cols = 32;
  const rows = Math.max(1, yMax - yMin + 1);
  const cellPx = 22;
  const width = cols * cellPx;
  const height = rows * cellPx;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "hc-heatmap-svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute(
    "aria-label",
    `Global z5 inhabited land coverage map (${cells.length} inhabited cells)`,
  );

  // Subtle pattern definitions for non-color-only visual differentiation
  const defs = document.createElementNS(SVG_NS, "defs");
  const gapPattern = document.createElementNS(SVG_NS, "pattern");
  gapPattern.setAttribute("id", "hc-gap-hatch");
  gapPattern.setAttribute("width", "6");
  gapPattern.setAttribute("height", "6");
  gapPattern.setAttribute("patternUnits", "userSpaceOnUse");
  gapPattern.setAttribute("patternTransform", "rotate(45)");
  const hatchLine = document.createElementNS(SVG_NS, "line");
  hatchLine.setAttribute("x1", "0");
  hatchLine.setAttribute("y1", "0");
  hatchLine.setAttribute("x2", "0");
  hatchLine.setAttribute("y2", "6");
  hatchLine.setAttribute("stroke", "rgb(255 255 255 / 0.28)");
  hatchLine.setAttribute("stroke-width", "1.6");
  gapPattern.append(hatchLine);
  defs.append(gapPattern);
  svg.append(defs);

  // Subtle Mercator ocean graticule every 4 cells
  const gridGroup = document.createElementNS(SVG_NS, "g");
  gridGroup.setAttribute("stroke", "currentColor");
  gridGroup.setAttribute("stroke-opacity", "0.08");
  gridGroup.setAttribute("stroke-width", "1");
  for (let x = 0; x <= cols; x += 4) {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", String(x * cellPx));
    line.setAttribute("y1", "0");
    line.setAttribute("x2", String(x * cellPx));
    line.setAttribute("y2", String(height));
    gridGroup.append(line);
  }
  for (let y = 0; y <= rows; y += 4) {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", "0");
    line.setAttribute("y1", String(y * cellPx));
    line.setAttribute("x2", String(width));
    line.setAttribute("y2", String(y * cellPx));
    gridGroup.append(line);
  }
  svg.append(gridGroup);

  const cellsGroup = document.createElementNS(SVG_NS, "g");
  for (const cell of cells) {
    const tier = normalizeCellTier(cell);
    const px = cell.x * cellPx;
    const py = (cell.y - yMin) * cellPx;

    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("role", "button");
    g.setAttribute("tabindex", "0");
    g.setAttribute("data-shard", cell.shard);
    g.setAttribute("data-tier", String(tier));
    g.setAttribute("data-local", String(Boolean(cell.localHosted)));
    g.setAttribute(
      "aria-label",
      `${cell.shard} · ${cell.label} · ${tierLabel(tier)}${cell.localHosted ? " · Hosted locally" : ""}`,
    );

    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("class", "hc-z5-cell");
    rect.setAttribute("x", String(px + 1));
    rect.setAttribute("y", String(py + 1));
    rect.setAttribute("width", String(cellPx - 2));
    rect.setAttribute("height", String(cellPx - 2));
    rect.setAttribute("rx", "2.5");
    rect.setAttribute("data-shard", cell.shard);
    rect.setAttribute("data-tier", String(tier));
    rect.setAttribute("data-local", String(Boolean(cell.localHosted)));
    rect.setAttribute("data-selected", String(cell.shard === selectedShard));
    g.append(rect);

    // Non-color pattern overlay for red gaps (0 hosters)
    if (tier === 0) {
      const hatch = document.createElementNS(SVG_NS, "rect");
      hatch.setAttribute("x", String(px + 1));
      hatch.setAttribute("y", String(py + 1));
      hatch.setAttribute("width", String(cellPx - 2));
      hatch.setAttribute("height", String(cellPx - 2));
      hatch.setAttribute("rx", "2.5");
      hatch.setAttribute("fill", "url(#hc-gap-hatch)");
      hatch.setAttribute("pointer-events", "none");
      g.append(hatch);
    }

    // Numeric / local badge inside cell for accessibility beyond color alone
    const glyph = document.createElementNS(SVG_NS, "text");
    glyph.setAttribute("x", String(px + cellPx / 2));
    glyph.setAttribute("y", String(py + cellPx / 2 + 3.5));
    glyph.setAttribute("text-anchor", "middle");
    glyph.setAttribute("font-size", "9");
    glyph.setAttribute("font-weight", "700");
    glyph.setAttribute("fill", "#ffffff");
    glyph.setAttribute("pointer-events", "none");
    glyph.textContent = cell.localHosted
      ? "★"
      : cell.hosterCount >= 3
        ? "3+"
        : String(Math.max(0, cell.hosterCount));
    g.append(glyph);

    const title = document.createElementNS(SVG_NS, "title");
    title.textContent = `${cell.shard} · ${cell.label} (${cell.continent}) — ${tierLabel(tier)} · ~${storageSize(cell.estimatedBytes || cell.estimatedGeometryBytes)}`;
    g.append(title);

    if (onSelect) {
      g.addEventListener("click", () => onSelect(cell));
      g.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(cell);
        }
      });
    }

    cellsGroup.append(g);
  }
  svg.append(cellsGroup);
  return svg;
}

export function countContributeQueued(res: {
  queuedMirrors?: unknown;
  queuedBuilds?: unknown;
}): { mirrors: number; builds: number; total: number } {
  const count = (v: unknown) =>
    Array.isArray(v)
      ? v.length
      : typeof v === "number" && Number.isFinite(v)
        ? v
        : 0;
  const mirrors = count(res?.queuedMirrors);
  const builds = count(res?.queuedBuilds);
  return { mirrors, builds, total: mirrors + builds };
}

export function createNetworkController(options: {
  validation: ValidationController;
  onCoverageLoaded?: (data: NetworkCoverageResponse) => void;
  onCompileShard?: (shard: string, template?: CapabilityCreateTemplateId) => void;
  refreshPreparations: () => Promise<void>;
}) {
  let activeFamily = "all";
  let coverage: NetworkCoverageResponse | null = null;
  let selectedShard: string | null = null;
  let selectedCell: CoverageCell | null = null;
  let currentPlan: ContributePlanResponse | null = null;
  let loading = false;

  const impactHostedEl = document.getElementById("net-impact-hosted");
  const impactBytesEl = document.getElementById("net-impact-bytes");
  const impactReliantEl = document.getElementById("net-impact-reliant");
  const impactCoveredEl = document.getElementById("net-impact-covered");
  const refreshBtn = document.getElementById(
    "net-refresh-btn",
  ) as HTMLButtonElement | null;

  const familyButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      "#net-family-filter [data-family]",
    ),
  );
  const heatmapContainer = document.getElementById("net-heatmap-container");

  const cellTitleEl = document.getElementById("net-cell-title");
  const cellMetaEl = document.getElementById("net-cell-meta");
  const cellHostersEl = document.getElementById("net-cell-hosters");
  const cellActionsEl = document.getElementById("net-cell-actions");
  const cellCapabilitySelect = document.getElementById(
    "net-cell-capability",
  ) as HTMLSelectElement | null;
  const cellCapEstimateEl = document.getElementById("net-cell-cap-estimate");
  const cellMirrorBtn = document.getElementById(
    "net-cell-mirror",
  ) as HTMLButtonElement | null;
  const cellCompileBtn = document.getElementById(
    "net-cell-compile",
  ) as HTMLButtonElement | null;

  const plannerForm = document.getElementById(
    "net-planner-form",
  ) as HTMLFormElement | null;
  const budgetInput = document.getElementById(
    "net-budget-gb",
  ) as HTMLInputElement | null;
  const capabilitySelect = document.getElementById(
    "net-capability-select",
  ) as HTMLSelectElement | null;
  const strategySelect = document.getElementById(
    "net-strategy",
  ) as HTMLSelectElement | null;
  const continentSelect = document.getElementById(
    "net-continent-select",
  ) as HTMLSelectElement | null;
  const budgetChips = Array.from(
    document.querySelectorAll<HTMLButtonElement>("#net-budget-chips [data-gb]"),
  );
  const planPreviewEl = document.getElementById("net-plan-preview");
  const planSummaryEl = document.getElementById("net-plan-summary");
  const planBreakdownEl = document.getElementById("net-plan-breakdown");
  const planListEl = document.getElementById("net-plan-list");
  const planQueueBtn = document.getElementById(
    "net-plan-queue-btn",
  ) as HTMLButtonElement | null;
  const planStatusEl = document.getElementById("net-plan-status");

  const communityPillEl = document.getElementById("net-community-pill");
  const communityStatusEl = document.getElementById("net-community-status");
  const peersForm = document.getElementById(
    "net-peers-form",
  ) as HTMLFormElement | null;
  const peerUrlInput = document.getElementById(
    "net-peer-url",
  ) as HTMLInputElement | null;
  const peerPubkeyInput = document.getElementById(
    "net-peer-pubkey",
  ) as HTMLInputElement | null;
  const peerAddBtn = document.getElementById(
    "net-peer-add-btn",
  ) as HTMLButtonElement | null;
  const peersStatusEl = document.getElementById("net-peers-status");
  const peersListEl = document.getElementById("net-peers-list");

  function renderFederationDiscovery(fed: FederationSummaryResponse) {
    const comm = fed.community;
    const enabled = comm?.enabled !== false;
    const relays = comm?.relays ?? [];
    const count = comm?.count ?? 0;
    const active = enabled && relays.length > 0;
    if (communityPillEl) {
      communityPillEl.className = active ? "hc-pill hc-pill-ok" : "hc-pill";
      setText(
        communityPillEl,
        active
          ? `Nostr: ${count} ${count === 1 ? "offer" : "offers"} (${relays.length} ${relays.length === 1 ? "relay" : "relays"})`
          : "Nostr: No relays configured",
      );
    }
    setText(
      communityStatusEl,
      active
        ? `Always-on discovery across ${relays.length} ${relays.length === 1 ? "relay" : "relays"} (${relays.map((r) => r.replace(/^wss?:\/\//, "").replace(/\/$/, "")).join(", ")}) · ${count} remote ${count === 1 ? "offer" : "offers"} found. Edit relays in Server & Delivery.`
        : "No external Nostr discovery relays configured. Add relays in Server & Delivery to discover remote Atlas hosts.",
    );

    if (!peersListEl) return;
    peersListEl.replaceChildren();
    const peers = fed.peers ?? [];
    if (!peers.length) {
      peersListEl.append(
        createEl(
          "p",
          "No pinned trusted peers yet. Add a public Atlas host URL above to mirror shards directly.",
          "hc-muted hc-text-sm",
        ),
      );
      return;
    }
    for (const p of peers) {
      const row = createEl("div", undefined, "hc-hoster-row");
      const info = createEl("div", undefined, "hc-hoster-info");
      info.append(createEl("strong", p.url));
      const meta = [
        p.pubkey ? `pubkey ${p.pubkey.slice(0, 12)}…` : "auto-verified pubkey",
        p.error ? `Error: ${p.error}` : "Connected",
      ].join(" · ");
      info.append(createEl("span", meta, "hc-muted hc-text-sm"));
      const removeBtn = createEl(
        "button",
        "Remove",
        "hc-btn hc-btn-ghost hc-btn-sm",
      );
      removeBtn.type = "button";
      removeBtn.onclick = async () => {
        removeBtn.disabled = true;
        setText(peersStatusEl, `Removing ${p.url}…`);
        try {
          const updated = await apiPost<FederationSummaryResponse>(
            "/admin/federation/remove-peer",
            { url: p.url, ...(p.pubkey ? { pubkey: p.pubkey } : {}) },
          );
          renderFederationDiscovery(updated);
          setText(peersStatusEl, `Removed ${p.url}.`);
          await refresh(true);
        } catch (err) {
          setText(peersStatusEl, String(err));
          reportHostError(err, "Remove peer");
          removeBtn.disabled = false;
        }
      };
      row.append(info, removeBtn);
      peersListEl.append(row);
    }
  }

  function renderImpact(data: NetworkCoverageResponse) {
    const s = data.summary;
    setText(
      impactHostedEl,
      `${s.localHostedShards} ${s.localHostedShards === 1 ? "shard" : "shards"}`,
    );
    setText(
      impactBytesEl,
      s.localHostedBytes > 0
        ? `${storageSize(s.localHostedBytes)} hosted`
        : "0 MiB hosted",
    );
    setText(
      impactReliantEl,
      `${s.singleHosterReliantCells} ${s.singleHosterReliantCells === 1 ? "cell" : "cells"}`,
    );
    setText(
      impactCoveredEl,
      `${s.coveredCells} / ${s.totalInhabitedCells}`,
    );
  }

  function syncCellCompileControl(cell: CoverageCell) {
    const action = describeCellCompileAction(
      cell,
      cellCapabilitySelect?.value,
      coverage,
    );
    setText(cellCapEstimateEl, action.estimateText);

    if (cellCompileBtn) {
      cellCompileBtn.disabled = false;
      cellCompileBtn.textContent = action.buttonLabel;
      cellCompileBtn.onclick = async () => {
        if (!action.shouldCompileDirectly && options.onCompileShard) {
          options.onCompileShard(cell.shard, action.template);
          return;
        }
        cellCompileBtn.disabled = true;
        try {
          const res = await storageRequest("/admin/network/contribute", {
            items: [
              {
                shard: cell.shard,
                action: "compile",
                family: action.capability,
              },
            ],
            autoPruneScratch: true,
            autoUpdateManifest: true,
          });
          const { builds } = countContributeQueued(res ?? {});
          if (
            builds === 0 &&
            Array.isArray(res?.skipped) &&
            res.skipped.length > 0
          ) {
            reportHostNotice(
              `${cell.shard}: ${res.skipped[0]?.reason ?? "Already hosted or queued."}`,
              "Network",
            );
            cellCompileBtn.disabled = false;
          } else {
            reportHostNotice(
              `Queued ${action.isUpgrade ? "upgrade" : "compile"} (${capabilityShortLabel(action.capability)}) for ${cell.shard}.`,
              "Network",
            );
          }
          await options.refreshPreparations();
          openActivityDrawer();
        } catch (err) {
          reportHostError(err, "Compile shard");
          cellCompileBtn.disabled = false;
        }
      };
    }
  }

  function renderCellDetail(cell: CoverageCell | null) {
    selectedCell = cell;
    if (!cell) {
      setText(cellTitleEl, "Select a land cell");
      setText(
        cellMetaEl,
        "Click any inhabited z5 cell on the heatmap to view hosters, families, estimated size, and 1-click contribute actions.",
      );
      setText(cellCapEstimateEl, "");
      cellHostersEl?.replaceChildren();
      if (cellActionsEl) cellActionsEl.hidden = true;
      return;
    }

    const tier = normalizeCellTier(cell);
    setText(cellTitleEl, `${cell.shard} · ${cell.label}`);
    const geom = storageSize(
      cell.estimatedGeometryBytes || cell.estimatedBytes || 0,
    );
    const full = cell.estimatedFullStackBytes
      ? ` · Full stack ~${storageSize(cell.estimatedFullStackBytes)}`
      : "";
    setText(
      cellMetaEl,
      `${cell.continent} · ${tierLabel(tier)} · Geometry ~${geom}${full}`,
    );

    if (cellHostersEl) {
      cellHostersEl.replaceChildren();
      if (!cell.hosters.length) {
        cellHostersEl.append(
          createEl(
            "p",
            "No known hosters for this cell yet. Compiling this shard from a Planet or Regional PBF fills a gap for the entire network.",
            "hc-muted hc-text-sm",
          ),
        );
      } else {
        for (const h of cell.hosters) {
          const row = createEl("div", undefined, "hc-hoster-row");
          const avatarUrl = safeHttpUrl(h.image);
          if (avatarUrl) {
            const img = document.createElement("img");
            img.className = "hc-hoster-avatar";
            img.src = avatarUrl;
            img.alt = "";
            img.width = 24;
            img.height = 24;
            row.append(img);
          }
          const info = createEl("div", undefined, "hc-stack-sm");
          info.style.gap = "1px";
          const nameLine = createEl("div", undefined, "hc-row");
          nameLine.append(
            createEl("strong", h.name || truncateNpub(h.npub)),
            createEl("code", truncateNpub(h.npub), "hc-muted"),
          );
          if (h.local) {
            nameLine.append(createEl("span", "You", "hc-pill hc-pill-accent"));
          }
          const famText = h.families?.length
            ? h.families.slice(0, 5).join(", ")
            : "v4 shard";
          info.append(
            nameLine,
            createEl(
              "small",
              `${famText}${h.bytes ? ` · ${storageSize(h.bytes)}` : ""}`,
              "hc-muted",
            ),
          );
          row.append(info);
          cellHostersEl.append(row);
        }
      }
    }

    if (cellActionsEl) cellActionsEl.hidden = false;
    if (cellMirrorBtn) {
      cellMirrorBtn.hidden = !cell.canMirror || cell.localHosted;
      cellMirrorBtn.disabled = false;
      cellMirrorBtn.onclick = async () => {
        cellMirrorBtn.disabled = true;
        try {
          await storageRequest("/admin/network/contribute", {
            items: [
              {
                shard: cell.shard,
                action: "mirror",
                sourceId: cell.mirrorSourceId,
              },
            ],
          });
          reportHostNotice(`Queued mirror for ${cell.shard}.`, "Network");
          await options.refreshPreparations();
          openActivityDrawer();
        } catch (err) {
          reportHostError(err, "Mirror shard");
          cellMirrorBtn.disabled = false;
        }
      };
    }

    syncCellCompileControl(cell);
  }

  function renderHeatmap() {
    if (!heatmapContainer || !coverage) return;
    const svg = buildCoverageHeatmapSvg(
      coverage.cells,
      selectedShard,
      (cell) => {
        selectedShard = cell.shard;
        renderHeatmap();
        renderCellDetail(cell);
      },
    );
    heatmapContainer.replaceChildren(svg);
  }

  async function refresh(forceScan = false) {
    if (loading) return;
    loading = true;
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const coverageUrl = `/admin/network/coverage?family=${encodeURIComponent(activeFamily)}${forceScan ? "&refresh=1" : ""}`;
      const [data, fed] = await Promise.all([
        apiJson<NetworkCoverageResponse>(coverageUrl),
        apiJson<FederationSummaryResponse>("/admin/federation").catch(() => null),
      ]);
      coverage = data;
      renderImpact(data);
      if (fed) renderFederationDiscovery(fed);
      if (selectedShard) {
        const updated =
          data.cells.find((c) => c.shard === selectedShard) ?? null;
        renderCellDetail(updated);
      } else if (data.cells.length) {
        // Pre-select a fragile or local cell if present so detail panel is immediately helpful
        const pick =
          data.cells.find((c) => c.hosterCount === 1) ??
          data.cells.find((c) => c.localHosted) ??
          data.cells[0]!;
        selectedShard = pick.shard;
        renderCellDetail(pick);
      }
      renderHeatmap();
      options.onCoverageLoaded?.(data);
    } catch (err) {
      setText(
        impactBytesEl,
        `Coverage unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  for (const btn of familyButtons) {
    btn.addEventListener("click", () => {
      activeFamily = btn.dataset.family ?? "all";
      for (const other of familyButtons) {
        other.setAttribute("aria-pressed", String(other === btn));
      }
      void refresh(false);
    });
  }

  refreshBtn?.addEventListener("click", () => void refresh(true));

  cellCapabilitySelect?.addEventListener("change", () => {
    if (selectedCell) {
      syncCellCompileControl(selectedCell);
    }
  });

  peersForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!options.validation.validateForm(peersForm)) return;
    const url = peerUrlInput?.value.trim() ?? "";
    const pubkey = peerPubkeyInput?.value.trim() ?? "";
    if (peerAddBtn) peerAddBtn.disabled = true;
    setText(peersStatusEl, `Connecting to ${url}…`);
    try {
      const fed = await apiPost<FederationSummaryResponse>(
        "/admin/federation/peer",
        { url, ...(pubkey ? { pubkey } : {}) },
      );
      if (peerUrlInput) {
        peerUrlInput.value = "";
        options.validation.syncControl(peerUrlInput, false);
      }
      if (peerPubkeyInput) {
        peerPubkeyInput.value = "";
        options.validation.syncControl(peerPubkeyInput, false);
      }
      renderFederationDiscovery(fed);
      setText(peersStatusEl, `Added trusted peer ${url}.`);
      reportHostNotice(`Added trusted peer ${url}.`, "Trusted Peers");
      await refresh(true);
    } catch (err) {
      setText(peersStatusEl, String(err));
      reportHostError(err, "Add trusted peer");
    } finally {
      if (peerAddBtn) peerAddBtn.disabled = false;
    }
  });

  // Budget preset chips
  for (const chip of budgetChips) {
    chip.addEventListener("click", () => {
      const gb = chip.dataset.gb ?? "50";
      if (budgetInput) {
        budgetInput.value = gb;
        options.validation.syncControl(budgetInput, false);
      }
      for (const other of budgetChips) {
        other.setAttribute("aria-pressed", String(other === chip));
      }
    });
  }

  budgetInput?.addEventListener("input", () => {
    const val = budgetInput.value.trim();
    for (const chip of budgetChips) {
      chip.setAttribute("aria-pressed", String(chip.dataset.gb === val));
    }
  });

  // Preview Donate Plan
  plannerForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!options.validation.validateForm(plannerForm)) return;
    const budgetGb = Number(budgetInput?.value ?? 50);
    const strategy = strategySelect?.value ?? "strengthen-fragile";
    const continent = continentSelect?.value || undefined;
    const selectedFamily = normalizeCapabilityProfile(capabilitySelect?.value);
    setText(planStatusEl, "Calculating highest-impact shards for your budget…");
    if (planPreviewEl) planPreviewEl.hidden = true;
    try {
      const plan = (await storageRequest("/admin/network/contribute-plan", {
        budgetGb,
        strategy,
        continent,
        family: selectedFamily,
        preferMirror: true,
      })) as ContributePlanResponse;
      currentPlan = plan;
      if (!plan.items?.length) {
        setText(
          planStatusEl,
          "No additional shards fit this budget and strategy right now (your server may already cover them).",
        );
        return;
      }
      setText(planStatusEl, "");
      if (planPreviewEl) planPreviewEl.hidden = false;
      const planFamily = plan.family || selectedFamily;
      setText(
        planSummaryEl,
        `${plan.items.length} ${plan.items.length === 1 ? "shard" : "shards"} · ${capabilityShortLabel(planFamily)} · ~${plan.totalEstimatedGb.toFixed(1)} GB (budget ${plan.budgetGb} GB)`,
      );
      setText(
        planBreakdownEl,
        `${plan.mirrorCount} Merkle mirror${plan.mirrorCount === 1 ? "" : "s"} · ${plan.compileCount} PBF compile${plan.compileCount === 1 ? "" : "s"}${plan.impactSummary ? ` — ${plan.impactSummary}` : ""}`,
      );
      if (planListEl) {
        planListEl.replaceChildren();
        for (const item of plan.items) {
          const li = createEl("li", undefined, "hc-plan-item");
          const top = createEl("div", undefined, "hc-row");
          const itemCapLabel = capabilityShortLabel(item.family || planFamily);
          const actionLabel = item.action === "mirror" ? "Mirror" : "Compile";
          top.append(
            createEl("strong", item.shard),
            createEl(
              "span",
              `${actionLabel} · ${itemCapLabel}`,
              item.action === "mirror"
                ? "hc-pill hc-pill-info"
                : "hc-pill hc-pill-accent",
            ),
          );
          li.append(
            top,
            createEl(
              "span",
              `${item.label ?? item.continent ?? "Land shard"} · ~${storageSize(item.estimatedBytes)}`,
              "hc-muted",
            ),
          );
          planListEl.append(li);
        }
      }
    } catch (err) {
      setText(planStatusEl, String(err));
      reportHostError(err, "Contribute planner");
    }
  });

  // Queue Planned Contribution
  planQueueBtn?.addEventListener("click", async () => {
    if (!currentPlan?.items?.length) return;
    planQueueBtn.disabled = true;
    setText(planStatusEl, "Queueing contribution plan…");
    try {
      const items = buildContributeItemsPayload(
        currentPlan,
        capabilitySelect?.value,
      );
      const res = await storageRequest("/admin/network/contribute", {
        items,
        autoPruneScratch: true,
        autoUpdateManifest: true,
      });
      const { mirrors, builds, total } = countContributeQueued(res ?? {});
      setText(
        planStatusEl,
        `Queued ${total} contribution ${total === 1 ? "job" : "jobs"} (${mirrors} ${mirrors === 1 ? "mirror" : "mirrors"}, ${builds} ${builds === 1 ? "build" : "builds"}).`,
      );
      reportHostNotice(`Queued ${total} contribution jobs.`, "Contribute");
      await options.refreshPreparations();
      openActivityDrawer();
    } catch (err) {
      setText(planStatusEl, String(err));
      reportHostError(err, "Queue contribution");
    } finally {
      planQueueBtn.disabled = false;
    }
  });

  return {
    refresh,
  };
}
