import { contours } from "d3-contour";
import type { Feature, FeatureCollection } from "geojson";
import type { Registration } from "./image-trace";

export type ScanPixels = Pick<ImageData, "width" | "height" | "data">;
type XY = [number, number];
type RGB = [number, number, number];
export interface ColorTrace {
  sample: XY;
  tolerance?: number;
  region?: [number, number, number, number];
}

export interface ColorTraceResult {
  collection: FeatureCollection;
  sampledColor: string;
  omitted: number;
}

function ringArea(ring: number[][]) {
  let area = 0;
  for (let j = 1; j < ring.length; j++) {
    const previous = ring[j - 1]!,
      point = ring[j]!;
    area += previous[0]! * point[1]! - point[0]! * previous[1]!;
  }
  return Math.abs(area / 2);
}

export function traceScanColor(
  pixels: ScanPixels,
  alignment: Registration,
  options: ColorTrace,
  file: string,
): ColorTraceResult {
  const { data, width, height } = pixels;
  const [left, top, right, bottom] = options.region ?? [0, 0, 1000, 1000];
  if (left >= right || top >= bottom)
    throw Error("Use region [left,top,right,bottom] in scan coordinates.");
  const x0 = Math.floor((left * width) / 1000),
    y0 = Math.floor((top * height) / 1000);
  const w = Math.ceil((right * width) / 1000) - x0,
    h = Math.ceil((bottom * height) / 1000) - y0;
  const sampleX = Math.min(
    width - 1,
    Math.floor((options.sample[0] * width) / 1000),
  );
  const sampleY = Math.min(
    height - 1,
    Math.floor((options.sample[1] * height) / 1000),
  );
  const at = (x: number, y: number) => 4 * (y * width + x);
  // Median of a small neighborhood makes a sample robust to isolated ink speckles.
  const channels: number[][] = [[], [], []];
  for (
    let y = Math.max(0, sampleY - 1);
    y <= Math.min(height - 1, sampleY + 1);
    y++
  ) {
    for (
      let x = Math.max(0, sampleX - 1);
      x <= Math.min(width - 1, sampleX + 1);
      x++
    ) {
      for (let c = 0; c < 3; c++) channels[c]!.push(data[at(x, y) + c]!);
    }
  }
  const rgb = channels.map(
    (channel) => channel.sort((a, b) => a - b)[Math.floor(channel.length / 2)]!,
  ) as RGB;
  const ink = "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
  const limit = (options.tolerance ?? 32) ** 2,
    mask = new Array<number>(w * h).fill(0);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = at(x + x0, y + y0);
      if (
        (data[i]! - rgb[0]) ** 2 +
          (data[i + 1]! - rgb[1]) ** 2 +
          (data[i + 2]! - rgb[2]) ** 2 <=
        limit
      )
        mask[y * w + x] = 1;
    }
  const candidates = contours()
    .size([w, h])
    .contour(mask, 0.5)
    .coordinates.map((rings) => ({
      rings,
      area:
        ringArea(rings[0]!) -
        rings.slice(1).reduce((a, r) => a + ringArea(r), 0),
    }))
    .filter((p) => p.area >= 12)
    .sort((a, b) => b.area - a.area);
  const features: Feature[] = [];
  let vertices = 0;
  for (const { rings } of candidates) {
    const size = rings.reduce((n, r) => n + r.length, 0);
    if (features.length >= 500 || vertices + size > 100000) break;
    vertices += size;
    features.push({
      type: "Feature",
      properties: {
        sourceImage: file,
        sampledColor: ink,
        placement: "Approximate color trace",
      },
      geometry: {
        type: "Polygon",
        coordinates: rings.map((r) =>
          r.map(([x, y]) =>
            alignment.locate([
              ((x! + x0) * 1000) / width,
              ((y! + y0) * 1000) / height,
            ]),
          ),
        ),
      },
    });
  }
  return {
    collection: { type: "FeatureCollection", features } as FeatureCollection,
    sampledColor: ink,
    omitted: candidates.length - features.length,
  };
}

let traceJobSeq = 0;

/** Offload pixel color tracing to chat-data-worker.js when Web Workers are available,
 * falling back cleanly to inline execution in headless/test environments. */
export async function traceScanColorAsync(
  pixels: ScanPixels,
  alignment: Registration,
  options: ColorTrace,
  file: string,
  signal?: AbortSignal,
): Promise<ColorTraceResult> {
  signal?.throwIfAborted();
  if (typeof Worker === "undefined") {
    return traceScanColor(pixels, alignment, options, file);
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL("./chat-data-worker.js", import.meta.url), {
      type: "module",
    });
  } catch {
    return traceScanColor(pixels, alignment, options, file);
  }
  const id = ++traceJobSeq;
  return new Promise<ColorTraceResult>((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.onmessage = worker.onerror = null;
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(
        signal?.reason ?? new DOMException("Image trace cancelled", "AbortError"),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = ({ data: m }) => {
      if (m?.id !== id) return;
      cleanup();
      if (m.type === "image_error") reject(new Error(m.error));
      else if (m.type === "image_result") resolve(m.value as ColorTraceResult);
    };
    worker.onerror = () => {
      cleanup();
      try {
        signal?.throwIfAborted();
        resolve(traceScanColor(pixels, alignment, options, file));
      } catch (err) {
        reject(err);
      }
    };
    try {
      worker.postMessage({
        type: "trace_color",
        id,
        pixels: {
          width: pixels.width,
          height: pixels.height,
          data: pixels.data,
        },
        controls: alignment.controls,
        options,
        file,
      });
    } catch {
      cleanup();
      try {
        resolve(traceScanColor(pixels, alignment, options, file));
      } catch (err) {
        reject(err);
      }
    }
  });
}
