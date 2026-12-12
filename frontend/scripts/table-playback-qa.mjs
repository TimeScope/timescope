import { blockExternalRequests, useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, writeJsonReport, root } from "./qa-runtime.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const out =
  process.env.CHRONOSCOPE_QA_OUT || path.join(root, ".qa/table-playback");
fs.mkdirSync(out, { recursive: true });
const { server, connect, token } = startLocalServer(
  fs.mkdtempSync(path.join(out, "profile-")),
  { tokenFile: path.join(out, "token") },
);
const report = { passed: false, checks: [], errors: [] };
let browser;
try {
  const { url, api } = await connect();
  browser = await chromium.launch();
  const page = await browser.newPage({viewport: {width: 1400, height: 900}});
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url);
  await checkEmptyWorkspace(page, api, url);
  // Apply the playback filter before the table mounts, as on a fresh open.
  await page.goto("about:blank");
  await useOfflineMaps(api, { flatTerrain: true });
  await api("preferences", { preferences: { liquid_glass: true } });
  const snapshot = await api("snapshot");
  const [lo, hi] = snapshot.time_bounds;
  await api("filter", { filter: { start: lo, end: lo + (hi - lo) / 3 } });
  await page.setViewportSize({width: 1600, height: 1000});
  page.setDefaultTimeout(20000);
  await openWorkspacePage(page, url, token, {count: 3568});
  await page.evaluate(() => window.__chronoscope.ready);
  await page.evaluate(() => window.__chronoscope.openAttributes(null));
  await page.uncheck("#table-respect-filters");
  await page.waitForSelector('.table-scroll[aria-busy="false"]');
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", {
      action: "configure",
      increment_seconds: 86400,
      speed: 1,
    }),
  );
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", { action: "play" }),
  );

  async function probe(surface, name, rowSelector) {
    await surface.bringToFront();
    const scroll = surface.locator(".table-scroll");
    const position = await scroll.evaluate((el) => {
      el.scrollTop = 2500;
      el.scrollLeft = 160;
      return { top: el.scrollTop, left: el.scrollLeft };
    });
    assert(position.top > 0, name + " exercises a scrolled table");
    const rowUnderPointer = (selector) => {
      const bounds = document.querySelector(".table-scroll").getBoundingClientRect();
      const x = bounds.left + 30;
      const y = bounds.top + bounds.height / 2;
      return document.elementFromPoint(x, y)?.closest(selector) ? { x, y } : null;
    };
    // Virtualized rows above the viewport would cause locator.hover() to scroll.
    const target = await surface.waitForFunction(rowUnderPointer, rowSelector);
    const { x, y } = await target.jsonValue();
    await surface.mouse.move(x, y);
    await surface.waitForFunction(
      (selector) => !!document.querySelector(`${selector}:hover`),
      rowSelector,
    );
    await surface.evaluate((selector) => {
      window.tableProbe = {
        row: document.querySelector(`${selector}:hover`),
        head: document.querySelector("#table-head button"),
        close: document.querySelector("#close-table"),
        col: document.querySelector("col"),
      };
    }, rowSelector);
    const scrollRevision = await page.evaluate(
      () => window.__chronoscope.snapshot.revision,
    );
    await page.waitForFunction(
      (revision) => window.__chronoscope.snapshot.revision >= revision + 4,
      scrollRevision,
    );
    await surface.waitForTimeout(700);
    assert.deepEqual(
      await scroll.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft })),
      position,
      name + " retains scroll while workspace time changes",
    );
    const identity = await surface.evaluate(() => {
      const { row, head, close, col } = window.tableProbe;
      return {
        row: row.isConnected,
        head: head.isConnected,
        close: close.isConnected,
        col: col.isConnected,
        hovered: row.matches(":hover"),
      };
    });
    const box = await surface.locator("#close-table").boundingBox();
    await surface.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await surface.mouse.down();
    const pressedRevision = await page.evaluate(
      () => window.__chronoscope.snapshot.revision,
    );
    await page.waitForFunction(
      (revision) => window.__chronoscope.snapshot.revision >= revision + 3,
      pressedRevision,
    );
    await surface.waitForTimeout(700);
    await surface.mouse.up();
    await page.waitForFunction(
      () =>
        !document.querySelector("#toggle-table").classList.contains("active"),
    );
    const closed =
      surface === page
        ? (await page.locator("#table-panel.open").count()) === 0
        : surface.isClosed() ||
          (await surface.waitForEvent("close").then(() => true));
    const playing = await page.evaluate(
      () => window.__chronoscope.view.playback,
    );
    report.checks.push({ name, position, identity, closed, playing });
    assert.deepEqual(
      identity,
      { row: true, head: true, close: true, col: true, hovered: true },
      name + " retains hovered row and controls across ticks",
    );
    assert(
      closed && playing,
      name + " closes with a deliberate click while playback continues",
    );
  }
  await probe(page, "Docked Event table", "#table-body [data-event]");
  async function openEvents() {
    await page.evaluate(() => window.__chronoscope.openAttributes(null));
    await page.locator("#table-respect-filters").evaluate((control) => {
      control.checked = false;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForSelector('.table-scroll[aria-busy="false"]');
    assert.equal(await page.isChecked("#table-respect-filters"), false);
  }
  async function detachTable(rowSelector) {
    const respectFilters = await page
      .locator("#table-respect-filters")
      .isChecked();
    const opened = page.waitForEvent("popup");
    await page.click("#table-popout");
    const popup = await opened;
    popup.on("pageerror", (e) => report.errors.push(e.message));
    // A popup's first default page can finish before the main window's state
    // arrives. Measure scroll retention only after that scope is applied.
    await popup.waitForFunction(
      (expected) =>
        document.querySelector("#table-respect-filters")?.checked === expected,
      respectFilters,
    );
    await popup.waitForSelector(rowSelector);
    await popup.waitForFunction(() =>
      document.documentElement.hasAttribute("data-liquid-glass"),
    );
    await popup.waitForSelector('.table-scroll[aria-busy="false"]');
    return popup;
  }
  async function detachedProbe(name, rowSelector) {
    const popup = await detachTable(rowSelector);
    await probe(popup, name, rowSelector);
  }
  await openEvents();
  await detachedProbe("Detached Event table", "#table-body [data-event]");
  const gisFile = path.join(out, "stations.geojson");
  fs.writeFileSync(
    gisFile,
    JSON.stringify({
      type: "FeatureCollection",
      features: Array.from({ length: 120 }, (_, n) => n + 1).map((i) => ({
        type: "Feature",
        id: String(i),
        geometry: { type: "Point", coordinates: [-70 - i / 100, 35 + i / 100] },
        properties: { name: `Station ${i}` },
      })),
    }),
  );
  const gis = (await api("gis_load", { path: gisFile })).layer;
  await page.evaluate(() => window.__chronoscope.refresh(false));
  await page.waitForFunction((id) =>
    window.__chronoscope.snapshot.gis_layers.some((layer) => layer.id === id),
    gis.id,
  );
  async function openGis() {
    await page.click("#toggle-table");
    await page.locator(`[data-table-gis-id="${gis.id}"]`).click();
    await page.waitForSelector("#table-body [data-gis-row]");
  }
  await openGis();
  await probe(page, "Docked GIS table", "#table-body [data-gis-row]");
  await openGis();
  await detachedProbe("Detached GIS table", "#table-body [data-gis-row]");
  await page.evaluate(() => window.__chronoscope.openAttributes(null));
  await page.waitForSelector("#table-body [data-event]");
  const filteredTable = await detachTable("#table-body [data-event]");
  assert(await filteredTable.isChecked("#table-respect-filters"));
  const scrollTop = await filteredTable.locator(".table-scroll").evaluate((el) => {
    el.scrollTop = 700;
    return el.scrollTop;
  });
  assert(scrollTop > 0);
  const initialIds = await filteredTable
    .locator("#table-body [data-event]")
    .evaluateAll((rows) => rows.map((row) => row.dataset.event));
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", {
      action: "configure",
      speed: 2,
      increment_seconds: 604800,
    }),
  );
  await filteredTable.waitForFunction(
    (ids) =>
      JSON.stringify(
        [...document.querySelectorAll("#table-body [data-event]")].map(
          (row) => row.dataset.event,
        ),
      ) !== JSON.stringify(ids),
    initialIds,
  );
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", { action: "pause" }),
  );
  await page.evaluate(() => window.__chronoscope.refresh(false, false));
  const expected = await api("attribute_table", {
    limit: 100,
    apply_filter: true,
    sort_by: "time",
  });
  const ids = expected.events.map((event) => event.id);
  await filteredTable.waitForFunction(
    (ids) => JSON.stringify(Array.from(
      document.querySelectorAll("#table-body [data-event]"),
      (row) => row.dataset.event,
    )) === JSON.stringify(ids),
    ids,
  );
  assert.equal(
    await filteredTable.locator(".table-scroll").evaluate((el) => el.scrollTop),
    scrollTop,
  );
  report.checks.push({
    name: "Filtered detached table retains scroll as rows update and matches exact Rust rows after pause",
    rows: ids.length,
  });
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  await browser?.close();
  server.kill();
  writeJsonReport(path.join(out, "report.json"), report);
  console.log(JSON.stringify(report));
}

async function checkEmptyWorkspace(page, api, url) {
  const first = await api("snapshot", { compact: true });
  assert.equal(first.count, 0);
  assert.equal(first.visible, 0);
  assert.equal(first.selected_count, 0);
  await useOfflineMaps(api);
  await openWorkspacePage(page, url, token, {count: 0});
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
}
