import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PreparationJob } from "../apps/server/preparations";
import {
  publishLocalSources,
  resetCanonicalSnapshotStoreForTests,
  setCanonicalSnapshotCache,
  type CanonicalCompatibilityReport,
  type CanonicalSnapshotAdminResponse,
  type VerifiedSnapshotAnnouncement,
} from "../apps/host/src/host-api";
import {
  createBuilderController,
  resolveCreateCanonicalState,
} from "../apps/host/src/host-create";
import {
  createMapsController,
  resolveCanonicalMapBadge,
} from "../apps/host/src/host-maps";
import {
  createServerController,
  currentUtcRevision,
} from "../apps/host/src/host-server";
import type { DrawerHandle } from "../apps/host/src/host-shell";
import type { ValidationController } from "../apps/host/src/host-validation";

const REPO_ROOT = join(import.meta.dir, "..");
const HOST_HTML_PATH = join(REPO_ROOT, "apps/host/index.html");
const HOST_CSS_PATH = join(REPO_ROOT, "apps/host/workbench.css");

const SHA_DEC =
  "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const SHA_NOV =
  "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
const SHA_REGIONAL =
  "ffffffffffffffffffffffffffffffff00000000000000000000000000000000";
const SHA_OCEAN =
  "99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa";

const SAMPLE_NPUB =
  "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqs5z8k0";

function makeAnnouncement(
  overrides: Partial<{
    eventId: string;
    revision: string;
    collection: string;
    url: string;
    sha256: string;
    bytes: number;
    sourceLabel: string;
    notes: string;
    ocean: { url: string; sha256: string; bytes?: number };
  }> = {},
): VerifiedSnapshotAnnouncement {
  const revision = overrides.revision ?? "2026-12";
  const collection = overrides.collection ?? "planet-monthly";
  return {
    eventId: overrides.eventId ?? "evt-dec-2026",
    pubkey: "0".repeat(64),
    npub: SAMPLE_NPUB,
    dTag: `atlas-snapshot/${collection}/${revision}`,
    createdAt: 1796000000,
    content: {
      version: 4,
      collection,
      revision,
      publishedAt: "2026-12-01T00:00:00Z",
      planet: {
        url:
          overrides.url ??
          "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
        sha256: overrides.sha256 ?? SHA_DEC,
        bytes: overrides.bytes ?? 78_000_000_000,
        sourceLabel: overrides.sourceLabel ?? "OSM Planet 2026-12-01",
      },
      ...(overrides.ocean ? { ocean: overrides.ocean } : {}),
      compiler: {
        formatVersion: 4,
        tileCodec: "TIL3",
        tilePackMinZoom: 14,
        tilePackSize: 4,
        zstdLevel: 6,
      },
      ...(overrides.notes ? { notes: overrides.notes } : {}),
    },
    rawEvent: { id: overrides.eventId ?? "evt-dec-2026", kind: 30066 },
  };
}

