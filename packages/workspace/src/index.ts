import { readObjects } from "../../objects/src/index";
import { readBoundaries } from "../../boundaries/src/index";
import { cityCandidateCells } from "./selection";
import { readSearchCell } from "../../geocoding/src/cell-pages";
import type { Feature, Polygon, MultiPolygon, Geometry } from "geojson";
import { AtlasReader } from "../../format/src/reader";
import { project, type Block } from "../../format/src/index";
import { type Bounds } from "../../features/src/index";
import { readFeatureCell, geometryHash } from "../../features/src/pages";
import { decodeLocations } from "../../geocoding/src/index";
import { normalize, type Address } from "../../geocoding/src/model";
import { STREET_ZOOM } from "../../geocoding/src/paging";
import { buildingHeight } from "../../format/src/heights";
import {
  BoxTree,
  boundsOf,
  geometryBoundsOf,
  ensureSpatialWasm,
  getSpatialWasmSync,
  type SpatialWasm,
} from "../../spatial/src/index";
import { describeData, FAMILIES, supports, type Family } from "./catalog";
export { describeData } from "./catalog";
export type { Family } from "./catalog";

const MiB = 1024 ** 2;
const TTL = 30 * 60 * 1000;
export const INTERACTIVE_MAX_MEMORY_BYTES = 256 * MiB;
export const INTERACTIVE_MAX_READ_BYTES = 1024 * MiB;
const MAX_FILTER_DEPTH = 8;

export class WorkspaceError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "unsupported_data"
      | "outside_coverage"
      | "missing_blocks"
      | "budget_exceeded"
      | "conflicting_data"
      | "expired_reference",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export type FilterOp =
  | "eq"
  | "ne"
  | "exists"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "in"
  | "regex";

export interface FilterLeaf {
  field: string;
  op: FilterOp;
  value?: string | number | boolean | Array<string | number | boolean>;
  flags?: string;
}

export type FilterGroup =
  | { op: "and"; filters: Filter[] }
  | { op: "or"; filters: Filter[] }
  | { op: "not"; filter: Filter };

export type Filter = FilterLeaf | FilterGroup;

export interface SortSpec {
  field: string;
  direction?: "asc" | "desc";
}

export interface Prepare {
  bounds: Bounds;
  families: Family[];
  /** false pins attributes only; geometry may still be read for exact boundary checks. */
  geometry?: boolean;
  /** AND predicates applied before retaining rows and fetching feature geometry. */
  where?: Filter[];
  required?: ("addresses" | "poi-tags")[];
  cacheOnly?: boolean;
  allowPartial?: boolean;
  maxReadBytes?: number;
  maxMemoryBytes?: number;
}

export interface Query {
  workspace: string;
  from?: string;
  ids?: string[];
  text?: string;
  where?: Filter[];
  sort?: SortSpec | SortSpec[];
  limit?: number;
  offset?: number;
}

interface Row {
  id: string;
  family: Family;
  name: string;
  kind: string;
  category: string;
  coordinates?: [number, number];
  address?: Address;
  tags: Record<string, string>;
  heightMeters: number | null;
  heightSource: "tagged" | "levels-estimate" | "unknown";
  geometry?: Geometry;
  geometryHash?: string;
  aliases?: string[];
  context?: string;
}

interface Coverage {
  status: "complete" | "partial";
  scope: "retained-source-data";
  realWorldCompleteness: "unknown";
  requested: Bounds;
  requirements: ("addresses" | "poi-tags")[];
  selection: Filter[];
  families: {
    family: Family;
    status: "complete" | "outside_coverage" | "unsupported_data";
  }[];
  omittedSources?: string[];
}

interface Workspace {
  id: string;
  expiresAt: number;
  rows: Row[];
  idIndex: Map<string, number[]>;
  familyIndex: Map<Family, number[]>;
  fieldIndexCache: Map<string, Map<string | number | boolean, number[]>>;
  rowBounds?: Array<Bounds | null>;
  spatialTree?: BoxTree;
  coverage: Coverage;
  snapshots: string[];
  memoryEstimateBytes: number;
  readBytes: number;
}

interface Result {
  workspace: string;
  indexes: number[];
  sorted?: boolean;
}

const fastCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => fastCompare(a, b)),
        )
      : value,
  );

const PLAIN_NUMBER = /^[~≈]?\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/;
const GROUPED_INT = /^[~≈]?\s*([+-]?\d{1,3}(?:,\d{3})+)$/;
const UNIT_NUMBER =
  /^[~≈]?\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*(?:m|km|cm|mm|ft|mi|km\/h|kph|mph|knots|t|kg|kv|v|mw|kw|w|%|°|m2|m²|km2|km²|floors?|levels?)$/i;

/**
 * Coerces numeric values and numeric OSM tag strings (e.g. "12345", "12,345", "18.5 m",
 * "50 km/h", "4") to finite numbers; non-numeric / missing strings return null (unknown).
 */
