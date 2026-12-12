#!/usr/bin/env bun
/**
 * Resumable push-sync for verified `.atlas` archives from a local Atlas host
 * (e.g. a NAT'd Home NixOS builder) to a remote Atlas host (e.g. https://atlas.earthly.city)
 * using the built-in 8 MiB chunked `/admin/imports` API.
 *
 * Read-only against `--source`: never modifies or interrupts a running source server
 * or its active build queue.
 *
 * Usage:
 *   ATLAS_ADMIN_TOKEN=... bun scripts/sync-to-host.ts \
 *     --source /home/nixuser/atlas/shared/data/hosted \
 *     --target https://atlas.earthly.city \
 *     --select "Compact World,Europe Ocean,z5/17/11,z5/15/10" \
 *     [--source-url http://127.0.0.1:3100] \
 *     [--all-geometry | --all] \
 *     [--min-free-gib 15] \
 *     [--no-publish-manifest] \
 *     [--dry-run]
 */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export interface LocalReadyMap {
  id: string;
  name: string;
  shard?: string;
  path: string;
  filename: string;
  bytes: number;
  modified: number;
  contentRoot?: string;
  isGeometryShard: boolean;
  isOverviewOrOcean: boolean;
}

export interface RemoteCatalogMap {
  id: string;
  bytes?: number;
  manifest?: {
    name?: string;
    shard?: string;
  };
  hashtree?: {
    root?: string;
  };
}

interface IncompleteUpload {
  id: string;
  filename: string;
  size: number;
  modified: number;
  offset: number;
  chunkBytes?: number;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const DEFAULT_CHUNK_BYTES = 8 * MIB;
const UUID_RE = /^[a-f0-9-]{36}$/;
const SHARD_IN_NAME_RE = /\bz5\/\d{1,2}\/\d{1,2}\b/i;

export function sanitizeUploadFilename(name: string, id: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return `${slug || id}.atlas`;
}

export function extractShardFromLocal(
  name: string,
  manifestShard?: string,
): string | undefined {
  if (manifestShard && /^z5\/\d{1,2}\/\d{1,2}$/.test(manifestShard)) {
    return manifestShard;
  }
  const m = SHARD_IN_NAME_RE.exec(name);
  return m ? m[0].toLowerCase() : undefined;
}

export function matchesSelection(
  map: Pick<LocalReadyMap, "id" | "name" | "shard" | "isGeometryShard" | "isOverviewOrOcean">,
  options: {
    selectTokens: string[];
    allGeometry: boolean;
    all: boolean;
  },
): boolean {
  if (options.all) return true;
  if (options.allGeometry) {
    return map.isOverviewOrOcean || map.isGeometryShard;
  }
  if (!options.selectTokens.length) return false;
  const hayName = map.name.toLowerCase();
  const hayShard = (map.shard ?? "").toLowerCase();
  const hayId = map.id.toLowerCase();
  return options.selectTokens.some((raw) => {
    const tok = raw.trim().toLowerCase();
    if (!tok) return false;
    return (
      hayId === tok ||
      hayShard === tok ||
      hayName.includes(tok)
    );
  });
}

export function isAlreadyOnTarget(
  local: Pick<LocalReadyMap, "name" | "shard" | "bytes" | "contentRoot">,
  remoteMaps: readonly RemoteCatalogMap[],
): boolean {
  for (const r of remoteMaps) {
    if (local.contentRoot && r.hashtree?.root === local.contentRoot) {
      return true;
    }
    const rBytes = r.bytes ?? 0;
    const sameBytes = rBytes > 0 && rBytes === local.bytes;
    if (sameBytes && local.shard && r.manifest?.shard === local.shard) {
      return true;
    }
    if (
      sameBytes &&
      r.manifest?.name &&
      r.manifest.name.trim().toLowerCase() === local.name.trim().toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

function fmtSize(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GiB`;
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function parseCliArgs(argv: string[]) {
  let source = "./data/hosted";
  let sourceUrl = "";
  let target = "";
  let tokenEnv = "ATLAS_ADMIN_TOKEN";
  let tokenDirect = "";
  let selectRaw = "";
  let allGeometry = false;
  let all = false;
  let minFreeGib = 15;
  let publishManifest = true;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${arg}`);
      return v;
    };
    if (arg === "--help" || arg === "-h") {
      console.log(`Atlas Host-to-Host Resumable Push Sync

Usage:
  ATLAS_ADMIN_TOKEN=... bun scripts/sync-to-host.ts \\
    --source /path/to/hosted \\
    --target https://atlas.earthly.city \\
    [--source-url http://127.0.0.1:3100] \\
    [--select "Compact World,Europe Ocean,z5/17/11,z5/15/10"] \\
    [--all-geometry | --all] \\
    [--min-free-gib 15] \\
    [--no-publish-manifest] \\
    [--dry-run]`);
      process.exit(0);
    } else if (arg === "--source") source = next();
    else if (arg === "--source-url") sourceUrl = next();
    else if (arg === "--target") target = next();
    else if (arg === "--token-env") tokenEnv = next();
    else if (arg === "--token") tokenDirect = next();
    else if (arg === "--select") selectRaw = next();
    else if (arg === "--all-geometry") allGeometry = true;
    else if (arg === "--all") all = true;
    else if (arg === "--min-free-gib") minFreeGib = Number(next());
    else if (arg === "--no-publish-manifest") publishManifest = false;
    else if (arg === "--publish-manifest") publishManifest = true;
    else if (arg === "--dry-run") dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!target) throw new Error("Provide --target https://<host>");
  const targetOrigin = new URL(target).origin;
  const token = tokenDirect || process.env[tokenEnv]?.trim() || "";
  if (!token && !dryRun) {
    throw new Error(
      `Admin token required via ${tokenEnv} env var (or --token) for non-dry-run sync.`,
    );
  }
  const selectTokens = selectRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!selectTokens.length && !allGeometry && !all) {
    throw new Error(
      'Specify what to sync: --select "Compact World,Europe Ocean,z5/17/11", --all-geometry, or --all.',
    );
  }
  return {
    source,
    sourceUrl: sourceUrl ? new URL(sourceUrl).origin : "",
    targetOrigin,
    token,
    selectTokens,
    allGeometry,
    all,
    minFreeGib: Number.isFinite(minFreeGib) && minFreeGib >= 10 ? minFreeGib : 15,
    publishManifest,
    dryRun,
  };
}

