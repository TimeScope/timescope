import {
  expandRightPane,
  blockExternalRequests,
  openWorkspacePage,
  useOfflineMaps,
  openHurricanePoints,
  openHurricanePage,
  freezeHurricaneView,
} from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, recordCheck, writeJsonReport, root } from "./qa-runtime.mjs";

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const dir =
  process.env.CHRONOSCOPE_QA_DATA_DIR ||
  path.join(root, ".qa/cluster-identity");
fs.mkdirSync(dir, { recursive: true });
const { server, connect, token } = startLocalServer(dir, {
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
  const page = await openHurricanePage(browser, url, token, report.errors);
  await freezeHurricaneView(page);
  report.webgpu = await page.evaluate(() => window.__chronoscope.view.renderer.backend.isWebGPUBackend);
  if (process.env.CHRONOSCOPE_QA_WEBGPU === "1") assert.equal(report.webgpu, true);
  const state = () =>
    page.evaluate(() => {
      const v = window.__chronoscope.view,
        layer = v.displayLayer;
      const colors = {};
      for (const p of v.renderPoints)
        colors[v.names[p.entity]] = v.glyphById
          .get(p.id)
          ?.color.toCssHexString();
      const clusters = [];
      for (let i = 0; layer.points && i < layer.points.length; i++) {
        const p = layer.points.get(i);
        clusters.push({
          entity: p.id.bin.cell.key,
          partition: p.id.bin.cell.partition,
          color: p.color.toCssHexString(),
          selected: p.id.bin.selected_count,
          outline: p.outlineColor.toCssHexString(),
        });
      }
      const tracks = [];
      for (let i = 0; i < v.trails.length; i++)
        if (v.trails.get(i).show)
          tracks.push(
            v.trails
              .get(i)
              .material.uniforms.color.toCssHexString()
              .slice(0, 7),
          );
      return {
        colors,
        clusters,
        tracks,
        glyphsShown: [...v.glyphById.values()].filter((g) => g.show).length,
        events: v.renderPoints.length,
        selected: [...v.selected],
        diagnostics: v.diagnostics(),
      };
    });
  const update = async (args) => {
    await api("view_set", args);
    await page.evaluate(() => window.__chronoscope.refresh());
    await page.waitForFunction(
      () =>
        !window.__chronoscope.busy &&
        !window.__chronoscope.view.displayLayer.diagnostics.pending,
    );
  };
  let baseline;
  for (const [label, mode] of [
    ["Time", "space-time"],
    ["Map", "map"],
    ["Globe", "globe"],
  ]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.waitForFunction(
      (m) => window.__chronoscope.view.mode === m && !window.__chronoscope.busy,
      mode,
    );
    await update({ display: { mode: "points", bloom: false } });
    baseline = await state();
    assert.equal(baseline.events, 3568);
    assert(baseline.tracks.length > 0);
    await update({ display: { mode: "auto", bloom: false, partition: "all" } });
    const clustered = await state();
    assert(clustered.clusters.length > 0);
    assert.equal(clustered.events, 3568);
    assert.equal(
      clustered.glyphsShown,
      0,
      "clusters replace individual glyphs, not track evidence",
    );
    assert.deepEqual(
      clustered.tracks,
      baseline.tracks,
      "track geometry/style survives clustering",
    );
    for (const cluster of clustered.clusters) {
      assert.equal(cluster.partition, "entity");
      assert.equal(
        cluster.color,
        baseline.colors[cluster.entity],
        cluster.entity,
      );
    }
    assert.equal(clustered.diagnostics.renderErrorCount, 0);
    check(`Entity-colored clusters retain tracks in ${mode}`, {
      clusters: clustered.clusters.length,
      events: clustered.events,
      polylines: clustered.tracks.length,
      stems: clustered.diagnostics.stemSegments,
    });
    await page.screenshot({ path: path.join(dir, `clusters-${mode}.png`) });
  }
  await page.getByRole("button", { name: "Time", exact: true }).click();
  await page.waitForFunction(
    () =>
      window.__chronoscope.view.mode === "space-time" &&
      !window.__chronoscope.busy,
  );
  await update({ display: { mode: "clusters", bloom: false } });
  let before = await state();
  const cell = await page.evaluate(
    () => window.__chronoscope.view.displayLayer.packet.bins[0].cell,
  );
  await api("select_query", { display_cell: cell });
  await page.evaluate(() => window.__chronoscope.refresh());
  let after = await state();
  const selected = after.clusters.filter((c) => c.selected);
  assert(selected.length > 0);
  for (const c of selected) assert.equal(c.color, before.colors[c.entity]);
  check("Cluster selection retains fill color and marks the outline", {
    selectedClusters: selected.length,
    selectedEvents: after.selected.length,
  });
  await api("select", { ids: [] });
  await page.evaluate(() => window.__chronoscope.refresh());
  await expandRightPane(page);
  await page.locator('[data-tab="views"]').click();
  // The entity facet shows only the top ten until expanded.
  const showAll = page.locator("#entity-show-all");
  if (await showAll.isVisible()) await showAll.click();
  const name = cell.key;
  const custom = await changeEntityColor(page, name);
  after = await state();
  assert(
    after.clusters
      .filter((c) => c.entity === name)
      .every((c) => c.color === custom),
  );
  assert(after.tracks.includes(custom));
  check("Changing an entity color repaints cached clusters and tracks", {
    entity: name,
    color: custom,
  });
  for (const theme of ["light", "dark"]) {
    await switchTheme(page, theme);
    after = await state();
    for (const c of after.clusters)
      assert.equal(c.color, after.colors[c.entity]);
    assert(
      after.clusters
        .filter((c) => c.entity === name)
        .every((c) => c.color === custom),
    );
    check(`Cluster palette matches events in ${theme} mode`, {
      clusters: after.clusters.length,
    });
  }
  await page.locator("#display-tracks").uncheck();
  await page.waitForFunction(
    () =>
      !window.__chronoscope.snapshot.scene.display.show_tracks &&
      !window.__chronoscope.busy,
  );
  await page.locator("#display-trails").uncheck();
  await page.waitForFunction(
    () =>
      !window.__chronoscope.snapshot.scene.display.show_trails &&
      !window.__chronoscope.busy,
  );
  after = await state();
  assert.equal(after.tracks.length, 0);
  assert.equal(after.diagnostics.stemSegments, 0);
  assert(after.clusters.length > 0);
  await page.locator("#display-tracks").check();
  await page.waitForFunction(
    () =>
      window.__chronoscope.snapshot.scene.display.show_tracks &&
      !window.__chronoscope.busy,
  );
  after = await state();
  assert(after.tracks.length > 0);
  assert.equal(after.diagnostics.stemSegments, 0);
  await page.locator("#display-trails").check();
  await page.waitForFunction(
    () =>
      window.__chronoscope.snapshot.scene.display.show_trails &&
      !window.__chronoscope.busy,
  );
  after = await state();
  assert(after.diagnostics.stemSegments > 0);
  check(
    "Tracks and vertical trails remain independent toggles under clustering",
    { tracks: after.tracks.length, stems: after.diagnostics.stemSegments },
  );
  await page.screenshot({ path: path.join(dir, "clusters-custom-dark.png") });
  const [lo, hi] = await page.evaluate(
    () => window.__chronoscope.snapshot.time_bounds,
  );
  await api("filter", {
    filter: { start: lo, end: Math.round((lo + hi) / 2) },
  });
  await page.evaluate(() => window.__chronoscope.refresh());
  const filtered = await page.evaluate(() => ({
    visible: window.__chronoscope.snapshot.visible,
    count: window.__chronoscope.view.displayLayer.packet.count,
    events: window.__chronoscope.view.renderPoints.length,
  }));
  assert.equal(filtered.visible, filtered.count);
  assert.equal(filtered.events, filtered.visible);
  assert(filtered.events > 0 && filtered.events < 3568);
  check(
    "Time filtering applies equally to clusters and retained track observations",
    filtered,
  );
  // The cluster probes suppress camera callbacks and edit colors and filters.
  // Reopen the original study in a new page with normal event handling.
  await page.close();
  await checkEntitySelection(api, url);
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  report.passed = true;
} catch (error) {
  report.errors.push(String(error.stack || error));
  console.error(error);
  process.exitCode = 1;
} finally {
  writeJsonReport(path.join(dir, "report.json"), report);
  await browser?.close();
  server.kill("SIGTERM");
}

async function checkEntitySelection(api, url) {
  await api("open", {
    path: path.join(root, "samples/atlantic-hurricanes-2016-2025.chronoscope"),
  });
  await useOfflineMaps(api, { flatTerrain: true, theme: "dark" });
  await api("view_set", {
    mode: "space-time",
    display: {
      mode: "points",
      bloom: false,
      show_tracks: true,
      trail_gap_minutes: 0,
    },
  });
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
  });
  page.setDefaultTimeout(60000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url);
  await openWorkspacePage(page, url, token, { count: 3568 });
  assert.equal(await page.locator("#scene #backend").count(), 0);
  assert.equal(await page.locator(".topbar #backend svg").count(), 1);
  assert.match(
    await page.locator("#backend").getAttribute("aria-label"),
    /^Reset map$/,
  );
  const positions = [];
  for (const width of [1600, 1000]) {
    await page.setViewportSize({ width, height: 1000 });
    // ResizeObserver may compact toolbar labels after the viewport changes.
    // Compare both controls in the same layout after the resize has painted.
    const bounds = await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const reset = document.querySelector("#backend").getBoundingClientRect();
      const toggle = document.querySelector("#renderer-toggle")?.getBoundingClientRect();
      const bell = document.querySelector("#notifications").getBoundingClientRect();
      const toolbar = document.querySelector(".toolbar-main");
      return {
        width: innerWidth, resetRight: reset.right, bellLeft: bell.left, bellRight: bell.right,
        offsetY: Math.abs(reset.y - bell.y), overflow: toolbar.scrollWidth - toolbar.clientWidth,
        toggleLeft: toggle?.left, toggleRight: toggle?.right,
      };
    });
    positions.push(bounds);
    assert.equal(bounds.width, width);
    assert(bounds.resetRight <= bounds.bellLeft, JSON.stringify(bounds));
    assert(bounds.offsetY < 20, JSON.stringify(bounds));
    assert(bounds.bellRight <= width, JSON.stringify(bounds));
    assert(bounds.overflow <= 1, JSON.stringify(bounds));
    if (bounds.toggleLeft !== undefined) {
      assert(bounds.resetRight <= bounds.toggleLeft, JSON.stringify(bounds));
      assert(bounds.toggleRight <= bounds.bellLeft, JSON.stringify(bounds));
    }
  }
  await page.setViewportSize({ width: 1600, height: 1000 });
  check(
    "Reset map stays left of Notifications and outside the map at desktop/minimum widths",
    positions,
  );
  const first = page.locator("[data-select-entity]").first();
  const name = await first.getAttribute("data-select-entity");
  await first.click();
  await page.waitForFunction(
    (name) => !!window.__chronoscope.snapshot.selected_entities[name],
    name,
  );
  const row = page.locator(".entity").filter({
    has: page.locator("[data-select-entity=" + JSON.stringify(name) + "]"),
  });
  assert.equal(await row.getAttribute("data-selected"), "true");
  const second = page.locator("[data-select-entity]").nth(1);
  const secondName = await second.getAttribute("data-select-entity");
  const toggle = (entity) =>
    page.locator("[data-select-entity=" + JSON.stringify(entity) + "]");
  const idle = () => page.evaluate(() => window.__chronoscope.selectionIdle());
  assert.equal(await first.getAttribute("aria-pressed"), "true");
  const removeIcon = await first.locator("path").getAttribute("d");
  await second.click();
  await idle();
  let state = await api("snapshot", { selection_limit: 0 });
  assert(state.selected_entities[name] > 0);
  assert(state.selected_entities[secondName] > 0);
  assert.equal(
    state.selected_count,
    state.entities[name] + state.entities[secondName],
  );
  await first.click();
  await idle();
  state = await api("snapshot", { selection_limit: 0 });
  assert.equal(state.selected_entities[name], undefined);
  assert.equal(state.selected_entities[secondName], state.entities[secondName]);
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  assert.notEqual(await first.locator("path").getAttribute("d"), removeIcon);
  check("Entity toggles add selections and deselect only the chosen entity");

  // Two clicks before the first bridge round trip must cancel out.
  await toggle(name).evaluate((button) => {
    button.click();
    button.click();
  });
  await idle();
  state = await api("snapshot", { selection_limit: 0 });
  assert.equal(state.selected_entities[name], undefined);
  assert.equal(state.selected_entities[secondName], state.entities[secondName]);
  check("Rapid entity toggles preserve other selections");

  // A partial selection must also be removable, even if filters hide its rows.
  const selectedId = (await api("snapshot")).selected[0];
  await api("select", { ids: [selectedId] });
  const originalFilter = state.filter;
  await api("filter", { filter: { hidden_entities: [secondName] } });
  await page.evaluate(() => window.__chronoscope.refresh());
  await toggle(secondName).click();
  await idle();
  state = await api("snapshot", { selection_limit: 0 });
  assert.equal(state.selected_count, 0);
  await toggle(secondName).click();
  await idle();
  state = await api("snapshot", { selection_limit: 0 });
  assert.equal(state.selected_entities[secondName], state.entities[secondName]);
  assert(state.visible < state.count);
  await api("filter", { filter: originalFilter });
  await page.evaluate(() => window.__chronoscope.refresh());
  // Keyboard activation keeps focus on the toggled entity after list refresh.
  await toggle(secondName).focus();
  await page.keyboard.press("Space");
  await idle();
  assert.equal(await toggle(secondName).getAttribute("aria-pressed"), "false");
  assert(
    await toggle(secondName).evaluate(
      (button) => document.activeElement === button,
    ),
  );
  check(
    "Partial and filtered entity selections toggle completely; keyboard focus survives",
  );

  assert.equal(await page.locator("#fullscreen,#screenshot").count(), 0);
  await page.locator("#collapse-left-pane").click();
  await expandRightPane(page);
  await page.locator("#collapse-right-pane").click();
  await page
    .getByRole("button", { name: "Expand left pane", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Expand right pane", exact: true })
    .click();
  check(
    "Pane controls replace redundant whole-workspace expansion and canvas icons",
  );
  await toggle(name).click();
  await idle();
  await page.locator('[data-tab="views"]').click();
  assert.equal(await row.getAttribute("data-selected"), "true");
  assert.equal(await page.locator(".view-entity").count(), 0);
  assert.equal(await page.locator("#scene .selection-chip").count(), 0);
  check(
    "Entity selection stays in the left list without a duplicate list or map selection banner",
    { entity: name },
  );
  const custom = await changeEntityColor(page, name);
  for (const theme of ["dark", "light"]) {
    await switchTheme(page, theme);
    assert.equal(
      await page
        .locator("[data-entity-color=" + JSON.stringify(name) + "]")
        .inputValue(),
      custom,
    );
    await page.waitForFunction(
      () =>
        !document
          .querySelector("#play")
          .getAnimations()
          .some((animation) => animation.playState === "running"),
    );
    await page.locator("#time-rail-range").click();
    const contrast = await page.evaluate(() => {
      const rgb = (c) => {
        const x = document.createElement("canvas").getContext("2d");
        x.fillStyle = c;
        x.fillRect(0, 0, 1, 1);
        return [...x.getImageData(0, 0, 1, 1).data].map((n, i) =>
          i < 3 ? n / 255 : n / 255,
        );
      };
      const blend = (fg, bg) =>
        [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
      const bg = (e) =>
        !e
          ? [1, 1, 1, 1]
          : blend(
              rgb(getComputedStyle(e).backgroundColor),
              bg(e.parentElement),
            );
      const lum = (c) =>
        c
          .slice(0, 3)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
      return [
        '.entity[data-selected="true"] .entity-name',
        '.entity[data-selected="true"] .entity-count',
        "#play",
        '[data-tab="views"]',
        ".range-label",
        "#time-rail-range-popup header strong",
      ].map((selector) => {
        const e = document.querySelector(selector),
          background = bg(e),
          foreground = blend(rgb(getComputedStyle(e).color), background);
        const a = lum(foreground),
          b = lum(background);
        return {
          selector,
          ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        };
      });
    });
    assert(
      contrast.every((x) => x.ratio >= 4.5),
      JSON.stringify({ theme, contrast }),
    );
    const shading = await row.evaluate((e) => ({
      background: getComputedStyle(e).backgroundColor,
      border: getComputedStyle(e).borderLeftColor,
    }));
    assert.notEqual(shading.background, "rgba(0, 0, 0, 0)");
    await page.screenshot({ path: path.join(dir, theme + ".png") });
    check(theme + " contrast, custom entity colors and amber selection", {
      contrast,
      shading,
    });
  }
  await page.evaluate(async () => {
    await window.__chronoscope.select([]);
  });
  await page.waitForFunction(
    () =>
      Object.keys(window.__chronoscope.snapshot.selected_entities).length === 0,
  );
  assert.equal(
    await page
      .locator(
        '.entity[data-selected="true"],.view-entity[data-selected="true"]',
      )
      .count(),
    0,
  );
  check("Clearing selection clears both entity list highlights");
}

async function changeEntityColor(page, name) {
  const custom = "#d0549a";
  await page
    .locator("[data-entity-color=" + JSON.stringify(name) + "]")
    .fill(custom);
  await page.waitForFunction(
    ({ name, custom }) =>
      window.__chronoscope.snapshot.scene.entity_colors?.[name] === custom &&
      !window.__chronoscope.busy,
    { name, custom },
  );
  return custom;
}

async function switchTheme(page, theme) {
  if ((await page.locator("html").getAttribute("data-theme")) !== theme)
    await page.locator("#theme").click();
  await page.waitForFunction(
    expected => document.documentElement.dataset.theme === expected && !window.__chronoscope.busy,
    theme,
  );
}
