import { link, open, readdir, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { StreamWriter } from "../../cli/src/stream-writer";
import { sha256, type Manifest } from "../../format/src/index";
import { compareUtf8 } from "../../format/src/merkle";
import { encodePackage, type InputBlock } from "../../format/src/writer";
import { DEFAULT_ZSTD_LEVEL, zstdCompress } from "../../format/src/zstd";
import {
  GTF1_STOP_ZOOM,
  TRANSIT_CAPABILITY,
  TRANSIT_FAMILY_ID,
  TRANSIT_SCHEMA_ID,
  TRANSIT_SCHEMA_VERSION,
  encodeTransitIndex,
  encodeTransitRoutes,
  encodeTransitScheduleBucket,
  encodeTransitStopsCell,
  gtfsDateToIso,
  intToIsoDate,
  isoDateToInt,
  transitIndexKey,
  transitRoutesKey,
  transitScheduleBucketKey,
  transitStopTile,
  transitStopsCellKey,
  validateFeedId,
  type TransitAgency,
  type TransitBucketRef,
  type TransitCounts,
  type TransitDataFamily,
  type TransitFeedIndex,
  type TransitFootpath,
  type TransitManifestMetadata,
  type TransitPatternSchedule,
  type TransitRoute,
  type TransitServiceCalendar,
  type TransitStop,
  type TransitStopCellRef,
  type TransitTripMeta,
} from "./codec";

const EARTH_RADIUS_M = 6371008.8;
const DEG_TO_RAD = Math.PI / 180;
const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

const GTFS_FILENAMES = new Set([
  "agency.txt",
  "stops.txt",
  "routes.txt",
  "trips.txt",
  "stop_times.txt",
  "calendar.txt",
  "calendar_dates.txt",
  "transfers.txt",
  "feed_info.txt",
]);

export interface GtfsImportOptions {
  /** Feed identifier under `transit/<feed>/` (e.g. "wiener-linien", "vienna"). */
  feedId: string;
  /** Human-readable feed name. */
  feedName?: string;
  attribution: string;
  license: string;
  sourceUrl?: string;
  /** Override feed validity start ISO date (YYYY-MM-DD). */
  validFrom?: string;
  /** Override feed validity end ISO date (YYYY-MM-DD). */
  validUntil?: string;
  /** Auto-synthesize walking transfers between stops within this radius in meters (default: 350; 0 disables). */
  transferWalkRadiusMeters?: number;
  /** Walking speed in m/s used when estimating footpath durations (default: 1.35). */
  transferWalkSpeedMps?: number;
  /** Minimum footpath transfer time in seconds (default: 60). */
  minTransferSeconds?: number;
  /** Maximum trips grouped into a single `schedules/<bucket>` block (default: 2048). */
  maxTripsPerBucket?: number;
}

export interface GtfsImportProgress {
  phase: "read" | "parse" | "encode" | "directory" | "payload";
  completed: number;
  total: number;
}

export interface GtfsImportResult {
  feedId: string;
  feedName: string;
  validFrom: string;
  validUntil: string;
  bounds: [number, number, number, number];
  counts: TransitCounts;
  sourceSha256: string;
  size: number;
  output?: string;
}

// ============================================================================
// Pure-TS ZIP Reader (Stored + Deflate) & RFC 4180 CSV Parser
// ============================================================================

/** Extract file entries from a standard ZIP archive (methods 0=Stored and 8=Deflate). */
export function readZipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.byteLength < 22) throw new Error("Truncated ZIP archive");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end (max comment 65535B).
  const minPos = Math.max(0, bytes.byteLength - 22 - 65535);
  let eocdPos = -1;
  for (let i = bytes.byteLength - 22; i >= minPos; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      const commentLen = dv.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0)
    throw new Error("Invalid ZIP archive: End of Central Directory not found");

  const totalEntries = dv.getUint16(eocdPos + 10, true);
  const cdSize = dv.getUint32(eocdPos + 12, true);
  const cdOffset = dv.getUint32(eocdPos + 16, true);
  if (cdOffset + cdSize > eocdPos)
    throw new Error("ZIP Central Directory out of bounds");

  const entries = new Map<string, Uint8Array>();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize)
      throw new Error("Truncated ZIP Central Directory entry");
    if (dv.getUint32(pos, true) !== 0x02014b50)
      throw new Error("Invalid ZIP Central Directory entry signature");

    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localHeaderOff = dv.getUint32(pos + 42, true);

    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize)
      throw new Error("ZIP Central Directory entry overflows bounds");
    const rawName = textDecoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith("/") || rawName.startsWith("__MACOSX/")) continue;
    if (rawName.includes(".."))
      throw new Error(`Unsafe path in ZIP archive: ${rawName}`);

    if (localHeaderOff + 30 > bytes.byteLength)
      throw new Error(`Truncated ZIP local header for ${rawName}`);
    if (dv.getUint32(localHeaderOff, true) !== 0x04034b50)
      throw new Error(`Invalid ZIP local header signature for ${rawName}`);
    const localNameLen = dv.getUint16(localHeaderOff + 26, true);
    const localExtraLen = dv.getUint16(localHeaderOff + 28, true);
    const dataStart = localHeaderOff + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > bytes.byteLength)
      throw new Error(`Truncated ZIP entry payload for ${rawName}`);

    const compressed = bytes.subarray(dataStart, dataStart + compSize);
    let payload: Uint8Array;
    if (method === 0) {
      payload = compressed.slice();
    } else if (method === 8) {
      payload = new Uint8Array(inflateRawSync(compressed));
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${method} for ${rawName}`,
      );
    }
    if (payload.byteLength !== uncompSize)
      throw new Error(`ZIP entry size mismatch for ${rawName}`);

    const fileKey = rawName.split("/").pop()!.toLowerCase();
    if (GTFS_FILENAMES.has(fileKey)) {
      entries.set(fileKey, payload);
    }
  }
  return entries;
}

/** RFC 4180 CSV parser returning header-keyed records (handles BOM, CRLF, quoted fields). */
export function parseGtfsCsv(bytes: Uint8Array): Record<string, string>[] {
  let text = textDecoder.decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  if (rows.length < 1) return [];

  const headers = rows[0]!.map((h) => h.trim());
  const records: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r]!;
    if (cols.every((c) => c.trim() === "")) continue;
    const obj: Record<string, string> = Object.create(null);
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]!] = (cols[c] ?? "").trim();
    }
    records.push(obj);
  }
  return records;
}

// ============================================================================
// GTFS Parsing, Pattern Compilation & Footpath Synthesis
// ============================================================================

export function parseGtfsTimeSeconds(raw: string): number | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const m = /^(\d{1,3}):([0-5]\d):([0-5]\d)$/.exec(s);
  if (!m) throw new Error(`Invalid GTFS time '${raw}'`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function haversineMeters(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

function normalizeFilesMap(
  input: Map<string, Uint8Array> | Record<string, string | Uint8Array>,
): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  if (input instanceof Map) {
    for (const [k, v] of input) {
      const name = k.split("/").pop()!.toLowerCase();
      if (GTFS_FILENAMES.has(name)) out.set(name, v);
    }
  } else {
    for (const [k, v] of Object.entries(input)) {
      const name = k.split("/").pop()!.toLowerCase();
      if (!GTFS_FILENAMES.has(name)) continue;
      out.set(name, typeof v === "string" ? textEncoder.encode(v) : v);
    }
  }
  return out;
}

async function computeCanonicalGtfsSha256(
  files: Map<string, Uint8Array>,
): Promise<string> {
  const names = [...files.keys()].sort(compareUtf8);
  let total = 0;
  const parts: Uint8Array[] = [];
  for (const name of names) {
    const nb = textEncoder.encode(name);
    const fb = files.get(name)!;
    const hdr = new Uint8Array(8 + nb.byteLength);
    const dv = new DataView(hdr.buffer);
    dv.setUint32(0, nb.byteLength, true);
    hdr.set(nb, 4);
    dv.setUint32(4 + nb.byteLength, fb.byteLength, true);
    parts.push(hdr, fb);
    total += hdr.byteLength + fb.byteLength;
  }
  const combined = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    combined.set(p, at);
    at += p.byteLength;
  }
  return sha256(combined);
}

function compareNumberArrays(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

export interface CompiledGtfsPackage {
  manifest: Omit<Manifest, "snapshot">;
  blocks: InputBlock[];
  result: Omit<GtfsImportResult, "size" | "output">;
}

/** Compile GTFS text tables into deterministic `zstd` L6 `GTF1` blocks + v4 manifest metadata. */
export async function buildGtfsBlocks(
  rawFiles: Map<string, Uint8Array> | Record<string, string | Uint8Array>,
  options: GtfsImportOptions,
  signal = new AbortController().signal,
  progress: (p: GtfsImportProgress) => void = () => {},
): Promise<CompiledGtfsPackage> {
  signal.throwIfAborted();
  validateFeedId(options.feedId);
  if (!options.attribution?.trim() || !options.license?.trim())
    throw new Error("GTFS import requires non-empty attribution and license");

  const files = normalizeFilesMap(rawFiles);
  for (const req of ["stops.txt", "routes.txt", "trips.txt", "stop_times.txt"]) {
    if (!files.has(req))
      throw new Error(`GTFS feed missing required file: ${req}`);
  }
  if (!files.has("calendar.txt") && !files.has("calendar_dates.txt")) {
    throw new Error(
      "GTFS feed must provide calendar.txt and/or calendar_dates.txt",
    );
  }

  progress({ phase: "parse", completed: 0, total: 6 });
  const sourceSha256 = await computeCanonicalGtfsSha256(files);

  // 1. Agencies
  const agencyRows = files.has("agency.txt")
    ? parseGtfsCsv(files.get("agency.txt")!)
    : [];
  const agencies: TransitAgency[] = agencyRows
    .map((r, i) => ({
      agencyId: r.agency_id || (agencyRows.length === 1 ? "default" : `agency_${i}`),
      name: r.agency_name || options.feedName || options.feedId,
      url: r.agency_url || "",
      timezone: r.agency_timezone || "UTC",
    }))
    .sort((a, b) => compareUtf8(a.agencyId, b.agencyId));
  const agencyIdxById = new Map<string, number>();
  agencies.forEach((a, i) => agencyIdxById.set(a.agencyId, i));
  progress({ phase: "parse", completed: 1, total: 6 });

  // 2. Stops
  const stopRows = parseGtfsCsv(files.get("stops.txt")!);
  if (!stopRows.length) throw new Error("GTFS stops.txt contains no stops");
  const rawStops = stopRows
    .map((r) => {
      const stopId = r.stop_id;
      const lat = Number(r.stop_lat);
      const lon = Number(r.stop_lon);
      if (
        !stopId ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -85.05112878 ||
        lat > 85.05112878 ||
        lon < -180 ||
        lon > 180
      ) {
        throw new Error(`Invalid stop row in stops.txt: ${stopId || "<empty>"}`);
      }
      const wheelchair = Number(r.wheelchair_boarding || "0");
      const locType = Number(r.location_type || "0");
      return {
        stopId,
        name: r.stop_name || stopId,
        lat,
        lon,
        parentStation: r.parent_station || "",
        wheelchairBoarding:
          wheelchair === 1 || wheelchair === 2 ? wheelchair : 0,
        locationType:
          Number.isInteger(locType) && locType >= 0 && locType <= 4
            ? locType
            : 0,
      };
    })
    .sort((a, b) => compareUtf8(a.stopId, b.stopId));

  const stops: TransitStop[] = [];
  const stopIdxById = new Map<string, number>();
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const s of rawStops) {
    if (stopIdxById.has(s.stopId))
      throw new Error(`Duplicate stop_id in stops.txt: ${s.stopId}`);
    const stopIdx = stops.length;
    stopIdxById.set(s.stopId, stopIdx);
    stops.push({ stopIdx, ...s });
    if (s.lon < minLon) minLon = s.lon;
    if (s.lon > maxLon) maxLon = s.lon;
    if (s.lat < minLat) minLat = s.lat;
    if (s.lat > maxLat) maxLat = s.lat;
  }
  // Ensure non-degenerate bbox (Atlas Manifest requires west < east and south < north).
  const eps = 1e-4;
  const bounds: [number, number, number, number] = [
    Math.max(-180, minLon === maxLon ? minLon - eps : minLon),
    Math.max(-85.05112878, minLat === maxLat ? minLat - eps : minLat),
    Math.min(180, minLon === maxLon ? maxLon + eps : maxLon),
    Math.min(85.05112878, minLat === maxLat ? maxLat + eps : maxLat),
  ];
  progress({ phase: "parse", completed: 2, total: 6 });

  // 3. Routes
  const routeRows = parseGtfsCsv(files.get("routes.txt")!);
  if (!routeRows.length) throw new Error("GTFS routes.txt contains no routes");
  const sortedRoutes = routeRows
    .map((r) => {
      if (!r.route_id) throw new Error("GTFS route missing route_id");
      const routeType = Number(r.route_type ?? "3");
      const agencyIdx = r.agency_id
        ? (agencyIdxById.get(r.agency_id) ?? (agencies.length === 1 ? 0 : -1))
        : agencies.length === 1
          ? 0
          : -1;
      return {
        routeId: r.route_id,
        agencyIdx,
        shortName: r.route_short_name || r.route_long_name || r.route_id,
        longName: r.route_long_name || "",
        routeType:
          Number.isInteger(routeType) && routeType >= 0 ? routeType : 3,
        color: (r.route_color || "").replace(/^#/, "").toUpperCase(),
        textColor: (r.route_text_color || "").replace(/^#/, "").toUpperCase(),
      };
    })
    .sort((a, b) => compareUtf8(a.routeId, b.routeId));

  const routes: TransitRoute[] = [];
  const routeIdxById = new Map<string, number>();
  for (const r of sortedRoutes) {
    if (routeIdxById.has(r.routeId))
      throw new Error(`Duplicate route_id in routes.txt: ${r.routeId}`);
    const routeIdx = routes.length;
    routeIdxById.set(r.routeId, routeIdx);
    routes.push({ routeIdx, ...r });
  }
  progress({ phase: "parse", completed: 3, total: 6 });

  // 4. Service Calendars & Exceptions + Validity Dates
  const serviceMap = new Map<
    string,
    {
      daysMask: number;
      startDate: number;
      endDate: number;
      added: Set<number>;
      removed: Set<number>;
    }
  >();
  const ensureService = (serviceId: string) => {
    let entry = serviceMap.get(serviceId);
    if (!entry) {
      entry = {
        daysMask: 0,
        startDate: 0,
        endDate: 0,
        added: new Set(),
        removed: new Set(),
      };
      serviceMap.set(serviceId, entry);
    }
    return entry;
  };

  let minDateInt = Infinity;
  let maxDateInt = -Infinity;
  const noteDate = (yyyymmdd: number) => {
    if (yyyymmdd < minDateInt) minDateInt = yyyymmdd;
    if (yyyymmdd > maxDateInt) maxDateInt = yyyymmdd;
  };

  if (files.has("calendar.txt")) {
    const dayCols = [
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ] as const;
    for (const r of parseGtfsCsv(files.get("calendar.txt")!)) {
      if (!r.service_id) continue;
      const entry = ensureService(r.service_id);
      let mask = 0;
      for (let d = 0; d < 7; d++) {
        if (r[dayCols[d]!] === "1") mask |= 1 << d;
      }
      const startIso = gtfsDateToIso(r.start_date || "");
      const endIso = gtfsDateToIso(r.end_date || "");
      const startInt = isoDateToInt(startIso);
      const endInt = isoDateToInt(endIso);
      entry.daysMask = mask;
      entry.startDate = startInt;
      entry.endDate = endInt;
      noteDate(startInt);
      noteDate(endInt);
    }
  }

  if (files.has("calendar_dates.txt")) {
    for (const r of parseGtfsCsv(files.get("calendar_dates.txt")!)) {
      if (!r.service_id || !r.date) continue;
      const entry = ensureService(r.service_id);
      const dInt = isoDateToInt(gtfsDateToIso(r.date));
      const exType = Number(r.exception_type);
      if (exType === 1) {
        entry.added.add(dInt);
        noteDate(dInt);
      } else if (exType === 2) {
        entry.removed.add(dInt);
      }
    }
  }

  let feedInfoStart: string | undefined;
  let feedInfoEnd: string | undefined;
  let feedInfoName: string | undefined;
  if (files.has("feed_info.txt")) {
    const infoRows = parseGtfsCsv(files.get("feed_info.txt")!);
    const row = infoRows[0];
    if (row) {
      if (row.feed_start_date) feedInfoStart = gtfsDateToIso(row.feed_start_date);
      if (row.feed_end_date) feedInfoEnd = gtfsDateToIso(row.feed_end_date);
      if (row.feed_publisher_name) feedInfoName = row.feed_publisher_name;
    }
  }

  const validFrom =
    options.validFrom ??
    feedInfoStart ??
    (Number.isFinite(minDateInt) ? intToIsoDate(minDateInt) : undefined);
  const validUntil =
    options.validUntil ??
    feedInfoEnd ??
    (Number.isFinite(maxDateInt) ? intToIsoDate(maxDateInt) : undefined);
  if (!validFrom || !validUntil)
    throw new Error(
      "Could not determine feed validFrom/validUntil dates; specify calendar dates or options",
    );
  if (isoDateToInt(validFrom) > isoDateToInt(validUntil))
    throw new Error(`Invalid GTFS validity dates: ${validFrom} > ${validUntil}`);

  const services: TransitServiceCalendar[] = [...serviceMap.entries()]
    .sort(([a], [b]) => compareUtf8(a, b))
    .map(([serviceId, v]) => ({
      serviceId,
      daysMask: v.daysMask,
      startDate: v.startDate,
      endDate: v.endDate,
      addedDates: [...v.added].sort((a, b) => a - b),
      removedDates: [...v.removed].sort((a, b) => a - b),
    }));
  const serviceIdxById = new Map<string, number>();
  services.forEach((s, i) => serviceIdxById.set(s.serviceId, i));
  progress({ phase: "parse", completed: 4, total: 6 });

  // 5. Trips & Stop Times -> Route Patterns
  interface RawTrip {
    tripId: string;
    routeIdx: number;
    serviceIdx: number;
    directionId: number;
    headsign: string;
    wheelchairAccessible: number;
    bikesAllowed: number;
  }
  const tripById = new Map<string, RawTrip>();
  for (const r of parseGtfsCsv(files.get("trips.txt")!)) {
    const tripId = r.trip_id;
    const routeIdx = routeIdxById.get(r.route_id ?? "");
    const serviceIdx = serviceIdxById.get(r.service_id ?? "");
    if (!tripId || routeIdx === undefined || serviceIdx === undefined) continue;
    const dir =
      r.direction_id === "0" ? 0 : r.direction_id === "1" ? 1 : 255;
    tripById.set(tripId, {
      tripId,
      routeIdx,
      serviceIdx,
      directionId: dir,
      headsign: r.trip_headsign || "",
      wheelchairAccessible: Number(r.wheelchair_accessible || "0") || 0,
      bikesAllowed: Number(r.bikes_allowed || "0") || 0,
    });
  }

  interface RawStopTime {
    seq: number;
    stopIdx: number;
    arr: number | undefined;
    dep: number | undefined;
  }
  const stopTimesByTrip = new Map<string, RawStopTime[]>();
  for (const r of parseGtfsCsv(files.get("stop_times.txt")!)) {
    const tripId = r.trip_id;
    if (!tripId || !tripById.has(tripId)) continue;
    const stopIdx = stopIdxById.get(r.stop_id ?? "");
    if (stopIdx === undefined) continue;
    const seq = Number(r.stop_sequence);
    if (!Number.isFinite(seq)) continue;
    const arr = parseGtfsTimeSeconds(r.arrival_time || "");
    const dep = parseGtfsTimeSeconds(r.departure_time || "");
    let list = stopTimesByTrip.get(tripId);
    if (!list) {
      list = [];
      stopTimesByTrip.set(tripId, list);
    }
    list.push({ seq, stopIdx, arr, dep });
  }

  interface PatternBuilder {
    routeIdx: number;
    directionId: number;
    stopIndices: number[];
    trips: Array<{
      meta: TransitTripMeta;
      arrivals: number[];
      departures: number[];
    }>;
  }
  const patternMap = new Map<string, PatternBuilder>();
  let totalTrips = 0;
  let totalStopTimes = 0;

  for (const [tripId, trip] of tripById) {
    const stList = stopTimesByTrip.get(tripId);
    if (!stList || stList.length < 2) continue;
    stList.sort((a, b) => a.seq - b.seq);

    const m = stList.length;
    const arrivals = new Array<number>(m);
    const departures = new Array<number>(m);

    // Fill anchors (arr or dep present), then linearly interpolate missing intermediate times.
    const anchorIndices: number[] = [];
    for (let i = 0; i < m; i++) {
      const st = stList[i]!;
      const a = st.arr ?? st.dep;
      const d = st.dep ?? st.arr;
      if (a !== undefined && d !== undefined) {
        arrivals[i] = a;
        departures[i] = Math.max(a, d);
        anchorIndices.push(i);
      }
    }
    if (anchorIndices.length < 2) continue;
    // Clamp leading/trailing missing times if any.
    for (let i = 0; i < anchorIndices[0]!; i++) {
      arrivals[i] = arrivals[anchorIndices[0]!]!;
      departures[i] = departures[anchorIndices[0]!]!;
    }
    for (let i = anchorIndices.at(-1)! + 1; i < m; i++) {
      arrivals[i] = arrivals[anchorIndices.at(-1)!]!;
      departures[i] = departures[anchorIndices.at(-1)!]!;
    }
    for (let aIdx = 0; aIdx + 1 < anchorIndices.length; aIdx++) {
      const lo = anchorIndices[aIdx]!;
      const hi = anchorIndices[aIdx + 1]!;
      if (hi - lo <= 1) continue;
      const t0 = departures[lo]!;
      const t1 = arrivals[hi]!;
      for (let i = lo + 1; i < hi; i++) {
        const interp = Math.round(t0 + ((t1 - t0) * (i - lo)) / (hi - lo));
        arrivals[i] = interp;
        departures[i] = interp;
      }
    }
    // Enforce non-decreasing times within a trip.
    for (let i = 0; i < m; i++) {
      if (i > 0 && arrivals[i]! < departures[i - 1]!) {
        arrivals[i] = departures[i - 1]!;
      }
      if (departures[i]! < arrivals[i]!) {
        departures[i] = arrivals[i]!;
      }
    }

    const stopIndices = stList.map((s) => s.stopIdx);
    const key = `${trip.routeIdx}:${trip.directionId}:${stopIndices.join(",")}`;
    let pb = patternMap.get(key);
    if (!pb) {
      pb = {
        routeIdx: trip.routeIdx,
        directionId: trip.directionId,
        stopIndices,
        trips: [],
      };
      patternMap.set(key, pb);
    }
    pb.trips.push({
      meta: {
        tripId: trip.tripId,
        serviceIdx: trip.serviceIdx,
        headsign: trip.headsign,
        wheelchairAccessible: trip.wheelchairAccessible,
        bikesAllowed: trip.bikesAllowed,
      },
      arrivals,
      departures,
    });
    totalTrips++;
    totalStopTimes += m;
  }

  if (patternMap.size === 0)
    throw new Error("GTFS feed produced zero valid transit patterns/trips");

  const sortedPatterns = [...patternMap.values()].sort(
    (a, b) =>
      a.routeIdx - b.routeIdx ||
      a.directionId - b.directionId ||
      compareNumberArrays(a.stopIndices, b.stopIndices),
  );

  const compiledPatterns: TransitPatternSchedule[] = sortedPatterns.map(
    (pb, patternIdx) => {
      pb.trips.sort(
        (a, b) =>
          a.departures[0]! - b.departures[0]! ||
          a.arrivals.at(-1)! - b.arrivals.at(-1)! ||
          compareUtf8(a.meta.tripId, b.meta.tripId),
      );
      const m = pb.stopIndices.length;
      const tCount = pb.trips.length;
      const arrivalTimes = new Int32Array(tCount * m);
      const departureTimes = new Int32Array(tCount * m);
      let defaultHeadsign = "";
      for (let t = 0; t < tCount; t++) {
        const tr = pb.trips[t]!;
        if (!defaultHeadsign && tr.meta.headsign)
          defaultHeadsign = tr.meta.headsign;
        const base = t * m;
        for (let s = 0; s < m; s++) {
          arrivalTimes[base + s] = tr.arrivals[s]!;
          departureTimes[base + s] = tr.departures[s]!;
        }
      }
      return {
        patternIdx,
        routeIdx: pb.routeIdx,
        directionId: pb.directionId,
        headsign: defaultHeadsign,
        stopIndices: Uint32Array.from(pb.stopIndices),
        trips: pb.trips.map((tr) => tr.meta),
        arrivalTimes,
        departureTimes,
      };
    },
  );
  progress({ phase: "parse", completed: 5, total: 6 });

  // 6. Footpath Transfer Table (explicit transfers.txt + spatial & same-station walking links)
  const transferRadiusM = options.transferWalkRadiusMeters ?? 350;
  const walkSpeedMps = options.transferWalkSpeedMps ?? 1.35;
  const minTransferSec = options.minTransferSeconds ?? 60;
  const transferByPair = new Map<string, TransitFootpath>();

  if (files.has("transfers.txt")) {
    for (const r of parseGtfsCsv(files.get("transfers.txt")!)) {
      const fromIdx = stopIdxById.get(r.from_stop_id ?? "");
      const toIdx = stopIdxById.get(r.to_stop_id ?? "");
      if (fromIdx === undefined || toIdx === undefined || fromIdx === toIdx)
        continue;
      const fromStop = stops[fromIdx]!;
      const toStop = stops[toIdx]!;
      const distM = Math.round(
        haversineMeters(fromStop.lon, fromStop.lat, toStop.lon, toStop.lat),
      );
      const tType = Number(r.transfer_type || "0");
      const rawTime = r.min_transfer_time ? Number(r.min_transfer_time) : NaN;
      const walkSec = Number.isFinite(rawTime)
        ? Math.max(0, Math.round(rawTime))
        : tType === 1
          ? 0
          : Math.max(minTransferSec, Math.ceil(distM / walkSpeedMps));
      transferByPair.set(`${fromIdx}:${toIdx}`, {
        fromStopIdx: fromIdx,
        toStopIdx: toIdx,
        walkSeconds: Math.min(0xffff, walkSec),
        distanceMeters: Math.min(0xffff, distM),
        transferType:
          Number.isInteger(tType) && tType >= 0 && tType <= 3 ? tType : 0,
      });
    }
  }

  // Synthesize walking footpaths between nearby stops using a deterministic spatial grid.
  if (transferRadiusM > 0) {
    const cellDeg = Math.max(0.002, transferRadiusM / 111_000);
    const grid = new Map<string, number[]>();
    for (const s of stops) {
      const gx = Math.floor(s.lon / cellDeg);
      const gy = Math.floor(s.lat / cellDeg);
      const gk = `${gx},${gy}`;
      let list = grid.get(gk);
      if (!list) {
        list = [];
        grid.set(gk, list);
      }
      list.push(s.stopIdx);
    }

    for (const a of stops) {
      const gx = Math.floor(a.lon / cellDeg);
      const gy = Math.floor(a.lat / cellDeg);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const neighbors = grid.get(`${gx + dx},${gy + dy}`);
          if (!neighbors) continue;
          for (const bIdx of neighbors) {
            if (bIdx === a.stopIdx) continue;
            const pairKey = `${a.stopIdx}:${bIdx}`;
            if (transferByPair.has(pairKey)) continue;
            const b = stops[bIdx]!;
            const distM = haversineMeters(a.lon, a.lat, b.lon, b.lat);
            const sameParent =
              a.parentStation !== "" && a.parentStation === b.parentStation;
            if (distM <= transferRadiusM || sameParent) {
              const roundedDist = Math.round(distM);
              const walkSec = Math.max(
                minTransferSec,
                Math.ceil(distM / walkSpeedMps),
              );
              transferByPair.set(pairKey, {
                fromStopIdx: a.stopIdx,
                toStopIdx: bIdx,
                walkSeconds: Math.min(0xffff, walkSec),
                distanceMeters: Math.min(0xffff, roundedDist),
                transferType: 4,
              });
            }
          }
        }
      }
    }
  }

  const transfers = [...transferByPair.values()].sort(
    (a, b) => a.fromStopIdx - b.fromStopIdx || a.toStopIdx - b.toStopIdx,
  );
  progress({ phase: "parse", completed: 6, total: 6 });

  // 7. Partition Stops into Spatially Paged z12 Cells
  const stopCellMap = new Map<string, { x: number; y: number; stops: TransitStop[] }>();
  for (const s of stops) {
    const [tx, ty] = transitStopTile(s.lon, s.lat, GTF1_STOP_ZOOM);
    const ck = `${tx}/${ty}`;
    let cell = stopCellMap.get(ck);
    if (!cell) {
      cell = { x: tx, y: ty, stops: [] };
      stopCellMap.set(ck, cell);
    }
    cell.stops.push(s);
  }
  const sortedStopCells = [...stopCellMap.values()].sort(
    (a, b) => a.x - b.x || a.y - b.y,
  );
  const stopCells: TransitStopCellRef[] = [];
  const stopToCellIdx = new Uint32Array(stops.length);
  for (let cellIdx = 0; cellIdx < sortedStopCells.length; cellIdx++) {
    const cell = sortedStopCells[cellIdx]!;
    cell.stops.sort((a, b) => a.stopIdx - b.stopIdx);
    stopCells.push({ x: cell.x, y: cell.y, stopCount: cell.stops.length });
    for (const s of cell.stops) stopToCellIdx[s.stopIdx] = cellIdx;
  }

  // 8. Partition Patterns into Schedule Buckets
  const maxTripsPerBucket = options.maxTripsPerBucket ?? 2048;
  const bucketPayloads: Array<{
    bucketId: string;
    patterns: TransitPatternSchedule[];
    tripCount: number;
    stopIndices: number[];
  }> = [];

  let currentPatterns: TransitPatternSchedule[] = [];
  let currentTrips = 0;
  let currentRoute = -1;
  const flushBucket = () => {
    if (!currentPatterns.length) return;
    const bucketId = `b${String(bucketPayloads.length).padStart(4, "0")}`;
    const stopSet = new Set<number>();
    for (const p of currentPatterns) {
      for (let i = 0; i < p.stopIndices.length; i++) stopSet.add(p.stopIndices[i]!);
    }
    bucketPayloads.push({
      bucketId,
      patterns: currentPatterns,
      tripCount: currentTrips,
      stopIndices: [...stopSet].sort((a, b) => a - b),
    });
    currentPatterns = [];
    currentTrips = 0;
  };

  for (const p of compiledPatterns) {
    const tripsInPattern = p.trips.length;
    if (
      currentPatterns.length > 0 &&
      currentTrips + tripsInPattern > maxTripsPerBucket &&
      p.routeIdx !== currentRoute
    ) {
      flushBucket();
    }
    currentPatterns.push(p);
    currentTrips += tripsInPattern;
    currentRoute = p.routeIdx;
  }
  flushBucket();

  const bucketRefs: TransitBucketRef[] = bucketPayloads.map((b) => ({
    bucketId: b.bucketId,
    patternCount: b.patterns.length,
    tripCount: b.tripCount,
    stopIndices: b.stopIndices,
  }));

  const feedName = options.feedName ?? feedInfoName ?? options.feedId;
  const counts: TransitCounts = {
    stops: stops.length,
    routes: routes.length,
    patterns: compiledPatterns.length,
    trips: totalTrips,
    stopTimes: totalStopTimes,
    services: services.length,
    transfers: transfers.length,
    stopCells: stopCells.length,
    buckets: bucketRefs.length,
  };

  const indexData: TransitFeedIndex = {
    feedId: options.feedId,
    feedName,
    validFrom,
    validUntil,
    bounds,
    counts,
    stopCellZoom: GTF1_STOP_ZOOM,
    stopCells,
    stopToCellIdx,
    services,
    transfers,
    buckets: bucketRefs,
  };

  // 9. Encode all GTF1 blocks with zstd level 6 in deterministic key order.
  const rawBlocks: Array<{ key: string; raw: Uint8Array; features: number }> = [
    {
      key: transitIndexKey(options.feedId),
      raw: encodeTransitIndex(indexData),
      features: counts.stops,
    },
    {
      key: transitRoutesKey(options.feedId),
      raw: encodeTransitRoutes({ agencies, routes }),
      features: counts.routes,
    },
  ];
  for (const cell of sortedStopCells) {
    rawBlocks.push({
      key: transitStopsCellKey(options.feedId, cell.x, cell.y, GTF1_STOP_ZOOM),
      raw: encodeTransitStopsCell({
        z: GTF1_STOP_ZOOM,
        x: cell.x,
        y: cell.y,
        stops: cell.stops,
      }),
      features: cell.stops.length,
    });
  }
  for (const b of bucketPayloads) {
    rawBlocks.push({
      key: transitScheduleBucketKey(options.feedId, b.bucketId),
      raw: encodeTransitScheduleBucket({
        bucketId: b.bucketId,
        patterns: b.patterns,
      }),
      features: b.tripCount,
    });
  }

  rawBlocks.sort((a, b) => compareUtf8(a.key, b.key));

  progress({ phase: "encode", completed: 0, total: rawBlocks.length });
  const blocks: InputBlock[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    signal.throwIfAborted();
    const rb = rawBlocks[i]!;
    const compressed = zstdCompress(rb.raw, DEFAULT_ZSTD_LEVEL);
    blocks.push({
      key: rb.key,
      bytes: compressed,
      codec: "zstd",
      rawLength: rb.raw.byteLength,
      features: rb.features,
    });
    progress({ phase: "encode", completed: i + 1, total: rawBlocks.length });
  }

  const sourceUrl = options.sourceUrl ?? `gtfs:${options.feedId}`;
  const transitManifest: TransitManifestMetadata = {
    version: 1,
    codec: "gtf1",
    feeds: [
      {
        id: options.feedId,
        name: feedName,
        prefix: `transit/${options.feedId}/`,
        validFrom,
        validUntil,
        bounds,
        counts,
        sourceSha256,
      },
    ],
  };
  const transitFamily: TransitDataFamily = {
    id: TRANSIT_FAMILY_ID,
    version: 1,
    schema: { id: TRANSIT_SCHEMA_ID, version: TRANSIT_SCHEMA_VERSION },
    encoding: "gtf1",
    blockPrefix: "transit/",
    coverage: { bounds: [...bounds] },
    provenance: {
      url: sourceUrl,
      fingerprint: sourceSha256,
      attribution: options.attribution.trim(),
      license: options.license.trim(),
      validFrom,
      validUntil,
    },
    dependencies: [],
  };

  const manifest: Omit<Manifest, "snapshot"> = {
    format: "atlas",
    version: 1,
    name: feedName,
    bounds,
    minZoom: 0,
    maxZoom: GTF1_STOP_ZOOM,
    features: counts.stops + counts.routes,
    peaks: 0,
    places: [],
    capabilities: [TRANSIT_CAPABILITY],
    limitations: [
      `Static GTFS timetable valid ${validFrom} through ${validUntil}; real-time delays and cancellations are not included.`,
    ],
    source: {
      url: sourceUrl,
      sha256: sourceSha256,
      attribution: options.attribution.trim(),
    },
    transit: transitManifest,
    families: [transitFamily],
  };

  return {
    manifest,
    blocks,
    result: {
      feedId: options.feedId,
      feedName,
      validFrom,
      validUntil,
      bounds,
      counts,
      sourceSha256,
    },
  };
}

/** In-memory GTFS file map -> deterministic standalone `.atlas` v4 `transit:gtfs` archive. */
export async function importGtfsBytes(
  files: Map<string, Uint8Array> | Record<string, string | Uint8Array>,
  options: GtfsImportOptions,
  signal = new AbortController().signal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; result: GtfsImportResult }> {
  const compiled = await buildGtfsBlocks(files, options, signal);
  const bytes = await encodePackage(compiled.manifest, compiled.blocks, {
    paged: true,
    codec: "zstd",
    version: 4,
  });
  return {
    bytes,
    result: {
      ...compiled.result,
      size: bytes.byteLength,
    },
  };
}

/** In-memory GTFS `.zip` buffer -> deterministic standalone `.atlas` v4 `transit:gtfs` archive. */
export async function importGtfsZipBytes(
  zipBytes: Uint8Array,
  options: GtfsImportOptions,
  signal = new AbortController().signal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; result: GtfsImportResult }> {
  const entries = readZipEntries(zipBytes);
  return importGtfsBytes(entries, options, signal);
}

async function readGtfsDirectory(
  dirPath: string,
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const entries = (await readdir(dirPath)).sort(compareUtf8);
  for (const name of entries) {
    const lower = name.toLowerCase();
    if (!GTFS_FILENAMES.has(lower)) continue;
    const full = join(dirPath, name);
    const st = await stat(full);
    if (!st.isFile()) continue;
    files.set(lower, new Uint8Array(await Bun.file(full).arrayBuffer()));
  }
  return files;
}

/** Standalone CLI/file GTFS importer supporting both GTFS directories and `.zip` archives. */
export async function importGtfs(
  inputPath: string,
  outputPath: string,
  options: GtfsImportOptions,
  maxBytes = Number.MAX_SAFE_INTEGER,
  signal = new AbortController().signal,
  progress: (p: GtfsImportProgress) => void = () => {},
): Promise<GtfsImportResult> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error("Invalid output budget");
  if (
    resolve(inputPath) === resolve(outputPath) ||
    (await Bun.file(outputPath).exists())
  )
    throw new Error("Output already exists; choose a new .atlas file");

  progress({ phase: "read", completed: 0, total: 1 });
  const inputStat = await stat(inputPath);
  let files: Map<string, Uint8Array>;
  if (inputStat.isDirectory()) {
    files = await readGtfsDirectory(inputPath);
  } else if (inputStat.isFile()) {
    const rawZip = new Uint8Array(await Bun.file(inputPath).arrayBuffer());
    files = readZipEntries(rawZip);
  } else {
    throw new Error(`GTFS input must be a directory or .zip file: ${inputPath}`);
  }
  progress({ phase: "read", completed: 1, total: 1 });

  const sourceUrl =
    options.sourceUrl ?? `gtfs:${basename(inputPath).replace(/\.zip$/i, "")}`;
  const compiled = await buildGtfsBlocks(
    files,
    { ...options, sourceUrl },
    signal,
    progress,
  );

  const staging = outputPath + ".gtfs.part";
  const lock = await open(outputPath + ".lock", "wx");
  let writer: StreamWriter | undefined;
  try {
    writer = await new StreamWriter(staging, maxBytes).open();
    for (const block of compiled.blocks) {
      signal.throwIfAborted();
      await writer.add(block, { compress: false });
    }
    const size = await writer.finish(
      compiled.manifest,
      undefined,
      (stage, completed, total) => {
        signal.throwIfAborted();
        progress({ phase: stage, completed, total });
      },
    );
    signal.throwIfAborted();
    await link(staging, outputPath);
    return {
      ...compiled.result,
      size,
      output: resolve(outputPath),
    };
  } catch (err) {
    await writer?.abort();
    throw err;
  } finally {
    await rm(staging, { force: true });
    await lock.close();
    await rm(outputPath + ".lock", { force: true });
  }
}
