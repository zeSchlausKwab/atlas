import type { DataFamily } from "../../format/src/families";
import { project } from "../../format/src/index";
import { compareUtf8 } from "../../format/src/merkle";

export const GTF1_MAGIC = "GTF1";
export const GTF1_VERSION = 1;
export const GTF1_KIND_INDEX = 1 as const;
export const GTF1_KIND_STOPS_CELL = 2 as const;
export const GTF1_KIND_ROUTES = 3 as const;
export const GTF1_KIND_SCHEDULE_BUCKET = 4 as const;
export const GTF1_STOP_ZOOM = 12;

export const TRANSIT_FAMILY_ID = "transit:gtfs";
export const TRANSIT_SCHEMA_ID = "atlas/transit";
export const TRANSIT_SCHEMA_VERSION = 1;
export const TRANSIT_CAPABILITY = "transit-routing";

const MAX_GTF1_STRINGS = 1_000_000;
const MAX_GTF1_STOPS = 1_000_000;
const MAX_GTF1_ROUTES = 200_000;
const MAX_GTF1_PATTERNS = 500_000;
const MAX_GTF1_TRIPS = 2_000_000;
const MAX_GTF1_TRANSFERS = 5_000_000;

const FEED_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COLOR_HEX_RE = /^[0-9a-fA-F]{6}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface TransitCounts {
  stops: number;
  routes: number;
  patterns: number;
  trips: number;
  stopTimes: number;
  services: number;
  transfers: number;
  stopCells: number;
  buckets: number;
}

export interface TransitServiceCalendar {
  serviceId: string;
  /** Bitmask: bit 0 = Mon, bit 1 = Tue, ..., bit 6 = Sun. */
  daysMask: number;
  /** YYYYMMDD integer (0 when service is calendar_dates-only). */
  startDate: number;
  /** YYYYMMDD integer (0 when service is calendar_dates-only). */
  endDate: number;
  /** Sorted YYYYMMDD dates with exception_type = 1 (service added). */
  addedDates: number[];
  /** Sorted YYYYMMDD dates with exception_type = 2 (service removed). */
  removedDates: number[];
}

export interface TransitFootpath {
  fromStopIdx: number;
  toStopIdx: number;
  walkSeconds: number;
  distanceMeters: number;
  /** 0=recommended, 1=timed, 2=min_time, 3=not_possible, 4=synthesized_walk */
  transferType: number;
}

export interface TransitStopCellRef {
  x: number;
  y: number;
  stopCount: number;
}

export interface TransitBucketRef {
  bucketId: string;
  patternCount: number;
  tripCount: number;
  /** Sorted distinct stopIdx values served by patterns in this schedule bucket. */
  stopIndices: number[];
}

export interface TransitFeedIndex {
  feedId: string;
  feedName: string;
  validFrom: string;
  validUntil: string;
  bounds: [number, number, number, number];
  counts: TransitCounts;
  stopCellZoom: number;
  stopCells: TransitStopCellRef[];
  /** Maps stopIdx -> index into stopCells[]. */
  stopToCellIdx: Uint32Array;
  services: TransitServiceCalendar[];
  transfers: TransitFootpath[];
  buckets: TransitBucketRef[];
}

export interface TransitStop {
  stopIdx: number;
  stopId: string;
  name: string;
  lat: number;
  lon: number;
  parentStation: string;
  /** 0 = unknown/inherit, 1 = accessible, 2 = not accessible */
  wheelchairBoarding: number;
  /** 0 = stop/platform, 1 = station, 2 = entrance, 3 = generic, 4 = boarding area */
  locationType: number;
}

export interface TransitStopsCell {
  z: number;
  x: number;
  y: number;
  stops: TransitStop[];
}

export interface TransitAgency {
  agencyId: string;
  name: string;
  url: string;
  timezone: string;
}

