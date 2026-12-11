import { DISK_RESERVE } from "./capacity";
import type { ContinentId } from "./z5-land-mask";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
export type SourceFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;
export const SOURCE_RESERVE = DISK_RESERVE;
// Bound network read-ahead even on runtimes that do not propagate stream backpressure.
export const SOURCE_RANGE_BYTES = 16 * 1024 ** 2;
export class RetryableSourceError extends Error {}
export type GeofabrikContinentKind =
  | "europe"
  | "north-america"
  | "south-america"
  | "central-america"
  | "africa"
  | "asia"
  | "australia-oceania"
  | "dach";
export type SourceKind = "planet" | GeofabrikContinentKind | "regional";

interface GeofabrikCatalogEntry {
  kind: GeofabrikContinentKind;
  name: string;
  /** Geofabrik subdirectory (e.g. "south-america" or "europe/dach"). */
  dir: string;
  /** Filename prefix before -(latest|YYMMDD).osm.pbf (e.g. "south-america" or "dach"). */
  slug: string;
  /** Initial download.geofabrik.de entry URL. */
  entryUrl: string;
  /** Approximate geographic `[west, south, east, north]` coverage bounds. */
  bounds: [number, number, number, number];
}

export const GEOFABRIK_SOURCE_CATALOG: Record<
  GeofabrikContinentKind,
  GeofabrikCatalogEntry
> = {
  europe: {
    kind: "europe",
    name: "OSM Europe",
    dir: "europe",
    slug: "europe",
    entryUrl: "https://download.geofabrik.de/europe-latest.osm.pbf",
    bounds: [-32, 32, 60, 75],
  },
  "north-america": {
    kind: "north-america",
    name: "OSM North America",
    dir: "north-america",
    slug: "north-america",
    entryUrl: "https://download.geofabrik.de/north-america-latest.osm.pbf",
    bounds: [-180, 7, -11, 84],
  },
  "south-america": {
    kind: "south-america",
    name: "OSM South America",
    dir: "south-america",
    slug: "south-america",
    entryUrl: "https://download.geofabrik.de/south-america-latest.osm.pbf",
    bounds: [-92, -56, -34, 13],
  },
  "central-america": {
    kind: "central-america",
    name: "OSM Central America",
    dir: "central-america",
    slug: "central-america",
    entryUrl: "https://download.geofabrik.de/central-america-latest.osm.pbf",
    bounds: [-93, 7, -77, 19],
  },
  africa: {
    kind: "africa",
    name: "OSM Africa",
    dir: "africa",
    slug: "africa",
    entryUrl: "https://download.geofabrik.de/africa-latest.osm.pbf",
    bounds: [-26, -36, 58, 38],
  },
  asia: {
    kind: "asia",
    name: "OSM Asia",
    dir: "asia",
    slug: "asia",
    entryUrl: "https://download.geofabrik.de/asia-latest.osm.pbf",
    bounds: [25, -11, 180, 78],
  },
  "australia-oceania": {
    kind: "australia-oceania",
    name: "OSM Australia & Oceania",
    dir: "australia-oceania",
    slug: "australia-oceania",
    entryUrl: "https://download.geofabrik.de/australia-oceania-latest.osm.pbf",
    bounds: [110, -48, 180, 22],
  },
  dach: {
    kind: "dach",
    name: "OSM DACH / Alps",
    dir: "europe/dach",
    slug: "dach",
    entryUrl: "https://download.geofabrik.de/europe/dach-latest.osm.pbf",
    bounds: [5.8, 45.8, 17.2, 55.1],
  },
};

const PLANET_BOUNDS: [number, number, number, number] = [-180, -85, 180, 85];

const CONTINENT_CATALOG_KIND: Record<ContinentId, GeofabrikContinentKind> = {
  europe: "europe",
  "north-america": "north-america",
  "south-america": "south-america",
  africa: "africa",
  asia: "asia",
  oceania: "australia-oceania",
};

function boundsIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

/** Return geographic `[west, south, east, north]` coverage bounds for a cached PBF source kind. */
export function sourceBoundsForKind(
  kind: SourceKind,
): [number, number, number, number] | undefined {
  if (kind === "planet") return [...PLANET_BOUNDS];
  if (kind === "regional") return undefined;
  const entry = GEOFABRIK_SOURCE_CATALOG[kind];
  return entry ? [...entry.bounds] : undefined;
}

/** Return true iff a cached PBF source of `kind` covers the given canonical `continent`. */
export function sourceCoversContinent(
  kind: SourceKind,
  continent: ContinentId,
  bounds?: [number, number, number, number],
): boolean {
  if (kind === "planet") return true;
  switch (kind) {
    case "europe":
    case "dach":
      return continent === "europe";
    case "north-america":
    case "central-america":
      return continent === "north-america";
    case "south-america":
      return continent === "south-america";
    case "africa":
      return continent === "africa";
    case "asia":
      return continent === "asia";
    case "australia-oceania":
      return continent === "oceania";
    case "regional": {
      if (!bounds) return false;
      const targetBounds =
        GEOFABRIK_SOURCE_CATALOG[CONTINENT_CATALOG_KIND[continent]].bounds;
      return boundsIntersect(bounds, targetBounds);
    }
    default:
      return false;
  }
}
export interface CachedSource {
  id: string;
  kind: SourceKind;
  name: string;
  url: string;
  bytes: number;
  etag: string;
  lastModified: string;
  md5: string;
  inspectedAt: string;
  expectedSha256?: string;
}
export interface InspectSourceOptions {
  url?: string;
  expectedSha256?: string;
}
export interface SourceJob extends CachedSource {
  allowStorageRisk?: boolean;
  state:
    | "waiting"
    | "queued"
    | "downloading"
    | "retrying"
    | "verifying"
    | "paused"
    | "failed"
    | "ready";
  completed: number;
  updatedAt: string;
  message: string;
  sha256?: string;
  error?: string;
}
function matchGeofabrikKind(
  u: URL,
  checksum: boolean,
): GeofabrikContinentKind | null {
  const end = checksum ? "\\.osm\\.pbf(?:\\.md5)?" : "\\.osm\\.pbf";
  for (const entry of Object.values(GEOFABRIK_SOURCE_CATALOG)) {
    const filePat = `${entry.slug}-(?:latest|\\d{6})${end}`;
    if (u.hostname === "download.geofabrik.de") {
      // Allow flat (/south-america-latest.osm.pbf), nested (/south-america/south-america-261208.osm.pbf),
      // and parent-dir (/europe/dach-latest.osm.pbf or /europe/dach/dach-261208.osm.pbf).
      const directFlat = entry.dir.includes("/")
        ? `^/${entry.dir}-(?:latest|\\d{6})${end}$`
        : `^/${filePat}$`;
      const nested = `^/${entry.dir}/${filePat}$`;
      if (new RegExp(directFlat).test(u.pathname) || new RegExp(nested).test(u.pathname)) {
        return entry.kind;
      }
    } else if (u.hostname === "ftp.gwdg.de") {
      const mirrorPath = `^/pub/misc/openstreetmap/download\\.geofabrik\\.de/${filePat}$`;
      if (new RegExp(mirrorPath).test(u.pathname)) {
        return entry.kind;
      }
    }
  }
  return null;
}

