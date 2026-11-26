import { objectSchema } from "../../operations/src/registry";
const dataset = { type: "string", pattern: "^[0-9a-f]{64}$" };
const area = { type: "string", pattern: "^[a-z][a-z0-9-]{0,47}$" };
export const sceneSpecs: Array<[string, string, Record<string, unknown>]> = [
  [
    "scene_read",
    "Read prepared spatial evidence. Omit area for the regional directory and straight-line distances. Then read areas by their returned IDs for landmarks, relationships, unknowns and drawing IDs. Returned anchors are representative points on features. Distances and scenarios do not establish a walkable or navigable route. Specify dataset by snapshot if more than one selected map has a scene.",
    objectSchema({ dataset, area }, []),
  ],
  [
    "scene_geometry",
    "Save mapped geometry or computed Vienna paths from one scene area using the exact IDs from scene_read. Call map_draw with the returned result. Use walk, west and east only for the Vienna reach. Computed paths and creative scenarios do not describe observed traffic.",
    objectSchema(
      {
        dataset,
        area,
        ids: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          uniqueItems: true,
          items: {
            type: "string",
            pattern: "^((node|way|relation)/[0-9]+|walk|east|west)$",
          },
        },
      },
      ["area", "ids"],
    ),
  ],
];

const osmId = { type: "string", pattern: "^(node|way|relation)/[0-9]+$" };
export const automaticSceneSpecs: typeof sceneSpecs = [
  [
    "scene_find",
    "Find automatically indexed OSM bridges and islands across the selected map. Search by name prefix or discover by kind, bounding box and water evidence. Use namedOnly for named examples. Each hit gives its OSM ID, retained tags, page and related water IDs. Page using nextCursor.",
    objectSchema(
      {
        dataset,
        query: { type: "string", maxLength: 120 },
        kind: { enum: ["bridge", "island"] },
        bounds: {
          type: "array",
          minItems: 4,
          maxItems: 4,
          items: { type: "number" },
          description: "West, south, east, north",
        },
        withWater: { type: "boolean" },
        namedOnly: { type: "boolean" },
        cursor: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 8 },
      },
      [],
    ),
  ],
  [
    "scene_sketch",
    "Save the source geometry of a scene_find hit and optional related water features. Supply the returned page, anchor ID and up to four water IDs. Draw the returned result with map_draw.",
    objectSchema(
      {
        dataset,
        page: { type: "integer", minimum: 0 },
        id: osmId,
        waterIds: {
          type: "array",
          uniqueItems: true,
          maxItems: 4,
          items: osmId,
        },
      },
      ["page", "id"],
    ),
  ],
];
