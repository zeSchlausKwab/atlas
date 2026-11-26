import type { MapStats } from "./map";

/** Copy the WebGL buffer in the same task as the draw, before browser compositing clears it. */
export function captureMapFrame(
  base: HTMLCanvasElement,
  overlay: HTMLCanvasElement,
  background: string,
  draw: () => MapStats | undefined,
) {
  if (!base.isConnected || !base.clientWidth || !base.clientHeight)
    throw new Error("Open a visible map to take a screenshot.");
  const stats = draw();
  if (!stats) throw new Error("The map is no longer available.");
  const scale = Math.min(1, 1600 / Math.max(base.width, base.height));
  const frame = document.createElement("canvas");
  frame.width = Math.max(1, Math.round(base.width * scale));
  frame.height = Math.max(1, Math.round(base.height * scale));
  const ctx = frame.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Could not create the map screenshot.");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, frame.width, frame.height);
  ctx.drawImage(base, 0, 0, frame.width, frame.height);
  // Raster surfaces are inserted between these two canvases in display order.
  for (let el = base.nextElementSibling; el && el !== overlay; el = el.nextElementSibling) {
    if (!(el instanceof HTMLCanvasElement) || !el.classList.contains("raster-plane")) continue;
    ctx.globalCompositeOperation = el.style.mixBlendMode === "multiply" ? "multiply" : "source-over";
    ctx.drawImage(el, 0, 0, frame.width, frame.height);
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.drawImage(overlay, 0, 0, frame.width, frame.height);
  const url = frame.toDataURL("image/jpeg", 0.9);
  if (!url.startsWith("data:image/jpeg;base64,")) throw new Error("Could not encode the map screenshot.");
  return {
    url, width: frame.width, height: frame.height, zoom: stats.zoom,
    tiles: stats.tiles, wanted: stats.wanted, fallbackTiles: stats.fallbackTiles,
    loading: !!(stats.loading || stats.labels.loading), missing: !!(stats.missing || stats.labels.missing),
  };
}
