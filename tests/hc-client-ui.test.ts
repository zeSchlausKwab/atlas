import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  APPEARANCE_STORAGE_KEY,
  DARK_MEDIA_QUERY,
  StyleControls,
  isDarkStyle,
  osDefaultPreset,
  resolveSchemeOverride,
} from "../apps/web/src/style";
import {
  extractAnnouncementServerProfile,
  fetchServerProfile,
  formatShortNpub,
  parseServerProfile,
  profileMonogram,
  renderServerProfile,
  sanitizeHttpUrl,
} from "../apps/web/src/server-profile";
import {
  ALPINE_TOPO,
  BLUEPRINT,
  MIDNIGHT,
  PAPER,
  contrastRatio,
  type MapStyle,
} from "../packages/renderer/src/style";

const ROOT = resolve(import.meta.dir, "..");

interface FakeNode {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  hidden: boolean;
  checked: boolean;
  disabled: boolean;
  value: string;
  src: string;
  href: string;
  alt: string;
  title: string;
  target: string;
  rel: string;
  width: number;
  height: number;
  loading: string;
  decoding: string;
  referrerPolicy: string;
  content: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  attrs: Map<string, string>;
  children: FakeNode[];
  parent: FakeNode | null;
  onclick: null | (() => void);
  onchange: null | ((ev: any) => void);
  oninput: null | ((ev: any) => void);
  onerror: null | (() => void);
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  append(...nodes: FakeNode[]): void;
  replaceChildren(...nodes: FakeNode[]): void;
  remove(): void;
  querySelector(sel: string): FakeNode | null;
  querySelectorAll(sel: string): FakeNode[];
}

function makeFakeNode(tagName = "div", id = ""): FakeNode {
  const node: FakeNode = {
    tagName: tagName.toUpperCase(),
    id,
    className: "",
    textContent: "",
    hidden: false,
    checked: false,
    disabled: false,
    value: "",
    src: "",
    href: "",
    alt: "",
    title: "",
    target: "",
    rel: "",
    width: 0,
    height: 0,
    loading: "",
    decoding: "",
    referrerPolicy: "",
    content: "",
    dataset: {},
    style: {},
    attrs: new Map(),
    children: [],
    parent: null,
    onclick: null,
    onchange: null,
    oninput: null,
    onerror: null,
    setAttribute(k: string, v: string) {
      node.attrs.set(k, v);
      if (k === "content") node.content = v;
      if (k === "class") node.className = v;
    },
    getAttribute(k: string) {
      return node.attrs.get(k) ?? null;
    },
    removeAttribute(k: string) {
      node.attrs.delete(k);
    },
    append(...nodes: FakeNode[]) {
      for (const child of nodes) {
        child.parent = node;
        node.children.push(child);
      }
    },
    replaceChildren(...nodes: FakeNode[]) {
      for (const existing of node.children) existing.parent = null;
      node.children = [];
      node.append(...nodes);
    },
    remove() {
      if (!node.parent) return;
      const idx = node.parent.children.indexOf(node);
      if (idx >= 0) node.parent.children.splice(idx, 1);
      node.parent = null;
    },
    querySelector(sel: string) {
      return node.querySelectorAll(sel)[0] ?? null;
    },
    querySelectorAll(sel: string) {
      const out: FakeNode[] = [];
      const matches = (n: FakeNode) => {
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return n.className.split(/\s+/).includes(cls);
        }
        return n.tagName.toLowerCase() === sel.toLowerCase();
      };
      const walk = (curr: FakeNode) => {
        for (const child of curr.children) {
          if (matches(child)) out.push(child);
          walk(child);
        }
      };
      walk(node);
      return out;
    },
  };
  return node;
}

