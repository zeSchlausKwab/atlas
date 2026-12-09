import { cacheDetailView } from "./cache-coverage";
import { BorderOverlay } from "./borders";
import { RasterPlane, type RasterLayerViews } from "./raster";
import { PlacesView } from "../../labels/src/place-pages";
import type { WorkspaceMap } from "./workspace-map";
import {
  defaultOverlays,
  drawPlaceLabels,
  type OverlayFrame,
} from "./overlays";
import type { AtlasMap, MapStats } from "./map";
import {
  MAP_LAYERS,
  LAYER_MASKS,
  tileLayer,
  type Place,
  type MapLayer,
} from "../../format/src/index";
import { PAPER } from "./style";
import { Renderer } from "../pkg/atlas_renderer";
import { TileScheduler } from "./tile-scheduler";
import { MapLabels, SpatialBoxGrid } from "./labels";
import {
  cameraBounds,
  fitZoom,
  metersPerPixel,
  screenToWorld,
  worldProjector,
} from "./camera";
import {
  clipArrays,
  contains,
  coverageBounds,
  coverageOf,
  CoveredTiles,
  isOceanBasemap,
  planComposition,
  polygonsOf,
  type Channel,
  type CompositionSource,
} from "./composition-plan";
import { AtlasReader } from "../../format/src/reader";
import { DEFAULT_DECODED_BUDGETS } from "../../format/src/cache";
import { BaseMap, clampWorldCenter } from "./base-map";

export interface CompositionMapSource extends CompositionSource {
  reader: AtlasReader;
  color: string;
  rasterOpacity?: number;
  rasterLayers?: RasterLayerViews;
}
interface Session {
  source: CompositionMapSource;
  bounds: [number, number, number, number];
  tiles: CoveredTiles;
  raster: RasterPlane;
  scheduler: TileScheduler;
  labels: MapLabels;
  borders?: BorderOverlay;
  shown: string[];
  prefix: string;
  clips: Map<Channel, number>;
  places?: Place[];
  placesView?: PlacesView;
  placesLoading: boolean;
  dead: boolean;
}
export interface CompositionStats extends MapStats {
  zoom: number;
  tiles: number;
  missing: number;
  loading: number;
  sources: number;
  triangles: number;
  bytes: number;
}

/** One WASM/WebGL renderer, shared 96 MiB GPU mesh cache budget, shared raster
 * compositor canvas, and unified 2D/3D camera across composed map sources. */
export class CompositionMap extends BaseMap implements WorkspaceMap {
  reader!: AtlasReader; // Explicitly selected source for scoped tools.
  private debugOverlays = defaultOverlays();
  private storedKeys = new Map<string, ReadonlySet<string>>();
  private globalLayers: readonly MapLayer[] = MAP_LAYERS;
  private placeNames = true;
  private streetNames = true;
  private pois = true;
  private cacheRefresh = 0;
  private sessions = new Map<string, Session>();
  private sources: CompositionMapSource[] = [];
  private serial = 0;
  private revision = 0;
  private planned = "";
  private planRevision = 0;
  coverage = true;

  constructor(
    canvas: HTMLCanvasElement,
    private onStats: (stats: CompositionStats) => void,
    private onError: (id: string, error: string) => void,
    meshBudget = 96 * 1024 * 1024,
  ) {
    super(canvas, meshBudget);
    this.zoom = 4;
    this.overlay.className = "composition-overlay";
    this.overlays.remove("labels");
    this.overlays.remove("tile-grid");
    this.overlays.remove("cache-coverage");
    for (const id of [
      "labels",
      "routing-cells",
      "reachability",
      "selection",
      "route",
      "location",
      "peak",
      "scale",
    ])
      this.debugOverlays.remove(id);
    this.bindInput();
  }

