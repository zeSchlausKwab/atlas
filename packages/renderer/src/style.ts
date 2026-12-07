/** Portable paint only. Data subscriptions and camera state are separate contracts. */
export const PAINT_CLASSES = [
  "land",
  "water",
  "buildings",
  "roads",
  "majorRoads",
  "paths",
  "railways",
  "peaks",
] as const;
export type PaintClass = (typeof PAINT_CLASSES)[number];

export interface MapStyle {
  version: 1;
  name: string;
  background: string;
  colors: Record<PaintClass, string>;
  widths: {
    roads: number;
    paths: number;
    railways: number;
    water: number;
    buildingEdges: number;
  };
  labels: { color: string; halo: string; scale: number };
}

/** Canonical 64-slot semantic GPU palette indices matching `crates/renderer/src/lib.rs`. */
export const PALETTE_SIZE = 64 as const;

export const PALETTE_SLOTS = {
  LAND_GENERIC: 0,
  LAND_FOREST: 1,
  LAND_PARK: 2,
  LAND_GRASS: 3,
  LAND_FARMLAND: 4,
  LAND_RESIDENTIAL: 5,
  LAND_COMMERCIAL: 6,
  LAND_INDUSTRIAL: 7,
  LAND_ROCK: 8,
  LAND_GLACIER: 9,
  LAND_SAND: 10,
  LAND_WETLAND: 11,
  LAND_CEMETERY: 12,
  LAND_MILITARY: 13,
  LAND_AERODROME: 14,
  LAND_LEISURE: 15,

  WATER_GENERIC: 16,
  WATER_OCEAN: 17,
  WATER_LAKE: 18,
  WATER_RIVERBANK: 19,
  WATER_RIVER: 20,
  WATER_STREAM: 21,
  WATER_DOCK: 22,
  WATER_POOL: 23,

  BLDG_GENERIC: 24,
  BLDG_RESIDENTIAL: 25,
  BLDG_COMMERCIAL: 26,
  BLDG_INDUSTRIAL: 27,
  BLDG_RELIGIOUS: 28,
  BLDG_ALPINE_HUT: 29,
  BLDG_STATION: 30,
  BLDG_ROOF: 31,

  ROAD_MOTORWAY: 32,
  ROAD_TRUNK: 33,
  ROAD_PRIMARY: 34,
  ROAD_SECONDARY: 35,
  ROAD_TERTIARY: 36,
  ROAD_RESIDENTIAL: 37,
  ROAD_SERVICE: 38,
  ROAD_LINK: 39,
  ROAD_FERRY: 40,

  PATH_CYCLEWAY: 41,
  PATH_FOOTWAY: 42,
  PATH_TRACK_PAVED: 43,
  PATH_TRACK_UNPAVED: 44,
  PATH_HIKING: 45,
  PATH_ALPINE: 46,
  PATH_STEPS: 47,
  PATH_PISTE: 48,

  RAIL_MAIN: 49,
  RAIL_LIGHT: 50,
  RAIL_SUBWAY: 51,
  RAIL_CABLE: 52,
  RAIL_LIFT: 53,
  RAIL_SERVICE: 54,

  PEAK_PEAK: 55,
  PEAK_VOLCANO: 56,
  PEAK_SADDLE: 57,
  PEAK_VIEWPOINT: 58,
  PEAK_ALPINE_HUT: 59,

  BOUNDARY_ADMIN_2: 60,
  BOUNDARY_ADMIN_4: 61,
  BOUNDARY_ADMIN_68: 62,
  BOUNDARY_PROTECTED: 63,
} as const;

export const PAPER: MapStyle = {
  version: 1,
  name: "Paper",
  background: "#efeadd",
  colors: {
    land: "#cad8b8",
    water: "#69a9bd",
    buildings: "#cfc0ab",
    roads: "#fffdf7",
    majorRoads: "#e08245",
    paths: "#a6946b",
    railways: "#5c6663",
    peaks: "#4a5443",
  },
  widths: { roads: 1, paths: 1, railways: 1, water: 1, buildingEdges: 0.6 },
  labels: { color: "#28332d", halo: "#faf7ee", scale: 1 },
};

