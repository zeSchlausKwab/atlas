import { AtlasReader } from "../../format/src/reader";
import { BudgetCache } from "../../format/src/cache";
import { project } from "../../format/src/index";
import {
  rasterTile,
  rasterMime,
  type RasterLayer,
} from "../../format/src/raster";
import { cameraBounds, worldProjector, type Camera } from "./camera";

export interface RasterLayerView {
  enabled: boolean;
  opacity: number;
}
export type RasterLayerViews = Record<string, RasterLayerView>;

interface Tile {
  key: string;
  z: number;
  x: number;
  y: number;
  layer: RasterLayer;
}

/** Single shared Canvas compositor plane between vector WebGL and 2D overlays.
 * Eliminates N stacked full-viewport canvases across sources and raster layers. */
export class RasterCompositor {
  readonly canvas: HTMLCanvasElement;
  private hasNormal = false;
  private hasMultiply = false;
  private active = false;

  constructor(before: HTMLCanvasElement) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "raster-plane";
    this.canvas.setAttribute("aria-hidden", "true");
    before.before(this.canvas);
  }

  placeBefore(anchor: HTMLCanvasElement) {
    anchor.before(this.canvas);
  }

  beginFrame(camera: Camera, ratio: number) {
    const width = Math.round(camera.width * ratio);
    const height = Math.round(camera.height * ratio);
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    const ctx = this.canvas.getContext("2d")!;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, camera.width, camera.height);
    this.hasNormal = false;
    this.hasMultiply = false;
    this.active = true;
    return ctx;
  }

  prepareLayer(kind: RasterLayer["kind"]): CanvasRenderingContext2D {
    const ctx = this.canvas.getContext("2d")!;
    if (kind === "shaded-relief") {
      this.hasMultiply = true;
      ctx.globalCompositeOperation = this.hasNormal ? "multiply" : "source-over";
    } else {
      this.hasNormal = true;
      ctx.globalCompositeOperation = "source-over";
    }
    return ctx;
  }

  endFrame() {
    if (!this.active) return;
    this.active = false;
    this.canvas.style.mixBlendMode =
      this.hasMultiply && !this.hasNormal ? "multiply" : "normal";
  }

  destroy() {
    this.canvas.remove();
  }
}

/** Bounded raster tile manager using viewport range queries (eliminating sparse-raster
 * false PARTIAL errors) and drawing into a shared single-canvas RasterCompositor. */
export class RasterPlane {
  private compositor?: RasterCompositor;
  private ownsCompositor = false;
  private cache = new BudgetCache<string, ImageBitmap>(
    32 * 1024 ** 2,
    (b) => b.width * b.height * 4,
    (b) => b.close(),
  );
  private pending = new Set<string>();
  private failed = new Set<string>();
  private wanted = new Map<string, Tile>();
  private knownKeys = new Map<string, Set<string>>();
  private dirSignature = new Map<string, string>();
  private dirPending = new Set<string>();
  private dirFailed = new Map<string, string>();
  private dead = false;

  constructor(
    private reader: AtlasReader,
    target: HTMLCanvasElement | RasterCompositor,
    private changed: () => void,
    private error: (e: string) => void,
  ) {
    if (target instanceof RasterCompositor) {
      this.compositor = target;
      this.ownsCompositor = false;
    } else if ((reader.index.manifest.rasters ?? []).length > 0) {
      this.compositor = new RasterCompositor(target);
      this.ownsCompositor = true;
    }
    // Seed known keys from root blocks for non-paged archives.
    for (const block of reader.index.blocks ?? []) {
      if (!block.key.startsWith("raster/")) continue;
      const parts = block.key.split("/");
      const layerId = parts[1];
      if (!layerId) continue;
      let set = this.knownKeys.get(layerId);
      if (!set) {
        set = new Set();
        this.knownKeys.set(layerId, set);
      }
      set.add(block.key);
    }
  }

  get stats() {
    return {
      wanted: this.wanted.size,
      tiles: [...this.wanted.keys()].filter((k) => this.cache.has(k)).length,
      loading: this.pending.size + this.dirPending.size,
      missing:
        [...this.wanted.keys()].filter((k) => this.failed.has(k)).length +
        this.dirFailed.size,
    };
  }

  placeBefore(anchor: HTMLCanvasElement) {
    if (this.ownsCompositor) this.compositor?.placeBefore(anchor);
  }

  retry() {
    this.failed.clear();
    this.dirFailed.clear();
    this.dirSignature.clear();
  }

