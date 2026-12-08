import type { PreparationJob } from "../../server/preparations";
import { buildProgressModel, orderBuildJobs } from "./host-build-progress";
import { patchKeyedList, setText } from "./host-dom";
import { apiPost, createEl } from "./host-api";
import { reportHostError } from "./host-toast";

export type HostTabId = "maps" | "create" | "network" | "server";

export interface DrawerHandle {
  open: () => Promise<void>;
  close: () => void;
  isOpen: () => boolean;
}

export interface ActivityItem {
  id: string;
  group: "Build" | "Mirror" | "Source" | "Upload";
  name: string;
  state: string;
  message?: string;
  percent?: number;
  stages?: Array<{ label: string; state: "done" | "active" | "pending" }>;
  job?: PreparationJob;
}

const HASH_TO_TAB: Record<string, { tab: HostTabId; targetId?: string }> = {
  maps: { tab: "maps" },
  library: { tab: "maps" },
  create: { tab: "create" },
  prepare: { tab: "create" },
  network: { tab: "network" },
  contribute: { tab: "network" },
  federation: { tab: "network" },
  server: { tab: "server" },
  identity: { tab: "server", targetId: "srv-identity-card" },
  fips: { tab: "server", targetId: "srv-fips-card" },
  https: { tab: "server", targetId: "srv-https-card" },
  announcements: { tab: "server", targetId: "srv-announcements-card" },
  storage: { tab: "server", targetId: "srv-storage-card" },
};

const BUSY_STATES = new Set([
  "running",
  "cancelling",
  "planning",
  "fetching",
  "packing",
  "downloading",
  "verifying",
  "indexing",
  "uploading",
  "publishing",
]);
const QUEUED_STATES = new Set(["queued", "waiting"]);
const ATTENTION_STATES = new Set(["failed", "paused", "review"]);

let currentTab: HostTabId = "maps";
const tabListeners = new Set<(tab: HostTabId, targetId?: string) => void>();
const activityGroups = new Map<string, ActivityItem[]>();
let refreshJobsHook: (() => Promise<void>) | null = null;
let activityDrawerHandle: DrawerHandle | null = null;

export function getActiveTab(): HostTabId {
  return currentTab;
}

export function onTabChange(
  listener: (tab: HostTabId, targetId?: string) => void,
): () => void {
  tabListeners.add(listener);
  return () => {
    tabListeners.delete(listener);
  };
}

export function setActivityRefreshHook(fn: () => Promise<void>) {
  refreshJobsHook = fn;
}

export function openActivityDrawer() {
  void activityDrawerHandle?.open();
}

/**
 * Create a Modern Web Guidance `navigation-drawer` controller for a right-edge modal `<dialog>`.
 * - Opens with `showModal()`, slides in via CSS scroll-snap.
 * - Uses `@supports (animation-timeline: scroll())` natively, with scroll-listener fallback.
 * - Uses `IntersectionObserver` on `.Drawer-sheet` to call `dialog.close()` after slide-out completes.
 * - Light-dismisses on backdrop click and handles Escape (`cancel` event).
 */
