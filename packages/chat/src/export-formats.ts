import type { Feature, FeatureCollection, Geometry, Position } from "geojson";

export type ExportFormat = "geojson" | "csv" | "gpx";

export interface ExportPayload {
  filename: string;
  mimeType: string;
  format: ExportFormat;
  content: string;
  bytes: number;
  featureCount: number;
}

const FORMAT_META: Record<ExportFormat, { ext: string; mimeType: string }> = {
  geojson: { ext: "geojson", mimeType: "application/geo+json" },
  csv: { ext: "csv", mimeType: "text/csv;charset=utf-8" },
  gpx: { ext: "gpx", mimeType: "application/gpx+xml" },
};

const RESERVED_CSV_COLUMNS = new Set([
  "id",
  "name",
  "geometry_type",
  "longitude",
  "latitude",
]);

const GPX_META_SKIP_KEYS = new Set([
  "id",
  "name",
  "title",
  "label",
  "description",
  "desc",
  "note",
  "summary",
  "category",
  "kind",
  "type",
  "elevation",
  "ele",
  "geometryType",
  "geometry_type",
  "tags.name",
  "tags.ele",
  "tags.description",
  "tags.note",
]);

const MAX_SLUG_LENGTH = 80;
const MAX_FLATTEN_DEPTH = 5;

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFinitePosition(pos: unknown): pos is Position {
  return (
    Array.isArray(pos) &&
    pos.length >= 2 &&
    typeof pos[0] === "number" &&
    typeof pos[1] === "number" &&
    Number.isFinite(pos[0]) &&
    Number.isFinite(pos[1])
  );
}

function roundCoord(value: number): number {
  return Number(value.toFixed(7));
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sanitize an arbitrary title into a portable ASCII lowercase hyphenated filename
 * with the appropriate extension, falling back to `atlas-export.<ext>`.
 */
export function sanitizeExportFilename(
  title: string | undefined,
  format: ExportFormat,
): string {
  const { ext } = FORMAT_META[format];
  if (!title || !title.trim()) return `atlas-export.${ext}`;

  const strippedExt = title.trim().replace(new RegExp(`\\.${ext}$`, "i"), "");

  const ascii = strippedExt
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/œ/g, "oe")
    .replace(/ø/g, "o")
    .replace(/ł/g, "l")
    .replace(/đ/g, "d")
    .replace(/ð/g, "d")
    .replace(/þ/g, "th")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");

  const slug = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  return `${slug || "atlas-export"}.${ext}`;
}

function featureProps(feature: Feature): Record<string, unknown> {
  return isPlainObject(feature.properties) ? feature.properties : {};
}

function featureId(feature: Feature, props: Record<string, unknown>): string {
  if (feature.id !== undefined && feature.id !== null) {
    return String(feature.id);
  }
  if (typeof props.id === "string" || typeof props.id === "number") {
    return String(props.id);
  }
  return "";
}

function featureName(props: Record<string, unknown>): string {
  if (typeof props.name === "string" && props.name.length > 0) {
    return props.name;
  }
  if (typeof props.name === "number" && Number.isFinite(props.name)) {
    return String(props.name);
  }
  if (isPlainObject(props.tags) && typeof props.tags.name === "string") {
    return props.tags.name;
  }
  if (typeof props.title === "string" && props.title.length > 0) {
    return props.title;
  }
  if (typeof props.label === "string" && props.label.length > 0) {
    return props.label;
  }
  return "";
}

function flattenObject(
  input: Record<string, unknown>,
  out: Map<string, string>,
  prefix = "",
  depth = 0,
  seen = new WeakSet<object>(),
): void {
  if (seen.has(input)) return;
  seen.add(input);
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (!prefix && RESERVED_CSV_COLUMNS.has(key)) continue;

    if (typeof value === "string") {
      out.set(fullKey, value);
    } else if (typeof value === "number") {
      if (Number.isFinite(value)) out.set(fullKey, String(value));
    } else if (typeof value === "boolean") {
      out.set(fullKey, String(value));
    } else if (Array.isArray(value)) {
      out.set(fullKey, JSON.stringify(value));
    } else if (isPlainObject(value)) {
      if (depth >= MAX_FLATTEN_DEPTH) {
        out.set(fullKey, JSON.stringify(value));
      } else {
        flattenObject(value, out, fullKey, depth + 1, seen);
      }
    } else {
      out.set(fullKey, String(value));
    }
  }
}

