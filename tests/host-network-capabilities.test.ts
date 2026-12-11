import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoverageCell } from "../apps/host/src/host-api";
import {
  CAPABILITY_PROFILES,
  buildContributeItemsPayload,
  capabilityShortLabel,
  capabilityToCreateTemplate,
  createNetworkController,
  describeCellCompileAction,
  estimateCellCapabilityBytes,
  familiesSatisfyCapability,
  normalizeCapabilityProfile,
} from "../apps/host/src/host-network";
import {
  confirmStorage,
  formatStorageWarningBreakdown,
  type StorageWarningPayload,
} from "../apps/host/src/host-storage";

const REPO_ROOT = join(import.meta.dir, "..");
const GIB = 1024 ** 3;

function makeCell(overrides: Partial<CoverageCell> = {}): CoverageCell {
  return {
    shard: "z5/15/10",
    x: 15,
    y: 10,
    continent: "europe",
    label: "Britain & Ireland (London · Dublin · Manchester)",
    bounds: [-11.25, 48.92, 0, 55.78],
    hosterCount: 0,
    tier: "gap",
    localHosted: false,
    estimatedBytes: Math.round(4.0 * GIB),
    estimatedGeometryBytes: Math.round(4.0 * GIB),
    estimatedFullStackBytes: Math.round(22.0 * GIB),
    canMirror: false,
    canCompile: true,
    canCompileForContinent: true,
    hosters: [],
    ...overrides,
  };
}

