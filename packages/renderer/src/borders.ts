import type { AtlasReader } from "../../format/src/reader";
import {
  BORDER_ROOT,
  BORDER_PAGE_BYTES,
  borderMinZoom,
  hasBorderDisplay,
  validateBorderCatalog,
  validateBorderPage,
  visibleBorderPages,
  simplifyBorder,
  type BorderCatalog,
  type BorderPage,
} from "../../boundaries/src/display";
import type { Bounds } from "../../features/src/index";
import { overlaps } from "../../features/src/pages";
import { project, unproject } from "../../format/src/index";
import { cameraBounds, worldProjector, type Camera } from "./camera";
import type { MapStyle } from "./style";

/** Clip display strokes in the same Mercator plane used by the canvas. */
export function clipBorderLines(lines: [number, number][][], box: Bounds) {
  const output: [number, number][][] = [];
  for (const line of lines) {
    let part: [number, number][] = [];
    for (let i = 1; i < line.length; i++) {
      const a = project(...line[i - 1]!),
        b = project(...line[i]!);
      const dx = b[0] - a[0],
        dy = b[1] - a[1];
      let lo = 0,
        hi = 1;
      for (const [p, q] of [
        [-dx, a[0] - box[0]],
        [dx, box[2] - a[0]],
        [-dy, a[1] - box[1]],
        [dy, box[3] - a[1]],
      ]) {
        if (p === 0) {
          if (q! < 0) {
            hi = -1;
            break;
          }
        } else if (p! < 0) lo = Math.max(lo, q! / p!);
        else hi = Math.min(hi, q! / p!);
      }
      if (lo >= hi) {
        part = [];
        continue;
      }
      const start = unproject(a[0] + lo * dx, a[1] + lo * dy);
      const end = unproject(a[0] + hi * dx, a[1] + hi * dy);
      const last = part.at(-1);
      if (
        !last ||
        Math.abs(last[0] - start[0]) > 1e-10 ||
        Math.abs(last[1] - start[1]) > 1e-10
      ) {
        part = [start];
        output.push(part);
      }
      part.push(end);
    }
  }
  return output;
}

interface ProjectedLine {
  points: Float64Array;
  bounds: [number, number, number, number];
}
interface ProjectedBorder {
  level: number;
  bounds: [number, number, number, number];
  lines: ProjectedLine[];
}

