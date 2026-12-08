import {
  federationIdentity,
  ownsRoutingCell,
} from "../../format/src/routing-contract";
import { AtlasReader } from "../../format/src/reader";
import {
  TRANSPORT_MODES,
  type Manifest,
  type TransportMode,
} from "../../format/src/index";
import { inside, selectedCell } from "../../offline/src/geometry";
import { profilePrefix, validateTransport } from "./index";
import {
  checkRoutingCodec,
  ownsRoutingMacroCell,
  parseRoutingCellKey,
  readerHasOverlay,
  readRoutingCell,
  type CellRead,
} from "./paged";

export interface RoutingCellProvider {
  snapshot: string;
  prefix(mode: TransportMode): string;
  read(key: string): Promise<CellRead>;
}

export function singleRoutingSource(reader: AtlasReader): RoutingCellProvider {
  return {
    snapshot: reader.index.manifest.snapshot,
    prefix: (mode) => profilePrefix(reader, mode),
    read: (key) => readRoutingCell(reader, key),
  };
}

export function graphIdentity(manifest: Manifest) {
  return (
    (manifest.transport?.federation
      ? federationIdentity(manifest.transport.federation)
      : undefined) ??
    manifest.transport?.graphSnapshot ??
    (!manifest.selection && manifest.transport ? manifest.snapshot : undefined)
  );
}

export function routingCompatibility(manifests: Manifest[]) {
  const maps = manifests.filter((m) => m.transport);
  const identity = maps[0] ? graphIdentity(maps[0]) : undefined;
  const compatible =
    !!identity && maps.every((m) => graphIdentity(m) === identity);
  const kind = maps.every((m) => m.transport?.federation)
    ? "osm-source"
    : "shared-graph";
  const profiles = TRANSPORT_MODES.filter((mode) =>
    maps.some((m) => m.transport?.profiles[mode]),
  );
  const partialProfiles = profiles.filter((mode) =>
    maps.some((m) => !m.transport?.profiles[mode]),
  );
  const message = !maps.length
    ? "No selected map supplies routing."
    : !compatible
      ? "Routing sources are not compatible: use independent RCL3/RCL4 extracts of the same OSM source revision and routing contract, or legacy excerpts from one shared compiled graph."
      : `${maps.length} routing map${maps.length === 1 ? "" : "s"} · ${kind === "osm-source" ? "independent builds from one OSM revision" : "shared compiled graph"}. Cells and overlaps are checked as routes load.${partialProfiles.length ? ` ${partialProfiles.join(", ")} is unavailable in some maps; routes may need more coverage.` : ""}`;
  return {
    compatible,
    kind: kind as "osm-source" | "shared-graph",
    identity,
    profiles,
    partialProfiles,
    message,
  };
}

function coversMacroSelection(
  polygon: [number, number][],
  z: number,
  x: number,
  y: number,
  paddingCells: number,
) {
  if (z === 14) return selectedCell(polygon, 14, x, y, paddingCells);
  const shift = 14 - z;
  const x0 = x << shift;
  const x1 = ((x + 1) << shift) - 1;
  const y0 = y << shift;
  const y1 = ((y + 1) << shift) - 1;
  return (
    selectedCell(polygon, 14, x0, y0, paddingCells) &&
    selectedCell(polygon, 14, x1, y0, paddingCells) &&
    selectedCell(polygon, 14, x0, y1, paddingCells) &&
    selectedCell(polygon, 14, x1, y1, paddingCells)
  );
}

/** RCL3/RCL4: independently compiled extracts of one OSM authority revision and contract.
 * RCL2: immutable excerpts of one compiled graph. Overlap is checked before
 * choosing an owner; display priority never decides routing ownership. */
export class RoutingComposition implements RoutingCellProvider {
  readonly snapshot: string;
  readonly compatibility: "osm-source" | "shared-graph";
  readonly sourceSnapshots: string[];
  readonly served = new Map<string, { source: string; bytes: number }>();

