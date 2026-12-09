import {
  MAP_LAYERS,
  TRANSPORT_MODES,
  type MapLayer,
  type TransportMode,
} from "../../format/src/index";
import type {
  SnapshotAnnouncementContent,
  VerifiedSnapshotAnnouncement,
} from "../../format/src/snapshot-announcement";
import { FEATURE_KINDS, type FeatureKind } from "../../features/src/index";
import { NO_SIZE_LIMIT } from "./capacity";
import {
  isCanonicalCompatibilityTier,
  resolveBasecaseSnapshot,
  type CanonicalCompatibilityReport,
  type CanonicalCompatibilityTier,
  type LocalPbfSourceCandidate,
} from "./canonical-snapshot";
import { bounds as polygonBounds, validatePolygon } from "../../offline/src/geometry";
import type { PackageSelection } from "./selection";
import {
  buildCanonicalShardRecipe,
  parseZ5ShardId,
  shardBounds,
  type Bounds,
  type CanonicalShardProfile,
} from "./shards";
import { worldOverviewSelection } from "./world-overview";
import {
  CONTINENTS,
  DRIVING_ROUTING_RATIO,
  FULL_ROUTING_RATIO,
  FULL_STACK_RATIO,
  SEARCH_INDEX_RATIO,
  estimateZ5ShardBytes,
  getZ5LandCell,
  isValidContinentId,
  z5CellsByContinent,
  type ContinentId,
} from "./z5-land-mask";

export type BatchTemplateId =
  | "world-overview"
  | "world-ocean"
  | "world-geometry"
  | "world-geometry-driving"
  | "world-nav-driving"
  | "regional-nav"
  | "regional-full";

export const BATCH_TEMPLATE_IDS: readonly BatchTemplateId[] = [
  "world-overview",
  "world-ocean",
  "world-geometry",
  "world-geometry-driving",
  "world-nav-driving",
  "regional-nav",
  "regional-full",
] as const;

export type OceanScopeId = "world" | "all" | "emea" | ContinentId | "custom";

export interface OceanBasemapPlan {
  bounds: Bounds;
  minZoom: number;
  maxZoom: number;
  oceanSha256: string;
}

export interface BatchOverrides {
  minZoom?: number;
  maxZoom?: number;
  layers?: readonly MapLayer[];
  placeNames?: boolean;
  streetNames?: boolean;
  pois?: boolean;
  profiles?: readonly TransportMode[];
  search?: boolean;
  reverse?: boolean;
  peaks?: boolean;
  featureKinds?: readonly FeatureKind[];
  aiScene?: boolean;
  boundaryMaxAdminLevel?: number;
  maxBytes?: number;
}

export interface BatchShardMeta {
  /** Monthly canonical basecase revision (e.g. `"2026-12"`) when applicable. */
  canonicalRevision?: string;
  /** Compatibility classification relative to the active monthly canonical PBF pin. */
  compatibilityTier?: CanonicalCompatibilityTier;
  /** Full canonical compatibility classification report for PBF-backed batches. */
  canonicalCompatibility?: CanonicalCompatibilityReport;
  /** Whether the active monthly canonical PBF is cached locally. */
  canonicalCached?: boolean;
}

