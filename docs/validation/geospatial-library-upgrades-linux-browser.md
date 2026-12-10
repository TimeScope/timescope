# Geospatial library evaluation browser failures

The December 9, 2026 Linux browser validation left **23 failing suites on `evaluation/geospatial-library-upgrades`**. Every one of those suites also failed on `main` in the full run or an isolated rerun. The table records the failing assertions and waits that the logs show. A timeout during setup leaves the behavior under test unverified.

Follow-up testing on Windows with Codex was reported to have reproduced none of these failures. The Windows test configuration and suite list were unspecified. The results below come from Playwright driving headless Chromium on Linux with SwiftShader software rendering, a production frontend build, and a debug CLI build.

## Revisions and results

- The baseline was `main` at `ca6dd37`. The evaluation run began with branch changes in the working tree, resumed at `0378d35`, and used `fda46f7` for the isolated reruns.
- The full browser runs passed 57 of 86 suites on `main` and 62 of 87 on the evaluation branch. Both runs resumed after their output connections closed. The additional branch suite, `wmts-native-qa`, passed.
- Four failures initially appeared only on the evaluation branch. `cesium-context-qa` and `wkt-wmts-qa` passed in isolated reruns, bringing the branch to 64 of 87 passing. `basemap-qa` and `balanced-terrain-qa` failed in isolation on both revisions after passing in the full `main` run.

## Failures seen on both revisions

