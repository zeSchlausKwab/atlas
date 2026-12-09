import { BudgetCache } from "../../format/src/cache";
import { project } from "../../format/src/index";
import { AtlasReader } from "../../format/src/reader";
import { worldProjector, cameraBounds, type Camera } from "./camera";
import type { MapStyle } from "./style";
import {
  decodeLabels,
  roadMinZoom,
  poiMinZoom,
  poiColor,
  type LabelBlock,
  type RoadLabel,
} from "../../labels/src/index";
import type { Position, Location } from "../../geocoding/src/model";
import { TIL3_SUBCLASS } from "../../format/src/tiles";
import {
  extractTil3InlineLabels,
  type ExtractedTil3Labels,
  type InlinePeakLabel,
  type InlineRoadShield,
} from "./til3-decoder";

export type Box = [number, number, number, number];
export interface LabelStats {
  places?: number;
  roads: number;
  pois: number;
  shields?: number;
  peaks?: number;
  loading: number;
  missing: number;
}
export function overlaps(a: Box, b: Box) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

/** O(1) amortized screen-space collision grid replacing O(N^2) label box scans. */
export class SpatialBoxGrid {
  private cells = new Map<number, Box[]>();
  private count = 0;

  constructor(private readonly cellSize = 64) {}

  get size() {
    return this.count;
  }

  private cellKey(cx: number, cy: number) {
    return (cy + 0x4000) * 0x8000 + (cx + 0x4000);
  }

  collides(box: Box): boolean {
    const x0 = Math.floor(box[0] / this.cellSize);
    const x1 = Math.floor(box[2] / this.cellSize);
    const y0 = Math.floor(box[1] / this.cellSize);
    const y1 = Math.floor(box[3] / this.cellSize);
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const bucket = this.cells.get(this.cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          if (overlaps(bucket[i]!, box)) return true;
        }
      }
    }
    return false;
  }

  insert(box: Box) {
    const x0 = Math.floor(box[0] / this.cellSize);
    const x1 = Math.floor(box[2] / this.cellSize);
    const y0 = Math.floor(box[1] / this.cellSize);
    const y1 = Math.floor(box[3] / this.cellSize);
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const key = this.cellKey(cx, cy);
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(box);
      }
    }
    this.count++;
  }

  clear() {
    this.cells.clear();
    this.count = 0;
  }
}

/** Straight text spans only run where the road is long enough and bends gently. */
export function roadPlacement(
  points: Position[],
  textWidth: number,
  width: number,
  height: number,
  fontScale = 1,
): { x: number; y: number; angle: number; box: Box } | null {
  const visible: Position[][] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!,
      dx = b[0] - a[0],
      dy = b[1] - a[1];
    let lo = 0,
      hi = 1;
    for (const [p, q] of [
      [-dx, a[0] - 8],
      [dx, width - 8 - a[0]],
      [-dy, a[1] - 8],
      [dy, height - 8 - a[1]],
    ]) {
      if (p === 0) {
        if (q! < 0) {
          hi = -1;
          break;
        }
      } else {
        const t = q! / p!;
        if (p! < 0) lo = Math.max(lo, t);
        else hi = Math.min(hi, t);
      }
    }
    if (hi <= lo) continue;
    const start: Position = [a[0] + dx * lo, a[1] + dy * lo],
      end: Position = [a[0] + dx * hi, a[1] + dy * hi];
    const prior = visible.at(-1),
      last = prior?.at(-1);
    if (
      prior &&
      last &&
      Math.hypot(last[0] - start[0], last[1] - start[1]) < 0.01
    )
      prior.push(end);
    else visible.push([start, end]);
  }
  const spans = visible
    .map((p) => ({
      p,
      l: p.slice(1).map((v, i) => Math.hypot(v[0] - p[i]![0], v[1] - p[i]![1])),
    }))
    .sort(
      (a, b) => b.l.reduce((n, v) => n + v, 0) - a.l.reduce((n, v) => n + v, 0),
    );
  for (const { p, l } of spans) {
    const total = l.reduce((n, v) => n + v, 0);
    if (total < textWidth + 22) continue;
    const at = (d: number): Position => {
      for (let i = 0; i < l.length; i++) {
        if (d <= l[i]!) {
          const t = l[i]! ? d / l[i]! : 0;
          return [
            p[i]![0] + (p[i + 1]![0] - p[i]![0]) * t,
            p[i]![1] + (p[i + 1]![1] - p[i]![1]) * t,
          ];
        }
        d -= l[i]!;
      }
      return p.at(-1)!;
    };
    const a = at((total - textWidth) / 2),
      b = at((total + textWidth) / 2),
      mid = at(total / 2);
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < textWidth * 0.93) continue;
    let angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    const x = (a[0] + b[0]) / 2,
      y = (a[1] + b[1]) / 2;
    if (Math.hypot(mid[0] - x, mid[1] - y) > 4) continue;
    const w =
        (Math.abs(Math.cos(angle)) * textWidth) / 2 +
        Math.abs(Math.sin(angle)) * 7 * fontScale +
        5,
      h =
        (Math.abs(Math.sin(angle)) * textWidth) / 2 +
        Math.abs(Math.cos(angle)) * 7 * fontScale +
        5;
    if (x - w < 5 || y - h < 5 || x + w > width - 5 || y + h > height - 5)
      continue;
    return { x, y, angle, box: [x - w, y - h, x + w, y + h] };
  }
  return null;
}