// ---------------------------------------------------------------------------
// Lightweight DOM shim tailored for Host Console controller tests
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
  type = "";
  name = "";
  href = "";
  target = "";
  rel = "";
  download = "";
  title = "";
  placeholder = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  private _value = "";
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  classList = new FakeClassList();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument;
  private _ownText = "";
  style: Record<string, string> = {};
  onclick: ((e?: any) => any) | null = null;
  onchange: ((e?: any) => any) | null = null;
  oninput: ((e?: any) => any) | null = null;
  private listeners = new Map<string, Array<(e: any) => void>>();

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }

  get value(): string {
    if (this.tagName === "SELECT") {
      if (this._value && this.options.some((o) => o.value === this._value)) {
        return this._value;
      }
      return this.options[0]?.value ?? this._value;
    }
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }

  get options(): FakeElement[] {
    return this.children.filter((c) => c.tagName === "OPTION");
  }

  get elements(): FakeElement[] {
    return this.querySelectorAll("input, select, textarea, button");
  }

  get childElementCount(): number {
    return this.children.length;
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

  add(option: FakeElement) {
    this.append(option);
  }

  append(...nodes: Array<FakeElement | string>) {
    for (const n of nodes) {
      if (typeof n === "string") {
        if (!this.children.length) this._ownText += n;
        else {
          const span = new FakeElement("span", this.ownerDocument);
          span._ownText = n;
          span.parentNode = this;
          this.children.push(span);
        }
      } else {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._ownText = "";
    this.append(...nodes);
  }

  insertBefore(node: FakeElement, ref: FakeElement | null) {
    if (node.parentNode) node.remove();
    node.parentNode = this;
    if (!ref) {
      this.children.push(node);
      return node;
    }
    const idx = this.children.indexOf(ref);
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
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
    if (name === "class") return this.className || null;
    if (name.startsWith("data-")) {
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      return this.dataset[key] ?? this.attrs.get(name) ?? null;
    }
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  addEventListener(type: string, fn: (e: any) => void) {
    let arr = this.listeners.get(type);
    if (!arr) {
      arr = [];
      this.listeners.set(type, arr);
    }
    arr.push(fn);
  }

  dispatchEvent(event: any) {
    event.target ??= this;
    event.preventDefault ??= () => {
      event.defaultPrevented = true;
    };
    if (event.type === "click" && this.onclick) this.onclick(event);
    if (event.type === "change" && this.onchange) this.onchange(event);
    if (event.type === "input" && this.oninput) this.oninput(event);
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
    if (event.bubbles !== false && this.parentNode) {
      this.parentNode.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click", target: this, bubbles: true });
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (!s) return false;
      if (/^[a-z0-9-]+$/i.test(s)) return this.tagName.toLowerCase() === s.toLowerCase();
      if (s.startsWith("#")) return this.id === s.slice(1);
      if (s.startsWith(".")) return this.classList.contains(s.slice(1));
      const attrEq = s.match(/^\[([a-z0-9_-]+)="([^"]*)"\]$/i);
      if (attrEq) {
        return this.getAttribute(attrEq[1]!) === attrEq[2];
      }
      const attrPres = s.match(/^\[([a-z0-9_-]+)\]$/i);
      if (attrPres) {
        const key = attrPres[1]!;
        if (key.startsWith("data-")) {
          const camel = key
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          return camel in this.dataset || this.attrs.has(key);
        }
        return this.attrs.has(key);
      }
      const tagAttr = s.match(/^([a-z0-9-]+)\[([a-z0-9_-]+)="([^"]*)"\]$/i);
      if (tagAttr) {
        return (
          this.tagName.toLowerCase() === tagAttr[1]!.toLowerCase() &&
          this.getAttribute(tagAttr[2]!) === tagAttr[3]
        );
      }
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

  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector);
  }

  addEventListener(type: string, fn: (e: any) => void) {
    let arr = this.listeners.get(type);
    if (!arr) {
      arr = [];
      this.listeners.set(type, arr);
    }
    arr.push(fn);
  }

  dispatchEvent(event: any) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
  }
}

function makeFakeOptionClass(doc: FakeDocument) {
  return class FakeOption extends FakeElement {
    constructor(text = "", value = text) {
      super("option", doc);
      this.textContent = text;
      this.value = value;
    }
  };
}

function noopDrawer(): DrawerHandle {
  let open = false;
  return {
    open: async () => {
      open = true;
    },
    close: () => {
      open = false;
    },
    isOpen: () => open,
  };
}

function passingValidation(): ValidationController {
  return {
    syncControl: () => true,
    validateForm: () => true,
    destroy: () => {},
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
}

function withFakeDom<T>(
  fn: (doc: FakeDocument) => Promise<T> | T,
): Promise<T> {
  const doc = new FakeDocument();
  const prevDoc = (globalThis as any).document;
  const prevOption = (globalThis as any).Option;
  const prevFetch = globalThis.fetch;
  const prevWin = (globalThis as any).window;
  const prevLoc = (globalThis as any).location;
  const prevCss = (globalThis as any).CSS;

  resetCanonicalSnapshotStoreForTests();
  (globalThis as any).document = doc;
  (globalThis as any).Option = makeFakeOptionClass(doc);
  (globalThis as any).window = {
    addEventListener() {},
    dispatchEvent() {},
  };
  (globalThis as any).location = { host: "atlas.local", hash: "" };
  (globalThis as any).CSS = {
    escape: (s: string) => s.replace(/"/g, '\\"'),
    supports: () => true,
  };

  return Promise.resolve()
    .then(() => fn(doc))
    .finally(() => {
      resetCanonicalSnapshotStoreForTests();
      (globalThis as any).document = prevDoc;
      (globalThis as any).Option = prevOption;
      globalThis.fetch = prevFetch;
      (globalThis as any).window = prevWin;
      (globalThis as any).location = prevLoc;
      (globalThis as any).CSS = prevCss;
    });
}

function addEl(
  doc: FakeDocument,
  parent: FakeElement,
  tag: string,
  id?: string,
  attrs?: Record<string, string>,
): FakeElement {
  const el = doc.createElement(tag);
  if (id) el.id = id;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  }
  parent.append(el);
  return el;
}

// ===========================================================================
// 1. HTML & CSS compliance for Monthly Canonical PBF Basecase controls
// ===========================================================================
describe("Monthly Canonical PBF Basecase HTML & CSS structure", () => {
  test("index.html renders Create basecase strip and Server kind:30066 card with accessible post-interaction form markup", async () => {
    const html = await readFile(HOST_HTML_PATH, "utf8");
    const css = await readFile(HOST_CSS_PATH, "utf8");

    // Create Tab status strip
    expect(html).toContain('id="create-canonical-strip"');
    expect(html).toContain('id="create-canonical-pill"');
    expect(html).toContain('id="create-canonical-regional-badge"');
    expect(html).toContain('id="create-canonical-note"');
    expect(html).toContain('id="create-canonical-actions"');

    // Server & Delivery Tab kind:30066 card & collapsible Publish form
    expect(html).toContain('id="srv-canonical-card"');
    expect(html).toContain("Monthly Canonical PBF Basecase (kind:30066)");
    expect(html).toContain('id="srv-canonical-active"');
    expect(html).toContain('id="srv-canonical-discovered-list"');
    expect(html).toContain('id="srv-canonical-publish-details"');
    expect(html).toContain("<summary>Publish Monthly Basecase</summary>");
    expect(html).toContain('id="srv-canonical-publish-form"');
    expect(html).toContain('id="srv-canonical-prefill"');
    expect(html).toContain('id="srv-canonical-revision"');
    expect(html).toContain('id="srv-canonical-planet-url"');
    expect(html).toContain('id="srv-canonical-planet-sha256"');
    expect(html).toContain('id="srv-canonical-include-ocean"');
    expect(html).toContain('id="srv-canonical-publish-submit"');

    // Collapsible Publish form starts closed
    const publishDetailsTag = html.match(
      /<details[^>]*id="srv-canonical-publish-details"[^>]*>/,
    );
    expect(publishDetailsTag?.[0]).not.toMatch(/\bopen\b/);

    // Post-interaction validation attributes on new inputs (aria-invalid="false", hint-only aria-describedby)
    for (const [id, hint, err] of [
      [
        "srv-canonical-revision",
        "srv-canonical-revision-hint",
        "srv-canonical-revision-error",
      ],
      [
        "srv-canonical-planet-url",
        "srv-canonical-planet-url-hint",
        "srv-canonical-planet-url-error",
      ],
      [
        "srv-canonical-planet-sha256",
        "srv-canonical-planet-sha256-hint",
        "srv-canonical-planet-sha256-error",
      ],
    ] as const) {
      const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0];
      expect(tag).toBeTruthy();
      expect(tag).toContain('aria-invalid="false"');
      expect(tag).toContain(`aria-describedby="${hint}"`);
      expect(tag).not.toContain(`aria-describedby="${err}"`);
      expect(tag).toContain(`data-error="${err}"`);
    }

    // CSS uses semantic design tokens for canonical strip and active box
    expect(css).toContain(".hc-canonical-strip[data-state=\"cached\"]");
    expect(css).toContain(".hc-canonical-strip[data-state=\"missing\"]");
    expect(css).toContain(".hc-canonical-strip[data-state=\"regional\"]");
    expect(css).toContain(".hc-canonical-active");
  });
});

// ===========================================================================
// 2. Create Tab — Monthly Basecase Banner, Auto-Select & Regional Info Pill
// ===========================================================================
describe("Create tab Monthly Canonical PBF Basecase banner", () => {
  test("resolveCreateCanonicalState handles unpinned, cached, missing, regional override, and hidden modes", () => {
    const ann = makeAnnouncement({ revision: "2026-12" });
    const cachedSources = [
      {
        id: "src-planet-dec",
        name: "OSM Planet 2026-12-01",
        kind: "planet",
        bytes: 78_000_000_000,
        sha256: SHA_DEC,
      },
      {
        id: "src-austria",
        name: "Austria Extract",
        kind: "regional",
        bytes: 750_000_000,
        sha256: SHA_REGIONAL,
      },
    ];

    // Hidden for Ocean Basemap and Mirror mode
    expect(
      resolveCreateCanonicalState({
        activeTemplate: "world-ocean",
        sourceMode: "compile",
        snapshot: null,
        selectedSourceValue: "geofabrik",
        cachedSources,
        userExplicitlyPickedSource: false,
      }).visible,
    ).toBe(false);
    expect(
      resolveCreateCanonicalState({
        activeTemplate: "regional-nav",
        sourceMode: "mirror",
        snapshot: null,
        selectedSourceValue: "geofabrik",
        cachedSources,
        userExplicitlyPickedSource: false,
      }).visible,
    ).toBe(false);

    // Unpinned
    const unpinned = resolveCreateCanonicalState({
      activeTemplate: "regional-nav",
      sourceMode: "compile",
      snapshot: {
        active: null,
        discovered: [],
        canonicalCached: false,
        mapCompatibility: {},
      },
      selectedSourceValue: "geofabrik",
      cachedSources: [],
      userExplicitlyPickedSource: false,
    });
    expect(unpinned.visible).toBe(true);
    expect(unpinned.state).toBe("unpinned");
    expect(unpinned.showConfigureLink).toBe(true);

    // Pinned & Cached locally
    const cached = resolveCreateCanonicalState({
      activeTemplate: "regional-nav",
      sourceMode: "compile",
      snapshot: {
        active: ann,
        discovered: [ann],
        canonicalCached: true,
        cachedSourceId: "src-planet-dec",
        mapCompatibility: {},
      },
      selectedSourceValue: "cached:src-planet-dec",
      cachedSources,
      userExplicitlyPickedSource: false,
    });
    expect(cached.state).toBe("cached");
    expect(cached.pillClass).toBe("hc-pill hc-pill-ok");
    expect(cached.pillText).toBe(
      "Monthly Basecase 2026-12 · Cached locally (compatible Merkle roots)",
    );
    expect(cached.regionalBadgeText).toBeUndefined();
    expect(cached.showDownloadButton).toBe(false);

    // Pinned & NOT cached locally
    const missing = resolveCreateCanonicalState({
      activeTemplate: "regional-nav",
      sourceMode: "compile",
      snapshot: {
        active: ann,
        discovered: [ann],
        canonicalCached: false,
        mapCompatibility: {},
      },
      selectedSourceValue: "geofabrik",
      cachedSources: [],
      userExplicitlyPickedSource: false,
    });
    expect(missing.state).toBe("missing");
    expect(missing.pillClass).toBe("hc-pill hc-pill-warn");
    expect(missing.pillText).toBe("Monthly Basecase 2026-12 not cached locally");
    expect(missing.showDownloadButton).toBe(true);
    expect(missing.note).toContain("visually composable");

    // User picks a regional PBF while monthly pin is active
    const regional = resolveCreateCanonicalState({
      activeTemplate: "regional-nav",
      sourceMode: "compile",
      snapshot: {
        active: ann,
        discovered: [ann],
        canonicalCached: true,
        cachedSourceId: "src-planet-dec",
        mapCompatibility: {},
      },
      selectedSourceValue: "cached:src-austria",
      cachedSources,
      userExplicitlyPickedSource: true,
    });
    expect(regional.state).toBe("regional");
    expect(regional.regionalBadgeText).toBe(
      "Regional extract — visually composable; Merkle roots & border seams differ from 2026-12 basecase",
    );
    expect(regional.showUseBasecaseButton).toBe(true);
  });

  test("DOM builder auto-selects cached canonical PBF, shows regional info pill on switch, and triggers 1-click Download Canonical PBF", async () => {
    await withFakeDom(async (doc) => {
      const form = addEl(doc, doc.body, "form", "create-build-form");
      const strip = addEl(doc, form, "section", "create-canonical-strip");
      const pill = addEl(doc, strip, "span", "create-canonical-pill");
      const regionalBadge = addEl(
        doc,
        strip,
        "span",
        "create-canonical-regional-badge",
      );
      const note = addEl(doc, strip, "p", "create-canonical-note");
      const actions = addEl(doc, strip, "div", "create-canonical-actions");
      const sourceSelect = addEl(doc, form, "select", "create-source-select");
      sourceSelect.add(
        new (globalThis as any).Option(
          "Auto-select covering Geofabrik PBF",
          "geofabrik",
        ),
      );
      addEl(doc, form, "button", "create-submit-btn");

      const calls: Array<{ url: string; method?: string; body?: any }> = [];
      const ann = makeAnnouncement({ revision: "2026-12" });
      let serverCanonicalCached = true;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method: init?.method ?? "GET", body });

        if (url === "/admin/canonical-snapshot") {
          return new Response(
            JSON.stringify({
              active: ann,
              discovered: [ann],
              canonicalCached: serverCanonicalCached,
              cachedSourceId: serverCanonicalCached ? "src-planet-dec" : undefined,
              mapCompatibility: {},
            } satisfies CanonicalSnapshotAdminResponse),
          );
        }
        if (url === "/admin/sources/inspect") {
          return new Response(
            JSON.stringify({
              id: "dl-plan-202612",
              name: "OSM planet",
              bytes: 78_000_000_000,
            }),
          );
        }
        if (url === "/admin/sources/start") {
          return new Response(JSON.stringify({ id: "dl-plan-202612", state: "queued" }), {
            status: 202,
          });
        }
        if (url === "/admin/sources") {
          return new Response(JSON.stringify({ jobs: [] }));
        }
        return new Response(JSON.stringify({}));
      }) as unknown as typeof fetch;

      const builder = createBuilderController({
        validation: passingValidation(),
        sourcesDrawer: noopDrawer(),
        refreshPreparations: async () => {},
      });

      // 1. Feed preparations + cached canonical snapshot -> auto-selects cachedSourceId!
      builder.updateFromPreparations({
        jobs: [],
        cachedSources: [
          {
            id: "src-austria",
            name: "Austria Extract",
            kind: "regional",
            bytes: 750_000_000,
            sha256: SHA_REGIONAL,
          },
          {
            id: "src-planet-dec",
            name: "OSM Planet 2026-12-01",
            kind: "planet",
            bytes: 78_000_000_000,
            sha256: SHA_DEC,
          },
        ],
      });
      await flushMicrotasks();

      expect(strip.hidden).toBe(false);
      expect(strip.dataset.state).toBe("cached");
      expect(pill.className).toBe("hc-pill hc-pill-ok");
      expect(pill.textContent).toBe(
        "Monthly Basecase 2026-12 · Cached locally (compatible Merkle roots)",
      );
      expect(regionalBadge.hidden).toBe(true);
      expect(sourceSelect.value).toBe("cached:src-planet-dec");

      // 2. User explicitly switches to regional Geofabrik PBF -> calm blue/slate badge shown
      sourceSelect.value = "geofabrik";
      sourceSelect.dispatchEvent({ type: "change", target: sourceSelect });
      expect(strip.dataset.state).toBe("regional");
      expect(regionalBadge.hidden).toBe(false);
      expect(regionalBadge.textContent).toBe(
        "Regional extract — visually composable; Merkle roots & border seams differ from 2026-12 basecase",
      );

      // Clicking "Use 2026-12 Basecase" snaps back to cached canonical PBF
      const useBtn = doc.getElementById("create-canonical-use-btn");
      expect(useBtn).toBeTruthy();
      useBtn!.click();
      expect(sourceSelect.value).toBe("cached:src-planet-dec");
      expect(strip.dataset.state).toBe("cached");
      expect(regionalBadge.hidden).toBe(true);

      // 3. Switch to not-cached state -> amber pill + 1-click "Download Canonical PBF"
      serverCanonicalCached = false;
      builder.updateFromPreparations({
        jobs: [],
        cachedSources: [],
      });
      await flushMicrotasks();

      expect(strip.dataset.state).toBe("missing");
      expect(pill.className).toBe("hc-pill hc-pill-warn");
      expect(pill.textContent).toBe("Monthly Basecase 2026-12 not cached locally");
      expect(note.textContent).toContain("visually composable");

      const dlBtn = doc.getElementById("create-canonical-download-btn");
      expect(dlBtn).toBeTruthy();
      expect(dlBtn!.textContent).toBe("Download Canonical PBF");

      calls.length = 0;
      dlBtn!.click();
      await flushMicrotasks();

      const inspectCall = calls.find((c) => c.url === "/admin/sources/inspect");
      const startCall = calls.find((c) => c.url === "/admin/sources/start");
      expect(inspectCall?.body).toEqual({
        kind: "planet",
        url: ann.content.planet.url,
        sha256: ann.content.planet.sha256,
      });
      expect(startCall?.body).toEqual({
        id: "dl-plan-202612",
        url: ann.content.planet.url,
        sha256: ann.content.planet.sha256,
      });
      expect(note.textContent).toContain("Canonical PBF download started");
      expect(actions.children.length).toBeGreaterThan(0);
    });
  });
});

