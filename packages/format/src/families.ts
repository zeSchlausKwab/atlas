import type { Manifest } from "./index";
import type { BlockCodec, TilePackDescriptor } from "./merkle";

/** Descriptive data contract only. A descriptor never installs or executes code. */
export interface DataFamily {
  id: string;
  version: 1;
  schema: { id: string; version: number };
  encoding: string;
  blockPrefix: string;
  coverage: {
    bounds: [number, number, number, number];
    minZoom?: number;
    maxZoom?: number;
  };
  provenance: {
    url: string;
    fingerprint?: string;
    attribution: string;
    license?: string;
  };
  dependencies: Array<{ id: string; fingerprint: string }>;
}

/** ATLAS v4 family descriptor carrying deterministic content identity (`merkleRoot`)
 *  and archive-local `FAM1` root directory location for block-aligned FIPS delivery. */
export interface DataFamilyV4 extends DataFamily {
  /** Deterministic SHA-256 Merkle root of logical keys + payload hashes ONLY
   *  (independent of file byte offsets, archive name, or sibling families). */
  merkleRoot: string;
  /** Exact stored payload byte total and block count for this family. */
  bytes: number;
  blockCount: number;
  /** FIPS/directory root blob hash (compressed FAM1) for
   *  direct block-aligned Merkle traversal over FIPS port 39020. */
  directoryRootHash: string;
  /** Byte offset of the compressed FAM1 root blob relative to HEADER_SIZE (32). */
  directoryRootOffset: number;
  directoryRootLength: number;
  directoryRootCodec: BlockCodec;
  /** Optional pack granularity for spatial tile families (e.g. { minZoom: 14, packSize: 4 }). */
  tilePack?: TilePackDescriptor;
}

const key = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/;
const HASH_RE = /^[a-f0-9]{64}$/;

export function validateFamilies(
  value: unknown,
): asserts value is DataFamily[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 256)
    throw new Error("Invalid family catalog");
  const ids = new Set<string>(),
    prefixes: string[] = [];
  for (const f of value) {
    const b = f?.coverage?.bounds,
      p = f?.provenance;
    if (
      !f ||
      f.version !== 1 ||
      typeof f.id !== "string" ||
      !key.test(f.id) ||
      ids.has(f.id) ||
      !f.schema ||
      typeof f.schema.id !== "string" ||
      !key.test(f.schema.id) ||
      !Number.isInteger(f.schema.version) ||
      f.schema.version < 1 ||
      typeof f.encoding !== "string" ||
      !f.encoding ||
      typeof f.blockPrefix !== "string" ||
      !key.test(f.blockPrefix) ||
      !f.blockPrefix.endsWith("/") ||
      f.blockPrefix.includes("..") ||
      prefixes.some(
        (s) => s.startsWith(f.blockPrefix) || f.blockPrefix.startsWith(s),
      ) ||
      !Array.isArray(b) ||
      b.length !== 4 ||
      !b.every(Number.isFinite) ||
      b[0] < -180 ||
      b[2] > 180 ||
      b[1] < -90 ||
      b[3] > 90 ||
      b[0] >= b[2] ||
      b[1] >= b[3] ||
      !p ||
      typeof p.url !== "string" ||
      !p.url ||
      typeof p.attribution !== "string" ||
      (p.license !== undefined && typeof p.license !== "string") ||
      (p.fingerprint !== undefined && !HASH_RE.test(p.fingerprint)) ||
      !Array.isArray(f.dependencies) ||
      f.dependencies.some(
        (d: DataFamily["dependencies"][number]) =>
          !d ||
          typeof d.id !== "string" ||
          !key.test(d.id) ||
          !HASH_RE.test(d.fingerprint),
      )
    )
      throw new Error("Invalid family descriptor");
    const { minZoom, maxZoom } = f.coverage;
    if (
      (minZoom !== undefined || maxZoom !== undefined) &&
      (!Number.isInteger(minZoom) ||
        !Number.isInteger(maxZoom) ||
        minZoom < 0 ||
        maxZoom > 24 ||
        minZoom > maxZoom)
    )
      throw new Error("Invalid family zoom coverage");
    ids.add(f.id);
    prefixes.push(f.blockPrefix);
  }
}

export function validateFamiliesV4(
  value: unknown,
  minOffset: number,
  maxOffset: number,
): asserts value is DataFamilyV4[] {
  if (!Array.isArray(value)) throw new Error("Invalid v4 family catalog");
  validateFamilies(value);
  const ranges: Array<[number, number]> = [];
  for (const raw of value) {
    const f = raw as unknown as DataFamilyV4;
    if (
      typeof f.merkleRoot !== "string" ||
      !HASH_RE.test(f.merkleRoot) ||
      !Number.isSafeInteger(f.bytes) ||
      f.bytes < 0 ||
      !Number.isSafeInteger(f.blockCount) ||
      f.blockCount < 0 ||
      typeof f.directoryRootHash !== "string" ||
      !HASH_RE.test(f.directoryRootHash) ||
      !Number.isSafeInteger(f.directoryRootOffset) ||
      !Number.isSafeInteger(f.directoryRootLength) ||
      f.directoryRootOffset < minOffset ||
      f.directoryRootLength <= 0 ||
      f.directoryRootOffset + f.directoryRootLength > maxOffset ||
      (f.directoryRootCodec !== "zstd" && f.directoryRootCodec !== "gzip")
    ) {
      throw new Error("Invalid v4 family Merkle descriptor");
    }
    if (f.tilePack !== undefined) {
      if (
        !f.tilePack ||
        typeof f.tilePack !== "object" ||
        !Number.isInteger(f.tilePack.minZoom) ||
        f.tilePack.minZoom < 0 ||
        f.tilePack.minZoom > 24 ||
        (f.tilePack.packSize !== 4 && f.tilePack.packSize !== 8)
      ) {
        throw new Error("Invalid v4 family tilePack descriptor");
      }
    }
    const start = f.directoryRootOffset;
    const end = start + f.directoryRootLength;
    for (const [rs, re] of ranges) {
      if (start < re && rs < end)
        throw new Error("Overlapping v4 family directory root ranges");
    }
    ranges.push([start, end]);
  }
}