  static async create(
    canvas: HTMLCanvasElement,
    stats: (s: CompositionStats) => void,
    error: (id: string, e: string) => void,
    meshBudget = 96 * 1024 * 1024,
  ) {
    // The caller initializes the renderer with its chosen WASM source.
    const map = new CompositionMap(canvas, stats, error, meshBudget);
    map.renderer = new Renderer(canvas);
    map.setStyle(PAPER);
    return map;
  }

  protected override onContextRestored() {
    this.planned = "";
    for (const s of this.sessions.values()) {
      s.labels.clearInlineTiles();
      s.scheduler.resetGpu();
      s.shown = [];
    }
  }

  protected override minViewZoom() {
    return 0;
  }

  protected override maxFitZoom() {
    return 20;
  }

  protected override pickPoi(x: number, y: number) {
    if (!this.pois) return undefined;
    const world = screenToWorld([x, y], this.camera);
    for (const s of this.sessions.values()) {
      const mask = s.tiles.parts.get("labels");
      if (!mask || !contains(mask, world)) continue;
      const poi = s.labels.pick(x, y);
      if (poi) return poi;
    }
    return undefined;
  }

  reset() {
    this.resetView();
  }

  setLayers(layers: number | readonly MapLayer[]) {
    this.globalLayers =
      typeof layers === "number"
        ? MAP_LAYERS.filter((l) => (LAYER_MASKS[l] & layers) !== 0)
        : layers;
    this.revision++;
    this.invalidate();
  }

  setLabels(roads: boolean, pois: boolean, places = true) {
    this.streetNames = roads;
    this.pois = pois;
    this.placeNames = places;
    for (const s of this.sessions.values()) {
      s.labels.roads = roads;
      s.labels.pois = pois;
    }
    this.revision++;
    this.invalidate();
  }

  setOffline(offline: boolean) {
    for (const s of this.sessions.values()) {
      s.source.reader.offline = offline;
      s.scheduler.retry();
      s.raster.retry();
      s.labels.retry();
      s.borders?.retry();
      s.placesView?.retry();
    }
    this.invalidate();
  }

  setCacheView(
    enabled: boolean,
    _keys?: ReadonlySet<string>,
    depth = this.cacheDepth,
  ) {
    this.cacheDepth = depth;
    this.state.cache = enabled;
    this.invalidate();
  }

  async refreshCacheView(enabled: boolean) {
    const revision = ++this.cacheRefresh;
    this.setCacheView(enabled);
    if (!enabled) return;
    await Promise.all(
      [...this.sessions.values()].map(async (s) => {
        const snapshot = s.source.manifest.snapshot;
        const keys = await s.source.reader.options.store?.keys(snapshot);
        if (!s.dead && revision === this.cacheRefresh)
          this.storedKeys.set(snapshot, new Set(keys));
      }),
    );
    this.invalidate();
  }

  get memory(): AtlasMap["memory"] {
    type Stats = AtlasMap["memory"]["labels"];
    const sum = (items: Stats[]): Stats =>
      items.reduce(
        (a, b) => ({
          bytes: a.bytes + b.bytes,
          budget: a.budget + b.budget,
          entries: a.entries + b.entries,
          evictions: a.evictions + b.evictions,
          overage: a.overage + b.overage,
        }),
        { bytes: 0, budget: 0, entries: 0, evictions: 0, overage: 0 },
      );
    const sessions = [...(this.sessions?.values() ?? [])],
      readers = sessions.map((s) => s.source.reader.memory);
    const decoded = Object.fromEntries(
      Object.keys(DEFAULT_DECODED_BUDGETS).map((k) => [
        k,
        sum(readers.map((r) => r.decoded[k as keyof typeof r.decoded])),
      ]),
    ) as AtlasMap["memory"]["reader"]["decoded"];
    const meshes = this.sharedMeshes
      ? this.sharedMeshes.memory
      : {
          ...sum(sessions.map((s) => s.scheduler.memory)),
          uploads: sessions.reduce((n, s) => n + s.scheduler.memory.uploads, 0),
          prepareMs: sessions.reduce(
            (n, s) => n + s.scheduler.memory.prepareMs,
            0,
          ),
        };
    return {
      reader: { decoded, directory: sum(readers.map((r) => r.directory)) },
      meshes,
      labels: sum(sessions.map((s) => s.labels.memory)),
    };
  }

