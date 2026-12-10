import {
  CAPABILITIES,
  cellMatchesFilters,
  formatBytesCompact,
  formatGib,
  shortNpub,
  type CapabilityFilter,
  type CapabilityId,
  type CoverageCellState,
  type NetworkCoverageSnapshot,
  type TransportFilter,
  type TransportKind,
} from "./coverage-data";

export type HeatmapColorMode = "transport" | "redundancy";

export interface CoverageMonitorCallbacks {
  onFlyToCell: (cell: CoverageCellState) => void;
  onRefresh: () => void;
  onAnnounce: (message: string) => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

const CAP_MAP = new Map(CAPABILITIES.map((c) => [c.id, c]));

export const FIPS_DIRECT_TOOLTIP =
  "Same Native FIPS v4 mesh protocol (UDP port 39020 + XOR-8 FEC). This node also publishes a public UDP entry address for direct 1-hop connections and mesh bootstrap.";

export const FIPS_NAT_TOOLTIP =
  "Same Native FIPS v4 mesh protocol (UDP port 39020 + XOR-8 FEC). This node runs behind home NAT with no public port and is reached seamlessly via outbound mesh peering.";

type PopoverEl = HTMLElement & {
  popover?: string;
  showPopover?: (options?: { source?: HTMLElement }) => void;
  hidePopover?: () => void;
};

let fipsTooltipSeq = 0;
let fipsTooltipListenersWired = false;
const ownedTooltipTriggers = new WeakSet<HTMLElement>();

function supportsNativePopover(): boolean {
  return (
    typeof HTMLElement !== "undefined" &&
    Object.hasOwn(HTMLElement.prototype, "popover")
  );
}

function supportsInterestInvokers(): boolean {
  return (
    typeof HTMLButtonElement !== "undefined" &&
    "interestForElement" in HTMLButtonElement.prototype
  );
}

function wireFipsTooltipDocumentListeners() {
  if (fipsTooltipListenersWired || typeof document === "undefined") return;
  fipsTooltipListenersWired = true;

  // Keep aria-expanded synced from the popover's real state via capturing toggle listener
  document.addEventListener(
    "toggle",
    (rawEvent) => {
      const target = rawEvent.target;
      if (!(target instanceof HTMLElement) || !target.id) return;
      if (!target.classList.contains("fips-tooltip")) return;
      const newState = (rawEvent as Event & { newState?: string }).newState;
      const isOpen = newState === "open";
      const selector = `[interestfor="${CSS.escape(target.id)}"], [popovertarget="${CSS.escape(target.id)}"]`;
      for (const trigger of document.querySelectorAll<HTMLElement>(selector)) {
        if (ownedTooltipTriggers.has(trigger)) {
          trigger.setAttribute("aria-expanded", String(isOpen));
        }
      }
    },
    true,
  );

  // Where popover="hint" falls back to "manual", promote toggletips to "auto" on beforetoggle
  // so Escape and light-dismiss always close them.
  if (supportsNativePopover()) {
    const probe = document.createElement("div") as PopoverEl;
    probe.popover = "hint";
    if (probe.popover !== "hint") {
      document.addEventListener(
        "beforetoggle",
        (rawEvent) => {
          const target = rawEvent.target;
          if (!(target instanceof HTMLElement) || !target.id) return;
          const newState = (rawEvent as Event & { newState?: string }).newState;
          if (
            newState === "open" &&
            target.getAttribute("popover") === "hint" &&
            document.querySelector(`[popovertarget="${CSS.escape(target.id)}"]`)
          ) {
            (target as PopoverEl).popover = "auto";
          }
        },
        true,
      );
    }
  }
}

export function createFipsBadge(hasDirectFipsUdp: boolean): HTMLElement {
  wireFipsTooltipDocumentListeners();

  const label = hasDirectFipsUdp ? "FIPS Direct" : "FIPS Mesh (NAT)";
  const description = hasDirectFipsUdp ? FIPS_DIRECT_TOOLTIP : FIPS_NAT_TOOLTIP;
  const tipId = `fips-tip-${++fipsTooltipSeq}`;

  const wrap = el("span", "badge-tip-wrap");

  const trigger = el("button", "badge badge-fips badge-tip");
  trigger.type = "button";
  trigger.setAttribute("popovertarget", tipId);
  trigger.setAttribute("popovertargetaction", "show");
  trigger.setAttribute("interestfor", tipId);
  trigger.setAttribute("aria-expanded", "false");
  trigger.append(
    document.createTextNode(label),
    el("span", "badge-tip-icon", "?"),
  );
  trigger.lastElementChild?.setAttribute("aria-hidden", "true");
  ownedTooltipTriggers.add(trigger);

  const tip = el("div", "fips-tooltip", description) as PopoverEl;
  tip.id = tipId;
  tip.setAttribute("popover", "hint");
  tip.setAttribute("role", "tooltip");

  if (!supportsNativePopover()) {
    // Graceful fallback for pre-Popover browsers
    trigger.title = description;
  } else if (!supportsInterestInvokers()) {
    // Progressive WCAG 1.4.13 hover/focus support when native interestfor is unavailable
    let closeTimer: number | null = null;
    const cancelClose = () => {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
    };
    const showTip = () => {
      cancelClose();
      if (!tip.isConnected || tip.matches(":popover-open")) return;
      try {
        tip.showPopover?.({ source: trigger });
      } catch {
        try {
          tip.showPopover?.();
        } catch {
          /* ignore */
        }
      }
    };
    const scheduleClose = () => {
      cancelClose();
      closeTimer = window.setTimeout(() => {
        closeTimer = null;
        if (!tip.isConnected) return;
        try {
          if (tip.matches(":popover-open")) tip.hidePopover?.();
        } catch {
          /* ignore */
        }
      }, 140);
    };

    trigger.addEventListener("pointerenter", showTip);
    trigger.addEventListener("pointerleave", scheduleClose);
    trigger.addEventListener("focusin", showTip);
    trigger.addEventListener("focusout", scheduleClose);
    tip.addEventListener("pointerenter", cancelClose);
    tip.addEventListener("pointerleave", scheduleClose);
  }

  wrap.append(trigger, tip);
  return wrap;
}

function transportBadgeMeta(kind: TransportKind | "gap"): {
  label: string;
  cls: string;
} {
  switch (kind) {
    case "dual-stack":
      return { label: "HTTPS + FIPS", cls: "badge-dual" };
    case "https-only":
      return { label: "Public HTTPS", cls: "badge-https" };
    case "fips-only":
      return { label: "Native FIPS", cls: "badge-fips" };
    default:
      return { label: "Uncovered gap", cls: "badge-gap" };
  }
}

export class CoverageMonitorUI {
  private snapshot: NetworkCoverageSnapshot | null = null;
  private selectedShard = "z5/15/10";
  private transportFilter: TransportFilter = "all";
  private capabilityFilter: CapabilityFilter = "all";
  private colorMode: HeatmapColorMode = "transport";
  private isScanning = false;

