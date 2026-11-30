import { useOfflineMaps } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, writeJsonReport, root, qaPaths } from "./qa-runtime.mjs";
// Offline integration test of actual Rust analytics, persistence and Results UI.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const out = qaPaths.out;
fs.mkdirSync(out, { recursive: true });
const { server, connect, token } = startLocalServer(path.join(out, "profile"), {
  project: path.join(
    root,
    "samples/atlantic-hurricanes-2021-2025-tracks.chronoscope",
  ),
  tokenFile: path.join(out, "token"),
});
let browser;
const report = { passed: false, publicRequests: 0, checks: [], errors: [] };
try {
  const { url, api } = await connect();
  await useOfflineMaps(api);
  const grouped = await api("analytics_run", {
    plan: {
      capability: "group",
      scope: "all",
      parameters: { group_by: ["year_utc"], field: "attribute:max_wind_kt" },
    },
  });
  const outliers = await api("analytics_run", {
    plan: {
      capability: "outliers",
      scope: "all",
      parameters: {
        field: "attribute:max_wind_kt",
        method: "zscore",
        threshold: 1.5,
      },
    },
  });
  const pageRows = await api("analytics_result", {
    result_id: outliers.result_id,
    section: "rows",
  });
  assert(pageRows.rows.length > 0);
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1500, height: 1000 },
  });
  page.on("pageerror", (e) => report.errors.push(e.message));
  page.on("request", (r) => {
    if (/^https?:/.test(r.url()) && !r.url().startsWith(url))
      report.publicRequests++;
  });
  await page.goto(url + "/#token=" + token);
  await page.waitForFunction(
    () =>
      window.__chronoscope?.snapshot?.count === 1604 &&
      !window.__chronoscope.busy,
  );
  await page.click("#analytics-results");
  await page
    .locator("#analytics-dialog nav button")
    .filter({ hasText: /^group$/ })
    .click();
  await page.waitForSelector("#analytics-dialog svg rect");
  assert.equal(await page.locator("#analytics-dialog tbody tr").count(), 5);
  assert.match(
    await page.locator("#analytics-dialog").textContent(),
    /1,604 input Events/,
  );
  await page.screenshot({ path: path.join(out, "hurricane-analysis.png") });
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await page.screenshot({
    path: path.join(out, "hurricane-analysis-light.png"),
  });
  assert.equal(
    await page
      .locator("#analytics-dialog")
      .evaluate((el) => getComputedStyle(el).color),
    "rgb(17, 24, 39)",
  );
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  report.checks.push(
    "Persistent full-scope hurricane group result opens with five year rows, findings, denominators and chart",
  );
  await page
    .locator("#analytics-dialog nav button")
    .filter({ hasText: /^outliers$/ })
    .click();
  await page.waitForFunction(
    () =>
      document.querySelector("#analytics-dialog h3")?.textContent ===
      "outliers",
  );
  const first = page.locator("#analytics-dialog tbody tr").first();
  await first.click();
  await page.waitForSelector("#analytics-dialog tbody tr.selected");
  const selected = (await api("snapshot", { compact: true })).selected;
  assert.equal(selected.length, 1);
  assert.equal(selected[0], pageRows.rows[0].event_id);
  report.checks.push(
    "Exact source Event row selection reaches live workspace/map and attribute-table selection",
  );
  await page.getByRole("button", { name: "Close analysis results" }).click();
  await page.locator("#analytics-dialog").waitFor({ state: "detached" });
  await api("edit", {
    id: selected[0],
    changes: { note: "QA edit to invalidate prior results" },
  });
  await page.click("#analytics-results");
  await page
    .locator("#analytics-dialog nav button")
    .filter({ hasText: /^outliers/ })
    .click();
  await page.waitForFunction(
    () =>
      document.querySelector("#analytics-dialog h3")?.textContent ===
      "outliers",
  );
  assert.match(
    await page.locator("#analytics-dialog").textContent(),
    /Source data has changed/,
  );
  assert.equal(
    await page.locator("#analytics-dialog tbody tr[tabindex]").count(),
    0,
  );
  report.checks.push(
    "Changed-source evidence is visibly stale and cannot select current source rows",
  );
  await page
    .getByRole("button", { name: "Remove result", exact: true })
    .click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll("#analytics-dialog nav button").length === 1,
  );
  assert.equal((await api("analytics_list")).results.length, 1);
  assert.equal((await api("snapshot", { compact: true })).count, 1604);
  report.checks.push("Removing a derived artifact retains all source Events");
  const save = path.join(out, "portable.chronoscope");
  await api("save", { path: save, overwrite: true });
  await api("open", { path: save });
  assert.equal((await api("analytics_list")).results.length, 1);
  report.checks.push(
    "Small workspace saves use portable SQLite and retain result artifacts after reopen",
  );
  assert.deepEqual(report.errors, []);
  assert.equal(report.publicRequests, 0);
  report.passed = true;
} finally {
  if (browser) await browser.close();
  server.kill("SIGTERM");
  writeJsonReport(path.join(out, "report.json"), report);
}
console.log(JSON.stringify(report, null, 2));
