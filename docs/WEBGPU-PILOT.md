# TimeScope WebGPU pilot

The WebGPU-only build runs the entire TimeScope frontend with one Cesium
implementation. It uses the same Rust engine as the standard build. The
viewer, scene objects, appearance shaders, pick passes, workers and device
recovery all use WebGPU. The build rejects bundled Cesium WebGL modules,
omits their public assets and ignores renderer URL overrides. If WebGPU
cannot start, the user sees an error.

The standard frontend and full desktop packaging use WebGL2. The local dual
build and the [quick Windows installer](OFFLINE-GITLAB.md) start in WebGL2
and add a WebGL / WebGPU switch immediately left of
Notifications. Choosing a renderer pauses playback, synchronizes the current
scene with the Rust workspace and reloads the frontend. Camera, filters,
selections and unsaved workspace data stay in the running process. Finish
editing before switching because menus and temporary tools close. The
choice is saved per browser profile. A new profile starts in WebGL2.

## Build locally

In the [renderer checkout](https://github.com/dev1837457/Cesium-Renderer-WebGPU),
install dependencies, then run `npm run pack-webgpu`. Use the resulting
`.tgz` from `Build/WebGPU`. The renderer and TimeScope must use the same
CesiumJS version. Use a renderer with `Primitive.pointSize` and WGSL
`pointVisible` support (renderer commit `0473daf` or later). For a quick iteration, the renderer checkout itself also
works after `npm run build-release`.

From the TimeScope root in PowerShell, adjust the archive and browser paths
to the local machine. Use the repository's Node, npm and Rust toolchains.

```powershell
$archive = (Resolve-Path "C:\path\to\renderer.tgz").Path
npm --prefix frontend ci
npm --prefix frontend run build
cargo build --release --locked -p timescope --bin timescope
npm install --prefix .qa/pilot --ignore-scripts --no-audit --no-fund "$archive"
$port = (Resolve-Path .qa/pilot/node_modules/@dev1837457/cesium-renderer-webgpu).Path
npm --prefix frontend run build:webgpu-only -- "$port"
```

Pass the directory containing the renderer's package.json. The result is
`frontend/dist-webgpu-only`. The live view
commands report the active backend as `WebGL2` or `WebGPU` with
`renderer: "cesium"`. The hardware acceleration field stays `unknown`.
The saved scene format is unchanged.

## Test the full swap

```powershell
$env:CHRONOSCOPE_CLI = (Resolve-Path target/release/timescope.exe).Path
$env:CHRONOSCOPE_QA_RUST_PROFILE = "release"
$env:CHRONOSCOPE_CHROMIUM = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:CHRONOSCOPE_QA_HARDWARE = "1"
$env:CHRONOSCOPE_QA_FRAMES = "3600"
npm --prefix frontend run test:webgpu -- --only
$env:CHRONOSCOPE_QA_FRONTEND = (Resolve-Path frontend/dist-webgpu-only).Path
$env:CHRONOSCOPE_QA_WEBGPU = "1"
node frontend/scripts/upload-paging-qa.mjs
node frontend/scripts/resident-reference-qa.mjs
```

The single-backend test denies WebGL context creation on canvas and offscreen
canvas. It requires WebGPU even when the URL requests WebGL, and verifies the
error shown when the API, adapter or device is unavailable. The upload test
checks visible and time-clipped pixels and raw GPU picking across page
boundaries. For the terrain test, place the verified Balanced terrain pack
at `target/release/terrain/balanced.cterrain` next to the release CLI.

## Compare the two renderers

```powershell
npm --prefix frontend run build:webgpu -- "$port"
npm --prefix frontend run test:webgpu
```

The dual build writes `frontend/dist-webgpu`. The browser test clicks the
switch in both directions and verifies selection, filters and camera after
each reload. On Windows, embed that build in the release desktop executable
with a separate application identifier and the existing Tauri security policy.

```powershell
./scripts/build_renderer_preview.ps1
```

To rebuild both the frontend and the desktop in one step, supply
`-RendererPath $port`. The preview uses `target/release/timescope-desktop.exe`.
Use an isolated `CHRONOSCOPE_DATA_DIR` and `WEBVIEW2_USER_DATA_FOLDER`
when running it next to your regular installation.

Use a WebGPU-capable Chromium installation. On other platforms set the CLI
and browser to the corresponding local binaries. Each run uses an isolated
profile with the offline hurricane dataset. The harness enforces the desktop content security policy, blocks external
requests and checks that startup chooses each requested renderer. It also
simulates a missing WebGPU API, an unavailable adapter and a rejected device request.

The harness runs the same camera movements, time scrubs and event picks,
then compares the rendered views. Find the screenshots, `comparison.json`
and browser details under `.qa/webgpu-qa/<run>/`. The median and tail CPU
times measure JavaScript submission. Frame intervals include refresh pacing.
Pick timings include readback. After warmup, the harness collects garbage and
records heap usage every 300 frames. Runs of 1,800 or more frames fail on
more than 32 MiB of retained JavaScript heap growth. These readings do not
measure GPU memory. Run timing comparisons without other GPU tests in flight.

## Verify recovery and scale

Use the same environment as above. These tests require the WebGPU backend
and fail if the app falls back to WebGL2. The scale test creates a synthetic
local workspace and measures import, clustering, playback and reopening.

```powershell
$env:CHRONOSCOPE_QA_FRONTEND = (Resolve-Path frontend/dist-webgpu-only).Path
$env:CHRONOSCOPE_QA_WEBGPU = "1"
$env:CHRONOSCOPE_SCALE_ROWS = "100000"
foreach ($mode in "globe", "space-time", "map") {
  $env:CHRONOSCOPE_QA_CONTEXT_MODE = $mode
  node frontend/scripts/cesium-context-qa.mjs
  if ($LASTEXITCODE) { throw "Recovery failed in $mode" }
}
foreach ($test in "cesium-parity", "cesium-globe-time", "cesium-effects-pixels", "cesium-terrain", "playback-speed", "cesium-scale") {
  node "frontend/scripts/$test-qa.mjs"
  if ($LASTEXITCODE) { throw "$test failed" }
}
```

For the full scale fixture, set `CHRONOSCOPE_SCALE_ROWS` to `1000000`.
Budget at least 6 GiB of free space for the generated profile. On Windows,
`CHRONOSCOPE_SCALE_GPU_MEMORY=1` also samples dedicated and shared memory
for Chromium's GPU process. Set `CHRONOSCOPE_QA_RUST_PROFILE` to the actual
CLI profile for the report. Measurements from a debug CLI include unoptimized
Rust work.

Use a fresh shell for normal WebGL2 QA. In the dual build, append
`?renderer=webgpu` or `?renderer=webgl` before the token fragment to override
the preference for a QA session. If WebGPU startup fails, the app clears
the preference, reports the failure and starts in WebGL2.
After WebGPU device loss, it requests a replacement device and restores the
viewer's state. Repeated failures leave manual recovery available.

## Performance checks

- On a stationary WebGPU view, a hovering pointer or repeated picks can reuse
  an ID pass when the renderer provides `Scene.capturePickIds`. The retained
  pixels are capped at 8 MiB. A new frame, camera change, render request or
  resize invalidates the result. Moving views and larger buffers use ordinary
  asynchronous picking. For a small point or billboard query in a supported
  single-frustum scene, the renderer shifts the viewport onto a 16 × 16
  color and depth target. Other queries retain their full-size target.
  The browser still has to return the ID bytes. Measure the first pick and
  cache fill separately.
- Initial scene restoration gets metadata first and requests markers after
  applying the saved camera and display settings. Play can reuse the last
  complete render after pending writes settle and the engine confirms the
  revision. A cropped view, pending work or a changed revision forces a
  refresh. If a cluster sort or index build is expensive it yields a frame.
- Playback adapts the number of bounded upload pages per frame. Preparation
  stays cancellable until all primitives are ready. During standard cluster
  playback the view adapts its query cadence to the cost of drawing a new
  packet, between 50 and 400 ms. The playback clock advances independently.
- For 20,000 to 1,000,000 instantaneous located points the Rust engine can
  index time windows in memory. It keeps at most one projection per workspace,
  with up to 64 MB of point data and 2 MiB of interned text. An edit clears it.
  Rich filters, non-point data, durations, altitude, weighted grids, time slabs,
  hexagons and statistics use the applicable SQL paths. Time-window samples
  and cluster counts still respect the selected evidence and viewport.
  A million rows use bounded samples and exact aggregates in both renderers.
  For up to 5,000 selected IDs, the sidebar summary starts with those IDs
  and looks up each event through the unique index. An empty selection
  returns a zero histogram immediately. Larger selections keep SQLite's
  choice of join order. This applies to both renderers.

## GPU time windows and effects

In WebGPU mode, resident line pages can use an ordered compute pass to
produce an index buffer and indirect draw arguments. The shader keeps
segments crossing either boundary and preserves the original order for
translucency. Fragment clipping still uses the exact split time values.
The diagnostic `computeLinePages` counts accelerated pages. Points retain
their entity identifiers and the standard picking path. For independent,
uncompressed timed line pages, the renderer can prepare the source
attributes directly and reuse projections for consecutive matching endpoints.
Other geometry follows Cesium's general primitive pipeline.

Point uploads remain capped at 8,192 vertices per page. WebGPU line
pages can use up to 32,768 vertices. The automatic viewer loop checks
GPU completion every three submitted frames and pauses new submissions
when nine frames are outstanding. Direct renders and exports bypass this
limit. This keeps a fast CPU from queuing stale views during playback.

The optional WebGPU effects module uses the viewer's device to accumulate
weighted bins into a 512 by 512 raster, run separable triangular filters,
select the positive 90th percentile for automatic bloom exposure, and
compose the atlas. Fixed exposure skips the percentile passes. A compatible
renderer exposes `SingleTileImageryProvider.fromGpuBuffer`. Its imagery layer
copies RGBA pixels straight from a storage buffer into a texture on the
same GPU. Heat or automatic exposure reads eight bytes of statistics.
Fixed-exposure bloom alone needs no readback.

Each active or fading atlas keeps its own immutable buffer so that Cesium
can request the tile again after a camera change. When a layer retires,
the module keeps at most one spare buffer for reuse. Allow about 6 MiB
of scratch buffers plus bin storage and about 1 MiB per atlas buffer,
in addition to Cesium's textures. Disabling the effects releases the
compute resources. The module loads on first use and the WebGL-only build
excludes it.

Check `computeBuilds`, `computeReadbackBytes`, `liveGpuTiles`, `computeFallbacks`
and `computeError` on the display layer to identify which path ran. The
worker can produce the same image for a WebGPU scene if the compute kernels
are unavailable. Rust still owns filtering, exact counts, evidence IDs and
selection. The GPU combines the resulting display bins for visualization.

Run `npm run qa:ground-compute` in `frontend` with hardware WebGPU and
`CHRONOSCOPE_CHROMIUM` set to the Chrome executable. It checks weighted
heatmaps, bloom, pinned exposure, overlap, edges, wide kernels, empty
inputs and reuse against the worker math. Compare premultiplied channel
errors as well as the peak, ceiling and exposure. Its warm timings cover
raster construction through GPU completion. The test reads pixels for
validation outside the timed section. Measure imagery and crossfades
in the complete application.

## Limits

- Both backends can preload bounded event sets and clip points and segments
  to the time window in shaders. Existing dataset and geometry limits still
  select standard playback in some scenes. Both playback paths stay on the
  chosen renderer. WebGPU navigation uses globe intersections.
- The renderer's optional point scatter, point culling and Gaussian depth
  sorting features remain disabled by default. Profile those options separately in the renderer benchmark.
- This is a browser integration check. Verify the same workflows in native
  WebViews and on other GPU families before changing the desktop default.