export function parseNumeric(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let m = PLAIN_NUMBER.exec(trimmed);
  if (m) {
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  }
  m = GROUPED_INT.exec(trimmed);
  if (m) {
    const n = Number(m[1]!.replaceAll(",", ""));
    return Number.isFinite(n) ? n : null;
  }
  m = UNIT_NUMBER.exec(trimmed);
  if (m) {
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function boundsValid(b: Bounds, interactive = false) {
  return (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every(Number.isFinite) &&
    b[0] < b[2] &&
    b[1] < b[3] &&
    b[0] >= -180 &&
    b[2] <= 180 &&
    b[1] >= -85 &&
    b[3] <= 85 &&
    (interactive || (b[2] - b[0] <= 0.25 && b[3] - b[1] <= 0.25))
  );
}

function rectGeometry(b: Bounds): Polygon {
  return {
    type: "Polygon",
    coordinates: [
      [
        [b[0], b[1]],
        [b[2], b[1]],
        [b[2], b[3]],
        [b[0], b[3]],
        [b[0], b[1]],
      ],
    ],
  };
}

function readerPolygon(r: AtlasReader): Polygon {
  const m = r.index.manifest,
    poly = m.selection?.polygon;
  return poly
    ? {
        type: "Polygon",
        coordinates: [[...poly, poly[0]!]],
      }
    : rectGeometry(m.bounds);
}

function readerIntersects(
  wasm: SpatialWasm,
  reader: AtlasReader,
  bounds: Bounds,
): boolean {
  const m = reader.index.manifest;
  if (!boxesOverlap(m.bounds, bounds)) return false;
  if (!m.selection?.polygon) return true;
  const idx = new wasm.WasmSpatialIndex(
    JSON.stringify([readerPolygon(reader)]),
    JSON.stringify(["0"]),
  );
  try {
    return (
      idx.query_intersecting(JSON.stringify(rectGeometry(bounds))).length > 0
    );
  } finally {
    idx.free();
  }
}

/** Partition readers into compatible revision/parent groups, preserving caller priority order. */
function compatibleRevisionGroups(readers: AtlasReader[]): AtlasReader[][] {
  const groups: Array<{
    readers: AtlasReader[];
    revisions: Set<string>;
    parents: Set<string>;
  }> = [];
  for (const r of readers) {
    const rev = r.index.manifest.source.sha256;
    const parent =
      r.index.manifest.selection?.parentSnapshot ?? r.index.manifest.snapshot;
    const matching: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!;
      if (g.revisions.has(rev) || g.parents.has(parent)) matching.push(i);
    }
    if (!matching.length) {
      groups.push({
        readers: [r],
        revisions: new Set([rev]),
        parents: new Set([parent]),
      });
    } else {
      const primary = groups[matching[0]!]!;
      primary.readers.push(r);
      primary.revisions.add(rev);
      primary.parents.add(parent);
      for (let k = matching.length - 1; k >= 1; k--) {
        const merged = groups.splice(matching[k]!, 1)[0]!;
        for (const mr of merged.readers) primary.readers.push(mr);
        for (const x of merged.revisions) primary.revisions.add(x);
        for (const x of merged.parents) primary.parents.add(x);
      }
    }
  }
  const order = new Map(readers.map((r, i) => [r, i]));
  return groups.map((g) =>
    g.readers.sort((a, b) => order.get(a)! - order.get(b)!),
  );
}

function covers(wasm: SpatialWasm, readers: AtlasReader[], bounds: Bounds) {
  const regions: Polygon[] = readers.map(readerPolygon);
  return wasm.covers_bounds_json(
    JSON.stringify(regions),
    bounds[0],
    bounds[1],
    bounds[2],
    bounds[3],
  );
}

const fields = new Set([
  "id",
  "family",
  "name",
  "kind",
  "category",
  "coordinates",
  "heightMeters",
  "heightSource",
  "geometry",
  "geometryAvailable",
  "geometryType",
  "address",
  "tags",
  "context",
]);

function fieldValid(f: string) {
  return (
    fields.has(f) ||
    /^(tags\.[\w:.-]{1,256}|address\.(houseNumber|street|place|city|postcode|country|source))$/.test(
      f,
    )
  );
}

function makeFieldGetter(f: string): (row: Row) => unknown {
  if (f === "geometryType")
    return (row) =>
      row.geometry?.type ??
      (row.family === "locations" && row.coordinates ? "Point" : null);
  if (f === "geometryAvailable") return (row) => row.geometry !== undefined;
  if (f.startsWith("tags.")) {
    const k = f.slice(5);
    return (row) => (Object.hasOwn(row.tags, k) ? row.tags[k] : null);
  }
  if (f.startsWith("address.")) {
    const k = f.slice(8) as keyof Address;
    return (row) => row.address?.[k] ?? null;
  }
  const key = f as keyof Row;
  return (row) => row[key] ?? null;
}

function field(row: Row, f: string): unknown {
  if (f === "geometryType")
    return (
      row.geometry?.type ??
      (row.family === "locations" && row.coordinates ? "Point" : null)
    );
  if (f === "geometryAvailable") return row.geometry !== undefined;
  if (f.startsWith("tags."))
    return Object.hasOwn(row.tags, f.slice(5)) ? row.tags[f.slice(5)] : null;
  if (f.startsWith("address."))
    return row.address?.[f.slice(8) as keyof Address] ?? null;
  return row[f as keyof Row] ?? null;
}

const LEAF_OPS = new Set<string>([
  "eq",
  "ne",
  "exists",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "in",
  "regex",
]);

const isFilterGroup = (f: Filter): f is FilterGroup =>
  f.op === "and" || f.op === "or" || f.op === "not";

function isPrimitive(v: unknown): v is string | number | boolean {
  return (
    typeof v === "string" || typeof v === "number" || typeof v === "boolean"
  );
}

function validateFilterNode(
  f: Filter,
  depth: number,
  bounded: boolean,
  counter: { leaves: number },
) {
  if (!f || typeof f !== "object")
    throw new WorkspaceError("invalid_request", "Invalid typed filter.");
  if (depth > MAX_FILTER_DEPTH)
    throw new WorkspaceError(
      "invalid_request",
      "Filter nesting exceeds maximum depth.",
    );
  if (f.op === "and" || f.op === "or") {
    if (!Array.isArray(f.filters) || !f.filters.length)
      throw new WorkspaceError(
        "invalid_request",
        "Boolean filter group requires a non-empty filters array.",
      );
    for (const child of f.filters)
      validateFilterNode(child, depth + 1, bounded, counter);
    return;
  }
  if (f.op === "not") {
    if (!f.filter || typeof f.filter !== "object")
      throw new WorkspaceError(
        "invalid_request",
        "NOT filter requires a nested filter.",
      );
    validateFilterNode(f.filter, depth + 1, bounded, counter);
    return;
  }
  counter.leaves++;
  if (bounded && counter.leaves > 40)
    throw new WorkspaceError(
      "invalid_request",
      "Filter exceeds maximum predicate count.",
    );
  if (!fieldValid(f.field)) {
    const rawField = typeof f.field === "string" ? f.field : String(f.field);
    if (typeof f.field === "string" && f.field.startsWith("address.")) {
      throw new WorkspaceError(
        "invalid_request",
        `Invalid filter field '${rawField}'. Valid address fields: address.houseNumber, address.street, address.place, address.city, address.postcode, address.country, address.source.`,
      );
    }
    if (
      typeof f.field === "string" &&
      !f.field.startsWith("tags.") &&
      /^[\w:.-]{1,256}$/.test(f.field)
    ) {
      throw new WorkspaceError(
        "invalid_request",
        `Invalid filter field '${rawField}'. OSM tags must be prefixed with 'tags.' (e.g. 'tags.${rawField}').`,
      );
    }
    throw new WorkspaceError(
      "invalid_request",
      `Invalid filter field '${rawField}'. Use a top-level field (id, family, name, kind, category, heightMeters, geometryType), 'address.<field>', or 'tags.<osm_key>'.`,
    );
  }
  if (!LEAF_OPS.has(f.op))
    throw new WorkspaceError(
      "invalid_request",
      `Invalid filter operator '${String(f.op)}' for field '${f.field}'.`,
    );
  if (f.op === "exists") {
    if (typeof f.value !== "boolean")
      throw new WorkspaceError("invalid_request", "Invalid typed filter.");
  } else if (
    f.op === "gt" ||
    f.op === "gte" ||
    f.op === "lt" ||
    f.op === "lte"
  ) {
    if (typeof f.value !== "number" || !Number.isFinite(f.value))
      throw new WorkspaceError("invalid_request", "Invalid typed filter.");
  } else if (f.op === "in") {
    if (
      !Array.isArray(f.value) ||
      (bounded && f.value.length > 500) ||
      f.value.some((v) => !isPrimitive(v))
    )
      throw new WorkspaceError("invalid_request", "Invalid typed filter.");
  } else if (f.op === "regex") {
    if (
      typeof f.value !== "string" ||
      (bounded && f.value.length > 256) ||
      (f.flags !== undefined &&
        (typeof f.flags !== "string" || !/^[imsu]*$/.test(f.flags)))
    )
      throw new WorkspaceError("invalid_request", "Invalid regex filter.");
    try {
      new RegExp(f.value, f.flags ?? "");
    } catch {
      throw new WorkspaceError("invalid_request", "Invalid regular expression.");
    }
  } else if (f.op === "contains") {
    if (typeof f.value !== "string")
      throw new WorkspaceError("invalid_request", "Invalid typed filter.");
  } else {
    // eq | ne
    if (!isPrimitive(f.value))
      throw new WorkspaceError("invalid_request", "Invalid typed filter.");
  }
}

function validateFilters(filters: Filter[], bounded = false) {
  if (!Array.isArray(filters))
    throw new WorkspaceError("invalid_request", "Expected typed filters.");
  const counter = { leaves: 0 };
  for (const f of filters) validateFilterNode(f, 0, bounded, counter);
}

type CompiledPredicate = (row: Row) => boolean;

/** Compiles filters once, hoisting field getters, normalized strings, Sets, and RegExps out of per-row loops. */
function compileFilter(f: Filter): CompiledPredicate {
  if (f.op === "and") {
    const subs = f.filters.map(compileFilter);
    return (row) => {
      for (let i = 0; i < subs.length; i++) if (!subs[i]!(row)) return false;
      return true;
    };
  }
  if (f.op === "or") {
    const subs = f.filters.map(compileFilter);
    return (row) => {
      for (let i = 0; i < subs.length; i++) if (subs[i]!(row)) return true;
      return false;
    };
  }
  if (f.op === "not") {
    const sub = compileFilter(f.filter);
    return (row) => !sub(row);
  }
  const get = makeFieldGetter(f.field);
  switch (f.op) {
    case "exists": {
      const expected = f.value as boolean;
      return (row) => (get(row) !== null) === expected;
    }
    case "eq": {
      const target = f.value;
      return (row) => {
        const v = get(row);
        return v !== null && v === target;
      };
    }
    case "ne": {
      const target = f.value;
      return (row) => {
        const v = get(row);
        return v !== null && v !== target;
      };
    }
    case "contains": {
      const needle = normalize(f.value as string);
      return (row) => {
        const v = get(row);
        return typeof v === "string" && normalize(v).includes(needle);
      };
    }
    case "in": {
      const set = new Set(f.value as Array<string | number | boolean>);
      return (row) => {
        const v = get(row);
        return (
          v !== null &&
          isPrimitive(v) &&
          set.has(v)
        );
      };
    }
    case "regex": {
      const re = new RegExp(f.value as string, f.flags ?? "");
      return (row) => {
        const v = get(row);
        return typeof v === "string" && re.test(v);
      };
    }
    case "gt": {
      const target = f.value as number;
      return (row) => {
        const n = parseNumeric(get(row));
        return n !== null && n > target;
      };
    }
    case "gte": {
      const target = f.value as number;
      return (row) => {
        const n = parseNumeric(get(row));
        return n !== null && n >= target;
      };
    }
    case "lt": {
      const target = f.value as number;
      return (row) => {
        const n = parseNumeric(get(row));
        return n !== null && n < target;
      };
    }
    case "lte": {
      const target = f.value as number;
      return (row) => {
        const n = parseNumeric(get(row));
        return n !== null && n <= target;
      };
    }
  }
}

function compileFilters(filters: Filter[]): CompiledPredicate {
  if (!filters.length) return () => true;
  if (filters.length === 1) return compileFilter(filters[0]!);
  const subs = filters.map(compileFilter);
  return (row) => {
    for (let i = 0; i < subs.length; i++) if (!subs[i]!(row)) return false;
    return true;
  };
}

const GEOMETRY_FIELDS = new Set([
  "geometry",
  "geometryType",
  "geometryAvailable",
]);

function usesGeometryField(f: Filter): boolean {
  if (f.op === "and" || f.op === "or") return f.filters.some(usesGeometryField);
  if (f.op === "not") return usesGeometryField(f.filter);
  return GEOMETRY_FIELDS.has(f.field);
}

/** Strips geometry-dependent branches from top-level AND filters for pre-geometry attribute pushdown. */
function attributePreFilters(filters: Filter[]): Filter[] {
  return filters.filter((f) => !usesGeometryField(f));
}

function countGeometryCoords(g: Geometry): number {
  switch (g.type) {
    case "Point":
      return 1;
    case "MultiPoint":
    case "LineString":
      return g.coordinates.length;
    case "MultiLineString":
    case "Polygon": {
      let n = 0;
      for (const r of g.coordinates) n += r.length;
      return n;
    }
    case "MultiPolygon": {
      let n = 0;
      for (const p of g.coordinates) for (const r of p) n += r.length;
      return n;
    }
    case "GeometryCollection": {
      let n = 0;
      for (const sub of g.geometries) n += countGeometryCoords(sub);
      return n;
    }
  }
}

/** Estimates retained JS heap footprint of a pinned Row (including tags and geometry arrays). */
function estimateRowBytes(row: Row): number {
  let bytes = 384 + (row.name.length + row.id.length) * 2;
  for (const [k, v] of Object.entries(row.tags))
    bytes += 48 + (k.length + v.length) * 2;
  if (row.address) bytes += 256;
  if (row.aliases)
    for (const a of row.aliases) bytes += 32 + a.length * 2;
  if (row.context) bytes += 32 + row.context.length * 2;
  if (row.geometry) bytes += 96 + countGeometryCoords(row.geometry) * 48;
  return bytes;
}

/**
 * Strict weak ordering across heterogeneous field values:
 * - null/undefined always sort last regardless of direction
 * - bucket 0: numeric values (numbers and numeric OSM tag strings) ordered numerically
 * - bucket 1: booleans
 * - bucket 2: non-numeric strings ordered lexicographically
 */
function compareSortValues(a: unknown, b: unknown, dir: 1 | -1): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;

  const an = parseNumeric(a);
  const bn = parseNumeric(b);
  const bucketA = an !== null ? 0 : typeof a === "boolean" ? 1 : 2;
  const bucketB = bn !== null ? 0 : typeof b === "boolean" ? 1 : 2;
  if (bucketA !== bucketB) return (bucketA - bucketB) * dir;
  if (bucketA === 0) return (an! - bn!) * dir;
  if (bucketA === 1) return (Number(a) - Number(b)) * dir;
  return fastCompare(String(a), String(b)) * dir;
}

