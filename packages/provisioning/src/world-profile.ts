import type { PackageSelection } from "./selection";
import { isWorldSelection } from "./world-selection";

export interface WorldProfile {
  version: 1;
  maxZoom: number;
  maxAdminLevel: number;
  water: boolean;
  places: boolean;
}
export function canCompactWorld(s: PackageSelection) {
  return (
    isWorldSelection(s.polygon) &&
    s.maxZoom <= 6 &&
    s.layers.every((l) => l === "water") &&
    s.featureKinds.every((k) => k === "boundaries") &&
    !s.profiles.length &&
    !s.search &&
    !s.reverse &&
    !s.aiScene &&
    !s.peaks &&
    !s.streetNames &&
    !s.pois
  );
}
export function worldProfile(s: PackageSelection): WorldProfile | undefined {
  if (!s.compactWorld) return;
  if (!canCompactWorld(s))
    throw new Error(
      "Compact world preparation requires a world selection at z0–6 with only water, places and administrative boundaries",
    );
  return {
    version: 1,
    maxZoom: s.maxZoom,
    maxAdminLevel: s.featureKinds.includes("boundaries")
      ? (s.boundaryMaxAdminLevel ?? 12)
      : 0,
    water: s.layers.includes("water"),
    places: s.placeNames,
  };
}
export function worldProfileNotes(p: WorldProfile) {
  const pixel = (2 * Math.PI * 6378137) / (256 * 2 ** p.maxZoom);
  return [
    `Compact OSM world profile v1: ${p.maxAdminLevel ? `administrative levels 1–${p.maxAdminLevel}` : "no administrative boundaries"}; ${p.places ? "city/town labels only" : "no place labels"}; ${p.water ? "lakes/reservoirs, river water polygons and named river lines" : "no inland water"}. Other place and water classes are omitted.`,
    `Geometry is generalized for z${p.maxZoom} before source storage. Polygon simplification uses a ${(pixel / 4) ** 2} square-metre Visvalingam–Whyatt area threshold in Web Mercator; invalid candidates, polar geometries and date-line crossings retain source geometry. Named river lines use quarter-pixel Douglas–Peucker distance tolerance. Components and holes remain. Different features are not jointly simplified, so shared borders may differ. Use source-detail preparation for precise area/border analysis.`,
    `Water polygons smaller than one z${p.maxZoom} pixel squared (${pixel ** 2} projected square metres) are omitted. Administrative polygons are never omitted because of size. Original OSM IDs and tags are retained; non-geometric subarea membership is not part of this profile.`,
  ];
}