export interface BatchShardRequest {
  template: BatchTemplateId;
  scope?: "world" | "all" | "emea" | ContinentId | "continent" | "custom";
  continent?: ContinentId | "all" | "world" | "emea";
  shards?: readonly string[];
  polygon?: [number, number][];
  name?: string;
  /** Verified source snapshot hash (64 lowercase hex) for PBF-compiled builds; omitted for `world-ocean` / Natural Earth `world-overview`, or auto-resolved from cached canonical PBF via `activeCanonicalPin` + `localSources`. */
  snapshot?: string;
  /** Optional ocean source fingerprint — attached when `includeOcean === true` or `template === "world-ocean"`. */
  ocean?: { sha256: string };
  includeOcean?: boolean;
  /** Automatically prune `.osm-preparation` scratch after each completed shard (default true). */
  autoPruneScratch?: boolean;
  /** Automatically publish/refresh signed `kind:30065` Root Manifest on shard completion (default true). */
  autoUpdateManifest?: boolean;
  manifestCollection?: string;
  manifestRevision?: string;
  /** Skip canonical z5 shards already ready or queued (default true). */
  skipExistingShards?: boolean;
  existingShards?: Iterable<string>;
  /** Use Natural Earth overview when compiling `world-overview` without a Planet PBF. */
  useNaturalEarth?: boolean;
  /** Optional active verified (or content-only) `kind:30066` monthly canonical PBF announcement. */
  activeCanonicalPin?:
    | VerifiedSnapshotAnnouncement
    | SnapshotAnnouncementContent
    | null;
  /** Optional locally cached PBF sources used to auto-prefer the canonical monthly PBF when `snapshot` is omitted. */
  localSources?: ReadonlyArray<LocalPbfSourceCandidate>;
  /** Optional explicit monthly canonical basecase revision provenance (non-breaking). */
  canonicalRevision?: string;
  /** Optional explicit monthly basecase compatibility tier provenance (non-breaking). */
  compatibilityTier?: CanonicalCompatibilityTier;
  overrides?: BatchOverrides;
}

export interface BatchShardPlanItem {
  shard?: string;
  name: string;
  naturalEarth?: boolean;
  oceanBasemap?: OceanBasemapPlan;
  selection: PackageSelection;
  estimatedBytes: number;
  canonicalRevision?: string;
  compatibilityTier?: CanonicalCompatibilityTier;
  canonicalCompatibility?: CanonicalCompatibilityReport;
}

export interface BatchShardPlan {
  template: BatchTemplateId;
  scope: string;
  autoPruneScratch: boolean;
  autoUpdateManifest: boolean;
  manifestCollection: string;
  manifestRevision: string;
  skippedShards: string[];
  estimatedTotalBytes: number;
  items: BatchShardPlanItem[];
  canonicalRevision?: string;
  compatibilityTier?: CanonicalCompatibilityTier;
  canonicalCompatibility?: CanonicalCompatibilityReport;
  canonicalCached?: boolean;
  meta?: BatchShardMeta;
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const SHA256_RE = /^[a-f0-9]{64}$/;
const WORLD_BOUNDS: Bounds = [-180, -85, 180, 85];
const WORLD_RECT: [number, number][] = [
  [-180, -85],
  [180, -85],
  [180, 85],
  [-180, 85],
  [-180, -85],
];

const OCEAN_CONTINENT_ESTIMATE_MIB: Record<ContinentId | "emea", number> = {
  europe: 250,
  emea: 420,
  "north-america": 380,
  asia: 420,
  "south-america": 180,
  africa: 140,
  oceania: 240,
};

function clampBoundsToWorld(bbox: Bounds): Bounds {
  const west = Math.max(-180, Math.min(180, bbox[0]));
  const south = Math.max(-85, Math.min(85, bbox[1]));
  const east = Math.max(-180, Math.min(180, bbox[2]));
  const north = Math.max(-85, Math.min(85, bbox[3]));
  if (west >= east || south >= north) {
    throw new Error("Ocean basemap bounds must have positive width and height");
  }
  return [west, south, east, north];
}

function unionBounds(list: readonly Bounds[]): Bounds {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const [w, s, e, n] of list) {
    if (w < west) west = w;
    if (s < south) south = s;
    if (e > east) east = e;
    if (n > north) north = n;
  }
  return clampBoundsToWorld([west, south, east, north]);
}

function boundsToSelectionPolygon([w, s, e, n]: Bounds): [number, number][] {
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
  ];
}

/** Geographic `[west, south, east, north]` bounds covering a continent (or `"world"` / `"emea"`), clamped to `±85°`. */
export function oceanBoundsForScope(
  scope: "world" | "all" | "emea" | ContinentId,
): Bounds {
  if (scope === "world" || scope === "all") return [...WORLD_BOUNDS];
  if (scope === "emea") {
    const cells = [
      ...z5CellsByContinent("europe"),
      ...z5CellsByContinent("africa"),
    ];
    const [w, s, e, n] = unionBounds(cells.map((c) => c.bounds));
    // Extend east to 67.5° (x=21) to include Arabian Peninsula / Persian Gulf / Levant.
    return clampBoundsToWorld([w, s, Math.max(e, 67.5), n]);
  }
  const cells = z5CellsByContinent(scope);
  if (!cells.length) {
    throw new Error(`No canonical z5 land cells found for continent "${scope}"`);
  }
  return unionBounds(cells.map((c) => c.bounds));
}

