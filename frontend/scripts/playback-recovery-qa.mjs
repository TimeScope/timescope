import { holdFullGraphicsProfile } from "./workspace-qa-helpers.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";
import fs from "node:fs";

await withLocalApp("playback-recovery", async (app) => {
  const { page } = app;
  await page.evaluate(() => localStorage.setItem("chronoscope-smooth-playback", "false"));
  await page.reload();
  await page.waitForFunction(() => window.__chronoscope?.snapshot && !window.__chronoscope.busy);
  await holdFullGraphicsProfile(page);
  await checkModeChanges(app);
  await checkTrackFallback(app);
  await checkTerrainRetry(app);
});

async function setGraphics(page, enabled) {
  await page.evaluate((value) => window.__chronoscope.setSmoothGraphicsForTesting(value), enabled);
  if (!enabled) await page.evaluate(() => window.__chronoscope.sceneIdle());
}

async function prepareTracks({ page, api }, view, display = {}) {
  const { scene } = await api("view_set", {
    fit: true,
    ...view,
    display: {
      mode: "points",
      show_points: true,
      show_tracks: true,
      show_trails: false,
      bloom: false,
      spatial_culling: false,
      ...display,
    },
  });
  await page.evaluate(async (scene) => {
    const app = window.__chronoscope;
    await app.restoreScene(scene);
    await app.refresh();
    await app.sceneIdle();
  }, scene);
  try {
    await page.waitForFunction(() => window.__chronoscope.view.residentPlaybackActive, null, {
      timeout: 60000,
    });
  } catch (error) {
    const state = await page.evaluate(() => {
      const app = window.__chronoscope;
      return {
        graphics: app.graphicsStatus,
        reason: app.view.residentPlaybackReason(),
        profile: app.view.resourceLimits.name,
        pointCount: app.view.points.length,
      };
    });
    throw new Error("Resident playback did not start: " + JSON.stringify(state), { cause: error });
  }
}

async function startPlayback(page, settings) {
  return page.evaluate(async (config) => {
    const c = window.__chronoscope;
    await c.liveViewRequest("view_playback", { action: "configure", ...config });
    await c.liveViewRequest("view_playback", { action: "play" });
    return {
      playing: c.view.playback,
      resident: c.view.residentPlaybackActive,
      diagnostics: c.view.diagnostics(),
    };
  }, settings);
}

async function pauseAndCheckMembership({ page, api }) {
  const actual = await page.evaluate(async () => {
    const app = window.__chronoscope;
    await app.liveViewRequest("view_playback", { action: "pause" });
    await app.filterIdle();
    await app.sceneIdle();
    return app.view.points.map((p) => p.id);
  });
  const exact = await api("render_data", { max_points: 100000 });
  assert.deepEqual([...actual].sort(), exact.ids.sort());
  return actual;
}

async function checkModeChanges(app) {
  const { page, api, root, pass } = app;
  assert.equal(await page.locator("#vfx-smooth-playback, .smooth-playback-controls").count(), 0);
  const layout = await page.evaluate(() => ({
    workspace: document.querySelector(".workspace").getBoundingClientRect().bottom,
    viewport: innerHeight,
    rows: getComputedStyle(document.querySelector("#app")).gridTemplateRows.split(" ").length,
  }));
  assert.equal(layout.rows, 2);
  assert.equal(layout.workspace, layout.viewport);
  await api("open", {
    path: path.join(root, "samples/starlink-128-predicted-orbits-2024.chronoscope"),
  });
  const s = await api("snapshot", { include_statistics: false }),
    [lo, hi] = s.time_bounds;
  // Keep real altitude data but bound the number of tracks for this recovery test.
  const hiddenEntities = Object.keys(s.entities).slice(8);
  assert(hiddenEntities.length > 0);
  await api("filter", {
    filter: {
      start: lo,
      end: lo + (hi - lo) * 0.2,
      hidden_entities: hiddenEntities,
    },
  });
  await prepareTracks(app, { mode: "globe", globe_altitude: true });
  pass(
    "Graphics starts automatically despite a retired stored opt-out, and the removed bar leaves no reserved space",
  );
  await page.evaluate(() => {
    const v = window.__chronoscope.view,
      original = v.beginResidentPlayback;
    window.__transientPreparationFailures = 0;
    v.beginResidentPlayback = async function (...args) {
      if (!window.__transientPreparationFailures++)
        throw Error("CONFLICT: revision changed during scene configuration");
      v.beginResidentPlayback = original;
      return original.apply(this, args);
    };
  });
  await setGraphics(page, false);
  await setGraphics(page, true);
  await page.waitForFunction(() => window.__chronoscope.view.residentPlaybackActive, null, {
    timeout: 60000,
  });
  assert(await page.evaluate(() => window.__transientPreparationFailures >= 2));
  pass("A transient revision conflict retries preparation without reopening the workspace");
  await startPlayback(page, { speed: 1, increment_seconds: 60, fade_amount: 50 });
  async function switchWhilePlaying(mode) {
    await page.locator('[data-view="' + mode + '"]').click();
    await page.waitForFunction(
      (expected) => {
        const v = window.__chronoscope.view;
        return v.mode === expected && v.playback && v.residentPlaybackActive;
      },
      mode,
      { timeout: 60000 },
    );
  }
  await switchWhilePlaying("map");
  await page.waitForTimeout(1500);
  const result = await page.evaluate(() => ({
    playing: window.__chronoscope.view.playback,
    active: window.__chronoscope.view.residentPlaybackActive,
    diagnostics: window.__chronoscope.view.diagnostics(),
  }));
  assert(result.playing && result.active);
  assert.equal(result.diagnostics.renderErrorCount, 0);
  pass("Playback resumes prepared graphics after a Globe-to-Map transition");
  await switchWhilePlaying("space-time");
  await page.locator('[data-view="globe"]').click();
  await switchWhilePlaying("map");
  pass("Time and rapid view changes recover the final prepared renderer");
  await pauseAndCheckMembership(app);
  pass("Pause after recovery retains exact visible event membership");
}

