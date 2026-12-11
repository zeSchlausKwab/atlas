import "../../../packages/format/src/uuid";
import { ensureSpatialWasm } from "../../../packages/spatial/src/wasm";
import {
  clientLinks,
  onClientDeliveryChange,
  updateClientDiscovery,
} from "./client-link";
import {
  apiJson,
  apiPost,
  truncateNpub,
  type HostConfigPayload,
  type PreparationsPayload,
} from "./host-api";
import { createBuilderController } from "./host-create";
import { setText } from "./host-dom";
import {
  onAdminAuthExpired,
  onAdminEvent,
  onAdminEventsFallback,
  startAdminEvents,
  stopAdminEvents,
} from "./host-events";
import { createMapsController } from "./host-maps";
import { createNetworkController } from "./host-network";
import { createServerController } from "./host-server";
import {
  getActiveTab,
  initShell,
  onTabChange,
  setActivityRefreshHook,
  updateBuildActivities,
} from "./host-shell";
import { reportHostError, reportHostNotice } from "./host-toast";
import { installPostInteractionValidation } from "./host-validation";

let booted = false;
let latestConfig: HostConfigPayload | null = null;
let latestFipsNpub = "";

function setWorkspaceDisabled(disabled: boolean) {
  const workspace = document.getElementById("hc-workspace");
  if (!workspace) return;
  for (const input of workspace.querySelectorAll<
    HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement
  >("input, select, textarea, button")) {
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

async function startHostConsole() {
  const validation = installPostInteractionValidation(document);
  const shell = initShell();

  const authGate = document.getElementById("hc-auth-gate");
  const authForm = document.getElementById(
    "hc-auth-form",
  ) as HTMLFormElement | null;
  const authTokenInput = document.getElementById(
    "hc-auth-token",
  ) as HTMLInputElement | null;
  const authSubmitBtn = document.getElementById(
    "hc-auth-submit",
  ) as HTMLButtonElement | null;
  const authServerError = document.getElementById("hc-auth-server-error");
  const authNote = document.getElementById("hc-auth-note");
  const signOutBtn = document.getElementById(
    "hc-signout-btn",
  ) as HTMLButtonElement | null;
  const workspace = document.getElementById("hc-workspace");

  let refreshPreparationsImpl: () => Promise<void> = async () => {};
  const refreshPreparations = () => refreshPreparationsImpl();

  const maps = createMapsController({
    configureDrawer: shell.configureDrawer,
    refreshPreparations,
    getClientLinks: clientLinks,
    getFipsNpub: () =>
      latestFipsNpub ||
      latestConfig?.discovery?.npub ||
      latestConfig?.serverProfile?.npub ||
      "",
  });

  const builder = createBuilderController({
    validation,
    sourcesDrawer: shell.sourcesDrawer,
    refreshPreparations,
  });

  const network = createNetworkController({
    validation,
    refreshPreparations,
    onCoverageLoaded: (cov) => builder.updateFromCoverage(cov),
    onCompileShard: (shard, template) =>
      builder.preloadShardForCompile(shard, template),
  });

  const syncClientDelivery = async () => {
    try {
      const [cfg, fips] = await Promise.all([
        apiJson<HostConfigPayload>("/host-config.json"),
        apiJson<{ identity?: { fipsNpub?: string | null; npub?: string } }>(
          "/admin/fips",
        ).catch(() => null),
      ]);
      latestConfig = cfg;
      if (fips?.identity?.fipsNpub || fips?.identity?.npub) {
        latestFipsNpub = fips.identity.fipsNpub || fips.identity.npub || "";
      }
      if (cfg.discovery?.pubkey || cfg.discovery?.relays) {
        updateClientDiscovery(
          {
            pubkey: cfg.discovery.pubkey ?? "",
            relays: cfg.discovery.relays ?? [],
          },
          Boolean(cfg.delivery?.fips),
          cfg.delivery?.http ?? true,
        );
      }
    } catch {
      // Non-fatal
    }
    maps.updateTopLinks();
  };

  const server = createServerController({
    validation,
    onDeliveryUpdated: () => {
      void syncClientDelivery();
    },
  });

  let prepInFlight = false;
  refreshPreparationsImpl = async () => {
    if (prepInFlight) return;
    prepInFlight = true;
    try {
      const data = await apiJson<PreparationsPayload>("/admin/preparations");
      const jobs = data.jobs ?? [];
      updateBuildActivities(jobs);
      maps.update(jobs, data.cachedSources ?? []);
      builder.updateFromPreparations(data);
    } catch (err) {
      reportHostError(err, "Preparations");
    } finally {
      prepInFlight = false;
    }
  };
  setActivityRefreshHook(refreshPreparations);

  const showSignIn = (message?: string, blocked = false) => {
    stopAdminEvents();
    shell.activityDrawer.close();
    shell.configureDrawer.close();
    shell.sourcesDrawer.close();
    if (authGate) authGate.hidden = false;
    if (workspace) workspace.hidden = true;
    if (signOutBtn) signOutBtn.hidden = true;
    if (authForm) authForm.hidden = blocked;
    if (authServerError) {
      authServerError.hidden = !message;
      setText(authServerError, message ?? "");
    }
    setWorkspaceDisabled(true);
    if (!blocked) authTokenInput?.focus();
  };

  const showSignedIn = (authRequired: boolean) => {
    if (authGate) authGate.hidden = true;
    if (workspace) workspace.hidden = false;
    if (signOutBtn) signOutBtn.hidden = !authRequired;
    if (authServerError) authServerError.hidden = true;
    setWorkspaceDisabled(false);
  };

  async function bootAuthenticatedWorkspace() {
    startAdminEvents();
    await ensureSpatialWasm().catch(() => {});

    if (!booted) {
      booted = true;
      onClientDeliveryChange(() => maps.updateTopLinks());
      onTabChange((tab) => {
        if (tab === "create") void builder.ensurePreview();
        if (tab === "network") void network.refresh();
        if (tab === "server") void server.refreshAll();
        if (tab === "maps") void maps.loadPolicies();
      });

      const refreshOnEvent = () => {
        void refreshPreparations();
        void maps.loadPolicies();
      };
      onAdminEvent("preparations", refreshOnEvent);
      onAdminEvent("sources", () => {
        void refreshPreparations();
        if (shell.sourcesDrawer.isOpen()) void builder.refreshSourcesDrawer();
      });
      onAdminEvent("discovery", () => {
        void server.refreshIdentity();
        void server.refreshAnnouncements();
      });
      onAdminEvent("federation", () => {
        if (getActiveTab() === "network") void network.refresh();
      });
      onAdminEvent("policy", () => {
        void maps.loadPolicies();
        if (getActiveTab() === "server") void server.refreshHttps();
      });
      onAdminEventsFallback(() => {
        void refreshPreparations();
        if (getActiveTab() === "server") void server.refreshFips();
      });
    }

    await Promise.allSettled([
      syncClientDelivery(),
      refreshPreparations(),
      maps.loadPolicies(),
      server.refreshIdentity(),
      network.refresh(),
    ]);

    const tab = getActiveTab();
    if (tab === "create") void builder.ensurePreview();
    if (tab === "server") void server.refreshAll();
  }

  authForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!validation.validateForm(authForm)) return;
    if (!authTokenInput || !authSubmitBtn) return;
    authSubmitBtn.disabled = true;
    if (authServerError) authServerError.hidden = true;
    try {
      await apiPost("/admin/auth/login", { token: authTokenInput.value });
      authTokenInput.value = "";
      showSignedIn(true);
      reportHostNotice("Signed in to Host Console.", "Session");
      await bootAuthenticatedWorkspace();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (authServerError) {
        authServerError.hidden = false;
        setText(authServerError, msg);
      }
      reportHostError(msg, "Sign in");
    } finally {
      authSubmitBtn.disabled = false;
    }
  });

  signOutBtn?.addEventListener("click", async () => {
    signOutBtn.disabled = true;
    try {
      await fetch("/admin/auth/logout", { method: "POST" });
      showSignIn("Signed out of host administration.");
      reportHostNotice("Signed out.", "Session");
    } catch (err) {
      reportHostError(err, "Sign out");
    } finally {
      signOutBtn.disabled = false;
    }
  });

  const handleAuthExpired = () => {
    showSignIn("Your administrator session expired. Sign in again.");
    reportHostError("Administrator session expired.", "Session");
  };
  onAdminAuthExpired(handleAuthExpired);
  document.addEventListener("atlas-admin-auth-required", handleAuthExpired);

  // Initial config & auth bootstrap
  try {
    const res = await fetch("/host-config.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`Host configuration unavailable (HTTP ${res.status})`);
    latestConfig = (await res.json()) as HostConfigPayload;

    if (latestConfig.serverProfile) {
      setText(
        document.getElementById("hc-identity-name"),
        latestConfig.serverProfile.name || location.host || "Atlas Host",
      );
      setText(
        document.getElementById("hc-identity-npub"),
        truncateNpub(latestConfig.serverProfile.npub),
      );
    }

    const admin = latestConfig.administration ?? {};
    const networkAllowed = admin.networkAllowed ?? admin.allowed ?? true;
    if (!networkAllowed) {
      if (authNote) {
        setText(
          authNote,
          admin.message ?? "Administration is not allowed from this network.",
        );
      }
      showSignIn(admin.message ?? "Administration unavailable from this network.", true);
      return;
    }
    if (admin.authRequired && !admin.authenticated) {
      showSignIn();
      return;
    }
    showSignedIn(Boolean(admin.authRequired));
    await bootAuthenticatedWorkspace();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showSignIn(msg, true);
    reportHostError(msg, "Host Console");
  }
}

void startHostConsole();