  draw(
    camera: Camera,
    ratio: number,
    opacity = 0.6,
    layers: RasterLayerViews = {},
    standaloneFrame = true,
  ) {
    this.wanted.clear();
    const rasters = this.reader.index.manifest.rasters ?? [];
    if (!rasters.length) return;
    if (standaloneFrame && this.ownsCompositor && this.compositor) {
      this.compositor.beginFrame(camera, ratio);
    }
    const view = cameraBounds(camera);
    const toScreen = worldProjector(camera);
    const hasPagedRasters =
      (this.reader.index.pages ?? []).some((p) =>
        p.prefix?.startsWith("raster/"),
      ) ||
      (this.reader.index.families ?? []).some((f) => f.id.startsWith("raster:"));

    for (const layer of rasters) {
      const layerView = layers[layer.id];
      const layerOpacity =
        layerView?.enabled === false ? 0 : (layerView?.opacity ?? opacity);
      if (
        !Number.isFinite(layerOpacity) ||
        layerOpacity <= 0 ||
        camera.zoom < layer.minZoom
      ) {
        this.dirFailed.delete(layer.id);
        continue;
      }
      const nw = project(layer.bounds[0], layer.bounds[3]),
        se = project(layer.bounds[2], layer.bounds[1]);
      const w = Math.max(view[0], nw[0]),
        n = Math.max(view[1], nw[1]),
        e = Math.min(view[2], se[0]),
        s = Math.min(view[3], se[1]);
      if (w >= e || n >= s) {
        this.dirFailed.delete(layer.id);
        continue;
      }
      const z = Math.max(
          layer.minZoom,
          Math.min(layer.maxZoom, Math.floor(camera.zoom)),
        ),
        scale = 2 ** z;
      const xmin = Math.max(0, Math.floor(w * scale));
      const xmax = Math.min(scale - 1, Math.floor(e * scale));
      const ymin = Math.max(0, Math.floor(n * scale));
      const ymax = Math.min(scale - 1, Math.floor(s * scale));

      // Query raster directory ONCE per viewport range instead of per-tile probing.
      const sig = `${z}/${xmin}/${xmax}/${ymin}/${ymax}`;
      if (
        hasPagedRasters &&
        !this.dirPending.has(layer.id) &&
        this.dirSignature.get(layer.id) !== sig &&
        this.dirFailed.get(layer.id) !== sig
      ) {
        this.dirSignature.set(layer.id, sig);
        this.dirFailed.delete(layer.id);
        this.dirPending.add(layer.id);
        void this.reader
          .spatial(`raster/${layer.id}`, z, xmin, xmax, ymin, ymax)
          .then((matches) => {
            if (this.dead) return;
            let set = this.knownKeys.get(layer.id);
            if (!set) {
              set = new Set();
              this.knownKeys.set(layer.id, set);
            }
            for (const b of matches) set.add(b.key);
          })
          .catch((err) => {
            if (!this.dead) {
              this.dirFailed.set(layer.id, sig);
              this.dirSignature.delete(layer.id);
              this.error(String(err));
            }
          })
          .finally(() => {
            this.dirPending.delete(layer.id);
            if (!this.dead) this.changed();
          });
      }

      const known = this.knownKeys.get(layer.id);
      const ctx = this.compositor?.prepareLayer(layer.kind);
      if (ctx) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, layerOpacity));
        ctx.beginPath();
        [nw, [se[0], nw[1]], se, [nw[0], se[1]]].forEach((p, i) => {
          const q = toScreen(p as [number, number]);
          if (i) ctx.lineTo(...q);
          else ctx.moveTo(...q);
        });
        ctx.closePath();
        ctx.clip();
      }

      for (let x = xmin; x <= xmax; x++) {
        for (let y = ymin; y <= ymax; y++) {
          const key = `raster/${layer.id}/${z}/${x}/${y}`;
          // Only demand tiles known to exist in the archive — empty cells in sparse
          // rasters are never treated as missing or failed.
          if (known?.has(key)) {
            this.wanted.set(key, { key, z, x, y, layer });
          }
          let image = this.cache.get(key),
            ancestor = z,
            ax = x,
            ay = y;
          while (!image && ancestor > layer.minZoom) {
            ancestor--;
            ax = Math.floor(ax / 2);
            ay = Math.floor(ay / 2);
            image = this.cache.get(`raster/${layer.id}/${ancestor}/${ax}/${ay}`);
          }
          if (!image || !ctx) continue;
          const a = toScreen([x / scale, y / scale]),
            b = toScreen([(x + 1) / scale, y / scale]),
            c = toScreen([x / scale, (y + 1) / scale]);
          ctx.save();
          ctx.transform(
            (b[0] - a[0]) / layer.tileSize,
            (b[1] - a[1]) / layer.tileSize,
            (c[0] - a[0]) / layer.tileSize,
            (c[1] - a[1]) / layer.tileSize,
            a[0],
            a[1],
          );
          const factor = 2 ** (z - ancestor),
            size = layer.tileSize / factor;
          ctx.drawImage(
            image,
            (x - ax * factor) * size,
            (y - ay * factor) * size,
            size,
            size,
            0,
            0,
            layer.tileSize,
            layer.tileSize,
          );
          ctx.restore();
        }
      }
      ctx?.restore();
    }

    if (standaloneFrame && this.ownsCompositor) {
      this.compositor?.endFrame();
    }
    this.cache.protect(this.wanted.keys());
    this.pump();
  }

  private pump() {
    if (this.dead) return;
    for (const t of this.wanted.values()) {
      if (this.pending.size >= 6) break;
      if (
        this.cache.has(t.key) ||
        this.pending.has(t.key) ||
        this.failed.has(t.key)
      )
        continue;
      this.pending.add(t.key);
      void (async () => {
        const bytes = await this.reader.block(t.key);
        rasterTile(bytes, t.layer);
        if (this.dead || !this.wanted.has(t.key)) return;
        const image = await createImageBitmap(
          new Blob([bytes as Uint8Array<ArrayBuffer>], {
            type: rasterMime(t.layer.encoding),
          }),
        );
        if (this.dead) {
          image.close();
          return;
        }
        this.cache.set(t.key, image);
      })()
        .catch((e) => {
          if (!this.dead) {
            this.failed.add(t.key);
            this.error(String(e));
          }
        })
        .finally(() => {
          this.pending.delete(t.key);
          if (!this.dead) this.changed();
        });
    }
  }

  destroy() {
    this.dead = true;
    this.wanted.clear();
    this.cache.clear();
    if (this.ownsCompositor) this.compositor?.destroy();
  }
}
