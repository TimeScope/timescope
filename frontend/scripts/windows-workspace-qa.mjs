import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { withLocalApp } from "./local-browser.mjs";
import { qaPaths, root, recordCheck, writeJsonReport } from "./qa-runtime.mjs";
import { useOfflineMaps } from "./workspace-qa-helpers.mjs";

if (process.platform !== "win32") throw Error("The native workspace test requires Windows and WebView2");
const binary = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "target/release/chronoscope-desktop.exe");
assert(fs.existsSync(binary), "Build TimeScope first or pass the desktop executable path");
process.env.CHRONOSCOPE_CLI ||= path.join(root, "target/release/timescope.exe");
const out = qaPaths.out;
const times = [0, 10, 20, 30, 40, 50].map(minute => Date.UTC(2020, 0, 1, 12, minute) / 1000);
const workspace = path.join(out, "native-open.timescope");
const copy = path.join(out, "native-reopen.timescope");
const report = { passed: false, binary, checks: [] };
const pass = entry => recordCheck(report, entry);

async function makeFixture() {
  await withLocalApp("windows-workspace-fixture", async ({ page, api, root }) => {
    const source = fs.mkdtempSync(path.join(out, "sources-"));
    const csv = path.join(source, "survey.csv");
    fs.writeFileSync(csv, "entity,time,lat,lon\n" + times.map((time, index) =>
      "Station " + (index + 1) + "," + new Date(time * 1000).toISOString() + "," +
      (43.24 + index * 0.001) + "," + (-79.85 + index * 0.001)).join("\n"));
    const preview = await api("import_preview", { path: csv });
    await api("import_commit", { import_id: preview.import_id });
    const sources = ["terrain/synthetic-n43.dt0", "gis/box/Box.glb", "gis/overlay.tif"];
    for (const file of sources)
      fs.copyFileSync(path.join(root, "tests/fixtures", file), path.join(source, path.basename(file)));
    const terrain = path.join(source, "synthetic-n43.dt0");
    await useOfflineMaps(api, { theme: "dark", terrain_path: terrain, terrain_builtin: false });
    await api("terrain_load", { path: terrain });
    const { layer: model } = await api("gis_load", {
      path: path.join(source, "Box.glb"), position: [-79.847, 43.243, 400], scale: 100,
    });
    const { layer: raster } = await api("gis_load", { path: path.join(source, "overlay.tif") });
    const timed = path.join(source, "survey.czml");
    fs.writeFileSync(timed, JSON.stringify([
      { id: "document", version: "1.0" },
      ...[[times[0], times[3] - 1], [times[3], times[5]]].map(([start, end], index) => ({
        id: "footprint-" + index,
        availability: [start, end].map(time => new Date(time * 1000).toISOString()).join("/"),
        polyline: {
          positions: { cartographicDegrees: [-79.85,43.24,0,-79.847,43.24+index*0.001,0,-79.848,43.245,0] },
          clampToGround: true,
        },
      })),
    ]));
    const { layer: timeline } = await api("gis_load", { path: timed });
    const scene = await page.evaluate(async () => {
      const app = window.__chronoscope;
      await app.restoreScene({ mode: "globe", inspector_tab: "views", focus: 0.8 });
      await app.sceneIdle();
      return app.captureScene();
    });
    assert(scene.cesium_camera);
    await api("save_view", { name: "Early survey", scene: { ...scene, focus: 0.2 } });
    await api("save_view", { name: "Late survey", scene });
    await api("save", { path: workspace, scene });
    fs.renameSync(source, source + "-unavailable");
    report.layers = { model: model.id, raster: raster.id, timeline: timeline.id };
  });
}

async function unusedLoopbackPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

