import { startWorldOverview } from "./host-world-overview";
import { startWorkStorage } from "./host-work-storage";
import { startViews } from "./host-views";
import {
  activeHostTab,
  onHostTabChange,
  startWorkbench,
} from "./host-workbench";
import { startFederation } from "./host-federation";
import { startImports } from "./host-imports";
import { startImagery } from "./host-imagery";
import { startDiscovery } from "./host-discovery";
import { startFips } from "./host-fips";
import { startRootManifests } from "./host-v4-root-manifests";
import { startV4Importers } from "./host-v4-importers";
import {
  installCopyCommandHandler,
  installValidationAriaSync,
} from "./host-v4-helpers";
import { startSources } from "./host-sources";
import {
  closeAccessDrawer,
  listPrivateMapCount,
  onMapAccessChange,
  startAccess,
} from "./host-access";
import { clientLinks, onClientDeliveryChange } from "./client-link";
import { ensureBuilderPreview, startBuilder } from "./host-builder";
import { storageSize } from "./host-budget";
import { patchKeyedList, setText } from "./host-dom";
import {
  onAdminEvent,
  onAdminAuthExpired,
  startAdminEvents,
  stopAdminEvents,
} from "./host-events";
import { reportHostError, reportHostNotice } from "./host-toast";
import { ensureSpatialWasm } from "../../../packages/spatial/src/wasm";
import type { CatalogEntry } from "../../../packages/operations/src/registry";

const el = (id: string) => document.getElementById(`host-${id}`)!;
const ORIENTATION_KEY = "atlas-host-orientation-dismissed";

type HostConfigPayload = {
  clientUrl?: string;
  discovery?: { pubkey?: string; relays?: string[] };
  delivery?: {
    fips?: boolean;
    http?: boolean;
    blossom?: string[];
    blossomUrls?: string[];
  };
  administration?: {
    allowed?: boolean;
    networkAllowed?: boolean;
    authRequired?: boolean;
    authenticated?: boolean;
    message?: string;
    mode?: string;
  };
};

let latestConfig: HostConfigPayload | undefined;
let latestPubkey = "";
let overviewRefreshPending = false;
let overviewRefreshQueued = false;
let overviewQueuedAuth = false;

function setPill(id: string, state: string, label: string) {
  const pill = document.getElementById(id);
  if (!pill) return;
  pill.dataset.state = state;
  setText(pill.querySelector(".pill-state"), label);
}

function summarizeCapabilities(caps: Set<string>): {
  headline: string;
  detail: string;
} {
  if (!caps.size) {
    return {
      headline: "Ready to build",
      detail: "TIL3 · Routing · Search · Terrain · POI · Transit · Imagery",
    };
  }
  const tags: string[] = [];
  if (
    [...caps].some(
      (c) => c.startsWith("tile:") || c === "labels" || c === "vector-rendering",
    )
  ) {
    tags.push("TIL3");
  }
  if (
    [...caps].some((c) => c.startsWith("routing:") || c === "transport-routing")
  )
    tags.push("Routing");
  if (
    caps.has("search") ||
    caps.has("location-search") ||
    caps.has("reverse") ||
    caps.has("reverse-street") ||
    caps.has("addresses")
  )
    tags.push("Search");
  if ([...caps].some((c) => c.startsWith("dem:") || c.includes("elevation") || c.includes("terrain")))
    tags.push("DEM1");
  if (caps.has("poi-meta") || caps.has("knowledge") || caps.has("poi-metadata"))
    tags.push("POI1");
  if (caps.has("transit-routing") || [...caps].some((c) => c.startsWith("transit:")))
    tags.push("GTF1");
  if (caps.has("peak-query") || caps.has("query")) tags.push("Peaks");
  if (caps.has("ai-scene")) tags.push("AI Scene");
  if ([...caps].some((c) => c.startsWith("raster:") || c === "imagery" || c === "raster-imagery"))
    tags.push("Imagery");
  return {
    headline: `${caps.size} active`,
    detail: tags.length ? tags.join(" · ") : "Single .atlas v4 & v3 archives",
  };
}

