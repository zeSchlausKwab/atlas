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
  | "routing"
  | "full-stack"
  | "terrain";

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
  /** Estimated ATLAS v4 3-mode routing (`RCL4`) size in bytes. */
  estimatedRoutingBytes: number;
  /** Estimated ATLAS v4 full-stack (`TIL3` + routing + search + objects + ai-scene) size in bytes. */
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
  /** Estimated v4 display geometry size in MiB (calibrated to empirical z5/17/11 = 7,168 MiB = 7.0 GiB). */
  geometryMib: number;
  /** Optional multiplier for full-stack / geometry ratio (default 2.0). */
  fullRatio?: number;
}

/**
 * Canonical inhabited `z5` land-cell mask (`32 × 32` Web Mercator grid, 268 cells).
 *
 * - Excludes open ocean cells and uninhabited Antarctica (`y >= 22`, south of 55.8°S).
 * - Excludes uninhabited high-Arctic icecap (`y <= 5`, north of 74.0°N).
 * - Calibrated empirically to `z5/17/11` (Central Europe / Alps / Vienna ≈ 7.0 GiB geometry),
 *   Europe ≈ 35 GiB geometry, lighter rural/steppe/desert cells 100–600 MiB,
 *   and total inhabited planet geometry ≈ 100 GiB.
 */
