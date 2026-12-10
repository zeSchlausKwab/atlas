import { cacheDetailView } from "./cache-coverage";
import { BorderOverlay } from "./borders";
import { coverageOf, polygonsOf } from "./composition-plan";
import { RasterPlane, type RasterLayerViews } from "./raster";
import { PlacesView } from "../../labels/src/place-pages";
import { TileScheduler } from "./tile-scheduler";
import type { Place } from "../../format/src/index";
import {
  PAPER,
  FLAT_SCENE,
  type MapStyle,
  type MapScene,
} from "./style";
import {
  cameraBounds,
  worldProjector,
  fitZoom,
  metersPerPixel,
} from "./camera";
import { MapLabels, type LabelStats } from "./labels";
import init, { Renderer } from "../pkg/atlas_renderer";
import { AtlasReader } from "../../format/src/reader";
import {
  MAP_LAYERS,
  LAYER_MASKS,
  project,
  type MapLayer,
} from "../../format/src/index";
import { BaseMap, MAX_VIEW_ZOOM, clampWorldCenter } from "./base-map";

export { MAX_VIEW_ZOOM };

export interface MapOptions {
  style?: MapStyle;
  scene?: MapScene;
  layers?: readonly MapLayer[];
  rasterLayers?: RasterLayerViews;
  rasterOpacity?: number;
  placeNames?: boolean;
  streetNames?: boolean;
  pois?: boolean;
  boundaries?: boolean;
  cacheBudgets?: { meshes?: number; labels?: number };
}
export interface MapStats {
  cacheZooms?: number[];
  zoom: number;
  tiles: number;
  wanted: number;
  missing: number;
  triangles: number;
  fallbackTiles: number;
  drawMs: number;
  loading: number;
  labels: LabelStats;
}

export class AtlasMap extends BaseMap {
  private borders?: BorderOverlay;
  private storedKeys: ReadonlySet<string> = new Set();
  private placeNames = true;
  private placesView?: PlacesView;
  private placesLoading = false;
  private labels: MapLabels;
  private labelStats: LabelStats = {
    roads: 0,
    pois: 0,
    loading: 0,
    missing: 0,
  };
  private layerMask = 255;
  private tiles!: TileScheduler;
  private lastDraw = 0;
  private triangles = 0;
  private raster: RasterPlane;

  private constructor(
    canvas: HTMLCanvasElement,
    readonly reader: AtlasReader,
    readonly onStats: (stats: MapStats) => void,
    readonly onError: (message: string) => void,
    options: MapOptions,
  ) {
    super(canvas, options.cacheBudgets?.meshes ?? 96 * 1024 * 1024);
    if (options.boundaries)
      this.borders = new BorderOverlay(
        reader,
        () => this.invalidate(),
        onError,
      );
    this.labels = new MapLabels(
      reader,
      () => this.invalidate(),
      onError,
      options.cacheBudgets?.labels,
    );
    this.raster = new RasterPlane(
      reader,
      this.rasterCompositor,
      () => this.invalidate(),
      onError,
    );
    if (options.rasterOpacity !== undefined) {
      this.rasterOpacity = options.rasterOpacity;
    }
  }

  static async create(
    canvas: HTMLCanvasElement,
    reader: AtlasReader,
    onStats: (stats: MapStats) => void,
    onError: (message: string) => void,
    options: MapOptions = {},
  ) {
    await init({
      module_or_path: new URL("./wasm/atlas_renderer_bg.wasm", globalThis.location.href).href,
    });
    const map = new AtlasMap(canvas, reader, onStats, onError, options);
    map.renderer = new Renderer(canvas);
    map.tiles = new TileScheduler(
      reader,
      {
        prepare: (b, bytes, signal) => {
          map.labels.ingestTile(b.key, b.z!, b.x!, b.y!, bytes);
          return map.mesher.mesh(bytes, signal);
        },
        upload: (b, packed) => {
          const id = map.allocateTileId(b.key);
          map.renderer.upload_tile(id, b.z!, b.x!, b.y!, packed);
          return map.renderer.tile_bytes_id(id);
        },
        remove: (key) => {
          map.labels.removeTile(key);
          const id = map.releaseTileId(key);
          if (id !== undefined) map.renderer.remove_tile_id(id);
        },
        show: (keys) => {
          map.labels.setActiveTiles(keys);
          const ids = new Uint32Array(keys.length);
          let n = 0;
          for (const k of keys) {
            const id = map.getTileId(k);
            if (id !== undefined) ids[n++] = id;
          }
          map.renderer.set_visible_ids(n === ids.length ? ids : ids.subarray(0, n));
        },
      },
      () => map.invalidate(),
      onError,
      { cache: map.sharedMeshes, prefix: "" },
    );
    map.setStyle(options.style ?? PAPER);
    map.setScene(options.scene ?? FLAT_SCENE);
    map.setLayers(options.layers ?? 255);
    map.setRasterLayers(options.rasterLayers ?? {});
    map.setLabels(
      options.streetNames ?? true,
      options.pois ?? true,
      options.placeNames ?? true,
    );
    map.bindInput();
    map.fit();
    return map;
  }

