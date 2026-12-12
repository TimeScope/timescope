# Million-event playback and workspace reopening

TimeScope kept all 1,000,000 events and restored the saved selection after reopening the portable workspace. The main delays were preparing the first clustered view and refreshing the data behind a moving time window. The render loop kept drawing while those queries ran.

## Local Windows results

The benchmark used the optimized Rust CLI, the production frontend and headless Playwright Chromium 159.0.8154.6 on a Core i7-10875H with 16 GiB RAM. WebGL reported an NVIDIA Quadro RTX 3000 via ANGLE and Direct3D 11. The viewport was 1800 × 1100. Offline maps and flat terrain kept public requests at zero.

| Measurement | Run 1 | Run 2 |
| --- | ---: | ---: |
| Full benchmark | 3 min 15 s | 2 min 43 s |
| Import commit | 62.64 s | 49.57 s |
| Initial browser display, including fit and refresh | 29.80 s | 25.92 s |
| Save portable workspace | 13.31 s | 10.25 s |
| Reopen in the engine | 26.06 s | 23.32 s |
| Load the reopened view in a fresh page | 30.46 s | 26.22 s |
| Play command to ready | 388.2 ms | 282.5 ms |
| Cesium frames per second | 54.1 | 54.2 |
| Frame interval, median / 95th percentile | 16.7 / 18.8 ms | 16.8 / 18.2 ms |
| Longest frame interval | 392 ms | 281 ms |
| Distinct filter windows seen at render time | 5 | 6 |
| Peak dedicated GPU memory during playback | 539.3 MiB | 543.5 MiB |
| Peak shared GPU memory during playback | 98.2 MiB | 93.9 MiB |

Each run started with its own local profile and generated a fresh CSV. The second run followed the final frontend build. These timings show the observed range on one host. They do not establish a speedup.

The 34,900,045-byte CSV contains 100 entities with events spaced one minute apart. The initial Auto display represented the full dataset using 1,600 native clusters and a 20,000-event point budget. The test independently counts the coordinates in a cluster and compares them with the engine query and selection. It also checks visible pixel changes when the cluster layer is toggled.

Playback advances a 10% time window by one simulated day per second for ten seconds. The harness counts Cesium `postRender` callbacks and observes the committed filter start at each callback. Repeated frames can show the same data. A high frame rate alone gives little information about how often newly queried records appear. After pause, the time window contained 100,000 events on the first run and 99,999 on the second. The next useful measurement is time spent filtering and preparing each new display packet.

The 1,342,754,816-byte workspace was saved with events 1 and 1,000,000 selected. The run cleared that selection and changed the filter before opening the saved file. It verified both restored IDs, total and visible counts, and a populated cluster layer. Engine reopen and page restoration are timed separately. These runs reuse the engine process and may benefit from the OS file cache. A native app launch from a cold disk can take a different amount of time.

Windows GPU Process Memory counters were sampled once a second for Chromium’s GPU process ID, with ten valid samples in each playback interval. Dedicated and shared peaks are independent. They include browser overhead and can miss shorter peaks. Results describe this synthetic workload on one machine.

## Run locally

Use the prepared Windows build environment with the locked frontend dependencies and Playwright Chromium installed. Allow at least 6 GiB of free space per million-event run. From the repository root in PowerShell, run the following commands.

```powershell
python -B scripts/guarded_run.py -- cargo build --locked --release -p timescope --bin timescope
python -B scripts/guarded_run.py -- npm --prefix frontend run build -- --configLoader runner
$env:CHRONOSCOPE_CLI = (Resolve-Path target/release/timescope.exe).Path
$env:CHRONOSCOPE_QA_RUST_PROFILE = "release"
$env:CHRONOSCOPE_QA_HARDWARE = "1"
$env:CHRONOSCOPE_QA_HEADLESS = "1"
$env:CHRONOSCOPE_QA_ANGLE = "d3d11"
$env:CHRONOSCOPE_SCALE_GPU_MEMORY = "1"
python -B scripts/guarded_run.py -- node frontend/scripts/cesium-scale-qa.mjs
```

The harness creates a unique ignored directory under `.qa/cesium-scale-qa` with `report.json`, `runtime.json`, screenshots and local fixtures. Set `CHRONOSCOPE_SCALE_ROWS` between 10,000 and 1,000,000 for a smaller run. Hardware mode fails if the WebGL renderer cannot be confirmed or reports a software fallback. GPU memory measurement requires Windows performance counters and fails if valid samples are missing. Omit that flag on other platforms and choose the appropriate graphics backend.
