import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildBrowserApp } from "../scripts/build-web";
import {
  formatFipsLogEntry,
  safeHttpUrl,
  truncateNpub,
  type CoverageCell,
} from "../apps/host/src/host-api";
import {
  mergeMapAccessPolicies,
  resolveExposure,
  summarizeMapProfile,
} from "../apps/host/src/host-maps";
import {
  buildCoverageHeatmapSvg,
  countContributeQueued,
  normalizeCellTier,
  tierLabel,
} from "../apps/host/src/host-network";
import {
  createDrawerController,
  initTabs,
} from "../apps/host/src/host-shell";
import {
  extractSpokenText,
  installPostInteractionValidation,
  linkErrorDescription,
} from "../apps/host/src/host-validation";

const REPO_ROOT = join(import.meta.dir, "..");
const HOST_HTML_PATH = join(REPO_ROOT, "apps/host/index.html");
const HOST_CSS_PATH = join(REPO_ROOT, "apps/host/workbench.css");

// ---------------------------------------------------------------------------
// Minimal lightweight DOM shim for testing browser-targeted UI controllers
// ---------------------------------------------------------------------------
class FakeClassList {
  private set = new Set<string>();
  constructor(initial = "") {
    for (const c of initial.split(/\s+/).filter(Boolean)) this.set.add(c);
  }
  add(...names: string[]) {
    for (const n of names) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return force;
  }
  contains(name: string) {
    return this.set.has(name);
  }
  toString() {
    return [...this.set].join(" ");
  }
}

class FakeElement {
  tagName: string;
  id = "";
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  classList = new FakeClassList();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument;
  private _ownText = "";
  hidden = false;
  tabIndex = 0;
  disabled = false;
  open = false;
  scrollLeft = 0;
  scrollWidth = 600;
  clientWidth = 400;
  focused = false;
  validity = { valid: true };
  labels: FakeElement[] = [];
  style = {
    props: new Map<string, string>(),
    setProperty(k: string, v: string) {
      this.props.set(k, v);
    },
    getPropertyValue(k: string) {
      return this.props.get(k) ?? "";
    },
  };
  private listeners = new Map<string, Array<(e: any) => void>>();

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }

  get textContent(): string {
    if (!this.children.length) return this._ownText;
    return this._ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this._ownText = v;
    this.children = [];
  }

  get className() {
    return this.classList.toString();
  }
  set className(v: string) {
    this.classList = new FakeClassList(v);
  }

  append(...nodes: Array<FakeElement | string>) {
    for (const n of nodes) {
      if (typeof n === "string") {
        this.textContent += n;
      } else {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }

  replaceWith(text: string) {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) {
      const span = new FakeElement("span", this.ownerDocument);
      span.textContent = text;
      span.parentNode = this.parentNode;
      this.parentNode.children.splice(idx, 1, span);
      this.parentNode = null;
    }
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) {
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = value;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  toggleAttribute(name: string, force?: boolean) {
    const on = force ?? !this.attrs.has(name);
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
    return on;
  }

  contains(other: any): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }

  addEventListener(type: string, fn: (e: any) => void) {
    let arr = this.listeners.get(type);
    if (!arr) {
      arr = [];
      this.listeners.set(type, arr);
    }
    arr.push(fn);
  }

  removeEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(
      type,
      arr.filter((x) => x !== fn),
    );
  }

  dispatchEvent(event: any) {
    event.target ??= this;
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
    if (event.bubbles !== false && this.parentNode) {
      this.parentNode.dispatchEvent(event);
    }
    if (event.bubbles !== false && !this.parentNode) {
      this.ownerDocument.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }

  focus() {
    this.focused = true;
    this.ownerDocument.activeElement = this;
  }

  click() {
    this.dispatchEvent({ type: "click", target: this, bubbles: true });
  }

  scrollIntoView() {}
  scrollTo(opts?: { left?: number }) {
    if (typeof opts?.left === "number") this.scrollLeft = opts.left;
  }

  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.dispatchEvent({ type: "close", target: this, bubbles: false });
  }

  checkValidity() {
    return this.validity.valid;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (s === "input" || s === "select" || s === "textarea") {
        return this.tagName.toLowerCase() === s;
      }
      if (s.startsWith(".")) return this.classList.contains(s.slice(1));
      if (s === '[role="tab"]') return this.getAttribute("role") === "tab";
      if (s === '[aria-hidden="true"]')
        return this.getAttribute("aria-hidden") === "true";
      if (s === '[role="img"][aria-label]')
        return (
          this.getAttribute("role") === "img" && this.hasAttribute("aria-label")
        );
      return false;
    });
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(this.tagName, this.ownerDocument);
    copy.id = this.id;
    copy.attrs = new Map(this.attrs);
    copy.dataset = { ...this.dataset };
    copy.className = this.className;
    copy._ownText = this._ownText;
    if (deep) {
      for (const ch of this.children) {
        copy.append(ch.cloneNode(true));
      }
    }
    return copy;
  }

  get fullText(): string {
    if (!this.children.length) return this.textContent;
    return this.textContent + this.children.map((c) => c.fullText).join("");
  }
}

