import { Database } from "bun:sqlite";
import { realpath, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runCompiler } from "./process";
import type { WorldProfile } from "./world-profile";
import { PreparationStore, type PreparationRecipe } from "./preparation-store";

/** Explicit semantic schema version for source-store SQLite cache keys.
 * Bump only when SQLite schema or semantic extraction changes, not on binary rebuilds. */
export const PREPARED_SOURCE_SCHEMA_VERSION = "atlas-source-sqlite-v5";
export const PREPARED_SOURCE_IMPLEMENTATION = new Bun.CryptoHasher("sha256")
  .update(PREPARED_SOURCE_SCHEMA_VERSION)
  .digest("hex");

export interface SourceInputScope {
  kind: "provided-pbf" | "regional-extract" | "filtered-world";
  bounds?: [number, number, number, number];
  filters?: string[];
  worldProfile?: WorldProfile;
}
/** Source-stage retention is independent of the output map's display selection.
 * Full object retention is optional and explicit, never inferred from a layer.
 * Routing still reads the verified PBF; this database is not a routing graph.
 */
export async function preparedSource(o: {
  store: PreparationStore;
  input: string;
  inputHash: string;
  sourceHash: string;
  executable: string;
  objects: boolean;
  worldProfile?: WorldProfile;
  scope?: SourceInputScope;
  signal: AbortSignal;
  progress: (message: string) => void;
}) {
  const implementation = PREPARED_SOURCE_IMPLEMENTATION;
  const recipe = (objects: boolean): PreparationRecipe => ({
    stage: "osm-source",
    version: 1,
    source: o.sourceHash,
    implementation,
    inputs: { pbf: o.inputHash },
    parameters: {
      objects,
      ...(o.worldProfile ? { worldProfile: { ...o.worldProfile } } : {}),
    },
    retention: {
      schema: "atlas-source-sqlite-v5",
      input: JSON.parse(JSON.stringify(o.scope ?? { kind: "provided-pbf" })),
      geometry: o.worldProfile
        ? "compact-world-v1 generalized geometry; selected admin levels, major places and water; small water polygons omitted; no precise analytical geometry"
        : "whole source geometry; importer-reported missing members and unsupported areas",
      features: "display classes and administrative boundaries",
      locations: o.worldProfile
        ? o.worldProfile.places
          ? "named city/town nodes only"
          : "not retained"
        : "named locations, explicit addresses and source street geometry",
      peaks: o.worldProfile
        ? "not retained"
        : "mapped peaks with known or unknown tagged elevations",
      objects: objects
        ? "tagged nodes; all ways; relations with ordered references and original tags"
        : "not retained",
      omissions: [
        "per-object OSM versions and timestamps",
        "standalone untagged coordinate nodes",
        "external elevation and imagery",
      ],
      routing: "requires the input PBF; graph preparation remains separate",
    },
  });
  // Full-object mode also assembles additional semantic relations. Until the
  // importer separates those views, retain exact profile matching rather than
  // treating richer retention as an interchangeable geometric superset.
  const selected = recipe(o.objects);
  return o.store.acquire(
    selected,
    async (path, work, signal) => {
      // The receipt is the publication boundary. Keep the native cursor at a stable
      // path even if cancellation happens during the final checksum/publication.
      const database = path;
      const s = await stat(o.input);
      const location = JSON.stringify({
        path: await realpath(o.input),
        bytes: s.size,
        mtimeMs: s.mtimeMs,
      });
      const locationPath = join(work, "input.json");
      // Native cursors pin the physical file as well as its hash. If an identical
      // input moved, only unfinished derived work is discarded; receipts survive.
      if (
        (await Bun.file(locationPath).exists()) &&
        (await Bun.file(locationPath).text()) !== location
      ) {
        for (const suffix of [
          "",
          "-journal",
          "-wal",
          "-shm",
          ".coordinates",
          ".coordinates.fences",
        ])
          await rm(database + suffix, { force: true });
      }
      await Bun.write(locationPath, location);
      await runCompiler(
        [o.executable, o.input, database],
        dirname(o.executable),
        signal,
        o.progress,
        {
          ...process.env,
          TMPDIR: work,
          ATLAS_SOURCE_HASH: o.inputHash,
          ATLAS_SOURCE_OBJECTS: selected.parameters.objects ? "1" : "0",
          ATLAS_WORLD_PROFILE: o.worldProfile
            ? JSON.stringify(o.worldProfile)
            : "",
        },
      );
      const after = await stat(o.input);
      if (
        s.size !== after.size ||
        s.mtimeMs !== after.mtimeMs ||
        s.ino !== after.ino
      )
        throw new Error(
          "Input PBF changed while preparing its shared source store",
        );
      const db = new Database(database, { readonly: true });
      try {
        const state = db
          .query<
            { state: string },
            []
          >("SELECT state FROM source_checkpoint WHERE id=1")
          .get();
        const stats = db
          .query<
            { json: string },
            []
          >("SELECT json FROM metadata WHERE key='stats'")
          .get();
        if (!state || JSON.parse(state.state).stage !== 7 || !stats)
          throw new Error(
            "Source importer did not finish its indexed source stage",
          );
      } finally {
        db.close();
      }
      signal.throwIfAborted();
    },
    o.signal,
    o.progress,
  );
}
