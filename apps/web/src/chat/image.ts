import { MAX_IMAGE_BYTES } from "../../../../packages/chat/src/image";
import type { ScanPixels } from "./image-colors";

export interface ImageInfo {
  id: string;
  name: string;
  width: number;
  height: number;
}
export interface ChatImage extends ImageInfo {
  pixels: ScanPixels;
  dataUrl: string;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** OffscreenCanvas JPEG encoder + pixel sampler designed to run inside a Web Worker. */
export async function encodeImageOffscreen(
  file: File,
  maxImageBytes = MAX_IMAGE_BYTES,
  signal?: AbortSignal,
): Promise<ChatImage> {
  signal?.throwIfAborted();
  const bitmap = await createImageBitmap(file).catch(() => {
    throw Error("This image could not be decoded.");
  });
  try {
    signal?.throwIfAborted();
    const scale = Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("This browser could not prepare the image.");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);

    for (const quality of [0.94, 0.82, 0.65]) {
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
      signal?.throwIfAborted();
      if (!blob || blob.size > maxImageBytes) continue;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal?.throwIfAborted();
      const dataUrl = "data:image/jpeg;base64," + bytesToBase64(bytes);

      const ratio = Math.min(1, 1024 / Math.max(width, height));
      const sw = Math.max(1, Math.round(width * ratio));
      const sh = Math.max(1, Math.round(height * ratio));
      const sample = new OffscreenCanvas(sw, sh);
      const small = sample.getContext("2d");
      if (!small) throw Error("Could not prepare the image for tracing.");
      small.drawImage(canvas, 0, 0, sw, sh);
      const imageData = small.getImageData(0, 0, sw, sh);
      return {
        pixels: {
          width: imageData.width,
          height: imageData.height,
          data: imageData.data,
        },
        id: "image-" + crypto.randomUUID(),
        name: file.name,
        width,
        height,
        dataUrl,
      };
    }
    throw Error(
      "Crop the image to the area you want to discuss and try again.",
    );
  } finally {
    bitmap.close();
  }
}

async function readChatImageInline(
  file: File,
  signal: AbortSignal,
): Promise<ChatImage> {
  if (typeof OffscreenCanvas !== "undefined" && typeof document === "undefined") {
    return encodeImageOffscreen(file, MAX_IMAGE_BYTES, signal);
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw Error("This image could not be decoded.");
  });
  try {
    signal.throwIfAborted();
    const scale = Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("This browser could not prepare the image.");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.94, 0.82, 0.65]) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", quality),
      );
      signal.throwIfAborted();
      if (!blob || blob.size > MAX_IMAGE_BYTES) continue;
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(Error("Could not read the image."));
        reader.readAsDataURL(blob);
      });
      signal.throwIfAborted();
      const sample = document.createElement("canvas");
      const ratio = Math.min(1, 1024 / Math.max(canvas.width, canvas.height));
      sample.width = Math.max(1, Math.round(canvas.width * ratio));
      sample.height = Math.max(1, Math.round(canvas.height * ratio));
      const small = sample.getContext("2d");
      if (!small) throw Error("Could not prepare the image for tracing.");
      small.drawImage(canvas, 0, 0, sample.width, sample.height);
      return {
        pixels: small.getImageData(0, 0, sample.width, sample.height),
        id: "image-" + crypto.randomUUID(),
        name: file.name,
        width: canvas.width,
        height: canvas.height,
        dataUrl,
      };
    }
    throw Error(
      "Crop the image to the area you want to discuss and try again.",
    );
  } finally {
    bitmap.close();
  }
}

let encodeJobSeq = 0;

function readChatImageInWorker(
  file: File,
  signal: AbortSignal,
): Promise<ChatImage> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./chat-data-worker.js", import.meta.url), {
      type: "module",
    });
  } catch {
    return readChatImageInline(file, signal);
  }
  const id = ++encodeJobSeq;
  return new Promise<ChatImage>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      worker.onmessage = worker.onerror = null;
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(
        signal.reason ?? new DOMException("Image encoding cancelled", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = ({ data: m }) => {
      if (m?.id !== id) return;
      cleanup();
      if (m.type === "image_error") reject(new Error(m.error));
      else if (m.type === "image_result") resolve(m.value as ChatImage);
    };
    worker.onerror = () => {
      cleanup();
      void readChatImageInline(file, signal).then(resolve, reject);
    };
    try {
      worker.postMessage({
        type: "encode_image",
        id,
        file,
        maxImageBytes: MAX_IMAGE_BYTES,
      });
    } catch {
      cleanup();
      void readChatImageInline(file, signal).then(resolve, reject);
    }
  });
}

// Normalize EXIF rotation and remove metadata so the preview, model, and tracing
// tools all use the same pixel grid. Preserve small text on scans at up to 4096px.
export async function readChatImage(
  file: File,
  signal: AbortSignal,
): Promise<ChatImage> {
  if (file.size > 32 * 1024 * 1024)
    throw Error("Choose an image under 32 MiB or crop the scan.");
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const magic = String.fromCharCode(...header);
  if (
    !(
      magic.startsWith("\xff\xd8\xff") ||
      magic.startsWith("\x89PNG\r\n\x1a\n") ||
      (magic.startsWith("RIFF") && magic.slice(8) === "WEBP")
    )
  )
    throw Error("Choose a JPEG, PNG or WebP image.");
  signal.throwIfAborted();
  if (typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined") {
    return readChatImageInWorker(file, signal);
  }
  return readChatImageInline(file, signal);
}
