// Exercise the real desktop frontend with the local Rust bridge and an
// isolated profile. Both paths use the identical bundled hurricane dataset.
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { PNG } from "pngjs";
import {
  chromium,
  qaPaths,
  root,
  startLocalServer,
  writeJsonReport,
} from "./qa-runtime.mjs";
import {
  blockExternalRequests,
  freezeHurricaneView,
  openHurricanePoints,
} from "./workspace-qa-helpers.mjs";

const desktopCsp = JSON.parse(
  readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"),
).app.security.csp;
assert.equal(typeof desktopCsp, "string");
const frames = Number(process.env.CHRONOSCOPE_QA_FRAMES ?? 180);
assert(Number.isSafeInteger(frames) && frames >= 60 && frames <= 36000);
const only = process.argv.includes("--only");
const frontend = path.join(
  root,
  only ? "frontend/dist-webgpu-only" : "frontend/dist-webgpu",
);
if (only) {
  assert(
    !existsSync(path.join(frontend, "cesium")),
    "WebGL assets found in WebGPU build",
  );
  assert(existsSync(path.join(frontend, "cesium-webgpu", "Workers")));
}
const { server, connect, token } = startLocalServer(qaPaths.data, {
  demo: true,
  frontend,
});
const report = { passed: false, errors: [], publicRequests: 0, runs: [] };
function stats(values) {
  values.sort((a, b) => a - b);
  const at = (p) => values[Math.ceil(values.length * p) - 1];
  return {
    samples: values.length,
    median: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
  };
}

// Interaction tests can pass with a vertically mirrored basemap. Compare
// the same settled view in both builds and allow for edge antialiasing.
function compareScreenshots() {
  const [a, b] = ["webgl", "webgpu"].map((name) =>
    PNG.sync.read(readFileSync(path.join(qaPaths.screenshots, name + ".png"))),
  );
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  let error = 0;
  let changed = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let difference = 0;
    for (let c = i; c < i + 3; c++) {
      difference += Math.abs(a.data[c] - b.data[c]);
    }
    error += difference;
    if (difference > 90) changed++;
  }
  const pixels = a.width * a.height;
  return { meanError: error / (3 * pixels), changedFraction: changed / pixels };
}

async function verifyMapProjection(page) {
  const error = await page.evaluate(async () => {
    const view = window.__chronoscope.view;
    const previous = view.mode;
    const camera = view.captureCamera();
    view.setMode("map", false);
    view.fit();
    await view.screenshot();
    const points = view.renderPoints;
    let maximum = 0;
    for (const step of [0, 0.23]) {
      if (step) view.camera.twistRight(step);
      await view.screenshot();
      const project = view.trailProjector(points, true);
      for (let i = 0; i < points.length; i += 37) {
        const expected = view.project(view.pos(points[i]));
        const [x, y] = project(i);
        maximum = Math.max(maximum, Math.hypot(x - expected.x, y - expected.y));
      }
    }
    view.setMode(previous, false);
    view.restoreCamera(camera);
    await view.screenshot();
    return maximum;
  });
  assert(error < 0.001, "Map tracks diverged from Cesium by " + error + " pixels");
  return error;
}

// Check each accepted shortcut against a fresh Cesium pick. The projected
// source ID is not the expected result when several markers overlap.
async function verifyCenterPicks(page) {
  const counts = await page.evaluate(async () => {
    const app = window.__chronoscope;
    const view = app.view, previous = view.mode, camera = view.captureCamera();
    const counts = {};
    try {
      for (const pose of ["map", "globe", "space-time", "rotated-time"]) {
        const mode = pose === "rotated-time" ? "space-time" : pose;
        view.setMode(mode, false);
        view.fit();
        if (pose === "rotated-time") {
          // Turning the camera can reverse the pick draw order of thin
          // stems and the translucent edge of each point.
          view.orient(view.bearing() + 33, view.tilt() + 5);
        }
        await view.screenshot();
        await app.sceneIdle();
        if (view.scene.useDepthPicking !== (mode !== "map"))
          throw new Error(`Unexpected depth picking state for ${mode}`);
        counts[pose] = 0;
        for (let i = 0; i < view.points.length; i += 97) {
          const point = view.projectEvent(view.points[i].id);
          if (!point) continue;
          for (const offset of [0, 5.8, 7.2]) {
            const pixel = { x: point.x + offset, y: point.y };
            const hit = view.centerEventAt(pixel)?.id;
            if (!hit) continue;
            const gpu = (await view.scene.pick(pixel, 7, 7))?.id;
            if (hit.kind !== gpu?.kind || hit.id !== gpu?.id)
              throw new Error(`${pose} center pick ${hit.id} differs from GPU ${gpu?.id} at ${pixel.x}, ${pixel.y}`);
            counts[pose]++;
          }
        }
      }
    } finally {
      view.setMode(previous, false);
      view.restoreCamera(camera);
      await view.screenshot();
    }
    return counts;
  });
  for (const mode of ["map", "globe", "space-time", "rotated-time"])
    assert(counts[mode] >= 10, `Too few ${mode} center picks checked (${counts[mode]})`);
  return counts;
}

