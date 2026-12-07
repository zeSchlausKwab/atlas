import { describe, expect, test } from "bun:test";
import { encodePackage } from "../packages/format/src/writer";
import {
  AtlasReader,
  FileSource,
  HttpSource,
  type ByteSource,
} from "../packages/format/src/reader";
import {
  FORMAT_VERSION,
  HEADER_FLAG_ZSTD_INDEX,
  HEADER_SIZE,
  decodeIndex,
  encodeHeader,
  parseHeader,
  parseIndex,
  type Manifest,
} from "../packages/format/src/index";
import { parseRange, servePackage } from "../apps/server/ranges";
const manifest: Omit<Manifest, "snapshot"> = {
  format: "atlas",
  version: 1,
  name: "Fixture",
  source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
  bounds: [9, 47, 10, 48],
  minZoom: 9,
  maxZoom: 9,
  features: 3,
  peaks: 3,
  places: [],
  capabilities: ["peak-query"],
  limitations: [],
};
const peaks = [
  { id: "a", name: "Lower", coordinates: [9, 47], elevation: 800 },
  { id: "b", name: "Unknown", coordinates: [9, 47], elevation: null },
  { id: "c", name: "Highest", coordinates: [9, 47], elevation: 2000 },
];
const inputs = [
  {
    key: "query/peaks",
    bytes: new TextEncoder().encode(JSON.stringify(peaks)),
    features: 3,
  },
];
async function fixture(compressIndex = true) {
  return encodePackage(manifest, inputs, { compressIndex });
}
describe("ATLAS v3 format and query contract", () => {
  test("deterministic v3 compressed footer packages and independent query blocks", async () => {
    const a = await fixture();
    expect(a).toEqual(await fixture());
    const header = parseHeader(a.subarray(0, HEADER_SIZE));
    expect(header.version).toBe(FORMAT_VERSION);
    expect(header.flags).toBe(HEADER_FLAG_ZSTD_INDEX);
    expect(header.indexOffset).toBeGreaterThanOrEqual(
      HEADER_SIZE + inputs[0]!.bytes.length,
    );
    expect(header.fileLength).toBe(a.length);
    const reader = await new AtlasReader(new FileSource(new Blob([a]))).open();
    expect(reader.bytesRead).toBe(
      HEADER_SIZE + (header.fileLength - header.indexOffset),
    );
    expect(reader.bytesRead).toBeLessThan(a.length);
    const result = await reader.highestPeak();
    expect(result.peak?.name).toBe("Highest");
    expect(result.known).toBe(2);
    expect(result.unknown).toBe(1);
    expect(reader.requests).toBe(3);
  });
  test("offline misses fail explicitly; cached queries work without reads", async () => {
    const reader = await new AtlasReader(
      new FileSource(new Blob([await fixture()])),
    ).open();
    reader.offline = true;
    await expect(reader.highestPeak()).rejects.toThrow("Not cached");
    reader.offline = false;
    await reader.highestPeak();
    const reads = reader.requests;
    reader.offline = true;
    expect((await reader.highestPeak()).peak?.name).toBe("Highest");
    expect(reader.requests).toBe(reads);
  });
  test("concurrent queries share the same pending read", async () => {
    const reader = await new AtlasReader(
      new FileSource(new Blob([await fixture()])),
    ).open();
    await Promise.all([reader.highestPeak(), reader.highestPeak()]);
    expect(reader.requests).toBe(3);
  });
  test("corrupted payload blocks fail SHA-256 verification", async () => {
    const bytes = await fixture();
    const reader = await new AtlasReader(
      new FileSource(new Blob([bytes])),
    ).open();
    const block = reader.blockDescriptor("query/peaks")!;
    const damaged = bytes.slice();
    damaged[HEADER_SIZE + block.offset + 2] ^= 1;
    const broken = await new AtlasReader(
      new FileSource(new Blob([damaged])),
    ).open();
    await expect(broken.highestPeak()).rejects.toThrow(
      "Integrity check failed",
    );
    expect(broken.cache.size).toBe(0);
  });
  test("malformed, legacy v1/v2, and truncated headers and indexes are rejected", async () => {
    const bytes = await fixture();
    expect(() => parseHeader(bytes.slice(0, 12))).toThrow();
    for (const v of [1, 2, 99]) {
      const wrongVersion = bytes.slice(0, HEADER_SIZE);
      new DataView(wrongVersion.buffer).setUint32(8, v, true);
      expect(() => parseHeader(wrongVersion)).toThrow("version");
    }
    const badFlags = bytes.slice(0, HEADER_SIZE);
    new DataView(badFlags.buffer).setUint32(12, 4, true);
    expect(() => parseHeader(badFlags)).toThrow("flags");
    const header = parseHeader(bytes.slice(0, HEADER_SIZE));
    await expect(
      decodeIndex(header, bytes.slice(header.indexOffset, header.fileLength - 1)),
    ).rejects.toThrow("Truncated");
    const wrongOffset = bytes.slice(0, HEADER_SIZE);
    new DataView(wrongOffset.buffer).setBigUint64(16, 0n, true);
    expect(() => parseHeader(wrongOffset)).toThrow("bounds");
  });
  test("directory cannot point outside payload/pages region", async () => {
    const bytes = await fixture(false);
    const header = parseHeader(bytes.slice(0, HEADER_SIZE));
    const root = JSON.parse(
      new TextDecoder().decode(
        bytes.slice(header.indexOffset, header.fileLength),
      ),
    );
    root.blocks[0].offset = 900000;
    const malformed = new TextEncoder().encode(JSON.stringify(root));
    expect(() =>
      parseIndex(
        parseHeader(
          encodeHeader(header.indexOffset, header.indexOffset + malformed.length, 0),
        ),
        malformed,
      ),
    ).toThrow("directory");
  });
  test("legacy walking routing and unsplit tiles are rejected; MLD z14/z11/z8 & rcl4/mld1 are accepted", async () => {
    const unsplit = await encodePackage(
      { ...manifest, capabilities: ["vector-rendering"] },
      [{ key: "tile/9/268/179", z: 9, x: 268, y: 179, bytes: new Uint8Array(8) }],
    );
    await expect(
      new AtlasReader(new FileSource(new Blob([unsplit]))).open(),
    ).rejects.toThrow("Invalid tile address");

    const legacyRouting = await encodePackage(
      {
        ...manifest,
        capabilities: ["walking-routing"],
        routing: {
          profile: "walking-v1",
          block: "routing/walking",
          nodes: 0,
          segments: 0,
          bytes: 12,
          skippedWays: 0,
          snapLimitMeters: 150,
          scope: "retained-source-extract",
        },
      } as unknown as Omit<Manifest, "snapshot">,
      [{ key: "routing/walking", bytes: new Uint8Array(12) }],
    );
    await expect(
      new AtlasReader(new FileSource(new Blob([legacyRouting]))).open(),
    ).rejects.toThrow("Legacy walking routing");

    // Multi-level MLD routing cells across z14, z11, z8 with rcl4 + mld1 overlay codec
    const mldBytes = await encodePackage(
      {
        ...manifest,
        capabilities: ["transport-routing"],
        transport: {
          version: 1,
          profiles: {
            walking: {
              prefix: "routing/walking/cells",
              zoom: 14,
              zooms: [14, 11, 8],
              count: 3,
              codec: "rcl4",
              overlayCodec: "mld1",
              nodes: 10,
              segments: 12,
              turns: 0,
              skippedWays: 0,
              unsupportedRestrictions: 0,
              excludedRestrictionWays: 0,
            },
          },
        },
      },
      [
        { key: "routing/walking/cells/14/8621/5742", bytes: new Uint8Array([1, 2, 3]) },
        { key: "routing/walking/cells/11/1077/717", bytes: new Uint8Array([4, 5, 6]) },
        { key: "routing/walking/cells/8/134/89", bytes: new Uint8Array([7, 8, 9]) },
      ],
    );
    const mldReader = await new AtlasReader(
      new FileSource(new Blob([mldBytes])),
    ).open();
    expect(await mldReader.block("routing/walking/cells/14/8621/5742")).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(await mldReader.block("routing/walking/cells/11/1077/717")).toEqual(
      new Uint8Array([4, 5, 6]),
    );
    expect(await mldReader.block("routing/walking/cells/8/134/89")).toEqual(
      new Uint8Array([7, 8, 9]),
    );
    expect((await mldReader.spatial("routing/walking/cells", 11, 1077, 1077, 717, 717)).length).toBe(1);
    expect((await mldReader.spatial("routing/walking/cells", 8, 134, 134, 89, 89)).length).toBe(1);
    mldReader.dispose();
  });
  test("AtlasReader fork shares immutable index reference and supports verifiedReads / skipHashCheck", async () => {
    const bytes = await fixture();
    const reader = await new AtlasReader(
      new FileSource(new Blob([bytes])),
    ).open();
    const forked = reader.fork({ purposes: ["queries"] });
    // Immutable index is shared by reference without structuredClone.
    expect(forked.index).toBe(reader.index);
    expect((await forked.highestPeak()).peak?.name).toBe("Highest");
    forked.dispose();
    reader.dispose();

    // Corrupt a payload byte: default reader rejects, verifiedReads / skipHashCheck trust hooks bypass SHA-256.
    const damaged = bytes.slice();
    damaged[HEADER_SIZE + 2] ^= 1;
    const baseSource = new FileSource(new Blob([damaged]));
    const verifiedSource: ByteSource = {
      verifiedReads: true,
      read: (s, e) => baseSource.read(s, e),
    };
    const trusted = await new AtlasReader(verifiedSource).open();
    // Reads the raw corrupted bytes without failing SHA-256 (JSON.parse would fail, proving hash check was skipped).
    const raw = await trusted.block("query/peaks");
    expect(raw.byteLength).toBe(inputs[0]!.bytes.length);
    trusted.dispose();

    // Explicit skipHashCheck: false enforces SHA-256 even on verifiedReads source.
    const strict = await new AtlasReader(verifiedSource, undefined, {
      skipHashCheck: false,
    }).open();
    await expect(strict.block("query/peaks")).rejects.toThrow("Integrity");
    strict.dispose();
  });
});
describe("HTTP delivery", () => {
  test("closed, open, suffix and unsatisfiable ranges", () => {
    expect(parseRange("bytes=2-5", 10)).toEqual([2, 5]);
    expect(parseRange("bytes=7-", 10)).toEqual([7, 9]);
    expect(parseRange("bytes=-3", 10)).toEqual([7, 9]);
    expect(parseRange("bytes=2-100", 10)).toEqual([2, 9]);
    for (const range of [
      "bytes=10-",
      "bytes=-0",
      "bytes=5-3",
      "bytes=0-1,3-4",
      "bytes=-",
      "bytes=1e2-",
      "invalid",
    ])
      expect(parseRange(range, 10)).toBeNull();
  });
  test("correct 206 bytes, 416, HEAD and snapshot preconditions", async () => {
    const blob = new Blob(["0123456789"]);
    const request = (headers: Record<string, string>, method = "GET") =>
      new Request("http://localhost/map", { headers, method });
    const response = servePackage(
      request({ Range: "bytes=2-5" }),
      blob,
      '"v1"',
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await response.text()).toBe("2345");
    expect(
      servePackage(request({ Range: "bytes=10-" }), blob, '"v1"').status,
    ).toBe(416);
    expect(
      servePackage(request({ "If-Match": '"v0"' }), blob, '"v1"').status,
    ).toBe(412);
    const head = servePackage(request({}, "HEAD"), blob, '"v1"');
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");
    expect(servePackage(request({}, "OPTIONS"), blob, '"v1"').status).toBe(204);
  });
  test("real range server and HTTP reader round trip, including version change", async () => {
    const blob = new Blob([await fixture()]);
    let etag = '"v1"';
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (r) => servePackage(r, blob, etag),
    });
    try {
      const reader = await new AtlasReader(
        new HttpSource(server.url.toString()),
      ).open();
      expect((await reader.highestPeak()).peak?.name).toBe("Highest");
      const other = await new AtlasReader(
        new HttpSource(server.url.toString()),
      ).open();
      etag = '"v2"';
      await expect(other.highestPeak()).rejects.toThrow("Package changed");
    } finally {
      server.stop(true);
    }
  });
});
