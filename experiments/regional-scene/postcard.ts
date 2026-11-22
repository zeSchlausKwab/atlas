/** Render the model's three selections at local scale, in their mapped surroundings. */
import type { Feature, Geometry, Position } from "geojson";
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import {
  readRegionPage,
  sceneDrawing,
} from "../../packages/scene/src/regional";
import { drawingBounds } from "../../packages/chat/src/geometry";
import { areas } from "./selection";
const [map, geojson, output] = process.argv.slice(2);
if (!map || !geojson || !output)
  throw Error("Usage: postcard.ts MAP.atlas DRAWING.geojson OUTPUT.svg");
const reader = await new AtlasReader(new FileSource(Bun.file(map))).open();
const escape = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function path(g: Geometry, project: (p: Position) => string): string {
  const line = (p: Position[]) => "M" + p.map(project).join("L");
  switch (g.type) {
    case "LineString":
      return line(g.coordinates);
    case "MultiLineString":
      return g.coordinates.map(line).join("");
    case "Polygon":
      return g.coordinates.map((r) => line(r) + "Z").join("");
    case "MultiPolygon":
      return g.coordinates
        .flat()
        .map((r) => line(r) + "Z")
        .join("");
    default:
      return "";
  }
}
try {
  const drawing = await Bun.file(geojson).json();
  if (
    drawing.snapshot !== reader.index.manifest.snapshot ||
    drawing.features?.length !== 3
  )
    throw Error("Postcard requires three choices from this exact map");
  const panels = [];
  for (const [i, a] of areas.entries()) {
    const picked = (drawing.features as Feature[]).find(
      (f) => f.properties?.area === a.id,
    );
    if (!picked) throw Error("Missing postcard panel " + a.id);
    const id = String(picked.properties!.id),
      page = await readRegionPage(reader, a.id);
    const context = await sceneDrawing(
      reader,
      a.id,
      page.entities.map((e) => e.id),
    );
    const f = context.features.find((f) => f.properties?.id === id);
    if (!f) throw Error("Unknown scene geometry " + id);
    const [w, s, e, n] = drawingBounds({
      type: "FeatureCollection",
      features: [f],
    })!;
    const cx = (w + e) / 2,
      cy = (s + n) / 2,
      cos = Math.cos((cy * Math.PI) / 180);
    const scale = Math.min(
      245 / Math.max((e - w) * 111195 * cos, 1),
      185 / Math.max((n - s) * 111195, 1),
    );
    const project = (p: Position) =>
      [
        (162 + (p[0] - cx) * 111195 * cos * scale).toFixed(1),
        (133 - (p[1] - cy) * 111195 * scale).toFixed(1),
      ].join(",");
    const shape = (f: Feature, selected: boolean) => {
      const role = f.properties!.role;
      const fill = selected
        ? "#ce663b"
        : ((
            {
              oxbow: "#aad2da",
              lake: "#aad2da",
              island: "#d1dcb3",
              reedbed: "#96ae80",
              "bridge footprint": "#d7cbb9",
            } as Record<string, string>
          )[role] ?? "#e1dbcb");
      const isLine = f.geometry.type.endsWith("LineString");
      return (
        '<path d="' +
        path(f.geometry, project) +
        '" fill="' +
        (isLine ? "none" : fill) +
        '" fill-rule="evenodd" stroke="' +
        (selected ? "#923d24" : isLine ? "#70a5ba" : "#9aab9e") +
        '" stroke-width="' +
        (selected ? 1.8 : isLine ? 3 : 0.7) +
        '"/>'
      );
    };
    const order = (f: Feature) =>
      ["lake", "oxbow", "river centerline"].includes(f.properties!.role)
        ? 0
        : 1;
    const background = context.features
      .filter((q) => q !== f)
      .sort((x, y) => order(x) - order(y))
      .map((q) => shape(q, false))
      .join("");
    const bar =
      [10, 20, 50, 100, 200, 500, 1000].filter((m) => m * scale < 90).at(-1) ??
      1;
    const name = f.properties!.name;
    const location = ["Vienna", "Bratislava", "Neusiedler See / Fertő"][i];
    panels.push(`<g transform="translate(${30 + i * 337},106)">
      <rect width="324" height="362" fill="#fffdf7" stroke="#c9c6b4"/>
      <clipPath id="p${i}"><rect width="324" height="258"/></clipPath>
      <g clip-path="url(#p${i})"><rect width="324" height="258" fill="#eeecdd"/>${background}${shape(f, true)}</g>
      <path d="M18 235v4h${(bar * scale).toFixed(1)}v-4" fill="none" stroke="#253b37" stroke-width="2"/>
      <text x="18" y="230" font-size="11">${bar} m</text>
      <text x="16" y="287" font-size="14" fill="#526654">${location}</text>
      <text x="16" y="317" font-family="Georgia,serif" font-size="${name.length > 26 ? 17 : 24}">${escape(name)}</text>
      <text x="16" y="342" font-size="12">${escape(f.properties!.role)} · ${escape(id)}</text>
    </g>`);
  }
  await Bun.write(
    output,
    `<svg xmlns="http://www.w3.org/2000/svg" width="1058" height="517" viewBox="0 0 1058 517" role="img" aria-labelledby="title desc"><title id="title">Ways of meeting water</title><desc id="desc">Three features selected by a language model. Each map shows the original OpenStreetMap geometry highlighted in orange at its own scale, north up.</desc><rect width="1058" height="517" fill="#f9f6ec"/><g font-family="system-ui,sans-serif" fill="#263c35"><text x="30" y="50" font-family="Georgia,serif" font-size="39">Ways of meeting water</text><text x="31" y="78" font-size="15">One island, one crossing and one reedbed selected from the regional Atlas scene.</text>${panels.join("")}<text x="31" y="494" font-size="13">Orange marks the selected feature. Blue shows mapped water or its centerline. · © OpenStreetMap contributors</text></g></svg>`,
  );
} finally {
  reader.dispose();
}
