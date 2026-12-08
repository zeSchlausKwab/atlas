import {
  CANONICAL_SHARD_ZOOM,
  isCanonicalZ5ShardId,
  parseZ5ShardId,
  shardBounds,
  shardId,
  type Bounds,
} from "./shards";

export type ContinentId =
  | "europe"
  | "north-america"
  | "asia"
  | "south-america"
  | "africa"
  | "oceania";

export interface ContinentMeta {
  id: ContinentId;
  label: string;
}

export const CONTINENTS: readonly ContinentMeta[] = [
  { id: "europe", label: "Europe" },
  { id: "north-america", label: "North America" },
  { id: "asia", label: "Asia" },
  { id: "south-america", label: "South America" },
  { id: "africa", label: "Africa" },
  { id: "oceania", label: "Oceania" },
] as const;

export const CONTINENT_IDS: readonly ContinentId[] = CONTINENTS.map((c) => c.id);

export type CoverageFamilyFilter =
  | "all"
  | "geometry"
  | "geometry-driving"
  | "nav-driving"
  | "routing"
  | "nav-full"
  | "full-stack"
  | "terrain";

/**
 * Empirical ATLAS v4 family size ratios relative to display geometry (`TIL3` + `TPK1` + labels, `ocean: false`).
 *
 * Calibrated directly against live v4 archives compiled from Planet/Regional OSM PBFs:
 * - `z5/17/11` (Austria & Vienna Geometry): 6.98 GiB
 * - `z5/16/11` (W. Alps / CH / S. DE / E. FR Geometry): 9.32 GiB
 * - `Danube NE` (6.16 GiB Full Stack): geometry 1,051 MiB; driving 200 MiB (0.19×);
 *   3-mode routing 1,229 MiB (1.17×); search 536 MiB (0.51×); full stack 5.98×
 * - `Alps NW` (9.43 GiB Full Stack): geometry 1,504 MiB; driving 303 MiB (0.20×);
 *   3-mode routing 1,943 MiB (1.29×); search 896 MiB (0.60×); full stack 6.41×
 */
export const DRIVING_ROUTING_RATIO = 0.2;
export const FULL_ROUTING_RATIO = 1.22;
export const SEARCH_INDEX_RATIO = 0.48;
export const FULL_STACK_RATIO = 5.5;

export interface Z5LandCell {
  /** Canonical z5 shard ID (`"z5/<x>/<y>"`). */
  shard: string;
  x: number;
  y: number;
  continent: ContinentId;
  /** Friendly human-readable geographic label. */
  label: string;
  /** Exact Web Mercator `[west, south, east, north]` bounding box. */
  bounds: Bounds;
  /** Estimated ATLAS v4 display geometry (`TIL3` + `TPK1` + labels, `ocean: false`) size in bytes. */
  estimatedGeometryBytes: number;
  /** Estimated ATLAS v4 driving-only routing (`RCL4`, `["driving"]`) delta size in bytes (~0.20× geometry). */
  estimatedDrivingRoutingBytes: number;
  /** Estimated ATLAS v4 3-mode routing (`RCL4`, walk/bike/drive) delta size in bytes (~1.22× geometry). */
  estimatedRoutingBytes: number;
  /** Estimated ATLAS v4 search + reverse geocoding delta size in bytes (~0.48× geometry). */
  estimatedSearchBytes: number;
  /** Estimated total ATLAS v4 shard size for Geometry + Driving routing (`~1.20×` geometry). */
  estimatedGeometryDrivingBytes: number;
  /** Estimated total ATLAS v4 shard size for Geometry + Driving routing + Search (`~1.68×` geometry). */
  estimatedNavDrivingBytes: number;
  /** Estimated total ATLAS v4 shard size for Geometry + 3-mode routing + Search (`~2.70×` geometry). */
  estimatedNavFullBytes: number;
  /** Estimated ATLAS v4 full-stack (`TIL3` + 3-mode routing + search + objects + boundaries + ai-scene) size in bytes (~5.5× geometry). */
  estimatedFullStackBytes: number;
  /** Estimated ATLAS v4 terrain (`DEM1`) size in bytes. */
  estimatedTerrainBytes: number;
}

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

interface RawLandCell {
  x: number;
  y: number;
  continent: ContinentId;
  label: string;
  /** Estimated v4 display geometry size in MiB (calibrated to live z5/17/11 = 6.98 GiB & z5/16/11 = 9.32 GiB). */
  geometryMib: number;
  /** Optional multiplier for full-stack / geometry ratio (default FULL_STACK_RATIO = 5.5). */
  fullRatio?: number;
}

/**
 * Canonical inhabited `z5` land-cell mask (`32 × 32` Web Mercator grid, 281 cells).
 *
 * - Excludes open ocean cells and uninhabited Antarctica (`y >= 22`, south of 55.8°S).
 * - Excludes uninhabited high-Arctic icecap (`y <= 5`, north of 74.0°N).
 * - Calibrated empirically to live ATLAS v4 geometry archives (`z5/17/11 = 6.98 GiB`,
 *   `z5/16/11 = 9.32 GiB`): Europe ≈ 70 GiB geometry, lighter rural/steppe/desert cells
 *   100–600 MiB, and total inhabited planet geometry ≈ 190 GiB (~228 GiB with driving
 *   routing, ~319 GiB with driving routing + search/geocode).
 */