  private readonly kpiHost: HTMLElement;
  private readonly feedHost: HTMLElement;
  private readonly filtersHost: HTMLElement;
  private readonly mapHost: HTMLElement;
  private readonly legendHost: HTMLElement;
  private readonly inspectorHost: HTMLElement;
  private readonly continentsHost: HTMLElement;
  private readonly basemapsHost: HTMLElement;
  private readonly contributorsHost: HTMLElement;
  private readonly tableHost: HTMLElement;
  private readonly refreshBtn: HTMLButtonElement | null;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: CoverageMonitorCallbacks,
  ) {
    this.kpiHost = root.querySelector("[data-cov-kpis]")!;
    this.feedHost = root.querySelector("[data-cov-feeds]")!;
    this.filtersHost = root.querySelector("[data-cov-filters]")!;
    this.mapHost = root.querySelector("[data-cov-map]")!;
    this.legendHost = root.querySelector("[data-cov-legend]")!;
    this.inspectorHost = root.querySelector("[data-cov-inspector]")!;
    this.continentsHost = root.querySelector("[data-cov-continents]")!;
    this.basemapsHost = root.querySelector("[data-cov-basemaps]")!;
    this.contributorsHost = root.querySelector("[data-cov-contributors]")!;
    this.tableHost = root.querySelector("[data-cov-table]")!;
    this.refreshBtn = root.querySelector<HTMLButtonElement>("[data-cov-refresh]");

    this.refreshBtn?.addEventListener("click", () => {
      this.callbacks.onRefresh();
    });
  }

  setScanning(scanning: boolean) {
    this.isScanning = scanning;
    if (this.refreshBtn) {
      this.refreshBtn.disabled = scanning;
      this.refreshBtn.textContent = scanning ? "Scanning relays…" : "Refresh live scan";
    }
  }

  update(snapshot: NetworkCoverageSnapshot) {
    this.snapshot = snapshot;
    // Prefer a dual-stack covered cell as initial selection if current selection is empty
    const current = snapshot.cellByShard.get(this.selectedShard);
    if (!current || current.hosterCount === 0) {
      const preferred =
        snapshot.cellByShard.get("z5/15/10") ??
        snapshot.cells.find((c) => c.transport === "dual-stack") ??
        snapshot.cells.find((c) => c.hosterCount > 0) ??
        snapshot.cells[0];
      if (preferred) this.selectedShard = preferred.cell.shard;
    }
    this.renderAll();
  }

  private renderAll() {
    if (!this.snapshot) return;
    this.renderFeeds(this.snapshot);
    this.renderKpis(this.snapshot);
    this.renderFilters(this.snapshot);
    this.renderLegend();
    this.renderHeatmap(this.snapshot);
    this.renderInspector(this.snapshot);
    this.renderContinents(this.snapshot);
    this.renderBasemaps(this.snapshot);
    this.renderContributors(this.snapshot);
    this.renderTable(this.snapshot);
  }

