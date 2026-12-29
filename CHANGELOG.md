# Changelog

TimeScope is experimental. Source versions and downloadable builds can differ; [installation status](docs/INSTALLATION.md) records current availability and verification limits. No production-ready release is currently advertised.

## Unreleased

- Update Linux credential storage for [RUSTSEC-2026-0724](https://rustsec.org/advisories/RUSTSEC-2026-0724.html) and replace the withdrawn GTK dependency field-offset 0.3.6.
- Update Calamine to 0.41.0 for safer workbook parsing and preserve text in Excel cells that contain CDATA sections.
- Update DOMPurify to 3.5.2 in rich chat and both renderers. Remove vulnerable dependencies from the offline WebGPU build.
- Upgrade Geo to 0.34 and use upstream Rstar 0.14 for spatial indexing. Retire the local workaround for Heapless 0.8.

## 26.12.130 — Source update, 2026-12-13

- Choose WebGPU from the toolbar on supported systems. WebGL2 remains the default, and switching renderers preserves the workspace.
- Speed up event selection in Map, Globe and Time views. Ambiguous clicks still use Cesium’s full selection check.
- Show the first frame sooner while preparing playback and reuse track and trail geometry during large map updates.
- Keep the renderer switch and notifications visible at the minimum window width.
- Keep the camera anchored when rotating the Time view and reuse prepared playback data when moving the camera in older workspaces.
- Default the manual offline GitLab pipeline to a single Windows installer build on a Linux runner. Verified Windows and Ubuntu packages remain available separately.
- Retire the optional egui desktop prototype. Share one reqwest and rustls implementation across the current application and its MCP transport.
- Start on the same Meridian artwork and gently crossfade between welcome pictures after five seconds. Reduced motion keeps the opening picture still.
- Review counts and choose All, Filtered or Selected before exporting events to CSV. Automation can specify the same scope.
- Reuse a saved column mapping across recurring imports, including reordered columns, and optionally append to the previous layer after review.
- Check for a downloadable app on the current platform and ignore archived previews and source-only releases. Update installation guidance to reflect the withdrawn downloads.
- Guard against stale deletion confirmations, synchronize batched selections, and bound work for large selections, history and retries.
- Measure playback, GPU process memory on Windows, and workspace reopening in the opt-in million-event benchmark.

## 26.12.100 — Source update, 2026-12-10

- Reuse expired WMTS imagery and capabilities during network outages, and expose Clear map cache in Maps settings.

- Export selected features from a layer’s context menu into a new workspace layer.

- Update Calamine to 0.40.0 for [RUSTSEC-2026-0628](https://rustsec.org/advisories/RUSTSEC-2026-0628.html) and retain worksheet allocation limits.

- Speed up radius selection with a spatial index and add optional GDAL reprojection for GeoTIFF overlays.
- Show the first tiles sooner in the opt-in native WMTS renderer.
- Add MCP SDK compatibility and cache tool descriptions to speed up tool discovery.
- Fix Windows workspace reopening when a verified cached terrain file is still open.
- Update release builds to Rust 1.100.1 and Node 26, and upgrade Tauri, Vite, TypeScript, and Playwright.

## 26.12.70 — Apple Silicon Mac preview, 2026-12-07

- Use Liquid Glass with live map blur in docked and detached attribute tables.
- Keep the detached table's scroll position and preserve hover on rows that stay visible during playback, while rows continue to follow workspace filters.
- Update `serde_json` to 1.0.157 for [RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649.html) and [RUSTSEC-2026-0650](https://rustsec.org/advisories/RUSTSEC-2026-0650.html).

## 26.12.50 — Windows x64 and Apple Silicon macOS preview, 2026-12-05

- Add an Apple Silicon Mac download. The 2026-12-06 package passed local desktop, terrain, and GeoTIFF workspace checks. It is ad hoc signed and macOS Gatekeeper may block it. [Mac validation and downloads](docs/INSTALLATION.md).

- Give Event markers and clusters a high-contrast one-pixel outline in dark mode, including smooth playback.
- Keep the picked surface point in place during Shift-drag orbit.
- Restore workspace controls and GIS layers when the graphics renderer recovers during the first open. Keep tiles without valid terrain cells from interrupting rendering.
- Put the active demo in a compact carousel above a horizontally scrollable row of previews.
- Open GeoTIFF raster overlays and connect to WMS, Cloud Optimized GeoTIFF, and OGC API Features sources.
- Align menus and compact workspace controls.
- Update the yanked `pin-project-lite` dependency to its soundness-fixed 0.2.19 release.

- Update DOMPurify to 3.5.1 for two upstream sanitization advisories.

- Upgrade CesiumJS to 1.148.1 and backport fixes for planar imagery picking, sparse point uploads, and idle camera drift.

- Report the loaded Cesium version through attached CLI and MCP view commands.

- Use calendar versions such as `26.12.50`, with the last digit counting builds on the same day.

- Remove the Local, UTC, and selectable city clocks from the top toolbar.

- Replace yanked async-executor and clipboard-win releases with reviewed fixes; migrate retired paste to pastey through dependency-only Argmin/Metal compatibility patches. Preserve remaining maintenance warnings where a supported replacement is unavailable.

- Update URL parsing, encrypted-cookie and native filesystem dependencies for reported security and memory-safety fixes. Remove the affected heapless dependency through a documented rstar compatibility patch; retain geographic APIs. Reject unsupported URL schemes before origin calculation.

- Add an offline ancient Eurasian Y-DNA demo with 1,708 dated records, refined subclades and terminal SNPs, regional Time views, a 3D globe, and historical-period views. Preserve source credits, date ranges, tentative calls and legacy nomenclature.

## 0.16.17 Windows prerelease 2 — 2026-12-02

- Keep the compass and navigation rail within the map at compact window sizes with the Events table open.
- Move Data attribution to Help and use Shape center consistently in the app and documentation.
- Refresh browser fixtures and verify active playback with 100,000 records.
- [Windows x64 installer and validation](https://github.com/TimeScope/timescope/releases/tag/v0.16.17-windows.2).

## 0.16.18 — Windows preview, 2026-11-29

- Choose Square or Hexagon for exact event-count cells in 2D Map. The Events per cell legend and Lock scale control make counts comparable across time filters. Click a cell to open or select its matching records.
- Keep the Time Spectate camera on the tracked event when Cesium applies its map-edge correction.
- Keep analytics results tied to the workspace that started them and allow cancellation while opening a SQLite workspace.

- Replace yanked async-executor and clipboard-win releases with reviewed fixes; migrate retired paste to pastey through dependency-only Argmin/Metal compatibility patches. Preserve remaining maintenance warnings where a supported replacement is unavailable.

- Update URL parsing, encrypted-cookie and native filesystem dependencies for reported security and memory-safety fixes. Remove the affected heapless dependency through a documented rstar compatibility patch; retain geographic APIs. Reject unsupported URL schemes before origin calculation.

- Add an offline ancient Eurasian Y-DNA demo with 1,708 dated records, refined subclades and terminal SNPs, regional Time views, a 3D globe, and historical-period views. Preserve source credits, date ranges, tentative calls and legacy nomenclature.

## 0.16.17 — 2026-11-21

- Rename the app to TimeScope. The CLI command is now `timescope` and new portable workspaces use `.timescope`. The previous CLI command and existing `.chronoscope` workspace files are supported.
- Add Globe flight and track spectating in Globe and Time. Follow an entity, change direction, or stop through the attached CLI or MCP.
- Keep the compass and direction labels readable while spectating. Manual orbit remains disabled until spectating stops.
- Wait for the desktop view to initialize before accepting attached CLI and MCP connections. Complete pending camera saves before acknowledging navigation.
- Update bundled SQLite and the MCP SDK to versions that address newly reported security advisories.

## 0.16.16 — experimental preview, 2026-11-04

- Update the Excel reader to Calamine 0.38.0, fixing malformed compound-file inputs that could panic or allocate without bound (RUSTSEC-2026-0436).
- Re-enable Charts with a single row of eight chart-type icons and tooltips, visible X/Y field selectors, fixed statistical axes, and relevant settings under Chart options. Retain linked Event selection and saved charts.
- Keep the full chart navigator and drag handles inside the canvas at compact and wide sizes.
- Put the pinned pane's collapse control, Views, Charts, Inspect, Patterns and SI chat in one compact row; remove the redundant Inspector heading. Keep SI chat accessible at the minimum pane width.

- Add Dismiss all to Notifications, clearing current alerts and the unread indicator while retaining saved recovery copies.

- Add persistent visibility checkboxes for Streets and the offline coordinate reference background in the Layers pane. Hidden layers remain available to re-enable.

- Keep one Atlantic hurricane demo, covering 2016–2025; remove the redundant five-season entry from the demo catalog.

## 0.16.15 — experimental Windows preview, 2026-11-02

- Audit every Windows installer and embedded web file, including graphics, terrain, fonts and metadata; supply exact NSIS/LZMA, plugin and installer-template source with original notices.
- Check native Windows prerequisites before compilation and include the actual MSVC/Windows SDK identity in verified-work reuse. Preserve optimized release settings and bounded dependency caches.
- Add quiet toolbar clocks for local time, UTC and a remembered selectable time zone, displaying hours and minutes.
- Fill spare vertical Time rail space with finer calendar labels, including hours between days, while preserving date endpoints and label clearance.
- Make the flight, satellite, vessel, wildlife and hurricane demos easier to see with larger entities and stronger tracks in their opening scenes and saved views.

## 0.16.14 — experimental preview, 2026-11-02

- Add a resumable native release pipeline on Mac, Windows and Linux, with prepared pinned toolchains, early capability checks, persistent caches and exact-source verification reuse. Preserve Thin LTO and one release code-generation unit.
- Retain complete compiled crate groups within the bounded hosted cache instead of dropping all compiled dependencies when the total exceeds the cap. Preserve stale installers safely outside package selection.
- Add Linux native-library source inventory and replacement verification tooling, and measured Windows test-thread profiling.
- Build the Linux launcher from pinned source, fix long installation paths, and explicitly select the reviewed SDK tool so runtime library lookups use public paths.

- Let Intel UHD, HD and Iris GPUs use the full rendering and smooth-playback paths when resources permit. Keep adaptive memory/performance limits and conservative software-renderer budgets.

## 0.16.13 — experimental preview, 2026-11-02

- Save AI service keys in the operating system credential store across app sessions, reconnect configured services on startup, and offer Forget to remove a saved key.
- Integrate compact calendar labels into the vertical Time rail, grouping long studies by year and filling available space with months and dates.
- Speed up hosted builds with bounded dependency caching, consistent compiler flags and one frontend build. Allow packaging retries to reuse successful verification only for the exact source, platform and toolchain. Preserve optimized release settings.
- Keep personal Mac resource safeguards local; allow standard hosted runners to use their available CPU capacity. Correct stale demo-count and CSV-preview checks while retaining preview validation and exact full-review counts.

- Make local validation default to quick unit/type/asset checks. Preserve full core/build checks under `--tier fast` and release checks under `--tier full`; focused browser requests avoid unrelated all-target Rust linting.

- Report interrupted import-review jobs as cancellation rather than exposing the raw SQLite diagnostic; retain genuine failures and completed results when cancellation arrives late.

- Temporarily disable Charts and Patterns entry points with muted icons and development tooltips; retain saved configurations for later re-enablement.
- Integrate chat service and tool settings into the shared Preferences categories.
- Fit attribute columns to displayed content with bounded widths, draggable/keyboard dividers and double-click-to-fit; retain sizes per table tab and detached table window.
- Start Maps with one quick picker for offline geography, Streets, NASA reference imagery and USGS topographic/aerial services. Group custom layers, server connections and loading/cache controls; preserve pending preference drafts when returning from source dialogs.

- Anchor radius selection near displayed stem bases to real source coordinates in Map, Time and Globe; exclude inferred locations and keep empty queries open with clear feedback.
- Make arrow keys move the viewpoint in their indicated directions, including compass keyboard controls; retain mouse drag behavior.

- Reject oversized/nonregular inputs from metadata before content reads, with per-format limits and a confirmation for supported files over 100 MiB. Use bounded CSV/TSV sample previews and exact full-file review counts. Make file detection, previews, Open and GIS loading cancellable background jobs with progress; retain archive expansion limits and protect against partial imports.

- Support native file drops with a shared import queue, previous/next navigation, retained mapping drafts, full-row checks and append defaults. Offer GIS reference display within the import modal; add display-only 3D assets immediately and group Shapefile companions.

- Inset the Time axis and retain saved axis positions. Remove the on-map grab spheres and their Views toggle; explain map, keyboard and compass navigation in Views and tooltips.
- Offer physical Altitude in Time through the existing vertical display control, reusing Globe altitude conversion and filtering. Remember each view’s choice independently.
- Open Maps as its own Preferences section. Closing or canceling custom server, layers or cache settings returns to Maps with Advanced settings expanded and pending preferences preserved.

- Remove the two horizontal ground-plane lines extending from the Time view’s vertical time axis.
- Restore inline effect descriptions in Views. Default to AI wording, with Preferences → General → Assistant wording offering SI / Super Intelligence across chat, settings, help and detached windows.
- Polish analysis setup/results with selected-field counts, readable UTC profile values, exact raw-value details and consistent dialog styling.
- Tighten attribute-table headers; clarify effect controls, disconnected AI setup, map actions, cache settings, preferences and terrain values. Use AI consistently across the interface.
- Compact import mappings and keep destination/replacement choices beside the final action. Keep inspector Apply changes visible, align demo-card actions, and group platform-specific shortcut help.

## 0.16.12 — experimental preview, 2026-10-31

- Decode street-map bytes with the browser's native base64 API, with a direct typed-array fallback for older WebViews, avoiding per-character callback allocation on the UI thread.
- Measure active update-loop cadence for the resource governor so sparse mouse input does not trigger a false render-pressure downgrade. Keep memory, rendering-cost and geometry safeguards.
- Defer scene hover picking until the pointer rests; use a screen-space hit test for navigation handles and preserve real click, context and box selection. Settle camera-dependent tracks after a drag ends.

## 0.16.11 — experimental preview, 2026-10-31

- Check TimeScope releases on GitHub directly, including published previews. Notify desktop users of newer versions, add Help → Check for updates, and provide a daily automatic-check preference. Compare versions with the standard semver package; open the GitHub release for notes and downloads.
- Remove the synthetic Madagascar UAV demo, its previews and bundled data.
- Rotate horizontally with either right-button or middle-button dragging in Globe and Time. Hold the rotation pivot fixed throughout each drag to prevent sideways drift.
- Add a table-local Show selected option to Event attribute tables and explain All sources with tooltips.
- Keep radius selection in a compact popup beside the pointer, without a blurred backdrop. Make rendering automatic under the resource governor and remove the bottom graphics switch. Add a close button to measurement color legends, with visibility restored from Views → Color by value.

## 0.16.10 — experimental preview, 2026-10-31

- Keep an Earth overview's center inside the globe viewport during navigation, preserving intentional oblique views. N and compass Home also recenter an overview or recover a camera aimed past Earth without changing orbital zoom; regional North retains the current ground focus and tilt.
- Use standard rendering for raw timed tracks when Cesium's longitude splitting cannot retain their custom attributes. A failed full-study preparation safely replaces a stopped Time-window buffer before playback.
- Reduce prepared point/track rebuild stalls by yielding CPU geometry work and warming bounded GPU upload pages between frames. Retain the old drawing until the replacement is ready, with exact time clipping, picking and cancellation cleanup. Windows measurements and memory/readiness tradeoffs are recorded in `docs/validation/local-upload-2026-10-30`; optimized macOS native rendering and recovery were also checked locally.
- Extend prepared graphics to paused navigation, Map/Globe time scrubbing, selections, and compatible mixed display layers. Reuse polygon meshes when changing selection.
- Keep the current drawing visible until its replacement is ready; cancel obsolete preparation safely, preserve the stopped Time frame on cancellation, and retry preparation when terrain becomes available.
- Retain the resource governor, exact engine filters/source IDs, altitude omissions, weighted heatmaps and standard-renderer fallbacks. Large representation changes can still pause while geometry is prepared.

- Resume Smooth graphics reliably after view/configuration changes and retry temporary preparation conflicts without permanently disabling the scene.
- Add the complete usable IDF fixed-wing UAV GPS dataset: 399,331 positions in 224 nonempty logs, with reported altitude, aligned elapsed-time playback, original fields and credits, three previews and five saved views. The artificial 2000-01-01 date is a display anchor, not a flight date.
- Remove COVID and Falcon 9 launch-pad history from the demo picker; keep Starlink last.
- Add a General preference to label the AI toolbar button SI, with a tooltip pointing to the setting.
- Update Vite to the patched 6.4.5 development toolchain (GHSA-8g5g-mxqh-grgj).
- Include IDF provenance in both notice packagers and pin the exact-package validation gate to the reviewed 1,540-file notice inventory.

## 0.16.9 — experimental preview, 2026-10-29

[Windows x64 and Apple Silicon macOS downloads](https://github.com/TimeScope/timescope/releases/tag/v0.16.9) passed exact-package native hosted checks. Windows source is `19b4587994bb08083d4693e10e0df2d2f0bfc3f4`; macOS source is `c5c532749397edbfc8b023fd1171fa0ac2a46d14`. Application code, assets and dependency locks are byte-identical; the later commit repairs only the notice validator and its tests. Exact source archives, dependency sources, notices, checksums and validation receipts accompany the downloads. This preview also includes the 0.16.7 fade, light-mode visibility and idle CPU fixes below. [Validation](docs/validation/release-0.16.9-publication/README.md).

- Replace the London–Zurich flight sample with 175 original Philippine flights across six airports and seven consecutive UTC days (March 1–7, 2026). Keep 11,018 reported-altitude observations, original timestamps, route colors, a one-day playback view, two refreshed previews and reproducible CC BY 4.0 source credit.

- Automatically bound framebuffer resolution, multisampling, map caches, rendered observations, interpolation and playback afterimages according to OS memory availability and measured rendering/geometry cost. Use conservative budgets on small-memory and recognized integrated/software graphics systems, with gradual recovery. Preserve source records, exact queries and saved settings; expose read-only OS sampling and active limits through CLI/MCP.

## 0.16.7 — source preview, 2026-10-29

Source update for Public/main. Published desktop downloads remain at [0.16.4](https://github.com/TimeScope/timescope/releases/tag/v0.16.4). The local Mac build passed headless checks; fresh native fade captures remain unverified because live MCP requests timed out in the locked session, including with an older control build. [Validation details](docs/validation/fade-light-mac-2026-10-29/README.md).

### Fixed

- Remove opaque white outlines from unselected light-mode entity markers, clusters and point geometry while retaining distinct selection edges.
- Replace the Fade switch with a 0–100 slider: higher values shorten visible playback history and departure fades; maximum retains roughly the latest three time slices, including simultaneous entities. Persist the percentage in views/workspaces and expose matching MCP and CLI controls.
- Build optimized local macOS app copies with `script/build_and_run.sh --build-only`, reducing dataset-opening CPU versus the prior debug build. Retain an explicit `--debug-build-only` option for diagnostics.
- Reduce Cesium update cadence after a scene settles; restore full cadence immediately for interaction, playback and resource loading. Keep rendering on demand.
- Recheck the current filesystem root when using a streaming import ticket for validation, review or commit, including background jobs. A preview created with broader access no longer authorizes a later read outside the caller's root.
- Keep field profiles, charts and pattern scans bound to their inherited workspace after waiting for the analytics worker. Capture metadata and the SQLite read view at a committed operation boundary, including cached pattern lookups.

## 0.16.4 — experimental preview, 2026-10-29

[Windows x64 and Apple Silicon macOS downloads](https://github.com/TimeScope/timescope/releases/tag/v0.16.4) use per-platform source commits: Windows `b5146aa48db73b60bc9ef7353758cd90782d70f3` and macOS `498b888a93bc95d5491dec1915a4c624354cd1c3`. Application code, assets and dependency locks are byte-identical; the later commit repairs Mac validation cleanup. Both exact packages passed narrow native hosted validation. Windows is unsigned; macOS is ad hoc signed and not notarized. Matching source companions, notices, checksums and validation receipts accompany the downloads.

### Added

- Replace the five-rocket demo with 128 Starlink satellites (46,208 predicted positions) and 700 Falcon 9 launches spanning 2010–2026 at three launch pads. Retain source dates, coordinate assumptions and credit; keep the full 43-million-state source as an optional local stress fixture.

- Keep attribute-table controls and retained rows attached during playback, so close clicks, hover, focus and scroll remain stable in docked and detached Event/GIS tables.

- Expose confirmed map graphics reload as MCP `view_reset` and CLI `view reset --confirm`; add `view height time|altitude|ground` shortcuts, height/import discovery details and matching generated contracts.

- Show physical altitude in Globe with a sliding Time Height / Altitude selector and a persistent elevation slider (disabled in Altitude), explicit units/references on import, EGM96 conversion, and saved height mode. Add offline examples with 88,018 samples from 100 distinct flights; the earlier JAXA rocket example is replaced by the SpaceX demos above. [Sources, caveats and reproduction](docs/ALTITUDE-DEMOS.md).
- Replace the renderer badge with a Reset map icon after Preferences. Confirm the graphics reload with Cancel focused by default; retain the dataset and camera.
- Pin native Tauri core to 2.12.5 (build 2.7.4; JavaScript API/CLI 2.12.4). Keep app and bundle metadata aligned so native titles identify the build.

- Keep Event and GIS attribute tables in one detachable tab group, with left-aligned tab titles, table-local search and continuous horizontal column loading. Retain tab state and linked selection when moving or docking the group. Give SI chat clear Detach/Dock controls while preserving drafts and active requests.
- Expand Help → Demo datasets from six to thirteen offline examples. Include the existing website earthquake/crime samples and shorter hurricane workspace, full-year USGS earthquakes, NASA FIRMS South America detections, World Bank electricity access and historical JHU CSSE COVID snapshots. Preview images open their exact saved scenes and year filters.
- Add fixed numeric point/polygon colors with a persistent measurement legend and missing-value color. Country statistics can show the latest observation per entity in a time window; all source rows remain available to charts and tables. Retain source snapshots, checksums and embedded credits.

- Choose how dates and times appear in Preferences → General: system locale, ISO dates, month/day/year or day/month/year, short or full years, dotted or month-name dates, and 12/24-hour clocks with optional seconds. Displayed times remain UTC; stored timestamps, exact inputs, imports and exports retain their original precision.
- View interactive query tables and bar-chart previews inside compatible external MCP chat clients. Search and sort the returned page, and select rows or chart marks to select the corresponding Events in Chronoscope. Clients without MCP Apps support still receive structured results. This viewer is hosted by the external chat client, separately from Chronoscope's SI chat.
- Record the app window as an MP4 through MCP while panning, zooming or playing a timeline. Recording currently requires the native desktop on macOS 15 or later; Windows and Linux video capture are not supported.
- Give connected MCP clients live timeline controls, bounded performance traces, waits for map readiness, saved navigation recipes with cancellation, and subscriptions to workspace, view, result and job changes. These controls require the relevant running desktop/session; they do not require video recording. See [live MCP tools and limits](docs/MCP-LIVE.md).
- Bundle basic offline Balanced world terrain. Unload or restore it, replace it with custom DTED, and preserve its built-in identity in portable workspaces without copying the world pack into each file.
- Run guided data profiles, duplicate-group searches, outlier detection and trajectory summaries locally, with scope and field choices, progress, cancellation and saved linked results. No SI connection is required.
- Review an import's mapping and full-file quality before accepting it. Return to mapping without losing the draft, review location gaps and possible duplicates, and export the complete rejected-row report before importing Events.

### Improved

- Remove the bottom-left display description overlay from map views, including heat-map smoothing, density, clustering and bloom text.

- Make the playback popup compact and give Fade the same switch style as other toggles. With Fade enabled, departing markers, tracks and trails fade more quickly. With Fade disabled, playback retains a growing filtered history until the next loop; the map, table, selection and query scope agree. The setting persists in saved views and workspaces and is available to MCP clients.
- Organize Preferences into General, Workspace, Display and Agent access. Draft edits survive category changes and agent setup; Save applies all categories and Cancel discards form edits.
- Default new profiles to System appearance and follow live system light/dark changes. Retain explicit saved Light/Dark choices. Changing appearance or date/time display preserves the camera and loaded map/terrain resources. Remove the distracting terrain-status banner from the map; terrain details remain available in Layers and Terrain settings.
- Use one time-elevation slider in Globe and Time, with zero turning elevation off. Simplify navigation controls, use a hand icon for dragging, and preserve reversible pane collapse for older expanded workspaces.
- Extend the Time view's ground across the visible viewport while preserving its time-axis reference. Place four draggable grab spheres at the viewport edges and load imagery for the expanded area.
- Add Sync views to share geographic focus and heading across Time, Map and Globe, with shared tilt between Time and Globe. Keep Map flat while allowing rotation, and preserve each view's camera in workspaces and named views.
- Add clickable Time and Map thumbnails for all six offline demos. Improve demo-picker contrast and arrange New analysis with suggestions on the left and task details on the right. Rename the toolbar views to Time and Map, and show the app version in native window titles.
- Add a welcome workspace with Open data, offline demos, recent saved workspaces and keyboard hints. Dialogs keep keyboard focus and return it to the initiating control when dismissed.

### Fixed

- Update Tokio to 1.53.3 to address RUSTSEC-2026-0386 (AsyncFd I/O safety). Retain matching dependency notices and source.

- Share identical in-flight imagery requests and retain loaded imagery during viewport refreshes, avoiding empty replacement canvases. Keep stationary cameras from triggering unnecessary redraws.
- Preserve the full Event selection during slower double-click zoom, including off-screen Events and selections larger than the displayed subset. Prevent delayed restoration from overwriting newer selections, edits or workspace changes.
- Correct terrain-picking failures, polar view synchronization, live playback responsiveness and full-range pause behavior. Stop stale MCP scenario completions from updating a replacement workspace.
- Keep SI sends attached to their intended conversation through reconnects, retain rejected drafts for copying, and prevent late autosaves from overwriting newer text.
- Keep graphics-recovery warnings visible until restoration finishes.

### Maintenance

- Protect normal local builds and validation with one shared workspace lock, one Cargo worker and serial unit tests. On macOS, monitor CPU/RAM pressure and free disk space and prevent idle system sleep during guarded work, including while the display is locked. Add a preview-first cleanup tool for old completed test profiles that retains evidence and native app profiles.
- Share source verification between local checks and manual hosted builds, including generated-contract checks against the built CLI. Verify version labels through actual app dialogs. Fix Windows short/long-path comparisons in packaging tests and verify Fade survives portable-workspace round trips.
- Reuse generated engine definitions for frontend preferences, filters and saved cameras; separate Preferences/dialog ownership, camera persistence, scene colors and resource-change decisions. Choose explicit error categories for argument validation and saved navigation recipes while preserving older error adapters.
- Index maintained dependency workarounds with version checks and removal gates. Add read-only release preflight/version planning so manifests, lockfiles and release notes stay consistent; preserve historical versions and downloads.
- Separate import, analysis, map settings, table gestures, file routing and operation jobs into focused frontend modules while retaining shared save/close coordination.

## 0.15.2 — experimental preview, 2026-10-23

[Windows x64 and Apple Silicon macOS downloads](https://github.com/TimeScope/timescope/releases/tag/v0.15.2) use `ece70335d254c2b09437975c82434ca969f30739`. Both exact packages passed narrow native hosted validation; Windows is unsigned and macOS is ad hoc signed, not notarized. Source archives, notices, checksums and receipts accompany the downloads. See [installation status](docs/INSTALLATION.md) for limits.

- Refresh data and imagery continuously during 2D panning, with bounded viewport queries instead of waiting for mouse release.
- Add focused AI explanations and reviewed, additive tag suggestions.
- Validate the actual packaged executables, including Tauri's NSIS bundle marker and the sealed Mac app archive.

- Add bounded WGS84 XY Shapefile and vector GeoPackage imports through Open, reference layers, Events, CLI/MCP, and portable saves. Preserve original files, polygon holes, multipart geometry, exact source IDs and GeoPackage table names. See [supported inputs and limits](docs/VECTOR-IMPORTS.md).
- Pin reviewed Rust vector readers with minimal features and retained dependency licenses. Align the declared Rust minimum with the existing locked dependency requirement (1.96).

- Compact charts now float over the map, with readable small-chart axes and expandable chart notes. Widen chart restores editing controls.

- Preserve fractional-second timestamp bounds in the CLI/MCP snapshot output contract, including global earthquake catalogs.

- Replace uncertain/noncommercial media with public-domain Natural Earth shaded relief and generated synthetic GIS fixtures. Refresh the concise README with eight native Mac screenshots and per-capture credits; retire outdated promo compositions and imagery.
- Security: update Rand to 0.8.6, Calamine to 0.37.0, ZIP to 9.0.5 and locked TLS/certificate dependencies to patched releases. Archive names and stored-data offsets now handle the newer ZIP API explicitly, retaining path, symlink and size checks. Older 0.15.1 preview binaries remain unchanged.
- Publication preparation: privacy documentation, guided bug and feature forms, a pull-request checklist, and explicit owner/publication gates.
- Current source includes export-pair/provenance fixes, updated distribution notices and the documented GLib security backport. The 0.15.2 preview downloads include these changes; older previews remain unchanged.

## 0.15.1 — historical development previews (not included)

These historical builds are context only, not downloads in this clean repository. No earlier binaries, release attachments or source history are included. They were separate builds, not one matched cross-platform release:

| Build | Published | Application source | Status |
| --- | --- | --- | --- |
| macOS Apple Silicon | 2026-10-20 | `d9e6128908736e9777d5cf952c76beb2d7182f54` | Ad hoc signed; not notarized; fresh downloaded-app startup unverified. |
| Windows x64 | 2026-10-21 | `59a22e4af509bec70a3e184466fd6d546a65b5cc` | Unsigned; Wine console/engine checks; native installation and GUI unverified. |

Highlights include eight chart starters and persistent Rust-backed analytics, fractional-second Event timestamps, SI improvements, collapsible pane rails and expanded space-time mapping. The newer Windows build also includes SI HTTPS client-certificate integration and compass/time-rail changes. Neither executable contains all subsequent `main` changes.

## 0.14.1 — historical macOS development preview

Apple Silicon development build from `f5b30125944e3d11efe3cc7d558ad4e8ac1f5d18`. Packaging revision 2 repaired the local application identity, but fresh quarantined-download startup still stalled on the test Mac. It is historical and is not the recommended preview. Its original release notes and executable are not included here.

This is a curated release summary, not a reconstructed history of every earlier experiment. Future entries should name user-visible changes, exact source, supported platforms and known limitations without carrying test claims forward from a different binary.
