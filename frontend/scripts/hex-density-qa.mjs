import { expandRightPane, waitForPick } from "./workspace-qa-helpers.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";

await withLocalApp("hex-density", async ({ page, api, out, pass }) => {
  const csv = path.join(out, "density.csv");
  const cohort = 900;
  const hotspot = 450;
  const firstCount = cohort + 1;
  const secondCount = cohort + hotspot;
  const count = firstCount + secondCount;
  fs.writeFileSync(
    csv,
    "entity,timestamp,latitude,longitude,label\n" +
      Array.from(
        { length: cohort * 2 },
        (_, i) =>
          `Event,2026-10-15T10:00:0${Math.floor(i / cohort)}Z,${43.24 + ((i % cohort) % 30) * 0.003},${-79.98 + Math.floor((i % cohort) / 30) * 0.003},Event ${i}`,
      ).join("\n") +
      "\nEvent,2026-10-15T10:00:00Z,43.35,-79.87,Quiet hotspot\n" +
      Array.from({ length: hotspot }, (_, i) =>
        `Event,2026-10-15T10:00:01Z,43.35,-79.87,Busy hotspot ${i}`,
      ).join("\n"),
  );
  const preview = await api("import_preview", { path: csv });
  await api("import_commit", { import_id: preview.import_id });
  await api("view_set", {
    mode: "map",
    display: {
      mode: "density",
      spatial_culling: false,
      show_points: false,
      show_tracks: false,
      show_trails: false,
    },
  });
  await page.reload();
  const display = (shape) =>
    page.waitForFunction((shape) => {
      const c = window.__chronoscope;
      const layer = c?.view.displayLayer;
      const bin = layer?.packet?.bins[0];
      if (!bin || c.busy || layer.updating || layer.diagnostics.error)
        return false;
      return shape === "hexagon"
        ? !!bin.cell.hex_id && layer.hasHexDensity
        : !bin.cell.hex_id;
    }, shape);

  await display("square");
  await expandRightPane(page);
  await page.locator('[data-tab="views"]').click();
  const control = page.getByLabel("Cell shape");
  assert.equal(await control.inputValue(), "square");
  await control.selectOption("hexagon");
  await display("hexagon");
  assert.equal((await api("snapshot")).scene.display.density_shape, "hexagon");
  const packet = await page.evaluate(
    () => window.__chronoscope.view.displayLayer.packet,
  );
  assert.equal(packet.count, count);
  assert.equal(
    packet.bins.reduce((sum, bin) => sum + bin.count, 0),
    count,
  );
  assert(packet.bins.length > 1);
  assert(
    packet.bins.every(
      (bin) =>
        bin.boundary.length >= 6 && /^[\da-f]{15}$/.test(bin.cell.hex_id),
    ),
  );
  pass(
    "2D Map defaults to Square and switches to real H3 boundaries without changing event totals",
  );

  const { x, y, bin } = await waitForPick(page, async () => {
    const view = window.__chronoscope.view;
    const rect = view.viewer.canvas.getBoundingClientRect();
    view.viewer.render();
    for (const hit of view.displayLayer.hits) {
      if (
        hit.bin.count < 2 || hit.bin.count >= 450 ||
        document.elementFromPoint(hit.x + rect.left, hit.y + rect.top) !==
          view.viewer.canvas
      )
        continue;
      const picked = await view.pickId(hit.x, hit.y);
      if (picked?.bin?.cell.hex_id === hit.bin.cell.hex_id) {
        window.hexPrimitive = view.displayLayer.hexDensity.primitive;
        return { x: hit.x + rect.left, y: hit.y + rect.top, bin: hit.bin };
      }
    }
    return false;
  });
  await page.screenshot({ path: path.join(out, "hex-density.png") });
  await page.mouse.click(x, y);
  await page.waitForSelector("#cell-select");
  const exact = await api("attribute_table", {
    display_cell: bin.cell,
    apply_filter: true,
    limit: 1000,
  });
  assert.equal(exact.count, bin.count);
  await page.click("#cell-select");
  await page.waitForFunction(
    (n) => window.__chronoscope.snapshot.selected_count === n,
    exact.count,
  );
  const selected = (await api("snapshot")).selected;
  assert.deepEqual(
    selected.sort(),
    exact.events.map((event) => event.id).sort(),
  );
  await page.waitForFunction(
    (id) =>
      window.__chronoscope.view.displayLayer.packet.bins.some(
        (b) => b.cell.hex_id === id && b.selected_count === b.count,
      ),
    bin.cell.hex_id,
  );
  pass(
    "Clicking a hex selects exactly the IDs in its member table and colors the selected bin",
  );

  assert.equal(
    await page.evaluate((id) => {
      const layer = window.__chronoscope.view.displayLayer;
      const { primitive, picks } = layer.hexDensity;
      const color = primitive.getGeometryInstanceAttributes(
        picks.get(id),
      ).color;
      return (
        primitive === window.hexPrimitive &&
        color[0] === 255 &&
        color[1] === 220 &&
        color[2] === 80
      );
    }, bin.cell.hex_id),
    true,
    "A selection recolors the existing Cesium polygon",
  );

  async function setTimeWindow(second, expectedCount) {
    await page.locator("#time-rail-range").press("Enter");
    const timestamp = `2026-10-15T10:00:0${Number(second)}Z`;
    await page.locator("#rail-exact-start").fill(timestamp);
    await page.locator("#rail-exact-end").fill(timestamp);
    await page.locator("#rail-exact-apply").click();
    await page.locator("#rail-exact-start").waitFor({ state: "hidden" });
    await page.waitForFunction((n) => {
      const layer = window.__chronoscope.view.displayLayer;
      return layer.packet?.count === n && !layer.updating;
    }, expectedCount);
    await page.evaluate(() => window.__chronoscope.sceneIdle());
  }
  await setTimeWindow(false, firstCount);
  // Some cells have a member's selection ring exactly over their center.
  // Check all hidden members even when the first eligible cell varies.
  assert.equal(
    await page.evaluate(() => window.__chronoscope.view.selections.length),
    0,
    "Hidden points must leave the highlighted cell pickable",
  );
  const { bin: filtered } = await waitForPick(page, async ({ x, y }) => {
    const view = window.__chronoscope.view;
    const rect = view.viewer.canvas.getBoundingClientRect();
    view.viewer.render();
    const hit = await view.pickId(x - rect.left, y - rect.top);
    if (view.displayLayer.hexDensity.primitive !== window.hexPrimitive)
      throw Error("A time-filter change rebuilt the hex geometry");
    return hit && { bin: hit.bin };
  }, { x, y });
  assert.equal(filtered?.cell.hex_id, bin.cell.hex_id);
  assert.equal(filtered.count, bin.count / 2);
  assert.equal(
    (
      await api("attribute_table", {
        display_cell: filtered.cell,
        apply_filter: true,
        limit: 1000,
      })
    ).count,
    filtered.count,
  );
  pass(
    "Time rail retains the geometry and picks the current filtered cell membership",
  );

  await page.getByRole("button", { name: "Globe", exact: true }).click();
  await display("square");
  assert.equal(await control.count(), 0);
  assert.equal((await api("snapshot")).scene.display.density_shape, "hexagon");
  await page.getByRole("button", { name: "Map", exact: true }).click();
  await display("hexagon");
  pass("Globe keeps square cells while 2D Map remembers Hexagon");
  await page.reload();
  await display("hexagon");
  await page.locator('[data-tab="views"]').click();
  assert.equal(await control.inputValue(), "hexagon");
  await control.selectOption("square");
  await display("square");
  assert.equal((await api("snapshot")).scene.display.density_shape, "square");
  pass("The preference survives reload and can switch back to Square");

  await api("select", { ids: [] });
  await page.reload();
  await display("square");
  await page.locator('[data-tab="views"]').click();
  await page.evaluate(() => {
    const layer = window.__chronoscope.view.displayLayer;
    const addAtlas = layer.addAtlas;
    layer.addAtlas = function (canvas, bounds, ...args) {
      window.densityAtlas = { canvas, bounds };
      return addAtlas.call(this, canvas, bounds, ...args);
    };
  });
  const lock = page.getByRole("checkbox", { name: "Lock scale" });
  const scale = page.getByRole("complementary", { name: "Events per cell" });
  const ticks = scale.locator(".density-legend-ticks span");
  async function readCell(shape, identity) {
    await page.evaluate(() => window.__chronoscope.sceneIdle());
    if (shape === "hexagon")
      await page.waitForFunction(() =>
        window.__chronoscope.view.displayLayer.hexDensity?.primitive.ready,
      );
    return page.evaluate(({ shape, identity }) => {
      const layer = window.__chronoscope.view.displayLayer;
      const bins = layer.packet.bins;
      const id = bin => bin.cell.hex_id ?? `${bin.cell.x}/${bin.cell.y}`;
      const bin = identity
        ? bins.find(bin => id(bin) === identity)
        : bins.find(bin => bin.count > 1 && bin.count < layer.visibleDensityMaximum);
      let color;
      if (shape === "hexagon") {
        const { primitive, picks } = layer.hexDensity;
        color = [...primitive.getGeometryInstanceAttributes(picks.get(id(bin))).color];
      } else {
        const { canvas, bounds } = window.densityAtlas;
        const x = ((bin.bounds[0] + bin.bounds[2]) / 2 - bounds[0]) / (bounds[2] - bounds[0]);
        const y = (bounds[3] - (bin.bounds[1] + bin.bounds[3]) / 2) / (bounds[3] - bounds[1]);
        color = [...canvas.getContext("2d").getImageData(
          Math.floor(x * canvas.width), Math.floor(y * canvas.height), 1, 1,
        ).data];
      }
      return { color, count: bin.count, cell: bin.cell, identity: id(bin) };
    }, { shape, identity });
  }
  for (const shape of ["square", "hexagon"]) {
    await control.selectOption(shape);
    await page.evaluate(() => window.__chronoscope.displayIdle());
    await display(shape);
    await setTimeWindow(true, secondCount);
    await setTimeWindow(false, firstCount);
    assert.equal(await lock.isChecked(), false);
    const initial = await readCell(shape);
    assert(initial.color[3] > 0);
    const maximum = Number(await ticks.last().innerText());
    assert(maximum > initial.count && maximum < hotspot);
    await lock.check();
    await page.waitForFunction((n) =>
      window.__chronoscope.snapshot.scene.display.density_maximum?.fixed === n,
    maximum);
    await setTimeWindow(true, secondCount);
    assert.equal(await ticks.last().innerText(), `${maximum}+`);
    const current = await readCell(shape, initial.identity);
    assert.equal(current.count, initial.count);
    assert.deepEqual(current.color, initial.color);
    assert.equal((await api("attribute_table", {
      display_cell: current.cell, apply_filter: true, limit: 1000,
    })).count, current.count);
    await lock.uncheck();
    await page.waitForFunction(() =>
      window.__chronoscope.snapshot.scene.display.density_maximum === "auto" &&
      !window.__chronoscope.view.displayLayer.updating &&
      window.__chronoscope.view.displayLayer.visibleDensityMaximum === 450,
    );
    assert.equal(await ticks.last().innerText(), String(hotspot));
    assert.notDeepEqual((await readCell(shape, initial.identity)).color, initial.color);
    pass(`Lock scale preserves ${shape} cell colors and exact membership across the time filter`);
  }

  // A workspace written before density had its own maximum reads the
  // original fixed heat_max. Toggling Density must leave that value intact.
  await api("view_set", {
    display: { heat_max: 123, density_maximum: null },
  });
  await page.reload();
  await display("hexagon");
  await page.locator('[data-tab="views"]').click();
  assert.equal(await lock.isChecked(), true);
  assert.equal(await ticks.last().innerText(), "123+");
  await lock.uncheck();
  await page.waitForFunction(() =>
    window.__chronoscope.snapshot.scene.display.density_maximum === "auto",
  );
  await lock.check();
  await page.waitForFunction(() =>
    window.__chronoscope.snapshot.scene.display.density_maximum?.fixed === 450,
  );
  await page.reload();
  await display("hexagon");
  await page.locator('[data-tab="views"]').click();
  assert.equal(await lock.isChecked(), true);
  assert.equal(await ticks.last().innerText(), "450+");
  assert.equal((await api("snapshot")).scene.display.heat_max, 123);
  await page.getByRole("button", { name: "Globe", exact: true }).click();
  await display("square");
  assert.equal(await scale.count(), 0);
  pass("The saved 2D density lock is independent of the legacy heat maximum");
});