  private renderFeeds(snap: NetworkCoverageSnapshot) {
    this.feedHost.replaceChildren();
    for (const feed of snap.feeds) {
      const pill = el(
        "span",
        `feed-pill feed-${feed.state}`,
        `${feed.kind === "catalog" ? "HTTPS" : "Nostr"} · ${feed.label}`,
      );
      const detail = el(
        "span",
        "feed-pill-meta",
        feed.state === "ok"
          ? `${feed.offersCount} offers · ${feed.latencyMs} ms`
          : feed.error || feed.state,
      );
      pill.append(" ", detail);
      this.feedHost.append(pill);
    }
    if (snap.feeds.length === 0) {
      this.feedHost.append(
        el("span", "feed-pill feed-pending", "Connecting to HTTPS catalog & Nostr relays…"),
      );
    }
  }

  private renderKpis(snap: NetworkCoverageSnapshot) {
    const t = snap.totals;
    this.kpiHost.replaceChildren();

    const cards: Array<{
      eyebrow: string;
      value: string;
      sub: string;
      accent?: string;
      meter?: { pct: number; label: string };
    }> = [
      {
        eyebrow: "Global Land Coverage",
        value: `${t.coveredCells} / ${t.totalInhabitedCells}`,
        sub: `${t.coveragePercent}% of inhabited z5 cells · ${t.growingCells + t.healthyCells} multi-hoster`,
        meter: {
          pct: Math.min(100, t.coveragePercent),
          label: `${t.coveragePercent}% inhabited z5 land coverage`,
        },
      },
      {
        eyebrow: "Total Hosted Coverage",
        value: formatGib(t.replicatedBytes, 1),
        sub: `${formatGib(t.uniqueBytes, 1)} unique payload · ~${formatGib(t.estimatedPlanetGeometryBytes, 0)} full-planet geom`,
        meter: {
          pct: Math.min(
            100,
            Math.round((t.uniqueBytes / t.estimatedPlanetGeometryBytes) * 100),
          ),
          label: "Unique bytes vs estimated full-planet geometry",
        },
      },
      {
        eyebrow: "Public HTTPS (Web 206)",
        value: `${t.httpsCoveredCells} cells`,
        sub: `${formatGib(t.publicHttpsHostedBytes, 1)} streamable right now in browser`,
        accent: "kpi-https",
      },
      {
        eyebrow: "Native FIPS Mesh",
        value: `${t.fipsCoveredCells} cells`,
        sub: `${formatGib(t.nativeFipsHostedBytes, 1)} · ${t.dualStackCells} dual-stack · ${t.fipsOnlyCells} FIPS-only (NAT)`,
        accent: "kpi-fips",
      },
      {
        eyebrow: "Active Contributors",
        value: String(t.contributorCount),
        sub: `${t.totalOffers} verified offers · ${snap.basemaps.length} global basemaps`,
      },
    ];

    for (const card of cards) {
      const box = el("article", `cov-kpi ${card.accent ?? ""}`);
      box.append(
        el("span", "cov-kpi-eyebrow", card.eyebrow),
        el("strong", "cov-kpi-value", card.value),
        el("span", "cov-kpi-sub", card.sub),
      );
      if (card.meter) {
        const track = el("div", "cov-kpi-meter");
        track.setAttribute("role", "progressbar");
        track.setAttribute("aria-label", card.meter.label);
        track.setAttribute("aria-valuemin", "0");
        track.setAttribute("aria-valuemax", "100");
        track.setAttribute("aria-valuenow", String(card.meter.pct));
        const fill = el("div", "cov-kpi-meter-fill");
        fill.style.width = `${card.meter.pct}%`;
        track.append(fill);
        box.append(track);
      }
      this.kpiHost.append(box);
    }
  }

