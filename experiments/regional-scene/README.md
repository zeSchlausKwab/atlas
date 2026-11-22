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

Open [the local regional map](http://127.0.0.1:5186/). It loads the archive and opens Chat. Choose a postcard, imagine a ferry festival, compare the evidence for three kinds of travel, or enter a prompt of your own. Map tools run on this device. Browser chat uses the usual DeepSeek proxy and its existing `DS_API_KEY` configuration. The preview binds to loopback and serves the single selected archive by byte range. Set `PORT` or pass a different prepared archive as needed.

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