const RAW_INHABITED_Z5_CELLS: readonly RawLandCell[] = [
  // ── Europe (35 cells, ~68 GiB geometry) ────────────────────────────────────
  { x: 17, y: 6, continent: "europe", label: "Finnmark & North Cape (Hammerfest · Alta)", geometryMib: 145 },
  { x: 18, y: 6, continent: "europe", label: "Varanger & Barents West (Vardø · Kirkenes)", geometryMib: 135 },
  { x: 17, y: 7, continent: "europe", label: "Northern Norway & Lapland (Tromsø · Kiruna)", geometryMib: 230 },
  { x: 18, y: 7, continent: "europe", label: "Finnish Lapland & Kola (Rovaniemi · Murmansk)", geometryMib: 215 },
  { x: 19, y: 7, continent: "europe", label: "White Sea Coast (Arkhangelsk North)", geometryMib: 130 },
  { x: 14, y: 8, continent: "europe", label: "Iceland (Reykjavík)", geometryMib: 260 },
  { x: 15, y: 8, continent: "europe", label: "Faroe Islands (Tórshavn)", geometryMib: 120 },
  { x: 16, y: 8, continent: "europe", label: "Western Norway & Fjords (Trondheim)", geometryMib: 590 },
  { x: 17, y: 8, continent: "europe", label: "Central Sweden & Bothnia (Umeå)", geometryMib: 720 },
  { x: 18, y: 8, continent: "europe", label: "Central Finland & Karelia (Oulu · Tampere)", geometryMib: 680 },
  { x: 19, y: 8, continent: "europe", label: "Northern European Russia (Arkhangelsk · Vologda)", geometryMib: 290 },
  { x: 20, y: 8, continent: "europe", label: "Komi & Pechora Basin (Syktyvkar)", geometryMib: 175 },
  { x: 15, y: 9, continent: "europe", label: "Scotland & Northern Ireland (Edinburgh · Glasgow)", geometryMib: 1250 },
  { x: 16, y: 9, continent: "europe", label: "Southern Norway & Jutland (Oslo · Bergen)", geometryMib: 1680 },
  { x: 17, y: 9, continent: "europe", label: "Southern Sweden & Baltic West (Stockholm · Copenhagen)", geometryMib: 2350 },
  { x: 18, y: 9, continent: "europe", label: "Baltic States & Gulf of Finland (Helsinki · Riga · St. Petersburg)", geometryMib: 1980 },
  { x: 19, y: 9, continent: "europe", label: "Moscow & Upper Volga (Moscow · Yaroslavl)", geometryMib: 2420 },
  { x: 20, y: 9, continent: "europe", label: "Volga-Vyatka & Kazan (Nizhny Novgorod · Perm)", geometryMib: 860 },
  { x: 15, y: 10, continent: "europe", label: "Britain & Ireland (London · Dublin · Manchester)", geometryMib: 4350 },
  { x: 16, y: 10, continent: "europe", label: "Benelux, Northern Germany & Northern France (Paris N. · Amsterdam · Hamburg)", geometryMib: 10400 },
  { x: 17, y: 10, continent: "europe", label: "Eastern Germany, Poland & Bohemia (Berlin · Warsaw · Prague)", geometryMib: 6800 },
  { x: 18, y: 10, continent: "europe", label: "Ukraine West & Belarus (Kyiv · Lviv · Minsk)", geometryMib: 2050 },
  { x: 19, y: 10, continent: "europe", label: "Central-South Russia & Eastern Ukraine (Kharkiv · Voronezh)", geometryMib: 1320 },
  { x: 20, y: 10, continent: "europe", label: "Lower Volga & Samara (Saratov · Ufa)", geometryMib: 640 },
  { x: 15, y: 11, continent: "europe", label: "Northern Iberia & Western France (Porto · Bilbao · Bordeaux)", geometryMib: 4250 },
  { x: 16, y: 11, continent: "europe", label: "France, Switzerland & NW Italy (Zurich · Lyon · Milan · Marseille)", geometryMib: 9540 },
  { x: 17, y: 11, continent: "europe", label: "Central Europe & Alps (Vienna · Munich · Budapest · Venice)", geometryMib: 7150 },
  { x: 18, y: 11, continent: "europe", label: "Balkans East & Black Sea West (Bucharest · Sofia · Odesa)", geometryMib: 1780 },
  { x: 19, y: 11, continent: "europe", label: "Caucasus & North Black Sea (Rostov · Tbilisi · Sochi)", geometryMib: 920 },
  { x: 13, y: 12, continent: "europe", label: "Azores Archipelago (Ponta Delgada)", geometryMib: 130 },
  { x: 14, y: 12, continent: "europe", label: "Madeira Archipelago (Funchal)", geometryMib: 140 },
  { x: 15, y: 12, continent: "europe", label: "Southern Iberia & Gibraltar (Madrid · Lisbon · Seville)", geometryMib: 2150 },
  { x: 16, y: 12, continent: "europe", label: "Western Mediterranean (Barcelona · Valencia · Sardinia · Tunis)", geometryMib: 1680 },
  { x: 17, y: 12, continent: "europe", label: "Southern Italy & Adriatic South (Rome · Naples · Sicily)", geometryMib: 2320 },
  { x: 18, y: 12, continent: "europe", label: "Greece, Aegean & Western Anatolia (Athens · Istanbul · Izmir)", geometryMib: 1650 },

  // ── North America (65 cells, ~40 GiB geometry) ─────────────────────────────
  { x: 2, y: 6, continent: "north-america", label: "North Slope Alaska (Utqiaġvik · Prudhoe Bay)", geometryMib: 110 },
  { x: 4, y: 6, continent: "north-america", label: "Beaufort Coast & Banks Island (Tuktoyaktuk)", geometryMib: 110 },
  { x: 8, y: 6, continent: "north-america", label: "Northern Baffin Island (Pond Inlet)", geometryMib: 105 },
  { x: 10, y: 6, continent: "north-america", label: "Northwestern Greenland (Upernavik)", geometryMib: 105 },
  { x: 0, y: 7, continent: "north-america", label: "Bering Strait & St. Lawrence Island", geometryMib: 105 },
  { x: 1, y: 7, continent: "north-america", label: "Northwest Alaska (Kotzebue)", geometryMib: 110 },
  { x: 2, y: 7, continent: "north-america", label: "Northern Alaska & Brooks Range", geometryMib: 110 },
  { x: 3, y: 7, continent: "north-america", label: "Northern Yukon & Beaufort Coast", geometryMib: 105 },
  { x: 4, y: 7, continent: "north-america", label: "Mackenzie Delta (Inuvik)", geometryMib: 110 },
  { x: 5, y: 7, continent: "north-america", label: "Great Bear Lake & Kugluktuk", geometryMib: 105 },
  { x: 6, y: 7, continent: "north-america", label: "Kitikmeot & Victoria Island (Cambridge Bay)", geometryMib: 105 },
  { x: 7, y: 7, continent: "north-america", label: "Central Nunavut (Gjoa Haven)", geometryMib: 105 },
  { x: 8, y: 7, continent: "north-america", label: "Foxe Basin (Igloolik)", geometryMib: 105 },
  { x: 9, y: 7, continent: "north-america", label: "Central Baffin Island (Clyde River)", geometryMib: 105 },
  { x: 10, y: 7, continent: "north-america", label: "West Greenland Coast (Sisimiut)", geometryMib: 110 },
  { x: 11, y: 7, continent: "north-america", label: "Western Greenland North (Ilulissat)", geometryMib: 110 },
  { x: 1, y: 8, continent: "north-america", label: "Western Alaska & Seward Peninsula (Nome)", geometryMib: 120 },
  { x: 2, y: 8, continent: "north-america", label: "Interior Alaska (Fairbanks)", geometryMib: 180 },
  { x: 3, y: 8, continent: "north-america", label: "Yukon & Eastern Alaska (Whitehorse)", geometryMib: 140 },
  { x: 4, y: 8, continent: "north-america", label: "Northwest Territories West (Norman Wells)", geometryMib: 115 },
  { x: 5, y: 8, continent: "north-america", label: "Great Slave Lake (Yellowknife)", geometryMib: 135 },
  { x: 6, y: 8, continent: "north-america", label: "Western Nunavut (Rankin Inlet)", geometryMib: 110 },
  { x: 7, y: 8, continent: "north-america", label: "Hudson Bay NW (Arviat · Baker Lake)", geometryMib: 105 },
  { x: 9, y: 8, continent: "north-america", label: "Southern Baffin Island (Iqaluit)", geometryMib: 120 },
  { x: 11, y: 8, continent: "north-america", label: "Southern Greenland (Nuuk)", geometryMib: 130 },
  { x: 12, y: 8, continent: "north-america", label: "East Greenland Coast (Tasiilaq)", geometryMib: 105 },
  { x: 1, y: 9, continent: "north-america", label: "Bristol Bay & Alaska Peninsula (Bethel)", geometryMib: 125 },
  { x: 2, y: 9, continent: "north-america", label: "Southcentral Alaska (Anchorage · Kodiak)", geometryMib: 260 },
  { x: 3, y: 9, continent: "north-america", label: "Southeast Alaska Panhandle (Juneau)", geometryMib: 165 },
  { x: 4, y: 9, continent: "north-america", label: "Northern British Columbia (Prince George N.)", geometryMib: 210 },
  { x: 5, y: 9, continent: "north-america", label: "Northern Alberta (Fort McMurray)", geometryMib: 260 },
  { x: 6, y: 9, continent: "north-america", label: "Northern Saskatchewan", geometryMib: 150 },
  { x: 7, y: 9, continent: "north-america", label: "Northern Manitoba (Thompson · Churchill)", geometryMib: 145 },
  { x: 8, y: 9, continent: "north-america", label: "James Bay & Northern Ontario Coast", geometryMib: 140 },
  { x: 9, y: 9, continent: "north-america", label: "Northern Quebec (Nunavik)", geometryMib: 145 },
  { x: 10, y: 9, continent: "north-america", label: "Labrador Coast (Happy Valley-Goose Bay)", geometryMib: 145 },
  { x: 11, y: 9, continent: "north-america", label: "Cape Farewell Greenland (Qaqortoq)", geometryMib: 115 },
  { x: 1, y: 10, continent: "north-america", label: "Eastern Aleutian Islands (Unalaska)", geometryMib: 115 },
  { x: 4, y: 10, continent: "north-america", label: "Vancouver Island & BC Coast (Victoria · Prince Rupert)", geometryMib: 520 },
  { x: 5, y: 10, continent: "north-america", label: "Canadian Rockies & Alberta (Vancouver · Calgary · Edmonton)", geometryMib: 1480 },
  { x: 6, y: 10, continent: "north-america", label: "Canadian Prairies West (Saskatoon · Regina)", geometryMib: 510 },
  { x: 7, y: 10, continent: "north-america", label: "Manitoba & Lake Winnipeg (Winnipeg)", geometryMib: 560 },
  { x: 8, y: 10, continent: "north-america", label: "Northern Ontario & Lake Superior N. (Thunder Bay)", geometryMib: 420 },
  { x: 9, y: 10, continent: "north-america", label: "Central Quebec & St. Lawrence N. (Saguenay)", geometryMib: 580 },
  { x: 10, y: 10, continent: "north-america", label: "Newfoundland & Gulf of St. Lawrence (St. John's)", geometryMib: 410 },
  { x: 4, y: 11, continent: "north-america", label: "Pacific Northwest Coast (Olympic · Oregon Coast)", geometryMib: 420 },
  { x: 5, y: 11, continent: "north-america", label: "Pacific Northwest & Columbia Basin (Seattle · Portland · Boise)", geometryMib: 2150 },
  { x: 6, y: 11, continent: "north-america", label: "Northern Rockies & High Plains (Billings · Rapid City)", geometryMib: 760 },
  { x: 7, y: 11, continent: "north-america", label: "Upper Midwest (Minneapolis · Omaha · Des Moines)", geometryMib: 1750 },
  { x: 8, y: 11, continent: "north-america", label: "Great Lakes (Chicago · Detroit · Toronto · Cleveland)", geometryMib: 3850 },
  { x: 9, y: 11, continent: "north-america", label: "US Northeast & St. Lawrence (Boston · Montreal · Upstate NY)", geometryMib: 3450 },
  { x: 10, y: 11, continent: "north-america", label: "Maritime Provinces (Halifax · Moncton)", geometryMib: 580 },
  { x: 4, y: 12, continent: "north-america", label: "Northern California Coast (Eureka · Redwood Coast)", geometryMib: 240 },
  { x: 5, y: 12, continent: "north-america", label: "California & Great Basin (San Francisco · Los Angeles · Las Vegas)", geometryMib: 3420 },
  { x: 6, y: 12, continent: "north-america", label: "US Mountain Southwest (Denver · Phoenix · Salt Lake City)", geometryMib: 1920 },
  { x: 7, y: 12, continent: "north-america", label: "US South Central Plains (Dallas · Kansas City · Oklahoma City)", geometryMib: 2050 },
  { x: 8, y: 12, continent: "north-america", label: "US Southeast Interior (Atlanta · Nashville · Charlotte · St. Louis)", geometryMib: 2860 },
  { x: 9, y: 12, continent: "north-america", label: "US Mid-Atlantic (New York · Philadelphia · Washington DC · Raleigh)", geometryMib: 3680 },
  { x: 10, y: 12, continent: "north-america", label: "Bermuda (Hamilton)", geometryMib: 120 },
  { x: 5, y: 13, continent: "north-america", label: "Baja California & Southern California Coast (Tijuana · La Paz)", geometryMib: 360 },
  { x: 6, y: 13, continent: "north-america", label: "Northern Mexico & Desert SW (Chihuahua · Hermosillo · El Paso)", geometryMib: 490 },
  { x: 7, y: 13, continent: "north-america", label: "Texas Gulf & NE Mexico (Houston · San Antonio · Monterrey)", geometryMib: 1580 },
  { x: 8, y: 13, continent: "north-america", label: "Florida, US Gulf & Western Cuba (Miami · Tampa · New Orleans · Havana)", geometryMib: 1850 },
  { x: 9, y: 13, continent: "north-america", label: "Bahamas & Eastern Cuba (Nassau · Santiago de Cuba)", geometryMib: 290 },
  { x: 6, y: 14, continent: "north-america", label: "Western Mexico (Guadalajara · Puerto Vallarta)", geometryMib: 480 },
  { x: 7, y: 14, continent: "north-america", label: "Central & Southern Mexico (Mexico City · Puebla · Oaxaca)", geometryMib: 1080 },
  { x: 8, y: 14, continent: "north-america", label: "Yucatán & Northern Central America (Cancún · Guatemala City · San Salvador)", geometryMib: 580 },
  { x: 9, y: 14, continent: "north-america", label: "Greater Antilles (Kingston · Santo Domingo · San Juan)", geometryMib: 460 },
  { x: 10, y: 14, continent: "north-america", label: "Lesser Antilles (Barbados · Martinique · Guadeloupe)", geometryMib: 230 },
  { x: 8, y: 15, continent: "north-america", label: "Southern Central America (San José · Panama City)", geometryMib: 430 },

  // ── Asia (91 cells, ~40 GiB geometry) ──────────────────────────────────────
  { x: 20, y: 6, continent: "asia", label: "Yamal Peninsula North (Sabetta)", geometryMib: 105 },
  { x: 22, y: 6, continent: "asia", label: "Taimyr Coast (Dikson)", geometryMib: 105 },
  { x: 25, y: 6, continent: "asia", label: "Lena Delta (Tiksi)", geometryMib: 105 },
  { x: 29, y: 6, continent: "asia", label: "East Siberian Coast (Pevek)", geometryMib: 105 },
  { x: 20, y: 7, continent: "asia", label: "Vorkuta & Yamal South (Salekhard W.)", geometryMib: 130 },
  { x: 21, y: 7, continent: "asia", label: "Ob Gulf & Yamal (Salekhard · Novy Urengoy)", geometryMib: 155 },
  { x: 22, y: 7, continent: "asia", label: "Taimyr & Lower Yenisei (Norilsk)", geometryMib: 130 },
  { x: 23, y: 7, continent: "asia", label: "Northern Evenkia (Tura N.)", geometryMib: 105 },
  { x: 24, y: 7, continent: "asia", label: "Olenyok & NW Sakha", geometryMib: 105 },
  { x: 25, y: 7, continent: "asia", label: "Lower Lena (Zhigansk)", geometryMib: 105 },
  { x: 26, y: 7, continent: "asia", label: "Verkhoyansk Range", geometryMib: 105 },
  { x: 27, y: 7, continent: "asia", label: "Lower Indigirka & Kolyma", geometryMib: 105 },
  { x: 28, y: 7, continent: "asia", label: "Kolyma Mouth (Chersky)", geometryMib: 105 },
  { x: 29, y: 7, continent: "asia", label: "Western Chukotka (Bilibino)", geometryMib: 105 },
  { x: 30, y: 7, continent: "asia", label: "Eastern Chukotka (Anadyr N.)", geometryMib: 105 },
  { x: 31, y: 7, continent: "asia", label: "Chukchi Peninsula (Provideniya)", geometryMib: 105 },
  { x: 21, y: 8, continent: "asia", label: "West Siberian Oil Basin (Surgut · Khanty-Mansiysk)", geometryMib: 230 },
  { x: 22, y: 8, continent: "asia", label: "Ob-Yenisei Taiga", geometryMib: 125 },
  { x: 23, y: 8, continent: "asia", label: "Central Siberian Plateau West", geometryMib: 115 },
  { x: 24, y: 8, continent: "asia", label: "Central Siberian Plateau East", geometryMib: 115 },
  { x: 25, y: 8, continent: "asia", label: "Western Sakha (Mirny)", geometryMib: 125 },
  { x: 26, y: 8, continent: "asia", label: "Lena Basin West (Vilyuysk)", geometryMib: 120 },
  { x: 27, y: 8, continent: "asia", label: "Central Yakutia (Yakutsk)", geometryMib: 170 },
  { x: 28, y: 8, continent: "asia", label: "Upper Kolyma & Indigirka", geometryMib: 115 },
  { x: 29, y: 8, continent: "asia", label: "Magadan Coast & Kolyma South", geometryMib: 120 },
  { x: 30, y: 8, continent: "asia", label: "Northern Kamchatka & Koryakia", geometryMib: 115 },
  { x: 31, y: 8, continent: "asia", label: "Anadyr & Bering Coast", geometryMib: 115 },
  { x: 21, y: 9, continent: "asia", label: "Central Urals (Yekaterinburg · Tyumen)", geometryMib: 640 },
  { x: 22, y: 9, continent: "asia", label: "Western Siberia South (Omsk · Tobolsk)", geometryMib: 320 },
  { x: 23, y: 9, continent: "asia", label: "Kuzbass & Tomsk (Tomsk · Kemerovo)", geometryMib: 390 },
  { x: 24, y: 9, continent: "asia", label: "Krasnoyarsk Krai (Krasnoyarsk)", geometryMib: 340 },
  { x: 25, y: 9, continent: "asia", label: "Angara & Northern Irkutsk (Bratsk)", geometryMib: 195 },
  { x: 26, y: 9, continent: "asia", label: "Northern Baikal & Stanovoy", geometryMib: 145 },
  { x: 27, y: 9, continent: "asia", label: "Aldan & Upper Amur (Neryungri)", geometryMib: 145 },
  { x: 28, y: 9, continent: "asia", label: "Sea of Okhotsk West Coast", geometryMib: 125 },
  { x: 29, y: 9, continent: "asia", label: "Magadan & Taui Bay", geometryMib: 125 },
  { x: 30, y: 9, continent: "asia", label: "Kamchatka Peninsula (Petropavlovsk-Kamchatsky)", geometryMib: 170 },
  { x: 21, y: 10, continent: "asia", label: "Southern Urals & NW Kazakhstan (Chelyabinsk · Kostanay)", geometryMib: 480 },
  { x: 22, y: 10, continent: "asia", label: "Northern Kazakhstan (Astana · Karaganda)", geometryMib: 360 },
  { x: 23, y: 10, continent: "asia", label: "Altai & Novosibirsk (Novosibirsk · Barnaul)", geometryMib: 520 },
  { x: 24, y: 10, continent: "asia", label: "Sayan & Tuva (Abakan · Kyzyl)", geometryMib: 190 },
  { x: 25, y: 10, continent: "asia", label: "Lake Baikal South (Irkutsk · Ulan-Ude)", geometryMib: 330 },
  { x: 26, y: 10, continent: "asia", label: "Transbaikal & Eastern Mongolia (Chita · Hailar)", geometryMib: 230 },
  { x: 27, y: 10, continent: "asia", label: "Amur Valley (Blagoveshchensk · Heihe)", geometryMib: 250 },
  { x: 28, y: 10, continent: "asia", label: "Lower Amur & Sakhalin (Khabarovsk · Yuzhno-Sakhalinsk)", geometryMib: 350 },
  { x: 29, y: 10, continent: "asia", label: "Northern Kuril Islands", geometryMib: 115 },
  { x: 20, y: 11, continent: "asia", label: "Caspian Basin & Western Kazakhstan (Baku N. · Atyrau)", geometryMib: 360 },
  { x: 21, y: 11, continent: "asia", label: "Aral Basin & Western Uzbekistan (Nukus · Kyzylorda)", geometryMib: 220 },
  { x: 22, y: 11, continent: "asia", label: "Tian Shan & Fergana (Almaty · Tashkent · Bishkek)", geometryMib: 640 },
  { x: 23, y: 11, continent: "asia", label: "Northern Xinjiang (Ürümqi)", geometryMib: 245 },
  { x: 24, y: 11, continent: "asia", label: "Western Mongolia & Altai Gobi", geometryMib: 145 },
  { x: 25, y: 11, continent: "asia", label: "Central Mongolia (Ulaanbaatar)", geometryMib: 255 },
  { x: 26, y: 11, continent: "asia", label: "Inner Mongolia East & Heilongjiang West", geometryMib: 310 },
  { x: 27, y: 11, continent: "asia", label: "Northeast China & Primorye (Harbin · Shenyang · Vladivostok)", geometryMib: 820 },
  { x: 28, y: 11, continent: "asia", label: "Hokkaido & Northern Honshu (Sapporo · Aomori)", geometryMib: 1180 },
  { x: 29, y: 11, continent: "asia", label: "Southern Kuril Islands", geometryMib: 115 },
  { x: 19, y: 12, continent: "asia", label: "Eastern Anatolia, Levant N. & Caucasus S. (Ankara · Yerevan · Baku · Damascus)", geometryMib: 1080 },
  { x: 20, y: 12, continent: "asia", label: "Mesopotamia & Western Iran (Tehran · Baghdad · Tabriz)", geometryMib: 940 },
  { x: 21, y: 12, continent: "asia", label: "Khorasan & Turkmenistan (Mashhad · Ashgabat · Herat)", geometryMib: 390 },
  { x: 22, y: 12, continent: "asia", label: "Hindu Kush & Northern Pakistan (Kabul · Islamabad · Lahore)", geometryMib: 820 },
  { x: 23, y: 12, continent: "asia", label: "Kashmir, Tarim Basin & Western Tibet", geometryMib: 340 },
  { x: 24, y: 12, continent: "asia", label: "Qinghai & Hexi Corridor (Lanzhou · Xining)", geometryMib: 275 },
  { x: 25, y: 12, continent: "asia", label: "Yellow River & Loess Plateau (Xi'an · Zhengzhou · Taiyuan)", geometryMib: 660 },
  { x: 26, y: 12, continent: "asia", label: "North China Plain (Beijing · Tianjin · Jinan · Qingdao)", geometryMib: 1180 },
  { x: 27, y: 12, continent: "asia", label: "Korean Peninsula & Kyushu (Seoul · Busan · Fukuoka)", geometryMib: 2250 },
  { x: 28, y: 12, continent: "asia", label: "Central Honshu Japan (Tokyo · Osaka · Nagoya)", geometryMib: 3850 },
  { x: 19, y: 13, continent: "asia", label: "Levant, Sinai & Hejaz North (Jerusalem · Amman · Medina)", geometryMib: 760 },
  { x: 20, y: 13, continent: "asia", label: "Persian Gulf & Arabian Peninsula (Riyadh · Dubai · Doha · Kuwait)", geometryMib: 960 },
  { x: 21, y: 13, continent: "asia", label: "Indus Delta & Oman (Karachi · Muscat)", geometryMib: 540 },
  { x: 22, y: 13, continent: "asia", label: "Northern & Western India (Delhi · Jaipur · Ahmedabad)", geometryMib: 1280 },
  { x: 23, y: 13, continent: "asia", label: "Gangetic Plain, Nepal & Bangladesh (Kolkata · Dhaka · Kathmandu)", geometryMib: 1520 },
  { x: 24, y: 13, continent: "asia", label: "Sichuan Basin, Yunnan & N. Myanmar (Chengdu · Chongqing · Kunming)", geometryMib: 740 },
  { x: 25, y: 13, continent: "asia", label: "South-Central China (Wuhan · Changsha · Nanning · Hanoi N.)", geometryMib: 820 },
  { x: 26, y: 13, continent: "asia", label: "East & South China Coast & Taiwan (Shanghai · Shenzhen · Hong Kong · Taipei)", geometryMib: 2080 },
  { x: 27, y: 13, continent: "asia", label: "Ryukyu Islands (Okinawa)", geometryMib: 260 },
  { x: 20, y: 14, continent: "asia", label: "Southern Arabia (Aden · Salalah)", geometryMib: 260 },
  { x: 22, y: 14, continent: "asia", label: "Deccan & Western India (Mumbai · Pune · Hyderabad · Bengaluru)", geometryMib: 1320 },
  { x: 23, y: 14, continent: "asia", label: "Eastern India Coast (Chennai · Visakhapatnam)", geometryMib: 620 },
  { x: 24, y: 14, continent: "asia", label: "Myanmar & Western Thailand (Yangon · Chiang Mai)", geometryMib: 480 },
  { x: 25, y: 14, continent: "asia", label: "Indochina (Bangkok · Ho Chi Minh City · Phnom Penh · Hanoi)", geometryMib: 1140 },
  { x: 26, y: 14, continent: "asia", label: "Northern Philippines (Manila · Luzon)", geometryMib: 860 },
  { x: 27, y: 14, continent: "asia", label: "Central Philippines (Cebu · Visayas)", geometryMib: 360 },
  { x: 22, y: 15, continent: "asia", label: "Southern India, Sri Lanka & Maldives (Kochi · Colombo · Malé)", geometryMib: 760 },
  { x: 23, y: 15, continent: "asia", label: "Andaman & Nicobar Islands", geometryMib: 130 },
  { x: 24, y: 15, continent: "asia", label: "Malay Peninsula & Northern Sumatra (Kuala Lumpur · Penang · Medan)", geometryMib: 920 },
  { x: 25, y: 15, continent: "asia", label: "Singapore & Western Borneo (Singapore · Kuching · Brunei)", geometryMib: 820 },
  { x: 26, y: 15, continent: "asia", label: "Eastern Borneo & Mindanao (Kota Kinabalu · Davao)", geometryMib: 610 },
  { x: 27, y: 15, continent: "asia", label: "North Maluku & Palau", geometryMib: 175 },
  { x: 24, y: 16, continent: "asia", label: "Southern Sumatra (Palembang · Lampung)", geometryMib: 420 },
  { x: 25, y: 16, continent: "asia", label: "Java, Bali & Southern Borneo (Jakarta · Surabaya · Bandung)", geometryMib: 1560 },
  { x: 26, y: 16, continent: "asia", label: "Sulawesi & Lesser Sundas (Makassar · Timor)", geometryMib: 540 },
  { x: 27, y: 16, continent: "asia", label: "Maluku & Western New Guinea (Ambon · Sorong)", geometryMib: 240 },

  // ── South America (24 cells, ~12 GiB geometry) ─────────────────────────────
  { x: 9, y: 15, continent: "south-america", label: "Colombia & Western Venezuela (Bogotá · Medellín · Maracaibo)", geometryMib: 780 },
  { x: 10, y: 15, continent: "south-america", label: "Eastern Venezuela, Guyana & Trinidad (Caracas · Georgetown)", geometryMib: 420 },
  { x: 11, y: 15, continent: "south-america", label: "Suriname & French Guiana (Paramaribo · Cayenne)", geometryMib: 190 },
  { x: 7, y: 16, continent: "south-america", label: "Galápagos Islands (Puerto Ayora)", geometryMib: 115 },
  { x: 8, y: 16, continent: "south-america", label: "Ecuador & Coastal Andes (Quito · Guayaquil)", geometryMib: 490 },
  { x: 9, y: 16, continent: "south-america", label: "Northern Peru & Western Amazon (Trujillo · Iquitos)", geometryMib: 360 },
  { x: 10, y: 16, continent: "south-america", label: "Central Amazon Basin (Manaus)", geometryMib: 245 },
  { x: 11, y: 16, continent: "south-america", label: "Eastern Amazon & Pará (Belém · São Luís)", geometryMib: 340 },
  { x: 12, y: 16, continent: "south-america", label: "Northeast Brazil (Fortaleza · Recife · Natal)", geometryMib: 680 },
  { x: 9, y: 17, continent: "south-america", label: "Southern Peru & Altiplano West (Lima · Cusco · Arequipa)", geometryMib: 540 },
  { x: 10, y: 17, continent: "south-america", label: "Bolivia & Mato Grosso (La Paz · Santa Cruz · Cuiabá)", geometryMib: 410 },
  { x: 11, y: 17, continent: "south-america", label: "Central Brazil Cerrado (Brasília · Goiânia)", geometryMib: 620 },
  { x: 12, y: 17, continent: "south-america", label: "Bahia & Minas Gerais (Salvador · Belo Horizonte · Vitória)", geometryMib: 820 },
  { x: 9, y: 18, continent: "south-america", label: "Northern Chile & Atacama (Antofagasta · Iquique)", geometryMib: 210 },
  { x: 10, y: 18, continent: "south-america", label: "Paraguay & NW Argentina (Asunción · Salta · Tucumán)", geometryMib: 480 },
  { x: 11, y: 18, continent: "south-america", label: "Southern Brazil (São Paulo · Curitiba · Porto Alegre)", geometryMib: 1920 },
  { x: 12, y: 18, continent: "south-america", label: "Rio de Janeiro & Atlantic Coast", geometryMib: 760 },
  { x: 9, y: 19, continent: "south-america", label: "Central Chile & Cuyo (Santiago · Valparaíso · Mendoza)", geometryMib: 780 },
  { x: 10, y: 19, continent: "south-america", label: "Pampas & Río de la Plata (Buenos Aires · Córdoba · Montevideo)", geometryMib: 1280 },
  { x: 11, y: 19, continent: "south-america", label: "Eastern Uruguay & Rio Grande South (Punta del Este)", geometryMib: 270 },
  { x: 9, y: 20, continent: "south-america", label: "Southern Chile & Lake District (Puerto Montt · Bariloche)", geometryMib: 265 },
  { x: 10, y: 20, continent: "south-america", label: "Argentine Patagonia (Comodoro Rivadavia · Trelew)", geometryMib: 160 },
  { x: 9, y: 21, continent: "south-america", label: "Tierra del Fuego & Magellan Strait (Punta Arenas · Ushuaia)", geometryMib: 145 },
  { x: 10, y: 21, continent: "south-america", label: "Southern Patagonia & Falkland Islands", geometryMib: 120 },

  // ── Africa (32 cells, ~12 GiB geometry) ────────────────────────────────────
  { x: 14, y: 13, continent: "africa", label: "Canary Islands & Atlantic Sahara (Las Palmas · Tenerife)", geometryMib: 290 },
  { x: 15, y: 13, continent: "africa", label: "Morocco & Western Algeria (Casablanca · Marrakesh)", geometryMib: 610 },
  { x: 16, y: 13, continent: "africa", label: "Central Algeria & Southern Tunisia (Ghardaïa)", geometryMib: 260 },
  { x: 17, y: 13, continent: "africa", label: "Libya & Cyrenaica (Tripoli S. · Benghazi)", geometryMib: 245 },
  { x: 18, y: 13, continent: "africa", label: "Egypt & Lower Nile (Cairo · Alexandria · Luxor)", geometryMib: 720 },
  { x: 14, y: 14, continent: "africa", label: "Senegal, Gambia, Mauritania & Cape Verde (Dakar · Nouakchott)", geometryMib: 370 },
  { x: 15, y: 14, continent: "africa", label: "Western Sahel (Bamako · Ouagadougou)", geometryMib: 340 },
  { x: 16, y: 14, continent: "africa", label: "Central Sahel & Northern Nigeria (Kano · Niamey)", geometryMib: 460 },
  { x: 17, y: 14, continent: "africa", label: "Lake Chad Basin (N'Djamena · Maiduguri)", geometryMib: 260 },
  { x: 18, y: 14, continent: "africa", label: "Sudan & Nubia (Khartoum · Port Sudan)", geometryMib: 295 },
  { x: 19, y: 14, continent: "africa", label: "Eritrea, Djibouti, N. Ethiopia & Red Sea (Asmara · Sanaa)", geometryMib: 390 },
  { x: 14, y: 15, continent: "africa", label: "Upper Guinea Coast (Conakry · Freetown · Monrovia)", geometryMib: 310 },
  { x: 15, y: 15, continent: "africa", label: "Gulf of Guinea West (Abidjan · Accra · Kumasi)", geometryMib: 580 },
  { x: 16, y: 15, continent: "africa", label: "Nigeria, Benin, Togo & Cameroon (Lagos · Abuja · Douala)", geometryMib: 920 },
  { x: 17, y: 15, continent: "africa", label: "Central Africa North (Yaoundé · Bangui)", geometryMib: 270 },
  { x: 18, y: 15, continent: "africa", label: "Great Lakes North & South Sudan (Kampala · Juba)", geometryMib: 460 },
  { x: 19, y: 15, continent: "africa", label: "Ethiopian Highlands (Addis Ababa · Dire Dawa)", geometryMib: 420 },
  { x: 20, y: 15, continent: "africa", label: "Horn of Africa & Somalia (Mogadishu · Hargeisa)", geometryMib: 215 },
  { x: 16, y: 16, continent: "africa", label: "Gabon & Equatorial Guinea (Libreville · Malabo)", geometryMib: 185 },
  { x: 17, y: 16, continent: "africa", label: "Congo Basin West & Northern Angola (Kinshasa · Brazzaville · Luanda)", geometryMib: 440 },
  { x: 18, y: 16, continent: "africa", label: "East African Rift & Great Lakes (Kigali · Bujumbura · Mwanza)", geometryMib: 540 },
  { x: 19, y: 16, continent: "africa", label: "Kenya & Coastal Tanzania (Nairobi · Dar es Salaam · Mombasa)", geometryMib: 760 },
  { x: 20, y: 16, continent: "africa", label: "Seychelles Archipelago (Victoria)", geometryMib: 115 },
  { x: 17, y: 17, continent: "africa", label: "Southern Angola & Northern Namibia (Huambo · Lubango)", geometryMib: 210 },
  { x: 18, y: 17, continent: "africa", label: "Zambezi Basin (Lusaka · Harare · Bulawayo)", geometryMib: 420 },
  { x: 19, y: 17, continent: "africa", label: "Malawi & Mozambique (Lilongwe · Blantyre · Beira)", geometryMib: 350 },
  { x: 20, y: 17, continent: "africa", label: "Madagascar & Mascarenes (Antananarivo · Mauritius · Réunion)", geometryMib: 440 },
  { x: 17, y: 18, continent: "africa", label: "Namibia & Kalahari West (Windhoek)", geometryMib: 195 },
  { x: 18, y: 18, continent: "africa", label: "Southern Africa Core (Johannesburg · Pretoria · Durban · Maputo)", geometryMib: 1180 },
  { x: 19, y: 18, continent: "africa", label: "Southern Mozambique & SW Madagascar (Toliara)", geometryMib: 180 },
  { x: 17, y: 19, continent: "africa", label: "Western Cape South Africa (Cape Town)", geometryMib: 520 },
  { x: 18, y: 19, continent: "africa", label: "Eastern Cape South Africa (Gqeberha · East London)", geometryMib: 320 },

  // ── Oceania (26 cells, ~6.5 GiB geometry) ──────────────────────────────────
  { x: 1, y: 14, continent: "oceania", label: "Western Hawaiian Islands (Honolulu · Kaua'i)", geometryMib: 220 },
  { x: 2, y: 14, continent: "oceania", label: "Eastern Hawaiian Islands (Maui · Hawai'i)", geometryMib: 195 },
  { x: 28, y: 14, continent: "oceania", label: "Guam & Mariana Islands (Hagåtña · Saipan)", geometryMib: 135 },
  { x: 28, y: 15, continent: "oceania", label: "Yap & Western Micronesia", geometryMib: 110 },
  { x: 29, y: 15, continent: "oceania", label: "Chuuk & Pohnpei (Federated States of Micronesia)", geometryMib: 110 },
  { x: 31, y: 15, continent: "oceania", label: "Marshall Islands & Tarawa (Majuro)", geometryMib: 110 },
  { x: 28, y: 16, continent: "oceania", label: "Papua New Guinea (Port Moresby · Lae)", geometryMib: 260 },
  { x: 29, y: 16, continent: "oceania", label: "Solomon Islands & New Britain (Honiara)", geometryMib: 135 },
  { x: 31, y: 16, continent: "oceania", label: "Tuvalu & Kiribati South", geometryMib: 105 },
  { x: 0, y: 17, continent: "oceania", label: "Samoa & American Samoa (Apia · Pago Pago)", geometryMib: 125 },
  { x: 2, y: 17, continent: "oceania", label: "Tahiti & Society Islands (Papeete)", geometryMib: 135 },
  { x: 26, y: 17, continent: "oceania", label: "Kimberley & NW Australia (Broome)", geometryMib: 125 },
  { x: 27, y: 17, continent: "oceania", label: "Top End Australia (Darwin)", geometryMib: 160 },
  { x: 28, y: 17, continent: "oceania", label: "North Queensland (Cairns · Townsville)", geometryMib: 260 },
  { x: 29, y: 17, continent: "oceania", label: "New Caledonia & Vanuatu North (Nouméa)", geometryMib: 160 },
  { x: 30, y: 17, continent: "oceania", label: "Vanuatu South & Fiji West (Port Vila)", geometryMib: 135 },
  { x: 31, y: 17, continent: "oceania", label: "Fiji & Tonga (Suva · Nuku'alofa)", geometryMib: 175 },
  { x: 26, y: 18, continent: "oceania", label: "Western Australia Midwest & Pilbara (Geraldton)", geometryMib: 175 },
  { x: 27, y: 18, continent: "oceania", label: "Red Centre Australia (Alice Springs)", geometryMib: 130 },
  { x: 28, y: 18, continent: "oceania", label: "South East Queensland (Brisbane · Gold Coast)", geometryMib: 780 },
  { x: 30, y: 18, continent: "oceania", label: "Norfolk & Lord Howe Islands", geometryMib: 105 },
  { x: 26, y: 19, continent: "oceania", label: "Southwest Australia (Perth)", geometryMib: 520 },
  { x: 27, y: 19, continent: "oceania", label: "South Australia (Adelaide)", geometryMib: 430 },
  { x: 28, y: 19, continent: "oceania", label: "Southeast Australia (Sydney · Melbourne · Canberra)", geometryMib: 1680 },
  { x: 31, y: 19, continent: "oceania", label: "North Island New Zealand (Auckland · Wellington)", geometryMib: 720 },
  { x: 28, y: 20, continent: "oceania", label: "Tasmania (Hobart · Launceston)", geometryMib: 250 },
  { x: 30, y: 20, continent: "oceania", label: "South Island NZ West (Queenstown · Invercargill)", geometryMib: 210 },
  { x: 31, y: 20, continent: "oceania", label: "South Island NZ East (Christchurch · Dunedin)", geometryMib: 320 },
];