/** O(N log k) binary max-heap top-K selection when sorting with a small limit+offset. */
function selectTopK(
  indexes: number[],
  k: number,
  cmp: (a: number, b: number) => number,
): number[] {
  if (k <= 0) return [];
  if (k >= indexes.length) {
    const copy = indexes.slice();
    copy.sort(cmp);
    return copy;
  }
  // Max-heap by cmp (root is the worst of the current top-k)
  const heap: number[] = [];
  const siftUp = (idx: number) => {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (cmp(heap[idx]!, heap[parent]!) > 0) {
        const tmp = heap[idx]!;
        heap[idx] = heap[parent]!;
        heap[parent] = tmp;
        idx = parent;
      } else break;
    }
  };
  const siftDown = (idx: number) => {
    const n = heap.length;
    while (true) {
      let largest = idx;
      const left = idx * 2 + 1,
        right = left + 1;
      if (left < n && cmp(heap[left]!, heap[largest]!) > 0) largest = left;
      if (right < n && cmp(heap[right]!, heap[largest]!) > 0) largest = right;
      if (largest === idx) break;
      const tmp = heap[idx]!;
      heap[idx] = heap[largest]!;
      heap[largest] = tmp;
      idx = largest;
    }
  };
  for (let i = 0; i < indexes.length; i++) {
    const item = indexes[i]!;
    if (heap.length < k) {
      heap.push(item);
      siftUp(heap.length - 1);
    } else if (cmp(item, heap[0]!) < 0) {
      heap[0] = item;
      siftDown(0);
    }
  }
  heap.sort(cmp);
  return heap;
}

function rowGeometry(row: Row): Geometry | undefined {
  return (
    row.geometry ??
    (row.family === "locations" && row.coordinates
      ? { type: "Point", coordinates: row.coordinates }
      : undefined)
  );
}

function ensureSpatialIndex(w: Workspace) {
  if (w.spatialTree && w.rowBounds) return;
  const rowBounds: Array<Bounds | null> = new Array(w.rows.length);
  const entries: Array<{ box: Bounds; index: number }> = [];
  for (let i = 0; i < w.rows.length; i++) {
    const g = rowGeometry(w.rows[i]!);
    if (!g) {
      rowBounds[i] = null;
      continue;
    }
    const b =
      g.type === "Point"
        ? ([
            g.coordinates[0]!,
            g.coordinates[1]!,
            g.coordinates[0]!,
            g.coordinates[1]!,
          ] as Bounds)
        : geometryBoundsOf(g);
    rowBounds[i] = b;
    entries.push({ box: b, index: i });
  }
  w.rowBounds = rowBounds;
  w.spatialTree = new BoxTree(entries);
}

const INDEXABLE_SCALAR_FIELDS = new Set([
  "id",
  "family",
  "name",
  "kind",
  "category",
  "heightSource",
  "geometryType",
  "geometryAvailable",
]);

function isIndexableField(f: string): boolean {
  return (
    INDEXABLE_SCALAR_FIELDS.has(f) ||
    f.startsWith("tags.") ||
    f.startsWith("address.")
  );
}

