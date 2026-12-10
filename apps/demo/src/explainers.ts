import { formatBytesCompact } from "./coverage-data";
import type { LiveMapTelemetry } from "./live-map";

export interface ExplainersController {
  updateLiveTelemetry(t: LiveMapTelemetry): void;
  setMotionPaused(paused: boolean): void;
  dispose(): void;
}

const SLICE_STAGES = [
  {
    id: "header",
    label: "1. Header (32 B)",
    range: "bytes=0-31",
    bytes: "32 B",
    title: "32-byte ATLAS4 Container Header",
    detail:
      "Declares magic bytes, format v4, manifest offset/length, and the Family Table pointer. One tiny range fetch bootstraps a multi-gigabyte archive.",
  },
  {
    id: "fam1",
    label: "2. FAM1 Root (~2.4 KiB)",
    range: "bytes=4096-6540",
    bytes: "2.4 KiB",
    title: "FAM1 Family Merkle Root",
    detail:
      "Each family (display tiles, 3D buildings, routing, search, ocean) has its own content-addressed SHA-256 Merkle root so peers can mirror or verify families independently.",
  },
  {
    id: "pag1",
    label: "3. PAG1 Dir (~4.1 KiB)",
    range: "bytes=184320-188512",
    bytes: "4.1 KiB",
    title: "PAG1 Spatial Directory Page",
    detail:
      "Maps Web Mercator tile coordinates (z/x/y) to exact file offsets, byte lengths, and expected SHA-256 digests without downloading the whole index.",
  },
  {
    id: "til3",
    label: "4. TIL3 Tile (~38 KiB)",
    range: "bytes=1948201920-1948240832",
    bytes: "38 KiB",
    title: "TIL3 Zstd Vector Tile Payload",
    detail:
      "Decompressed in WebAssembly, meshed in a background worker, and uploaded directly to WebGL. Total read: ~45 KiB out of a 3.80 GiB shard.",
  },
] as const;

