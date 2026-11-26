# Vienna around 1850

In the Vienna regional demo, open Chat, choose **Attach file**, select [the inner-city scan](vienna-inner-city-1850.jpg), and send this prompt.

> Draw Vienna as it appears on this plan. Align surviving landmarks with the modern map. Trace the bastioned walls, the Donaukanal, and streets or squares you can read. Use the printed colors to trace blocks into separate layers. Label the features you recognize, fit the map to the old city, and tell me how closely your landmarks line up.

The source is *Plan der k.k. Haupt- und Residenzstadt Wien*, dated approximately 1850, held by Wienbibliothek im Rathaus, shelf mark k-270981. This JPEG is a 2698 × 2248 pixel crop from the library scan. The library marks the plan as public domain. [Catalog and full map](https://www.digital.wienbibliothek.at/wbrobv/content/titleinfo/1119144) · [Exact archival crop](https://www.digital.wienbibliothek.at/i3f/v20/1119145/2394,1959,2698,2248/full/0/default.jpg)

## Reproducing the alignment

For a repeatable comparison, include these four matches in the prompt. Image coordinates run from 0 to 1000 across each axis of this specific crop, starting at the top left. The modern points come from the Vienna regional Atlas package, based on OpenStreetMap.

| Landmark | Scan x, y | Modern longitude, latitude | OSM way |
| --- | --- | --- | --- |
| Schottenkirche | 348, 352 | 16.3649850, 48.2120141 | 29469492 |
| Peterskirche | 511, 484 | 16.3700111, 48.2094360 | 23329490 |
| Michaelerkirche | 431, 559 | 16.3673743, 48.2080237 | 107974071 |
| Stephansdom | 612, 531 | 16.3733807, 48.2082879 | 212496461 |

These pairs give about 7 m root-mean-square disagreement at the four fitted landmarks. Distortion varies across the paper plan. Each color trace outlines patches of similar ink. Lettering, fold lines and recoloring can split a printed block or join neighboring marks.
