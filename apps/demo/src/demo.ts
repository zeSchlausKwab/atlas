import {
  DEFAULT_NOSTR_RELAYS,
  fetchLiveNetworkCoverage,
  formatBytesCompact,
  formatGib,
  shortNpub,
  type NetworkCoverageSnapshot,
} from "./coverage-data";
import { CoverageMonitorUI, createFipsBadge } from "./coverage-ui";
import { initExplainers } from "./explainers";
import {
  DEMO_CITY_PRESETS,
  HeroStitchedMap,
  type LiveMapTelemetry,
} from "./live-map";

const THEME_STORAGE_KEY = "atlas-demo-theme";
const CUSTOM_RELAYS_STORAGE_KEY = "atlas-demo-custom-relays";

function getSystemScheme(): "light" | "dark" {
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function getEffectiveScheme(): "light" | "dark" {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  if (stored === "light" || stored === "dark") return stored;
  return getSystemScheme();
}

function applySchemeToDocument(scheme: "light" | "dark" | null) {
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  );
  if (meta) {
    meta.content = scheme ?? "light dark";
  }
}

function normalizeRelayInput(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "wss:" && u.protocol !== "ws:") return null;
    return u.href;
  } catch {
    return null;
  }
}

function loadCustomRelays(): string[] {
  const out = new Set<string>();
  try {
    const params = new URLSearchParams(location.search);
    for (const r of params.getAll("relay")) {
      const n = normalizeRelayInput(r);
      if (n) out.add(n);
    }
    const saved = localStorage.getItem(CUSTOM_RELAYS_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        for (const r of parsed) {
          if (typeof r === "string") {
            const n = normalizeRelayInput(r);
            if (n) out.add(n);
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
  return [...out];
}

function loadOptionalCatalogUrls(): string[] {
  const out = new Set<string>();
  try {
    const params = new URLSearchParams(location.search);
    for (const c of params.getAll("catalog")) {
      const u = new URL(c.trim());
      if (u.protocol === "https:") out.add(u.href);
    }
  } catch {
    /* ignore */
  }
  return [...out];
}

function main() {
  const liveRegion = document.getElementById("demo-announcer");
  const announce = (msg: string) => {
    if (!liveRegion) return;
    liveRegion.textContent = "";
    requestAnimationFrame(() => {
      liveRegion.textContent = msg;
    });
  };

  let customRelays = loadCustomRelays();
  const optionalCatalogs = loadOptionalCatalogUrls();
  const activeRelayUrls = () => [
    ...new Set([...DEFAULT_NOSTR_RELAYS, ...customRelays]),
  ];

  // ── 1. Theme Toggle (strict two-state, unpins when returning to system) ─────
  const themeBtn =
    document.querySelector<HTMLButtonElement>("[data-theme-toggle]");
  let heroMap: HeroStitchedMap | null = null;

  const syncThemeUI = () => {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    const effective = getEffectiveScheme();
    applySchemeToDocument(
      stored === "light" || stored === "dark" ? stored : null,
    );
    if (themeBtn) {
      themeBtn.textContent =
        effective === "dark" ? "Switch to light mode" : "Switch to dark mode";
      themeBtn.setAttribute(
        "aria-label",
        effective === "dark" ? "Switch to light mode" : "Switch to dark mode",
      );
    }
    heroMap?.setTheme(effective);
  };

  themeBtn?.addEventListener("click", () => {
    const current = getEffectiveScheme();
    const next: "light" | "dark" = current === "dark" ? "light" : "dark";
    const system = getSystemScheme();
    if (next === system) {
      localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    }
    syncThemeUI();
    announce(`Switched to ${next} color scheme.`);
  });

  window.addEventListener("storage", (e) => {
    if (e.key === THEME_STORAGE_KEY || e.key === null) {
      syncThemeUI();
    }
  });
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => {
      if (!localStorage.getItem(THEME_STORAGE_KEY)) {
        syncThemeUI();
      }
    });

  // ── 2. Explainers Controller ────────────────────────────────────────────────
  const explainersRoot = document.getElementById("explainers");
  const explainers = explainersRoot
    ? initExplainers(explainersRoot, announce)
    : null;

  // ── 3. Hero Live Stitched Map & Dynamic Sources Panel ───────────────────────
  const canvas = document.getElementById(
    "hero-map-canvas",
  ) as HTMLCanvasElement | null;
  const hudBytes = document.querySelector<HTMLElement>("[data-hud-bytes]");
  const hudVerified = document.querySelector<HTMLElement>("[data-hud-verified]");
  const hudShards = document.querySelector<HTMLElement>("[data-hud-shards]");
  const hudZoom = document.querySelector<HTMLElement>("[data-hud-zoom]");
  const hudStatus = document.querySelector<HTMLElement>("[data-hud-status]");
  const hudOriginsHost = document.querySelector<HTMLElement>(
    "[data-hud-origins]",
  );
  const mapFallback = document.getElementById("hero-map-fallback");
  const presetBar = document.querySelector<HTMLElement>("[data-city-presets]");

  const sourcesToggleBtn = document.querySelector<HTMLButtonElement>(
    "[data-sources-toggle]",
  );
  const sourcesDrawer = document.getElementById("map-sources-drawer");
  const sourcesListHost = document.querySelector<HTMLElement>(
    "[data-sources-contributors]",
  );
  const relaysListHost = document.querySelector<HTMLElement>(
    "[data-sources-relays]",
  );
  const relayForm = document.querySelector<HTMLFormElement>(
    "[data-add-relay-form]",
  );
  const relayInput = document.querySelector<HTMLInputElement>(
    "[data-add-relay-input]",
  );
  const fipsWsToggle = document.querySelector<HTMLInputElement>(
    "[data-fips-ws-toggle]",
  );

  let latestSnapshot: NetworkCoverageSnapshot | null = null;
  let latestTelemetry: LiveMapTelemetry | null = null;

  const renderOriginStrip = (t: LiveMapTelemetry) => {
    if (!hudOriginsHost) return;
    hudOriginsHost.replaceChildren();

    const remoteOrigins = t.activeOrigins.filter(
      (o) => o.transport !== "bundled",
    );
    if (remoteOrigins.length > 0) {
      for (const o of remoteOrigins) {
        const chip = document.createElement("span");
        chip.className = `origin-chip origin-${o.transport}`;
        chip.textContent =
          o.bytes > 0
            ? `${o.origin} · ${formatBytesCompact(o.bytes)}`
            : `${o.origin} · ready`;
        hudOriginsHost.append(chip);
      }
    } else if (t.discoveredOrigins.length > 0) {
      for (const host of t.discoveredOrigins) {
        const chip = document.createElement("span");
        chip.className = "origin-chip origin-https";
        chip.textContent = `${host} · discovered`;
        hudOriginsHost.append(chip);
      }
    } else {
      const chip = document.createElement("span");
      chip.className = "origin-chip origin-bundled";
      chip.textContent = "Discovering global Nostr origins…";
      hudOriginsHost.append(chip);
    }

    const baseChip = document.createElement("span");
    baseChip.className = "origin-chip origin-bundled";
    baseChip.textContent = "Tier 0 Base (0.88 MiB)";
    hudOriginsHost.append(baseChip);
  };

  const renderSourcesDrawer = () => {
    if (!sourcesListHost || !relaysListHost) return;

    // Discovered contributors with enable/mute checkboxes
    sourcesListHost.replaceChildren();
    if (!latestSnapshot || latestSnapshot.contributors.length === 0) {
      const p = document.createElement("p");
      p.className = "cov-empty-note";
      p.textContent =
        "Querying Nostr relays for signed Atlas v4 map publishers…";
      sourcesListHost.append(p);
    } else {
      for (const node of latestSnapshot.contributors) {
        const row = document.createElement("div");
        row.className = "source-toggle-row";

        const labelWrap = document.createElement("label");
        labelWrap.className = "source-toggle-main";

        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !heroMap?.isContributorMuted(node.pubkeyHex);
        cb.addEventListener("change", () => {
          heroMap?.setContributorMuted(node.pubkeyHex, !cb.checked);
          announce(
            `${node.name} ${cb.checked ? "included in" : "excluded from"} live map gathering.`,
          );
        });

        const info = document.createElement("div");
        info.className = "source-toggle-info";
        const head = document.createElement("div");
        head.className = "source-toggle-head";
        const name = document.createElement("strong");
        name.textContent = node.name;
        const npub = document.createElement("code");
        npub.className = "cov-npub";
        npub.textContent = shortNpub(node.npub);
        head.append(name, npub);

        const meta = document.createElement("span");
        meta.className = "source-toggle-meta";
        const originLabel =
          node.httpsOrigins.length > 0
            ? node.httpsOrigins
                .map((u) => u.replace(/^https:\/\//, ""))
                .join(", ")
            : "Native FIPS Mesh (no public HTTPS)";
        meta.textContent = `${node.shardCount} shards · ${formatGib(node.hostedBytes, 1)} · ${originLabel}`;
        info.append(head, meta);
        labelWrap.append(cb, info);

        const badges = document.createElement("div");
        badges.className = "cov-hoster-transports";
        if (node.hasHttps) {
          const b = document.createElement("span");
          b.className = "badge badge-https";
          b.textContent = "HTTPS";
          badges.append(b);
        }
        if (node.hasDirectFipsUdp || node.hasFips) {
          badges.append(createFipsBadge(node.hasDirectFipsUdp));
        }

        row.append(labelWrap, badges);
        sourcesListHost.append(row);
      }
    }

    // Active Nostr discovery relays
    relaysListHost.replaceChildren();
    for (const url of activeRelayUrls()) {
      const feed = latestSnapshot?.feeds.find((f) => f.id === url);
      const isCustom = customRelays.includes(url);
      const pill = document.createElement("span");
      pill.className = `feed-pill feed-${feed?.state ?? "pending"}`;
      const host = (() => {
        try {
          return new URL(url).host;
        } catch {
          return url;
        }
      })();
      pill.textContent = `${host}${feed?.state === "ok" ? ` (${feed.offersCount})` : ""}`;
      if (isCustom) {
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "relay-remove-btn";
        rmBtn.setAttribute("aria-label", `Remove relay ${host}`);
        rmBtn.textContent = "×";
        rmBtn.addEventListener("click", () => {
          customRelays = customRelays.filter((r) => r !== url);
          try {
            localStorage.setItem(
              CUSTOM_RELAYS_STORAGE_KEY,
              JSON.stringify(customRelays),
            );
          } catch {}
          renderSourcesDrawer();
          void runLiveScan();
        });
        pill.append(" ", rmBtn);
      }
      relaysListHost.append(pill);
    }

    if (sourcesToggleBtn && latestSnapshot) {
      const count = latestSnapshot.contributors.length;
      sourcesToggleBtn.textContent =
        count > 0 ? `Sources & Relays (${count})` : "Sources & Relays";
    }
  };

  sourcesToggleBtn?.addEventListener("click", () => {
    if (!sourcesDrawer) return;
    const nextOpen = sourcesDrawer.hidden;
    sourcesDrawer.hidden = !nextOpen;
    sourcesToggleBtn.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) renderSourcesDrawer();
  });

  fipsWsToggle?.addEventListener("change", () => {
    heroMap?.setAllowFipsWs(fipsWsToggle.checked);
    announce(
      fipsWsToggle.checked
        ? "Enabled experimental FIPS WebSocket peer gathering for NAT-only shards."
        : "Switched to HTTPS and Blossom sources only.",
    );
  });

  relayForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!relayInput) return;
    const normalized = normalizeRelayInput(relayInput.value);
    if (!normalized) {
      announce("Enter a valid wss:// Nostr relay URL.");
      return;
    }
    if (!activeRelayUrls().includes(normalized)) {
      customRelays = [...customRelays, normalized];
      try {
        localStorage.setItem(
          CUSTOM_RELAYS_STORAGE_KEY,
          JSON.stringify(customRelays),
        );
      } catch {}
    }
    relayInput.value = "";
    renderSourcesDrawer();
    announce(`Added Nostr relay ${normalized}. Re-scanning global map sources.`);
    void runLiveScan();
  });

  const updateHud = (t: LiveMapTelemetry) => {
    latestTelemetry = t;
    if (hudBytes) hudBytes.textContent = formatBytesCompact(t.bytesFetched);
    if (hudVerified) hudVerified.textContent = `${t.verifiedBlocks} blocks`;
    if (hudShards) {
      hudShards.textContent =
        t.availableWebSlots > 0
          ? `${t.mountedSources} live · ${t.availableWebSlots} web / ${t.availableNetworkSlots} net`
          : `${t.mountedSources} mounted`;
    }
    if (hudZoom) hudZoom.textContent = `z${t.zoom.toFixed(1)}`;
    if (hudStatus) hudStatus.textContent = t.statusText;
    renderOriginStrip(t);
    explainers?.updateLiveTelemetry(t);
  };

  if (canvas) {
    heroMap = new HeroStitchedMap(canvas, {
      onTelemetry: updateHud,
      onError(msg) {
        if (mapFallback) {
          mapFallback.hidden = false;
          mapFallback.textContent = `Interactive WebGL map preview unavailable in this browser (${msg}). You can still explore the live network coverage monitor and interactive explainers below.`;
        }
      },
    });
    void heroMap.init(getEffectiveScheme());
  }

  // City preset buttons
  if (presetBar) {
    for (const preset of DEMO_CITY_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "city-pill";
      btn.textContent = preset.label;
      btn.title = preset.hint;
      btn.setAttribute("aria-pressed", String(preset.id === "world"));
      btn.addEventListener("click", () => {
        for (const sibling of presetBar.querySelectorAll("button")) {
          sibling.setAttribute("aria-pressed", String(sibling === btn));
        }
        heroMap?.flyToPreset(preset);
        announce(`Flew map to ${preset.label}: ${preset.hint}`);
      });
      presetBar.append(btn);
    }
  }

  // Map toolbar controls
  document
    .querySelector<HTMLButtonElement>("[data-map-zoom-in]")
    ?.addEventListener("click", () => heroMap?.zoomIn());
  document
    .querySelector<HTMLButtonElement>("[data-map-zoom-out]")
    ?.addEventListener("click", () => heroMap?.zoomOut());
  document
    .querySelector<HTMLButtonElement>("[data-map-reset]")
    ?.addEventListener("click", () => heroMap?.resetBearing());

  const extrudeBtn = document.querySelector<HTMLButtonElement>(
    "[data-map-extrude]",
  );
  extrudeBtn?.addEventListener("click", () => {
    const next = extrudeBtn.getAttribute("aria-pressed") !== "true";
    extrudeBtn.setAttribute("aria-pressed", String(next));
    heroMap?.setExtrude(next);
    announce(`3D buildings ${next ? "enabled" : "disabled"}.`);
  });

  const outlineBtn = document.querySelector<HTMLButtonElement>(
    "[data-map-outlines]",
  );
  outlineBtn?.addEventListener("click", () => {
    const next = outlineBtn.getAttribute("aria-pressed") !== "true";
    outlineBtn.setAttribute("aria-pressed", String(next));
    heroMap?.setCoverageOutlines(next);
    announce(`Shard coverage outlines ${next ? "shown" : "hidden"}.`);
  });

  syncThemeUI();

  // ── 4. Live Global Coverage Monitor & Pure Nostr Discovery ──────────────────
  const coverageRoot = document.getElementById("coverage");
  let coverageUI: CoverageMonitorUI | null = null;

  const applySnapshot = (snapshot: NetworkCoverageSnapshot) => {
    latestSnapshot = snapshot;
    coverageUI?.update(snapshot);
    heroMap?.setDiscoveredOffers(snapshot.gatheredInputs);
    renderSourcesDrawer();
    if (latestTelemetry) renderOriginStrip(latestTelemetry);
  };

  const runLiveScan = async () => {
    coverageUI?.setScanning(true);
    try {
      const finalSnapshot = await fetchLiveNetworkCoverage({
        catalogUrls: optionalCatalogs,
        relayUrls: activeRelayUrls(),
        relayTimeoutMs: 4500,
        onPartial(partial) {
          applySnapshot(partial);
        },
      });
      applySnapshot(finalSnapshot);
      announce(
        `Live Nostr scan complete: ${finalSnapshot.totals.coveredCells} of ${finalSnapshot.totals.totalInhabitedCells} inhabited cells covered across ${finalSnapshot.totals.contributorCount} contributors.`,
      );
    } catch (err) {
      console.error("[demo] coverage scan failed:", err);
      announce("Live network discovery encountered a connection error.");
    } finally {
      coverageUI?.setScanning(false);
    }
  };

  if (coverageRoot) {
    coverageUI = new CoverageMonitorUI(coverageRoot, {
      onFlyToCell(cellState) {
        heroMap?.flyToCell(cellState);
        document
          .getElementById("live-map")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
        announce(
          `Flying live map to ${cellState.cell.shard} (${cellState.cell.label}).`,
        );
      },
      onRefresh() {
        void runLiveScan();
      },
      onAnnounce: announce,
    });
    void runLiveScan();
  }
}

main();
