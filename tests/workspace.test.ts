import { expect, test } from "bun:test";
import {
  AtlasWorkspace,
  MAX_BOUNDED_SOURCES,
  WorkspaceError,
  parseNumeric,
  INTERACTIVE_MAX_MEMORY_BYTES,
} from "../packages/workspace/src/index";
import { AtlasEngine } from "../packages/operations/src/index";
import { createApiHandler } from "../apps/server/api";
import { AtlasGeocoder } from "../packages/geocoding/src/index";
import { buildLabels } from "../packages/labels/src/compile";
import { workspaceFixture, taskBounds } from "./helpers/workspace-fixture";

test("two packages prepare one pinned local task; queries reuse bytes, deduplicate IDs and preserve unknowns", async () => {
  let reads = 0;
  const west = await workspaceFixture(
    [16, 48, 16.012, 48.02],
    "18",
    () => reads++,
  );
  const east = await workspaceFixture(
    [16.008, 48, 16.02, 48.02],
    "18",
    () => reads++,
  );
  const w = new AtlasWorkspace([west.reader, east.reader]);
  const initial = reads;
  expect(w.catalog()[0]!.retention.addresses).toBe("osm-explicit");
  expect(reads).toBe(initial);
  const p = await w.prepare({
    bounds: taskBounds,
    families: ["buildings", "locations"],
  });
  expect(p.coverage.status).toBe("complete");
  expect(p.records).toBe(4); // one building geometry, its address anchor, two cafés
  const loaded = reads;
  west.reader.dispose();
  east.reader.dispose(); // cache is independent of the map reader
  const q = w.query({
    workspace: p.workspace,
    where: [{ field: "tags.amenity", op: "eq", value: "cafe" }],
  });
  expect(q.count).toBe(2);
  expect(
    q.preview.every((r) => r.geometry === undefined && r.tags === undefined),
  ).toBe(true);
  const unknown = w.query({
    workspace: p.workspace,
    from: q.result,
    where: [{ field: "tags.wheelchair", op: "exists", value: false }],
  });
  expect(unknown.count).toBe(1);
  expect(w.result(unknown.result).rows[0]!.id).toBe("node/2");
  const building = w.query({
    workspace: p.workspace,
    ids: ["way/10"],
    where: [{ field: "heightMeters", op: "gte", value: 15 }],
  });
  expect(building.count).toBe(1);
  expect(
    w.result(building.result, 0, 10, [
      "heightMeters",
      "heightSource",
      "geometry",
    ]).rows[0]!.heightMeters,
  ).toBe(18);
  expect(reads).toBe(loaded);
  w.release(p.workspace);
  expect(() => w.result(q.result)).toThrow(WorkspaceError);
});

test("coverage gaps and omitted families never masquerade as an empty complete result", async () => {
  const { reader } = await workspaceFixture([16, 48, 16.01, 48.02]);
  const w = new AtlasWorkspace([reader]);
  await expect(
    w.prepare({ bounds: taskBounds, families: ["locations"] }),
  ).rejects.toMatchObject({ code: "outside_coverage" });
  await expect(
    w.prepare({ bounds: taskBounds, families: ["water"] }),
  ).rejects.toMatchObject({ code: "unsupported_data" });
  const p = await w.prepare({
    bounds: taskBounds,
    families: ["water"],
    allowPartial: true,
  });
  const q = w.query({ workspace: p.workspace });
  expect(q.count).toBe(0);
  expect(q.coverage.status).toBe("partial");
  reader.dispose();
});

test("overlapping incompatible objects fail explicitly", async () => {
  const a = await workspaceFixture(),
    b = await workspaceFixture(taskBounds, "23");
  await expect(
    new AtlasWorkspace([a.reader, b.reader]).prepare({
      bounds: taskBounds,
      families: ["buildings"],
    }),
  ).rejects.toMatchObject({ code: "conflicting_data" });
  a.reader.dispose();
  b.reader.dispose();
});

