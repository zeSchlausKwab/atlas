import type { WorkspaceMap } from "../../../packages/renderer/src/workspace-map";
import {
  PAPER,
  MIDNIGHT,
  FLAT_SCENE,
  STYLE_PRESETS,
  parseStyle,
  parseScene,
  rgb,
  type MapStyle,
  type MapScene,
  type PaintClass,
} from "../../../packages/renderer/src/style";

export const APPEARANCE_STORAGE_KEY = "atlas-appearance-v1";
export const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export type ThemeMode = "auto" | "manual";
export type ColorSchemeContent = "light dark" | "light" | "dark";

interface StoredAppearance {
  mode?: ThemeMode;
  style?: MapStyle;
  scene?: MapScene;
  roadBaseline?: number;
}

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T | null;

/** Relative sRGB luminance check to classify any cartographic style as dark or light. */
export function isDarkStyle(style: Pick<MapStyle, "name" | "background">): boolean {
  const [r, g, b] = rgb(style.background);
  const lin = (v: number) =>
    v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return lum < 0.22;
}

/** Default map preset when following the operating system color scheme. */
export function osDefaultPreset(prefersDark: boolean): MapStyle {
  return parseStyle(prefersDark ? MIDNIGHT : PAPER);
}

/** Resolve `<meta name="color-scheme">` content for the active theme mode and style. */
export function resolveSchemeOverride(
  mode: ThemeMode,
  style: Pick<MapStyle, "name" | "background">,
): ColorSchemeContent {
  if (mode === "auto") return "light dark";
  return isDarkStyle(style) ? "dark" : "light";
}

function isFlatScene(scene: MapScene): boolean {
  return (
    Math.abs(scene.pitch - FLAT_SCENE.pitch) < 1e-4 &&
    Math.abs(scene.bearing - FLAT_SCENE.bearing) < 1e-4 &&
    scene.extrude === FLAT_SCENE.extrude &&
    scene.fallbackHeight === FLAT_SCENE.fallbackHeight &&
    scene.heightScale === FLAT_SCENE.heightScale &&
    scene.shading === FLAT_SCENE.shading
  );
}

function getColorSchemeMediaQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return null;
  try {
    return window.matchMedia(DARK_MEDIA_QUERY);
  } catch {
    return null;
  }
}

/** One controller survives package changes; appearance never changes data permissions. */
export class StyleControls {
  style: MapStyle = parseStyle(PAPER);
  scene: MapScene = { ...FLAT_SCENE };
  mode: ThemeMode = "auto";
  private readonly mediaQuery: MediaQueryList | null;
  private prefersDark = false;
  private readonly onMediaChange: (event: MediaQueryListEvent) => void;
  private readonly onStorage: (event: StorageEvent) => void;

