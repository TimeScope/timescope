# Third-party license and attribution index

Windows installer components, including the non-executable wizard bitmap, retain
the original NSIS and Tauri plugin licenses in
[assets/licenses/windows-installer](assets/licenses/windows-installer/PROVENANCE.json).
Exact NSIS/LZMA/plugin/template source accompanies Windows releases; see
[Windows release input coverage](docs/WINDOWS-RELEASE-INPUTS.md).

The root [MIT license](LICENSE) covers independent Chronoscope application code, not every asset, dataset, dependency or capture. Mixed licensing does not automatically relicense unrelated code or forbid public-source hosting. Preserve adjacent notices, attribution links and modification records. This index is technical provenance, not legal clearance.

| Paths | Source / terms / handling |
|---|---|
| `assets/coastlines.json` | Natural Earth, public domain; simplified/rounded by `scripts/prepare_geography.py`. [Notice](assets/NOTICE.md). |
| `frontend/src/assets/earth-natural-earth.jpg` | Natural Earth II shaded relief with water, **public domain**, downsampled without color alteration. [Exact source, terms, hash and generator](assets/provenance/NATURAL-EARTH.md). No NASA image pixels remain in the current source texture. |
| `frontend/src/assets/egm96-15*` | Derived EGM96 geoid data, public domain for this specific grid; [conversion/provenance notice](frontend/src/assets/egm96-15-NOTICE.txt). |
| `tests/fixtures/cesium/synthetic-grid-z13.*` | First-party generated diagnostic artwork, **MIT**. [Fixture notice](tests/fixtures/cesium/README.md). Former EOX imagery and its derived documentation images are retired from HEAD. |
| `tests/fixtures/gis/box*` | Khronos/Cesium Box sample, © 2017 Cesium, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Wrapping/modifications in [GIS fixture notice](tests/fixtures/gis/README.md). |
| `tests/fixtures/terrain/synthetic-n43.dt0` | First-party mathematical fixture, **MIT**. No real DEM bytes; [formula, generation and limits](tests/fixtures/terrain/SOURCES.md). Former OSGeo sample removed from HEAD. |
| `samples/*black-rock*`; `samples/public/*black-rock*`; related captures | **Scott LaPoint (2026), Hudson Highlands Wildlife Connectivity Project**, [DOI](https://doi.org/10.5441/001/1.652), **CC BY 4.0**, subset/mapping changes; [portable/export credit](docs/DATA-ATTRIBUTION.md). |
| `samples/*usgs-global-earthquakes*`; corresponding `samples/public/*` | USGS-authored catalog data, public domain in the United States; commercial reuse permitted. [Exact source, filter, hashes and interpretation](docs/USGS-GLOBAL-EARTHQUAKES.md). |
| `samples/*police-uk-london-theft*`; corresponding `samples/public/*` | Police.uk, **Open Government Licence v3.0**, commercial reuse with attribution. Contains public sector information licensed under the Open Government Licence v3.0. [Source and interpretation](docs/CRIME-HOTSPOTS.md). |
| Other `samples/*.chronoscope`, `samples/public/*.csv` | NOAA/NHC/AIS government-source qualifications and CC0 wildlife deposits differ: [sources](samples/public/SOURCES.md), [wildlife](docs/WILDLIFE-DEMOS.md), [real demos](docs/REAL-WORLD-DEMOS.md). Synthetic fixtures are labelled separately. |
| Dual and WebGPU builds, `cesium-webgpu/` | [Cesium-Renderer-WebGPU](https://github.com/dev1837457/Cesium-Renderer-WebGPU) based on CesiumJS 1.148.1, Apache-2.0. The runtime includes `LICENSE.md` and `ThirdParty.json` from the renderer package. See [offline build inputs](docs/OFFLINE-GITLAB.md). |
| `frontend/public/licenses/MapLibre-LICENSE.txt`; generated `frontend/public/{cesium,third-party}/`; `assets/licenses/` | Selected runtime license/NOTICE texts, not a proof of complete binary compliance. Cesium Apache-2.0 plus incorporated notices; MapLibre BSD-3-Clause; KaTeX/Marked MIT; ECharts Apache-2.0 + NOTICE/d3, zrender BSD-3; DOMPurify Apache-2.0 OR MPL-2.0. Knockout global lookup is modified from eval to globalThis by `frontend/vite.config.ts`, preserving upstream notice. |
| `third_party/appimage-apprun/` | AppImageKit AppRun, MIT; pinned original source and retained [license](third_party/appimage-apprun/LICENSE), with an explicit long-path patch and [rebuild instructions](third_party/appimage-apprun/README.md). Linux packaging builds it and includes source, patch, license and instructions in the AppImage. |
| Geo 0.34.0, geo-types 0.7.21, Rstar 0.14.0 and Heapless 0.9.4 | Geographic operations and spatial indexing, MIT OR Apache-2.0. The [notice inventory](assets/licenses/locked-cargo/NOTICE-INVENTORY.json) records archive hashes and upstream sources for license files omitted from published crates. |
| `jiff` 1.1.1 | UTC timestamps and calendar arithmetic, Unlicense OR MIT. Retained notices in `assets/licenses/locked-cargo/`. |
| `serde_with` and `serde_with_macros` 3.25.0 | Tauri configuration macros, MIT OR Apache-2.0. Retained notices in `assets/licenses/locked-cargo/`. |
| `vendor/calamine/` | Calamine 0.41.0, MIT. Includes the upstream [license](vendor/calamine/LICENSE-MIT.md) and TimeScope's [worksheet allocation limits and date-system accessor](vendor/calamine/BACKPORT.md). |
| `h3o` 0.11.1 and `h3o-bit` 0.1.2 | Rust implementation of H3 for 2D Map density bins, BSD-3-Clause. Retained notices and locked transitive dependency notices are in `assets/licenses/locked-cargo/`. |
| `shapefile` 0.9.0, `dbase` 0.8.0, `bufrw` 0.2.0; `geozero` 0.15.1 and `scroll` 0.13.0 | Rust vector readers. MIT for Shapefile/DBF/buffer/Scroll; MIT OR Apache-2.0 for GeoZero. Retained notices in `assets/licenses/locked-cargo/`; pinned registry identity, checksums and review scope in [vector-reader record](docs/security/vector-readers.json). GeoZero license texts come from the exact upstream release commit because its published crate omits those files. Optional GDAL, GEOS, SQLx and MVT integrations are disabled. |
| `docs/validation/vector-imports-2026-10-22/*.png` | Browser verification screenshots: first-party UI and synthetic MIT vector fixtures over the existing public-domain Natural Earth background. No external tiles or private records. |
| `tests/fixtures/gis/vector/` | First-party synthetic MIT fixtures generated independently of the readers by `scripts/generate_vector_fixtures.py`; no real-world records or external downloads. |
| `Cargo.lock`, frontend/video package locks | Exact package identity inventories, including optional/dev/target entries. MPL/native LGPL obligations depend on actual shipped components; selected permissive alternatives do not erase AND obligations. See [binary/source-access gate](docs/DISTRIBUTION.md). |
| `docs/screenshots/current/*.png`; application icons | Current native-app screenshots use public-domain Natural Earth relief, plus credited OpenFreeMap Streets in the gull-density, crime and vessel views, and identified public-domain/CC0 data or OGL v3.0 crime data. First-party UI/branding is MIT; dataset attribution remains applicable. [Gallery and credits](docs/screenshots/current/README.md) · [object ledger](docs/MEDIA-RIGHTS.json). Older screenshots, promo compositions, copied GSAP runtime and unproven audio were retired from HEAD. |

## Release version comparison

The frontend update check uses npm `semver` 7.8.6 (ISC), by Isaac Z. Schlueter and contributors. Its [upstream source](https://github.com/npm/node-semver) and [bundled license](frontend/public/licenses/semver-LICENSE.txt) accompany the exact package identity in the frontend lockfile.

## OS memory sampling

Automatic memory sampling uses `sysinfo` 0.40.0 (MIT), with only its `system`
feature enabled. Its new platform dependencies are `ntapi` 0.4.3 and
`objc2-io-kit` 0.3.2; selected notices and exact registry checksums are retained in
`assets/licenses/locked-cargo/NOTICE-INVENTORY.json`. The latter crate's published
archive omits standalone licenses; its exact upstream licensing statement and
commit provenance are retained alongside its notices. No process enumeration or
GPU-identification feature is enabled for this sampler.

## Map and capture credit

Streets: [OpenFreeMap](https://openfreemap.org/) · [© OpenMapTiles](https://www.openmaptiles.org/) · [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Retain these links in online exports and corresponding readable URLs in print/video credits. Custom layers keep their own provider credits. Dataset credits also travel with shared projects/CSV companions.

## Historical material and binary distribution

Current source replaces the uncertain/noncommercial imagery, terrain sample, old capture collection, copied promo animation runtime and unproven audio. The [media ledger](docs/MEDIA-RIGHTS.json) preserves historical object evidence separately; a retired asset is not cleared by its removal. This standalone source snapshot imports no earlier Git ancestry, branches/tags or release attachments. Historical ledger entries are provenance metadata, not included historical payloads. Later experimental binaries are published separately with release-specific source, notice, replacement and acceptance records; see [installation status](docs/INSTALLATION.md). Source publication alone does not clear earlier or future executables.

Native LGPL/MPL source-access and other dependency obligations must still be checked against the exact future binary contents; see [distribution](docs/DISTRIBUTION.md). The root MIT license does not replace dependency or dataset terms.

## Additional event and country-statistics examples

[Priority-demo sources and interpretation](docs/PRIORITY-DEMOS.md) records USGS authorship selection, NASA LANCE/FIRMS source and bounded NRT subset, World Bank / ESMAP electricity-access data (CC BY 4.0), Natural Earth country boundaries (public domain), and JHU CSSE COVID-19 data (CC BY 4.0). Each project embeds the attribution and each CSV includes a credit companion. Inputs are pinned with SHA-256 checksums.

## AI credential storage

`keyring` 4.2.0 (MIT OR Apache-2.0) selects the native credential store: Apple Keychain, Windows Credential Manager, or Linux Secret Service. The [local Secret Service store patch](vendor/zbus-secret-service-keyring-store/BACKPORT.md) uses secret-service 6.0.0 (MIT OR Apache-2.0) and zbus 6.10.0 (MIT). New platform and cryptographic dependency notices and exact archive checksums are retained in `assets/licenses/locked-cargo/NOTICE-INVENTORY.json`. There is no plaintext-file fallback.

Argmin 0.11.0 retains its upstream source and licenses under `vendor/argmin`. Its [backport notes](vendor/argmin/BACKPORT.md) and per-file ledger document the switch to pastey 0.2.3 and the system Netlib backend for standalone tests. The egui 0.37 migration removed the old Metal dependency and its compatibility patch.

## Legacy renderer

The retired legacy renderer’s notices are preserved in the [historical review](docs/security/egui-migration-2026-11-25.json). HTTP clients share reqwest 0.13 and rustls with the ring provider.
