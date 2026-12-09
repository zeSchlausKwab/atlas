import type { CatalogEntry } from "../../../packages/operations/src/registry";
import {
  apiJson,
  apiPost,
  copyToClipboard,
  createEl,
  fetchCanonicalSnapshot,
  formatFipsLogEntry,
  getCanonicalSnapshotCache,
  getLocalSources,
  onCanonicalSnapshotChange,
  onLocalSourcesChange,
  pinCanonicalSnapshot,
  publishCanonicalSnapshot,
  safeHttpUrl,
  truncateNpub,
  type AnnouncementRecord,
  type AnnouncementsResponse,
  type CachedSourceSummary,
  type CanonicalSnapshotAdminResponse,
  type FipsProbeResponse,
  type FipsStatusResponse,
  type FipsUplinkConfig,
  type HttpsConfigResponse,
  type HttpsTestResponse,
  type IdentityResponse,
  type LocalSourcesSnapshot,
  type MapExposure,
  type PreparationsPayload,
  type PublishCanonicalSnapshotRequest,
  type ScratchStorageResponse,
  type UpdateRelaysResponse,
  type VerifiedSnapshotAnnouncement,
} from "./host-api";
import { storageSize } from "./host-budget";
import { setText } from "./host-dom";
import { reportHostError, reportHostNotice } from "./host-toast";
import { shortHash } from "./host-v4-helpers";
import type { ValidationController } from "./host-validation";

function confirmModal(opts: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "hc-confirm-dialog";
    dialog.style.cssText =
      "max-width:440px;width:calc(100% - 32px);padding:20px;border-radius:12px;border:1px solid var(--line);background:var(--surface);color:var(--ink)";
    const heading = createEl("h3", opts.title);
    heading.style.marginTop = "0";
    const copy = createEl("p", opts.body, "hc-muted");
    const row = createEl("div", undefined, "hc-row");
    row.style.marginTop = "16px";
    row.style.justifyContent = "flex-end";
    const cancelBtn = createEl("button", "Cancel", "hc-btn hc-btn-ghost");
    cancelBtn.type = "button";
    const okBtn = createEl(
      "button",
      opts.confirmLabel,
      opts.danger ? "hc-btn hc-btn-danger" : "hc-btn hc-btn-primary",
    );
    okBtn.type = "button";
    cancelBtn.onclick = () => dialog.close("cancel");
    okBtn.onclick = () => dialog.close("ok");
    dialog.onclose = () => {
      const accepted = dialog.returnValue === "ok";
      dialog.remove();
      resolve(accepted);
    };
    row.append(cancelBtn, okBtn);
    dialog.append(heading, copy, row);
    document.body.append(dialog);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    cancelBtn.focus();
  });
}