function setupOrientationGuide() {
  const strip = document.getElementById("host-orientation");
  const toggle = document.getElementById(
    "overview-guide-toggle",
  ) as HTMLButtonElement | null;
  const dismiss = document.getElementById(
    "overview-guide-dismiss",
  ) as HTMLButtonElement | null;
  if (!strip || !toggle) return;

  const apply = (hidden: boolean) => {
    strip.hidden = hidden;
    toggle.setAttribute("aria-expanded", String(!hidden));
    toggle.textContent = hidden ? "How Atlas Hosting Works" : "Hide guide";
    try {
      if (hidden) localStorage.setItem(ORIENTATION_KEY, "1");
      else localStorage.removeItem(ORIENTATION_KEY);
    } catch {
      // Ignore storage access restrictions.
    }
  };

  let initiallyHidden = false;
  try {
    initiallyHidden = localStorage.getItem(ORIENTATION_KEY) === "1";
  } catch {
    initiallyHidden = false;
  }
  apply(initiallyHidden);

  toggle.onclick = () => apply(!strip.hidden);
  if (dismiss) dismiss.onclick = () => apply(true);
}

function setupContributeBudgetChips() {
  const input = document.getElementById(
    "contribute-budget",
  ) as HTMLInputElement | null;
  const chips = [
    ...document.querySelectorAll<HTMLButtonElement>(
      "#contribute-section .budget-chip[data-budget-gb]",
    ),
  ];
  if (!input || !chips.length) return;

  const sync = () => {
    const val = input.value.trim();
    for (const chip of chips) {
      chip.setAttribute("aria-pressed", String(chip.dataset.budgetGb === val));
    }
  };
  for (const chip of chips) {
    chip.onclick = () => {
      input.value = chip.dataset.budgetGb ?? "90";
      sync();
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
  }
  input.addEventListener("input", sync);
  sync();
}

function setupOverviewPubkeyCopy() {
  const copyBtn = document.getElementById(
    "overview-copy-pubkey",
  ) as HTMLButtonElement | null;
  if (!copyBtn) return;
  copyBtn.onclick = async () => {
    if (!latestPubkey) return;
    try {
      await navigator.clipboard.writeText(latestPubkey);
      copyBtn.textContent = "Copied";
      reportHostNotice("Publisher pubkey copied to clipboard.", "Identity");
      setTimeout(() => {
        copyBtn.textContent = "Copy pubkey";
      }, 2000);
    } catch {
      reportHostError("Clipboard unavailable in this browser context.", "Identity");
    }
  };
}

async function refreshOverview(authenticated = false) {
  if (overviewRefreshPending) {
    overviewRefreshQueued = true;
    overviewQueuedAuth = overviewQueuedAuth || authenticated;
    return;
  }
  overviewRefreshPending = true;
  try {
    setText(
      document.getElementById("overview-host-title"),
      location.host || "Atlas Map Host",
    );

    const [configRes, healthRes, catalogRes, fipsRes, storageRes] =
      await Promise.allSettled([
        fetch("/host-config.json", { cache: "no-store" }),
        fetch("/health", { cache: "no-store" }),
        fetch("/catalog", { cache: "no-store" }),
        fetch("/fips-status.json", { cache: "no-store" }),
        authenticated
          ? fetch("/admin/preparations/work-storage", { cache: "no-store" })
          : Promise.resolve(null),
      ]);

    const refreshedConfig =
      configRes.status === "fulfilled" && configRes.value.ok
        ? ((await configRes.value.json().catch(() => null)) as HostConfigPayload | null)
        : null;
    if (refreshedConfig) latestConfig = refreshedConfig;

    const health =
      healthRes.status === "fulfilled" && healthRes.value.ok
        ? await healthRes.value.json().catch(() => null)
        : null;
    const catalog =
      catalogRes.status === "fulfilled" && catalogRes.value.ok
        ? await catalogRes.value.json().catch(() => null)
        : null;
    const fipsStatus =
      fipsRes.status === "fulfilled" && fipsRes.value.ok
        ? await fipsRes.value.json().catch(() => null)
        : null;
    const workStorage =
      storageRes.status === "fulfilled" &&
      storageRes.value &&
      storageRes.value.ok
        ? await storageRes.value.json().catch(() => null)
        : null;

    // Release badge & diagnostics
    const release = health?.release ? String(health.release) : "";
    const releaseEl = document.getElementById("overview-release");
    if (releaseEl) {
      releaseEl.hidden = !release;
      if (release) setText(releaseEl, release.slice(0, 26));
    }
    setText(
      document.getElementById("diag-release"),
      release || "Local development build",
    );
    setText(
      document.getElementById("diag-client"),
      health?.embeddedClient
        ? "Enabled · served from this host"
        : "External or standalone client",
    );
    setText(
      document.getElementById("diag-admin-mode"),
      latestConfig?.administration?.mode ?? "Administration",
    );

    // Publisher identity
    const pubkey =
      fipsStatus?.discovery?.pubkey ?? latestConfig?.discovery?.pubkey ?? "";
    latestPubkey = pubkey;
    const copyBtn = document.getElementById("overview-copy-pubkey");
    if (pubkey) {
      setText(
        document.getElementById("overview-host-identity"),
        `Publisher ${pubkey.slice(0, 12)}…${pubkey.slice(-8)}`,
      );
      if (copyBtn) copyBtn.hidden = false;
    } else {
      setText(
        document.getElementById("overview-host-identity"),
        `${location.protocol}//${location.host}`,
      );
      if (copyBtn) copyBtn.hidden = true;
    }

    // Delivery status pills
    const httpEnabled = Boolean(
      fipsStatus?.settings?.httpEnabled ??
        health?.httpDelivery ??
        latestConfig?.delivery?.http,
    );
    setPill("overview-pill-https", httpEnabled ? "ready" : "off", httpEnabled ? "Enabled" : "Off");

    const fipsEnabled = Boolean(
      fipsStatus?.settings?.enabled ?? latestConfig?.delivery?.fips,
    );
    const fipsState = String(fipsStatus?.state ?? health?.fips ?? "stopped");
    const peerCount = Array.isArray(fipsStatus?.connectedPeers)
      ? fipsStatus.connectedPeers.length
      : 0;
    if (!fipsEnabled || fipsState === "stopped") {
      setPill("overview-pill-fips", "off", "Off");
    } else if (fipsState === "connected") {
      setPill(
        "overview-pill-fips",
        "ready",
        peerCount > 0 ? `${peerCount} ${peerCount === 1 ? "peer" : "peers"}` : "Connected",
      );
    } else if (fipsState === "connecting") {
      setPill("overview-pill-fips", "warn", "Connecting");
    } else {
      setPill("overview-pill-fips", "error", "Attention");
    }

    const relays: string[] =
      fipsStatus?.settings?.relayUrls ??
      fipsStatus?.discovery?.relays ??
      latestConfig?.discovery?.relays ??
      [];
    if (relays.length > 0) {
      setPill(
        "overview-pill-nostr",
        "ready",
        `${relays.length} ${relays.length === 1 ? "relay" : "relays"}`,
      );
    } else {
      setPill("overview-pill-nostr", "off", "Local only");
    }

    const blossomUrls: string[] =
      fipsStatus?.settings?.blossomUrls ??
      latestConfig?.delivery?.blossom ??
      latestConfig?.delivery?.blossomUrls ??
      [];
    if (blossomUrls.length > 0) {
      setPill(
        "overview-pill-blossom",
        "ready",
        `${blossomUrls.length} ${blossomUrls.length === 1 ? "mirror" : "mirrors"}`,
      );
    } else {
      setPill("overview-pill-blossom", "optional", "Optional");
    }

    const activeTransports = [
      httpEnabled ? "HTTPS" : null,
      fipsEnabled && fipsState === "connected" ? "FIPS" : null,
      relays.length ? `Nostr (${relays.length})` : null,
      blossomUrls.length ? `Blossom (${blossomUrls.length})` : null,
    ].filter(Boolean);
    setText(
      document.getElementById("diag-transports"),
      activeTransports.length ? activeTransports.join(" · ") : "Local LAN only",
    );

    // Hosted maps & capabilities summary
    const maps: Array<{
      bytes?: number;
      manifest?: { capabilities?: string[] };
    }> = Array.isArray(catalog?.maps) ? catalog.maps : [];
    const totalBytes = maps.reduce((sum, m) => sum + (m.bytes ?? 0), 0);
    const caps = new Set<string>();
    for (const m of maps) {
      for (const c of m.manifest?.capabilities ?? []) caps.add(c);
    }
    const privateCount = authenticated ? listPrivateMapCount() : 0;
    const privateSuffix = privateCount > 0 ? ` · ${privateCount} private` : "";
    if (maps.length > 0) {
      setText(
        document.getElementById("overview-maps-count"),
        `${maps.length} ${maps.length === 1 ? "map" : "maps"}`,
      );
      setText(
        document.getElementById("overview-maps-detail"),
        `${storageSize(totalBytes)} served${privateSuffix} · .atlas v4 / v3`,
      );
    } else if (health?.baseMap) {
      setText(document.getElementById("overview-maps-count"), "1 base map");
      setText(
        document.getElementById("overview-maps-detail"),
        health.bytes
          ? `${storageSize(health.bytes)} hosted${privateSuffix}`
          : "Ready to publish",
      );
    } else {
      setText(document.getElementById("overview-maps-count"), "0 maps");
      setText(
        document.getElementById("overview-maps-detail"),
        "Prepare, upload, or mirror a map",
      );
    }
    const capSummary = summarizeCapabilities(caps);
    setText(
      document.getElementById("overview-caps-summary"),
      capSummary.headline,
    );
    setText(
      document.getElementById("overview-caps-detail"),
      capSummary.detail,
    );

    // Storage free summary (when authenticated)
    if (workStorage?.primary) {
      setText(
        document.getElementById("overview-storage-free"),
        `${storageSize(workStorage.primary.availableBytes)} free`,
      );
      const hasExtra =
        workStorage.settings?.policy &&
        workStorage.settings.policy !== "map-disk" &&
        workStorage.location?.online;
      setText(
        document.getElementById("overview-storage-detail"),
        hasExtra
          ? `+ ${storageSize(workStorage.location.availableBytes)} build workspace`
          : `of ${storageSize(workStorage.primary.totalBytes)} map disk`,
      );
    } else if (!authenticated) {
      setText(document.getElementById("overview-storage-free"), "Sign in");
      setText(
        document.getElementById("overview-storage-detail"),
        "Admin session shows disk metrics",
      );
    }
  } finally {
    overviewRefreshPending = false;
    if (overviewRefreshQueued) {
      const nextAuth = overviewQueuedAuth;
      overviewRefreshQueued = false;
      overviewQueuedAuth = false;
      void refreshOverview(nextAuth);
    }
  }
}

async function loadOperations() {
  try {
    const response = await fetch("/admin/operations");
    if (response.status === 401) {
      document.dispatchEvent(new Event("atlas-admin-auth-required"));
      throw new Error("Administrator sign-in required.");
    }
    if (!response.ok) throw new Error(await response.text());
    renderOperations(await response.json());
    const health = await (await fetch("/health")).json();
    el("cvm").textContent = health.contextvm
      ? "Connected · private tools over Nostr"
      : "Not connected · configure ATLAS_CVM_* to enable";
    el("package").textContent = health.name ?? "No base map (empty library)";
  } catch (e) {
    el("status").textContent = String(e);
    reportHostError(e, "Operations");
  }
}

function renderOperations(catalog: any) {
  const plugins = (catalog.plugins ?? []) as CatalogEntry[];
  const enabledCount = plugins.filter((p) => p.enabled && p.available).length;
  el("status").textContent = catalog.snapshot
    ? `${enabledCount} operations enabled. Changes apply to HTTP and ContextVM immediately.`
    : "No base map loaded yet. Prepare or import a map to populate the library.";
  el("coverage").textContent = catalog.snapshot
    ? `Snapshot ${String(catalog.snapshot).slice(0, 16)}… · ${catalog.coverage?.completeness ?? "unknown"}`
    : "Cold-start mode · empty base package";
  const list = el("tools");
  patchKeyedList(list, plugins, {
    key: (d) => `${d.id}:${d.implementation}`,
    create: () => {
      const row = document.createElement("article");
      row.className = "host-tool";
      const content = document.createElement("div"),
        title = document.createElement("h3"),
        description = document.createElement("p"),
        identity = document.createElement("p"),
        data = document.createElement("p");
      description.className = "host-tool-description";
      identity.className = "plugin-identity";
      data.className = "quiet host-tool-data";
      const details = document.createElement("details"),
        summary = document.createElement("summary"),
        pre = document.createElement("pre");
      summary.textContent = "Contract & data requirements";
      details.append(summary, pre);
      content.append(title, description, data, identity, details);
      const label = document.createElement("label"),
        input = document.createElement("input"),
        text = document.createElement("span");
      label.className = "host-switch";
      input.type = "checkbox";
      label.append(input, text);
      row.append(content, label);
      return row;
    },
    update: (row, d) => {
      setText(row.querySelector("h3"), d.title);
      setText(row.querySelector(".host-tool-description"), d.description);
      setText(
        row.querySelector(".plugin-identity"),
        `${d.id} · v${d.version} · ${d.implementation.slice(0, 16)}`,
      );
      setText(
        row.querySelector(".host-tool-data"),
        `${d.available ? "Data available" : "Required data missing"} · ${d.requirements.map((r) => r.family).join(", ") || d.purposes.join(", ") || "package"} · ${d.result === "file" ? "HTTP file download" : "HTTP + ContextVM"}`,
      );
      setText(row.querySelector("pre"), JSON.stringify(d, null, 2));
      const input = row.querySelector<HTMLInputElement>("input[type=checkbox]")!;
      const labelText = row.querySelector(".host-switch span");
      input.checked = d.enabled;
      input.disabled = false;
      input.setAttribute("aria-label", `Enable ${d.title}`);
      setText(labelText, d.enabled ? "Enabled" : "Disabled");
      input.onchange = async () => {
        input.disabled = true;
        try {
          const response = await fetch("/admin/operations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: d.id,
              implementation: d.implementation,
              enabled: input.checked,
            }),
          });
          if (response.status === 401) {
            document.dispatchEvent(new Event("atlas-admin-auth-required"));
            throw new Error("Administrator sign-in required.");
          }
          if (!response.ok) throw new Error(await response.text());
          renderOperations(await response.json());
        } catch (e) {
          input.checked = d.enabled;
          input.disabled = false;
          el("status").textContent = `Change not saved: ${String(e)}`;
          reportHostError(e, "Operations");
        }
      };
    },
  });
}

