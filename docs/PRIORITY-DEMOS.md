# Event and country-statistics demos

**Help → Demo datasets** includes the full-year 2025 earthquake workspace. The other examples below are portable projects listed in the [sample directory](../samples/README.md).

| Sample | Source observations | Opening view |
|---|---:|---|
| Global earthquakes · 2025 | 8,500 USGS-authored events, reported magnitude ≥4.5 | Pacific globe with a bright, fixed magnitude scale |
| NASA FIRMS · South America | 50,713 VIIRS S-NPP detections, 19–25 October 2026 | Heat weighted by reported FRP (MW), with original detections in a saved view |
| Electricity access · 1990–2023 | 5,746 country-year rows across 169 mapped countries | Country polygons in a fixed 0–100% scale, starting in 2023 |
| COVID reference snapshots | 6,509 cumulative-count observations at 283 administrative reference locations | Sunday snapshots, January–June 2020, starting on 28 June |
| Global earthquakes · January 2025 | 652 USGS-authored events | Original website earthquake showcase |
| London theft reports · January 2025 | 4,053 reports | Heat map, with count cells in a saved view |
| Atlantic hurricanes · 2021–2025 | 1,604 fixes across 38 storms | Five-season hurricane workspace |

The event and statistical demos have tracks and stems off. The earthquake hero opens the saved Pacific globe and its filter.

## Measurement colors

For a view with an existing color scale, Legend → Saved color scale… manages its
fixed minimum, maximum, title and unit suffix. The scale colors individual event
points and source polygons, with a persistent legend.
The scale supports negative values and does not rescale when filtering. Gray means
no numeric observation, not zero. The scale and legend survive saved views and
portable workspace saves. Entity colors remain available from the same dialog.
Switching to heat, density, clustering or bloom clears the measurement style so a
numeric event legend cannot be mistaken for an intensity/count legend.

The electricity demo joins World Bank `EG.ELC.ACCS.ZS` country codes to Natural
Earth's generalized 1:110m boundaries (`WB_A3`, with `ISO_A3_EH` fallback). Regional
and income aggregates are excluded. Small economies missing from this boundary
scale and unmatched boundaries are listed in
[the join report](../samples/public/priority-demo-provenance.json). The demo is not
complete coverage of every World Bank economy. Current boundary outlines are reused
for all years; they are not historical political boundaries.

Annual observations use 1 January UTC solely as a year display anchor, not a measurement instant. Saved electricity maps filter to one calendar year. If the time window spans
multiple years, the map shows each country's **latest observation in the window**;
a missing value in that latest year remains gray. It never sums or blends annual
percentages. Source rows stay available to tables and charts. The saved bar chart
uses the mean of visible country-year values; at the default single year, this is
the reported annual percentage. For a multiyear chart, the chosen aggregate applies
to all matching source rows, independently of the map's latest-record display.

## Sources and interpretation

- **Earthquakes:** [USGS FDSN catalog](https://earthquake.usgs.gov/fdsnws/event/1/).
  The query returned 8,556 events; 8,500 have `net`, `locationSource` and `magSource`
  all equal to `us`. This is a complete calendar-year selection under those source
  and magnitude rules, not a complete inventory of all earthquakes. Surface
  epicenters are shown; source depth is retained in km. Magnitude types vary.
  USGS-authored data is public domain in the United States.
- **Fires:** [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/active_fire/), VIIRS
  S-NPP 375 m Collection 2 NRT. The fixed subset keeps every nominal/high-confidence
  detection inside longitude −82…−34°, latitude −56…13°, from the seven-day CSV
  retrieved on 26 October 2026. No deduplication, thinning or interpolation. The
  region is a bounding box, not a country mask. Detections can repeat the same fire
  across overpasses and can include other thermal anomalies. Heat sums reported
  fire radiative power in MW, not burned area, unique fires or severity. The saved heat view saturates at 300 smoothed kernel units for readable contrast; this display ceiling does not cap source values or claim a measured regional power total. Cloud,
  observation timing and sensor coverage affect density. This working demo uses a
  frozen week, **not the proposed month or fire season**; historical FIRMS archive
  downloads require Earthdata registration. The live URL will change; checked-in
  source rows reproduce this exact snapshot.
- **Electricity:** [World Bank electricity access](https://data.worldbank.org/indicator/EG.ELC.ACCS.ZS),
  World Bank / ESMAP / Tracking SDG7, CC BY 4.0; [Natural Earth countries](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-admin-0-countries/),
  public domain. Values are annual percentages of population with access, with no
  missing-value filling. The 5,746 mapped country-year rows include 677 missing
  values. Boundary coordinates are normalized to six decimal places.
- **COVID:** [JHU CSSE COVID-19 Data](https://github.com/CSSEGISandData/COVID-19),
  Johns Hopkins University, CC BY 4.0. Sunday columns from the archived global
  cumulative confirmed-case table, January–June 2020. Original counts and reference
  coordinates are retained; missing coordinates and `(0,0)` references are excluded.
  These are cumulative administrative reports, not new weekly cases or individual
  case locations. Date-only observations use UTC display anchors. Testing and
  reporting definitions differ across places and time. This is a newly prepared
  example, not a recovered old TimeScope COVID file.

Dataset credits are embedded in the portable projects and mirrored in each CSV's
`.attribution.json` companion. No provider logo or endorsement is implied.

## Reproduction and verification

The pinned inputs, original download URLs and SHA-256 checksums are in
[source-snapshots](../samples/public/source-snapshots/README.md). With Python and
`shapely==2.2.0`, run:

```sh
python3 scripts/prepare_priority_demos.py
python3 scripts/prepare_showcase_demos.py
cargo build --locked
node scripts/generate_contracts.mjs
npm --prefix frontend run build
cargo test --locked --test priority_demos --test real_demos
node frontend/scripts/priority-demos-qa.mjs
node frontend/scripts/capture-demo-thumbnails.mjs
```

The showcase preparation script adds saved display views to the January earthquake
and crime files without changing source observations. Their original CLI import
reproduction scripts remain available. All generated new projects reopen through
the ordinary project validator and demo loader. Browser checks use the actual Rust
bridge, Cesium and blocked external network requests. Captures are real application
screenshots on Chromium/SwiftShader, not native macOS/Windows validation or a
physical-GPU performance claim. No GitHub-hosted workflows are used.

The website's additional owner-supplied terrain image has no identified matching
portable project. Synthetic terrain decoder fixtures were not represented as that
real-world showcase dataset.
