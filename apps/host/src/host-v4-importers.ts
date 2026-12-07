import {
  buildCogImportCommand,
  buildDemImportCommand,
  buildGtfsImportCommand,
  buildPoiImportCommand,
  createCopyControl,
  nextCopyTargetId,
} from "./host-v4-helpers";

interface FieldSpec {
  key: string;
  label: string;
  placeholder: string;
  value: string;
  type?: "text" | "select";
  options?: Array<{ value: string; label: string }>;
}

interface ImporterCardSpec {
  id: string;
  accent: "emerald" | "violet" | "cyan" | "amber";
  familyBadge: string;
  codecBadge: string;
  title: string;
  summary: string;
  compositionNote: string;
  fields: FieldSpec[];
  buildCommand: (values: Record<string, string>) => string;
}

const IMPORTER_CARDS: readonly ImporterCardSpec[] = [
  {
    id: "dem1",
    accent: "emerald",
    familyBadge: "dem:glo30",
    codecBadge: "DEM1 · zstd · 258×258",
    title: "GeoTIFF Terrain (Copernicus GLO-30)",
    summary:
      "Compile GeoTIFF elevation rasters into seamless 1px-overlapped DEM1 tiles for GPU 3D terrain meshes, live contours/hillshade, elevation profiles, and slope-aware RCL4 routing.",
    compositionNote:
      "Built once as an independent family root — stays 100% cached across monthly OSM updates.",
    fields: [
      {
        key: "input",
        label: "GeoTIFF path",
        placeholder: "data/copernicus-glo30.tif",
        value: "data/copernicus-glo30.tif",
      },
      {
        key: "output",
        label: "Output .atlas",
        placeholder: "data/terrain-glo30.atlas",
        value: "data/terrain-glo30.atlas",
      },
      {
        key: "id",
        label: "Layer ID",
        placeholder: "glo30",
        value: "glo30",
      },
      {
        key: "maxZoom",
        label: "Max zoom",
        placeholder: "12",
        value: "12",
      },
      {
        key: "shard",
        label: "Optional z5 shard",
        placeholder: "z5/17/11",
        value: "z5/17/11",
      },
    ],
    buildCommand: (v) =>
      buildDemImportCommand({
        input: v.input ?? "",
        output: v.output ?? "",
        id: v.id,
        maxZoom: v.maxZoom,
        shard: v.shard,
      }),
  },
  {
    id: "poi1",
    accent: "violet",
    familyBadge: "poi-meta · knowledge",
    codecBadge: "POI1 / KNO1 · zstd",
    title: "Rich POI Metadata & Offline Knowledge",
    summary:
      "Extract opening_hours, phone, website, wheelchair, alpine hut beds, and optional multilingual Wikidata/Wikipedia summaries from an OSM source SQLite DB without shipping raw objects.",
    compositionNote:
      "Composes dynamically with any display/nav shard for instant offline tap sheets and AI chat context.",
    fields: [
      {
        key: "source",
        label: "Source SQLite DB",
        placeholder: "data/source.sqlite",
        value: "data/source.sqlite",
      },
      {
        key: "wikidata",
        label: "Wikidata JSONL (optional)",
        placeholder: "data/wikidata-summaries.jsonl",
        value: "data/wikidata-summaries.jsonl",
      },
      {
        key: "output",
        label: "Output .atlas",
        placeholder: "data/poi-knowledge.atlas",
        value: "data/poi-knowledge.atlas",
      },
      {
        key: "shard",
        label: "Optional z5 shard",
        placeholder: "z5/17/11",
        value: "z5/17/11",
      },
    ],
    buildCommand: (v) =>
      buildPoiImportCommand({
        source: v.source ?? "",
        wikidata: v.wikidata,
        output: v.output ?? "",
        shard: v.shard,
      }),
  },
  {
    id: "cog",
    accent: "cyan",
    familyBadge: "raster:sentinel2",
    codecBadge: "GeoTIFF / COG · WebP / AVIF",
    title: "Modern Satellite & Aerial Imagery (COG)",
    summary:
      "Tile EPSG:4326, EPSG:3857, or UTM GeoTIFFs & Cloud-Optimized GeoTIFFs (e.g. Sentinel-2 Cloudless 10m z0–13) into compact WebP/PNG (or AVIF via pluggable encoder) raster family archives.",
    compositionNote:
      "35–50% smaller than PNG/JPEG over FIPS; layers seamlessly over vector shards with per-layer opacity.",
    fields: [
      {
        key: "preset",
        label: "Recipe preset",
        placeholder: "",
        value: "sentinel2",
        type: "select",
        options: [
          { value: "sentinel2", label: "Sentinel-2 Cloudless (z0–13 · WebP)" },
          { value: "custom", label: "Custom GeoTIFF / COG" },
        ],
      },
      {
        key: "encoding",
        label: "Tile encoding",
        placeholder: "",
        value: "webp",
        type: "select",
        options: [
          { value: "webp", label: "WebP (deterministic VP8L)" },
          { value: "png", label: "PNG (lossless)" },
        ],
      },
      {
        key: "input",
        label: "GeoTIFF / COG path",
        placeholder: "data/sentinel2-cloudless.tif",
        value: "data/sentinel2-cloudless.tif",
      },
      {
        key: "output",
        label: "Output .atlas",
        placeholder: "data/sentinel2-cloudless.atlas",
        value: "data/sentinel2-cloudless.atlas",
      },
    ],
    buildCommand: (v) =>
      buildCogImportCommand({
        preset: v.preset === "custom" ? "custom" : "sentinel2",
        encoding: v.encoding === "png" ? "png" : "webp",
        input: v.input ?? "",
        output: v.output ?? "",
      }),
  },
  {
    id: "gtf1",
    accent: "amber",
    familyBadge: "transit:gtfs",
    codecBadge: "GTF1 · RAPTOR · validUntil",
    title: "Public Transit Timetables (GTFS)",
    summary:
      "Compile standard GTFS .zip or directory feeds into compact zero-copy GTF1 schedule buckets with synthesized walking footpaths for offline RAPTOR transit routing.",
    compositionNote:
      "Declares validFrom/validUntil so schedules rotate every 2–12 weeks without touching OSM or DEM1 roots.",
    fields: [
      {
        key: "input",
        label: "GTFS zip or directory",
        placeholder: "data/wiener-linien-gtfs.zip",
        value: "data/wiener-linien-gtfs.zip",
      },
      {
        key: "output",
        label: "Output .atlas",
        placeholder: "data/transit-vienna.atlas",
        value: "data/transit-vienna.atlas",
      },
      {
        key: "feed",
        label: "Feed ID",
        placeholder: "wiener-linien",
        value: "wiener-linien",
      },
      {
        key: "validUntil",
        label: "Valid until (optional)",
        placeholder: "2026-12-31",
        value: "",
      },
      {
        key: "attribution",
        label: "Attribution",
        placeholder: "Wiener Linien",
        value: "Wiener Linien",
      },
      {
        key: "license",
        label: "Licence",
        placeholder: "CC-BY-4.0",
        value: "CC-BY-4.0",
      },
    ],
    buildCommand: (v) =>
      buildGtfsImportCommand({
        input: v.input ?? "",
        output: v.output ?? "",
        feed: v.feed ?? "",
        attribution: v.attribution ?? "",
        license: v.license ?? "",
        validUntil: v.validUntil,
      }),
  },
];

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  cls?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

