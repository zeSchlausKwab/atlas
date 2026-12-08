import { describe, expect, test } from "bun:test";
import type { FeatureCollection } from "geojson";
import {
  sanitizeExportFilename,
  serializeFeaturesForExport,
  type ExportFormat,
} from "../packages/chat/src/export-formats";

/** Minimal RFC-4180 CSV parser supporting quoted fields, doubled quotes, and embedded newlines. */
function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  expect(inQuotes).toBe(false);
  row.push(field);
  rows.push(row);
  return rows;
}

/** Basic XML tag balance & syntax check to verify well-formed GPX output. */
function assertWellFormedXml(xml: string): void {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  const body = xml.replace(/^<\?xml[^?]*\?>\s*/, "");
  // Ensure no raw unescaped ampersands or illegal control chars
  expect(body).not.toMatch(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/);
  expect(body).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);

  const stack: string[] = [];
  const tagRegex = /<\/?([a-zA-Z_][\w:-]*)(\s[^<>]*?)?\s*(\/?)>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(body)) !== null) {
    const textBetween = body.slice(lastIndex, match.index);
    expect(textBetween).not.toContain("<");
    expect(textBetween).not.toContain(">");
    lastIndex = tagRegex.lastIndex;

    const full = match[0]!;
    const tagName = match[1]!;
    const selfClosing = match[3] === "/";
    if (full.startsWith("</")) {
      const top = stack.pop();
      expect(top).toBe(tagName);
    } else if (!selfClosing) {
      stack.push(tagName);
    }
  }
  expect(stack).toEqual([]);
}

describe("sanitizeExportFilename", () => {
  test("falls back to atlas-export.<ext> for empty, whitespace, or symbol-only titles", () => {
    for (const format of ["geojson", "csv", "gpx"] as ExportFormat[]) {
      expect(sanitizeExportFilename(undefined, format)).toBe(
        `atlas-export.${format}`,
      );
      expect(sanitizeExportFilename("", format)).toBe(`atlas-export.${format}`);
      expect(sanitizeExportFilename("   ", format)).toBe(
        `atlas-export.${format}`,
      );
      expect(sanitizeExportFilename("!!! --- ???", format)).toBe(
        `atlas-export.${format}`,
      );
      expect(sanitizeExportFilename("🗺️🌍✨", format)).toBe(
        `atlas-export.${format}`,
      );
    }
  });

  test("normalizes diacritics, ligatures, punctuation, path traversal, and repeated extension", () => {
    expect(
      sanitizeExportFilename("Cafés in München & Zürich — Straße 12", "csv"),
    ).toBe("cafes-in-munchen-zurich-strasse-12.csv");
    expect(
      sanitizeExportFilename("Danube Route (Vienna → Passau)", "gpx"),
    ).toBe("danube-route-vienna-passau.gpx");
    expect(sanitizeExportFilename("Danube Path.gpx", "gpx")).toBe(
      "danube-path.gpx",
    );
    expect(sanitizeExportFilename("../../etc/passwd?a=1", "geojson")).toBe(
      "etc-passwd-a-1.geojson",
    );
    const longTitle = "a".repeat(120) + " extra words";
    const sanitized = sanitizeExportFilename(longTitle, "csv");
    expect(sanitized.length).toBeLessThanOrEqual(84);
    expect(sanitized).toMatch(/^[a-z0-9-]+\.csv$/);
  });
});

describe("serializeFeaturesForExport — GeoJSON", () => {
  test("serializes formatted FeatureCollection with accurate UTF-8 byte count and metadata", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      bbox: [16.3, 48.1, 16.5, 48.3],
      features: [
        {
          type: "Feature",
          id: "node/1",
          geometry: { type: "Point", coordinates: [16.3738, 48.2082] },
          properties: {
            name: "Café Central — Wien 🗺️",
            tags: { amenity: "cafe" },
          },
        },
      ],
    };

    const payload = serializeFeaturesForExport(fc, "geojson", "Vienna Cafés");
    expect(payload.format).toBe("geojson");
    expect(payload.mimeType).toBe("application/geo+json");
    expect(payload.filename).toBe("vienna-cafes.geojson");
    expect(payload.featureCount).toBe(1);
    expect(payload.bytes).toBe(
      new TextEncoder().encode(payload.content).byteLength,
    );
    expect(payload.bytes).toBeGreaterThan(payload.content.length); // UTF-8 multibyte check

    const parsed = JSON.parse(payload.content) as FeatureCollection;
    expect(parsed).toEqual(fc);
  });

  test("handles empty FeatureCollection cleanly", () => {
    const payload = serializeFeaturesForExport(
      { type: "FeatureCollection", features: [] },
      "geojson",
    );
    expect(payload.filename).toBe("atlas-export.geojson");
    expect(payload.featureCount).toBe(0);
    expect(JSON.parse(payload.content)).toEqual({
      type: "FeatureCollection",
      features: [],
    });
  });
});

