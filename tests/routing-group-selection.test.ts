import { describe, expect, test } from "bun:test";
import {
  TRANSPORT_MODES,
  type Manifest,
  type TransportMetadata,
} from "../packages/format/src/index";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { OSM_ROUTING_CONTRACT } from "../packages/format/src/routing-contract";
import { encodePackage, type InputBlock } from "../packages/format/src/writer";
import {
  graphIdentity,
  RoutingComposition,
  selectCompatibleRoutingGroup,
} from "../packages/routing/src/composition";

type Bounds = [number, number, number, number];

const REV_OCT5 = "a".repeat(64);
const REV_OCT6 = "b".repeat(64);
const REV_OTHER = "c".repeat(64);
const GRAPH_SHARED_1 = "1".repeat(64);
const GRAPH_SHARED_2 = "2".repeat(64);

function makeProfiles(codec: "rcl2" | "rcl3" = "rcl3") {
  return Object.fromEntries(
    TRANSPORT_MODES.map((mode) => [
      mode,
      {
        prefix: `routing/${mode}/cells`,
        zoom: 14 as const,
        count: 0,
        codec,
        nodes: 0,
        segments: 0,
        turns: 0,
        skippedWays: 0,
        unsupportedRestrictions: 0,
        excludedRestrictionWays: 0,
      },
    ]),
  );
}

async function openReader(options: {
  name: string;
  bounds: Bounds;
  federationRevision?: string;
  completeBounds?: Bounds;
  graphSnapshot?: string;
  standaloneRcl2?: boolean;
  selectionPolygon?: [number, number][];
  inputs?: InputBlock[];
}): Promise<AtlasReader> {
  let transport: TransportMetadata | undefined;
  if (options.federationRevision) {
    transport = {
      version: 1,
      federation: {
        version: 1,
        namespace: "openstreetmap",
        sourceRevision: options.federationRevision,
        contract: OSM_ROUTING_CONTRACT,
        segmentIdentity: "osm-way-segment-v1",
        completeBounds: options.completeBounds ?? options.bounds,
      },
      profiles: makeProfiles("rcl3"),
    };
  } else if (options.graphSnapshot || options.standaloneRcl2) {
    transport = {
      version: 1,
      ...(options.graphSnapshot
        ? { graphSnapshot: options.graphSnapshot }
        : {}),
      profiles: makeProfiles("rcl2"),
    };
  }

  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: options.name,
    source: {
      url: `fixture://${options.name}`,
      sha256: "0".repeat(64),
      attribution: "test",
    },
    bounds: options.bounds,
    minZoom: 0,
    maxZoom: 14,
    features: 0,
    peaks: 0,
    places: [],
    capabilities: transport ? ["transport-routing"] : [],
    limitations: [],
    ...(transport ? { transport } : {}),
    ...(options.selectionPolygon
      ? {
          selection: {
            polygon: options.selectionPolygon,
            parentSnapshot: "f".repeat(64),
            boundaryPolicy: "clip",
          },
        }
      : {}),
  };

  const bytes = await encodePackage(manifest, options.inputs ?? [], {
    paged: true,
  });
  return new AtlasReader(
    new FileSource(new Blob([bytes as Uint8Array<ArrayBuffer>])),
  ).open();
}

