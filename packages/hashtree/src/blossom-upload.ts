import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AuthHeadersProvider } from '../../format/src/http-source';
import { buildTreeIndex, IndexedTree } from './build';
import { createBlossomAuthHeader, normalizeBlossomUrl } from './blossom';
import { HASH, isLoopbackBlossomHost } from './offer';

export type BlossomUploadMode = 'whole-file' | 'hashtree-chunks';

export interface UploadBlobOptions {
  /** Optional 32-byte Nostr secret key for BUD-02 kind-24242 Authorization headers. */
  secret?: Uint8Array;
  /** Optional custom header hook (takes precedence over `secret` if it sets `Authorization`). */
  getHeaders?: AuthHeadersProvider;
  /** MIME type for `PUT /upload`. Defaults to `application/octet-stream`. */
  contentType?: string;
  /** Expiration duration in seconds for BUD-02 kind-24242 auth events. Defaults to 300. */
  expirationSeconds?: number;
  /** Human-readable content string for BUD-02 auth event. */
  authContent?: string;
  /** Skip `HEAD /<sha256>` deduplication check and upload unconditionally. */
  skipHeadCheck?: boolean;
  /** Per-request timeout in ms. Defaults to 60000 ms for uploads. */
  timeoutMs?: number;
  /** Caller abort signal. */
  signal?: AbortSignal;
}

export interface BlossomUploadBlobResult {
  hash: string;
  url: string;
  size: number;
  uploaded: boolean;
  skipped: boolean;
  descriptor?: Record<string, unknown>;
}

export interface UploadAtlasProgress {
  completed: number;
  total: number;
  uploaded: number;
  skipped: number;
  bytesCompleted: number;
  bytesTotal: number;
  hash: string;
}

export interface UploadAtlasOptions extends UploadBlobOptions {
  /** Upload whole `.atlas` blob (`whole-file`) or 64 KiB Hashtree chunks + file nodes (`hashtree-chunks`). Defaults to `whole-file`. */
  mode?: BlossomUploadMode;
  /** Optional existing Hashtree SQLite index to reuse in `hashtree-chunks` mode. */
  indexPath?: string;
  /** Chunk size when building a temporary index in `hashtree-chunks` mode. Defaults to 64 KiB. */
  chunkBytes?: number;
  /** Concurrent blob uploads in `hashtree-chunks` mode (1..32). Defaults to 4. */
  concurrency?: number;
  /** Progress callback invoked after each blob completes. */
  progress?: (update: UploadAtlasProgress) => void;
}

export interface UploadAtlasResult {
  mode: BlossomUploadMode;
  serverUrl: string;
  atlasPath: string;
  bytes: number;
  /** Whole-file SHA-256 of the `.atlas` archive. */
  fileHash: string;
  /** Hashtree Merkle root (set in `hashtree-chunks` mode). */
  root?: string;
  /** Hashtree chunk size in bytes (set in `hashtree-chunks` mode). */
  chunkBytes?: number;
  /** Primary blob URL (`<server>/<fileHash>` in whole-file mode, `<server>/<root>` in chunk mode). */
  url: string;
  blobsTotal: number;
  blobsUploaded: number;
  blobsSkipped: number;
  bytesUploaded: number;
  bytesSkipped: number;
}

const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_CONCURRENCY = 4;

function combinedSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readErrorReason(response: Response): Promise<string> {
  const headerReason = response.headers.get('x-reason')?.trim();
  if (headerReason) return headerReason;
  try {
    const text = (await response.text()).trim();
    return text.slice(0, 512) || response.statusText || 'Unknown error';
  } catch {
    return response.statusText || 'Unknown error';
  }
}