function averagePositions(positions: Position[]): [number, number] | undefined {
  let sumLon = 0;
  let sumLat = 0;
  let count = 0;
  for (const pos of positions) {
    if (!isFinitePosition(pos)) continue;
    sumLon += pos[0];
    sumLat += pos[1];
    count++;
  }
  if (count === 0) return undefined;
  if (count === 1) {
    const only = positions.find(isFinitePosition)!;
    return [only[0], only[1]];
  }
  return [roundCoord(sumLon / count), roundCoord(sumLat / count)];
}

function ringCentroid(
  ring: Position[],
): { lon: number; lat: number; area: number } | undefined {
  const valid = ring.filter(isFinitePosition);
  if (!valid.length) return undefined;
  if (valid.length === 1) {
    return { lon: valid[0]![0], lat: valid[0]![1], area: 0 };
  }

  const first = valid[0]!;
  const last = valid[valid.length - 1]!;
  const isClosed =
    valid.length > 2 && first[0] === last[0] && first[1] === last[1];
  const unique = isClosed ? valid.slice(0, -1) : valid;

  if (unique.length >= 3) {
    let doubleArea = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < unique.length; i++) {
      const a = unique[i]!;
      const b = unique[(i + 1) % unique.length]!;
      const cross = a[0] * b[1] - b[0] * a[1];
      doubleArea += cross;
      cx += (a[0] + b[0]) * cross;
      cy += (a[1] + b[1]) * cross;
    }
    if (Math.abs(doubleArea) > 1e-12) {
      const factor = 1 / (3 * doubleArea);
      return {
        lon: roundCoord(cx * factor),
        lat: roundCoord(cy * factor),
        area: Math.abs(doubleArea) / 2,
      };
    }
  }

  const avg = averagePositions(unique);
  return avg ? { lon: avg[0], lat: avg[1], area: 0 } : undefined;
}

