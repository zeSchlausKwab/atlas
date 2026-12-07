#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  importGtfs,
  type GtfsImportOptions,
} from "../packages/transit/src/gtfs-import";

const help = `Import a standard GTFS directory or .zip archive into a standalone ATLAS v4 GTF1 archive.

bun scripts/import-gtfs.ts --input FEED_DIR_OR_ZIP --output TRANSIT.atlas --feed FEED_ID --attribution TEXT --license TEXT [options]

Options:
  --input PATH             Input GTFS directory or .zip file
  --output NEW.atlas       Output standalone .atlas v4 file (must not already exist)
  --feed ID                Feed identifier under transit/<feed>/ (e.g. wiener-linien)
  --name NAME              Human display name for the feed
  --attribution TEXT       Required source attribution
  --license TEXT           Required source licence
  --source-url URL         Canonical source URL recorded in provenance
  --valid-from YYYY-MM-DD  Override feed validity start date
  --valid-until YYYY-MM-DD Override feed validity end date
  --transfer-radius M      Synthesized footpath transfer radius in meters (default: 350)
  --max-trips-per-bucket N Maximum trips per schedule bucket block (default: 2048)
  --max-mib MIB            Optional output ceiling in MiB
  --format json|md         Output format (default: md)
  --help                   Show this help`;

const abort = new AbortController();
process.on("SIGINT", () => abort.abort());
process.on("SIGTERM", () => abort.abort());

try {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      help: { type: "boolean" },
      ...Object.fromEntries(
        [
          "input",
          "output",
          "feed",
          "name",
          "attribution",
          "license",
          "source-url",
          "valid-from",
          "valid-until",
          "transfer-radius",
          "max-trips-per-bucket",
          "max-mib",
          "format",
        ].map((k) => [k, { type: "string" as const }]),
      ),
    },
  });

  const v = parsed.values as Record<string, string | boolean | undefined>;
  if (v.help) {
    console.log(help);
    process.exit(0);
  }
  const str = (key: string) =>
    typeof v[key] === "string" ? (v[key] as string) : undefined;

  const format = str("format") ?? "md";
  if (format !== "json" && format !== "md")
    throw new Error("--format must be json or md");

  const input = str("input");
  const output = str("output");
  const feedId = str("feed");
  const attribution = str("attribution");
  const license = str("license");
  if (!input || !output || !feedId || !attribution || !license) {
    throw new Error(
      "Provide --input, --output, --feed, --attribution, and --license; see --help",
    );
  }

  const mib = str("max-mib");
  const maxBytes =
    mib === undefined ? Number.MAX_SAFE_INTEGER : Number(mib) * 1024 ** 2;

  const options: GtfsImportOptions = {
    feedId,
    feedName: str("name"),
    attribution,
    license,
    sourceUrl: str("source-url"),
    validFrom: str("valid-from"),
    validUntil: str("valid-until"),
    transferWalkRadiusMeters:
      str("transfer-radius") !== undefined
        ? Number(str("transfer-radius"))
        : undefined,
    maxTripsPerBucket:
      str("max-trips-per-bucket") !== undefined
        ? Number(str("max-trips-per-bucket"))
        : undefined,
  };

  const result = await importGtfs(
    input,
    output,
    options,
    maxBytes,
    abort.signal,
    (p) => {
      if (p.completed === p.total) {
        console.error(`${p.phase}: ${p.completed}/${p.total}`);
      }
    },
  );

  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Imported GTFS: ${result.feedName} (${result.feedId})\n` +
        `Valid: ${result.validFrom} .. ${result.validUntil}\n` +
        `${result.counts.stops.toLocaleString()} stops · ${result.counts.routes.toLocaleString()} routes · ${result.counts.patterns.toLocaleString()} patterns · ${result.counts.trips.toLocaleString()} trips · ${result.counts.transfers.toLocaleString()} transfers\n` +
        `${(result.size / 1024 ** 2).toFixed(2)} MiB → ${result.output}`,
    );
  }
} catch (e) {
  console.error(
    abort.signal.aborted
      ? "GTFS import cancelled; input preserved."
      : `GTFS import: ${e instanceof Error ? e.message : e}`,
  );
  process.exitCode = abort.signal.aborted ? 130 : 1;
}
