// Bound the inline image history so later tool rounds fit in one provider request.
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_CHAT_IMAGES = 4;
export type ImageMessagePart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail: "high" } };

export function validInlineImage(url: unknown): boolean {
  if (
    typeof url !== "string" ||
    url.length > 32 + 4 * Math.ceil(MAX_IMAGE_BYTES / 3)
  )
    return false;
  const prefix = /^data:image\/(png|jpeg|webp);base64,/.exec(url);
  if (!prefix) return false;
  const data = url.slice(prefix[0].length);
  if (data.length < 16 || data.length % 4 !== 0 || /[^a-zA-Z0-9+/=]/.test(data))
    return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (
    data.slice(0, data.length - padding).includes("=") ||
    (data.length * 3) / 4 - padding > MAX_IMAGE_BYTES
  )
    return false;
  const signature = atob(data.slice(0, 16));
  if (prefix[1] === "png") return signature.startsWith("\x89PNG\r\n\x1a\n");
  if (prefix[1] === "jpeg") return signature.startsWith("\xff\xd8\xff");
  return signature.startsWith("RIFF") && signature.slice(8, 12) === "WEBP";
}
