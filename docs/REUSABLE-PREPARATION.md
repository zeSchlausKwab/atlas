# Reusable OSM preparation

Atlas keeps a reusable preparation store beside the server's build workspaces.
The original, verified PBF remains the source of truth. A changed map area,
zoom range or capability selection can reuse a compatible extract and its
indexed source geometry without repeating extraction and source assembly.
Every output is still a self-contained `.atlas` file; clients do not need this
store, the PBF or access to the host's filesystem.

```mermaid
flowchart LR
  P[Verified OSM PBF snapshot] --> E[Covering extract]
  P --> W[Filtered world input]
  E --> S[Indexed source geometry and semantics]
  W --> S
  E --> R[Per-map routing graph]
  S --> D[Selected display tiles]
  S --> Q[Search, labels, peaks and boundaries]
  S --> O[Selected source objects]
  R --> A[Self-contained .atlas]
  D --> A
  Q --> A
  O --> A
```

The extract and indexed source stage are shared. Output stages keep the existing
per-job checkpoints. This first implementation does not cache arbitrary
capability builders, share routing graph compilation, or provide a query service
over the entire planet. The first extraction still reads the source PBF, and
the first source import still resolves references and assembles geometry.

## What is reused

| Stage            | Identity and reuse rule                                                                                                                  | Contents                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Regional extract | Original PBF SHA-256, Osmium executable SHA-256, recipe version, extraction strategy and bounds                                          | All object types/tags retained by the smart extract, including referenced geometry and boundary relations                          |
| Indexed source   | Original source SHA-256, input PBF SHA-256, native importer executable SHA-256, schema/recipe version, retention profile and input scope | Source geometry, administrative boundaries, location/address/street records, places, tagged peaks and optional generic OSM objects |
| World input      | Existing world-filter cache, kept separate from regional extracts                                                                        | Boundaries, places and water with referenced geometry; its filtered scope is recorded in the shared source receipt                 |

A regional request chooses the smallest completed compatible extract whose
bounds contain the requested area, including routing padding. The choice is
pinned in the job's `shared-input.json` before work starts. A later cache addition
cannot change that job's input on resume. Final map selection still applies its
own polygon and capability filters.

For source-detail stages, identity excludes the output name, selected display
layers, zooms and output polygon. Compact world profiles additionally pin maximum
zoom, administrative depth and selected families because these change retained
geometry. It includes the actual input's coverage and retention.
Full-object and minimal-object modes currently require exact matches: the native
importer also assembles extra semantic relations in full-object mode, so these
are not interchangeable views. A filtered world stage cannot masquerade as a
complete generic source. New compiler binaries create new entries; they do not
overwrite old ones.

## Compact world maps

The two low-zoom OSM world presets filter selected roots before expanding their
geometry references, then simplify features before writing the reusable source
store. They do not require a whole-planet source database. Filtered PBF and source
stages have exact profile identities, separate from source-detail artifacts.
See [compact world preparation](COMPACT-WORLD-PREPARATION.md) for selection rules,
precision metadata, estimates, limitations and the measured local rehearsal.

## Retention and future capabilities

The native source database already has spatially indexed source features and
locations. Sharing it preserves those reusable records rather than discarding
them after each archive. This change does not introduce another public map format.

With generic objects selected, the current importer retains tagged nodes, ways
and relations, original tags, ordered references and relation roles. A regression
fixture verifies a previously unknown `custom:future` tag survives. This supports
later host-defined analysis without requiring every tag to become a built-in
display layer.

Each receipt describes retention and omissions. These are significant:

- Untagged coordinate nodes are used to resolve geometry but are not independently
  retained as generic objects. Per-object OSM timestamps/versions are not retained.
- Missing members and unsupported area assembly remain reported limitations.
  Extract coverage does not imply complete topology outside its area.
- “Highest peak” means the highest retained mapped peak with a known tagged
  elevation. It does not imply an elevation model or knowledge of unmapped peaks.
- Routing continues to read the retained PBF to build its graph. Source tables
  alone do not replace routing restrictions, connectivity and profile processing.
- Imagery, elevation models and other external sources require separate provenance.

Future custom capabilities should declare required retention, preparation
implementation/version, output data families and schema, callable operation
contracts, coverage/completeness, and crop/composition behavior. The store's
versioned stage recipes and retention metadata provide the preparation foundation.
Unknown tags are retained only when their input scope and profile include them;
an extension must not interpret missing data as a complete negative answer.