function buildLandCell(raw: RawLandCell): Z5LandCell {
  const shard = shardId(CANONICAL_SHARD_ZOOM, raw.x, raw.y);
  const geometryBytes = Math.round(raw.geometryMib * MIB);
  const drivingRoutingBytes = Math.round(geometryBytes * DRIVING_ROUTING_RATIO);
  const routingBytes = Math.round(geometryBytes * FULL_ROUTING_RATIO);
  const searchBytes = Math.round(geometryBytes * SEARCH_INDEX_RATIO);
  const geometryDrivingBytes = geometryBytes + drivingRoutingBytes;
  const navDrivingBytes = geometryBytes + drivingRoutingBytes + searchBytes;
  const navFullBytes = geometryBytes + routingBytes + searchBytes;
  const fullStackBytes = Math.round(
    geometryBytes * (raw.fullRatio ?? FULL_STACK_RATIO),
  );
  // Terrain DEM1 scales primarily by land area (~160–340 MiB per z5 cell, independent of OSM building density).
  const terrainBytes = Math.round(
    (160 + Math.min(180, Math.sqrt(raw.geometryMib) * 4)) * MIB,
  );
  return {
    shard,
    x: raw.x,
    y: raw.y,
    continent: raw.continent,
    label: raw.label,
    bounds: shardBounds(CANONICAL_SHARD_ZOOM, raw.x, raw.y),
    estimatedGeometryBytes: geometryBytes,
    estimatedDrivingRoutingBytes: drivingRoutingBytes,
    estimatedRoutingBytes: routingBytes,
    estimatedSearchBytes: searchBytes,
    estimatedGeometryDrivingBytes: geometryDrivingBytes,
    estimatedNavDrivingBytes: navDrivingBytes,
    estimatedNavFullBytes: navFullBytes,
    estimatedFullStackBytes: fullStackBytes,
    estimatedTerrainBytes: terrainBytes,
  };
}