export interface TransitRoute {
  routeIdx: number;
  routeId: string;
  /** Index into agencies[], or -1 when unassigned. */
  agencyIdx: number;
  shortName: string;
  longName: string;
  routeType: number;
  /** 6-char uppercase hex RGB (e.g. "E30613") or "" when unspecified. */
  color: string;
  /** 6-char uppercase hex RGB (e.g. "FFFFFF") or "" when unspecified. */
  textColor: string;
}

export interface TransitRoutesTable {
  agencies: TransitAgency[];
  routes: TransitRoute[];
}

export interface TransitTripMeta {
  tripId: string;
  serviceIdx: number;
  headsign: string;
  wheelchairAccessible: number;
  bikesAllowed: number;
}

export interface TransitPatternSchedule {
  patternIdx: number;
  routeIdx: number;
  /** 0, 1, or 255 when unset. */
  directionId: number;
  headsign: string;
  /** Ordered sequence of stopIdx values along this pattern (length M >= 2). */
  stopIndices: Uint32Array;
  /** Trips sorted monotonically by first-stop departure time, tie-broken by tripId UTF-8. */
  trips: TransitTripMeta[];
  /** Flat T x M Int32Array of arrival times in seconds since service-day midnight. */
  arrivalTimes: Int32Array;
  /** Flat T x M Int32Array of departure times in seconds since service-day midnight. */
  departureTimes: Int32Array;
}

export interface TransitScheduleBucket {
  bucketId: string;
  patterns: TransitPatternSchedule[];
}

export interface TransitFeedManifestEntry {
  id: string;
  name: string;
  prefix: string;
  validFrom: string;
  validUntil: string;
  bounds: [number, number, number, number];
  counts: TransitCounts;
  sourceSha256: string;
}

export interface TransitManifestMetadata {
  version: 1;
  codec: "gtf1";
  feeds: TransitFeedManifestEntry[];
}

/** DataFamily extension carrying fast-rotating transit validity dates in provenance. */
export interface TransitDataFamily extends DataFamily {
  provenance: DataFamily["provenance"] & {
    validFrom: string;
    validUntil: string;
  };
}

// ============================================================================
// Block Keys, Dates, and Spatial Helpers
// ============================================================================

export function validateFeedId(feedId: string): void {
  if (typeof feedId !== "string" || !FEED_ID_RE.test(feedId)) {
    throw new Error(
      `Invalid transit feed ID '${feedId}'; expected /^[a-z0-9][a-z0-9_-]{0,63}$/`,
    );
  }
}

export function transitIndexKey(feed: string): string {
  return `transit/${feed}/index`;
}

export function transitRoutesKey(feed: string): string {
  return `transit/${feed}/routes`;
}

export function transitStopsCellKey(
  feed: string,
  x: number,
  y: number,
  z = GTF1_STOP_ZOOM,
): string {
  return `transit/${feed}/stops/${z}/${x}/${y}`;
}

export function transitScheduleBucketKey(
  feed: string,
  bucketId: string,
): string {
  return `transit/${feed}/schedules/${bucketId}`;
}