/** Curated WCAG AA (>= 4.5:1 text, >= 3:1 border) palette for highway shield pills. */
export function shieldPillColors(
  subclass: number,
  labelStyle: MapStyle["labels"],
): { fill: string; text: string; border: string } {
  switch (subclass) {
    case TIL3_SUBCLASS.roads.MOTORWAY:
    case TIL3_SUBCLASS.roads.MOTORWAY_LINK:
      return { fill: "#16599c", text: "#ffffff", border: "#f5f8fc" };
    case TIL3_SUBCLASS.roads.TRUNK:
      return { fill: "#1a6b48", text: "#ffffff", border: "#f5f8fc" };
    case TIL3_SUBCLASS.roads.PRIMARY:
      return { fill: "#edc038", text: "#191d21", border: "#6e5109" };
    default:
      return {
        fill: labelStyle.halo,
        text: labelStyle.color,
        border: labelStyle.color,
      };
  }
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export class MapLabels {
  roads = true;
  pois = true;
  private dead = false;
  private widths = new Map<string, number>();
  private inlineTiles = new Map<string, ExtractedTil3Labels>();
  private activeTileKeys: Set<string> | null = null;
  private inlineDirty = false;
  private inlineCache: { shields: InlineRoadShield[]; peaks: InlinePeakLabel[] } = {
    shields: [],
    peaks: [],
  };
  private geometry = new WeakMap<
    RoadLabel,
    { points: Position[]; bounds: Box }
  >();
  private candidates = {
    signature: "",
    roads: [] as RoadLabel[],
    pois: [] as Location[],
  };
  private measure(ctx: CanvasRenderingContext2D, text: string) {
    const key = ctx.font + "|" + text;
    let width = this.widths.get(key);
    if (width === undefined) {
      width = ctx.measureText(text).width;
      if (this.widths.size >= 8192) this.widths.clear();
      this.widths.set(key, width);
    }
    return width;
  }
  private roadGeometry(road: RoadLabel) {
    let geometry = this.geometry.get(road);
    if (!geometry) {
      const points = road.coordinates.map((p) => project(...p));
      let w = Infinity,
        n = Infinity,
        e = -Infinity,
        s = -Infinity;
      for (const [x, y] of points) {
        w = Math.min(w, x);
        n = Math.min(n, y);
        e = Math.max(e, x);
        s = Math.max(s, y);
      }
      geometry = { points, bounds: [w, n, e, s] };
      this.geometry.set(road, geometry);
    }
    return geometry;
  }
  private blocks: BudgetCache<string, { labels: LabelBlock; bytes: number }>;
  get memory() {
    return this.blocks.stats;
  }
  private pending = new Set<string>();
  private failed = new Set<string>();
  private wanted: string[] = [];
  private keys: Set<string>;
  private directorySignature = "";
  private directoryLoading = false;
  private directoryFailed = false;
  private hits: { box: Box; poi: Location }[] = [];
  constructor(
    readonly reader: AtlasReader,
    readonly invalidate: () => void,
    readonly error: (message: string) => void,
    budget = 16 * 1024 * 1024,
  ) {
    // Includes parsed strings/coordinates and lazily projected road geometry.
    this.blocks = new BudgetCache(budget, (block) => block.bytes);
    if (typeof document !== "undefined")
      document.fonts?.ready.then(() => {
        if (!this.dead) {
          this.widths.clear();
          this.invalidate();
        }
      });
    this.keys = new Set(
      reader.index.blocks
        .filter((b) => b.key.startsWith("labels/"))
        .map((b) => b.key),
    );
  }
  retry() {
    this.directorySignature = "";
    this.directoryFailed = false;
    this.failed.clear();
  }
  /** Extract and cache inline `TIL3` highway `ref` shields & peak elevations during tile meshing. */
  ingestTile(
    key: string,
    z: number,
    x: number,
    y: number,
    bytes: Uint8Array,
  ) {
    if (this.dead) return;
    if (
      key.startsWith("tile/land/") ||
      key.startsWith("tile/water/") ||
      key.startsWith("tile/buildings/") ||
      key.startsWith("tile/railways/")
    ) {
      return;
    }
    try {
      const extracted = extractTil3InlineLabels(bytes, z, x, y);
      if (extracted.shields.length > 0 || extracted.peaks.length > 0) {
        this.inlineTiles.set(key, extracted);
        this.inlineDirty = true;
      } else if (this.inlineTiles.delete(key)) {
        this.inlineDirty = true;
      }
    } catch {
      // Malformed/non-TIL3 tiles are validated by the WASM mesher; skip inline extraction.
    }
  }
  removeTile(key: string) {
    if (this.inlineTiles.delete(key)) this.inlineDirty = true;
    this.activeTileKeys?.delete(key);
  }
  setActiveTiles(keys: readonly string[]) {
    const next = new Set(keys);
    let changed =
      this.activeTileKeys === null || next.size !== this.activeTileKeys.size;
    if (!changed && this.activeTileKeys) {
      for (const k of next) {
        if (!this.activeTileKeys.has(k)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.activeTileKeys = next;
      this.inlineDirty = true;
    }
  }
  clearInlineTiles() {
    if (this.inlineTiles.size > 0 || this.activeTileKeys !== null) {
      this.inlineTiles.clear();
      this.activeTileKeys = null;
      this.inlineCache = { shields: [], peaks: [] };
      this.inlineDirty = false;
    }
  }
  hasInlineLabels() {
    return this.inlineTiles.size > 0;
  }
  private resolveInlineCandidates() {
    if (!this.inlineDirty) return this.inlineCache;
    this.inlineDirty = false;
    const shields: InlineRoadShield[] = [];
    const peaks: InlinePeakLabel[] = [];
    for (const [key, entry] of this.inlineTiles) {
      if (this.activeTileKeys !== null && !this.activeTileKeys.has(key)) {
        continue;
      }
      shields.push(...entry.shields);
      peaks.push(...entry.peaks);
    }
    shields.sort(
      (a, b) => a.priority - b.priority || a.ref.localeCompare(b.ref),
    );
    peaks.sort(
      (a, b) =>
        (b.elevationMeters ?? -9999) - (a.elevationMeters ?? -9999) ||
        a.gradeRank - b.gradeRank ||
        a.name.localeCompare(b.name),
    );
    this.inlineCache = { shields, peaks };
    return this.inlineCache;
  }
  pick(x: number, y: number) {
    return this.hits.find(
      (h) => x >= h.box[0] && x <= h.box[2] && y >= h.box[1] && y <= h.box[3],
    )?.poi;
  }
  draw(
    ctx: CanvasRenderingContext2D,
    camera: Camera,
    style: MapStyle["labels"],
    occupied: Box[] | SpatialBoxGrid,
    accepts: (box: Box) => boolean = () => true,
  ): LabelStats {
    this.hits = [];
    const { zoom, width, height } = camera;
    const stats: LabelStats = {
      roads: 0,
      pois: 0,
      shields: 0,
      peaks: 0,
      loading: 0,
      missing: 0,
    };
    const grid =
      occupied instanceof SpatialBoxGrid ? occupied : new SpatialBoxGrid();
    const outArray = Array.isArray(occupied) ? occupied : undefined;
    if (outArray) {
      for (const box of outArray) grid.insert(box);
    }

    const [west, north, east, south] = cameraBounds(camera);
    const toScreen = worldProjector(camera);
    const placedInlineNames = new Set<string>();

    // Render inline TIL3 road shields & peak elevation captions (active across all zooms
    // and even on display-only v4 shards without labels/12 blocks), sharing `grid` collision.
    if (this.inlineTiles.size > 0 && (this.roads || this.pois)) {
      const { shields, peaks } = this.resolveInlineCandidates();
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";

      if (this.roads && shields.length > 0) {
        const fontSize = Math.max(10, 10.5 * style.scale);
        ctx.font = `700 ${fontSize}px "Avenir Next", sans-serif`;
        const placedRefs = new Map<string, Position[]>();
        const padX = 6 * style.scale;
        const pillH = Math.max(16, 16.5 * style.scale);
        const radius = 4 * style.scale;
        for (const shield of shields) {
          if (zoom < shield.minZoom) continue;
          const [wx, wy] = shield.world;
          if (wx < west || wx > east || wy < north || wy > south) continue;
          const [x, y] = toScreen(shield.world);
          const textW = this.measure(ctx, shield.ref);
          const pillW = Math.max(textW + padX * 2, 22 * style.scale);
          const halfW = pillW / 2;
          const halfH = pillH / 2;
          const box: Box = [
            x - halfW - 3,
            y - halfH - 3,
            x + halfW + 3,
            y + halfH + 3,
          ];
          if (
            box[0] < 6 ||
            box[1] < 6 ||
            box[2] > width - 6 ||
            box[3] > height - 6 ||
            !accepts(box) ||
            grid.collides(box)
          ) {
            continue;
          }
          if (
            placedRefs
              .get(shield.ref)
              ?.some((p) => Math.hypot(p[0] - x, p[1] - y) < 190)
          ) {
            continue;
          }
          const colors = shieldPillColors(shield.subclass, style);
          drawRoundedRectPath(
            ctx,
            x - halfW,
            y - halfH,
            pillW,
            pillH,
            radius,
          );
          ctx.fillStyle = colors.fill;
          ctx.fill();
          ctx.strokeStyle = colors.border;
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.fillStyle = colors.text;
          ctx.fillText(shield.ref, x, y + 0.5);

          grid.insert(box);
          outArray?.push(box);
          placedRefs.set(shield.ref, [
            ...(placedRefs.get(shield.ref) ?? []),
            [x, y],
          ]);
          stats.roads++;
          stats.shields = (stats.shields ?? 0) + 1;
        }
      }

      if (this.pois && peaks.length > 0) {
        const fontSize = Math.max(10.5, 11 * style.scale);
        ctx.font = `600 ${fontSize}px "Avenir Next", sans-serif`;
        const placedPeaks = new Map<string, Position[]>();
        for (const peak of peaks) {
          if (zoom < peak.minZoom) continue;
          const [wx, wy] = peak.world;
          if (wx < west || wx > east || wy < north || wy > south) continue;
          const [x, y] = toScreen(peak.world);
          const cy = y - 11 * style.scale;
          const textW = this.measure(ctx, peak.caption);
          const halfW = textW / 2 + 4;
          const halfH = 8 * style.scale;
          const box: Box = [
            x - halfW,
            cy - halfH,
            x + halfW,
            cy + halfH,
          ];
          if (
            box[0] < 6 ||
            box[1] < 6 ||
            box[2] > width - 6 ||
            box[3] > height - 6 ||
            !accepts(box) ||
            grid.collides(box)
          ) {
            continue;
          }
          const lower = peak.name.toLocaleLowerCase();
          if (
            placedPeaks
              .get(lower)
              ?.some((p) => Math.hypot(p[0] - x, p[1] - cy) < 110)
          ) {
            continue;
          }
          ctx.strokeStyle = style.halo;
          ctx.lineWidth = 3.5;
          ctx.strokeText(peak.caption, x, cy);
          ctx.fillStyle = style.color;
          ctx.fillText(peak.caption, x, cy);

          grid.insert(box);
          outArray?.push(box);
          placedPeaks.set(lower, [...(placedPeaks.get(lower) ?? []), [x, cy]]);
          placedInlineNames.add(
            `${lower}|${Math.round(x / 55)}|${Math.round(y / 40)}`,
          );
          stats.pois++;
          stats.peaks = (stats.peaks ?? 0) + 1;
        }
      }

      ctx.restore();
    }

    const z = this.reader.index.manifest.labelZoom;
    if (z === undefined || zoom < 13 || (!this.roads && !this.pois)) {
      this.wanted = [];
      this.blocks.protect([]);
      this.candidates = { signature: "", roads: [], pois: [] };
      return stats;
    }
    const n = 2 ** z;
    const range = [
      Math.max(0, Math.floor(west * n)),
      Math.min(n - 1, Math.floor(east * n)),
      Math.max(0, Math.floor(north * n)),
      Math.min(n - 1, Math.floor(south * n)),
    ] as const;
    const directorySignature = [
      ...range,
      Math.min(17, Math.floor(zoom)),
      this.roads,
      this.pois,
    ].join(",");
    if (
      !this.directoryLoading &&
      directorySignature !== this.directorySignature &&
      (this.reader.index.pages.some((p) => p.prefix?.startsWith("labels/")) ||
        Boolean(this.reader.family?.("labels")))
    ) {
      this.directorySignature = directorySignature;
      this.directoryLoading = true;
      this.directoryFailed = false;
      void (async () => {
        const keys = new Set(
          this.reader.index.blocks
            .filter((b) => b.key.startsWith("labels/"))
            .map((b) => b.key),
        );
        // Parallelize spatial directory queries across all active kinds and zoom tiers.
        const queries: Promise<Array<{ key: string }>>[] = [];
        for (const kind of ["roads", "pois"] as const)
          if (this[kind])
            for (const tier of [13, 14, 15, 16, 17])
              if (zoom >= tier)
                queries.push(
                  this.reader.spatial(`labels/${kind}/${tier}`, z, ...range),
                );
        const batches = await Promise.all(queries);
        for (const batch of batches) for (const b of batch) keys.add(b.key);
        if (!this.dead) this.keys = keys;
      })()
        .catch((e) => {
          if (!this.dead) {
            this.directoryFailed = true;
            this.error(String(e));
          }
        })
        .finally(() => {
          this.directoryLoading = false;
          if (!this.dead) this.invalidate();
        });
    }
    this.wanted = [];
    for (
      let x = Math.max(0, Math.floor(west * n));
      x <= Math.min(n - 1, Math.floor(east * n));
      x++
    )
      for (
        let y = Math.max(0, Math.floor(north * n));
        y <= Math.min(n - 1, Math.floor(south * n));
        y++
      ) {
        const key = `labels/${z}/${x}/${y}`;
        if (this.keys.has(key)) this.wanted.push(key); // Legacy combined labels.
        for (const kind of ["roads", "pois"] as const) {
          if (!this[kind]) continue;
          for (const tier of [13, 14, 15, 16, 17]) {
            const part = `${key}/${kind}/${tier}`;
            if (zoom >= tier && this.keys.has(part)) this.wanted.push(part);
          }
        }
      }
    this.blocks.protect(this.wanted);
    for (const key of this.failed)
      if (!this.wanted.includes(key)) this.failed.delete(key);
    for (const key of this.wanted) {
      if (
        this.blocks.has(key) ||
        this.pending.has(key) ||
        this.failed.has(key) ||
        this.pending.size >= 4
      )
        continue;
      this.pending.add(key);
      this.reader
        .block(key)
        .then((bytes) => {
          if (!this.dead)
            this.blocks.set(key, {
              labels: decodeLabels(bytes),
              bytes: bytes.length * 4,
            });
        })
        .catch((e) => {
          if (!this.dead) {
            this.failed.add(key);
            this.error(String(e));
          }
        })
        .finally(() => {
          this.pending.delete(key);
          if (!this.dead) this.invalidate();
        });
    }
    stats.loading = this.pending.size + (this.directoryLoading ? 1 : 0);
    stats.missing =
      this.wanted.filter((k) => !this.blocks.has(k)).length +
      (this.directoryFailed ? 1 : 0);

    const screen = (p: Position) => toScreen(project(...p));
    const signature = this.wanted
      .map((k) => `${k}:${this.blocks.has(k)}`)
      .join("|");
    if (signature !== this.candidates.signature) {
      const roads: RoadLabel[] = [],
        pois: Location[] = [];
      for (const key of this.wanted) {
        const b = this.blocks.get(key)?.labels;
        if (b) {
          roads.push(...b.roads);
          pois.push(...b.pois);
        }
      }
      roads.sort(
        (a, b) =>
          roadMinZoom(a.category) - roadMinZoom(b.category) ||
          a.id.localeCompare(b.id),
      );
      pois.sort(
        (a, b) =>
          poiMinZoom(a.category) - poiMinZoom(b.category) ||
          a.id.localeCompare(b.id),
      );
      this.candidates = { signature, roads, pois };
    }
    const { roads, pois } = this.candidates;
    ctx.save();
    ctx.font = `500 ${12 * style.scale}px "Avenir Next", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    const named = new Map<string, Position[]>();
    if (this.roads)
      for (const road of roads) {
        if (zoom < roadMinZoom(road.category)) continue;
        const geometry = this.roadGeometry(road),
          bounds = geometry.bounds;
        if (
          bounds[2] < west ||
          bounds[0] > east ||
          bounds[3] < north ||
          bounds[1] > south
        )
          continue;
        const placement = roadPlacement(
          geometry.points.map(toScreen),
          this.measure(ctx, road.name),
          width,
          height,
          style.scale,
        );
        if (!placement) continue;
        const { x, y, angle, box } = placement;
        if (
          !accepts(box) ||
          grid.collides(box) ||
          named
            .get(road.name)
            ?.some((p) => Math.hypot(p[0] - x, p[1] - y) < 280)
        )
          continue;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.strokeStyle = style.halo;
        ctx.lineWidth = 3;
        ctx.strokeText(road.name, 0, 0);
        ctx.fillStyle = style.color;
        ctx.fillText(road.name, 0, 0);
        ctx.restore();
        grid.insert(box);
        outArray?.push(box);
        named.set(road.name, [...(named.get(road.name) ?? []), [x, y]]);
        stats.roads++;
      }
    ctx.font = `500 ${11 * style.scale}px "Avenir Next", sans-serif`;
    ctx.textAlign = "left";
    const seen = new Set<string>(placedInlineNames);
    if (this.pois)
      for (const poi of pois) {
        if (zoom < poiMinZoom(poi.category) || seen.has(poi.id)) continue;
        const [x, y] = screen(poi.coordinates);
        if (x < 6 || y < 6 || x > width - 6 || y > height - 6) continue;
        const text =
            poi.name.length > 45 ? poi.name.slice(0, 42) + "…" : poi.name,
          w = this.measure(ctx, text);
        const box: Box = [
          x - 7,
          y - 9 * style.scale,
          x + w + 16,
          y + 9 * style.scale,
        ];
        if (
          !accepts(box) ||
          box[0] < 6 ||
          box[1] < 6 ||
          box[2] > width - 6 ||
          box[3] > height - 6 ||
          grid.collides(box)
        )
          continue;
        // Avoid a node and area label for the same establishment occupying the same place.
        const duplicate = `${poi.name.toLocaleLowerCase()}|${Math.round(x / 55)}|${Math.round(y / 40)}`;
        if (seen.has(duplicate)) continue;
        seen.add(duplicate);
        seen.add(poi.id);
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fillStyle = poiColor(poi.category);
        ctx.fill();
        ctx.strokeStyle = style.halo;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.strokeStyle = style.halo;
        ctx.lineWidth = 3;
        ctx.strokeText(text, x + 10, y);
        ctx.fillStyle = style.color;
        ctx.fillText(text, x + 10, y);
        grid.insert(box);
        outArray?.push(box);
        this.hits.push({ box, poi });
        stats.pois++;
      }
    ctx.restore();
    return stats;
  }
  destroy() {
    this.dead = true;
    this.blocks.clear();
    this.widths.clear();
    this.clearInlineTiles();
    this.candidates = { signature: "", roads: [], pois: [] };
  }
}
