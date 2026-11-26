import { resolve } from "node:path";

const COMPRESSIBLE =
  /^(?:text\/|application\/(?:javascript|json|wasm|xml)|image\/svg\+xml)/;
const IMMUTABLE = /^\/(?:plugins\/[a-f0-9]{64}|chunk-[a-zA-Z0-9_-]+)\.js$/;

/** Serve only an app's built public directory with ETag/304 and gzip compression. */
export function staticFiles(directory: string) {
  const root = resolve(directory);
  const gzipCache = new Map<string, { tag: string; bytes: Uint8Array<ArrayBuffer> }>();
  return async (request: Request, path = new URL(request.url).pathname) => {
    if (!["GET", "HEAD"].includes(request.method)) return undefined;
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return undefined;
    }
    if (
      decoded
        .split("/")
        .some((part) => part.startsWith(".") || part.includes("\\"))
    )
      return undefined;
    const filePath = resolve(root, "." + decoded);
    if (!filePath.startsWith(root + "/")) return undefined;
    const file = Bun.file(filePath);
    if (!(await file.exists())) return undefined;
    const tag = `"${file.size.toString(16)}-${file.lastModified.toString(16)}"`;
    const cacheControl = IMMUTABLE.test(decoded)
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    const ifNoneMatch = request.headers.get("If-None-Match");
    if (
      ifNoneMatch &&
      ifNoneMatch
        .split(",")
        .map((s) => s.trim().replace(/^W\//, ""))
        .includes(tag)
    ) {
      return new Response(null, {
        status: 304,
        headers: { ETag: tag, "Cache-Control": cacheControl, Vary: "Accept-Encoding" },
      });
    }
    const contentType = file.type;
    const wantsGzip =
      file.size > 1024 &&
      COMPRESSIBLE.test(contentType) &&
      (request.headers.get("Accept-Encoding") ?? "").includes("gzip");
    if (wantsGzip) {
      let cached = gzipCache.get(filePath);
      if (!cached || cached.tag !== tag) {
        const raw = new Uint8Array(await file.arrayBuffer());
        cached = { tag, bytes: new Uint8Array(Bun.gzipSync(raw)) };
        if (gzipCache.size >= 48) {
          const oldest = gzipCache.keys().next().value;
          if (oldest) gzipCache.delete(oldest);
        }
        gzipCache.set(filePath, cached);
      }
      return new Response(
        request.method === "HEAD" ? null : cached.bytes,
        {
          headers: {
            "Content-Type": contentType,
            "Content-Encoding": "gzip",
            "Content-Length": String(cached.bytes.byteLength),
            ETag: tag,
            "Cache-Control": cacheControl,
            Vary: "Accept-Encoding",
          },
        },
      );
    }
    return new Response(request.method === "HEAD" ? null : file, {
      headers: {
        "Content-Type": contentType,
        ETag: tag,
        "Cache-Control": cacheControl,
        Vary: "Accept-Encoding",
      },
    });
  };
}