async function testRendererSwitch(page) {
  const toggle = page.getByRole("switch", { name: "Use WebGPU" });
  const state = () => page.evaluate(async () => {
    const app = window.__chronoscope;
    await app.ready;
    await app.sceneIdle();
    return {
      workspace: app.snapshot.workspace_id,
      count: app.snapshot.count,
      selected: app.snapshot.selected,
      filter: app.snapshot.filter,
      mode: app.view.mode,
      camera: app.captureScene().cesium_camera.position,
    };
  });
  await page.evaluate(async () => {
    const app = window.__chronoscope;
    const [lo, hi] = app.snapshot.time_bounds;
    await app.call("filter", { filter: { start: lo, end: lo + (hi - lo) / 2 } });
    await app.refresh(true, false);
    await app.select([app.view.points[0].id]);
    app.view.fit();
  });
  const before = await state();
  assert.equal(before.selected.length, 1);
  const sequence = [];
  for (const gpu of [true, false]) {
    await Promise.all([page.waitForEvent("load"), toggle.click()]);
    await page.waitForFunction(gpu => {
      const app = window.__chronoscope;
      return app?.view?.renderer?.backend.isWebGPUBackend === gpu && app.snapshot?.count === 3568;
    }, gpu);
    assert.equal(await toggle.getAttribute("aria-checked"), String(gpu));
    const after = await state();
    assert.deepEqual({ ...after, camera: null }, { ...before, camera: null });
    assert(after.camera.every((v, i) => Math.abs(v - before.camera[i]) < 1), "Camera moved on renderer switch");
    const name = gpu ? "webgpu" : "webgl";
    await page.locator(".topbar").screenshot({ path: path.join(qaPaths.screenshots, name + "-toolbar.png") });
    sequence.push(name);
  }
  report.rendererSwitch = { sequence, workspacePreserved: true };
}