export const MIDNIGHT: MapStyle = {
  ...PAPER,
  name: "Midnight",
  background: "#101b24",
  colors: {
    land: "#182b2b",
    water: "#12344d",
    buildings: "#293a48",
    roads: "#3e5060",
    majorRoads: "#e5a649",
    paths: "#4d6968",
    railways: "#6f8699",
    peaks: "#c8e0d8",
  },
  labels: { color: "#e6f0ee", halo: "#0d161e", scale: 1 },
};

export const ALPINE_TOPO: MapStyle = {
  ...PAPER,
  name: "Alpine Topo",
  background: "#f6f4ea",
  colors: {
    land: "#b3d19b",
    water: "#57a3cc",
    buildings: "#aba398",
    roads: "#ffffff",
    majorRoads: "#e0732b",
    paths: "#c92424",
    railways: "#353f42",
    peaks: "#242e28",
  },
  labels: { color: "#1d2823", halo: "#fbfaf2", scale: 1 },
};

export const BLUEPRINT: MapStyle = {
  ...PAPER,
  name: "Blueprint",
  background: "#eaf2f6",
  colors: {
    land: "#d6e5eb",
    water: "#91c6db",
    buildings: "#4d7b94",
    roads: "#ffffff",
    majorRoads: "#255c7a",
    paths: "#7fa3b3",
    railways: "#527c91",
    peaks: "#244d66",
  },
  labels: { color: "#173d54", halo: "#f4f9fc", scale: 1 },
};

export const STYLE_PRESETS: Record<string, MapStyle> = {
  paper: PAPER,
  midnight: MIDNIGHT,
  alpine: ALPINE_TOPO,
  blueprint: BLUEPRINT,
};

