import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileHash } from "../packages/cli/src/source";
import { compilePartitioned } from "../packages/cli/src/partitioned";
import { inflateDisplaySource } from "../packages/cli/src/display-source";
import { PreparationStore } from "../packages/provisioning/src/preparation-store";
import { preparedSource } from "../packages/provisioning/src/prepared-source";
import { preparedInput } from "../packages/provisioning/src/prepared-input";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import type { VerifiedBuildSource } from "../packages/provisioning/src/cached-build";
import type { PackageSelection } from "../packages/provisioning/src/selection";
const executable = resolve("target/release/source-store");
const native = !!Bun.which("osmium") && (await Bun.file(executable).exists());
const xml = `<osm version="0.6">
<node id="1" lat="48" lon="16"><tag k="natural" v="peak"/><tag k="ele" v="100"/><tag k="name" v="First peak"/></node>
<node id="2" lat="48.01" lon="16.01"><tag k="natural" v="peak"/><tag k="ele" v="200"/><tag k="name" v="Second peak"/></node>
<node id="3" lat="48.02" lon="16.02"><tag k="place" v="village"/><tag k="name" v="Example"/></node>
<node id="4" lat="48.03" lon="16.03"><tag k="custom:future" v="unanticipated"/></node>
<way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/><tag k="name" v="Test Street"/></way>
</osm>`;
async function fixture(root: string) {
  const source = join(root, "source.osm"),
    input = join(root, "source.osm.pbf");
  await Bun.write(source, xml);
  expect(
    await Bun.spawn(["osmium", "cat", source, "-o", input], { stderr: "pipe" })
      .exited,
  ).toBe(0);
  return { input, hash: await fileHash(input) };
}
test.skipIf(!native)(
  "native source reuse preserves unfamiliar tags and keeps retention profiles separate",
  async () => {
    const root = await mkdtemp("/tmp/atlas-native-source-");
    try {
      const { input, hash } = await fixture(root),
        store = new PreparationStore(join(root, "cache"));
      const options = {
        store,
        input,
        inputHash: hash,
        sourceHash: hash,
        executable,
        signal: new AbortController().signal,
        progress: () => {},
      };
      const first = await preparedSource({ ...options, objects: true });
      const db = new Database(first.path, { readonly: true });
      const row = db
        .query<
          { data: Uint8Array },
          []
        >("SELECT data FROM source_objects WHERE id='node/4'")
        .get()!;
      expect(
        new TextDecoder().decode(
          inflateDisplaySource(row.data, "node/4"),
        ),
      ).toContain("unanticipated");
      db.close();
      first.release();
      const second = await preparedSource({ ...options, objects: true });
      expect(second.reused).toBe(true);
      expect(second.path).toBe(first.path);
      second.release();
      const minimal = await preparedSource({ ...options, objects: false });
      expect(minimal.path).not.toBe(first.path);
      expect(minimal.receipt.recipe.retention.objects).toBe("not retained");
      minimal.release();
      const other = await preparedSource({
        ...options,
        objects: true,
        scope: { kind: "filtered-world", filters: ["n/place"] },
      });
      expect(other.path).not.toBe(first.path);
      other.release();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
test.skipIf(!native)(
  "covering extraction is reused across areas, pinned for retries and separated by source",
  async () => {
    const root = await mkdtemp("/tmp/atlas-shared-extract-");
    try {
      const { input, hash } = await fixture(root),
        store = new PreparationStore(join(root, "cache"));
      const source = { path: input, sha256: hash } as VerifiedBuildSource;
      const options = {
        store,
        source,
        signal: new AbortController().signal,
        progress: () => {},
      };
      const first = await preparedInput({
        ...options,
        bounds: [15.9, 47.9, 16.1, 48.1],
        pin: join(root, "first.json"),
      });
      const before = (await stat(first.path)).mtimeMs;
      first.release();
      const second = await preparedInput({
        ...options,
        bounds: [16, 48, 16.05, 48.05],
        pin: join(root, "second.json"),
      });
      expect(second.reused).toBe(true);
      expect(second.path).toBe(first.path);
      expect((await stat(second.path)).mtimeMs).toBe(before);
      second.release();
      await expect(
        preparedInput({
          ...options,
          source: { ...source, sha256: "f".repeat(64) },
          bounds: [16, 48, 16.05, 48.05],
          pin: join(root, "second.json"),
        }),
      ).rejects.toThrow("another source");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
test.skipIf(!native)(
  "different maps use one source stage and match an independently compiled archive",
  async () => {
    const root = await mkdtemp("/tmp/atlas-shared-build-");
    try {
      const { input } = await fixture(root),
        cache = join(root, "cache");
      const selection: PackageSelection = {
        snapshot: "fixture",
        name: "First map",
        polygon: [
          [15.9, 47.9],
          [16.1, 47.9],
          [16.1, 48.1],
          [15.9, 48.1],
        ],
        minZoom: 0,
        maxZoom: 8,
        layers: ["roads"],
        profiles: [],
        placeNames: true,
        streetNames: false,
        pois: false,
        search: true,
        reverse: true,
        peaks: true,
        featureKinds: ["objects"],
        paddingCells: 0,
        maxBytes: 64 * 1024 ** 2,
      };
      const messages: string[] = [];
      const compile = (
        name: string,
        selected: PackageSelection,
        shared = true,
      ) =>
        compilePartitioned({
          input,
          output: join(root, name + ".atlas"),
          work: join(root, name),
          selection: selected,
          preparationStore: shared ? cache : undefined,
          reserveBytes: 0,
          workers: 1,
          progress: (m) => messages.push(m),
        });
      await compile("first", selection);
      const narrow: PackageSelection = {
        ...selection,
        name: "Different map",
        layers: [],
        profiles: ["walking"],
        polygon: [
          [15.99, 47.99],
          [16.005, 47.99],
          [16.005, 48.005],
          [15.99, 48.005],
        ],
      };
      await compile("second", narrow);
      expect(
        messages.some((m) => m.startsWith("Reusing shared osm-source")),
      ).toBe(true);
      expect(
        (await new PreparationStore(cache).list()).filter((e) => e.receipt),
      ).toHaveLength(1);
      await compile("reference", narrow, false);
      const hashes = async (name: string) => {
        const reader = await new AtlasReader(
          new FileSource(Bun.file(join(root, name + ".atlas"))),
        ).open();
        try {
          const rows = [];
          for await (const b of reader.iterateBlocks())
            rows.push([b.key, b.hash]);
          const peaks = JSON.parse(
            new TextDecoder().decode(await reader.block("query/peaks")),
          );
          expect(peaks.peak.name).toBe("First peak");
          expect(peaks.known).toBe(1);
          return rows.sort((a, b) => a[0]!.localeCompare(b[0]!));
        } finally {
          reader.dispose();
        }
      };
      expect(await hashes("second")).toEqual(await hashes("reference"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);