async function checkBlobExists(
  blobUrl: string,
  hash: string,
  expectedSize: number,
  options: UploadBlobOptions,
  timeoutMs: number,
): Promise<boolean> {
  if (options.skipHeadCheck) return false;
  options.signal?.throwIfAborted();

  const sendHead = async (withSecretFallback: boolean): Promise<Response> => {
    const headers = new Headers();
    if (options.getHeaders) {
      const extra = await options.getHeaders(blobUrl, 'HEAD', hash);
      options.signal?.throwIfAborted();
      if (extra) {
        new Headers(extra).forEach((value, key) => headers.set(key, value));
      }
    }
    if (withSecretFallback && options.secret && !headers.has('authorization')) {
      headers.set(
        'Authorization',
        createBlossomAuthHeader('get', options.secret, {
          hashes: [hash],
          expirationSeconds: options.expirationSeconds,
          content: options.authContent ?? `Check ${hash}`,
        }),
      );
    }
    return fetch(blobUrl, {
      method: 'HEAD',
      headers,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: combinedSignal(options.signal, timeoutMs),
    });
  };

  let res = await sendHead(false);
  await res.body?.cancel().catch(() => {});
  if (res.status === 401 && options.secret) {
    res = await sendHead(true);
    await res.body?.cancel().catch(() => {});
  }

  if (res.status === 200 || res.status === 204) {
    const rawLen = res.headers.get('content-length');
    if (rawLen === null) return true;
    const len = Number(rawLen);
    return Number.isSafeInteger(len) && len === expectedSize;
  }
  return false;
}

async function putUploadPayload(
  normalizedServer: string,
  hash: string,
  size: number,
  body: Uint8Array | Blob,
  options: UploadBlobOptions,
  timeoutMs: number,
): Promise<BlossomUploadBlobResult> {
  const blobUrl = `${normalizedServer}/${hash}`;
  const uploadUrl = `${normalizedServer}/upload`;

  const headers = new Headers();
  if (options.getHeaders) {
    const extra = await options.getHeaders(uploadUrl, 'PUT', hash);
    options.signal?.throwIfAborted();
    if (extra) {
      new Headers(extra).forEach((value, key) => headers.set(key, value));
    }
  }
  if (options.secret && !headers.has('authorization')) {
    headers.set(
      'Authorization',
      createBlossomAuthHeader('upload', options.secret, {
        hashes: [hash],
        expirationSeconds: options.expirationSeconds,
        content: options.authContent ?? `Upload ${hash}`,
      }),
    );
  }
  if (!headers.has('content-type')) {
    headers.set('Content-Type', options.contentType ?? 'application/octet-stream');
  }
  headers.set('X-SHA-256', hash);
  headers.set('Content-Length', String(size));

  const payload: BodyInit =
    body instanceof Blob ? body : (body as Uint8Array<ArrayBuffer>);

  const response = await fetch(uploadUrl, {
    method: 'PUT',
    headers,
    body: payload,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: combinedSignal(options.signal, timeoutMs),
  });

  if (!response.ok) {
    const reason = await readErrorReason(response);
    throw new Error(`Blossom upload failed (HTTP ${response.status}): ${reason}`);
  }

  let descriptor: Record<string, unknown> | undefined;
  let returnedUrl = blobUrl;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const text = await response.text();
    if (text.trim()) {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        if (
          parsed.sha256 !== undefined &&
          (typeof parsed.sha256 !== 'string' || parsed.sha256.toLowerCase() !== hash)
        ) {
          throw new Error(
            `Blossom server returned mismatched sha256: expected ${hash}, got ${String(parsed.sha256)}`,
          );
        }
        descriptor = parsed;
        if (typeof parsed.url === 'string') {
          try {
            const u = new URL(parsed.url);
            if (
              !u.username &&
              !u.password &&
              !u.hash &&
              (u.protocol === 'https:' ||
                (u.protocol === 'http:' && isLoopbackBlossomHost(u.hostname)))
            ) {
              returnedUrl = parsed.url;
            }
          } catch {
            // Keep canonical blobUrl if descriptor url is malformed.
          }
        }
      }
    }
  } else {
    await response.body?.cancel().catch(() => {});
  }

  return {
    hash,
    url: returnedUrl,
    size,
    uploaded: true,
    skipped: false,
    ...(descriptor ? { descriptor } : {}),
  };
}