Custom code execution, installation, sandbox/resource budgets and snippet
distribution are future work. Existing archive extension contracts remain in
[EXTENSIONS.md](EXTENSIONS.md). Receiving a map or discovering an offer never
authorizes execution of a preparation recipe. A recipe here is metadata for
locally installed builders, not executable code.

## Location, capacity and lifecycle

New server PBF preparations use the store automatically. The default is
`.osm-preparation` beside the individual local workspaces (`dirname(work)`),
so deleting a job's workspace does not delete shared data. NAS-assisted jobs
still put writable SQLite on the local working disk; sequential archive payloads
can use the configured NAS. Merely enabling NAS assistance does not move this
store there.

Set `ATLAS_PREPARATION_STORE=/absolute/local/disk/osm-preparation` to use a
different shared local disk. Keep the directory outside individual job workspaces
and on a filesystem with reliable SQLite locking. SMB/GVFS/NAS databases are not
supported by this implementation. `ATLAS_PREPARATION_STORE=off` disables new shared
preparations. Avoid changing this setting or deleting entries while jobs run.

New small PBF jobs also use the bounded compiler so they can participate in reuse.
Existing legacy regional checkpoints keep their original pipeline; completed
per-job source stages remain usable. The standalone low-level compiler can opt
in with `PartitionedOptions.preparationStore`. Capability amendments currently
retain their separate per-job preparation path.

The store trades persistent disk usage for repeated CPU/I/O savings. There is no
automatic eviction in this slice. Free-space guards apply to the shared store's
volume independently of the job/output volume. The existing UI planning ranges
do not yet predict cache hits or include a separate persistent-store allowance.
Use the management command and filesystem free space to review capacity.

Each entry contains:

```text
<recipe-sha256>/
  receipt.json       # ready only after complete output and SHA-256 verification
  artifact           # extracted PBF or native SQLite database
  lease.sqlite       # per-entry interprocess lock
  work/              # resumable work until successful publication
```

Receipts are published with an atomic rename. Reuse checks both byte length and
the complete SHA-256; it avoids rebuilding, but still reads the artifact to
verify it. Corrupted entries fail explicitly and require removal before retry.
Interrupted native source imports retain committed checkpoints. Interrupted
Osmium extraction starts that extraction again. Completed `.atlas` stage receipts
continue to protect downstream recovery.

A consumer holds the entry lease while using it. Another consumer waits; manual
eviction refuses an active lease. SQLite releases the lease after its owner
process exits, with no stale PID lock to remove. The host must still terminate
orphaned native subprocesses after a hard worker crash before recovering that
job; the lease is not a subprocess supervisor. Normal cancellation kills the
compiler process group. A per-entry lease currently serializes builds using the
same entry; concurrent immutable readers are a later optimization.

```sh
bun run preparation:store list --store /absolute/local/disk/osm-preparation
bun run preparation:store verify ENTRY_SHA256 --store /absolute/local/disk/osm-preparation
bun run preparation:store remove ENTRY_SHA256 --store /absolute/local/disk/osm-preparation
```

`list` reports receipts and total completed artifact bytes; unfinished work,
lease files and journals can use additional space. `verify` performs a full
checksum without rebuilding. `remove` deletes only the derived entry, leaving
the lock file in place to avoid competing lock domains. It never deletes the
original PBF or finished Atlas maps. A later build may recreate the entry.

## Verification

```sh
cargo build --release --locked -p atlas-osm-import --bins
bun test tests/preparation-store.test.ts tests/prepared-source.test.ts tests/cached-build.test.ts
bun run verify:reusable-preparation --input data/liechtenstein.osm.pbf --keep
```

The verifier accepts `--bounds west,south,east,north` for another source. It
creates its own temporary store and build directories, leaves the input
unchanged, and removes its outputs unless `--keep` is supplied. It prepares one
map, builds a smaller map with different capabilities, asserts reuse, and
compares every block hash with a fresh compilation of that smaller selection
from the same extracted PBF.

The local Liechtenstein rehearsal used a 3,463,632-byte input. The first map
took 13.58 s; the smaller warm map took 2.32 s. Shared completed artifacts used
47,540,816 bytes, including one indexed source database. Every warm output block
matched the fresh compilation. These maps have different output sizes, so the
timings demonstrate the workflow and are not a controlled speedup measurement
or a planet-scale forecast.

Tests also cover unfamiliar tags, separate retention profiles, filtered input
scope, source/compiler/version invalidation, corruption refusal, cancellation,
retry, active-entry eviction, worker lock release after SIGKILL, and a changed
selection that adds walking routing while reusing the source stage.
