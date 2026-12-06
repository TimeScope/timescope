# Columbia River Gorge vessel tracks

Open **Help → Demo datasets → Columbia River Gorge** for a close, east-facing Globe view of Bonneville. The full June 3–10, 2024 UTC record is shown across a 600 m time-elevation range above the terrain. Tracks are colored by vessel type. **Saved views** includes the Time view and a flat aerial map. The flat map shows individual fixes. The demo carries the local aerial image and elevation tile, so it works with a fresh cache and network maps disabled.

- **Vessels.** The workspace retains all 4,548 NOAA AIS fixes from 25 MMSIs inside the 9.0 × 8.2 km study area. Positions and UTC timestamps are unchanged. Consecutive fixes for the same MMSI more than 20 minutes apart start a new track segment. Speed is the reported speed over ground in knots. This is recorded AIS coverage for the study area. Use official navigation products for navigation. [NOAA AIS data](https://www.fisheries.noaa.gov/inport/item/73064) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)
- **Imagery.** The 3,900 × 2,500 USDA NAIP crop is approximately 2.3 × 3.3 m per pixel, exported in WGS84 from USGS The National Map. A packaged KML ground overlay places the original JPEG over the terrain without downsampling it for import. [USGS NAIP imagery](https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer)
- **Terrain.** The 3DEP bare-earth crop uses 0.5-arcsecond DTED posts, approximately 11 × 15 m. The generator converts the NAVD88 elevations with NOAA GEOID18 and the bundled EGM96 grid and rounds to whole metres. The imagery mosaic and elevation model represent their own survey dates. [USGS 3DEP](https://www.usgs.gov/3d-elevation-program/about-3dep-products-services) · [NOAA GEOID18](https://www.ngs.noaa.gov/GEOID/GEOID18/downloads.shtml)

The [input receipt](../samples/public/columbia-gorge-provenance.json) lists the public source files, request bounds and SHA-256 hashes. Keep the downloaded archives and rasters outside Git. To reproduce the workspace, put those inputs in one local directory and use the authoring script with the built CLI and Python with NumPy, Pillow and zstandard installed.

```sh
python3 scripts/prepare_columbia_gorge_demo.py /path/to/inputs Columbia-River-Gorge.timescope \
  --archive samples/columbia-river-gorge.timescope.zip --cli target/debug/timescope
```

The compressed bundled copy expands to an ordinary portable `.timescope` file and is opened through the workspace validator.