describe("serializeFeaturesForExport — CSV", () => {
  test("emits fixed leading columns + deterministic sorted flattened property/tag columns with RFC-4180 escaping", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "node/10",
          geometry: { type: "Point", coordinates: [16.3738, 48.2082] },
          properties: {
            id: "ignored-duplicate-id",
            name: 'Café "Sacher", Wien',
            longitude: 999,
            latitude: 999,
            geometry_type: "fake",
            zeta: 0,
            alpha: false,
            note: "Line 1\nLine 2",
            emptyStr: "",
            nullOnly: null,
            list: ["a", "b"],
            tags: {
              waterway: "river",
              CEMT: "VIb",
              "addr:street": "Philharmonikerstraße 4",
            },
          },
        },
        {
          type: "Feature",
          id: "way/20",
          geometry: {
            type: "LineString",
            coordinates: [
              [16.0, 48.0],
              [17.0, 49.0],
            ],
          },
          properties: {
            tags: { name: "Donau", CEMT: "VIb" },
            alpha: true,
            extra: { nested: "deep,value" },
          },
        },
      ],
    };

    const payload = serializeFeaturesForExport(fc, "csv", "Danube Export");
    expect(payload.format).toBe("csv");
    expect(payload.mimeType).toBe("text/csv;charset=utf-8");
    expect(payload.filename).toBe("danube-export.csv");
    expect(payload.featureCount).toBe(2);
    expect(payload.bytes).toBe(
      new TextEncoder().encode(payload.content).byteLength,
    );

    const parsed = parseCsv(payload.content);
    expect(parsed.length).toBe(3);

    const header = parsed[0]!;
    expect(header.slice(0, 5)).toEqual([
      "id",
      "name",
      "geometry_type",
      "longitude",
      "latitude",
    ]);

    const extraCols = header.slice(5);
    // Strictly sorted lexicographically, no duplicate reserved columns, no nullOnly column
    expect(extraCols).toEqual([
      "alpha",
      "emptyStr",
      "extra.nested",
      "list",
      "note",
      "tags.CEMT",
      "tags.addr:street",
      "tags.name",
      "tags.waterway",
      "zeta",
    ]);

    const col = (row: string[], name: string) => row[header.indexOf(name)];
    const row1 = parsed[1]!;
    expect(col(row1, "id")).toBe("node/10");
    expect(col(row1, "name")).toBe('Café "Sacher", Wien');
    expect(col(row1, "geometry_type")).toBe("Point");
    expect(col(row1, "longitude")).toBe("16.3738");
    expect(col(row1, "latitude")).toBe("48.2082");
    expect(col(row1, "alpha")).toBe("false");
    expect(col(row1, "zeta")).toBe("0");
    expect(col(row1, "emptyStr")).toBe("");
    expect(col(row1, "note")).toBe("Line 1\nLine 2");
    expect(col(row1, "list")).toBe('["a","b"]');
    expect(col(row1, "tags.CEMT")).toBe("VIb");
    expect(col(row1, "tags.addr:street")).toBe("Philharmonikerstraße 4");

    // Verify raw CSV RFC-4180 quoting for quotes, commas, and newlines
    expect(payload.content).toContain('"Café ""Sacher"", Wien"');
    expect(payload.content).toContain('"Line 1\nLine 2"');
    expect(payload.content).toContain('"deep,value"');

    const row2 = parsed[2]!;
    expect(col(row2, "id")).toBe("way/20");
    expect(col(row2, "name")).toBe("Donau"); // fell back to tags.name
    expect(col(row2, "geometry_type")).toBe("LineString");
    expect(col(row2, "longitude")).toBe("16.5");
    expect(col(row2, "latitude")).toBe("48.5");
    expect(col(row2, "extra.nested")).toBe("deep,value");
  });

  test("computes representative coordinates for all GeoJSON geometry types and handles null geometry", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "mp",
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [10, 46],
              [12, 48],
            ],
          },
          properties: { name: "MP" },
        },
        {
          type: "Feature",
          id: "mls",
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [10, 46],
                [12, 46],
              ],
              [
                [10, 48],
                [12, 48],
              ],
            ],
          },
          properties: { name: "MLS" },
        },
        {
          type: "Feature",
          id: "poly",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [16, 48],
                [17, 48],
                [17, 49],
                [16, 49],
                [16, 48],
              ],
            ],
          },
          properties: { name: "Square" },
        },
        {
          type: "Feature",
          id: "mpoly",
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [0, 0],
                  [2, 0],
                  [2, 2],
                  [0, 2],
                  [0, 0],
                ],
              ],
              [
                [
                  [4, 0],
                  [6, 0],
                  [6, 2],
                  [4, 2],
                  [4, 0],
                ],
              ],
            ],
          },
          properties: { name: "Two Squares" },
        },
        {
          type: "Feature",
          id: "gc",
          geometry: {
            type: "GeometryCollection",
            geometries: [
              { type: "Point", coordinates: [14, 47] },
              { type: "Point", coordinates: [16, 49] },
            ],
          },
          properties: { name: "GC" },
        },
        {
          type: "Feature",
          id: "none",
          geometry:
            null as unknown as FeatureCollection["features"][number]["geometry"],
          properties: { name: "No Geometry" },
        },
      ],
    };

    const payload = serializeFeaturesForExport(fc, "csv");
    const rows = parseCsv(payload.content);
    expect(rows.length).toBe(7);
    expect(rows[1]).toEqual(["mp", "MP", "MultiPoint", "11", "47"]);
    expect(rows[2]).toEqual(["mls", "MLS", "MultiLineString", "11", "47"]);
    // Exact shoelace centroid (not skewed by duplicated closing vertex!)
    expect(rows[3]).toEqual(["poly", "Square", "Polygon", "16.5", "48.5"]);
    expect(rows[4]).toEqual(["mpoly", "Two Squares", "MultiPolygon", "3", "1"]);
    expect(rows[5]).toEqual(["gc", "GC", "GeometryCollection", "15", "48"]);
    expect(rows[6]).toEqual(["none", "No Geometry", "", "", ""]);
  });

  test("emits header-only CSV for empty FeatureCollection", () => {
    const payload = serializeFeaturesForExport(
      { type: "FeatureCollection", features: [] },
      "csv",
    );
    expect(payload.content).toBe("id,name,geometry_type,longitude,latitude");
    expect(payload.featureCount).toBe(0);
  });
});