async function checkTrackFallback(app) {
  const { page, api, out, pass } = app;
  const csv = path.join(out, "wide-timed-track.csv");
  fs.writeFileSync(
    csv,
    "entity,timestamp,latitude,longitude\nA,2026-01-01,10,-10\nA,2026-01-02,10,-11\nA,2026-01-10,30,-110\n",
  );
  const ticket = await api("import_preview", { path: csv });
  await api("import_commit", { import_id: ticket.import_id, append: false });
  const s = await api("snapshot", { compact: true }),
    [lo, hi] = s.time_bounds;
  await api("filter", { filter: { start: lo, end: lo + 86400 } });
  await prepareTracks(app, { mode: "space-time" }, { trail_gap_minutes: 0 });
  assert.equal(await page.evaluate(() => window.__chronoscope.view.resident.diagnostics().pointCount), 2);
  const playing = await startPlayback(page, { speed: 0.25, increment_seconds: 86400 });
  fs.writeFileSync(path.join(out, "playing.json"), JSON.stringify(playing, null, 2));
  assert(playing.playing);
  assert.equal(
    playing.resident,
    false,
    "A failed full-study replacement must not keep its old two-event subset active",
  );
  pass(
    "Time playback switches safely from an eligible stopped window to canonical rendering when full-study raw track wrapping is unsupported",
  );
  await page.waitForTimeout(1200);
  const actual = await pauseAndCheckMembership(app);
  const final = await page.evaluate(() => window.__chronoscope.view.diagnostics());
  assert.equal(final.renderErrorCount, 0);
  pass(
    "Fallback playback/pause retains exact engine IDs and never installs geometry with invalid longitude-split attributes",
  );
  fs.writeFileSync(
    path.join(out, "details.json"),
    JSON.stringify({ playing, final, ids: actual, bounds: [lo, hi] }, null, 2),
  );
}

async function checkTerrainRetry(app) {
  const { page, api, root, pass } = app;
  await api("open", {
    path: path.join(root, "samples/animal-gps-black-rock-forest-2023-03.chronoscope"),
  });
  const prefs = await api("preferences");
  await api("preferences", {
    preferences: {
      ...prefs,
      terrain_builtin: true,
      terrain_path: null,
      terrain_vertical_datum: "egm96",
    },
  });
  await prepareTracks(app, {
    mode: "globe",
    globe_time: false,
    globe_altitude: false,
  });
  await setGraphics(page, false);
  await page.evaluate(() => {
    const v = window.__chronoscope.view,
      old = v.beginResidentPlayback;
    window.__restoreBegin = () => (v.beginResidentPlayback = old);
    window.__failedPrep = false;
    v.beginResidentPlayback = async () => {
      window.__failedPrep = true;
      throw Error("Terrain source not ready yet");
    };
  });
  await setGraphics(page, true);
  await page.waitForFunction(() => window.__failedPrep);
  await page.waitForTimeout(100);
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    window.__restoreBegin();
    await c.view.setTerrain(null);
    await c.rebuildTerrain();
    await c.sceneIdle();
  });
  await page.waitForFunction(() => window.__chronoscope.view.residentPlaybackActive, null, { timeout: 5000 });
  assert(await page.evaluate(() => window.__chronoscope.view.diagnostics().terrain.terrainActive));
  pass("Newly installed terrain retries a preparation blocked by an earlier failure");
}