const RAW_INHABITED_Z5_CELLS: readonly RawLandCell[] = [
  // ── Europe (35 cells, ~35.0 GiB geometry) ──────────────────────────────────
  { x: 17, y: 6, continent: "europe", label: "Finnmark & North Cape (Hammerfest · Alta)", geometryMib: 115 },
  { x: 18, y: 6, continent: "europe", label: "Varanger & Barents West (Vardø · Kirkenes)", geometryMib: 110 },
  { x: 17, y: 7, continent: "europe", label: "Northern Norway & Lapland (Tromsø · Kiruna)", geometryMib: 165 },
  { x: 18, y: 7, continent: "europe", label: "Finnish Lapland & Kola (Rovaniemi · Murmansk)", geometryMib: 150 },
  { x: 19, y: 7, continent: "europe", label: "White Sea Coast (Arkhangelsk North)", geometryMib: 105 },
  { x: 14, y: 8, continent: "europe", label: "Iceland (Reykjavík)", geometryMib: 175 },
  { x: 15, y: 8, continent: "europe", label: "Faroe Islands (Tórshavn)", geometryMib: 105 },
  { x: 16, y: 8, continent: "europe", label: "Western Norway & Fjords (Trondheim)", geometryMib: 340 },
  { x: 17, y: 8, continent: "europe", label: "Central Sweden & Bothnia (Umeå)", geometryMib: 420 },
  { x: 18, y: 8, continent: "europe", label: "Central Finland & Karelia (Oulu · Tampere)", geometryMib: 390 },
  { x: 19, y: 8, continent: "europe", label: "Northern European Russia (Arkhangelsk · Vologda)", geometryMib: 190 },
  { x: 20, y: 8, continent: "europe", label: "Komi & Pechora Basin (Syktyvkar)", geometryMib: 130 },
  { x: 15, y: 9, continent: "europe", label: "Scotland & Northern Ireland (Edinburgh · Glasgow)", geometryMib: 680 },
  { x: 16, y: 9, continent: "europe", label: "Southern Norway & Jutland (Oslo · Bergen)", geometryMib: 820 },
  { x: 17, y: 9, continent: "europe", label: "Southern Sweden & Baltic West (Stockholm · Copenhagen)", geometryMib: 1220 },
  { x: 18, y: 9, continent: "europe", label: "Baltic States & Gulf of Finland (Helsinki · Riga · St. Petersburg)", geometryMib: 1020 },
  { x: 19, y: 9, continent: "europe", label: "Moscow & Upper Volga (Moscow · Yaroslavl)", geometryMib: 1280 },
  { x: 20, y: 9, continent: "europe", label: "Volga-Vyatka & Kazan (Nizhny Novgorod · Perm)", geometryMib: 480 },
  { x: 15, y: 10, continent: "europe", label: "Britain & Ireland (London · Dublin · Manchester)", geometryMib: 2240 },
  { x: 16, y: 10, continent: "europe", label: "Benelux, Northern Germany & Northern France (Paris N. · Amsterdam · Hamburg)", geometryMib: 4350 },
  { x: 17, y: 10, continent: "europe", label: "Eastern Germany, Poland & Bohemia (Berlin · Warsaw · Prague)", geometryMib: 2820 },
  { x: 18, y: 10, continent: "europe", label: "Ukraine West & Belarus (Kyiv · Lviv · Minsk)", geometryMib: 960 },
  { x: 19, y: 10, continent: "europe", label: "Central-South Russia & Eastern Ukraine (Kharkiv · Voronezh)", geometryMib: 620 },
  { x: 20, y: 10, continent: "europe", label: "Lower Volga & Samara (Saratov · Ufa)", geometryMib: 340 },
  { x: 15, y: 11, continent: "europe", label: "Northern Iberia & Western France (Porto · Bilbao · Bordeaux)", geometryMib: 1380 },
  { x: 16, y: 11, continent: "europe", label: "France, Switzerland & NW Italy (Zurich · Lyon · Milan · Marseille)", geometryMib: 3820 },
  { x: 17, y: 11, continent: "europe", label: "Central Europe & Alps (Vienna · Munich · Budapest · Venice)", geometryMib: 7168 },
  { x: 18, y: 11, continent: "europe", label: "Balkans East & Black Sea West (Bucharest · Sofia · Odesa)", geometryMib: 840 },
  { x: 19, y: 11, continent: "europe", label: "Caucasus & North Black Sea (Rostov · Tbilisi · Sochi)", geometryMib: 450 },
  { x: 13, y: 12, continent: "europe", label: "Azores Archipelago (Ponta Delgada)", geometryMib: 110 },
  { x: 14, y: 12, continent: "europe", label: "Madeira Archipelago (Funchal)", geometryMib: 115 },
  { x: 15, y: 12, continent: "europe", label: "Southern Iberia & Gibraltar (Madrid · Lisbon · Seville)", geometryMib: 1080 },
  { x: 16, y: 12, continent: "europe", label: "Western Mediterranean (Barcelona · Valencia · Sardinia · Tunis)", geometryMib: 740 },
  { x: 17, y: 12, continent: "europe", label: "Southern Italy & Adriatic South (Rome · Naples · Sicily)", geometryMib: 1040 },
  { x: 18, y: 12, continent: "europe", label: "Greece, Aegean & Western Anatolia (Athens · Istanbul · Izmir)", geometryMib: 780 },

  // ── North America (65 cells, ~22.0 GiB geometry) ───────────────────────────
  { x: 2, y: 6, continent: "north-america", label: "North Slope Alaska (Utqiaġvik · Prudhoe Bay)", geometryMib: 105 },
  { x: 4, y: 6, continent: "north-america", label: "Beaufort Coast & Banks Island (Tuktoyaktuk)", geometryMib: 105 },
  { x: 8, y: 6, continent: "north-america", label: "Northern Baffin Island (Pond Inlet)", geometryMib: 100 },
  { x: 10, y: 6, continent: "north-america", label: "Northwestern Greenland (Upernavik)", geometryMib: 100 },
  { x: 0, y: 7, continent: "north-america", label: "Bering Strait & St. Lawrence Island", geometryMib: 100 },
  { x: 1, y: 7, continent: "north-america", label: "Northwest Alaska (Kotzebue)", geometryMib: 105 },
  { x: 2, y: 7, continent: "north-america", label: "Northern Alaska & Brooks Range", geometryMib: 105 },
  { x: 3, y: 7, continent: "north-america", label: "Northern Yukon & Beaufort Coast", geometryMib: 100 },
  { x: 4, y: 7, continent: "north-america", label: "Mackenzie Delta (Inuvik)", geometryMib: 105 },
  { x: 5, y: 7, continent: "north-america", label: "Great Bear Lake & Kugluktuk", geometryMib: 100 },
  { x: 6, y: 7, continent: "north-america", label: "Kitikmeot & Victoria Island (Cambridge Bay)", geometryMib: 100 },
  { x: 7, y: 7, continent: "north-america", label: "Central Nunavut (Gjoa Haven)", geometryMib: 100 },
  { x: 8, y: 7, continent: "north-america", label: "Foxe Basin (Igloolik)", geometryMib: 100 },
  { x: 9, y: 7, continent: "north-america", label: "Central Baffin Island (Clyde River)", geometryMib: 100 },
  { x: 10, y: 7, continent: "north-america", label: "West Greenland Coast (Sisimiut)", geometryMib: 105 },
  { x: 11, y: 7, continent: "north-america", label: "Western Greenland North (Ilulissat)", geometryMib: 105 },
  { x: 1, y: 8, continent: "north-america", label: "Western Alaska & Seward Peninsula (Nome)", geometryMib: 110 },
  { x: 2, y: 8, continent: "north-america", label: "Interior Alaska (Fairbanks)", geometryMib: 145 },
  { x: 3, y: 8, continent: "north-america", label: "Yukon & Eastern Alaska (Whitehorse)", geometryMib: 120 },
  { x: 4, y: 8, continent: "north-america", label: "Northwest Territories West (Norman Wells)", geometryMib: 105 },
  { x: 5, y: 8, continent: "north-america", label: "Great Slave Lake (Yellowknife)", geometryMib: 115 },
  { x: 6, y: 8, continent: "north-america", label: "Western Nunavut (Rankin Inlet)", geometryMib: 105 },
  { x: 7, y: 8, continent: "north-america", label: "Hudson Bay NW (Arviat · Baker Lake)", geometryMib: 100 },
  { x: 9, y: 8, continent: "north-america", label: "Southern Baffin Island (Iqaluit)", geometryMib: 110 },
  { x: 11, y: 8, continent: "north-america", label: "Southern Greenland (Nuuk)", geometryMib: 115 },
  { x: 12, y: 8, continent: "north-america", label: "East Greenland Coast (Tasiilaq)", geometryMib: 100 },
  { x: 1, y: 9, continent: "north-america", label: "Bristol Bay & Alaska Peninsula (Bethel)", geometryMib: 110 },
  { x: 2, y: 9, continent: "north-america", label: "Southcentral Alaska (Anchorage · Kodiak)", geometryMib: 185 },
  { x: 3, y: 9, continent: "north-america", label: "Southeast Alaska Panhandle (Juneau)", geometryMib: 135 },
  { x: 4, y: 9, continent: "north-america", label: "Northern British Columbia (Prince George N.)", geometryMib: 155 },
  { x: 5, y: 9, continent: "north-america", label: "Northern Alberta (Fort McMurray)", geometryMib: 180 },
  { x: 6, y: 9, continent: "north-america", label: "Northern Saskatchewan", geometryMib: 120 },
  { x: 7, y: 9, continent: "north-america", label: "Northern Manitoba (Thompson · Churchill)", geometryMib: 120 },
  { x: 8, y: 9, continent: "north-america", label: "James Bay & Northern Ontario Coast", geometryMib: 115 },
  { x: 9, y: 9, continent: "north-america", label: "Northern Quebec (Nunavik)", geometryMib: 120 },
  { x: 10, y: 9, continent: "north-america", label: "Labrador Coast (Happy Valley-Goose Bay)", geometryMib: 120 },
  { x: 11, y: 9, continent: "north-america", label: "Cape Farewell Greenland (Qaqortoq)", geometryMib: 105 },
  { x: 1, y: 10, continent: "north-america", label: "Eastern Aleutian Islands (Unalaska)", geometryMib: 105 },
  { x: 4, y: 10, continent: "north-america", label: "Vancouver Island & BC Coast (Victoria · Prince Rupert)", geometryMib: 290 },
  { x: 5, y: 10, continent: "north-america", label: "Canadian Rockies & Alberta (Vancouver · Calgary · Edmonton)", geometryMib: 760 },
  { x: 6, y: 10, continent: "north-america", label: "Canadian Prairies West (Saskatoon · Regina)", geometryMib: 290 },
  { x: 7, y: 10, continent: "north-america", label: "Manitoba & Lake Winnipeg (Winnipeg)", geometryMib: 310 },
  { x: 8, y: 10, continent: "north-america", label: "Northern Ontario & Lake Superior N. (Thunder Bay)", geometryMib: 250 },
  { x: 9, y: 10, continent: "north-america", label: "Central Quebec & St. Lawrence N. (Saguenay)", geometryMib: 320 },
  { x: 10, y: 10, continent: "north-america", label: "Newfoundland & Gulf of St. Lawrence (St. John's)", geometryMib: 240 },
  { x: 4, y: 11, continent: "north-america", label: "Pacific Northwest Coast (Olympic · Oregon Coast)", geometryMib: 230 },
  { x: 5, y: 11, continent: "north-america", label: "Pacific Northwest & Columbia Basin (Seattle · Portland · Boise)", geometryMib: 1040 },
  { x: 6, y: 11, continent: "north-america", label: "Northern Rockies & High Plains (Billings · Rapid City)", geometryMib: 390 },
  { x: 7, y: 11, continent: "north-america", label: "Upper Midwest (Minneapolis · Omaha · Des Moines)", geometryMib: 840 },
  { x: 8, y: 11, continent: "north-america", label: "Great Lakes (Chicago · Detroit · Toronto · Cleveland)", geometryMib: 1850 },
  { x: 9, y: 11, continent: "north-america", label: "US Northeast & St. Lawrence (Boston · Montreal · Upstate NY)", geometryMib: 1620 },
  { x: 10, y: 11, continent: "north-america", label: "Maritime Provinces (Halifax · Moncton)", geometryMib: 310 },
  { x: 4, y: 12, continent: "north-america", label: "Northern California Coast (Eureka · Redwood Coast)", geometryMib: 140 },
  { x: 5, y: 12, continent: "north-america", label: "California & Great Basin (San Francisco · Los Angeles · Las Vegas)", geometryMib: 1680 },
  { x: 6, y: 12, continent: "north-america", label: "US Mountain Southwest (Denver · Phoenix · Salt Lake City)", geometryMib: 940 },
  { x: 7, y: 12, continent: "north-america", label: "US South Central Plains (Dallas · Kansas City · Oklahoma City)", geometryMib: 980 },
  { x: 8, y: 12, continent: "north-america", label: "US Southeast Interior (Atlanta · Nashville · Charlotte · St. Louis)", geometryMib: 1360 },
  { x: 9, y: 12, continent: "north-america", label: "US Mid-Atlantic (New York · Philadelphia · Washington DC · Raleigh)", geometryMib: 1760 },
  { x: 10, y: 12, continent: "north-america", label: "Bermuda (Hamilton)", geometryMib: 105 },
  { x: 5, y: 13, continent: "north-america", label: "Baja California & Southern California Coast (Tijuana · La Paz)", geometryMib: 210 },
  { x: 6, y: 13, continent: "north-america", label: "Northern Mexico & Desert SW (Chihuahua · Hermosillo · El Paso)", geometryMib: 280 },
  { x: 7, y: 13, continent: "north-america", label: "Texas Gulf & NE Mexico (Houston · San Antonio · Monterrey)", geometryMib: 760 },
  { x: 8, y: 13, continent: "north-america", label: "Florida, US Gulf & Western Cuba (Miami · Tampa · New Orleans · Havana)", geometryMib: 890 },
  { x: 9, y: 13, continent: "north-america", label: "Bahamas & Eastern Cuba (Nassau · Santiago de Cuba)", geometryMib: 180 },
  { x: 6, y: 14, continent: "north-america", label: "Western Mexico (Guadalajara · Puerto Vallarta)", geometryMib: 290 },
  { x: 7, y: 14, continent: "north-america", label: "Central & Southern Mexico (Mexico City · Puebla · Oaxaca)", geometryMib: 610 },
  { x: 8, y: 14, continent: "north-america", label: "Yucatán & Northern Central America (Cancún · Guatemala City · San Salvador)", geometryMib: 340 },
  { x: 9, y: 14, continent: "north-america", label: "Greater Antilles (Kingston · Santo Domingo · San Juan)", geometryMib: 280 },
  { x: 10, y: 14, continent: "north-america", label: "Lesser Antilles (Barbados · Martinique · Guadeloupe)", geometryMib: 155 },
  { x: 8, y: 15, continent: "north-america", label: "Southern Central America (San José · Panama City)", geometryMib: 260 },

  // ── Asia (91 cells, ~25.0 GiB geometry) ────────────────────────────────────
  { x: 20, y: 6, continent: "asia", label: "Yamal Peninsula North (Sabetta)", geometryMib: 100 },
  { x: 22, y: 6, continent: "asia", label: "Taimyr Coast (Dikson)", geometryMib: 100 },
  { x: 25, y: 6, continent: "asia", label: "Lena Delta (Tiksi)", geometryMib: 100 },
  { x: 29, y: 6, continent: "asia", label: "East Siberian Coast (Pevek)", geometryMib: 100 },
  { x: 20, y: 7, continent: "asia", label: "Vorkuta & Yamal South (Salekhard W.)", geometryMib: 115 },
  { x: 21, y: 7, continent: "asia", label: "Ob Gulf & Yamal (Salekhard · Novy Urengoy)", geometryMib: 130 },
  { x: 22, y: 7, continent: "asia", label: "Taimyr & Lower Yenisei (Norilsk)", geometryMib: 115 },
  { x: 23, y: 7, continent: "asia", label: "Northern Evenkia (Tura N.)", geometryMib: 100 },
  { x: 24, y: 7, continent: "asia", label: "Olenyok & NW Sakha", geometryMib: 100 },
  { x: 25, y: 7, continent: "asia", label: "Lower Lena (Zhigansk)", geometryMib: 100 },
  { x: 26, y: 7, continent: "asia", label: "Verkhoyansk Range", geometryMib: 100 },
  { x: 27, y: 7, continent: "asia", label: "Lower Indigirka & Kolyma", geometryMib: 100 },
  { x: 28, y: 7, continent: "asia", label: "Kolyma Mouth (Chersky)", geometryMib: 100 },
  { x: 29, y: 7, continent: "asia", label: "Western Chukotka (Bilibino)", geometryMib: 100 },
  { x: 30, y: 7, continent: "asia", label: "Eastern Chukotka (Anadyr N.)", geometryMib: 100 },
  { x: 31, y: 7, continent: "asia", label: "Chukchi Peninsula (Provideniya)", geometryMib: 100 },
  { x: 21, y: 8, continent: "asia", label: "West Siberian Oil Basin (Surgut · Khanty-Mansiysk)", geometryMib: 165 },
  { x: 22, y: 8, continent: "asia", label: "Ob-Yenisei Taiga", geometryMib: 110 },
  { x: 23, y: 8, continent: "asia", label: "Central Siberian Plateau West", geometryMib: 105 },
  { x: 24, y: 8, continent: "asia", label: "Central Siberian Plateau East", geometryMib: 105 },
  { x: 25, y: 8, continent: "asia", label: "Western Sakha (Mirny)", geometryMib: 110 },
  { x: 26, y: 8, continent: "asia", label: "Lena Basin West (Vilyuysk)", geometryMib: 110 },
  { x: 27, y: 8, continent: "asia", label: "Central Yakutia (Yakutsk)", geometryMib: 135 },
  { x: 28, y: 8, continent: "asia", label: "Upper Kolyma & Indigirka", geometryMib: 105 },
  { x: 29, y: 8, continent: "asia", label: "Magadan Coast & Kolyma South", geometryMib: 110 },
  { x: 30, y: 8, continent: "asia", label: "Northern Kamchatka & Koryakia", geometryMib: 105 },
  { x: 31, y: 8, continent: "asia", label: "Anadyr & Bering Coast", geometryMib: 105 },
  { x: 21, y: 9, continent: "asia", label: "Central Urals (Yekaterinburg · Tyumen)", geometryMib: 380 },
  { x: 22, y: 9, continent: "asia", label: "Western Siberia South (Omsk · Tobolsk)", geometryMib: 210 },
  { x: 23, y: 9, continent: "asia", label: "Kuzbass & Tomsk (Tomsk · Kemerovo)", geometryMib: 245 },
  { x: 24, y: 9, continent: "asia", label: "Krasnoyarsk Krai (Krasnoyarsk)", geometryMib: 220 },
  { x: 25, y: 9, continent: "asia", label: "Angara & Northern Irkutsk (Bratsk)", geometryMib: 145 },
  { x: 26, y: 9, continent: "asia", label: "Northern Baikal & Stanovoy", geometryMib: 120 },
  { x: 27, y: 9, continent: "asia", label: "Aldan & Upper Amur (Neryungri)", geometryMib: 120 },
  { x: 28, y: 9, continent: "asia", label: "Sea of Okhotsk West Coast", geometryMib: 110 },
  { x: 29, y: 9, continent: "asia", label: "Magadan & Taui Bay", geometryMib: 110 },
  { x: 30, y: 9, continent: "asia", label: "Kamchatka Peninsula (Petropavlovsk-Kamchatsky)", geometryMib: 135 },
  { x: 21, y: 10, continent: "asia", label: "Southern Urals & NW Kazakhstan (Chelyabinsk · Kostanay)", geometryMib: 290 },
  { x: 22, y: 10, continent: "asia", label: "Northern Kazakhstan (Astana · Karaganda)", geometryMib: 230 },
  { x: 23, y: 10, continent: "asia", label: "Altai & Novosibirsk (Novosibirsk · Barnaul)", geometryMib: 310 },
  { x: 24, y: 10, continent: "asia", label: "Sayan & Tuva (Abakan · Kyzyl)", geometryMib: 140 },
  { x: 25, y: 10, continent: "asia", label: "Lake Baikal South (Irkutsk · Ulan-Ude)", geometryMib: 210 },
  { x: 26, y: 10, continent: "asia", label: "Transbaikal & Eastern Mongolia (Chita · Hailar)", geometryMib: 160 },
  { x: 27, y: 10, continent: "asia", label: "Amur Valley (Blagoveshchensk · Heihe)", geometryMib: 175 },
  { x: 28, y: 10, continent: "asia", label: "Lower Amur & Sakhalin (Khabarovsk · Yuzhno-Sakhalinsk)", geometryMib: 225 },
  { x: 29, y: 10, continent: "asia", label: "Northern Kuril Islands", geometryMib: 105 },
  { x: 20, y: 11, continent: "asia", label: "Caspian Basin & Western Kazakhstan (Baku N. · Atyrau)", geometryMib: 230 },
  { x: 21, y: 11, continent: "asia", label: "Aral Basin & Western Uzbekistan (Nukus · Kyzylorda)", geometryMib: 160 },
  { x: 22, y: 11, continent: "asia", label: "Tian Shan & Fergana (Almaty · Tashkent · Bishkek)", geometryMib: 380 },
  { x: 23, y: 11, continent: "asia", label: "Northern Xinjiang (Ürümqi)", geometryMib: 175 },
  { x: 24, y: 11, continent: "asia", label: "Western Mongolia & Altai Gobi", geometryMib: 120 },
  { x: 25, y: 11, continent: "asia", label: "Central Mongolia (Ulaanbaatar)", geometryMib: 175 },
  { x: 26, y: 11, continent: "asia", label: "Inner Mongolia East & Heilongjiang West", geometryMib: 210 },
  { x: 27, y: 11, continent: "asia", label: "Northeast China & Primorye (Harbin · Shenyang · Vladivostok)", geometryMib: 490 },
  { x: 28, y: 11, continent: "asia", label: "Hokkaido & Northern Honshu (Sapporo · Aomori)", geometryMib: 640 },
  { x: 29, y: 11, continent: "asia", label: "Southern Kuril Islands", geometryMib: 105 },
  { x: 19, y: 12, continent: "asia", label: "Eastern Anatolia, Levant N. & Caucasus S. (Ankara · Yerevan · Baku · Damascus)", geometryMib: 590 },
  { x: 20, y: 12, continent: "asia", label: "Mesopotamia & Western Iran (Tehran · Baghdad · Tabriz)", geometryMib: 520 },
  { x: 21, y: 12, continent: "asia", label: "Khorasan & Turkmenistan (Mashhad · Ashgabat · Herat)", geometryMib: 245 },
  { x: 22, y: 12, continent: "asia", label: "Hindu Kush & Northern Pakistan (Kabul · Islamabad · Lahore)", geometryMib: 480 },
  { x: 23, y: 12, continent: "asia", label: "Kashmir, Tarim Basin & Western Tibet", geometryMib: 225 },
  { x: 24, y: 12, continent: "asia", label: "Qinghai & Hexi Corridor (Lanzhou · Xining)", geometryMib: 190 },
  { x: 25, y: 12, continent: "asia", label: "Yellow River & Loess Plateau (Xi'an · Zhengzhou · Taiyuan)", geometryMib: 410 },
  { x: 26, y: 12, continent: "asia", label: "North China Plain (Beijing · Tianjin · Jinan · Qingdao)", geometryMib: 690 },
  { x: 27, y: 12, continent: "asia", label: "Korean Peninsula & Kyushu (Seoul · Busan · Fukuoka)", geometryMib: 1180 },
  { x: 28, y: 12, continent: "asia", label: "Central Honshu Japan (Tokyo · Osaka · Nagoya)", geometryMib: 1890 },
  { x: 19, y: 13, continent: "asia", label: "Levant, Sinai & Hejaz North (Jerusalem · Amman · Medina)", geometryMib: 420 },
  { x: 20, y: 13, continent: "asia", label: "Persian Gulf & Arabian Peninsula (Riyadh · Dubai · Doha · Kuwait)", geometryMib: 540 },
  { x: 21, y: 13, continent: "asia", label: "Indus Delta & Oman (Karachi · Muscat)", geometryMib: 330 },
  { x: 22, y: 13, continent: "asia", label: "Northern & Western India (Delhi · Jaipur · Ahmedabad)", geometryMib: 720 },
  { x: 23, y: 13, continent: "asia", label: "Gangetic Plain, Nepal & Bangladesh (Kolkata · Dhaka · Kathmandu)", geometryMib: 860 },
  { x: 24, y: 13, continent: "asia", label: "Sichuan Basin, Yunnan & N. Myanmar (Chengdu · Chongqing · Kunming)", geometryMib: 450 },
  { x: 25, y: 13, continent: "asia", label: "South-Central China (Wuhan · Changsha · Nanning · Hanoi N.)", geometryMib: 490 },
  { x: 26, y: 13, continent: "asia", label: "East & South China Coast & Taiwan (Shanghai · Shenzhen · Hong Kong · Taipei)", geometryMib: 1140 },
  { x: 27, y: 13, continent: "asia", label: "Ryukyu Islands (Okinawa)", geometryMib: 175 },
  { x: 20, y: 14, continent: "asia", label: "Southern Arabia (Aden · Salalah)", geometryMib: 175 },
  { x: 22, y: 14, continent: "asia", label: "Deccan & Western India (Mumbai · Pune · Hyderabad · Bengaluru)", geometryMib: 740 },
  { x: 23, y: 14, continent: "asia", label: "Eastern India Coast (Chennai · Visakhapatnam)", geometryMib: 360 },
  { x: 24, y: 14, continent: "asia", label: "Myanmar & Western Thailand (Yangon · Chiang Mai)", geometryMib: 295 },
  { x: 25, y: 14, continent: "asia", label: "Indochina (Bangkok · Ho Chi Minh City · Phnom Penh · Hanoi)", geometryMib: 640 },
  { x: 26, y: 14, continent: "asia", label: "Northern Philippines (Manila · Luzon)", geometryMib: 490 },
  { x: 27, y: 14, continent: "asia", label: "Central Philippines (Cebu · Visayas)", geometryMib: 220 },
  { x: 22, y: 15, continent: "asia", label: "Southern India, Sri Lanka & Maldives (Kochi · Colombo · Malé)", geometryMib: 440 },
  { x: 23, y: 15, continent: "asia", label: "Andaman & Nicobar Islands", geometryMib: 110 },
  { x: 24, y: 15, continent: "asia", label: "Malay Peninsula & Northern Sumatra (Kuala Lumpur · Penang · Medan)", geometryMib: 520 },
  { x: 25, y: 15, continent: "asia", label: "Singapore & Western Borneo (Singapore · Kuching · Brunei)", geometryMib: 460 },
  { x: 26, y: 15, continent: "asia", label: "Eastern Borneo & Mindanao (Kota Kinabalu · Davao)", geometryMib: 360 },
  { x: 27, y: 15, continent: "asia", label: "North Maluku & Palau", geometryMib: 135 },
  { x: 24, y: 16, continent: "asia", label: "Southern Sumatra (Palembang · Lampung)", geometryMib: 250 },
  { x: 25, y: 16, continent: "asia", label: "Java, Bali & Southern Borneo (Jakarta · Surabaya · Bandung)", geometryMib: 860 },
  { x: 26, y: 16, continent: "asia", label: "Sulawesi & Lesser Sundas (Makassar · Timor)", geometryMib: 330 },
  { x: 27, y: 16, continent: "asia", label: "Maluku & Western New Guinea (Ambon · Sorong)", geometryMib: 175 },

  // ── South America (24 cells, ~7.2 GiB geometry) ────────────────────────────
  { x: 9, y: 15, continent: "south-america", label: "Colombia & Western Venezuela (Bogotá · Medellín · Maracaibo)", geometryMib: 460 },
  { x: 10, y: 15, continent: "south-america", label: "Eastern Venezuela, Guyana & Trinidad (Caracas · Georgetown)", geometryMib: 260 },
  { x: 11, y: 15, continent: "south-america", label: "Suriname & French Guiana (Paramaribo · Cayenne)", geometryMib: 135 },
  { x: 7, y: 16, continent: "south-america", label: "Galápagos Islands (Puerto Ayora)", geometryMib: 105 },
  { x: 8, y: 16, continent: "south-america", label: "Ecuador & Coastal Andes (Quito · Guayaquil)", geometryMib: 290 },
  { x: 9, y: 16, continent: "south-america", label: "Northern Peru & Western Amazon (Trujillo · Iquitos)", geometryMib: 230 },
  { x: 10, y: 16, continent: "south-america", label: "Central Amazon Basin (Manaus)", geometryMib: 175 },
  { x: 11, y: 16, continent: "south-america", label: "Eastern Amazon & Pará (Belém · São Luís)", geometryMib: 215 },
  { x: 12, y: 16, continent: "south-america", label: "Northeast Brazil (Fortaleza · Recife · Natal)", geometryMib: 390 },
  { x: 9, y: 17, continent: "south-america", label: "Southern Peru & Altiplano West (Lima · Cusco · Arequipa)", geometryMib: 315 },
  { x: 10, y: 17, continent: "south-america", label: "Bolivia & Mato Grosso (La Paz · Santa Cruz · Cuiabá)", geometryMib: 250 },
  { x: 11, y: 17, continent: "south-america", label: "Central Brazil Cerrado (Brasília · Goiânia)", geometryMib: 360 },
  { x: 12, y: 17, continent: "south-america", label: "Bahia & Minas Gerais (Salvador · Belo Horizonte · Vitória)", geometryMib: 465 },
  { x: 9, y: 18, continent: "south-america", label: "Northern Chile & Atacama (Antofagasta · Iquique)", geometryMib: 145 },
  { x: 10, y: 18, continent: "south-america", label: "Paraguay & NW Argentina (Asunción · Salta · Tucumán)", geometryMib: 280 },
  { x: 11, y: 18, continent: "south-america", label: "Southern Brazil (São Paulo · Curitiba · Porto Alegre)", geometryMib: 1020 },
  { x: 12, y: 18, continent: "south-america", label: "Rio de Janeiro & Atlantic Coast", geometryMib: 420 },
  { x: 9, y: 19, continent: "south-america", label: "Central Chile & Cuyo (Santiago · Valparaíso · Mendoza)", geometryMib: 430 },
  { x: 10, y: 19, continent: "south-america", label: "Pampas & Río de la Plata (Buenos Aires · Córdoba · Montevideo)", geometryMib: 690 },
  { x: 11, y: 19, continent: "south-america", label: "Eastern Uruguay & Rio Grande South (Punta del Este)", geometryMib: 175 },
  { x: 9, y: 20, continent: "south-america", label: "Southern Chile & Lake District (Puerto Montt · Bariloche)", geometryMib: 175 },
  { x: 10, y: 20, continent: "south-america", label: "Argentine Patagonia (Comodoro Rivadavia · Trelew)", geometryMib: 120 },
  { x: 9, y: 21, continent: "south-america", label: "Tierra del Fuego & Magellan Strait (Punta Arenas · Ushuaia)", geometryMib: 115 },
  { x: 10, y: 21, continent: "south-america", label: "Southern Patagonia & Falkland Islands", geometryMib: 105 },

  // ── Africa (32 cells, ~7.6 GiB geometry) ───────────────────────────────────
  { x: 14, y: 13, continent: "africa", label: "Canary Islands & Atlantic Sahara (Las Palmas · Tenerife)", geometryMib: 185 },
  { x: 15, y: 13, continent: "africa", label: "Morocco & Western Algeria (Casablanca · Marrakesh)", geometryMib: 340 },
  { x: 16, y: 13, continent: "africa", label: "Central Algeria & Southern Tunisia (Ghardaïa)", geometryMib: 170 },
  { x: 17, y: 13, continent: "africa", label: "Libya & Cyrenaica (Tripoli S. · Benghazi)", geometryMib: 160 },
  { x: 18, y: 13, continent: "africa", label: "Egypt & Lower Nile (Cairo · Alexandria · Luxor)", geometryMib: 390 },
  { x: 14, y: 14, continent: "africa", label: "Senegal, Gambia, Mauritania & Cape Verde (Dakar · Nouakchott)", geometryMib: 230 },
  { x: 15, y: 14, continent: "africa", label: "Western Sahel (Bamako · Ouagadougou)", geometryMib: 210 },
  { x: 16, y: 14, continent: "africa", label: "Central Sahel & Northern Nigeria (Kano · Niamey)", geometryMib: 280 },
  { x: 17, y: 14, continent: "africa", label: "Lake Chad Basin (N'Djamena · Maiduguri)", geometryMib: 175 },
  { x: 18, y: 14, continent: "africa", label: "Sudan & Nubia (Khartoum · Port Sudan)", geometryMib: 195 },
  { x: 19, y: 14, continent: "africa", label: "Eritrea, Djibouti, N. Ethiopia & Red Sea (Asmara · Sanaa)", geometryMib: 250 },
  { x: 14, y: 15, continent: "africa", label: "Upper Guinea Coast (Conakry · Freetown · Monrovia)", geometryMib: 195 },
  { x: 15, y: 15, continent: "africa", label: "Gulf of Guinea West (Abidjan · Accra · Kumasi)", geometryMib: 340 },
  { x: 16, y: 15, continent: "africa", label: "Nigeria, Benin, Togo & Cameroon (Lagos · Abuja · Douala)", geometryMib: 520 },
  { x: 17, y: 15, continent: "africa", label: "Central Africa North (Yaoundé · Bangui)", geometryMib: 180 },
  { x: 18, y: 15, continent: "africa", label: "Great Lakes North & South Sudan (Kampala · Juba)", geometryMib: 275 },
  { x: 19, y: 15, continent: "africa", label: "Ethiopian Highlands (Addis Ababa · Dire Dawa)", geometryMib: 260 },
  { x: 20, y: 15, continent: "africa", label: "Horn of Africa & Somalia (Mogadishu · Hargeisa)", geometryMib: 150 },
  { x: 16, y: 16, continent: "africa", label: "Gabon & Equatorial Guinea (Libreville · Malabo)", geometryMib: 135 },
  { x: 17, y: 16, continent: "africa", label: "Congo Basin West & Northern Angola (Kinshasa · Brazzaville · Luanda)", geometryMib: 275 },
  { x: 18, y: 16, continent: "africa", label: "East African Rift & Great Lakes (Kigali · Bujumbura · Mwanza)", geometryMib: 310 },
  { x: 19, y: 16, continent: "africa", label: "Kenya & Coastal Tanzania (Nairobi · Dar es Salaam · Mombasa)", geometryMib: 420 },
  { x: 20, y: 16, continent: "africa", label: "Seychelles Archipelago (Victoria)", geometryMib: 105 },
  { x: 17, y: 17, continent: "africa", label: "Southern Angola & Northern Namibia (Huambo · Lubango)", geometryMib: 145 },
  { x: 18, y: 17, continent: "africa", label: "Zambezi Basin (Lusaka · Harare · Bulawayo)", geometryMib: 250 },
  { x: 19, y: 17, continent: "africa", label: "Malawi & Mozambique (Lilongwe · Blantyre · Beira)", geometryMib: 215 },
  { x: 20, y: 17, continent: "africa", label: "Madagascar & Mascarenes (Antananarivo · Mauritius · Réunion)", geometryMib: 255 },
  { x: 17, y: 18, continent: "africa", label: "Namibia & Kalahari West (Windhoek)", geometryMib: 140 },
  { x: 18, y: 18, continent: "africa", label: "Southern Africa Core (Johannesburg · Pretoria · Durban · Maputo)", geometryMib: 640 },
  { x: 19, y: 18, continent: "africa", label: "Southern Mozambique & SW Madagascar (Toliara)", geometryMib: 130 },
  { x: 17, y: 19, continent: "africa", label: "Western Cape South Africa (Cape Town)", geometryMib: 295 },
  { x: 18, y: 19, continent: "africa", label: "Eastern Cape South Africa (Gqeberha · East London)", geometryMib: 200 },

  // ── Oceania (26 cells, ~4.7 GiB geometry) ──────────────────────────────────
  { x: 1, y: 14, continent: "oceania", label: "Western Hawaiian Islands (Honolulu · Kaua'i)", geometryMib: 145 },
  { x: 2, y: 14, continent: "oceania", label: "Eastern Hawaiian Islands (Maui · Hawai'i)", geometryMib: 140 },
  { x: 28, y: 14, continent: "oceania", label: "Guam & Mariana Islands (Hagåtña · Saipan)", geometryMib: 115 },
  { x: 28, y: 15, continent: "oceania", label: "Yap & Western Micronesia", geometryMib: 105 },
  { x: 29, y: 15, continent: "oceania", label: "Chuuk & Pohnpei (Federated States of Micronesia)", geometryMib: 105 },
  { x: 31, y: 15, continent: "oceania", label: "Marshall Islands & Tarawa (Majuro)", geometryMib: 105 },
  { x: 28, y: 16, continent: "oceania", label: "Papua New Guinea (Port Moresby · Lae)", geometryMib: 180 },
  { x: 29, y: 16, continent: "oceania", label: "Solomon Islands & New Britain (Honiara)", geometryMib: 115 },
  { x: 31, y: 16, continent: "oceania", label: "Tuvalu & Kiribati South", geometryMib: 100 },
  { x: 0, y: 17, continent: "oceania", label: "Samoa & American Samoa (Apia · Pago Pago)", geometryMib: 110 },
  { x: 2, y: 17, continent: "oceania", label: "Tahiti & Society Islands (Papeete)", geometryMib: 115 },
  { x: 26, y: 17, continent: "oceania", label: "Kimberley & NW Australia (Broome)", geometryMib: 110 },
  { x: 27, y: 17, continent: "oceania", label: "Top End Australia (Darwin)", geometryMib: 125 },
  { x: 28, y: 17, continent: "oceania", label: "North Queensland (Cairns · Townsville)", geometryMib: 175 },
  { x: 29, y: 17, continent: "oceania", label: "New Caledonia & Vanuatu North (Nouméa)", geometryMib: 120 },
  { x: 30, y: 17, continent: "oceania", label: "Vanuatu South & Fiji West (Port Vila)", geometryMib: 115 },
  { x: 31, y: 17, continent: "oceania", label: "Fiji & Tonga (Suva · Nuku'alofa)", geometryMib: 135 },
  { x: 26, y: 18, continent: "oceania", label: "Western Australia Midwest & Pilbara (Geraldton)", geometryMib: 135 },
  { x: 27, y: 18, continent: "oceania", label: "Red Centre Australia (Alice Springs)", geometryMib: 110 },
  { x: 28, y: 18, continent: "oceania", label: "South East Queensland (Brisbane · Gold Coast)", geometryMib: 420 },
  { x: 30, y: 18, continent: "oceania", label: "Norfolk & Lord Howe Islands", geometryMib: 100 },
  { x: 26, y: 19, continent: "oceania", label: "Southwest Australia (Perth)", geometryMib: 295 },
  { x: 27, y: 19, continent: "oceania", label: "South Australia (Adelaide)", geometryMib: 255 },
  { x: 28, y: 19, continent: "oceania", label: "Southeast Australia (Sydney · Melbourne · Canberra)", geometryMib: 860 },
  { x: 31, y: 19, continent: "oceania", label: "North Island New Zealand (Auckland · Wellington)", geometryMib: 390 },
  { x: 28, y: 20, continent: "oceania", label: "Tasmania (Hobart · Launceston)", geometryMib: 160 },
  { x: 30, y: 20, continent: "oceania", label: "South Island NZ West (Queenstown · Invercargill)", geometryMib: 140 },
  { x: 31, y: 20, continent: "oceania", label: "South Island NZ East (Christchurch · Dunedin)", geometryMib: 195 },
];

