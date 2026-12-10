# GIS files and services in TimeScope

Use **Open** for workspaces, CSV/Excel data and these Cesium-supported formats:

| File | Native reference display | Events import |
| --- | --- | --- |
| GeoJSON (`.geojson`, recognised `.json`) | Points, lines, polygons/holes, multipart and geometry collections; simplestyle | Geometry and source properties; detect/map a timestamp |
| TopoJSON (`.topojson`, recognised `.json`) | Native topology loader | Decode transforms, delta arcs and reversed arcs; retain object names/properties |
| KML/KMZ | Native styles, geometry, overlays and supported time features; KMZ companion assets | Placemarks, TimeStamp/TimeSpan, ExtendedData and gx:Track samples |
| CZML (`.czml`, recognised `.json`) | Native entity properties, positions, availability, paths and supported models | Fixed WGS84 cartographic/Cartesian position samples and supported static geometry; native-only constructs remain reference objects |
| GPX | Waypoints, routes, tracks and native time animation | Point records, timestamps, elevations and track/segment attributes |
| GeoTIFF (`.tif`, `.tiff`) | Georeferenced raster image overlay | — |
| 3D Tiles (`tileset.json` or 2.0 glTF JSON with `3DTILES_tileset`) | Native local tileset streaming and LOD, including packaged tile payloads | Reference asset; no fabricated Events |
| glTF/GLB | Native models with explicit WGS84 placement and scale | Reference asset; no fabricated Events |

JSON is identified by content, so legacy workspace JSON still opens as a workspace. Select the JSON or glTF entry document for a tile hierarchy; individual B3DM/PNTS/I3DM/CMPT/subtree payloads are companion assets, not independent georeferenced projects. See [Shapefile and vector GeoPackage](VECTOR-IMPORTS.md) for binary vector formats.

## Reference layers or Events

**Add reference layer** retains native source presentation. A timeless boundary needs no date. Layers have visibility, Fit, naming, original attribute inspection, selection and removal controls. Double-click a tabular GIS layer for its continuous table; the ellipsis/right-click menu opens settings and conversion actions. Table rows support click, Ctrl/Cmd-click and Shift-click. Reference selection is separate from Event selection and limited to 1,000 records; native tracks/animated objects can represent multiple source samples. The reference table provides search, sortable headers and continuous scrolling, with at most 32 original property columns shown alongside canonical reference fields. CLI/MCP can request all original property fields on bounded pages. Follow `next_offset`/`returned_count`; `expected_revision` guards subsequent pages. Selection validates exact source feature IDs, including multipart objects. `view_navigate` can fit an enabled reference layer and `view_status` reports its native loading/readiness.

**Import as Events** opens the normal mapping/validation preview. Review timestamp and entity mappings and choose Append to retain existing Events. Missing or ambiguous dates require an explicit mapping/default; no dates are invented. Imports use UTC fractional-second precision, original attributes and full WKT geometry. CSV exports include `location_kind` so derived positions remain identifiable. You can also convert a packaged layer from its settings after the original files have been removed. Native-only CZML constructs, inertial positions, model/tile content and native presentation styles are not converted into invented analytic geometry.

Native CZML/GPX time uses the shared time focus/Play control. The timeline range includes enabled native time layers, while histogram counts continue to represent actual Events. Availability and animation follow Cesium's supported source semantics. Reference features stay at their source physical heights/on the map; importing as Events enables time elevation in space-time or the optional globe time view. GIS Z values are retained in consistent-dimensional WKT but do not become Event altitude. Mixed-dimensional GeoJSON is normalized to XY WKT with the complete original geometry retained in an original-geometry attribute.

Native reference layers use Cesium's loader support and limitations, rather than a complete desktop GIS translation of every extension. KML NetworkLinks, automatic refresh, remote links and rich HTML descriptions are disabled for local-file display. Source ExtendedData/descriptions remain available in the Rust attribute table. Linked local styles, imagery and model assets are packaged. General CRS reprojection and GIS source vertical-datum conversion are not performed: GeoJSON/TopoJSON must be WGS84; model placement is longitude/latitude and WGS84 ellipsoidal metres. Native KML altitude-mode, glTF and tileset transform semantics apply. Reproject/convert heights before import when the source requires it. Existing DTED datum controls remain separate.

## Raster files and online services

**Open** a GeoTIFF to add its image overlay. TimeScope retains the original file and packages a geographic display image up to 1,536 pixels on the longest side. It reads north-up EPSG:4326 and EPSG:3857 grids with interleaved byte-aligned grayscale or 8/16-bit RGB or RGBA samples. NoData is transparent. Higher-bit grayscale grids are stretched over their valid displayed range. Elevation grids display as grayscale imagery. DTED remains the terrain input.

For a local GeoTIFF with an embedded projected CRS or a rotated grid, select **Reproject to WGS84 using installed GDAL** in the Open GIS File dialog. The app must have `gdalwarp` on its PATH. The equivalent `gis_load` option is `"reproject":true`. TimeScope retains the original file and packages a WGS84 display overlay from a bounded 1,536 × 1,536 reprojection. The saved workspace can reopen without GDAL. This option uses the TIFF's internal metadata and operates on the local file.

Choose **Layers → Add service** for these connections.

