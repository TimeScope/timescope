import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";

await withLocalApp("hex-density", async ({ page, api, out, pass }) => {
  const csv = path.join(out, "density.csv");
  const cohort = 900;
  const count = cohort * 2;
  fs.writeFileSync(
    csv,
    "entity,timestamp,latitude,longitude,label\n" +
      Array.from(
        { length: count },
        (_, i) =>
          `Event,2026-10-15T10:00:0${Math.floor(i / cohort)}Z,${43.24 + ((i % cohort) % 30) * 0.003},${-79.98 + Math.floor((i % cohort) / 30) * 0.003},Event ${i}`,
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

  const exactPick = await page.waitForFunction(() => {
    const view = window.__chronoscope.view;
    const rect = view.viewer.canvas.getBoundingClientRect();
    view.viewer.render();
    for (const hit of view.displayLayer.hits) {
      if (
        hit.bin.count < 2 ||
        document.elementFromPoint(hit.x + rect.left, hit.y + rect.top) !==
          view.viewer.canvas
      )
        continue;
      const picked = view.pickId(hit.x, hit.y);
      if (picked?.bin?.cell.hex_id === hit.bin.cell.hex_id) {
        window.hexPrimitive = view.displayLayer.hexDensity.primitive;
        return { x: hit.x + rect.left, y: hit.y + rect.top, bin: hit.bin };
      }
    }
    return false;
  });
  const { x, y, bin } = await exactPick.jsonValue();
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

  await page.locator("#time-rail-range").click();
  await page.locator("#rail-exact-start").fill("2026-10-15T10:00:00Z");
  await page.locator("#rail-exact-end").fill("2026-10-15T10:00:00Z");
  await page.locator("#rail-exact-apply").click();
  await page.waitForFunction(
    (n) => window.__chronoscope.view.displayLayer.packet.count === n,
    cohort,
  );
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  const filtered = await page.evaluate(
    ({ x, y, id }) => {
      const view = window.__chronoscope.view;
      const rect = view.viewer.canvas.getBoundingClientRect();
      view.viewer.render();
      const picked = view.pickId(x - rect.left, y - rect.top)?.bin;
      if (
        view.displayLayer.hexDensity.primitive !== window.hexPrimitive ||
        picked?.cell.hex_id !== id
      )
        return null;
      return picked;
    },
    { x, y, id: bin.cell.hex_id },
  );
  assert(
    filtered,
    "A time-filter change with the same cells retains geometry and picking",
  );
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
});
