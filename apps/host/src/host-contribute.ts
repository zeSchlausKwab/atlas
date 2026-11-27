import type {
  BuildAction,
  ContributionPlan,
  ContributionPreset,
  ContributionStrategy,
  LocalPbfInfo,
  MirrorAction,
} from "../../../packages/coverage/src/contribute";
import type { Polygon } from "../../../packages/offline/src/geometry";
import { storageSize } from "./host-budget";
import type { HostPreview } from "./host-preview";
import { storageRequest } from "./host-storage";
import { reportHostError, reportHostNotice } from "./host-toast";

export interface ContributeBridge {
  getPreview(): HostPreview | undefined;
  getDrawnPolygon(): { points: Polygon; closed: boolean };
  refreshFederation(): Promise<void>;
}

export interface ContributeResponse {
  plan: ContributionPlan;
  freeDiskBytes?: number;
  localPbfs: LocalPbfInfo[];
  communityEnabled: boolean;
  communityRelays: string[];
}

export interface ContributeController {
  syncCommunity(enabled: boolean): void;
  runPlan(): Promise<void>;
}

const EUROPE_BOUNDS: [number, number, number, number] = [-25, 34, 45, 72];
const WORLD_BOUNDS: [number, number, number, number] = [-180, -85, 180, 85];

const STYLE_ID = "host-contribute-styles";

function ensureStyles() {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID))
    return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