function formatExpiryCountdown(expiresAt?: number): string | null {
  if (!expiresAt || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt > 1e12 ? expiresAt : expiresAt * 1000;
  const diffHours = (ms - Date.now()) / 3_600_000;
  if (diffHours <= 0) return "Expired";
  if (diffHours < 24) return `Expires in ${Math.ceil(diffHours)}h`;
  return `Expires in ${Math.ceil(diffHours / 24)}d`;
}

export function currentUtcRevision(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function createServerController(options: {
  validation: ValidationController;
  onIdentityUpdated?: (identity: IdentityResponse) => void;
  onDeliveryUpdated?: () => void;
}) {
  let latestIdentity: IdentityResponse | null = null;
  let latestCaddyfile = "";
  let uplinksDraft: FipsUplinkConfig[] = [];
  let opsLoaded = false;

  // =========================================================================
  // 1. Server Identity & Nostr Profile
  // =========================================================================
  const npubCodeEl = document.getElementById("srv-npub-code");
  const pubkeyMetaEl = document.getElementById("srv-pubkey-meta");
  const keySourceEl = document.getElementById("srv-identity-source");
  const fipsSyncEl = document.getElementById("srv-identity-fips-sync");
  const avatarPreview = document.getElementById(
    "srv-profile-avatar-preview",
  ) as HTMLImageElement | null;
  const profileForm = document.getElementById(
    "srv-profile-form",
  ) as HTMLFormElement | null;
  const nameInput = document.getElementById(
    "srv-profile-name",
  ) as HTMLInputElement | null;
  const imageInput = document.getElementById(
    "srv-profile-image",
  ) as HTMLInputElement | null;
  const descInput = document.getElementById(
    "srv-profile-description",
  ) as HTMLTextAreaElement | null;
  const websiteInput = document.getElementById(
    "srv-profile-website",
  ) as HTMLInputElement | null;
  const regionInput = document.getElementById(
    "srv-profile-region",
  ) as HTMLInputElement | null;
  const profileStatusEl = document.getElementById("srv-profile-status");
  const copyNpubBtn = document.getElementById("srv-copy-npub");

  const revealNsecBtn = document.getElementById(
    "srv-reveal-nsec-btn",
  ) as HTMLButtonElement | null;
  const generateNsecBtn = document.getElementById(
    "srv-generate-nsec-btn",
  ) as HTMLButtonElement | null;
  const nsecBox = document.getElementById("srv-nsec-output");
  const nsecValueEl = document.getElementById("srv-nsec-value");
  const copyNsecBtn = document.getElementById("srv-copy-nsec");
  const hideNsecBtn = document.getElementById("srv-hide-nsec");
  const importKeyForm = document.getElementById(
    "srv-import-key-form",
  ) as HTMLFormElement | null;
  const importSecretInput = document.getElementById(
    "srv-import-secret",
  ) as HTMLInputElement | null;
  const importConfirmCheck = document.getElementById(
    "srv-import-confirm",
  ) as HTMLInputElement | null;
  const keyStatusEl = document.getElementById("srv-key-status");

  if (avatarPreview) {
    avatarPreview.onerror = () => {
      if (!avatarPreview.src.endsWith("/atlas-meridian.svg")) {
        avatarPreview.src = "/atlas-meridian.svg";
      }
    };
  }

  function updateAvatarPreview(rawUrl: string) {
    if (!avatarPreview) return;
    const safe = safeHttpUrl(rawUrl);
    avatarPreview.src = safe ?? "/atlas-meridian.svg";
  }

  function applyIdentityView(data: IdentityResponse) {
    latestIdentity = data;
    setText(npubCodeEl, data.npub || "uninitialized");
    setText(
      pubkeyMetaEl,
      `Hex ${shortHash(data.pubkeyHex, 12, 8)}${data.keyPath ? ` · ${data.keyPath}` : ""}${data.migratedFromLegacy ? " · migrated from legacy host-key" : ""}`,
    );
    setText(keySourceEl, data.keySource || "identity.key");
    if (fipsSyncEl) {
      const matched = data.fipsKeyMatch !== false;
      fipsSyncEl.className = matched
        ? "hc-pill hc-pill-ok"
        : "hc-pill hc-pill-warn";
      setText(
        fipsSyncEl,
        matched ? "FIPS key synced" : "FIPS key differs",
      );
    }
    const p = data.profile ?? { name: "", description: "", image: "" };
    if (nameInput && document.activeElement !== nameInput) {
      nameInput.value = p.name ?? "";
    }
    if (imageInput && document.activeElement !== imageInput) {
      imageInput.value = p.image ?? "";
    }
    if (descInput && document.activeElement !== descInput) {
      descInput.value = p.description ?? "";
    }
    if (websiteInput && document.activeElement !== websiteInput) {
      websiteInput.value = p.website ?? "";
    }
    if (regionInput && document.activeElement !== regionInput) {
      regionInput.value = p.region ?? "";
    }
    updateAvatarPreview(p.image ?? "");

    // Update topbar identity pill
    setText(
      document.getElementById("hc-identity-name"),
      p.name?.trim() || location.host || "Atlas Host",
    );
    setText(
      document.getElementById("hc-identity-npub"),
      truncateNpub(data.npub),
    );

    if (data.backupNsec) {
      showNsec(data.backupNsec);
    }

    options.onIdentityUpdated?.(data);
  }

  function showNsec(nsec: string) {
    if (nsecBox) nsecBox.hidden = false;
    setText(nsecValueEl, nsec);
  }

  function hideNsec() {
    if (nsecBox) nsecBox.hidden = true;
    setText(nsecValueEl, "");
  }

  async function refreshIdentity() {
    try {
      const data = await apiJson<IdentityResponse>("/admin/identity");
      applyIdentityView(data);
    } catch (err) {
      setText(profileStatusEl, String(err));
    }
  }

  imageInput?.addEventListener("input", () => {
    updateAvatarPreview(imageInput.value);
  });

  copyNpubBtn?.addEventListener("click", async () => {
    if (!latestIdentity?.npub) return;
    if (await copyToClipboard(latestIdentity.npub)) {
      reportHostNotice("Server npub copied to clipboard.", "Identity");
    }
  });

  copyNsecBtn?.addEventListener("click", async () => {
    const val = nsecValueEl?.textContent?.trim() ?? "";
    if (val && (await copyToClipboard(val))) {
      reportHostNotice("Secret nsec copied. Store it securely offline.", "Identity");
    }
  });

  hideNsecBtn?.addEventListener("click", hideNsec);

  profileForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!options.validation.validateForm(profileForm)) return;
    setText(profileStatusEl, "Saving profile & publishing Nostr kind:0…");
    try {
      const updated = await apiPost<IdentityResponse>(
        "/admin/identity/profile",
        {
          name: nameInput?.value.trim() ?? "",
          image: imageInput?.value.trim() ?? "",
          description: descInput?.value.trim() ?? "",
          website: websiteInput?.value.trim() || undefined,
          region: regionInput?.value.trim() || undefined,
        },
      );
      applyIdentityView(updated);
      setText(profileStatusEl, "Saved and published kind:0 profile.");
      reportHostNotice("Server profile saved & published.", "Identity");
      void refreshAnnouncements();
    } catch (err) {
      setText(profileStatusEl, String(err));
      reportHostError(err, "Save profile");
    }
  });

  revealNsecBtn?.addEventListener("click", async () => {
    const ok = await confirmModal({
      title: "Reveal Server Secret Key (nsec)?",
      body: "Anyone with this nsec can impersonate your Atlas server and sign announcements as your npub. Only reveal it on a trusted screen to make an offline backup.",
      confirmLabel: "Reveal nsec",
    });
    if (!ok) return;
    revealNsecBtn.disabled = true;
    try {
      const res = await apiPost<{ nsec: string }>("/admin/identity/reveal", {
        confirm: true,
      });
      showNsec(res.nsec);
    } catch (err) {
      reportHostError(err, "Reveal nsec");
    } finally {
      revealNsecBtn.disabled = false;
    }
  });

  generateNsecBtn?.addEventListener("click", async () => {
    const ok = await confirmModal({
      title: "Generate New Server Identity?",
      body: "This rotates your server's npub for Nostr announcements and native FIPS. Existing clients pinned to the old npub will need the new npub. Never run the same nsec simultaneously on two live FIPS nodes.",
      confirmLabel: "Rotate & Generate New Key",
      danger: true,
    });
    if (!ok) return;
    generateNsecBtn.disabled = true;
    setText(keyStatusEl, "Generating new unified identity…");
    try {
      const res = await apiPost<IdentityResponse>("/admin/identity/generate", {
        confirm: true,
      });
      applyIdentityView(res);
      setText(
        keyStatusEl,
        "New identity generated. Back up the nsec displayed above immediately.",
      );
      reportHostNotice("Generated new server identity.", "Identity");
      void refreshFips();
      void refreshAnnouncements();
    } catch (err) {
      setText(keyStatusEl, String(err));
      reportHostError(err, "Generate identity");
    } finally {
      generateNsecBtn.disabled = false;
    }
  });

  importKeyForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!options.validation.validateForm(importKeyForm)) return;
    if (!importConfirmCheck?.checked) {
      setText(keyStatusEl, "Confirm the rotation checkbox before importing.");
      return;
    }
    setText(keyStatusEl, "Importing identity key…");
    try {
      const res = await apiPost<IdentityResponse>("/admin/identity/import", {
        secretKey: importSecretInput?.value.trim() ?? "",
        confirm: true,
      });
      if (importSecretInput) importSecretInput.value = "";
      if (importConfirmCheck) importConfirmCheck.checked = false;
      applyIdentityView(res);
      setText(keyStatusEl, "Identity imported and synced with native FIPS.");
      reportHostNotice("Server identity imported.", "Identity");
      void refreshFips();
      void refreshAnnouncements();
    } catch (err) {
      setText(keyStatusEl, String(err));
      reportHostError(err, "Import identity");
    }
  });

  // =========================================================================
  // 2. Native FIPS Mesh Node & Diagnostics
  // =========================================================================
  const fipsModeEl = document.getElementById("srv-fips-mode");
  const fipsHealthBanner = document.getElementById("srv-fips-health");
  const fipsHeadlineEl = document.getElementById("srv-fips-headline");
  const fipsDetailEl = document.getElementById("srv-fips-detail");
  const fipsHintsEl = document.getElementById("srv-fips-hints");
  const fipsStartBtn = document.getElementById(
    "srv-fips-start",
  ) as HTMLButtonElement | null;
  const fipsStopBtn = document.getElementById(
    "srv-fips-stop",
  ) as HTMLButtonElement | null;
  const fipsRestartBtn = document.getElementById(
    "srv-fips-restart",
  ) as HTMLButtonElement | null;
  const fipsProbeBtn = document.getElementById(
    "srv-fips-probe",
  ) as HTMLButtonElement | null;
  const fipsActionStatusEl = document.getElementById("srv-fips-action-status");
  const fipsProbeResultsEl = document.getElementById("srv-fips-probe-results");
  const fipsUplinksListEl = document.getElementById("srv-fips-uplinks-list");
  const fipsAddUplinkBtn = document.getElementById("srv-fips-add-uplink");
  const fipsUplinksForm = document.getElementById(
    "srv-fips-uplinks-form",
  ) as HTMLFormElement | null;
  const fipsAutostartCheck = document.getElementById(
    "srv-fips-autostart",
  ) as HTMLInputElement | null;
  const fipsLogsEl = document.getElementById("srv-fips-logs");

  function renderUplinkRows() {
    if (!fipsUplinksListEl) return;
    fipsUplinksListEl.replaceChildren();
    if (!uplinksDraft.length) {
      fipsUplinksListEl.append(
        createEl(
          "p",
          "No custom uplinks configured. Click '+ Add Uplink' to connect to a public FIPS seed node.",
          "hc-muted hc-text-sm",
        ),
      );
      return;
    }
    uplinksDraft.forEach((u, index) => {
      const row = createEl("div", undefined, "hc-uplink-row");

      const npubIn = document.createElement("input");
      npubIn.type = "text";
      npubIn.placeholder = "npub1…";
      npubIn.value = u.npub ?? "";
      npubIn.setAttribute("aria-label", `Uplink ${index + 1} npub`);
      npubIn.oninput = () => {
        uplinksDraft[index]!.npub = npubIn.value.trim();
      };

      const trSel = document.createElement("select");
      trSel.setAttribute("aria-label", `Uplink ${index + 1} transport`);
      trSel.add(new Option("UDP", "udp"));
      trSel.add(new Option("TCP", "tcp"));
      trSel.value = u.transport === "tcp" ? "tcp" : "udp";
      trSel.onchange = () => {
        uplinksDraft[index]!.transport = trSel.value === "tcp" ? "tcp" : "udp";
      };

      const addrIn = document.createElement("input");
      addrIn.type = "text";
      addrIn.placeholder = "65.109.48.91:51820";
      addrIn.value = u.address ?? "";
      addrIn.setAttribute("aria-label", `Uplink ${index + 1} host:port`);
      addrIn.oninput = () => {
        uplinksDraft[index]!.address = addrIn.value.trim();
      };

      const labelIn = document.createElement("input");
      labelIn.type = "text";
      labelIn.placeholder = "Label (optional)";
      labelIn.value = u.label ?? "";
      labelIn.setAttribute("aria-label", `Uplink ${index + 1} label`);
      labelIn.oninput = () => {
        uplinksDraft[index]!.label = labelIn.value.trim() || undefined;
      };

      const removeBtn = createEl(
        "button",
        "Remove",
        "hc-btn hc-btn-ghost hc-btn-sm",
      );
      removeBtn.type = "button";
      removeBtn.onclick = () => {
        uplinksDraft.splice(index, 1);
        renderUplinkRows();
      };

      row.append(npubIn, trSel, addrIn, labelIn, removeBtn);
      fipsUplinksListEl.append(row);
    });
  }

  function applyFipsView(data: FipsStatusResponse) {
    const isSidecar = data.mode === "sidecar" || Boolean(data.managedExternally);
    setText(
      fipsModeEl,
      isSidecar ? "Sidecar (systemd)" : "Supervised (native)",
    );

    const health = data.health ?? {
      status: data.running ? "online" : "offline",
      headline: data.running
        ? "Native FIPS node is running."
        : "Native FIPS node is offline.",
      detail: "",
      hints: [],
    };
    if (fipsHealthBanner) fipsHealthBanner.dataset.health = health.status;
    setText(fipsHeadlineEl, health.headline);
    setText(fipsDetailEl, health.detail);
    if (fipsHintsEl) {
      fipsHintsEl.replaceChildren();
      const hints = health.hints ?? [];
      fipsHintsEl.hidden = hints.length === 0;
      for (const h of hints) fipsHintsEl.append(createEl("li", h));
    }

    if (fipsStartBtn) fipsStartBtn.disabled = isSidecar || Boolean(data.running);
    if (fipsStopBtn) fipsStopBtn.disabled = isSidecar || !data.running;
    if (fipsRestartBtn) fipsRestartBtn.disabled = isSidecar;
    if (isSidecar) {
      setText(
        fipsActionStatusEl,
        "Managed externally via systemd (atlas-peer.service).",
      );
    }

    const t = data.telemetry;
    const mapsCount =
      t?.maps?.readyCount ?? t?.maps?.v4Count ?? t?.maps?.count;
    const blocksCount = t?.maps?.indexedBlocks ?? t?.maps?.blocks;
    const uplinksArr = t?.uplinks ?? [];
    const connectedUplinks = uplinksArr.filter((u) => u.connected !== false).length;
    const activePeers =
      typeof t?.datagram?.activePeers === "number"
        ? t.datagram.activePeers
        : connectedUplinks;
    const datagrams =
      t?.datagram?.requests ??
      t?.datagram?.received ??
      t?.datagram?.datagramsReceived;
    const fec = t?.datagram?.fecRecoveries ?? t?.datagram?.fecRecovered;
    const bytesServed = t?.datagram?.bytesServed ?? t?.datagram?.bytesSent;
    const rpcCalls = t?.rpc?.requests ?? t?.rpc?.calls;

    setText(
      document.getElementById("fips-stat-maps"),
      typeof mapsCount === "number" ? mapsCount.toLocaleString() : "—",
    );
    setText(
      document.getElementById("fips-stat-blocks"),
      typeof blocksCount === "number" ? blocksCount.toLocaleString() : "—",
    );
    setText(
      document.getElementById("fips-stat-peers"),
      t
        ? uplinksArr.length
          ? `${activePeers} active · ${connectedUplinks}/${uplinksArr.length} uplinks`
          : `${activePeers} active`
        : "—",
    );
    setText(
      document.getElementById("fips-stat-datagrams"),
      typeof datagrams === "number"
        ? `${datagrams.toLocaleString()} · ${Number(fec ?? 0).toLocaleString()} FEC`
        : "—",
    );
    setText(
      document.getElementById("fips-stat-bytes"),
      typeof bytesServed === "number" ? storageSize(bytesServed) : "—",
    );
    setText(
      document.getElementById("fips-stat-rpc"),
      typeof rpcCalls === "number" ? rpcCalls.toLocaleString() : "—",
    );

    if (fipsAutostartCheck && typeof data.config?.autoStart === "boolean") {
      fipsAutostartCheck.checked = data.config.autoStart;
    }
    if (
      Array.isArray(data.config?.uplinks) &&
      !fipsUplinksListEl?.contains(document.activeElement)
    ) {
      uplinksDraft = data.config.uplinks.map((u) => ({
        npub: u.npub ?? "",
        address: u.address ?? "",
        transport: u.transport === "tcp" ? "tcp" : "udp",
        ...(u.label ? { label: u.label } : {}),
      }));
      renderUplinkRows();
    }

    const logLines = (
      (data.logs?.length ? data.logs : t?.recentEvents) ?? []
    )
      .map(formatFipsLogEntry)
      .filter(Boolean);
    setText(
      fipsLogsEl,
      logLines.length ? logLines.join("\n") : "No logs captured yet.",
    );
  }

  async function refreshFips() {
    try {
      const data = await apiJson<FipsStatusResponse>("/admin/fips");
      applyFipsView(data);
    } catch (err) {
      setText(fipsHeadlineEl, `Could not read FIPS status: ${String(err)}`);
    }
  }

  async function fipsLifecycle(action: "start" | "stop" | "restart") {
    setText(fipsActionStatusEl, `Sending ${action} command…`);
    try {
      const data = await apiPost<FipsStatusResponse>(`/admin/fips/${action}`, {});
      applyFipsView(data);
      setText(fipsActionStatusEl, `FIPS ${action} completed.`);
      reportHostNotice(`Native FIPS ${action} completed.`, "FIPS");
      options.onDeliveryUpdated?.();
    } catch (err) {
      setText(fipsActionStatusEl, String(err));
      reportHostError(err, `FIPS ${action}`);
    }
  }

  fipsStartBtn?.addEventListener("click", () => void fipsLifecycle("start"));
  fipsStopBtn?.addEventListener("click", () => void fipsLifecycle("stop"));
  fipsRestartBtn?.addEventListener("click", () => void fipsLifecycle("restart"));

  fipsAddUplinkBtn?.addEventListener("click", () => {
    uplinksDraft.push({ npub: "", transport: "udp", address: "" });
    renderUplinkRows();
  });

  fipsUplinksForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const cleaned = uplinksDraft.filter((u) => u.npub && u.address);
    setText(fipsActionStatusEl, "Saving uplinks…");
    try {
      const data = await apiPost<FipsStatusResponse>("/admin/fips/config", {
        uplinks: cleaned,
        autoStart: Boolean(fipsAutostartCheck?.checked),
      });
      applyFipsView(data);
      setText(fipsActionStatusEl, "Uplinks saved.");
      reportHostNotice("FIPS uplinks saved.", "FIPS");
    } catch (err) {
      setText(fipsActionStatusEl, String(err));
      reportHostError(err, "Save uplinks");
    }
  });

  fipsProbeBtn?.addEventListener("click", async () => {
    fipsProbeBtn.disabled = true;
    setText(fipsActionStatusEl, "Probing native FIPS reachability & v4 blocks…");
    try {
      const res = await apiPost<FipsProbeResponse>("/admin/fips/probe", {});
      if (fipsProbeResultsEl) {
        fipsProbeResultsEl.hidden = false;
        fipsProbeResultsEl.replaceChildren();
        for (const check of res.checks ?? []) {
          const row = createEl("div", undefined, "hc-check-row");
          row.dataset.ok = String(check.ok);
          const left = createEl("div", undefined, "hc-stack-sm");
          left.style.gap = "2px";
          left.append(
            createEl("strong", `${check.ok ? "✓" : "✗"} ${check.label}`),
            createEl("span", check.detail, "hc-muted hc-text-sm"),
          );
          const right = createEl(
            "span",
            typeof check.latencyMs === "number"
              ? `${Math.round(check.latencyMs)} ms`
              : check.ok
                ? "PASS"
                : "FAIL",
            check.ok ? "hc-pill hc-pill-ok" : "hc-pill hc-pill-danger",
          );
          row.append(left, right);
          fipsProbeResultsEl.append(row);
        }
      }
      setText(
        fipsActionStatusEl,
        res.ok
          ? "All FIPS reachability checks passed."
          : "One or more FIPS checks failed — inspect details below.",
      );
    } catch (err) {
      setText(fipsActionStatusEl, String(err));
      reportHostError(err, "FIPS probe");
    } finally {
      fipsProbeBtn.disabled = false;
    }
  });

  // =========================================================================
  // 3. HTTPS Delivery & Live Self-Test
  // =========================================================================
  const httpsForm = document.getElementById(
    "srv-https-form",
  ) as HTMLFormElement | null;
  const httpsEnabledCheck = document.getElementById(
    "srv-https-enabled",
  ) as HTMLInputElement | null;
  const httpsUrlInput = document.getElementById(
    "srv-https-url",
  ) as HTMLInputElement | null;
  const httpsExposureSel = document.getElementById(
    "srv-https-default-exposure",
  ) as HTMLSelectElement | null;
  const httpsTestBtn = document.getElementById(
    "srv-https-test",
  ) as HTMLButtonElement | null;
  const httpsOpenLiveLink = document.getElementById(
    "srv-https-open-live",
  ) as HTMLAnchorElement | null;
  const httpsStatusEl = document.getElementById("srv-https-status");
  const httpsResultsEl = document.getElementById("srv-https-test-results");
  const caddyfileCodeEl = document.getElementById("srv-caddyfile-code");
  const copyCaddyBtn = document.getElementById("srv-copy-caddyfile");

  function renderHttpsTestResults(test: HttpsTestResponse | null | undefined) {
    if (!httpsResultsEl) return;
    if (!test || !test.checks?.length) {
      httpsResultsEl.hidden = true;
      return;
    }
    httpsResultsEl.hidden = false;
    httpsResultsEl.replaceChildren();
    for (const check of test.checks) {
      const row = createEl("div", undefined, "hc-check-row");
      row.dataset.ok = String(check.ok);
      const left = createEl("div", undefined, "hc-stack-sm");
      left.style.gap = "2px";
      left.append(
        createEl("strong", `${check.ok ? "✓" : "✗"} ${check.label}`),
        createEl("span", check.detail, "hc-text-sm"),
      );
      if (!check.ok && check.hint) {
        left.append(createEl("small", `Remediation: ${check.hint}`, "hc-muted"));
      }
      const meta = [
        check.status ? `HTTP ${check.status}` : null,
        typeof check.latencyMs === "number"
          ? `${Math.round(check.latencyMs)} ms`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");
      row.append(
        left,
        createEl(
          "span",
          meta || (check.ok ? "PASS" : "FAIL"),
          check.ok ? "hc-pill hc-pill-ok" : "hc-pill hc-pill-danger",
        ),
      );
      httpsResultsEl.append(row);
    }
  }

  function applyHttpsView(data: HttpsConfigResponse) {
    if (httpsEnabledCheck) httpsEnabledCheck.checked = Boolean(data.config?.enabled);
    if (httpsUrlInput && document.activeElement !== httpsUrlInput) {
      httpsUrlInput.value = data.config?.publicUrl ?? "";
    }
    if (httpsExposureSel && data.config?.defaultExposure) {
      httpsExposureSel.value = data.config.defaultExposure;
    }
    latestCaddyfile = data.caddyfile ?? "";
    setText(
      caddyfileCodeEl,
      latestCaddyfile || "Enter a public HTTPS URL above to generate a Caddyfile snippet.",
    );
    const liveUrl = safeHttpUrl(data.effectivePublicUrl || data.config?.publicUrl);
    if (httpsOpenLiveLink) {
      httpsOpenLiveLink.href = liveUrl ?? "/";
    }
    if (data.lastTest) renderHttpsTestResults(data.lastTest);
  }

  async function refreshHttps() {
    try {
      const data = await apiJson<HttpsConfigResponse>("/admin/https");
      applyHttpsView(data);
    } catch (err) {
      setText(httpsStatusEl, String(err));
    }
  }

  httpsForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!options.validation.validateForm(httpsForm)) return;
    setText(httpsStatusEl, "Saving HTTPS settings…");
    try {
      const updated = await apiPost<HttpsConfigResponse>("/admin/https/config", {
        enabled: Boolean(httpsEnabledCheck?.checked),
        publicUrl: httpsUrlInput?.value.trim() ?? "",
        defaultExposure: (httpsExposureSel?.value ?? "fips+https") as MapExposure,
      });
      applyHttpsView(updated);
      setText(httpsStatusEl, "HTTPS settings saved.");
      reportHostNotice("HTTPS delivery settings saved.", "HTTPS");
      options.onDeliveryUpdated?.();
    } catch (err) {
      setText(httpsStatusEl, String(err));
      reportHostError(err, "HTTPS settings");
    }
  });

  httpsTestBtn?.addEventListener("click", async () => {
    httpsTestBtn.disabled = true;
    setText(httpsStatusEl, "Running 4-stage HTTPS delivery self-test…");
    try {
      const url = httpsUrlInput?.value.trim() || undefined;
      const res = await apiPost<HttpsTestResponse>("/admin/https/test", { url });
      renderHttpsTestResults(res);
      setText(
        httpsStatusEl,
        res.ok
          ? `All 4 HTTPS checks passed for ${res.url}.`
          : `Some HTTPS checks failed for ${res.url}. See remediation hints below.`,
      );
    } catch (err) {
      setText(httpsStatusEl, String(err));
      reportHostError(err, "HTTPS self-test");
    } finally {
      httpsTestBtn.disabled = false;
    }
  });

  copyCaddyBtn?.addEventListener("click", async () => {
    if (latestCaddyfile && (await copyToClipboard(latestCaddyfile))) {
      reportHostNotice("Caddyfile snippet copied.", "HTTPS");
    }
  });

  // =========================================================================
  // 4. Monthly Canonical PBF Basecase (kind:30066)
  // =========================================================================
  const canonicalMetaEl = document.getElementById("srv-canonical-meta");
  const canonicalStatusPill = document.getElementById(
    "srv-canonical-status-pill",
  );
  const canonicalRefreshBtn = document.getElementById(
    "srv-canonical-refresh-btn",
  ) as HTMLButtonElement | null;
  const canonicalActiveEl = document.getElementById("srv-canonical-active");
  const canonicalDiscoveredEl = document.getElementById(
    "srv-canonical-discovered-list",
  );
  const canonicalPublishDetails = document.getElementById(
    "srv-canonical-publish-details",
  ) as HTMLDetailsElement | null;
  const canonicalPublishForm = document.getElementById(
    "srv-canonical-publish-form",
  ) as HTMLFormElement | null;
  const canonicalPrefillSel = document.getElementById(
    "srv-canonical-prefill",
  ) as HTMLSelectElement | null;
  const canonicalRevisionInput = document.getElementById(
    "srv-canonical-revision",
  ) as HTMLInputElement | null;
  const canonicalCollectionInput = document.getElementById(
    "srv-canonical-collection",
  ) as HTMLInputElement | null;
  const canonicalPlanetUrlInput = document.getElementById(
    "srv-canonical-planet-url",
  ) as HTMLInputElement | null;
  const canonicalPlanetShaInput = document.getElementById(
    "srv-canonical-planet-sha256",
  ) as HTMLInputElement | null;
  const canonicalSourceLabelInput = document.getElementById(
    "srv-canonical-source-label",
  ) as HTMLInputElement | null;
  const canonicalNotesInput = document.getElementById(
    "srv-canonical-notes",
  ) as HTMLInputElement | null;
  const canonicalIncludeOceanCheck = document.getElementById(
    "srv-canonical-include-ocean",
  ) as HTMLInputElement | null;
  const canonicalOceanLabelEl = document.getElementById(
    "srv-canonical-ocean-label",
  );
  const canonicalPublishSubmit = document.getElementById(
    "srv-canonical-publish-submit",
  ) as HTMLButtonElement | null;
  const canonicalPublishStatus = document.getElementById(
    "srv-canonical-publish-status",
  );

  let localCachedSources: CachedSourceSummary[] = [];
  let localOceanSource: PreparationsPayload["oceanSource"] = null;
  let localSourcesLoaded = false;
  let selectedPrefillBytes: number | undefined;

  if (canonicalRevisionInput && !canonicalRevisionInput.value.trim()) {
    canonicalRevisionInput.value = currentUtcRevision();
  }

  function applyLocalSourcesToCanonicalForm(sources: LocalSourcesSnapshot) {
    localCachedSources = sources.cachedSources ?? [];
    localOceanSource = sources.oceanSource ?? null;
    localSourcesLoaded = true;

    if (canonicalPrefillSel) {
      const prev = canonicalPrefillSel.value;
      canonicalPrefillSel.replaceChildren();
      canonicalPrefillSel.add(new Option("Manual URL & SHA-256 entry", ""));
      const eligible = [...localCachedSources]
        .filter((s) => Boolean(s.sha256))
        .sort((a, b) => Number(b.kind === "planet") - Number(a.kind === "planet"));
      for (const s of eligible) {
        canonicalPrefillSel.add(
          new Option(
            `${s.name} · ${storageSize(s.bytes)} · ${shortHash(s.sha256!, 8, 6)}`,
            s.id,
          ),
        );
      }
      if ([...canonicalPrefillSel.options].some((o) => o.value === prev)) {
        canonicalPrefillSel.value = prev;
      }
    }

    if (canonicalIncludeOceanCheck && canonicalOceanLabelEl) {
      const hasOcean = Boolean(localOceanSource?.url && localOceanSource?.sha256);
      canonicalIncludeOceanCheck.disabled = !hasOcean;
      if (!hasOcean) {
        canonicalIncludeOceanCheck.checked = false;
        setText(
          canonicalOceanLabelEl,
          "Include cached ocean polygons zip (ATLAS_OCEAN_SOURCE not configured)",
        );
      } else {
        const sizePart =
          typeof localOceanSource?.bytes === "number" && localOceanSource.bytes > 0
            ? ` · ${storageSize(localOceanSource.bytes)}`
            : "";
        setText(
          canonicalOceanLabelEl,
          `Include cached ocean polygons zip (SHA-256 ${shortHash(localOceanSource!.sha256, 10, 6)}${sizePart})`,
        );
      }
    }
  }

  async function ensureLocalSourcesForCanonicalForm() {
    if (localSourcesLoaded) return;
    const cached = getLocalSources();
    if (cached) {
      applyLocalSourcesToCanonicalForm(cached);
      return;
    }
    try {
      const prep = await apiJson<PreparationsPayload>("/admin/preparations");
      applyLocalSourcesToCanonicalForm({
        cachedSources: prep.cachedSources ?? [],
        oceanSource: prep.oceanSource ?? null,
      });
    } catch {
      // Non-fatal if preparations endpoint is unavailable
    }
  }

  function renderSafeUrlNode(rawUrl: string): HTMLElement {
    const safe = safeHttpUrl(rawUrl);
    if (safe) {
      const link = createEl("a", safe);
      link.href = safe;
      link.target = "_blank";
      link.rel = "noopener";
      return link;
    }
    return createEl("code", rawUrl, "hc-code-inline");
  }

  function renderActiveCanonicalAnnouncement(
    data: CanonicalSnapshotAdminResponse | null,
  ) {
    if (!canonicalActiveEl) return;
    canonicalActiveEl.replaceChildren();
    const active = data?.active ?? null;
    canonicalActiveEl.dataset.pinned = String(Boolean(active));

    if (canonicalStatusPill) {
      if (!active) {
        canonicalStatusPill.className = "hc-pill";
        setText(canonicalStatusPill, "Unpinned");
      } else if (data?.canonicalCached) {
        canonicalStatusPill.className = "hc-pill hc-pill-ok";
        setText(
          canonicalStatusPill,
          `Pinned · ${active.content.revision} (cached)`,
        );
      } else {
        canonicalStatusPill.className = "hc-pill hc-pill-warn";
        setText(
          canonicalStatusPill,
          `Pinned · ${active.content.revision} (not cached)`,
        );
      }
    }

    if (!active) {
      canonicalActiveEl.append(
        createEl(
          "p",
          "No monthly canonical PBF is pinned yet. Pin a discovered kind:30066 announcement below or publish a new monthly basecase.",
          "hc-muted hc-text-sm",
        ),
      );
      return;
    }

    const head = createEl("div", undefined, "hc-card-head");
    const leftGroup = createEl("div", undefined, "hc-row");
    leftGroup.append(
      createEl(
        "span",
        `Active · ${active.content.revision}`,
        data?.canonicalCached ? "hc-pill hc-pill-ok" : "hc-pill hc-pill-warn",
      ),
      createEl(
        "span",
        data?.canonicalCached ? "Cached locally" : "Not cached locally",
        data?.canonicalCached ? "hc-pill hc-pill-ok" : "hc-pill hc-pill-warn",
      ),
      createEl("code", active.dTag),
    );

    const unpinBtn = createEl(
      "button",
      "Unpin",
      "hc-btn hc-btn-secondary hc-btn-sm",
    );
    unpinBtn.id = "srv-canonical-unpin-btn";
    unpinBtn.type = "button";
    unpinBtn.onclick = async () => {
      unpinBtn.disabled = true;
      try {
        await pinCanonicalSnapshot({ unpin: true });
        reportHostNotice("Unpinned monthly canonical basecase.", "Canonical Basecase");
      } catch (err) {
        reportHostError(err, "Unpin basecase");
        unpinBtn.disabled = false;
      }
    };

    head.append(leftGroup, unpinBtn);
    canonicalActiveEl.append(head);

    const dl = createEl("dl", undefined, "hc-canonical-meta-grid");

    const urlItem = createEl("div");
    urlItem.append(createEl("dt", "Planet PBF URL"));
    const urlDd = createEl("dd");
    urlDd.append(renderSafeUrlNode(active.content.planet.url));
    if (
      typeof active.content.planet.bytes === "number" &&
      active.content.planet.bytes > 0
    ) {
      urlDd.append(
        createEl(
          "span",
          ` · ${storageSize(active.content.planet.bytes)}`,
          "hc-muted",
        ),
      );
    }
    urlItem.append(urlDd);

    const shaItem = createEl("div");
    shaItem.append(createEl("dt", "Planet SHA-256"));
    const shaDd = createEl("dd");
    const shaCode = createEl(
      "code",
      shortHash(active.content.planet.sha256, 12, 10),
      "hc-code-inline",
    );
    shaCode.title = active.content.planet.sha256;
    shaDd.append(shaCode);
    shaItem.append(shaDd);

    const pubItem = createEl("div");
    pubItem.append(createEl("dt", "Publisher (npub)"));
    const pubDd = createEl("dd");
    const pubCode = createEl("code", truncateNpub(active.npub), "hc-code-inline");
    pubCode.title = active.npub;
    pubDd.append(pubCode);
    pubItem.append(pubDd);

    dl.append(urlItem, shaItem, pubItem);

    if (active.content.ocean) {
      const oceanItem = createEl("div");
      oceanItem.append(createEl("dt", "Ocean Basecase"));
      const oceanDd = createEl("dd");
      const oceanSha = createEl(
        "code",
        shortHash(active.content.ocean.sha256, 10, 8),
        "hc-code-inline",
      );
      oceanSha.title = active.content.ocean.sha256;
      oceanDd.append(renderSafeUrlNode(active.content.ocean.url), " · ", oceanSha);
      oceanItem.append(oceanDd);
      dl.append(oceanItem);
    }

    canonicalActiveEl.append(dl);

    if (active.content.notes) {
      canonicalActiveEl.append(
        createEl("p", active.content.notes, "hc-muted hc-text-sm"),
      );
    }
  }

  function renderDiscoveredCanonicalAnnouncements(
    data: CanonicalSnapshotAdminResponse | null,
  ) {
    if (!canonicalDiscoveredEl) return;
    canonicalDiscoveredEl.replaceChildren();
    const discovered: VerifiedSnapshotAnnouncement[] = data?.discovered ?? [];
    const activeEventId = data?.active?.eventId ?? null;

    if (!discovered.length) {
      canonicalDiscoveredEl.append(
        createEl(
          "p",
          "No kind:30066 announcements discovered from configured Nostr relays yet.",
          "hc-muted hc-text-sm",
        ),
      );
      return;
    }

    for (const ann of discovered) {
      const isPinned = activeEventId === ann.eventId;
      const card = createEl("article", undefined, "hc-announcement-card");
      card.dataset.eventId = ann.eventId;

      const head = createEl("div", undefined, "hc-card-head");
      const titleGroup = createEl("div", undefined, "hc-row");
      titleGroup.append(
        createEl("span", "kind:30066", "hc-pill hc-pill-accent"),
        createEl("strong", ann.content.revision),
        createEl("code", ann.content.collection),
      );
      if (isPinned) {
        titleGroup.append(createEl("span", "Pinned", "hc-pill hc-pill-ok"));
      }

      const rightGroup = createEl("div", undefined, "hc-row");
      if (!isPinned) {
        const pinBtn = createEl(
          "button",
          "Pin as Basecase",
          "hc-btn hc-btn-primary hc-btn-sm",
        );
        pinBtn.type = "button";
        pinBtn.dataset.action = "pin-basecase";
        pinBtn.dataset.eventId = ann.eventId;
        pinBtn.onclick = async () => {
          pinBtn.disabled = true;
          try {
            await pinCanonicalSnapshot({ eventId: ann.eventId });
            reportHostNotice(
              `Pinned ${ann.content.revision} as active monthly basecase.`,
              "Canonical Basecase",
            );
          } catch (err) {
            reportHostError(err, "Pin basecase");
            pinBtn.disabled = false;
          }
        };
        rightGroup.append(pinBtn);
      }

      head.append(titleGroup, rightGroup);

      const urlLine = createEl("p", undefined, "hc-muted hc-text-sm");
      urlLine.append("Planet: ", renderSafeUrlNode(ann.content.planet.url));
      if (
        typeof ann.content.planet.bytes === "number" &&
        ann.content.planet.bytes > 0
      ) {
        urlLine.append(` · ${storageSize(ann.content.planet.bytes)}`);
      }

      const metaLine = createEl("p", undefined, "hc-muted hc-text-sm");
      const shaEl = createEl(
        "code",
        shortHash(ann.content.planet.sha256, 12, 10),
        "hc-code-inline",
      );
      shaEl.title = ann.content.planet.sha256;
      const npubEl = createEl("code", truncateNpub(ann.npub), "hc-code-inline");
      npubEl.title = ann.npub;
      metaLine.append("SHA-256 ", shaEl, " · Publisher ", npubEl);

      card.append(head, urlLine, metaLine);
      if (ann.content.notes) {
        card.append(createEl("p", ann.content.notes, "hc-muted hc-text-sm"));
      }
      canonicalDiscoveredEl.append(card);
    }
  }

  function applyCanonicalView(data: CanonicalSnapshotAdminResponse | null) {
    const discCount = data?.discovered?.length ?? 0;
    const activeRev = data?.active?.content.revision;
    setText(
      canonicalMetaEl,
      activeRev
        ? `Active basecase ${activeRev} (${data?.canonicalCached ? "cached locally" : "not cached locally"}) · ${discCount} discovered ${discCount === 1 ? "announcement" : "announcements"} on Nostr relays.`
        : `No active monthly pin · ${discCount} discovered kind:30066 ${discCount === 1 ? "announcement" : "announcements"} on Nostr relays.`,
    );
    renderActiveCanonicalAnnouncement(data);
    renderDiscoveredCanonicalAnnouncements(data);
  }

  async function refreshCanonicalSnapshot(
    options: boolean | { force?: boolean; refresh?: boolean } = false,
  ) {
    const opts = typeof options === "boolean" ? { force: options } : options;
    try {
      const [data] = await Promise.all([
        fetchCanonicalSnapshot(opts),
        ensureLocalSourcesForCanonicalForm(),
      ]);
      applyCanonicalView(data);
    } catch (err) {
      setText(canonicalMetaEl, String(err));
    }
  }

  canonicalRefreshBtn?.addEventListener("click", () => {
    void refreshCanonicalSnapshot({ force: true, refresh: true });
  });

  canonicalPublishDetails?.addEventListener("toggle", () => {
    if (canonicalPublishDetails.open) {
      void ensureLocalSourcesForCanonicalForm();
    }
  });

  canonicalPrefillSel?.addEventListener("change", () => {
    const id = canonicalPrefillSel.value;
    if (!id) {
      selectedPrefillBytes = undefined;
      return;
    }
    const found = localCachedSources.find((s) => s.id === id);
    if (!found) return;
    selectedPrefillBytes = found.bytes > 0 ? found.bytes : undefined;
    if (canonicalPlanetUrlInput) {
      canonicalPlanetUrlInput.value = found.url ?? "";
      options.validation.syncControl(canonicalPlanetUrlInput, false);
    }
    if (canonicalPlanetShaInput) {
      canonicalPlanetShaInput.value = found.sha256 ?? "";
      options.validation.syncControl(canonicalPlanetShaInput, false);
    }
    if (canonicalSourceLabelInput) {
      canonicalSourceLabelInput.value = found.name ?? "";
    }
    if (canonicalRevisionInput && !canonicalRevisionInput.value.trim()) {
      canonicalRevisionInput.value = currentUtcRevision();
    }
  });

  canonicalPlanetUrlInput?.addEventListener("input", () => {
    selectedPrefillBytes = undefined;
  });
  canonicalPlanetShaInput?.addEventListener("input", () => {
    selectedPrefillBytes = undefined;
  });

  canonicalPublishForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!options.validation.validateForm(canonicalPublishForm)) return;
    const revision = canonicalRevisionInput?.value.trim() ?? "";
    const collection = canonicalCollectionInput?.value.trim() || undefined;
    const rawUrl = canonicalPlanetUrlInput?.value.trim() ?? "";
    const safeUrl = safeHttpUrl(rawUrl);
    const sha256 = (canonicalPlanetShaInput?.value.trim() ?? "").toLowerCase();
    const sourceLabel = canonicalSourceLabelInput?.value.trim() || undefined;
    const notes = canonicalNotesInput?.value.trim() || undefined;

    if (!/^\d{4}-\d{2}(-\d{2})?$/.test(revision)) {
      setText(
        canonicalPublishStatus,
        "Enter a revision in YYYY-MM or YYYY-MM-DD format.",
      );
      return;
    }
    if (!safeUrl) {
      setText(
        canonicalPublishStatus,
        "Enter a valid https:// or http:// Planet PBF URL.",
      );
      return;
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      setText(
        canonicalPublishStatus,
        "Enter a valid 64-character hexadecimal SHA-256 digest.",
      );
      return;
    }

    const payload: PublishCanonicalSnapshotRequest = {
      ...(collection ? { collection } : {}),
      revision,
      planet: {
        url: safeUrl,
        sha256,
        ...(selectedPrefillBytes ? { bytes: selectedPrefillBytes } : {}),
        ...(sourceLabel ? { sourceLabel } : {}),
      },
      ...(canonicalIncludeOceanCheck?.checked &&
      localOceanSource?.url &&
      localOceanSource?.sha256
        ? {
            ocean: {
              url: localOceanSource.url,
              sha256: localOceanSource.sha256,
              ...(typeof localOceanSource.bytes === "number"
                ? { bytes: localOceanSource.bytes }
                : {}),
            },
          }
        : {}),
      ...(notes ? { notes } : {}),
      pinAsActive: true,
    };

    if (canonicalPublishSubmit) canonicalPublishSubmit.disabled = true;
    setText(
      canonicalPublishStatus,
      "Signing kind:30066 announcement and publishing to relays…",
    );
    try {
      const res = await publishCanonicalSnapshot(payload);
      const okCount = res.relays?.published?.length ?? 0;
      const failCount = res.relays?.failed?.length ?? 0;
      const msg = `Published & pinned ${res.announcement.content.revision} (${okCount} ${okCount === 1 ? "relay" : "relays"} OK${failCount ? `, ${failCount} failed` : ""}).`;
      setText(canonicalPublishStatus, msg);
      reportHostNotice(msg, "Canonical Basecase");
      void refreshAnnouncements();
    } catch (err) {
      setText(canonicalPublishStatus, String(err));
      reportHostError(err, "Publish Monthly Basecase");
    } finally {
      if (canonicalPublishSubmit) canonicalPublishSubmit.disabled = false;
    }
  });

  onCanonicalSnapshotChange((data) => {
    applyCanonicalView(data);
  });

  onLocalSourcesChange((sources) => {
    applyLocalSourcesToCanonicalForm(sources);
  });

  const existingCanonical = getCanonicalSnapshotCache();
  if (existingCanonical) {
    applyCanonicalView(existingCanonical);
  }
  const existingLocalSources = getLocalSources();
  if (existingLocalSources) {
    applyLocalSourcesToCanonicalForm(existingLocalSources);
  }

  // =========================================================================
  // 5. Signed Announcement Inspector & Nostr Discovery Relays
  // =========================================================================
  const annMetaEl = document.getElementById("srv-announcements-meta");
  const annListEl = document.getElementById("srv-announcements-list");
  const republishAllBtn = document.getElementById(
    "srv-republish-all-btn",
  ) as HTMLButtonElement | null;
  const publishManifestBtn = document.getElementById(
    "srv-publish-manifest-btn",
  ) as HTMLButtonElement | null;
  const relaysForm = document.getElementById(
    "srv-relays-form",
  ) as HTMLFormElement | null;
  const relaysInput = document.getElementById(
    "srv-relays-input",
  ) as HTMLTextAreaElement | null;
  const relaysErrorTextEl = document.getElementById("srv-relays-error-text");
  const relaysRepublishCheck = document.getElementById(
    "srv-relays-republish",
  ) as HTMLInputElement | null;
  const relaysSaveBtn = document.getElementById(
    "srv-relays-save",
  ) as HTMLButtonElement | null;
  const relaysStatusEl = document.getElementById("srv-relays-status");
  let relaysDirty = false;

  function parseRelayLines(raw: string): { relays: string[]; error: string | null } {
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const relays: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      let parsed: URL;
      try {
        parsed = new URL(line);
      } catch {
        return {
          relays: [],
          error: `Line ${i + 1} ("${line}") is not a valid URL. Enter a full wss:// or ws:// relay address.`,
        };
      }
      if (
        (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") ||
        parsed.username ||
        parsed.password ||
        parsed.hash
      ) {
        return {
          relays: [],
          error: `Line ${i + 1} ("${line}") must start with wss:// or ws:// without credentials or #fragment.`,
        };
      }
      if (!seen.has(parsed.href)) {
        seen.add(parsed.href);
        relays.push(parsed.href);
      }
    }
    if (relays.length > 8) {
      return {
        relays: [],
        error: `Enter at most 8 unique discovery relays (currently ${relays.length}).`,
      };
    }
    return { relays, error: null };
  }

  function validateRelaysInput(): string[] | null {
    if (!relaysInput) return null;
    const { relays, error } = parseRelayLines(relaysInput.value);
    if (error) {
      relaysInput.setCustomValidity(error);
      setText(relaysErrorTextEl, error);
      return null;
    }
    relaysInput.setCustomValidity("");
    setText(
      relaysErrorTextEl,
      "Enter up to 8 valid wss:// or ws:// relay URLs (one per line).",
    );
    return relays;
  }

  relaysInput?.addEventListener("input", () => {
    relaysDirty = true;
    validateRelaysInput();
    options.validation.syncControl(relaysInput, false);
  });

  relaysInput?.addEventListener("blur", () => {
    validateRelaysInput();
    options.validation.syncControl(relaysInput, true);
  });

  relaysForm
    ?.querySelectorAll<HTMLButtonElement>("[data-relay-preset]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!relaysInput) return;
        const preset = btn.dataset.relayPreset?.trim();
        if (!preset) return;
        const currentLines = relaysInput.value
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const normalized = new Set(
          currentLines.map((l) => {
            try {
              return new URL(l).href;
            } catch {
              return l;
            }
          }),
        );
        if (normalized.has(preset)) {
          setText(relaysStatusEl, `${preset.replace(/^wss?:\/\//, "")} is already listed.`);
          return;
        }
        relaysInput.value = [...currentLines, preset].join("\n");
        relaysDirty = true;
        validateRelaysInput();
        options.validation.syncControl(relaysInput, false);
        setText(relaysStatusEl, `Added ${preset.replace(/^wss?:\/\//, "")} — click Save Relays to apply.`);
      });
    });

  function renderAnnouncementsData(data: AnnouncementsResponse) {
    if (
      relaysInput &&
      !relaysDirty &&
      document.activeElement !== relaysInput
    ) {
      relaysInput.value = (data.relays ?? []).join("\n");
      validateRelaysInput();
    }
    if (!annListEl) return;
    const all: AnnouncementRecord[] = [
      ...(data.kind0 ? [data.kind0] : []),
      ...(data.canonicalSnapshots ?? []),
      ...(data.rootManifests ?? []),
      ...(data.maps ?? []),
    ];
    setText(
      annMetaEl,
      `${all.length} signed ${all.length === 1 ? "event" : "events"} · ${data.relays?.length ?? 0} configured relays${data.lastPublishedAt ? ` · last published ${new Date(data.lastPublishedAt).toLocaleString()}` : ""}`,
    );
    annListEl.replaceChildren();
    if (!all.length) {
      annListEl.append(
        createEl(
          "p",
          "No signed Nostr announcements yet. Save your Server Profile or publish a map to generate signed events.",
          "hc-muted hc-text-sm",
        ),
      );
      return;
    }
    for (const rec of all) {
      annListEl.append(renderAnnouncementCard(rec));
    }
  }

  function renderAnnouncementCard(rec: AnnouncementRecord): HTMLElement {
    const card = createEl("article", undefined, "hc-announcement-card");
    const head = createEl("div", undefined, "hc-card-head");
    const titleGroup = createEl("div", undefined, "hc-row");
    titleGroup.append(
      createEl("span", `kind:${rec.kind}`, "hc-pill hc-pill-accent"),
      createEl("strong", rec.title),
    );
    if (rec.dTag) titleGroup.append(createEl("code", rec.dTag));
    const rightBadges = createEl("div", undefined, "hc-row");
    const exp = formatExpiryCountdown(rec.expiresAt);
    if (exp) {
      rightBadges.append(
        createEl(
          "span",
          exp,
          exp === "Expired" ? "hc-pill hc-pill-danger" : "hc-pill",
        ),
      );
    }
    head.append(titleGroup, rightBadges);

    const summary = createEl("p", rec.summary, "hc-muted hc-text-sm");
    const meta = createEl(
      "p",
      `Event ${shortHash(rec.id, 10, 6)} · Signed ${new Date((rec.createdAt > 1e12 ? rec.createdAt : rec.createdAt * 1000)).toLocaleString()}`,
      "hc-muted hc-text-sm",
    );

    const relayRow = createEl("div", undefined, "hc-row");
    for (const rs of rec.relayStatuses ?? []) {
      const host = rs.relay.replace(/^wss?:\/\//, "");
      const cls =
        rs.status === "ok"
          ? "hc-pill hc-pill-ok"
          : rs.status === "error"
            ? "hc-pill hc-pill-danger"
            : "hc-pill hc-pill-warn";
      const badge = createEl(
        "span",
        `${rs.status === "ok" ? "✓" : rs.status === "error" ? "✗" : "…"} ${host}`,
        cls,
      );
      if (rs.error) badge.title = rs.error;
      relayRow.append(badge);
    }

    card.append(head, summary, meta);
    if (relayRow.childElementCount) card.append(relayRow);

    if (rec.event) {
      const rawJson = JSON.stringify(rec.event, null, 2);
      const details = createEl("details", undefined, "hc-details");
      details.append(createEl("summary", "Raw signed Nostr JSON"));
      const body = createEl("div", undefined, "hc-details-body hc-stack-sm");
      body.append(createEl("pre", rawJson, "hc-code-block"));
      const copyBtn = createEl(
        "button",
        "Copy JSON",
        "hc-btn hc-btn-secondary hc-btn-sm",
      );
      copyBtn.type = "button";
      copyBtn.onclick = async () => {
        if (await copyToClipboard(rawJson)) {
          reportHostNotice("Signed Nostr JSON copied.", "Announcements");
        }
      };
      body.append(copyBtn);
      details.append(body);
      card.append(details);
    }

    return card;
  }

  async function refreshAnnouncements() {
    void refreshCanonicalSnapshot();
    if (!annListEl) return;
    try {
      const data = await apiJson<AnnouncementsResponse>("/admin/announcements");
      renderAnnouncementsData(data);
    } catch (err) {
      setText(annMetaEl, String(err));
    }
  }

  relaysForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const relays = validateRelaysInput();
    if (!options.validation.validateForm(relaysForm) || relays === null) {
      return;
    }
    const republish = relaysRepublishCheck?.checked ?? true;
    if (relaysSaveBtn) relaysSaveBtn.disabled = true;
    setText(
      relaysStatusEl,
      republish
        ? "Saving relays and republishing signed events…"
        : "Saving discovery relays…",
    );
    try {
      const res = await apiPost<UpdateRelaysResponse>(
        "/admin/announcements/relays",
        { relays, republish },
      );
      relaysDirty = false;
      if (relaysInput) {
        relaysInput.value = (res.relays ?? []).join("\n");
        validateRelaysInput();
        options.validation.syncControl(relaysInput, false);
      }
      if (res.announcements) {
        renderAnnouncementsData(res.announcements);
      } else {
        await refreshAnnouncements();
      }
      void refreshCanonicalSnapshot({ force: true, refresh: true });
      const count = res.relays?.length ?? 0;
      const msg =
        count === 0
          ? "External discovery relays cleared (local host relay only)."
          : `Saved ${count} discovery ${count === 1 ? "relay" : "relays"}${res.republished ? " and republished events" : ""}.`;
      setText(relaysStatusEl, msg);
      reportHostNotice(msg, "Nostr Relays");
    } catch (err) {
      setText(relaysStatusEl, String(err));
      reportHostError(err, "Save Nostr relays");
    } finally {
      if (relaysSaveBtn) relaysSaveBtn.disabled = false;
    }
  });

  republishAllBtn?.addEventListener("click", async () => {
    republishAllBtn.disabled = true;
    try {
      await apiPost("/admin/announcements/republish", {});
      reportHostNotice("Republished kind:0, map offers, and root manifests.", "Announcements");
      await refreshAnnouncements();
    } catch (err) {
      reportHostError(err, "Republish announcements");
    } finally {
      republishAllBtn.disabled = false;
    }
  });

  publishManifestBtn?.addEventListener("click", async () => {
    publishManifestBtn.disabled = true;
    try {
      const now = new Date();
      const revision = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      await apiPost("/admin/fips/root-manifest", {
        collection: "atlas-shards",
        revision,
      });
      reportHostNotice(`Published kind:30065 Root Manifest (${revision}).`, "Announcements");
      await refreshAnnouncements();
    } catch (err) {
      reportHostError(err, "Publish Root Manifest");
    } finally {
      publishManifestBtn.disabled = false;
    }
  });

  // =========================================================================
  // 5. Storage, Scratch Pruning & Workspaces
  // =========================================================================
  const pruneBtn = document.getElementById(
    "srv-prune-scratch-btn",
  ) as HTMLButtonElement | null;
  const autoPruneCheck = document.getElementById(
    "srv-storage-autoprune",
  ) as HTMLInputElement | null;
  const scratchStatusEl = document.getElementById("srv-scratch-status");

  async function refreshStorage() {
    try {
      const data = await apiJson<ScratchStorageResponse>("/admin/storage/scratch");
      if (autoPruneCheck) autoPruneCheck.checked = Boolean(data.autoPruneScratch);
      const total = Math.max(
        1,
        data.disk?.totalBytes ??
          data.mapsBytes + data.scratchBytes + (data.disk?.availableBytes ?? 0),
      );
      const mapsPct = Math.min(100, (100 * (data.mapsBytes ?? 0)) / total);
      const scratchPct = Math.min(
        100 - mapsPct,
        (100 * (data.scratchBytes ?? 0)) / total,
      );
      const segMaps = document.getElementById("srv-disk-seg-maps");
      const segScratch = document.getElementById("srv-disk-seg-scratch");
      if (segMaps) segMaps.style.width = `${mapsPct.toFixed(1)}%`;
      if (segScratch) segScratch.style.width = `${scratchPct.toFixed(1)}%`;

      setText(
        document.getElementById("srv-disk-maps"),
        `${storageSize(data.mapsBytes ?? 0)} (${data.mapsCount ?? 0} maps)`,
      );
      setText(
        document.getElementById("srv-disk-scratch"),
        `${storageSize(data.scratchBytes ?? 0)} (${storageSize(data.prunableBytes ?? 0)} prunable)`,
      );
      setText(
        document.getElementById("srv-disk-free"),
        data.disk ? storageSize(data.disk.availableBytes) : "—",
      );
      if (pruneBtn) {
        pruneBtn.disabled = (data.prunableBytes ?? 0) <= 0;
      }
      setText(
        scratchStatusEl,
        data.activeProtectedBytes > 0
          ? `${storageSize(data.activeProtectedBytes)} in active/queued jobs is protected from pruning.`
          : "All finished build scratch can be pruned safely.",
      );
    } catch (err) {
      setText(scratchStatusEl, String(err));
    }
  }

  pruneBtn?.addEventListener("click", async () => {
    pruneBtn.disabled = true;
    setText(scratchStatusEl, "Pruning finished build scratch…");
    try {
      const res = await apiPost<{ prunedBytes?: number; prunedEntries?: number }>(
        "/admin/storage/prune-scratch",
        { autoPruneScratch: Boolean(autoPruneCheck?.checked) },
      );
      const msg = `Pruned ${storageSize(res.prunedBytes ?? 0)} (${res.prunedEntries ?? 0} entries).`;
      setText(scratchStatusEl, msg);
      reportHostNotice(msg, "Storage");
      await refreshStorage();
    } catch (err) {
      setText(scratchStatusEl, String(err));
      reportHostError(err, "Prune scratch");
    } finally {
      pruneBtn.disabled = false;
    }
  });

  autoPruneCheck?.addEventListener("change", async () => {
    try {
      await apiPost("/admin/storage/prune-scratch", {
        autoPruneScratch: autoPruneCheck.checked,
        prune: false,
      });
      reportHostNotice(
        `Auto-prune scratch ${autoPruneCheck.checked ? "enabled" : "disabled"}.`,
        "Storage",
      );
    } catch (err) {
      reportHostError(err, "Storage preference");
    }
  });

  // External / NAS workspace configuration
  const wsForm = document.getElementById(
    "srv-workspace-form",
  ) as HTMLFormElement | null;
  const wsExtra = document.getElementById("srv-work-extra");
  const wsPathInput = document.getElementById(
    "srv-work-path",
  ) as HTMLInputElement | null;
  const wsLabelInput = document.getElementById(
    "srv-work-label",
  ) as HTMLInputElement | null;
  const wsCandidates = document.getElementById("srv-work-candidates");
  const wsTestBtn = document.getElementById("srv-work-test");
  const wsStatusEl = document.getElementById("srv-work-status");

  const currentWsPolicy = () =>
    document.querySelector<HTMLInputElement>(
      'input[name="srv-work-policy"]:checked',
    )?.value ?? "map-disk";

  const syncWsExtra = () => {
    if (wsExtra) wsExtra.hidden = currentWsPolicy() === "map-disk";
  };

  wsForm
    ?.querySelectorAll<HTMLInputElement>('input[name="srv-work-policy"]')
    .forEach((r) => r.addEventListener("change", syncWsExtra));

  async function refreshWorkStorage() {
    try {
      const data = await apiJson<any>("/admin/preparations/work-storage");
      const radio = document.querySelector<HTMLInputElement>(
        `input[name="srv-work-policy"][value="${data.settings?.policy ?? "map-disk"}"]`,
      );
      if (radio) radio.checked = true;
      if (wsPathInput) wsPathInput.value = data.settings?.location?.root ?? "";
      if (wsLabelInput) wsLabelInput.value = data.settings?.location?.label ?? "";
      syncWsExtra();
      if (wsCandidates) {
        wsCandidates.replaceChildren();
        for (const c of data.candidates ?? []) {
          const btn = createEl(
            "button",
            `${c.label} (${storageSize(c.availableBytes)} free)`,
            "hc-chip",
          );
          btn.type = "button";
          btn.onclick = () => {
            if (wsPathInput) wsPathInput.value = c.path;
            if (wsLabelInput) wsLabelInput.value = c.label;
          };
          wsCandidates.append(btn);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  wsTestBtn?.addEventListener("click", async () => {
    setText(wsStatusEl, "Testing folder permissions…");
    try {
      const d = await apiPost<any>("/admin/preparations/work-storage/test", {
        path: wsPathInput?.value.trim() ?? "",
        label: wsLabelInput?.value.trim() ?? "",
      });
      setText(
        wsStatusEl,
        `Writable · ${storageSize(d.availableBytes)} free (${d.kind}).`,
      );
    } catch (err) {
      setText(wsStatusEl, String(err));
      reportHostError(err, "Test workspace");
    }
  });

  wsForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const policy = currentWsPolicy();
    setText(wsStatusEl, "Saving workspace policy…");
    try {
      await apiPost("/admin/preparations/work-storage", {
        policy,
        path: policy === "map-disk" ? undefined : wsPathInput?.value.trim(),
        label: wsLabelInput?.value.trim() || undefined,
      });
      setText(wsStatusEl, "Workspace settings saved.");
      reportHostNotice("Build workspace saved.", "Storage");
    } catch (err) {
      setText(wsStatusEl, String(err));
      reportHostError(err, "Save workspace");
    }
  });

  // Operations toggle drawer (lazy-loaded on expand)
  const opsDetails = document
    .getElementById("srv-ops-list")
    ?.closest("details");
  opsDetails?.addEventListener("toggle", () => {
    if (opsDetails.open && !opsLoaded) {
      opsLoaded = true;
      void refreshOperations();
    }
  });

  async function refreshOperations() {
    const listEl = document.getElementById("srv-ops-list");
    const summaryEl = document.getElementById("srv-ops-summary");
    if (!listEl) return;
    try {
      const data = await apiJson<{ plugins?: CatalogEntry[] }>("/admin/operations");
      const plugins = data.plugins ?? [];
      setText(
        summaryEl,
        `${plugins.filter((p) => p.enabled).length} of ${plugins.length} operations enabled for HTTP & ContextVM.`,
      );
      listEl.replaceChildren();
      for (const p of plugins) {
        const row = createEl("label", undefined, "hc-check");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = p.enabled;
        cb.onchange = async () => {
          cb.disabled = true;
          try {
            await apiPost("/admin/operations", {
              id: p.id,
              implementation: p.implementation,
              enabled: cb.checked,
            });
          } catch (err) {
            cb.checked = !cb.checked;
            reportHostError(err, "Operations");
          } finally {
            cb.disabled = false;
          }
        };
        const textWrap = createEl("span");
        textWrap.append(
          createEl("strong", p.title),
          createEl("small", p.description),
        );
        row.append(cb, textWrap);
        listEl.append(row);
      }
    } catch (err) {
      setText(summaryEl, String(err));
    }
  }

  async function refreshAll() {
    await Promise.allSettled([
      refreshIdentity(),
      refreshFips(),
      refreshHttps(),
      refreshCanonicalSnapshot(true),
      refreshAnnouncements(),
      refreshStorage(),
      refreshWorkStorage(),
    ]);
  }

  return {
    refreshAll,
    refreshIdentity,
    refreshFips,
    refreshHttps,
    refreshCanonicalSnapshot,
    refreshAnnouncements,
    refreshStorage,
  };
}