async function withDesktop(name, test) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ts-qa-"));
  const port = await unusedLoopbackPort();
  const endpoint = "http://127.0.0.1:" + port;
  const env = {
    ...process.env,
    CHRONOSCOPE_DATA_DIR: profile,
    WEBVIEW2_USER_DATA_FOLDER: path.join(profile, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: [
      "--remote-debugging-port=" + port,
      "--remote-debugging-address=127.0.0.1",
      "--proxy-server=http://127.0.0.1:1",
    ].join(" "),
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    ALL_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1,ipc.localhost,tauri.localhost",
  };
  const child = spawn(binary, [], { env, stdio: "ignore" });
  const exited = once(child, "exit");
  let browser;
  try {
    let version;
    const deadline = Date.now() + 30000;
    while (!version) {
      if (child.exitCode !== null) throw Error("TimeScope exited with code " + child.exitCode);
      if (Date.now() > deadline) throw Error("WebView2 DevTools never opened " + endpoint);
      version = await fetch(endpoint + "/json/version", { signal: AbortSignal.timeout(1500) })
        .then(response => response.ok ? response.json() : undefined).catch(() => undefined);
      if (!version) await delay(100);
    }
    browser = await chromium.connectOverCDP(version.webSocketDebuggerUrl);
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.waitForEvent("page", { timeout: 15000 });
    page.setDefaultTimeout(30000);
    const errors = [];
    const requests = [];
    page.on("pageerror", error => errors.push(String(error)));
    page.on("console", message => {
      if (message.type() === "error" && !message.text().startsWith("Failed to load resource"))
        errors.push(message.text());
    });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (["http:", "https:"].includes(url.protocol) &&
          !["tauri.localhost", "ipc.localhost"].includes(url.hostname)) {
        requests.push(url.origin);
        return route.abort();
      }
      return route.continue();
    });
    await page.waitForFunction(() => !!window.__chronoscope);
    await page.evaluate(() => window.__chronoscope.ready);
    await page.evaluate(() => window.__chronoscope.sceneIdle());
    assert.equal(await page.evaluate(() => !!window.__TAURI_INTERNALS__), true);
    assert.equal(await page.locator("#welcome-open").isVisible(), true);
    const runtime = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      entry: document.querySelector('script[type="module"]').getAttribute("src"),
    }));
    try {
      await test(page);
      assert.deepEqual(errors, []);
    } catch (error) {
      await page.screenshot({ path: path.join(out, name + "-failure.png") }).catch(() => {});
      throw error;
    } finally {
      report[name] = { profile, ...runtime, errors, blockedWebRequests: requests };
    }
  } finally {
    try { await browser?.close(); }
    finally { child.kill(); await exited; }
  }
}

async function openAndCheck(page, file, focus) {
  await page.evaluate(file => window.__chronoscope.dropFiles([file]), file);
  const state = await page.evaluate(() => {
    const app = window.__chronoscope;
    const scene = app.captureScene();
    return {
      mode: scene.mode, focus: scene.focus,
      count: document.querySelector("#entity-list-count").textContent,
      ruler: document.querySelector("#time-rail-labels").textContent,
      activeTab: document.querySelector("[data-tab].active").dataset.tab,
      viewsButton: !!document.querySelector('[data-views-action="saved"]'),
      views: app.snapshot.views.map(view => view.name),
      theme: document.documentElement.dataset.theme,
      errors: Array.from(document.querySelectorAll(".toast.error"), el => el.textContent),
    };
  });
  assert.deepEqual(state.errors, []);
  assert.equal(state.mode, "globe");
  assert.equal(state.focus, focus);
  assert.match(state.count, /6 of 6/);
  assert(state.ruler.trim());
  assert.equal(state.activeTab, "views");
  assert(state.viewsButton, "Views inspector rendered its controls");
  assert.deepEqual(state.views, ["Early survey", "Late survey"]);
  assert.equal(state.theme, "dark");
  await page.waitForFunction(({ model, raster, timeline }) => {
    const app = window.__chronoscope;
    return app.view.resources.status.terrainActive &&
      app.view.gis.loaded.get(model)?.object.ready &&
      app.view.gis.loaded.has(raster) && app.view.gis.loaded.has(timeline);
  }, report.layers);
}

async function recoverDuringGisLoad(page) {
  await page.evaluate(() => {
    const view = window.__chronoscope.view;
    const initial = view.gis;
    const load = initial.load.bind(initial);
    let recovered = false;
    // Start the same viewer replacement used for WebGL recovery while the
    // previous viewer still has a GIS load on its stack.
    initial.load = async layer => {
      if (!recovered) {
        recovered = true;
        await view.recoverRenderer(false);
      }
      return load(layer);
    };
  });
}

