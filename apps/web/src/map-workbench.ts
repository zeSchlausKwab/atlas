const SIDEBAR_WIDTH_KEY = "atlas-sidebar-width-v1";
const SIDEBAR_OPEN_KEY = "atlas-sidebar-open-v1";
const MIN_SIDEBAR_WIDTH = 280;
const MAX_SIDEBAR_WIDTH = 640;
const NARROW_BREAKPOINT = 1023;
const INSPECTOR_OVERLAY_BREAKPOINT = 1279;

export function clampSidebarWidth(width: number, viewportWidth: number): number {
  const max = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, Math.floor(viewportWidth * 0.55)),
  );
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(max, Math.round(width)));
}

/** Manages collapsible/resizable left workbench sidebar and toggleable right inspector
 * drawer across every breakpoint (390px, 768px, 1280px, 1700px). */
export function setupWorkbenchLayout() {
  const body = document.body;
  const toggleSidebar = document.getElementById("toggle-sidebar");
  const closeSidebar = document.getElementById("close-sidebar");
  const reopenSidebar =
    document.getElementById("map-open-sidebar") ??
    document.getElementById("reopen-sidebar");
  const toggleInspector = document.getElementById("toggle-inspector");
  const closeInspector = document.getElementById("close-inspector");
  const resizer = document.getElementById("sidebar-resizer");
  const backdrop = document.getElementById("drawer-backdrop");
  const openComposer = document.getElementById("open-composer");

  const isNarrow = () => window.innerWidth <= NARROW_BREAKPOINT;
  const isInspectorOverlay = () =>
    window.innerWidth <= INSPECTOR_OVERLAY_BREAKPOINT;

  let sidebarWidth = 390;
  try {
    const savedWidth = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(savedWidth) && savedWidth >= MIN_SIDEBAR_WIDTH) {
      sidebarWidth = clampSidebarWidth(savedWidth, window.innerWidth);
    }
  } catch {}

  const applyWidth = (px: number, persist = false) => {
    sidebarWidth = clampSidebarWidth(px, window.innerWidth);
    document.documentElement.style.setProperty(
      "--sidebar-width",
      `${sidebarWidth}px`,
    );
    resizer?.setAttribute("aria-valuenow", String(sidebarWidth));
    if (persist) {
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
      } catch {}
    }
  };

  let sidebarOpen = !isNarrow();
  if (!isNarrow()) {
    try {
      const saved = localStorage.getItem(SIDEBAR_OPEN_KEY);
      if (saved === "0") sidebarOpen = false;
      else if (saved === "1") sidebarOpen = true;
    } catch {}
  }
  let inspectorOpen = false;

  const sync = () => {
    body.dataset.sidebar = sidebarOpen ? "open" : "closed";
    body.dataset.inspector = inspectorOpen ? "open" : "closed";
    toggleSidebar?.setAttribute("aria-expanded", String(sidebarOpen));
    toggleInspector?.setAttribute("aria-expanded", String(inspectorOpen));
    if (backdrop) {
      backdrop.hidden = !(
        (inspectorOpen && isInspectorOverlay()) ||
        (sidebarOpen && isNarrow())
      );
    }
    document.dispatchEvent(
      new CustomEvent("atlas-layout-change", {
        detail: { sidebarOpen, inspectorOpen },
      }),
    );
  };

  const setSidebar = (open: boolean, persist = true) => {
    sidebarOpen = open;
    if (open && isNarrow()) inspectorOpen = false;
    if (persist && !isNarrow()) {
      try {
        localStorage.setItem(SIDEBAR_OPEN_KEY, open ? "1" : "0");
      } catch {}
    }
    sync();
  };

  const setInspector = (open: boolean) => {
    inspectorOpen = open;
    if (open && isNarrow()) sidebarOpen = false;
    sync();
  };

  toggleSidebar?.addEventListener("click", () => setSidebar(!sidebarOpen));
  closeSidebar?.addEventListener("click", () => setSidebar(false));
  reopenSidebar?.addEventListener("click", () => setSidebar(true));
  openComposer?.addEventListener("click", () => {
    if (!sidebarOpen) setSidebar(true);
  });
  toggleInspector?.addEventListener("click", () =>
    setInspector(!inspectorOpen),
  );
  closeInspector?.addEventListener("click", () => setInspector(false));
  backdrop?.addEventListener("click", () => {
    if (inspectorOpen) setInspector(false);
    if (sidebarOpen && isNarrow()) setSidebar(false, false);
  });

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (inspectorOpen) {
      setInspector(false);
    } else if (sidebarOpen && isNarrow()) {
      setSidebar(false, false);
    }
  });

  if (resizer) {
    let dragging = false;
    let startX = 0;
    let startWidth = sidebarWidth;
    resizer.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || isNarrow()) return;
      event.preventDefault();
      dragging = true;
      startX = event.clientX;
      startWidth = sidebarWidth;
      resizer.dataset.dragging = "true";
      body.classList.add("resizing-sidebar");
      resizer.setPointerCapture?.(event.pointerId);
    });
    resizer.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      applyWidth(startWidth + (event.clientX - startX), false);
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      delete resizer.dataset.dragging;
      body.classList.remove("resizing-sidebar");
      applyWidth(sidebarWidth, true);
    };
    resizer.addEventListener("pointerup", endDrag);
    resizer.addEventListener("pointercancel", endDrag);
    resizer.addEventListener("keydown", (event) => {
      if (isNarrow()) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        applyWidth(sidebarWidth - 20, true);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        applyWidth(sidebarWidth + 20, true);
      } else if (event.key === "Home") {
        event.preventDefault();
        applyWidth(MIN_SIDEBAR_WIDTH, true);
      } else if (event.key === "End") {
        event.preventDefault();
        applyWidth(520, true);
      }
    });
  }

  window.addEventListener("resize", () => {
    applyWidth(sidebarWidth, false);
    sync();
  });

  applyWidth(sidebarWidth, false);
  sync();
  return { setSidebar, setInspector, applyWidth };
}