  constructor(readonly sources: { id: string; reader: AtlasReader }[]) {
    if (!sources.length)
      throw new Error("Select at least one map with transport data.");
    const compatibility = routingCompatibility(
      sources.map((s) => s.reader.index.manifest),
    );
    if (!compatibility.compatible) throw new Error(compatibility.message);
    this.compatibility = compatibility.kind;
    this.sourceSnapshots = [
      ...new Set(sources.map((s) => s.reader.index.manifest.snapshot)),
    ].sort();
    this.snapshot = compatibility.identity!;
  }

  prefix(mode: TransportMode) {
    validateTransport(mode);
    const available = this.sources.filter(
      (s) => s.reader.index.manifest.transport?.profiles[mode],
    );
    if (!available.length)
      throw new Error(`No selected map supplies ${mode} routing.`);
    return profilePrefix(available[0]!.reader, mode);
  }

  private sourcePolygon(m: Manifest): [number, number][] {
    const [w, s, e, n] = m.bounds;
    return (
      m.selection?.polygon ?? [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
      ]
    );
  }

  private coversSingleSource(
    reader: AtlasReader,
    mode: TransportMode,
    z: number,
    x: number,
    y: number,
    requireOverlay: boolean,
    prefix: string,
  ) {
    const m = reader.index.manifest;
    if (!m.transport?.profiles[mode]) return false;
    if (requireOverlay && !readerHasOverlay(reader, prefix, z)) return false;
    if (m.transport.federation) {
      const owns =
        z === 14
          ? ownsRoutingCell(m.transport.federation, x, y)
          : ownsRoutingMacroCell(m.transport.federation, z, x, y);
      if (!owns) return false;
    }
    return coversMacroSelection(
      this.sourcePolygon(m),
      z,
      x,
      y,
      m.selection?.routingPaddingCells ?? 0,
    );
  }