function getFieldIndex(
  w: Workspace,
  fieldName: string,
): Map<string | number | boolean, number[]> {
  if (fieldName === "id") return w.idIndex;
  if (fieldName === "family") return w.familyIndex;
  let idx = w.fieldIndexCache.get(fieldName);
  if (idx) return idx;
  idx = new Map();
  const getter = makeFieldGetter(fieldName);
  for (let i = 0; i < w.rows.length; i++) {
    const val = getter(w.rows[i]!);
    if (val === null || !isPrimitive(val)) continue;
    let bucket = idx.get(val);
    if (!bucket) {
      bucket = [];
      idx.set(val, bucket);
    }
    bucket.push(i);
  }
  w.fieldIndexCache.set(fieldName, idx);
  return idx;
}

const boxesOverlap = (a: Bounds, b: Bounds) =>
  a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

export const MAX_BOUNDED_SOURCES = 128;

/** Task-local, pinned data and opaque results. No network access occurs during query/result. */
export class AtlasWorkspace {
  private workspaces = new Map<string, Workspace>();
  private results = new Map<string, Result>();
  private preparing = false;
  private lifetime = new AbortController();
  bytesRead = 0;
  constructor(
    readonly readers: readonly AtlasReader[],
    readonly policy: "bounded" | "interactive" = "bounded",
  ) {
    if (
      !readers.length ||
      (this.policy === "bounded" && readers.length > MAX_BOUNDED_SOURCES) ||
      readers.some((r) => !r.index)
    )
      throw new WorkspaceError(
        "invalid_request",
        this.policy === "interactive"
          ? "Open at least one source first."
          : `Open 1–${MAX_BOUNDED_SOURCES} sources first.`,
      );
  }
  catalog() {
    return this.readers.map((r) => describeData(r.index.manifest, this.policy));
  }
  private sweep() {
    for (const [id, w] of this.workspaces)
      if (Date.now() >= w.expiresAt) this.release(id);
  }
  private workspace(id: string) {
    this.sweep();
    const w = this.workspaces.get(id);
    if (!w)
      throw new WorkspaceError(
        "expired_reference",
        "Workspace expired or was released; prepare it again.",
      );
    return w;
  }
  async prepare(
    input: Prepare,
    signal = new AbortController().signal,
    progress: (message: string) => void = () => {},
  ) {
    this.sweep();
    const controller = new AbortController();
    signal = AbortSignal.any([signal, this.lifetime.signal, controller.signal]);
    const p = structuredClone(input);
    const interactive = this.policy === "interactive";
    validateFilters(p.where ?? [], !interactive);
    const maxRead =
      p.maxReadBytes ?? (interactive ? INTERACTIVE_MAX_READ_BYTES : 32 * MiB);
    const maxMemory =
      p.maxMemoryBytes ??
      (interactive ? INTERACTIVE_MAX_MEMORY_BYTES : 64 * MiB);
    const maxAllowedMemory = interactive
      ? INTERACTIVE_MAX_MEMORY_BYTES
      : 64 * MiB;
    const maxAllowedRead = interactive ? INTERACTIVE_MAX_READ_BYTES : 64 * MiB;
    if (
      !boundsValid(p.bounds, interactive) ||
      (p.geometry !== undefined && typeof p.geometry !== "boolean") ||
      !Array.isArray(p.families) ||
      !p.families.length ||
      p.families.length > FAMILIES.length ||
      p.families.some((f) => !FAMILIES.includes(f)) ||
      !Number.isSafeInteger(maxRead) ||
      maxRead < 1 ||
      maxRead > maxAllowedRead ||
      !Number.isSafeInteger(maxMemory) ||
      maxMemory < 1 ||
      maxMemory > maxAllowedMemory
    )
      throw new WorkspaceError(
        "invalid_request",
        interactive
          ? `Choose valid geographic bounds, supported families, and safe memory budgets up to ${INTERACTIVE_MAX_MEMORY_BYTES} bytes.`
          : "Choose a box up to 0.25° across, supported families, and budgets of 1–67108864 bytes.",
      );
    if (this.preparing || (!interactive && this.workspaces.size >= 2))
      throw new WorkspaceError(
        "budget_exceeded",
        this.preparing
          ? "Another workspace is being prepared; wait for it to finish."
          : "Release a workspace before preparing another (two active workspaces maximum).",
      );
    const families = [...new Set(p.families)];
    if (
      p.required &&
      (!families.includes("locations") ||
        !Array.isArray(p.required) ||
        p.required.length > 2 ||
        p.required.some((r) => !["addresses", "poi-tags"].includes(r)))
    )
      throw new WorkspaceError(
        "invalid_request",
        "Semantic requirements apply to locations: addresses and poi-tags.",
      );
    const wasm = await ensureSpatialWasm();
    const eligible = (r: AtlasReader, family: Family) =>
      supports(r.index.manifest, family) &&
      (family !== "locations" ||
        (p.required ?? []).every((requirement) =>
          requirement === "addresses"
            ? r.index.manifest.semantics?.addresses === "osm-explicit"
            : r.index.manifest.semantics?.poiTags === true,
        ));
    const evaluateFamilies = (pool: readonly AtlasReader[]) =>
      families.map((family) => {
        const providers = pool.filter((r) => eligible(r, family));
        const anyInWorkspace = this.readers.some((r) => eligible(r, family));
        return {
          family,
          status: (!anyInWorkspace
            ? "unsupported_data"
            : !providers.length
              ? "outside_coverage"
              : covers(wasm, providers, p.bounds)
                ? "complete"
                : "outside_coverage") as
            | "complete"
            | "outside_coverage"
            | "unsupported_data",
        };
      });

    // Only readers that both provide at least one requested family AND intersect the requested bounds
    // participate in this workspace. Unrelated maps (e.g. geometry-only layers or distant regions)
    // must not block or poison revision compatibility.
    const relevant = this.readers.filter(
      (r) =>
        families.some((f) => eligible(r, f)) &&
        readerIntersects(wasm, r, p.bounds),
    );
    const groups = compatibleRevisionGroups(relevant);

    let selectedReaders: AtlasReader[] = [];
    let familyStatuses = evaluateFamilies(selectedReaders);

    if (groups.length === 1) {
      selectedReaders = groups[0]!;
      familyStatuses = evaluateFamilies(selectedReaders);
    } else if (groups.length > 1) {
      // Multiple incompatible source revisions intersect the requested bounds.
      // Respect caller source priority ("top source wins") when a single compatible group
      // completely covers the requested area and families; refuse to merge incompatible
      // partial chunks across a seam when no single revision group can serve the request.
      const evaluated = groups.map((group) => {
        const statuses = evaluateFamilies(group);
        const completeCount = statuses.filter(
          (s) => s.status === "complete",
        ).length;
        const supportedCount = families.filter((f) =>
          group.some((r) => eligible(r, f)),
        ).length;
        return {
          group,
          statuses,
          complete: completeCount === families.length,
          completeCount,
          supportedCount,
        };
      });
      const completeGroup = evaluated.find((e) => e.complete);
      if (completeGroup) {
        selectedReaders = completeGroup.group;
        familyStatuses = completeGroup.statuses;
      } else {
        const unionStatuses = evaluateFamilies(relevant);
        const unionGap = unionStatuses.find((f) => f.status !== "complete");
        if (!p.allowPartial) {
          if (!unionGap) {
            throw new WorkspaceError(
              "conflicting_data",
              "Composition requires a shared source revision or parent snapshot.",
              {
                coverage: {
                  status: "partial",
                  scope: "retained-source-data",
                  realWorldCompleteness: "unknown",
                  requested: p.bounds,
                  requirements: p.required ?? [],
                  selection: p.where ?? [],
                  families: unionStatuses,
                },
              },
            );
          }
          // Fall through with unionStatuses so missing families / outside coverage report accurately.
          familyStatuses = unionStatuses;
        } else {
          // Best single compatible revision group (highest complete/supported count, then priority order).
          evaluated.sort(
            (a, b) =>
              b.completeCount - a.completeCount ||
              b.supportedCount - a.supportedCount,
          );
          selectedReaders = evaluated[0]!.group;
          familyStatuses = evaluated[0]!.statuses;
        }
      }
    }

    const selectedSet = new Set(selectedReaders);
    const omittedSources = this.readers
      .filter((r) => !selectedSet.has(r))
      .map((r) => r.index.manifest.snapshot);
    const coverage: Coverage = {
      status: "complete",
      scope: "retained-source-data",
      realWorldCompleteness: "unknown",
      requested: p.bounds,
      requirements: p.required ?? [],
      selection: p.where ?? [],
      families: familyStatuses,
      ...(omittedSources.length ? { omittedSources } : {}),
    };
    const gap = coverage.families.find((f) => f.status !== "complete");
    if (gap) {
      coverage.status = "partial";
      if (!p.allowPartial)
        throw new WorkspaceError(
          gap.status as "unsupported_data" | "outside_coverage",
          "Requested coverage is unavailable; add a source or explicitly allow a partial workspace.",
          { coverage },
        );
    }

    // Hoist filter compilation once for the entire prepare pass
    const fullFilter = compileFilters(p.where ?? []);
    const attrPreFilter = compileFilters(attributePreFilters(p.where ?? []));
    const multiReader = selectedReaders.length > 1;

    this.preparing = true;
    let readBytes = 0,
      retainedBytes = 0;
    const rows = new Map<string, Row>();
    const active: AtlasReader[] = [];
    const started = performance.now();
    let phase = "Planning requested data",
      completed = 0,
      total = 0,
      scanned = 0,
      phaseStart = started;
    const report = () => {
      const seconds = (performance.now() - started) / 1000;
      const elapsed = (performance.now() - phaseStart) / 1000;
      const eta =
        completed >= 8 && elapsed >= 1 && completed < total
          ? ` · ~${Math.ceil((elapsed * (total - completed)) / completed)}s remaining in this pass`
          : "";
      progress(
        `${phase} · ${completed.toLocaleString()}/${total.toLocaleString()} cells · ${scanned.toLocaleString()} checked · ${rows.size.toLocaleString()} retained · ${(readBytes / MiB).toFixed(2)} MiB read · ${Math.floor(seconds)}s elapsed${eta}`,
      );
    };
    const heartbeat = setInterval(report, 750);
    try {
      report();
      for (const base of selectedReaders) {
        signal.throwIfAborted();
        const m = base.index.manifest;
        const reader = base.fork(
          {
            purposes: ["features", "search", "labels"],
            cacheBudgets: {
              map: 0,
              routing: 0,
              labels: 0,
              semantic: 8 * MiB,
              directory: 0,
            },
            directoryBudget: MiB,
            beforeBlock: (b: Block) => {
              signal.throwIfAborted();
              // Account for retained working set + transient decode buffer of the next block,
              // NOT cumulatively charging discarded/filtered-out blocks across the whole scan.
              const nextBlockEstimate = (b.rawLength ?? b.length) * 5;
              if (retainedBytes + nextBlockEstimate > maxMemory)
                throw new WorkspaceError(
                  "budget_exceeded",
                  "Data exceeds the workspace memory estimate; choose a smaller area or fewer families.",
                  {
                    memoryEstimateBytes: retainedBytes,
                    nextBlockEstimateBytes: nextBlockEstimate,
                    maxMemoryBytes: maxMemory,
                  },
                );
            },
          },
          {
            read: async (start, end, abort) => {
              signal.throwIfAborted();
              if (p.cacheOnly)
                throw new WorkspaceError(
                  "missing_blocks",
                  "Workspace needs uncached data; allow fetching or choose cached coverage.",
                );
              if (readBytes + end - start > maxRead)
                throw new WorkspaceError(
                  "budget_exceeded",
                  "Workspace read budget exceeded; narrow the area or increase the budget.",
                  {
                    readBytes,
                    nextReadBytes: end - start,
                    maxReadBytes: maxRead,
                  },
                );
              readBytes += end - start;
              this.bytesRead += end - start;
              return base.source.read(
                start,
                end,
                AbortSignal.any([signal, ...(abort ? [abort] : [])]),
              );
            },
          },
        );
        reader.offline = p.cacheOnly === true || base.offline;
        active.push(reader);

        const rowSignature = async (r: Row) => {
          // Lazily compute geometryHash only during cross-archive overlap verification
          if (r.geometry && !r.geometryHash) {
            r.geometryHash = await geometryHash(r.geometry);
          }
          return canonical({
            ...r,
            geometry: r.geometryHash ? undefined : r.geometry,
            context: undefined,
            aliases: undefined,
          });
        };

        const add = async (row: Row) => {
          if (!fullFilter(row)) return;
          const key = `${row.family}:${row.id}`,
            previous = rows.get(key);
          if (previous) {
            if ((await rowSignature(previous)) !== (await rowSignature(row)))
              throw new WorkspaceError(
                "conflicting_data",
                "Overlapping sources disagree on an object; use compatible snapshots.",
                { id: row.id, family: row.family },
              );
            return;
          }
          if (!interactive && rows.size >= 100000)
            throw new WorkspaceError(
              "budget_exceeded",
              "Workspace exceeds 100,000 records; choose a smaller area.",
            );
          const rowBytes = estimateRowBytes(row);
          if (retainedBytes + rowBytes > maxMemory)
            throw new WorkspaceError(
              "budget_exceeded",
              "Data exceeds the workspace memory estimate; choose a smaller area or fewer families.",
              {
                memoryEstimateBytes: retainedBytes,
                nextRowEstimateBytes: rowBytes,
                maxMemoryBytes: maxMemory,
              },
            );
          retainedBytes += rowBytes;
          rows.set(key, row);
        };

        for (const family of families) {
          if (!eligible(base, family)) continue;
          if (family === "boundaries" || family === "objects") {
            phase = `Reading ${family === "objects" ? "source objects" : "administrative areas"} in ${m.name}`;
            const toRow = (f: any): Row => {
              const tags = f.properties.tags,
                h =
                  tags.building || tags["building:part"]
                    ? buildingHeight(tags)
                    : undefined;
              return {
                id: f.id,
                family,
                name: f.properties.name,
                kind: family,
                category: family,
                tags,
                heightMeters: h && h.height >= 0 ? h.height : null,
                heightSource:
                  h && (h.source & 3) === 1
                    ? "tagged"
                    : h && (h.source & 3) === 2
                      ? "levels-estimate"
                      : "unknown",
                geometry: f.geometry,
              };
            };
            const selectedTag = p.where?.find(
              (f): f is FilterLeaf =>
                !isFilterGroup(f) &&
                f.field.startsWith("tags.") &&
                ((f.op === "eq" && typeof f.value === "string") ||
                  (f.op === "exists" && f.value === true)),
            );
            const read =
              family === "objects"
                ? (...args: Parameters<typeof readBoundaries>) =>
                    readObjects(
                      ...args,
                      selectedTag
                        ? {
                            tag: {
                              key: selectedTag.field.slice(5),
                              ...(selectedTag.op === "eq"
                                ? { value: String(selectedTag.value) }
                                : {}),
                            },
                          }
                        : {},
                    )
                : readBoundaries;
            for await (const f of read(
              reader,
              p.bounds,
              p.geometry !== false,
              signal,
              (f) => attrPreFilter(toRow(f)),
              progress,
            )) {
              scanned++;
              await add(toRow(f));
            }
            continue;
          }
          const n =
            2 ** (family === "locations" ? STREET_ZOOM : m.featureZoom!);
          const nw = project(p.bounds[0], p.bounds[3]),
            se = project(p.bounds[2], p.bounds[1]);
          phase = `Planning ${family} in ${m.name}`;
          completed = total = 0;
          report();
          let keys: string[];
          if (family === "locations") {
            const root = JSON.parse(
              new TextDecoder().decode(await reader.block("search/locations")),
            );
            const candidates =
              root.schema === "locations-paged-v1"
                ? await cityCandidateCells(reader, p.bounds, p.where ?? [])
                : undefined;
            keys =
              candidates ??
              (root.schema === "locations-paged-v1"
                ? (
                    await reader.spatial(
                      "search/locations-data",
                      STREET_ZOOM,
                      Math.floor(nw[0] * n),
                      Math.floor(se[0] * n),
                      Math.floor(nw[1] * n),
                      Math.floor(se[1] * n),
                    )
                  ).map((b) => b.key)
                : ["search/locations"]);
          } else
            keys = (
              await reader.spatial(
                `features/${family}`,
                m.featureZoom!,
                Math.floor(nw[0] * n),
                Math.floor(se[0] * n),
                Math.floor(nw[1] * n),
                Math.floor(se[1] * n),
              )
            ).map((b) => b.key);
          total = keys.length;
          phaseStart = performance.now();
          phase = `Reading ${family} in ${m.name}`;
          report();
          const consume = async (key: string) => {
            signal.throwIfAborted();
            if (family === "locations") {
              for await (const bytes of readSearchCell(
                reader,
                key,
                "locations",
                p.bounds,
                signal,
              ))
                for (const r of decodeLocations(bytes)) {
                  scanned++;
                  const [x, y] = r.coordinates;
                  if (
                    x < p.bounds[0] ||
                    x > p.bounds[2] ||
                    y < p.bounds[1] ||
                    y > p.bounds[3]
                  )
                    continue;
                  await add({
                    ...r,
                    family,
                    tags: r.tags ?? {},
                    heightMeters: null,
                    heightSource: "unknown",
                  });
                }
            } else
              for await (const f of readFeatureCell(
                reader,
                key,
                p.bounds,
                p.geometry !== false,
                signal,
                undefined,
                undefined,
                (f) => {
                  scanned++;
                  const h = buildingHeight(f.properties.tags);
                  return attrPreFilter({
                    id: f.id,
                    family,
                    name: f.properties.name,
                    kind: family,
                    category: family,
                    tags: f.properties.tags,
                    heightMeters:
                      family === "buildings" && h.height >= 0 ? h.height : null,
                    heightSource:
                      family !== "buildings" || (h.source & 3) === 0
                        ? "unknown"
                        : (h.source & 3) === 1
                          ? "tagged"
                          : "levels-estimate",
                  });
                },
                // Only compute legacy attribute-only geometryHash when composing multiple archives
                multiReader && p.geometry === false,
              )) {
                if (f.properties.kind !== family) continue;
                const h = buildingHeight(f.properties.tags);
                await add({
                  id: f.id,
                  family,
                  name: f.properties.name,
                  kind: family,
                  category: family,
                  tags: f.properties.tags,
                  geometry: f.geometry,
                  geometryHash: f.geometryHash,
                  heightMeters:
                    family === "buildings" && h.height >= 0 ? h.height : null,
                  heightSource:
                    family !== "buildings" || (h.source & 3) === 0
                      ? "unknown"
                      : (h.source & 3) === 1
                        ? "tagged"
                        : "levels-estimate",
                });
              }
            completed++;
          };
          let next = 0;
          const workers = Array.from(
            { length: Math.min(8, keys.length) },
            async () => {
              try {
                while (next < keys.length) {
                  signal.throwIfAborted();
                  await consume(keys[next++]!);
                  if (completed % 32 === 0)
                    await new Promise((r) => setTimeout(r, 0));
                }
              } catch (error) {
                controller.abort(error);
                throw error;
              }
            },
          );
          const outcomes = await Promise.allSettled(workers);
          const failed = outcomes.find(
            (v): v is PromiseRejectedResult => v.status === "rejected",
          );
          if (failed) throw controller.signal.reason ?? failed.reason;
          report();
        }
      }
      signal.throwIfAborted();
      phase = "Finalizing cached workspace";
      report();

      // Fast lexicographic sort instead of ICU localeCompare
      const sortedRows = [...rows.values()].sort(
        (a, b) => fastCompare(a.family, b.family) || fastCompare(a.id, b.id),
      );
      // Build O(1) ID and family secondary indexes
      const idIndex = new Map<string, number[]>();
      const familyIndex = new Map<Family, number[]>();
      for (let i = 0; i < sortedRows.length; i++) {
        const r = sortedRows[i]!;
        let idBucket = idIndex.get(r.id);
        if (!idBucket) {
          idBucket = [];
          idIndex.set(r.id, idBucket);
        }
        idBucket.push(i);
        let famBucket = familyIndex.get(r.family);
        if (!famBucket) {
          famBucket = [];
          familyIndex.set(r.family, famBucket);
        }
        famBucket.push(i);
      }

      const w: Workspace = {
        id: crypto.randomUUID(),
        expiresAt: interactive ? Number.MAX_SAFE_INTEGER : Date.now() + TTL,
        rows: sortedRows,
        idIndex,
        familyIndex,
        fieldIndexCache: new Map(),
        coverage,
        snapshots: selectedReaders.map((r) => r.index.manifest.snapshot),
        memoryEstimateBytes: retainedBytes,
        readBytes,
      };
      this.workspaces.set(w.id, w);
      phase = "Workspace ready";
      report();
      return structuredClone({
        workspace: w.id,
        expiresAt: w.expiresAt,
        records: w.rows.length,
        coverage,
        snapshots: w.snapshots,
        readBytes,
        memoryEstimateBytes: retainedBytes,
        pinned: true,
      });
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Not cached:"))
        throw new WorkspaceError("missing_blocks", e.message, {
          cacheOnly: true,
        });
      throw e;
    } finally {
      clearInterval(heartbeat);
      this.preparing = false;
      for (const r of active) r.dispose();
    }
  }

