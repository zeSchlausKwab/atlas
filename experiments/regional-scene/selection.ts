// Osmium export type_id: areas are 2*way ID or 2*relation ID + 1.
export const bounds: [number, number, number, number] = [
  16.12, 47.58, 17.32, 48.36,
];
export const areas = [
  {
    id: "vienna",
    name: "Vienna · Alte Donau",
    description: "Island, oxbow, customer paving and two modeled passages.",
  },
  {
    id: "bratislava",
    name: "Bratislava · Danube crossings",
    description: "Three bridge footprints and the mapped river centerline.",
  },
  {
    id: "lake",
    name: "Neusiedler See / Fertő",
    description:
      "Open-water polygon, Austrian and Hungarian marinas and reedbeds.",
  },
];
export const selected: Record<string, [area: string, role: string]> = {
  n17328659: ["vienna", "city"],
  a151: ["vienna", "oxbow"],
  a348539336: ["vienna", "island"],
  w22980799: ["vienna", "bridge"],
  a416041830: ["vienna", "pedestrian paving"],
  n530544342: ["bratislava", "city"],
  a477620326: ["bratislava", "bridge footprint"],
  a838900544: ["bratislava", "bridge footprint"],
  a25702981: ["bratislava", "bridge footprint"],
  w914866616: ["bratislava", "river centerline"],
  w1147196262: ["bratislava", "river centerline"],
  w1147196264: ["bratislava", "river centerline"],
  a56133: ["lake", "lake"],
  a52870408: ["lake", "reedbed"],
  a245990624: ["lake", "reedbed"],
  a1676732588: ["lake", "reedbed"],
  a725446416: ["lake", "marina"],
  a2883995708: ["lake", "marina"],
  a543157320: ["lake", "marina"],
};
export function osmId(id: string) {
  const n = Number(id.slice(1));
  if (!Number.isSafeInteger(n) || n <= 0)
    throw Error("Invalid export identity");
  switch (id[0]) {
    case "n":
      return "node/" + n;
    case "w":
      return "way/" + n;
    case "a":
      return (n % 2 ? "relation/" : "way/") + Math.floor(n / 2);
    default:
      throw Error("Unknown exported feature type");
  }
}
