import type { Geometry, Position } from "geojson";
import type { MapFeature } from "../../features/src/index";
import { project } from "../../format/src/index";
import { cameraBounds, worldProjector, type Camera } from "./camera";

interface ProjectedFeature {
  area: boolean;
  bounds: [number, number, number, number];
  parts: Array<{ points: Float64Array; closed: boolean }>;
}

function projectGeometry(geometry: Geometry): ProjectedFeature {
  const area =
    geometry.type === "Polygon" || geometry.type === "MultiPolygon";
  const parts: Array<{ points: Float64Array; closed: boolean }> = [];
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;

  const pushRing = (coords: Position[], closed: boolean) => {
    const points = new Float64Array(coords.length * 2);
    for (let i = 0; i < coords.length; i++) {
      const [wx, wy] = project(coords[i]![0]!, coords[i]![1]!);
      points[i * 2] = wx;
      points[i * 2 + 1] = wy;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
    }
    parts.push({ points, closed });
  };

  switch (geometry.type) {
    case "LineString":
      pushRing(geometry.coordinates, false);
      break;
    case "MultiLineString":
      for (const line of geometry.coordinates) pushRing(line, false);
      break;
    case "Polygon":
      for (const ring of geometry.coordinates) pushRing(ring, true);
      break;
    case "MultiPolygon":
      for (const poly of geometry.coordinates)
        for (const ring of poly) pushRing(ring, true);
      break;
  }

  return { area, bounds: [minX, minY, maxX, maxY], parts };
}

/** Canvas overlay preserves complete source shapes with cached Mercator projections,
 * batched worldProjector trig, viewport culling, and even-odd hit testing. */
export class FeatureOverlay {
  features: MapFeature[] = [];
  selected = new Set<string>();
  private hits: { feature: MapFeature; path: Path2D; area: boolean }[] = [];
  private projected = new WeakMap<MapFeature, ProjectedFeature>();

  private getProjected(feature: MapFeature): ProjectedFeature {
    let cached = this.projected.get(feature);
    if (!cached) {
      cached = projectGeometry(feature.geometry);
      this.projected.set(feature, cached);
    }
    return cached;
  }

  draw(ctx: CanvasRenderingContext2D, camera: Camera) {
    const toScreen = worldProjector(camera);
    const view = cameraBounds(camera, 8);
    this.hits = [];
    ctx.save();
    for (const f of [
      ...this.features.filter((f) => !this.selected.has(f.id)),
      ...this.features.filter((f) => this.selected.has(f.id)),
    ]) {
      const proj = this.getProjected(f);
      if (
        !proj.parts.length ||
        proj.bounds[2] < view[0] ||
        proj.bounds[0] > view[2] ||
        proj.bounds[3] < view[1] ||
        proj.bounds[1] > view[3]
      ) {
        continue;
      }
      const path = new Path2D();
      for (const part of proj.parts) {
        const pts = part.points;
        for (let i = 0; i < pts.length; i += 2) {
          const [x, y] = toScreen([pts[i]!, pts[i + 1]!]);
          if (i === 0) path.moveTo(x, y);
          else path.lineTo(x, y);
        }
        if (part.closed) path.closePath();
      }
      const selected = this.selected.has(f.id);
      ctx.fillStyle = selected ? "#da633d40" : "#327f991c";
      ctx.strokeStyle = selected ? "#bd4d2c" : "#327f99";
      ctx.lineWidth = selected ? 3 : 1.5;
      if (proj.area) ctx.fill(path, "evenodd");
      ctx.stroke(path);
      this.hits.push({ feature: f, path, area: proj.area });
    }
    ctx.restore();
  }
  pick(ctx: CanvasRenderingContext2D, x: number, y: number) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.lineWidth = 9;
    let id: string | undefined;
    for (const h of [...this.hits].reverse())
      if (
        (h.area && ctx.isPointInPath(h.path, x, y, "evenodd")) ||
        ctx.isPointInStroke(h.path, x, y)
      ) {
        id = h.feature.id;
        break;
      }
    ctx.restore();
    return id;
  }
}