function buildLandCell(raw: RawLandCell): Z5LandCell {
  const shard = shardId(CANONICAL_SHARD_ZOOM, raw.x, raw.y);
  const geometryBytes = Math.round(raw.geometryMib * MIB);
  const routingBytes = Math.round(geometryBytes * 0.42);
  const fullStackBytes = Math.round(geometryBytes * (raw.fullRatio ?? 2.0));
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
    estimatedRoutingBytes: routingBytes,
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
    { cells: number; geometryBytes: number; fullStackBytes: number }
  > = {
    europe: { cells: 0, geometryBytes: 0, fullStackBytes: 0 },
    "north-america": { cells: 0, geometryBytes: 0, fullStackBytes: 0 },
    asia: { cells: 0, geometryBytes: 0, fullStackBytes: 0 },
    "south-america": { cells: 0, geometryBytes: 0, fullStackBytes: 0 },
    africa: { cells: 0, geometryBytes: 0, fullStackBytes: 0 },
    oceania: { cells: 0, geometryBytes: 0, fullStackBytes: 0 },
  };
  let totalGeometryBytes = 0;
  let totalFullStackBytes = 0;
  for (const cell of Z5_INHABITED_CELLS) {
    byContinent[cell.continent].cells++;
    byContinent[cell.continent].geometryBytes += cell.estimatedGeometryBytes;
    byContinent[cell.continent].fullStackBytes += cell.estimatedFullStackBytes;
    totalGeometryBytes += cell.estimatedGeometryBytes;
    totalFullStackBytes += cell.estimatedFullStackBytes;
  }
  return {
    totalCells: Z5_INHABITED_CELLS.length,
    totalGeometryBytes,
    totalGeometryGib: +(totalGeometryBytes / GIB).toFixed(2),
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
