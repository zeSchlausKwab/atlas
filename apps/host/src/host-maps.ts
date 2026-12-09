import type { Manifest } from "../../../packages/format/src/index";
import type { PreparationJob } from "../../server/preparations";
import {
  apiJson,
  apiPost,
  copyToClipboard,
  createEl,
  fetchCanonicalSnapshot,
  getCanonicalSnapshotCache,
  onCanonicalSnapshotChange,
  type CanonicalCompatibilityReport,
  type MapExposure,
} from "./host-api";
import { openAmendment } from "./host-amend";
import { storageSize } from "./host-budget";
import { capabilityPanel } from "./host-capabilities";
import { patchKeyedList, setText } from "./host-dom";
import { openRasterAmendment } from "./host-raster-amend";
import {
  openActivityDrawer,
  switchTab,
  type DrawerHandle,
} from "./host-shell";
import { storageRequest } from "./host-storage";
import { reportHostError, reportHostNotice } from "./host-toast";
import {
  formatArchiveBadge,
  formatTilePackBadge,
  formatValidityBadge,
  shortHash,
} from "./host-v4-helpers";

interface MapPolicyRecord {
  exposure?: MapExposure;
  visibility?: "public" | "private";
  allowedPubkeys?: string[];
  tokens?: Array<{
    id: string;
    label: string;
    createdAt: string;
    expiresAt?: string;
    revoked?: boolean;
  }>;
}

export interface MapsControllerState {
  jobs: PreparationJob[];
  cachedSources: Array<{ name: string; sha256?: string }>;
  policies: Map<string, MapPolicyRecord>;
}

const EXPOSURE_LABEL: Record<MapExposure, string> = {
  "fips+https": "FIPS + HTTPS",
  "fips-only": "FIPS only",
  private: "Private",
};

const EXPOSURE_PILL_CLASS: Record<MapExposure, string> = {
  "fips+https": "hc-pill hc-pill-ok",
  "fips-only": "hc-pill hc-pill-info",
  private: "hc-pill hc-pill-warn",
};

export function summarizeMapProfile(manifest?: Manifest): string {
  if (!manifest) return "Atlas archive";
  const caps = new Set(manifest.capabilities ?? []);
  if (manifest.dem || [...caps].some((c) => c.startsWith("dem:"))) {
    return "Terrain DEM1";
  }
  if (manifest.transit || [...caps].some((c) => c.startsWith("transit:"))) {
    return "Transit GTF1";
  }
  if (caps.has("ocean-basemap")) {
    return `Ocean z${manifest.minZoom}–${manifest.maxZoom}`;
  }
  if (manifest.rasters?.length && !caps.has("vector-rendering")) {
    return "Imagery";
  }
  if (manifest.maxZoom <= 6 && manifest.minZoom === 0) {
    return "World z0–6";
  }
  const hasRouting = Boolean(
    manifest.transport && Object.keys(manifest.transport.profiles ?? {}).length,
  );
  const hasSearch = caps.has("search") || caps.has("location-search");
  const hasAnalytics =
    caps.has("ai-scene") ||
    caps.has("objects") ||
    (manifest.featureKinds ?? []).includes("objects");

  if (hasRouting && hasSearch && hasAnalytics) return "Full Stack";
  if (hasRouting || hasSearch) return "Nav + Search";
  return "Geometry";
}

export function resolveExposure(policy?: MapPolicyRecord): MapExposure {
  if (
    policy?.exposure === "fips+https" ||
    policy?.exposure === "fips-only" ||
    policy?.exposure === "private"
  ) {
    return policy.exposure;
  }
  return policy?.visibility === "private" ? "private" : "fips+https";
}