  /** Local-only full snapshot for code execution; never returned by workspace_result. */
  snapshot(ref: string) {
    const first = this.result(ref, 0, 1, ["id"]);
    const result = this.results.get(ref)!;
    const w = this.workspace(result.workspace);
    return {
      rows: structuredClone(result.indexes.map((i) => w.rows[i]!)),
      meta: {
        result: ref,
        coverage: first.coverage,
        snapshots: first.snapshots,
        expiresAt: first.expiresAt,
      },
    };
  }

  query(input: Query) {
    const start = performance.now(),
      w = this.workspace(input.workspace);
    const bounded = this.policy === "bounded";
    if (
      bounded &&
      ((input.text?.length ?? 0) > 120 ||
        (input.ids?.length ?? 0) > 500 ||
        (input.where?.length ?? 0) > 20)
    )
      throw new WorkspaceError(
        "invalid_request",
        "Query limits: 120 text characters, 500 IDs, 20 filters.",
      );
    const where = input.where ?? [];
    validateFilters(where, bounded);

    // Validate optional sort, limit, offset
    const sortSpecs: SortSpec[] = input.sort
      ? Array.isArray(input.sort)
        ? input.sort
        : [input.sort]
      : [];
    for (const s of sortSpecs) {
      if (
        !s ||
        !fieldValid(s.field) ||
        ["geometry", "tags", "address"].includes(s.field) ||
        (s.direction !== undefined &&
          s.direction !== "asc" &&
          s.direction !== "desc")
      )
        throw new WorkspaceError("invalid_request", "Invalid sort specification.");
    }
    if (
      input.offset !== undefined &&
      (!Number.isSafeInteger(input.offset) || input.offset < 0)
    )
      throw new WorkspaceError("invalid_request", "Invalid query offset.");
    if (
      input.limit !== undefined &&
      (!Number.isSafeInteger(input.limit) || input.limit < 1)
    )
      throw new WorkspaceError("invalid_request", "Invalid query limit.");

    const parent = input.from ? this.results.get(input.from) : undefined;
    if (input.from && (!parent || parent.workspace !== w.id))
      throw new WorkspaceError(
        "expired_reference",
        "Result is absent or belongs to another workspace.",
      );
    if (bounded && this.results.size >= 64)
      throw new WorkspaceError(
        "budget_exceeded",
        "Release a workspace to free result handles (64 maximum).",
      );

    const hasText = Boolean(input.text && input.text.trim().length > 0);
    const tokens = hasText ? normalize(input.text!).split(" ").filter(Boolean) : [];
    const hasTokens = tokens.length > 0;
    const idsSet = input.ids ? new Set(input.ids) : undefined;
    const compiledWhere = compileFilters(where);

    // Select tightest candidate index set using secondary indexes (avoid full scans!)
    let candidates: number[] | null = null;
    if (parent) {
      candidates = parent.indexes;
    } else if (idsSet) {
      const hitSet = new Set<number>();
      for (const id of idsSet) {
        const bucket = w.idIndex.get(id);
        if (bucket) for (const idx of bucket) hitSet.add(idx);
      }
      candidates = [...hitSet].sort((a, b) => a - b);
    } else {
      // Check top-level eq / in leaf filters on indexable scalar fields
      let bestList: number[] | null = null;
      for (const f of where) {
        if (isFilterGroup(f) || !isIndexableField(f.field)) continue;
        if (f.op === "eq" && isPrimitive(f.value)) {
          const list = getFieldIndex(w, f.field).get(f.value) ?? [];
          if (!bestList || list.length < bestList.length) bestList = list;
        } else if (f.op === "in" && Array.isArray(f.value)) {
          const idx = getFieldIndex(w, f.field);
          const union = new Set<number>();
          for (const val of f.value) {
            const b = idx.get(val);
            if (b) for (const rowIdx of b) union.add(rowIdx);
          }
          const list = [...union].sort((a, b) => a - b);
          if (!bestList || list.length < bestList.length) bestList = list;
        }
      }
      candidates = bestList;
    }

    let indexes: number[] = [];
    const checkRow = (i: number) => {
      const r = w.rows[i]!;
      if (idsSet && !idsSet.has(r.id)) return;
      if (hasTokens) {
        const text = normalize(
          [r.name, ...(r.aliases ?? []), r.context ?? ""].join(" "),
        );
        for (let t = 0; t < tokens.length; t++) {
          if (!text.includes(tokens[t]!)) return;
        }
      }
      if (!compiledWhere(r)) return;
      indexes.push(i);
    };

    if (candidates !== null) {
      for (let k = 0; k < candidates.length; k++) checkRow(candidates[k]!);
    } else {
      for (let i = 0; i < w.rows.length; i++) checkRow(i);
    }

    const totalMatched = indexes.length;
    const offset = input.offset ?? 0;
    const limit = input.limit;

    if (sortSpecs.length) {
      const getters = sortSpecs.map((s) => ({
        get: makeFieldGetter(s.field),
        dir: (s.direction === "desc" ? -1 : 1) as 1 | -1,
      }));
      const cmp = (ai: number, bi: number) => {
        const ra = w.rows[ai]!,
          rb = w.rows[bi]!;
        for (let k = 0; k < getters.length; k++) {
          const g = getters[k]!;
          const d = compareSortValues(g.get(ra), g.get(rb), g.dir);
          if (d !== 0) return d;
        }
        return ai - bi;
      };
      if (limit !== undefined && offset + limit < indexes.length / 4) {
        indexes = selectTopK(indexes, offset + limit, cmp).slice(
          offset,
          offset + limit,
        );
      } else {
        indexes.sort(cmp);
        if (offset > 0 || limit !== undefined)
          indexes = indexes.slice(
            offset,
            limit !== undefined ? offset + limit : undefined,
          );
      }
    } else if (offset > 0 || limit !== undefined) {
      indexes = indexes.slice(
        offset,
        limit !== undefined ? offset + limit : undefined,
      );
    }

    const resultBytes = [...this.results.values()].reduce(
      (n, r) => n + r.indexes.length * 8,
      indexes.length * 8,
    );
    if (bounded && resultBytes > 8 * MiB)
      throw new WorkspaceError(
        "budget_exceeded",
        "Result references exceed 8 MiB; release a workspace.",
      );
    const result = crypto.randomUUID();
    this.results.set(result, {
      workspace: w.id,
      indexes,
      sorted: sortSpecs.length > 0 || Boolean(parent?.sorted),
    });
    return {
      result,
      workspace: w.id,
      count: indexes.length,
      totalMatched,
      coverage: structuredClone(w.coverage),
      snapshots: [...w.snapshots],
      expiresAt: w.expiresAt,
      computeMs: performance.now() - start,
      sourceBytes: 0,
      preview: this.result(result, 0, 5).rows,
    };
  }

