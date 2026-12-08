<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/icon-dark.png">
  <img src="src-tauri/icons/icon-light.png" width="72" height="72" alt="TimeScope">
</picture>

# TimeScope

See your data across space and time. Explore linked maps, tracks, charts and tables, with analysis calculated locally.

[Get started](docs/USER-GUIDE.md) · [Build and platform status](docs/INSTALLATION.md) · [Demo data](samples/README.md) · [CLI & MCP](docs/CLI-MCP.md)

<!-- Selected showcase: original simple-gallery picture numbers, in owner-selected order. -->
![A migration drawn through time — Space-time](assets/screenshots/showcase/01-storks-migration-time.png)

**A migration drawn through time** — Three white storks from Europe to North Africa; height encodes UTC time, not altitude.

## A closer look

Sixteen selected views from the October 22, 2026 capture set. Open any image for its full 1920 × 1200 resolution. [Data credits and capture provenance](assets/screenshots/showcase/README.md).

### Follow recorded journeys

![Three birds, three journeys — 2D Map](assets/screenshots/showcase/04-storks-map.png)

**Three birds, three journeys** — The same 6,090 recorded GPS fixes in a 2D map, colored by bird.

![August departure — Space-time](assets/screenshots/showcase/06-storks-august.png)

**August departure** — Narrow the time window to August: 3,340 matching GPS fixes from the stork dataset.

![Ocean journeys — 2D Map](assets/screenshots/showcase/12-seals-ocean.png)

**Ocean journeys** — 15,501 published dive summaries from three elephant seals; positions are modeled dive starts, not underwater paths.

![Along the Belgian coast — 2D Map](assets/screenshots/showcase/17-gulls-coastal-tracks.png)

**Along the Belgian coast** — Three herring gulls along the Belgian coast. Connected GPS fixes do not establish continuous routes.

![Coastal movement through June — Space-time](assets/screenshots/showcase/20-gulls-space-time.png)

**Coastal movement through June** — Follow the same June 2021 gull observations through time, with UTC time on the vertical axis.

![Approaching the waterfront — 2D Map](assets/screenshots/showcase/23-ships-port-close.png)

**Approaching the waterfront** — San Francisco Bay vessels over satellite imagery: recorded AIS samples, not independent voyages. Not for navigation.

![A day of traffic in three dimensions — Space-time](assets/screenshots/showcase/24-ships-space-time.png)

**A day of traffic in three dimensions** — Raise a day of Bay traffic by UTC timestamp to separate movement through time.

### Compare recorded measurements

![Vessel types and recorded speed — 2D Map](assets/screenshots/showcase/27-ships-speed-chart.png)

**Vessel types and recorded speed** — Compare recorded vessel speed by vessel type alongside the map and source records.

### Explore the planet

![A decade across the Atlantic — Globe](assets/screenshots/showcase/28-hurricanes-atlantic-globe.png)

**A decade across the Atlantic** — 3,568 NHC best-track observations connect 83 Atlantic storms from 2016–2025; reported wind is in knots.

![The Pacific Ring of Fire — Globe](assets/screenshots/showcase/35-earthquakes-pacific.png)

**The Pacific Ring of Fire** — USGS January 2025 earthquakes of reported magnitude ≥4.5. Surface epicenters, not depth; one hemisphere is visible.

### Read patterns in published reports

![London heat map in daylight — 2D Map](assets/screenshots/showcase/41-crime-london-light.png)

**London heat map in daylight** — 4,053 Police.uk theft-from-the-person reports, smoothed at this zoom. Locations are approximate and dates resolve to the month—not population-adjusted risk.

![Published reports as count cells — 2D Map](assets/screenshots/showcase/42-crime-density.png)

**Published reports as count cells** — The same published reports as display-grid counts. Cell colors summarize source records, not independent risk measurements.

### Keep charts beside the map

![Dive depths beside ocean tracks — 2D Map](assets/screenshots/showcase/54-compact-seals-depth-chart.png)

**Dive depths beside ocean tracks** — Keep a maximum dive-depth comparison beside the ocean tracks; depth is a recorded attribute, not map height.

![Coastal GPS with a compact speed chart — 2D Map](assets/screenshots/showcase/56-compact-gulls-speed-chart.png)

**Coastal GPS with a compact speed chart** — Inspect recorded gull speed alongside the coastal GPS fixes in a compact linked workspace.

![Bay traffic with a compact comparison — 2D Map](assets/screenshots/showcase/57-compact-ships-speed-chart.png)

**Bay traffic with a compact comparison** — Compare vessel types and recorded speeds while keeping Bay traffic and the original records in view.

Time heights, tracks and density colors describe recorded samples, not physical altitude, continuous routes or independent activity. [Data, map credits and interpretation](assets/screenshots/showcase/README.md).

Open a bundled demo from **Help → Demo datasets**, or import CSV, TSV, Excel or GIS files. Filter, select, chart and save a portable `.timescope` workspace. Existing `.chronoscope` workspaces still open. Optional SI chat and CLI/MCP tools use the same analysis engine. [Features and guides](docs/USER-GUIDE.md) · [Privacy](PRIVACY.md).

**[TimeScope 26.12.70 for Apple Silicon Mac](https://github.com/TimeScope/timescope/releases/tag/v26.12.70)** brings live-map Liquid Glass to docked and detached tables and keeps detached table scrolling stable during playback. [Mac archive](https://github.com/TimeScope/timescope/releases/download/v26.12.70/chronoscope-macos-arm64.tar.xz) · [Installation, checksums, and validation](docs/INSTALLATION.md).

The [TimeScope 26.12.50 Windows x64 preview](https://github.com/TimeScope/timescope/releases/tag/v26.12.50) includes corrected Shift-drag orbit, higher-contrast Event outlines, and expanded GIS support. [Windows installer ZIP](https://github.com/TimeScope/timescope/releases/download/v26.12.50/chronoscope-windows-x86_64.zip).

**[Download TimeScope 0.16.17](https://github.com/TimeScope/timescope/releases/tag/v0.16.17)** for Apple Silicon macOS, Windows x64, or Ubuntu 24.04 amd64. The macOS app is ad hoc signed, not Developer ID signed or notarized; Windows uses an unsigned installer and requires WebView2 Evergreen Runtime. The Ubuntu ZIP contains a `.deb`, not an AppImage. [Installation and validation limits](docs/INSTALLATION.md) · [SHA256SUMS.txt](https://github.com/TimeScope/timescope/releases/download/v0.16.17/SHA256SUMS.txt) · [Release provenance](https://github.com/TimeScope/timescope/releases/download/v0.16.17/RELEASE-MANIFEST.json) · [Changes](CHANGELOG.md).

[Windows x64 prerelease 2](https://github.com/TimeScope/timescope/releases/tag/v0.16.17-windows.2) includes the compact navigation fix and the current Help attribution menu.

Build with Rust 1.96+, Node 22.17+ and [platform prerequisites](docs/INSTALLATION.md):

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo run --locked -p chronoscope-desktop
```

On Mac, `./script/build_and_run.sh` builds and opens a local app bundle. [Local verification](docs/VALIDATION.md) · [Contributing](CONTRIBUTING.md) · [Support](SUPPORT.md) · [Security](SECURITY.md).

Application code: **MIT**. Data and dependencies retain their own terms. [Licenses and attribution](THIRD_PARTY.md).