/** Curated 64-entry semantic palettes for each built-in preset. */
const PRESET_PALETTES: Record<string, readonly string[]> = {
  Paper: [
    // 0..15 Land
    "#cad8b8", // generic
    "#bdd1a6", // forest (rich sage)
    "#c9e2b3", // park (fresh park green)
    "#dde6c7", // grass/meadow (pale sunlit meadow)
    "#e6e3ca", // farmland
    "#e6dfd0", // residential
    "#e5d8cd", // commercial
    "#ddd9d4", // industrial
    "#d2cfc7", // rock/scree
    "#e6f2f7", // glacier/snow
    "#ede2be", // sand
    "#bfd7c8", // wetland
    "#ccd6be", // cemetery
    "#dfd4cc", // military
    "#dcdbd6", // aerodrome
    "#c7e0ba", // leisure
    // 16..23 Water
    "#69a9bd", // generic
    "#5b9bb3", // ocean
    "#68aac0", // lake
    "#73b2c6", // riverbank
    "#5a9eb8", // river
    "#78b5c9", // stream
    "#629fb3", // dock
    "#82cde0", // pool
    // 24..31 Buildings
    "#cfc0ab", // generic
    "#d1c3af", // residential
    "#c6bab0", // commercial
    "#bfb9b2", // industrial
    "#c9967c", // religious/historic (muted terracotta)
    "#cf9954", // alpine_hut (warm amber)
    "#9aa7b0", // station (slate)
    "#dfd5c5", // roof/canopy
    // 32..40 Roads
    "#e08245", // motorway (coral-amber)
    "#e69a53", // trunk
    "#f0be63", // primary (golden)
    "#f6d887", // secondary
    "#faf0cc", // tertiary
    "#fffdf7", // residential (clean ivory)
    "#f5f1e6", // service
    "#eba35c", // link
    "#4b89a3", // ferry
    // 41..48 Paths
    "#288a94", // cycleway (crisp teal-cyan)
    "#9e8d6b", // footway
    "#b8aa88", // track_paved
    "#9c8257", // track_unpaved
    "#996b42", // hiking T1-T2
    "#bd3c37", // alpine_path T3-T6 (crimson)
    "#8a795b", // steps
    "#4b89c4", // piste
    // 49..54 Rail
    "#5c6663", // main_rail
    "#6d797a", // light_rail
    "#56697a", // subway
    "#8c4740", // cable_car
    "#9e5746", // chair_lift
    "#7e8784", // yard/service
    // 55..59 Peaks
    "#4a5443", // peak
    "#a63d32", // volcano
    "#5c6654", // saddle
    "#356b82", // viewpoint
    "#b56822", // alpine_hut_point
    // 60..63 Boundaries
    "#755f73", // admin_2
    "#8c7a8a", // admin_4
    "#9e929c", // admin_68
    "#4d8255", // protected_area
  ],
  Midnight: [
    // 0..15 Land (deep oceanic pine, cool slate, moonlit glacier)
    "#182b2b", // generic
    "#152d27", // forest (dark pine)
    "#1c3a31", // park (deep emerald)
    "#19302c", // grass/meadow
    "#162629", // farmland
    "#16232e", // residential (cool navy urban ground)
    "#1b2633", // commercial
    "#1c252f", // industrial
    "#242f38", // rock/scree
    "#2e4f63", // glacier/snow
    "#2b2e28", // sand
    "#142e34", // wetland
    "#192e2c", // cemetery
    "#24242f", // military
    "#1e2b36", // aerodrome
    "#1c3732", // leisure
    // 16..23 Water (deep indigo-teal)
    "#12344d", // generic
    "#0e2b40", // ocean
    "#12344d", // lake
    "#153b56", // riverbank
    "#1b4b6b", // river
    "#205575", // stream
    "#13334a", // dock
    "#1f6282", // pool
    // 24..31 Buildings (sculpted cool-slate + subtle landmark warmth)
    "#293a48", // generic
    "#293a48", // residential
    "#314557", // commercial
    "#24323f", // industrial
    "#57434a", // religious/historic
    "#946d3a", // alpine_hut (warm lantern amber)
    "#3a5166", // station
    "#334859", // roof/canopy
    // 32..40 Roads (luminous amber-gold highways -> muted silver-blue local streets)
    "#e5a649", // motorway (luminous amber-gold)
    "#cc8f43", // trunk
    "#b88848", // primary (warm ochre)
    "#7e7c69", // secondary
    "#55687a", // tertiary (clean steel-blue)
    "#3e5060", // residential (muted silver-blue, zero orange noise!)
    "#2d3d4c", // service
    "#cc9245", // link
    "#3c8ca8", // ferry
    // 41..48 Paths
    "#3ba5b3", // cycleway (luminous cyan-teal)
    "#475e66", // footway
    "#52656b", // track_paved
    "#6e6352", // track_unpaved
    "#9c7852", // hiking T1-T2
    "#e05c5c", // alpine_path T3-T6 (crimson)
    "#5a6d75", // steps
    "#5aa0e0", // piste
    // 49..54 Rail
    "#6f8699", // main_rail
    "#637e94", // light_rail
    "#4d7294", // subway
    "#c26b63", // cable_car
    "#c97d63", // chair_lift
    "#4c6070", // yard/service
    // 55..59 Peaks
    "#c8e0d8", // peak
    "#e06b58", // volcano
    "#9cb8b0", // saddle
    "#6cbcd4", // viewpoint
    "#e5a649", // alpine_hut_point
    // 60..63 Boundaries
    "#8c759c", // admin_2
    "#6e6482", // admin_4
    "#53536b", // admin_68
    "#3f8765", // protected_area
  ],
  "Alpine Topo": [
    // 0..15 Land (bright topo ivory, lush conifers, glacier ice-blue, limestone scree)
    "#b3d19b", // generic
    "#aed094", // forest (lush conifer)
    "#c2e0a4", // park
    "#e1ecd0", // grass/meadow
    "#eef0da", // farmland
    "#ebe5d8", // residential
    "#e8dcd3", // commercial
    "#e0ded9", // industrial
    "#cfcdc7", // rock/scree (alpine limestone grey)
    "#d4edf7", // glacier/snow (crisp glacier ice-blue)
    "#f0e4bd", // sand
    "#b4d9cb", // wetland
    "#cad9bd", // cemetery
    "#e3d3ce", // military
    "#dcdbd6", // aerodrome
    "#c7e3b1", // leisure
    // 16..23 Water
    "#57a3cc", // generic
    "#4892bd", // ocean
    "#57a3cc", // lake
    "#66afd6", // riverbank
    "#3c8db8", // river
    "#59a2c9", // stream
    "#4f95ba", // dock
    "#70c7e6", // pool
    // 24..31 Buildings
    "#aba398", // generic
    "#aba398", // residential
    "#9c9994", // commercial
    "#949491", // industrial
    "#ba6d56", // religious/historic
    "#d47d24", // alpine_hut (high-vis refuge amber)
    "#6e7d87", // station
    "#c4bdb2", // roof/canopy
    // 32..40 Roads
    "#e0732b", // motorway
    "#e8923c", // trunk
    "#f2c44e", // primary (Swiss yellow-gold)
    "#fae082", // secondary
    "#fff9db", // tertiary
    "#ffffff", // residential
    "#f2efe6", // service
    "#eb9c46", // link
    "#2b7aa8", // ferry
    // 41..48 Paths
    "#0b91a8", // cycleway (vivid cyan!)
    "#8a7961", // footway
    "#b8aa8f", // track_paved
    "#96784c", // track_unpaved
    "#c4532b", // hiking T1-T2
    "#c92424", // alpine_path T3-T6 / via_ferrata (bold crimson!)
    "#70614c", // steps
    "#2a7acc", // piste (ski blue)
    // 49..54 Rail
    "#353f42", // main_rail
    "#4a595e", // light_rail
    "#3a556e", // subway
    "#b52b2b", // cable_car
    "#c7482c", // chair_lift
    "#5e6a6e", // yard/service
    // 55..59 Peaks
    "#242e28", // peak
    "#b52626", // volcano
    "#424f47", // saddle
    "#1c6e96", // viewpoint
    "#c96914", // alpine_hut_point
    // 60..63 Boundaries
    "#8a3b6e", // admin_2
    "#9c5985", // admin_4
    "#a67a96", // admin_68
    "#2b8546", // protected_area (national park)
  ],
  Blueprint: [
    // 0..15 Land (cohesive drafting cyanotype tints)
    "#d6e5eb", // generic
    "#c5dce6", // forest
    "#cde3eb", // park
    "#dceaf0", // grass/meadow
    "#e2edf2", // farmland
    "#e3edf2", // residential
    "#dce7ee", // commercial
    "#d4e2ea", // industrial
    "#c8d9e2", // rock/scree
    "#eef7fb", // glacier/snow
    "#e4eef2", // sand
    "#bcd6e2", // wetland
    "#cfe0e8", // cemetery
    "#cfdce6", // military
    "#d6e3ea", // aerodrome
    "#cbe0e8", // leisure
    // 16..23 Water
    "#91c6db", // generic
    "#82bcd4", // ocean
    "#91c6db", // lake
    "#9ecce0", // riverbank
    "#78b5cf", // river
    "#96c8dc", // stream
    "#84bdd4", // dock
    "#a8d8eb", // pool
    // 24..31 Buildings
    "#4d7b94", // generic
    "#4d7b94", // residential
    "#406f8a", // commercial
    "#5b869e", // industrial
    "#335f7a", // religious/historic
    "#2b6885", // alpine_hut
    "#38647d", // station
    "#6b96ad", // roof/canopy
    // 32..40 Roads
    "#255c7a", // motorway
    "#336d8c", // trunk
    "#4882a1", // primary
    "#74a3bd", // secondary
    "#c4dce8", // tertiary
    "#ffffff", // residential
    "#f0f6f9", // service
    "#3c7594", // link
    "#2e7294", // ferry
    // 41..48 Paths
    "#217a94", // cycleway
    "#7fa3b3", // footway
    "#8fb1c0", // track_paved
    "#7499ab", // track_unpaved
    "#5b859c", // hiking
    "#265978", // alpine_path
    "#6c91a3", // steps
    "#468ab5", // piste
    // 49..54 Rail
    "#477187", // main_rail
    "#578196", // light_rail
    "#3c6882", // subway
    "#2c5d78", // cable_car
    "#3c6e8a", // chair_lift
    "#6a91a6", // yard/service
    // 55..59 Peaks
    "#244d66", // peak
    "#1c4259", // volcano
    "#37617a", // saddle
    "#2b6482", // viewpoint
    "#1f5470", // alpine_hut_point
    // 60..63 Boundaries
    "#2c5570", // admin_2
    "#48718a", // admin_4
    "#6c91a8", // admin_68
    "#37738a", // protected_area
  ],
};

