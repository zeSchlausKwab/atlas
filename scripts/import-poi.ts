#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { importPoiToAtlas } from "../packages/poi/src/build";

const help = `Build a standalone .atlas v4 POI1 rich metadata + KNO1 offline knowledge archive.

bun scripts/import-poi.ts --source SOURCE.sqlite [--wikidata SUMMARIES.jsonl] --output NEW.atlas [options]

Options:
  --source PATH        Path to atlas-source-sqlite-v5 SQLite database (zstd or gzip blobs)
  --wikidata PATH      Optional Wikidata/Wikipedia JSONL summaries file
  --output PATH        Output .atlas v4 file (never overwrites existing files)
  --name NAME          Archive display name
  --bounds W,S,E,N     Optional WGS84 clip bounds
  --source-url URL     Provenance source URL
  --attribution TEXT   Provenance attribution
  --license TEXT       Optional license identifier
  --shard z5/X/Y       Optional canonical z5 shard tag
  --max-mib MIB        Optional maximum output ceiling in MiB
  --format json|md     Output summary format (default: md)
  --help               Show this help`;

const abort = new AbortController();
process.on("SIGINT", () => abort.abort());
process.on("SIGTERM", () => abort.abort());

try {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      help: { type: "boolean" },
      source: { type: "string" },
      wikidata: { type: "string" },
      output: { type: "string" },
      name: { type: "string" },
      bounds: { type: "string" },
      "source-url": { type: "string" },
      attribution: { type: "string" },
      license: { type: "string" },
      shard: { type: "string" },
      "max-mib": { type: "string" },
      format: { type: "string" },
    },
  });

  const v = parsed.values;
  if (v.help) {
    console.log(help);
    process.exit(0);
  }
  if (!v.source && !v.wikidata) {
    throw new Error("Provide --source SOURCE.sqlite and/or --wikidata SUMMARIES.jsonl");
  }
  if (!v.output) {
    throw new Error("Provide --output NEW.atlas; see --help");
  }
  const format = v.format ?? "md";
  if (format !== "json" && format !== "md") {
    throw new Error("--format must be json or md");
  }

  const bounds = v.bounds
    ? (v.bounds.split(",").map(Number) as [number, number, number, number])
    : undefined;
  if (bounds && (bounds.length !== 4 || !bounds.every(Number.isFinite))) {
    throw new Error("--bounds must be W,S,E,N numeric degrees");
  }

  const result = await importPoiToAtlas({
    sourceSqlitePath: v.source,
    wikidataJsonlPath: v.wikidata,
    output: v.output,
    name: v.name,
    bounds,
    sourceUrl: v["source-url"],
    attribution: v.attribution,
    license: v.license,
    shard: v.shard,
    maxBytes: v["max-mib"] !== undefined ? Number(v["max-mib"]) * 1024 ** 2 : undefined,
    signal: abort.signal,
  });

  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Imported POI1 (${result.poiCount.toLocaleString()} POIs in ${result.poiCellCount.toLocaleString()} z12 cells) & KNO1 (${result.knowledgeCount.toLocaleString()} Q-IDs in ${result.knowledgeCellCount.toLocaleString()} z10 cells)`,
    );
    console.log(
      `${(result.bytes / 1024 ** 2).toFixed(2)} MiB → ${result.outputPath}`,
    );
    if (result.poiMerkleRoot) console.log(`poi-meta merkleRoot: ${result.poiMerkleRoot}`);
    if (result.knowledgeMerkleRoot) {
      console.log(`knowledge merkleRoot: ${result.knowledgeMerkleRoot}`);
    }
  }
} catch (err) {
  console.error(
    abort.signal.aborted
      ? "POI import cancelled."
      : `POI import: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exitCode = abort.signal.aborted ? 130 : 1;
}