export function createDrawerController(
  dialog: HTMLDialogElement,
  trigger?: HTMLElement | null,
): DrawerHandle {
  const scroller = dialog.querySelector<HTMLElement>(".Drawer-scroller");
  const sheet = dialog.querySelector<HTMLElement>(".Drawer-sheet");
  const closeBtn = dialog.querySelector<HTMLElement>(".Drawer-close");

  let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const setExpanded = (expanded: boolean) => {
    trigger?.setAttribute("aria-expanded", String(expanded));
  };

  const finishClose = () => {
    clearTimeout(closeFallbackTimer);
    if (dialog.open) dialog.close();
    setExpanded(false);
  };

  const supportsScrollTimeline =
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("animation-timeline: scroll()");

  const supportsInitialTarget =
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("scroll-initial-target", "nearest");

  // Backdrop opacity fallback when scroll-driven animations are not supported
  if (scroller && sheet && !supportsScrollTimeline) {
    scroller.addEventListener(
      "scroll",
      () => {
        const maxScroll = Math.max(
          1,
          scroller.scrollWidth - scroller.clientWidth,
        );
        const ratio = Math.min(1, Math.max(0, scroller.scrollLeft / maxScroll));
        dialog.style.setProperty("--drawer-backdrop", String(ratio));
      },
      { passive: true },
    );
  }

  // IntersectionObserver source of truth for open / closed state
  if (
    sheet &&
    typeof IntersectionObserver !== "undefined" &&
    typeof window !== "undefined"
  ) {
    const visibleThreshold = 1 / Math.max(320, window.innerWidth || 1280);
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry || !dialog.open) return;
        if (entry.intersectionRatio < visibleThreshold) {
          finishClose();
        } else if (entry.intersectionRatio >= 0.99) {
          setExpanded(true);
        }
      },
      { root: dialog, threshold: [visibleThreshold, 1] },
    );
    observer.observe(sheet);
  }

  const open = async () => {
    clearTimeout(closeFallbackTimer);
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") {
        dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    }
    setExpanded(true);
    if (!scroller) return;

    if (!supportsInitialTarget) {
      // Jump to closed stop (scrollLeft: 0 on right-edge drawer), wait 2 frames so slide-in animates
      scroller.scrollTo?.({ left: 0, behavior: "instant" as ScrollBehavior });
      if (typeof requestAnimationFrame === "function") {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      }
    }
    scroller.scrollTo?.({
      left: scroller.scrollWidth,
      behavior: "auto",
    });
    if (!supportsScrollTimeline) {
      dialog.style.setProperty("--drawer-backdrop", "1");
    }
  };

  const close = () => {
    if (!dialog.open) {
      setExpanded(false);
      return;
    }
    if (
      !scroller ||
      !sheet ||
      scroller.scrollWidth <= scroller.clientWidth
    ) {
      finishClose();
      return;
    }
    scroller.scrollTo?.({ left: 0, behavior: "auto" });
    // Safety fallback if smooth scroll finishes without observer firing (e.g. reduced motion / headless)
    clearTimeout(closeFallbackTimer);
    closeFallbackTimer = setTimeout(() => {
      if (dialog.open && scroller.scrollLeft <= 2) {
        finishClose();
      }
    }, 380);
  };

  trigger?.addEventListener("click", () => {
    if (dialog.open) close();
    else void open();
  });

  closeBtn?.addEventListener("click", close);

  // Light-dismiss when clicking dimmed backdrop outside the sheet
  dialog.addEventListener("click", (event) => {
    if (sheet && !sheet.contains(event.target as Node)) {
      close();
    }
  });

  // Escape key: slide out instead of snapping closed
  dialog.addEventListener("cancel", (event) => {
    if (event.cancelable) {
      event.preventDefault();
      close();
    }
  });

  dialog.addEventListener("close", () => {
    clearTimeout(closeFallbackTimer);
    setExpanded(false);
  });

  return {
    open,
    close,
    isOpen: () => dialog.open,
  };
}

/**
 * Compact top-bar scroll-hide (content-first-noise-reduction):
 * Hides the single-row top bar when scrolling down past its height and reveals it
 * immediately on scroll up or keyboard focus (`:focus-within`).
 */
export function installTopbarScrollHide(topbar: HTMLElement | null): void {
  if (!topbar || typeof window === "undefined") return;
  let lastY = window.scrollY;
  window.addEventListener(
    "scroll",
    () => {
      const maxScroll = Math.max(
        0,
        document.documentElement.scrollHeight - window.innerHeight,
      );
      const y = Math.max(0, Math.min(window.scrollY, maxScroll));
      if (y === lastY) return;
      topbar.classList.toggle("is-hidden", y > lastY && y > topbar.offsetHeight);
      lastY = y;
    },
    { passive: true },
  );
}

/**
 * Accessible 4-Tab Controller (`tabs` guide):
 * - Single-row scrollable tablist, `aria-selected`, `focusgroupstart`, `tabindex` roving,
 *   ArrowLeft/ArrowRight/Home/End keyboard navigation, scrollIntoView, and hash deep-linking.
 */
export function initTabs(tablist: HTMLElement): {
  selectTab: (tabId: HostTabId, targetId?: string, focusTab?: boolean) => void;
} {
  const tabs = Array.from(
    tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  );

  const panelFor = (tabId: HostTabId) =>
    document.getElementById(`panel-${tabId}`);

  const selectTab = (
    tabId: HostTabId,
    targetId?: string,
    focusTab = false,
  ) => {
    currentTab = tabId;
    for (const tab of tabs) {
      const id = tab.dataset.tab as HostTabId;
      const selected = id === tabId;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      tab.toggleAttribute("focusgroupstart", selected);
      const panel = panelFor(id);
      if (panel) panel.hidden = !selected;
      if (selected) {
        tab.scrollIntoView?.({
          block: "nearest",
          inline: "nearest",
        });
        if (focusTab) tab.focus();
      }
    }

    for (const listener of tabListeners) listener(tabId, targetId);

    if (targetId && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const el = document.getElementById(targetId);
        el?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      });
    }
  };

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const id = tab.dataset.tab as HostTabId;
      if (!id) return;
      if (location.hash !== `#${id}`) {
        history.pushState(null, "", `#${id}`);
      }
      selectTab(id);
    });
  }

  tablist.addEventListener("keydown", (event) => {
    const activeIndex = tabs.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (activeIndex < 0) return;

    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (activeIndex + 1) % tabs.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (activeIndex + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;

    if (nextIndex >= 0) {
      event.preventDefault();
      const targetTab = tabs[nextIndex]!;
      const id = targetTab.dataset.tab as HostTabId;
      if (location.hash !== `#${id}`) {
        history.pushState(null, "", `#${id}`);
      }
      selectTab(id, undefined, true);
    }
  });

  const applyHash = () => {
    const raw = location.hash.slice(1).toLowerCase();
    if (!raw) {
      selectTab("maps");
      return;
    }
    if (raw === "activity" || raw === "builds") {
      openActivityDrawer();
      return;
    }
    const mapped = HASH_TO_TAB[raw];
    if (mapped) {
      selectTab(mapped.tab, mapped.targetId);
    } else {
      selectTab("maps");
    }
  };

  window.addEventListener("hashchange", applyHash);
  applyHash();

  return { selectTab };
}