/** Keep the existing controllers; give related map choices one navigable home. */
export function setupMapWorkbench() {
  setupWorkbenchLayout();
  const panel = document.getElementById("panel-composer")!;
  const source = panel.querySelector<HTMLElement>(".client-composer")!;
  const data = document.getElementById("panel-data")!,
    appearance = document.getElementById("panel-style")!;
  document.getElementById("tab-style")!.remove();
  document.getElementById("tab-data")!.remove();
  const tab = document.getElementById("tab-composer")!;
  tab.textContent = "Map";
  tab.dataset.tab = "map";
  panel.dataset.panel = "map";
  document.getElementById("open-composer")!.textContent = "Map & layers";
  const header = document.createElement("div");
  header.className = "map-workbench-heading";

  const serverBrand = document.createElement("div");
  serverBrand.id = "server-brand";
  serverBrand.className = "server-brand";
  serverBrand.setAttribute("aria-label", "Connected map server");
  serverBrand.hidden = true;

  const pickerLabel = document.createElement("label");
  pickerLabel.className = "view-picker";
  pickerLabel.htmlFor = "publisher-view";
  pickerLabel.textContent = "Published view";
  const pickerSelect = document.createElement("select");
  pickerSelect.id = "publisher-view";
  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = "Your own composition";
  pickerSelect.append(defaultOption);
  pickerLabel.append(pickerSelect);

  const recipeState = document.createElement("div");
  recipeState.className = "view-recipe-state";
  const viewOrigin = document.createElement("span");
  viewOrigin.id = "view-origin";
  viewOrigin.setAttribute("role", "status");
  viewOrigin.textContent = "Client defaults";
  const viewReset = document.createElement("button");
  viewReset.id = "view-reset";
  viewReset.type = "button";
  viewReset.disabled = true;
  viewReset.textContent = "Reset to publisher defaults";
  recipeState.append(viewOrigin, viewReset);

  const contractNote = document.createElement("p");
  contractNote.id = "view-contract-note";
  contractNote.className = "quiet";
  contractNote.textContent =
    "Appearance changes the picture. Data choices control what this device reads.";

  const sectionNav = document.createElement("nav");
  sectionNav.className = "map-sections";
  sectionNav.setAttribute("aria-label", "Map settings");
  for (const [id, labelText] of [
    ["sources", "Sources"],
    ["layers", "Layers & data"],
    ["appearance", "Appearance"],
  ] as const) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.mapSection = id;
    btn.setAttribute("aria-pressed", String(id === "sources"));
    btn.textContent = labelText;
    sectionNav.append(btn);
  }

  header.append(serverBrand, sectionNav, pickerLabel, recipeState, contractNote);
  source.querySelector(".eyebrow")?.remove();
  source.querySelector("h2")?.remove();
  for (const p of [data, appearance]) {
    p.removeAttribute("role");
    p.removeAttribute("data-panel");
    p.removeAttribute("aria-labelledby");
    p.hidden = true;
  }
  panel.prepend(header);
  panel.append(data, appearance);
  const sections = { sources: source, layers: data, appearance };
  function choose(name: keyof typeof sections) {
    for (const [id, e] of Object.entries(sections)) e.hidden = id !== name;
    header
      .querySelectorAll<HTMLButtonElement>("[data-map-section]")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.mapSection === name)),
      );
  }
  header
    .querySelectorAll<HTMLButtonElement>("[data-map-section]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          choose(b.dataset.mapSection as keyof typeof sections)),
    );
  document.addEventListener("atlas-map-section", (event) =>
    choose((event as CustomEvent).detail),
  );
  const saved = document.createElement("button");
  saved.type = "button";
  saved.id = "map-saved-areas";
  saved.className = "map-saved-areas";
  saved.textContent = "Saved areas · inspect in Offline";
  saved.onclick = () =>
    document.querySelector<HTMLButtonElement>('[data-tab="offline"]')!.click();
  data.querySelector(".layers-section")!.append(saved);
  // Display choices never imply semantic feature downloads.
  for (const row of data.querySelectorAll<HTMLElement>(".layer")) {
    const state = document.createElement("small");
    state.className = "layer-load-state";
    row.append(state);
  }
  function refresh() {
    for (const row of data.querySelectorAll<HTMLElement>(".layer")) {
      const input = row.querySelector<HTMLInputElement>("input")!,
        state = row.querySelector(".layer-load-state")!;
      state.textContent = input.disabled
        ? "Not included"
        : input.checked
          ? "Shown · loads in view"
          : "Hidden · no display reads";
    }
    for (const row of data.querySelectorAll<HTMLElement>(".capability")) {
      const input = row.querySelector<HTMLInputElement>("input")!;
      let state = row.querySelector<HTMLElement>(".layer-load-state");
      if (!state) {
        state = document.createElement("small");
        state.className = "layer-load-state";
        row.append(state);
      }
      state.textContent = input.checked
        ? "On demand · when a tool needs it"
        : "Off · no new tool requests";
    }
  }
  data.addEventListener("change", refresh);
  document.addEventListener("atlas-view-change", refresh);
  document.addEventListener("atlas-sources-change", refresh);
  refresh();
}
