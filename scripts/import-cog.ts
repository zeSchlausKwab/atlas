#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  SENTINEL2_CLOUDLESS_DEFAULTS,
  importCog,
  type CogImportOptions,
  type SupportedGeoCrs,
} from "../packages/raster/src/cog-import";
import type { RasterLayer } from "../packages/format/src/raster";

const help = `Import an RGB/RGBA GeoTIFF or Cloud-Optimized GeoTIFF into a standalone ATLAS v4 archive.

bun scripts/import-cog.ts --input SCENE.tif --output SCENE.atlas --attribution TEXT --license TEXT [options]
bun scripts/import-cog.ts --preset sentinel2 --input S2.tif --output S2.atlas [options]

Options:
  --input FILE             Input GeoTIFF / Cloud-Optimized GeoTIFF (strips or tiles, uncompressed or deflate)
  --output NEW.atlas       Output standalone .atlas v4 file (must not already exist)
  --preset sentinel2       Apply Sentinel-2 Cloudless defaults (id=sentinel2, z0..13, webp, CC-BY-4.0, EOX attribution)
  --id ID                  Raster layer ID (default: imagery)
  --name NAME              Layer display name
  --kind imagery|shaded-relief  Visual raster kind (default: imagery)
  --encoding webp|png      Tile encoding (default: webp)
  --webp-backend pure|cwebp WebP encoder backend (default: pure deterministic lossless VP8L)
  --webp-quality N         Lossy quality (0-100) when --webp-backend cwebp --webp-lossy is set
  --webp-lossy             Use lossy WebP compression with --webp-backend cwebp
  --tile-size 256|512      Tile dimension in pixels (default: 256)
  --min-zoom N             Minimum zoom level (default: 0)
  --max-zoom N             Maximum zoom level (default: derived from GeoTIFF resolution)
  --crs EPSG:XXXX          Override detected GeoTIFF CRS (EPSG:4326, EPSG:3857, EPSG:326XX, EPSG:327XX)
  --attribution TEXT       Required source attribution (unless --preset sentinel2)
  --license TEXT           Required source licence (unless --preset sentinel2)
  --source-url URL         Canonical source URL recorded in provenance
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
      "webp-lossy": { type: "boolean" },
      ...Object.fromEntries(
        [
          "input",
          "output",
          "preset",
          "id",
          "name",
          "kind",
          "encoding",
          "webp-backend",
          "webp-quality",
          "tile-size",
          "min-zoom",
          "max-zoom",
          "crs",
          "attribution",
          "license",
          "source-url",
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
  if (!input || !output)
    throw new Error("Provide both --input SCENE.tif and --output NEW.atlas");

  const preset = str("preset");
  if (preset && preset !== "sentinel2")
    throw new Error(`Unknown preset '${preset}'; supported: sentinel2`);
  const defaults = preset === "sentinel2" ? SENTINEL2_CLOUDLESS_DEFAULTS : undefined;

  const attribution = str("attribution") ?? defaults?.attribution;
  const license = str("license") ?? defaults?.license;
  if (!attribution || !license)
    throw new Error("Provide --attribution and --license (or --preset sentinel2)");

  const encoding = (str("encoding") ?? defaults?.encoding ?? "webp") as RasterLayer["encoding"];
  if (encoding !== "webp" && encoding !== "png")
    throw new Error("CLI supports --encoding webp or png");

  const kind = (str("kind") ?? defaults?.kind ?? "imagery") as RasterLayer["kind"];
  if (kind !== "imagery" && kind !== "shaded-relief")
    throw new Error("--kind must be imagery or shaded-relief");

  const tileSizeRaw = str("tile-size");
  const tileSize = tileSizeRaw ? Number(tileSizeRaw) : (defaults?.tileSize ?? 256);
  if (tileSize !== 256 && tileSize !== 512)
    throw new Error("--tile-size must be 256 or 512");

  const webpBackend = (str("webp-backend") ?? "pure") as "pure" | "cwebp";
  if (webpBackend !== "pure" && webpBackend !== "cwebp")
    throw new Error("--webp-backend must be pure or cwebp");

  const mib = str("max-mib");
  const maxBytes =
    mib === undefined ? Number.MAX_SAFE_INTEGER : Number(mib) * 1024 ** 2;

  const options: CogImportOptions = {
    id: str("id") ?? defaults?.id,
    name: str("name") ?? defaults?.name,
    kind,
    encoding,
    tileSize,
    minZoom:
      str("min-zoom") !== undefined ? Number(str("min-zoom")) : defaults?.minZoom,
    maxZoom:
      str("max-zoom") !== undefined ? Number(str("max-zoom")) : defaults?.maxZoom,
    crs: str("crs") as SupportedGeoCrs | undefined,
    attribution,
    license,
    sourceUrl: str("source-url"),
    webpBackend,
    webpLossless: !v["webp-lossy"],
    webpQuality:
      str("webp-quality") !== undefined ? Number(str("webp-quality")) : undefined,
  };

  let lastPhase = "";
  let lastLog = 0;
  const result = await importCog(
    input,
    output,
    options,
    maxBytes,
    abort.signal,
    (p) => {
      const now = performance.now();
      if (
        p.phase === lastPhase &&
        lastLog &&
        now - lastLog < 1000 &&
        p.completed !== p.total
      )
        return;
      lastPhase = p.phase;
      lastLog = now;
      console.error(
        `${p.phase}: ${p.completed.toLocaleString()}/${p.total.toLocaleString()}`,
      );
    },
  );

  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Imported COG: ${result.layer.name} (${result.width}x${result.height} ${result.crs})\n` +
        `${result.tiles.toLocaleString()} tiles · ${result.layer.encoding.toUpperCase()} ${result.layer.tileSize}px · z${result.layer.minZoom}–${result.layer.maxZoom}\n` +
        `${(result.size / 1024 ** 2).toFixed(2)} MiB → ${result.output}`,
    );
  }
} catch (e) {
  console.error(
    abort.signal.aborted
      ? "COG import cancelled; input preserved."
      : `COG import: ${e instanceof Error ? e.message : e}`,
  );
  process.exitCode = abort.signal.aborted ? 130 : 1;
}