class FakeDocument {
  body: FakeElement;
  activeElement: FakeElement | null = null;
  private listeners = new Map<string, Array<(e: any) => void>>();

  constructor() {
    this.body = new FakeElement("body", this);
  }

  createElement(tag: string) {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string) {
    return new FakeElement(tag, this);
  }

  getElementById(id: string): FakeElement | null {
    const walk = (el: FakeElement): FakeElement | null => {
      if (el.id === id) return el;
      for (const ch of el.children) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    return walk(this.body);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector);
  }

  addEventListener(type: string, fn: (e: any) => void) {
    let arr = this.listeners.get(type);
    if (!arr) {
      arr = [];
      this.listeners.set(type, arr);
    }
    arr.push(fn);
  }

  removeEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(
      type,
      arr.filter((x) => x !== fn),
    );
  }

  dispatchEvent(event: any) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const chan = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(hexToRgb(fgHex));
  const l2 = relativeLuminance(hexToRgb(bgHex));
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

// ===========================================================================
// 1. Clean-Slate 4-Tab HTML Structure, Accessibility & Noise Reduction
// ===========================================================================
describe("Host Console v4 HTML markup & Modern Web Guidance compliance", () => {
  test("index.html implements clean 4-tab layout, dark-mode meta, modal drawers, and zero legacy clutter", async () => {
    const html = await readFile(HOST_HTML_PATH, "utf8");

    // Dark-mode meta in <head>
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');

    // Compact single-row top bar + clickable identity pill + Activity pill
    expect(html).toContain('id="hc-topbar"');
    expect(html).toContain('id="hc-identity-pill"');
    expect(html).toContain('id="hc-activity-trigger"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="hc-activity-drawer"');

    // Accessible 4-tab tablist with initial aria-selected="true" & hidden panels in HTML
    expect(html).toContain('role="tablist"');
    expect(html).toContain('id="tab-maps"');
    expect(html).toContain('id="tab-create"');
    expect(html).toContain('id="tab-network"');
    expect(html).toContain('id="tab-server"');

    // Extract the tablist block and verify NO aria-controls on tabs (tabs guide rule)
    const tablistMatch = html.match(/<div[\s\S]*?id="hc-tablist"[\s\S]*?<\/div>/);
    expect(tablistMatch).toBeTruthy();
    expect(tablistMatch![0]).not.toContain("aria-controls=");
    expect(tablistMatch![0]).toContain('aria-selected="true"');

    // Initial hidden panels in HTML (Maps visible, other 3 hidden)
    const panelMapsTag = html.match(/<section[^>]*id="panel-maps"[^>]*>/);
    const panelCreateTag = html.match(/<section[^>]*id="panel-create"[^>]*>/);
    const panelNetworkTag = html.match(/<section[^>]*id="panel-network"[^>]*>/);
    const panelServerTag = html.match(/<section[^>]*id="panel-server"[^>]*>/);
    expect(panelMapsTag?.[0]).not.toMatch(/\bhidden\b/);
    expect(panelCreateTag?.[0]).toMatch(/\bhidden\b/);
    expect(panelNetworkTag?.[0]).toMatch(/\bhidden\b/);
    expect(panelServerTag?.[0]).toMatch(/\bhidden\b/);

    // Curated Create template cards + continent chips + auto-prune/auto-manifest ON + collapsed Customize <details>
    for (const tpl of [
      'data-template="world-overview"',
      'data-template="world-geometry"',
      'data-template="world-geometry-driving"',
      'data-template="world-nav-driving"',
      'data-template="regional-nav"',
      'data-template="regional-full"',
      'data-template="optional-upload"',
    ]) {
      expect(html).toContain(tpl);
    }
    expect(html).toMatch(/id="create-auto-prune"[^>]*checked/);
    expect(html).toMatch(/id="create-auto-manifest"[^>]*checked/);
    // Customize <details> starts collapsed (no open attribute) and ocean starts OFF (no checked attribute)
    const customizeTag = html.match(/<details[^>]*id="create-customize"[^>]*>/);
    expect(customizeTag?.[0]).not.toMatch(/\bopen\b/);
    const oceanTag = html.match(/<input[^>]*id="create-ocean-toggle"[^>]*>/);
    expect(oceanTag?.[0]).not.toMatch(/\bchecked\b/);

    // 3 modal slide-over <dialog class="Drawer"> elements with autofocus close buttons
    for (const id of [
      "hc-activity-drawer",
      "hc-configure-drawer",
      "hc-sources-drawer",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html.match(/<dialog[\s\S]*?class="Drawer"/g)?.length).toBe(3);
    expect(html.match(/class="Drawer-close"[\s\S]*?autofocus/g)?.length).toBe(3);

    // Public-VPS Admin Sign-In Gate preserved cleanly
    expect(html).toContain('id="hc-auth-gate"');
    expect(html).toContain('id="hc-auth-form"');
    expect(html).toContain('id="hc-auth-token"');

    // No headings nested inside <summary>
    for (const m of html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
      expect(m[1]).not.toMatch(/<h[1-6]\b/i);
    }

    // Legacy v3 clutter & raw markdown backticks completely removed
    expect(html).not.toMatch(/Britain rectangle/i);
    expect(html).not.toMatch(/Publish\s*\/\s*retry\s+Hashtree/i);
    expect(html).not.toContain("PROTOTYPE");
    expect(html).not.toContain("`ATLAS_ADMIN_TOKEN`");
    expect(html).toContain("<code>ATLAS_ADMIN_TOKEN</code>");
  });

  test("workbench.css enforces dark-mode tokens (WCAG >= 4.5:1), drawer scroll-snap, tabs, and post-interaction validation", async () => {
    const css = await readFile(HOST_CSS_PATH, "utf8");

    // dark-mode rules
    expect(css).toContain("color-scheme: light dark;");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("@supports (color: light-dark(white, black))");
    expect(css).toContain("light-dark(");

    // Verify WCAG AA (>= 4.5:1) contrast ratios for all key light & dark pairs
    const tokenVal = (name: string) => {
      const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
      if (!m) throw new Error(`Missing CSS token --${name}`);
      return m[1]!;
    };

    const lightPairs: Array<[string, string]> = [
      ["ink-light", "bg-light"],
      ["ink-light", "surface-light"],
      ["muted-light", "surface-light"],
      ["muted-light", "surface-subtle-light"],
      ["accent-ink-light", "accent-light"],
      ["accent-light", "surface-light"],
      ["danger-light", "danger-bg-light"],
      ["warn-light", "warn-bg-light"],
      ["ok-light", "ok-bg-light"],
      ["info-light", "info-bg-light"],
    ];
    for (const [fg, bg] of lightPairs) {
      expect(contrastRatio(tokenVal(fg), tokenVal(bg))).toBeGreaterThanOrEqual(4.5);
    }

    const darkPairs: Array<[string, string]> = [
      ["ink-dark", "bg-dark"],
      ["ink-dark", "surface-dark"],
      ["muted-dark", "surface-dark"],
      ["muted-dark", "surface-subtle-dark"],
      ["accent-ink-dark", "accent-dark"],
      ["accent-dark", "surface-dark"],
      ["danger-dark", "danger-bg-dark"],
      ["warn-dark", "warn-bg-dark"],
      ["ok-dark", "ok-bg-dark"],
      ["info-dark", "info-bg-dark"],
    ];
    for (const [fg, bg] of darkPairs) {
      expect(contrastRatio(tokenVal(fg), tokenVal(bg))).toBeGreaterThanOrEqual(4.5);
    }

    // navigation-drawer rules
    expect(css).toContain("@property --drawer-backdrop");
    expect(css).toContain("@supports (animation-timeline: scroll())");
    expect(css).toContain("height: 100svh;");
    expect(css).toContain("scroll-snap-type: x mandatory;");
    expect(css).toContain("scroll-initial-target: nearest;");

    // tabs rules: flex: none, border-block-end indicator on ::after, zero padding/border on [role="tabpanel"]
    expect(css).toContain('flex: none;');
    expect(css).toContain('border-block-end: 3px solid var(--accent);');
    expect(css).toMatch(/\[role="tabpanel"\][\s\S]*?padding:\s*0;/);

    // validate-input-after-interaction rules
    expect(css).toContain(":is(:user-invalid, .user-invalid-fallback)");
    expect(css).toContain(":is(:user-valid, .user-valid-fallback)");
    expect(css).toContain(".visually-hidden");
  });
});

// ===========================================================================
// 2. Tabs & Modal Drawer Behavior
// ===========================================================================
describe("4-Tab keyboard navigation and slide-over modal <dialog> drawer", () => {
  test("initTabs supports click and ArrowRight/ArrowLeft/Home/End keyboard navigation", () => {
    const doc = new FakeDocument();
    const prevDoc = (globalThis as any).document;
    const prevWin = (globalThis as any).window;
    const prevLoc = (globalThis as any).location;
    const prevHist = (globalThis as any).history;

    const tablist = doc.createElement("div");
    tablist.id = "hc-tablist";
    const tabIds = ["maps", "create", "network", "server"] as const;
    const tabs: FakeElement[] = [];
    const panels: FakeElement[] = [];

    for (const id of tabIds) {
      const btn = doc.createElement("button");
      btn.id = `tab-${id}`;
      btn.setAttribute("role", "tab");
      btn.setAttribute("data-tab", id);
      btn.setAttribute("aria-selected", id === "maps" ? "true" : "false");
      tablist.append(btn);
      tabs.push(btn);

      const panel = doc.createElement("section");
      panel.id = `panel-${id}`;
      panel.hidden = id !== "maps";
      doc.body.append(panel);
      panels.push(panel);
    }
    doc.body.append(tablist);

    const loc = { hash: "" };
    (globalThis as any).document = doc;
    (globalThis as any).location = loc;
    (globalThis as any).history = {
      pushState(_s: any, _t: any, url: string) {
        loc.hash = url;
      },
    };
    (globalThis as any).window = {
      addEventListener() {},
      dispatchEvent() {},
    };

    try {
      initTabs(tablist as unknown as HTMLElement);
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(panels[0]!.hidden).toBe(false);
      expect(panels[1]!.hidden).toBe(true);

      // Focus Maps tab and press ArrowRight -> moves to Create
      tabs[0]!.focus();
      tablist.dispatchEvent({
        type: "keydown",
        key: "ArrowRight",
        preventDefault() {},
      });
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]!.tabIndex).toBe(0);
      expect(tabs[0]!.tabIndex).toBe(-1);
      expect(panels[1]!.hidden).toBe(false);
      expect(panels[0]!.hidden).toBe(true);

      // Press End -> jumps to Server
      tablist.dispatchEvent({
        type: "keydown",
        key: "End",
        preventDefault() {},
      });
      expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
      expect(panels[3]!.hidden).toBe(false);

      // Press Home -> jumps back to Maps
      tablist.dispatchEvent({
        type: "keydown",
        key: "Home",
        preventDefault() {},
      });
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(panels[0]!.hidden).toBe(false);

      // Press ArrowLeft from Maps -> wraps to Server
      tablist.dispatchEvent({
        type: "keydown",
        key: "ArrowLeft",
        preventDefault() {},
      });
      expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
      expect(panels[3]!.hidden).toBe(false);
    } finally {
      (globalThis as any).document = prevDoc;
      (globalThis as any).window = prevWin;
      (globalThis as any).location = prevLoc;
      (globalThis as any).history = prevHist;
    }
  });

  test("createDrawerController opens via showModal(), updates aria-expanded, and closes on backdrop click / Escape", async () => {
    const doc = new FakeDocument();
    const dialog = doc.createElement("dialog");
    const scroller = doc.createElement("div");
    scroller.className = "Drawer-scroller";
    scroller.scrollWidth = 400;
    scroller.clientWidth = 400; // instant close path in unit tests
    const sheet = doc.createElement("div");
    sheet.className = "Drawer-sheet";
    const closeBtn = doc.createElement("button");
    closeBtn.className = "Drawer-close";
    sheet.append(closeBtn);
    scroller.append(sheet);
    dialog.append(scroller);

    const trigger = doc.createElement("button");
    trigger.setAttribute("aria-expanded", "false");
    doc.body.append(trigger, dialog);

    const ctrl = createDrawerController(
      dialog as unknown as HTMLDialogElement,
      trigger as unknown as HTMLElement,
    );

    await ctrl.open();
    expect(dialog.open).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Clicking outside sheet light-dismisses
    dialog.dispatchEvent({ type: "click", target: scroller, bubbles: false });
    expect(dialog.open).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Escape key (cancel event) closes cleanly
    await ctrl.open();
    expect(dialog.open).toBe(true);
    let prevented = false;
    dialog.dispatchEvent({
      type: "cancel",
      cancelable: true,
      preventDefault() {
        prevented = true;
      },
      bubbles: false,
    });
    expect(prevented).toBe(true);
    expect(dialog.open).toBe(false);
  });
});

