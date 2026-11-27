import { describe, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { encodePackage } from "../packages/format/src/writer";
import { AtlasReader } from "../packages/format/src/reader";
import { HttpSource, type AuthHeadersProvider } from "../packages/format/src/http-source";
import { parseCatalog, parseTreeOffer, type MapOffer } from "../packages/format/src/catalog";
import type { Manifest } from "../packages/format/src/index";
import { buildTreeIndex, IndexedTree } from "../packages/hashtree/src/build";
import { HashtreeSource, parseTree, type TreeOffer } from "../packages/hashtree/src/source";
import {
  BLOSSOM_AUTH_KIND,
  BlossomRangeSource,
  BlossomRangeUnavailableError,
  createBlossomAuthHeader,
  createBlossomAuthProvider,
  normalizeBlossomUrl,
  openBestBlossomSource,
} from "../packages/hashtree/src/blossom";
import {
  uploadAtlasToBlossom,
  uploadBlobToBlossom,
} from "../packages/hashtree/src/blossom-upload";
import { RemoteOperations } from "../packages/operations/src/index";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeBlossomAuthHeader(header: string | null): Event {
  if (!header || !header.startsWith("Nostr ")) {
    throw new Error("Missing Nostr authorization header");
  }
  const raw = Buffer.from(header.slice("Nostr ".length), "base64").toString("utf8");
  return JSON.parse(raw) as Event;
}

async function createAtlasFixture() {
  const dir = await mkdtemp(join(tmpdir(), "atlas-blossom-test-"));
  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: "Blossom Fixture",
    source: { url: "fixture", sha256: "1".repeat(64), attribution: "Test" },
    bounds: [16.0, 48.0, 16.5, 48.5],
    minZoom: 9,
    maxZoom: 9,
    features: 4,
    peaks: 3,
    places: [],
    tileLayers: ["land"],
    capabilities: ["vector-rendering", "peak-query"],
    limitations: [],
  };
  const peaks = [
    { id: "p1", name: "Kahlenberg", coordinates: [16.333, 48.276], elevation: 484 },
    { id: "p2", name: "Schneeberg", coordinates: [15.804, 47.767], elevation: 2076 },
    { id: "p3", name: "Unknown Peak", coordinates: [16.2, 48.1], elevation: null },
  ];
  // Include ~180 KiB payload so the .atlas spans multiple 64 KiB Hashtree leaf chunks.
  const padding = randomBytes(180_000);
  const atlasBytes = await encodePackage(
    manifest,
    [
      {
        key: "query/peaks",
        bytes: new TextEncoder().encode(JSON.stringify(peaks)),
        features: 3,
      },
      {
        key: "tile/land/9/279/177",
        bytes: padding,
        z: 9,
        x: 279,
        y: 177,
        features: 1,
      },
    ],
    { compressIndex: true },
  );
  const atlasPath = join(dir, "fixture.atlas");
  await Bun.write(atlasPath, atlasBytes);
  const indexPath = join(dir, "fixture.sqlite");
  const info = await buildTreeIndex(atlasPath, indexPath);
  const indexed = IndexedTree.open(indexPath);

  const opened = await new AtlasReader({
    read: async (start, end) => atlasBytes.slice(start, end),
  }).open();
  const fullManifest = opened.index.manifest;
  const peaksBlock = opened.blockDescriptor("query/peaks")!;
  opened.dispose();

  return {
    dir,
    atlasPath,
    indexPath,
    atlasBytes,
    info,
    indexed,
    manifest: fullManifest,
    peaksBlock,
    async close() {
      indexed.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("Pillar 1: Blossom URL normalization, TreeOffer, and BUD-01/BUD-02 auth", () => {
  test("normalizeBlossomUrl enforces loopback-only http and https elsewhere without credentials/hash/query", () => {
    expect(normalizeBlossomUrl("http://127.0.0.1:24242/")).toBe("http://127.0.0.1:24242");
    expect(normalizeBlossomUrl("http://localhost:24242/blossom///")).toBe(
      "http://localhost:24242/blossom",
    );
    expect(normalizeBlossomUrl("http://[::1]:24242/")).toBe("http://[::1]:24242");
    expect(normalizeBlossomUrl("https://blossom.primal.net/")).toBe(
      "https://blossom.primal.net",
    );
    expect(normalizeBlossomUrl("https://cdn.example.org/blobs/")).toBe(
      "https://cdn.example.org/blobs",
    );

    for (const bad of [
      "",
      "not-a-url",
      "http://blossom.example",
      "http://192.168.1.50:24242",
      "http://10.0.0.1:24242",
      "http://127.0.0.2:24242",
      "http://localhost.evil.com",
      "https://user:pass@blossom.example",
      "https://user@blossom.example",
      "https://blossom.example/#secret",
      "https://blossom.example/?token=1",
      "ws://127.0.0.1:24242",
      "file:///tmp/blob",
    ]) {
      expect(() => normalizeBlossomUrl(bad)).toThrow();
    }
  });

  test("TreeOffer in offer.ts and catalog.ts supports optional fileHash & blossom while remaining backwards compatible", async () => {
    const f = await createAtlasFixture();
    try {
      const legacy: TreeOffer = {
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: ["https://host.example/hashtree/"],
      };
      const parsedLegacyOffer = parseTree(legacy, legacy.bytes);
      const parsedLegacyCatalog = parseTreeOffer(legacy, legacy.bytes);
      expect(parsedLegacyOffer).toEqual({
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: ["https://host.example/hashtree"],
      });
      expect(parsedLegacyCatalog).toEqual(parsedLegacyOffer);
      expect("fileHash" in parsedLegacyOffer).toBe(false);
      expect("blossom" in parsedLegacyOffer).toBe(false);

      const withBlossom: TreeOffer = {
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: [],
        fileHash: f.info.fileHash,
        blossom: [
          "http://127.0.0.1:24242/",
          "https://blossom.example/",
          "http://127.0.0.1:24242",
        ],
      };
      expect(parseTree(withBlossom, withBlossom.bytes)).toEqual({
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: [],
        fileHash: f.info.fileHash,
        blossom: ["http://127.0.0.1:24242", "https://blossom.example"],
      });

      const catalogOffer: MapOffer = {
        id: "blossom-map",
        url: `htree://${f.info.root}`,
        bytes: f.info.bytes,
        manifest: f.manifest,
        hashtree: withBlossom,
      };
      const [parsedMap] = parseCatalog({ maps: [catalogOffer] }, "https://unused.example");
      expect(parsedMap?.hashtree?.fileHash).toBe(f.info.fileHash);
      expect(parsedMap?.hashtree?.blossom).toEqual([
        "http://127.0.0.1:24242",
        "https://blossom.example",
      ]);

      // Invalid fileHash / blossom rejected in both validators.
      expect(() => parseTree({ ...withBlossom, fileHash: "not-hex" }, withBlossom.bytes)).toThrow();
      expect(() =>
        parseTreeOffer({ ...withBlossom, fileHash: "A".repeat(64) }, withBlossom.bytes),
      ).toThrow();
      expect(() =>
        parseTree({ ...withBlossom, blossom: ["http://remote.example"] }, withBlossom.bytes),
      ).toThrow();
      expect(() =>
        parseTreeOffer(
          {
            ...withBlossom,
            blossom: Array.from({ length: 9 }, (_, i) => `https://b${i}.example`),
          },
          withBlossom.bytes,
        ),
      ).toThrow();
    } finally {
      await f.close();
    }
  });

  test("createBlossomAuthHeader signs verifiable kind-24242 BUD-01/BUD-02 events and createBlossomAuthProvider scopes origins", () => {
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const hash = "a".repeat(64);
    const now = 1_700_000_000;

    const header = createBlossomAuthHeader("upload", secret, {
      hashes: [hash],
      expirationSeconds: 120,
      content: "Upload test map",
      now,
    });
    const event = decodeBlossomAuthHeader(header);
    expect(event.kind).toBe(BLOSSOM_AUTH_KIND);
    expect(event.pubkey).toBe(pubkey);
    expect(event.created_at).toBe(now);
    expect(event.content).toBe("Upload test map");
    expect(event.tags).toEqual([
      ["t", "upload"],
      ["expiration", String(now + 120)],
      ["x", hash],
    ]);
    expect(verifyEvent(event)).toBe(true);

    const provider = createBlossomAuthProvider(secret, {
      allowedServers: ["http://127.0.0.1:24242/"],
    });
    const allowedHeaders = provider(
      `http://127.0.0.1:24242/${hash}`,
      "GET",
      hash,
    ) as Record<string, string>;
    expect(allowedHeaders).toBeDefined();
    const getEvent = decodeBlossomAuthHeader(allowedHeaders.Authorization ?? null);
    expect(verifyEvent(getEvent)).toBe(true);
    expect(getEvent.tags.find((t) => t[0] === "t")?.[1]).toBe("get");
    expect(getEvent.tags.find((t) => t[0] === "x")?.[1]).toBe(hash);

    // Must never leak to unrelated origins.
    expect(provider(`https://evil.example/${hash}`, "GET", hash)).toBeUndefined();
    expect(provider(`http://localhost:24242/${hash}`, "GET", hash)).toBeUndefined();
  });
});

describe("Pillar 1: Mode A BlossomRangeSource & Mode B HashtreeSource fallback", () => {
  test("Mode A serves whole-file HTTP 206 Ranges with coalescing, AtlasReader SHA-256 verification, and zero remote calls", async () => {
    const f = await createAtlasFixture();
    let localRangeHits = 0;
    let remoteHits = 0;
    let corruptPeaksBlock = false;

    const localBlossom = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname.slice(1);
        if (path !== f.info.fileHash) return new Response(null, { status: 404 });
        const range = req.headers.get("range");
        const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
        if (!m) return new Response(null, { status: 400 });
        localRangeHits++;
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = f.atlasBytes.slice(start, end + 1);
        if (corruptPeaksBlock) {
          const peaksStart = 32 + f.peaksBlock.offset;
          const peaksEnd = peaksStart + f.peaksBlock.length;
          if (start < peaksEnd && end + 1 > peaksStart) {
            const flipAt = Math.max(0, peaksStart - start);
            slice[flipAt]! ^= 0xff;
          }
        }
        // Intentionally omit ETag to confirm immutable Blossom blobs do not require one.
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${f.atlasBytes.length}`,
            "Content-Length": String(slice.length),
          },
        });
      },
    });
    const remoteHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        remoteHits++;
        const blob = await f.indexed.get(new URL(req.url).pathname.slice(1));
        return blob ? new Response(new Uint8Array(blob)) : new Response(null, { status: 404 });
      },
    });

    try {
      const offer: MapOffer = {
        id: "mode-a",
        url: `htree://${f.info.root}`,
        bytes: f.info.bytes,
        manifest: f.manifest,
        hashtree: {
          version: 1,
          root: f.info.root,
          bytes: f.info.bytes,
          chunkBytes: f.info.chunkBytes,
          fileHash: f.info.fileHash,
          providers: [remoteHttp.url.href.slice(0, -1)],
        },
      };

      const opened = await openBestBlossomSource(offer, {
        localBlossomUrls: [localBlossom.url.href],
        coalesceWindowMs: 4,
      });
      expect(opened.mode).toBe("blossom-range");
      expect(opened.transport).toBe("local-blossom");
      expect(opened.source).toBeInstanceOf(BlossomRangeSource);
      expect(opened.source.verifiedReads).toBe(false);

      const reader = await new AtlasReader(opened.source).open();
      try {
        const peakRes = await reader.highestPeak();
        expect(peakRes.peak?.name).toBe("Schneeberg");
        expect(peakRes.peak?.elevation).toBe(2076);
        const tileBytes = await reader.block("tile/land/9/279/177");
        expect(tileBytes.length).toBe(180_000);
        expect(remoteHits).toBe(0);
        expect(localRangeHits).toBeGreaterThan(0);

        // Coalescing check: two adjacent reads merge into 1 HTTP 206 request.
        const hitsBefore = localRangeHits;
        const [partA, partB] = await Promise.all([
          opened.source.read(0, 64),
          opened.source.read(64, 128),
        ]);
        expect(partA).toEqual(f.atlasBytes.slice(0, 64));
        expect(partB).toEqual(f.atlasBytes.slice(64, 128));
        expect(localRangeHits - hitsBefore).toBe(1);
      } finally {
        reader.dispose();
      }

      // Corruption check: AtlasReader enforces per-block SHA-256 because verifiedReads === false!
      corruptPeaksBlock = true;
      const corruptReader = await new AtlasReader(
        new BlossomRangeSource(localBlossom.url.href, f.info.fileHash, {
          expectedBytes: f.info.bytes,
        }),
      ).open();
      try {
        await expect(corruptReader.highestPeak()).rejects.toThrow("Integrity check failed");
      } finally {
        corruptReader.dispose();
      }
    } finally {
      localBlossom.stop(true);
      remoteHttp.stop(true);
      await f.close();
    }
  });

  test("Mode B fallback activates seamlessly when Blossom returns 200 (no Range) or 404 for fileHash", async () => {
    const f = await createAtlasFixture();
    let mode: "200-no-range" | "404-filehash" = "200-no-range";
    let localChunkHits = 0;
    let remoteHits = 0;

    const localBlossom = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const hash = new URL(req.url).pathname.slice(1);
        if (hash === f.info.fileHash) {
          if (mode === "200-no-range") {
            // Ignores Range header and responds 200 OK instead of 206.
            return new Response(new Uint8Array(f.atlasBytes), { status: 200 });
          }
          return new Response(null, { status: 404 });
        }
        const chunk = await f.indexed.get(hash);
        if (!chunk) return new Response(null, { status: 404 });
        localChunkHits++;
        return new Response(new Uint8Array(chunk));
      },
    });
    const remoteHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        remoteHits++;
        const chunk = await f.indexed.get(new URL(req.url).pathname.slice(1));
        return chunk ? new Response(new Uint8Array(chunk)) : new Response(null, { status: 404 });
      },
    });

    try {
      const offer: MapOffer = {
        id: "mode-b",
        url: `htree://${f.info.root}`,
        bytes: f.info.bytes,
        manifest: f.manifest,
        hashtree: {
          version: 1,
          root: f.info.root,
          bytes: f.info.bytes,
          chunkBytes: f.info.chunkBytes,
          fileHash: f.info.fileHash,
          providers: [remoteHttp.url.href.slice(0, -1)],
        },
      };

      // Verify typed BlossomRangeUnavailableError on 200 OK directly.
      const directRange = new BlossomRangeSource(localBlossom.url.href, f.info.fileHash, {
        expectedBytes: f.info.bytes,
      });
      await expect(directRange.probe()).rejects.toMatchObject({
        name: "BlossomRangeUnavailableError",
        reason: "range-not-supported",
        status: 200,
      });

      // openBestBlossomSource falls back from 200 -> Mode B local Blossom chunks!
      const fallback200 = await openBestBlossomSource(offer, {
        localBlossomUrls: [localBlossom.url.href],
      });
      expect(fallback200.mode).toBe("hashtree");
      expect(fallback200.source).toBeInstanceOf(HashtreeSource);
      const reader200 = await new AtlasReader(fallback200.source).open();
      try {
        expect((await reader200.highestPeak()).peak?.name).toBe("Schneeberg");
        expect((fallback200.source as HashtreeSource).activeTransport).toBe("local-blossom");
        expect(localChunkHits).toBeGreaterThan(0);
        expect(remoteHits).toBe(0);
      } finally {
        reader200.dispose();
      }

      // Now test 404 on fileHash -> directRange throws not-found, openBestBlossomSource falls back to Mode B chunks!
      mode = "404-filehash";
      localChunkHits = 0;
      await expect(directRange.probe()).rejects.toBeInstanceOf(BlossomRangeUnavailableError);
      await expect(directRange.probe()).rejects.toMatchObject({
        reason: "not-found",
        status: 404,
      });

      const fallback404 = await openBestBlossomSource(offer, {
        localBlossomUrls: [localBlossom.url.href],
      });
      expect(fallback404.mode).toBe("hashtree");
      const reader404 = await new AtlasReader(fallback404.source).open();
      try {
        expect((await reader404.highestPeak()).peak?.name).toBe("Schneeberg");
        expect((fallback404.source as HashtreeSource).activeTransport).toBe("local-blossom");
        expect(localChunkHits).toBeGreaterThan(0);
        expect(remoteHits).toBe(0);
      } finally {
        reader404.dispose();
      }
    } finally {
      localBlossom.stop(true);
      remoteHttp.stop(true);
      await f.close();
    }
  });

  test("HashtreeSource prioritizes local Blossom over remote HTTP/FIPS, verifies SHA-256, backs off corrupt local Blossom, and recovers", async () => {
    const f = await createAtlasFixture();
    let corruptLocal = true;
    let localHits = 0;
    let remoteHits = 0;
    let fipsHits = 0;

    const localBlossom = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        localHits++;
        const hash = new URL(req.url).pathname.slice(1);
        const blob = await f.indexed.get(hash);
        if (!blob) return new Response(null, { status: 404 });
        const out = new Uint8Array(blob);
        if (corruptLocal) out[0]! ^= 0xff;
        return new Response(out);
      },
    });
    const remoteHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        remoteHits++;
        const blob = await f.indexed.get(new URL(req.url).pathname.slice(1));
        return blob ? new Response(new Uint8Array(blob)) : new Response(null, { status: 404 });
      },
    });

    let fakeNow = 50_000;
    try {
      const tree: TreeOffer = {
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: [remoteHttp.url.href.slice(0, -1)],
      };

      const source = new HashtreeSource(`htree://${tree.root}`, tree, undefined, {
        localBlossomUrls: [localBlossom.url.href],
        providerBackoffMs: 1000,
        providerMaxBackoffMs: 8000,
        now: () => fakeNow,
        readConcurrency: 1,
      });

      // 1. Corrupt local Blossom fails SHA-256 on root blob, backs off, and fails over cleanly to remote HTTP.
      expect(await source.read(0, 64)).toEqual(f.atlasBytes.slice(0, 64));
      expect(source.activeTransport).toBe("http");
      expect(source.failovers).toBe(1);
      expect(localHits).toBe(1); // Entered backoff after 1st corrupt blob; leaf chunk skipped it!
      expect(remoteHits).toBe(2); // Root + leaf 0 served by remote HTTP.

      // 2. While local Blossom is in backoff, chunk 1 goes directly to remote HTTP (zero local hits).
      fakeNow += 500;
      expect(await source.read(65536, 65600)).toEqual(f.atlasBytes.slice(65536, 65600));
      expect(localHits).toBe(1);
      expect(remoteHits).toBe(3);

      // 3. Local Blossom recovers & backoff expires -> chunk 2 served by local Blossom, zero remote hits!
      corruptLocal = false;
      fakeNow += 600;
      const remoteBefore = remoteHits;
      expect(await source.read(2 * 65536, 2 * 65536 + 64)).toEqual(
        f.atlasBytes.slice(2 * 65536, 2 * 65536 + 64),
      );
      expect(source.activeTransport).toBe("local-blossom");
      expect(localHits).toBe(2);
      expect(remoteHits).toBe(remoteBefore);

      // 4. Local Blossom also takes precedence over FIPS when healthy, and falls back to FIPS if local fails.
      const fipsTree: TreeOffer = {
        ...tree,
        providers: [],
        fips: [{ peerId: "02" + "b".repeat(64), seedUrls: ["wss://seed.example/fips"] }],
      };
      const localVsFips = new HashtreeSource(`htree://${fipsTree.root}`, fipsTree, undefined, {
        localBlossomUrls: [localBlossom.url.href],
        fetchFipsBlob: async (hash) => {
          fipsHits++;
          return f.indexed.get(hash);
        },
      });
      expect(await localVsFips.read(0, 32)).toEqual(f.atlasBytes.slice(0, 32));
      expect(localVsFips.activeTransport).toBe("local-blossom");
      expect(fipsHits).toBe(0);

      // Corrupt local -> seamlessly falls back to FIPS!
      corruptLocal = true;
      localVsFips.clear();
      expect(await localVsFips.read(65536, 65600)).toEqual(f.atlasBytes.slice(65536, 65600));
      expect(localVsFips.activeTransport).toBe("fips");
      expect(fipsHits).toBeGreaterThan(0);

      // 5. Advertised remote `tree.blossom` sets activeTransport = 'blossom'.
      corruptLocal = false;
      const advertisedBlossomTree: TreeOffer = {
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: [],
        blossom: [localBlossom.url.href],
      };
      const advSource = new HashtreeSource(
        `htree://${advertisedBlossomTree.root}`,
        advertisedBlossomTree,
      );
      expect(await advSource.read(0, 32)).toEqual(f.atlasBytes.slice(0, 32));
      expect(advSource.activeTransport).toBe("blossom");
    } finally {
      localBlossom.stop(true);
      remoteHttp.stop(true);
      await f.close();
    }
  });
});