/** Deterministic sorted list of all canonical inhabited `z5` land cells (`x asc, y asc`). */
export const Z5_INHABITED_CELLS: readonly Z5LandCell[] = RAW_INHABITED_Z5_CELLS.map(
  buildLandCell,
).sort((a, b) => a.x - b.x || a.y - b.y);

/** Fast lookup map by canonical `"z5/<x>/<y>"` shard ID. */
export const Z5_LAND_CELL_MAP: ReadonlyMap<string, Z5LandCell> = new Map(
  Z5_INHABITED_CELLS.map((cell) => [cell.shard, cell]),
);

export function isInhabitedZ5Shard(shard: string): boolean {
  return isCanonicalZ5ShardId(shard) && Z5_LAND_CELL_MAP.has(shard);
}

export function getZ5LandCell(shard: string): Z5LandCell | undefined {
  if (!isCanonicalZ5ShardId(shard)) return undefined;
  return Z5_LAND_CELL_MAP.get(shard);
}

export function isValidContinentId(value: unknown): value is ContinentId {
  return (
    typeof value === "string" &&
    CONTINENT_IDS.includes(value as ContinentId)
  );
}

export function z5CellsByContinent(
  continent?: ContinentId | "all" | "world",
): readonly Z5LandCell[] {
  if (!continent || continent === "all" || continent === "world") {
    return Z5_INHABITED_CELLS;
  }
  return Z5_INHABITED_CELLS.filter((c) => c.continent === continent);
}