export function mergeMapAccessPolicies(data?: {
  policies?: Record<string, MapPolicyRecord>;
  exposures?: Record<string, MapExposure>;
}): Map<string, MapPolicyRecord> {
  const merged = new Map<string, MapPolicyRecord>();
  const allIds = new Set([
    ...Object.keys(data?.policies ?? {}),
    ...Object.keys(data?.exposures ?? {}),
  ]);
  for (const id of allIds) {
    const policy = data?.policies?.[id] ?? {};
    const exposure = policy.exposure ?? data?.exposures?.[id];
    merged.set(id, {
      ...policy,
      ...(exposure ? { exposure } : {}),
    });
  }
  return merged;
}

export interface CanonicalMapBadge {
  text: string;
  className: string;
  tier: "canonical-monthly" | "regional-extract";
  title: string;
}

export function resolveCanonicalMapBadge(
  job: Pick<PreparationJob, "archiveMeta" | "manifest">,
  compat?: CanonicalCompatibilityReport | null,
): CanonicalMapBadge | null {
  if (!compat || compat.tier === "unpinned") return null;
  const formatBadge = formatArchiveBadge(job.archiveMeta, job.manifest);
  if (!formatBadge.isV4) return null;

  const manifest = job.manifest;
  if (manifest) {
    const caps = new Set(manifest.capabilities ?? []);
    if (caps.has("ocean-basemap")) return null;
    if (manifest.minZoom === 0 && manifest.maxZoom <= 6) return null;
  }

  if (compat.tier === "canonical-monthly") {
    return {
      text: compat.revision ? `Monthly ${compat.revision}` : "Monthly",
      className: "hc-pill hc-pill-ok",
      tier: "canonical-monthly",
      title: compat.reason || "Built from pinned monthly canonical PBF",
    };
  }

  if (compat.tier === "regional-extract") {
    return {
      text: "Regional PBF",
      className: "hc-pill",
      tier: "regional-extract",
      title: compat.reason || "Built from a regional extract PBF",
    };
  }

  return null;
}

export type ClientLinksProvider = (selection?: {
  map?: string;
  maps?: string[];
}) => Array<{ transport: "http" | "fips"; label: string; url: string }>;