export function isoDateToInt(iso: string): number {
  const m = ISO_DATE_RE.exec(iso);
  if (!m) throw new Error(`Invalid ISO date '${iso}'; expected YYYY-MM-DD`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date '${iso}'`);
  }
  return year * 10000 + month * 100 + day;
}

export function intToIsoDate(yyyymmdd: number): string {
  if (!Number.isInteger(yyyymmdd) || yyyymmdd < 10000101 || yyyymmdd > 99991231)
    throw new Error(`Invalid YYYYMMDD date integer: ${yyyymmdd}`);
  const year = Math.floor(yyyymmdd / 10000);
  const month = Math.floor((yyyymmdd % 10000) / 100);
  const day = yyyymmdd % 100;
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  isoDateToInt(iso);
  return iso;
}

export function gtfsDateToIso(gtfsDate: string): string {
  const trimmed = gtfsDate.trim();
  if (!/^\d{8}$/.test(trimmed))
    throw new Error(`Invalid GTFS date '${gtfsDate}'; expected YYYYMMDD`);
  return intToIsoDate(Number(trimmed));
}

/** Returns day of week with Monday = 0 .. Sunday = 6 (UTC-safe, timezone-independent). */
export function dayOfWeekMon0(iso: string): number {
  const n = isoDateToInt(iso);
  const year = Math.floor(n / 10000);
  const month = Math.floor((n % 10000) / 100);
  const day = n % 100;
  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun..6=Sat
  return (utcDay + 6) % 7;
}

function binarySearchInt(sorted: readonly number[], target: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sorted[mid]!;
    if (v === target) return true;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

export function isServiceActiveOnDate(
  service: TransitServiceCalendar,
  yyyymmdd: number,
  dowMon0: number,
): boolean {
  if (binarySearchInt(service.removedDates, yyyymmdd)) return false;
  if (binarySearchInt(service.addedDates, yyyymmdd)) return true;
  if (
    service.startDate > 0 &&
    yyyymmdd >= service.startDate &&
    yyyymmdd <= service.endDate &&
    (service.daysMask & (1 << dowMon0)) !== 0
  ) {
    return true;
  }
  return false;
}

export function transitStopTile(
  lon: number,
  lat: number,
  zoom = GTF1_STOP_ZOOM,
): [number, number] {
  const [nx, ny] = project(lon, lat);
  const scale = 1 << zoom;
  const x = Math.max(0, Math.min(scale - 1, Math.floor(nx * scale)));
  const y = Math.max(0, Math.min(scale - 1, Math.floor(ny * scale)));
  return [x, y];
}

// ============================================================================
// Binary Writer / Reader Primitives
// ============================================================================

class BinaryWriter {
  private buf = new Uint8Array(1024);
  private dv = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number) {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < need) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.dv = new DataView(this.buf.buffer);
  }

  writeBytes(bytes: Uint8Array) {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  writeU8(v: number) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU16(v: number) {
    this.ensure(2);
    this.dv.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  writeU32(v: number) {
    this.ensure(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeI32(v: number) {
    this.ensure(4);
    this.dv.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  writeF64(v: number) {
    this.ensure(8);
    this.dv.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  writeString(s: string) {
    const encoded = textEncoder.encode(s);
    if (encoded.byteLength > 0xffff)
      throw new Error("GTF1 string exceeds 65535 bytes");
    this.writeU16(encoded.byteLength);
    this.writeBytes(encoded);
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buf.slice(0, this.pos);
  }
}

class BinaryReader {
  private readonly dv: DataView;
  private pos = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(n: number) {
    if (this.pos + n > this.bytes.byteLength)
      throw new Error("Truncated GTF1 payload");
  }

  readU8(): number {
    this.need(1);
    return this.bytes[this.pos++]!;
  }

  readU16(): number {
    this.need(2);
    const v = this.dv.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readU32(): number {
    this.need(4);
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readI32(): number {
    this.need(4);
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readF64(): number {
    this.need(8);
    const v = this.dv.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readAscii(len: number): string {
    this.need(len);
    const s = textDecoder.decode(this.bytes.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  readString(): string {
    const len = this.readU16();
    this.need(len);
    const s = textDecoder.decode(this.bytes.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  assertEof() {
    if (this.pos !== this.bytes.byteLength)
      throw new Error(
        `Trailing bytes in GTF1 payload (${this.bytes.byteLength - this.pos} extra)`,
      );
  }
}

class StringTableBuilder {
  private map = new Map<string, number>();
  private list: string[] = [];

  constructor() {
    // Index 0 is always the empty string "" for compact unset values.
    this.intern("");
  }

  intern(s: string): number {
    const existing = this.map.get(s);
    if (existing !== undefined) return existing;
    const idx = this.list.length;
    this.map.set(s, idx);
    this.list.push(s);
    return idx;
  }

  writeTo(w: BinaryWriter) {
    if (this.list.length > MAX_GTF1_STRINGS)
      throw new Error("GTF1 string table exceeds limit");
    w.writeU32(this.list.length);
    for (const s of this.list) w.writeString(s);
  }
}

function readStringTable(r: BinaryReader): string[] {
  const count = r.readU32();
  if (count > MAX_GTF1_STRINGS)
    throw new Error("GTF1 string table count exceeds limit");
  const out: string[] = new Array(count);
  for (let i = 0; i < count; i++) out[i] = r.readString();
  return out;
}

function strAt(table: readonly string[], idx: number): string {
  const s = table[idx];
  if (s === undefined)
    throw new Error(`GTF1 string table index out of bounds: ${idx}`);
  return s;
}

function writeGtf1Header(w: BinaryWriter, kind: number) {
  w.writeBytes(textEncoder.encode(GTF1_MAGIC));
  w.writeU16(GTF1_VERSION);
  w.writeU8(kind);
  w.writeU8(0); // flags
}

function readGtf1Header(r: BinaryReader, expectedKind: number) {
  if (r.readAscii(4) !== GTF1_MAGIC) throw new Error("Invalid GTF1 magic");
  const version = r.readU16();
  if (version !== GTF1_VERSION)
    throw new Error(`Unsupported GTF1 version: ${version}`);
  const kind = r.readU8();
  if (kind !== expectedKind)
    throw new Error(
      `Unexpected GTF1 block kind: got ${kind}, expected ${expectedKind}`,
    );
  const flags = r.readU8();
  if (flags !== 0) throw new Error(`Unsupported GTF1 flags: ${flags}`);
}

function encodeColorRgb(hex: string): number {
  if (!hex) return 0xffffffff;
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (!COLOR_HEX_RE.test(clean)) return 0xffffffff;
  return parseInt(clean, 16) >>> 0;
}

function decodeColorRgb(raw: number): string {
  if (raw === 0xffffffff) return "";
  return (raw & 0xffffff).toString(16).toUpperCase().padStart(6, "0");
}

// ============================================================================
// Block 1: transit/<feed>/index
// ============================================================================

export function encodeTransitIndex(
  index: TransitFeedIndex,
): Uint8Array<ArrayBuffer> {
  validateFeedId(index.feedId);
  const validFromInt = isoDateToInt(index.validFrom);
  const validUntilInt = isoDateToInt(index.validUntil);
  if (validFromInt > validUntilInt)
    throw new Error(
      `Invalid transit validity window: ${index.validFrom} > ${index.validUntil}`,
    );

  const st = new StringTableBuilder();
  const feedIdStr = st.intern(index.feedId);
  const feedNameStr = st.intern(index.feedName);
  const serviceIdStrs = index.services.map((s) => st.intern(s.serviceId));
  const bucketIdStrs = index.buckets.map((b) => st.intern(b.bucketId));

  const w = new BinaryWriter();
  writeGtf1Header(w, GTF1_KIND_INDEX);
  st.writeTo(w);

  w.writeU32(feedIdStr);
  w.writeU32(feedNameStr);
  w.writeU32(validFromInt);
  w.writeU32(validUntilInt);
  for (let i = 0; i < 4; i++) w.writeF64(index.bounds[i]!);

  w.writeU32(index.counts.stops);
  w.writeU32(index.counts.routes);
  w.writeU32(index.counts.patterns);
  w.writeU32(index.counts.trips);
  w.writeU32(index.counts.stopTimes);
  w.writeU32(index.counts.services);
  w.writeU32(index.counts.transfers);
  w.writeU32(index.counts.stopCells);
  w.writeU32(index.counts.buckets);

  w.writeU8(index.stopCellZoom);
  w.writeU32(index.stopCells.length);
  for (const cell of index.stopCells) {
    w.writeU32(cell.x);
    w.writeU32(cell.y);
    w.writeU32(cell.stopCount);
  }

  w.writeU32(index.stopToCellIdx.length);
  for (let i = 0; i < index.stopToCellIdx.length; i++) {
    w.writeU32(index.stopToCellIdx[i]!);
  }

  w.writeU32(index.services.length);
  for (let i = 0; i < index.services.length; i++) {
    const svc = index.services[i]!;
    w.writeU32(serviceIdStrs[i]!);
    w.writeU8(svc.daysMask & 0x7f);
    w.writeU32(svc.startDate);
    w.writeU32(svc.endDate);
    w.writeU32(svc.addedDates.length);
    for (const d of svc.addedDates) w.writeU32(d);
    w.writeU32(svc.removedDates.length);
    for (const d of svc.removedDates) w.writeU32(d);
  }

  w.writeU32(index.transfers.length);
  for (const tf of index.transfers) {
    w.writeU32(tf.fromStopIdx);
    w.writeU32(tf.toStopIdx);
    w.writeU16(Math.min(0xffff, Math.max(0, Math.round(tf.walkSeconds))));
    w.writeU16(Math.min(0xffff, Math.max(0, Math.round(tf.distanceMeters))));
    w.writeU8(tf.transferType & 0xff);
  }

  w.writeU32(index.buckets.length);
  for (let i = 0; i < index.buckets.length; i++) {
    const b = index.buckets[i]!;
    w.writeU32(bucketIdStrs[i]!);
    w.writeU32(b.patternCount);
    w.writeU32(b.tripCount);
    w.writeU32(b.stopIndices.length);
    for (const sIdx of b.stopIndices) w.writeU32(sIdx);
  }

  return w.finish();
}

export function decodeTransitIndex(bytes: Uint8Array): TransitFeedIndex {
  const r = new BinaryReader(bytes);
  readGtf1Header(r, GTF1_KIND_INDEX);
  const st = readStringTable(r);

  const feedId = strAt(st, r.readU32());
  validateFeedId(feedId);
  const feedName = strAt(st, r.readU32());
  const validFrom = intToIsoDate(r.readU32());
  const validUntil = intToIsoDate(r.readU32());
  const bounds: [number, number, number, number] = [
    r.readF64(),
    r.readF64(),
    r.readF64(),
    r.readF64(),
  ];

  const counts: TransitCounts = {
    stops: r.readU32(),
    routes: r.readU32(),
    patterns: r.readU32(),
    trips: r.readU32(),
    stopTimes: r.readU32(),
    services: r.readU32(),
    transfers: r.readU32(),
    stopCells: r.readU32(),
    buckets: r.readU32(),
  };

  const stopCellZoom = r.readU8();
  const cellCount = r.readU32();
  if (cellCount > MAX_GTF1_STOPS)
    throw new Error("GTF1 stop cell count exceeds limit");
  const stopCells: TransitStopCellRef[] = new Array(cellCount);
  for (let i = 0; i < cellCount; i++) {
    stopCells[i] = {
      x: r.readU32(),
      y: r.readU32(),
      stopCount: r.readU32(),
    };
  }

  const stopToCellLen = r.readU32();
  if (stopToCellLen > MAX_GTF1_STOPS)
    throw new Error("GTF1 stopToCellIdx exceeds limit");
  const stopToCellIdx = new Uint32Array(stopToCellLen);
  for (let i = 0; i < stopToCellLen; i++) {
    const cIdx = r.readU32();
    if (cIdx >= cellCount && cellCount > 0)
      throw new Error("GTF1 stopToCellIdx out of bounds");
    stopToCellIdx[i] = cIdx;
  }

  const serviceCount = r.readU32();
  if (serviceCount > MAX_GTF1_TRIPS)
    throw new Error("GTF1 service count exceeds limit");
  const services: TransitServiceCalendar[] = new Array(serviceCount);
  for (let i = 0; i < serviceCount; i++) {
    const serviceId = strAt(st, r.readU32());
    const daysMask = r.readU8();
    const startDate = r.readU32();
    const endDate = r.readU32();
    const addedCount = r.readU32();
    const addedDates: number[] = new Array(addedCount);
    for (let j = 0; j < addedCount; j++) addedDates[j] = r.readU32();
    const removedCount = r.readU32();
    const removedDates: number[] = new Array(removedCount);
    for (let j = 0; j < removedCount; j++) removedDates[j] = r.readU32();
    services[i] = {
      serviceId,
      daysMask,
      startDate,
      endDate,
      addedDates,
      removedDates,
    };
  }

  const transferCount = r.readU32();
  if (transferCount > MAX_GTF1_TRANSFERS)
    throw new Error("GTF1 transfer count exceeds limit");
  const transfers: TransitFootpath[] = new Array(transferCount);
  for (let i = 0; i < transferCount; i++) {
    transfers[i] = {
      fromStopIdx: r.readU32(),
      toStopIdx: r.readU32(),
      walkSeconds: r.readU16(),
      distanceMeters: r.readU16(),
      transferType: r.readU8(),
    };
  }

  const bucketCount = r.readU32();
  if (bucketCount > MAX_GTF1_PATTERNS)
    throw new Error("GTF1 bucket count exceeds limit");
  const buckets: TransitBucketRef[] = new Array(bucketCount);
  for (let i = 0; i < bucketCount; i++) {
    const bucketId = strAt(st, r.readU32());
    const patternCount = r.readU32();
    const tripCount = r.readU32();
    const stopIdxCount = r.readU32();
    if (stopIdxCount > MAX_GTF1_STOPS)
      throw new Error("GTF1 bucket stopIndices exceeds limit");
    const stopIndices: number[] = new Array(stopIdxCount);
    for (let j = 0; j < stopIdxCount; j++) stopIndices[j] = r.readU32();
    buckets[i] = { bucketId, patternCount, tripCount, stopIndices };
  }

  r.assertEof();
  return {
    feedId,
    feedName,
    validFrom,
    validUntil,
    bounds,
    counts,
    stopCellZoom,
    stopCells,
    stopToCellIdx,
    services,
    transfers,
    buckets,
  };
}

// ============================================================================
// Block 2: transit/<feed>/stops/12/<x>/<y>
// ============================================================================

export function encodeTransitStopsCell(
  cell: TransitStopsCell,
): Uint8Array<ArrayBuffer> {
  const sorted = [...cell.stops].sort((a, b) => a.stopIdx - b.stopIdx);
  const st = new StringTableBuilder();
  const stopRefs = sorted.map((s) => ({
    stopId: st.intern(s.stopId),
    name: st.intern(s.name),
    parentStation: st.intern(s.parentStation),
  }));

  const w = new BinaryWriter();
  writeGtf1Header(w, GTF1_KIND_STOPS_CELL);
  w.writeU8(cell.z);
  w.writeU32(cell.x);
  w.writeU32(cell.y);
  st.writeTo(w);

  w.writeU32(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    const ref = stopRefs[i]!;
    w.writeU32(s.stopIdx);
    w.writeU32(ref.stopId);
    w.writeU32(ref.name);
    w.writeU32(ref.parentStation);
    w.writeI32(Math.round(s.lat * 1e7));
    w.writeI32(Math.round(s.lon * 1e7));
    w.writeU8(s.wheelchairBoarding & 0xff);
    w.writeU8(s.locationType & 0xff);
  }
  return w.finish();
}

export function decodeTransitStopsCell(bytes: Uint8Array): TransitStopsCell {
  const r = new BinaryReader(bytes);
  readGtf1Header(r, GTF1_KIND_STOPS_CELL);
  const z = r.readU8();
  const x = r.readU32();
  const y = r.readU32();
  const st = readStringTable(r);

  const count = r.readU32();
  if (count > MAX_GTF1_STOPS) throw new Error("GTF1 stop cell exceeds limit");
  const stops: TransitStop[] = new Array(count);
  for (let i = 0; i < count; i++) {
    stops[i] = {
      stopIdx: r.readU32(),
      stopId: strAt(st, r.readU32()),
      name: strAt(st, r.readU32()),
      parentStation: strAt(st, r.readU32()),
      lat: r.readI32() / 1e7,
      lon: r.readI32() / 1e7,
      wheelchairBoarding: r.readU8(),
      locationType: r.readU8(),
    };
  }
  r.assertEof();
  return { z, x, y, stops };
}

// ============================================================================
// Block 3: transit/<feed>/routes
// ============================================================================

export function encodeTransitRoutes(
  table: TransitRoutesTable,
): Uint8Array<ArrayBuffer> {
  const sortedRoutes = [...table.routes].sort(
    (a, b) => a.routeIdx - b.routeIdx || compareUtf8(a.routeId, b.routeId),
  );
  const st = new StringTableBuilder();
  const agencyRefs = table.agencies.map((a) => ({
    agencyId: st.intern(a.agencyId),
    name: st.intern(a.name),
    url: st.intern(a.url),
    timezone: st.intern(a.timezone),
  }));
  const routeRefs = sortedRoutes.map((rt) => ({
    routeId: st.intern(rt.routeId),
    shortName: st.intern(rt.shortName),
    longName: st.intern(rt.longName),
  }));

  const w = new BinaryWriter();
  writeGtf1Header(w, GTF1_KIND_ROUTES);
  st.writeTo(w);

  w.writeU32(table.agencies.length);
  for (const a of agencyRefs) {
    w.writeU32(a.agencyId);
    w.writeU32(a.name);
    w.writeU32(a.url);
    w.writeU32(a.timezone);
  }

  w.writeU32(sortedRoutes.length);
  for (let i = 0; i < sortedRoutes.length; i++) {
    const rt = sortedRoutes[i]!;
    const ref = routeRefs[i]!;
    w.writeU32(rt.routeIdx);
    w.writeU32(ref.routeId);
    w.writeU32(rt.agencyIdx >= 0 ? rt.agencyIdx : 0xffffffff);
    w.writeU32(ref.shortName);
    w.writeU32(ref.longName);
    w.writeU16(rt.routeType & 0xffff);
    w.writeU32(encodeColorRgb(rt.color));
    w.writeU32(encodeColorRgb(rt.textColor));
  }

  return w.finish();
}

export function decodeTransitRoutes(bytes: Uint8Array): TransitRoutesTable {
  const r = new BinaryReader(bytes);
  readGtf1Header(r, GTF1_KIND_ROUTES);
  const st = readStringTable(r);

  const agencyCount = r.readU32();
  if (agencyCount > MAX_GTF1_ROUTES)
    throw new Error("GTF1 agency count exceeds limit");
  const agencies: TransitAgency[] = new Array(agencyCount);
  for (let i = 0; i < agencyCount; i++) {
    agencies[i] = {
      agencyId: strAt(st, r.readU32()),
      name: strAt(st, r.readU32()),
      url: strAt(st, r.readU32()),
      timezone: strAt(st, r.readU32()),
    };
  }

  const routeCount = r.readU32();
  if (routeCount > MAX_GTF1_ROUTES)
    throw new Error("GTF1 route count exceeds limit");
  const routes: TransitRoute[] = new Array(routeCount);
  for (let i = 0; i < routeCount; i++) {
    const routeIdx = r.readU32();
    const routeId = strAt(st, r.readU32());
    const rawAgency = r.readU32();
    const agencyIdx = rawAgency === 0xffffffff ? -1 : rawAgency;
    if (agencyIdx >= agencyCount)
      throw new Error(`GTF1 route agencyIdx out of bounds: ${agencyIdx}`);
    routes[i] = {
      routeIdx,
      routeId,
      agencyIdx,
      shortName: strAt(st, r.readU32()),
      longName: strAt(st, r.readU32()),
      routeType: r.readU16(),
      color: decodeColorRgb(r.readU32()),
      textColor: decodeColorRgb(r.readU32()),
    };
  }
  r.assertEof();
  return { agencies, routes };
}

// ============================================================================
// Block 4: transit/<feed>/schedules/<bucket>
// ============================================================================

export function encodeTransitScheduleBucket(
  bucket: TransitScheduleBucket,
): Uint8Array<ArrayBuffer> {
  const sortedPatterns = [...bucket.patterns].sort(
    (a, b) => a.patternIdx - b.patternIdx,
  );
  const st = new StringTableBuilder();
  const bucketIdStr = st.intern(bucket.bucketId);
  const patternRefs = sortedPatterns.map((p) => ({
    headsign: st.intern(p.headsign),
    trips: p.trips.map((t) => ({
      tripId: st.intern(t.tripId),
      headsign: st.intern(t.headsign),
    })),
  }));

  const w = new BinaryWriter();
  writeGtf1Header(w, GTF1_KIND_SCHEDULE_BUCKET);
  st.writeTo(w);

  w.writeU32(bucketIdStr);
  w.writeU32(sortedPatterns.length);
  for (let i = 0; i < sortedPatterns.length; i++) {
    const p = sortedPatterns[i]!;
    const pRef = patternRefs[i]!;
    const m = p.stopIndices.length;
    const tCount = p.trips.length;
    if (m < 2 || m > 0xffff)
      throw new Error(`Invalid pattern stop count: ${m}`);
    if (
      p.arrivalTimes.length !== tCount * m ||
      p.departureTimes.length !== tCount * m
    )
      throw new Error("Pattern stop-time array size mismatch");

    w.writeU32(p.patternIdx);
    w.writeU32(p.routeIdx);
    w.writeU8(p.directionId & 0xff);
    w.writeU32(pRef.headsign);
    w.writeU16(m);
    for (let s = 0; s < m; s++) w.writeU32(p.stopIndices[s]!);

    w.writeU32(tCount);
    for (let t = 0; t < tCount; t++) {
      const trip = p.trips[t]!;
      const tRef = pRef.trips[t]!;
      w.writeU32(tRef.tripId);
      w.writeU32(trip.serviceIdx);
      w.writeU32(tRef.headsign);
      w.writeU8(trip.wheelchairAccessible & 0xff);
      w.writeU8(trip.bikesAllowed & 0xff);
    }

    const totalTimes = tCount * m;
    for (let k = 0; k < totalTimes; k++) w.writeI32(p.arrivalTimes[k]!);
    for (let k = 0; k < totalTimes; k++) w.writeI32(p.departureTimes[k]!);
  }

  return w.finish();
}

export function decodeTransitScheduleBucket(
  bytes: Uint8Array,
): TransitScheduleBucket {
  const r = new BinaryReader(bytes);
  readGtf1Header(r, GTF1_KIND_SCHEDULE_BUCKET);
  const st = readStringTable(r);

  const bucketId = strAt(st, r.readU32());
  const patternCount = r.readU32();
  if (patternCount > MAX_GTF1_PATTERNS)
    throw new Error("GTF1 pattern count exceeds limit");

  const patterns: TransitPatternSchedule[] = new Array(patternCount);
  for (let i = 0; i < patternCount; i++) {
    const patternIdx = r.readU32();
    const routeIdx = r.readU32();
    const directionId = r.readU8();
    const headsign = strAt(st, r.readU32());
    const stopCount = r.readU16();
    if (stopCount < 2) throw new Error("GTF1 pattern has fewer than 2 stops");
    const stopIndices = new Uint32Array(stopCount);
    for (let s = 0; s < stopCount; s++) stopIndices[s] = r.readU32();

    const tripCount = r.readU32();
    if (tripCount > MAX_GTF1_TRIPS)
      throw new Error("GTF1 trip count exceeds limit");
    const trips: TransitTripMeta[] = new Array(tripCount);
    for (let t = 0; t < tripCount; t++) {
      trips[t] = {
        tripId: strAt(st, r.readU32()),
        serviceIdx: r.readU32(),
        headsign: strAt(st, r.readU32()),
        wheelchairAccessible: r.readU8(),
        bikesAllowed: r.readU8(),
      };
    }

    const totalTimes = tripCount * stopCount;
    const arrivalTimes = new Int32Array(totalTimes);
    const departureTimes = new Int32Array(totalTimes);
    for (let k = 0; k < totalTimes; k++) arrivalTimes[k] = r.readI32();
    for (let k = 0; k < totalTimes; k++) departureTimes[k] = r.readI32();

    patterns[i] = {
      patternIdx,
      routeIdx,
      directionId,
      headsign,
      stopIndices,
      trips,
      arrivalTimes,
      departureTimes,
    };
  }

  r.assertEof();
  return { bucketId, patterns };
}
