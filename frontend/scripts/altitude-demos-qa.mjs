import { revealDemo } from "./demo-picker.mjs";
import { withLocalApp } from "./local-browser.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

await withLocalApp("altitude-demos", async (app) => {
  const { page, api } = app;
  page.setDefaultTimeout(90000);
  const catalog = (await api("demo_catalog")).demos;
  assert(!catalog.some((demo) => demo.id === "rocket-altitude"));

  async function openHero(id, count) {
    const demo = catalog.find((entry) => entry.id === id);
    assert(demo, id);
    assert.equal(demo.previews.length, 1);
    await page.locator("#help").click();
    await page.locator("#demo-datasets").click();
    const hero = await revealDemo(page, id);
    assert.equal(await hero.count(), 1);
    await hero.locator("img").evaluate(async (image) => {
      await image.decode();
      if (image.naturalWidth !== 480 || image.naturalHeight !== 300) throw Error("Missing demo thumbnail");
    });
    const previous = await page.evaluate(() => window.__chronoscope.snapshot.workspace_id);
    await hero.click();
    await page.waitForFunction(
      ({ previous, count }) => {
        const c = window.__chronoscope;
        return !c.busy && c.snapshot.workspace_id !== previous && c.snapshot.count === count;
      },
      { previous, count },
      { polling: 100 },
    );
    await page.evaluate(() => window.__chronoscope.sceneIdle());
    return demo;
  }

  const flights = await openHero("flight-altitude", 11018);
  assert.match(flights.name, /week.*6 Philippine airports/);
  await checkFlights(app);
  await openHero("starlink-orbits", 46208);
  await checkOrbits(app);
});

async function checkScene({ page, api }, { count, entities, time }) {
  const snapshot = await api("snapshot", {
    compact: false,
    include_statistics: false,
  });
  assert.equal(snapshot.count, count);
  assert.equal(snapshot.scene.display.point_scale, 1.2);
  assert.equal(snapshot.scene.display.track_opacity, 0.8);
  assert.equal(Object.keys(snapshot.entities).length, entities);
  const { diagnostics } = await page.evaluate(() => window.__chronoscope.liveViewRequest("view_status"));
  assert.equal(diagnostics.renderErrorCount, 0);
  assert.equal(diagnostics.globeTime, time);
  assert.equal(diagnostics.globeAltitude, !time);
  return { snapshot, diagnostics };
}

async function checkFlights({ page, api, out, root, pass }) {
  const { snapshot: week, diagnostics } = await checkScene(
    { page, api },
    { count: 11018, entities: 175, time: true },
  );
  assert.equal(week.layers.length, 1);
  pass("Multi-file Philippine flight demo displays one layer");
  assert.equal(diagnostics.pointCount, 11018);
  assert.deepEqual(week.time_bounds, [1772323644, 1772927900]);
  assert.equal(week.filter.start, null);
  assert.equal(week.filter.end, null);
  await page.screenshot({ path: path.join(out, "full-week.png") });
  pass("The Time Height hero opens the complete seven-day, 175-flight dataset");

  await page.evaluate(async () => {
    const c = window.__chronoscope;
    const restored = await c.call("restore_view", { index: 3 });
    await c.restoreScene(restored.scene);
  });
  await page.waitForFunction(
    () =>
      !window.__chronoscope.busy &&
      window.__chronoscope.snapshot.filter.start === 1772323644 &&
      window.__chronoscope.snapshot.filter.end === 1772410044,
  );
  await page.locator("#time-rail-playback").click();
  await page.locator("#playback-increment").click();
  await page
    .getByRole("menu", { name: "Playback increment", exact: true })
    .getByRole("menuitemradio", { name: "Day", exact: true })
    .click();
  await page.locator("#scene").click();
  await page.locator("#play").click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.filter.start > 1772410044);
  await page.locator("#play").click();
  await page.waitForFunction(() => !window.__chronoscope.busy);
  const snapshot = await api("snapshot", { compact: false });
  assert.equal(snapshot.count, 11018);
  assert(snapshot.visible > 0 && snapshot.visible < snapshot.count);
  assert(snapshot.filter.start > 1772410044);
  assert(Math.abs(snapshot.filter.end - snapshot.filter.start - 86400) <= 2, JSON.stringify(snapshot.filter));
  await page.screenshot({ path: path.join(out, "moving-day-window.png") });
  fs.writeFileSync(
    path.join(out, "playback.json"),
    JSON.stringify(
      {
        count: snapshot.count,
        visible: snapshot.visible,
        filter: snapshot.filter,
      },
      null,
      2,
    ) + "\n",
  );
  pass("Day playback crosses UTC dates, retains a 24-hour window and continues showing flights");

  const exported = await api("export", { path: path.join(out, "flights.csv") });
  const credit = JSON.parse(fs.readFileSync(exported.attribution, "utf8"));
  assert.equal(credit[0].license, "CC BY 4.0");
  assert.match(credit[0].creator, /Bañados/);
  const bundled = [
    "samples/flights-philippines-week-2026.chronoscope",
    "samples/public/flights-philippines-week-2026.csv.attribution.json",
    "frontend/public/demos/flight-altitude-time.jpg",
  ].reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
  assert(bundled < 5_000_000);
  pass(`Flight workspace, credit and hero remain compact (${bundled} bytes)`);
}

async function checkOrbits({ page, api, out, pass }) {
  const id = "starlink-orbits";
  const count = 46208;
  for (const [index, points] of [11648, count].entries()) {
    const time = index === 1;
    if (time) {
      const expand = page.getByRole("button", {
        name: "Expand right pane",
        exact: true,
      });
      if (await expand.isVisible()) await expand.click();
      await page.locator('[data-views-action="saved"]').click();
      await page.getByRole("button", { name: "Six hours · Time Height", exact: true }).click();
    }
    await page.waitForFunction(
      ({ time, points }) => {
        const c = window.__chronoscope;
        const d = c.view.diagnostics();
        return (
          !c.busy &&
          d.globeTime === time &&
          d.pointCount === Math.min(points, c.view.resourceLimits.maxPoints)
        );
      },
      { time, points },
      { polling: 100 },
    );
    await page.evaluate(() => window.__chronoscope.sceneIdle());
    const { snapshot, diagnostics } = await checkScene({ page, api }, { count, entities: 128, time });
    assert.equal(snapshot.visible, points);
    if (index === 0) {
      const exported = await api("export", {
        path: path.join(out, `${id}.csv`),
      });
      const credit = JSON.parse(fs.readFileSync(exported.attribution, "utf8"));
      assert(credit[0].license.includes("CC BY"));
    }
    assert.equal(diagnostics.stemSegments, 0);
    assert(diagnostics.trailOutputEdges > 0);
    assert.equal(diagnostics.altitude.known, diagnostics.pointCount);
    await page.screenshot({ path: path.join(out, `${id}-${index}.png`) });
    pass(
      `${id}: ${index === 0 ? "Altitude hero" : "saved Time Height view"} opens with the expected scene and source data`,
    );
  }
  const before = await api("snapshot", { compact: true });
  await assert.rejects(api("demo_open", { id: "rocket-altitude" }));
  assert.equal((await api("snapshot", { compact: true })).count, before.count);
  pass("Retired rocket demo is absent from picker/API and cannot replace the workspace");
}