el("refresh").onclick = () => void loadOperations();

function updateClientLink() {
  const launch = clientLinks()[0];
  for (const id of ["open-client", "overview-open-client"]) {
    const link = document.getElementById(id) as HTMLAnchorElement | null;
    if (!link) continue;
    link.hidden = !launch;
    if (launch) {
      link.href = launch.url;
      link.textContent = `${launch.label} ↗`;
    } else {
      link.removeAttribute("href");
    }
  }
}
onClientDeliveryChange(() => {
  updateClientLink();
  void refreshOverview(consoleBooted);
});
updateClientLink();

function setWorkbenchDisabled(disabled: boolean) {
  for (const input of document.querySelectorAll<
    HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement
  >(
    "#prepare input, #prepare select, #prepare button, #sources button, #sources select, #contribute-section input, #contribute-section select, #contribute-section button, #host-access-drawer input, #host-access-drawer textarea, #host-access-drawer select, #host-access-drawer button, #root-manifests input, #root-manifests select, #root-manifests textarea, #root-manifests button, #host-refresh",
  )) {
    if (disabled) {
      if (!input.disabled) {
        input.dataset.authDisabled = "1";
        input.disabled = true;
      }
    } else if (input.dataset.authDisabled === "1") {
      delete input.dataset.authDisabled;
      input.disabled = false;
    }
  }
}