type SlotOwner = PaintClass | "background";

const SLOT_OWNERS: readonly SlotOwner[] = [
  // 0..15 Land
  "land", "land", "land", "land", "land", "land", "land", "land",
  "land", "land", "land", "land", "land", "land", "land", "land",
  // 16..23 Water
  "water", "water", "water", "water", "water", "water", "water", "water",
  // 24..31 Buildings
  "buildings", "buildings", "buildings", "buildings", "buildings", "buildings", "buildings", "buildings",
  // 32..40 Roads
  "majorRoads", "majorRoads", "majorRoads", "majorRoads", "roads", "roads", "roads", "majorRoads", "water",
  // 41..48 Paths
  "paths", "paths", "paths", "paths", "paths", "paths", "paths", "paths",
  // 49..54 Rail
  "railways", "railways", "railways", "railways", "railways", "railways",
  // 55..59 Peaks
  "peaks", "peaks", "peaks", "peaks", "peaks",
  // 60..63 Boundaries
  "peaks", "peaks", "peaks", "land",
];

function object(
  value: unknown,
  keys: readonly string[],
  path: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${path} must be an object`);
  const o = value as Record<string, unknown>;
  if (
    Object.keys(o).some((k) => !keys.includes(k)) ||
    keys.some((k) => !Object.hasOwn(o, k))
  )
    throw new Error(`${path} has missing or unknown fields`);
  return o;
}
function color(v: unknown, field: string): string {
  if (typeof v !== "string" || !/^#[0-9a-f]{6}$/i.test(v))
    throw new Error(`${field} must be a #rrggbb color`);
  return v.toLowerCase();
}
function number(v: unknown, min: number, max: number, field: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    throw new Error(`${field} must be between ${min} and ${max}`);
  return v;
}