  fit(ids?: string[]) {
    const enabled = this.sources.filter(
      (s) => s.enabled && (!ids || ids.includes(s.id)),
    );
    if (!enabled.length) return;
    // When fitting the whole composition (no explicit ids), prefer detailed
    // non-ocean sources over global ocean basemaps / low-zoom world overviews
    // so startup frames the regional shards instead of zooming out to the globe.
    const detailed = !ids
      ? enabled.filter(
          (s) => !isOceanBasemap(s.manifest) && s.manifest.maxZoom > 6,
        )
      : [];
    const sources = detailed.length ? detailed : enabled;
    this.cancelAnimation();
    const boxes = sources.map((s) => coverageBounds(coverageOf(s.manifest)));
    const b: [number, number, number, number] = [
      Math.min(...boxes.map((b) => b[0])),
      Math.min(...boxes.map((b) => b[1])),
      Math.max(...boxes.map((b) => b[2])),
      Math.max(...boxes.map((b) => b[3])),
    ];
    this.center = clampWorldCenter([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]);
    this.zoom = Math.max(
      0,
      Math.min(
        19,
        fitZoom(
          b,
          this.canvas.clientWidth - 100,
          this.canvas.clientHeight - 100,
          this.scene.pitch,
          this.scene.bearing,
        ),
      ),
    );
    this.invalidate();
  }

  setSources(sources: CompositionMapSource[]) {
    this.sources = sources.filter((s) => s.enabled);
    for (const [id, session] of this.sessions)
      if (!this.sources.some((s) => s.id === id)) {
        session.dead = true;
        session.placesView?.destroy();
        session.scheduler.destroy();
        session.raster.destroy();
        session.labels.destroy();
        session.borders?.destroy();
        this.sessions.delete(id);
      }
    for (const source of this.sources) {
      const existing = this.sessions.get(source.id);
      if (existing) {
        existing.source = source;
        existing.bounds = coverageBounds(coverageOf(source.manifest));
        continue;
      }
      const prefix = `${++this.serial}|`,
        tiles = new CoveredTiles(source.reader);
      const session = {} as Session;
      Object.assign(session, {
        source,
        bounds: coverageBounds(coverageOf(source.manifest)),
        tiles,
        prefix,
        shown: [],
        clips: new Map(),
        placesLoading: false,
        dead: false,
      });
      // Share one single-canvas RasterCompositor across all sources.
      session.raster = new RasterPlane(
        source.reader,
        this.rasterCompositor,
        () => this.invalidate(),
        (e) => this.onError(source.id, e),
      );
      session.labels = new MapLabels(
        source.reader,
        () => this.invalidate(),
        (e) => this.onError(source.id, e),
        4 * 1024 * 1024,
      );
      session.labels.roads = this.streetNames;
      session.labels.pois = this.pois;
      // Share the unified 96 MiB GPU mesh cache budget across all composed sources.
      session.scheduler = new TileScheduler(
        tiles,
        {
          prepare: (b, bytes, signal) => {
            session.labels.ingestTile(b.key, b.z!, b.x!, b.y!, bytes);
            return this.mesher.mesh(bytes, signal);
          },
          upload: (b, packed) => {
            const k = prefix + b.key;
            const id = this.allocateTileId(k);
            this.renderer.upload_tile(id, b.z!, b.x!, b.y!, packed);
            return this.renderer.tile_bytes_id(id);
          },
          remove: (k) => {
            session.labels.removeTile(k);
            const id = this.releaseTileId(prefix + k);
            if (id !== undefined) this.renderer.remove_tile_id(id);
          },
          show: (keys) => {
            session.shown = keys;
            session.labels.setActiveTiles(keys);
          },
        },
        () => this.invalidate(),
        (e) => this.onError(source.id, e),
        { cache: this.sharedMeshes, prefix },
      );
      if (isOceanBasemap(source.manifest)) {
        session.scheduler.preloadOceanLeaves();
      }
      this.sessions.set(source.id, session);
    }
    this.revision++;
    this.planned = "";
    this.invalidate();
  }