function estimateOceanBasemapBytes(
  scope: "world" | "emea" | ContinentId | "custom",
  bbox: Bounds,
): number {
  if (scope === "world") return Math.round(1.2 * GIB);
  if (scope !== "custom") return OCEAN_CONTINENT_ESTIMATE_MIB[scope] * MIB;
  const lonSpan = Math.max(0.01, bbox[2] - bbox[0]);
  const latSpan = Math.max(0.01, bbox[3] - bbox[1]);
  const areaFraction = (lonSpan * latSpan) / (360 * 170);
  return Math.round(
    Math.max(16 * MIB, Math.min(1.2 * GIB, 1.2 * GIB * Math.pow(areaFraction, 0.6))),
  );
}

function defaultOceanName(
  scope: "world" | "emea" | ContinentId | "custom",
  minZoom: number,
  maxZoom: number,
): string {
  const zoomTag = `(z${minZoom}–${maxZoom})`;
  if (scope === "world") return `Global Ocean & Coastlines ${zoomTag}`;
  if (scope === "emea") return `EMEA Ocean & Coastlines ${zoomTag}`;
  if (scope === "custom") return `Regional Ocean & Coastlines ${zoomTag}`;
  const label = CONTINENTS.find((c) => c.id === scope)?.label ?? scope;
  return `${label} Ocean & Coastlines ${zoomTag}`;
}

function normalizeCustomPolygon(raw: readonly [number, number][]): [number, number][] {
  const pts: [number, number][] = raw.map(([x, y]) => [x, y]);
  if (pts.length >= 4) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-8) {
      pts.pop();
    }
  }
  validatePolygon(pts);
  return pts;
}

function validateTemplate(value: unknown): BatchTemplateId {
  if (
    typeof value !== "string" ||
    !BATCH_TEMPLATE_IDS.includes(value as BatchTemplateId)
  ) {
    throw new Error(
      `Unsupported batch template "${String(value)}". Expected one of: ${BATCH_TEMPLATE_IDS.join(", ")}`,
    );
  }
  return value as BatchTemplateId;
}

function defaultCollectionFor(
  template: BatchTemplateId,
  continent: ContinentId | "world" | "emea" | "custom",
): string {
  if (template === "world-ocean") {
    if (continent === "world") return "world-ocean";
    if (continent === "custom") return "regional-ocean";
    return `${continent}-ocean`;
  }
  if (template === "world-geometry") {
    return continent === "world" || continent === "custom"
      ? "world-geometry"
      : `${continent}-geometry`;
  }
  if (template === "world-geometry-driving") {
    return continent === "world" || continent === "custom"
      ? "world-geometry-driving"
      : `${continent}-geometry-driving`;
  }
  if (template === "world-nav-driving") {
    return continent === "world" || continent === "custom"
      ? "world-nav-driving"
      : `${continent}-nav-driving`;
  }
  if (template === "regional-full") return "regional-full";
  if (template === "regional-nav") return "regional-nav";
  return "atlas-v4";
}

function estimateSelectionShardBytes(
  shard: string,
  selection: PackageSelection,
): number {
  const geom = estimateZ5ShardBytes(shard, "geometry");
  if (selection.aiScene || (selection.featureKinds?.length ?? 0) > 0) {
    return Math.round(geom * FULL_STACK_RATIO);
  }
  const modes = new Set(selection.profiles ?? []);
  let routingRatio = 0;
  if (modes.has("driving")) routingRatio += DRIVING_ROUTING_RATIO;
  if (modes.has("cycling")) routingRatio += 0.48;
  if (modes.has("walking")) routingRatio += 0.54;
  if (modes.size === 3) routingRatio = FULL_ROUTING_RATIO;
  const searchRatio = selection.search || selection.reverse ? SEARCH_INDEX_RATIO : 0;
  return Math.round(geom * (1 + routingRatio + searchRatio));
}