// ===========================================================================
// 3. Maps Tab — v4 Map Card Compatibility Badges
// ===========================================================================
describe("Maps tab v4 canonical compatibility badges", () => {
  function makeJob(
    id: string,
    name: string,
    opts: {
      v4?: boolean;
      shard?: string;
      minZoom?: number;
      maxZoom?: number;
      capabilities?: string[];
    } = {},
  ): PreparationJob {
    const isV4 = opts.v4 !== false;
    return {
      id,
      name,
      state: "ready",
      size: 250_000_000,
      manifest: {
        id,
        name,
        version: isV4 ? 4 : 3,
        minZoom: opts.minZoom ?? 5,
        maxZoom: opts.maxZoom ?? 16,
        shard: opts.shard,
        snapshot: SHA_DEC,
        capabilities: opts.capabilities ?? ["vector-rendering"],
      } as any,
      archiveMeta: isV4
        ? ({
            formatVersion: 4,
            shard: opts.shard,
            tilePack: { minZoom: 14, packSize: 4 },
            families: [],
          } as any)
        : ({ formatVersion: 3 } as any),
    } as PreparationJob;
  }

  test("resolveCanonicalMapBadge maps canonical-monthly to green Monthly <rev>, regional-extract to neutral Regional PBF, and omits unpinned/ocean/overview/v3", () => {
    const v4Shard = makeJob("map-vienna", "Austria & Vienna (z5/17/11)", {
      shard: "z5/17/11",
    });
    const oceanMap = makeJob("map-ocean", "Europe Ocean & Coastlines", {
      minZoom: 0,
      maxZoom: 14,
      capabilities: ["vector-rendering", "ocean-basemap"],
    });
    const overviewMap = makeJob("map-world", "World Overview (z0–6)", {
      minZoom: 0,
      maxZoom: 6,
      capabilities: ["vector-rendering"],
    });
    const legacyV3 = makeJob("map-legacy", "Legacy v3 Map", { v4: false });

    const monthlyReport: CanonicalCompatibilityReport = {
      tier: "canonical-monthly",
      revision: "2026-12",
      expectedSha256: SHA_DEC,
      actualSha256: SHA_DEC,
      reason: "Matches active 2026-12 canonical Planet PBF",
      crossBuilderDeterministic: true,
      visualComposable: true,
    };
    const regionalReport: CanonicalCompatibilityReport = {
      tier: "regional-extract",
      revision: "2026-12",
      expectedSha256: SHA_DEC,
      actualSha256: SHA_REGIONAL,
      reason: "Built from Geofabrik Austria extract",
      crossBuilderDeterministic: false,
      visualComposable: true,
    };
    const unpinnedReport: CanonicalCompatibilityReport = {
      tier: "unpinned",
      reason: "No monthly basecase pinned",
      crossBuilderDeterministic: false,
      visualComposable: true,
    };

    expect(resolveCanonicalMapBadge(v4Shard, monthlyReport)).toEqual({
      text: "Monthly 2026-12",
      className: "hc-pill hc-pill-ok",
      tier: "canonical-monthly",
      title: "Matches active 2026-12 canonical Planet PBF",
    });
    expect(resolveCanonicalMapBadge(v4Shard, regionalReport)).toEqual({
      text: "Regional PBF",
      className: "hc-pill",
      tier: "regional-extract",
      title: "Built from Geofabrik Austria extract",
    });
    expect(resolveCanonicalMapBadge(v4Shard, unpinnedReport)).toBeNull();
    expect(resolveCanonicalMapBadge(oceanMap, monthlyReport)).toBeNull();
    expect(resolveCanonicalMapBadge(overviewMap, monthlyReport)).toBeNull();
    expect(resolveCanonicalMapBadge(legacyV3, monthlyReport)).toBeNull();
  });

  test("createMapsController renders compatibility pills on v4 map cards and reacts to canonical snapshot updates", async () => {
    await withFakeDom(async (doc) => {
      const grid = addEl(doc, doc.body, "div", "maps-grid");
      addEl(doc, doc.body, "p", "maps-summary");

      const v4Canonical = makeJob("m-canon", "Vienna Canonical", {
        shard: "z5/17/11",
      });
      const v4Regional = makeJob("m-reg", "Tirol Regional", {
        shard: "z5/16/11",
      });
      const v4Unpinned = makeJob("m-unpin", "Prague Unpinned", {
        shard: "z5/17/10",
      });
      const ocean = makeJob("m-ocean", "Europe Ocean", {
        minZoom: 0,
        maxZoom: 14,
        capabilities: ["vector-rendering", "ocean-basemap"],
      });
      const overview = makeJob("m-overview", "World Overview (z0–6)", {
        minZoom: 0,
        maxZoom: 6,
      });

      const ctrl = createMapsController({
        configureDrawer: noopDrawer(),
        refreshPreparations: async () => {},
        getClientLinks: () => [{ transport: "http", label: "HTTPS", url: "/" }],
      });

      ctrl.update([v4Canonical, v4Regional, v4Unpinned, ocean, overview]);

      setCanonicalSnapshotCache({
        active: makeAnnouncement({ revision: "2026-12" }),
        discovered: [],
        canonicalCached: true,
        cachedSourceId: "src-planet-dec",
        mapCompatibility: {
          "m-canon": {
            tier: "canonical-monthly",
            revision: "2026-12",
            expectedSha256: SHA_DEC,
            actualSha256: SHA_DEC,
            reason: "Canonical 2026-12 match",
            crossBuilderDeterministic: true,
            visualComposable: true,
          },
          "m-reg": {
            tier: "regional-extract",
            revision: "2026-12",
            expectedSha256: SHA_DEC,
            actualSha256: SHA_REGIONAL,
            reason: "Regional Geofabrik extract",
            crossBuilderDeterministic: false,
            visualComposable: true,
          },
          "m-unpin": {
            tier: "unpinned",
            reason: "Unpinned",
            crossBuilderDeterministic: false,
            visualComposable: true,
          },
          "m-ocean": {
            tier: "canonical-monthly",
            revision: "2026-12",
            reason: "Ocean archive",
            crossBuilderDeterministic: true,
            visualComposable: true,
          },
          "m-overview": {
            tier: "regional-extract",
            revision: "2026-12",
            reason: "World overview",
            crossBuilderDeterministic: false,
            visualComposable: true,
          },
        },
      });

      const cards = grid.querySelectorAll(".hc-map-card");
      expect(cards.length).toBe(5);

      const pillFor = (titleText: string) => {
        const card = cards.find(
          (c) => c.querySelector(".hc-map-title")?.textContent === titleText,
        );
        return card?.querySelector('[data-role="canonical-compat"]') ?? null;
      };

      const canonPill = pillFor("Vienna Canonical");
      expect(canonPill).toBeTruthy();
      expect(canonPill!.textContent).toBe("Monthly 2026-12");
      expect(canonPill!.className).toBe("hc-pill hc-pill-ok");

      const regPill = pillFor("Tirol Regional");
      expect(regPill).toBeTruthy();
      expect(regPill!.textContent).toBe("Regional PBF");
      expect(regPill!.className).toBe("hc-pill");

      expect(pillFor("Prague Unpinned")).toBeNull();
      expect(pillFor("Europe Ocean")).toBeNull();
      expect(pillFor("World Overview (z0–6)")).toBeNull();
    });
  });
});