const startedControllers = new Set<string>();
const wiredDetails = new Set<string>();
let consoleBooted = false;

function runOnce(key: string, fn: () => unknown) {
  if (startedControllers.has(key)) return Promise.resolve();
  startedControllers.add(key);
  return Promise.resolve()
    .then(fn)
    .catch((error) => {
      startedControllers.delete(key);
      reportHostError(error, key);
    });
}

function wireDetailsLazy(
  detailsId: string,
  controllerKey: string,
  starter: () => unknown,
  hashId: string,
) {
  const details = document.getElementById(detailsId) as HTMLDetailsElement | null;
  if (!details) return;
  if (hashId === detailsId) details.open = true;
  if (details.open) void runOnce(controllerKey, starter);
  if (wiredDetails.has(detailsId)) return;
  wiredDetails.add(detailsId);
  details.addEventListener("toggle", () => {
    if (details.open) void runOnce(controllerKey, starter);
  });
}

async function mountDeliveryViews() {
  const promise = startViews();
  const viewsSection = document.querySelector("#library > .publisher-views");
  const viewsSlot = document.getElementById("delivery-views-slot");
  if (viewsSection && viewsSlot) viewsSlot.append(viewsSection);
  await promise;
}

async function activateTab(tabId: string, hashId = "") {
  if (!consoleBooted) return;
  switch (tabId) {
    case "library":
      void runOnce("imports", () => startImports());
      void runOnce("v4-importers", () => startV4Importers());
      break;
    case "prepare":
      void ensureBuilderPreview();
      void runOnce("world-overview", () => startWorldOverview());
      wireDetailsLazy("imagery", "imagery", () => startImagery(), hashId);
      wireDetailsLazy("sources", "sources", () => startSources(), hashId);
      break;
    case "federation":
      void runOnce("federation", () => startFederation());
      break;
    case "fips":
      void runOnce("fips", () => startFips());
      void runOnce("root-manifests", () => startRootManifests());
      void runOnce("discovery", () => startDiscovery());
      void runOnce("views", () => mountDeliveryViews());
      break;
    case "operations":
      void runOnce("work-storage", () => startWorkStorage());
      await runOnce("operations", async () => {
        onAdminEvent("policy", () => void loadOperations());
        await loadOperations();
      });
      break;
  }
}