  private plan() {
    const key = `${this.revision}/${Math.floor(this.zoom)}`;
    if (key === this.planned) return;
    this.planned = key;
    this.planRevision++;
    this.renderer.clear_clips();
    for (const s of this.sessions.values()) {
      s.tiles.parts.clear();
      s.clips.clear();
    }
    let id = 0;
    for (const part of planComposition(
      this.sources.map((s) => ({
        ...s,
        layers: s.layers.filter((l) => this.globalLayers.includes(l)),
        labels: s.labels && (this.placeNames || this.streetNames || this.pois),
      })),
      Math.floor(this.zoom),
    )) {
      const s = this.sessions.get(part.source)!;
      s.tiles.parts.set(part.channel, part.coverage);
      if (part.channel === "ocean") {
        // Standalone ocean-basemap tiles live under `tile/water/...`, so bind
        // both CoveredTiles water coverage and the WebGL "water" clip to "ocean".
        s.tiles.parts.set("water", part.coverage);
        const a = clipArrays(part.coverage);
        this.renderer.set_clip(++id, a.coordinates, a.rings, a.polygons);
        s.clips.set("water", id);
      } else if (part.channel !== "labels" && part.channel !== "boundaries") {
        const a = clipArrays(part.coverage);
        this.renderer.set_clip(++id, a.coordinates, a.rings, a.polygons);
        s.clips.set(part.channel, id);
      }
    }
  }