test("cache-only does not fetch; budgets are enforced before the next payload read", async () => {
  let reads = 0;
  const { reader } = await workspaceFixture(taskBounds, "18", () => reads++),
    w = new AtlasWorkspace([reader]);
  const initial = reads;
  await expect(
    w.prepare({ bounds: taskBounds, families: ["locations"], cacheOnly: true }),
  ).rejects.toMatchObject({ code: "missing_blocks" });
  expect(reads).toBe(initial);
  await expect(
    w.prepare({ bounds: taskBounds, families: ["locations"], maxReadBytes: 1 }),
  ).rejects.toMatchObject({ code: "budget_exceeded" });
  expect(reads).toBe(initial);
  await expect(
    w.prepare({
      bounds: taskBounds,
      families: ["locations"],
      maxMemoryBytes: 1,
    }),
  ).rejects.toMatchObject({ code: "budget_exceeded" });
  expect(reads).toBe(initial);
  await reader.block("search/locations");
  const cached = reads;
  const p = await w.prepare({
    bounds: taskBounds,
    families: ["locations"],
    cacheOnly: true,
  });
  expect(p.readBytes).toBe(0);
  expect(reads).toBe(cached);
  reader.dispose();
});

test("HTTP tool registry exposes the same workspace lifecycle and typed failures", async () => {
  const { reader } = await workspaceFixture(),
    engine = new AtlasEngine(reader),
    api = createApiHandler(engine);
  const call = async (id: string, input: unknown) => {
    const response = await api(
      new Request(`http://localhost/api/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          snapshot: reader.index.manifest.snapshot,
          input,
        }),
      }),
    );
    return { response, body: await response.json() };
  };
  const bad = await call("workspace_prepare", {
    bounds: taskBounds,
    families: ["water"],
  });
  expect(bad.response.status).toBe(422);
  expect(bad.body.code).toBe("unsupported_data");
  const p = await call("workspace_prepare", {
    bounds: taskBounds,
    families: ["locations"],
  });
  expect(p.response.status).toBe(200);
  expect(p.body.execution.sourceBytes).toBeGreaterThan(0);
  const q = await call("workspace_query", {
    workspace: p.body.result.workspace,
    text: "Testgasse 12 Wien",
  });
  expect(q.response.status).toBe(200);
  expect(q.body.result.count).toBe(1);
  expect(q.body.execution.sourceBytes).toBe(0);
  const page = await call("workspace_result", {
    result: q.body.result.result,
    fields: ["id", "address.houseNumber", "address.city"],
  });
  expect(page.body.result.rows).toEqual([
    { id: "way/10", "address.houseNumber": "12", "address.city": "Wien" },
  ]);
  engine.destroy();
  reader.dispose();
});

test("explicit address search keeps structured components; POI label blocks omit semantic tags", async () => {
  const { reader, geo } = await workspaceFixture();
  const found = await new AtlasGeocoder(reader).search(
    "Testgasse 12 1010 Wien",
  );
  expect(found.matches[0]!.address).toMatchObject({
    houseNumber: "12",
    street: "Testgasse",
    city: "Wien",
    postcode: "1010",
    source: "osm-explicit",
  });
  const pois = [...buildLabels(geo.locations, geo.streets).values()].flatMap(
    (b) => b.pois,
  );
  expect(pois.length).toBeGreaterThan(0);
  expect(pois.every((p) => !("tags" in p) && !("address" in p))).toBe(true);
  reader.dispose();
});

test("normal client operation session prepares from the selected composition and respects data settings", async () => {
  const { OperationSession } = await import("../apps/web/src/operations");
  const a = await workspaceFixture([16, 48, 16.012, 48.02]),
    b = await workspaceFixture([16.008, 48, 16.02, 48.02]);
  const session = new OperationSession(a.reader, () => {}, [
    { id: "west", reader: a.reader },
    { id: "east", reader: b.reader },
  ]);
  const catalog = await session.catalog();
  const prepare = catalog.find((d) => d.id === "workspace_prepare")!,
    query = catalog.find((d) => d.id === "workspace_query")!;
  const p = await session.invokePlugin(
    prepare,
    { bounds: taskBounds, families: ["locations"] },
    new AbortController().signal,
  );
  expect((p.result as any).records).toBe(3);
  const q = await session.invokePlugin(
    query,
    { workspace: (p.result as any).workspace, text: "Coffee" },
    new AbortController().signal,
  );
  expect((q.result as any).count).toBe(2);
  expect(q.execution.sourceBytes).toBe(0);
  session.configure("device", ["features"]);
  await expect(
    session.invokePlugin(
      prepare,
      { bounds: taskBounds, families: ["locations"] },
      new AbortController().signal,
    ),
  ).rejects.toThrow("search is disabled");
  session.destroy();
  a.reader.dispose();
  b.reader.dispose();
});

test("house-number matching does not mistake 12 for 123", async () => {
  const { rankLocations, locations } = await import(
    "../packages/geocoding/src/index"
  );
  const record = {
    id: "node/123",
    kind: "address",
    category: "address",
    name: "Testgasse 123",
    aliases: [],
    coordinates: [16, 48],
    address: {
      houseNumber: "123",
      street: "Testgasse",
      source: "osm-explicit",
    },
  };
  const parsed = locations(
    new TextEncoder().encode(
      JSON.stringify({ schema: "locations-v1", records: [record] }),
    ),
  );
  expect(rankLocations(parsed, "testgasse 12")).toHaveLength(0);
  expect(rankLocations(parsed, "123 testgasse")).toHaveLength(1);
});

test("old packages cannot claim address or POI-tag coverage", async () => {
  const { reader } = await workspaceFixture();
  delete reader.index.manifest.semantics;
  await expect(
    new AtlasWorkspace([reader]).prepare({
      bounds: taskBounds,
      families: ["locations"],
      required: ["addresses"],
    }),
  ).rejects.toMatchObject({ code: "unsupported_data" });
  reader.dispose();
});

test("returned metadata cannot mutate pinned coverage, and inherited tag names are unknown", async () => {
  const { reader } = await workspaceFixture(),
    tasks = new AtlasWorkspace([reader]);
  const p = await tasks.prepare({
    bounds: taskBounds,
    families: ["locations"],
  });
  p.coverage.status = "partial";
  p.snapshots.length = 0;
  const q = tasks.query({
    workspace: p.workspace,
    where: [{ field: "tags.toString", op: "exists", value: true }],
  });
  expect(q.coverage.status).toBe("complete");
  expect(q.snapshots).toHaveLength(1);
  expect(q.count).toBe(0);
  tasks.clear();
  reader.dispose();
});

test("numeric OSM tag coercion, expanded filter AST (OR/NOT/in/ne/gt/lt/regex), sort, top-K, and per-group aggregations", async () => {
  expect(parseNumeric("12345")).toBe(12345);
  expect(parseNumeric("12,345")).toBe(12345);
  expect(parseNumeric("18.5 m")).toBe(18.5);
  expect(parseNumeric("50 km/h")).toBe(50);
  expect(parseNumeric("~4")).toBe(4);
  expect(parseNumeric("yes")).toBeNull();
  expect(parseNumeric("12-14")).toBeNull();

  const { reader } = await workspaceFixture();
  const w = new AtlasWorkspace([reader]);
  try {
    const p = await w.prepare({
      bounds: taskBounds,
      families: ["buildings", "locations"],
      geometry: true,
    });

    // Numeric comparison on string OSM tag tags.height ("18") across both building & location anchor
    const numericTag = w.query({
      workspace: p.workspace,
      where: [{ field: "tags.height", op: "gt", value: 10 }],
    });
    expect(numericTag.count).toBe(2);
    expect(w.result(numericTag.result).rows.every((r) => r.id === "way/10")).toBe(true);

    // analyze("stats") coerces numeric string OSM tags while tracking unknowns
    const all = w.query({ workspace: p.workspace });
    const heightTagStats = w.analyze({
      result: all.result,
      operation: "stats",
      field: "tags.height",
    }) as any;
    expect(heightTagStats).toMatchObject({ known: 2, unknown: 2, min: 18, max: 18, mean: 18 });

    // Expanded AST: OR + NOT + in + ne + regex
    const astQuery = w.query({
      workspace: p.workspace,
      where: [
        {
          op: "or",
          filters: [
            { field: "id", op: "in", value: ["node/1", "way/10"] },
            { field: "name", op: "regex", value: "^Coffee Two$", flags: "i" },
          ],
        },
        {
          op: "not",
          filter: { field: "family", op: "eq", value: "buildings" },
        },
      ],
      sort: { field: "name", direction: "desc" },
      limit: 2,
      offset: 0,
    });
    expect(astQuery.totalMatched).toBe(3); // way/10 location anchor + node/1 + node/2
    expect(astQuery.count).toBe(2);
    const pageRows = w.result(astQuery.result, 0, 10, ["id", "name"]).rows;
    expect(String(pageRows[0]!.name) >= String(pageRows[1]!.name)).toBe(true);

    const neQuery = w.query({
      workspace: p.workspace,
      where: [{ field: "family", op: "ne", value: "buildings" }],
    });
    expect(neQuery.count).toBe(3);

    // Invalid regex rejected cleanly
    expect(() =>
      w.query({
        workspace: p.workspace,
        where: [{ field: "name", op: "regex", value: "[unclosed" }],
      }),
    ).toThrow(WorkspaceError);

    // Per-group aggregations (sum, mean, min, max)
    const grouped = w.analyze({
      result: all.result,
      operation: "group",
      field: "family",
      aggregateField: "heightMeters",
    }) as any;
    const bGroup = grouped.groups.find((g: any) => g.value === "buildings");
    expect(bGroup).toMatchObject({
      value: "buildings",
      count: 1,
      known: 1,
      unknown: 0,
      sum: 18,
      mean: 18,
      min: 18,
      max: 18,
    });

    // analyze("within") preserves source sort order even when source spans entire workspace
    const sortedAll = w.query({
      workspace: p.workspace,
      sort: { field: "name", direction: "desc" },
    });
    const fullRegion = {
      type: "Feature" as const,
      properties: {},
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [16, 48],
            [16.02, 48],
            [16.02, 48.02],
            [16, 48.02],
            [16, 48],
          ],
        ],
      },
    };
    const withinSorted = w.analyze({
      result: sortedAll.result,
      operation: "within",
      region: fullRegion,
    }) as any;
    const withinNames = w
      .result(withinSorted.result, 0, 10, ["name"])
      .rows.map((r) => String(r.name));
    const expectedNames = w
      .result(sortedAll.result, 0, 10, ["name"])
      .rows.map((r) => String(r.name));
    expect(withinNames).toEqual(expectedNames);

    // analyze("within") supports AbortSignal cancellation
    const abort = new AbortController();
    abort.abort(new Error("cancelled-within"));
    expect(() =>
      w.analyze({
        result: all.result,
        operation: "within",
        region: fullRegion,
        signal: abort.signal,
      }),
    ).toThrow("cancelled-within");
  } finally {
    w.clear();
    reader.dispose();
  }
});

test("mixed numeric/non-numeric tag sort + top-K obeys strict weak ordering", async () => {
  const { encodePackage } = await import("../packages/format/src/writer");
  const { AtlasReader, FileSource } = await import("../packages/format/src/reader");
  const values = ["100", "20", "1a", "5", "2b", "10", "abc", null, "3", "99", "0a", "50"];
  const records = values.map((val, i) => ({
    id: `node/${i + 1}`,
    name: `Item ${i + 1}`,
    kind: "poi",
    category: "shop",
    aliases: [],
    coordinates: [16.005 + i * 0.0005, 48.005],
    tags: val === null ? { shop: "yes" } : { shop: "yes", code: val },
  }));
  const bytes = await encodePackage(
    {
      format: "atlas",
      version: 1,
      name: "Mixed sort fixture",
      source: { url: "fixture", sha256: "a".repeat(64), attribution: "test" },
      bounds: taskBounds,
      minZoom: 0,
      maxZoom: 16,
      features: 0,
      places: [],
      peaks: 0,
      capabilities: ["location-search", "semantic-locations"],
      limitations: [],
    },
    [
      {
        key: "search/locations",
        bytes: new TextEncoder().encode(
          JSON.stringify({ schema: "locations-v1", records }),
        ),
      },
    ],
    { paged: true },
  );
  const reader = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
  const w = new AtlasWorkspace([reader]);
  try {
    const p = await w.prepare({ bounds: taskBounds, families: ["locations"] });
    // Full ascending sort: numeric bucket [3, 5, 10, 20, 50, 99, 100], then non-numeric ["0a", "1a", "2b", "abc"], then null
    const fullAsc = w.query({
      workspace: p.workspace,
      sort: { field: "tags.code", direction: "asc" },
    });
    const fullCodes = w
      .result(fullAsc.result, 0, 20, ["tags.code"])
      .rows.map((r) => r["tags.code"]);
    expect(fullCodes).toEqual([
      "3",
      "5",
      "10",
      "20",
      "50",
      "99",
      "100",
      "0a",
      "1a",
      "2b",
      "abc",
      null,
    ]);
    // Top-K (limit: 2 < 12 / 4 triggers selectTopK heap!) must agree identically with prefix of full sort
    const topK = w.query({
      workspace: p.workspace,
      sort: { field: "tags.code", direction: "asc" },
      limit: 2,
    });
    expect(
      w.result(topK.result, 0, 10, ["tags.code"]).rows.map((r) => r["tags.code"]),
    ).toEqual(["3", "5"]);
    const topKDesc = w.query({
      workspace: p.workspace,
      sort: { field: "tags.code", direction: "desc" },
      limit: 2,
    });
    expect(
      w
        .result(topKDesc.result, 0, 10, ["tags.code"])
        .rows.map((r) => r["tags.code"]),
    ).toEqual(["abc", "2b"]);
  } finally {
    w.clear();
    reader.dispose();
  }
});

test("interactive policy enforces safe memory caps (256 MiB) instead of Infinity", async () => {
  const { reader } = await workspaceFixture();
  const w = new AtlasWorkspace([reader], "interactive");
  try {
    expect(w.catalog()[0]!.workspace.maxMemoryBytes).toBe(
      INTERACTIVE_MAX_MEMORY_BYTES,
    );
    await expect(
      w.prepare({
        bounds: taskBounds,
        families: ["locations"],
        maxMemoryBytes: INTERACTIVE_MAX_MEMORY_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      w.prepare({
        bounds: taskBounds,
        families: ["locations"],
        maxMemoryBytes: Infinity,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  } finally {
    w.clear();
    reader.dispose();
  }
});

test("multi-revision compositions ignore unrelated maps, resolve overlapping revisions by priority, and still reject split cross-revision seams", async () => {
  const { encodePackage } = await import("../packages/format/src/writer");
  const { AtlasReader, FileSource } = await import(
    "../packages/format/src/reader"
  );
  const { ChatDataRuntime } = await import("../packages/chat/src/data");

  // 1. Primary rev A map covering taskBounds ([16, 48, 16.02, 48.02]) with height=18
  const revA = await workspaceFixture(taskBounds, "18");
  // 2. Geometry-only rev B map (no featureKinds/locations) covering the same area
  const geomOnlyBytes = await encodePackage(
    {
      format: "atlas",
      version: 1,
      name: "Geometry shard (rev B)",
      source: {
        url: "planet-geom",
        sha256: "b".repeat(64),
        attribution: "Synthetic test data",
      },
      bounds: taskBounds,
      minZoom: 0,
      maxZoom: 16,
      features: 0,
      places: [],
      peaks: 0,
      featureKinds: [],
      tileLayers: ["buildings"],
      capabilities: ["vector-rendering"],
      limitations: [],
    },
    [
      {
        key: "tile/buildings/0/0/0",
        z: 0,
        x: 0,
        y: 0,
        bytes: new Uint8Array([0, 0, 0, 0]),
      },
    ],
    { paged: true },
  );
  const geomOnly = await new AtlasReader(
    new FileSource(new Blob([geomOnlyBytes])),
  ).open();
  // 3. Distant rev C map (non-overlapping bounds [11, 48, 12, 49])
  const distantRevC = await workspaceFixture([11, 48, 12, 49], "25");
  distantRevC.reader.index.manifest.source.sha256 = "c".repeat(64);
  // 4. Overlapping rev D map covering taskBounds with height=23
  const overlapRevD = await workspaceFixture(taskBounds, "23");
  overlapRevD.reader.index.manifest.source.sha256 = "d".repeat(64);
  // 5. Partial rev E map covering only west half [16, 48, 16.012, 48.02]
  const partialWestRevE = await workspaceFixture([16, 48, 16.012, 48.02], "30");
  partialWestRevE.reader.index.manifest.source.sha256 = "e".repeat(64);
  // 6. Partial rev F map covering only east half [16.008, 48, 16.02, 48.02]
  const partialEastRevF = await workspaceFixture([16.008, 48, 16.02, 48.02], "31");
  partialEastRevF.reader.index.manifest.source.sha256 = "f".repeat(64);

  try {
    // A. Unrelated geometry-only + distant different-revision maps do NOT block prepare
    const chat = new ChatDataRuntime(
      [revA.reader, geomOnly, distantRevC.reader],
      "interactive",
    );
    try {
      const prepared = await chat.invoke(
        "workspace_prepare",
        { bounds: taskBounds, families: ["buildings"] },
        new AbortController().signal,
      );
      expect(prepared.coverage.status).toBe("complete");
      expect(prepared.snapshots).toEqual([revA.reader.index.manifest.snapshot]);
      expect(prepared.coverage.omittedSources).toHaveLength(2);
      expect(prepared.records).toBe(1);
    } finally {
      chat.clear();
    }

    // B. Overlapping different-revision maps resolve deterministically by caller priority ("top source wins")
    const wAD = new AtlasWorkspace([revA.reader, overlapRevD.reader]);
    try {
      const p = await wAD.prepare({ bounds: taskBounds, families: ["buildings"] });
      expect(p.snapshots).toEqual([revA.reader.index.manifest.snapshot]);
      expect(p.coverage.omittedSources).toEqual([
        overlapRevD.reader.index.manifest.snapshot,
      ]);
      const q = wAD.query({ workspace: p.workspace });
      expect(wAD.result(q.result, 0, 5, ["heightMeters"]).rows[0]!.heightMeters).toBe(
        18,
      );
    } finally {
      wAD.clear();
    }

    const wDA = new AtlasWorkspace([overlapRevD.reader, revA.reader]);
    try {
      const p = await wDA.prepare({ bounds: taskBounds, families: ["buildings"] });
      expect(p.snapshots).toEqual([overlapRevD.reader.index.manifest.snapshot]);
      const q = wDA.query({ workspace: p.workspace });
      expect(wDA.result(q.result, 0, 5, ["heightMeters"]).rows[0]!.heightMeters).toBe(
        23,
      );
    } finally {
      wDA.clear();
    }

    // C. Higher-priority partial revision does NOT beat lower-priority complete revision for wider bounds
    const wEA = new AtlasWorkspace([partialWestRevE.reader, revA.reader]);
    try {
      const p = await wEA.prepare({ bounds: taskBounds, families: ["buildings"] });
      expect(p.coverage.status).toBe("complete");
      expect(p.snapshots).toEqual([revA.reader.index.manifest.snapshot]);
    } finally {
      wEA.clear();
    }

    // D. Irreconcilable cross-revision seam (west rev E + east rev F) STILL throws conflicting_data
    const wEF = new AtlasWorkspace([
      partialWestRevE.reader,
      partialEastRevF.reader,
    ]);
    try {
      await expect(
        wEF.prepare({ bounds: taskBounds, families: ["buildings"] }),
      ).rejects.toMatchObject({ code: "conflicting_data" });
    } finally {
      wEF.clear();
    }
  } finally {
    revA.reader.dispose();
    geomOnly.dispose();
    distantRevC.reader.dispose();
    overlapRevD.reader.dispose();
    partialWestRevE.reader.dispose();
    partialEastRevF.reader.dispose();
  }
});

test("bounded workspace accepts multi-shard compositions up to MAX_BOUNDED_SOURCES", async () => {
  const { reader } = await workspaceFixture();
  try {
    const many = Array.from({ length: 16 }, () => reader);
    const w = new AtlasWorkspace(many, "bounded");
    expect(w.catalog()).toHaveLength(16);
    expect(w.catalog()[0]!.workspace.maxSources).toBe(MAX_BOUNDED_SOURCES);
    w.clear();
    expect(
      () =>
        new AtlasWorkspace(
          Array.from({ length: MAX_BOUNDED_SOURCES + 1 }, () => reader),
          "bounded",
        ),
    ).toThrow(`Open 1–${MAX_BOUNDED_SOURCES} sources first.`);
  } finally {
    reader.dispose();
  }
});