export function estimateZ5ShardBytes(
  cellOrShard: Z5LandCell | string,
  family: CoverageFamilyFilter = "geometry",
): number {
  const cell =
    typeof cellOrShard === "string"
      ? Z5_LAND_CELL_MAP.get(cellOrShard)
      : cellOrShard;
  if (!cell) return Math.round(500 * MIB);
  switch (family) {
    case "geometry-driving":
      return cell.estimatedGeometryDrivingBytes;
    case "nav-driving":
      return cell.estimatedNavDrivingBytes;
    case "nav-full":
      return cell.estimatedNavFullBytes;
    case "routing":
      return cell.estimatedRoutingBytes;
    case "full-stack":
      return cell.estimatedFullStackBytes;
    case "terrain":
      return cell.estimatedTerrainBytes;
    case "geometry":
    case "all":
    default:
      return cell.estimatedGeometryBytes;
  }
}

export function z5LandMaskSummary() {
  const byContinent: Record<
    ContinentId,
    {
      cells: number;
      geometryBytes: number;
      geometryDrivingBytes: number;
      navDrivingBytes: number;
      navFullBytes: number;
      fullStackBytes: number;
    }
  > = {
    europe: {
      cells: 0,
      geometryBytes: 0,
      geometryDrivingBytes: 0,
      navDrivingBytes: 0,
      navFullBytes: 0,
      fullStackBytes: 0,
    },
    "north-america": {
      cells: 0,
      geometryBytes: 0,
      geometryDrivingBytes: 0,
      navDrivingBytes: 0,
      navFullBytes: 0,
      fullStackBytes: 0,
    },
    asia: {
      cells: 0,
      geometryBytes: 0,
      geometryDrivingBytes: 0,
      navDrivingBytes: 0,
      navFullBytes: 0,
      fullStackBytes: 0,
    },
    "south-america": {
      cells: 0,
      geometryBytes: 0,
      geometryDrivingBytes: 0,
      navDrivingBytes: 0,
      navFullBytes: 0,
      fullStackBytes: 0,
    },
    africa: {
      cells: 0,
      geometryBytes: 0,
      geometryDrivingBytes: 0,
      navDrivingBytes: 0,
      navFullBytes: 0,
      fullStackBytes: 0,
    },
    oceania: {
      cells: 0,
      geometryBytes: 0,
      geometryDrivingBytes: 0,
      navDrivingBytes: 0,
      navFullBytes: 0,
      fullStackBytes: 0,
    },
  };
  let totalGeometryBytes = 0;
  let totalGeometryDrivingBytes = 0;
  let totalNavDrivingBytes = 0;
  let totalNavFullBytes = 0;
  let totalFullStackBytes = 0;
  for (const cell of Z5_INHABITED_CELLS) {
    const bucket = byContinent[cell.continent];
    bucket.cells++;
    bucket.geometryBytes += cell.estimatedGeometryBytes;
    bucket.geometryDrivingBytes += cell.estimatedGeometryDrivingBytes;
    bucket.navDrivingBytes += cell.estimatedNavDrivingBytes;
    bucket.navFullBytes += cell.estimatedNavFullBytes;
    bucket.fullStackBytes += cell.estimatedFullStackBytes;
    totalGeometryBytes += cell.estimatedGeometryBytes;
    totalGeometryDrivingBytes += cell.estimatedGeometryDrivingBytes;
    totalNavDrivingBytes += cell.estimatedNavDrivingBytes;
    totalNavFullBytes += cell.estimatedNavFullBytes;
    totalFullStackBytes += cell.estimatedFullStackBytes;
  }
  return {
    totalCells: Z5_INHABITED_CELLS.length,
    totalGeometryBytes,
    totalGeometryGib: +(totalGeometryBytes / GIB).toFixed(2),
    totalGeometryDrivingBytes,
    totalGeometryDrivingGib: +(totalGeometryDrivingBytes / GIB).toFixed(2),
    totalNavDrivingBytes,
    totalNavDrivingGib: +(totalNavDrivingBytes / GIB).toFixed(2),
    totalNavFullBytes,
    totalNavFullGib: +(totalNavFullBytes / GIB).toFixed(2),
    totalFullStackBytes,
    totalFullStackGib: +(totalFullStackBytes / GIB).toFixed(2),
    byContinent,
  };
}

/** Helper to check whether a canonical z5 shard string parses cleanly and return its `(x, y)`. */
export function parseInhabitedZ5Shard(shard: string): Z5LandCell {
  parseZ5ShardId(shard);
  const cell = Z5_LAND_CELL_MAP.get(shard);
  if (!cell) {
    throw new Error(`Shard ${shard} is outside the canonical inhabited land mask`);
  }
  return cell;
}