export function trustedSourceUrl(value: string, checksum = false) {
  const u = new URL(value);
  const end = checksum ? "\\.osm\\.pbf(?:\\.md5)?" : "\\.osm\\.pbf";
  const planet =
    u.hostname === "planet.openstreetmap.org" &&
    new RegExp(`^/pbf/planet-(?:latest|\\d{6})${end}$`).test(u.pathname);
  const mirror =
    u.hostname ===
      "osm-planet-eu-central-1.s3.dualstack.eu-central-1.amazonaws.com" &&
    new RegExp(`^/planet/pbf/\\d{4}/planet-\\d{6}${end}$`).test(u.pathname);
  const geofabrik = matchGeofabrikKind(u, checksum) !== null;
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    u.search ||
    u.hash ||
    !(planet || mirror || geofabrik)
  )
    throw new Error("Untrusted source URL");
  return u.href;
}
function trustedSourceKind(href: string): "planet" | GeofabrikContinentKind {
  const u = new URL(href);
  const gf = matchGeofabrikKind(u, false);
  return gf ?? "planet";
}
export async function inspectSource(
  kind: SourceKind,
  fetcher: SourceFetch = fetch,
  options?: string | InspectSourceOptions,
): Promise<CachedSource> {
  const gfEntry =
    kind !== "planet" && kind !== "regional"
      ? GEOFABRIK_SOURCE_CATALOG[kind]
      : undefined;
  if (kind !== "planet" && !gfEntry)
    throw new Error(
      "Choose Planet or a supported Geofabrik continent extract (europe, north-america, south-america, central-america, africa, asia, australia-oceania, dach)",
    );
  const pinnedUrl =
    typeof options === "string"
      ? options.trim() || undefined
      : typeof options?.url === "string"
        ? options.url.trim() || undefined
        : undefined;
  const rawExpectedSha256 =
    typeof options === "object" && options !== null
      ? options.expectedSha256
      : undefined;
  let expectedSha256: string | undefined;
  if (rawExpectedSha256 !== undefined) {
    if (
      typeof rawExpectedSha256 !== "string" ||
      !/^[a-f0-9]{64}$/i.test(rawExpectedSha256.trim())
    ) {
      throw new Error("Invalid expected SHA-256 digest");
    }
    expectedSha256 = rawExpectedSha256.trim().toLowerCase();
  }
  let url =
    pinnedUrl !== undefined
      ? trustedSourceUrl(pinnedUrl)
      : kind === "planet"
        ? "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf"
        : gfEntry!.entryUrl;
  if (trustedSourceKind(url) !== kind) {
    throw new Error(`Untrusted source URL for ${kind}`);
  }
  let response: Response | undefined;
  for (let i = 0; i < 6; i++) {
    const checkedUrl = trustedSourceUrl(url);
    if (trustedSourceKind(checkedUrl) !== kind) {
      throw new Error(`Untrusted source redirect for ${kind}`);
    }
    response = await fetcher(checkedUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    url = trustedSourceUrl(
      new URL(response.headers.get("location") ?? "", checkedUrl).href,
    );
  }
  if (trustedSourceKind(url) !== kind) {
    throw new Error(`Untrusted source redirect for ${kind}`);
  }

  // Geofabrik redirects large `-latest.osm.pbf` extracts (europe, north-america)
  // to ftp.gwdg.de/.../<slug>-latest.osm.pbf; its sibling .md5 names the exact
  // immutable dated file hosted directly on download.geofabrik.de/<dir>/<dated>.
  if (gfEntry && response?.ok && /-latest\.osm\.pbf$/.test(url)) {
    const latestChecksumRes = await fetcher(trustedSourceUrl(url + ".md5", true), {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (latestChecksumRes.ok) {
      const md5Line = (await latestChecksumRes.text()).trim();
      const datedMatch = new RegExp(
        `^[a-f0-9]{32}\\s+(${gfEntry.slug}-\\d{6}\\.osm\\.pbf)$`,
        "i",
      ).exec(md5Line);
      if (datedMatch) {
        const datedUrl = trustedSourceUrl(
          `https://download.geofabrik.de/${gfEntry.dir}/${datedMatch[1]!}`,
        );
        const datedHead = await fetcher(datedUrl, {
          method: "HEAD",
          redirect: "manual",
          signal: AbortSignal.timeout(30000),
        });
        if (datedHead.ok) {
          url = datedUrl;
          response = datedHead;
        }
      }
    }
  }

  if (!response?.ok || !/-\d{6}\.osm\.pbf$/.test(url))
    throw new Error("Source must resolve to an immutable dated PBF");
  const bytes = Number(response.headers.get("content-length")),
    etag = response.headers.get("etag"),
    lastModified = response.headers.get("last-modified");
  if (
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    !etag ||
    etag.startsWith("W/") ||
    !lastModified
  )
    throw new Error("Source lacks resumable size/identity metadata");
  const checksum = await fetcher(trustedSourceUrl(url + ".md5", true), {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!checksum.ok) throw new Error(`Source checksum: HTTP ${checksum.status}`);
  const body = await checksum.text();
  if (body.length > 1024 || !/^[a-f0-9]{32}\s/i.test(body))
    throw new Error("Invalid published MD5 checksum");
  const md5 = body.slice(0, 32).toLowerCase();
  return {
    id: createHash("sha256")
      .update(JSON.stringify([url, bytes, etag, md5]))
      .digest("hex")
      .slice(0, 32),
    kind,
    name: kind === "planet" ? "OSM planet" : gfEntry!.name,
    url,
    bytes,
    etag,
    lastModified,
    md5,
    inspectedAt: new Date().toISOString(),
    ...(expectedSha256 ? { expectedSha256 } : {}),
  };
}
export async function partialSize(path: string) {
  return (await stat(path).catch(() => undefined))?.size ?? 0;
}
/** Append only when the remote confirms the exact range AND pinned identity. */
export function validateSourceResponse(
  response: Response,
  source: CachedSource,
  offset: number,
  end = source.bytes - 1,
) {
  if (response.headers.get("etag") !== source.etag)
    throw new Error("Source identity changed; inspect a new source");
  const wholeFile = offset === 0 && end === source.bytes - 1;
  if (response.status !== 206 && !(wholeFile && response.status === 200))
    throw new Error(`Source download: HTTP ${response.status}; expected 206`);
  if (
    Number(response.headers.get("content-length")) !== end - offset + 1 ||
    (response.status === 206 &&
      response.headers.get("content-range") !==
        `bytes ${offset}-${end}/${source.bytes}`)
  )
    throw new Error(
      "Invalid resume range or source size; partial file was not appended",
    );
}
export async function cacheSource(
  source: CachedSource,
  directory: string,
  signal: AbortSignal,
  report: (
    state: "downloading" | "verifying",
    completed: number,
  ) => Promise<void>,
  fetcher: SourceFetch = fetch,
) {
  const path = join(directory, source.id + ".osm.pbf"),
    part = path + ".part";
  await mkdir(directory, { recursive: true });
  const alreadyPublished = (await partialSize(path)) === source.bytes;
  let offset = alreadyPublished ? source.bytes : await partialSize(part);
  if (offset > source.bytes)
    throw new Error("Partial file exceeds source size");
  signal.throwIfAborted();
  let lastReport = 0;
  while (offset < source.bytes) {
    signal.throwIfAborted();
    const end = Math.min(source.bytes - 1, offset + SOURCE_RANGE_BYTES - 1);
    const controller = new AbortController(),
      stop = () => controller.abort(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    let timer = setTimeout(
      () => controller.abort(new Error("Source connection timed out")),
      30000,
    );
    let file: Awaited<ReturnType<typeof open>> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetcher(source.url, {
        redirect: "error",
        headers: {
          "If-Match": source.etag,
          "Accept-Encoding": "identity",
          Range: `bytes=${offset}-${end}`,
        },
        signal: controller.signal,
      }).catch((error) => {
        signal.throwIfAborted();
        throw new RetryableSourceError(
          `Source connection failed: ${String(error)}`,
        );
      });
      clearTimeout(timer);
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
        await response.body?.cancel();
        throw new RetryableSourceError(
          `Source temporarily unavailable: HTTP ${response.status}`,
        );
      }
      try {
        validateSourceResponse(response, source, offset, end);
      } catch (e) {
        await response.body?.cancel();
        throw e;
      }
      if (!response.body) throw new Error("Empty source response");
      file = await open(part, offset ? "a" : "w");
      reader = response.body.getReader();
      if (!lastReport) {
        await report("downloading", offset);
        lastReport = performance.now();
      }
      while (true) {
        signal.throwIfAborted();
        timer = setTimeout(
          () => controller.abort(new Error("Source stalled for two minutes")),
          120000,
        );
        const { done, value } = await reader.read().catch((error) => {
          signal.throwIfAborted();
          throw new RetryableSourceError(
            `Source connection interrupted: ${String(error)}`,
          );
        });
        clearTimeout(timer);
        if (done) break;
        if (offset + value.length > end + 1)
          throw new Error("Source exceeded its requested range");
        for (let at = 0; at < value.length; ) {
          const written = (await file.write(value, at, value.length - at))
            .bytesWritten;
          if (!written) throw new Error("No disk write progress");
          at += written;
        }
        offset += value.length;
        if (performance.now() - lastReport > 1500 || offset === source.bytes) {
          await report("downloading", offset);
          lastReport = performance.now();
        }
      }
      if (offset !== end + 1)
        throw new RetryableSourceError(
          "Source connection ended early; partial download retained",
        );
      if (offset === source.bytes) await file.sync();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      await reader?.cancel().catch(() => {});
      await file?.close();
    }
  }
  await report("verifying", 0);
  const md5 = createHash("md5"),
    sha = createHash("sha256");
  let verified = 0,
    last = performance.now();
  for await (const chunk of createReadStream(alreadyPublished ? path : part)) {
    signal.throwIfAborted();
    md5.update(chunk);
    sha.update(chunk);
    verified += chunk.length;
    if (performance.now() - last > 1500) {
      await report("verifying", verified);
      last = performance.now();
    }
  }
  const actualMd5 = md5.digest("hex");
  const sha256 = sha.digest("hex");
  if (verified !== source.bytes || actualMd5 !== source.md5) {
    if (!alreadyPublished) await rm(part, { force: true });
    throw new Error(
      "Published checksum mismatch; corrupt partial removed. Resume to download again.",
    );
  }
  if (
    source.expectedSha256 &&
    sha256 !== source.expectedSha256.trim().toLowerCase()
  ) {
    if (!alreadyPublished) await rm(part, { force: true });
    throw new Error(
      "Pinned SHA-256 checksum mismatch; corrupt partial removed.",
    );
  }
  signal.throwIfAborted();
  await Bun.write(
    path + ".source.json.tmp",
    JSON.stringify(
      { ...source, sha256, verifiedAt: new Date().toISOString() },
      null,
      2,
    ),
  );
  await rename(path + ".source.json.tmp", path + ".source.json");
  if (!alreadyPublished) await rename(part, path);
  return { path, sha256 };
}

/** Retry only interrupted transfers; identity, checksum and disk failures need attention. */
export async function cacheSourceWithRetries(
  source: CachedSource,
  directory: string,
  signal: AbortSignal,
  report: (
    state: "downloading" | "verifying" | "retrying",
    completed: number,
    message?: string,
  ) => Promise<void>,
  fetcher: SourceFetch = fetch,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = async (
    ms,
    signal,
  ) => {
    await delay(ms, undefined, { signal });
  },
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await cacheSource(source, directory, signal, report, fetcher);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof RetryableSourceError) || attempt >= 5) throw error;
      const ms = Math.min(5000 * 2 ** attempt, 60000);
      await report(
        "retrying",
        await partialSize(join(directory, source.id + ".osm.pbf.part")),
        `${error.message}. Retrying from saved bytes in ${ms / 1000}s (${attempt + 1}/5).`,
      );
      await wait(ms, signal);
    }
  }
}