async function discoverLocalReadyMaps(
  sourceDir: string,
  sourceUrl: string,
): Promise<LocalReadyMap[]> {
  const rootsById = new Map<string, string>();
  if (sourceUrl) {
    try {
      const res = await fetch(`${sourceUrl}/catalog`, {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const body = (await res.json()) as { maps?: RemoteCatalogMap[] };
        for (const m of body.maps ?? []) {
          if (m.id && m.hashtree?.root) rootsById.set(m.id, m.hashtree.root);
        }
      }
    } catch {
      /* Optional enrichment; disk metadata is sufficient. */
    }
  }

  const out: LocalReadyMap[] = [];
  const entries = await readdir(sourceDir);
  for (const file of entries) {
    if (!file.endsWith(".json")) continue;
    const id = file.slice(0, -5);
    if (!UUID_RE.test(id)) continue;
    let rec: {
      state?: string;
      name?: string;
      manifest?: { name?: string; shard?: string };
    };
    try {
      rec = (await Bun.file(join(sourceDir, file)).json()) as typeof rec;
    } catch {
      continue;
    }
    if (rec.state !== "ready") continue;
    const atlasPath = join(sourceDir, `${id}.atlas`);
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(atlasPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0) continue;
    const name = (rec.manifest?.name || rec.name || id).trim();
    const shard = extractShardFromLocal(name, rec.manifest?.shard);
    const lower = name.toLowerCase();
    const isOverviewOrOcean =
      lower.includes("compact world") ||
      lower.includes("world overview") ||
      lower.includes("ocean");
    const isGeometryShard = Boolean(shard) && lower.includes("geometry");
    out.push({
      id,
      name,
      shard,
      path: atlasPath,
      filename: sanitizeUploadFilename(name, id),
      bytes: st.size,
      modified: Math.floor(st.mtimeMs),
      contentRoot: rootsById.get(id),
      isGeometryShard,
      isOverviewOrOcean,
    });
  }

  // Upload smallest files first (Compact World & Ocean land in seconds!)
  out.sort((a, b) => a.bytes - b.bytes);
  return out;
}

async function adminFetch(
  targetOrigin: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Origin", targetOrigin);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${targetOrigin}${path}`, {
    ...init,
    headers,
  });
}