function setupStyleTestEnv(options: {
  initialDark: boolean;
  initialStorage?: Record<string, string>;
}) {
  const storage = new Map<string, string>(
    Object.entries(options.initialStorage ?? {}),
  );
  const elements = new Map<string, FakeNode>();
  const getOrCreate = (id: string, tag = "div") => {
    let found = elements.get(id);
    if (!found) {
      found = makeFakeNode(tag, id);
      elements.set(id, found);
    }
    return found;
  };
  for (const id of [
    "scene-demo",
    "scene-flat",
    "reset-view",
    "scene-extrude",
    "style-export",
    "style-import",
    "style-file",
    "style-status",
    "scene-orientation",
    "scene-badge",
  ]) {
    getOrCreate(id);
  }

  const presetButtons: FakeNode[] = [];
  for (const key of ["auto", "paper", "midnight", "alpine", "blueprint"]) {
    const btn = makeFakeNode("button", `preset-${key}`);
    btn.dataset.preset = key;
    if (key === "auto") {
      const lbl = makeFakeNode("span");
      lbl.className = "preset-auto-label";
      btn.append(lbl);
    }
    presetButtons.push(btn);
  }

  const metaColorScheme = makeFakeNode("meta");
  metaColorScheme.content = "light dark";
  const docEl = makeFakeNode("html");
  const compass = makeFakeNode("span");

  const mediaListeners = new Set<(e: MediaQueryListEvent) => void>();
  const windowListeners = new Map<string, Set<(e: any) => void>>();
  const mql = {
    media: DARK_MEDIA_QUERY,
    matches: options.initialDark,
    addEventListener(type: string, fn: (e: MediaQueryListEvent) => void) {
      if (type === "change") mediaListeners.add(fn);
    },
    removeEventListener(type: string, fn: (e: MediaQueryListEvent) => void) {
      if (type === "change") mediaListeners.delete(fn);
    },
  };

  const appliedStyles: MapStyle[] = [];
  const fakeMap: any = {
    zoom: 12,
    setStyle(style: MapStyle) {
      appliedStyles.push(style);
    },
    setScene() {},
    resetViewSmooth() {},
  };

  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLS = globalThis.localStorage;

  (globalThis as any).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  };
  (globalThis as any).document = {
    documentElement: docEl,
    getElementById: (id: string) => getOrCreate(id),
    createElement: (tag: string) => makeFakeNode(tag),
    querySelectorAll: (sel: string) =>
      sel === "[data-preset]" ? presetButtons : [],
    querySelector: (sel: string) => {
      if (sel === 'meta[name="color-scheme"]') return metaColorScheme;
      if (sel === ".compass") return compass;
      return null;
    },
    dispatchEvent: () => true,
  };
  (globalThis as any).window = {
    matchMedia: (query: string) => {
      expect(query).toBe(DARK_MEDIA_QUERY);
      return mql;
    },
    addEventListener: (type: string, fn: (e: any) => void) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (e: any) => void) => {
      windowListeners.get(type)?.delete(fn);
    },
  };

  const triggerOsTheme = (dark: boolean) => {
    mql.matches = dark;
    for (const fn of [...mediaListeners]) {
      fn({ matches: dark, media: DARK_MEDIA_QUERY } as MediaQueryListEvent);
    }
  };

  const cleanup = () => {
    if (origDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = origDoc;
    if (origWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = origWin;
    if (origLS === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = origLS;
  };

  return {
    storage,
    presetButtons,
    metaColorScheme,
    docEl,
    appliedStyles,
    fakeMap,
    mediaListeners,
    triggerOsTheme,
    buttonFor: (preset: string) =>
      presetButtons.find((b) => b.dataset.preset === preset)!,
    cleanup,
  };
}

describe("OS-Theme Default Style (Paper Light / Midnight Dark) & Live matchMedia", () => {
  test("pure helpers classify presets and resolve color-scheme overrides accurately", () => {
    expect(isDarkStyle(PAPER)).toBe(false);
    expect(isDarkStyle(ALPINE_TOPO)).toBe(false);
    expect(isDarkStyle(BLUEPRINT)).toBe(false);
    expect(isDarkStyle(MIDNIGHT)).toBe(true);

    expect(osDefaultPreset(false).name).toBe("Paper");
    expect(osDefaultPreset(true).name).toBe("Midnight");

    expect(resolveSchemeOverride("auto", PAPER)).toBe("light dark");
    expect(resolveSchemeOverride("auto", MIDNIGHT)).toBe("light dark");
    expect(resolveSchemeOverride("manual", PAPER)).toBe("light");
    expect(resolveSchemeOverride("manual", ALPINE_TOPO)).toBe("light");
    expect(resolveSchemeOverride("manual", BLUEPRINT)).toBe("light");
    expect(resolveSchemeOverride("manual", MIDNIGHT)).toBe("dark");
  });

  test("fresh visitor defaults to Paper in Light Mode and updates live on OS Dark switch", () => {
    const env = setupStyleTestEnv({ initialDark: false });
    try {
      const ctrl = new StyleControls(() => env.fakeMap);
      expect(ctrl.mode).toBe("auto");
      expect(ctrl.style.name).toBe("Paper");
      expect(env.metaColorScheme.content).toBe("light dark");
      expect(env.docEl.getAttribute("data-theme")).toBeNull();
      expect(env.buttonFor("auto").getAttribute("aria-pressed")).toBe("true");
      expect(env.buttonFor("paper").getAttribute("aria-pressed")).toBe("true");
      expect(env.buttonFor("midnight").getAttribute("aria-pressed")).toBe("false");
      expect(env.buttonFor("auto").querySelector(".preset-auto-label")!.textContent).toContain("Light · Paper");

      // OS switches to Dark Mode live -> updates map to Midnight without pinning manual override
      env.triggerOsTheme(true);
      expect(ctrl.mode).toBe("auto");
      expect(ctrl.style.name).toBe("Midnight");
      expect(env.appliedStyles.at(-1)?.name).toBe("Midnight");
      expect(env.metaColorScheme.content).toBe("light dark");
      expect(env.buttonFor("auto").getAttribute("aria-pressed")).toBe("true");
      expect(env.buttonFor("midnight").getAttribute("aria-pressed")).toBe("true");
      expect(env.buttonFor("auto").querySelector(".preset-auto-label")!.textContent).toContain("Dark · Midnight");

      // OS switches back to Light Mode live -> updates map back to Paper
      env.triggerOsTheme(false);
      expect(ctrl.mode).toBe("auto");
      expect(ctrl.style.name).toBe("Paper");
      expect(env.appliedStyles.at(-1)?.name).toBe("Paper");

      ctrl.destroy();
      expect(env.mediaListeners.size).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("fresh visitor in Dark Mode defaults directly to Midnight", () => {
    const env = setupStyleTestEnv({ initialDark: true });
    try {
      const ctrl = new StyleControls(() => env.fakeMap);
      expect(ctrl.mode).toBe("auto");
      expect(ctrl.style.name).toBe("Midnight");
      expect(env.metaColorScheme.content).toBe("light dark");
      expect(env.buttonFor("midnight").getAttribute("aria-pressed")).toBe("true");
      expect(env.buttonFor("auto").getAttribute("aria-pressed")).toBe("true");
      ctrl.destroy();
    } finally {
      env.cleanup();
    }
  });

  test("manual preset selection persists override across OS changes and Match OS reverts cleanly", () => {
    const env = setupStyleTestEnv({ initialDark: false });
    try {
      const ctrl = new StyleControls(() => env.fakeMap);

      // Pin Midnight manually while on Light OS
      env.buttonFor("midnight").onclick!();
      expect(ctrl.mode).toBe("manual");
      expect(ctrl.style.name).toBe("Midnight");
      expect(env.metaColorScheme.content).toBe("dark");
      expect(env.docEl.getAttribute("data-theme")).toBe("dark");
      expect(env.buttonFor("auto").getAttribute("aria-pressed")).toBe("false");
      expect(env.storage.has(APPEARANCE_STORAGE_KEY)).toBe(true);

      // OS toggles dark then light -> manual Midnight pin MUST stay intact & stored
      env.triggerOsTheme(true);
      env.triggerOsTheme(false);
      expect(ctrl.mode).toBe("manual");
      expect(ctrl.style.name).toBe("Midnight");
      expect(env.metaColorScheme.content).toBe("dark");
      expect(env.storage.has(APPEARANCE_STORAGE_KEY)).toBe(true);

      // Pin Alpine Topo -> switches UI color-scheme to light
      env.buttonFor("alpine").onclick!();
      expect(ctrl.style.name).toBe("Alpine Topo");
      expect(env.metaColorScheme.content).toBe("light");
      expect(env.docEl.getAttribute("data-theme")).toBe("light");

      // Reload controller -> keeps Alpine Topo manual override even if OS is dark
      ctrl.destroy();
      env.triggerOsTheme(true);
      const reloaded = new StyleControls(() => env.fakeMap);
      expect(reloaded.mode).toBe("manual");
      expect(reloaded.style.name).toBe("Alpine Topo");
      expect(env.metaColorScheme.content).toBe("light");

      // Click Match OS -> reverts to auto and follows current Dark OS (Midnight)
      env.buttonFor("auto").onclick!();
      expect(reloaded.mode).toBe("auto");
      expect(reloaded.style.name).toBe("Midnight");
      expect(env.metaColorScheme.content).toBe("light dark");
      expect(env.docEl.getAttribute("data-theme")).toBeNull();
      expect(env.storage.has(APPEARANCE_STORAGE_KEY)).toBe(false);
      reloaded.destroy();
    } finally {
      env.cleanup();
    }
  });

  test("camera scene changes in auto mode do not pin the map theme", () => {
    const env = setupStyleTestEnv({ initialDark: false });
    try {
      const ctrl = new StyleControls(() => env.fakeMap);
      ctrl.receiveScene({
        pitch: 45,
        bearing: 15,
        extrude: true,
        fallbackHeight: 12,
        heightScale: 1,
        shading: 0.8,
      });
      expect(ctrl.mode).toBe("auto");
      const saved = JSON.parse(env.storage.get(APPEARANCE_STORAGE_KEY)!);
      expect(saved.mode).toBe("auto");
      expect(saved.style).toBeUndefined();
      ctrl.destroy();

      // Reload under Dark OS -> preserves tilted scene AND adapts style to Midnight
      env.triggerOsTheme(true);
      const reloaded = new StyleControls(() => env.fakeMap);
      expect(reloaded.mode).toBe("auto");
      expect(reloaded.style.name).toBe("Midnight");
      expect(reloaded.scene.pitch).toBe(45);
      reloaded.destroy();
    } finally {
      env.cleanup();
    }
  });
});

describe("Live Server Profile Branding & Sanitization", () => {
  test("parses /catalog serverProfile, announcement server metadata, and older catalogs gracefully", () => {
    const fromCatalog = parseServerProfile({
      maps: [],
      serverProfile: {
        npub: "npub144w9g5cx3s3m8u4hkq7xljdv77drm5fugqjyeepj4sa3wamvaqdqwnnycv",
        pubkeyHex: "ab".repeat(32),
        name: "  Alpine Community Atlas  ",
        description: "Self-hosted OSM v4 slices\nfor Central Europe",
        image: "https://maps.example.org/avatar.png",
        website: "https://maps.example.org/",
        region: "Central Europe",
      },
      publicBaseUrl: "https://maps.example.org",
    });
    expect(fromCatalog).toEqual({
      npub: "npub144w9g5cx3s3m8u4hkq7xljdv77drm5fugqjyeepj4sa3wamvaqdqwnnycv",
      pubkeyHex: "ab".repeat(32),
      name: "Alpine Community Atlas",
      description: "Self-hosted OSM v4 slices for Central Europe",
      image: "https://maps.example.org/avatar.png",
      website: "https://maps.example.org/",
      region: "Central Europe",
      publicBaseUrl: "https://maps.example.org/",
    });

    // Older server without serverProfile falls back cleanly
    expect(parseServerProfile({ maps: [] })).toBeUndefined();
    expect(parseServerProfile(null)).toBeUndefined();

    // Announcement fallback extracts server object
    const fromAnnouncement = extractAnnouncementServerProfile(
      JSON.stringify({
        server: {
          name: "Danube Relay",
          description: "Regional FIPS mirror",
          image: "https://danube.example/logo.webp",
        },
      }),
      "cd".repeat(32),
    );
    expect(fromAnnouncement?.name).toBe("Danube Relay");
    expect(fromAnnouncement?.pubkeyHex).toBe("cd".repeat(32));
  });

  test("rejects unsafe URL schemes and renders profile safely with fallback monogram on image error", () => {
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeHttpUrl("data:image/svg+xml,<svg onload=alert(1)>")).toBeUndefined();
    expect(sanitizeHttpUrl("vbscript:msgbox(1)")).toBeUndefined();
    expect(sanitizeHttpUrl("file:///etc/passwd")).toBeUndefined();
    expect(sanitizeHttpUrl("https://user:secret@example.com/a.png")).toBeUndefined();
    expect(sanitizeHttpUrl("https://cdn.example.com/avatar.png")).toBe(
      "https://cdn.example.com/avatar.png",
    );

    expect(profileMonogram("Alpine Atlas")).toBe("AA");
    expect(profileMonogram("Vienna")).toBe("VI");
    expect(formatShortNpub("npub144w9g5cx3s3m8u4hkq7xljdv77drm5fugqjyeepj4sa3wamvaqdqwnnycv")).toBe(
      "npub144w9g5…wnnycv",
    );

    const origDoc = globalThis.document;
    (globalThis as any).document = {
      createElement: (tag: string) => makeFakeNode(tag),
    };
    try {
      const container = makeFakeNode("div", "server-brand");
      const maliciousPayload = parseServerProfile({
        serverProfile: {
          name: '<img src=x onerror="alert(1)"> Host',
          description: "<script>evil()</script>Fast maps",
          image: "javascript:alert(1)",
          website: "javascript:alert(2)",
        },
      });
      expect(maliciousPayload?.image).toBeUndefined();
      expect(maliciousPayload?.website).toBeUndefined();

      renderServerProfile(container as any, maliciousPayload);
      expect(container.hidden).toBe(false);
      // No <img> created for rejected URL; monogram badge shown immediately
      expect(container.querySelectorAll("img")).toHaveLength(0);
      const monogramOnly = container.querySelector(".server-brand-monogram")!;
      expect(monogramOnly.hidden).toBe(false);
      // Literal text content preserved (never parsed as HTML)
      expect(container.querySelector(".server-brand-name")!.textContent).toBe(
        '<img src=x onerror="alert(1)"> Host',
      );
      expect(container.querySelector(".server-brand-desc")!.textContent).toBe(
        "<script>evil()</script>Fast maps",
      );

      // Valid https avatar -> renders <img> and falls back to monogram cleanly on error
      const validProfile = parseServerProfile({
        serverProfile: {
          name: "Vienna Node",
          description: "Austria + Alps full-stack v4",
          image: "https://maps.vienna.example/icon.png",
          website: "https://maps.vienna.example",
          region: "Austria",
          npub: "npub144w9g5cx3s3m8u4hkq7xljdv77drm5fugqjyeepj4sa3wamvaqdqwnnycv",
        },
      });
      renderServerProfile(container as any, validProfile);
      const img = container.querySelector("img")!;
      const monogram = container.querySelector(".server-brand-monogram")!;
      expect(img.src).toBe("https://maps.vienna.example/icon.png");
      expect(img.referrerPolicy).toBe("no-referrer");
      expect(monogram.hidden).toBe(true);
      expect(monogram.textContent).toBe("VN");
      expect(container.querySelector("a")!.href).toBe("https://maps.vienna.example/");
      expect(container.querySelector("a")!.rel).toBe("noopener noreferrer");

      // Simulate broken image load -> removes <img> and reveals monogram badge
      img.onerror!();
      expect(container.querySelectorAll("img")).toHaveLength(0);
      expect(monogram.hidden).toBe(false);

      // Clearing profile hides the branding container
      renderServerProfile(container as any, undefined);
      expect(container.hidden).toBe(true);
      expect(container.children).toHaveLength(0);
    } finally {
      if (origDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDoc;
    }
  });

  test("fetchServerProfile handles live catalog response and fails safely on older/offline hosts", async () => {
    const profile = await fetchServerProfile("https://maps.example/catalog", {
      fetchImpl: (async () =>
        Response.json({
          maps: [],
          serverProfile: {
            name: "GCP Global Seed",
            description: "World z5 geometry host",
            image: "https://maps.example/avatar.png",
          },
        })) as unknown as typeof fetch,
    });
    expect(profile?.name).toBe("GCP Global Seed");

    const older = await fetchServerProfile("https://legacy.example/catalog", {
      fetchImpl: (async () =>
        Response.json({ maps: [] })) as unknown as typeof fetch,
    });
    expect(older).toBeUndefined();

    const failed = await fetchServerProfile("https://down.example/catalog", {
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    expect(failed).toBeUndefined();
  });
});

describe("Decluttered Client Markup, Connection & Diagnostics Disclosure & Dark Mode CSS", () => {
  test("index.html and compose.html declare color-scheme, clean workspace, and collapsible Connection & Diagnostics", () => {
    const html = readFileSync(resolve(ROOT, "apps/web/index.html"), "utf8");
    const composeHtml = readFileSync(
      resolve(ROOT, "apps/web/compose.html"),
      "utf8",
    );

    // Mandatory color-scheme meta tag in both HTML documents
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(composeHtml).toContain(
      '<meta name="color-scheme" content="light dark"',
    );

    // Noisy dev banners & obsolete Hashtree-only copy removed
    expect(html).not.toContain("CLIENT DEMO · independent map consumer");
    expect(html).not.toContain("Selected data · many possibilities");
    expect(html).not.toContain(">v0.2<");
    expect(html).not.toContain("PROTOTYPE 009");
    expect(html).not.toContain("Reading signed Hashtree announcements");
    expect(html).not.toContain("Hashtree delivery");

    // All 4 cartographic presets + Match OS button present
    expect(html).toContain('data-preset="auto"');
    expect(html).toContain('data-preset="paper"');
    expect(html).toContain('data-preset="midnight"');
    expect(html).toContain('data-preset="alpine"');
    expect(html).toContain('data-preset="blueprint"');

    // Collapsible <details id="connection-diagnostics"> collapsed by default (no `open` attr)
    const diagMatch = html.match(
      /<details([^>]*id="connection-diagnostics"[^>]*)>([\s\S]*?)<\/details>\s*<\/section>/,
    );
    expect(diagMatch).not.toBeNull();
    const diagAttrs = diagMatch![1]!;
    const diagInner = diagMatch![2]!;
    expect(diagAttrs).not.toMatch(/\bopen\b/);
    expect(diagInner).toContain("<summary>Connection &amp; Diagnostics</summary>");
    // Accordion guidance: no heading tags inside <summary>
    expect(diagInner).not.toMatch(/<summary>[\s\S]*?<h[1-6]\b/i);

    // Developer/network controls tucked inside Connection & Diagnostics
    expect(diagInner).toContain('id="server-address"');
    expect(diagInner).toContain("HTTP discovery bootstrap (optional)");
    expect(diagInner).toContain('id="composition-transport"');
    expect(diagInner).toContain('id="composition-http-fallback"');
    expect(diagInner).toContain('id="tile-grid"');
    expect(diagInner).toContain('id="cache-view"');
    expect(diagInner).toContain('id="offline"');

    // Floating transport card on map canvas stays crisp and free of diagnostic checkboxes
    const transportCardMatch = html.match(
      /<div class="transport-card">([\s\S]*?)<\/div>\s*<div id="cache-paused"/,
    );
    expect(transportCardMatch).not.toBeNull();
    expect(transportCardMatch![1]!).not.toContain('id="tile-grid"');
    expect(transportCardMatch![1]!).not.toContain('id="cache-view"');
    expect(transportCardMatch![1]!).not.toContain('id="offline"');
  });

  test("client.css supports light & dark modes with light-dark(), prefers-color-scheme fallback, and WCAG AA contrast", () => {
    const css = readFileSync(resolve(ROOT, "apps/shared/client.css"), "utf8");
    expect(css).toContain("color-scheme: light dark;");
    expect(css).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="dark"])',
    );
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("@supports (color: light-dark(white, black))");
    expect(css).toContain("light-dark(");
    expect(css).toContain(".server-brand-card");
    expect(css).toContain(".connection-diagnostics");
    expect(css).toContain(".swatch-auto");

    // Verify WCAG AA >= 4.5:1 contrast for primary & muted dark-mode ink on dark surfaces
    const surfaceDark = css.match(/--vc-surface-solid-dark:\s*(#[0-9a-fA-F]{6})/)?.[1]!;
    const wellDark = css.match(/--vc-well-dark:\s*(#[0-9a-fA-F]{6})/)?.[1]!;
    const inkDark = css.match(/--ink-dark:\s*(#[0-9a-fA-F]{6})/)?.[1]!;
    const mutedDark = css.match(/--muted-dark:\s*(#[0-9a-fA-F]{6})/)?.[1]!;
    const cobaltDeepDark = css.match(/--cobalt-deep-dark:\s*(#[0-9a-fA-F]{6})/)?.[1]!;
    const cobaltTintDark = css.match(/--cobalt-tint-dark:\s*(#[0-9a-fA-F]{6})/)?.[1]!;

    expect(contrastRatio(inkDark, surfaceDark)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(mutedDark, wellDark)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(cobaltDeepDark, cobaltTintDark)).toBeGreaterThanOrEqual(4.5);
  });

  test("server-profile.ts and map-workbench.ts contain zero innerHTML sinks", () => {
    const serverProfileSrc = readFileSync(
      resolve(ROOT, "apps/web/src/server-profile.ts"),
      "utf8",
    );
    const workbenchSrc = readFileSync(
      resolve(ROOT, "apps/web/src/map-workbench.ts"),
      "utf8",
    );
    expect(serverProfileSrc).not.toContain("innerHTML");
    expect(workbenchSrc).not.toContain("innerHTML");
  });

  test("HTTPS is the primary web transport option and browser FIPS fetch errors translate with a Switch to HTTPS action", async () => {
    const { formatTransportError } = await import("../apps/web/src/transport");
    const html = readFileSync(resolve(ROOT, "apps/web/index.html"), "utf8");
    const selectMatch = html.match(
      /<select id="composition-transport">([\s\S]*?)<\/select>/,
    );
    expect(selectMatch).not.toBeNull();
    const httpPos = selectMatch![1]!.indexOf('value="http"');
    const fipsPos = selectMatch![1]!.indexOf('value="fips"');
    expect(httpPos).toBeGreaterThan(-1);
    expect(fipsPos).toBeGreaterThan(httpPos);
    expect(html).toContain('id="error-switch-https"');

    const translated = formatTransportError(
      "TypeError: Hashtree network fetch failed (AggregateError: TCP/FIPS blob availability is uncertain)",
      "fips",
    );
    expect(translated.suggestHttps).toBe(true);
    expect(translated.text).toContain("Native FIPS mesh streaming");
    expect(translated.text).toContain("HTTPS");

    const passthrough = formatTransportError("Map not found (HTTP 404)", "http");
    expect(passthrough.suggestHttps).toBe(false);
    expect(passthrough.text).toBe("Map not found (HTTP 404)");
  });
});