  private renderFilters(snap: NetworkCoverageSnapshot) {
    this.filtersHost.replaceChildren();
    const t = snap.totals;

    // Row 1: Transport exposure filter + Color mode switch
    const topRow = el("div", "cov-filter-row");

    const transportGroup = el("div", "cov-pill-group");
    transportGroup.setAttribute("role", "group");
    transportGroup.setAttribute("aria-label", "Filter by transport exposure");
    transportGroup.append(el("span", "cov-filter-label", "Transport"));

    const transportOptions: Array<{
      id: TransportFilter;
      label: string;
      count: number;
    }> = [
      { id: "all", label: "All", count: t.coveredCells },
      { id: "dual-stack", label: "HTTPS + FIPS", count: t.dualStackCells },
      { id: "https", label: "Public HTTPS", count: t.httpsCoveredCells },
      { id: "fips", label: "Native FIPS", count: t.fipsCoveredCells },
    ];
    for (const opt of transportOptions) {
      const btn = el("button", "cov-pill", `${opt.label} (${opt.count})`);
      btn.type = "button";
      btn.setAttribute(
        "aria-pressed",
        String(this.transportFilter === opt.id),
      );
      btn.addEventListener("click", () => {
        this.transportFilter = opt.id;
        this.renderFilters(snap);
        this.renderHeatmap(snap);
        this.callbacks.onAnnounce(
          `Filtered coverage grid to ${opt.label} (${opt.count} cells).`,
        );
      });
      transportGroup.append(btn);
    }

    const modeGroup = el("div", "cov-pill-group cov-mode-group");
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Map color coding");
    modeGroup.append(el("span", "cov-filter-label", "Color by"));

    const modes: Array<{ id: HeatmapColorMode; label: string }> = [
      { id: "transport", label: "Transport" },
      { id: "redundancy", label: "Redundancy" },
    ];
    for (const m of modes) {
      const btn = el("button", "cov-pill", m.label);
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(this.colorMode === m.id));
      btn.addEventListener("click", () => {
        this.colorMode = m.id;
        this.renderFilters(snap);
        this.renderLegend();
        this.renderHeatmap(snap);
        this.callbacks.onAnnounce(`Switched coverage map coloring to ${m.label}.`);
      });
      modeGroup.append(btn);
    }

    topRow.append(transportGroup, modeGroup);

    // Row 2: Capabilities filter
    const capRow = el("div", "cov-filter-row cov-pill-group");
    capRow.setAttribute("role", "group");
    capRow.setAttribute("aria-label", "Filter by exposed capability");
    capRow.append(el("span", "cov-filter-label", "Capabilities"));

    const allCapBtn = el("button", "cov-pill", `All (${t.coveredCells})`);
    allCapBtn.type = "button";
    allCapBtn.setAttribute(
      "aria-pressed",
      String(this.capabilityFilter === "all"),
    );
    allCapBtn.addEventListener("click", () => {
      this.capabilityFilter = "all";
      this.renderFilters(snap);
      this.renderHeatmap(snap);
      this.callbacks.onAnnounce("Showing all exposed capabilities.");
    });
    capRow.append(allCapBtn);

    for (const cap of CAPABILITIES) {
      const count = t.capabilityCellCounts[cap.id] ?? 0;
      const btn = el("button", "cov-pill", `${cap.label} (${count})`);
      btn.type = "button";
      btn.title = cap.description;
      btn.setAttribute(
        "aria-pressed",
        String(this.capabilityFilter === cap.id),
      );
      if (count === 0) btn.classList.add("cov-pill-empty");
      btn.addEventListener("click", () => {
        this.capabilityFilter = cap.id;
        this.renderFilters(snap);
        this.renderHeatmap(snap);
        this.callbacks.onAnnounce(
          `Filtered coverage grid to capability ${cap.label} (${count} cells).`,
        );
      });
      capRow.append(btn);
    }

