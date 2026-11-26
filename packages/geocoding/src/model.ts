export type Position = [number, number];
export interface Location {
  id: string;
  name: string;
  aliases: string[];
  kind: "place" | "street" | "poi" | "peak" | "address";
  /** Explicit OSM tags; missing properties remain unknown. */
  tags?: Record<string, string>;
  address?: Address;
  category: string;
  coordinates: Position;
  context?: string;
}
export interface Street {
  id: string;
  name: string | null;
  aliases: string[];
  category: string;
  coordinates: Position[];
}
export interface LocationBlock {
  schema: "locations-v1";
  records: Location[];
}
export interface StreetBlock {
  schema: "streets-v1";
  streets: Street[];
}
export const REVERSE_LIMIT_METERS = 1000;
export function validPosition(value: unknown): value is Position {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every(Number.isFinite) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 85
  );
}
export function normalize(value: string) {
  return value
    .toLowerCase()
    .replaceAll("ß", "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}
export function meters(a: Position, b: Position) {
  const rad = Math.PI / 180,
    dlat = (b[1] - a[1]) * rad,
    dlon = (b[0] - a[0]) * rad;
  const h =
    Math.sin(dlat / 2) ** 2 +
    Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dlon / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}
/** Local segment projection with spherical distance; suitable for short regional street segments. */
export function nearestOnLine(point: Position, line: Position[]) {
  const cos = Math.cos((point[1] * Math.PI) / 180);
  let coordinates: Position = line[0]!,
    distanceMeters = Infinity;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!,
      b = line[i]!;
    const dx = (b[0] - a[0]) * cos,
      dy = b[1] - a[1],
      length = dx * dx + dy * dy;
    const t =
      length === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              1,
              ((point[0] - a[0]) * cos * dx + (point[1] - a[1]) * dy) / length,
            ),
          );
    const p: Position = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
      d = meters(point, p);
    if (d < distanceMeters) {
      coordinates = p;
      distanceMeters = d;
    }
  }
  return { coordinates, distanceMeters };
}
/** UI uses explicitly labelled latitude, longitude; library APIs always use [longitude, latitude]. */
export function parseCoordinates(text: string): Position {
  const parts = text.trim().split(/\s*,\s*/);
  if (
    parts.length !== 2 ||
    parts.some((s) => !s || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s))
  )
    throw new Error(
      "Enter latitude, longitude, for example 47.13929, 9.52280.",
    );
  const position: Position = [Number(parts[1]), Number(parts[0])];
  if (!validPosition(position))
    throw new Error("Use longitude within ±180° and latitude within ±85°.");
  return position;
}

const hashBuf = new ArrayBuffer(8);
const hashF64 = new Float64Array(hashBuf);
const hashU32 = new Uint32Array(hashBuf);

/** Fast zero-allocation deterministic 128-bit hash of street coordinates (replaces JSON.stringify dedup). */
export function streetCoordsHash(coordinates: readonly Position[]): string {
  let h1 = (0x811c9dc5 ^ coordinates.length) >>> 0;
  let h2 = (0x9e3779b9 ^ Math.imul(coordinates.length, 0x85ebca6b)) >>> 0;
  let h3 = (0xc2b2ae35 ^ coordinates.length) >>> 0;
  let h4 = 0x27d4eb2f;
  for (let i = 0; i < coordinates.length; i++) {
    const p = coordinates[i]!;
    hashF64[0] = p[0] === 0 ? 0 : p[0];
    const lo0 = hashU32[0]!;
    const hi0 = hashU32[1]!;
    hashF64[0] = p[1] === 0 ? 0 : p[1];
    const lo1 = hashU32[0]!;
    const hi1 = hashU32[1]!;
    h1 = Math.imul(h1 ^ lo0, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ hi0, 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ lo1, 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ hi1, 0x27d4eb2f) >>> 0;
    h1 = (h1 ^ (h2 >>> 13) ^ (h4 << 7)) >>> 0;
    h3 = (h3 ^ (h4 >>> 15) ^ (h1 << 11)) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0") +
    h4.toString(16).padStart(8, "0")
  );
}

export function streetIdentity(
  street: Pick<Street, "id" | "coordinates">,
): string {
  return `${street.id}:${streetCoordsHash(street.coordinates)}`;
}

export interface ParsedHouseNumber {
  tokens: Set<string>;
  ranges: Array<[number, number]>;
}

const MAX_RANGE_EXPAND = 50;
const MAX_RANGE_SPAN = 1000;