describe("Pillar 1: Shared AuthHeadersProvider across HttpSource, HashtreeSource, BlossomRangeSource, and RemoteOperations", () => {
  test("getHeaders injects scoped auth headers without leaking to unrelated origins or across redirects", async () => {
    const f = await createAtlasFixture();
    const seenAuthOnPrivate: Array<string | null> = [];
    const seenAuthOnPublic: Array<string | null> = [];
    const seenCacheModes: Array<RequestCache | undefined> = [];

    const privateServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization");
        seenAuthOnPrivate.push(auth);
        if (url.pathname === "/redirect.atlas") {
          return Response.redirect(`${publicServer.url.href}leaked`, 302);
        }
        if (auth !== "Bearer private-secret") {
          return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
        }
        if (url.pathname === "/map.atlas") {
          const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
          if (!m) return new Response(null, { status: 400 });
          const s = Number(m[1]);
          const e = Number(m[2]);
          return new Response(f.atlasBytes.slice(s, e + 1), {
            status: 206,
            headers: {
              ETag: '"priv-v1"',
              "Content-Range": `bytes ${s}-${e}/${f.atlasBytes.length}`,
            },
          });
        }
        if (url.pathname === "/api/peak") {
          expect(req.headers.get("content-type")).toBe("application/json");
          return new Response(
            JSON.stringify({
              result: {
                peak: null,
                known: 0,
                unknown: 0,
                snapshot: f.manifest.snapshot,
                scope: "test",
              },
              execution: {
                side: "server",
                operation: "peak",
                computeMs: 1,
                sourceBytes: 0,
                responseBytes: 0,
              },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "X-Atlas-Snapshot": f.manifest.snapshot,
              },
            },
          );
        }
        const blob = await f.indexed.get(url.pathname.slice(1));
        return blob ? new Response(new Uint8Array(blob)) : new Response(null, { status: 404 });
      },
    });

    const publicServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seenAuthOnPublic.push(req.headers.get("authorization"));
        const hash = new URL(req.url).pathname.slice(1);
        const blob = await f.indexed.get(hash);
        return blob ? new Response(new Uint8Array(blob)) : new Response(null, { status: 404 });
      },
    });

    const privateOrigin = privateServer.url.origin;
    const scopedHeaders: AuthHeadersProvider = async (url, _method) => {
      if (new URL(url).origin === privateOrigin) {
        return { Authorization: "Bearer private-secret" };
      }
      return undefined;
    };

    const origFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      seenCacheModes.push(init?.cache);
      return origFetch(input, init);
    }) as typeof fetch);

    try {
      // 1. HttpSource sends auth headers to private origin and refuses redirects!
      const httpSource = new HttpSource(`${privateOrigin}/map.atlas`, undefined, {
        coalesceWindowMs: 0,
        getHeaders: scopedHeaders,
      });
      expect(await httpSource.read(0, 32)).toEqual(f.atlasBytes.slice(0, 32));
      expect(seenAuthOnPrivate.at(-1)).toBe("Bearer private-secret");

      const redirectSource = new HttpSource(`${privateOrigin}/redirect.atlas`, undefined, {
        coalesceWindowMs: 0,
        getHeaders: scopedHeaders,
      });
      await expect(redirectSource.read(0, 32)).rejects.toThrow();
      expect(seenAuthOnPublic).toEqual([]);

      // 2. HashtreeSource: public server gets NO auth header (and force-cache); private gets Bearer (and no-store)!
      seenCacheModes.length = 0;
      const publicThenPrivate: TreeOffer = {
        version: 1,
        root: f.info.root,
        bytes: f.info.bytes,
        chunkBytes: f.info.chunkBytes,
        providers: [publicServer.url.href.slice(0, -1), privateOrigin],
      };
      const htPublic = new HashtreeSource(
        `htree://${f.info.root}`,
        publicThenPrivate,
        undefined,
        { getHeaders: scopedHeaders },
      );
      expect(await htPublic.read(0, 32)).toEqual(f.atlasBytes.slice(0, 32));
      expect(seenAuthOnPublic.every((h) => h === null)).toBe(true);
      expect(seenCacheModes.every((m) => m === "force-cache")).toBe(true);

      seenCacheModes.length = 0;
      const htPrivate = new HashtreeSource(
        `htree://${f.info.root}`,
        { ...publicThenPrivate, providers: [privateOrigin] },
        undefined,
        { getHeaders: scopedHeaders },
      );
      expect(await htPrivate.read(0, 32)).toEqual(f.atlasBytes.slice(0, 32));
      expect(seenCacheModes.every((m) => m === "no-store")).toBe(true);

      // 3. RemoteOperations attaches auth headers cleanly via options object.
      const remote = new RemoteOperations(`${privateOrigin}/api`, f.manifest.snapshot, {
        getHeaders: scopedHeaders,
      });
      const res = await remote.call("peak", {});
      expect(res.result.snapshot).toBe(f.manifest.snapshot);

      // 4. BlossomRangeSource with createBlossomAuthProvider: 401 without auth, 206 with valid kind-24242 auth.
      const blossomSecret = generateSecretKey();
      const blossomPubkey = getPublicKey(blossomSecret);
      const authBlossom = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const auth = req.headers.get("authorization");
          if (!auth) return new Response(null, { status: 401 });
          const ev = decodeBlossomAuthHeader(auth);
          if (
            ev.kind !== BLOSSOM_AUTH_KIND ||
            ev.pubkey !== blossomPubkey ||
            !verifyEvent(ev) ||
            !ev.tags.some((t) => t[0] === "x" && t[1] === f.info.fileHash)
          ) {
            return new Response(null, { status: 403 });
          }
          const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
          if (!m) return new Response(null, { status: 400 });
          const s = Number(m[1]);
          const e = Number(m[2]);
          return new Response(f.atlasBytes.slice(s, e + 1), {
            status: 206,
            headers: { "Content-Range": `bytes ${s}-${e}/${f.atlasBytes.length}` },
          });
        },
      });
      try {
        const unauthRange = new BlossomRangeSource(authBlossom.url.href, f.info.fileHash, {
          expectedBytes: f.info.bytes,
        });
        await expect(unauthRange.probe()).rejects.toMatchObject({
          name: "BlossomRangeUnavailableError",
          reason: "unauthorized",
          status: 401,
        });

        const authRange = new BlossomRangeSource(authBlossom.url.href, f.info.fileHash, {
          expectedBytes: f.info.bytes,
          getHeaders: createBlossomAuthProvider(blossomSecret, {
            allowedServers: [authBlossom.url.href],
          }),
        });
        const probe = await authRange.probe();
        expect(probe.totalBytes).toBe(f.info.bytes);
        expect(await authRange.read(0, 32)).toEqual(f.atlasBytes.slice(0, 32));
      } finally {
        authBlossom.stop(true);
      }
    } finally {
      fetchSpy.mockRestore();
      privateServer.stop(true);
      publicServer.stop(true);
      await f.close();
    }
  });
});

