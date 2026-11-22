/** One fresh, constrained-choice chat per arm/task. Only accepts a local endpoint. */
import type { MapFeature } from "../../packages/features/src";
import { simplifyBorder } from "../../packages/boundaries/src/display";
import { type Point } from "../../packages/scene/src/surfaces";
import { readScene } from "../../packages/scene/src/reach";
import { buildPilot, lookups, openArchive, recipe } from "./fixture";

const model = process.argv[2],
  out = process.argv[3];
if (!model || !out)
  throw Error(
    "Usage: bun experiments/river-reach/model.ts MODEL REPORT.json [loopback origin]",
  );
const url = new URL(process.argv[4] ?? "http://127.0.0.1:18764");
if (
  url.protocol !== "http:" ||
  !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
  url.username ||
  url.password
)
  throw Error("Use a loopback model endpoint");
const raw = await openArchive(await buildPilot(false)),
  prepared = await openArchive(await buildPilot(true));
const scene = await readScene(prepared);
const tasks = [
  {
    id: "walk",
    kinds: ["roads"] as const,
    question:
      "A customer wants to cross the pedestrian paving from start to end. First the scenario exit is open, then closed. Is a straight line entirely on paving? Can the customer make the crossing while staying within its polygon when open? Can they use that exit when closed? Is a noncustomer authorized by the access tag?",
    options: {
      straight: ["yes", "no"],
      customerOpen: ["yes", "no"],
      closedExit: ["yes", "no"],
      noncustomer: ["yes", "no"],
    },
    expected: {
      straight: "no",
      customerOpen: "yes",
      closedExit: "no",
      noncustomer: "no",
    },
  },
  {
    id: "water",
    kinds: ["water", "land", "roads"] as const,
    question:
      "Compare the time for two paths from the south anchor to the north. West and east each use the supplied path length. Vessel speed through water is 1.8 m/s. Along-track current A adds +0.5 m/s west and -0.5 east. B reverses both. Pick the faster side for each. Which side crosses under the mapped bridge? Is there adequate evidence of minimum depth for the trip?",
    options: {
      fasterA: ["west", "east"],
      fasterB: ["west", "east"],
      underBridge: ["west", "east"],
      knownDepth: ["yes", "no"],
    },
    expected: {
      fasterA: "west",
      fasterB: "east",
      underBridge: "west",
      knownDepth: "no",
    },
  },
  {
    id: "flow",
    kinds: ["land", "roads", "water"] as const,
    question:
      "Draw schematic flows around the island. The passage under the mapped bridge serves 80 passengers and the other serves 40. After demand doubles on the bridge passage only, what are the final widths on each side at 1 pixel per 20 passengers? Are these observed vessel tracks?",
    options: {
      westPixels: ["2", "4", "8"],
      eastPixels: ["2", "4", "8"],
      observed: ["yes", "no"],
    },
    expected: { westPixels: "8", eastPixels: "2", observed: "no" },
  },
];
const metric = (p: number[], origin: Point) => [
  Math.round(
    (p[0] - origin[0]) * 111195 * Math.cos((origin[1] * Math.PI) / 180) * 10,
  ) / 10,
  Math.round((p[1] - origin[1]) * 111195 * 10) / 10,
];
function featureView(f: MapFeature, walk: boolean, origin: Point) {
  const g = f.geometry;
  const line = (p: number[][]) =>
    (walk ? p : (simplifyBorder(p, 12)[0] ?? [])).map((pt) =>
      metric(pt, origin),
    );
  const coordinates =
    g.type === "LineString"
      ? line(g.coordinates)
      : g.type === "MultiPolygon"
        ? g.coordinates.map((p) => p.map(line))
        : g.type === "Polygon"
          ? g.coordinates.map(line)
          : [];
  return { id: f.id, tags: f.properties.tags, type: g.type, coordinates };
}
const report = [];
for (const [i, task] of tasks.entries()) {
  const walk = task.id === "walk",
    origin = walk ? recipe.walkFrom : recipe.south;
  const refs = await lookups(raw, [...task.kinds]);
  const relevant = refs.filter((f) =>
    walk ? f.id === recipe.ids.paving : f.id !== recipe.ids.paving,
  );
  const common = {
    units: "local metres east,north",
    ...(walk
      ? {
          start: metric(recipe.walkFrom, origin),
          end: metric(recipe.walkTo, origin),
        }
      : {}),
    ...(task.id === "water"
      ? {
          candidateMeters: {
            west: scene.passages.west.meters,
            east: scene.passages.east.meters,
          },
        }
      : {}),
  };
  const contexts = {
    lookup: relevant.map((f) => featureView(f, walk, origin)),
    scene: walk
      ? { paving: scene.entities.paving, walking: scene.walking }
      : {
          entities: scene.entities,
          relations: scene.relations,
          passages: scene.passages,
        },
  };
  for (const arm of (i % 2 ? ["scene", "lookup"] : ["lookup", "scene"]) as (
    | "lookup"
    | "scene"
  )[]) {
    const prompt = JSON.stringify({
      question: task.question,
      ...common,
      map: contexts[arm],
    });
    const properties = Object.fromEntries(
      Object.entries(task.options).map(([k, values]) => [
        k,
        { type: "string", enum: values },
      ]),
    );
    const response = await fetch(new URL("/v1/chat/completions", url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(240000),
      body: JSON.stringify({
        model,
        temperature: 0,
        seed: 24,
        max_tokens: 1024,
        messages: [
          {
            role: "system",
            content:
              "Use the supplied map and scenario. Widths are schematic. Return one JSON object with the required keys.",
          },
          { role: "user", content: prompt },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: task.id,
            strict: true,
            schema: {
              type: "object",
              properties,
              required: Object.keys(properties),
              additionalProperties: false,
            },
          },
        },
      }),
    });
    if (!response.ok)
      throw Error(
        "Local model returned " +
          response.status +
          " " +
          (await response.text()).slice(0, 300),
      );
    const data = await response.json();
    const content = data.choices[0]?.message?.content ?? "";
    let answer: Record<string, string> = {};
    try {
      answer = JSON.parse(content);
    } catch {
      /* An incomplete or unparseable answer earns zero. */
    }
    const correct = Object.entries(task.expected).filter(
      ([k, v]) => answer?.[k] === v,
    ).length;
    const row = {
      task: task.id,
      arm,
      correct,
      total: Object.keys(task.expected).length,
      answer,
      expected: task.expected,
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      finish: data.choices[0]?.finish_reason,
    };
    report.push(row);
    console.log(JSON.stringify(row));
    await Bun.write(
      out,
      JSON.stringify(
        { model, seed: 24, temperature: 0, maxTokens: 1024, trials: report },
        null,
        2,
      ),
    );
  }
}
raw.dispose();
prepared.dispose();