async function bootConsole() {
  setWorkbenchDisabled(false);
  startAdminEvents();
  await ensureSpatialWasm();
  if (!consoleBooted) {
    consoleBooted = true;
    void runOnce("access", () => startAccess());
    await startBuilder({ lazyPreview: activeHostTab() !== "prepare" });
    onHostTabChange((tabId, hashId) => {
      void activateTab(tabId, hashId);
    });
    document.addEventListener(
      "atlas-jobs-changed",
      () => void refreshOverview(true),
    );
    document.addEventListener(
      "atlas-delivery-changed",
      () => void refreshOverview(consoleBooted),
    );
    onMapAccessChange(() => void refreshOverview(consoleBooted));
    onAdminEvent("preparations", () => void refreshOverview(true));
    onAdminEvent("discovery", () => void refreshOverview(true));
    onAdminEvent("policy", () => void refreshOverview(true));
    onAdminEvent("sources", () => void refreshOverview(true));
    onAdminEvent("federation", () => void refreshOverview(true));
  }
  await activateTab(activeHostTab(), location.hash.slice(1));
  void refreshOverview(true);
}

function setupAuthUi(modeLabel: string) {
  const panel = document.getElementById("host-auth-panel") as HTMLElement | null;
  const form = document.getElementById("host-auth-form") as HTMLFormElement | null;
  const tokenInput = document.getElementById(
    "host-auth-token",
  ) as HTMLInputElement | null;
  const submitBtn = document.getElementById(
    "host-auth-submit",
  ) as HTMLButtonElement | null;
  const errorEl = document.getElementById("host-auth-error");
  const signOutBtn = document.getElementById(
    "host-auth-signout",
  ) as HTMLButtonElement | null;

  const showSignIn = (message?: string) => {
    stopAdminEvents();
    closeAccessDrawer();
    if (panel) panel.hidden = false;
    if (signOutBtn) signOutBtn.hidden = true;
    if (errorEl) errorEl.textContent = message ?? "";
    el("access").textContent = `${modeLabel} · sign in required`;
    setWorkbenchDisabled(true);
    tokenInput?.focus();
  };

  const showSignedIn = (authRequired: boolean) => {
    if (panel) panel.hidden = true;
    if (signOutBtn) signOutBtn.hidden = !authRequired;
    if (errorEl) errorEl.textContent = "";
    el("access").textContent = `${modeLabel} · ${location.host}`;
  };

  if (form && tokenInput && submitBtn) {
    form.onsubmit = async (event) => {
      event.preventDefault();
      submitBtn.disabled = true;
      if (errorEl) errorEl.textContent = "";
      try {
        const response = await fetch("/admin/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: tokenInput.value }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(
            data.error ?? `Sign-in failed (HTTP ${response.status})`,
          );
        }
        tokenInput.value = "";
        showSignedIn(true);
        reportHostNotice("Signed in to host administration.", "Session");
        await bootConsole();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (errorEl) errorEl.textContent = message;
        reportHostError(message, "Sign in");
      } finally {
        submitBtn.disabled = false;
      }
    };
  }

  if (signOutBtn) {
    signOutBtn.onclick = async () => {
      signOutBtn.disabled = true;
      try {
        await fetch("/admin/auth/logout", { method: "POST" });
        showSignIn("Signed out.");
        reportHostNotice("Signed out of host administration.", "Session");
      } catch (error) {
        reportHostError(error, "Sign out");
      } finally {
        signOutBtn.disabled = false;
      }
    };
  }

  const handleExpired = () => {
    showSignIn("Your administrator session expired. Sign in again.");
    reportHostError("Administrator session expired. Sign in again.", "Session");
  };
  onAdminAuthExpired(handleExpired);
  document.addEventListener("atlas-admin-auth-required", handleExpired);

  return { showSignIn, showSignedIn };
}