export function initExplainers(
  root: HTMLElement,
  onAnnounce: (msg: string) => void,
): ExplainersController {
  let motionPaused =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let activeStageIdx = 0;
  let stageTimer = 0;
  let tamperTimer = 0;

  const pauseBtn = root.querySelector<HTMLButtonElement>("[data-motion-toggle]");

  const applyMotionState = () => {
    root.classList.toggle("is-motion-paused", motionPaused);
    if (pauseBtn) {
      // Do NOT set aria-pressed when the button label itself toggles between Pause and Play.
      pauseBtn.textContent = motionPaused
        ? "Play animations"
        : "Pause animations";
    }
    if (motionPaused && stageTimer) {
      window.clearInterval(stageTimer);
      stageTimer = 0;
    } else if (!motionPaused && !stageTimer) {
      stageTimer = window.setInterval(() => {
        setSliceStage((activeStageIdx + 1) % SLICE_STAGES.length, false);
      }, 3200);
    }
  };

  pauseBtn?.addEventListener("click", () => {
    motionPaused = !motionPaused;
    applyMotionState();
    onAnnounce(
      motionPaused
        ? "Explainer animations paused."
        : "Explainer animations playing.",
    );
  });

  // ── 1. HTTP 206 Byte-Range Slicer ───────────────────────────────────────────
  const sliceButtons = [
    ...root.querySelectorAll<HTMLButtonElement>("[data-slice-stage]"),
  ];
  const sliceTitle = root.querySelector<HTMLElement>("[data-slice-title]");
  const sliceRange = root.querySelector<HTMLElement>("[data-slice-range]");
  const sliceDetail = root.querySelector<HTMLElement>("[data-slice-detail]");
  const sliceBar = root.querySelector<HTMLElement>("[data-slice-bar]");
  const liveBytesEl = root.querySelector<HTMLElement>("[data-slice-live-bytes]");
  const liveRatioEl = root.querySelector<HTMLElement>("[data-slice-live-ratio]");
  const liveLastEl = root.querySelector<HTMLElement>("[data-slice-live-last]");

  const setSliceStage = (index: number, manual: boolean) => {
    activeStageIdx = index;
    const st = SLICE_STAGES[index]!;
    sliceButtons.forEach((btn, i) => {
      btn.setAttribute("aria-pressed", String(i === index));
    });
    if (sliceTitle) sliceTitle.textContent = st.title;
    if (sliceRange) sliceRange.textContent = `Range: ${st.range} · ${st.bytes}`;
    if (sliceDetail) sliceDetail.textContent = st.detail;
    if (sliceBar) {
      sliceBar.dataset.activeStage = st.id;
    }
    if (manual) {
      onAnnounce(`Inspecting ${st.title}.`);
    }
  };

  sliceButtons.forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      setSliceStage(idx, true);
    });
  });
  setSliceStage(0, false);

  // ── 2. Trustless SHA-256 Merkle Verification & Tamper Simulator ─────────────
  const tamperBtn = root.querySelector<HTMLButtonElement>("[data-merkle-tamper]");
  const resetBtn = root.querySelector<HTMLButtonElement>("[data-merkle-reset]");
  const merkleStage = root.querySelector<HTMLElement>("[data-merkle-stage]");
  const merkleLog = root.querySelector<HTMLElement>("[data-merkle-log]");
  const merkleBadge = root.querySelector<HTMLElement>("[data-merkle-badge]");

  const setMerkleState = (
    phase: "healthy" | "tampered" | "quarantined" | "healed",
  ) => {
    if (!merkleStage || !merkleLog || !merkleBadge) return;
    merkleStage.dataset.phase = phase;
    switch (phase) {
      case "healthy":
        merkleBadge.textContent = "SHA-256 verified · Mirror A";
        merkleBadge.className = "badge badge-dual";
        merkleLog.textContent =
          "Block tile/roads/z14/8188/5448 matched expected digest 8b2d4fd4…c901. Ready for WebGL.";
        break;
      case "tampered":
        merkleBadge.textContent = "Digest mismatch · Quarantining Mirror A";
        merkleBadge.className = "badge badge-danger";
        merkleLog.textContent =
          "Mirror A returned altered byte at offset +412! Computed 9f4a10de… ≠ expected 8b2d4fd4… — payload rejected before decode.";
        break;
      case "quarantined":
        merkleBadge.textContent = "Failover · Retrying Mirror B";
        merkleBadge.className = "badge badge-warn";
        merkleLog.textContent =
          "Mirror A placed in exponential backoff. Fetching identical content hash 8b2d4fd4… from healthy Mirror B…";
        break;
      case "healed":
        merkleBadge.textContent = "Self-healed · Verified via Mirror B ✓";
        merkleBadge.className = "badge badge-dual";
        merkleLog.textContent =
          "Mirror B returned exact digest 8b2d4fd4…c901. Zero corrupted geometry ever reached the map canvas.";
        break;
    }
  };

  tamperBtn?.addEventListener("click", () => {
    if (tamperTimer) window.clearTimeout(tamperTimer);
    setMerkleState("tampered");
    onAnnounce(
      "Simulated tampered mirror: SHA-256 mismatch detected, failing over to healthy mirror.",
    );
    const delay = motionPaused ? 200 : 1200;
    tamperTimer = window.setTimeout(() => {
      setMerkleState("quarantined");
      tamperTimer = window.setTimeout(() => {
        setMerkleState("healed");
        onAnnounce(
          "Self-healed: Mirror B verified with matching SHA-256 digest.",
        );
      }, delay);
    }, delay);
  });

  resetBtn?.addEventListener("click", () => {
    if (tamperTimer) window.clearTimeout(tamperTimer);
    setMerkleState("healthy");
    onAnnounce("Merkle verification simulator reset to healthy state.");
  });
  setMerkleState("healthy");

  // ── 3. Multi-Origin Layer Stack (Tier 0 + OSL1 + z5 Shards + 3D) ────────────
  const stackScene = root.querySelector<HTMLElement>("[data-stack-scene]");
  const stackToggles = [
    ...root.querySelectorAll<HTMLButtonElement>("[data-stack-toggle]"),
  ];
  const stackCaption = root.querySelector<HTMLElement>("[data-stack-caption]");

  const LAYER_NOTES: Record<string, string> = {
    tier0:
      "Tier 0 (0.88 MiB) renders oceans, borders & 1,251 world cities instantly at 0 ms before any remote shard finishes opening.",
    ocean:
      "OSL1 replaces redundant open-sea polygons with 64-byte solid-ocean leaves while keeping crisp z14 coastlines along harbors and beaches.",
    shards:
      "Canonical z5 shards from different contributors stitch edge-to-edge on one WebGL camera with automatic priority clipping.",
    buildings:
      "Building heights extrude on GPU in the same TIL3 draw pass with zero extra HTTP fetches.",
  };

  const syncStack = (lastKey?: string) => {
    if (!stackScene) return;
    let enabledCount = 0;
    for (const btn of stackToggles) {
      const key = btn.dataset.stackToggle!;
      const active = btn.getAttribute("aria-pressed") === "true";
      if (active) enabledCount++;
      const layerEl = stackScene.querySelector<HTMLElement>(
        `[data-stack-layer="${key}"]`,
      );
      if (layerEl) {
        layerEl.classList.toggle("is-hidden", !active);
      }
    }
    if (stackCaption && lastKey && LAYER_NOTES[lastKey]) {
      stackCaption.textContent = `${LAYER_NOTES[lastKey]} (${enabledCount}/4 tiers active)`;
    }
  };

  for (const btn of stackToggles) {
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("aria-pressed") !== "true";
      btn.setAttribute("aria-pressed", String(next));
      syncStack(btn.dataset.stackToggle);
      onAnnounce(
        `${btn.textContent?.trim() ?? "Layer"} ${next ? "enabled" : "hidden"} in stack diagram.`,
      );
    });
  }
  syncStack("ocean");

  // ── 4. Dual Transport + Interactive XOR-8 FEC Packet Loss Simulator ─────────
  const lossSlider = root.querySelector<HTMLInputElement>("[data-fec-loss]");
  const lossValueEl = root.querySelector<HTMLElement>("[data-fec-loss-val]");
  const fecPacketsHost = root.querySelector<HTMLElement>("[data-fec-packets]");
  const fecOutcomeEl = root.querySelector<HTMLElement>("[data-fec-outcome]");

  const renderFec = (lossPct: number) => {
    if (lossValueEl) lossValueEl.textContent = `${lossPct}% packet loss`;
    if (!fecPacketsHost || !fecOutcomeEl) return;

    // Deterministic representative 8-data + 1-XOR-parity stripe at the chosen loss rate:
    // 0% -> 0 lost; 1-14% -> 1 lost (recovered instantly by XOR-8!); 15-25% -> 2 lost (1 selective resend)
    const droppedCount = lossPct === 0 ? 0 : lossPct <= 14 ? 1 : 2;
    const droppedIndices =
      droppedCount === 0 ? [] : droppedCount === 1 ? [3] : [2, 6];

    fecPacketsHost.replaceChildren();
    for (let i = 0; i < 8; i++) {
      const lost = droppedIndices.includes(i);
      const recovered = lost && droppedCount === 1;
      const pkt = document.createElement("span");
      pkt.className = `fec-pkt ${recovered ? "fec-recovered" : lost ? "fec-lost" : "fec-ok"}`;
      pkt.textContent = recovered ? `D${i}↺` : lost ? `D${i}✕` : `D${i}`;
      pkt.title = recovered
        ? `Datagram D${i} dropped on UDP — reconstructed instantly via P0 XOR parity`
        : lost
          ? `Datagram D${i} dropped (>1 loss in stripe — selective NACK retry)`
          : `Datagram D${i} received (1280 B MTU)`;
      fecPacketsHost.append(pkt);
    }
    const parity = document.createElement("span");
    parity.className = `fec-pkt fec-parity${droppedCount === 1 ? " is-active" : ""}`;
    parity.textContent = "P0⊕";
    parity.title = "Adaptive XOR-8 parity datagram (D0 ⊕ D1 ⊕ … ⊕ D7)";
    fecPacketsHost.append(parity);

    if (droppedCount === 0) {
      fecOutcomeEl.textContent =
        "Clean link: all 8 datagrams arrive in 1 flight; XOR-8 stays adaptive at 0% overhead.";
    } else if (droppedCount === 1) {
      fecOutcomeEl.textContent = `1 lost datagram (${lossPct}% loss): P0⊕ reconstructs D3 locally in <0.1 ms — 0 RTT retransmissions!`;
    } else {
      fecOutcomeEl.textContent = `2 lost datagrams in one stripe (${lossPct}% burst loss): selective NACK resends only D2 & D6 — never stalls other tiles.`;
    }
  };

  if (lossSlider) {
    renderFec(Number(lossSlider.value));
    lossSlider.addEventListener("input", () => {
      renderFec(Number(lossSlider.value));
    });
  }

  applyMotionState();

  return {
    updateLiveTelemetry(t: LiveMapTelemetry) {
      if (liveBytesEl) {
        liveBytesEl.textContent = formatBytesCompact(t.bytesFetched);
      }
      if (liveRatioEl) {
        const pct =
          t.totalHostedNetworkBytes > 0
            ? (t.bytesFetched / t.totalHostedNetworkBytes) * 100
            : 0;
        const pctLabel =
          pct === 0
            ? "0%"
            : pct < 0.001
              ? "<0.001%"
              : `${pct.toFixed(pct < 0.1 ? 3 : 2)}%`;
        liveRatioEl.textContent =
          t.totalHostedNetworkBytes > 0
            ? `${pctLabel} of ${formatBytesCompact(t.totalHostedNetworkBytes)} discovered`
            : "0% · discovering network shards…";
      }
      if (liveLastEl && t.lastKey) {
        liveLastEl.textContent = `${t.lastKey}${t.lastBytes > 0 ? ` (${formatBytesCompact(t.lastBytes)})` : ""}`;
      }
    },
    setMotionPaused(paused: boolean) {
      motionPaused = paused;
      applyMotionState();
    },
    dispose() {
      if (stageTimer) window.clearInterval(stageTimer);
      if (tamperTimer) window.clearTimeout(tamperTimer);
    },
  };
}
