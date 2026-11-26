import type { FeatureCollection } from "geojson";
import {
  collection,
  drawingBounds,
  validateDrawing,
} from "../../spatial/src/drawing";
export { collection, drawingBounds, validateDrawing };
export type ResultMeta = Record<string, unknown>;
export interface SavedGeometry {
  collection: FeatureCollection;
  meta: ResultMeta;
  expiresAt: number;
}
export class GeometryResults {
  constructor(
    private maxBytes = Infinity,
    private maxResults = Infinity,
  ) {}
  private retainedBytes = 0;
  private values = new Map<string, SavedGeometry>();
  private sweep() {
    for (const [key, v] of this.values)
      if (v.expiresAt < Date.now()) this.values.delete(key);
  }
  save(fc: FeatureCollection, meta: ResultMeta) {
    this.sweep();
    validateDrawing(fc);
    const size = Number.isFinite(this.maxBytes)
      ? new TextEncoder().encode(JSON.stringify({ fc, meta })).length
      : 0;
    if (
      this.values.size >= this.maxResults ||
      this.retainedBytes + size > this.maxBytes
    )
      throw new Error(
        "Server derived-result budget reached. Start a new chat to release results.",
      );
    this.retainedBytes += size;
    const ref = "geo-" + crypto.randomUUID(),
      expiresAt = Number.MAX_SAFE_INTEGER;
    this.values.set(ref, {
      collection: structuredClone(fc),
      meta: structuredClone(meta),
      expiresAt,
    });
    return {
      result: ref,
      count: fc.features.length,
      bounds: drawingBounds(fc),
      expiresAt,
      ...meta,
    };
  }
  get(ref: string) {
    this.sweep();
    const value = this.values.get(ref);
    if (!value) throw new Error("Geometry result expired or is unknown");
    return structuredClone(value);
  }
  clear() {
    this.values.clear();
    this.retainedBytes = 0;
  }
}
