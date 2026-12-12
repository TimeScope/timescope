import { blockExternalRequests, useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import {
  chromium,
  startLocalServer,
  removeServerProfile,
  recordCheck,
  writeJsonReport,
  root,
} from "./qa-runtime.mjs";
// Real toolbar interactions against the Rust bridge; all resources stay local.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const dir =
  process.env.CHRONOSCOPE_QA_OUT || path.join(root, ".qa/toolbar-dialogs");
fs.mkdirSync(dir, { recursive: true });
const profile = fs.mkdtempSync(path.join(dir, "profile-"));

const { server, connect, token } = startLocalServer(profile, { demo: true });
const report = { passed: false, checks: [], errors: [], publicRequests: 0 };
const pass = (name) => recordCheck(report, name);
let browser;
try {
  const { url, api } = await connect();
  await useOfflineMaps(api, { flatTerrain: true });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1400, height: 950 },
  });
  page.setDefaultTimeout(30000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token, { count: 192 });
  await page.evaluate(async () => {
    await window.__chronoscope.select(["1"]);
    await window.__chronoscope.sceneIdle();
  });
  await page.keyboard.press("Delete");
  const confirmDelete = page.locator("#confirm-delete");
  await confirmDelete.waitFor();
  await api("select", { ids: ["2", "3"] });
  await confirmDelete.click();
  await page.getByText("Nothing was deleted.", { exact: false }).waitFor();
  const unchanged = await api("snapshot");
  assert.equal(unchanged.count, 192);
  assert.deepEqual(unchanged.selected, ["2", "3"]);
  await page.keyboard.press("Delete");
  await confirmDelete.click();
  await confirmDelete.waitFor({ state: "hidden" });
  assert.equal((await api("snapshot")).count, 190);
  await api("undo");
  await page.evaluate(() => window.__chronoscope.select([]));
  pass("Delete rejects a stale confirmation and accepts a newly reviewed selection");
  const csv = path.join(dir, "events.csv");
  const exportDialog = page.locator("#export-dialog");
  await page.locator("#export").click();
  await exportDialog.waitFor();
  assert(await exportDialog.locator('[value="selected"]').isDisabled());
  await page.keyboard.press("Escape");
  await exportDialog.waitFor({ state: "detached" });
  await page.evaluate(() => window.__chronoscope.select(["2"]));
  await page.keyboard.press("Control+e");
  await exportDialog.waitFor();
  assert.deepEqual(await exportDialog.locator("[data-count]").allTextContents(), ["192", "192", "1"]);
  assert(await exportDialog.locator('[value="filtered"]').isChecked());
  await exportDialog.locator('[value="selected"]').check();
  await exportDialog.screenshot({ path: path.join(dir, "export-scopes.png") });
  await api("select", { ids: ["3"] });
  page.once("dialog", (dialog) => dialog.accept(csv));
  await exportDialog.getByRole("button", { name: /Export 1 event/ }).click();
  await page.getByText("Review the event counts", { exact: false }).waitFor();
  assert(!fs.existsSync(csv));
  await page.locator("#export").click();
  await exportDialog.locator('[value="all"]').check();
  page.once("dialog", (dialog) => dialog.accept(csv));
  await exportDialog.getByRole("button", { name: /Export 192 events/ }).click();
  await page.getByText("Exported 192 events", { exact: true }).waitFor();
  assert.equal(fs.readFileSync(csv, "utf8").trim().split(/\r?\n/).length, 193);
  await page.evaluate(() => window.__chronoscope.select([]));
  pass("CSV export reviews each scope, rejects a changed selection and exports the full dataset on request");
  await checkPresentation(page);
  // ResizeObserver updates compact mode after the viewport changes.
  const labels = ["#open", "#save"].map((id) => page.locator(`${id} .toolbar-label`));
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const label of labels) await label.waitFor({ state: "visible" });
  await page.setViewportSize({ width: 820, height: 700 });
  for (const label of labels) await label.waitFor({ state: "hidden" });
  assert(await page.locator("#open").isVisible());
  pass("Open and Save keep their labels until the toolbar runs out of room");

  await page.setViewportSize({ width: 1000, height: 700 });
  const name = await page.locator("#entity-sort-name").boundingBox();
  const entity = await page.locator("#entities .entity-name").first().boundingBox();
  assert(Math.abs(name.x - entity.x) < 1);
  await page.click("#toggle-table");
  await page.locator("#tables-menu [data-table-layer-source]").first().click();
  await page.locator("#table-body [data-event]").first().waitFor();
  const tableHeader = await page.locator("#table-panel .table-header").boundingBox();
  assert(tableHeader.height < 50, "Compact table header fits on one row");
  assert(await page.locator("#table-options").isVisible());
  assert(!(await page.locator("#table-popout").isVisible()));
  await page.click("#table-options");
  await page.locator("#table-popout").waitFor();
  assert(await page.locator("#table-respect-filters").isVisible());
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#table-options").getAttribute("aria-expanded"), "false");
  await page.click("#close-table");
  pass("Compact workspace aligns entity names and keeps table actions in Options");

  const layer = await api("gis_load", { path: path.join(root, "tests/fixtures/gis/boundaries.topojson") });
  await page.evaluate(() => window.__chronoscope.refresh());
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.locator("#toggle-liquid-glass").click();
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-liquid-glass"));
  const menuStyle = (selector) => page.locator(selector).evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderRadius, style.borderTopColor, style.boxShadow, style.backgroundColor];
  });
  await page.locator("#notifications").click();
  const notificationsStyle = await menuStyle("#notifications-panel");
  await page.keyboard.press("Escape");
  await page.locator("#toggle-table").click();
  assert.deepEqual(await menuStyle("#tables-menu"), notificationsStyle);
  await page.keyboard.press("Escape");
  await page.locator("#help").click();
  assert.deepEqual(await menuStyle("#help-menu"), notificationsStyle);
  await page.keyboard.press("Escape");
  const dataActions = page.locator("[data-layer-menu]").first();
  await dataActions.click();
  assert.deepEqual(await menuStyle("#layer-actions-menu"), notificationsStyle);
  await page.keyboard.press("Escape");
  const gisActions = page.locator(`[data-gis-options="${layer.layer.id}"]`);
  await gisActions.click();
  await page.locator("#gis-layer-fit").waitFor();
  assert.deepEqual(await menuStyle("#layer-actions-menu"), notificationsStyle);
  assert.equal(await page.locator(".modal-backdrop").count(), 0);
  await page.locator("#gis-layer-settings").click();
  await page.locator("#gis-layer-apply").waitFor();
  await page.locator(".modal-backdrop [data-close]").first().click();
  await page.locator("#time-rail-playback").click();
  await page.locator("#playback-speed").press("ArrowDown");
  assert.deepEqual(await menuStyle("#playback-speed-menu"), notificationsStyle);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator("#toggle-liquid-glass").click();
  await page.waitForFunction(() => !document.documentElement.hasAttribute("data-liquid-glass"));
  pass("Layer actions use anchored menus and all floating menus share Liquid Glass styling");

  const layouts = [];
  const measure = async (name, selector) => {
    const dialog = page.locator(selector);
    await dialog.waitFor({ state: "visible" });
    const rect = await dialog.boundingBox();
    const viewport = page.viewportSize();
    assert(Math.abs(rect.y - 64) < 1, `${name}: top ${rect.y}`);
    assert(
      Math.abs(rect.x + rect.width / 2 - viewport.width / 2) < 1,
      `${name}: not horizontally centered`,
    );
    assert(
      rect.y + rect.height <= viewport.height - 15,
      `${name}: below viewport`,
    );
    layouts.push({ name, viewport, ...rect });
    return dialog;
  };
  const close = async () => {
    await page.locator(".modal-backdrop [data-close]").first().click();
    await page.locator(".modal-backdrop").waitFor({ state: "detached" });
  };
  assert.deepEqual(
    await page
      .locator("[data-view]")
      .evaluateAll((buttons) => buttons.map((b) => b.dataset.view)),
    ["space-time", "map", "globe"],
  );
  for (const [key, mode] of [
    ["1", "space-time"],
    ["2", "map"],
    ["3", "globe"],
  ]) {
    await page.locator("canvas").first().focus();
    await page.keyboard.press("Alt+" + key);
    await page.waitForFunction(
      (mode) =>
        window.__chronoscope.view.mode === mode && !window.__chronoscope.busy,
      mode,
    );
  }
  pass("Calendar is absent; Alt+1/2/3 select the three remaining views");
  for (const viewport of [
    { width: 1600, height: 975 },
    { width: 1000, height: 650 },
    { width: 820, height: 480 },
  ]) {
    await page.setViewportSize(viewport);
    for (const [name, trigger] of [
      ["Aggregate", "#aggregate-events"],
      ["Map", "#settings"],
      ["Terrain", "#settings"],
      ["Preferences", "#settings"],
    ]) {
      await page.locator(trigger).click();
      if (name === "Map") await page.click("#preferences-tab-maps");
      if (name === "Terrain") await page.click("#preferences-tab-terrain");
      const dialog = await measure(name, ".modal");
      if (name === "Preferences") {
        assert.match(
          await page.locator("#pref-coordinates option:checked").innerText(),
          /Decimal degrees/,
        );
        await page.selectOption("#pref-date-format", "iso");
        assert.match(
          await page.locator("#pref-date-preview").innerText(),
          /2026-11-01/,
        );
        await page.selectOption("#pref-time-format", "24h-seconds");
        assert.match(
          await page.locator("#pref-time-preview").innerText(),
          /14:05:09/,
        );
        await page.screenshot({
          path: path.join(dir, `preferences-${viewport.width}.png`),
        });
        await page.locator("#preferences-tab-agents").click();
        assert.match(
          await page.locator("#preferences-panel-agents").innerText(),
          /Changes apply immediately/,
        );
      }
      if (name === "Terrain") {
        await page.locator("#exaggeration").fill("2.5");
        assert.equal(
          await page.locator("#exaggeration-value").innerText(),
          "2.5×",
        );
        await page.screenshot({
          path: path.join(dir, `terrain-${viewport.width}.png`),
        });
      }
      await dialog.locator("[data-close]").last().scrollIntoViewIfNeeded();
      await measure(name + " scrolled", ".modal");
      await close();
    }
    await page.locator("#settings").click();
    await page.click("#preferences-tab-maps");
    if (!(await page.locator(".map-advanced").evaluate((e) => e.open)))
      await page.locator(".map-advanced summary").click();
    await measure("Map expanded", ".modal");
    await page.locator("#custom-map-server").click();
    await page
      .locator(".modal h2")
      .filter({ hasText: /^Map server$/ })
      .waitFor();
    const mapDialog = await measure("Maps", ".modal");
    const frame = await mapDialog.boundingBox();
    const footer = await page.locator(".map-server-dialog > footer").boundingBox();
    assert(footer.y + footer.height <= frame.y + frame.height);
    if (viewport.height <= 650) {
      const scrolled = await page.locator(".map-server-fields").evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });
      assert(scrolled > 0);
      const unchangedFooter = await page.locator(".map-server-dialog > footer").boundingBox();
      assert(Math.abs(unchangedFooter.y - footer.y) < 1);
    }
    assert.equal(await page.locator("#apply-map").isDisabled(), true);
    assert.equal(await page.locator("#add-map-layer").isDisabled(), true);
    assert.equal(await page.locator(".modal > footer #map-credits").count(), 0);
    await page.locator(".modal-backdrop [data-close]").first().click();
    await page.locator("#preferences-tab-maps[aria-selected=true]").waitFor();
    await close();
    await page.locator("#help").click();
    const help = await page.locator("#help-menu").boundingBox();
    const helpTrigger = await page.locator("#help").boundingBox();
    assert(help.y >= helpTrigger.y + helpTrigger.height);
    assert(help.y + help.height <= viewport.height);
    assert.equal(await page.locator(".modal-backdrop").count(), 0);
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement.id), "demo-datasets");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement.id), "help");
    for (const [name, action] of [
      ["User guide", "#user-guide"],
      ["About", "#about-app"],
      ["Shortcuts", "#keyboard-guide"],
    ]) {
      await page.locator("#help").click();
      await page.locator(action).click();
      await measure(name, ".modal");
      await close();
    }
    await page.locator("#analytics-results").click();
    await measure("Analysis results", "#analytics-dialog");
    await page.screenshot({
      path: path.join(dir, `results-${viewport.width}.png`),
    });
    await page.getByRole("button", { name: "Close analysis results" }).click();
    await page
      .locator(':is(#inspector-chat, [data-pane-section="si"]):visible')
      .press("Enter");
    await page.locator("#si-connect-service").waitFor({ state: "visible" });
    await page.waitForFunction(
      () => document.activeElement?.id === "si-connect-service",
    );
    await page.screenshot({
      path: path.join(dir, `ai-disconnected-${viewport.width}.png`),
    });
    await page.locator("#si-connect-service").click();
    await measure("AI settings", ".preferences-dialog");
    await page.screenshot({
      path: path.join(dir, `si-settings-${viewport.width}.png`),
    });
    await close();
    const closeChat = page.locator("#si-close");
    if (await closeChat.isVisible()) await closeChat.click();
    if (
      await page
        .locator(".workspace")
        .evaluate((e) => e.classList.contains("inspector-collapsed"))
    )
      await page
        .getByRole("button", { name: "Expand right pane", exact: true })
        .click();
    assert(await page.locator('[data-tab="charts"]').isEnabled());
    assert(await page.locator('[data-tab="patterns"]').isDisabled());
    await page.locator('[data-tab="views"]').click();
    for (const key of ["heat", "bloom"]) {
      assert.equal(await page.locator(`#display-${key}`).isChecked(), false);
      assert.equal(
        await page.locator(`[data-amount="${key}"]`).isDisabled(),
        true,
      );
    }
    await page.screenshot({
      path: path.join(dir, `views-${viewport.width}.png`),
    });
    assert.equal(
      await page
        .locator(".view-effect-description")
        .first()
        .evaluate((node) => getComputedStyle(node).display),
      "inline",
    );
    const event = (await api("events", { limit: 1 })).events[0];
    await api("select", { ids: [event.id] });
    await page.evaluate(() => window.__chronoscope.refresh());
    await page.locator('[data-tab="inspect"]').click();
    await page.locator("#apply-edit").waitFor();
    const footerInView = await page.locator("#apply-edit").evaluate((e) => {
      const r = e.getBoundingClientRect();
      const p = document
        .querySelector("#inspector-content")
        .getBoundingClientRect();
      return r.top >= p.top && r.bottom <= p.bottom;
    });
    assert(footerInView, "Inspector apply action must remain visible");
    const label = `Reviewed at ${viewport.width}`;
    await page.locator("#edit-label").fill(label);
    await page.locator("#apply-edit").click();
    await page.evaluate(() => window.__chronoscope.editorIdle());
    assert.equal(
      (await api("events", { id: event.id, limit: 1 })).events[0].label,
      label,
    );
    await page.screenshot({
      path: path.join(dir, `inspector-${viewport.width}.png`),
    });
    await page.locator("#aggregate-events").click();
    await page.screenshot({
      path: path.join(dir, `aggregate-${viewport.width}.png`),
    });
    await close();
    pass(
      `${viewport.width}×${viewport.height}: all dialogs share their top anchor, stay centered and fit the viewport`,
    );
  }
  fs.writeFileSync(
    path.join(dir, "layouts.json"),
    JSON.stringify(layouts, null, 2),
  );
  assert.deepEqual(report.errors, []);
  assert.equal(report.publicRequests, 0);
  report.passed = true;
} finally {
  writeJsonReport(path.join(dir, "report.json"), report, { newline: false });
  await browser?.close();
  await removeServerProfile(server, profile);
}