function shardDisplayName(shard: string, prefix?: string): string {
  const cell = getZ5LandCell(shard);
  const shortLabel = cell
    ? cell.label.replace(/\s*\([^)]*\)$/, "").trim()
    : shard;
  const raw = prefix
    ? `${prefix} · ${shard}`
    : cell
      ? `${shard} · ${shortLabel}`
      : `Shard ${shard}`;
  return raw.slice(0, 80);
}

function normalizeShardList(rawShards: readonly string[]): string[] {
  if (!Array.isArray(rawShards) || rawShards.length === 0) {
    throw new Error("Provide at least one canonical z5/<x>/<y> shard");
  }
  if (rawShards.length > 320) {
    throw new Error("Batch queue supports at most 320 shards per request");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of rawShards) {
    parseZ5ShardId(s);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/**
 * Expand a Host Console v4 template (`world-overview`, `world-ocean`, `world-geometry`,
 * `world-geometry-driving`, `world-nav-driving`, `regional-nav`, `regional-full`)
 * into an ordered sequential build plan with `ocean: false` by default for PBF builds,
 * canonical `z5` shard determinism (`paddingCells: 1`), and scratch auto-prune defaults.
 */
export function buildBatchPlan(req: BatchShardRequest): BatchShardPlan {
  if (!req || typeof req !== "object") {
    throw new Error("Batch request must be an object");
  }
  const template = validateTemplate(req.template);
  const autoPruneScratch = req.autoPruneScratch !== false;
  const autoUpdateManifest = req.autoUpdateManifest !== false;
  const includeOcean = req.includeOcean === true;
  const ocean = includeOcean && req.ocean ? { sha256: req.ocean.sha256 } : undefined;
  const existing = new Set<string>(req.existingShards ?? []);
  const skipExisting = req.skipExistingShards !== false;
  const overrides = req.overrides ?? {};
  if (
    req.compatibilityTier !== undefined &&
    !isCanonicalCompatibilityTier(req.compatibilityTier)
  ) {
    throw new Error(
      `Invalid compatibilityTier "${String(req.compatibilityTier)}". Expected canonical-monthly, regional-extract, or unpinned`,
    );
  }
  const explicitCanonicalRevision =
    typeof req.canonicalRevision === "string" && req.canonicalRevision.trim()
      ? req.canonicalRevision.trim()
      : undefined;
  const explicitManifestRevision =
    typeof req.manifestRevision === "string" && req.manifestRevision.trim()
      ? req.manifestRevision.trim()
      : undefined;
  const defaultRevision =
    explicitManifestRevision ?? new Date().toISOString().slice(0, 10);

  const nonPbfItemProvenance = {
    ...(explicitCanonicalRevision !== undefined
      ? { canonicalRevision: explicitCanonicalRevision }
      : {}),
    ...(req.compatibilityTier !== undefined
      ? { compatibilityTier: req.compatibilityTier }
      : {}),
  };
  const nonPbfPlanProvenance =
    explicitCanonicalRevision !== undefined ||
    req.compatibilityTier !== undefined
      ? {
          ...nonPbfItemProvenance,
          meta: { ...nonPbfItemProvenance } as BatchShardMeta,
        }
      : {};

  let resolvedPbfBasecase: ReturnType<typeof resolveBasecaseSnapshot> | undefined;
  const getPbfBasecase = () => {
    if (!resolvedPbfBasecase) {
      resolvedPbfBasecase = resolveBasecaseSnapshot(
        req.localSources ?? [],
        req.activeCanonicalPin,
        req.snapshot,
      );
    }
    return resolvedPbfBasecase;
  };
  const requireSnapshot = (): string => {
    const resolved = getPbfBasecase().snapshot;
    if (typeof resolved !== "string" || !resolved.trim()) {
      throw new Error(`Template "${template}" requires a PBF source snapshot`);
    }
    return resolved;
  };
  const getPbfProvenance = () => {
    const basecase = getPbfBasecase();
    const canonicalCompatibility = basecase.compatibility;
    const canonicalRevision =
      explicitCanonicalRevision ?? canonicalCompatibility.revision;
    const compatibilityTier =
      req.compatibilityTier ?? canonicalCompatibility.tier;
    const canonicalCached = basecase.canonicalCached;
    const itemProvenance = {
      ...(canonicalRevision !== undefined ? { canonicalRevision } : {}),
      compatibilityTier,
      canonicalCompatibility,
    };
    const meta: BatchShardMeta = {
      ...itemProvenance,
      canonicalCached,
    };
    const manifestRevision =
      explicitManifestRevision ??
      (compatibilityTier === "canonical-monthly" && canonicalRevision
        ? canonicalRevision
        : defaultRevision);
    return {
      manifestRevision,
      itemProvenance,
      planProvenance: {
        ...itemProvenance,
        canonicalCached,
        meta,
      },
    };
  };

  if (template === "world-ocean") {
    if (
      req.ocean !== undefined &&
      (!req.ocean || typeof req.ocean.sha256 !== "string" || !SHA256_RE.test(req.ocean.sha256))
    ) {
      throw new Error("Invalid ocean source fingerprint");
    }
    const oceanSha256 =
      req.ocean?.sha256 ??
      (typeof req.snapshot === "string" && SHA256_RE.test(req.snapshot)
        ? req.snapshot
        : "0".repeat(64));
    const minZoom = overrides.minZoom ?? 0;
    const maxZoom = overrides.maxZoom ?? 14;
    if (
      !Number.isInteger(minZoom) ||
      !Number.isInteger(maxZoom) ||
      minZoom < 0 ||
      maxZoom > 16 ||
      minZoom > maxZoom
    ) {
      throw new Error("Ocean basemap zoom range must satisfy 0 <= minZoom <= maxZoom <= 16");
    }

    let resolvedScope: "world" | "emea" | ContinentId | "custom" = "world";
    let resolvedBounds: Bounds;
    if (Array.isArray(req.shards) && req.shards.length > 0) {
      const targetShards = normalizeShardList(req.shards);
      resolvedBounds = unionBounds(
        targetShards.map((s) => {
          const { z, x, y } = parseZ5ShardId(s);
          return shardBounds(z, x, y);
        }),
      );
      resolvedScope = "custom";
    } else if (Array.isArray(req.polygon) && req.polygon.length > 0) {
      const normalized = normalizeCustomPolygon(req.polygon);
      resolvedBounds = clampBoundsToWorld(polygonBounds(normalized));
      resolvedScope = "custom";
    } else {
      const scopeRaw =
        req.continent ??
        (req.scope === "continent" ? undefined : req.scope) ??
        "world";
      if (scopeRaw === "world" || scopeRaw === "all") {
        resolvedScope = "world";
        resolvedBounds = oceanBoundsForScope("world");
      } else if (scopeRaw === "emea") {
        resolvedScope = "emea";
        resolvedBounds = oceanBoundsForScope("emea");
      } else if (isValidContinentId(scopeRaw)) {
        resolvedScope = scopeRaw;
        resolvedBounds = oceanBoundsForScope(scopeRaw);
      } else if (scopeRaw === "custom") {
        throw new Error(
          'Template "world-ocean" with custom scope requires a polygon with at least 3 vertices or canonical z5 shards',
        );
      } else {
        throw new Error(`Invalid scope for world-ocean: ${String(scopeRaw)}`);
      }
    }

    const name =
      typeof req.name === "string" && req.name.trim()
        ? req.name.trim().slice(0, 80)
        : defaultOceanName(resolvedScope, minZoom, maxZoom);
    const collection =
      typeof req.manifestCollection === "string" && req.manifestCollection.trim()
        ? req.manifestCollection.trim()
        : defaultCollectionFor(template, resolvedScope);
    const estimatedBytes = estimateOceanBasemapBytes(resolvedScope, resolvedBounds);
    const oceanBasemap: OceanBasemapPlan = {
      bounds: resolvedBounds,
      minZoom,
      maxZoom,
      oceanSha256,
    };
    const selection: PackageSelection = {
      name,
      snapshot: oceanSha256,
      polygon: boundsToSelectionPolygon(resolvedBounds),
      minZoom,
      maxZoom,
      layers: ["water"],
      placeNames: false,
      streetNames: false,
      pois: false,
      profiles: [],
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: [],
      paddingCells: 0,
      maxBytes: overrides.maxBytes ?? NO_SIZE_LIMIT,
      ocean: { sha256: oceanSha256 },
    };

    return {
      template,
      scope: resolvedScope,
      autoPruneScratch,
      autoUpdateManifest: false,
      manifestCollection: collection,
      manifestRevision: defaultRevision,
      skippedShards: [],
      estimatedTotalBytes: estimatedBytes,
      ...nonPbfPlanProvenance,
      items: [
        {
          name,
          oceanBasemap,
          selection,
          estimatedBytes,
          ...nonPbfItemProvenance,
        },
      ],
    };
  }

  if (template === "world-overview") {
    const name =
      typeof req.name === "string" && req.name.trim()
        ? req.name.trim().slice(0, 80)
        : "World Overview (z0–6)";
    const collection =
      typeof req.manifestCollection === "string" && req.manifestCollection.trim()
        ? req.manifestCollection.trim()
        : "world-overview";
    if (req.useNaturalEarth) {
      return {
        template,
        scope: "world",
        autoPruneScratch,
        autoUpdateManifest: false,
        manifestCollection: collection,
        manifestRevision: defaultRevision,
        skippedShards: [],
        estimatedTotalBytes: 110 * MIB,
        ...nonPbfPlanProvenance,
        items: [
          {
            name,
            naturalEarth: true,
            selection: worldOverviewSelection(name),
            estimatedBytes: 110 * MIB,
            ...nonPbfItemProvenance,
          },
        ],
      };
    }
    const pbfProvenance = getPbfProvenance();
    const selection: PackageSelection = {
      name,
      snapshot: requireSnapshot(),
      polygon: WORLD_RECT,
      minZoom: 0,
      maxZoom: overrides.maxZoom ?? 6,
      layers: ["water"],
      placeNames: overrides.placeNames ?? true,
      streetNames: false,
      pois: false,
      profiles: [],
      search: false,
      reverse: false,
      peaks: false,
      featureKinds: ["boundaries"],
      boundaryMaxAdminLevel: overrides.boundaryMaxAdminLevel ?? 4,
      compactWorld: true,
      paddingCells: 0,
      maxBytes: overrides.maxBytes ?? NO_SIZE_LIMIT,
      ...(ocean ? { ocean } : {}),
    };
    return {
      template,
      scope: "world",
      autoPruneScratch,
      autoUpdateManifest: false,
      manifestCollection: collection,
      manifestRevision: pbfProvenance.manifestRevision,
      skippedShards: [],
      estimatedTotalBytes: 115 * MIB,
      ...pbfProvenance.planProvenance,
      items: [
        {
          name,
          selection,
          estimatedBytes: 115 * MIB,
          ...pbfProvenance.itemProvenance,
        },
      ],
    };
  }

  if (
    template === "world-geometry" ||
    template === "world-geometry-driving" ||
    template === "world-nav-driving"
  ) {
    const profile: CanonicalShardProfile =
      template === "world-geometry-driving"
        ? "driving"
        : template === "world-nav-driving"
          ? "driving-nav"
          : "display";
    const defaultProfiles: readonly TransportMode[] =
      profile === "display" ? [] : ["driving"];
    const defaultSearch = profile === "driving-nav";
    const defaultReverse = profile === "driving-nav";

    let resolvedScope: ContinentId | "world" | "custom" = "world";
    let targetShards: string[];
    if (Array.isArray(req.shards) && req.shards.length > 0) {
      targetShards = normalizeShardList(req.shards);
      resolvedScope = "custom";
    } else {
      const scopeRaw = req.continent ?? req.scope ?? "world";
      if (scopeRaw === "world" || scopeRaw === "all") {
        resolvedScope = "world";
        targetShards = z5CellsByContinent("world").map((c) => c.shard);
      } else if (isValidContinentId(scopeRaw)) {
        resolvedScope = scopeRaw;
        targetShards = z5CellsByContinent(scopeRaw).map((c) => c.shard);
      } else {
        throw new Error(`Invalid continent or scope: ${String(scopeRaw)}`);
      }
    }

    const pbfProvenance = getPbfProvenance();
    const skippedShards: string[] = [];
    const items: BatchShardPlanItem[] = [];
    let estimatedTotalBytes = 0;

    for (const shard of targetShards) {
      if (skipExisting && existing.has(shard)) {
        skippedShards.push(shard);
        continue;
      }
      const name = shardDisplayName(
        shard,
        typeof req.name === "string" && req.name.trim()
          ? req.name.trim().slice(0, 48)
          : undefined,
      );
      const recipe = buildCanonicalShardRecipe({
        shard,
        snapshot: requireSnapshot(),
        profile,
        name,
        minZoom: overrides.minZoom ?? 5,
        maxZoom: overrides.maxZoom ?? 16,
        layers: overrides.layers ?? MAP_LAYERS,
        placeNames: overrides.placeNames ?? true,
        streetNames: overrides.streetNames ?? true,
        pois: overrides.pois ?? true,
        profiles: overrides.profiles ?? defaultProfiles,
        search: overrides.search ?? defaultSearch,
        reverse: overrides.reverse ?? defaultReverse,
        peaks: overrides.peaks ?? true,
        featureKinds: overrides.featureKinds ?? [],
        aiScene: overrides.aiScene ?? false,
        boundaryMaxAdminLevel: overrides.boundaryMaxAdminLevel,
        maxBytes: overrides.maxBytes ?? NO_SIZE_LIMIT,
        ...(ocean ? { ocean } : {}),
      });
      const est = estimateSelectionShardBytes(shard, recipe.selection);
      estimatedTotalBytes += est;
      items.push({
        shard,
        name: recipe.selection.name,
        selection: recipe.selection,
        estimatedBytes: est,
        ...pbfProvenance.itemProvenance,
      });
    }

    const collection =
      typeof req.manifestCollection === "string" && req.manifestCollection.trim()
        ? req.manifestCollection.trim()
        : defaultCollectionFor(template, resolvedScope);

    return {
      template,
      scope: resolvedScope,
      autoPruneScratch,
      autoUpdateManifest,
      manifestCollection: collection,
      manifestRevision: pbfProvenance.manifestRevision,
      skippedShards,
      estimatedTotalBytes,
      ...pbfProvenance.planProvenance,
      items,
    };
  }

  // regional-nav | regional-full
  const pbfProvenance = getPbfProvenance();
  const isFull = template === "regional-full";
  const shardProfile: CanonicalShardProfile = isFull ? "full" : "navigation";
  const collection =
    typeof req.manifestCollection === "string" && req.manifestCollection.trim()
      ? req.manifestCollection.trim()
      : defaultCollectionFor(template, "custom");

  if (Array.isArray(req.shards) && req.shards.length > 0) {
    const targetShards = normalizeShardList(req.shards);
    const skippedShards: string[] = [];
    const items: BatchShardPlanItem[] = [];
    let estimatedTotalBytes = 0;

    for (const shard of targetShards) {
      if (skipExisting && existing.has(shard)) {
        skippedShards.push(shard);
        continue;
      }
      const name =
        targetShards.length === 1 &&
        typeof req.name === "string" &&
        req.name.trim()
          ? req.name.trim().slice(0, 80)
          : shardDisplayName(
              shard,
              typeof req.name === "string" && req.name.trim()
                ? req.name.trim().slice(0, 48)
                : undefined,
            );
      const recipe = buildCanonicalShardRecipe({
        shard,
        snapshot: requireSnapshot(),
        profile: shardProfile,
        name,
        minZoom: overrides.minZoom ?? 5,
        maxZoom: overrides.maxZoom ?? 16,
        ...(overrides.layers ? { layers: overrides.layers } : {}),
        ...(overrides.placeNames !== undefined
          ? { placeNames: overrides.placeNames }
          : {}),
        ...(overrides.streetNames !== undefined
          ? { streetNames: overrides.streetNames }
          : {}),
        ...(overrides.pois !== undefined ? { pois: overrides.pois } : {}),
        ...(overrides.profiles ? { profiles: overrides.profiles } : {}),
        ...(overrides.search !== undefined ? { search: overrides.search } : {}),
        ...(overrides.reverse !== undefined
          ? { reverse: overrides.reverse }
          : {}),
        ...(overrides.peaks !== undefined ? { peaks: overrides.peaks } : {}),
        ...(overrides.featureKinds
          ? { featureKinds: overrides.featureKinds }
          : {}),
        ...(overrides.aiScene !== undefined
          ? { aiScene: overrides.aiScene }
          : {}),
        ...(overrides.boundaryMaxAdminLevel !== undefined
          ? { boundaryMaxAdminLevel: overrides.boundaryMaxAdminLevel }
          : {}),
        maxBytes: overrides.maxBytes ?? NO_SIZE_LIMIT,
        ...(ocean ? { ocean } : {}),
      });
      const est = estimateSelectionShardBytes(shard, recipe.selection);
      estimatedTotalBytes += est;
      items.push({
        shard,
        name: recipe.selection.name,
        selection: recipe.selection,
        estimatedBytes: est,
        ...pbfProvenance.itemProvenance,
      });
    }

    return {
      template,
      scope: "custom",
      autoPruneScratch,
      autoUpdateManifest,
      manifestCollection: collection,
      manifestRevision: pbfProvenance.manifestRevision,
      skippedShards,
      estimatedTotalBytes,
      ...pbfProvenance.planProvenance,
      items,
    };
  }

  if (!Array.isArray(req.polygon) || req.polygon.length < 3) {
    throw new Error(
      `Template "${template}" requires canonical z5 shards or a polygon with at least 3 vertices`,
    );
  }
  const name =
    typeof req.name === "string" && req.name.trim()
      ? req.name.trim().slice(0, 80)
      : isFull
        ? "Regional Full Stack"
        : "Regional Nav + Search";

  const selection: PackageSelection = {
    name,
    snapshot: requireSnapshot(),
    polygon: req.polygon,
    minZoom: overrides.minZoom ?? 0,
    maxZoom: overrides.maxZoom ?? 16,
    layers: [...(overrides.layers ?? MAP_LAYERS)],
    placeNames: overrides.placeNames ?? true,
    streetNames: overrides.streetNames ?? true,
    pois: overrides.pois ?? true,
    profiles: [...(overrides.profiles ?? TRANSPORT_MODES)],
    search: overrides.search ?? true,
    reverse: overrides.reverse ?? true,
    peaks: overrides.peaks ?? true,
    featureKinds: [...(overrides.featureKinds ?? (isFull ? FEATURE_KINDS : []))],
    ...(overrides.aiScene ?? isFull ? { aiScene: true } : {}),
    ...(overrides.boundaryMaxAdminLevel !== undefined
      ? { boundaryMaxAdminLevel: overrides.boundaryMaxAdminLevel }
      : {}),
    paddingCells: 1,
    maxBytes: overrides.maxBytes ?? NO_SIZE_LIMIT,
    ...(ocean ? { ocean } : {}),
  };

  return {
    template,
    scope: "custom",
    autoPruneScratch,
    autoUpdateManifest: false,
    manifestCollection: collection,
    manifestRevision: pbfProvenance.manifestRevision,
    skippedShards: [],
    estimatedTotalBytes: isFull ? 5 * 1024 * MIB : Math.round(2.5 * 1024 * MIB),
    ...pbfProvenance.planProvenance,
    items: [
      {
        name,
        selection,
        estimatedBytes: isFull ? 5 * 1024 * MIB : Math.round(2.5 * 1024 * MIB),
        ...pbfProvenance.itemProvenance,
      },
    ],
  };
}