function lineWorldBounds(points: Float64Array): [number, number, number, number] {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i]!;
    const y = points[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function boxesOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Display reads only: no scan of exact boundary metadata or analysis polygons. */
export class BorderOverlay {
  private catalog?: BorderCatalog;
  private cache = new Map<
    string,
    {
      borders: ProjectedBorder[];
      bytes: number;
      generation: number;
    }
  >();
  private wanted = new Map<string, BorderPage>();
  private pending = new Map<string, number>();
  private failed = new Set<string>();
  private opening = false;
  private dead = false;
  private bytes = 0;
  private budget = 24 * 1024 ** 2;
  private detailZoom = -1;
  private window?: Bounds;
  private lastView?: Bounds;
  private lastZoom = 0;
  private generation = 0;
  get loading() {
    return this.pending.size + Number(this.opening);
  }
  constructor(
    private reader: AtlasReader,
    private changed: () => void,
    private error: (e: string) => void,
  ) {}
  update(view: Bounds, zoom: number, enabled: boolean) {
    if (this.dead) return;
    if (!enabled || !hasBorderDisplay(this.reader)) {
      this.wanted.clear();
      return;
    }
    if (!this.catalog && !this.opening && !this.failed.has(BORDER_ROOT)) {
      this.opening = true;
      void this.reader
        .block(BORDER_ROOT)
        .then((bytes) => {
          if (bytes.length > 16 * 1024 ** 2)
            throw new Error("Administrative border index exceeds 16 MiB");
          if (!this.dead)
            this.catalog = validateBorderCatalog(
              JSON.parse(new TextDecoder().decode(bytes)),
            );
        })
        .catch((e) => {
          if (!this.dead) {
            this.failed.add(BORDER_ROOT);
            this.error(String(e));
          }
        })
        .finally(() => {
          this.opening = false;
          if (!this.dead) this.changed();
        });
    }
    if (!this.catalog) return;
    this.lastView = view;
    this.lastZoom = zoom;
    // Bucket simplification by 2 zoom levels (simplifying for the top of the bucket)
    // so borders stay sub-pixel sharp across integer zoom boundaries without constant reloads.
    const detailZoom = Math.max(0, Math.floor(zoom / 2) * 2);
    const worldPixels = 256 * 2 ** zoom;
    const pixelArea =
      (view[2] - view[0]) * (view[3] - view[1]) * worldPixels ** 2;
    this.budget = Math.min(
      96 * 1024 ** 2,
      Math.max(24 * 1024 ** 2, pixelArea * 32),
    );
    const windowContainsView =
      this.window &&
      this.window[0] <= view[0] &&
      this.window[1] <= view[1] &&
      this.window[2] >= view[2] &&
      this.window[3] >= view[3];
    if (detailZoom !== this.detailZoom || !windowContainsView) {
      this.detailZoom = detailZoom;
      const dx = (view[2] - view[0]) / 2,
        dy = (view[3] - view[1]) / 2;
      this.window = [view[0] - dx, view[1] - dy, view[2] + dx, view[3] + dy];
      // Stale-while-revalidate: bump generation so visible pages refresh smoothly in the
      // background without wiping currently painted borders off the map.
      this.generation++;
      for (const key of this.failed)
        if (key !== BORDER_ROOT) this.failed.delete(key);
    }
    this.wanted = new Map(
      visibleBorderPages(this.catalog, view, zoom).map((p) => [p.key, p]),
    );
    for (const key of this.wanted.keys()) {
      const entry = this.cache.get(key);
      if (entry) {
        this.cache.delete(key);
        this.cache.set(key, entry);
      }
    }
    this.pump();
  }
  private pump() {
    if (this.dead) return;
    for (const [key, page] of this.wanted) {
      if (this.pending.size >= 6) break;
      const cached = this.cache.get(key);
      if (cached && cached.generation === this.generation) continue;
      if (
        this.pending.get(key) === this.generation ||
        this.pending.has(key) ||
        this.failed.has(key)
      )
        continue;
      const detailZoom = this.detailZoom;
      const generation = this.generation,
        window = this.window!;
      this.pending.set(key, generation);
      void this.reader
        .block(key)
        .then((bytes) => {
          if (bytes.length > BORDER_PAGE_BYTES)
            throw new Error("Administrative border page exceeds 1 MiB");
          const stored = validateBorderPage(
            JSON.parse(new TextDecoder().decode(bytes)),
            page,
          );
          if (
            this.dead ||
            !this.wanted.has(key) ||
            generation !== this.generation
          )
            return;
          const nw = unproject(window[0], window[1]),
            se = unproject(window[2], window[3]);
          const bounds: Bounds = [nw[0], se[1], se[0], nw[1]];
          // Simplify at detailZoom + 2 (top of the 2-zoom bucket) so lines remain crisp
          // throughout [detailZoom, detailZoom + 2).
          const simplifyZoom = detailZoom + 2;
          const borders: ProjectedBorder[] = stored
            .filter((border) => overlaps(border.bbox, bounds))
            .map((border) => {
              const lines: ProjectedLine[] = clipBorderLines(
                border.lines.flatMap((line) =>
                  simplifyBorder(line, simplifyZoom),
                ),
                window,
              ).map((line) => {
                const points = new Float64Array(line.length * 2);
                line.forEach((p, i) => points.set(project(...p), i * 2));
                return { points, bounds: lineWorldBounds(points) };
              });
              let minX = Infinity,
                minY = Infinity,
                maxX = -Infinity,
                maxY = -Infinity;
              for (const l of lines) {
                if (l.bounds[0] < minX) minX = l.bounds[0];
                if (l.bounds[1] < minY) minY = l.bounds[1];
                if (l.bounds[2] > maxX) maxX = l.bounds[2];
                if (l.bounds[3] > maxY) maxY = l.bounds[3];
              }
              return {
                level: border.level,
                bounds: [minX, minY, maxX, maxY] as [number, number, number, number],
                lines,
              };
            })
            .filter((border) => border.lines.length > 0);
          const size = borders.reduce(
            (n, border) =>
              n +
              256 +
              border.lines.reduce(
                (m, line) => m + 128 + line.points.byteLength,
                0,
              ),
            0,
          );
          const previous = this.cache.get(key);
          const delta = size - (previous?.bytes ?? 0);
          // Evict non-wanted entries first, then stale older-generation entries if still over budget.
          for (const [old, entry] of this.cache) {
            if (this.bytes + delta <= this.budget) break;
            if (old !== key && !this.wanted.has(old)) {
              this.cache.delete(old);
              this.bytes -= entry.bytes;
            }
          }
          for (const [old, entry] of this.cache) {
            if (this.bytes + delta <= this.budget) break;
            if (old !== key && entry.generation !== generation) {
              this.cache.delete(old);
              this.bytes -= entry.bytes;
            }
          }
          if (this.bytes + delta > this.budget)
            throw new Error(
              "Administrative borders exceed the display memory budget. Zoom in to a smaller area.",
            );
          this.cache.set(key, { borders, bytes: size, generation });
          this.bytes += delta;
        })
        .catch((e) => {
          if (!this.dead) {
            this.failed.add(key);
            this.error(String(e));
          }
        })
        .finally(() => {
          if (this.pending.get(key) === generation) this.pending.delete(key);
          if (!this.dead) {
            this.changed();
            this.pump();
          }
        });
    }
  }
  draw(ctx: CanvasRenderingContext2D, camera: Camera, style: MapStyle) {
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const toScreen = worldProjector(camera);
    const cullView = this.lastView ?? cameraBounds(camera, 8);
    const activeZoom = Number.isFinite(camera.zoom) ? camera.zoom : this.lastZoom;
    // Fine areas first, country outlines above them. Rings are stroked, never filled.
    const borders = [...this.wanted.keys()]
      .flatMap((k) => this.cache.get(k)?.borders ?? [])
      .filter(
        (b) =>
          borderMinZoom(b.level) <= activeZoom &&
          boxesOverlap(b.bounds, cullView),
      )
      .sort((a, b) => b.level - a.level);
    for (const b of borders) {
      ctx.beginPath();
      let drewAny = false;
      for (const line of b.lines) {
        if (!boxesOverlap(line.bounds, cullView)) continue;
        drewAny = true;
        const pts = line.points;
        for (let i = 0; i < pts.length; i += 2) {
          const [x, y] = toScreen([pts[i]!, pts[i + 1]!]);
          i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        }
      }
      if (!drewAny) continue;
      const country = b.level <= 2;
      const state = b.level <= 4;
      const district = b.level <= 6;
      ctx.setLineDash(
        country ? [] : state ? [6, 4] : district ? [4, 4] : [2, 3],
      );
      ctx.globalAlpha = country ? 0.9 : state ? 0.6 : district ? 0.42 : 0.32;
      ctx.strokeStyle = style.labels.halo;
      ctx.lineWidth = country ? 3.5 : state ? 2.4 : district ? 1.8 : 1.4;
      ctx.stroke();
      ctx.strokeStyle = style.labels.color;
      ctx.lineWidth = country ? 1.5 : state ? 1.05 : district ? 0.85 : 0.7;
      ctx.stroke();
    }
    ctx.restore();
  }
  retry() {
    this.failed.clear();
  }
  destroy() {
    this.dead = true;
    this.wanted.clear();
    this.cache.clear();
    this.bytes = 0;
  }
}