export function switchTab(tabId: HostTabId, targetId?: string) {
  const hash = targetId
    ? Object.entries(HASH_TO_TAB).find(([, v]) => v.targetId === targetId)?.[0] ??
      tabId
    : tabId;
  if (location.hash !== `#${hash}`) {
    history.pushState(null, "", `#${hash}`);
  }
  const tabBtn = document.getElementById(`tab-${tabId}`) as HTMLButtonElement | null;
  tabBtn?.click();
  if (targetId) {
    requestAnimationFrame(() => {
      document
        .getElementById(targetId)
        ?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    });
  }
}

export function publishActivityGroup(group: string, items: ActivityItem[]) {
  activityGroups.set(group, items);
  renderActivityUI();
}

export function updateBuildActivities(jobs: PreparationJob[]) {
  const ordered = orderBuildJobs(jobs);
  const items: ActivityItem[] = ordered
    .filter((j) => j.state !== "ready")
    .map((job) => {
      const model = buildProgressModel(job);
      return {
        id: job.id,
        group: "Build",
        name: job.name,
        state: job.state,
        message: job.error ?? job.progress?.message ?? job.state,
        percent: model.overallPercent ?? model.percent,
        stages: model.stages,
        job,
      };
    });
  publishActivityGroup("Build", items);
}