async function checkPresentation(page) {
  const initialTheme = await page.locator("html").getAttribute("data-theme");
  assert.equal(
    await page.locator('[data-view="space-time"]').innerText(),
    "Time",
  );
  assert.equal(await page.locator('[data-view="map"]').innerText(), "Map");
  const packageVersion = JSON.parse(
    fs.readFileSync(path.join(root, "frontend/package.json"), "utf8"),
  ).version;
  assert.equal(await page.title(), `TimeScope ${packageVersion}`);
  await page.locator("#help").click();
  await page.locator("#about-app").click();
  assert((await page.locator(".modal").innerText()).includes(packageVersion));
  await page.keyboard.press("Escape");
  await page.locator("#help").click();
  await page.locator("#user-guide").click();
  assert(
    (await page.locator(".modal").innerText()).includes(
      `version ${packageVersion}`,
    ),
  );
  await page.keyboard.press("Escape");
  pass("Actual title, About and user guide show the packaged version");
  const contrast = async (selector, background) =>
    page
      .locator(selector)
      .first()
      .evaluate((el, bg) => {
        const rgb = (s) =>
          s
            .match(/[\d.]+/g)
            .slice(0, 3)
            .map(Number)
            .map((v) => {
              v /= 255;
              return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            });
        const lum = (s) =>
          rgb(s).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
        const a = lum(getComputedStyle(el).color),
          b = lum(getComputedStyle(el.closest(bg)).backgroundColor);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      }, background);
  for (const theme of ["dark", "light"]) {
    if (
      (await page.evaluate(() => document.documentElement.dataset.theme)) !==
      theme
    )
      await page.locator("#theme").click();
    await page.waitForFunction(
      (t) => document.documentElement.dataset.theme === t,
      theme,
    );
    await page.locator("#help").click();
    await page.locator("#demo-datasets").click();
    await page.locator(".demo-picker").waitFor();
    await page.waitForFunction(() => {
      const images = [...document.querySelectorAll(".demo-carousel img")];
      return images.length === document.querySelectorAll(".demo-thumbnail").length + 1 &&
        images.every((image) => image.complete && image.naturalWidth === 480);
    });
    for (const selector of [".demo-title", ".demo-description", ".demo-preview-label", ".demo-card summary"])
      assert(
        (await contrast(selector, ".demo-picker")) >= 4.5,
        `${theme}: ${selector} contrast`,
      );
    await page.locator(".demo-card summary").first().click();
    assert.equal(await page.locator(".demo-source").first().isVisible(), true);
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(dir, `demos-${theme}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    await page.locator("#new-analysis").click();
    await page.locator("#analysis-form").waitFor();
    for (const task of ["profile", "duplicates", "outliers", "trajectories"]) {
      await page.check(`input[name=task][value=${task}]`);
      const left = await page.locator(".analysis-tasks").boundingBox(),
        right = await page.locator(".analysis-detail").boundingBox();
      assert(
        left.x + left.width < right.x,
        "Suggested analyses stay left of their details",
      );
      assert(
        (await page.locator("#analysis-output").textContent()).startsWith(
          "Output",
        ),
      );
    }
    await page.check('input[name=task][value="outliers"]');
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(dir, `analysis-${theme}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    pass(
      `${theme}: demo text/action contrast, sources, analysis master/detail and task-specific options`,
    );
  }
  for (const width of [820, 420]) {
    await page.setViewportSize({ width, height: 850 });
    await page.locator("#new-analysis").click();
    await page.locator("#analysis-form").waitFor();
    assert(
      await page
        .locator("#guided-analysis")
        .evaluate((e) => e.scrollWidth <= e.clientWidth),
    );
    await page.screenshot({
      path: path.join(dir, `analysis-${width}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
  }
  if ((await page.locator("html").getAttribute("data-theme")) !== initialTheme) {
    await page.locator("#theme").click();
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, initialTheme);
  }
}