  constructor(private readonly map: () => WorkspaceMap | undefined) {
    this.mediaQuery = getColorSchemeMediaQuery();
    this.prefersDark = Boolean(this.mediaQuery?.matches);
    this.loadFromStorage();

    this.onMediaChange = (event: MediaQueryListEvent) => {
      this.prefersDark = Boolean(event.matches);
      if (this.mode !== "auto") {
        // Keep manual user pins intact even when OS changes to match them.
        this.sync();
        return;
      }
      this.style = osDefaultPreset(this.prefersDark);
      this.map()?.setStyle(this.style);
      this.syncColorScheme();
      this.sync();
      const status = el("style-status");
      if (status) {
        status.textContent = `Switched to ${this.style.name} to match system appearance.`;
      }
      document.dispatchEvent(new Event("atlas-view-change"));
    };

    if (this.mediaQuery) {
      if (typeof this.mediaQuery.addEventListener === "function") {
        this.mediaQuery.addEventListener("change", this.onMediaChange);
      } else if (typeof this.mediaQuery.addListener === "function") {
        this.mediaQuery.addListener(this.onMediaChange);
      }
    }

    this.onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== APPEARANCE_STORAGE_KEY) return;
      this.loadFromStorage();
      this.map()?.setStyle(this.style);
      this.map()?.setScene(this.scene);
      this.syncColorScheme();
      this.sync();
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("storage", this.onStorage);
    }

    for (const button of document.querySelectorAll<HTMLButtonElement>(
      "[data-preset]",
    ))
      button.onclick = () => {
        const key = button.dataset.preset ?? "";
        if (key === "auto") {
          this.useSystemTheme();
          return;
        }
        const preset = STYLE_PRESETS[key];
        if (!preset) return;
        this.mode = "manual";
        this.style = parseStyle(preset);
        this.apply();
      };
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "[data-color]",
    ))
      input.oninput = () => {
        const key = input.dataset.color!;
        if (key === "background") this.style.background = input.value;
        else if (key === "labelColor") this.style.labels.color = input.value;
        else if (key === "labelHalo") this.style.labels.halo = input.value;
        else this.style.colors[key as PaintClass] = input.value;
        this.style.name = "Custom";
        this.mode = "manual";
        this.apply();
      };
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "[data-paint]",
    ))
      input.oninput = () => {
        const key = input.dataset.paint!;
        if (key === "labels") this.style.labels.scale = Number(input.value);
        else
          this.style.widths[key as keyof MapStyle["widths"]] = Number(
            input.value,
          );
        this.style.name = "Custom";
        this.mode = "manual";
        this.apply();
      };
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "[data-scene]",
    ))
      input.oninput = () => {
        this.scene[
          input.dataset.scene as "fallbackHeight" | "heightScale" | "shading"
        ] = Number(input.value);
        this.applyScene();
      };
    const sceneDemo = el("scene-demo");
    if (sceneDemo)
      sceneDemo.onclick = () => {
        this.scene = {
          pitch: 52,
          bearing: -25,
          extrude: true,
          fallbackHeight: 12,
          heightScale: 1,
          shading: 0.8,
        };
        const map = this.map();
        if (map) map.zoom = Math.max(map.zoom, 17);
        this.applyScene();
      };
    const sceneFlat = el("scene-flat");
    if (sceneFlat) sceneFlat.onclick = () => this.reset(true);
    // Interactive north-reset compass smoothly resets bearing & pitch to 0.
    const resetView = el("reset-view");
    if (resetView) resetView.onclick = () => this.reset(false);
    const sceneExtrude = el<HTMLInputElement>("scene-extrude");
    if (sceneExtrude)
      sceneExtrude.onchange = (e) => {
        this.scene.extrude = (e.target as HTMLInputElement).checked;
        this.applyScene();
      };
    const styleExport = el("style-export");
    if (styleExport)
      styleExport.onclick = () => {
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(this.style, null, 2) + "\n"], {
            type: "application/json",
          }),
        );
        const a = document.createElement("a");
        a.href = url;
        a.download = `atlas-${this.style.name.toLowerCase().replace(/[^a-z0-9-]/g, "-")}.style.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        const status = el("style-status");
        if (status)
          status.textContent =
            "Style exported. Data choices and camera stay separate.";
      };
    const styleImport = el("style-import");
    if (styleImport)
      styleImport.onclick = () => el<HTMLInputElement>("style-file")?.click();
    const styleFile = el<HTMLInputElement>("style-file");
    if (styleFile)
      styleFile.onchange = async (e) => {
        const input = e.target as HTMLInputElement,
          file = input.files?.[0];
        if (!file) return;
        try {
          if (file.size > 16384)
            throw new Error("Style files must be 16 KB or smaller");
          this.style = parseStyle(JSON.parse(await file.text()));
          this.mode = "manual";
          this.apply();
          const status = el("style-status");
          if (status) status.textContent = `Imported ${this.style.name}.`;
        } catch (err) {
          const status = el("style-status");
          if (status)
            status.textContent = `Could not import: ${err instanceof Error ? err.message : String(err)}`;
        }
        input.value = "";
      };
    this.syncColorScheme();
    this.sync();
  }

  private loadFromStorage() {
    this.mode = "auto";
    this.style = osDefaultPreset(this.prefersDark);
    this.scene = { ...FLAT_SCENE };
    try {
      const raw =
        typeof localStorage !== "undefined"
          ? localStorage.getItem(APPEARANCE_STORAGE_KEY)
          : null;
      const saved = (raw ? JSON.parse(raw) : null) as StoredAppearance | null;
      if (saved && typeof saved === "object") {
        if (saved.scene) {
          this.scene = parseScene(saved.scene);
        }
        if (saved.mode === "auto") {
          this.mode = "auto";
          this.style = osDefaultPreset(this.prefersDark);
        } else if (saved.style) {
          this.mode = "manual";
          this.style = parseStyle(saved.style);
          // Adopt the slimmer baseline once without losing the saved palette or camera.
          if (saved.roadBaseline !== 2) this.style.widths.roads = 1;
        }
      }
    } catch {
      /* Ignore stale or invalid preferences; keep OS-theme default. */
    }
  }

  /** Revert from a manual preset override back to automatic OS Light/Dark matching. */
  useSystemTheme() {
    this.mode = "auto";
    this.prefersDark = Boolean(this.mediaQuery?.matches);
    this.style = osDefaultPreset(this.prefersDark);
    this.map()?.setStyle(this.style);
    this.save();
    this.syncColorScheme();
    this.sync();
    const status = el("style-status");
    if (status) {
      status.textContent = `Matching system appearance (${this.style.name}) · no additional map data requested.`;
    }
    document.dispatchEvent(new Event("atlas-view-change"));
  }

  load(style: MapStyle, scene: MapScene) {
    this.mode = "manual";
    this.style = parseStyle(style);
    this.scene = parseScene(scene);
    this.map()?.setStyle(this.style);
    this.map()?.setScene(this.scene);
    this.save();
    this.syncColorScheme();
    this.sync();
  }

  receiveScene(scene: MapScene) {
    this.scene = parseScene(scene);
    this.save();
    this.sync();
  }

  destroy() {
    if (this.mediaQuery) {
      if (typeof this.mediaQuery.removeEventListener === "function") {
        this.mediaQuery.removeEventListener("change", this.onMediaChange);
      } else if (typeof this.mediaQuery.removeListener === "function") {
        this.mediaQuery.removeListener(this.onMediaChange);
      }
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", this.onStorage);
    }
  }

  private reset(resetExtrude: boolean) {
    const activeMap = this.map();
    if (activeMap?.resetViewSmooth) {
      activeMap.resetViewSmooth(resetExtrude);
      document.dispatchEvent(new Event("atlas-view-change"));
      return;
    }
    this.scene = {
      ...this.scene,
      pitch: 0,
      bearing: 0,
      extrude: resetExtrude ? false : this.scene.extrude,
    };
    this.applyScene();
  }

  private syncColorScheme() {
    const scheme = resolveSchemeOverride(this.mode, this.style);
    const meta = document.querySelector?.<HTMLMetaElement>(
      'meta[name="color-scheme"]',
    );
    if (meta) {
      meta.content = scheme;
    }
    const root = document.documentElement;
    if (root && typeof root.setAttribute === "function") {
      if (scheme === "light dark") {
        root.removeAttribute?.("data-theme");
      } else {
        root.setAttribute("data-theme", scheme);
      }
    }
  }

  private save() {
    if (typeof localStorage === "undefined") return;
    try {
      if (this.mode === "auto") {
        if (isFlatScene(this.scene) && typeof localStorage.removeItem === "function") {
          localStorage.removeItem(APPEARANCE_STORAGE_KEY);
        } else {
          localStorage.setItem(
            APPEARANCE_STORAGE_KEY,
            JSON.stringify({
              mode: "auto",
              scene: this.scene,
              roadBaseline: 2,
            } satisfies StoredAppearance),
          );
        }
        return;
      }
      localStorage.setItem(
        APPEARANCE_STORAGE_KEY,
        JSON.stringify({
          mode: "manual",
          style: this.style,
          scene: this.scene,
          roadBaseline: 2,
        } satisfies StoredAppearance),
      );
    } catch {
      /* Ignore storage restrictions; theme still applies for this session. */
    }
  }

  private apply() {
    this.map()?.setStyle(this.style);
    this.save();
    this.syncColorScheme();
    this.sync();
    const status = el("style-status");
    if (status)
      status.textContent =
        "Appearance updated · no additional map data requested.";
    document.dispatchEvent(new Event("atlas-view-change"));
  }

  private applyScene() {
    this.map()?.setScene(this.scene);
    this.save();
    this.sync();
    document.dispatchEvent(new Event("atlas-view-change"));
  }

  private sync() {
    const resolvedOsPreset = this.prefersDark ? "Midnight" : "Paper";
    const resolvedOsLabel = this.prefersDark ? "Dark" : "Light";
    for (const b of document.querySelectorAll<HTMLButtonElement>(
      "[data-preset]",
    )) {
      const key = b.dataset.preset ?? "";
      if (key === "auto") {
        b.setAttribute("aria-pressed", String(this.mode === "auto"));
        const label = b.querySelector?.<HTMLElement>(".preset-auto-label");
        if (label) {
          label.textContent = `Match OS (${resolvedOsLabel} · ${resolvedOsPreset})`;
        }
        continue;
      }
      const preset = STYLE_PRESETS[key];
      b.setAttribute(
        "aria-pressed",
        String(!!preset && this.style.name === preset.name),
      );
    }
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "[data-color]",
    )) {
      const k = input.dataset.color!;
      input.value =
        k === "background"
          ? this.style.background
          : k === "labelColor"
            ? this.style.labels.color
            : k === "labelHalo"
              ? this.style.labels.halo
              : this.style.colors[k as PaintClass];
    }
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "[data-paint]",
    )) {
      const k = input.dataset.paint!,
        value =
          k === "labels"
            ? this.style.labels.scale
            : this.style.widths[k as keyof MapStyle["widths"]];
      input.value = String(value);
      const out = el(`${input.id}-value`);
      if (out)
        out.textContent =
          k === "buildingEdges"
            ? `${value.toFixed(1)} px`
            : `${value.toFixed(2)}×`;
    }
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "[data-scene]",
    )) {
      const k = input.dataset.scene as
          | "fallbackHeight"
          | "heightScale"
          | "shading",
        value = this.scene[k];
      input.value = String(value);
      const out = el(`${input.id}-value`);
      if (out)
        out.textContent =
          k === "fallbackHeight"
            ? `${value} m`
            : k === "shading"
              ? `${Math.round(value * 100)}%`
              : `${value.toFixed(2)}×`;
    }
    const aligned =
      Math.abs(this.scene.pitch) < 0.5 && Math.abs(this.scene.bearing) < 0.5;
    const resetBtn = el("reset-view");
    if (resetBtn) {
      resetBtn.hidden = aligned;
      resetBtn.setAttribute(
        "aria-label",
        aligned
          ? "North up, top-down"
          : `Reset to north-up, top-down (${Math.round(this.scene.pitch)}° tilt, ${Math.round(this.scene.bearing)}° bearing)`,
      );
    }
    const compass = document.querySelector?.<HTMLElement>(".compass");
    if (compass) {
      compass.style.transform = `rotate(${-this.scene.bearing}deg)`;
    }
    const extrudeInput = el<HTMLInputElement>("scene-extrude");
    if (extrudeInput) extrudeInput.checked = this.scene.extrude;
    const orientation = el("scene-orientation");
    if (orientation)
      orientation.textContent = `${Math.round(this.scene.pitch)}° tilt · ${Math.round(this.scene.bearing)}° bearing`;
    const badge = el("scene-badge");
    if (badge) {
      const buildingsInput = document.querySelector?.<HTMLInputElement>(
        '[data-mask="4"]',
      );
      badge.hidden =
        !this.scene.extrude || buildingsInput?.checked === false;
    }
  }
}
