import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";

// Both playback suites need the same deterministic 100k events in a fresh workspace.
export async function importPlaybackTracks(api, out) {
  const csv = path.join(out, "regional-100k.csv");
  const rows = ["entity,timestamp,latitude,longitude,category"];
  for (let t = 0; t < 1000; t++)
    for (let e = 0; e < 100; e++)
      rows.push(
        `Track ${String(e).padStart(3, "0")},${new Date(1735689600000 + t * 1000).toISOString()},${32 + e * 0.004 + Math.sin(t / 35) * 0.025},${-80 + t * 0.0005 + Math.cos(t / 35) * 0.025},C${e % 5}`,
      );
  fs.writeFileSync(csv, rows.join("\n"));
  const preview = await api("import_preview", { path: csv, storage: "disk" });
  await api("import_commit", { import_id: preview.import_id });
}

// Wait for an actual pick, including the asynchronous WebGPU readback.
// A pending Promise is truthy even when its eventual result is a miss.
export async function waitForPick(page, probe, argument) {
  const deadline = Date.now() + 30000;
  do {
    const result = await page.evaluate(probe, argument);
    if (result) return result;
    await page.evaluate(() => new Promise(requestAnimationFrame));
  } while (Date.now() < deadline);
  throw Error("No matching pick within 30 seconds");
}

// Shared mechanics, with a complete persisted-config assertion. Each caller
// retains its type-specific pixel, control, title and exact-selection checks.
export async function roundTripChart(page, api, filename) {
  const scene = await page.evaluate(() => window.__chronoscope.captureScene());
  await api("save", { path: filename, scene });
  await api("open", { path: filename });
  await page.reload();
  await page.waitForFunction(
    () => window.__chronoscope?.snapshot && !window.__chronoscope.busy,
  );
  const restored = (await api("snapshot", { compact: true })).scene;
  assert.deepEqual(
    restored.chart,
    scene.chart,
    "Portable reopen preserves the complete chart configuration",
  );
  assert.deepEqual(
    restored.chart_presets,
    scene.chart_presets,
    "Portable reopen preserves every named chart preset",
  );
}

/** Disable network map layers without losing the profile's unrelated settings.
 * Terrain stays as configured unless a suite requests a flat fixture.
 */
export async function useOfflineMaps(api, { flatTerrain = false, ...overrides } = {}) {
  const previous = await api("preferences");
  await api("preferences", {
    preferences: {
      ...previous,
      basemap: "none",
      map: { ...previous.map, enabled: false },
      map_layers: [],
      ...(flatTerrain ? { terrain_path: null, terrain_builtin: false } : {}),
      ...overrides,
    },
  });
  return previous;
}

/** Block remote HTTP(S) while leaving local resources and browser data URLs alone. */
export function blockExternalRequests(page, base, onBlocked) {
  return page.route("**/*", (route) => {
    const target = route.request().url();
    if (/^https?:/.test(target) && !target.startsWith(base + "/")) {
      onBlocked?.(target);
      return route.abort();
    }
    return route.continue();
  });
}

/** Start the shared hurricane point/track fixture; keep scenario assertions in each suite. */
export async function openHurricanePoints(api, root, { bloom = false } = {}) {
  await api("open", {
    path: path.join(root, "samples/atlantic-hurricanes-2016-2025.chronoscope"),
  });
  await useOfflineMaps(api, { flatTerrain: true });
  await api("view_set", {
    mode: "space-time",
    inspector_tab: "views",
    display: {
      mode: "points",
      bloom,
      spatial_culling: false,
      show_points: true,
      show_tracks: true,
      show_trails: true,
      trail_gap_minutes: 0,
      trail_pixels: 0,
      track_opacity: 0.25,
      trail_opacity: 0.25,
    },
  });
}

/** Start a fresh page for the full hurricane study in each independent browser. */
export async function openHurricanePage(browser, url, token, errors, options) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.setDefaultTimeout(30000);
  page.on("pageerror", error => errors.push(error.message));
  recordRendererErrors(page, errors, options);
  await blockExternalRequests(page, url);
  await openWorkspacePage(page, url, token, { count: 3568, renderedPoints: 3568 });
  await page.evaluate(() => window.__chronoscope.ready);
  return page;
}

