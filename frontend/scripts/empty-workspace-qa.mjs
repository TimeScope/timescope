import { blockExternalRequests, useOfflineMaps } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, writeJsonReport, root } from "./qa-runtime.mjs";
// Real engine/browser check: a normal new session has no generated observations.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const out =
  process.env.CHRONOSCOPE_QA_DATA_DIR || path.join(root, ".qa/empty-workspace");
fs.mkdirSync(out, { recursive: true });
const { server, connect, token, tokenFile } = startLocalServer(
  path.join(out, "profile"),
  { tokenFile: path.join(out, "token") },
);
const report = { passed: false, checks: [], errors: [] };
let browser;
try {
  const { url, api } = await connect();
  const first = await api("snapshot", { compact: true });
  assert.equal(first.count, 0);
  assert.equal(first.visible, 0);
  assert.equal(first.selected_count, 0);
  await useOfflineMaps(api);
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
  });
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url);
  await page.goto(url + "/#token=" + token);
  await page.waitForFunction(
    () =>
      window.__chronoscope?.snapshot?.count === 0 && !window.__chronoscope.busy,
  );
  for (const mode of ["map", "globe", "space-time"]) {
    await page.locator(`[data-view="${mode}"]`).click();
    await page.waitForFunction(
      (m) => window.__chronoscope.view.mode === m && !window.__chronoscope.busy,
      mode,
    );
    const s = await page.evaluate(() => ({
      count: window.__chronoscope.snapshot.count,
      points: window.__chronoscope.view.points.length,
      errors: window.__chronoscope.view.diagnostics().renderErrorCount,
    }));
    assert.deepEqual(s, { count: 0, points: 0, errors: 0 });
    report.checks.push({ name: "Empty " + mode, passed: true });
  }
  assert.equal(await page.locator("#entities [data-entity]").count(), 0);
  assert.equal(await page.locator("#layer-list .data-layer").count(), 0);
  await page.screenshot({ path: path.join(out, "empty-workspace.png") });
  await api("open", {
    path: path.join(root, "samples/atlantic-hurricanes-2016-2025.chronoscope"),
  });
  await page.reload();
  await page.waitForFunction(
    () =>
      window.__chronoscope?.snapshot?.count === 3568 &&
      !window.__chronoscope.busy,
  );
  assert.equal((await api("snapshot", { compact: true })).visible, 3568);
  report.checks.push({
    name: "Hurricanes load into an empty workspace",
    passed: true,
  });
  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log("PASS empty startup in four views and hurricane loading");
} catch (e) {
  report.errors.push(String(e));
  throw e;
} finally {
  writeJsonReport(path.join(out, "report.json"), report);
  await browser?.close();
  server.kill();
  fs.rmSync(tokenFile, { force: true });
}