  protected override renderFrame() {
    if (this.dead || this.contextLost) return;
    this.plan();
    const camera = this.camera,
      { width, height } = camera,
      ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (width === 0 || height === 0) return;
    for (const c of [this.canvas, this.overlay])
      if (
        c.width !== Math.round(width * ratio) ||
        c.height !== Math.round(height * ratio)
      ) {
        c.width = Math.round(width * ratio);
        c.height = Math.round(height * ratio);
      }
    const ctx = this.overlay.getContext("2d")!;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    // Include 3D roof height padding when building extrusion is active in composition mode.
    const maxHeight = this.sources.reduce(
      (max, s) => Math.max(max, s.manifest.buildingHeights?.maxMeters ?? 0),
      0,
    );
    const heightPadding =
      this.scene.extrude &&
      this.globalLayers.includes("buildings") &&
      this.zoom >= 13 &&
      this.scene.pitch > 0
        ? ((this.scene.heightScale * (maxHeight + this.scene.fallbackHeight)) /
            metersPerPixel(camera)) *
          Math.sin((this.scene.pitch * Math.PI) / 180)
        : 0;
    const view = cameraBounds(camera);
    const tileViewBounds =
      heightPadding > 0 ? cameraBounds(camera, heightPadding) : view;
    const overviewVisibleIds: number[] = [];
    const oceanVisibleIds: number[] = [];
    const detailedVisibleIds: number[] = [];
    const stats: CompositionStats = {
      zoom: this.zoom,
      tiles: 0,
      wanted: 0,
      fallbackTiles: 0,
      drawMs: 0,
      labels: { roads: 0, pois: 0, loading: 0, missing: 0, places: 0 },
      missing: 0,
      loading: 0,
      sources: 0,
      triangles: 0,
      bytes: 0,
    };

    // Draw all rasters into the single shared compositor canvas (lower priority first).
    this.rasterCompositor.beginFrame(camera, ratio);
    for (const source of [...this.sources].reverse()) {
      const s = this.sessions.get(source.id);
      s?.raster.draw(
        camera,
        ratio,
        source.rasterOpacity ?? this.rasterOpacity,
        source.rasterLayers ?? this.rasterLayers,
        false,
      );
    }
    this.rasterCompositor.endFrame();

    const frames: OverlayFrame[] = [];
    for (const s of this.sessions.values()) {
      const b = s.bounds;
      const w = Math.max(tileViewBounds[0], b[0]),
        north = Math.max(tileViewBounds[1], b[1]),
        e = Math.min(tileViewBounds[2], b[2]),
        south = Math.min(tileViewBounds[3], b[3]);
      const active =
        w < e && north < south && this.zoom >= s.source.manifest.minZoom;
      const z = Math.max(
          s.source.manifest.minZoom,
          Math.min(s.source.manifest.maxZoom, Math.floor(this.zoom)),
        ),
        n = 2 ** z;
      const layers = active ? ([...s.clips.keys()] as MapLayer[]) : [];
      const result = s.scheduler.update({
        revision: this.planRevision,
        range: [
          z,
          Math.max(0, Math.floor(w * n)),
          Math.min(n - 1, Math.floor(e * n)),
          Math.max(0, Math.floor(north * n)),
          Math.min(n - 1, Math.floor(south * n)),
        ],
        layers,
        bounds: tileViewBounds,
      });
      const targetVisibleIds = isOceanBasemap(s.source.manifest)
        ? oceanVisibleIds
        : s.source.manifest.maxZoom <= 6
          ? overviewVisibleIds
          : detailedVisibleIds;
      for (const k of s.shown) {
        const clip = s.clips.get(tileLayer(k)!);
        const tileId = this.getTileId(s.prefix + k);
        if (clip !== undefined && tileId !== undefined) {
          this.renderer.set_tile_clip_id(tileId, clip);
          targetVisibleIds.push(tileId);
        }
      }
      frames.push({
        inspectedZoom: (zoom) => {
          const levels = (stats.cacheZooms ??= []);
          if (!levels.includes(zoom)) levels.push(zoom);
        },
        ctx,
        camera,
        style: this.style,
        view: result.view,
        cacheDetail: () =>
          cacheDetailView(
            { ...result.view, bounds: [w, north, e, south] },
            this.cacheDepth,
            s.source.manifest.maxZoom,
            s.tiles,
          ),
        resident: (k) => s.scheduler.has(k),
        cached: (k) =>
          !!this.storedKeys.get(s.source.manifest.snapshot)?.has(k) ||
          s.source.reader.cache.has(k) ||
          s.scheduler.has(k),
        labels: s.labels,
        features: this.featureOverlay,
        places: [],
        placesLoading: false,
        placesMissing: false,
        state: this.state,
        labelStats: { roads: 0, pois: 0, loading: 0, missing: 0 },
      });
      stats.wanted += result.wanted + s.raster.stats.wanted;
      const targetKeys = new Set(result.view.blocks.map((b) => b.key));
      stats.fallbackTiles += result.presented.filter(
        (b) => b.z !== result.view.zoom && !targetKeys.has(b.key),
      ).length;
      stats.tiles += result.tiles + s.raster.stats.tiles;
      stats.missing += result.missing + s.raster.stats.missing;
      stats.loading += result.loading + s.raster.stats.loading;
      stats.bytes += s.source.reader.bytesRead;
      if (
        active &&
        (layers.length ||
          s.tiles.parts.has("labels") ||
          s.tiles.parts.has("boundaries"))
      )
        stats.sources++;
    }

    // Draw in strict 3-tier order so PASS_WATER_AREA composites cleanly without
    // seams: low-zoom overviews (maxZoom <= 6) first, standalone ocean-basemap
    // archives second (crisp z14 coastlines over coarse z6 overview ocean), and
    // detailed regional/z5 shards last (inland rivers, lakes, harbors on top).
    const visibleIds =
      overviewVisibleIds.length || oceanVisibleIds.length
        ? [...overviewVisibleIds, ...oceanVisibleIds, ...detailedVisibleIds]
        : detailedVisibleIds;
    this.renderer.set_visible_ids(new Uint32Array(visibleIds));
    const drawStart = performance.now();
    stats.triangles = this.renderer.render(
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
    stats.drawMs = performance.now() - drawStart;

    for (const f of frames) this.debugOverlays.draw(f);

    const toScreen = worldProjector(camera);
    for (const source of [...this.sources].reverse()) {
      const s = this.sessions.get(source.id)!;
      const mask = s.tiles.parts.get("boundaries");
      if (mask)
        s.borders ??= new BorderOverlay(
          source.reader,
          () => this.invalidate(),
          (e) => this.onError(source.id, e),
        );
      s.borders?.update(view, this.zoom, !!mask);
      stats.loading += s.borders?.loading ?? 0;
      if (!mask) continue;
      ctx.save();
      ctx.beginPath();
      for (const polygon of polygonsOf(mask))
        for (const ring of polygon) {
          ring.forEach((p, i) => {
            const [x, y] = toScreen(p as [number, number]);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          });
          ctx.closePath();
        }
      ctx.clip("evenodd");
      s.borders?.draw(ctx, camera, this.style);
      ctx.restore();
    }

    this.featureOverlay.draw(ctx, camera);

    const occupied = new SpatialBoxGrid();
    for (const source of this.sources) {
      const s = this.sessions.get(source.id)!;
      const mask = s.tiles.parts.get("labels");
      const b = mask && coverageBounds(mask);
      if (
        mask &&
        b &&
        b[0] < view[2] &&
        b[2] > view[0] &&
        b[1] < view[3] &&
        b[3] > view[1]
      ) {
        const accepts = (box: [number, number, number, number]) =>
          [
            [box[0], box[1]],
            [box[2], box[1]],
            [box[2], box[3]],
            [box[0], box[3]],
          ].every((p) =>
            contains(mask, screenToWorld(p as [number, number], camera)),
          );
        if (this.placeNames) {
          s.placesView ??= new PlacesView(
            source.reader,
            () => this.invalidate(),
            (message) => this.onError(source.id, message),
          );
          s.places = s.placesView.update(view, this.zoom);
          s.placesLoading = s.placesView.loading;
        }
        // Consistent place-label scaling and O(1) spatial grid collision across modes.
        stats.labels.places =
          (stats.labels.places ?? 0) +
          drawPlaceLabels(
            ctx,
            camera,
            this.style.labels,
            this.placeNames ? (s.places ?? []) : [],
            occupied,
            accepts,
          );
        const labels = s.labels.draw(
          ctx,
          camera,
          this.style.labels,
          occupied,
          accepts,
        );
        stats.labels.roads += labels.roads;
        stats.labels.pois += labels.pois;
        stats.labels.loading += labels.loading;
        stats.labels.missing += labels.missing;
        stats.loading += labels.loading + (s.placesLoading ? 1 : 0);
        stats.missing += labels.missing;
      }
      if (this.coverage) {
        ctx.strokeStyle = source.color;
        ctx.fillStyle = source.color;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        const poly = coverageOf(source.manifest);
        for (const rings of polygonsOf(poly))
          for (const ring of rings) {
            ctx.beginPath();
            ring.forEach((p, i) => {
              const [x, y] = toScreen(p as [number, number]);
              i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
            });
            ctx.closePath();
            ctx.stroke();
          }
        ctx.setLineDash([]);
      }
    }
    if (frames[0]) this.overlays.draw(frames[0]);
    this.onStats(stats);
    return stats;
  }

  destroy() {
    if (this.dead) return;
    this.debugOverlays.destroy();
    for (const s of this.sessions.values()) {
      s.dead = true;
      s.placesView?.destroy();
      s.scheduler.destroy();
      s.raster.destroy();
      s.labels.destroy();
      s.borders?.destroy();
    }
    this.sessions.clear();
    this.destroyBase();
  }
}
