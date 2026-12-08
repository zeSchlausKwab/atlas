import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { worldProjector } from "../../../../packages/renderer/src/camera";
import { roadBounds } from "../../../../packages/chat/src/street-pattern";
import { project } from "../../../../packages/format/src/index";

import type { SpatialUpdate } from "./waypoints";

type Point = [number, number];
type Box = [number, number, number, number];
type Footprint = { bounds?: Box; points?: Point[]; meaning?: string };
export type ActivityStep = {
  id: number;
  tool: string;
  title: string;
  detail: string;
  footprint: Footprint;
  status: "running" | "done" | "failed" | "cancelled";
  started: number;
  duration?: number;
  side?: string;
  bytes?: number;
};
const names: Record<string, string> = {
  search: "Find a place",
  reverse: "Identify a street",
  inspect_location: "Inspect location",
  query_peaks: "Find highest peaks",
  workspace_prepare: "Prepare map data",
  workspace_query: "Select workspace features",
  object_search: "Search source objects",
  object_query: "Query source objects",
  result_inspect: "Inspect result",
  result_transform: "Transform result",
  spatial_op: "Run spatial operation",
  field_op: "Run field operation",
  chart_op: "Update chart",
  recipe_op: "Run recipe",
  image_op: "Process image",
  acquisition_op: "Manage offline areas",
  map_draw: "Draw a result",
  map_annotate: "Add map annotations",
  map_camera: "Move the map view",
  map_appearance: "Update map appearance",
  map_export: "Prepare map export",
  run_code: "Calculate from saved results",
  route: "Find a route",
  geocode_addresses: "Locate addresses",
  route_waypoints: "Measure a path through points",
  isochrone: "Find reachable places",
  map_view: "Frame a result",
  map_screenshot: "Inspect the visible map",
  scene_find: "Find scene features",
  scene_read: "Read a scene",
  place_geometry: "Locate a footprint",
  street_pattern: "Measure street directions",
};
const point = (v: any): v is Point =>
  Array.isArray(v) &&
  v.length === 2 &&
  v.every(Number.isFinite) &&
  Math.abs(v[0]) <= 180 &&
  Math.abs(v[1]) <= 85.1;
const box = (v: any): v is Box =>
  Array.isArray(v) &&
  v.length === 4 &&
  point(v.slice(0, 2)) &&
  point(v.slice(2)) &&
  v[0] <= v[2] &&
  v[1] <= v[3];