- **WMS** uses the endpoint and published layer identifier. Choose WMS 1.3.0 or 1.1.1, EPSG:4326 or EPSG:3857, and PNG or JPEG. WMS 1.3.0 also supports CRS:84. A dated WMS or WMTS layer can follow the timeline by UTC day when its provider accepts daily dates. Map layers can be reordered and have opacity and zoom controls.
- **Cloud Optimized GeoTIFF (COG)** uses the final HTTP(S) TIFF URL. The server must return byte ranges. TimeScope reads the tiles covering the visible window and can use reduced-resolution image directories. The local GeoTIFF grid and sample limits apply. Range reads use the shared map access settings and a 48 MiB request budget per viewport.
- **OGC API Features** uses a collection's WGS84 GeoJSON items endpoint. Optionally limit the request to the current viewport or a datetime. TimeScope follows pagination on the same collection endpoint and stores the latest feature snapshot with the project. Use **Refresh features** to repeat the saved query or **Refresh for this view** to update the geographic filter. The resulting features are selectable and have an attribute table.

Online map layers retain their connection settings in the workspace. Local GeoTIFF overlays and the latest OGC API Features snapshot can reopen offline. WMS reuses the map cache and client authentication settings. COG and OGC API Features require a direct endpoint that accepts ordinary HTTP requests without a client certificate or redirect.

Geographic WMTS grids can draw to the poles where the provider has coverage. Web Mercator imagery ends at approximately ±85.05°. Date-line-crossing viewports fetch and draw both sides within the same viewport.

## Shape centers

Polygon and multipolygon Events retain their complete timestamped boundaries, holes and attributes. By default, each displays a marker at its **shape center**. TimeScope uses the calculated center for entity tracks, clustering, density, heat/bloom, and point-based analyses. **Views → Shape center markers and tracks** hides those anchors without removing the polygons.

TimeScope calculates shape centers using area-weighted vector integration on the WGS84 authalic sphere. Before integration, it subdivides geodesic edges into segments of at most 25 km. Hole areas subtract, and multipart areas add. Equatorial symmetry, reversed winding, holes, multipart weights, a spherical octant, high latitude and split date-line cases have numerical tests. Near-cancelling/undefined centers remain unavailable. A center can lie outside a concave polygon or inside a hole.

Canonical coordinates and `location_kind: "shape-center"` explicitly identify the derived anchor; original WKT/source geometry remains unchanged. The inspector and hover text label the derivation. Point-based proximity, movement, heat and density calculations then use these centers, not polygon-to-polygon distances or areal coverage; interpret results accordingly. Spatial bounds still use exact full-geometry intersection, including holes. Lines and mixed point/line collections do not receive shape centers. Old workspaces gain eligible anchors in their disposable working copy; the original file is not overwritten.

## Portable workspaces, not CZML projects

Keep **`.chronoscope`** as the project format. CZML is useful for scene interchange and animated presentation, but does not encode the complete indexed Event database, filter state, analysis context, table state, SI settings boundaries, map stack, DTED resources and all other imported GIS packages.

Projects containing GIS reference layers use the existing SQLite `.chronoscope` container, with version-5 project metadata and checksummed asset blobs. Each import has a hash-addressed local asset package; raw data is excluded from snapshots. Save embeds the packages and their local companions. Recipients do not need the original source folders. Existing ZIP/SQLite projects still load. Version-5 projects with GIS layers or shape centers require TimeScope 0.14 or newer. Legacy JSON saves reference managed resource files and are not portable. Automatic local copies also reference managed assets to avoid copying large packages every 30 seconds; retain the local profile if relying on those copies. Explicit Save produces a portable deliverable.

## Performance and file boundaries

Native reference loaders have a 50,000-extracted-feature limit; Events conversion supports up to 250,000 extracted records per GIS input, then uses the indexed Event renderer's normal clustering/culling budgets. Native entity layers do not inherit the Event renderer's LOD, filters or analysis automatically. Large GIS datasets should use Events conversion or tiled 3D content.

Text sources are bounded to 64 MiB. Asset files are bounded to 256 MiB, a package to 512 MiB/8,192 files, and a workspace to 64 GIS layers/2 GiB of GIS packages. Only linked companions inside the selected source directory are collected; unrelated neighboring files are excluded. Implicit tile templates collect matching local resources. Symlink escapes, traversal paths, ZIP duplicates/expansion abuse, unsupported CRS and malformed coordinates are rejected. Data integrity checks apply before attaching a reopened package.

The public Cesium Resource adapter reads packaged assets through bounded Rust `gis_read` chunks, four concurrent reads and a 64 MiB LRU. There is no new listening proxy, arbitrary `file://` access or cloud upload. Native 3D Tiles uses a 256 MiB cache and 128 MiB overflow allowance. Hidden layers do not initiate loading. These are application bounds, not an operating-system process sandbox; complex source styles and GPU resources still have rendering costs.

## CLI and MCP

The same registry exposes `file_probe`, `gis_load`, `gis_connect`, `gis_refresh`, `map_rasters`, `gis_layers`, `gis_set`, `gis_remove`, `gis_read`, `gis_table` and `gis_import_preview`. Mutation controls, scoping, dirty tracking and bounded output use the existing engine. Rename/visibility/placement/selection/removal changes are undoable; file ingestion is staged before attaching the layer. `gis_load` and conversion preview can run as jobs.

```sh
chronoscope --attach call gis_load --args '{"path":"/absolute/path/zones.geojson"}'
chronoscope --attach call gis_layers
chronoscope --attach call gis_table --args '{"id":"LAYER_ID","limit":50,"sort":"entity"}'
chronoscope --attach call gis_set --args '{"id":"LAYER_ID","enabled":false}'
chronoscope --attach call view_set --args '{"gis_table":"LAYER_ID","table_open":true}'
chronoscope --attach call gis_import_preview --args '{"id":"LAYER_ID"}'
```

For a model, add `"position":[longitude,latitude,ellipsoidal_height_m]` and optional `"scale":1` to `gis_load`. For Events conversion, pass the returned `import_id` and reviewed mapping to `import_commit`. Standalone `call gis_load --args '…' --output study.chronoscope` creates a portable workspace; `--project study.chronoscope call gis_layers` inspects one without the GUI.
