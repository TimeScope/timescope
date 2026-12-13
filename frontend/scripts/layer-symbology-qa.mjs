import { expandRightPane } from "./workspace-qa-helpers.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";

await withLocalApp("layer-symbology", async ({ page, api, out, pass }) => {
  const names = ["Sensors A.csv", "Sensors B.csv"];
  const files = [
    [
      "Shared,2026-06-01T00:00:00Z,38.9,-77.05,coastal,2",
      "Shared,2026-06-01T01:00:00Z,38.91,-77.04,inland,6",
      "Shared,2026-06-01T02:00:00Z,38.92,-77.03,,",
      `Shared,2026-06-01T03:00:00Z,38.925,-77.025,${"é".repeat(5000)},`,
    ],
    ["Shared,2026-06-01T01:00:00Z,38.93,-77.02,coastal,6"],
  ];
  for (const [index, name] of names.entries()) {
    const file = path.join(out, name);
    fs.writeFileSync(file, ["entity,timestamp,latitude,longitude,habitat,reading", ...files[index]].join("\n"));
    const preview = await api("import_preview", { path: file });
    await api("import_commit", { import_id: preview.import_id, append: index > 0 });
  }
  await page.reload();
  await page.waitForFunction(() => window.__chronoscope?.snapshot?.count === 5 && !window.__chronoscope.busy);
  await page.evaluate(() => window.__chronoscope.ready);
  const layers = await page.evaluate(() => window.__chronoscope.snapshot.layers);
  assert.equal(layers.length, 2);
  const sources = [layers.find(layer => layer.count === 4).source, layers.find(layer => layer.count === 1).source];
  const imported = await api("query", { apply_filter: false, source: sources[0], limit: 4 });
  const ids = imported.events.sort((a, b) => a.time - b.time).map(event => event.id);
  const otherId = (await api("query", { apply_filter: false, source: sources[1], limit: 1 })).events[0].id;
  const styleFor = (id) => page.evaluate(id => {
    const v = window.__chronoscope.view;
    const point = v.points.find(point => point.id === id);
    const glyph = v.glyphById.get(id);
    return {
      symbol: point?.symbol ?? null,
      color: glyph?.color.toCssColorString() ?? null,
      billboard: !!glyph && !("pixelSize" in glyph),
    };
  }, id);
  const untouched = await styleFor(otherId);
  assert.notEqual(untouched.color, null, "The comparison layer must have a rendered marker");
  const openStyle = async (source = sources[0]) => {
    await page.getByRole("group", { name: source, exact: true })
      .getByRole("button", { name: "Layer options" }).click();
    await page.getByRole("menuitem", { name: "Open attribute table" }).waitFor();
    await page.getByRole("menuitem", { name: "Symbolize…" }).click();
    await page.getByRole("dialog", { name: "Symbolize layer" }).waitFor();
  };
  const apply = async () => {
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.locator("#symbolize-form").waitFor({ state: "detached" });
    await page.evaluate(() => window.__chronoscope.sceneIdle());
  };
  await expandRightPane(page);
  await page.locator('[data-tab="views"]').click();
  await page.locator("#display-points").uncheck();
  await page.waitForFunction(() => !window.__chronoscope.view.display.show_points);
  await openStyle();
  await page.selectOption("#symbolize-mode", "single");
  await page.locator('[aria-label="Symbol color"]').fill("#ca2859");
  await page.selectOption('[aria-label="Symbol shape"]', "diamond");
  await apply();
  assert.equal(await page.evaluate((id) => window.__chronoscope.view.glyphById.get(id).show, ids[0]), true);
  assert.deepEqual(await styleFor(ids[0]), { symbol: 0x03ca2859, color: "rgb(202,40,89)", billboard: true });
  assert.deepEqual(await styleFor(otherId), untouched);
  pass("A single symbol reveals previously hidden event markers and styles only the chosen source");

  const layerVisibility = page.getByRole("group", { name: sources[0], exact: true })
    .getByRole("checkbox");
  await layerVisibility.uncheck();
  await page.waitForFunction(() => window.__chronoscope.view.residentPlaybackReason() === "");
  await layerVisibility.check();
  await page.waitForFunction(() => window.__chronoscope.view.residentPlaybackReason() === "Layer symbology uses standard playback");
  pass("A hidden styled layer does not disable the smooth playback path for other layers");

  await openStyle();
  await page.selectOption("#symbolize-mode", "categories");
  await page.selectOption("#symbolize-field", "attribute:habitat");
  await page.locator('[aria-label="coastal color"]').fill("#258461");
  await page.selectOption('[aria-label="inland shape"]', "square");
  await apply();
  assert.equal((await styleFor(ids[0])).symbol, 0x01258461);
  assert.equal((await styleFor(ids[1])).symbol >>> 24, 2);
  assert.equal((await styleFor(ids[2])).symbol & 0xffffff, 0x707986);
  assert.equal((await styleFor(ids[3])).symbol & 0xffffff, 0x626f81);
  assert.deepEqual(await styleFor(otherId), untouched);
  await page.locator("#legend > .legend-toggle").click();
  assert.match(await page.locator(".layer-symbol-legend").innerText(), /coastal/);
  pass("Categorical styles use each event’s imported attribute, marker shape, and missing-value symbol");

  await openStyle();
  await page.selectOption("#symbolize-mode", "ramp");
  await page.selectOption("#symbolize-field", "attribute:reading");
  await page.locator("#symbolize-minimum").waitFor();
  assert.equal(await page.inputValue("#symbolize-minimum"), "2");
  assert.equal(await page.inputValue("#symbolize-maximum"), "6");
  await page.locator("#symbolize-minimum").fill("1000000.01");
  await page.locator("#symbolize-maximum").fill("1000000.02");
  assert.deepEqual(await page.locator("#symbolize-preview .symbol-ramp-range span").allTextContents(), [
    "1000000.01", "1000000.02",
  ]);
  await page.locator("#symbolize-minimum").fill("2");
  await page.locator("#symbolize-maximum").fill("6");
  await apply();
  const high = { symbol: 0x01fde725, color: "rgb(253,231,37)", billboard: false };
  for (const mode of ["map", "space-time", "globe"]) {
    await page.locator(`[data-view="${mode}"]`).click();
    await page.waitForFunction(mode => window.__chronoscope.view.mode === mode, mode);
    await page.evaluate(async () => {
      await window.__chronoscope.viewModeIdle();
      await window.__chronoscope.sceneIdle();
    });
    assert.deepEqual(await styleFor(ids[1]), high);
  }
  const snapshot = await api("snapshot", { compact: true });
  const fixed = snapshot.scene.layer_styles[sources[0]];
  await api("filter", { filter: { ...snapshot.filter, start: imported.events[1].time } });
  await page.evaluate(() => window.__chronoscope.refresh());
  assert.deepEqual(await styleFor(ids[1]), high);
  assert.deepEqual((await api("snapshot", { compact: true })).scene.layer_styles[sources[0]], fixed);
  pass("The numeric ramp holds its domain across Map, Time, Globe, and time changes");

  const file = path.join(out, "layer-styles.timescope");
  const scene = await page.evaluate(() => window.__chronoscope.captureScene());
  await api("save", { path: file, scene });
  await api("open", { path: file });
  await page.reload();
  await page.waitForFunction(() => window.__chronoscope?.snapshot?.count === 5 && !window.__chronoscope.busy);
  await page.evaluate(() => window.__chronoscope.ready);
  assert.deepEqual((await api("snapshot", { compact: true })).scene.layer_styles[sources[0]], fixed);
  assert.deepEqual(await styleFor(ids[1]), high);
  await openStyle();
  await page.selectOption("#symbolize-mode", "default");
  await apply();
  assert.equal((await styleFor(ids[1])).symbol, null);
  pass("Save and reopen retains layer styling; workspace default restores entity symbols");

  const retired = {
    mode: "categories", field: "attribute:retired",
    classes: { former: {color: "#a12839", shape: "diamond"} },
    other: {color: "#616467", shape: "square"},
  };
  await api("view_set", {layer_styles: {[sources[0]]: retired}});
  await page.evaluate(() => window.__chronoscope.refresh());
  await openStyle();
  await page.locator("#symbolize-field").waitFor();
  assert.equal(await page.locator("#symbolize-field").inputValue(), "attribute:retired");
  await page.locator('[aria-label="former color"]').waitFor();
  await apply();
  assert.deepEqual((await api("snapshot", {compact: true})).scene.layer_styles[sources[0]], retired);
  await openStyle();
  await page.selectOption("#symbolize-mode", "default");
  await apply();
  pass("Reapplying a saved style preserves a field that no longer appears in the layer");

  const legacy = {title: "Temperature", unit: "°C", minimum: 0, maximum: 100, latest_per_entity: false};
  const legacyScene = (await api("snapshot", {compact: true})).scene;
  await api("view_set", {measurement: legacy});
  await page.evaluate(() => window.__chronoscope.refresh());
  const legacyLegend = page.locator(".measurement-legend");
  await legacyLegend.waitFor({state: "visible"});
  const otherVisibility = page.getByRole("group", {name: sources[1], exact: true}).getByRole("checkbox");
  await otherVisibility.uncheck();
  await openStyle();
  await page.selectOption("#symbolize-mode", "single");
  await apply();
  await legacyLegend.waitFor({state: "hidden"});
  const legendToggle = page.locator("#legend > .legend-toggle");
  if (await legendToggle.getAttribute("aria-expanded") === "false") await legendToggle.click();
  await page.getByRole("button", {name: "Saved color scale…"}).waitFor();
  await otherVisibility.check();
  await legacyLegend.waitFor({state: "visible"});
  assert.match(await legacyLegend.innerText(), /Layers using workspace colors/);
  assert.deepEqual((await api("snapshot", {compact: true})).scene.measurement, legacy);
  await api("scene_sync", {scene: {...legacyScene, measurement: null}});
  await page.evaluate(() => window.__chronoscope.refresh());
  pass("The old measurement legend labels only unstyled layers and retains its saved settings");

  // These two cases control the browser bridge's HTTP delivery order.
  if (await page.evaluate(() => "__TAURI_INTERNALS__" in window)) return;
  const routePattern = "**/api/invoke";
  async function holdRequest(matches) {
    let capture, release;
    const captured = new Promise(resolve => { capture = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    const handler = async route => {
      if (matches(route.request().postDataJSON())) {
        capture();
        await waiting;
      }
      await route.fallback();
    };
    await page.route(routePattern, handler);
    return {
      captured, release,
      finish: () => page.unroute(routePattern, handler),
    };
  }
  const fieldsRequest = ({command, args}) =>
    command === "attribute_table" && args.source === sources[0] && args.limit === 1;
  const delayedFields = await holdRequest(fieldsRequest);
  try {
    await openStyle();
    await page.selectOption("#symbolize-mode", "categories");
    await delayedFields.captured;
    await page.getByRole("button", {name: "Cancel", exact: true}).click();
    await openStyle(sources[1]);
    await page.selectOption("#symbolize-mode", "single");
    await page.getByRole("dialog").locator('[aria-label="Symbol color"]').fill("#123456");
    const finished = page.waitForResponse(response =>
      response.url().endsWith("/api/invoke") && fieldsRequest(response.request().postDataJSON()));
    delayedFields.release();
    await finished;
    assert.equal(await page.getByRole("dialog").locator(".description").first().textContent(), sources[1]);
    assert.equal(await page.getByRole("dialog").locator('[aria-label="Symbol color"]').inputValue(), "#123456");
    await page.getByRole("button", {name: "Cancel", exact: true}).click();
  } finally {
    delayedFields.release();
    await delayedFields.finish();
  }
  pass("A canceled field lookup cannot replace another layer’s open draft");

  const delayedApply = await holdRequest(({command, args}) =>
    command === "scene_sync" && !!args.scene.layer_styles?.[sources[0]]);
  const otherStyle = {mode: "single", symbol: {color: "#abcdef", shape: "square"}};
  try {
    await openStyle();
    await page.selectOption("#symbolize-mode", "single");
    await page.locator('[aria-label="Symbol color"]').fill("#da419a");
    const applyButton = page.getByRole("button", {name: "Apply", exact: true});
    await applyButton.click();
    await delayedApply.captured;
    assert.equal(await applyButton.isDisabled(), true);
    assert.equal(await page.locator("#symbolize-mode").isDisabled(), true);
    const current = await api("snapshot", {compact: true});
    await api("scene_sync", {scene: {...current.scene, layer_styles: {[sources[1]]: otherStyle}}});
    delayedApply.release();
    await page.locator("#symbolize-form [role=alert]").filter({hasText: "apply again"}).waitFor();
    const conflicted = (await api("snapshot", {compact: true})).scene.layer_styles;
    assert.deepEqual(conflicted, {[sources[1]]: otherStyle});
    assert.equal(await page.locator('[aria-label="Symbol color"]').inputValue(), "#da419a");
  } finally {
    delayedApply.release();
    await delayedApply.finish();
  }
  await apply();
  const combined = (await api("snapshot", {compact: true})).scene.layer_styles;
  assert.deepEqual(combined[sources[1]], otherStyle);
  assert.equal(combined[sources[0]].symbol.color, "#da419a");
  pass("A concurrent layer edit is preserved and the original draft can be retried");
});