| Suite | Observed failure |
| --- | --- |
| [assistant-qa](../../frontend/scripts/assistant-qa.mjs#L144) | Timed out after 30 s waiting for `#edit-lat` to become visible after selecting the time-only Event. |
| [balanced-terrain-qa](../../frontend/scripts/balanced-terrain-qa.mjs#L219) | The Antarctic polar Globe view failed the terrain refinement and idle check. Both revisions failed in isolation. |
| [basemap-qa](../../frontend/scripts/basemap-qa.mjs#L256) | After hiding the reference imagery and re-enabling Streets, a view change timed out after 90 s waiting for tiles to settle. Both revisions failed in isolation. |
| [cesium-parity-qa](../../frontend/scripts/cesium-parity-qa.mjs#L612) | Both runs reached the playback fade checks. On `main`, the test tried to read `started` from an undefined value. On the branch, the `retained` assertion failed with an elapsed time of 1,513.9 ms and a departure interval of 800 ms. |
| [demo-picker-qa](../../frontend/scripts/demo-picker-qa.mjs#L21) | The actual demo list contained a `columbia-gorge` entry with a `globe` hero and view index `0`. The expected list omitted it. |
| [field-roles-qa](../../frontend/scripts/field-roles-qa.mjs#L125) | Timed out waiting to click `#chart-field-roles`. |
| [flight-pan-qa](../../frontend/scripts/flight-pan-qa.mjs#L13) | Timed out after 30 s waiting for 11,018 Events, active resident playback, and an idle workspace before the camera gestures. |
| [focused-ai-qa](../../frontend/scripts/focused-ai-qa.mjs#L90) | Timed out after 30 s waiting for `#suggest-tags` to become visible. |
| [navigation-table-cleanup-qa](../../frontend/scripts/navigation-table-cleanup-qa.mjs#L155) | A Space-time middle drag moved the fixed pivot 170.996 px on `main` and 171.144 px on the branch. The assertion requires less than 0.5 px of drift. |
| [playback-fade-qa](../../frontend/scripts/playback-fade-qa.mjs#L77) | Timed out after 30 s waiting for dark theme and active resident playback after the light marker styling check passed. |
| [playback-recovery-qa](../../frontend/scripts/playback-recovery-qa.mjs#L17) | Timed out after 60 s waiting for resident playback at startup, before the recovery steps. |
| [resident-reference-qa](../../frontend/scripts/resident-reference-qa.mjs#L23) | Timed out after 30 s waiting for active resident playback during Globe Altitude setup. |
| [resource-pressure-qa](../../frontend/scripts/resource-pressure-qa.mjs#L80) | Timed out after 175 s waiting for the resource governor to restore the `full` profile after pressure was released. Earlier pressure and playback checks passed. |
| [si-certificate-qa](../../frontend/scripts/si-certificate-qa.mjs#L40) | Timed out waiting to click `#si-settings` during the certificate settings flow. |
| [si-rich-chat-qa](../../frontend/scripts/si-rich-chat-qa.mjs#L240) | Timed out after 30 s waiting for a browser `page` event after clicking the chat popout. |
| [si-settings-qa](../../frontend/scripts/si-settings-qa.mjs#L238) | Timed out after 30 s waiting for a browser `page` event after clicking the chat popout. Earlier discovery, grants, and compact-window checks passed. |
| [spectate-qa](../../frontend/scripts/spectate-qa.mjs#L87) | The measured playback rate missed the target of 0.9 by at least the 0.18 tolerance. Attaching, free flight, and spectate checks passed first. |
| [spectrum-qa](../../frontend/scripts/spectrum-qa.mjs#L59) | The Notifications bell extended beyond the viewport in the window-width checks. |
| [terrain-preparation-recovery-qa](../../frontend/scripts/terrain-preparation-recovery-qa.mjs#L9) | Timed out after 30 s waiting for active resident playback before testing terrain recovery. |
| [track-wrap-fallback-qa](../../frontend/scripts/track-wrap-fallback-qa.mjs#L14) | Timed out after 30 s waiting for active resident playback before testing the track wrap fallback. |
| [upload-paging-qa](../../frontend/scripts/upload-paging-qa.mjs#L13) | Timed out after 30 s waiting for active resident playback before the viewport paging assertions. |
| [vfx-coverage-qa](../../frontend/scripts/vfx-coverage-qa.mjs#L93) | Timed out after 30 s waiting for `smoothPlaybackActive`. |
| [vfx-full-app-qa](../../frontend/scripts/vfx-full-app-qa.mjs#L85) | Timed out after 30 s waiting for `residentPlaybackActive`. |

## Other comparison failures

Eight suites failed on `main` and passed on the evaluation branch.

| Suite | Observed failure on `main` |
| --- | --- |
| [hex-density-qa](../../frontend/scripts/hex-density-qa.mjs#L79) | Timed out waiting for an exact cell pick after switching to H3. |
| [pan-direction-qa](../../frontend/scripts/pan-direction-qa.mjs#L33) | Timed out waiting for the 3,568-Event workspace to finish opening. |
| [playback-speed-qa](../../frontend/scripts/playback-speed-qa.mjs#L273) | The measured rate was about 0.167 at a requested rate of 0.25, outside the 0.08 tolerance. |
| [real-demos-qa](../../frontend/scripts/real-demos-qa.mjs#L97) | Timed out waiting for a demo to become ready after the NOAA AIS checks. |
| [sidebar-time-qa](../../frontend/scripts/sidebar-time-qa.mjs#L30) | Timed out waiting for the 3,568-Event workspace to finish opening. |
| [space-time-window-qa](../../frontend/scripts/space-time-window-qa.mjs#L76) | Timed out waiting for 3,439 rendered points and an idle view. |
| [subsecond-qa](../../frontend/scripts/subsecond-qa.mjs#L110) | The timestamp remained `1791879301.375` after the inspector edit expected to set it to `1791879301.400123`. |
| [track-style-qa](../../frontend/scripts/track-style-qa.mjs#L376) | Timed out in the Globe budget check after the 10,000- and 100,000-Event opacity checks passed. |

## Reproduction commands

Run the [local validation runner](../../scripts/validate_local.py) from the root of each checkout. The full command uses two browser jobs. The focused command runs one browser suite at a time with the full-tier settings and reproduces the isolated comparison setup. The runner disables live public WMTS checks.

```sh
python3 scripts/validate_local.py --tier full --browser --browser-jobs 2
python3 scripts/validate_local.py --tier full --browser-jobs 1 \
  --suite basemap-qa.mjs --suite balanced-terrain-qa.mjs
```