async function measure(browser, url, renderer) {
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
  });
  const fallback = !["webgl","webgpu","switch"].includes(renderer);
  if (only) {
    await page.addInitScript(() => {
      window.glAttempts = [];
      for (const canvas of [HTMLCanvasElement, OffscreenCanvas]) {
        const original = canvas.prototype.getContext;
        canvas.prototype.getContext = function (kind, ...args) {
          if (/webgl/i.test(kind)) {
            window.glAttempts.push(kind);
            return null;
          }
          return original.call(this, kind, ...args);
        };
      }
    });
  }
  page.on("pageerror", (error) => {
    if (
      only &&
      fallback &&
      /WebGPU API unavailable|adapter|Test device unavailable/i.test(
        error.message,
      )
    )
      return;
    report.errors.push(error.message);
  });
  page.on("console", (message) => {
    if (
      /GPUValidationError|uncaptured|Cesium render failure|Error while parsing WGSL|Error loading image for billboard|Content Security Policy.*violat/i.test(
        message.text(),
      )
    ) {
      report.errors.push(message.text().slice(0, 512));
    }
  });
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await page.route(
    (target) => target.origin === url && target.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          "content-security-policy": desktopCsp,
        },
      });
    },
  );
  if (fallback)
    await page.addInitScript((mode) => {
      const gpu = {
        requestAdapter: async () =>
          mode === "no-adapter"
            ? null
            : {
                features: new Set(),
                requestDevice: async () => {
                  throw Error("Test device unavailable");
                },
              },
      };
      Object.defineProperty(navigator, "gpu", {
        value: mode === "unavailable" ? undefined : gpu,
      });
    }, renderer);
  const started = performance.now();
  // A comparison URL must not be able to load WebGL in the single-backend build.
  const choice = only
    ? "?renderer=webgl"
    : renderer === "webgl" || renderer === "switch" ? "" : "?renderer=webgpu";
  const response = await page.goto(url + "/" + choice + "#token=" + token);
  assert.equal(response.headers()["content-security-policy"], desktopCsp);
  if (only && fallback) {
    await page
      .getByRole("alert")
      .filter({ hasText: "TimeScope requires WebGPU" })
      .waitFor();
    assert.deepEqual(await page.evaluate(() => window.glAttempts), []);
    assert.equal(
      await page.evaluate(() => !!window.__chronoscope?.view?.viewer),
      false,
    );
    report.runs.push({ renderer, rejected: true });
    await page.close();
    return;
  }
  await page.waitForFunction(() => {
    const a = window.__chronoscope;
    return (
      a?.snapshot?.count === 3568 &&
      a.view.renderPoints.length === 3568 &&
      !a.busy
    );
  });
  const toggle = page.locator("#renderer-toggle");
  assert.equal(await toggle.count(), only ? 0 : 1);
  if (!only) {
    assert.equal(await toggle.getAttribute("aria-checked"), String(renderer === "webgpu"));
    assert.equal(await toggle.evaluate(node => node.nextElementSibling?.id), "notifications");
  }
  if (renderer === "switch") {
    await testRendererSwitch(page);
    await page.close();
    return;
  }
  await freezeHurricaneView(page);
  const backend = await page.evaluate(async () => {
    const v = window.__chronoscope.view;
    await v.ready;
    v.fit();
    await v.screenshot();
    return {
      ...v.renderer.backend,
      reportedBackend: (
        await window.__chronoscope.liveViewRequest("view_status", {})
      ).backend,
      layerRenderer: v.displayLayer.diagnostics.renderer,
      width: v.viewer.canvas.width,
      height: v.viewer.canvas.height,
      graphics: v.diagnostics().graphics,
      device: v.scene.context?.device?.adapterInfo?.architecture,
      fallbackAdapter: v.scene.context?.device?.adapterInfo?.isFallbackAdapter,
    };
  });
  const readyMs = performance.now() - started;
  assert.equal(
    backend.isWebGPUBackend,
    renderer === "webgpu",
    "Unexpected renderer fallback or override",
  );
  assert.equal(backend.isWebGLBackend, renderer !== "webgpu");
  assert.equal(
    backend.reportedBackend,
    renderer === "webgpu" ? "WebGPU" : "WebGL2",
  );
  assert.equal(
    backend.layerRenderer,
    renderer === "webgpu" ? "cesium-webgpu" : "cesium-webgl2",
  );
  if (process.env.CHRONOSCOPE_QA_HARDWARE === "1") {
    const name = backend.graphics.renderer;
    assert(
      name && !/swiftshader|llvmpipe|software|basic render|warp/i.test(name),
      `Hardware rendering unconfirmed: ${name}`,
    );
    if (backend.isWebGPUBackend) assert.notEqual(backend.fallbackAdapter, true);
  }
  const run = { renderer, backend, readyMs };
  report.runs.push(run);
  if (fallback) {
    await page.close();
    return;
  }
  run.mapProjectionError = await verifyMapProjection(page);
  const session = await page.context().newCDPSession(page);
  const memory = async () => {
    await session.send("HeapProfiler.collectGarbage");
    return session.send("Runtime.getHeapUsage");
  };
  run.memory = [];
  const intervals = [],
    cpu = [],
    picks = [];
  // Deterministic scrubs, camera jumps and representative picks. Capture
  // readback latency separately so it cannot inflate steady-state timings.
  const batch = (n) =>
    page.evaluate(async (count) => {
      const v = window.__chronoscope.view;
      const tick = () =>
        new Promise((resolve) => requestAnimationFrame(resolve));
      const intervals = [],
        cpu = [];
      const automatic = v.viewer.useDefaultRenderLoop;
      v.viewer.useDefaultRenderLoop = false;
      try {
        let last = await tick();
        for (let i = 0; i < count; i++) {
          const now = await tick();
          intervals.push(now - last);
          last = now;
          const start = performance.now();
          if (i % 60 === 0) v.setBearing(((i / 60) % 2) * 15);
          v.setFocus((i % 60) / 59);
          v.requestRender();
          v.viewer.render();
          cpu.push(performance.now() - start);
        }
      } finally {
        v.viewer.useDefaultRenderLoop = automatic;
      }
      const hits = [];
      for (let i = 0; i < v.points.length && hits.length < 6; i += 97) {
        const point = v.points[i],
          pixel = v.projectEvent(point.id);
        if (
          !pixel ||
          pixel.x < 0 ||
          pixel.y < 0 ||
          pixel.x >= v.host.clientWidth ||
          pixel.y >= v.host.clientHeight
        )
          continue;
        const start = performance.now();
        const hit = await v.pickId(pixel.x, pixel.y);
        if (hit?.kind === "event" && v.pointById.has(hit.id)) {
          hits.push({
            expected: point.id,
            actual: hit.id,
            ms: performance.now() - start,
          });
        }
      }
      return {
        intervals,
        cpu,
        hits,
        errors: v.diagnostics().renderErrorCount,
        recoveries: v.diagnostics().contextRecoveries,
      };
    }, n);
  await batch(60);
  run.memory.push(await memory());
  for (let i = 0; i < frames; i += 300) {
    const sample = await batch(Math.min(300, frames - i));
    assert.equal(sample.errors, 0);
    assert.equal(sample.recoveries, 0);
    assert(sample.hits.length >= 3, "Unable to pick visible event markers");
    assert(
      sample.hits.some((hit) => hit.expected === hit.actual),
      "Picks missed their source IDs",
    );
    picks.push(...sample.hits.map((hit) => hit.ms));
    intervals.push(...sample.intervals);
    cpu.push(...sample.cpu);
    run.memory.push(await memory());
  }
  run.cpuMs = stats(cpu);
  run.frameIntervalMs = stats(intervals);
  run.pickMs = stats(picks);
  run.retainedBytes = run.memory.at(-1).usedSize - run.memory[0].usedSize;
  if (frames >= 1800)
    assert(
      run.retainedBytes < 32 * 1024 * 1024,
      "Retained JS heap grew by more than 32 MiB",
    );
  await page.evaluate(() =>
    window.__chronoscope.view.screenshot().then(() => undefined),
  );
  await page.screenshot({
    path: path.join(qaPaths.screenshots, renderer + ".png"),
  });
  if (renderer === "webgpu") run.centerPicks = await verifyCenterPicks(page);
  if (only) assert.deepEqual(await page.evaluate(() => window.glAttempts), []);
  await page.close();
  console.log(
    renderer,
    run.cpuMs,
    run.frameIntervalMs,
    run.pickMs,
    run.retainedBytes,
  );
}

let browser;
try {
  const { url, api } = await connect();
  await openHurricanePoints(api, root);
  browser = await chromium.launch();
  for (const mode of [
    ...(only ? [] : ["webgl"]),
    "webgpu",
    "unavailable",
    "no-adapter",
    "no-device",
  ])
    await measure(browser, url, mode);
  if (!only) {
    await measure(browser, url, "switch");
    const [a, b] = report.runs.map((run) => run.backend);
    assert.deepEqual([a.width, a.height], [b.width, b.height]);
    report.imagery = compareScreenshots();
    console.log("WebGL2 vs WebGPU", report.imagery);
    assert(
      report.imagery.meanError < 4 && report.imagery.changedFraction < 0.05,
      "Rendered hurricane views diverged",
    );
  }
  assert.deepEqual(report.errors, []);
  assert.equal(report.publicRequests, 0);
  report.passed = true;
} finally {
  writeJsonReport(path.join(qaPaths.out, "comparison.json"), report);
  await browser?.close();
  server.kill();
}