describe("Pillar 1: BUD-02 Upload (uploadBlobToBlossom, uploadAtlasToBlossom, CLI blossom-push)", () => {
  function createMockBlossomServer(expectedPubkey?: string) {
    const blobs = new Map<string, Uint8Array>();
    const uploadOrder: string[] = [];
    let headCalls = 0;
    let putCalls = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "HEAD") {
          headCalls++;
          const hash = url.pathname.slice(1);
          const existing = blobs.get(hash);
          return existing
            ? new Response(null, {
                status: 200,
                headers: { "Content-Length": String(existing.length) },
              })
            : new Response(null, { status: 404 });
        }
        if (req.method === "PUT" && url.pathname === "/upload") {
          putCalls++;
          const body = new Uint8Array(await req.arrayBuffer());
          const hash = sha256Hex(body);
          if (expectedPubkey) {
            const auth = req.headers.get("authorization");
            if (!auth) {
              return new Response("Missing auth", {
                status: 401,
                headers: { "X-Reason": "Missing Blossom auth" },
              });
            }
            const ev = decodeBlossomAuthHeader(auth);
            const t = ev.tags.find((tag) => tag[0] === "t")?.[1];
            const xTags = ev.tags.filter((tag) => tag[0] === "x").map((tag) => tag[1]);
            if (
              ev.kind !== BLOSSOM_AUTH_KIND ||
              ev.pubkey !== expectedPubkey ||
              !verifyEvent(ev) ||
              t !== "upload" ||
              !xTags.includes(hash)
            ) {
              return new Response("Invalid Blossom auth", { status: 403 });
            }
          }
          blobs.set(hash, body);
          uploadOrder.push(hash);
          return Response.json({
            url: `${url.origin}/${hash}`,
            sha256: hash,
            size: body.length,
            type: req.headers.get("content-type") ?? "application/octet-stream",
            uploaded: Math.floor(Date.now() / 1000),
          });
        }
        if (req.method === "GET") {
          const hash = url.pathname.slice(1);
          const data = blobs.get(hash);
          if (!data) return new Response(null, { status: 404 });
          const range = req.headers.get("range");
          if (range) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);
            if (!m) return new Response(null, { status: 400 });
            const start = Number(m[1]);
            const end = Number(m[2]);
            return new Response(data.slice(start, end + 1), {
              status: 206,
              headers: {
                "Content-Range": `bytes ${start}-${end}/${data.length}`,
                "Content-Length": String(end - start + 1),
              },
            });
          }
          return new Response(new Uint8Array(data));
        }
        return new Response(null, { status: 405 });
      },
    });

    return {
      server,
      blobs,
      uploadOrder,
      stats: () => ({ headCalls, putCalls }),
    };
  }

  test("uploadBlobToBlossom & uploadAtlasToBlossom enforce BUD-02 auth, HEAD dedup, and end-to-end Mode A/B playback", async () => {
    const f = await createAtlasFixture();
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const blossom = createMockBlossomServer(pubkey);

    try {
      const serverUrl = blossom.server.url.href.slice(0, -1);

      // 1. Single blob upload + deduplication on repeat.
      const sample = new TextEncoder().encode("hello blossom");
      const firstBlob = await uploadBlobToBlossom(serverUrl, sample, { secret });
      expect(firstBlob.uploaded).toBe(true);
      expect(firstBlob.skipped).toBe(false);
      expect(firstBlob.hash).toBe(sha256Hex(sample));

      const secondBlob = await uploadBlobToBlossom(serverUrl, sample, { secret });
      expect(secondBlob.uploaded).toBe(false);
      expect(secondBlob.skipped).toBe(true);
      expect(blossom.stats().putCalls).toBe(1);

      // Missing auth fails cleanly with HTTP 401.
      await expect(
        uploadBlobToBlossom(serverUrl, new TextEncoder().encode("unauth")),
      ).rejects.toThrow("HTTP 401");

      // 2. Whole-file Atlas upload + HEAD dedup + Mode A readback via AtlasReader.
      const whole1 = await uploadAtlasToBlossom(f.atlasPath, serverUrl, {
        mode: "whole-file",
        secret,
      });
      expect(whole1.blobsUploaded).toBe(1);
      expect(whole1.blobsSkipped).toBe(0);
      expect(whole1.fileHash).toBe(f.info.fileHash);

      const whole2 = await uploadAtlasToBlossom(f.atlasPath, serverUrl, {
        mode: "whole-file",
        secret,
      });
      expect(whole2.blobsUploaded).toBe(0);
      expect(whole2.blobsSkipped).toBe(1);

      const modeA = await openBestBlossomSource(
        {
          id: "uploaded-whole",
          url: `htree://${f.info.root}`,
          bytes: f.info.bytes,
          manifest: f.manifest,
          hashtree: {
            version: 1,
            root: f.info.root,
            bytes: f.info.bytes,
            chunkBytes: f.info.chunkBytes,
            fileHash: whole1.fileHash,
            providers: [],
          },
        },
        { localBlossomUrls: [serverUrl] },
      );
      expect(modeA.mode).toBe("blossom-range");
      const modeAReader = await new AtlasReader(modeA.source).open();
      try {
        expect((await modeAReader.highestPeak()).peak?.name).toBe("Schneeberg");
      } finally {
        modeAReader.dispose();
      }

      // 3. Hashtree-chunks upload: uploads all leaf chunks + file nodes, Merkle root strictly LAST, dedups on repeat!
      blossom.uploadOrder.length = 0;
      const chunks1 = await uploadAtlasToBlossom(f.atlasPath, serverUrl, {
        mode: "hashtree-chunks",
        secret,
        concurrency: 2,
      });
      expect(chunks1.root).toBe(f.info.root);
      expect(chunks1.blobsTotal).toBeGreaterThan(2);
      expect(chunks1.blobsUploaded).toBe(chunks1.blobsTotal);
      expect(chunks1.blobsSkipped).toBe(0);
      // Root Merkle node must be uploaded strictly last so incomplete trees aren't exposed early.
      expect(blossom.uploadOrder.at(-1)).toBe(f.info.root);

      const chunks2 = await uploadAtlasToBlossom(f.atlasPath, serverUrl, {
        mode: "hashtree-chunks",
        indexPath: f.indexPath,
        secret,
      });
      expect(chunks2.blobsUploaded).toBe(0);
      expect(chunks2.blobsSkipped).toBe(chunks1.blobsTotal);

      // Delete whole-file blob to verify Mode B reads directly from the uploaded Hashtree chunks!
      blossom.blobs.delete(f.info.fileHash);
      const modeB = await openBestBlossomSource(
        {
          id: "uploaded-chunks",
          url: `htree://${f.info.root}`,
          bytes: f.info.bytes,
          manifest: f.manifest,
          hashtree: {
            version: 1,
            root: f.info.root,
            bytes: f.info.bytes,
            chunkBytes: f.info.chunkBytes,
            fileHash: f.info.fileHash,
            providers: [],
          },
        },
        { localBlossomUrls: [serverUrl] },
      );
      expect(modeB.mode).toBe("hashtree");
      const modeBReader = await new AtlasReader(modeB.source).open();
      try {
        expect((await modeBReader.highestPeak()).peak?.name).toBe("Schneeberg");
        expect((modeB.source as HashtreeSource).activeTransport).toBe("local-blossom");
      } finally {
        modeBReader.dispose();
      }
    } finally {
      blossom.server.stop(true);
      await f.close();
    }
  });

  test("CLI blossom-push subcommand supports dry-run and hashtree-chunks upload via env secret", async () => {
    const f = await createAtlasFixture();
    const secret = generateSecretKey();
    const secretHex = Buffer.from(secret).toString("hex");
    const blossom = createMockBlossomServer(getPublicKey(secret));

    try {
      const serverUrl = blossom.server.url.href.slice(0, -1);

      const dryProc = Bun.spawn(
        [
          "bun",
          "packages/cli/src/index.ts",
          "blossom-push",
          "--input",
          f.atlasPath,
          "--server",
          serverUrl,
          "--mode",
          "hashtree-chunks",
          "--format",
          "json",
          "--dry-run",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ATLAS_BLOSSOM_SECRET: secretHex },
        },
      );
      const dryOut = await new Response(dryProc.stdout).text();
      expect(await dryProc.exited).toBe(0);
      const dryJson = JSON.parse(dryOut);
      expect(dryJson.action).toBe("blossom-push");
      expect(dryJson.authenticated).toBe(true);
      expect(dryJson.mode).toBe("hashtree-chunks");

      const pushProc = Bun.spawn(
        [
          "bun",
          "packages/cli/src/index.ts",
          "blossom-push",
          "--input",
          f.atlasPath,
          "--server",
          serverUrl,
          "--mode",
          "hashtree-chunks",
          "--format",
          "json",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ATLAS_BLOSSOM_SECRET: secretHex },
        },
      );
      const pushOut = await new Response(pushProc.stdout).text();
      const pushErr = await new Response(pushProc.stderr).text();
      expect(await pushProc.exited, pushErr).toBe(0);
      const pushJson = JSON.parse(pushOut);
      expect(pushJson.root).toBe(f.info.root);
      expect(pushJson.blobsUploaded).toBeGreaterThan(2);
      expect(pushJson.blobsSkipped).toBe(0);
    } finally {
      blossom.server.stop(true);
      await f.close();
    }
  });
});
