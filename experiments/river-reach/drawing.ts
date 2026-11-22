import type { Feature, Geometry, LineString, Position } from "geojson";
import type { MapFeature } from "../../packages/features/src";
import type { PreparedReach } from "../../packages/scene/src/reach";
import type { Side } from "../../packages/scene/src/operations";

/** Fixed local metric projections for the reach and its pedestrian-area inset. */
export function drawComparison(
  features: MapFeature[],
  reach: PreparedReach,
  flows: Feature<LineString>[][],
) {
  const source = (id: string) => features.find((f) => f.id === id)!.geometry;
  const water = source(reach.scene.entities.water.id),
    bridge = source(reach.scene.entities.bridge.id),
    paving = source(reach.scene.entities.paving.id);
  const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  const path = (g: Geometry, p: (v: Position) => string) => {
    const line = (v: Position[]) => "M" + v.map(p).join("L");
    switch (g.type) {
      case "LineString":
        return line(g.coordinates);
      case "Polygon":
        return g.coordinates.map((r) => line(r) + "Z").join("");
      case "MultiPolygon":
        return g.coordinates
          .flatMap((poly) => poly.map((r) => line(r) + "Z"))
          .join("");
      default:
        throw Error("Unsupported preview geometry");
    }
  };
  function shape(g: Geometry, p: (v: Position) => string, attrs: string) {
    return '<path d="' + path(g, p) + '" ' + attrs + "/>";
  }
  const panels = [
    {
      title: "01   Across the paving",
      caption: "Customer access · two points on the island",
    },
    {
      title: "02   Around the island",
      caption: "Two water passages · bridge in black",
    },
    {
      title: "03   Passenger flows",
      caption: "Schematic · west demand doubled",
    },
  ];
  const colors = { west: "#007686", east: "#ad4c25" };
  const elements = panels.map(({ title, caption }, i) => {
    const p = (v: Position) => {
      const walk = i === 0,
        x = walk
          ? 150 + (v[0] - 16.43128) * 1680000
          : 150 + (v[0] - 16.4306) * 18400,
        y = walk
          ? 145 - (v[1] - 48.227182) * 2520000
          : 145 - (v[1] - 48.22955) * 27600;
      return x.toFixed(2) + "," + y.toFixed(2);
    };
    let map = "";
    if (!i) {
      map += shape(
        paving,
        p,
        'fill="#e0ebc9" stroke="#617052" stroke-width="1.5" fill-rule="evenodd"',
      );
      const pts = reach.lines.walk.coordinates;
      map += shape(
        { type: "LineString", coordinates: [pts[0], pts.at(-1)!] },
        p,
        'fill="none" stroke="#9c5449" stroke-dasharray="3 3" stroke-width="2"',
      );
      map += shape(
        reach.lines.walk,
        p,
        'fill="none" stroke="#00685c" stroke-width="3.5" stroke-linejoin="round"',
      );
      for (const point of [pts[0], pts.at(-1)!]) {
        const [cx, cy] = p(point).split(",");
        map +=
          '<circle cx="' +
          cx +
          '" cy="' +
          cy +
          '" r="4" fill="#fff" stroke="#00685c" stroke-width="2"/>';
      }
    } else {
      map += shape(
        water,
        p,
        'fill="#c7e1e9" stroke="#7ca2aa" stroke-width="1" fill-rule="evenodd"',
      );
      if (i === 1)
        for (const side of ["west", "east"] as Side[])
          map += shape(
            reach.lines[side],
            p,
            'fill="none" stroke="' +
              colors[side] +
              '" stroke-width="2.7" stroke-linejoin="round"',
          );
      else
        for (const f of flows[1])
          map += shape(
            f.geometry,
            p,
            'fill="none" stroke="' +
              f.properties!.stroke +
              '" stroke-width="' +
              f.properties!["stroke-width"] +
              '" stroke-linecap="round" stroke-linejoin="round"',
          );
      map += shape(
        bridge,
        p,
        'fill="none" stroke="#293333" stroke-width="3.6"',
      );
    }
    const legend = [
      "Green crossing · dashed shortcut leaves paving",
      "Teal west · orange east",
      "West 160 passengers · east 40",
    ][i];
    return (
      '<g transform="translate(' +
      (20 + i * 320) +
      ',82)"><text class="title" x="0" y="0">' +
      esc(title) +
      '</text><text class="small" x="0" y="22">' +
      esc(caption) +
      '</text><g transform="translate(0,39)" clip-path="url(#frame)"><rect width="300" height="290" fill="#f6f4e8"/>' +
      map +
      '</g><text class="small" x="0" y="354">' +
      legend +
      "</text></g>"
    );
  });
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="980" height="482" viewBox="0 0 980 482"><title>Großes Gänsehäufel river-reach experiment</title><style>text{font:16px system-ui,sans-serif;fill:#233832}.title{font-weight:650}.small{font-size:12px}</style><defs><clipPath id="frame"><rect width="300" height="290"/></clipPath></defs><rect width="980" height="482" fill="#fcfaf4"/><text x="20" y="36" style="font-size:24px;font-weight:700">Großes Gänsehäufel · Vienna</text>' +
    elements.join("") +
    '<text x="20" y="465" class="small">© OpenStreetMap contributors · ODbL   |   Gate state, currents and passenger counts are illustrative. Water depth and headroom are unknown.</text></svg>'
  );
}
