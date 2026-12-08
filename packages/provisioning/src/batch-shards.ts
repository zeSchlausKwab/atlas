import {
  MAP_LAYERS,
  TRANSPORT_MODES,
  type MapLayer,
  type TransportMode,
} from "../../format/src/index";
import { FEATURE_KINDS, type FeatureKind } from "../../features/src/index";
import { NO_SIZE_LIMIT } from "./capacity";
import type { PackageSelection } from "./selection";
import {
  buildCanonicalShardRecipe,
  parseZ5ShardId,
  type CanonicalShardProfile,
} from "./shards";
import { worldOverviewSelection } from "./world-overview";
import {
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
  | "world-geometry"
  | "world-geometry-driving"
  | "world-nav-driving"
  | "regional-nav"
  | "regional-full";

export const BATCH_TEMPLATE_IDS: readonly BatchTemplateId[] = [
  "world-overview",
  "world-geometry",
  "world-geometry-driving",
  "world-nav-driving",
  "regional-nav",
  "regional-full",
] as const;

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

export interface BatchShardRequest {
  template: BatchTemplateId;
  scope?: "world" | "all" | ContinentId | "custom";
  continent?: ContinentId | "all" | "world";
  shards?: readonly string[];
  polygon?: [number, number][];
  name?: string;
  /** Verified source snapshot hash (64 lowercase hex) for PBF-compiled builds. */
  snapshot: string;
  /** Optional ocean source fingerprint — ONLY attached when `includeOcean === true` (default false). */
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
  overrides?: BatchOverrides;
}

export interface BatchShardPlanItem {
  shard?: string;
  name: string;
  naturalEarth?: boolean;
  selection: PackageSelection;
  estimatedBytes: number;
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
}

const MIB = 1024 * 1024;
const WORLD_RECT: [number, number][] = [
  [-180, -85],
  [180, -85],
  [180, 85],
  [-180, 85],
  [-180, -85],
];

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
  continent: ContinentId | "world" | "custom",
): string {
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
 * Expand a Host Console v4 template (`world-overview`, `world-geometry`,
 * `world-geometry-driving`, `world-nav-driving`, `regional-nav`, `regional-full`)
 * into an ordered sequential build plan with `ocean: false` by default,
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
  const revision =
    typeof req.manifestRevision === "string" && req.manifestRevision.trim()
      ? req.manifestRevision.trim()
      : new Date().toISOString().slice(0, 10);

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
        manifestRevision: revision,
        skippedShards: [],
        estimatedTotalBytes: 110 * MIB,
        items: [
          {
            name,
            naturalEarth: true,
            selection: worldOverviewSelection(name),
            estimatedBytes: 110 * MIB,
          },
        ],
      };
    }
    const selection: PackageSelection = {
      name,
      snapshot: req.snapshot,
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
      manifestRevision: revision,
      skippedShards: [],
      estimatedTotalBytes: 115 * MIB,
      items: [{ name, selection, estimatedBytes: 115 * MIB }],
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
        snapshot: req.snapshot,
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
      manifestRevision: revision,
      skippedShards,
      estimatedTotalBytes,
      items,
    };
  }

  // regional-nav | regional-full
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
        snapshot: req.snapshot,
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
      });
    }

    return {
      template,
      scope: "custom",
      autoPruneScratch,
      autoUpdateManifest,
      manifestCollection: collection,
      manifestRevision: revision,
      skippedShards,
      estimatedTotalBytes,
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
    snapshot: req.snapshot,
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
    manifestRevision: revision,
    skippedShards: [],
    estimatedTotalBytes: isFull ? 5 * 1024 * MIB : Math.round(2.5 * 1024 * MIB),
    items: [
      {
        name,
        selection,
        estimatedBytes: isFull ? 5 * 1024 * MIB : Math.round(2.5 * 1024 * MIB),
      },
    ],
  };
}