async function checkOrbit(page) {
  const canvas = await page.locator(".cesium-widget canvas").boundingBox();
  const cursor = {
    x: Math.round(canvas.x + canvas.width * 0.68),
    y: Math.round(canvas.y + canvas.height * 0.51),
  };
  const pivot = await page.evaluate(({ x, y }) => {
    const v = window.__chronoscope.view;
    const box = v.viewer.canvas.getBoundingClientRect();
    const pixel = { x: x - box.left, y: y - box.top };
    const ground = (v.scene.pickPositionSupported && v.scene.pickPosition(pixel)) || v.groundAt(pixel);
    return ground && { x: ground.x, y: ground.y, z: ground.z };
  }, cursor);
  assert(pivot, "Globe has a pickable off-center surface");
  const camera = () => page.evaluate(() => window.__chronoscope.captureScene().cesium_camera);
  const project = () => page.evaluate(point => {
    const xy = window.__chronoscope.view.scene.cartesianToCanvasCoordinates(point);
    return xy && { x: xy.x, y: xy.y };
  }, pivot);
  const before = await camera();
  const start = await project();
  assert(start);
  await page.mouse.move(cursor.x, cursor.y);
  await page.keyboard.down("Shift");
  try {
    await page.mouse.down();
    await page.mouse.move(cursor.x + 80, cursor.y - 30, { steps: 8 });
    await page.mouse.up();
  } finally {
    await page.keyboard.up("Shift");
  }
  assert.notDeepEqual(await camera(), before, "Shift-drag changes the saved camera");
  const end = await project();
  assert(end);
  const drift = Math.hypot(start.x - end.x, start.y - end.y);
  assert(drift < 1.5, "Picked terrain point moved by " + drift + " CSS pixels");
  return drift;
}

async function visibleFootprints(page) {
  return page.evaluate(id => {
    const v = window.__chronoscope.view;
    return v.gis.loaded.get(id).object.entities.values
      .filter(entity => entity.isAvailable(v.viewer.clock.currentTime))
      .map(entity => entity.id);
  }, report.layers.timeline);
}

try {
  await makeFixture();
  fs.copyFileSync(workspace, copy);
  let savedScene;
  await withDesktop("first-open", async page => {
    await openAndCheck(page, copy, 0.8);
    assert.deepEqual(await visibleFootprints(page), ["footprint-1"]);
    pass("First native open restores the saved Globe, theme, entities, ruler, Views, DTED and GIS layers");
    const drift = await checkOrbit(page);
    pass({ name: "Shift-drag keeps its picked surface point on screen", drift });
    const scrub = await page.locator("#histogram").evaluate(histogram => {
      const rail = histogram.getBoundingClientRect();
      const y = rail.top + rail.height * 0.2;
      // The adjacent range drag handle overlaps the left side of the ruler.
      for (const fraction of [0.9, 0.75, 0.5, 0.25]) {
        const x = rail.left + rail.width * fraction;
        if (histogram.contains(document.elementFromPoint(x, y))) return { x, y };
      }
      return null;
    });
    assert(scrub, "Time ruler exposes a scrub target outside its range handles");
    await page.mouse.click(scrub.x, scrub.y);
    await page.waitForFunction(() => window.__chronoscope.captureScene().focus < 0.25);
    assert.deepEqual(await visibleFootprints(page), ["footprint-0"]);
    pass("Scrubbing the time ruler switches the visible CZML footprint");
    savedScene = await page.evaluate(async () => {
      await window.__chronoscope.sceneIdle();
      return window.__chronoscope.captureScene();
    });
    await page.locator("#save").click();
    await page.locator(".toast").filter({ hasText: "Workspace saved" }).waitFor();
    const status = await page.evaluate(() => window.__chronoscope.call("workspace_status"));
    assert.equal(status.dirty, false);
    pass("Save commits the rotated camera and scrubbed time to the original portable file");
    await page.screenshot({ path: path.join(out, "windows-workspace.png") });
  });
  await withDesktop("offline-reopen", async page => {
    await openAndCheck(page, copy, savedScene.focus);
    assert.deepEqual(await visibleFootprints(page), ["footprint-0"]);
    const reopened = await page.evaluate(() => window.__chronoscope.captureScene().cesium_camera);
    for (const member of ["position", "direction", "up"])
      for (let index = 0; index < 3; index++)
        assert(Math.abs(reopened[member][index] - savedScene.cesium_camera[member][index]) < 0.01);
    pass("A second clean offline profile reopens the saved time, camera, model, raster and terrain");
  });
  await withDesktop("open-during-recovery", async page => {
    await recoverDuringGisLoad(page);
    await openAndCheck(page, workspace, 0.8);
    assert.equal(await page.evaluate(() => window.__chronoscope.view.contextRecoveries), 1);
    pass("Viewer recovery during the first GIS load finishes workspace restoration without errors");
  });
  report.passed = true;
} catch (error) {
  report.failure = error.message;
  throw error;
} finally {
  writeJsonReport(path.join(out, "native-workspace-report.json"), report);
}