  protected override onContextRestored() {
    this.labels?.clearInlineTiles();
    this.tiles?.resetGpu();
  }

  protected override minViewZoom() {
    return Math.max(0, this.reader.index.manifest.minZoom - 1);
  }

  protected override maxFitZoom() {
    return this.reader.index.manifest.maxZoom + 1;
  }

  protected override pickPoi(x: number, y: number) {
    return this.labels.pick(x, y);
  }

  setCacheView(
    enabled: boolean,
    storedKeys: ReadonlySet<string> = this.storedKeys,
    depth = this.cacheDepth,
  ) {
    this.cacheDepth = depth;
    this.state.cache = enabled;
    this.storedKeys = storedKeys;
    this.invalidate();
  }

  setLabels(roads: boolean, pois: boolean, places = this.placeNames) {
    this.placeNames = places;
    this.labels.roads = roads;
    this.labels.pois = pois;
    this.invalidate();
  }

  fit() {
    this.cancelAnimation();
    const [w, s, e, n] = this.reader.index.manifest.bounds;
    const a = project(w, n);
    const b = project(e, s);
    this.center = clampWorldCenter([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    this.zoom = Math.max(
      this.reader.index.manifest.minZoom,
      Math.min(
        this.reader.index.manifest.maxZoom,
        fitZoom(
          [a[0], a[1], b[0], b[1]],
          this.canvas.clientWidth - 90,
          this.canvas.clientHeight - 100,
          this.scene.pitch,
          this.scene.bearing,
        ),
      ),
    );
    this.state.selected = null;
    this.invalidate();
  }

  setLayers(layers: number | readonly MapLayer[]) {
    const mask =
      typeof layers === "number"
        ? layers
        : layers.reduce((mask, l) => mask | LAYER_MASKS[l], 0);
    this.layerMask = mask;
    this.renderer.set_layers(mask);
    this.invalidate();
  }

  setOffline(offline: boolean) {
    this.reader.offline = offline;
    this.retryLoads();
  }

  /** Retry missing data while preserving the camera, reader and resident meshes. */
  retryLoads() {
    if (this.dead) return;
    this.tiles.retry();
    this.raster.retry();
    this.labels.retry();
    this.borders?.retry();
    this.placesView?.retry();
    this.invalidate();
  }

  private visibleTiles() {
    const { minZoom, maxZoom } = this.reader.index.manifest;
    const z = Math.max(minZoom, Math.min(maxZoom, Math.floor(this.zoom)));
    const n = 2 ** z;
    // Include bases just outside the view whose roofs rise into it.
    const padding =
      ((this.scene.extrude && (this.layerMask & 4) !== 0 && z >= 13
        ? this.scene.heightScale *
          ((this.reader.index.manifest.buildingHeights?.maxMeters ?? 0) +
            this.scene.fallbackHeight)
        : 0) /
        metersPerPixel(this.camera)) *
      Math.sin((this.scene.pitch * Math.PI) / 180);
    const [w, north, e, south] = cameraBounds(this.camera, padding);
    const range: [number, number, number, number, number] = [
      z,
      Math.max(0, Math.floor(w * n)),
      Math.min(n - 1, Math.floor(e * n)),
      Math.max(0, Math.floor(north * n)),
      Math.min(n - 1, Math.floor(south * n)),
    ];
    const layers = MAP_LAYERS.filter(
      (l) => (this.layerMask & LAYER_MASKS[l]) !== 0,
    );
    return {
      range,
      layers,
      bounds: [w, north, e, south] as [number, number, number, number],
    };
  }

  get memory() {
    return {
      reader: this.reader.memory,
      meshes: this.sharedMeshes.memory,
      labels: this.labels.memory,
    };
  }

  protected override renderFrame() {
    if (this.dead || this.contextLost) return;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (width === 0 || height === 0) return;
    for (const c of [this.canvas, this.overlay]) {
      if (c.width !== Math.round(width * ratio))
        c.width = Math.round(width * ratio);
      if (c.height !== Math.round(height * ratio))
        c.height = Math.round(height * ratio);
    }
    const state = this.tiles.update(this.visibleTiles());
    this.rasterCompositor.beginFrame(this.camera, ratio);
    this.raster.draw(
      this.camera,
      ratio,
      this.rasterOpacity,
      this.rasterLayers,
      false,
    );
    this.rasterCompositor.endFrame();
    const start = performance.now();
    this.triangles = this.renderer.render(
      ...this.center,
      this.zoom,
      width,
      height,
      ratio,
      this.scene.pitch,
      this.scene.bearing,
      this.scene.extrude ? this.scene.heightScale : 0,
      this.scene.fallbackHeight,
      this.scene.shading,
    );
    this.lastDraw = performance.now() - start;
    const cacheZooms = this.drawOverlay(width, height, ratio, state.view);
    const stats: MapStats = {
      cacheZooms,
      zoom: this.zoom,
      tiles: state.tiles + this.raster.stats.tiles,
      wanted: state.wanted + this.raster.stats.wanted,
      missing: state.missing + this.raster.stats.missing,
      triangles: this.triangles,
      fallbackTiles: state.presented.filter((b) => b.z !== state.view.zoom)
        .length,
      drawMs: this.lastDraw,
      loading:
        state.loading +
        this.raster.stats.loading +
        (this.borders?.loading ?? 0),
      labels: this.labelStats,
    };
    this.onStats(stats);
    return stats;
  }

  private visiblePlaces(): Place[] {
    if (!this.placeNames) return [];
    this.placesView ??= new PlacesView(
      this.reader,
      () => this.invalidate(),
      (message) => this.onError(message),
    );
    const values = this.placesView.update(cameraBounds(this.camera), this.zoom);
    this.placesLoading = this.placesView.loading;
    return values;
  }

  private drawOverlay(
    width: number,
    height: number,
    ratio: number,
    view: import("./tile-presentation").TileView,
  ) {
    const ctx = this.overlay.getContext("2d")!;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const cacheZooms: number[] = [];
    const frame = {
      inspectedZoom: (zoom: number) => cacheZooms.push(zoom),
      ctx,
      camera: this.camera,
      style: this.style,
      view,
      cacheDetail: () =>
        cacheDetailView(
          view,
          this.cacheDepth,
          this.reader.index.manifest.maxZoom,
          this.reader,
        ),
      resident: (key: string) => this.tiles.has(key),
      cached: (key: string) =>
        this.storedKeys.has(key) ||
        this.reader.cache.has(key) ||
        this.tiles.has(key),
      labels: this.labels,
      features: this.featureOverlay,
      places: this.visiblePlaces(),
      placesLoading: this.placesLoading,
      placesMissing: this.placeNames && (this.placesView?.missing ?? false),
      state: this.state,
      labelStats: { roads: 0, pois: 0, loading: 0, missing: 0 },
    };
    if (this.borders) {
      this.borders.update(
        cameraBounds(this.camera),
        this.zoom,
        this.zoom >= this.reader.index.manifest.minZoom,
      );
      ctx.save();
      ctx.beginPath();
      const screen = worldProjector(this.camera);
      for (const polygon of polygonsOf(coverageOf(this.reader.index.manifest)))
        for (const ring of polygon) {
          ring.forEach((p, i) => {
            const [x, y] = screen(p as [number, number]);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          });
          ctx.closePath();
        }
      ctx.clip("evenodd");
      this.borders.draw(ctx, this.camera, this.style);
      ctx.restore();
    }
    this.overlays.draw(frame);
    this.labelStats = frame.labelStats;
    return cacheZooms;
  }

  destroy() {
    this.placesView?.destroy();
    this.labels.destroy();
    this.borders?.destroy();
    this.tiles?.destroy();
    this.raster.destroy();
    this.destroyBase();
  }
}
