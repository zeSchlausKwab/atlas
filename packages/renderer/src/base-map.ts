import { captureMapFrame } from "./screenshot";
import { FeatureOverlay } from "./features";
import { MapInput } from "./input";
import { createTileMesher, type TileMesher } from "./mesher";
import { defaultOverlays, type OverlayFrame } from "./overlays";
import { RasterCompositor, type RasterLayerViews } from "./raster";
import { SharedMeshCache } from "./tile-scheduler";
import {
  PAPER,
  FLAT_SCENE,
  compileStyle,
  parseScene,
  type MapStyle,
  type MapScene,
} from "./style";
import {
  cameraBounds,
  fitZoom,
  groundDelta,
  screenToWorld,
  type Camera,
} from "./camera";
import { project, unproject, type Peak } from "../../format/src/index";
import type { MapFeature, Bounds } from "../../features/src/index";
import type { Location } from "../../geocoding/src/model";
import type {
  Position,
  WalkingResult,
  Reachable,
} from "../../routing/src/index";
import type { Renderer } from "../pkg/atlas_renderer";
import type { MapStats } from "./map";

export const MAX_VIEW_ZOOM = 20;
const MIN_WORLD_Y = 0.001;
const MAX_WORLD_Y = 0.999;

/** Clamps normalized Web Mercator camera center away from pole singularities (~±85.05°). */
export function clampWorldCenter(
  center: readonly [number, number],
): [number, number] {
  const x = Number.isFinite(center[0])
    ? Math.max(0, Math.min(1, center[0]))
    : 0.5;
  const y = Number.isFinite(center[1])
    ? Math.max(MIN_WORLD_Y, Math.min(MAX_WORLD_Y, center[1]))
    : 0.5;
  return [x, y];
}

