import {
  blockExternalRequests,
  openHurricanePoints,
  openWorkspacePage,
  recordRendererErrors,
} from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, recordCheck, writeJsonReport, root } from "./qa-runtime.mjs";

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const dir =
  process.env.CHRONOSCOPE_QA_DATA_DIR ||
  path.join(root, ".qa/playback-transitions");
fs.mkdirSync(dir, { recursive: true });
const { server, connect, token } = startLocalServer(dir, {
  demo: true,
  frontend: process.env.CHRONOSCOPE_QA_FRONTEND || undefined,
});
const report = {
  passed: false,
  checks: [],
  errors: [],
  rustBuildProfile: process.env.CHRONOSCOPE_QA_RUST_PROFILE || "unspecified",
};
let browser;
const check = (name, evidence) => recordCheck(report, { name, evidence });
try {
  const { url, api } = await connect();
  await openHurricanePoints(api, root, { bloom: true });
  browser = await chromium.launch();
  // SwiftShader fills bloom pixels on the CPU. Keep the functional control
  // check responsive there; opt-in hardware runs retain the full-size window.
  report.viewport =
    process.env.CHRONOSCOPE_QA_HARDWARE === "1"
      ? { width: 1600, height: 1000 }
      : { width: 1100, height: 700 };
  const page = await browser.newPage({ viewport: report.viewport });
  page.setDefaultTimeout(30000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  recordRendererErrors(page, report.errors);
  await blockExternalRequests(page, url);
  await openWorkspacePage(page, url, token, { count: 3568, renderedPoints: 3568 });
  await page.evaluate(() => {
    window.__chronoscope.view.onViewportChange = () => {};
    window.__chronoscope.view.onSceneChange = () => {};
  });
  const webgpu = process.env.CHRONOSCOPE_QA_WEBGPU === "1";
  report.renderer = await page.evaluate((expectedGPU) => {
    const v = window.__chronoscope.view;
    if (!!v.renderer.backend.isWebGPUBackend !== expectedGPU)
      throw new Error("Unexpected Cesium backend");
    if (expectedGPU) {
      const info = v.viewer.scene.context.device.adapterInfo;
      if (info.isFallbackAdapter) return "software WebGPU";
      return [info.vendor, info.architecture, info.description].filter(Boolean).join(" ");
    }
    const gl = v.viewer.canvas.getContext("webgl2");
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  }, webgpu);
  if (process.env.CHRONOSCOPE_QA_HARDWARE === "1")
    assert(report.renderer && !/SwiftShader|llvmpipe|software|warp/i.test(report.renderer));
  const times = await page.evaluate(
    () => window.__chronoscope.snapshot.time_bounds,
  );
  const lo = times[0];
  await api("filter", {
    filter: { start: lo + 180 * 86400, end: lo + 210 * 86400 },
  });
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    await c.refresh();
    await c.displayIdle();
  });
  await page.waitForFunction(
    () => !window.__chronoscope.view.displayLayer.diagnostics.pending,
  );
  await page.click("#time-rail-playback");
  await page.click("#playback-increment");
  await page.locator('#playback-increment-menu [data-speed="86400"]').click();
  await page.evaluate(() => {
    const c = window.__chronoscope,
      v = c.view;
    window.playbackSamples = [];
    window.playbackInstalls = [];
    const install = v.setData.bind(v);
    v.setData = async (...args) => {
      const result = await install(...args);
      if (result) window.playbackInstalls.push(performance.now());
      return result;
    };
    window.collectPlayback = true;
    const sample = () => {
      const layers = v.viewer.imageryLayers;
      const alphas = [];
      for (let i = 0; i < layers.length; i++) {
        const l = layers.get(i);
        if (l.chronoscopeEffects) alphas.push(l.alpha);
      }
      window.playbackSamples.push({
        at: performance.now(),
        lo: v.lo,
        hi: v.hi,
        alphas,
        errors: v.diagnostics().renderErrorCount,
      });
      if (window.collectPlayback) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.click("#play");
  await page.waitForTimeout(3500);
  await page.click("#play");
  const samples = await page.evaluate(() => {
    window.collectPlayback = false;
    return {
      frames: window.playbackSamples,
      installs: window.playbackInstalls,
      resourceReuse: window.__chronoscope.view.diagnostics().resourceReuse,
    };
  });
  fs.writeFileSync(
    path.join(dir, "frames.json"),
    JSON.stringify(samples, null, 2),
  );
  const intervals = samples.installs
    .slice(1)
    .map((v, i) => v - samples.installs[i])
    .sort((a, b) => a - b);
  const median = intervals[Math.floor(intervals.length / 2)];
  report.cadence = {
    installs: samples.installs.length,
    medianIntervalMs: median,
    hardwareThresholdsEnforced: process.env.CHRONOSCOPE_QA_HARDWARE === "1",
  };
  if (report.cadence.hardwareThresholdsEnforced) {
    assert(
      samples.installs.length >= 20,
      `Only ${samples.installs.length} live updates in 3.5 seconds`,
    );
    assert(median < 180, `Data presentation still steps every ${median}ms`);
  } else {
    // The same software-rendered build varied from 16 to 29 updates locally.
    // Verify real repeated presentations here; retain strict cadence checks for
    // the separately verified physical-GPU path above.
    assert(
      samples.installs.length >= 3,
      "Playback did not present repeated windows",
    );
  }
  assert(
    samples.frames.some(
      (f) =>
        f.alphas.length === 2 && f.alphas.some((a) => a > 0.01 && a < 0.99),
    ),
    "No real overlap/crossfade of atlas layers",
  );
  assert(
    samples.frames.every((f) => f.alphas.length <= 2),
    "Unbounded imagery layers",
  );
  assert(samples.frames.every((f) => f.errors === 0));
  if (process.env.CHRONOSCOPE_PLAYBACK_BASELINE !== "1")
    assert(
      samples.resourceReuse.playbackMarkerPatches +
        samples.resourceReuse.playbackMarkerSmallRebuilds >
        0,
      "Actual playback controls never exercised adaptive marker updates",
    );
  check("Day playback presents repeated windows while bloom updates", {
    installs: samples.installs.length,
    medianIntervalMs: median,
    resourceReuse: samples.resourceReuse,
  });
  check(
    "Bloom crossfades with at most two real imagery layers and no renderer errors",
    { frames: samples.frames.length },
  );
  // Pausing commits the final time window asynchronously. Worker readiness is
  // only one stage: a coalesced replacement can still be installing its atlas.
  await page.evaluate(() => {
    const state = (window.pauseSettlement = {
      started: performance.now(),
      filterSettled: false,
      filterError: null,
      samples: [],
    });
    window.__chronoscope.filterIdle().then(
      () => (state.filterSettled = true),
      (error) => (state.filterError = String(error)),
    );
  });
  try {
    await page.waitForFunction(
      () => {
        const state = window.pauseSettlement,
          v = window.__chronoscope.view,
          display = v.displayLayer,
          imagery = v.viewer.imageryLayers;
        let layers = 0;
        for (let i = 0; i < imagery.length; i++)
          if (imagery.get(i).chronoscopeEffects) layers++;
        state.samples.push({
          elapsedMs: performance.now() - state.started,
          filterSettled: state.filterSettled,
          playback: v.playback,
          updating: display.updating,
          pending: display.diagnostics.pending,
          layers,
          error: display.diagnostics.error,
        });
        if (state.filterError) throw Error(state.filterError);
        if (display.diagnostics.error) throw Error(display.diagnostics.error);
        return (
          state.filterSettled &&
          !v.playback &&
          !display.updating &&
          !display.diagnostics.pending &&
          layers === 1
        );
      },
      null,
      { polling: 100, timeout: 30000 },
    );
  } finally {
    report.pauseSettlement = await page.evaluate(() => window.pauseSettlement);
  }
  const layers = await page.evaluate(() => {
    const v = window.__chronoscope.view,
      a = v.viewer.imageryLayers;
    let n = 0;
    for (let i = 0; i < a.length; i++) if (a.get(i).chronoscopeEffects) n++;
    return n;
  });
  assert.equal(layers, 1, "Paused playback must release the old atlas");
  await page.screenshot({ path: path.join(dir, "day-playback-bloom.png") });
  check("Pause settles to one bloom atlas", { layers });
  await api("filter", { filter: {} });
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    await c.refresh();
  });
  let filters = 0;
  const listener = (req) => {
    if (
      req.url().endsWith("/api/invoke") &&
      req.postDataJSON()?.command === "filter"
    )
      filters++;
  };
  page.on("request", listener);
  await page.click("#play");
  await page.waitForTimeout(700);
  await page.click("#play");
  await page.evaluate(() => window.__chronoscope.filterIdle());
  page.off("request", listener);
  assert.equal(
    filters,
    0,
    "Full-range playback must retain its no-refresh fast path",
  );
  check("Full-range playback still avoids redundant filtering", { filters });
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack || error);
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.kill();
  writeJsonReport(path.join(dir, "report.json"), report, { newline: false });
}