export function createMapsController(options: {
  configureDrawer: DrawerHandle;
  refreshPreparations: () => Promise<void>;
  getClientLinks: ClientLinksProvider;
  getFipsNpub?: () => string;
}) {
  const clientLinks = options.getClientLinks;
  const getFipsNpub = options.getFipsNpub ?? (() => "");
  const selectedIds = new Set<string>();
  const policies = new Map<string, MapPolicyRecord>();
  let readyJobs: PreparationJob[] = [];
  let cachedSources: Array<{ name: string; sha256?: string }> = [];
  let mapCompatibility: Record<string, CanonicalCompatibilityReport> =
    getCanonicalSnapshotCache()?.mapCompatibility ?? {};
  let activeConfigMapId: string | null = null;

  const gridEl = document.getElementById("maps-grid");
  const summaryEl = document.getElementById("maps-summary");
  const openHttpsEl = document.getElementById(
    "maps-open-https",
  ) as HTMLAnchorElement | null;
  const enableHttpsBtn = document.getElementById(
    "maps-enable-https",
  ) as HTMLButtonElement | null;
  const copyFipsNpubBtn = document.getElementById(
    "maps-copy-fips-npub",
  ) as HTMLButtonElement | null;
  const jumpAnnouncementsBtn = document.getElementById(
    "maps-jump-announcements",
  );
  const combineBtn = document.getElementById(
    "maps-combine-btn",
  ) as HTMLButtonElement | null;
  const combineBar = document.getElementById("maps-combine-bar");
  const combineSummary = document.getElementById("maps-combine-summary");
  const combineOpen = document.getElementById(
    "maps-combine-open",
  ) as HTMLAnchorElement | null;
  const combineExport = document.getElementById(
    "maps-combine-export",
  ) as HTMLButtonElement | null;
  const combineClear = document.getElementById(
    "maps-combine-clear",
  ) as HTMLButtonElement | null;

  jumpAnnouncementsBtn?.addEventListener("click", () => {
    switchTab("server", "srv-announcements-card");
  });

  enableHttpsBtn?.addEventListener("click", () => {
    switchTab("server", "srv-https-card");
  });

  copyFipsNpubBtn?.addEventListener("click", async () => {
    const npub = getFipsNpub().trim();
    if (!npub) {
      switchTab("server", "srv-fips-card");
      return;
    }
    const ok = await copyToClipboard(npub);
    if (ok) {
      reportHostNotice(
        `Copied ${npub.slice(0, 18)}… — paste into Earthly Mobile or native FIPS clients. Web browsers inspect maps over HTTPS.`,
        "FIPS npub",
      );
    } else {
      reportHostError("Could not copy FIPS npub to clipboard.", "FIPS npub");
    }
  });

  function updateTopLinks() {
    const links = clientLinks();
    const httpLink = links.find((l) => l.transport === "http");
    if (openHttpsEl) {
      openHttpsEl.hidden = !httpLink;
      if (httpLink) openHttpsEl.href = httpLink.url;
    }
    if (enableHttpsBtn) {
      enableHttpsBtn.hidden = Boolean(httpLink);
    }
    if (copyFipsNpubBtn) {
      const npub = getFipsNpub().trim();
      copyFipsNpubBtn.hidden = !npub;
      if (npub) {
        copyFipsNpubBtn.title = `Copy native FIPS npub (${npub}) for Earthly Mobile or native clients`;
      }
    }
  }

  function updateCombineBar() {
    for (const id of [...selectedIds]) {
      if (!readyJobs.some((j) => j.id === id)) selectedIds.delete(id);
    }
    const count = selectedIds.size;
    if (combineBtn) {
      combineBtn.disabled = count < 2;
      combineBtn.textContent =
        count >= 2 ? `Combine Selected (${count})` : "Combine Selected";
    }
    if (combineBar) {
      combineBar.hidden = count < 2;
    }
    if (count >= 2) {
      setText(combineSummary, `${count} maps selected for multi-shard composition`);
      const combinedLinks = clientLinks({ maps: [...selectedIds] });
      const first = combinedLinks[0];
      if (combineOpen) {
        combineOpen.hidden = !first;
        if (first) combineOpen.href = first.url;
      }
    }
  }

  async function runCombineExport() {
    const ids = [...selectedIds];
    if (ids.length < 2) return;
    const defaultName = readyJobs
      .filter((j) => selectedIds.has(j.id))
      .map((j) => j.name)
      .slice(0, 2)
      .join(" + ")
      .slice(0, 72);
    if (combineExport) combineExport.disabled = true;
    try {
      await storageRequest("/admin/preparations/compose", {
        name: `${defaultName} (Combined)`.slice(0, 80),
        maps: ids,
      });
      reportHostNotice(
        "Queued combined .atlas export. Follow progress in Activity.",
        "Combine",
      );
      selectedIds.clear();
      updateCombineBar();
      await options.refreshPreparations();
      openActivityDrawer();
    } catch (err) {
      reportHostError(err, "Combine maps");
    } finally {
      if (combineExport) combineExport.disabled = false;
    }
  }

  combineBtn?.addEventListener("click", () => void runCombineExport());
  combineExport?.addEventListener("click", () => void runCombineExport());
  combineClear?.addEventListener("click", () => {
    selectedIds.clear();
    renderCards();
    updateCombineBar();
  });

  async function loadPolicies() {
    const [policyResult] = await Promise.allSettled([
      apiJson<{
        policies?: Record<string, MapPolicyRecord>;
        exposures?: Record<string, MapExposure>;
      }>("/admin/maps/access"),
      fetchCanonicalSnapshot().catch(() => null),
    ]);
    if (policyResult.status === "fulfilled") {
      policies.clear();
      for (const [id, policy] of mergeMapAccessPolicies(policyResult.value)) {
        policies.set(id, policy);
      }
      renderCards();
      if (activeConfigMapId && options.configureDrawer.isOpen()) {
        const job = readyJobs.find((j) => j.id === activeConfigMapId);
        if (job) renderConfigureDrawer(job);
      }
    }
  }

  onCanonicalSnapshotChange((snapshot) => {
    mapCompatibility = snapshot?.mapCompatibility ?? {};
    renderCards();
    if (activeConfigMapId && options.configureDrawer.isOpen()) {
      const job = readyJobs.find((j) => j.id === activeConfigMapId);
      if (job) renderConfigureDrawer(job);
    }
  });

  function renderConfigureDrawer(job: PreparationJob) {
    activeConfigMapId = job.id;
    const titleEl = document.getElementById("hc-configure-title");
    const body = document.getElementById("hc-configure-body");
    if (!body) return;
    setText(titleEl, `Configure · ${job.name}`);
    body.replaceChildren();

    const policy = policies.get(job.id);
    const currentExposure = resolveExposure(policy);
    const manifest = job.manifest;
    const v4 = job.archiveMeta;

    // 1. Delivery Exposure section
    const exposureCard = createEl("section", undefined, "hc-card hc-card-compact");
    exposureCard.append(
      createEl("h3", "Delivery Exposure"),
      createEl(
        "p",
        "Control whether this map is reachable over public HTTPS, native FIPS mesh only, or restricted to private tokens.",
        "hc-muted hc-text-sm",
      ),
    );
    const seg = createEl("div", undefined, "hc-segmented");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", `Delivery exposure for ${job.name}`);
    const exposureStatus = createEl("p", "", "hc-muted hc-text-sm");
    exposureStatus.setAttribute("role", "status");

    for (const mode of ["fips+https", "fips-only", "private"] as const) {
      const btn = createEl("button", EXPOSURE_LABEL[mode], "hc-seg-btn");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(currentExposure === mode));
      btn.onclick = async () => {
        for (const b of seg.querySelectorAll("button")) b.disabled = true;
        exposureStatus.textContent = "Updating exposure…";
        try {
          const updated = await apiPost<{
            exposure: MapExposure;
            policy?: MapPolicyRecord;
          }>(`/admin/maps/${encodeURIComponent(job.id)}/exposure`, {
            exposure: mode,
          });
          policies.set(job.id, {
            ...(policies.get(job.id) ?? {}),
            ...(updated.policy ?? {}),
            exposure: updated.exposure ?? mode,
            visibility: mode === "private" ? "private" : "public",
          });
          reportHostNotice(
            `${job.name} exposure set to ${EXPOSURE_LABEL[mode]}.`,
            "Exposure",
          );
          renderCards();
          renderConfigureDrawer(job);
        } catch (err) {
          exposureStatus.textContent = String(err);
          reportHostError(err, "Map exposure");
          for (const b of seg.querySelectorAll("button")) b.disabled = false;
        }
      };
      seg.append(btn);
    }
    exposureCard.append(seg, exposureStatus);

    // Private access token & invite helper when exposure === "private"
    if (currentExposure === "private") {
      const privBox = createEl("div", undefined, "hc-stack-sm");
      const mintRow = createEl("div", undefined, "hc-row");
      const labelInput = document.createElement("input");
      labelInput.type = "text";
      labelInput.placeholder = "Device / guest label";
      labelInput.style.flex = "1";
      const mintBtn = createEl(
        "button",
        "Mint Access Token",
        "hc-btn hc-btn-secondary hc-btn-sm",
      );
      mintBtn.type = "button";
      const tokenOut = createEl("div", undefined, "hc-secret-box");
      tokenOut.hidden = true;
      mintBtn.onclick = async () => {
        mintBtn.disabled = true;
        try {
          const minted = await apiPost<{ token?: string; record?: { label: string } }>(
            `/admin/maps/${encodeURIComponent(job.id)}/access/tokens`,
            { label: labelInput.value.trim() || "Invited client" },
          );
          if (minted.token) {
            tokenOut.hidden = false;
            tokenOut.replaceChildren(
              createEl("strong", "One-time private access token (copy now):"),
              createEl("code", minted.token),
            );
            const copyTokenBtn = createEl(
              "button",
              "Copy token",
              "hc-btn hc-btn-secondary hc-btn-sm",
            );
            copyTokenBtn.type = "button";
            copyTokenBtn.onclick = async () => {
              if (await copyToClipboard(minted.token!)) {
                reportHostNotice("Private token copied.", "Access");
              }
            };
            tokenOut.append(copyTokenBtn);
          }
          await loadPolicies();
        } catch (err) {
          reportHostError(err, "Mint access token");
        } finally {
          mintBtn.disabled = false;
        }
      };
      mintRow.append(labelInput, mintBtn);
      privBox.append(mintRow, tokenOut);
      if (policy?.tokens?.length) {
        const activeCount = policy.tokens.filter((t) => !t.revoked).length;
        privBox.append(
          createEl(
            "p",
            `${activeCount} active private token${activeCount === 1 ? "" : "s"} configured.`,
            "hc-muted hc-text-sm",
          ),
        );
      }
      exposureCard.append(privBox);
    }

    body.append(exposureCard);

    // 2. Family Merkle Roots (v4)
    if (v4?.families?.length) {
      const famCard = createEl("section", undefined, "hc-card hc-card-compact");
      famCard.append(
        createEl("h3", `Family Merkle Roots (${v4.families.length})`),
      );
      const list = createEl("div", undefined, "hc-stack-sm");
      for (const fam of v4.families) {
        const row = createEl("div", undefined, "hc-family-row");
        const left = createEl("div", undefined, "hc-stack-sm");
        left.style.gap = "2px";
        const idLine = createEl("div", undefined, "hc-row");
        idLine.append(
          createEl("code", fam.id),
          createEl(
            "span",
            `${storageSize(fam.bytes)} · ${fam.blockCount.toLocaleString()} blocks`,
            "hc-muted hc-text-sm",
          ),
        );
        const validity = formatValidityBadge(fam.validUntil);
        if (validity) {
          idLine.append(
            createEl(
              "span",
              validity.text,
              validity.state === "expired"
                ? "hc-pill hc-pill-danger"
                : validity.state === "expiring"
                  ? "hc-pill hc-pill-warn"
                  : "hc-pill hc-pill-ok",
            ),
          );
        }
        const rootEl = createEl(
          "code",
          shortHash(fam.merkleRoot, 14, 10),
          "hc-muted",
        );
        rootEl.title = fam.merkleRoot;
        left.append(idLine, rootEl);

        const copyBtn = createEl(
          "button",
          "Copy",
          "hc-btn hc-btn-secondary hc-btn-sm",
        );
        copyBtn.type = "button";
        copyBtn.setAttribute("aria-label", `Copy Merkle root for ${fam.id}`);
        copyBtn.onclick = async () => {
          if (await copyToClipboard(fam.merkleRoot)) {
            copyBtn.textContent = "Copied";
            setTimeout(() => {
              copyBtn.textContent = "Copy";
            }, 1800);
          }
        };
        row.append(left, copyBtn);
        list.append(row);
      }
      famCard.append(list);
      body.append(famCard);
    }

    // 3. Capabilities & Amendments (neatly collapsed inside drawer!)
    if (manifest) {
      const capDetails = createEl("details", undefined, "hc-details");
      capDetails.append(
        createEl("summary", "Capabilities & Amendments (routing, layers, imagery)"),
      );
      const capBody = createEl("div", undefined, "hc-details-body hc-stack");
      const amendActions = createEl("div", undefined, "hc-row");

      const allReadySources = readyJobs
        .filter((j) => j.manifest)
        .map((j) => ({
          id: j.id,
          manifest: j.manifest!,
          bytes: j.size ?? 0,
        }));

      const amendRoutingBtn = createEl(
        "button",
        "Amend Routing…",
        "hc-btn hc-btn-secondary hc-btn-sm",
      );
      amendRoutingBtn.type = "button";
      amendRoutingBtn.onclick = () => {
        options.configureDrawer.close();
        openAmendment(job, allReadySources, options.refreshPreparations);
      };

      const amendImageryBtn = createEl(
        "button",
        "Amend Imagery…",
        "hc-btn hc-btn-secondary hc-btn-sm",
      );
      amendImageryBtn.type = "button";
      amendImageryBtn.onclick = () => {
        options.configureDrawer.close();
        openRasterAmendment(job, allReadySources, options.refreshPreparations);
      };

      amendActions.append(amendRoutingBtn, amendImageryBtn);
      capBody.append(
        amendActions,
        capabilityPanel(job, cachedSources, options.refreshPreparations),
      );
      capDetails.append(capBody);
      body.append(capDetails);
    }

    // 4. Archive Metadata
    const metaCard = createEl("section", undefined, "hc-card hc-card-compact");
    metaCard.append(createEl("h3", "Archive Details"));
    const lines: string[] = [];
    if (v4?.shard ?? manifest?.shard) {
      lines.push(`Canonical shard: ${v4?.shard ?? manifest?.shard}`);
    }
    const tp = formatTilePackBadge(v4?.tilePack ?? manifest?.tilePack);
    if (tp) lines.push(`TilePack (TPK1): ${tp}`);
    if (manifest) {
      lines.push(`Zoom range: z${manifest.minZoom}–${manifest.maxZoom}`);
      lines.push(`Snapshot: ${shortHash(manifest.snapshot, 14, 10)}`);
    }
    const compat = mapCompatibility[job.id];
    const compatBadge = resolveCanonicalMapBadge(job, compat);
    if (compatBadge && compat) {
      lines.push(`Basecase: ${compatBadge.text} — ${compat.reason}`);
    }
    if (job.size) lines.push(`File size: ${storageSize(job.size)}`);
    for (const line of lines) {
      metaCard.append(createEl("p", line, "hc-muted hc-text-sm"));
    }
    body.append(metaCard);

    // 5. Danger Zone — Delete Map
    const dangerCard = createEl("section", undefined, "hc-card hc-card-compact");
    dangerCard.append(
      createEl("h3", "Remove Map"),
      createEl(
        "p",
        "Deletes this .atlas file from disk and withdraws its public discovery offer.",
        "hc-muted hc-text-sm",
      ),
    );
    const delRow = createEl("div", undefined, "hc-row");
    const delBtn = createEl(
      "button",
      "Delete Map…",
      "hc-btn hc-btn-danger hc-btn-sm",
    );
    delBtn.type = "button";
    let armed = false;
    delBtn.onclick = async () => {
      if (!armed) {
        armed = true;
        delBtn.textContent = "Confirm Permanent Delete";
        return;
      }
      delBtn.disabled = true;
      try {
        await apiPost(`/admin/preparations/${encodeURIComponent(job.id)}/delete`, {});
        reportHostNotice(`Deleted ${job.name}.`, "Maps");
        options.configureDrawer.close();
        await options.refreshPreparations();
      } catch (err) {
        reportHostError(err, "Delete map");
        delBtn.disabled = false;
        armed = false;
        delBtn.textContent = "Delete Map…";
      }
    };
    delRow.append(delBtn);
    dangerCard.append(delRow);
    body.append(dangerCard);
  }

  function createMapCard(): HTMLElement {
    const card = createEl("article", undefined, "hc-map-card");
    const top = createEl("div", undefined, "hc-map-card-top");
    const titleWrap = createEl("label", undefined, "hc-map-title-wrap");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "hc-map-select";
    const title = createEl("h2", "", "hc-map-title");
    titleWrap.append(check, title);

    const badges = createEl("div", undefined, "hc-map-badges");
    const exposureBadge = createEl("span", "", "hc-pill");
    exposureBadge.dataset.role = "exposure";
    const statusBadge = createEl("span", "READY", "hc-pill hc-pill-ok");
    statusBadge.dataset.role = "status";
    badges.append(exposureBadge, statusBadge);
    top.append(titleWrap, badges);

    const metaStrip = createEl("div", undefined, "hc-meta-strip");
    const actions = createEl("div", undefined, "hc-map-actions");
    const inspectHttps = createEl(
      "a",
      "Inspect (HTTPS)",
      "hc-btn hc-btn-primary hc-btn-sm",
    );
    inspectHttps.dataset.action = "https";
    inspectHttps.target = "_blank";
    inspectHttps.rel = "noopener";

    const enableHttps = createEl(
      "button",
      "Enable HTTPS…",
      "hc-btn hc-btn-secondary hc-btn-sm",
    );
    enableHttps.type = "button";
    enableHttps.dataset.action = "enable-https";
    enableHttps.hidden = true;

    const download = createEl(
      "a",
      "Download .atlas",
      "hc-btn hc-btn-ghost hc-btn-sm",
    );
    download.dataset.action = "download";

    const configure = createEl(
      "button",
      "Configure…",
      "hc-btn hc-btn-secondary hc-btn-sm",
    );
    configure.type = "button";
    configure.dataset.action = "configure";

    actions.append(inspectHttps, enableHttps, download, configure);
    card.append(top, metaStrip, actions);
    return card;
  }

  function updateMapCard(card: HTMLElement, job: PreparationJob) {
    const manifest = job.manifest;
    const v4 = job.archiveMeta;
    const policy = policies.get(job.id);
    const exposure = resolveExposure(policy);
    const isSelected = selectedIds.has(job.id);

    card.dataset.selected = String(isSelected);
    card.dataset.exposure = exposure;

    const check = card.querySelector<HTMLInputElement>(".hc-map-select")!;
    check.checked = isSelected;
    check.setAttribute("aria-label", `Select ${job.name} to combine`);
    check.onchange = () => {
      if (check.checked) selectedIds.add(job.id);
      else selectedIds.delete(job.id);
      card.dataset.selected = String(check.checked);
      updateCombineBar();
    };

    setText(card.querySelector(".hc-map-title"), job.name);

    const exposureBadge = card.querySelector<HTMLElement>(
      '[data-role="exposure"]',
    )!;
    exposureBadge.className = EXPOSURE_PILL_CLASS[exposure];
    setText(exposureBadge, EXPOSURE_LABEL[exposure]);

    const statusBadge = card.querySelector<HTMLElement>('[data-role="status"]')!;
    const isServed = job.served !== false;
    statusBadge.className = isServed
      ? "hc-pill hc-pill-ok"
      : "hc-pill hc-pill-warn";
    setText(statusBadge, isServed ? "READY" : "PAUSED");

    const metaStrip = card.querySelector<HTMLElement>(".hc-meta-strip")!;
    metaStrip.replaceChildren();
    const formatBadge = formatArchiveBadge(v4, manifest);
    metaStrip.append(
      createEl(
        "span",
        formatBadge.text,
        formatBadge.isV4 ? "hc-pill hc-pill-accent" : "hc-pill",
      ),
    );
    const shard = v4?.shard ?? manifest?.shard;
    if (shard) {
      metaStrip.append(createEl("span", shard, "hc-pill hc-pill-info"));
    }
    const compatBadge = resolveCanonicalMapBadge(job, mapCompatibility[job.id]);
    if (compatBadge) {
      const compatPill = createEl("span", compatBadge.text, compatBadge.className);
      compatPill.dataset.role = "canonical-compat";
      compatPill.dataset.tier = compatBadge.tier;
      compatPill.title = compatBadge.title;
      metaStrip.append(compatPill);
    }
    const parts: string[] = [];
    if (job.size) parts.push(storageSize(job.size));
    if (manifest) parts.push(`z${manifest.minZoom}–${manifest.maxZoom}`);
    parts.push(summarizeMapProfile(manifest));
    metaStrip.append(createEl("span", parts.join(" · ")));

    const links = clientLinks({ map: job.id });
    const httpLink = links.find((l) => l.transport === "http");
    const canInspectHttps = Boolean(httpLink) && exposure === "fips+https";

    const inspectHttps = card.querySelector<HTMLAnchorElement>(
      '[data-action="https"]',
    )!;
    inspectHttps.hidden = !canInspectHttps;
    if (canInspectHttps && httpLink) inspectHttps.href = httpLink.url;

    const enableHttps = card.querySelector<HTMLButtonElement>(
      '[data-action="enable-https"]',
    )!;
    enableHttps.hidden = canInspectHttps;
    enableHttps.title = !httpLink
      ? "Enable HTTPS delivery in Server & Delivery to inspect maps in a web browser"
      : "Switch this map's exposure to FIPS + HTTPS to inspect in a web browser";
    enableHttps.onclick = () => {
      if (!httpLink) {
        switchTab("server", "srv-https-card");
      } else {
        renderConfigureDrawer(job);
        void options.configureDrawer.open();
      }
    };

    const download = card.querySelector<HTMLAnchorElement>(
      '[data-action="download"]',
    )!;
    download.href = `/maps/${encodeURIComponent(job.id)}.atlas`;
    download.download = `${job.id}.atlas`;

    const configure = card.querySelector<HTMLButtonElement>(
      '[data-action="configure"]',
    )!;
    configure.onclick = () => {
      renderConfigureDrawer(job);
      void options.configureDrawer.open();
    };
  }

  function renderCards() {
    if (!gridEl) return;
    const totalBytes = readyJobs.reduce((sum, j) => sum + (j.size ?? 0), 0);
    const shardCount = readyJobs.filter(
      (j) => j.archiveMeta?.shard || j.manifest?.shard,
    ).length;
    setText(
      summaryEl,
      readyJobs.length
        ? `${readyJobs.length} hosted ${readyJobs.length === 1 ? "map" : "maps"} · ${storageSize(totalBytes)}${shardCount ? ` · ${shardCount} canonical z5 ${shardCount === 1 ? "shard" : "shards"}` : ""}`
        : "No maps hosted yet. Create a package or mirror a shard to populate your library.",
    );

    patchKeyedList(gridEl, readyJobs, {
      key: (job) => job.id,
      create: createMapCard,
      update: updateMapCard,
      empty: () => {
        const empty = createEl("div", undefined, "hc-empty-state");
        empty.append(
          createEl("strong", "Your map library is empty"),
          createEl(
            "p",
            "Start with a 1-click World Overview (~110 MiB), a Regional Nav + Search shard, or mirror existing shards from the network.",
            "hc-muted",
          ),
        );
        const cta = createEl(
          "button",
          "Create First Map",
          "hc-btn hc-btn-primary",
        );
        cta.type = "button";
        cta.onclick = () => switchTab("create");
        empty.append(cta);
        return empty;
      },
    });
  }

  function update(
    jobs: PreparationJob[],
    sources: Array<{ name: string; sha256?: string }> = [],
  ) {
    readyJobs = jobs.filter((j) => j.state === "ready" && j.manifest);
    cachedSources = sources;
    updateTopLinks();
    renderCards();
    updateCombineBar();
  }

  function setMapCompatibility(
    next: Record<string, CanonicalCompatibilityReport>,
  ) {
    mapCompatibility = next ?? {};
    renderCards();
  }

  return {
    update,
    loadPolicies,
    updateTopLinks,
    setMapCompatibility,
  };
}
