import { open, rename, rm, mkdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

export async function fileHash(
  path: string,
  progress?: (done: number, total: number) => void,
  signal?: AbortSignal,
) {
  const hash = createHash("sha256");
  const total = (await stat(path)).size;
  let done = 0,
    reported = 0;
  progress?.(0, total);
  for await (const chunk of createReadStream(path, {
    highWaterMark: 4 * 1024 * 1024,
  })) {
    signal?.throwIfAborted();
    hash.update(chunk);
    done += chunk.length;
    if (Date.now() - reported > 1000) {
      progress?.(done, total);
      reported = Date.now();
    }
  }
  signal?.throwIfAborted();
  progress?.(done, total);
  return hash.digest("hex");
}

export interface FetchedSource {
  url: string;
  bytes: number;
  sha256: string;
  fetchedAt?: string;
  cached?: boolean;
}

/** Stream source bytes and hash them without an ArrayBuffer the size of the input. */
export async function fetchSource(
  url: string,
  out: string,
  maxBytes = Number.MAX_SAFE_INTEGER,
  expectedSha256?: string,
): Promise<FetchedSource> {
  await mkdir(dirname(out), { recursive: true });
  if (await Bun.file(out).exists()) {
    const sidecar = Bun.file(`${out}.source.json`);
    if (!(await sidecar.exists()))
      throw new Error(`Source sidecar missing: ${out}`);
    const metadata = (await sidecar.json()) as FetchedSource;
    const hash = await fileHash(out);
    if (metadata.url !== url || metadata.sha256 !== hash)
      throw new Error(`Existing source does not match recipe: ${out}`);
    if (expectedSha256 && expectedSha256 !== hash)
      throw new Error("Existing input checksum mismatch");
    const size = metadata.bytes ?? (await stat(out)).size;
    console.log(`Verified cached source: ${out}`);
    return { ...metadata, bytes: size, sha256: hash, cached: true };
  }
  const response = await fetch(url);
  if (!response.ok || !response.body)
    throw new Error(`Download failed: ${url} (HTTP ${response.status})`);
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes)
    throw new Error("Source exceeds download budget");
  const part = `${out}.part`,
    file = await open(part, "w"),
    hash = createHash("sha256");
  let bytes = 0,
    next = 100_000_000;
  try {
    const stream = response.body.getReader();
    while (true) {
      const { value: chunk, done } = await stream.read();
      if (done) break;
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error("Source exceeds download budget");
      hash.update(chunk);
      for (let written = 0; written < chunk.length; )
        written += (await file.write(chunk, written, chunk.length - written))
          .bytesWritten;
      if (bytes >= next) {
        console.log(
          `${out.split("/").pop()}: ${(bytes / 1e6).toFixed(0)} MB downloaded`,
        );
        next += 100_000_000;
      }
    }
    await file.close();
    const digest = hash.digest("hex");
    if (expectedSha256 && digest !== expectedSha256)
      throw new Error("Downloaded source checksum mismatch");
    await rename(part, out);
    const metadata: FetchedSource = {
      url,
      bytes,
      sha256: digest,
      fetchedAt: new Date().toISOString(),
    };
    await Bun.write(`${out}.source.json`, JSON.stringify(metadata, null, 2));
    console.log(`Downloaded ${out}: ${(bytes / 1e6).toFixed(1)} MB`);
    return { ...metadata, cached: false };
  } catch (e) {
    await file.close().catch(() => {});
    await rm(part, { force: true });
    throw e;
  }
}