/** Parse OSM house numbers including ranges (e.g. "12-14", "12a-14b"), sub-units ("12/3"), and lists ("12;14"). */
export function parseHouseNumber(houseNumber: string): ParsedHouseNumber {
  const tokens = new Set<string>();
  const ranges: Array<[number, number]> = [];
  for (const rawPart of houseNumber.split(/[;,]/)) {
    const part = rawPart.trim();
    if (!part) continue;
    const normPart = normalize(part);
    for (const w of normPart.split(" ")) if (w) tokens.add(w);
    // Range: e.g. "12-14", "12–14", "12a-14b"
    const rangeMatch =
      /^(\d+)([\p{L}]?)\s*[-–—]\s*(\d+)([\p{L}]?)$/u.exec(part);
    if (rangeMatch) {
      const lo = Number(rangeMatch[1]);
      const loSuffix = normalize(rangeMatch[2] ?? "");
      const hi = Number(rangeMatch[3]);
      const hiSuffix = normalize(rangeMatch[4] ?? "");
      if (Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && hi >= lo) {
        const span = hi - lo;
        if (span <= MAX_RANGE_SPAN) ranges.push([lo, hi]);
        tokens.add(String(lo));
        tokens.add(String(hi));
        if (loSuffix) tokens.add(`${lo}${loSuffix}`);
        if (hiSuffix) tokens.add(`${hi}${hiSuffix}`);
        if (span <= MAX_RANGE_EXPAND) {
          for (let n = lo; n <= hi; n++) tokens.add(String(n));
        }
      }
      continue;
    }
    // Sub-unit / slash: e.g. "12/3", "12a/3b", "12/3-5"
    const slashMatch =
      /^(\d+)([\p{L}]?)\s*\/\s*(\d+)([\p{L}]?)(?:\s*[-–—]\s*(\d+)([\p{L}]?))?$/u.exec(
        part,
      );
    if (slashMatch) {
      const base = slashMatch[1]!;
      const baseSuffix = normalize(slashMatch[2] ?? "");
      const subLo = Number(slashMatch[3]);
      const subLoSuffix = normalize(slashMatch[4] ?? "");
      tokens.add(base);
      if (baseSuffix) tokens.add(`${base}${baseSuffix}`);
      tokens.add(String(subLo));
      if (subLoSuffix) tokens.add(`${subLo}${subLoSuffix}`);
      if (slashMatch[5]) {
        const subHi = Number(slashMatch[5]);
        const subHiSuffix = normalize(slashMatch[6] ?? "");
        tokens.add(String(subHi));
        if (subHiSuffix) tokens.add(`${subHi}${subHiSuffix}`);
        if (subHi >= subLo && subHi - subLo <= MAX_RANGE_EXPAND) {
          for (let n = subLo; n <= subHi; n++) tokens.add(String(n));
        }
      }
      continue;
    }
    // Single number with optional letter: e.g. "12a"
    const singleMatch = /^(\d+)([\p{L}])$/u.exec(part);
    if (singleMatch) {
      tokens.add(`${singleMatch[1]}${normalize(singleMatch[2]!)}`);
    }
  }
  return { tokens, ranges };
}

export function houseNumberMatchesToken(
  parsed: ParsedHouseNumber,
  token: string,
): boolean {
  if (parsed.tokens.has(token)) return true;
  if (/^\d+$/.test(token)) {
    const num = Number(token);
    for (const [lo, hi] of parsed.ranges) {
      if (num >= lo && num <= hi) return true;
    }
  }
  return false;
}

export function expandHouseNumberTokens(houseNumber: string): string[] {
  return [...parseHouseNumber(houseNumber).tokens];
}

export interface Address {
  houseNumber: string;
  street?: string;
  place?: string;
  city?: string;
  postcode?: string;
  country?: string;
  source: "osm-explicit";
}
export function explicitAddress(
  tags: Record<string, string>,
): Address | undefined {
  const houseNumber = tags["addr:housenumber"]?.trim();
  if (!houseNumber) return;
  return {
    houseNumber,
    source: "osm-explicit",
    ...Object.fromEntries(
      ["street", "place", "city", "postcode", "country"].flatMap((key) =>
        tags[`addr:${key}`]?.trim() ? [[key, tags[`addr:${key}`].trim()]] : [],
      ),
    ),
  };
}
export function addressText(a: Address) {
  return [a.street ?? a.place, a.houseNumber, a.postcode, a.city, a.country]
    .filter(Boolean)
    .join(" ");
}
export function enrichLocation(record: Location): Location {
  const address = record.tags ? explicitAddress(record.tags) : record.address;
  return address
    ? {
        ...record,
        address,
        aliases: [...new Set([...record.aliases, addressText(address)])],
      }
    : record;
}
export const SEMANTIC_RETENTION = {
  version: 1 as const,
  addresses: "osm-explicit" as const,
  poiTags: true,
  administrativeHierarchy: false,
};