describe("Host Network capability profiles & size estimation", () => {
  test("exposes all 5 calibrated capability profiles with exact templates and ratios", () => {
    expect(CAPABILITY_PROFILES.map((p) => p.id)).toEqual([
      "geometry",
      "geometry-driving",
      "nav-driving",
      "nav-full",
      "full-stack",
    ]);
    expect(CAPABILITY_PROFILES.map((p) => p.ratio)).toEqual([
      1.0, 1.2, 1.68, 2.7, 5.5,
    ]);
    expect(capabilityToCreateTemplate("geometry")).toBe("world-geometry");
    expect(capabilityToCreateTemplate("geometry-driving")).toBe(
      "world-geometry-driving",
    );
    expect(capabilityToCreateTemplate("nav-driving")).toBe("world-nav-driving");
    expect(capabilityToCreateTemplate("nav-full")).toBe("regional-nav");
    expect(capabilityToCreateTemplate("full-stack")).toBe("regional-full");
    expect(normalizeCapabilityProfile("routing")).toBe("nav-full");
    expect(normalizeCapabilityProfile("unknown")).toBe("geometry");
    expect(capabilityShortLabel("full-stack")).toBe("Full Stack");
    expect(capabilityShortLabel("nav-full")).toBe("Full Nav");
  });

  test("estimateCellCapabilityBytes prefers server-provided fields and falls back cleanly to geometry ratios", () => {
    const geomBytes = 4 * GIB;
    const withoutServerTiers = makeCell({
      estimatedGeometryBytes: geomBytes,
      estimatedFullStackBytes: 0,
    });
    expect(estimateCellCapabilityBytes(withoutServerTiers, "geometry")).toBe(
      geomBytes,
    );
    expect(
      estimateCellCapabilityBytes(withoutServerTiers, "geometry-driving"),
    ).toBe(Math.round(geomBytes * 1.2));
    expect(estimateCellCapabilityBytes(withoutServerTiers, "nav-driving")).toBe(
      Math.round(geomBytes * 1.68),
    );
    expect(estimateCellCapabilityBytes(withoutServerTiers, "nav-full")).toBe(
      Math.round(geomBytes * 2.7),
    );
    expect(estimateCellCapabilityBytes(withoutServerTiers, "full-stack")).toBe(
      Math.round(geomBytes * 5.5),
    );

    const withServerTiers = makeCell({
      estimatedGeometryBytes: geomBytes,
      estimatedGeometryDrivingBytes: Math.round(4.9 * GIB),
      estimatedNavDrivingBytes: Math.round(6.8 * GIB),
      estimatedNavFullBytes: Math.round(10.9 * GIB),
      estimatedFullStackBytes: Math.round(23.1 * GIB),
    });
    expect(
      estimateCellCapabilityBytes(withServerTiers, "geometry-driving"),
    ).toBe(Math.round(4.9 * GIB));
    expect(estimateCellCapabilityBytes(withServerTiers, "nav-driving")).toBe(
      Math.round(6.8 * GIB),
    );
    expect(estimateCellCapabilityBytes(withServerTiers, "nav-full")).toBe(
      Math.round(10.9 * GIB),
    );
    expect(estimateCellCapabilityBytes(withServerTiers, "full-stack")).toBe(
      Math.round(23.1 * GIB),
    );
  });

  test("familiesSatisfyCapability accurately distinguishes geometry, driving, nav, and full-stack tiers", () => {
    const geomOnly = ["tile:land", "tile:roads"];
    expect(familiesSatisfyCapability(geomOnly, "geometry")).toBe(true);
    expect(familiesSatisfyCapability(geomOnly, "geometry-driving")).toBe(false);
    expect(familiesSatisfyCapability(geomOnly, "full-stack")).toBe(false);

    const geomDriving = ["tile:land", "routing:driving"];
    expect(familiesSatisfyCapability(geomDriving, "geometry-driving")).toBe(
      true,
    );
    expect(familiesSatisfyCapability(geomDriving, "nav-driving")).toBe(false);

    const navDriving = ["tile:land", "routing:driving", "search:places"];
    expect(familiesSatisfyCapability(navDriving, "nav-driving")).toBe(true);
    expect(familiesSatisfyCapability(navDriving, "nav-full")).toBe(false);

    const navFull = [
      "tile:land",
      "routing:driving",
      "routing:cycling",
      "routing:walking",
      "search:places",
    ];
    expect(familiesSatisfyCapability(navFull, "nav-full")).toBe(true);
    expect(familiesSatisfyCapability(navFull, "full-stack")).toBe(false);

    const fullStack = [...navFull, "ai:scene", "features:objects"];
    expect(familiesSatisfyCapability(fullStack, "full-stack")).toBe(true);
  });

  test("describeCellCompileAction handles compile, upgrade, continent-aware PBF gating, and Create fallback", () => {
    const coverageWithNaPbf = {
      localPbfSources: [
        { id: "na", name: "north-america.osm.pbf", kind: "north-america", bytes: 18 * GIB },
      ],
    };

    // Unhosted cell with covering PBF -> direct compile
    const unhosted = makeCell({
      localHosted: false,
      canCompile: true,
      canCompileForContinent: true,
    });
    const compileState = describeCellCompileAction(
      unhosted,
      "nav-driving",
      coverageWithNaPbf,
    );
    expect(compileState.shouldCompileDirectly).toBe(true);
    expect(compileState.isUpgrade).toBe(false);
    expect(compileState.buttonLabel).toBe("Compile this shard");
    expect(compileState.template).toBe("world-nav-driving");

    // Unhosted cell WITHOUT covering PBF (continent mismatch) -> Open in Create with template
    const wrongContinent = makeCell({
      continent: "asia",
      localHosted: false,
      canCompile: false,
      canCompileForContinent: false,
    });
    const fallbackState = describeCellCompileAction(
      wrongContinent,
      "full-stack",
      coverageWithNaPbf,
    );
    expect(fallbackState.shouldCompileDirectly).toBe(false);
    expect(fallbackState.buttonLabel).toBe("Open in Create…");
    expect(fallbackState.template).toBe("regional-full");

    // Locally hosted geometry shard -> geometry stays hosted, richer tier offers Upgrade shard
    const localGeomCell = makeCell({
      localHosted: true,
      canCompile: false,
      canCompileForContinent: true,
      hosters: [
        {
          pubkeyHex: "a".repeat(64),
          npub: "npub1local",
          name: "Local Host",
          local: true,
          families: ["tile:land", "tile:roads"],
          canMirror: false,
        },
      ],
    });
    const sameTier = describeCellCompileAction(
      localGeomCell,
      "geometry",
      coverageWithNaPbf,
    );
    expect(sameTier.localAlreadyCovers).toBe(true);
    expect(sameTier.isUpgrade).toBe(false);
    expect(sameTier.shouldCompileDirectly).toBe(false);
    expect(sameTier.buttonLabel).toBe("Open in Create…");
    expect(sameTier.estimateText).toContain("hosted");

    const upgradeTier = describeCellCompileAction(
      localGeomCell,
      "full-stack",
      coverageWithNaPbf,
    );
    expect(upgradeTier.localAlreadyCovers).toBe(false);
    expect(upgradeTier.isUpgrade).toBe(true);
    expect(upgradeTier.shouldCompileDirectly).toBe(true);
    expect(upgradeTier.buttonLabel).toBe("Upgrade shard");
    expect(upgradeTier.estimateText).toContain("upgrade");
    expect(upgradeTier.template).toBe("regional-full");

    // Backwards-compatible fallback when backend omits canCompileForContinent
    const legacyLocalCell = makeCell({
      localHosted: true,
      canCompile: false,
      canCompileForContinent: undefined,
      hosters: [
        {
          pubkeyHex: "a".repeat(64),
          npub: "npub1local",
          name: "Local Host",
          local: true,
          families: ["tile:land"],
          canMirror: false,
        },
      ],
    });
    const legacyUpgrade = describeCellCompileAction(
      legacyLocalCell,
      "nav-full",
      coverageWithNaPbf,
    );
    expect(legacyUpgrade.shouldCompileDirectly).toBe(true);
    expect(legacyUpgrade.buttonLabel).toBe("Upgrade shard");
  });

  test("buildContributeItemsPayload preserves item family and falls back cleanly", () => {
    const items = buildContributeItemsPayload(
      {
        family: "nav-driving",
        items: [
          {
            shard: "z5/8/11",
            action: "compile",
            family: "full-stack",
            estimatedBytes: 10 * GIB,
          },
          {
            shard: "z5/9/11",
            action: "compile",
            estimatedBytes: 6 * GIB,
          },
        ],
      },
      "geometry",
    );
    expect(items[0]?.family).toBe("full-stack");
    expect(items[1]?.family).toBe("nav-driving");

    const fallbackItems = buildContributeItemsPayload(
      {
        family: "",
        items: [{ shard: "z5/8/12", action: "compile", estimatedBytes: 3 * GIB }],
      },
      "geometry-driving",
    );
    expect(fallbackItems[0]?.family).toBe("geometry-driving");
  });

  test("createNetworkController sends selected capability for Auto-Planner, Upgrade shard, and Create fallback", async () => {
    class MockDomEl {
      tagName: string;
      id = "";
      className = "";
      value = "";
      hidden = false;
      disabled = false;
      type = "";
      dataset: Record<string, string> = {};
      style: Record<string, string> = {};
      attrs = new Map<string, string>();
      children: MockDomEl[] = [];
      parentNode: MockDomEl | null = null;
      onclick: (() => any) | null = null;
      private _text = "";
      private listeners = new Map<string, Array<(e: any) => any>>();

      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      get textContent(): string {
        return this.children.length
          ? this._text + this.children.map((c) => c.textContent).join("")
          : this._text;
      }
      set textContent(v: string) {
        this._text = v;
        this.children = [];
      }
      get firstElementChild() {
        return this.children[0] ?? null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      append(...nodes: Array<MockDomEl | string>) {
        for (const n of nodes) {
          if (typeof n === "string") this._text += n;
          else {
            n.parentNode = this;
            this.children.push(n);
          }
        }
      }
      replaceChildren(...nodes: MockDomEl[]) {
        this.children = [];
        this._text = "";
        this.append(...nodes);
      }
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(
          (c) => c !== this,
        );
        this.parentNode = null;
      }
      addEventListener(type: string, fn: (e: any) => any) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      async dispatch(type: string, event: any = {}) {
        for (const fn of this.listeners.get(type) ?? []) {
          await fn({ preventDefault() {}, ...event });
        }
      }
      querySelector(_sel: string): MockDomEl | null {
        return null;
      }
      querySelectorAll(_sel: string): MockDomEl[] {
        return [];
      }
    }

    const byId = new Map<string, MockDomEl>();
    const make = (id: string, tag = "div", value = "") => {
      const el = new MockDomEl(tag);
      el.id = id;
      el.value = value;
      byId.set(id, el);
      return el;
    };

    const body = new MockDomEl("body");
    const cellTitle = make("net-cell-title", "h3");
    const cellMeta = make("net-cell-meta", "p");
    const cellHosters = make("net-cell-hosters", "div");
    const cellActions = make("net-cell-actions", "div");
    const cellCapability = make("net-cell-capability", "select", "geometry");
    const cellCapEstimate = make("net-cell-cap-estimate", "span");
    const cellMirror = make("net-cell-mirror", "button");
    const cellCompile = make("net-cell-compile", "button");
    const heatmapContainer = make("net-heatmap-container", "div");
    const plannerForm = make("net-planner-form", "form");
    const budgetInput = make("net-budget-gb", "input", "80");
    const capabilitySelect = make("net-capability-select", "select", "full-stack");
    const strategySelect = make("net-strategy", "select", "fill-gaps");
    const continentSelect = make("net-continent-select", "select", "europe");
    const planPreview = make("net-plan-preview", "div");
    const planSummary = make("net-plan-summary", "strong");
    const planBreakdown = make("net-plan-breakdown", "p");
    const planList = make("net-plan-list", "ul");
    const planQueueBtn = make("net-plan-queue-btn", "button");
    const planStatus = make("net-plan-status", "p");
    make("net-impact-hosted", "strong");
    make("net-impact-bytes", "small");
    make("net-impact-reliant", "strong");
    make("net-impact-covered", "strong");

    const prevDocument = (globalThis as any).document;
    const prevFetch = globalThis.fetch;
    const prevCss = (globalThis as any).CSS;
    const requests: Array<{ url: string; method: string; body?: any }> = [];
    const fallbackCalls: Array<{ shard: string; template?: string }> = [];

    const localGeomCell = makeCell({
      shard: "z5/15/10",
      continent: "europe",
      localHosted: true,
      canCompile: false,
      canCompileForContinent: true,
      estimatedGeometryBytes: 4 * GIB,
      estimatedFullStackBytes: 22 * GIB,
      hosterCount: 1,
      tier: "fragile",
      hosters: [
        {
          pubkeyHex: "a".repeat(64),
          npub: "npub1local",
          name: "Local Host",
          local: true,
          families: ["tile:land", "tile:roads"],
          canMirror: false,
        },
      ],
    });
    const remoteJapanCell = makeCell({
      shard: "z5/28/12",
      x: 28,
      y: 12,
      continent: "asia",
      label: "Central Honshu Japan",
      localHosted: false,
      canCompile: false,
      canCompileForContinent: false,
      estimatedGeometryBytes: 3.8 * GIB,
      estimatedNavDrivingBytes: 6.4 * GIB,
      hosterCount: 0,
      tier: "gap",
      hosters: [],
    });

    (globalThis as any).CSS = { escape: (s: string) => s };
    (globalThis as any).document = {
      body,
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: () => [],
      createElement: (tag: string) => new MockDomEl(tag),
      createElementNS: (_ns: string, tag: string) => new MockDomEl(tag),
      dispatchEvent: () => true,
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const bodyJson =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body: bodyJson });

      if (url.startsWith("/admin/network/coverage")) {
        return new Response(
          JSON.stringify({
            family: "all",
            summary: {
              totalInhabitedCells: 2,
              coveredCells: 1,
              uncoveredCells: 1,
              fragileCells: 1,
              growingCells: 0,
              healthyCells: 0,
              localHostedShards: 1,
              localHostedBytes: 4 * GIB,
              singleHosterReliantCells: 1,
            },
            continents: [],
            cells: [localGeomCell, remoteJapanCell],
            localPbfSources: [
              { id: "eu", name: "europe.osm.pbf", kind: "europe", bytes: 30 * GIB },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "/admin/federation") {
        return new Response(JSON.stringify({ peers: [] }), { status: 200 });
      }
      if (url === "/admin/network/contribute-plan") {
        return new Response(
          JSON.stringify({
            budgetGb: 80,
            budgetBytes: 80 * GIB,
            strategy: "fill-gaps",
            family: bodyJson.family,
            continent: "europe",
            totalEstimatedBytes: 22 * GIB,
            totalEstimatedGb: 22,
            mirrorCount: 0,
            compileCount: 1,
            items: [
              {
                shard: "z5/15/10",
                label: "Britain & Ireland",
                continent: "europe",
                action: "compile",
                estimatedBytes: 22 * GIB,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "/admin/network/contribute") {
        return new Response(
          JSON.stringify({
            ok: true,
            queuedMirrors: [],
            queuedBuilds: ["job-1"],
            skipped: [],
          }),
          { status: 202 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    try {
      const controller = createNetworkController({
        validation: {
          validateForm: () => true,
          syncControl: () => {},
        } as any,
        refreshPreparations: async () => {},
        onCompileShard: (shard, template) => {
          fallbackCalls.push({ shard, template });
        },
      });

      await controller.refresh();
      expect(cellTitle.textContent).toContain("z5/15/10");
      expect(cellMeta.textContent).toContain("europe");
      expect(cellActions.hidden).toBe(false);
      expect(cellHosters.children.length).toBe(1);
      expect(cellMirror.hidden).toBe(true);
      expect(cellCompile.textContent).toBe("Open in Create…");
      expect(cellCapEstimate.textContent).toContain("hosted");

      // Switch Shard Inspector capability to full-stack -> Upgrade shard
      cellCapability.value = "full-stack";
      await cellCapability.dispatch("change");
      expect(cellCompile.textContent).toBe("Upgrade shard");
      expect(cellCapEstimate.textContent).toContain("upgrade");

      await cellCompile.onclick?.();
      const upgradeReq = requests.find(
        (r) => r.url === "/admin/network/contribute",
      );
      expect(upgradeReq?.body).toEqual({
        items: [{ shard: "z5/15/10", action: "compile", family: "full-stack" }],
        autoPruneScratch: true,
        autoUpdateManifest: true,
      });

      // Click the non-compilable Japan cell on the SVG heatmap, choose nav-driving, click Compile -> fallback with template
      const svg = heatmapContainer.children[0]!;
      const cellsGroup = svg.children[2]!;
      const japanCellNode = cellsGroup.children.find(
        (g) => g.getAttribute("data-shard") === "z5/28/12",
      )!;
      await japanCellNode.dispatch("click");
      cellCapability.value = "nav-driving";
      await cellCapability.dispatch("change");
      expect(cellCompile.textContent).toBe("Open in Create…");
      await cellCompile.onclick?.();
      expect(fallbackCalls).toEqual([
        { shard: "z5/28/12", template: "world-nav-driving" },
      ]);

      // Submit Donate Storage Auto-Planner with capabilitySelect = full-stack (NOT activeFamily="all")
      expect(budgetInput.value).toBe("80");
      expect(capabilitySelect.value).toBe("full-stack");
      expect(strategySelect.value).toBe("fill-gaps");
      expect(continentSelect.value).toBe("europe");
      await plannerForm.dispatch("submit");
      const planReq = requests.find(
        (r) => r.url === "/admin/network/contribute-plan",
      );
      expect(planReq?.body.family).toBe("full-stack");
      expect(planPreview.hidden).toBe(false);
      expect(planSummary.textContent).toContain("Full Stack");
      expect(planBreakdown.textContent).toContain("1 PBF compile");
      expect(planList.textContent).toContain("Compile · Full Stack");
      expect(planStatus.textContent).toBe("");

      // Queue Contribution preserves family fallback from plan/select
      await planQueueBtn.dispatch("click");
      const queueReqs = requests.filter(
        (r) => r.url === "/admin/network/contribute",
      );
      expect(queueReqs.length).toBe(2);
      expect(queueReqs[1]?.body.items[0].family).toBe("full-stack");
    } finally {
      // Clear any toast auto-hide timers
      for (const region of body.children) {
        for (const toast of [...region.children]) {
          const dismiss = toast.children[1];
          await dismiss?.dispatch("click");
          dismiss?.onclick?.();
        }
      }
      (globalThis as any).document = prevDocument;
      globalThis.fetch = prevFetch;
      (globalThis as any).CSS = prevCss;
    }
  });
});

describe("Storage warning confirmation dialog", () => {
  test("formatStorageWarningBreakdown formats single-shard and multi-shard breakdowns cleanly", () => {
    expect(
      formatStorageWarningBreakdown({
        estimatedBytes: 38.7 * GIB,
        availableBytes: 30 * GIB,
      }),
    ).toBeNull();

    const batchBreakdown = formatStorageWarningBreakdown({
      estimatedBytes: 38.7 * GIB,
      availableBytes: 30 * GIB,
      outputBytes: 19.9 * GIB,
      scratchBytes: 6.8 * GIB,
      reserveBytes: 12 * GIB,
      shardCount: 6,
    });
    expect(batchBreakdown).toContain("output");
    expect(batchBreakdown).toContain("peak scratch");
    expect(batchBreakdown).toContain("disk reserve");

    const singleBreakdown = formatStorageWarningBreakdown({
      estimatedBytes: 22.5 * GIB,
      availableBytes: 20 * GIB,
      outputBytes: 3.76 * GIB,
      scratchBytes: 6.77 * GIB,
      reserveBytes: 12 * GIB,
      shardCount: 1,
    });
    expect(singleBreakdown).toContain("output");
    expect(singleBreakdown).toContain("scratch");
    expect(singleBreakdown).not.toContain("peak scratch");
    expect(singleBreakdown).toContain("disk reserve");
  });

  test("confirmStorage renders accessible modal dialog with breakdown and Host Console button classes", async () => {
    class MockEl {
      tagName: string;
      id = "";
      className = "";
      textContent = "";
      type = "";
      autofocus = false;
      returnValue = "";
      attrs = new Map<string, string>();
      children: MockEl[] = [];
      parentNode: MockEl | null = null;
      focused = false;
      modalShown = false;
      onclick: (() => void) | null = null;
      onclose: (() => void) | null = null;

      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      append(...nodes: MockEl[]) {
        for (const n of nodes) {
          n.parentNode = this;
          this.children.push(n);
        }
      }
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(
          (c) => c !== this,
        );
        this.parentNode = null;
      }
      focus() {
        this.focused = true;
      }
      showModal() {
        this.modalShown = true;
      }
      close(val = "") {
        this.returnValue = val;
        this.onclose?.();
      }
    }

    const body = new MockEl("body");
    const prevDocument = (globalThis as any).document;
    (globalThis as any).document = {
      body,
      createElement: (tag: string) => new MockEl(tag),
    };

    try {
      const warning: StorageWarningPayload = {
        estimatedBytes: 38.7 * GIB,
        availableBytes: 30 * GIB,
        outputBytes: 19.9 * GIB,
        scratchBytes: 6.8 * GIB,
        reserveBytes: 12 * GIB,
        shardCount: 6,
      };
      const pending = confirmStorage(warning);
      expect(body.children.length).toBe(1);
      const dialog = body.children[0]!;
      expect(dialog.tagName).toBe("DIALOG");
      expect(dialog.className).toContain("amend-dialog");
      expect(dialog.modalShown).toBe(true);
      expect(dialog.getAttribute("aria-labelledby")).toBe("storage-warning-title");
      expect(dialog.getAttribute("aria-describedby")).toBe("storage-warning-note");
      expect(dialog.getAttribute("role")).toBeNull();
      expect(dialog.getAttribute("aria-modal")).toBeNull();

      const breakdown = dialog.children.find((c) =>
        c.className.includes("hc-dialog-breakdown"),
      );
      expect(breakdown).toBeDefined();
      expect(breakdown!.textContent).toContain("peak scratch");

      const actionRow = dialog.children.find((c) =>
        c.className.includes("hc-dialog-actions"),
      );
      expect(actionRow).toBeDefined();
      expect(actionRow!.className).toContain("hc-row");
      expect(actionRow!.children.length).toBe(2);
      const [cancelBtn, startBtn] = actionRow!.children;
      expect(cancelBtn!.className).toContain("hc-btn-secondary");
      expect(cancelBtn!.autofocus).toBe(true);
      expect(cancelBtn!.focused).toBe(true);
      expect(startBtn!.className).toContain("hc-btn-primary");

      startBtn!.onclick?.();
      expect(await pending).toBe(true);
      expect(dialog.returnValue).toBe("");
      expect(body.children.length).toBe(0);

      // Verify cancel path without breakdown fields
      const pendingCancel = confirmStorage({
        estimatedBytes: 25 * GIB,
        availableBytes: 20 * GIB,
      });
      const dialog2 = body.children[0]!;
      expect(
        dialog2.children.find((c) => c.className.includes("hc-dialog-breakdown")),
      ).toBeUndefined();
      const actionRow2 = dialog2.children.find((c) =>
        c.className.includes("hc-dialog-actions"),
      )!;
      actionRow2.children[0]!.onclick?.();
      expect(await pendingCancel).toBe(false);
    } finally {
      (globalThis as any).document = prevDocument;
    }
  });
});

describe("Host Console HTML & CSS capability controls and modal styles", () => {
  test("apps/host/index.html exposes capability pickers in Auto-Planner and Shard Inspector", async () => {
    const html = await readFile(join(REPO_ROOT, "apps/host/index.html"), "utf8");

    expect(html).toContain('id="net-capability-select"');
    expect(html).toContain('for="net-capability-select"');
    expect(html).toContain('id="net-cell-capability"');
    expect(html).toContain('for="net-cell-capability"');
    expect(html).toContain('id="net-cell-cap-estimate"');

    for (const profile of CAPABILITY_PROFILES) {
      const pattern = new RegExp(
        `<option[^>]*value="${profile.id}"[^>]*>${profile.optionLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}<\\/option>`,
        "g",
      );
      const matches = [...html.matchAll(pattern)];
      expect(matches.length).toBeGreaterThanOrEqual(2);
    }
  });

  test("apps/host/workbench.css styles dialog.amend-dialog with scroll-chaining containment and action row", async () => {
    const css = await readFile(
      join(REPO_ROOT, "apps/host/workbench.css"),
      "utf8",
    );
    expect(css).toContain("dialog.amend-dialog");
    expect(css).toContain("dialog.amend-dialog:modal");
    expect(css).toContain("dialog.amend-dialog::backdrop");
    expect(css).toContain("overscroll-behavior: contain");
    expect(css).toContain(".hc-dialog-actions");
    expect(css).toContain(".hc-dialog-breakdown");
    expect(css).toContain(".hc-cell-cap-picker");
  });

  test("modified host modules contain zero unsafe innerHTML/insertAdjacentHTML", async () => {
    for (const rel of [
      "apps/host/src/host-network.ts",
      "apps/host/src/host-storage.ts",
    ]) {
      const src = await readFile(join(REPO_ROOT, rel), "utf8");
      expect(src).not.toMatch(/\binnerHTML\b/);
      expect(src).not.toMatch(/\binsertAdjacentHTML\b/);
    }
  });
});