export function startV4Importers() {
  const grid = document.getElementById("v4-importers-grid");
  if (!grid) return;
  grid.replaceChildren();

  for (const spec of IMPORTER_CARDS) {
    const card = node("article", "", "v4-importer-card");
    card.dataset.accent = spec.accent;
    card.dataset.importer = spec.id;

    const badges = node("div", "", "v4-importer-badges");
    badges.append(
      node("code", spec.familyBadge, "v4-family-id"),
      node("span", spec.codecBadge, "v4-meta-chip v4-chip-codec"),
    );

    const title = node("h4", spec.title);
    const summary = node("p", spec.summary, "v4-importer-summary");
    const note = node("p", spec.compositionNote, "quiet v4-importer-note");

    const values: Record<string, string> = Object.fromEntries(
      spec.fields.map((f) => [f.key, f.value]),
    );

    const cmdId = nextCopyTargetId(`v4-cmd-${spec.id}`);
    const cmdCode = node("code", spec.buildCommand(values));
    cmdCode.id = cmdId;
    const cmdPre = node("pre", "", "v4-importer-cmd");
    cmdPre.tabIndex = 0;
    cmdPre.append(cmdCode);

    const updateCommand = () => {
      cmdCode.textContent = spec.buildCommand(values);
    };

    const formDetails = node("details", "", "v4-accordion v4-importer-options");
    formDetails.append(node("summary", "Customize CLI flags"));
    const fieldsGrid = node("div", "", "v4-importer-fields");
    for (const f of spec.fields) {
      const label = node("label", "", "v4-importer-field");
      label.append(node("span", f.label));
      if (f.type === "select" && f.options) {
        const sel = document.createElement("select");
        sel.dataset.field = f.key;
        for (const opt of f.options) sel.add(new Option(opt.label, opt.value));
        sel.value = f.value;
        sel.onchange = () => {
          values[f.key] = sel.value;
          updateCommand();
        };
        label.append(sel);
      } else {
        const input = document.createElement("input");
        input.type = "text";
        input.value = f.value;
        input.placeholder = f.placeholder;
        input.dataset.field = f.key;
        input.spellcheck = false;
        input.oninput = () => {
          values[f.key] = input.value;
          updateCommand();
        };
        label.append(input);
      }
      fieldsGrid.append(label);
    }
    formDetails.append(fieldsGrid);

    const actions = node("div", "", "v4-importer-actions");
    const copyControl = createCopyControl(
      cmdId,
      `Copy ${spec.title} CLI command`,
      "Copy CLI command",
    );
    const uploadJump = node("button", "Upload finished .atlas ↑", "v4-upload-jump");
    uploadJump.type = "button";
    uploadJump.onclick = () => {
      const fileInput = document.getElementById(
        "imports-files",
      ) as HTMLInputElement | null;
      const importsSection = document.getElementById("imports");
      importsSection?.scrollIntoView({ block: "start", behavior: "smooth" });
      fileInput?.focus();
    };
    actions.append(copyControl, uploadJump);

    card.append(
      badges,
      title,
      summary,
      note,
      cmdPre,
      formDetails,
      actions,
    );
    grid.append(card);
  }
}
