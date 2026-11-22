import { expect, test } from "bun:test";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { encodePackage } from "../packages/format/src/writer";
import type { Manifest } from "../packages/format/src";
import { ChatDataRuntime } from "../packages/chat/src/data";
import {
  regionFamily,
  prefix,
  sceneDrawing,
  sceneSummary,
} from "../packages/scene/src/regional";

const manifest: Omit<Manifest, "snapshot"> = {
  format: "atlas",
  version: 1,
  name: "Scene test",
  bounds: [16, 47, 18, 49],
  minZoom: 7,
  maxZoom: 12,
  source: { url: "fixture", sha256: "0".repeat(64), attribution: "Test" },
  features: 1,
  peaks: 0,
  places: [],
  capabilities: [],
  limitations: [],
  tileLayers: [],
};
async function fixture(scene = true, purposes?: ("map" | "features")[]) {
  const values = [
    [
      "index",
      {
        areas: [{ id: "lake", name: "Lake", description: "Mapped reedbed." }],
        facts: [],
      },
    ],
    [
      "area/lake",
      {
        area: "lake",
        entities: [
          { id: "way/1", name: "Reeds", role: "reedbed", anchor: [17, 48] },
        ],
        facts: [],
        unknowns: ["Water depth"],
      },
    ],
    ["geometry/way/1", { type: "Point", coordinates: [17, 48] }],
  ] as const;
  const bytes = await encodePackage(
    { ...manifest, families: scene ? [regionFamily(manifest)] : [] },
    scene
      ? values.map(([key, v]) => ({
          key: prefix + key,
          bytes: new TextEncoder().encode(JSON.stringify(v)),
        }))
      : [],
  );
  return new AtlasReader(new FileSource(new Blob([bytes])), undefined, {
    purposes,
  }).open();
}
test("scene pages load independently and only enumerated geometry can become a drawing", async () => {
  const reader = await fixture(),
    runtime = new ChatDataRuntime([reader]),
    s = AbortSignal.timeout(5000);
  try {
    const before = reader.bytesByPurpose.features;
    const overview = await runtime.invoke("scene_read", {}, s);
    expect(overview.areas[0].id).toBe("lake");
    const indexBytes = reader.bytesByPurpose.features - before;
    expect(indexBytes).toBe(
      reader.index.blocks.find((b) => b.key === prefix + "index")!.length,
    );
    const page = await runtime.invoke("scene_read", { area: "lake" }, s);
    expect(page.entities[0].name).toBe("Reeds");
    const saved = await runtime.invoke(
      "scene_geometry",
      { area: "lake", ids: ["way/1"] },
      s,
    );
    expect(
      (await runtime.resolve(saved.result)).collection.features[0].properties
        ?.role,
    ).toBe("reedbed");
    await expect(sceneDrawing(reader, "lake", ["west"])).rejects.toThrow(
      "Unknown",
    );
    await expect(sceneSummary(reader, "../lake")).rejects.toThrow("Unknown");
    await expect(
      runtime.invoke("scene_read", { dataset: "f".repeat(64) }, s),
    ).rejects.toThrow("exactly one");
  } finally {
    reader.dispose();
  }
});
test("maps without a scene and readers without the features grant remain isolated", async () => {
  const ordinary = await fixture(false),
    restricted = await fixture(true, ["map"]);
  try {
    await expect(sceneSummary(ordinary)).rejects.toThrow("no compatible");
    await expect(sceneSummary(restricted)).rejects.toThrow(
      "purpose not enabled",
    );
  } finally {
    ordinary.dispose();
    restricted.dispose();
  }
});