// ===========================================================================
// 4. Server & Delivery Tab — Monthly Canonical PBF Basecase (kind:30066) Card
// ===========================================================================
describe("Server & Delivery kind:30066 Monthly Basecase controls", () => {
  test("displays pinned announcement, supports Pin/Unpin, prefills from cached PBF + ocean zip, and publishes kind:30066", async () => {
    await withFakeDom(async (doc) => {
      const card = addEl(doc, doc.body, "section", "srv-canonical-card");
      addEl(doc, card, "p", "srv-canonical-meta");
      const statusPill = addEl(doc, card, "span", "srv-canonical-status-pill");
      const refreshBtn = addEl(doc, card, "button", "srv-canonical-refresh-btn");
      const activeBox = addEl(doc, card, "div", "srv-canonical-active");
      const discoveredList = addEl(
        doc,
        card,
        "div",
        "srv-canonical-discovered-list",
      );
      const details = addEl(doc, card, "details", "srv-canonical-publish-details");
      const form = addEl(doc, details, "form", "srv-canonical-publish-form");
      const prefillSel = addEl(doc, form, "select", "srv-canonical-prefill");
      const revInput = addEl(doc, form, "input", "srv-canonical-revision");
      const colInput = addEl(doc, form, "input", "srv-canonical-collection");
      colInput.value = "planet-monthly";
      const urlInput = addEl(doc, form, "input", "srv-canonical-planet-url");
      const shaInput = addEl(doc, form, "input", "srv-canonical-planet-sha256");
      const labelInput = addEl(
        doc,
        form,
        "input",
        "srv-canonical-source-label",
      );
      const notesInput = addEl(doc, form, "input", "srv-canonical-notes");
      const oceanCheck = addEl(
        doc,
        form,
        "input",
        "srv-canonical-include-ocean",
      );
      oceanCheck.disabled = true;
      const oceanLabel = addEl(doc, form, "span", "srv-canonical-ocean-label");
      addEl(doc, form, "button", "srv-canonical-publish-submit");
      const publishStatus = addEl(
        doc,
        form,
        "span",
        "srv-canonical-publish-status",
      );
      const annMeta = addEl(doc, doc.body, "p", "srv-announcements-meta");
      const annList = addEl(doc, doc.body, "div", "srv-announcements-list");

      const annDec = makeAnnouncement({
        eventId: "evt-dec",
        revision: "2026-12",
        sha256: SHA_DEC,
      });
      const annNov = makeAnnouncement({
        eventId: "evt-nov",
        revision: "2026-11",
        url: "https://planet.openstreetmap.org/pbf/planet-261101.osm.pbf",
        sha256: SHA_NOV,
      });

      let serverState: CanonicalSnapshotAdminResponse = {
        active: annDec,
        discovered: [annDec, annNov],
        canonicalCached: true,
        cachedSourceId: "src-planet-dec",
        mapCompatibility: {},
      };

      const pinRequests: any[] = [];
      const publishRequests: any[] = [];
      const canonicalGetUrls: string[] = [];

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;

        if (
          url === "/admin/canonical-snapshot" ||
          url === "/admin/canonical-snapshot?refresh=1"
        ) {
          canonicalGetUrls.push(url);
          return new Response(JSON.stringify(serverState));
        }
        if (url === "/admin/announcements") {
          return new Response(
            JSON.stringify({
              npub: "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqs5z8k0",
              relays: ["wss://relay.earthly.city"],
              kind0: null,
              maps: [],
              rootManifests: [],
              canonicalSnapshots: [
                {
                  id: "evt-jan-2027",
                  kind: 30066,
                  dTag: "atlas-snapshot/planet-monthly/2027-01",
                  title: "Monthly Canonical PBF · 2027-01",
                  summary: "Pinned Planet PBF sha256 a1b2c3d4e5f6…",
                  createdAt: 1798761600,
                  relayStatuses: [
                    { relay: "wss://relay.earthly.city", status: "ok" },
                  ],
                },
              ],
            }),
          );
        }
        if (url === "/admin/canonical-snapshot/pin") {
          pinRequests.push(body);
          if (body?.unpin) {
            serverState = {
              ...serverState,
              active: null,
              canonicalCached: false,
              cachedSourceId: undefined,
            };
          } else {
            const match =
              serverState.discovered.find((d) => d.eventId === body?.eventId) ??
              null;
            serverState = {
              ...serverState,
              active: match,
              canonicalCached: match?.eventId === "evt-dec",
              cachedSourceId:
                match?.eventId === "evt-dec" ? "src-planet-dec" : undefined,
            };
          }
          return new Response(
            JSON.stringify({
              active: serverState.active,
              canonicalCached: serverState.canonicalCached,
              cachedSourceId: serverState.cachedSourceId,
            }),
          );
        }
        if (url === "/admin/canonical-snapshot/publish") {
          publishRequests.push(body);
          const created = makeAnnouncement({
            eventId: "evt-jan-2027",
            revision: body.revision,
            collection: body.collection,
            url: body.planet.url,
            sha256: body.planet.sha256,
            bytes: body.planet.bytes,
            sourceLabel: body.planet.sourceLabel,
            ocean: body.ocean,
            notes: body.notes,
          });
          serverState = {
            ...serverState,
            active: created,
            discovered: [created, ...serverState.discovered],
            canonicalCached: true,
            cachedSourceId: "src-planet-dec",
          };
          return new Response(
            JSON.stringify({
              announcement: created,
              relays: { published: ["wss://relay.earthly.city"], failed: [] },
            }),
          );
        }
        if (url === "/admin/preparations") {
          return new Response(JSON.stringify({ jobs: [], cachedSources: [] }));
        }
        return new Response(JSON.stringify({}));
      }) as unknown as typeof fetch;

      publishLocalSources({
        cachedSources: [
          {
            id: "src-planet-dec",
            name: "OSM Planet 2026-12-01",
            kind: "planet",
            bytes: 78_000_000_000,
            sha256: SHA_DEC,
            url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
          },
        ],
        oceanSource: {
          url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
          sha256: SHA_OCEAN,
          bytes: 850_000_000,
        },
      });

      const server = createServerController({
        validation: passingValidation(),
      });

      // Default revision filled in YYYY-MM format
      expect(revInput.value).toBe(currentUtcRevision());

      // Load canonical snapshot from server (background load uses fast endpoint without ?refresh=1)
      await server.refreshCanonicalSnapshot(true);
      expect(canonicalGetUrls).toEqual(["/admin/canonical-snapshot"]);

      // Explicit Refresh button click passes ?refresh=1 so server syncs relays
      refreshBtn.click();
      await flushMicrotasks();
      expect(canonicalGetUrls).toEqual([
        "/admin/canonical-snapshot",
        "/admin/canonical-snapshot?refresh=1",
      ]);

      // Active pinned announcement renders revision, URL, truncated sha256, publisher npub, Unpin button
      expect(statusPill.textContent).toContain("Pinned · 2026-12");
      expect(activeBox.dataset.pinned).toBe("true");
      expect(activeBox.textContent).toContain("2026-12");
      expect(activeBox.textContent).toContain(
        "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
      );
      expect(activeBox.textContent).toContain("a1b2c3d4e5f6…5c6d7e8f90");
      expect(activeBox.textContent).toContain("npub1qqqqqq…s5z8k0");

      // Discovered list renders 2 announcements, with 1-click "Pin as Basecase" on unpinned 2026-11
      const pinButtons = discoveredList.querySelectorAll(
        '[data-action="pin-basecase"]',
      );
      expect(pinButtons.length).toBe(1);
      expect(pinButtons[0]!.dataset.eventId).toBe("evt-nov");
      expect(pinButtons[0]!.textContent).toBe("Pin as Basecase");

      // Click "Pin as Basecase" for 2026-11
      pinButtons[0]!.click();
      await flushMicrotasks();
      expect(pinRequests).toEqual([{ eventId: "evt-nov" }]);
      expect(activeBox.textContent).toContain("2026-11");

      // Click "Unpin"
      const unpinBtn = doc.getElementById("srv-canonical-unpin-btn");
      expect(unpinBtn).toBeTruthy();
      unpinBtn!.click();
      await flushMicrotasks();
      expect(pinRequests[1]).toEqual({ unpin: true });
      expect(activeBox.dataset.pinned).toBe("false");
      expect(statusPill.textContent).toBe("Unpinned");

      // Prefill form from cached local PBF + check optional cached ocean zip
      expect(prefillSel.options.length).toBe(2);
      expect(oceanCheck.disabled).toBe(false);
      expect(oceanLabel.textContent).toContain("9988776655…");

      prefillSel.value = "src-planet-dec";
      prefillSel.dispatchEvent({ type: "change", target: prefillSel });
      expect(urlInput.value).toBe(
        "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
      );
      expect(shaInput.value).toBe(SHA_DEC);
      expect(labelInput.value).toBe("OSM Planet 2026-12-01");

      revInput.value = "2027-01";
      notesInput.value = "January 2027 basecase";
      oceanCheck.checked = true;

      form.dispatchEvent({ type: "submit", target: form });
      await flushMicrotasks();

      expect(publishRequests.length).toBe(1);
      expect(publishRequests[0]).toEqual({
        collection: "planet-monthly",
        revision: "2027-01",
        planet: {
          url: "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf",
          sha256: SHA_DEC,
          bytes: 78_000_000_000,
          sourceLabel: "OSM Planet 2026-12-01",
        },
        ocean: {
          url: "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip",
          sha256: SHA_OCEAN,
          bytes: 850_000_000,
        },
        notes: "January 2027 basecase",
        pinAsActive: true,
      });
      expect(publishStatus.textContent).toContain("Published & pinned 2027-01");
      expect(activeBox.dataset.pinned).toBe("true");
      expect(activeBox.textContent).toContain("2027-01");

      // Signed Announcement Inspector displays kind:30066 canonicalSnapshots alongside other events
      expect(annMeta.textContent).toContain("1 signed event");
      expect(annList.textContent).toContain("kind:30066");
      expect(annList.textContent).toContain("Monthly Canonical PBF · 2027-01");
    });
  });

  test("rejects unsafe javascript: URLs and malformed SHA-256 without calling publish API", async () => {
    await withFakeDom(async (doc) => {
      const card = addEl(doc, doc.body, "section", "srv-canonical-card");
      const form = addEl(doc, card, "form", "srv-canonical-publish-form");
      const revInput = addEl(doc, form, "input", "srv-canonical-revision");
      const urlInput = addEl(doc, form, "input", "srv-canonical-planet-url");
      const shaInput = addEl(doc, form, "input", "srv-canonical-planet-sha256");
      const status = addEl(doc, form, "span", "srv-canonical-publish-status");

      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls++;
        return new Response(JSON.stringify({}));
      }) as unknown as typeof fetch;

      createServerController({ validation: passingValidation() });

      revInput.value = "2026-12";
      urlInput.value = "javascript:alert(1)";
      shaInput.value = SHA_DEC;
      form.dispatchEvent({ type: "submit", target: form });
      await flushMicrotasks();

      expect(fetchCalls).toBe(0);
      expect(status.textContent).toContain("valid https:// or http://");

      urlInput.value =
        "https://planet.openstreetmap.org/pbf/planet-261201.osm.pbf";
      shaInput.value = "not-a-sha256";
      form.dispatchEvent({ type: "submit", target: form });
      await flushMicrotasks();

      expect(fetchCalls).toBe(0);
      expect(status.textContent).toContain("64-character hexadecimal SHA-256");
    });
  });
});