/** Validate untrusted JSON and return an owned copy; never execute style code. */
export function parseStyle(value: unknown): MapStyle {
  const o = object(
    value,
    ["version", "name", "background", "colors", "widths", "labels"],
    "Style",
  );
  if (o.version !== 1) throw new Error("Unsupported style version");
  if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 80)
    throw new Error("Style name must contain 1–80 characters");
  const c = object(o.colors, PAINT_CLASSES, "colors"),
    w = object(
      // Styles saved before roof outlines use the new subtle default.
      o.widths &&
        typeof o.widths === "object" &&
        !Array.isArray(o.widths) &&
        !("buildingEdges" in o.widths)
        ? { ...o.widths, buildingEdges: 0.6 }
        : o.widths,
      ["roads", "paths", "railways", "water", "buildingEdges"],
      "widths",
    ),
    l = object(o.labels, ["color", "halo", "scale"], "labels");
  return {
    version: 1,
    name: o.name,
    background: color(o.background, "background"),
    colors: Object.fromEntries(
      PAINT_CLASSES.map((k) => [k, color(c[k], `colors.${k}`)]),
    ) as MapStyle["colors"],
    widths: {
      roads: number(w.roads, 0.25, 4, "widths.roads"),
      paths: number(w.paths, 0.25, 4, "widths.paths"),
      railways: number(w.railways, 0.25, 4, "widths.railways"),
      water: number(w.water, 0.25, 4, "widths.water"),
      buildingEdges: number(w.buildingEdges, 0, 2, "widths.buildingEdges"),
    },
    labels: {
      color: color(l.color, "labels.color"),
      halo: color(l.halo, "labels.halo"),
      scale: number(l.scale, 0.75, 1.75, "labels.scale"),
    },
  };
}