// Isolate manual scene changes from automatic viewport refreshes.
export function freezeHurricaneView(page) {
  return page.evaluate(() => {
    const view = window.__chronoscope.view;
    view.onViewportChange = () => {};
    view.onSceneChange = () => {};
  });
}

/** Wait for the requested dataset and, where required, its visible Cesium points. */
export async function openWorkspacePage(page, url, token, { count, renderedPoints } = {}) {
  await page.goto(url + "/#token=" + token);
  await page.waitForFunction(({ count, renderedPoints }) => {
    const app = window.__chronoscope;
    return !!app?.snapshot && !app.busy &&
      (count === undefined || app.snapshot.count === count) &&
      (renderedPoints === undefined || app.view.renderPoints.length === renderedPoints);
  }, { count, renderedPoints });
}

export async function expandRightPane(page) {
  const expand = page.getByRole("button", { name: "Expand right pane", exact: true });
  if (await expand.isVisible()) await expand.click();
}

/** Keep intentionally injected render failures out of the real-error report. */
export function recordRendererErrors(page, errors, { log = false } = {}) {
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (log) console.log("BROWSER", text);
    if (/Cesium render failure/.test(text) && !text.includes("QA injected")) errors.push(text);
  });
}

// Exercise resident rendering on a controlled full profile. The browser still
// uses its actual renderer, and explicit pressure checks still use the governor.
export async function holdFullGraphicsProfile(page) {
  await page.evaluate(async () => {
    const app = window.__chronoscope;
    await app.ready;
    const view = app.view;
    clearTimeout(view.resourceTimer);
    view.resourceGovernor.level = 0;
    view.applyResourceGraphics();
    await app.refresh(false, false);
  });
}

/** Fit the same flat wildlife study for the time rail and geographic window checks. */
export async function prepareWildlifeStudy(api) {
  await api("demo_open", { id: "local-wildlife" });
  await useOfflineMaps(api, { flatTerrain: true, theme: "dark" });
  await api("wmts_access", { settings: { offline: true } });
  await api("view_set", {
    mode: "space-time",
    inspector_tab: "views",
    display: {
      mode: "points",
      bloom: false,
      spatial_culling: false,
      show_points: true,
      show_tracks: true,
      show_trails: true,
    },
  });
}

export async function fitWildlifeStudy(page, url, token, { expandPane = false, smoothGraphics = true } = {}) {
  await openWorkspacePage(page, url, token, { renderedPoints: 3439 });
  if (expandPane) await expandRightPane(page);
  await page.evaluate(() => window.__chronoscope.ready);
  await page.locator("#fit").click();
  await page.waitForFunction(() => !document.querySelector("#fit").disabled);
  await page.waitForFunction(() => window.__chronoscope.view.bounds[0] > -80);
  await page.evaluate(async (smooth) => {
    const app = window.__chronoscope;
    // Keep the geographic extent fixed while the tests move the camera.
    app.view.onViewportChange = () => {};
    app.view.onSceneChange = () => {};
    await app.filterIdle();
    await app.displayIdle();
    if (!smooth) await app.setSmoothGraphicsForTesting(false);
    await app.refresh(true, false);
    app.view.fit();
    await app.sceneIdle();
  }, smoothGraphics);
}

/** Run GIS loaders under the packaged desktop policy and record all blocked requests. */
export async function configureGisPage(page, url, root, externalRequests) {
  const desktopCsp = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"),
  ).app.security.csp;
  await page.addInitScript(() => {
    window.__gisCsp = [];
    document.addEventListener("securitypolicyviolation", (event) =>
      window.__gisCsp.push({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
      }),
    );
  });
  await page.route("**/*", async (route) => {
    if (
      /^https?:/.test(route.request().url()) &&
      !route
        .request()
        .url()
        .startsWith(url + "/")
    ) {
      externalRequests.push(route.request().url());
      await route.abort();
    } else if (
      route.request().isNavigationRequest() &&
      route.request().resourceType() === "document"
    ) {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          "content-security-policy": desktopCsp,
        },
      });
    } else await route.continue();
  });
}

export async function refreshGis(page) {
  await page.evaluate(() => window.__chronoscope.refresh(true, false));
  await page.waitForFunction(() => !window.__chronoscope.busy);
}
