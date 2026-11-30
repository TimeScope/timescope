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
  process.env.CHRONOSCOPE_QA_DATA_DIR || path.join(root, ".qa/pan-direction");
fs.mkdirSync(dir, { recursive: true });
const { server, connect, token, tokenFile } = startLocalServer(dir, {
  demo: true,
  frontend: process.env.CHRONOSCOPE_QA_FRONTEND || undefined,
});
const report = { passed: false, checks: [], errors: [] };
let browser;
const check = (name, evidence) => recordCheck(report, { name, evidence });
try {
  const { url, api } = await connect();
  await openHurricanePoints(api, root);
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
  });
  page.setDefaultTimeout(30000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  recordRendererErrors(page, report.errors);
  await blockExternalRequests(page, url);
  await openWorkspacePage(page, url, token, { count: 3568, renderedPoints: 3568 });
  await page.evaluate(() => {
    window.__chronoscope.view.onViewportChange = () => {};
    window.__chronoscope.view.onSceneChange = () => {};
  });
  const results = [];
  for (const mode of ["space-time", "globe", "map"]) {
    await page.locator(`[data-view="${mode}"]`).click();
    await page.waitForFunction(
      (m) => window.__chronoscope.view.mode === m && !window.__chronoscope.busy,
      mode,
    );
    for (const heading of mode === "map" ? [0] : [0, 90, 215]) {
      for (const input of ["api", "keyboard"]) {
        for (const action of ["pan-left", "pan-right", "pan-up", "pan-down"]) {
          await page.evaluate((h) => {
            const v = window.__chronoscope.view;
            v.fit();
            if (v.mode !== "map") {
              v.setBearing(h);
              v.setTilt(30);
            }
            v.requestRender();
            v.viewer.render();
            window.__panAnchor = v.cameraWorldPosition(v.centerGround());
          }, heading);
          const project = () =>
            page.evaluate(() => {
              const v = window.__chronoscope.view;
              v.requestRender();
              v.viewer.render();
              const p = v.scene.cartesianToCanvasCoordinates(
                window.__panAnchor,
              );
              return { x: p.x, y: p.y };
            });
          const before = await project();
          const selection = await page.evaluate(() => [
            ...window.__chronoscope.view.selected,
          ]);
          if (input === "api")
            await page.evaluate((action) => {
              window.__chronoscope.view.panPixels(
                action === "pan-left" ? -60 : action === "pan-right" ? 60 : 0,
                action === "pan-up" ? -60 : action === "pan-down" ? 60 : 0,
              );
            }, action);
          else {
            await page.locator(".cesium-widget canvas").focus();
            await page.keyboard.press(
              {
                "pan-left": "ArrowLeft",
                "pan-right": "ArrowRight",
                "pan-up": "ArrowUp",
                "pan-down": "ArrowDown",
              }[action],
            );
          }
          const after = await project();
          const dx = after.x - before.x,
            dy = after.y - before.y;
          const direction =
            action === "pan-left" || action === "pan-up" ? -1 : 1;
          // panPixels moves the displayed geography. The arrow keys move the
          // viewpoint, so a stationary ground anchor moves the other way.
          const expected = input === "keyboard" ? -direction : direction;
          const horizontal = action === "pan-left" || action === "pan-right";
          const primary = horizontal ? dx : dy,
            cross = horizontal ? dy : dx;
          const evidence = { mode, heading, input, action, dx, dy };
          assert(primary * expected > 1, JSON.stringify(evidence));
          assert(
            Math.abs(cross) < Math.abs(primary) * 0.2,
            JSON.stringify(evidence),
          );
          assert.deepEqual(
            await page.evaluate(() => [...window.__chronoscope.view.selected]),
            selection,
          );
          results.push(evidence);
        }
      }
    }
  }
  check(
    "Pan API moves geography and arrow keys move the viewpoint along screen axes at rotated headings",
    results,
  );
  report.renderer = await page.evaluate(()=>window.__chronoscope.view.diagnostics());
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack || String(error));
  console.error(error);
  process.exitCode = 1;
} finally {
  writeJsonReport(path.join(dir, "report.json"), report);
  await browser?.close();
  server.kill("SIGTERM");
  fs.rmSync(tokenFile, { force: true });
}
