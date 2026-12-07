import { patchKeyedList, setText } from "./host-dom";
import { reportHostError } from "./host-toast";

/** Navigation and activity are independent of the long-running host controllers. */
type Activity = {
  id: string;
  name: string;
  state: string;
  message?: string;
  completed?: number;
  total?: number;
};

type TabConfig = {
  id: string;
  title: string;
  accent: "cobalt" | "amber" | "coral" | "violet" | "teal";
  eyebrow: string;
  heading: string;
  note: string;
  sections: string[];
  shortcuts?: Array<{ id: string; label: string }>;
};

const groups = new Map<string, { target: string; items: Activity[] }>();
const reportedFailures = new Set<string>();
const busy = new Set([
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
const attention = new Set(["failed", "paused", "review"]);
let paint = () => {};

let currentTabId = "library";
let currentHashId = "library";
const tabListeners = new Set<(tabId: string, hashId: string) => void>();

const TAB_ALIASES: Record<string, string> = {
  delivery: "fips",
  "root-manifests": "root-manifests",
  "merkle-sync": "merkle-sync-card",
  "v4-importers": "v4-importers",
  views: "delivery-views-slot",
  "views-list": "delivery-views-slot",
  "view-editor": "delivery-views-slot",
  contribute: "contribute-section",
  network: "federation",
  diagnostics: "host-diagnostics",
  tools: "operations",
};

function vibrantTabIcon(tabId: string): string {
  const paths: Record<string, string> = {
    library: '<path d="m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
    prepare:
      '<path d="M5 5h14v14H5z" stroke-dasharray="3 3"/><rect x="3" y="3" width="4" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="17" y="3" width="4" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="3" y="17" width="4" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="17" y="17" width="4" height="4" rx="1" fill="currentColor" stroke="none"/>',
    federation:
      '<path d="m6 7 12 10M6 7l12-2M6 7l-1 12 13-2M18 5v12"/><circle cx="6" cy="7" r="2.6" fill="currentColor" stroke="none"/><circle cx="18" cy="5" r="2.6" fill="currentColor" stroke="none"/><circle cx="18" cy="17" r="2.6" fill="currentColor" stroke="none"/><circle cx="5" cy="19" r="2.6" fill="currentColor" stroke="none"/>',
    fips: '<path d="M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3z"/><path d="M9 12h6M12 9v6"/>',
    operations:
      '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.4 1z"/>',
  };
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${paths[tabId] ?? paths.library}</svg>`;
}

const vibrantArtwork = `<div class="workbench-cartography" aria-hidden="true">
<svg viewBox="0 0 320 180" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="vc-water" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#c9e4ff"/>
      <stop offset="100%" stop-color="#bcecf5"/>
    </linearGradient>
    <linearGradient id="vc-route" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#1d6ef2"/>
      <stop offset="55%" stop-color="#0d9db8"/>
      <stop offset="100%" stop-color="#12a168"/>
    </linearGradient>
  </defs>
  <rect width="320" height="180" fill="#f4f8ff"/>
  <path d="M0 36h320M0 72h320M0 108h320M0 144h320M48 0v180M96 0v180M144 0v180M192 0v180M240 0v180M288 0v180" stroke="#dce8f8" stroke-width="1"/>
  <path d="M214-8c-28 36-16 56-34 78s-42 22-48 52 12 36-16 68h54c20-32 10-50 24-68s38-20 44-50-8-46 22-80z" fill="url(#vc-water)"/>
  <path d="m14 16 92-8 16 40-28 32-80-8zM234 102l78-20 10 88-104 14 4-44z" fill="#ddf6ea" stroke="#9ee2c4" stroke-width="1.2"/>
  <path d="M-8 134 C 54 114, 114 96, 174 92 S 266 78, 328 66" stroke="#ffffff" stroke-width="9" stroke-linecap="round"/>
  <path d="M-8 134 C 54 114, 114 96, 174 92 S 266 78, 328 66" stroke="url(#vc-route)" stroke-width="3.5" stroke-linecap="round"/>
  <path d="M120-6 C 144 46, 134 94, 168 186" stroke="#ffffff" stroke-width="7"/>
  <path d="M120-6 C 144 46, 134 94, 168 186" stroke="#7447e6" stroke-width="2" stroke-dasharray="5 4" stroke-opacity="0.7"/>
  <rect x="64" y="38" width="188" height="106" rx="8" fill="#1d6ef2" fill-opacity="0.06" stroke="#1d6ef2" stroke-width="1.5" stroke-dasharray="6 4"/>
  <g fill="#ffffff" stroke="#1d6ef2" stroke-width="2">
    <circle cx="64" cy="38" r="4"/>
    <circle cx="252" cy="38" r="4"/>
    <circle cx="252" cy="144" r="4"/>
    <circle cx="64" cy="144" r="4"/>
  </g>
  <circle cx="222" cy="86" r="10" fill="#12a168" fill-opacity="0.18"/>
  <circle cx="222" cy="86" r="4.5" fill="#12a168" stroke="#ffffff" stroke-width="2"/>
  <path d="M108 102c-13-16-17-22-17-29a17 17 0 0 1 34 0c0 7-4 13-17 29z" fill="#f05a3e" stroke="#ffffff" stroke-width="2.5"/>
  <circle cx="108" cy="73" r="5.5" fill="#ffffff"/>
</svg></div>`;

export function activeHostTab(): string {
  return currentTabId;
}

export function onHostTabChange(
  listener: (tabId: string, hashId: string) => void,
): () => void {
  tabListeners.add(listener);
  return () => {
    tabListeners.delete(listener);
  };
}

export function hostActivity(group: string, target: string, items: Activity[]) {
  groups.set(group, { target, items });
  for (const item of items) {
    const key = `${group}:${item.id}:${item.message ?? ""}`;
    if (item.state === "failed" && item.message) {
      if (!reportedFailures.has(key)) {
        reportedFailures.add(key);
        reportHostError(`${item.name}: ${item.message}`, group);
      }
    } else if (item.state !== "failed") {
      // Clear stale failure dedup keys when an item recovers/retries.
      for (const existing of [...reportedFailures]) {
        if (existing.startsWith(`${group}:${item.id}:`))
          reportedFailures.delete(existing);
      }
    }
  }
  paint();
}

export function showHostSection(id: string) {
  if (location.hash !== `#${id}`) history.pushState(null, "", `#${id}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function startWorkbench() {
  const main = document.querySelector<HTMLElement>(".host-workspace")!;
  main.classList.add("host-workbench");
  main.querySelector(".host-heading")?.remove();
  main.querySelector(".host-section-nav")?.remove();

  const tabs: TabConfig[] = [
    {
      id: "library",
      title: "Library",
      accent: "cobalt",
      eyebrow: "HOST LIBRARY",
      heading: "Hosted .atlas library & v4 family imports",
      note: "Inspect v4 family Merkle roots & canonical z5 shards, compose multi-chunk views, upload .atlas / MBTiles archives, build optional DEM1/POI1/COG/GTF1 families, and manage map access.",
      sections: ["library", "imports"],
      shortcuts: [
        { id: "library", label: "Hosted maps" },
        { id: "imports", label: "Upload .atlas / MBTiles" },
        { id: "v4-importers", label: "Optional v4 families" },
        { id: "delivery-views-slot", label: "Default views →" },
      ],
    },
    {
      id: "prepare",
      title: "Prepare",
      accent: "amber",
      eyebrow: "MAP COMPILER",
      heading: "Build .atlas v4 from OSM PBF or imagery",
      note: "Compile deterministic .atlas v4 (zstd · TIL3/TPK1) archives for canonical z5 shards or custom polygons from cached PBFs, Geofabrik regions, or existing maps. Checkpoints survive restarts.",
      sections: ["prepare", "imagery", "sources"],
      shortcuts: [
        { id: "prepare", label: "Build from PBF" },
        { id: "imagery", label: "Place an image" },
        { id: "sources", label: "PBF source cache & NAS" },
        { id: "builds", label: "Builds & checkpoints" },
      ],
    },
    {
      id: "federation",
      title: "Network & Contribute",
      accent: "coral",
      eyebrow: "FEDERATION & VOLUNTEER PLANNER",
      heading: "Patchwork coverage & storage contribution",
      note: "Dedicate spare gigabytes to mirror fragile 1-host chunks or build z11-aligned gaps, compare peers, and acquire missing regional capabilities.",
      sections: ["contribute-section", "federation"],
      shortcuts: [
        { id: "contribute-section", label: "Contribute storage" },
        { id: "federation", label: "Coverage & peers" },
        { id: "acquisition", label: "Area acquisition" },
        { id: "federation-mirrors", label: "Mirror downloads" },
      ],
    },
    {
      id: "fips",
      title: "Delivery & Sovereignty",
      accent: "violet",
      eyebrow: "TRANSPORTS, ROOT MANIFESTS & DELTA-SYNC",
      heading: "FIPS mesh, kind:30065 manifests & Nostr",
      note: "Configure direct SHA-256 native-FIPS hosting, publish signed kind:30065 Snapshot Root Manifests, plan Merkle delta-sync mirroring, and manage HTTPS, Blossom, Nostr & default views.",
      sections: ["fips", "root-manifests", "discovery", "delivery-views-slot"],
      shortcuts: [
        { id: "fips", label: "FIPS, HTTPS & Blossom" },
        { id: "root-manifests", label: "kind:30065 Root Manifests" },
        { id: "merkle-sync-card", label: "Merkle Delta-Sync" },
        { id: "discovery", label: "Nostr announcements" },
        { id: "delivery-views-slot", label: "Default views" },
      ],
    },
    {
      id: "operations",
      title: "Tools & Server",
      accent: "teal",
      eyebrow: "SERVER POLICY & STORAGE",
      heading: "Operations, build workspaces & diagnostics",
      note: "Control server-side routing, matrix, search, peaks, extraction and AI operations, manage NVMe/NAS build storage, and inspect runtime endpoints.",
      sections: ["operations", "storage", "host-diagnostics"],
      shortcuts: [
        { id: "operations", label: "Operation policies" },
        { id: "storage", label: "Storage & workspaces" },
        { id: "host-diagnostics", label: "Host diagnostics" },
      ],
    },
  ];

  const nav = document.createElement("nav");
  nav.className = "workbench-tabs";
  nav.setAttribute("role", "tablist");
  nav.setAttribute("aria-label", "Host workspace");

  const body = document.createElement("div");
  body.className = "workbench-body";
  const content = document.createElement("div");
  content.className = "workbench-content";

  const rail = document.createElement("aside");
  rail.className = "workbench-activity";
  rail.id = "host-activity";
  rail.dataset.activityState = "idle";
  rail.setAttribute("aria-label", "Downloads and preparations");
  rail.innerHTML = `<button class="activity-toggle" type="button" aria-expanded="false" aria-controls="activity-body"><span>Activity</span><span id="activity-count">Connecting…</span></button><div id="activity-body"><p class="activity-caption">Builds · mirrors · uploads · publication<br>Server tasks continue across tabs.</p><div id="activity-live" role="status"></div><div id="activity-feed"></div><details class="activity-builds" open><summary>Builds &amp; checkpoints</summary></details></div>`;

  const builds = rail.querySelector(".activity-builds")!;
  builds.append(
    document.getElementById("builds")!,
    document.getElementById("prepare-jobs")!,
  );

  const panels = tabs.map((tab) => {
    const button = document.createElement("button");
    button.id = `host-tab-${tab.id}`;
    button.type = "button";
    button.dataset.accent = tab.accent;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", `host-panel-${tab.id}`);
    const symbol = document.createElement("span");
    symbol.className = "workbench-tab-icon";
    symbol.setAttribute("aria-hidden", "true");
    symbol.innerHTML = vibrantTabIcon(tab.id);
    button.append(symbol, document.createTextNode(tab.title));
    button.onclick = () => showHostSection(tab.id);
    nav.append(button);

    const panel = document.createElement("section");
    panel.id = `host-panel-${tab.id}`;
    panel.dataset.accent = tab.accent;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", button.id);
    panel.tabIndex = 0;

    const header = document.createElement("header");
    header.className = "workbench-intro";
    header.dataset.accent = tab.accent;
    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = tab.eyebrow;
    const h = document.createElement("h2");
    h.className = "workbench-intro-title";
    h.textContent = tab.heading;
    const p = document.createElement("p");
    p.textContent = tab.note;
    header.append(eyebrow, h, p);
    header.insertAdjacentHTML("beforeend", vibrantArtwork);
    panel.append(header);

    if (tab.shortcuts?.length) {
      const links = document.createElement("nav");
      links.className = "workbench-shortcuts";
      links.setAttribute("aria-label", `${tab.title} sections`);
      for (const shortcut of tab.shortcuts) {
        const a = document.createElement("a");
        a.href = `#${shortcut.id}`;
        a.textContent = shortcut.label;
        links.append(a);
      }
      panel.append(links);
    }

    for (const id of tab.sections) {
      const sectionEl = document.getElementById(id);
      if (sectionEl) panel.append(sectionEl);
    }
    content.append(panel);
    return { tab, button, panel };
  });

  const overview = document.getElementById("host-overview");
  const access =
    document.getElementById("host-access-bar") ??
    document.getElementById("host-access")!;
  const authPanel = document.getElementById("host-auth-panel");

  const mountedNodes: Node[] = [];
  if (overview) mountedNodes.push(overview);
  mountedNodes.push(access);
  if (authPanel) mountedNodes.push(authPanel);
  mountedNodes.push(nav, body);
  main.append(...mountedNodes);
  body.append(content, rail);

  const toggle = rail.querySelector<HTMLButtonElement>(".activity-toggle")!;
  const compact = window.matchMedia("(max-width:1000px)");
  const activityAria = () => {
    toggle.tabIndex = compact.matches ? 0 : -1;
    toggle.setAttribute(
      "aria-expanded",
      String(!compact.matches || rail.classList.contains("expanded")),
    );
  };
  compact.addEventListener("change", activityAria);
  activityAria();
  toggle.onclick = () => {
    const open = !rail.classList.contains("expanded");
    rail.classList.toggle("expanded", open);
    activityAria();
  };

  const activate = (initial = false) => {
    const rawId =
      location.hash.slice(1) ||
      (new URL(location.href).searchParams.has("area") ? "prepare" : "library");
    const id = TAB_ALIASES[rawId] ?? rawId;
    const isActivityTarget = id === "builds" || id === "prepare-jobs";
    const target = document.getElementById(id);

    let found =
      panels.find(({ panel }) => target && panel.contains(target)) ??
      panels.find((p) => p.tab.id === id);

    if (!found && isActivityTarget) {
      found =
        panels.find((p) => p.tab.id === (initial ? "prepare" : currentTabId)) ??
        panels[0]!;
    }
    if (!found) found = panels[0]!;

    currentTabId = found.tab.id;
    currentHashId = id;
    for (const { panel, button } of panels) {
      const selected = panel === found.panel;
      panel.hidden = !selected;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }

    if (target instanceof HTMLDetailsElement) {
      target.open = true;
    } else if (target) {
      const ancestorDetails = target.closest("details");
      if (ancestorDetails instanceof HTMLDetailsElement)
        ancestorDetails.open = true;
    }

    if (isActivityTarget) {
      rail.classList.add("expanded");
      if (builds instanceof HTMLDetailsElement) builds.open = true;
      toggle.setAttribute("aria-expanded", "true");
    }

    for (const listener of tabListeners) listener(currentTabId, currentHashId);

    // Preview implementations observe resize; switching from display:none needs a fresh frame.
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event("resize"));
      if (!initial && isActivityTarget) {
        rail.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } else if (!initial && target) {
        (id === found.tab.id ? found.panel : target).scrollIntoView({
          block: "start",
          behavior: "smooth",
        });
      }
    });
  };

  nav.onkeydown = (e) => {
    const buttons = panels.map((p) => p.button),
      current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const index =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? buttons.length - 1
          : e.key === "ArrowRight"
            ? (current + 1) % buttons.length
            : e.key === "ArrowLeft"
              ? (current + buttons.length - 1) % buttons.length
              : -1;
    if (index >= 0) {
      e.preventDefault();
      buttons[index]!.focus();
      buttons[index]!.click();
    }
  };

  window.addEventListener("hashchange", () => activate());
  activate(true);

  paint = () => {
    const records = [...groups].flatMap(([group, value]) =>
      value.items.map((item) => ({ ...item, group, target: value.target })),
    );
    const running = records.filter((r) => busy.has(r.state)).length,
      queued = records.filter((r) =>
        ["queued", "waiting"].includes(r.state),
      ).length,
      needs = records.filter((r) => attention.has(r.state)).length;
    const text = `${running} active · ${queued} queued${needs ? ` · ${needs} need attention` : ""}`;
    setText(document.getElementById("activity-count"), text);
    setText(document.getElementById("activity-live"), text);
    rail.dataset.activityState = needs
      ? "attention"
      : running
        ? "busy"
        : queued
          ? "queued"
          : "idle";

    const items = records.filter(
      (r) =>
        r.group !== "Build" &&
        !["ready", "cancelled", "retained", "complete", "published"].includes(
          r.state,
        ),
    );
    const feed = document.getElementById("activity-feed")!;
    patchKeyedList(feed, items, {
      key: (item) => `${item.group}:${item.id}`,
      create: () => {
        const card = document.createElement("article");
        card.className = "activity-card";
        const kind = document.createElement("small");
        const name = document.createElement("strong");
        const message = document.createElement("p");
        const meter = document.createElement("progress");
        const link = document.createElement("a");
        link.textContent = "Details & controls →";
        card.append(kind, name, message, meter, link);
        return card;
      },
      update: (card, item) => {
        if (card.dataset.state !== item.state) card.dataset.state = item.state;
        setText(card.querySelector("small"), `${item.group} · ${item.state}`);
        setText(card.querySelector("strong"), item.name);
        setText(card.querySelector("p"), item.message ?? "");
        const meter = card.querySelector("progress")!;
        if (item.total) {
          meter.hidden = false;
          meter.max = item.total;
          meter.value = item.completed ?? 0;
          meter.setAttribute("aria-label", `${item.name} progress`);
        } else {
          meter.hidden = true;
        }
        const link = card.querySelector("a")!;
        const href = `#${item.target}`;
        if (link.getAttribute("href") !== href) link.href = href;
      },
    });
  };
  paint();
}
