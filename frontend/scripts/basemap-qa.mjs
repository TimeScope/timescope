import { chromium, startLocalServer, writeJsonReport, root } from "./qa-runtime.mjs";
// Real Rust + Cesium + MapLibre. Offline synthetic vector fixture by default;
// CHRONOSCOPE_BASEMAP_LIVE=1 explicitly enables the public-provider showcase.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const live = process.env.CHRONOSCOPE_BASEMAP_LIVE === "1";
const dir =
  process.env.CHRONOSCOPE_QA_DATA_DIR ||
  fs.mkdtempSync(path.join(os.tmpdir(), "chronoscope-basemap-"));
const out =
  process.env.CHRONOSCOPE_QA_SCREENSHOTS || path.join(dir, "screenshots");
fs.mkdirSync(out, { recursive: true });

const report = {
  live,
  passed: false,
  checks: [],
  errors: [],
  csp: [],
  screenshots: [],
};
const record = (name, evidence = {}) => {
  report.checks.push({ name, evidence });
  console.log("PASS", name);
};
const { server, connect, token } = startLocalServer(dir, {
  demo: true,
  cli:
    process.env.CHRONOSCOPE_CLI ||
    path.join(
      root,
      "target/debug/chronoscope" + (process.platform === "win32" ? ".exe" : ""),
    ),
});
let browser;
try {
  const { url, api } = await connect();
  const defaults = await api("preferences");
  assert.equal(defaults.basemap, "streets");
  assert.deepEqual(defaults.map_layers, []);
  record("one default Streets basemap; custom overlays start disabled");
  await api("demo");
  await api("preferences", {
    preferences: {
      theme: "light",
      basemap: "streets",
      map_layers: [],
      map: { ...defaults.map, enabled: false },
    },
  });
  if (!live) {
    const cache = (await api("wmts_access")).directory;
    const seed = (url, value) =>
      fs.writeFileSync(
        path.join(cache, createHash("sha256").update(url).digest("hex")),
        typeof value === "string"
          ? value
          : Buffer.isBuffer(value)
            ? value
            : JSON.stringify(value),
      );
    // One west-hemisphere polygon in an actual MVT tile, not a fake renderer.
    const varint = (n) => {
      const b = [];
      while (n > 127) {
        b.push((n & 127) | 128);
        n >>>= 7;
      }
      b.push(n);
      return Buffer.from(b);
    };
    const field = (n, value) =>
      Buffer.concat([varint(n * 8 + 2), varint(value.length), value]);
    const geometry = Buffer.concat(
      [9, 0, 0, 26, 4096, 0, 0, 8192, 4095, 0, 15].map(varint),
    );
    const feature = Buffer.concat([varint(24), varint(3), field(4, geometry)]);
    const layer = Buffer.concat([
      field(1, Buffer.from("land")),
      field(2, feature),
      varint(40),
      varint(4096),
      varint(120),
      varint(2),
    ]);
    seed("https://tiles.openfreemap.org/styles/positron", {
      version: 8,
      sources: {
        fixture: {
          type: "vector",
          tiles: [
            "https://tiles.openfreemap.org/planet/chronoscope-test/{z}/{x}/{y}.pbf",
          ],
          maxzoom: 0,
        },
      },
      layers: [
        {
          id: "background",
          type: "background",
          paint: { "background-color": "#c9dce8" },
        },
        {
          id: "land",
          type: "fill",
          source: "fixture",
          "source-layer": "land",
          paint: { "fill-color": "#e1d8ce" },
        },
      ],
    });
    seed(
      "https://tiles.openfreemap.org/planet/chronoscope-test/0/0/0.pbf",
      field(3, layer),
    );
  }
  await api("wmts_access", {
    settings: {
      offline: !live,
      concurrency: 2,
      request_interval_ms: live ? 200 : 0,
    },
  });
  browser = await chromium.launchHardware();
  const page = await browser.newPage({
    viewport: { width: 1720, height: 1080 },
  });
  page.on("pageerror", (e) => report.errors.push(e.stack || String(e)));
  await page.addInitScript(() => {
    window.__basemapCsp = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      window.__basemapCsp.push({
        directive: e.violatedDirective,
        blocked: e.blockedURI,
      }),
    );
  });
  const csp = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json")),
  ).app.security.csp;
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() === "document") {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), "content-security-policy": csp },
      });
    } else await route.continue();
  });
  await page.goto(url + "/#token=" + token);
  await page.waitForFunction(
    () =>
      window.__chronoscope?.snapshot?.count === 192 &&
      !window.__chronoscope.busy,
    { timeout: 30000 },
  );
  const settled = async () => {
    try {
      await page.waitForFunction(
        () => {
          const v = window.__chronoscope.view;
          const s = v.resources.status;
          return (
            s.basemapError ||
            (s.basemapRenderedTiles > 0 &&
              s.basemapPending === 0 &&
              v.scene.globe.tilesLoaded)
          );
        },
        null,
        { timeout: 90000 },
      );
    } catch (error) {
      const diagnostics = await page.evaluate(() => {
        const v = window.__chronoscope.view;
        return {
          mode: v.mode,
          tilesLoaded: v.scene.globe.tilesLoaded,
          visibleTiles: v.scene.globe._surface._tilesToRender.length,
          graphics: v.diagnostics().graphics,
          resources: v.resources.status,
        };
      });
      throw new Error("Streets did not settle " + JSON.stringify(diagnostics), { cause: error });
    }
    await page.waitForTimeout(250);
    const status = await page.evaluate(
      () => window.__chronoscope.view.resources.status,
    );
    assert.equal(status.basemapError, "", JSON.stringify(status));
    assert(status.basemapAlignmentErrorPixels < 0.1, JSON.stringify(status));
    return status;
  };
  const navigate = async (mode, tilt = 0) => {
    await page.locator(`[data-view="${mode}"]`).click();
    await page.waitForFunction(
      (mode) =>
        window.__chronoscope.view.mode === mode && !window.__chronoscope.busy,
      mode,
    );
    await page.evaluate(() => window.__chronoscope.viewModeIdle());
    await page.evaluate(
      async ({ mode, tilt }) => {
        const q = window.__chronoscope;
        q.view.viewer.render();
        q.view.lookAtGeographic(
          [-122.407, 37.789, 0],
          mode === "space-time" ? 5200 : 3600,
          0,
          tilt,
        );
        q.view.requestRender();
      },
      { mode, tilt },
    );
    return settled();
  };
  const capture = async (name) => {
    const file = path.join(out, name + ".png");
    await page.screenshot({ path: file });
    report.screenshots.push(file);
  };
  let state = await navigate("map");
  record("2D native street tiles; WGS84/mercator pixel alignment", state);
  await capture("streets-2d");
  const streets = page.locator('[data-geography-toggle="streets"]');
  const reference = page.locator('[data-geography-toggle="reference"]');
  assert.equal(await streets.isChecked(), true);
  assert.equal(await reference.isChecked(), true);
  const beforeVisibility = await api("snapshot", { compact: true });
  const cameraBeforeVisibility = await page.evaluate(() => window.__chronoscope.view.captureCamera());
  await streets.uncheck();
  await page.waitForFunction(() => window.__chronoscope.view.resources.status.basemap === "none");
  await page.waitForFunction(() => !document.querySelector('[data-geography-toggle="streets"]').disabled);
  assert.equal(await streets.isChecked(), false);
  assert.equal(await streets.count(), 1);
  assert.equal((await api("preferences")).basemap, "none");
  await reference.uncheck();
  await page.waitForFunction(() => {
    const v = window.__chronoscope.view;
    return !v.resources.status.referenceVisible &&
      !v.resources.status.referenceImageryVisible && v.scene.globe.baseColor.alpha === 0;
  });
  assert.equal((await api("preferences")).reference_visible, false);
  const cameraAfterVisibility = await page.evaluate(() => window.__chronoscope.view.captureCamera());
  // In orthographic Map, viewport placement/scale comes from XY and frustum
  // width; Cesium can adjust the unused camera height as terrain settles.
  for (const i of [0, 1])
    assert(Math.abs(cameraAfterVisibility.cesium_camera.position[i] - cameraBeforeVisibility.cesium_camera.position[i]) < 1e-6);
  assert.equal(cameraAfterVisibility.cesium_camera.frustum_width, cameraBeforeVisibility.cesium_camera.frustum_width);
  for (const key of ["direction", "up"])
    for (let i = 0; i < 3; i++)
      assert(Math.abs(cameraAfterVisibility.cesium_camera[key][i] - cameraBeforeVisibility.cesium_camera[key][i]) < 1e-12);
  await capture("geography-hidden");
  await page.reload();
  await page.waitForFunction(() => window.__chronoscope?.snapshot && !window.__chronoscope.busy);
  assert.equal(await streets.isChecked(), false);
  assert.equal(await reference.isChecked(), false);
  await streets.check();
  await settled();
  assert.equal((await api("preferences")).basemap, "streets");
  assert.equal(await reference.isChecked(), false);
  assert.equal(await page.evaluate(() => window.__chronoscope.view.resources.status.referenceImageryVisible), false);
  await capture("streets-without-reference");
  for (const mode of ["space-time", "globe", "map"]) {
    await navigate(mode, mode === "map" ? 0 : 30);
    assert.equal(await reference.isChecked(), false);
    assert.equal(await streets.isChecked(), true);
    assert.equal(await page.evaluate(() => window.__chronoscope.view.scene.globe.baseColor.alpha), 0);
  }
  await reference.check();
  await page.waitForFunction(() => window.__chronoscope.view.resources.status.referenceImageryVisible);
  const afterVisibility = await api("snapshot", { compact: true });
  assert.equal(afterVisibility.count, beforeVisibility.count);
  assert.equal(afterVisibility.visible, beforeVisibility.visible);
  assert.deepEqual(afterVisibility.selected, beforeVisibility.selected);
  assert.equal((await api("preferences")).basemap, "streets");
  record("Layer checkboxes independently hide and restore Streets and reference background, persist on reload and across views, and preserve data, selection and camera");
  await page.locator("#settings").click();
    await page.locator("#preferences-tab-maps").click();
  await page.waitForSelector("#map-quick-pick");
  assert(await page.locator("#streets-enabled").isChecked());
  assert.equal(await page.locator("#wmts-server").count(), 0);
  assert.equal(
    await page.getByText("Built-in maps", { exact: true }).count(),
    0,
  );
  record("simple Map dialog shows Streets; custom servers are advanced");
  await capture("streets-settings");
  await page.locator("#map-quick-pick").selectOption("none");
  await page.locator("#save-preferences").click();
  await page.waitForFunction(
    () => window.__chronoscope.view.resources.status.basemap === "none",
  );
  assert.equal((await api("preferences")).basemap, "none");
  await page.locator("#settings").click();
    await page.locator("#preferences-tab-maps").click();
  await page.locator("#map-quick-pick").selectOption("streets");
  await page.locator("#save-preferences").click();
  await settled();
  record("Streets toggle persists and releases/recreates the vector renderer");
  state = await navigate("space-time", 38);
  record("space-time imagery stays on the ground", state);
  await capture("streets-space-time");
  state = await navigate("globe", 30);
  record("globe uses the same native tiled street basemap", state);
  await capture("streets-globe");
  state = await navigate("map");
  await api("wmts_access", { settings: { offline: true } });
  const before = (await api("wmts_access")).bytes;
  await page.evaluate(async () => {
    const v = window.__chronoscope.view;
    await v.setBasemap("none");
    await v.setBasemap("streets");
  });
  await settled();
  assert.equal((await api("wmts_access")).bytes, before);
  record(
    "fresh vector renderer reloads style, tiles and fonts from private disk cache offline",
    { bytes: before },
  );
  await page.locator("#settings").click();
    await page.locator("#preferences-tab-maps").click();
  await page.locator(".map-advanced summary").click();
  await page.locator("#custom-map-server").click();
  await page.waitForSelector("#wmts-url");
  assert.equal(
    await page.locator('optgroup[label="Built-in maps"]').count(),
    0,
  );
  assert.equal(await page.locator("#nasa-preset").count(), 0);
  record(
    "custom WMTS connection editor remains available without provider catalog",
  );
  report.csp = await page.evaluate(() => window.__basemapCsp);
  assert.deepEqual(report.csp, []);
  assert.deepEqual(report.errors, []);
  record("strict desktop CSP and both renderers produce no uncaught errors");
  report.passed = true;
} finally {
  writeJsonReport(path.join(out, "report.json"), report, { newline: false });
  await browser?.close();
  server.kill();
}