export function rgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  const k = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function srgbLuminance(c: readonly [number, number, number]): number {
  const lin = (v: number) =>
    v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

/** WCAG 2.1 contrast ratio between two `#rrggbb` hex colors. */
export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = srgbLuminance(rgb(hexA));
  const l2 = srgbLuminance(rgb(hexB));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Derive all 64 RGB triples cleanly from any MapStyle's base colors + background,
 *  automatically adapting light vs dark luminance so custom color pickers respond live. */
function deriveDynamicPalette(style: MapStyle): [number, number, number][] {
  const bg = rgb(style.background);
  const dark = srgbLuminance(bg) < 0.18;
  const land = rgb(style.colors.land);
  const water = rgb(style.colors.water);
  const bldg = rgb(style.colors.buildings);
  const road = rgb(style.colors.roads);
  const major = rgb(style.colors.majorRoads);
  const path = rgb(style.colors.paths);
  const rail = rgb(style.colors.railways);
  const peak = rgb(style.colors.peaks);

  const pal: [number, number, number][] = new Array(PALETTE_SIZE);
  // 0..15 Land
  pal[0] = land;
  pal[1] = mixRgb(land, dark ? [0.08, 0.20, 0.14] : [0.22, 0.44, 0.24], dark ? 0.35 : 0.18);
  pal[2] = mixRgb(land, dark ? [0.16, 0.36, 0.25] : [0.40, 0.76, 0.42], dark ? 0.30 : 0.26);
  pal[3] = mixRgb(land, bg, 0.32);
  pal[4] = mixRgb(land, bg, 0.56);
  pal[5] = mixRgb(bg, bldg, dark ? 0.16 : 0.14);
  pal[6] = mixRgb(bg, major, dark ? 0.09 : 0.10);
  pal[7] = mixRgb(bg, rail, dark ? 0.14 : 0.15);
  pal[8] = mixRgb(bg, rail, 0.28);
  pal[9] = dark
    ? mixRgb(water, [0.46, 0.70, 0.84], 0.32)
    : mixRgb([0.85, 0.95, 0.99], water, 0.16);
  pal[10] = mixRgb(bg, [0.92, 0.86, 0.64], dark ? 0.16 : 0.40);
  pal[11] = mixRgb(land, water, 0.36);
  pal[12] = mixRgb(land, rail, 0.18);
  pal[13] = mixRgb(bg, [0.76, 0.56, 0.54], dark ? 0.14 : 0.20);
  pal[14] = mixRgb(bg, rail, 0.22);
  pal[15] = mixRgb(land, dark ? [0.16, 0.35, 0.26] : [0.40, 0.74, 0.46], 0.24);

  // 16..23 Water
  pal[16] = water;
  pal[17] = mixRgb(water, [0.04, 0.14, 0.26], 0.15);
  pal[18] = water;
  pal[19] = mixRgb(water, bg, dark ? 0.04 : 0.08);
  pal[20] = mixRgb(water, [0.04, 0.20, 0.34], 0.12);
  pal[21] = mixRgb(water, bg, dark ? 0.0 : 0.10);
  pal[22] = mixRgb(water, rail, 0.16);
  pal[23] = mixRgb(water, [0.40, 0.84, 0.94], 0.28);

  // 24..31 Buildings
  pal[24] = bldg;
  pal[25] = bldg;
  pal[26] = mixRgb(bldg, rail, 0.16);
  pal[27] = mixRgb(bldg, rail, 0.28);
  pal[28] = mixRgb(bldg, [0.78, 0.40, 0.30], dark ? 0.32 : 0.38);
  pal[29] = mixRgb(bldg, [0.85, 0.54, 0.16], 0.54);
  pal[30] = mixRgb(bldg, rail, 0.42);
  pal[31] = mixRgb(bldg, bg, 0.24);

  // 32..40 Roads
  const primary = mixRgb(major, dark ? [0.76, 0.58, 0.28] : [0.95, 0.80, 0.34], 0.48);
  const secondary = mixRgb(road, primary, dark ? 0.38 : 0.46);
  pal[32] = major;
  pal[33] = mixRgb(major, primary, 0.35);
  pal[34] = primary;
  pal[35] = secondary;
  pal[36] = mixRgb(road, secondary, 0.32);
  pal[37] = road;
  pal[38] = mixRgb(road, bg, 0.26);
  pal[39] = mixRgb(major, pal[33]!, 0.45);
  pal[40] = mixRgb(water, [0.16, 0.52, 0.72], 0.45);

  // 41..48 Paths
  pal[41] = dark ? [0.23, 0.65, 0.70] : [0.10, 0.56, 0.64];
  pal[42] = path;
  pal[43] = mixRgb(path, road, 0.24);
  pal[44] = mixRgb(path, [0.58, 0.44, 0.25], 0.35);
  pal[45] = mixRgb(path, [0.74, 0.36, 0.20], 0.42);
  pal[46] = dark ? [0.88, 0.36, 0.36] : [0.78, 0.16, 0.16];
  pal[47] = mixRgb(path, rail, 0.22);
  pal[48] = dark ? [0.35, 0.64, 0.88] : [0.18, 0.48, 0.80];

  // 49..54 Rail
  pal[49] = rail;
  pal[50] = mixRgb(rail, water, 0.16);
  pal[51] = mixRgb(rail, [0.28, 0.45, 0.64], 0.35);
  pal[52] = dark ? [0.76, 0.42, 0.38] : [0.68, 0.20, 0.19];
  pal[53] = mixRgb(pal[52]!, major, 0.24);
  pal[54] = mixRgb(rail, bg, 0.25);

  // 55..59 Peaks
  pal[55] = peak;
  pal[56] = dark ? [0.88, 0.42, 0.34] : [0.70, 0.18, 0.16];
  pal[57] = mixRgb(peak, land, 0.22);
  pal[58] = dark ? [0.42, 0.74, 0.84] : [0.14, 0.44, 0.59];
  pal[59] = dark ? [0.90, 0.65, 0.29] : [0.78, 0.41, 0.10];

  // 60..63 Boundaries
  pal[60] = dark ? [0.55, 0.46, 0.61] : [0.50, 0.30, 0.46];
  pal[61] = mixRgb(pal[60]!, bg, 0.25);
  pal[62] = mixRgb(pal[60]!, bg, 0.45);
  pal[63] = dark ? [0.25, 0.53, 0.40] : [0.18, 0.52, 0.28];

  return pal;
}

/** Resolve the full 64-entry GPU RGB palette (`192` floats) for any v1 `MapStyle`.
 *  Uses curated preset hexes when unmodified, and smoothly derives subclass tints live
 *  when a user edits base colors or imports a custom v1 style. */
export function compilePalette(input: MapStyle): Float32Array {
  const style = parseStyle(input);
  const dynamic = deriveDynamicPalette(style);
  const curatedHex = PRESET_PALETTES[style.name];
  const presetBase = Object.values(STYLE_PRESETS).find(
    (p) => p.name === style.name,
  );
  const bgUnchanged = presetBase && presetBase.background === style.background;

  const out = new Float32Array(PALETTE_SIZE * 3);
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const owner = SLOT_OWNERS[i]!;
    const useCurated =
      !!curatedHex &&
      !!presetBase &&
      bgUnchanged &&
      (owner === "background" || presetBase.colors[owner] === style.colors[owner]);
    const triple = useCurated ? rgb(curatedHex![i]!) : dynamic[i]!;
    out[i * 3] = triple[0];
    out[i * 3 + 1] = triple[1];
    out[i * 3 + 2] = triple[2];
  }
  return out;
}