describe("selectCompatibleRoutingGroup", () => {
  test("returns no composition and clear note when empty or only geometry/overview maps are supplied", async () => {
    const empty = selectCompatibleRoutingGroup([]);
    expect(empty.composition).toBeUndefined();
    expect(empty.selectedSources).toEqual([]);
    expect(empty.omittedSources).toEqual([]);
    expect(empty.note).toBe("No selected map supplies routing.");

    const overview = await openReader({
      name: "World Overview",
      bounds: [-180, -85, 180, 85],
    });
    const geomOnly = await openReader({
      name: "Vienna Buildings",
      bounds: [16.1, 48.1, 16.6, 48.4],
    });
    try {
      const res = selectCompatibleRoutingGroup([
        { id: "overview", reader: overview },
        { id: "geom", reader: geomOnly },
      ]);
      expect(res.composition).toBeUndefined();
      expect(res.selectedSources).toEqual([]);
      expect(res.omittedSources).toEqual([]);
      expect(res.note).toBe("No selected map supplies routing.");
    } finally {
      overview.dispose();
      geomOnly.dispose();
    }
  });

  test("ignores geometry-only/overview maps cleanly without marking them as omitted conflicting routing maps", async () => {
    const overview = await openReader({
      name: "Europe Overview",
      bounds: [-10, 35, 30, 60],
    });
    const danube = await openReader({
      name: "Danube NE",
      bounds: [11.25, 47.5, 22.5, 52.5],
      federationRevision: REV_OCT5,
    });
    const alps = await openReader({
      name: "Alps NW",
      bounds: [5.6, 47.5, 11.25, 52.5],
      federationRevision: REV_OCT5,
    });
    try {
      const res = selectCompatibleRoutingGroup([
        { id: "overview", reader: overview },
        { id: "danube", reader: danube },
        { id: "alps", reader: alps },
      ]);
      expect(res.composition).toBeInstanceOf(RoutingComposition);
      expect(res.selectedSources.map((s) => s.id)).toEqual(["danube", "alps"]);
      expect(res.omittedSources).toEqual([]);
      expect(res.note).toBeUndefined();
      expect(res.composition!.snapshot).toBe(
        graphIdentity(danube.index.manifest)!,
      );
    } finally {
      overview.dispose();
      danube.dispose();
      alps.dispose();
    }
  });

  test("without queryPoints, prefers largest compatible group (4 Alpine/Danube Oct 5 maps beat 1 legacy Oct 6 Vienna slice)", async () => {
    const overview = await openReader({
      name: "Europe Overview",
      bounds: [-10, 35, 30, 60],
    });
    const viennaOct6 = await openReader({
      name: "Vienna & Wachau v4",
      bounds: [15.2, 47.7, 16.9, 48.5],
      federationRevision: REV_OCT6,
    });
    const danubeNE = await openReader({
      name: "Danube NE",
      bounds: [11.25, 47.5, 22.5, 52.5],
      federationRevision: REV_OCT5,
    });
    const alpsNW = await openReader({
      name: "Alps NW",
      bounds: [5.625, 47.5, 11.25, 52.5],
      federationRevision: REV_OCT5,
    });
    const alpsSW = await openReader({
      name: "Alps SW",
      bounds: [5.625, 42.5, 11.25, 47.5],
      federationRevision: REV_OCT5,
    });
    const alpsSE = await openReader({
      name: "Alps SE",
      bounds: [11.25, 42.5, 22.5, 47.5],
      federationRevision: REV_OCT5,
    });
    try {
      const sources = [
        { id: "vienna-v4", reader: viennaOct6 },
        { id: "overview", reader: overview },
        { id: "danube-ne", reader: danubeNE },
        { id: "alps-nw", reader: alpsNW },
        { id: "alps-sw", reader: alpsSW },
        { id: "alps-se", reader: alpsSE },
      ];
      const res = selectCompatibleRoutingGroup(sources);
      expect(res.composition).toBeInstanceOf(RoutingComposition);
      expect(res.selectedSources.map((s) => s.id)).toEqual([
        "danube-ne",
        "alps-nw",
        "alps-sw",
        "alps-se",
      ]);
      expect(res.omittedSources).toEqual([
        {
          id: "vienna-v4",
          snapshot: viennaOct6.index.manifest.snapshot,
          name: "Vienna & Wachau v4",
        },
      ]);
      expect(res.note).toBe(
        "Routing via 4 compatible maps (omitted 1 incompatible revision: Vienna & Wachau v4)",
      );

      // Empty queryPoints array behaves identically to undefined.
      const resEmptyPts = selectCompatibleRoutingGroup(sources, []);
      expect(resEmptyPts.selectedSources.map((s) => s.id)).toEqual([
        "danube-ne",
        "alps-nw",
        "alps-sw",
        "alps-se",
      ]);
    } finally {
      for (const r of [
        overview,
        viennaOct6,
        danubeNE,
        alpsNW,
        alpsSW,
        alpsSE,
      ]) {
        r.dispose();
      }
    }
  });

  test("without queryPoints, breaks equal-size group ties by earliest caller priority order", async () => {
    const a1 = await openReader({
      name: "Rev A West",
      bounds: [10, 47, 13, 49],
      federationRevision: REV_OCT5,
    });
    const a2 = await openReader({
      name: "Rev A East",
      bounds: [13, 47, 16, 49],
      federationRevision: REV_OCT5,
    });
    const b1 = await openReader({
      name: "Rev B West",
      bounds: [10, 47, 13, 49],
      federationRevision: REV_OCT6,
    });
    const b2 = await openReader({
      name: "Rev B East",
      bounds: [13, 47, 16, 49],
      federationRevision: REV_OCT6,
    });
    try {
      const firstWins = selectCompatibleRoutingGroup([
        { id: "a1", reader: a1 },
        { id: "b1", reader: b1 },
        { id: "a2", reader: a2 },
        { id: "b2", reader: b2 },
      ]);
      expect(firstWins.selectedSources.map((s) => s.id)).toEqual(["a1", "a2"]);
      expect(firstWins.omittedSources.map((s) => s.id)).toEqual(["b1", "b2"]);
      expect(firstWins.note).toBe(
        "Routing via 2 compatible maps (omitted 2 incompatible revisions: Rev B West, Rev B East)",
      );

      const reversedWins = selectCompatibleRoutingGroup([
        { id: "b1", reader: b1 },
        { id: "a1", reader: a1 },
        { id: "b2", reader: b2 },
        { id: "a2", reader: a2 },
      ]);
      expect(reversedWins.selectedSources.map((s) => s.id)).toEqual([
        "b1",
        "b2",
      ]);
      expect(reversedWins.omittedSources.map((s) => s.id)).toEqual([
        "a1",
        "a2",
      ]);
    } finally {
      for (const r of [a1, a2, b1, b2]) r.dispose();
    }
  });

  test("with queryPoints, prefers highest-priority group whose union bounds cover ALL queryPoints", async () => {
    const viennaOct6 = await openReader({
      name: "Vienna & Wachau v4",
      bounds: [15.2, 47.7, 16.9, 48.5],
      federationRevision: REV_OCT6,
    });
    const danubeNE = await openReader({
      name: "Danube NE",
      bounds: [11.25, 47.5, 22.5, 52.5],
      federationRevision: REV_OCT5,
    });
    const alpsNW = await openReader({
      name: "Alps NW",
      bounds: [5.625, 47.5, 11.25, 52.5],
      federationRevision: REV_OCT5,
    });
    try {
      const vienna: [number, number] = [16.37, 48.21];
      const wachau: [number, number] = [15.42, 48.36];
      const zurich: [number, number] = [8.54, 47.37 + 0.2]; // inside Alps NW

      // Vienna -> Zurich spans Danube NE + Alps NW; only Oct 5 union covers both!
      const crossShard = selectCompatibleRoutingGroup(
        [
          { id: "vienna-v4", reader: viennaOct6 },
          { id: "danube-ne", reader: danubeNE },
          { id: "alps-nw", reader: alpsNW },
        ],
        [vienna, zurich],
      );
      expect(crossShard.selectedSources.map((s) => s.id)).toEqual([
        "danube-ne",
        "alps-nw",
      ]);
      expect(crossShard.omittedSources.map((s) => s.id)).toEqual(["vienna-v4"]);

      // Vienna -> Wachau is covered by BOTH groups; highest-priority group (vienna-v4) wins!
      const localRoute = selectCompatibleRoutingGroup(
        [
          { id: "vienna-v4", reader: viennaOct6 },
          { id: "danube-ne", reader: danubeNE },
          { id: "alps-nw", reader: alpsNW },
        ],
        [vienna, wachau],
      );
      expect(localRoute.selectedSources.map((s) => s.id)).toEqual([
        "vienna-v4",
      ]);
      expect(localRoute.omittedSources.map((s) => s.id)).toEqual([
        "danube-ne",
        "alps-nw",
      ]);
      expect(localRoute.note).toBe(
        "Routing via 1 compatible map (omitted 2 incompatible revisions: Danube NE, Alps NW)",
      );

      // When Oct 5 has higher priority, Oct 5 wins the full-coverage tie.
      const oct5Priority = selectCompatibleRoutingGroup(
        [
          { id: "danube-ne", reader: danubeNE },
          { id: "alps-nw", reader: alpsNW },
          { id: "vienna-v4", reader: viennaOct6 },
        ],
        [vienna, wachau],
      );
      expect(oct5Priority.selectedSources.map((s) => s.id)).toEqual([
        "danube-ne",
        "alps-nw",
      ]);

      // Single queryPoint (isochrone-style) picks the covering group.
      const singlePointZurich = selectCompatibleRoutingGroup(
        [
          { id: "vienna-v4", reader: viennaOct6 },
          { id: "danube-ne", reader: danubeNE },
          { id: "alps-nw", reader: alpsNW },
        ],
        [zurich],
      );
      expect(singlePointZurich.selectedSources.map((s) => s.id)).toEqual([
        "danube-ne",
        "alps-nw",
      ]);
    } finally {
      for (const r of [viennaOct6, danubeNE, alpsNW]) r.dispose();
    }
  });

  test("with queryPoints and no full-coverage group, falls back to most covered points -> largest group -> earliest priority", async () => {
    const revA1 = await openReader({
      name: "Rev A Vienna",
      bounds: [16, 48, 17, 49],
      federationRevision: REV_OCT5,
    });
    const revA2 = await openReader({
      name: "Rev A Graz",
      bounds: [15, 47, 16, 47.5],
      federationRevision: REV_OCT5,
    });
    const revB1 = await openReader({
      name: "Rev B Wide",
      bounds: [14, 48, 17, 49],
      federationRevision: REV_OCT6,
    });
    const revC1 = await openReader({
      name: "Rev C Vienna",
      bounds: [16, 48, 17, 49],
      federationRevision: REV_OTHER,
    });
    try {
      const pVienna: [number, number] = [16.37, 48.21];
      const pLinz: [number, number] = [14.29, 48.31];
      const pParis: [number, number] = [2.35, 48.86];

      // 1) Most covered points wins over larger group size:
      // Rev A (size 2) covers 1/3 (Vienna), Rev B (size 1) covers 2/3 (Vienna + Linz)
      const byMostCovered = selectCompatibleRoutingGroup(
        [
          { id: "a1", reader: revA1 },
          { id: "a2", reader: revA2 },
          { id: "b1", reader: revB1 },
        ],
        [pVienna, pLinz, pParis],
      );
      expect(byMostCovered.selectedSources.map((s) => s.id)).toEqual(["b1"]);

      // 2) Tied on covered points (both cover 1/2: Vienna, neither covers Paris):
      // Largest group size wins: Rev A (size 2) beats Rev C (size 1) even though Rev C is first!
      const bySize = selectCompatibleRoutingGroup(
        [
          { id: "c1", reader: revC1 },
          { id: "a1", reader: revA1 },
          { id: "a2", reader: revA2 },
        ],
        [pVienna, pParis],
      );
      expect(bySize.selectedSources.map((s) => s.id)).toEqual(["a1", "a2"]);

      // 3) Tied on covered points (both 0/1) AND size (both 1):
      // Earliest priority order wins!
      const byPriority = selectCompatibleRoutingGroup(
        [
          { id: "c1", reader: revC1 },
          { id: "b1", reader: revB1 },
        ],
        [pParis],
      );
      expect(byPriority.selectedSources.map((s) => s.id)).toEqual(["c1"]);
    } finally {
      for (const r of [revA1, revA2, revB1, revC1]) r.dispose();
    }
  });

  test("respects selection polygon and federation completeBounds rather than only outer bbox", async () => {
    // Diagonal triangle in [10, 47, 12, 49] whose bbox includes [11.9, 48.9] but polygon does not
    const trianglePoly: [number, number][] = [
      [10, 47],
      [12, 47],
      [10, 49],
    ];
    const clipped = await openReader({
      name: "Clipped Excerpt",
      bounds: [10, 47, 12, 49],
      graphSnapshot: GRAPH_SHARED_1,
      selectionPolygon: trianglePoly,
    });
    const narrowComplete = await openReader({
      name: "Narrow Complete Bounds",
      bounds: [10, 47, 12, 49],
      federationRevision: REV_OCT6,
      completeBounds: [10, 47, 11, 48],
    });
    const full = await openReader({
      name: "Full Coverage",
      bounds: [10, 47, 12, 49],
      federationRevision: REV_OCT5,
      completeBounds: [10, 47, 12, 49],
    });
    try {
      const upperRight: [number, number] = [11.8, 48.8];
      const res = selectCompatibleRoutingGroup(
        [
          { id: "clipped", reader: clipped },
          { id: "narrow", reader: narrowComplete },
          { id: "full", reader: full },
        ],
        [upperRight],
      );
      expect(res.selectedSources.map((s) => s.id)).toEqual(["full"]);
      expect(res.omittedSources.map((s) => s.id)).toEqual([
        "clipped",
        "narrow",
      ]);
    } finally {
      clipped.dispose();
      narrowComplete.dispose();
      full.dispose();
    }
  });

  test("separates mixed RCL2 and RCL3 graphs, summarizes >3 omitted revisions, and keeps RoutingComposition strictly single-revision", async () => {
    const rcl2A = await openReader({
      name: "Legacy A",
      bounds: [10, 47, 12, 49],
      graphSnapshot: GRAPH_SHARED_1,
    });
    const rcl2B = await openReader({
      name: "Legacy B",
      bounds: [12, 47, 14, 49],
      graphSnapshot: GRAPH_SHARED_1,
    });
    const rcl2Other = await openReader({
      name: "Legacy C",
      bounds: [10, 47, 12, 49],
      graphSnapshot: GRAPH_SHARED_2,
    });
    const fed1 = await openReader({
      name: "Fed 1",
      bounds: [10, 47, 12, 49],
      federationRevision: REV_OCT5,
    });
    const fed2 = await openReader({
      name: "Fed 2",
      bounds: [10, 47, 12, 49],
      federationRevision: REV_OCT6,
    });
    const fed3 = await openReader({
      name: "Fed 3",
      bounds: [10, 47, 12, 49],
      federationRevision: REV_OTHER,
    });
    try {
      // RoutingComposition itself still strictly rejects mixed revisions!
      expect(
        () =>
          new RoutingComposition([
            { id: "rcl2A", reader: rcl2A },
            { id: "fed1", reader: fed1 },
          ]),
      ).toThrow("not compatible");

      // Smart group selection picks the 2-map shared-graph group over 4 singletons
      const res = selectCompatibleRoutingGroup([
        { id: "rcl2Other", reader: rcl2Other },
        { id: "fed1", reader: fed1 },
        { id: "rcl2A", reader: rcl2A },
        { id: "fed2", reader: fed2 },
        { id: "rcl2B", reader: rcl2B },
        { id: "fed3", reader: fed3 },
      ]);
      expect(res.composition).toBeInstanceOf(RoutingComposition);
      expect(res.composition!.compatibility).toBe("shared-graph");
      expect(res.selectedSources.map((s) => s.id)).toEqual(["rcl2A", "rcl2B"]);
      expect(res.omittedSources.map((s) => s.id)).toEqual([
        "rcl2Other",
        "fed1",
        "fed2",
        "fed3",
      ]);
      expect(res.note).toBe(
        "Routing via 2 compatible maps (omitted 4 incompatible revisions: Legacy C, Fed 1, Fed 2, +1 more)",
      );
    } finally {
      for (const r of [rcl2A, rcl2B, rcl2Other, fed1, fed2, fed3]) r.dispose();
    }
  });

  test("handles transport source with undefined graphIdentity safely without crashing", async () => {
    // Excerpt with selection + RCL2 transport but missing graphSnapshot => graphIdentity() is undefined
    const invalidExcerpt = await openReader({
      name: "Unlinked Excerpt",
      bounds: [16, 48, 17, 49],
      standaloneRcl2: true,
      selectionPolygon: [
        [16, 48],
        [17, 48],
        [17, 49],
        [16, 49],
      ],
    });
    const valid = await openReader({
      name: "Valid Map",
      bounds: [16, 48, 17, 49],
      federationRevision: REV_OCT5,
    });
    try {
      expect(graphIdentity(invalidExcerpt.index.manifest)).toBeUndefined();

      const onlyInvalid = selectCompatibleRoutingGroup([
        { id: "bad", reader: invalidExcerpt },
      ]);
      expect(onlyInvalid.composition).toBeUndefined();
      expect(onlyInvalid.selectedSources).toEqual([]);
      expect(onlyInvalid.omittedSources.map((s) => s.id)).toEqual(["bad"]);
      expect(onlyInvalid.note).toBeTruthy();

      const mixed = selectCompatibleRoutingGroup([
        { id: "bad", reader: invalidExcerpt },
        { id: "good", reader: valid },
      ]);
      expect(mixed.composition).toBeInstanceOf(RoutingComposition);
      expect(mixed.selectedSources.map((s) => s.id)).toEqual(["good"]);
      expect(mixed.omittedSources.map((s) => s.id)).toEqual(["bad"]);
      expect(mixed.note).toContain("Unlinked Excerpt");
    } finally {
      invalidExcerpt.dispose();
      valid.dispose();
    }
  });
});