  /** True iff every z14 child cell of `(z, x, y)` is covered by at least one compatible source. */
  private unionCoversMacroCell(
    mode: TransportMode,
    prefix: string,
    z: number,
    x: number,
    y: number,
  ): boolean {
    if (z === 14) {
      return this.sources.some(({ reader }) =>
        this.coversSingleSource(reader, mode, 14, x, y, false, prefix),
      );
    }
    const childZ = z === 8 ? 11 : 14;
    const bx = x << 3;
    const by = y << 3;
    for (let dx = 0; dx < 8; dx++) {
      for (let dy = 0; dy < 8; dy++) {
        const cx = bx + dx;
        const cy = by + dy;
        const single = this.sources.some(({ reader }) =>
          this.coversSingleSource(reader, mode, childZ, cx, cy, false, prefix),
        );
        if (single) continue;
        if (
          childZ === 14 ||
          !this.unionCoversMacroCell(mode, prefix, childZ, cx, cy)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  async read(key: string): Promise<CellRead> {
    const parsed = parseRoutingCellKey(key);
    const modeMatch = /^routing\/(walking|cycling|driving)\/cells$/.exec(
      parsed?.prefix ?? "",
    );
    if (!parsed || !modeMatch)
      throw new Error("Invalid composition routing cell");
    const mode = modeMatch[1] as TransportMode;
    const { prefix, z, x, y } = parsed;
    const isOverlay = z === 11 || z === 8;

    for (const { reader } of this.sources) {
      if (
        reader.options.purposes &&
        !reader.options.purposes.includes("routing")
      )
        throw new Error("Routing is disabled");
    }

    if (
      isOverlay &&
      !this.sources.some(({ reader }) => readerHasOverlay(reader, prefix, z))
    ) {
      return { empty: true, noOverlay: true, fetchedBytes: 0 };
    }

    let sources = this.sources.filter(({ reader }) =>
      this.coversSingleSource(reader, mode, z, x, y, isOverlay, prefix),
    );
    let unionOverlay = false;

    // Allow verified z11/z8 MLD macro-cells straddling chunk seams whenever the union of
    // selected chunks covers all underlying z14 cells (so shortcut unpacking always succeeds)
    // and at least one chunk owns the complete federation macro-cell.
    if (
      isOverlay &&
      !sources.length &&
      this.sources.length > 1 &&
      this.unionCoversMacroCell(mode, prefix, z, x, y)
    ) {
      sources = this.sources.filter(({ reader }) => {
        const m = reader.index.manifest;
        if (!m.transport?.profiles[mode]) return false;
        if (!readerHasOverlay(reader, prefix, z)) return false;
        if (
          m.transport.federation &&
          !ownsRoutingMacroCell(m.transport.federation, z, x, y)
        )
          return false;
        return selectedCell(this.sourcePolygon(m), z, x, y, 1);
      });
      unionOverlay = sources.length > 0;
    }

    if (!sources.length) {
      if (isOverlay) return { empty: true, fetchedBytes: 0 };
      return {
        missing: true,
        reason:
          "The route needs complete routing cells outside the selected composition. Add a covering map with a compatible OSM source revision and routing contract (or the same legacy graph).",
        fetchedBytes: 0,
      };
    }

    // Query all covering sources concurrently to verify overlap hashes in parallel.
    let unavailable = false;
    const spatialResults = await Promise.all(
      sources.map(async (source) => {
        try {
          const blocks = await source.reader.spatial(prefix, z, x, x, y, y);
          return {
            ok: true as const,
            source,
            block: blocks.find((b) => b.key === key),
          };
        } catch (e) {
          if (!transportFailure(source.reader, e)) throw e;
          unavailable = true;
          return { ok: false as const, source, block: undefined };
        }
      }),
    );

    const allCandidates = spatialResults
      .filter((r) => r.ok)
      .map((r) => ({ ...r.source, block: r.block }));
    const candidates = unionOverlay
      ? allCandidates.filter((c) => c.block)
      : allCandidates;

    const hashes = new Set(candidates.map((c) => c.block?.hash ?? "empty"));
    if (hashes.size > 1)
      throw new Error(
        `Conflicting cells in the routing composition: ${key}. Source revision, topology, costs or restrictions disagree.`,
      );
    if (unionOverlay && !candidates.length) {
      return { empty: true, fetchedBytes: 0 };
    }
    if (candidates.length && !candidates[0]!.block)
      return { empty: true, fetchedBytes: 0 };
    candidates.sort(
      (a, b) =>
        Number(b.reader.cache.has(key)) - Number(a.reader.cache.has(key)),
    );
    for (const candidate of candidates) {
      const before = candidate.reader.bytesByPurpose.routing;
      try {
        const bytes = await candidate.reader.block(key),
          fetchedBytes = candidate.reader.bytesByPurpose.routing - before;
        checkRoutingCodec(candidate.reader, key, bytes);
        this.served.set(key, { source: candidate.id, bytes: fetchedBytes });
        return { bytes, fetchedBytes };
      } catch (e) {
        if (!transportFailure(candidate.reader, e)) throw e;
        unavailable = true;
      }
    }
    if (isOverlay && sources.every((s) => s.reader.offline)) {
      return { empty: true, fetchedBytes: 0 };
    }
    return {
      missing: true,
      reason: unavailable
        ? "A needed cell is unavailable from the selected hosts or cache."
        : "Routing cell unavailable.",
      fetchedBytes: 0,
    };
  }
}

function transportFailure(reader: AtlasReader, error: unknown) {
  return (
    (reader.offline &&
      error instanceof Error &&
      error.message.startsWith("Not cached:")) ||
    (error instanceof TypeError && /fetch|network|load/i.test(error.message))
  );
}

export interface CompatibleRoutingSelection {
  composition?: RoutingComposition;
  selectedSources: { id: string; reader: AtlasReader }[];
  omittedSources: { id: string; snapshot: string; name: string }[];
  note?: string;
}

function pointInBounds(
  point: [number, number],
  bounds: [number, number, number, number],
): boolean {
  const [lon, lat] = point;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
  const [w, s, e, n] = bounds;
  return lon >= w && lon <= e && lat >= s && lat <= n;
}

function sourceCoversPoint(
  manifest: Manifest,
  point: [number, number],
): boolean {
  if (!pointInBounds(point, manifest.bounds)) return false;
  if (
    manifest.transport?.federation &&
    !pointInBounds(point, manifest.transport.federation.completeBounds)
  ) {
    return false;
  }
  if (
    manifest.selection?.polygon &&
    manifest.selection.polygon.length >= 3 &&
    !inside(point, manifest.selection.polygon)
  ) {
    return false;
  }
  return true;
}

function countCoveredPoints(
  group: { id: string; reader: AtlasReader }[],
  queryPoints: [number, number][],
): number {
  let covered = 0;
  for (const point of queryPoints) {
    if (group.some((s) => sourceCoversPoint(s.reader.index.manifest, point))) {
      covered++;
    }
  }
  return covered;
}

function formatOmittedNote(
  selectedCount: number,
  omittedSources: { id: string; snapshot: string; name: string }[],
): string {
  const mapWord = selectedCount === 1 ? "map" : "maps";
  const revWord = omittedSources.length === 1 ? "revision" : "revisions";
  const maxNames = 3;
  const labels = omittedSources
    .slice(0, maxNames)
    .map((s) => s.name.trim() || s.id);
  const remainder = omittedSources.length - labels.length;
  const omittedSummary =
    remainder > 0
      ? `${labels.join(", ")}, +${remainder} more`
      : labels.join(", ");
  return `Routing via ${selectedCount} compatible ${mapWord} (omitted ${omittedSources.length} incompatible ${revWord}: ${omittedSummary})`;
}

/**
 * Partition transport-capable sources by `graphIdentity(manifest)` and choose the best
 * strictly single-revision compatible group without silently mixing incompatible graphs.
 */
export function selectCompatibleRoutingGroup(
  sources: { id: string; reader: AtlasReader }[],
  queryPoints?: [number, number][],
): CompatibleRoutingSelection {
  const transportSources = sources.filter(
    (s) => !!s.reader.index.manifest.transport,
  );
  if (!transportSources.length) {
    return {
      selectedSources: [],
      omittedSources: [],
      note: "No selected map supplies routing.",
    };
  }

  const groupMap = new Map<string, { id: string; reader: AtlasReader }[]>();
  const unidentifiable: { id: string; reader: AtlasReader }[] = [];
  for (const source of transportSources) {
    const identity = graphIdentity(source.reader.index.manifest);
    if (!identity) {
      unidentifiable.push(source);
      continue;
    }
    const existing = groupMap.get(identity);
    if (existing) existing.push(source);
    else groupMap.set(identity, [source]);
  }

  const groups = [...groupMap.values()];
  if (!groups.length) {
    return {
      selectedSources: [],
      omittedSources: unidentifiable.map((s) => ({
        id: s.id,
        snapshot: s.reader.index.manifest.snapshot,
        name: s.reader.index.manifest.name,
      })),
      note: "No selected map supplies a compatible routing graph.",
    };
  }

  let chosen: { id: string; reader: AtlasReader }[];
  if (groups.length === 1) {
    chosen = groups[0]!;
  } else if (queryPoints?.length) {
    const scored = groups.map((group, priority) => ({
      group,
      priority,
      covered: countCoveredPoints(group, queryPoints),
    }));
    const fullCoverage = scored.find((g) => g.covered === queryPoints.length);
    if (fullCoverage) {
      // `scored` preserves caller priority order, so the first full-coverage group has highest priority.
      chosen = fullCoverage.group;
    } else {
      scored.sort(
        (a, b) =>
          b.covered - a.covered ||
          b.group.length - a.group.length ||
          a.priority - b.priority,
      );
      chosen = scored[0]!.group;
    }
  } else {
    const ranked = groups.map((group, priority) => ({ group, priority }));
    ranked.sort(
      (a, b) => b.group.length - a.group.length || a.priority - b.priority,
    );
    chosen = ranked[0]!.group;
  }

  const chosenSet = new Set(chosen);
  const omittedSources = transportSources
    .filter((s) => !chosenSet.has(s))
    .map((s) => ({
      id: s.id,
      snapshot: s.reader.index.manifest.snapshot,
      name: s.reader.index.manifest.name,
    }));

  const composition = new RoutingComposition(chosen);
  if (!omittedSources.length) {
    return {
      composition,
      selectedSources: chosen,
      omittedSources: [],
    };
  }

  return {
    composition,
    selectedSources: chosen,
    omittedSources,
    note: formatOmittedNote(chosen.length, omittedSources),
  };
}