export function compileStyle(input: MapStyle) {
  const style = parseStyle(input);
  return {
    style,
    background: new Float32Array(rgb(style.background)),
    colors: new Float32Array(
      PAINT_CLASSES.flatMap((k) => rgb(style.colors[k])),
    ),
    palette: compilePalette(style),
    widths: new Float32Array([
      1,
      style.widths.water,
      style.widths.buildingEdges,
      // Public 1× is the previous half-width road style, including its casing.
      style.widths.roads * 0.5,
      style.widths.roads * 0.5,
      style.widths.paths,
      style.widths.railways,
      1,
    ]),
  };
}

export interface MapScene {
  pitch: number;
  bearing: number;
  extrude: boolean;
  fallbackHeight: number;
  heightScale: number;
  shading: number;
}
export const FLAT_SCENE: MapScene = {
  pitch: 0,
  bearing: 0,
  extrude: false,
  fallbackHeight: 12,
  heightScale: 1,
  shading: 0.7,
};
export function parseScene(value: unknown): MapScene {
  // Upgrade the previous saved illustrative-height experiment.
  if (value && typeof value === "object" && "buildingHeight" in value) {
    const old = object(
      value,
      ["pitch", "bearing", "buildingHeight", "shading"],
      "Scene",
    );
    const fallbackHeight = number(old.buildingHeight, 0, 100, "buildingHeight");
    value = {
      pitch: old.pitch,
      bearing: old.bearing,
      shading: old.shading,
      extrude: fallbackHeight > 0,
      fallbackHeight: fallbackHeight || 12,
      heightScale: 1,
    };
  }
  const o = object(
    value,
    ["pitch", "bearing", "extrude", "fallbackHeight", "heightScale", "shading"],
    "Scene",
  );
  if (typeof o.extrude !== "boolean")
    throw new Error("extrude must be a boolean");
  return {
    pitch: number(o.pitch, 0, 65, "pitch"),
    bearing: number(o.bearing, -180, 180, "bearing"),
    extrude: o.extrude,
    fallbackHeight: number(o.fallbackHeight, 1, 100, "fallbackHeight"),
    heightScale: number(o.heightScale, 0.25, 3, "heightScale"),
    shading: number(o.shading, 0, 1, "shading"),
  };
}
