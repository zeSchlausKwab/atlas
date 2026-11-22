/** One repeatable creative trial. Open-ended prompts use the normal Atlas chat. */
import { AtlasReader, FileSource } from "../../packages/format/src/reader";
import { ChatDataRuntime } from "../../packages/chat/src/data";
import { areas } from "./selection";
import type { Feature, FeatureCollection } from "geojson";
import type { ScenePage } from "../../packages/scene/src/regional";

const [archive, output, model, origin = "http://127.0.0.1:18764"] =
  process.argv.slice(2);
if (!archive || !output || !model)
  throw Error(
    "Usage: triptych.ts MAP.atlas DRAWING.geojson MODEL [loopback URL]",
  );
const url = new URL(origin);
if (
  url.protocol !== "http:" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
  url.username ||
  url.password
)
  throw Error("Use a local model");
const reader = await new AtlasReader(new FileSource(Bun.file(archive))).open();
try {
  const runtime = new ChatDataRuntime([reader]),
    signal = AbortSignal.timeout(240000);
  const pages = await Promise.all(
    areas.map(
      ({ id }) =>
        runtime.invoke(
          "scene_read",
          { area: id },
          signal,
        ) as Promise<ScenePage>,
    ),
  );
  const schema = Object.fromEntries(
    pages.map((p) => [
      p.area,
      {
        type: "object",
        properties: {
          id: { enum: p.entities.map((e) => e.id) },
          caption: { type: "string", maxLength: 180 },
        },
        required: ["id", "caption"],
        additionalProperties: false,
      },
    ]),
  );
  const prompt =
    "Create a three-panel field postcard titled ‘Ways of meeting water’. Choose an island in Vienna, a bridge in Bratislava, and a reedbed on Lake Neusiedl / Fertő. Give each panel one poetic caption grounded in its mapped role. Never invent an observation, a travel route or conditions.";
  const response = await fetch(new URL("/v1/chat/completions", url), {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      seed: 24,
      max_tokens: 1000,
      messages: [
        {
          role: "system",
          content:
            "Return a JSON object with three pinned scene IDs and captions.",
        },
        {
          role: "user",
          content: JSON.stringify({
            prompt,
            evidence: pages.map((p) => ({
              area: p.area,
              entities: p.entities.map(({ id, role, name }) => ({
                id,
                role,
                name,
              })),
              facts: p.facts,
            })),
          }),
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "postcard",
          strict: true,
          schema: {
            type: "object",
            properties: schema,
            required: areas.map((a) => a.id),
            additionalProperties: false,
          },
        },
      },
    }),
  });
  if (!response.ok) throw Error("Local model failed, HTTP " + response.status);
  const reply = await response.json(),
    answers = JSON.parse(reply.choices[0].message.content);
  const features: Feature[] = [];
  const requiredRoles = ["island", "bridge footprint", "reedbed"];
  for (const [i, p] of pages.entries()) {
    const { id, caption } = answers[p.area];
    const entity = p.entities.find((e) => e.id === id);
    if (
      !entity ||
      entity.role !== requiredRoles[i] ||
      typeof caption !== "string" ||
      !caption.trim()
    )
      throw Error("Incomplete or ungrounded postcard for " + p.area);
    const saved = await runtime.invoke(
      "scene_geometry",
      { area: p.area, ids: [id] },
      signal,
    );
    const [f] = (await runtime.resolve(saved.result)).collection.features;
    features.push({
      ...f,
      properties: { ...f.properties, area: p.area, creativeCaption: caption },
    });
    console.log(p.area, id, entity.name, caption);
  }
  await Bun.write(
    output,
    JSON.stringify({
      type: "FeatureCollection",
      name: "Ways of meeting water",
      snapshot: reader.index.manifest.snapshot,
      prompt,
      model,
      features,
    } satisfies FeatureCollection & Record<string, unknown>),
  );
} finally {
  reader.dispose();
}