async function fetchRemoteCatalog(targetOrigin: string): Promise<RemoteCatalogMap[]> {
  const res = await fetch(`${targetOrigin}/catalog`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`GET ${targetOrigin}/catalog failed (HTTP ${res.status})`);
  }
  const body = (await res.json()) as { maps?: RemoteCatalogMap[] };
  return body.maps ?? [];
}

async function fetchRemoteFreeBytes(
  targetOrigin: string,
  token: string,
): Promise<number | null> {
  if (!token) return null;
  try {
    const res = await adminFetch(targetOrigin, token, "/admin/federation", {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { freeDiskBytes?: number };
    return typeof body.freeDiskBytes === "number" ? body.freeDiskBytes : null;
  } catch {
    return null;
  }
}

async function fetchIncompleteUploads(
  targetOrigin: string,
  token: string,
): Promise<IncompleteUpload[]> {
  const res = await adminFetch(targetOrigin, token, "/admin/imports", {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return [];
  const body = (await res.json()) as { uploads?: IncompleteUpload[] };
  return body.uploads ?? [];
}

async function uploadArchiveResumable(
  map: LocalReadyMap,
  targetOrigin: string,
  token: string,
): Promise<string> {
  const existing = await fetchIncompleteUploads(targetOrigin, token);
  let session = existing.find(
    (u) => u.filename === map.filename && u.size === map.bytes,
  );
  if (session) {
    console.log(
      `  Resuming existing upload ${session.id} at ${fmtSize(session.offset)} / ${fmtSize(map.bytes)}`,
    );
  } else {
    const createRes = await adminFetch(targetOrigin, token, "/admin/imports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: map.filename,
        size: map.bytes,
        modified: map.modified,
        allowStorageRisk: false,
      }),
    });
    if (!createRes.ok) {
      throw new Error(
        `POST /admin/imports failed (HTTP ${createRes.status}): ${await createRes.text()}`,
      );
    }
    session = (await createRes.json()) as IncompleteUpload;
  }

  const chunkSize = session.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  let offset = session.offset;
  const startedAt = Date.now();
  const initialOffset = offset;
  let lastLogged = offset;
  const file = Bun.file(map.path);

  while (offset < map.bytes) {
    const end = Math.min(map.bytes, offset + chunkSize);
    const chunkBytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    let uploadedChunk = false;
    let lastErr: unknown;

    for (let attempt = 1; attempt <= 8; attempt++) {
      try {
        // Allocate a fresh view copy per attempt so Bun fetch never throws "Body already used" on retry.
        const attemptBody = chunkBytes.slice();
        const putRes = await adminFetch(
          targetOrigin,
          token,
          `/admin/imports/${session.id}?offset=${offset}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: attemptBody,
            signal: AbortSignal.timeout(120_000),
          },
        );
        if (putRes.status === 409) {
          const info = (await putRes.json().catch(() => ({}))) as {
            offset?: number;
          };
          if (typeof info.offset === "number") {
            offset = info.offset;
            uploadedChunk = true;
            break;
          }
        }
        if (!putRes.ok) {
          throw new Error(
            `PUT /admin/imports/${session.id}?offset=${offset} failed (HTTP ${putRes.status}): ${await putRes.text()}`,
          );
        }
        const updated = (await putRes.json()) as IncompleteUpload;
        offset = updated.offset;
        uploadedChunk = true;
        break;
      } catch (err) {
        lastErr = err;
        console.warn(
          `  Chunk retry ${attempt}/8 at offset ${offset}: ${err instanceof Error ? err.message : String(err)}`,
        );
        await Bun.sleep(Math.min(15_000, 1500 * attempt));
        try {
          const check = await adminFetch(
            targetOrigin,
            token,
            `/admin/imports/${session.id}`,
            { signal: AbortSignal.timeout(15_000) },
          );
          if (check.ok) {
            const cur = (await check.json()) as IncompleteUpload;
            if (cur.offset !== offset) {
              offset = cur.offset;
              uploadedChunk = true;
              break;
            }
          }
        } catch {
          /* Retry original chunk. */
        }
      }
    }
    if (!uploadedChunk) {
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    }
    if (offset === map.bytes || offset - lastLogged >= 64 * MIB) {
      const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
      const speedMib = (offset - initialOffset) / MIB / elapsedSec;
      const pct = ((offset / map.bytes) * 100).toFixed(1);
      console.log(
        `  ${pct}% (${fmtSize(offset)} / ${fmtSize(map.bytes)} · ${speedMib.toFixed(1)} MiB/s)`,
      );
      lastLogged = offset;
    }
  }

  const finishRes = await adminFetch(
    targetOrigin,
    token,
    `/admin/imports/${session.id}/finish`,
    { method: "POST" },
  );
  if (!finishRes.ok) {
    throw new Error(
      `POST /admin/imports/${session.id}/finish failed (HTTP ${finishRes.status}): ${await finishRes.text()}`,
    );
  }
  const { jobId } = (await finishRes.json()) as { jobId: string };
  console.log(`  Uploaded! Import job ${jobId} queued — waiting for verification & indexing…`);

  // Wait for target server to verify the .atlas archive and list it as ready
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    await Bun.sleep(2500);
    const catalog = await fetchRemoteCatalog(targetOrigin);
    if (
      catalog.some((m) => m.id === jobId) ||
      isAlreadyOnTarget(map, catalog)
    ) {
      console.log(`  Verified & live on ${targetOrigin}!`);
      return jobId;
    }
    try {
      const prepRes = await adminFetch(
        targetOrigin,
        token,
        "/admin/preparations",
        { signal: AbortSignal.timeout(10_000) },
      );
      if (prepRes.ok) {
        const body = (await prepRes.json()) as {
          jobs?: Array<{ id: string; state: string; error?: string }>;
        };
        const job = (body.jobs ?? []).find((j) => j.id === jobId);
        if (job?.state === "failed") {
          throw new Error(`Target import job ${jobId} failed: ${job.error ?? "unknown error"}`);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Target import job")) {
        throw err;
      }
    }
  }
  console.warn(`  Timed out waiting for ${jobId} to appear in /catalog (it may still be indexing).`);
  return jobId;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const localMaps = await discoverLocalReadyMaps(opts.source, opts.sourceUrl);
  const selected = localMaps.filter((m) =>
    matchesSelection(m, {
      selectTokens: opts.selectTokens,
      allGeometry: opts.allGeometry,
      all: opts.all,
    }),
  );

  const remoteMaps = await fetchRemoteCatalog(opts.targetOrigin);
  const pending = selected.filter((m) => !isAlreadyOnTarget(m, remoteMaps));
  const skipped = selected.length - pending.length;
  let freeBytes = await fetchRemoteFreeBytes(opts.targetOrigin, opts.token);

  console.log(
    `Source: ${opts.source} (${localMaps.length} ready maps, ${selected.length} matched, ${skipped} already on target, ${pending.length} to sync)`,
  );
  if (freeBytes !== null) {
    console.log(
      `Target: ${opts.targetOrigin} (${remoteMaps.length} hosted maps, ${fmtSize(freeBytes)} free, floor ${opts.minFreeGib} GiB)`,
    );
  }
  for (const m of pending) {
    console.log(`  + ${m.name} (${fmtSize(m.bytes)}) [${m.filename}]`);
  }
  if (opts.dryRun || pending.length === 0) {
    if (opts.dryRun) console.log("Dry run complete — no bytes uploaded.");
    return;
  }

  let uploadedCount = 0;
  const floorBytes = opts.minFreeGib * GIB;
  for (const map of pending) {
    freeBytes = await fetchRemoteFreeBytes(opts.targetOrigin, opts.token);
    if (freeBytes !== null && freeBytes - map.bytes < floorBytes) {
      console.warn(
        `Stopping before "${map.name}" (${fmtSize(map.bytes)}): target free space (${fmtSize(freeBytes)}) would drop below ${opts.minFreeGib} GiB floor.`,
      );
      break;
    }
    console.log(`\nSyncing "${map.name}" (${fmtSize(map.bytes)}) -> ${opts.targetOrigin}`);
    await uploadArchiveResumable(map, opts.targetOrigin, opts.token);
    uploadedCount++;
  }

  if (opts.publishManifest && uploadedCount > 0) {
    const now = new Date();
    const revision = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    console.log(`\nPublishing updated kind:30065 Root Manifest (${revision}) on ${opts.targetOrigin}…`);
    const res = await adminFetch(
      opts.targetOrigin,
      opts.token,
      "/admin/fips/root-manifest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ collection: "atlas-shards", revision }),
      },
    );
    if (res.ok) {
      console.log(`Published kind:30065 Root Manifest (${revision}).`);
    } else {
      console.warn(
        `Root manifest publish skipped/returned HTTP ${res.status}: ${await res.text()}`,
      );
    }
  }
  console.log(`\nSync complete: ${uploadedCount}/${pending.length} maps uploaded.`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
