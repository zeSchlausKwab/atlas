# Vienna, Bratislava and Neusiedler See / Fertő

A regional Atlas archive for asking how places meet water. The ordinary map covers the Danube corridor, both cities and the entire cross-border lake at zooms 7–13. It has 27,965 display features and 41 settlement labels. The optional AI scene covers 19 curated OSM landmarks in three areas.

| Area | What a prompt can use |
| --- | --- |
| Vienna | An island shares a ring with the mapped oxbow. A bridge crosses the western modeled water passage. The two passage lines and the point-walker crossing of the customer paving are drawable. |
| Bratislava | The footprints of Most SNP, Starý most and Most Apollo intersect mapped Danube centerline segments. Geometry tests produce the relationships. A single bridge can meet two OSM way segments. |
| Neusiedler See / Fertő | The lake polygon, three marinas and three reedbeds carry source geometry. Each distance is from a representative point on a feature to the closest mapped water edge, including interior rings. |

The region directory also reports straight-line distance between the two OSM city nodes and their distances to the lake edge. Depth, current, actual journeys, operating permissions and bridge clearance remain unknown. Walking and passage generation covers the Vienna pilot reach. The scene supplies different evidence for the other two areas.

## Open and ask

With the generated archive in the Atlas repository, run:

```sh
bun run build:client
bun run demo:regional-scene
```

Open [the local regional map](http://127.0.0.1:5186/). It loads the archive and opens Chat. Choose a postcard, imagine a ferry festival, compare the evidence for three kinds of travel, or enter a prompt of your own. Map tools run on this device by default. Check **Run tools on server** to prepare and query the same archive on its host. Browser chat uses the usual DeepSeek proxy and its existing `DS_API_KEY` configuration. The preview binds to loopback and serves the single selected archive by byte range. Set `PORT` or pass a different prepared archive as needed.

To serve a separate archive over a private tunnel, run `bun experiments/regional-scene/archive-host.ts /path/to/danube-lake-scene.atlas` on the map host. It binds to loopback on port 25189. Forward that port to local port 5190 and open the client with `source=http://127.0.0.1:5190/danube-lake-scene.atlas`. Both the archive and its sibling `/danube-lake-scene/api/chat_tools` travel through the tunnel. The client on port 5186 can execute operations against that snapshot. Set `ATLAS_PREVIEW_ORIGINS` to a comma-separated list of exact client origins when using a different port. A standalone bundle also needs the matching routing WASM at `ATLAS_ROUTING_WASM`.


The chat tools discover the optional family, read a directory or one area, and convert chosen IDs into an ordinary geometry result for drawing. Feature-data permissions apply. Each area carries its own evidence and unknowns. The map renderer reads its usual tiles independently of the scene.

## Rebuild from OSM

The pilot used the Atlas Danube PBF assembled from the Austrian, Slovak and Hungarian Geofabrik extracts dated 2026-10-06. The SHA-256 of that merged PBF is `ba4c1d9733e0e8a87a172e430d3b993d6276f6657e7085421bb0d93f642eefa4`. The builder checks the input against its source sidecar, crops it with Osmium, filters tags early and retains referenced geometry. The landmark recipe uses source IDs. A missing landmark or unmatched bridge crossing stops the build.

```sh
mkdir -p data/regional-scene
bun experiments/regional-scene/build.ts data/danube-build/danube.osm.pbf data/regional-scene/danube-lake.atlas
bun experiments/regional-scene/build.ts data/danube-build/danube.osm.pbf data/regional-scene/without-scene.atlas --without-scene
bun test tests/regional-scene.test.ts tests/river-reach.test.ts
```

The ordinary archive measured 3,936,274 bytes. Adding the regional and detailed reach scenes brought it to 4,031,132 bytes, an increase of 94,858 bytes. All 3,059 ordinary payload hashes matched between the two archives.

## Repeat the creative trial

Use a local chat-completions model supporting structured JSON. The example uses the same scene reading and geometry result operations as Atlas chat. The program checks each model-selected ID against the archive, its area and the requested feature role before exporting. The illustrator uses the archive's coordinates and labels. Model-authored captions are kept separately in the GeoJSON.

```sh
bun experiments/regional-scene/triptych.ts data/regional-scene/danube-lake.atlas data/regional-scene/postcard.geojson MODEL http://127.0.0.1:18764
bun experiments/regional-scene/postcard.ts data/regional-scene/danube-lake.atlas data/regional-scene/postcard.geojson data/regional-scene/postcard.svg
```

A local DeepSeek-R1-Distill-Qwen-14B Q4_K_M trial chose Großes Gänsehäufel (way/174269668), Most SNP (way/238810163) and Podersdorfer Schoppen (way/26435204). All three resolved to their mapped polygons. The bridge caption invented a material description. The drawing labels use source names and roles. This trial checks geographic grounding. A regional comparison against ordinary feature lookup across multiple prompts and models remains open.

Geographic data © OpenStreetMap contributors, ODbL 1.0. [OpenStreetMap attribution](https://www.openstreetmap.org/copyright)


## Automatic regional AI scene

Choose **Prepare → Search & queries → AI scene** to include the optional bridge, island and water index in a PBF build. The standard display preset leaves it off. It can be prepared by itself. The host, browser acquisition and offline export can select this family independently. Clients read its pages on demand. Chat can discover evidence with `scene_find` and pass the OSM IDs to `scene_sketch`, then draw the returned geometry with `map_draw`.

The pass filters the compiler’s actual OSM PBF with Osmium, resolves ways and multipolygons, and indexes water candidates by their bounding boxes. It tests the source geometry before recording a relationship. Bridge crossings describe intersections in plan view. An island polygon needs a shared shoreline segment, and an island mapped as a point needs a point within the mapped water. Each anchor retains up to 16 linked water objects and reports the total number of matches. A single bridge can have separate road, tram and deck objects. Access rights, clearance, depth and current need additional evidence.

To extend an existing regional build, supply its exact compiler-input PBF. The helper checks the PBF fingerprint and writes a new archive. An optional raster ID can be excluded during assembly.

```sh
bun experiments/regional-scene/add-ai-scene.ts danube-lake-full.atlas region.osm.pbf danube-lake-scene.atlas --omit-raster alps-satellite
bun test tests/automatic-scene.test.ts
```

The Vienna–Bratislava–Neusiedler See experiment produced 13,330 bridge objects and 143 island or islet objects. The AI blocks contributed 2,469,141 compressed payload bytes. The original archive supplied the vector layers, labels, analytical data and relief. The demo excludes satellite imagery.

Try “Find Franzensburg-Insel in the AI scene. Draw the island and the water it touches, cite their OSM IDs and explain how the map supports that connection.” A second prompt is “Find a named bridge around Bratislava with mapped water evidence. Draw the bridge and the waterway separately, and tell me what the geometry tells you about crossing it.”