const builtIn = (id: string) =>
  /^(raster:|tile:|routing:)/.test(id) ||
  [
    "labels",
    "search",
    "features",
    "boundaries",
    "boundary-display",
    "ai-scene",
    "objects",
    "query",
    "ocean",
  ].includes(id);

function stripV4Fields(f: DataFamily): DataFamily {
  return {
    id: f.id,
    version: f.version,
    schema: { id: f.schema.id, version: f.schema.version },
    encoding: f.encoding,
    blockPrefix: f.blockPrefix,
    coverage: {
      bounds: [...f.coverage.bounds] as [number, number, number, number],
      ...(f.coverage.minZoom !== undefined ? { minZoom: f.coverage.minZoom } : {}),
      ...(f.coverage.maxZoom !== undefined ? { maxZoom: f.coverage.maxZoom } : {}),
    },
    provenance: { ...f.provenance },
    dependencies: f.dependencies.map((d) => ({ ...d })),
  };
}

/** Rebuilds known family descriptors from authoritative manifest metadata; preserves extension descriptors. */
export function familyCatalog(m: Omit<Manifest, "snapshot">): DataFamily[] {
  const result: DataFamily[] = (m.families ?? [])
    .filter((f) => !builtIn(f.id))
    .map(stripV4Fields);
  const add = (
    id: string,
    blockPrefix: string,
    encoding: string,
    schemaVersion = 1,
    fingerprint = m.source.sha256,
  ) =>
    result.push({
      id,
      version: 1,
      schema: { id: `atlas/${id.split(":")[0]}`, version: schemaVersion },
      encoding,
      blockPrefix,
      coverage: { bounds: [...m.bounds] },
      provenance: {
        url: m.source.url,
        attribution: m.source.attribution,
        fingerprint,
      },
      dependencies: [],
    });
  for (const l of m.tileLayers ?? []) {
    add(`tile:${l}`, `tile/${l}/`, "atlas-vector");
    Object.assign(result.at(-1)!.coverage, {
      minZoom: m.minZoom,
      maxZoom: m.maxZoom,
    });
  }
  if (m.capabilities.includes("ocean-basemap")) {
    add("ocean", "ocean/", "osl1");
    Object.assign(result.at(-1)!.coverage, {
      minZoom: m.minZoom,
      maxZoom: m.maxZoom,
    });
  }
  if (m.capabilities.includes("boundary-rendering"))
    add("boundary-display", "boundary-display/", "atlas-boundary-lines");
  if (m.capabilities.includes("map-labels"))
    add("labels", "labels/", "atlas-labels");
  if (
    m.capabilities.some((c) =>
      ["location-search", "reverse-street"].includes(c),
    )
  )
    add("search", "search/", "atlas-search");
  if (m.capabilities.includes("ai-scene"))
    add("ai-scene", "ai-scene/", "atlas-water-scene");
  if (m.capabilities.includes("peak-query"))
    add("query", "query/", "atlas-query");
  for (const family of ["features", "objects", "boundaries"])
    if (
      family === "features"
        ? m.featureKinds?.some((k) => k !== "objects" && k !== "boundaries")
        : m.featureKinds?.includes(family as "objects" | "boundaries")
    )
      add(family, `${family}/`, "atlas-feature-pages", m.featureSchema ?? 1);
  if (!m.featureKinds && m.featureZoom !== undefined)
    add("features", "features/", "atlas-feature-pages", m.featureSchema ?? 1);
  for (const [mode, profile] of Object.entries(m.transport?.profiles ?? {}))
    add(
      `routing:${mode}`,
      `routing/${mode}/`,
      profile.codec,
      Number(profile.codec.at(-1)) || 2,
      m.transport?.federation?.sourceRevision ??
        m.transport?.graphSnapshot ??
        m.source.sha256,
    );
  for (const r of m.rasters ?? [])
    result.push({
      id: `raster:${r.id}`,
      version: 1,
      schema: { id: "atlas/raster", version: r.version },
      encoding: `${r.encoding}-${r.tileSize}-xyz`,
      blockPrefix: `raster/${r.id}/`,
      coverage: {
        bounds: [...r.bounds],
        minZoom: r.minZoom,
        maxZoom: r.maxZoom,
      },
      provenance: {
        ...r.source,
        fingerprint:
          r.source.sha256 ??
          r.registration?.sha256 ??
          r.provenance?.archiveSnapshot,
      },
      dependencies: [],
    });
  validateFamilies(result);
  return result;
}
