#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { importDemToAtlas, type DemInputSource } from "../packages/dem/src/import";

const help = `Import GeoTIFF elevation raster(s) (e.g. Copernicus GLO-30) into a standalone .atlas v4 DEM1 archive.

bun scripts/import-dem.ts --input FILE.tif [--input FILE2.tif ...] --output NEW.atlas [options]

Options:
  --input PATH         Input GeoTIFF elevation file (repeatable for multi-tile mosaics)
  --output PATH        Output .atlas v4 file (never overwrites existing files)
  --id ID              DEM layer ID (default: glo30 -> family dem:glo30)
  --name NAME          Archive display name
  --min-zoom Z         Minimum Web Mercator zoom (default: 0)
  --max-zoom Z         Maximum Web Mercator zoom (default: 12)
  --scale-mm N         Vertical quantization step in mm (default: 100 = 0.1 m)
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
      input: { type: "string", multiple: true },
      output: { type: "string" },
      id: { type: "string" },
      name: { type: "string" },
      "min-zoom": { type: "string" },
      "max-zoom": { type: "string" },
      "scale-mm": { type: "string" },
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
  const inputs = v.input ?? [];
  if (inputs.length === 0) {
    throw new Error("Provide at least one --input FILE.tif; see --help");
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

  const sources: DemInputSource[] = inputs.map((path) => ({
    kind: "geotiff-file",
    path,
  }));

  let lastReport = 0;
  const result = await importDemToAtlas({
    sources,
    output: v.output,
    id: v.id,
    name: v.name,
    minZoom: v["min-zoom"] !== undefined ? Number(v["min-zoom"]) : undefined,
    maxZoom: v["max-zoom"] !== undefined ? Number(v["max-zoom"]) : undefined,
    scaleMm: v["scale-mm"] !== undefined ? Number(v["scale-mm"]) : undefined,
    bounds,
    sourceUrl: v["source-url"],
    attribution: v.attribution,
    license: v.license,
    shard: v.shard,
    maxBytes: v["max-mib"] !== undefined ? Number(v["max-mib"]) * 1024 ** 2 : undefined,
    signal: abort.signal,
    progress: (done, total) => {
      const now = performance.now();
      if (done < total && now - lastReport < 1000) return;
      lastReport = now;
      console.error(
        `dem-import: ${done.toLocaleString()}/${total.toLocaleString()} tiles (${((100 * done) / Math.max(1, total)).toFixed(1)}%)`,
      );
    },
  });

  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Imported DEM1 family ${result.familyId}: ${result.tileCount.toLocaleString()} tiles (z${result.minZoom}–z${result.maxZoom})`,
    );
    console.log(
      `${(result.bytes / 1024 ** 2).toFixed(2)} MiB → ${result.outputPath}`,
    );
    console.log(`merkleRoot: ${result.merkleRoot}`);
    console.log(`directoryRootHash: ${result.directoryRootHash}`);
  }
} catch (err) {
  console.error(
    abort.signal.aborted
      ? "DEM import cancelled."
      : `DEM import: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exitCode = abort.signal.aborted ? 130 : 1;
}