function representativePoint(
  geometry: Geometry | null | undefined,
): [number, number] | undefined {
  if (!geometry) return undefined;
  switch (geometry.type) {
    case "Point":
      return isFinitePosition(geometry.coordinates)
        ? [geometry.coordinates[0], geometry.coordinates[1]]
        : undefined;
    case "MultiPoint":
      return averagePositions(geometry.coordinates);
    case "LineString":
      return averagePositions(geometry.coordinates);
    case "MultiLineString": {
      const all: Position[] = [];
      for (const line of geometry.coordinates) {
        for (const pos of line) all.push(pos);
      }
      return averagePositions(all);
    }
    case "Polygon": {
      const outer = geometry.coordinates[0];
      if (!outer) return undefined;
      const c = ringCentroid(outer);
      return c ? [c.lon, c.lat] : undefined;
    }
    case "MultiPolygon": {
      let totalArea = 0;
      let weightedLon = 0;
      let weightedLat = 0;
      const fallbackPts: Position[] = [];
      for (const poly of geometry.coordinates) {
        const outer = poly[0];
        if (!outer) continue;
        const c = ringCentroid(outer);
        if (!c) continue;
        fallbackPts.push([c.lon, c.lat]);
        if (c.area > 0) {
          totalArea += c.area;
          weightedLon += c.lon * c.area;
          weightedLat += c.lat * c.area;
        }
      }
      if (totalArea > 0) {
        return [
          roundCoord(weightedLon / totalArea),
          roundCoord(weightedLat / totalArea),
        ];
      }
      return averagePositions(fallbackPts);
    }
    case "GeometryCollection": {
      const pts: Position[] = [];
      for (const child of geometry.geometries) {
        const pt = representativePoint(child);
        if (pt) pts.push(pt);
      }
      return averagePositions(pts);
    }
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function serializeCsv(features: Feature[]): string {
  const rows: Array<{
    fixed: [string, string, string, string, string];
    flat: Map<string, string>;
  }> = [];
  const extraKeys = new Set<string>();

  for (const feature of features) {
    const props = featureProps(feature);
    const flat = new Map<string, string>();
    flattenObject(props, flat);
    for (const key of flat.keys()) extraKeys.add(key);

    const rep = representativePoint(feature.geometry);
    const fixed: [string, string, string, string, string] = [
      featureId(feature, props),
      featureName(props),
      feature.geometry?.type ?? "",
      rep ? String(rep[0]) : "",
      rep ? String(rep[1]) : "",
    ];
    rows.push({ fixed, flat });
  }

  const sortedExtra = [...extraKeys].sort(compareLex);
  const header = [
    "id",
    "name",
    "geometry_type",
    "longitude",
    "latitude",
    ...sortedExtra,
  ];

  const lines = [header.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    const cells = [
      ...row.fixed,
      ...sortedExtra.map((k) => row.flat.get(k) ?? ""),
    ];
    lines.push(cells.map(escapeCsvCell).join(","));
  }
  return lines.join("\n");
}

function escapeXml(value: string): string {
  return value
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseFiniteElevation(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function featureElevation(
  props: Record<string, unknown>,
  pos?: Position,
): number | undefined {
  if (pos && pos.length >= 3) {
    const fromCoord = parseFiniteElevation(pos[2]);
    if (fromCoord !== undefined) return fromCoord;
  }
  for (const key of ["elevation", "ele"]) {
    const fromProp = parseFiniteElevation(props[key]);
    if (fromProp !== undefined) return fromProp;
  }
  if (isPlainObject(props.tags)) {
    const fromTag = parseFiniteElevation(props.tags.ele);
    if (fromTag !== undefined) return fromTag;
  }
  return undefined;
}

function featureTypeLabel(props: Record<string, unknown>): string | undefined {
  for (const key of ["category", "kind", "type"]) {
    const v = props[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function featureDescription(
  props: Record<string, unknown>,
): string | undefined {
  for (const key of ["description", "desc", "note", "summary"]) {
    const v = props[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  if (isPlainObject(props.tags)) {
    for (const key of ["description", "note"]) {
      const v = props.tags[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  const flat = new Map<string, string>();
  flattenObject(props, flat);
  const summaryEntries = new Map<string, string>();
  for (const key of [...flat.keys()].sort(compareLex)) {
    if (GPX_META_SKIP_KEYS.has(key)) continue;
    const val = flat.get(key);
    if (!val) continue;
    const label = key.startsWith("tags.") ? key.slice(5) : key;
    if (!summaryEntries.has(label)) {
      summaryEntries.set(label, val);
    }
  }
  if (!summaryEntries.size) return undefined;
  const parts = [...summaryEntries.entries()]
    .sort(([a], [b]) => compareLex(a, b))
    .slice(0, 24)
    .map(([k, v]) => `${k}=${v}`);
  const joined = parts.join("; ");
  return joined.length > 1000 ? `${joined.slice(0, 997)}...` : joined;
}

function closeRingForTrack(ring: Position[]): Position[] {
  const valid = ring.filter(isFinitePosition);
  if (valid.length < 3) return valid;
  const first = valid[0]!;
  const last = valid[valid.length - 1]!;
  if (first[0] === last[0] && first[1] === last[1]) return valid;
  return [...valid, first];
}

function formatWpt(
  pos: Position,
  name: string | undefined,
  desc: string | undefined,
  typeLabel: string | undefined,
  ele: number | undefined,
): string {
  const children: string[] = [];
  if (ele !== undefined) children.push(`    <ele>${ele}</ele>`);
  if (name) children.push(`    <name>${escapeXml(name)}</name>`);
  if (desc) children.push(`    <desc>${escapeXml(desc)}</desc>`);
  if (typeLabel) children.push(`    <type>${escapeXml(typeLabel)}</type>`);

  const attrs = `lat="${pos[1]}" lon="${pos[0]}"`;
  if (!children.length) {
    return `  <wpt ${attrs}/>`;
  }
  return `  <wpt ${attrs}>\n${children.join("\n")}\n  </wpt>`;
}

function formatTrkseg(positions: Position[]): string | undefined {
  const valid = positions.filter(isFinitePosition);
  if (!valid.length) return undefined;
  const pts = valid.map((pos) => {
    const attrs = `lat="${pos[1]}" lon="${pos[0]}"`;
    const ele = pos.length >= 3 ? parseFiniteElevation(pos[2]) : undefined;
    if (ele !== undefined) {
      return `      <trkpt ${attrs}>\n        <ele>${ele}</ele>\n      </trkpt>`;
    }
    return `      <trkpt ${attrs}/>`;
  });
  return `    <trkseg>\n${pts.join("\n")}\n    </trkseg>`;
}

function formatTrk(
  segments: Position[][],
  name: string | undefined,
  desc: string | undefined,
  typeLabel: string | undefined,
): string | undefined {
  const formattedSegs = segments
    .map(formatTrkseg)
    .filter((s): s is string => s !== undefined);
  if (!formattedSegs.length) return undefined;
  const children: string[] = [];
  if (name) children.push(`    <name>${escapeXml(name)}</name>`);
  if (desc) children.push(`    <desc>${escapeXml(desc)}</desc>`);
  if (typeLabel) children.push(`    <type>${escapeXml(typeLabel)}</type>`);
  children.push(...formattedSegs);
  return `  <trk>\n${children.join("\n")}\n  </trk>`;
}

function collectGpxGeometry(
  geometry: Geometry | null | undefined,
  props: Record<string, unknown>,
  name: string | undefined,
  desc: string | undefined,
  typeLabel: string | undefined,
  waypoints: string[],
  tracks: string[],
): void {
  if (!geometry) return;
  switch (geometry.type) {
    case "Point":
      if (isFinitePosition(geometry.coordinates)) {
        waypoints.push(
          formatWpt(
            geometry.coordinates,
            name,
            desc,
            typeLabel,
            featureElevation(props, geometry.coordinates),
          ),
        );
      }
      break;
    case "MultiPoint":
      for (const pos of geometry.coordinates) {
        if (!isFinitePosition(pos)) continue;
        waypoints.push(
          formatWpt(pos, name, desc, typeLabel, featureElevation(props, pos)),
        );
      }
      break;
    case "LineString": {
      const trk = formatTrk([geometry.coordinates], name, desc, typeLabel);
      if (trk) tracks.push(trk);
      break;
    }
    case "MultiLineString": {
      const trk = formatTrk(geometry.coordinates, name, desc, typeLabel);
      if (trk) tracks.push(trk);
      break;
    }
    case "Polygon": {
      const outer = geometry.coordinates[0];
      if (outer) {
        const trk = formatTrk(
          [closeRingForTrack(outer)],
          name,
          desc,
          typeLabel,
        );
        if (trk) tracks.push(trk);
      }
      break;
    }
    case "MultiPolygon": {
      const outerRings = geometry.coordinates
        .map((poly) => poly[0])
        .filter((ring): ring is Position[] => Array.isArray(ring))
        .map(closeRingForTrack);
      const trk = formatTrk(outerRings, name, desc, typeLabel);
      if (trk) tracks.push(trk);
      break;
    }
    case "GeometryCollection":
      for (const child of geometry.geometries) {
        collectGpxGeometry(
          child,
          props,
          name,
          desc,
          typeLabel,
          waypoints,
          tracks,
        );
      }
      break;
  }
}

function serializeGpx(features: Feature[], title?: string): string {
  const waypoints: string[] = [];
  const tracks: string[] = [];

  for (const feature of features) {
    const props = featureProps(feature);
    const rawName = featureName(props) || featureId(feature, props);
    const name = rawName ? rawName : undefined;
    const desc = featureDescription(props);
    const typeLabel = featureTypeLabel(props);
    collectGpxGeometry(
      feature.geometry,
      props,
      name,
      desc,
      typeLabel,
      waypoints,
      tracks,
    );
  }

  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<gpx version="1.1" creator="Atlas" xmlns="http://www.topografix.com/GPX/1/1">`,
  ];

  if (title?.trim()) {
    lines.push(
      `  <metadata>\n    <name>${escapeXml(title.trim())}</name>\n  </metadata>`,
    );
  }

  // GPX 1.1 XSD requires all <wpt> elements before any <trk> elements.
  lines.push(...waypoints, ...tracks, `</gpx>`);
  return lines.join("\n") + "\n";
}

function serializeGeoJson(
  collection: FeatureCollection,
  features: Feature[],
): string {
  const normalized: FeatureCollection = {
    type: "FeatureCollection",
    ...(collection.bbox ? { bbox: collection.bbox } : {}),
    features,
  };
  return JSON.stringify(normalized, null, 2) + "\n";
}

/**
 * Pure DOM-free serializer converting a GeoJSON FeatureCollection into a
 * downloadable GeoJSON, RFC-4180 CSV, or GPX 1.1 XML payload.
 */
export function serializeFeaturesForExport(
  collection: FeatureCollection,
  format: ExportFormat,
  title?: string,
): ExportPayload {
  const meta = FORMAT_META[format];
  if (!meta) {
    throw new Error(`Unsupported export format: ${String(format)}`);
  }

  const features = Array.isArray(collection?.features)
    ? collection.features
    : [];

  let content: string;
  switch (format) {
    case "geojson":
      content = serializeGeoJson(collection, features);
      break;
    case "csv":
      content = serializeCsv(features);
      break;
    case "gpx":
      content = serializeGpx(features, title);
      break;
  }

  return {
    filename: sanitizeExportFilename(title, format),
    mimeType: meta.mimeType,
    format,
    content,
    bytes: utf8ByteLength(content),
    featureCount: features.length,
  };
}
