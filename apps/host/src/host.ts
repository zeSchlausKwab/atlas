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
import { startSources } from "./host-sources";
import { clientLinks, onClientDeliveryChange } from "./client-link";
import { ensureBuilderPreview, startBuilder } from "./host-builder";
import { patchKeyedList, setText } from "./host-dom";
import {
  onAdminAuthExpired,
  onAdminEvent,
  startAdminEvents,
  stopAdminEvents,
} from "./host-events";
import { reportHostError, reportHostNotice } from "./host-toast";
import { ensureSpatialWasm } from "../../../packages/spatial/src/wasm";
import type { CatalogEntry } from "../../../packages/operations/src/registry";

const el = (id: string) => document.getElementById(`host-${id}`)!;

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
  const link = document.getElementById("open-client") as HTMLAnchorElement;
  const launch = clientLinks()[0];
  link.hidden = !launch;
  if (launch) {
    link.href = launch.url;
    link.textContent = `${launch.label} ↗`;
  } else link.removeAttribute("href");
}
onClientDeliveryChange(updateClientLink);
updateClientLink();

function setWorkbenchDisabled(disabled: boolean) {
  for (const input of document.querySelectorAll<
    HTMLInputElement | HTMLButtonElement | HTMLSelectElement
  >(
    "#prepare input, #prepare select, #prepare button, #sources button, #sources select, #host-refresh",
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

async function activateTab(tabId: string, hashId = "") {
  if (!consoleBooted) return;
  switch (tabId) {
    case "library":
      await runOnce("views", () => startViews());
      break;
    case "prepare":
      void ensureBuilderPreview();
      void runOnce("world-overview", () => startWorldOverview());
      wireDetailsLazy("sources", "sources", () => startSources(), hashId);
      break;
    case "imports":
      void runOnce("imports", () => startImports());
      wireDetailsLazy("imagery", "imagery", () => startImagery(), hashId);
      break;
    case "federation":
      void runOnce("federation", () => startFederation());
      void runOnce("discovery", () => startDiscovery());
      break;
    case "fips":
      void runOnce("fips", () => startFips());
      break;
    case "storage":
      void runOnce("work-storage", () => startWorkStorage());
      break;
    case "operations":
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
    await startBuilder({ lazyPreview: activeHostTab() !== "prepare" });
    onHostTabChange((tabId, hashId) => {
      void activateTab(tabId, hashId);
    });
  }
  await activateTab(activeHostTab(), location.hash.slice(1));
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
          throw new Error(data.error ?? `Sign-in failed (HTTP ${response.status})`);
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
  try {
    const response = await fetch("/host-config.json");
    if (!response.ok)
      throw new Error(`Host configuration: HTTP ${response.status}`);
    const config = await response.json();
    const admin = config.administration ?? {};
    const modeLabel = admin.mode ?? "Administration";
    const authUi = setupAuthUi(modeLabel);
    const networkAllowed = admin.networkAllowed ?? admin.allowed;
    if (!networkAllowed) {
      el("access").textContent = admin.message ?? "Administration is not allowed from this network.";
      throw new Error(admin.message ?? "Administration unavailable.");
    }
    if (admin.authRequired && !admin.authenticated) {
      authUi.showSignIn();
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
