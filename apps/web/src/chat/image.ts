import { MAX_IMAGE_BYTES } from "../../../../packages/chat/src/image";

export interface ImageInfo {
  id: string;
  name: string;
  width: number;
  height: number;
}
export interface ChatImage extends ImageInfo {
  pixels: ImageData;
  dataUrl: string;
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