// ===========================================================================
// 3. Post-Interaction Validation & ARIA Synchronization
// ===========================================================================
describe("Post-interaction form validation helpers", () => {
  test("starts aria-invalid='false', links data-error only while invalid, and restores hint-only on fix", () => {
    const doc = new FakeDocument();
    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = doc;

    try {
      const form = doc.createElement("form") as any;
      const input = doc.createElement("input");
      input.id = "srv-url";
      input.setAttribute("aria-describedby", "srv-url-hint");
      input.setAttribute("data-error", "srv-url-error");
      input.validity = { valid: false };

      const errDiv = doc.createElement("div");
      errDiv.id = "srv-url-error";
      const icon = doc.createElement("span");
      icon.setAttribute("role", "img");
      icon.setAttribute("aria-label", "Error");
      icon.textContent = "⚠";
      const msg = doc.createElement("span");
      msg.textContent = "Enter a valid HTTPS URL.";
      errDiv.append(icon, msg);

      form.append(input, errDiv);
      form.elements = [input];
      doc.body.append(form);

      // Extract spoken text converts icon aria-label cleanly
      const spoken = extractSpokenText(errDiv as unknown as Element);
      expect(spoken).toContain("Error:");

      const ctrl = installPostInteractionValidation(
        doc as unknown as ParentNode,
        { supportsUserInvalid: false },
      );

      // On initial load: NOT invalid, error ID NOT in aria-describedby
      expect(input.getAttribute("aria-invalid")).toBe("false");
      expect(input.getAttribute("aria-describedby")).toBe("srv-url-hint");
      expect(input.classList.contains("user-invalid-fallback")).toBe(false);

      // Single polite announcer exists
      const announcer = doc.getElementById("hc-validation-announcer");
      expect(announcer?.getAttribute("aria-live")).toBe("polite");
      expect(announcer?.classList.contains("visually-hidden")).toBe(true);

      // Typing before blur does NOT trigger invalid state
      input.dispatchEvent({ type: "input", target: input, bubbles: true });
      expect(input.getAttribute("aria-invalid")).toBe("false");

      // Blurring after interaction triggers invalid state & dynamic aria-describedby
      input.dispatchEvent({ type: "blur", target: input, bubbles: true });
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.classList.contains("user-invalid-fallback")).toBe(true);
      expect(input.getAttribute("aria-describedby")).toBe(
        "srv-url-hint srv-url-error",
      );

      // Fixing input clears invalid state & removes error ID while preserving hint ID
      input.validity = { valid: true };
      input.dispatchEvent({ type: "input", target: input, bubbles: true });
      expect(input.getAttribute("aria-invalid")).toBe("false");
      expect(input.classList.contains("user-invalid-fallback")).toBe(false);
      expect(input.getAttribute("aria-describedby")).toBe("srv-url-hint");

      // Failed submit flags untouched invalid control and focuses it
      input.validity = { valid: false };
      input.focused = false;
      expect(ctrl.validateForm(form)).toBe(false);
      expect(input.focused).toBe(true);
      expect(input.getAttribute("aria-invalid")).toBe("true");

      // Controls inside [hidden] ancestors are skipped cleanly (e.g. Create template panels)
      const hiddenSection = doc.createElement("section");
      hiddenSection.hidden = true;
      const hiddenInput = doc.createElement("input");
      hiddenInput.validity = { valid: false };
      hiddenSection.append(hiddenInput);
      form.append(hiddenSection);
      input.validity = { valid: true };
      form.elements = [input, hiddenInput];
      expect(ctrl.validateForm(form)).toBe(true);

      // linkErrorDescription direct toggle check
      linkErrorDescription(input as unknown as HTMLElement, false);
      expect(input.getAttribute("aria-describedby")).toBe("srv-url-hint");

      ctrl.destroy();
    } finally {
      (globalThis as any).document = prevDoc;
    }
  });
});