function renderActivityUI() {
  const all = [...activityGroups.values()].flat();
  const running = all.filter((i) => BUSY_STATES.has(i.state));
  const queued = all.filter((i) => QUEUED_STATES.has(i.state));
  const needs = all.filter((i) => ATTENTION_STATES.has(i.state));

  const pill = document.getElementById("hc-activity-trigger");
  const label = document.getElementById("hc-activity-label");
  const summary = document.getElementById("hc-activity-summary");

  let pillText = "Idle";
  let pillState = "idle";
  if (running.length > 0) {
    const first = running[0]!;
    const pct =
      typeof first.percent === "number" && Number.isFinite(first.percent)
        ? ` · ${Math.round(first.percent)}%`
        : "";
    pillText = `${running.length} building${pct}`;
    pillState = needs.length ? "attention" : "busy";
  } else if (needs.length > 0) {
    pillText = `${needs.length} needs attention`;
    pillState = "attention";
  } else if (queued.length > 0) {
    pillText = `${queued.length} queued`;
    pillState = "queued";
  }

  if (pill) pill.dataset.state = pillState;
  setText(label, pillText);
  setText(
    summary,
    all.length
      ? `${running.length} active · ${queued.length} queued${needs.length ? ` · ${needs.length} failed/paused` : ""}`
      : "No active builds, mirrors, or transfers.",
  );

  const liveList = document.getElementById("hc-activity-live-list");
  const historyList = document.getElementById("hc-activity-history-list");
  if (!liveList || !historyList) return;

  const activeItems = all.filter(
    (i) => !["cancelled", "ready", "complete"].includes(i.state),
  );
  const historyItems = all.filter((i) =>
    ["cancelled", "ready", "complete"].includes(i.state),
  );

  const renderCard = (item: ActivityItem): HTMLElement => {
    const card = createEl("article", undefined, "hc-job-card");
    const head = createEl("div", undefined, "hc-card-head");
    const title = createEl("strong", item.name);
    const pillEl = createEl("span", `${item.group} · ${item.state}`, "hc-pill");
    if (BUSY_STATES.has(item.state)) pillEl.classList.add("hc-pill-accent");
    else if (ATTENTION_STATES.has(item.state))
      pillEl.classList.add("hc-pill-danger");
    else if (QUEUED_STATES.has(item.state))
      pillEl.classList.add("hc-pill-info");
    head.append(title, pillEl);

    const msg = createEl("p", item.message ?? "", "hc-muted hc-text-sm");
    card.append(head, msg);

    if (typeof item.percent === "number" && Number.isFinite(item.percent)) {
      const progress = document.createElement("progress");
      progress.max = 100;
      progress.value = Math.min(100, Math.max(0, item.percent));
      progress.setAttribute("aria-label", `${item.name} progress`);
      card.append(progress);
    }

    if (item.stages?.length) {
      const ul = createEl("ul", undefined, "hc-stage-list");
      for (const st of item.stages) {
        const li = createEl("li", st.label, "hc-stage-pill");
        li.dataset.state = st.state;
        ul.append(li);
      }
      card.append(ul);
    }

    if (item.job) {
      const job = item.job;
      const actions = createEl("div", undefined, "hc-row");
      if (job.state === "running" || job.state === "queued") {
        const cancelBtn = createEl(
          "button",
          job.state === "queued" ? "Remove from queue" : "Cancel / Pause",
          "hc-btn hc-btn-secondary hc-btn-sm",
        );
        cancelBtn.type = "button";
        cancelBtn.onclick = async () => {
          cancelBtn.disabled = true;
          try {
            await apiPost(`/admin/preparations/${job.id}/cancel`, {});
            await refreshJobsHook?.();
          } catch (err) {
            reportHostError(err, "Cancel job");
            cancelBtn.disabled = false;
          }
        };
        actions.append(cancelBtn);
      }
      if (job.state === "cancelled" || job.state === "failed") {
        const resumeBtn = createEl(
          "button",
          "Resume",
          "hc-btn hc-btn-primary hc-btn-sm",
        );
        resumeBtn.type = "button";
        resumeBtn.onclick = async () => {
          resumeBtn.disabled = true;
          try {
            await apiPost(`/admin/preparations/${job.id}/resume`, {});
            await refreshJobsHook?.();
          } catch (err) {
            reportHostError(err, "Resume job");
            resumeBtn.disabled = false;
          }
        };
        const removeBtn = createEl(
          "button",
          "Delete",
          "hc-btn hc-btn-danger hc-btn-sm",
        );
        removeBtn.type = "button";
        removeBtn.onclick = async () => {
          removeBtn.disabled = true;
          try {
            await apiPost(`/admin/preparations/${job.id}/delete`, {});
            await refreshJobsHook?.();
          } catch (err) {
            reportHostError(err, "Delete job");
            removeBtn.disabled = false;
          }
        };
        actions.append(resumeBtn, removeBtn);
      }
      if (actions.childElementCount) card.append(actions);
    }
    return card;
  };

  patchKeyedList(liveList, activeItems, {
    key: (item) => `${item.group}:${item.id}`,
    create: (item) => renderCard(item),
    update: (node, item) => {
      const fresh = renderCard(item);
      node.replaceChildren(...fresh.childNodes);
    },
    empty: () =>
      createEl(
        "p",
        "Queue is idle. Start a template build or mirror shard to track live progress here.",
        "hc-muted hc-text-sm",
      ),
  });

  patchKeyedList(historyList, historyItems, {
    key: (item) => `${item.group}:${item.id}`,
    create: (item) => renderCard(item),
    update: (node, item) => {
      const fresh = renderCard(item);
      node.replaceChildren(...fresh.childNodes);
    },
    empty: () => createEl("p", "No recent cancelled jobs.", "hc-muted hc-text-sm"),
  });
}

export function initShell(): {
  activityDrawer: DrawerHandle;
  configureDrawer: DrawerHandle;
  sourcesDrawer: DrawerHandle;
  selectTab: (tabId: HostTabId, targetId?: string, focusTab?: boolean) => void;
} {
  installTopbarScrollHide(document.getElementById("hc-topbar"));

  const tablist = document.getElementById("hc-tablist")!;
  const { selectTab } = initTabs(tablist);

  const activityDialog = document.getElementById(
    "hc-activity-drawer",
  ) as HTMLDialogElement;
  const activityTrigger = document.getElementById("hc-activity-trigger");
  activityDrawerHandle = createDrawerController(activityDialog, activityTrigger);

  const configureDialog = document.getElementById(
    "hc-configure-drawer",
  ) as HTMLDialogElement;
  const configureDrawer = createDrawerController(configureDialog);

  const sourcesDialog = document.getElementById(
    "hc-sources-drawer",
  ) as HTMLDialogElement;
  const sourcesTrigger = document.getElementById("create-sources-trigger");
  const sourcesDrawer = createDrawerController(sourcesDialog, sourcesTrigger);

  const identityPill = document.getElementById("hc-identity-pill");
  identityPill?.addEventListener("click", () => {
    switchTab("server", "srv-identity-card");
  });

  return {
    activityDrawer: activityDrawerHandle,
    configureDrawer,
    sourcesDrawer,
    selectTab,
  };
}