    this.filtersHost.append(topRow, capRow);
  }

  private renderLegend() {
    this.legendHost.replaceChildren();
    const items =
      this.colorMode === "transport"
        ? [
            { cls: "swatch-dual", label: "Dual-Stack (HTTPS + FIPS) · web dot" },
            { cls: "swatch-https", label: "Public HTTPS only" },
            { cls: "swatch-fips", label: "Native FIPS Mesh (NAT / P2P) · mesh diamond" },
            { cls: "swatch-gap", label: "Uncovered inhabited land (hatched)" },
          ]
        : [
            { cls: "swatch-healthy", label: "3+ hosters · Healthy" },
            { cls: "swatch-growing", label: "2 hosters · Growing" },
            { cls: "swatch-fragile", label: "1 hoster · Fragile" },
            { cls: "swatch-gap", label: "0 hosters · Gap (hatched)" },
          ];
    for (const item of items) {
      const wrap = el("span", "cov-legend-item");
      wrap.append(el("span", `cov-swatch ${item.cls}`), el("span", undefined, item.label));
      this.legendHost.append(wrap);
    }
  }

  private renderHeatmap(snap: NetworkCoverageSnapshot) {
    this.mapHost.replaceChildren();

    const minY = Math.min(...snap.cells.map((c) => c.cell.y));
    const maxY = Math.max(...snap.cells.map((c) => c.cell.y));
    const cols = 32;
    const rows = maxY - minY + 1;
    const cellSize = 22;
    const pad = 12;
    const width = cols * cellSize + pad * 2;
    const height = rows * cellSize + pad * 2;

    const svg = svgEl("svg", {
      viewBox: `0 0 ${width} ${height}`,
      class: "cov-svg",
      role: "group",
      "aria-label":
        "Global Atlas z5 inhabited land coverage map. Use Tab and Enter or Space to inspect any shard cell.",
    });

    // Hatch pattern for uncovered land cells (non-color distinction)
    const defs = svgEl("defs");
    const hatch = svgEl("pattern", {
      id: "cov-gap-hatch",
      width: 6,
      height: 6,
      patternUnits: "userSpaceOnUse",
      patternTransform: "rotate(45)",
    });
    hatch.append(
      svgEl("rect", { width: 6, height: 6, class: "cov-gap-bg" }),
      svgEl("line", {
        x1: 0,
        y1: 0,
        x2: 0,
        y2: 6,
        class: "cov-gap-stripe",
        "stroke-width": 1.6,
      }),
    );
    defs.append(hatch);
    svg.append(defs);

    // Subtle ocean backdrop + graticule
    svg.append(
      svgEl("rect", {
        x: 0,
        y: 0,
        width,
        height,
        rx: 12,
        class: "cov-ocean-bg",
      }),
    );
    for (let gx = 4; gx < cols; gx += 4) {
      svg.append(
        svgEl("line", {
          x1: pad + gx * cellSize,
          y1: pad,
          x2: pad + gx * cellSize,
          y2: height - pad,
          class: "cov-graticule",
        }),
      );
    }
    for (let gy = 0; gy <= rows; gy += 4) {
      svg.append(
        svgEl("line", {
          x1: pad,
          y1: pad + gy * cellSize,
          x2: width - pad,
          y2: pad + gy * cellSize,
          class: "cov-graticule",
        }),
      );
    }

    const filterActive =
      this.transportFilter !== "all" || this.capabilityFilter !== "all";

    for (const state of snap.cells) {
      const cx = pad + state.cell.x * cellSize;
      const cy = pad + (state.cell.y - minY) * cellSize;
      const matches = filterActive
        ? cellMatchesFilters(state, this.transportFilter, this.capabilityFilter)
        : state.hosterCount > 0;
      const isSelected = state.cell.shard === this.selectedShard;

      let stateCls = "cell-gap";
      if (state.hosterCount > 0) {
        if (this.colorMode === "transport") {
          stateCls =
            state.transport === "dual-stack"
              ? "cell-dual"
              : state.transport === "https-only"
                ? "cell-https"
                : "cell-fips";
        } else {
          stateCls = `cell-${state.tier}`;
        }
      }
      if (filterActive && !matches && state.hosterCount > 0) {
        stateCls += " cell-dimmed";
      }

      const g = svgEl("g", {
        class: `cov-cell ${stateCls}${isSelected ? " is-selected" : ""}`,
        role: "button",
        tabindex: "0",
        "aria-pressed": String(isSelected),
        "aria-label": `${state.cell.shard} ${state.cell.label} — ${transportBadgeMeta(state.transport).label}, ${state.hosterCount} hoster${state.hosterCount === 1 ? "" : "s"}${state.uniqueBytes > 0 ? `, ${formatBytesCompact(state.uniqueBytes)}` : ""}`,
        "data-shard": state.cell.shard,
      });

      const rectAttrs: Record<string, string | number> = {
        x: cx + 1.5,
        y: cy + 1.5,
        width: cellSize - 3,
        height: cellSize - 3,
        rx: 4,
        class: "cov-cell-rect",
      };
      if (state.hosterCount === 0) {
        rectAttrs.fill = "url(#cov-gap-hatch)";
      }
      g.append(svgEl("rect", rectAttrs));

      // Tooltip title
      const title = svgEl("title");
      title.textContent = `${state.cell.shard} · ${state.cell.label}\n${transportBadgeMeta(state.transport).label} · ${state.hosterCount} hoster${state.hosterCount === 1 ? "" : "s"}${state.uniqueBytes > 0 ? ` · ${formatBytesCompact(state.uniqueBytes)}` : ""}`;
      g.append(title);

      // Hoster count glyph inside cell
      const label = svgEl("text", {
        x: cx + cellSize / 2,
        y: cy + cellSize / 2 + 3.5,
        "text-anchor": "middle",
        class: "cov-cell-text",
        "aria-hidden": "true",
      });
      label.textContent =
        state.hosterCount === 0
          ? "·"
          : state.hosterCount >= 10
            ? "9+"
            : String(state.hosterCount);
      g.append(label);

      // Non-color transport corner glyph:
      // Bright circle top-right = Public HTTPS streamable in browser;
      // Diamond top-right = FIPS-only mesh node.
      if (state.hasHttps) {
        g.append(
          svgEl("circle", {
            cx: cx + cellSize - 5,
            cy: cy + 5,
            r: 2.3,
            class: "cov-glyph-https",
            "aria-hidden": "true",
          }),
        );
      } else if (state.hasFips) {
        const dx = cx + cellSize - 5;
        const dy = cy + 5;
        g.append(
          svgEl("polygon", {
            points: `${dx},${dy - 2.6} ${dx + 2.6},${dy} ${dx},${dy + 2.6} ${dx - 2.6},${dy}`,
            class: "cov-glyph-fips",
            "aria-hidden": "true",
          }),
        );
      }

      const selectCell = () => {
        this.selectedShard = state.cell.shard;
        this.renderHeatmap(snap);
        this.renderInspector(snap);
        this.callbacks.onAnnounce(
          `Inspecting ${state.cell.shard} ${state.cell.label}.`,
        );
      };
      g.addEventListener("click", selectCell);
      g.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          selectCell();
        } else if (e.key === " ") {
          e.preventDefault();
        }
      });
      g.addEventListener("keyup", (e: KeyboardEvent) => {
        if (e.key === " ") {
          e.preventDefault();
          selectCell();
        }
      });

      svg.append(g);
    }

    this.mapHost.append(svg);
  }

  private renderInspector(snap: NetworkCoverageSnapshot) {
    this.inspectorHost.replaceChildren();
    const state =
      snap.cellByShard.get(this.selectedShard) ?? snap.cells[0];
    if (!state) return;

    const { cell } = state;
    const head = el("div", "cov-insp-head");
    const titleGroup = el("div", "cov-insp-titles");
    const kicker = el("div", "cov-insp-kicker");
    kicker.append(
      el("code", "cov-shard-code", cell.shard),
      el("span", "cov-continent-tag", cell.continent.replace("-", " ")),
    );
    const badge = transportBadgeMeta(state.transport);
    kicker.append(el("span", `badge ${badge.cls}`, badge.label));

    titleGroup.append(kicker, el("h3", "cov-insp-title", cell.label));

    const flyBtn = el(
      "button",
      "btn btn-primary btn-sm",
      state.hasHttps ? "Fly live map here →" : "Locate on map →",
    );
    flyBtn.type = "button";
    flyBtn.addEventListener("click", () => {
      this.callbacks.onFlyToCell(state);
    });
    head.append(titleGroup, flyBtn);
    this.inspectorHost.append(head);

    // Quick telemetry grid for this cell
    const metaGrid = el("dl", "cov-insp-metrics");
    const addMetric = (term: string, val: string) => {
      const pair = el("div", "cov-insp-metric");
      pair.append(el("dt", undefined, term), el("dd", undefined, val));
      metaGrid.append(pair);
    };
    const [w, s, e, n] = cell.bounds;
    addMetric("Bounds", `${w.toFixed(1)}°..${e.toFixed(1)}°E, ${s.toFixed(1)}°..${n.toFixed(1)}°N`);
    addMetric(
      "Live size",
      state.uniqueBytes > 0
        ? `${formatBytesCompact(state.uniqueBytes)} (est. geom ${formatBytesCompact(cell.estimatedGeometryBytes)})`
        : `Est. geom ${formatBytesCompact(cell.estimatedGeometryBytes)} · Full ~${formatBytesCompact(cell.estimatedFullStackBytes)}`,
    );
    addMetric(
      "Redundancy",
      state.hosterCount === 0
        ? "0 hosters (gap)"
        : `${state.hosterCount} hoster${state.hosterCount === 1 ? "" : "s"} (${state.tier}) · ${formatBytesCompact(state.replicatedBytes)} total`,
    );
    if (state.identicalRootMatch) {
      addMetric("Merkle determinism", "Identical SHA-256 root across peers ✓");
    } else if (state.sourceDates.length > 0) {
      addMetric("OSM source date", state.sourceDates.join(" · "));
    }
    this.inspectorHost.append(metaGrid);

    // Capability badges
    if (state.capabilities.length > 0) {
      const capWrap = el("div", "cov-insp-caps");
      for (const capId of state.capabilities) {
        const meta = CAP_MAP.get(capId);
        capWrap.append(
          el("span", "cap-chip", meta?.label ?? capId),
        );
      }
      this.inspectorHost.append(capWrap);
    }

    // Per-hoster rows
    const hosterList = el("div", "cov-hoster-list");
    if (state.hosters.length === 0) {
      hosterList.append(
        el(
          "p",
          "cov-empty-note",
          "No public contributor is announcing this canonical z5 shard yet. Any host can compile it deterministically from OSM PBF and announce it on Nostr.",
        ),
      );
    } else {
      for (const h of state.hosters) {
        const row = el("div", "cov-hoster-card");
        const top = el("div", "cov-hoster-top");
        const who = el("div", "cov-hoster-who");
        who.append(
          el("strong", undefined, h.name),
          el("code", "cov-npub", shortNpub(h.npub)),
        );
        if (h.region) {
          who.append(el("span", "cov-region-pill", h.region));
        }

        const transports = el("div", "cov-hoster-transports");
        if (h.hasHttps) {
          transports.append(el("span", "badge badge-https", "HTTPS 206"));
        }
        if (h.hasDirectFipsUdp || h.hasFips) {
          transports.append(createFipsBadge(h.hasDirectFipsUdp));
        }
        top.append(who, transports);

        const details = el("div", "cov-hoster-meta");
        const parts = [
          formatBytesCompact(h.bytes),
          `z${h.minZoom}–${h.maxZoom}`,
        ];
        if (h.rootHash) parts.push(`root ${h.rootHash.slice(0, 12)}…`);
        if (h.sourceDate) parts.push(`OSM ${h.sourceDate}`);
        if (h.familyRootCount > 0) parts.push(`${h.familyRootCount} family roots`);
        details.textContent = parts.join(" · ");

        const subCaps = el("div", "cov-hoster-caps");
        for (const cid of h.capabilities) {
          const m = CAP_MAP.get(cid);
          subCaps.append(el("span", "cap-chip cap-chip-sm", m?.short ?? cid));
        }

        row.append(top, details, subCaps);
        hosterList.append(row);
      }
    }
    this.inspectorHost.append(hosterList);
  }

  private renderContinents(snap: NetworkCoverageSnapshot) {
    this.continentsHost.replaceChildren();
    for (const c of snap.continents) {
      const pct = c.totalCells > 0 ? Math.round((c.coveredCells / c.totalCells) * 100) : 0;
      const dualPct = c.totalCells > 0 ? (c.dualStackCells / c.totalCells) * 100 : 0;
      const httpsOnlyPct =
        c.totalCells > 0
          ? ((c.httpsCells - c.dualStackCells) / c.totalCells) * 100
          : 0;
      const fipsOnlyPct =
        c.totalCells > 0
          ? ((c.fipsCells - c.dualStackCells) / c.totalCells) * 100
          : 0;

      const card = el("div", "cov-continent-row");
      const head = el("div", "cov-continent-head");
      head.append(
        el("strong", undefined, c.label),
        el(
          "span",
          "cov-continent-stats",
          `${c.coveredCells}/${c.totalCells} cells (${pct}%) · ${c.uniqueBytes > 0 ? formatGib(c.uniqueBytes, 1) : "0 GiB"}`,
        ),
      );
      const bar = el("div", "cov-continent-bar");
      bar.setAttribute("aria-hidden", "true");
      if (dualPct > 0) {
        const seg = el("span", "cov-bar-seg seg-dual");
        seg.style.width = `${dualPct}%`;
        bar.append(seg);
      }
      if (httpsOnlyPct > 0) {
        const seg = el("span", "cov-bar-seg seg-https");
        seg.style.width = `${httpsOnlyPct}%`;
        bar.append(seg);
      }
      if (fipsOnlyPct > 0) {
        const seg = el("span", "cov-bar-seg seg-fips");
        seg.style.width = `${fipsOnlyPct}%`;
        bar.append(seg);
      }
      card.append(head, bar);
      this.continentsHost.append(card);
    }
  }

  private renderBasemaps(snap: NetworkCoverageSnapshot) {
    this.basemapsHost.replaceChildren();

    // Always include the Tier 0 bundled symbolic overview hosted on GitHub Pages
    const tier0 = el("article", "cov-basemap-card");
    const t0Top = el("div", "cov-basemap-top");
    t0Top.append(
      el("strong", undefined, "Tier 0 Symbolic World Overview (z0–5)"),
      el("span", "badge badge-https", "Bundled Static HTTPS"),
    );
    tier0.append(
      t0Top,
      el(
        "p",
        "cov-basemap-meta",
        "0.88 MiB · Ocean, lakes, land borders & 1,251 world cities · Instant 0 ms orientation base",
      ),
    );
    this.basemapsHost.append(tier0);

    // Deduplicate basemaps & regional packages by name + rootHash for display, aggregating transports
    const grouped = new Map<
      string,
      {
        name: string;
        bytes: number;
        minZoom: number;
        maxZoom: number;
        hasHttps: boolean;
        hasFips: boolean;
        hosterCount: number;
        capabilities: CapabilityId[];
        kind: "Basemap" | "Regional Full-Stack";
      }
    >();

    for (const item of [
      ...snap.basemaps.map((b) => ({ item: b, kind: "Basemap" as const })),
      ...snap.regionalPackages.map((r) => ({
        item: r,
        kind: "Regional Full-Stack" as const,
      })),
    ]) {
      const key = item.item.rootHash ?? `${item.kind}:${item.item.name}`;
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, {
          name: item.item.name,
          bytes: item.item.bytes,
          minZoom: item.item.minZoom,
          maxZoom: item.item.maxZoom,
          hasHttps: item.item.hasHttps,
          hasFips: item.item.hasFips,
          hosterCount: 1,
          capabilities: [...item.item.capabilities],
          kind: item.kind,
        });
      } else {
        existing.hasHttps = existing.hasHttps || item.item.hasHttps;
        existing.hasFips = existing.hasFips || item.item.hasFips;
        existing.hosterCount++;
      }
    }

    for (const entry of grouped.values()) {
      const card = el("article", "cov-basemap-card");
      const top = el("div", "cov-basemap-top");
      const badge = transportBadgeMeta(
        entry.hasHttps && entry.hasFips
          ? "dual-stack"
          : entry.hasHttps
            ? "https-only"
            : "fips-only",
      );
      top.append(
        el("strong", undefined, entry.name),
        el("span", `badge ${badge.cls}`, badge.label),
      );
      const meta = el(
        "p",
        "cov-basemap-meta",
        `${entry.kind} · ${formatBytesCompact(entry.bytes)} · z${entry.minZoom}–${entry.maxZoom} · ${entry.hosterCount} hoster${entry.hosterCount === 1 ? "" : "s"}`,
      );
      const caps = el("div", "cov-hoster-caps");
      for (const cid of entry.capabilities) {
        caps.append(el("span", "cap-chip cap-chip-sm", CAP_MAP.get(cid)?.short ?? cid));
      }
      card.append(top, meta, caps);
      this.basemapsHost.append(card);
    }
  }

  private renderContributors(snap: NetworkCoverageSnapshot) {
    this.contributorsHost.replaceChildren();
    if (snap.contributors.length === 0) {
      this.contributorsHost.append(
        el("p", "cov-empty-note", "Waiting for live Nostr & HTTPS contributor announcements…"),
      );
      return;
    }

    for (const node of snap.contributors) {
      const card = el("article", "cov-node-card");
      const top = el("div", "cov-node-top");
      const left = el("div");
      left.append(
        el("h4", "cov-node-name", node.name),
        el("code", "cov-npub", shortNpub(node.npub)),
      );
      const badges = el("div", "cov-hoster-transports");
      if (node.hasHttps) {
        badges.append(el("span", "badge badge-https", "HTTPS 206"));
      }
      if (node.hasDirectFipsUdp || node.hasFips) {
        badges.append(createFipsBadge(node.hasDirectFipsUdp));
      }
      top.append(left, badges);

      if (node.description) {
        card.append(top, el("p", "cov-node-desc", node.description));
      } else {
        card.append(top);
      }

      const stats = el("dl", "cov-node-stats");
      const put = (k: string, v: string) => {
        const d = el("div");
        d.append(el("dt", undefined, k), el("dd", undefined, v));
        stats.append(d);
      };
      put("Total hosted", formatGib(node.hostedBytes, 2));
      put(
        "Shards / Maps",
        `${node.shardCount} z5 · ${node.totalMaps} total`,
      );
      put(
        "HTTPS / FIPS",
        `${formatGib(node.httpsBytes, 1)} / ${formatGib(node.fipsBytes, 1)}`,
      );
      if (node.httpsOrigins.length > 0) {
        put("HTTPS Origin", node.httpsOrigins[0]!.replace(/^https:\/\//, ""));
      } else if (node.nativePeerNpubs.length > 0) {
        put("Native Peer", shortNpub(node.nativePeerNpubs[0]!));
      }
      card.append(stats);

      const caps = el("div", "cov-hoster-caps");
      for (const cid of node.capabilities) {
        caps.append(el("span", "cap-chip cap-chip-sm", CAP_MAP.get(cid)?.short ?? cid));
      }
      card.append(caps);
      this.contributorsHost.append(card);
    }
  }

  private renderTable(snap: NetworkCoverageSnapshot) {
    this.tableHost.replaceChildren();
    const covered = snap.cells.filter((c) => c.hosterCount > 0);
    if (covered.length === 0) {
      this.tableHost.append(el("p", "cov-empty-note", "No covered shards discovered yet."));
      return;
    }

    const table = el("table", "cov-table");
    const thead = el("thead");
    const hr = el("tr");
    for (const h of [
      "Shard",
      "Region",
      "Transport",
      "Hosters",
      "Unique Size",
      "Capabilities",
    ]) {
      const th = el("th", undefined, h);
      th.scope = "col";
      hr.append(th);
    }
    thead.append(hr);

    const tbody = el("tbody");
    for (const c of covered) {
      const tr = el("tr");
      const shardTd = el("td");
      const shardBtn = el("button", "cov-table-link", c.cell.shard);
      shardBtn.type = "button";
      shardBtn.addEventListener("click", () => {
        this.selectedShard = c.cell.shard;
        this.renderHeatmap(snap);
        this.renderInspector(snap);
        this.callbacks.onFlyToCell(c);
      });
      shardTd.append(shardBtn);

      tr.append(
        shardTd,
        el("td", undefined, c.cell.label),
        el("td", undefined, transportBadgeMeta(c.transport).label),
        el("td", undefined, String(c.hosterCount)),
        el("td", undefined, formatBytesCompact(c.uniqueBytes)),
        el(
          "td",
          undefined,
          c.capabilities.map((id) => CAP_MAP.get(id)?.short ?? id).join(", "),
        ),
      );
      tbody.append(tr);
    }
    table.append(thead, tbody);
    this.tableHost.append(table);
  }
}