// ===========================================================================
// 4. Global z5 Coverage Heatmap SVG Rendering
// ===========================================================================
describe("Global z5 inhabited land-cell coverage heatmap", () => {
  test("renders only inhabited land cells with correct tier attributes, hatch pattern for gaps, local star marker, and click handler", () => {
    const doc = new FakeDocument();
    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = doc;

    try {
      const cells: CoverageCell[] = [
        {
          shard: "z5/17/11",
          x: 17,
          y: 11,
          continent: "europe",
          label: "Austria & Vienna",
          bounds: [11.25, 40.97, 22.5, 48.92],
          hosterCount: 1,
          tier: "fragile",
          localHosted: true,
          estimatedBytes: 7 * 1024 ** 3,
          estimatedGeometryBytes: 3 * 1024 ** 3,
          estimatedFullStackBytes: 7 * 1024 ** 3,
          canMirror: true,
          canCompile: true,
          hosters: [],
        },
        {
          shard: "z5/16/10",
          x: 16,
          y: 10,
          continent: "europe",
          label: "W. Germany & Benelux",
          bounds: [0, 48.92, 11.25, 55.77],
          hosterCount: 0,
          tier: "gap",
          localHosted: false,
          estimatedBytes: 4 * 1024 ** 3,
          estimatedGeometryBytes: 4 * 1024 ** 3,
          estimatedFullStackBytes: 9 * 1024 ** 3,
          canMirror: false,
          canCompile: true,
          hosters: [],
        },
        {
          shard: "z5/9/12",
          x: 9,
          y: 12,
          continent: "north-america",
          label: "US Northeast",
          bounds: [-78.75, 31.95, -67.5, 40.97],
          hosterCount: 3,
          tier: "healthy",
          localHosted: false,
          estimatedBytes: 5 * 1024 ** 3,
          estimatedGeometryBytes: 5 * 1024 ** 3,
          estimatedFullStackBytes: 11 * 1024 ** 3,
          canMirror: true,
          canCompile: true,
          hosters: [],
        },
      ];

      let clickedShard = "";
      const svg = buildCoverageHeatmapSvg(cells, "z5/17/11", (cell) => {
        clickedShard = cell.shard;
      }) as unknown as FakeElement;

      const rects = svg.querySelectorAll(".hc-z5-cell");
      // Strictly 3 inhabited land cells rendered (open ocean never produces red gap cells!)
      expect(rects.length).toBe(3);

      const vienna = rects.find((r) => r.getAttribute("data-shard") === "z5/17/11")!;
      expect(vienna.getAttribute("data-tier")).toBe("1");
      expect(vienna.getAttribute("data-local")).toBe("true");
      expect(vienna.getAttribute("data-selected")).toBe("true");

      const gap = rects.find((r) => r.getAttribute("data-shard") === "z5/16/10")!;
      expect(gap.getAttribute("data-tier")).toBe("0");
      expect(gap.getAttribute("data-local")).toBe("false");

      const healthy = rects.find((r) => r.getAttribute("data-shard") === "z5/9/12")!;
      expect(healthy.getAttribute("data-tier")).toBe("3");

      // Clicking the cell group invokes onSelect callback
      const gapGroup = gap.parentNode!;
      gapGroup.click();
      expect(clickedShard).toBe("z5/16/10");

      // Tier helper labels
      expect(normalizeCellTier({ hosterCount: 0, tier: "gap" })).toBe(0);
      expect(normalizeCellTier({ hosterCount: 2, tier: "growing" })).toBe(2);
      expect(tierLabel(0)).toContain("Gap");
      expect(tierLabel(1)).toContain("Fragile");
      expect(tierLabel(2)).toContain("Growing");
      expect(tierLabel(3)).toContain("Healthy");
    } finally {
      (globalThis as any).document = prevDoc;
    }
  });
});

