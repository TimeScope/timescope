import assert from "node:assert/strict";
import path from "node:path";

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
