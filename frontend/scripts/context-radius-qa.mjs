import { expandRightPane, blockExternalRequests, useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import {
  chromium,
  startLocalServer,
  recordCheck,
  writeJsonReport,
  root,
  qaPaths,
} from "./qa-runtime.mjs";
// Real Rust bridge and actual mouse/keyboard input. No public map requests.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const out = qaPaths.data;
fs.mkdirSync(out, { recursive: true });
const { server, connect, token, tokenFile } = startLocalServer(out, {
  demo: true,
  cli:
    process.env.CHRONOSCOPE_CLI ||
    path.join(root, "target/release/chronoscope"),
  frontend: process.env.CHRONOSCOPE_QA_FRONTEND || undefined,
});
const report = { passed: false, checks: [], errors: [], publicRequests: 0 };
let browser;
const check = (name, evidence = {}) => recordCheck(report, { name, evidence });
try {
  const { url, api } = await connect();
  await useOfflineMaps(api, { flatTerrain: true, theme: "light" });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
  });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token, { count: 192 });
  await page.click('[data-view="map"]');
  await page.keyboard.press("f");
  await page.waitForTimeout(700);
  const canvas = page.locator("#scene canvas").first();
  const find = async (kind) =>
    page.evaluate((kind) => {
      const v = window.__chronoscope.view,
        r = v.viewer.canvas.getBoundingClientRect();
      if (kind === "event") {
        for (const point of v.points) {
          const pixel = v.project(v.pos(point));
          if (!pixel || pixel.x < 10 || pixel.y < 10 || pixel.x >= r.width || pixel.y >= r.height) continue;
          const id = v.pickId(pixel.x,pixel.y);
          if (id?.kind === "event") return {x:r.left+pixel.x,y:r.top+pixel.y,id:id.id};
        }
      } else {
        for (let y=40;y<r.height-40;y+=30) for (let x=40;x<r.width-40;x+=30)
          if (!v.pickId(x,y) && v.groundAt({x,y})) return {x:r.left+x,y:r.top+y};
      }
    }, kind);
  const ground = await find("ground");
  assert(ground);
  await page.mouse.click(ground.x, ground.y, { button: "right" });
  await page.waitForSelector("#radius-query");
  const popup = await page.locator("#radius-popover").boundingBox();
  assert(popup && popup.width <= 300 && popup.height <= 250, JSON.stringify(popup));
  assert(Math.min(Math.abs(popup.x-ground.x),Math.abs(popup.x+popup.width-ground.x)) <= 16);
  assert(Math.min(Math.abs(popup.y-ground.y),Math.abs(popup.y+popup.height-ground.y)) <= 16);
  assert.equal(await page.locator(".modal-backdrop").count(),0);
  assert.equal(await page.locator('#radius-popover [role="dialog"]').getAttribute("aria-modal"),"false");
  assert.equal(await page.locator("#radius-popover").evaluate(node=>getComputedStyle(node).backdropFilter),"none");
  await page.screenshot({ path: path.join(out, "radius-compact.png") });
  check("Radius selection stays small beside the pointer with a clear, interactive background");
  await page.locator(".radius-location summary").click();
  await page.waitForFunction(() =>
    document.querySelector("#radius-coordinates")?.textContent.includes("MGRS"),
  );
  assert.match(
    await page.locator("#radius-coordinates").innerText(),
    /Decimal degrees/,
  );
  await page.screenshot({ path: path.join(out, "radius-dialog.png") });
  await page.locator("#query-radius").fill("0");
  await page.locator('#radius-query [type="submit"]').click();
  assert.match(
    await page.locator("#radius-error").innerText(),
    /greater than zero/,
  );
  await page.locator("#query-radius").fill("21000");
  await page.locator('#radius-query [type="submit"]').click();
  await page.waitForFunction(
    () => window.__chronoscope.snapshot.selected_count === 192,
  );
  await page.waitForSelector("#radius-query", { state: "detached" });
  check(
    "Radius dialog shows coordinates, validates input and selects all workspace records",
  );
  await page.mouse.click(ground.x, ground.y, { button: "right" });
  await page.waitForSelector("#radius-query");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#radius-query").count(), 0);
  assert.equal((await api("snapshot")).selected_count, 192);
  check("Cancel preserves selection");
  await page.mouse.click(ground.x, ground.y, { button: "right" });
  await page.waitForSelector("#radius-popover");
  await page.locator(".topbar .brand").click();
  assert.equal(await page.locator("#radius-popover").count(),0);
  assert.equal((await api("snapshot")).selected_count,192);
  check("Clicking elsewhere dismisses the popup without changing selection");
  await expandRightPane(page);
  await page.click('[data-tab="views"]');
  const event = await find("event");
  assert(event, "rendered event found");
  await page.mouse.click(event.x, event.y, { button: "right" });
  await page.waitForFunction(
    (id) =>
      window.__chronoscope.snapshot.selected_count === 1 &&
      window.__chronoscope.snapshot.selected[0] === id,
    event.id,
  );
  assert.equal(
    await page.locator('[data-tab="inspect"]').getAttribute("class"),
    "active",
  );
  assert.equal(await page.locator("#radius-query").count(), 0);
  await page.screenshot({ path: path.join(out, "event-properties.png") });
  check("Right click event reveals Inspect properties and selects the event");
  // A drag returning to its starting point must never become a context click.
  await page.mouse.move(ground.x, ground.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(ground.x + 50, ground.y, { steps: 8 });
  await page.mouse.move(ground.x, ground.y, { steps: 8 });
  await page.mouse.up({ button: "right" });
  assert.equal(await page.locator("#radius-query").count(), 0);
  check("Out-and-back right drag does not open a dialog");
  for (const mode of ["space-time", "globe"]) {
    await page.click(`[data-view="${mode}"]`);
    await page.waitForFunction((mode) => window.__chronoscope.view.mode === mode && !window.__chronoscope.busy,mode);
    await canvas.focus();
    await page.keyboard.press("f");
    await page.waitForTimeout(500);
    const surface = await find("ground");
    assert(surface,mode + " ground found");
    await page.mouse.click(surface.x,surface.y,{button:"right"});
    await page.waitForSelector("#radius-query");
    const box=await page.locator("#radius-popover").boundingBox();
    assert(box.x>=8 && box.y>=8 && box.x+box.width<=1600-8 && box.y+box.height<=1000-8);
    await page.locator("#query-radius-unit").selectOption("1");
    await page.locator("#query-radius").fill("21000000");
    await page.locator('#radius-query [type="submit"]').click();
    await page.waitForSelector("#radius-query",{state:"detached"});
    await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 192);
    check(mode + " ground right-click and radius selection in meters");
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack || String(error);
  throw error;
} finally {
  writeJsonReport(path.join(out, "report.json"), report);
  await browser?.close();
  server.kill();
  fs.rmSync(tokenFile, { force: true });
}
