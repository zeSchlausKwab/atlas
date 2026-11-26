import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSync } from "../packages/routing/pkg/atlas_routing_wasm";
import {
  HEADER_SIZE,
  project,
  type Block,
  type Manifest,
} from "../packages/format/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import type { BlockStore, SavedIndex } from "../packages/format/src/store";
import { buildTreeIndex, IndexedTree } from "../packages/hashtree/src/build";
import { HashtreeReader } from "../packages/hashtree/src/reader";
import { preparePackage } from "../packages/provisioning/src/prepare";
import { amendRouting } from "../packages/provisioning/src/amend";
import { consumeRoutingOutput } from "../packages/cli/src/routing-output";

beforeAll(async () => {
  initSync({
    module: await Bun.file(
      new URL(
        "../packages/routing/pkg/atlas_routing_wasm_bg.wasm",
        import.meta.url,
      ),
    ).arrayBuffer(),
  });
});

class MemoryStore implements BlockStore {
  available = true;
  cachesAtlasBlocks = true;
  blocks = new Map<string, Uint8Array>();
  indexes = new Map<string, SavedIndex>();
  async getIndex(id: string) {
    return this.indexes.get(id);
  }
  async putIndex(id: string, value: SavedIndex) {
    this.indexes.set(id, value);
  }
  async get(snapshot: string, block: Block) {
    return this.blocks.get(`${snapshot}:${block.key}:${block.hash}`);
  }
  async put(snapshot: string, block: Block, bytes: Uint8Array) {
    this.blocks.set(`${snapshot}:${block.key}:${block.hash}`, bytes.slice());
  }
  async keys(snapshot: string) {
    return [...this.blocks.keys()]
      .filter((k) => k.startsWith(`${snapshot}:`))
      .map((k) => k.split(":")[1]!);
  }
}

function makeRcl4Cell(x: number, y: number, profile = 2): Uint8Array {
  // Minimal valid RCL4 cell: 16B header + RTE2(20 + 2*24 + 1*28) + 1*16B u128 ID + 4B flags=0
  const rteLen = 20 + 2 * 24 + 28;
  const bytes = new Uint8Array(16 + rteLen + 16 + 4);
  const enc = new TextEncoder();
  const v = new DataView(bytes.buffer);
  bytes.set(enc.encode("RCL4"), 0);
  v.setUint32(4, 14, true);
  v.setUint32(8, x, true);
  v.setUint32(12, y, true);
  bytes.set(enc.encode("RTE2"), 16);
  v.setUint32(20, 2, true); // nodes
  v.setUint32(24, 1, true); // segments
  v.setUint32(28, 0, true); // turns
  v.setUint32(32, profile, true);
  // 2 nodes
  v.setBigInt64(36, 100n, true);
  v.setFloat64(44, 16.0, true);
  v.setFloat64(52, 48.0, true);
  v.setBigInt64(60, 101n, true);
  v.setFloat64(68, 16.001, true);
  v.setFloat64(76, 48.0, true);
  // 1 segment
  const seg = 36 + 48;
  v.setUint32(seg, 0, true);
  v.setUint32(seg + 4, 1, true);
  v.setBigInt64(seg + 8, 500n, true);
  v.setUint8(seg + 16, 3);
  v.setFloat32(seg + 20, 10, true);
  v.setFloat32(seg + 24, 10, true);
  // stable u128 id = (500 << 32) | 0
  const idOff = 16 + rteLen;
  v.setBigUint64(idOff, 500n << 32n, true);
  v.setBigUint64(idOff + 8, 0n, true);
  // flags = 0
  v.setUint32(idOff + 16, 0, true);
  return bytes;
}

function makeMld1Cell(z: 11 | 8, x: number, y: number, profile = 2): Uint8Array {
  // Valid 44-byte empty MLD1 header: magic(4), z(4), x(4), y(4), 7*u32 counts(28)
  const bytes = new Uint8Array(44);
  const v = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("MLD1"), 0);
  v.setUint32(4, z, true);
  v.setUint32(8, x, true);
  v.setUint32(12, y, true);
  v.setUint32(16, profile, true);
  return bytes;
}