/**
 * Upload a single content-addressed blob to a Blossom server via BUD-02:
 * checks `HEAD /<sha256>` to skip already-stored blobs, then `PUT /upload`
 * with optional BUD-02 kind-24242 `Authorization` header.
 */
export async function uploadBlobToBlossom(
  serverUrl: string,
  bytes: Uint8Array,
  options: UploadBlobOptions = {},
): Promise<BlossomUploadBlobResult> {
  const normalizedServer = normalizeBlossomUrl(serverUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error('Invalid Blossom upload timeout');

  const hash = createHash('sha256').update(bytes).digest('hex');
  const blobUrl = `${normalizedServer}/${hash}`;

  if (await checkBlobExists(blobUrl, hash, bytes.length, options, timeoutMs)) {
    return {
      hash,
      url: blobUrl,
      size: bytes.length,
      uploaded: false,
      skipped: true,
    };
  }

  return putUploadPayload(normalizedServer, hash, bytes.length, bytes, options, timeoutMs);
}

async function streamFileSha256(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hasher = createHash('sha256');
  const reader = Bun.file(filePath).stream().getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      hasher.update(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return hasher.digest('hex');
}

/**
 * Push a `.atlas` archive to a Blossom server via BUD-02.
 * - `mode: 'whole-file'` (default): hashes & streams the single `.atlas` file (for Mode A Range reads).
 * - `mode: 'hashtree-chunks'`: uploads every 64 KiB leaf chunk and intermediate/root Hashtree node
 *   (uploading the Merkle root strictly last so the tree becomes visible atomically).
 */
export async function uploadAtlasToBlossom(
  atlasPath: string,
  serverUrl: string,
  options: UploadAtlasOptions = {},
): Promise<UploadAtlasResult> {
  const normalizedServer = normalizeBlossomUrl(serverUrl);
  const mode: BlossomUploadMode = options.mode ?? 'whole-file';
  if (mode !== 'whole-file' && mode !== 'hashtree-chunks')
    throw new Error(`Invalid Blossom upload mode: ${String(mode)}`);

  const timeoutMs = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error('Invalid Blossom upload timeout');

  const fileStat = await stat(atlasPath);
  const bytes = Number(fileStat.size);
  if (!fileStat.isFile() || !Number.isSafeInteger(bytes) || bytes <= 0)
    throw new Error(`Invalid Atlas file: ${atlasPath}`);

  if (mode === 'whole-file') {
    const fileHash = await streamFileSha256(atlasPath, options.signal);
    const blobUrl = `${normalizedServer}/${fileHash}`;
    const exists = await checkBlobExists(blobUrl, fileHash, bytes, options, timeoutMs);
    if (exists) {
      options.progress?.({
        completed: 1,
        total: 1,
        uploaded: 0,
        skipped: 1,
        bytesCompleted: bytes,
        bytesTotal: bytes,
        hash: fileHash,
      });
      return {
        mode,
        serverUrl: normalizedServer,
        atlasPath,
        bytes,
        fileHash,
        url: blobUrl,
        blobsTotal: 1,
        blobsUploaded: 0,
        blobsSkipped: 1,
        bytesUploaded: 0,
        bytesSkipped: bytes,
      };
    }

    const res = await putUploadPayload(
      normalizedServer,
      fileHash,
      bytes,
      Bun.file(atlasPath),
      options,
      timeoutMs,
    );
    options.progress?.({
      completed: 1,
      total: 1,
      uploaded: 1,
      skipped: 0,
      bytesCompleted: bytes,
      bytesTotal: bytes,
      hash: fileHash,
    });
    return {
      mode,
      serverUrl: normalizedServer,
      atlasPath,
      bytes,
      fileHash,
      url: res.url,
      blobsTotal: 1,
      blobsUploaded: 1,
      blobsSkipped: 0,
      bytesUploaded: bytes,
      bytesSkipped: 0,
    };
  }

  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
    throw new Error('Blossom upload concurrency must be an integer between 1 and 32');

  let tempDir: string | undefined;
  let indexed: IndexedTree | undefined;
  try {
    let indexPath = options.indexPath;
    if (!indexPath) {
      tempDir = await mkdtemp(join(tmpdir(), 'atlas-blossom-push-'));
      indexPath = join(tempDir, 'hashtree.sqlite');
      await buildTreeIndex(atlasPath, indexPath, {
        chunkBytes: options.chunkBytes,
        signal: options.signal,
      });
    }
    indexed = IndexedTree.open(indexPath);
    if (options.indexPath && resolve(indexed.info.path) !== resolve(atlasPath))
      throw new Error(
        `Hashtree index ${indexPath} was built for ${indexed.info.path}, not ${atlasPath}`,
      );
    await indexed.assertUnchanged();
    if (!HASH.test(indexed.info.fileHash))
      throw new Error('Invalid Hashtree index fileHash');

    const rows = indexed.db
      .prepare<{ hash: string; length: number; isNode: number }, []>(
        'SELECT hash, length, CASE WHEN data IS NULL THEN 0 ELSE 1 END AS isNode FROM blobs ORDER BY isNode ASC, start ASC',
      )
      .all();

    const rootRow = rows.find((r) => r.hash === indexed!.info.root);
    const nonRootRows = rows.filter((r) => r.hash !== indexed!.info.root);
    const total = rows.length;
    const bytesTotal = rows.reduce((sum, r) => sum + r.length, 0);

    let completed = 0;
    let blobsUploaded = 0;
    let blobsSkipped = 0;
    let bytesUploaded = 0;
    let bytesSkipped = 0;
    let bytesCompleted = 0;

    const batchAbort = new AbortController();
    const uploadSignal = options.signal
      ? AbortSignal.any([options.signal, batchAbort.signal])
      : batchAbort.signal;

    const blobOptions: UploadBlobOptions = {
      secret: options.secret,
      getHeaders: options.getHeaders,
      contentType: options.contentType,
      expirationSeconds: options.expirationSeconds,
      authContent: options.authContent,
      skipHeadCheck: options.skipHeadCheck,
      timeoutMs,
      signal: uploadSignal,
    };

    const uploadRow = async (row: { hash: string; length: number }) => {
      uploadSignal.throwIfAborted();
      const payload = await indexed!.get(row.hash);
      if (!payload) throw new Error(`Missing indexed blob ${row.hash}`);
      const res = await uploadBlobToBlossom(normalizedServer, payload, blobOptions);
      completed++;
      bytesCompleted += payload.length;
      if (res.skipped) {
        blobsSkipped++;
        bytesSkipped += payload.length;
      } else {
        blobsUploaded++;
        bytesUploaded += payload.length;
      }
      options.progress?.({
        completed,
        total,
        uploaded: blobsUploaded,
        skipped: blobsSkipped,
        bytesCompleted,
        bytesTotal,
        hash: row.hash,
      });
      return res;
    };

    if (nonRootRows.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(concurrency, nonRootRows.length);
      let firstError: unknown;
      let hasError = false;
      const workers = Array.from({ length: workerCount }, async () => {
        while (!hasError) {
          const idx = cursor++;
          if (idx >= nonRootRows.length) break;
          try {
            await uploadRow(nonRootRows[idx]!);
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
              if (!batchAbort.signal.aborted) batchAbort.abort(error);
            }
            return;
          }
        }
      });
      await Promise.all(workers);
      if (hasError) {
        options.signal?.throwIfAborted();
        throw firstError;
      }
    }

    let rootUrl = `${normalizedServer}/${indexed.info.root}`;
    if (rootRow) {
      const rootRes = await uploadRow(rootRow);
      rootUrl = rootRes.url;
    }

    return {
      mode,
      serverUrl: normalizedServer,
      atlasPath,
      bytes: indexed.info.bytes,
      fileHash: indexed.info.fileHash,
      root: indexed.info.root,
      chunkBytes: indexed.info.chunkBytes,
      url: rootUrl,
      blobsTotal: total,
      blobsUploaded,
      blobsSkipped,
      bytesUploaded,
      bytesSkipped,
    };
  } finally {
    indexed?.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}
