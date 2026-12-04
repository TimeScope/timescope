import { revealDemo } from "./demo-picker.mjs";
import { withLocalApp } from "./local-browser.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

await withLocalApp("space-demos", async ({ page, api, out, pass }) => {
  page.setDefaultTimeout(90000);
  const catalog = (await api("demo_catalog")).demos;
  assert(catalog.some((demo) => demo.id === "starlink-orbits"));
  for (const [id, count] of [["starlink-orbits", 46208]]) {
    for (let index = 0; index < 2; index++) {
      if (index === 0) {
        await page.locator("#help").click();
        await page.locator("#demo-datasets").click();
        await revealDemo(page, id);
        assert.equal(await page.locator('[data-demo-id="rocket-altitude"]').count(), 0);
        const hero = page.locator(`[data-demo-preview="${id}"]`);
        assert.equal(await hero.count(), 1);
        await hero.locator("img").evaluate(async image => {
          await image.decode();
          if (image.naturalWidth !== 480 || image.naturalHeight !== 300)
            throw Error("Missing demo thumbnail");
        });
        const previousWorkspace = await page.evaluate(() => window.__chronoscope.snapshot.workspace_id);
        await hero.click();
        await page.waitForFunction(
          previous => window.__chronoscope.snapshot.workspace_id !== previous && !window.__chronoscope.busy,
          previousWorkspace,
          { polling: 100 },
        );
      } else {
        const expand = page.getByRole("button", { name: "Expand right pane", exact: true });
        if (await expand.isVisible()) await expand.click();
        await page.locator('[data-views-action="saved"]').click();
        await page.getByRole("button", { name: "Six hours · Time Height", exact: true }).click();
      }
      await page.waitForFunction(
        ({ time, points }) => {
          const c = window.__chronoscope;
          const d = c.view.diagnostics();
          return !c.busy && d.globeTime === time &&
            d.pointCount === Math.min(points, c.view.resourceLimits.maxPoints);
        },
        { time: index === 1, points: index === 0 ? 11648 : count },
        { polling: 100 },
      );
      await page.evaluate(() => window.__chronoscope.sceneIdle());
      const status = await page.evaluate(() =>
        window.__chronoscope.liveViewRequest("view_status"),
      );
      assert.equal(status.diagnostics.renderErrorCount, 0);
      const snapshot = await api("snapshot", {
        compact: false,
        include_statistics: false,
      });
      assert.equal(snapshot.count, count);
      assert.equal(snapshot.visible, index === 0 ? 11648 : count);
      assert.equal(snapshot.scene.display.point_scale, 1.2);
      assert.equal(snapshot.scene.display.track_opacity, 0.8);
      if (index === 0) {
        const exported = await api("export", {
          path: path.join(out, `${id}.csv`),
        });
        const credit = JSON.parse(
          fs.readFileSync(exported.attribution, "utf8"),
        );
        assert(credit[0].license.includes("CC BY"));
      }
      assert.equal(Object.keys(snapshot.entities).length, 128);
      assert.equal(status.diagnostics.globeAltitude, index === 0);
      assert.equal(status.diagnostics.globeTime, index === 1);
      assert.equal(status.diagnostics.stemSegments, 0);
      assert(status.diagnostics.trailOutputEdges > 0);
      assert.equal(
        status.diagnostics.altitude.known,
        status.diagnostics.pointCount,
      );
      await page.screenshot({ path: path.join(out, `${id}-${index}.png`) });
      pass(
        `${id}: ${index === 0 ? "Altitude hero" : "saved Time Height view"} opens with the expected scene and source data`,
      );
    }
  }
  const before = await api("snapshot", { compact: true });
  await assert.rejects(api("demo_open", { id: "rocket-altitude" }));
  assert.equal((await api("snapshot", { compact: true })).count, before.count);
  pass(
    "Retired rocket demo is absent from picker/API and cannot replace the workspace",
  );
});
