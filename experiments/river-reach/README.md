# One reach in the Alte Donau

This pilot adds four selectively readable, hash-checked blocks to an ordinary Atlas map of Großes Gänsehäufel in Vienna. The map includes display tiles and exact selectable geometry. A model can read the small scene first and resolve a path only when drawing it. Consumers discover the optional family through `manifest.families`. It uses the existing feature read permission.

![The mapped pedestrian crossing, candidate passages and schematic passenger flows](comparison.png)

## Pilot results

DeepSeek-R1-Distill-Qwen-14B (Q4_K_M) ran locally with an 8,192-token context. Each task received one fresh conversation per representation. The model scored 9 of 11 fields in both arms. Prompt input fell from 5,907 tokens to 1,050. The full answers, token counts and weight identity are in [the six trial records](model-trials.json).

| Task | Feature lookups | Prepared scene | Observed behavior |
| --- | --- | --- | --- |
| Walking | 2/4 · 501 input tokens | 3/4 · 156 tokens | Both endorsed a straight cut across the notch. Only the prepared arm respected the closed exit. The geometry solver in both arms found the same 10.7 m crossing. |
| Water | 4/4 · 2,728 tokens | 4/4 · 472 tokens | Both picked west with the first test current and east with the reversed currents, located the bridge, and recognized the missing depth. |
| Drawing | 3/3 · 2,678 tokens | 2/3 · 422 tokens | Both gave the west and east flows widths of 8 and 2 pixels. The prepared arm incorrectly described the schematic lines as observed tracks. |

The layer added 2,883 bytes to an 84,453-byte baseline archive. Reading and reconstructing all three geometries took 38,521 bytes across 19 reads with feature lookups. Reading the prepared geometry took 11,579 bytes across six reads. These totals include opening the archive. A seven-run local measurement gave median retrieval and computation times of 183 ms and 0.93 ms respectively, excluding archive opening. Both warm readers transferred zero additional bytes. A caller that retains the derived result can also apply the gate, current and passenger changes directly in either arm.

For this reach the clear gain was context size and read cost. Three prompts on one model do not establish a general improvement in accuracy. The drawing export preserves its schematic provenance even when the model misidentifies it, and the geographic walking line comes from the validated solver.

## Reproduce

From the Atlas repository root, with Bun, project dependencies and the Osmium CLI installed, run:

```sh
bun run demo:river-reach
bun test tests/river-reach.test.ts
```

Open `data/river-reach/comparison.svg` for the illustrated result. The same directory contains baseline and prepared `.atlas` files, editable WGS84 path and flow GeoJSON, and the machine-readable comparison. The two archives carry identical ordinary display and feature payloads. The prepared archive opts into the extra scene family.

To add the pass to an existing compatible archive, specify an unused output filename. The input must cover the reach and retain the four named OSM features at source detail. The command publishes a new archive after copying and verifying the original blocks.

```sh
bun experiments/river-reach/prepare.ts data/river-reach/reach-features.atlas data/river-reach/amended.atlas
```

## What is in the file

| Block in `scene/river-reach/` | Meaning |
| --- | --- |
| `scene` | Schema version, source fingerprint, WGS84 anchors, OSM identities, relationships, access evidence, straight-line test, candidate path lengths in metres and explicit unknown hydrographic fields. |
| `walk` | Point-walker line within the mapped pedestrian polygon. |
| `west`, `east` | Two connected open-water polylines from the same southern anchor to the same northern anchor, each passing a different side of the island. |

The preparation pass checks that the island shares a complete interior ring with the water polygon, that the paving lies on the island, and which candidate line intersects the mapped elevated bridge. The reader fetches the summary and individual line blocks independently. Ordinary rendering and feature queries read their usual blocks. A geographical crop that discards the optional family requires a fresh preparation for the retained source geometry.

Walking uses a visibility graph over the original polygon vertices and the two experiment endpoints. A crossing may follow the polygon boundary. The specific crossing cuts across open asphalt and goes around a notch. The access tag is `customers`. The test can close the specified exit as a scenario input. No physical gate at that point is asserted. The sample covers four selected source features. Other obstacles, current opening hours, grade and body clearance are outside its coverage.

Water uses 40 transverse intervals along the south-to-north reach. The middle slice constrains alternatives to the corresponding sides of the island. The solver samples candidate positions in each water interval, minimizes length over connected candidates, and tests whole segments against all water polygon rings, including holes. Passage generation is specific to this reach orientation. Current scenarios assign average along-track velocities to each candidate. Minimum depth and bridge clearance are unknown. These are illustrative paths on an oxbow and do not establish real-world navigability.

Drawing attaches synthetic passenger counts to the two passage identifiers. Line width is one display pixel per 20 passengers. Doubling one count updates its width while both geographic anchors and centerlines stay fixed. The drawing is schematic.

## Compare the representations

The deterministic comparison opens a fresh Atlas reader for each arm, alternating their order across seven local runs. The baseline uses the existing `AtlasFeatures.query` on roads, land and water and reconstructs the scene at request time. The prepared arm reads the scene and all three path blocks. Both arms must return identical facts and coordinate arrays. Byte counts include directory reads, with archive opening and subsequent task reads itemized. Timing excludes archive opening and measures in-memory archive access plus local computation. A repeat on the same reader also records cache reuse. An application retaining the computed scene can reuse it for scenario changes in either arm.

To repeat the independent model comparison, run against a local OpenAI-compatible chat-completions endpoint that supports a constrained JSON schema:

```sh
bun experiments/river-reach/model.ts MODEL data/river-reach/model-results.json http://127.0.0.1:18764
bun run demo:river-reach data/river-reach data/river-reach/model-results.json
```

The second command exports each model arm’s actual width choices onto its geographic paths as separate GeoJSON drawings. A missing width produces no line for that side.

Each of the three tasks gets a fresh conversation in each arm. The task, model, temperature, seed, response vocabulary and 1,024-token completion budget are held fixed. Each arm gets the relevant information in one message. The baseline supplies projected feature coordinates and tags from the ordinary reader. The walking coordinates retain decimetre precision. For the larger water and island shapes the baseline uses Atlas's display simplifier at z12 to fit the context. Both arms receive identical candidate lengths in the current comparison so the model can focus on applying the currents and locating the bridge. The prepared arm supplies structured facts. The evaluator scores individual answer fields against the geometry and scenario expectations, including zero credit for an unparseable response. This design measures one-shot reasoning with each representation. An agent allowed to call a geometric solver can reproduce the prepared answer using the baseline.

## Source and reproduction of the fixture

Map geometry © OpenStreetMap contributors, available under the Open Database License. The input is a 15,029-byte reference-complete selection from the local 6 October 2026 Vienna PBF. The land and water are mapped as an island and an oxbow. References: [water relation](https://www.openstreetmap.org/relation/75), [island](https://www.openstreetmap.org/way/174269668), [bridge](https://www.openstreetmap.org/way/22980799), [pedestrian area](https://www.openstreetmap.org/way/208020915), [license and attribution](https://www.openstreetmap.org/copyright).

```sh
osmium getid -r data/vienna-plus.osm.pbf r75 w174269668 w22980799 w208020915 -o reach.osm.pbf
```

The archived fixture SHA-256 is `c49321190c345a21cc424d60b14ec6219804c91b1218745e5a1baef5b7c95126`. Osmium builds and source revisions can produce different bytes. The runner checks the bundled fixture before exporting any geometry.