export class ChatActivity {
  private steps: ActivityStep[] = [];
  private refs = new Map<string, Footprint>();
  private sequence = 0;
  // Only the active tool keeps a temporary path. The permanent drawing belongs to chat.
  private preview?: { id: number; lines: Point[][]; tip: Point; lastUpdate: number };
  private linger?: ReturnType<typeof setTimeout>;
  private animation?: ReturnType<typeof setTimeout>;
  private candidates = new Map<string, Point>();
  private listeners = new Set<() => void>();
  private remove: () => void;
  selected?: number;
  visible = true;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getSnapshot = () => this.steps;
  constructor(
    private map: Pick<WorkspaceMap, "overlays" | "invalidate" | "fitPositions">,
  ) {
    this.remove = map.overlays.add({
      id: "chat-activity",
      order: 54,
      draw: ({ ctx, camera }) => {
        if (!this.visible) return;
        const step =
          this.steps.find((s) => s.id === this.selected) ??
          this.steps.find((s) => s.status === "running") ??
          this.steps.find((s) => s.id === this.preview?.id) ??
          (this.steps[0]?.tool === "search" && this.steps[0]?.status === "done"
            ? this.steps[0]
            : undefined);
        if (!step) return;
        const preview = this.preview?.id === step.id ? this.preview : undefined;
        const screen = worldProjector(camera);
        const xy = (p: Point) => screen(project(...p));
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = "#7438a3";
        ctx.fillStyle = "rgba(123,65,156,.09)";
        const b = step.footprint.bounds;
        if (b) {
          ctx.setLineDash([8, 5]);
          ctx.beginPath();
          const corners: Point[] = [
            [b[0], b[1]],
            [b[2], b[1]],
            [b[2], b[3]],
            [b[0], b[3]],
          ];
          corners.forEach((p, i) => {
            const [x, y] = xy(p);
            if (i) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
          });
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
        ctx.setLineDash([]);
        if (preview?.lines.length) {
          ctx.lineJoin = "round";
          ctx.lineCap = "round";
          ctx.beginPath();
          for (const line of preview.lines) {
            line.forEach((p, i) => {
              const [x, y] = xy(p);
              if (i) ctx.lineTo(x, y);
              else ctx.moveTo(x, y);
            });
          }
          ctx.strokeStyle = "#fffaf0";
          ctx.lineWidth = 6;
          ctx.stroke();
          ctx.strokeStyle = "#00766d";
          ctx.lineWidth = 3.5;
          ctx.stroke();
        }
        for (const p of step.footprint.points ?? []) {
          const [x, y] = xy(p);
          ctx.beginPath();
          ctx.arc(x, y, 6, 0, 2 * Math.PI);
          ctx.fillStyle = "#7438a3";
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = "white";
          ctx.stroke();
        }
        if (preview && !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
          const phase = (performance.now() - preview.lastUpdate) / 720;
          if (phase < 1) {
            const [x, y] = xy(preview.tip);
            ctx.beginPath();
            ctx.arc(x, y, 8 + phase * 19, 0, 2 * Math.PI);
            ctx.strokeStyle = preview.lines.length ? "#00766d" : "#7438a3";
            ctx.globalAlpha = 1 - phase;
            ctx.lineWidth = 3;
            ctx.stroke();
            ctx.globalAlpha = 1;
            if (!this.animation) this.animation = setTimeout(() => {
              this.animation = undefined;
              this.map.invalidate();
            }, 40);
          }
        }
      },
    });
  }
  private clearPreview() {
    clearTimeout(this.linger);
    clearTimeout(this.animation);
    this.animation = undefined;
    this.preview = undefined;
  }
  private changed() {
    this.steps = [...this.steps];
    this.map.invalidate();
    for (const f of this.listeners) f();
  }
  focus(id: number) {
    const step = this.steps.find((s) => s.id === id);
    if (!step) return;
    const { bounds: b, points = [] } = step.footprint;
    const coords: Point[] = b
      ? [
          [b[0], b[1]],
          [b[2], b[3]],
        ]
      : points;
    if (!coords.length) return;
    this.map.fitPositions(coords);
    this.visible = true;
    this.select(id);
  }
  progress(id: number, detail: string, update?: SpatialUpdate) {
    const step = this.steps.find((s) => s.id === id && s.status === "running");
    if (!step || (!update && detail === step.detail)) return;
    if (update) {
      const tip = "point" in update ? update.point : update.line.at(-1);
      if (tip) {
        if (this.preview?.id !== id) {
          this.clearPreview();
          this.preview = { id, lines: [], tip, lastUpdate: 0 };
          step.footprint = { points: [], meaning: "point" in update ? "Verified address pins" : "Measured road legs" };
        }
        this.preview.tip = tip;
        this.preview.lastUpdate = performance.now();
        step.footprint.points!.push(tip);
        if ("line" in update) {
          // Bound the transient overlay. The result retains every road vertex.
          const stride = Math.max(1, Math.ceil(update.line.length / 256));
          this.preview.lines.push(update.line.filter((_, i) => i % stride === 0 || i === update.line.length - 1));
        }
      }
    }
    step.detail = detail.slice(0, 180);
    this.changed();
  }
  select(id?: number) {
    this.selected = id;
    this.changed();
  }
  show(visible: boolean) {
    this.visible = visible;
    this.changed();
  }
  start(tool: string, args: any) {
    const a = args ?? {};
    const ref = [
      a.result,
      a.workspace,
      a.layer,
      ...(Array.isArray(a.results) && a.results.length === 1 ? a.results : []),
    ].find((r) => this.refs.has(r));
    const extraPoints: Point[] = [];
    for (const candidate of [
      a.point,
      a.start,
      a.end,
      a.center,
      a.coordinates,
      a.from,
      a.to,
    ]) {
      if (point(candidate)) extraPoints.push(candidate);
    }
    for (const list of [a.stops, a.items, a.points, a.waypoints]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (extraPoints.length >= 10) break;
        if (point(entry)) extraPoints.push(entry);
        else if (point(entry?.point)) extraPoints.push(entry.point);
        else if (point(entry?.coordinates)) extraPoints.push(entry.coordinates);
      }
    }
    const points = extraPoints;
    const anchor = this.candidates.get(a.result + ":" + a.id);
    const footprint =
      tool === "street_pattern" &&
      anchor &&
      Number.isFinite(a.radiusMeters) &&
      a.radiusMeters <= 2000 &&
      a.radiusMeters >= 50
        ? {
            bounds: roadBounds(anchor, a.radiusMeters + 100),
            points: [anchor],
            meaning: "Road lookup area and search anchor",
          }
        : box(a.bounds)
          ? { bounds: a.bounds, meaning: "Requested area" }
          : points.length
            ? { points, meaning: "Requested locations" }
            : (this.refs.get(ref) ?? {});
    const step: ActivityStep = {
      id: ++this.sequence,
      tool,
      title: names[tool] ?? tool.replaceAll("_", " "),
      detail:
        typeof a.query === "string"
          ? a.query.slice(0, 100)
          : Array.isArray(a.families)
            ? a.families.join(", ")
            : typeof a.title === "string"
              ? a.title.slice(0, 100)
              : typeof a.action === "string"
                ? a.action
                : typeof a.mode === "string"
                  ? a.mode
                  : typeof a.format === "string"
                    ? a.format.toUpperCase()
                    : typeof a.kind === "string"
                      ? a.kind
                      : "",
      footprint,
      status: "running",
      started: Date.now(),
    };
    if (tool === "map_draw" || tool === "map_annotate") this.clearPreview();
    this.steps = [step, ...this.steps].slice(0, 24);
    this.changed();
    return step.id;
  }
  finish(
    id: number,
    status: ActivityStep["status"],
    value?: any,
    reason?: string,
  ) {
    const step = this.steps.find((s) => s.id === id);
    if (!step) return;
    step.status = status;
    if (this.preview?.id === id) {
      if (status === "done") this.linger = setTimeout(() => {
        if (this.preview?.id === id) {
          this.clearPreview();
          this.map.invalidate();
        }
      }, 4000);
      else this.clearPreview();
    }
    step.duration = Date.now() - step.started;
    if (reason) step.detail = reason.slice(0, 180);
    if (value) {
      const matches = Array.isArray(value.matches)
        ? value.matches
        : Array.isArray(value.hits)
          ? value.hits
          : Array.isArray(value.peaks)
            ? value.peaks
            : value.match
              ? [value.match]
              : value.peak
                ? [value.peak]
                : [];
      const extents = matches.map((m: any) => m?.bounds).filter(box) as Box[];
      const points = matches
        .map((m: any) => m?.coordinates)
        .filter(point)
        .slice(0, 10);
      if (typeof value.result === "string")
        for (const m of matches.slice(0, 10))
          if (point(m?.coordinates)) {
            this.candidates.set(value.result + ":" + m.id, m.coordinates);
            if (this.candidates.size > 128)
              this.candidates.delete(this.candidates.keys().next().value!);
          }
      if (points.length)
        step.footprint = { points, meaning: "Returned candidates" };
      else if (extents.length)
        step.footprint = {
          bounds: [
            Math.min(...extents.map((b) => b[0])),
            Math.min(...extents.map((b) => b[1])),
            Math.max(...extents.map((b) => b[2])),
            Math.max(...extents.map((b) => b[3])),
          ],
          meaning: "Extent of returned matches",
        };
      else if (box(value.coverage?.requested))
        step.footprint = {
          bounds: value.coverage.requested,
          meaning: "Workspace area",
        };
      else if (box(value.bounds) && !step.footprint.points?.length)
        step.footprint = {
          bounds: value.bounds,
          points: point(value.anchor?.center)
            ? [value.anchor.center]
            : step.footprint.points,
          meaning: point(value.anchor?.center)
            ? "Study center and result extent"
            : "Result extent",
        };
      step.side = value.execution?.side;
      step.bytes = value.execution?.sourceBytes;
      for (const ref of [value.workspace, value.result, value.layer])
        if (typeof ref === "string") {
          this.refs.set(ref, step.footprint);
          if (this.refs.size > 128)
            this.refs.delete(this.refs.keys().next().value!);
        }
    }
    this.changed();
  }
  clear() {
    this.clearPreview();
    this.steps = [];
    this.refs.clear();
    this.candidates.clear();
    this.selected = undefined;
    this.changed();
  }
  destroy() {
    this.clear();
    this.remove();
    this.listeners.clear();
  }
}