async function start() {
  installCopyCommandHandler();
  installValidationAriaSync();
  setupOrientationGuide();
  setupContributeBudgetChips();
  setupOverviewPubkeyCopy();
  try {
    const response = await fetch("/host-config.json");
    if (!response.ok)
      throw new Error(`Host configuration: HTTP ${response.status}`);
    const config = (await response.json()) as HostConfigPayload;
    latestConfig = config;
    const admin = config.administration ?? {};
    const modeLabel = admin.mode ?? "Administration";
    const authUi = setupAuthUi(modeLabel);
    const networkAllowed = admin.networkAllowed ?? admin.allowed;
    if (!networkAllowed) {
      el("access").textContent =
        admin.message ?? "Administration is not allowed from this network.";
      void refreshOverview(false);
      throw new Error(admin.message ?? "Administration unavailable.");
    }
    if (admin.authRequired && !admin.authenticated) {
      authUi.showSignIn();
      void refreshOverview(false);
      return;
    }
    authUi.showSignedIn(Boolean(admin.authRequired));
    await bootConsole();
  } catch (error) {
    el("access").textContent = String(error);
    for (const id of [
      "host-package",
      "host-cvm",
      "host-status",
      "prepare-source",
      "prepare-storage-free",
      "prepare-message",
    ]) {
      const target = document.getElementById(id);
      if (target) {
        target.textContent =
          "Administration unavailable. See the access message above.";
      }
    }
    setWorkbenchDisabled(true);
    reportHostError(error, "Host console");
  }
}

startWorkbench();
void start();