function normalizeBearing(angle: number): number {
  const wrapped = ((((angle + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

function prefersReducedMotion() {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Shared WebGL2/Canvas map controller backing both single-archive `AtlasMap`
 * and multi-source `CompositionMap`: camera, gestures, pole clamping, smooth
 * animations, worker meshing, integer tile IDs, shared mesh cache budget,
 * single raster compositor canvas, overlays, and WebGL context recovery. */
export abstract class BaseMap {
  renderer!: Renderer;
  readonly overlays = defaultOverlays();
  protected featureOverlay = new FeatureOverlay();
  protected style: MapStyle = compileStyle(PAPER).style;
  protected scene: MapScene = { ...FLAT_SCENE };
  protected state: OverlayFrame["state"] = {
    routingCells: [],
    reachable: null,
    selection: null,
    grid: false,
    cache: false,
    route: null,
    endpoints: [null, null],
    location: null,
    selected: null,
  };
  protected cacheDepth = 2;
  protected picker: {
    owner: string;
    choose: (position: Position) => void;
    cancel: () => void;
    finish?: () => void;
  } | null = null;
  protected overlay: HTMLCanvasElement;
  protected rasterCompositor: RasterCompositor;
  protected mesher: TileMesher;
  protected sharedMeshes: SharedMeshCache;
  protected input!: MapInput;
  protected observer: ResizeObserver;
  protected frame = 0;
  protected animFrame = 0;
  protected dead = false;
  protected contextLost = false;
  private contextAbort = new AbortController();
  private tileIds = new Map<string, number>();
  private nextTileId = 1;
  protected rasterLayers: RasterLayerViews = {};
  protected rasterOpacity = 0.6;

  center: [number, number] = [0.5, 0.5];
  zoom = 10;

  onFeatureSelect?: (id: string) => void;
  onPoiSelect?: (poi: Location) => void;
  onPickModeChange?: (hint: string | null) => void;
  onSceneChange?: (scene: MapScene) => void;

  constructor(
    readonly canvas: HTMLCanvasElement,
    meshBudget = 96 * 1024 * 1024,
  ) {
    this.overlay = document.createElement("canvas");
    this.overlay.className = "map-overlay";
    canvas.after(this.overlay);
    this.rasterCompositor = new RasterCompositor(this.overlay);
    this.mesher = createTileMesher();
    this.sharedMeshes = new SharedMeshCache(meshBudget);
    this.observer = new ResizeObserver(() => this.invalidate());
    this.observer.observe(canvas);
    this.bindContextEvents();
  }

  protected bindContextEvents() {
    const signal = this.contextAbort.signal;
    this.canvas.addEventListener(
      "webglcontextlost",
      (event) => {
        this.handleContextLost(event);
      },
      { signal },
    );
    this.canvas.addEventListener(
      "webglcontextrestored",
      () => {
        this.handleContextRestored();
      },
      { signal },
    );
  }

  /** Handles WebGL context loss cleanly, pausing draws until restoration. */
  handleContextLost(event?: Event) {
    event?.preventDefault();
    this.contextLost = true;
    this.cancelAnimation();
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  /** Re-initializes WebGL program/state and triggers live tile re-upload after recovery. */
  handleContextRestored() {
    if (this.dead) return;
    try {
      this.renderer?.restore();
    } catch {
      return;
    }
    this.sharedMeshes.resetGpu();
    this.tileIds.clear();
    this.nextTileId = 1;
    this.onContextRestored();
    this.contextLost = false;
    this.invalidate();
  }

  protected abstract onContextRestored(): void;
  protected abstract minViewZoom(): number;
  protected abstract maxFitZoom(): number;
  protected abstract pickPoi(x: number, y: number): Location | undefined;
  protected abstract renderFrame(): MapStats | undefined;

  protected allocateTileId(key: string): number {
    let id = this.tileIds.get(key);
    if (id === undefined) {
      id = this.nextTileId++;
      if (this.nextTileId >= 0x7fff_ffff) this.nextTileId = 1;
      this.tileIds.set(key, id);
    }
    return id;
  }

  protected getTileId(key: string): number | undefined {
    return this.tileIds.get(key);
  }

  protected releaseTileId(key: string): number | undefined {
    const id = this.tileIds.get(key);
    if (id !== undefined) this.tileIds.delete(key);
    return id;
  }

  protected bindInput() {
    this.input = new MapInput(this.canvas, {
      pan: (x, y) => {
        this.cancelAnimation();
        const [dx, dy] = groundDelta(
          x,
          y,
          this.scene.pitch,
          this.scene.bearing,
        );
        const scale = 256 * 2 ** this.zoom;
        this.center = clampWorldCenter([
          this.center[0] - dx / scale,
          this.center[1] - dy / scale,
        ]);
        this.invalidate();
      },
      orbit: (x, y) => {
        this.cancelAnimation();
        this.orbit(x, y);
      },
      zoom: (delta, x, y) => {
        this.cancelAnimation();
        this.zoomAt(this.zoom + delta, x, y);
      },
      smoothZoom: (delta, x, y) => {
        this.smoothZoom(delta, x, y);
      },
      click: (x, y) => {
        if (this.picker) {
          this.picker.choose(unproject(...screenToWorld([x, y], this.camera)));
          return;
        }
        const feature = this.featureOverlay.pick(
          this.overlay.getContext("2d")!,
          x,
          y,
        );
        if (feature) {
          this.onFeatureSelect?.(feature);
          return;
        }
        const poi = this.pickPoi(x, y);
        if (poi) this.onPoiSelect?.(poi);
      },
      command: (command) => {
        if (command === "reset") {
          this.resetViewSmooth();
          return;
        }
        const picker = this.picker;
        if (!picker) return;
        if (command === "cancel") {
          this.endPicking(picker.owner);
          picker.cancel();
        } else if (command === "finish" && picker.finish) picker.finish();
        else picker.choose(unproject(...this.center));
      },
    });
  }

  get pitch() {
    return this.scene.pitch;
  }
  set pitch(value: number) {
    this.scene.pitch = Math.max(0, Math.min(65, value));
  }
  get bearing() {
    return this.scene.bearing;
  }
  set bearing(value: number) {
    this.scene.bearing = normalizeBearing(value);
  }
  get grid() {
    return this.state.grid;
  }
  set grid(value: boolean) {
    this.state.grid = value;
  }
  get selected() {
    return this.state.selected;
  }
  set selected(value: Peak | null) {
    this.state.selected = value;
  }

  get camera(): Camera {
    return {
      center: this.center,
      zoom: this.zoom,
      width: this.canvas.clientWidth,
      height: this.canvas.clientHeight,
      pitch: this.scene.pitch,
      bearing: this.scene.bearing,
    };
  }

  setStyle(style: MapStyle) {
    const compiled = compileStyle(style);
    this.renderer.set_style(
      compiled.background,
      compiled.colors,
      compiled.widths,
    );
    this.renderer.set_palette?.(compiled.palette);
    this.style = compiled.style;
    this.invalidate();
  }

  setScene(scene: MapScene) {
    this.scene = parseScene(scene);
    this.onSceneChange?.({ ...this.scene });
    this.invalidate();
  }

  setRasterLayers(layers: RasterLayerViews) {
    this.rasterLayers = { ...layers };
    this.invalidate();
  }

  setRasterOpacity(opacity: number) {
    this.rasterOpacity = Number.isFinite(opacity)
      ? Math.max(0, Math.min(1, opacity))
      : 0.6;
    this.invalidate();
  }

  setFeatures(features: MapFeature[], selected: Set<string>) {
    this.featureOverlay.features = features;
    this.featureOverlay.selected = new Set(selected);
    this.invalidate();
  }

  setReachable(value: Reachable | null) {
    this.state.reachable = value;
    this.invalidate();
  }

  setRoutingCells(cells: Array<{ key: string; state: string }>) {
    this.state.routingCells = cells;
    this.invalidate();
  }

  setSelection(points: Position[], closed = true) {
    this.state.selection = { points, closed };
    this.invalidate();
  }

  setEndpoints(start: Position | null, end: Position | null) {
    this.state.endpoints = [start, end];
    this.state.route = null;
    this.invalidate();
  }

  setRoute(route: Extract<WalkingResult, { status: "found" }> | null) {
    this.state.route = route;
    this.invalidate();
  }

  setGrid(enabled: boolean) {
    this.state.grid = enabled;
    this.invalidate();
  }

  beginPicking(
    owner: string,
    choose: (position: Position) => void,
    cancel: () => void,
    hint: string,
    finish?: () => void,
  ) {
    if (this.picker && this.picker.owner !== owner) {
      const previous = this.picker;
      this.picker = null;
      previous.cancel();
    }
    this.picker = { owner, choose, cancel, finish };
    this.canvas.classList.add("picking");
    this.onPickModeChange?.(hint);
  }

  endPicking(owner: string) {
    if (this.picker?.owner !== owner) return;
    this.picker = null;
    this.canvas.classList.remove("picking");
    this.onPickModeChange?.(null);
  }

  cancelPicking() {
    const picker = this.picker;
    if (!picker) return;
    this.endPicking(picker.owner);
    picker.cancel();
  }

  focusLocation(
    coordinates: Position,
    name: string,
    zoom = 17,
    street?: Position[],
    requested?: Position,
  ) {
    this.cancelAnimation();
    this.state.location = { coordinates, name, street, requested };
    this.state.selected = null;
    this.center = clampWorldCenter(project(...coordinates));
    this.zoom = Math.max(this.minViewZoom(), Math.min(MAX_VIEW_ZOOM, zoom));
    this.invalidate();
  }

  clearLocation() {
    this.state.location = null;
    this.invalidate();
  }

  focus(peak: Peak) {
    this.cancelAnimation();
    this.state.location = null;
    this.state.selected = peak;
    this.center = clampWorldCenter(project(...peak.coordinates));
    this.zoom = Math.max(this.zoom, 13);
    this.invalidate();
  }

  viewBounds(): Bounds {
    const [w, n, e, south] = cameraBounds(this.camera);
    const sw = unproject(w, south),
      ne = unproject(e, n);
    return [
      Math.max(-180, sw[0]),
      Math.max(-85, sw[1]),
      Math.min(180, ne[0]),
      Math.min(85, ne[1]),
    ];
  }

  fitRoute() {
    if (!this.state.route) return;
    this.fitPositions([
      ...this.state.route.coordinates,
      ...this.state.endpoints.filter((p): p is Position => p !== null),
    ]);
  }

  fitPositions(positions: Position[]) {
    if (!positions.length) return;
    this.cancelAnimation();
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const p of positions) {
      const [x, y] = project(...p);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    this.center = clampWorldCenter([(minX + maxX) / 2, (minY + maxY) / 2]);
    this.zoom = Math.max(
      this.minViewZoom(),
      Math.min(
        this.maxFitZoom(),
        fitZoom(
          [minX, minY, maxX, maxY],
          Math.max(160, this.canvas.clientWidth - 140),
          Math.max(160, this.canvas.clientHeight - 240),
          this.scene.pitch,
          this.scene.bearing,
        ),
      ),
    );
    this.state.selected = null;
    this.invalidate();
  }

  protected orbit(dx: number, dy: number) {
    const pitch = Math.max(0, Math.min(65, this.scene.pitch - dy * 0.35));
    const bearing = normalizeBearing(this.scene.bearing + dx * 0.3);
    this.setScene({
      ...this.scene,
      pitch,
      bearing,
      extrude: this.scene.extrude || pitch > 0,
    });
  }

  resetView() {
    this.cancelAnimation();
    this.setScene({ ...this.scene, pitch: 0, bearing: 0, extrude: false });
  }

  /** Smoothly animates pitch and bearing back to 0 (north-up, top-down). */
  resetViewSmooth(resetExtrude = false) {
    const startPitch = this.scene.pitch;
    const startBearing = this.scene.bearing;
    if (
      prefersReducedMotion() ||
      typeof requestAnimationFrame !== "function" ||
      (Math.abs(startPitch) < 0.25 && Math.abs(startBearing) < 0.25)
    ) {
      this.cancelAnimation();
      this.setScene({
        ...this.scene,
        pitch: 0,
        bearing: 0,
        extrude: resetExtrude ? false : this.scene.extrude,
      });
      return;
    }
    this.cancelAnimation();
    const duration = 260;
    const t0 = performance.now();
    const step = (now: number) => {
      const raw = Math.min(1, (now - t0) / duration);
      const ease = 1 - (1 - raw) ** 3;
      this.setScene({
        ...this.scene,
        pitch: startPitch * (1 - ease),
        bearing: normalizeBearing(startBearing * (1 - ease)),
        extrude: raw >= 1 && resetExtrude ? false : this.scene.extrude,
      });
      if (raw < 1 && !this.dead) {
        this.animFrame = requestAnimationFrame(step);
      } else {
        this.animFrame = 0;
      }
    };
    this.animFrame = requestAnimationFrame(step);
  }

  zoomBy(delta: number, x = 0, y = 0) {
    this.zoomAt(this.zoom + delta, x, y);
  }

  smoothZoom(delta: number, x = 0, y = 0) {
    const targetZoom = Math.max(
      this.minViewZoom(),
      Math.min(MAX_VIEW_ZOOM, this.zoom + delta),
    );
    if (
      prefersReducedMotion() ||
      typeof requestAnimationFrame !== "function" ||
      Math.abs(targetZoom - this.zoom) < 0.01
    ) {
      this.zoomAt(targetZoom, x, y);
      return;
    }
    this.cancelAnimation();
    const startZoom = this.zoom;
    const duration = 200;
    const t0 = performance.now();
    const step = (now: number) => {
      const raw = Math.min(1, (now - t0) / duration);
      const ease = 1 - (1 - raw) ** 3;
      const nextZoom = startZoom + (targetZoom - startZoom) * ease;
      this.zoomAt(nextZoom, x, y);
      if (raw < 1 && !this.dead) {
        this.animFrame = requestAnimationFrame(step);
      } else {
        this.animFrame = 0;
      }
    };
    this.animFrame = requestAnimationFrame(step);
  }

  protected zoomAt(zoom: number, x: number, y: number) {
    zoom = Math.max(this.minViewZoom(), Math.min(MAX_VIEW_ZOOM, zoom));
    const [gx, gy] = groundDelta(x, y, this.scene.pitch, this.scene.bearing);
    const before = 256 * 2 ** this.zoom;
    const after = 256 * 2 ** zoom;
    this.center = clampWorldCenter([
      this.center[0] + gx / before - gx / after,
      this.center[1] + gy / before - gy / after,
    ]);
    this.zoom = zoom;
    this.invalidate();
  }

  protected cancelAnimation() {
    if (this.animFrame && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.animFrame);
    }
    this.animFrame = 0;
  }

  captureScreenshot() {
    if (this.dead) throw new Error("The map is no longer available.");
    return captureMapFrame(this.canvas, this.overlay, this.style.background, () =>
      this.renderFrame(),
    );
  }

  invalidate() {
    if (!this.frame && !this.dead && !this.contextLost)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        if (!this.dead && !this.contextLost && this.renderer) {
          this.renderFrame();
        }
      });
  }

  protected destroyBase() {
    if (this.picker) this.endPicking(this.picker.owner);
    this.dead = true;
    this.cancelAnimation();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.contextAbort.abort();
    this.overlays.destroy();
    this.input?.destroy();
    this.observer.disconnect();
    this.mesher.destroy();
    this.rasterCompositor.destroy();
    this.sharedMeshes.clear();
    this.tileIds.clear();
    if (this.renderer) {
      this.renderer.clear();
      this.renderer.free();
    }
    this.overlay.remove();
  }
}