.contribute-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  margin-top: 10px;
}
.contribute-kpi {
  background: #ffffff;
  border: 1px solid var(--line);
  border-left: 3px solid var(--cobalt);
  border-radius: 10px;
  padding: 10px 13px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.contribute-kpi[data-tone="coral"] {
  border-left-color: var(--coral);
  background: var(--coral-tint);
  border-color: var(--coral-border);
}
.contribute-kpi[data-tone="amber"] {
  border-left-color: var(--amber);
  background: var(--amber-tint);
  border-color: var(--amber-border);
}
.contribute-kpi[data-tone="emerald"] {
  border-left-color: var(--emerald);
  background: var(--emerald-tint);
  border-color: var(--emerald-border);
}
.contribute-kpi[data-tone="violet"] {
  border-left-color: var(--violet);
  background: var(--violet-tint);
  border-color: var(--violet-border);
}
.contribute-kpi[data-tone="cyan"] {
  border-left-color: var(--cyan);
  background: var(--cyan-tint);
  border-color: var(--cyan-border);
}
.contribute-kpi-label {
  font: 700 11px / 1.25 var(--sans);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}
.contribute-kpi-value {
  font: 700 15px / 1.25 var(--sans);
  color: var(--ink);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.contribute-kpi-sub {
  font: 500 12px / 1.35 var(--mono);
  color: var(--ink-secondary);
  overflow-wrap: anywhere;
}
.contribute-notes {
  margin: 12px 0 0;
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.contribute-notes p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--ink-secondary);
}
.contribute-action-card {
  background: #ffffff;
  border: 1px solid var(--line);
  border-top: 4px solid var(--cobalt);
  border-radius: var(--radius-lg);
  padding: 16px 18px;
  box-shadow: var(--card-shadow);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.contribute-action-card[data-kind="mirror"] {
  border-top-color: var(--cyan);
}
.contribute-action-card[data-kind="build"][data-ready="false"] {
  border-top-color: var(--amber);
}
.contribute-action-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.contribute-action-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.contribute-badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: var(--radius-pill);
  font: 700 11px / 1.25 var(--mono);
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  color: var(--ink-secondary);
}
.contribute-badge[data-tone="cyan"] {
  background: var(--cyan-tint);
  border-color: var(--cyan-border);
  color: var(--cyan-deep);
}
.contribute-badge[data-tone="emerald"] {
  background: var(--emerald-tint);
  border-color: var(--emerald-border);
  color: var(--emerald-deep);
}
.contribute-badge[data-tone="cobalt"] {
  background: var(--cobalt-tint);
  border-color: var(--cobalt-border);
  color: var(--cobalt-deep);
}
.contribute-badge[data-tone="amber"] {
  background: var(--amber-tint);
  border-color: var(--amber-border);
  color: var(--amber-deep);
}
.contribute-badge[data-tone="violet"] {
  background: var(--violet-tint);
  border-color: var(--violet-border);
  color: var(--violet-deep);
}
.contribute-action-title {
  margin: 0;
  font: 700 15.5px / 1.3 var(--sans);
  color: var(--ink);
}
.contribute-action-meta {
  margin: 0;
  font: 600 12px / 1.45 var(--mono);
  color: var(--ink-secondary);
}
.contribute-action-reason {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink-secondary);
}
.contribute-action-block {
  margin: 0;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  line-height: 1.45;
  background: var(--amber-tint);
  border: 1px solid var(--amber-border);
  color: var(--amber-deep);
}
.contribute-action-block a {
  color: var(--cobalt-deep);
  font-weight: 700;
  margin-left: 6px;
}
.contribute-action-ready {
  margin: 0;
  padding: 7px 11px;
  border-radius: 8px;
  font-size: 12.5px;
  line-height: 1.4;
  background: var(--emerald-tint);
  border: 1px solid var(--emerald-border);
  color: var(--emerald-deep);
  font-weight: 600;
}
.contribute-action-buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: auto;
  padding-top: 4px;
}
.contribute-empty {
  grid-column: 1 / -1;
  padding: 16px 18px;
  border-radius: 12px;
  background: #ffffff;
  border: 1px dashed var(--line-strong);
  font-size: 13px;
  color: var(--ink-secondary);
  margin: 0;
}
`;
  document.head.append(style);
}

function el<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function textNode(tag: string, value: string, cls?: string): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = value;
  if (cls) node.className = cls;
  return node;
}

function badge(value: string, tone: "cyan" | "emerald" | "cobalt" | "amber" | "violet"): HTMLElement {
  const node = textNode("span", value, "contribute-badge");
  node.dataset.tone = tone;
  return node;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MiB";
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return storageSize(bytes);
}

/** Clamp MapLibre viewport bounds strictly inside [-180, -85, 180, 85] for planContribution. */
export function clampContributeBounds(
  raw: readonly number[] | undefined,
): [number, number, number, number] {
  if (!raw || raw.length !== 4 || !raw.every(Number.isFinite)) {
    return [...WORLD_BOUNDS];
  }
  const [rw, rs, re, rn] = raw as [number, number, number, number];
  let w: number;
  let e: number;
  if (re - rw >= 360) {
    w = -180;
    e = 180;
  } else {
    w = Math.max(-180, Math.min(180, rw));
    e = Math.max(-180, Math.min(180, re));
  }
  const s = Math.max(-85, Math.min(85, rs));
  const n = Math.max(-85, Math.min(85, rn));
  if (!(e > w) || !(n > s)) return [...WORLD_BOUNDS];
  return [w, s, e, n];
}

function makeKpi(
  label: string,
  value: string,
  sub?: string,
  tone?: "coral" | "amber" | "emerald" | "violet" | "cyan",
  title?: string,
): HTMLElement {
  const box = textNode("div", "", "contribute-kpi");
  if (tone) box.dataset.tone = tone;
  if (title) box.title = title;
  box.append(
    textNode("span", label, "contribute-kpi-label"),
    textNode("strong", value, "contribute-kpi-value"),
  );
  if (sub) box.append(textNode("span", sub, "contribute-kpi-sub"));
  return box;
}

function renderSummary(
  container: HTMLElement,
  data: ContributeResponse,
) {
  const { plan, freeDiskBytes, localPbfs } = data;
  const s = plan.summary;
  const grid = textNode("div", "", "contribute-kpi-grid");

  grid.append(
    makeKpi(
      "Planned budget",
      `${formatBytes(s.allocatedBytes)} / ${formatBytes(plan.effectiveBudgetBytes)}`,
      `${s.mirrorCount} ${s.mirrorCount === 1 ? "mirror" : "mirrors"} · ${s.buildCount} ${s.buildCount === 1 ? "build" : "builds"}`,
    ),
    makeKpi(
      "Uncovered holes",
      `${s.holeCells.toLocaleString()} holes`,
      "0 hosts",
      "coral",
    ),
    makeKpi(
      "Fragile coverage",
      `${s.fragileCells.toLocaleString()} fragile`,
      "1 host",
      "amber",
    ),
    makeKpi(
      "Resilient coverage",
      `${s.resilientCells.toLocaleString()} resilient`,
      "2+ hosts",
      "emerald",
    ),
  );

  if (s.staleCells > 0) {
    grid.append(
      makeKpi(
        "Stale epoch",
        `${s.staleCells.toLocaleString()} stale`,
        "Needs refresh",
        "violet",
      ),
    );
  }

  if (typeof freeDiskBytes === "number" && Number.isFinite(freeDiskBytes)) {
    grid.append(
      makeKpi(
        "Server disk free",
        formatBytes(freeDiskBytes),
        localPbfs.length
          ? `${localPbfs.length} local ${localPbfs.length === 1 ? "PBF" : "PBFs"} cached`
          : "No local PBF cached",
        "cyan",
      ),
    );
  }

  if (plan.targetEpoch) {
    grid.append(
      makeKpi(
        "Target epoch",
        `${plan.targetEpoch.slice(0, 12)}…`,
        "Aligned OSM snapshot",
        undefined,
        plan.targetEpoch,
      ),
    );
  }

  const children: HTMLElement[] = [grid];

  const notes: string[] = [...(plan.notes ?? [])];
  if (data.communityEnabled) {
    notes.push(
      data.communityRelays.length
        ? `Open community relay scan active (${data.communityRelays.length} ${data.communityRelays.length === 1 ? "relay" : "relays"}).`
        : "Open community relay scan enabled.",
    );
  }

  if (notes.length) {
    const notesBox = textNode("div", "", "contribute-notes");
    for (const note of notes) {
      notesBox.append(textNode("p", note));
    }
    children.push(notesBox);
  }

  container.replaceChildren(...children);
}

function buildMirrorCard(
  action: MirrorAction,
  bridge: ContributeBridge,
): HTMLElement {
  const card = textNode("article", "", "contribute-action-card");
  card.dataset.kind = "mirror";

  const top = textNode("div", "", "contribute-action-top");
  const badges = textNode("div", "", "contribute-action-badges");
  badges.append(
    badge("MIRROR", "cyan"),
    badge(`${action.currentHosts} → ${action.newHosts} hosts`, "emerald"),
  );
  top.append(badges);

  const title = textNode("h3", action.name, "contribute-action-title");
  const metaParts = [formatBytes(action.bytes)];
  if (action.publisher) {
    metaParts.push(`publisher ${action.publisher.slice(0, 12)}…`);
  }
  const meta = textNode("p", metaParts.join(" · "), "contribute-action-meta");
  const reason = textNode("p", action.reason, "contribute-action-reason");

  const buttons = textNode("div", "", "contribute-action-buttons");
  const mirrorBtn = textNode(
    "button",
    "Mirror now",
    "host-primary-inline",
  ) as HTMLButtonElement;
  mirrorBtn.type = "button";
  mirrorBtn.onclick = async () => {
    mirrorBtn.disabled = true;
    mirrorBtn.textContent = "Queueing mirror…";
    try {
      await storageRequest("/admin/federation/mirror", { id: action.sourceId });
      mirrorBtn.textContent = "Mirror queued ✓";
      reportHostNotice(`Started mirroring ${action.name}.`, "Volunteer planner");
      await bridge.refreshFederation();
    } catch (error) {
      mirrorBtn.disabled = false;
      mirrorBtn.textContent = "Mirror now";
      reportHostError(error, "Volunteer mirror");
    }
  };

  const showBtn = textNode("button", "Show on map") as HTMLButtonElement;
  showBtn.type = "button";
  showBtn.onclick = () => {
    bridge.getPreview()?.fitArea(action.bounds);
    document
      .getElementById("federation-map")
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  buttons.append(mirrorBtn, showBtn);
  card.append(top, title, meta, reason, buttons);
  return card;
}

function buildBuildCard(
  action: BuildAction,
  bridge: ContributeBridge,
): HTMLElement {
  const card = textNode("article", "", "contribute-action-card");
  card.dataset.kind = "build";
  card.dataset.ready = String(action.readyToBuild);

  const top = textNode("div", "", "contribute-action-top");
  const badges = textNode("div", "", "contribute-action-badges");
  badges.append(
    badge("BUILD", action.readyToBuild ? "cobalt" : "amber"),
    badge(
      `z11 aligned · +${action.paddingCells} ${action.paddingCells === 1 ? "cell" : "cells"} overlap`,
      "violet",
    ),
  );
  top.append(badges);

  const title = textNode("h3", action.suggestedName, "contribute-action-title");
  const meta = textNode(
    "p",
    `Est. ${formatBytes(action.estimatedBytes)} .atlas · ~${formatBytes(action.estimatedScratchBytes)} scratch · ~${action.areaKm2.toLocaleString()} km²`,
    "contribute-action-meta",
  );
  const reason = textNode("p", action.reason, "contribute-action-reason");

  let readinessEl: HTMLElement;
  if (action.readyToBuild) {
    readinessEl = textNode(
      "p",
      `Ready to build · Local PBF: ${action.matchedPbfName ?? "Matched server PBF"}`,
      "contribute-action-ready",
    );
  } else {
    readinessEl = textNode(
      "p",
      action.blockingNote ??
        "A covering local OSM PBF is needed to build this chunk locally.",
      "contribute-action-block",
    );
    const link = textNode("a", "Open PBF source cache →") as HTMLAnchorElement;
    link.href = "#sources";
    readinessEl.append(link);
  }

  const buttons = textNode("div", "", "contribute-action-buttons");
  const sendBtn = textNode(
    "button",
    "Send to Prepare",
    action.readyToBuild ? "host-primary-inline" : undefined,
  ) as HTMLButtonElement;
  sendBtn.type = "button";
  sendBtn.onclick = () => {
    document.dispatchEvent(
      new CustomEvent("atlas-coverage-prepare", {
        detail: {
          polygon: action.polygon,
          families: action.families,
          paddingCells: action.paddingCells,
          suggestedName: action.suggestedName,
          cachedSourceId: action.matchedPbfId,
          zoom: 16,
        },
      }),
    );
  };

  const showBtn = textNode("button", "Show on map") as HTMLButtonElement;
  showBtn.type = "button";
  showBtn.onclick = () => {
    bridge.getPreview()?.fitArea(action.bounds);
    document
      .getElementById("federation-map")
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  buttons.append(sendBtn, showBtn);
  card.append(top, title, meta, readinessEl, reason, buttons);
  return card;
}

function renderActions(
  container: HTMLElement,
  plan: ContributionPlan,
  bridge: ContributeBridge,
) {
  if (!plan.actions.length) {
    container.replaceChildren(
      textNode(
        "p",
        "No mirror or build actions fit the current scope and budget. Try widening the geographic scope, raising your storage budget, or switching strategy.",
        "contribute-empty",
      ),
    );
    return;
  }
  container.replaceChildren(
    ...plan.actions.map((action) =>
      action.kind === "mirror"
        ? buildMirrorCard(action, bridge)
        : buildBuildCard(action, bridge),
    ),
  );
}

export function startContribute(bridge: ContributeBridge): ContributeController {
  ensureStyles();

  const sectionEl = el("contribute-section");
  const budgetEl = el<HTMLInputElement>("contribute-budget");
  const strategyEl = el<HTMLSelectElement>("contribute-strategy");
  const presetEl = el<HTMLSelectElement>("contribute-preset");
  const scopeEl = el<HTMLSelectElement>("contribute-scope");
  const communityEl = el<HTMLInputElement>("contribute-community");
  const runEl = el<HTMLButtonElement>("contribute-run");
  const statusNode = el("contribute-status");
  const summaryNode = el("contribute-summary");
  const actionsNode = el("contribute-actions");

  if (
    !sectionEl ||
    !budgetEl ||
    !strategyEl ||
    !presetEl ||
    !scopeEl ||
    !communityEl ||
    !runEl ||
    !statusNode ||
    !summaryNode ||
    !actionsNode
  ) {
    return {
      syncCommunity: () => {},
      runPlan: async () => {},
    };
  }

  const section: HTMLElement = sectionEl;
  const budgetInput: HTMLInputElement = budgetEl;
  const strategySelect: HTMLSelectElement = strategyEl;
  const presetSelect: HTMLSelectElement = presetEl;
  const scopeSelect: HTMLSelectElement = scopeEl;
  const communityToggle: HTMLInputElement = communityEl;
  const runBtn: HTMLButtonElement = runEl;
  const statusEl: HTMLElement = statusNode;
  const summaryEl: HTMLElement = summaryNode;
  const actionsEl: HTMLElement = actionsNode;

  let busy = false;
  let communityUpdating = false;

  const setStatus = (msg: string) => {
    statusEl.textContent = msg;
  };

  // Keep .budget-chip[data-budget-gb] pressed state synchronized with #contribute-budget.
  const chips = [
    ...section.querySelectorAll<HTMLButtonElement>(
      ".budget-chip[data-budget-gb]",
    ),
  ];
  const syncBudgetChips = () => {
    const val = budgetInput.value.trim();
    for (const chip of chips) {
      chip.setAttribute("aria-pressed", String(chip.dataset.budgetGb === val));
    }
  };
  for (const chip of chips) {
    chip.addEventListener("click", () => {
      budgetInput.value = chip.dataset.budgetGb ?? "90";
      syncBudgetChips();
    });
  }
  budgetInput.addEventListener("input", syncBudgetChips);
  syncBudgetChips();

  communityToggle.addEventListener("change", () => {
    void (async () => {
      const enabled = communityToggle.checked;
      communityUpdating = true;
      communityToggle.disabled = true;
      setStatus(
        enabled
          ? "Enabling open community Nostr relay scanning…"
          : "Disabling open community Nostr relay scanning…",
      );
      try {
        const res = await fetch("/admin/federation/community-relays", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
        });
        if (res.status === 401) {
          document.dispatchEvent(new Event("atlas-admin-auth-required"));
          communityToggle.checked = !enabled;
          setStatus("Administrator sign-in required.");
          return;
        }
        if (res.status === 404) {
          communityToggle.checked = !enabled;
          setStatus(
            "Community relay scanning is not enabled on this server version.",
          );
          return;
        }
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            payload.error ?? `Community relay update failed (HTTP ${res.status})`,
          );
        }
        if (enabled) {
          setStatus(
            "Community relay scanning enabled. Refreshing network coverage…",
          );
          await fetch("/admin/federation/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          }).catch(() => {});
        } else {
          setStatus(
            "Community relay scanning disabled. Using local and trusted peers.",
          );
        }
        await bridge.refreshFederation();
      } catch (error) {
        communityToggle.checked = !enabled;
        const msg = error instanceof Error ? error.message : String(error);
        setStatus(`Community relay setting unchanged: ${msg}`);
        reportHostError(msg, "Community relays");
      } finally {
        communityUpdating = false;
        communityToggle.disabled = false;
      }
    })();
  });

  async function runPlan() {
    if (busy) return;
    const budgetGb = Number(budgetInput.value);
    if (!Number.isFinite(budgetGb) || budgetGb <= 0) {
      const msg = "Enter a positive storage budget in GB (for example, 90).";
      setStatus(msg);
      reportHostError(msg, "Volunteer planner");
      return;
    }

    const rawScope = scopeSelect.value;
    let scope: "viewport" | "polygon" | "europe" | "world" = "viewport";
    let scopeBounds: [number, number, number, number] | undefined;
    let scopePolygon: Polygon | undefined;

    if (rawScope === "visible") {
      scope = "viewport";
      const preview = bridge.getPreview();
      scopeBounds = preview ? clampContributeBounds(preview.view()) : undefined;
    } else if (rawScope === "drawn") {
      const drawn = bridge.getDrawnPolygon();
      if (!drawn.closed || drawn.points.length < 3) {
        const msg =
          "Draw and finish an area on the coverage map below first, or choose Visible coverage map, Europe, or Whole network.";
        setStatus(msg);
        reportHostError(msg, "Volunteer planner");
        return;
      }
      scope = "polygon";
      scopePolygon = drawn.points;
    } else if (rawScope === "europe") {
      scope = "europe";
      scopeBounds = [...EUROPE_BOUNDS];
    } else {
      scope = "world";
    }

    busy = true;
    runBtn.disabled = true;
    setStatus("Analyzing network redundancy, disk headroom, and z11 gaps…");
    try {
      const res = await fetch("/admin/federation/contribute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          budgetGb,
          strategy: strategySelect.value as ContributionStrategy,
          preset: presetSelect.value as ContributionPreset,
          scope,
          ...(scopeBounds ? { scopeBounds } : {}),
          ...(scopePolygon ? { scopePolygon } : {}),
          includeCommunity: communityToggle.checked,
        }),
      });
      if (res.status === 401) {
        document.dispatchEvent(new Event("atlas-admin-auth-required"));
        throw new Error("Administrator sign-in required.");
      }
      const data = (await res.json().catch(() => ({}))) as Partial<ContributeResponse> & {
        error?: string;
      };
      if (!res.ok || !data.plan) {
        throw new Error(
          data.error ?? `Contribution planner unavailable (HTTP ${res.status})`,
        );
      }

      const full: ContributeResponse = {
        plan: data.plan,
        freeDiskBytes: data.freeDiskBytes,
        localPbfs: Array.isArray(data.localPbfs) ? data.localPbfs : [],
        communityEnabled: Boolean(data.communityEnabled),
        communityRelays: Array.isArray(data.communityRelays)
          ? data.communityRelays
          : [],
      };

      if (!communityUpdating) {
        communityToggle.checked = full.communityEnabled;
      }

      bridge.getPreview()?.coverage?.(full.plan.heatmap);
      renderSummary(summaryEl, full);
      renderActions(actionsEl, full.plan, bridge);

      const { mirrorCount, buildCount, totalLandCells } = full.plan.summary;
      setStatus(
        `Planned ${mirrorCount} ${mirrorCount === 1 ? "mirror" : "mirrors"} and ${buildCount} z11-aligned ${buildCount === 1 ? "build" : "builds"} across ${totalLandCells.toLocaleString()} land cells · heatmap updated below.`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setStatus(msg);
      reportHostError(msg, "Volunteer planner");
    } finally {
      busy = false;
      runBtn.disabled = false;
    }
  }

  runBtn.onclick = () => void runPlan();

  return {
    syncCommunity(enabled: boolean) {
      if (!communityUpdating) {
        communityToggle.checked = enabled;
      }
    },
    runPlan,
  };
}