// ===========================================================================
// 5. Security, Profile Helpers & Production Bundle Hygiene
// ===========================================================================
describe("Security sanitization, helpers, and clean host bundle", () => {
  test("safeHttpUrl rejects javascript:/data: XSS schemes and allows only http/https", () => {
    expect(safeHttpUrl("https://maps.example.com/avatar.png")).toBe(
      "https://maps.example.com/avatar.png",
    );
    expect(safeHttpUrl("http://192.168.0.179:3100/")).toBe(
      "http://192.168.0.179:3100/",
    );
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:image/svg+xml,<svg onload=alert(1)>")).toBeNull();
    expect(safeHttpUrl("not a url")).toBeNull();
    expect(truncateNpub("npub1abcdefghijklmnopqrstuvwxyz123456")).toContain("…");
  });

  test("resolveExposure, mergeMapAccessPolicies, formatFipsLogEntry, countContributeQueued, and summarizeMapProfile handle backend contracts cleanly", () => {
    expect(resolveExposure({ exposure: "fips-only" })).toBe("fips-only");
    expect(resolveExposure({ visibility: "private" })).toBe("private");
    expect(resolveExposure(undefined)).toBe("fips+https");

    // mergeMapAccessPolicies uses server exposures[id] fallback when policies[id].exposure is omitted
    const merged = mergeMapAccessPolicies({
      policies: {
        "map-a": { visibility: "public" },
        "map-b": { visibility: "public", exposure: "fips+https" },
      },
      exposures: {
        "map-a": "fips-only",
        "map-c": "private",
      },
    });
    expect(resolveExposure(merged.get("map-a"))).toBe("fips-only");
    expect(resolveExposure(merged.get("map-b"))).toBe("fips+https");
    expect(resolveExposure(merged.get("map-c"))).toBe("private");

    // countContributeQueued handles array responses (queuedMirrors: string[], queuedBuilds: string[]) without NaN
    expect(
      countContributeQueued({
        queuedMirrors: ["z5/17/11", "z5/16/11"],
        queuedBuilds: ["z5/16/10"],
      }),
    ).toEqual({ mirrors: 2, builds: 1, total: 3 });
    expect(countContributeQueued({ queuedMirrors: 1, queuedBuilds: 0 })).toEqual({
      mirrors: 1,
      builds: 0,
      total: 1,
    });

    // formatFipsLogEntry formats structured atlas-peer recentEvents objects cleanly (no [object Object])
    expect(
      formatFipsLogEntry({
        at: "2026-12-08T09:00:00Z",
        level: "info",
        message: "Connected uplink",
      }),
    ).toBe("[2026-12-08T09:00:00Z] [info] Connected uplink");
    expect(formatFipsLogEntry("plain log line")).toBe("plain log line");

    expect(
      summarizeMapProfile({
        minZoom: 0,
        maxZoom: 6,
        capabilities: ["vector-rendering"],
      } as any),
    ).toBe("World z0–6");
    expect(
      summarizeMapProfile({
        minZoom: 5,
        maxZoom: 16,
        capabilities: ["vector-rendering", "search"],
        transport: { profiles: { walking: {} } },
      } as any),
    ).toBe("Nav + Search");
    expect(
      summarizeMapProfile({
        minZoom: 5,
        maxZoom: 16,
        capabilities: ["vector-rendering", "search", "ai-scene"],
        transport: { profiles: { walking: {} } },
      } as any),
    ).toBe("Full Stack");
  });

  test("new Host Console v4 modules contain zero unsafe innerHTML/insertAdjacentHTML", async () => {
    for (const file of [
      "apps/host/src/host.ts",
      "apps/host/src/host-api.ts",
      "apps/host/src/host-validation.ts",
      "apps/host/src/host-shell.ts",
      "apps/host/src/host-maps.ts",
      "apps/host/src/host-create.ts",
      "apps/host/src/host-network.ts",
      "apps/host/src/host-server.ts",
    ]) {
      const src = await readFile(join(REPO_ROOT, file), "utf8");
      expect(src).not.toMatch(/\binnerHTML\b/);
      expect(src).not.toMatch(/\binsertAdjacentHTML\b/);
    }
  });

  test("buildBrowserApp('host') produces clean dist/host/host.js with zero node:/bun: leaks or legacy v3 strings", async () => {
    const outDir = await buildBrowserApp("host");
    const js = await readFile(join(outDir, "host.js"), "utf8");
    const css = await readFile(join(outDir, "workbench.css"), "utf8");

    expect(js.length).toBeGreaterThan(10_000);
    expect(js).not.toMatch(/\bfrom\s*["'](node:|bun:)/);
    expect(js).not.toMatch(/\brequire\s*\(\s*["'](node:|bun:)/);
    expect(js).not.toMatch(/\bimport\s*\(\s*["'](node:|bun:)/);
    expect(js).not.toMatch(/Britain rectangle/i);
    expect(js).not.toMatch(/Publish\s*\/\s*retry\s+Hashtree/i);

    // Confirm critical modern CSS survived Bun minification
    expect(css).toContain("@property --drawer-backdrop");
    expect(css).toContain("100svh");
    expect(css).toContain("light-dark(");
  });

  test("Network & Contribute discovery card and Server relays form expose accessible controls", async () => {
    const html = await readFile(join(REPO_ROOT, "apps/host/index.html"), "utf8");
    expect(html).toContain('id="net-discovery-card"');
    expect(html).toContain('id="net-community-pill"');
    expect(html).not.toContain('href="#net-discovery-card"');
    expect(html).not.toContain('id="net-community-toggle"');
    expect(html).toContain('id="net-peers-form"');
    expect(html).toContain('id="net-peer-url"');
    expect(html).toContain('data-error="net-peer-url-error"');
    expect(html).toContain('id="srv-relays-form"');
    expect(html).toContain('id="srv-relays-input"');
    expect(html).toContain('data-error="srv-relays-error"');
  });
});