describe("serializeFeaturesForExport — GPX 1.1", () => {
  test("emits valid GPX 1.1 XML with proper escaping, XSD wpt-before-trk order, and all geometry types", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        // Intentionally put LineString BEFORE Point to test strict GPX 1.1 <wpt> before <trk> ordering!
        {
          type: "Feature",
          id: "way/danube",
          geometry: {
            type: "LineString",
            coordinates: [
              [16.37, 48.21, 160],
              [15.42, 48.36, 200],
            ],
          },
          properties: {
            name: "Donau <Wien & Wachau>",
            description: 'Class "VIb" & lock\'s\x00 info',
            category: "waterway",
          },
        },
        {
          type: "Feature",
          id: "node/peak",
          geometry: { type: "Point", coordinates: [15.806, 47.767] },
          properties: {
            name: "Schneeberg & Klosterwappen",
            elevation: 2076,
            kind: "peak",
            tags: { prominence: "1348" },
          },
        },
        {
          type: "Feature",
          id: "mp/locks",
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [16.48, 48.18, 155],
              [16.36, 48.25, 162],
            ],
          },
          properties: {
            name: "Danube Locks",
          },
        },
        {
          type: "Feature",
          id: "mls/segments",
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [14.2, 48.3],
                [14.5, 48.25],
              ],
              [
                [15.0, 48.2],
                [15.3, 48.35],
              ],
            ],
          },
          properties: {
            name: "Multi-Reach",
          },
        },
        {
          type: "Feature",
          id: "poly/island",
          geometry: {
            type: "Polygon",
            coordinates: [
              // Unclosed outer ring — GPX track should close it!
              [
                [16.4, 48.2],
                [16.45, 48.2],
                [16.45, 48.24],
                [16.4, 48.24],
              ],
              // Inner hole ring — should NOT be emitted as outer ring track
              [
                [16.41, 48.21],
                [16.42, 48.21],
                [16.42, 48.22],
                [16.41, 48.21],
              ],
            ],
          },
          properties: {
            name: "Donauinsel",
          },
        },
        {
          type: "Feature",
          id: "mpoly/zones",
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [13.0, 47.8],
                  [13.1, 47.8],
                  [13.1, 47.9],
                  [13.0, 47.8],
                ],
              ],
              [
                [
                  [13.2, 47.8],
                  [13.3, 47.8],
                  [13.3, 47.9],
                  [13.2, 47.8],
                ],
              ],
            ],
          },
          properties: {
            name: "Two Zones",
          },
        },
      ],
    };

    const payload = serializeFeaturesForExport(
      fc,
      "gpx",
      'Danube & Alps <v2> "Trip"',
    );
    expect(payload.format).toBe("gpx");
    expect(payload.mimeType).toBe("application/gpx+xml");
    expect(payload.filename).toBe("danube-alps-v2-trip.gpx");
    expect(payload.featureCount).toBe(6);
    expect(payload.bytes).toBe(
      new TextEncoder().encode(payload.content).byteLength,
    );

    const xml = payload.content;
    assertWellFormedXml(xml);
    expect(xml).toContain(
      '<gpx version="1.1" creator="Atlas" xmlns="http://www.topografix.com/GPX/1/1">',
    );
    expect(xml).toContain(
      "<name>Danube &amp; Alps &lt;v2&gt; &quot;Trip&quot;</name>",
    );

    // Escaping check on names and descriptions (and control char \x00 stripped)
    expect(xml).toContain("<name>Donau &lt;Wien &amp; Wachau&gt;</name>");
    expect(xml).toContain(
      "<desc>Class &quot;VIb&quot; &amp; lock&apos;s info</desc>",
    );
    expect(xml).toContain("<name>Schneeberg &amp; Klosterwappen</name>");
    expect(xml).toContain("<ele>2076</ele>");
    expect(xml).toContain("<desc>prominence=1348</desc>");

    // GPX 1.1 XSD ordering: ALL <wpt> appear BEFORE the first <trk>
    const lastWpt = xml.lastIndexOf("</wpt>");
    const firstTrk = xml.indexOf("<trk>");
    expect(lastWpt).toBeGreaterThan(-1);
    expect(firstTrk).toBeGreaterThan(lastWpt);

    // Point (1) + MultiPoint (2) = 3 <wpt> elements
    expect(xml.match(/<wpt\b/g)?.length).toBe(3);
    // LineString (1) + MultiLineString (1) + Polygon (1) + MultiPolygon (1) = 4 <trk> elements
    expect(xml.match(/<trk>/g)?.length).toBe(4);
    // 1 + 2 + 1 + 2 = 6 <trkseg> elements
    expect(xml.match(/<trkseg>/g)?.length).toBe(6);

    // Polygon outer ring was closed (5 trkpt) and inner hole coordinates were NOT emitted
    const islandBlock = xml.slice(
      xml.indexOf("<name>Donauinsel</name>"),
      xml.indexOf("</trk>", xml.indexOf("<name>Donauinsel</name>")),
    );
    expect(islandBlock.match(/<trkpt\b/g)?.length).toBe(5);
    expect(islandBlock).not.toContain('lat="48.21" lon="16.41"');
  });

  test("handles GeometryCollection, null properties, and empty FeatureCollection in GPX and CSV", () => {
    const empty = serializeFeaturesForExport(
      { type: "FeatureCollection", features: [] },
      "gpx",
    );
    assertWellFormedXml(empty.content);
    expect(empty.featureCount).toBe(0);
    expect(empty.content).not.toContain("<wpt");
    expect(empty.content).not.toContain("<trk");

    const gcPayload = serializeFeaturesForExport(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "GeometryCollection",
              geometries: [
                { type: "Point", coordinates: [16.37, 48.21] },
                {
                  type: "LineString",
                  coordinates: [
                    [16.37, 48.21],
                    [16.38, 48.22],
                  ],
                },
              ],
            },
            properties: { name: "Mixed Feature" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [16.4, 48.2] },
            properties: null,
          },
        ],
      },
      "gpx",
    );
    assertWellFormedXml(gcPayload.content);
    expect(gcPayload.content.match(/<wpt\b/g)?.length).toBe(2);
    expect(gcPayload.content).toContain('<wpt lat="48.2" lon="16.4"/>');
    expect(gcPayload.content.match(/<trk>/g)?.length).toBe(1);

    const nullPropsCsv = serializeFeaturesForExport(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [16.4, 48.2] },
            properties: null,
          },
        ],
      },
      "csv",
    );
    expect(parseCsv(nullPropsCsv.content)).toEqual([
      ["id", "name", "geometry_type", "longitude", "latitude"],
      ["", "", "Point", "16.4", "48.2"],
    ]);
  });
});

describe("serializeFeaturesForExport — validation & purity", () => {
  test("throws on unsupported export format", () => {
    expect(() =>
      serializeFeaturesForExport(
        { type: "FeatureCollection", features: [] },
        "kml" as unknown as ExportFormat,
      ),
    ).toThrow("Unsupported export format");
  });

  test("export-formats.ts stays strictly pure DOM-free and Node/Bun-free", async () => {
    const source = await Bun.file(
      new URL("../packages/chat/src/export-formats.ts", import.meta.url),
    ).text();
    expect(source).not.toMatch(/from\s+["'](?:node:|bun:)/);
    expect(source).not.toMatch(
      /\b(?:document|window|Blob|URL\.createObjectURL)\b/,
    );
  });
});