  result(
    ref: string,
    offset = 0,
    limit = 20,
    projection = [
      "id",
      "family",
      "name",
      "kind",
      "coordinates",
      "heightMeters",
    ],
  ) {
    this.sweep();
    const result = this.results.get(ref);
    if (!result)
      throw new WorkspaceError(
        "expired_reference",
        "Result expired, was released or is unknown.",
      );
    const w = this.workspace(result.workspace);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      (this.policy === "bounded" && limit > 100) ||
      projection.length < 1 ||
      (this.policy === "bounded" && projection.length > 30) ||
      projection.some((f) => !fieldValid(f))
    )
      throw new WorkspaceError(
        "invalid_request",
        "Use a nonnegative offset, 1–100 rows and 1–30 known fields.",
      );
    const getters = projection.map((f) => [f, makeFieldGetter(f)] as const);
    const slice = result.indexes.slice(offset, offset + limit);
    const rows = slice.map((i) => {
      const r = w.rows[i]!;
      const obj: Record<string, unknown> = {};
      for (const [name, get] of getters) obj[name] = get(r);
      return obj;
    });
    if (
      this.policy === "bounded" &&
      new TextEncoder().encode(JSON.stringify(rows)).length > 256 * 1024
    )
      throw new WorkspaceError(
        "budget_exceeded",
        "Result page exceeds 256 KiB; request fewer rows or omit geometry/tags.",
      );
    return {
      result: ref,
      count: result.indexes.length,
      rows: structuredClone(rows),
      nextOffset:
        offset + rows.length < result.indexes.length
          ? offset + rows.length
          : null,
      coverage: structuredClone(w.coverage),
      snapshots: [...w.snapshots],
      expiresAt: w.expiresAt,
    };
  }

  /** Deterministic statistics, per-group aggregations, or indexed spatial filtering of pinned rows; no reads. */
  analyze(input: {
    result: string;
    operation: "count" | "stats" | "group" | "within";
    field?: string;
    aggregateField?: string;
    aggregations?: Array<"sum" | "mean" | "min" | "max">;
    region?: Feature<Polygon | MultiPolygon>;
    signal?: AbortSignal;
  }) {
    this.sweep();
    const source = this.results.get(input.result);
    if (!source)
      throw new WorkspaceError(
        "expired_reference",
        "Result is unknown or expired.",
      );
    const w = this.workspace(source.workspace),
      started = performance.now();
    const evidence = {
      result: input.result,
      count: source.indexes.length,
      coverage: structuredClone(w.coverage),
      snapshots: [...w.snapshots],
      expiresAt: w.expiresAt,
      sourceBytes: 0,
    };
    if (input.operation === "count") return evidence;

    if (input.operation === "within") {
      input.signal?.throwIfAborted();
      if (
        !input.region ||
        !["Polygon", "MultiPolygon"].includes(input.region.geometry.type)
      )
        throw new WorkspaceError(
          "invalid_request",
          "Spatial filter requires a polygon result.",
        );
      // Verify every row in source has geometry (exact contract check)
      for (let k = 0; k < source.indexes.length; k++) {
        if ((k & 1023) === 0) input.signal?.throwIfAborted();
        if (!rowGeometry(w.rows[source.indexes[k]!]!))
          throw new WorkspaceError(
            "unsupported_data",
            "Prepare with geometry:true for spatial filtering.",
          );
      }

      const regionBounds = boundsOf(input.region);
      ensureSpatialIndex(w);
      const rowBounds = w.rowBounds!;

      // Use spatial index when source covers a large portion of workspace, preserving source sort order
      let bboxCandidates: number[];
      if (source.indexes.length === w.rows.length) {
        if (source.sorted) {
          const hits = new Set(w.spatialTree!.search(regionBounds));
          bboxCandidates = source.indexes.filter((idx) => hits.has(idx));
        } else {
          bboxCandidates = w.spatialTree!.search(regionBounds).sort((a, b) => a - b);
        }
      } else if (source.indexes.length > 256 && source.indexes.length > w.rows.length * 0.25) {
        if (source.sorted) {
          const hits = new Set(w.spatialTree!.search(regionBounds));
          bboxCandidates = source.indexes.filter((idx) => hits.has(idx));
        } else {
          const allowed = new Set(source.indexes);
          bboxCandidates = w.spatialTree!
            .search(regionBounds)
            .filter((idx) => allowed.has(idx))
            .sort((a, b) => a - b);
        }
      } else {
        bboxCandidates = [];
        for (let k = 0; k < source.indexes.length; k++) {
          if ((k & 1023) === 0) input.signal?.throwIfAborted();
          const idx = source.indexes[k]!;
          const b = rowBounds[idx];
          if (b && boxesOverlap(b, regionBounds)) bboxCandidates.push(idx);
        }
      }

      input.signal?.throwIfAborted();
      const wasm = getSpatialWasmSync();
      let indexes: number[] = [];
      if (bboxCandidates.length) {
        const regionJson = JSON.stringify(input.region.geometry);
        if (wasm) {
          // Batch Rust/WASM intersection check in chunks for AbortSignal responsiveness
          const CHUNK = 4096;
          for (let start = 0; start < bboxCandidates.length; start += CHUNK) {
            input.signal?.throwIfAborted();
            const chunk = bboxCandidates.slice(start, start + CHUNK);
            const geomsJson = JSON.stringify(
              chunk.map((idx) => rowGeometry(w.rows[idx]!)!),
            );
            const idsJson = JSON.stringify(chunk.map((_, i) => String(i)));
            const idx = new wasm.WasmSpatialIndex(geomsJson, idsJson);
            try {
              const hits = idx.query_intersecting(regionJson);
              for (let h = 0; h < hits.length; h++) {
                indexes.push(chunk[hits[h]!]!);
              }
            } finally {
              idx.free();
            }
          }
        } else {
          throw new WorkspaceError(
            "unsupported_data",
            "Spatial WASM kernel not initialized; prepare workspace first.",
          );
        }
      }

      const bytes = [...this.results.values()].reduce(
        (n, r) => n + r.indexes.length * 8,
        indexes.length * 8,
      );
      if (
        this.policy === "bounded" &&
        (this.results.size >= 64 || bytes > 8 * MiB)
      )
        throw new WorkspaceError(
          "budget_exceeded",
          "Result budget reached; release a workspace.",
        );
      const result = crypto.randomUUID();
      this.results.set(result, {
        workspace: w.id,
        indexes,
        sorted: source.sorted,
      });
      return {
        ...evidence,
        result,
        workspace: w.id,
        count: indexes.length,
        method: "geometry-intersects; locations use retained anchors",
        computeMs: performance.now() - started,
        preview: this.result(result, 0, 5).rows,
      };
    }

    if (
      !input.field ||
      !fieldValid(input.field) ||
      ["geometry", "tags", "address"].includes(input.field)
    )
      throw new WorkspaceError("invalid_request", "Choose a scalar field.");
    const getField = makeFieldGetter(input.field);

    if (input.operation === "stats") {
      let known = 0,
        unknown = 0,
        min = Infinity,
        max = -Infinity,
        sum = 0;
      for (let k = 0; k < source.indexes.length; k++) {
        const n = parseNumeric(getField(w.rows[source.indexes[k]!]!));
        if (n === null) {
          unknown++;
          continue;
        }
        known++;
        sum += n;
        if (n < min) min = n;
        if (n > max) max = n;
      }
      return {
        ...evidence,
        field: input.field,
        known,
        unknown,
        min: known ? min : null,
        max: known ? max : null,
        sum: known ? sum : null,
        mean: known ? sum / known : null,
        units: input.field === "heightMeters" ? "metres" : "field units",
        computeMs: performance.now() - started,
      };
    }

    if (input.operation !== "group")
      throw new WorkspaceError(
        "invalid_request",
        "Unknown analysis operation.",
      );

    let getAggField: ((row: Row) => unknown) | undefined;
    if (input.aggregateField !== undefined) {
      if (
        !fieldValid(input.aggregateField) ||
        ["geometry", "tags", "address"].includes(input.aggregateField)
      )
        throw new WorkspaceError(
          "invalid_request",
          "Choose a scalar aggregateField.",
        );
      getAggField = makeFieldGetter(input.aggregateField);
    }
    const aggSet = input.aggregations
      ? new Set(input.aggregations)
      : new Set<"sum" | "mean" | "min" | "max">(["sum", "mean", "min", "max"]);

    interface GroupAcc {
      value: unknown;
      count: number;
      known: number;
      unknown: number;
      sum: number;
      min: number;
      max: number;
    }
    const groups = new Map<string, GroupAcc>();
    let unknownCount = 0;
    for (let k = 0; k < source.indexes.length; k++) {
      const row = w.rows[source.indexes[k]!]!;
      const value = getField(row);
      if (
        value !== null &&
        !["string", "number", "boolean"].includes(typeof value)
      )
        throw new WorkspaceError(
          "invalid_request",
          "Grouping requires a scalar field.",
        );
      if (value === null) unknownCount++;
      const key =
        value === null ? "null" : `${typeof value}:${String(value)}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          value,
          count: 0,
          known: 0,
          unknown: 0,
          sum: 0,
          min: Infinity,
          max: -Infinity,
        };
        groups.set(key, group);
        if (this.policy === "bounded" && groups.size > 1000)
          throw new WorkspaceError(
            "budget_exceeded",
            "Too many distinct groups; choose another field.",
          );
      }
      group.count++;
      if (getAggField) {
        const n = parseNumeric(getAggField(row));
        if (n === null) {
          group.unknown++;
        } else {
          group.known++;
          group.sum += n;
          if (n < group.min) group.min = n;
          if (n > group.max) group.max = n;
        }
      }
    }

    const sortedGroups = [...groups.values()]
      .sort((a, b) => b.count - a.count)
      .map((g) => {
        if (!getAggField) return { value: g.value, count: g.count };
        const out: Record<string, unknown> = {
          value: g.value,
          count: g.count,
          known: g.known,
          unknown: g.unknown,
        };
        if (aggSet.has("sum")) out.sum = g.known ? g.sum : null;
        if (aggSet.has("mean")) out.mean = g.known ? g.sum / g.known : null;
        if (aggSet.has("min")) out.min = g.known ? g.min : null;
        if (aggSet.has("max")) out.max = g.known ? g.max : null;
        return out;
      });

    return {
      ...evidence,
      field: input.field,
      ...(input.aggregateField ? { aggregateField: input.aggregateField } : {}),
      groups: sortedGroups,
      unknown: unknownCount,
      computeMs: performance.now() - started,
    };
  }

  release(id: string) {
    const released = this.workspaces.delete(id);
    for (const [ref, result] of this.results)
      if (result.workspace === id) this.results.delete(ref);
    return { released };
  }
  clear() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.workspaces.clear();
    this.results.clear();
  }
}