describe("Wave 1 cross-track integration", () => {
  test("HashtreeReader.verifiedReads skips redundant AtlasReader SHA-256 on fresh reads but verifies persisted store hits", async () => {
    const manifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "Hashtree v3 integration",
      source: { url: "fixture", sha256: "a".repeat(64), attribution: "test" },
      bounds: [16, 48, 16.1, 48.1],
      minZoom: 9,
      maxZoom: 9,
      features: 1,
      peaks: 1,
      places: [],
      tileLayers: ["land"],
      capabilities: ["vector-rendering", "peak-query"],
      limitations: [],
    };
    const peakPayload = new TextEncoder().encode(
      JSON.stringify([
        { id: "node/1", name: "Schneeberg", coordinates: [16.05, 48.05], elevation: 2076 },
      ]),
    );
    const pkg = await encodePackage(manifest, [
      { key: "tile/land/9/278/177", z: 9, x: 278, y: 177, features: 1, bytes: new Uint8Array([1, 2, 3, 4]) },
      { key: "query/peaks", features: 1, bytes: peakPayload },
    ]);

    const dir = await mkdtemp(join(tmpdir(), "atlas-wave1-ht-"));
    let tree: IndexedTree | undefined;
    try {
      const archivePath = join(dir, "map.atlas");
      const indexPath = join(dir, "map.htree.sqlite");
      await Bun.write(archivePath, pkg);
      const info = await buildTreeIndex(archivePath, indexPath);
      tree = IndexedTree.open(indexPath);
      const store = new MemoryStore();

      // Count crypto.subtle.digest calls during AtlasReader block read to confirm single-pass SHA-256.
      const realDigest = crypto.subtle.digest.bind(crypto.subtle);
      let digests = 0;
      const origDigest = crypto.subtle.digest;
      crypto.subtle.digest = (async (...args: Parameters<typeof realDigest>) => {
        digests++;
        return realDigest(...args);
      }) as typeof crypto.subtle.digest;

      try {
        const ht = new HashtreeReader(
          "https://example.invalid/map.atlas",
          {
            version: 1,
            root: info.root,
            bytes: info.bytes,
            chunkBytes: info.chunkBytes,
            providers: [],
          },
          undefined,
          {
            store,
            fetchBlob: async (hash) => tree!.get(hash),
          },
        );
        expect(ht.verifiedReads).toBe(true);
        const reader = await new AtlasReader(ht, undefined, {
          store,
          sourceId: "wave1-ht",
        }).open();

        // After open(), all Merkle chunks for this tiny archive are already verified and cached in ht.
        digests = 0;
        const peak = await reader.highestPeak();
        expect(peak.peak?.name).toBe("Schneeberg");
        // Zero redundant SHA-256 calls in AtlasReader on a verifiedReads source!
        expect(digests).toBe(0);
        reader.dispose();

        // Now corrupt the persisted BlockStore entry for query/peaks and reopen with the same HashtreeReader.
        for (const [k, v] of store.blocks) {
          if (k.includes(":query/peaks:")) {
            const bad = v.slice();
            bad[0] ^= 0xff;
            store.blocks.set(k, bad);
          }
        }
        const readerFromStore = await new AtlasReader(ht, undefined, {
          store,
          sourceId: "wave1-ht",
        }).open();
        digests = 0;
        await expect(readerFromStore.highestPeak()).rejects.toThrow("Integrity");
        // Persisted store hits MUST still run SHA-256 even when source.verifiedReads === true.
        expect(digests).toBeGreaterThan(0);
        readerFromStore.dispose();
      } finally {
        crypto.subtle.digest = origDigest;
      }
    } finally {
      tree?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preparePackage and amendRouting accept RCL4 base cells + MLD1 z11/z8 overlay blocks", async () => {
    const [x14, y14] = project(16.0, 48.0).map((v) => Math.floor(v * 16384)) as [
      number,
      number,
    ];
    const x11 = x14 >> 3;
    const y11 = y14 >> 3;
    const x8 = x11 >> 3;
    const y8 = y11 >> 3;
    const inputs: InputBlock[] = [
      { key: `routing/driving/cells/14/${x14}/${y14}`, bytes: makeRcl4Cell(x14, y14, 2) },
      { key: `routing/driving/cells/11/${x11}/${y11}`, bytes: makeMld1Cell(11, x11, y11, 2) },
      { key: `routing/driving/cells/8/${x8}/${y8}`, bytes: makeMld1Cell(8, x8, y8, 2) },
    ];
    const sourceManifest: Omit<Manifest, "snapshot"> = {
      format: "atlas",
      version: 1,
      name: "MLD source",
      source: { url: "fixture", sha256: "b".repeat(64), attribution: "test" },
      bounds: [15.9, 47.9, 16.1, 48.1],
      minZoom: 9,
      maxZoom: 9,
      features: 0,
      peaks: 0,
      places: [],
      capabilities: ["transport-routing"],
      limitations: [],
      transport: {
        version: 1,
        profiles: {
          driving: {
            prefix: "routing/driving/cells",
            zoom: 14,
            zooms: [14, 11, 8],
            count: 3,
            codec: "rcl4",
            overlayCodec: "mld1",
            nodes: 2,
            segments: 1,
            turns: 0,
            skippedWays: 0,
            unsupportedRestrictions: 0,
            excludedRestrictionWays: 0,
          },
        },
      },
    };
    const sourceBytes = await encodePackage(sourceManifest, inputs);
    const sourceReader = await new AtlasReader(
      new FileSource(new Blob([sourceBytes])),
    ).open();
    const dir = await mkdtemp(join(tmpdir(), "atlas-wave1-mld-"));
    try {
      const polygon: [number, number][] = [
        [15.95, 47.95],
        [16.05, 47.95],
        [16.05, 48.05],
        [15.95, 48.05],
      ];
      const outPath = join(dir, "excerpt.atlas");
      const prepared = await preparePackage(
        sourceReader,
        {
          snapshot: sourceReader.index.manifest.snapshot,
          name: "MLD Excerpt",
          polygon,
          minZoom: 9,
          maxZoom: 9,
          layers: [],
          placeNames: false,
          streetNames: false,
          pois: false,
          profiles: ["driving"],
          search: false,
          reverse: false,
          peaks: false,
          featureKinds: [],
          paddingCells: 0,
          maxBytes: 16 * 1024 * 1024,
        },
        outPath,
        new AbortController().signal,
        () => {},
      );
      expect(prepared.manifest.transport?.profiles.driving?.count).toBe(3);
      expect(prepared.manifest.transport?.profiles.driving?.codec).toBe("rcl4");
      expect(prepared.manifest.transport?.profiles.driving?.overlayCodec).toBe("mld1");
      expect(prepared.manifest.transport?.profiles.driving?.zooms).toEqual([14, 11, 8]);
      expect(prepared.manifest.transport?.profiles.driving?.segments).toBe(1);

      const excerptReader = await new AtlasReader(
        new FileSource(Bun.file(outPath)),
      ).open();
      expect(excerptReader.index.header.version).toBe(3);
      expect((await excerptReader.block(`routing/driving/cells/11/${x11}/${y11}`)).subarray(0, 4)).toEqual(
        new TextEncoder().encode("MLD1"),
      );
      expect((await excerptReader.block(`routing/driving/cells/8/${x8}/${y8}`)).subarray(0, 4)).toEqual(
        new TextEncoder().encode("MLD1"),
      );
      excerptReader.dispose();

      // Also verify amendRouting copies RCL4 + MLD1 blocks cleanly.
      const baseManifest: Omit<Manifest, "snapshot"> = {
        ...sourceManifest,
        name: "Base map",
        tileLayers: ["land"],
        capabilities: ["vector-rendering"],
        transport: undefined,
      };
      const baseBytes = await encodePackage(baseManifest, [
        { key: "tile/land/9/278/177", z: 9, x: 278, y: 177, features: 1, bytes: new Uint8Array([1]) },
      ]);
      const targetReader = await new AtlasReader(
        new FileSource(new Blob([baseBytes])),
      ).open();
      const amendedPath = join(dir, "amended.atlas");
      const amended = await amendRouting(
        targetReader,
        sourceReader,
        {
          targetSnapshot: targetReader.index.manifest.snapshot,
          sourceSnapshot: sourceReader.index.manifest.snapshot,
          name: "Amended MLD",
          profiles: ["driving"],
          paddingCells: 0,
          maxBytes: 16 * 1024 * 1024,
        },
        amendedPath,
        new AbortController().signal,
      );
      expect(amended.manifest.transport?.profiles.driving?.count).toBe(3);
      expect(amended.manifest.transport?.profiles.driving?.overlayCodec).toBe("mld1");
      expect(amended.manifest.transport?.profiles.driving?.zooms).toEqual([14, 11, 8]);
      targetReader.dispose();
    } finally {
      sourceReader.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("consumeRoutingOutput accepts RCL4 + MLD1 framed streams", async () => {
    const enc = new TextEncoder();
    const frame = (key: string, body: Uint8Array = new Uint8Array()) => {
      const k = enc.encode(key);
      const out = new Uint8Array(8 + k.length + body.length);
      const v = new DataView(out.buffer);
      v.setUint32(0, k.length, true);
      v.setUint32(4, body.length, true);
      out.set(k, 8);
      out.set(body, 8 + k.length);
      return out;
    };
    const written: string[] = [];
    const frames = [
      frame("protocol", enc.encode(JSON.stringify({ version: 2, windowBytes: 4 * 1024 * 1024, credits: 4 }))),
      frame("routing/driving/cells/14/8920/5690", makeRcl4Cell(8920, 5690, 2)),
      frame("routing/driving/cells/11/1115/711", makeMld1Cell(11, 1115, 711, 2)),
      frame("routing/driving/cells/8/139/88", makeMld1Cell(8, 139, 88, 2)),
      frame("ack"),
      frame("metadata", enc.encode(JSON.stringify({ driving: { count: 3, zooms: [14, 11, 8], overlayCodec: "mld1" } }))),
    ];
    async function* gen() {
      for (const f of frames) yield f;
    }
    const meta = await consumeRoutingOutput(
      {
        add: async (b) => {
          written.push(b.key);
        },
      },
      gen(),
      ["driving"],
      true,
      async () => {},
      new AbortController().signal,
      undefined,
      { codec: "rcl4" },
    );
    expect(written).toEqual([
      "routing/driving/cells/14/8920/5690",
      "routing/driving/cells/11/1115/711",
      "routing/driving/cells/8/139/88",
    ]);
    expect(meta.driving.overlayCodec).toBe("mld1");
    expect(HEADER_SIZE).toBe(32);
  });
});
