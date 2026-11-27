import { familyCatalog } from "./families";
import {
  TRANSPORT_MODES,
  type Manifest,
  type RoutingCellZoom,
  type RoutingCodec,
  type TransportMode,
} from "./index";

export type RoutingCapability = {
  storage: "cells";
  prefix: string;
  codec: RoutingCodec;
  zoom: RoutingCellZoom;
  zooms?: RoutingCellZoom[];
  overlayCodec?: "mld1";
};

/** Transport routing capability boundary for cell-based (including MLD) routing profiles. */
export function routingCapability(
  m: Manifest,
  profile: TransportMode,
): RoutingCapability | undefined {
  const p = m.transport?.profiles[profile];
  if (!p) return;
  return {
    storage: "cells",
    prefix: p.prefix,
    codec: p.codec,
    zoom: p.zoom,
    ...(p.zooms ? { zooms: p.zooms } : {}),
    ...(p.overlayCodec ? { overlayCodec: p.overlayCodec } : {}),
  };
}
export interface Dependency {
  family: string;
  schema: string;
  versions: number[];
  optional?: boolean;
  /** Only this travel mode requires this block family. */
  profile?: TransportMode;
}
export interface CapabilityDescription {
  available: boolean;
  dependencies: Dependency[];
  parameters: {
    profiles?: TransportMode[];
    maxBands?: number;
    maxSeconds?: number;
    maxOrigins?: number;
    maxDestinations?: number;
    maxPairs?: number;
    maxResults?: number;
    maxSpanDegrees?: number;
  };
}
/** Derived catalog v1: no archive migration or duplicate wire metadata required.
 * Coverage describes the source extract, not a promise of route completeness. */
export function operationCatalog(m: Manifest) {
  const routeProfiles = TRANSPORT_MODES.filter((p) => routingCapability(m, p));
  const routing = (profiles: TransportMode[]) =>
    profiles.map((profile) => {
      const p = routingCapability(m, profile)!;
      return {
        profile,
        family: p.prefix,
        schema: p.codec.replace(/\d+$/, ""),
        versions: [Number(p.codec.at(-1))],
      };
    });
  const has = (c: string) => m.capabilities.includes(c);
  const operations = {
    route: {
      available: routeProfiles.length > 0,
      dependencies: routing(routeProfiles),
      parameters: { profiles: routeProfiles },
    },
    isochrone: {
      available: routeProfiles.length > 0,
      dependencies: routing(routeProfiles),
      parameters: { profiles: routeProfiles, maxBands: 4, maxSeconds: 1800 },
    },
    matrix: {
      available: routeProfiles.length > 0,
      dependencies: routing(routeProfiles),
      parameters: {
        profiles: routeProfiles,
        maxOrigins: 50,
        maxDestinations: 50,
        maxPairs: 1000,
      },
    },
    search: {
      available: has("location-search"),
      dependencies: [
        { family: "search/locations", schema: "locations", versions: [1] },
      ],
      parameters: { maxResults: 30 },
    },
    reverse: {
      available: has("reverse-street"),
      dependencies: [
        { family: "search/streets", schema: "streets", versions: [1] },
      ],
      parameters: {},
    },
    peak: {
      available: has("peak-query"),
      dependencies: [{ family: "query/peaks", schema: "peaks", versions: [1] }],
      parameters: {},
    },
    features: {
      available: m.featureZoom !== undefined,
      dependencies: [
        {
          family: "features/{kind}",
          schema: "features",
          versions: [m.featureSchema ?? 1],
        },
      ],
      parameters: { maxResults: 500, maxSpanDegrees: 0.25 },
    },
    offline: {
      available: has("vector-rendering"),
      dependencies: [
        {
          family: "tile/{layer}",
          schema: "til",
          versions: [1, 2],
        },
        {
          family: "search/{locations,streets}",
          schema: "json",
          versions: [1],
          optional: true,
        },
        { family: "labels/*", schema: "json", versions: [1], optional: true },
        {
          family: "query/peaks",
          schema: "peaks",
          versions: [1],
          optional: true,
        },
      ],
      parameters: { profiles: [] },
    },
  } satisfies Record<string, CapabilityDescription>;
  return {
    version: 1 as const,
    snapshot: m.snapshot,
    families: familyCatalog(m),
    coverage: {
      bounds: m.bounds,
      polygon: m.selection?.polygon,
      completeness: "source-extract-only" as const,
      boundaryPolicy:
        m.selection?.boundaryPolicy ??
        "retained source objects; external connectivity unknown",
    },
    operations,
  };
}
