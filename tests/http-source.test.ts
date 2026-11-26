import { expect, test } from "bun:test";
import { HttpSource } from "../packages/format/src/http-source";

function makeRangeServer(
  data: Uint8Array,
  options: {
    getEtag: () => string | null;
    delayMs?: number;
  },
) {
  const requests: Array<{
    range: string | null;
    ifMatch: string | null;
    start: number;
    end: number;
  }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      const etag = options.getEtag();
      const ifMatch = req.headers.get("if-match");
      // RFC 9110 strong comparison: weak ETags never match If-Match!
      if (ifMatch && (!etag || etag.startsWith("W/") || ifMatch !== etag)) {
        return new Response(null, {
          status: 412,
          headers: etag ? { ETag: etag } : {},
        });
      }
      const range = req.headers.get("range");
      const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
      if (!m) return new Response(null, { status: 400 });
      const start = Number(m[1]);
      const end = Number(m[2]);
      requests.push({ range, ifMatch, start, end });
      const headers = new Headers({
        "Content-Range": `bytes ${start}-${end}/${data.length}`,
        "Content-Length": String(end - start + 1),
      });
      if (etag) headers.set("ETag", etag);
      return new Response(data.slice(start, end + 1), { status: 206, headers });
    },
  });
  return { server, requests };
}

test("HttpSource coalesces nearby/adjacent concurrent reads within 16 KiB gap up to 1 MiB span", async () => {
  const data = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
  const { server, requests } = makeRangeServer(data, {
    getEtag: () => '"strong-v1"',
  });
  try {
    const source = new HttpSource(server.url.href, undefined, {
      coalesceWindowMs: 5,
      maxGapBytes: 16 * 1024,
      maxSpanBytes: 1024 * 1024,
    });
    // 4 nearby reads within 16 KiB gaps -> MUST merge into 1 HTTP 206 request!
    // Plus 1 far-away read (gap > 16 KiB) -> MUST become a 2nd separate HTTP 206 request!
    const [a, b, c, d, far] = await Promise.all([
      source.read(100, 300),
      source.read(300, 700), // adjacent (gap 0)
      source.read(5000, 6200), // gap 4300 <= 16 KiB
      source.read(10000, 12000), // gap 3800 <= 16 KiB
      source.read(200_000, 200_500), // gap 188 KiB > 16 KiB
    ]);
    expect(a).toEqual(data.slice(100, 300));
    expect(b).toEqual(data.slice(300, 700));
    expect(c).toEqual(data.slice(5000, 6200));
    expect(d).toEqual(data.slice(10000, 12000));
    expect(far).toEqual(data.slice(200_000, 200_500));
    // Independent sliced buffers (small read must not retain merged 12 KiB slab).
    expect(a.buffer.byteLength).toBe(200);
    expect(requests).toHaveLength(2);
    expect(requests.map((r) => [r.start, r.end]).sort((x, y) => x[0]! - y[0]!)).toEqual([
      [100, 11999],
      [200_000, 200_499],
    ]);

    // Span cap (1 MiB): two adjacent 700 KiB reads exceed 1 MiB merged span -> 2 requests.
    requests.length = 0;
    const [big1, big2] = await Promise.all([
      source.read(0, 700_000),
      source.read(700_000, 1_400_000),
    ]);
    expect(big1).toEqual(data.slice(0, 700_000));
    expect(big2).toEqual(data.slice(700_000, 1_400_000));
    expect(requests).toHaveLength(2);

    // Identical concurrent ranges coalesce into 1 HTTP 206 request, and each caller
    // receives an isolated Uint8Array/ArrayBuffer (mutating one must not corrupt the other).
    requests.length = 0;
    const [dup1, dup2] = await Promise.all([
      source.read(512, 1024),
      source.read(512, 1024),
    ]);
    expect(requests).toHaveLength(1);
    expect(dup1).toEqual(data.slice(512, 1024));
    expect(dup2).toEqual(data.slice(512, 1024));
    expect(dup1).not.toBe(dup2);
    expect(dup1.buffer).not.toBe(dup2.buffer);
    dup1[0] ^= 0xff;
    expect(dup2[0]).toBe(data[512]);
  } finally {
    server.stop(true);
  }
});

test("HttpSource accepts weak ETags (W/...) while enforcing snapshot consistency across reads", async () => {
  const data = new Uint8Array(4096);
  for (let i = 0; i < data.length; i++) data[i] = i & 0xff;
  let etag: string | null = 'W/"cdn-v1"';
  const { server, requests } = makeRangeServer(data, {
    getEtag: () => etag,
  });
  try {
    const source = new HttpSource(server.url.href, undefined, {
      coalesceWindowMs: 0,
    });
    expect(await source.read(0, 64)).toEqual(data.slice(0, 64));
    expect(await source.read(64, 128)).toEqual(data.slice(64, 128));
    // Must NOT send If-Match with a weak ETag (RFC 9110 servers reject it with 412).
    expect(requests.every((r) => r.ifMatch === null)).toBe(true);
    // Changing weak ETag between reads MUST still fail with snapshot change error!
    etag = 'W/"cdn-v2"';
    await expect(source.read(128, 192)).rejects.toThrow("Package changed");
  } finally {
    server.stop(true);
  }
});

test("HttpSource handles per-caller cancellation inside a coalesced group cleanly", async () => {
  const data = new Uint8Array(4096).fill(42);
  const { server, requests } = makeRangeServer(data, {
    getEtag: () => '"v1"',
    delayMs: 30,
  });
  try {
    const source = new HttpSource(server.url.href, undefined, {
      coalesceWindowMs: 5,
    });
    const abortA = new AbortController();
    const readA = source.read(0, 100, abortA.signal);
    const readB = source.read(100, 200);
    // Abort caller A after the coalesced HTTP request has launched: B must still succeed!
    setTimeout(() => abortA.abort(new Error("Caller A cancelled")), 10);
    await expect(readA).rejects.toThrow("Caller A cancelled");
    expect(await readB).toEqual(data.slice(100, 200));
    expect(requests).toHaveLength(1);

    // Abort caller before the coalescing window flushes -> zero network request sent!
    requests.length = 0;
    const abortC = new AbortController();
    const readC = source.read(300, 400, abortC.signal);
    abortC.abort(new Error("Aborted in queue"));
    await expect(readC).rejects.toThrow("Aborted in queue");
    await new Promise((r) => setTimeout(r, 20));
    expect(requests).toHaveLength(0);
  } finally {
    server.stop(true);
  }
});
