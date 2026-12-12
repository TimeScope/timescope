import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";
await withLocalApp(
  "view-sync",
  async ({ page, api, out, pass }) => {
    const mode = async (name) => {
      await page.locator(`[data-view="${name}"]`).click();
      await page.evaluate(() => window.__chronoscope.viewModeIdle());
      const renderedFrames = await page.evaluate(() => {
        const v = window.__chronoscope.view;
        const count = v.diagnostics().performance.renderedFrames;
        v.scene.requestRender();
        return count;
      });
      // Await presentation of the restored camera instead of assuming the
      // software renderer has completed a frame within a fixed 100 ms.
      await page.waitForFunction(
        ({ name, renderedFrames }) => {
          const v = window.__chronoscope.view;
          return (
            v.mode === name &&
            v.scene.frameState.mode === v.scene.mode &&
            v.diagnostics().performance.renderedFrames > renderedFrames
          );
        },
        { name, renderedFrames },
        { polling: 100 },
      );
    };
    await checkRadius(page, pass, mode);
    await checkViewSync({ page, api, out, pass }, mode);
    await checkGlobeFraming({ page, api, out, pass });
  },
  { demo: true },
);

async function checkViewSync({ page, api, out, pass }, mode) {
  async function syncViews() {
    await page.locator("#sync-views").click();
    await page.waitForFunction(() => !document.querySelector("#sync-views").disabled);
  }
  const state = () =>
    page.evaluate(() => {
      const c = window.__chronoscope,
        v = c.view;
      return {
        mode: v.mode,
        frame: v.navigationFrame(),
        camera: v.captureCamera(),
        filter: c.snapshot.filter,
        selection: c.snapshot.selected,
        count: c.snapshot.count,
      };
    });
  const near = (a, b, epsilon, label) => assert(Math.abs(a - b) < epsilon, `${label}: ${a} vs ${b}`);
  const sameCamera = (a, b) => {
    for (const key of ["position", "direction", "up"])
      a.cesium_camera[key].forEach((v, i) => {
        // Cesium recalculates orthographic camera altitude during morphs; it does
        // not affect the flat projection. Check XY, heading and frustum exactly.
        if (key === "position" && i === 2 && a.cesium_camera.frustum_width !== undefined) return;
        near(v, b.cesium_camera[key][i], key === "position" ? 1e-6 : 1e-10, key);
      });
    if (a.cesium_camera.frustum_width !== undefined)
      near(a.cesium_camera.frustum_width, b.cesium_camera.frustum_width, 1e-5, "frustum width");
  };
  const heading = (a, b) => near(((a - b + 540) % 360) - 180, 0, 0.05, "heading");
  const sameFrame = (source, target, flat) => {
    near(source.center[0], target.center[0], 0.003, "longitude");
    near(source.center[1], target.center[1], 0.003, "latitude");
    assert(target.ground_width > 0 && Number.isFinite(target.ground_width));
    heading(source.heading, target.heading);
    near(flat ? 0 : source.tilt, target.tilt, 0.1, "tilt");
  };
  const coversFootprint = async (source) => {
    const result = await page.evaluate((footprint) => {
      const v = window.__chronoscope.view,
        C = v.camera.position.constructor;
      return {
        width: v.viewer.canvas.clientWidth,
        height: v.viewer.canvas.clientHeight,
        points: footprint.map((p) => v.project(C.fromDegrees(...p)) ?? null),
      };
    }, source.footprint);
    for (const p of result.points)
      assert(
        p && p.x >= -4 && p.y >= -4 && p.x <= result.width + 4 && p.y <= result.height + 4,
        JSON.stringify(result),
      );
  };
  assert(await page.locator("#box-select").evaluate((e) => e.nextElementSibling.id === "sync-views"));
  for (const sourceMode of ["space-time", "globe", "map"]) {
    await mode(sourceMode);
    await page.evaluate(
      (m) => window.__chronoscope.view.lookAtGeographic([-122.41, 37.78, 0], 18000, 47, m === "map" ? 0 : 35),
      sourceMode,
    );
    await page.waitForTimeout(250);
    const before = await state();
    await syncViews();
    sameCamera((await state()).camera, before.camera);
    for (const target of ["space-time", "map", "globe"].filter((m) => m !== sourceMode)) {
      await mode(target);
      const after = await state();
      sameFrame(before.frame, after.frame, target === "map");
      await coversFootprint(before.frame);
      assert.deepEqual(after.filter, before.filter);
      assert.deepEqual(after.selection, before.selection);
      assert.equal(after.count, before.count);
    }
    await mode(sourceMode);
    sameCamera((await state()).camera, before.camera);
    pass(
      `${sourceMode} → other views: centre, visible bounds, heading, tilt/flatness; unchanged data/filter/selection`,
    );
  }
  await page.evaluate(() => {
    const v = window.__chronoscope.view;
    v.panPixels(100, 30);
    v.setBearing(112);
  });
  await page.waitForTimeout(250);
  const independent = await state();
  await mode("globe");
  await mode("map");
  sameCamera((await state()).camera, independent.camera);
  pass("independent adjustments survive switches without resync");
  await syncViews();
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    await c.call("scene_sync", { scene: c.captureScene() });
  });
  const saved = path.join(out, "synced.chronoscope");
  await api("save", { path: saved });
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    const r = await c.call("demo_open", { id: "hurricanes" });
    await c.restoreScene(r.scene);
  });
  await page.evaluate(async (file) => {
    const c = window.__chronoscope;
    const r = await c.call("open", { path: file });
    await c.restoreScene(r.scene);
  }, saved);
  await mode("space-time");
  sameFrame(independent.frame, (await state()).frame, false);
  await coversFootprint(independent.frame);
  await mode("globe");
  sameFrame(independent.frame, (await state()).frame, false);
  await coversFootprint(independent.frame);
  pass("save/reopen retains unvisited synced views; opening another workspace clears prior navigation");
  for (const center of [
    [179.99, 40, 0],
    [18, 80, 0],
  ]) {
    await mode("globe");
    await page.evaluate(
      (center) => window.__chronoscope.view.lookAtGeographic(center, 30000, 133, 20),
      center,
    );
    await page.waitForTimeout(150);
    const source = await state();
    for (const point of source.frame.footprint) near(point[2], 0, 1e-4, "ellipsoid footprint height");
    await syncViews();
    await mode("map");
    await coversFootprint(source.frame);
    heading(source.frame.heading, (await state()).frame.heading);
    near((await state()).frame.tilt, 0, 0.001, "flat at world edges");
  }
  pass("dateline and high-latitude areas remain visible in rotated Map");
  await mode("globe");
  await page.evaluate(() => window.__chronoscope.view.lookAtGeographic([0, 0, 0], 25000000, 0, 0));
  await page.waitForTimeout(150);
  const overview = await state();
  await syncViews();
  await mode("map");
  await coversFootprint(overview.frame);
  pass("whole-Earth overview sync fits its geographic area when corner rays miss the globe");
  await page.evaluate(() => {
    for (const m of ["globe", "map", "space-time"]) document.querySelector(`[data-view="${m}"]`).click();
  });
  await page.evaluate(() => window.__chronoscope.viewModeIdle());
  assert.equal((await state()).mode, "space-time");
  pass("rapid mode switches settle on the requested view");
  await mode("map");
  await page.evaluate(() => window.__chronoscope.view.setBearing(123));
  await page.locator(".navigation-sphere").focus();
  await page.keyboard.press("Home");
  heading((await state()).frame.heading, 0);
  pass("Home on the Map compass resets a synced heading to north");
  await page.screenshot({ path: path.join(out, "globe-synced.png") });
  assert.equal(await page.evaluate(() => window.__chronoscope.view.diagnostics().renderErrorCount), 0);
}

async function checkRadius(page, pass, switchMode) {
  for (const mode of ["map", "space-time", "globe"]) {
    await switchMode(mode);
    await page.evaluate(() => window.__chronoscope.view.fit());
    const target = await page.waitForFunction(
      () => {
        const v = window.__chronoscope.view,
          r = v.viewer.canvas.getBoundingClientRect();
        for (const p of v.renderPoints) {
          if (p.inferred) continue;
          const s = v.project(v.groundPosition(p.lat, p.lon));
          if (!s || s.x < 40 || s.y < 40 || s.x > r.width - 100 || s.y > r.height - 40) continue;
          for (const dx of [8, 9, 10, 11, -8, -9, -10, -11]) {
            if (v.pickId(s.x + dx, s.y)) continue;
            const ground = v.radiusGroundAt({ x: s.x + dx, y: s.y });
            if (!ground) continue;
            return { x: r.left + s.x + dx, y: r.top + s.y };
          }
        }
      },
      null,
      { polling: 100 },
    );
    const click = await target.jsonValue();
    await page.mouse.click(click.x, click.y, { button: "right" });
    await page.waitForSelector("#radius-query");
    await page.locator("#query-radius").fill("0.001");
    await page.locator('#radius-query [type="submit"]').click();
    await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count > 0);
    await page.waitForSelector("#radius-query", { state: "detached" });
    assert.equal(await page.evaluate(() => window.__chronoscope.view.handles.show), false);
    await page.locator("#clear").click();
    await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 0);
    const directions = [];
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      const before = await page.evaluate(() => {
        const c = window.__chronoscope.view.camera;
        return {
          p: [c.positionWC.x, c.positionWC.y, c.positionWC.z],
          r: [c.rightWC.x, c.rightWC.y, c.rightWC.z],
          u: [c.upWC.x, c.upWC.y, c.upWC.z],
        };
      });
      await page.locator(".cesium-widget canvas").focus();
      await page.keyboard.press(key);
      const after = await page.evaluate(() => {
        const p = window.__chronoscope.view.camera.positionWC;
        return [p.x, p.y, p.z];
      });
      const axis = ["ArrowLeft", "ArrowRight"].includes(key) ? before.r : before.u;
      const movement = after.reduce((sum, v, i) => sum + (v - before.p[i]) * axis[i], 0);
      assert(
        ["ArrowLeft", "ArrowDown"].includes(key) ? movement < 0 : movement > 0,
        mode + " " + key + " moves viewpoint in the requested screen direction: " + movement,
      );
      directions.push(movement);
    }
    pass(
      mode +
        ": small-radius mouse selection, no grab spheres, and correct arrow viewpoint directions " +
        directions,
    );
  }
  await page.evaluate(() => window.__chronoscope.view.onRadiusQuery(89, 0, { x: 400, y: 300 }));
  await page.locator("#query-radius").fill("0.001");
  await page.locator('#radius-query [type="submit"]').click();
  await page.waitForFunction(() =>
    document.querySelector("#radius-error")?.textContent.includes("No located events"),
  );
  assert.equal(await page.locator("#radius-query").count(), 1);
  pass("Empty radius results keep the dialog open with actionable feedback");
  await page.locator("#radius-query [data-close]").click();
}

async function checkGlobeFraming({ page, api, out, pass }) {
  const records = await api("query", { limit: 2, fields: ["id"] });
  await api("select", { ids: records.events.map((p) => p.id) });
  const change = await api("view_set", {
    mode: "globe",
    fit: true,
    display: {
      mode: "points",
      show_points: true,
      show_tracks: false,
      show_trails: false,
      bloom: false,
      spatial_culling: false,
    },
  });
  await page.evaluate(async (scene) => {
    const c = window.__chronoscope;
    await c.restoreScene(scene);
    await c.refresh();
    await c.sceneIdle();
  }, change.scene);
  const evidence = [];
  function assertCentered({ origin, viewport: [width, height] }) {
    assert(origin);
    assert(
      Math.hypot(origin.x - width / 2, origin.y - height / 2) < 2,
      JSON.stringify({ origin, width, height }),
    );
  }
  const pose = async (lon = -80, lat = 20, range = 25000000, heading = 135, tilt = 65) =>
    page.evaluate(
      ({ lon, lat, range, heading, tilt }) => {
        const v = window.__chronoscope.view;
        v.lookAtGeographic([lon, lat, 0], range, heading, tilt);
        v.viewer.render();
      },
      { lon, lat, range, heading, tilt },
    );
  const state = () =>
    page.evaluate(() => {
      const c = window.__chronoscope,
        v = c.view,
        p = v.camera.positionWC,
        w = v.host.clientWidth,
        h = v.host.clientHeight;
      v.viewer.render();
      const origin = v.scene.cartesianToCanvasCoordinates({ x: 0, y: 0, z: 0 });
      const planes = v.camera.frustum.computeCullingVolume(
        v.camera.positionWC,
        v.camera.directionWC,
        v.camera.upWC,
      ).planes;
      return {
        origin: origin ? { x: origin.x, y: origin.y } : null,
        viewport: [w, h],
        distance: Math.hypot(p.x, p.y, p.z),
        bearing: v.bearing(),
        tilt: v.tilt(),
        range: v.navigationDistance(),
        focus: (() => {
          const p = v.centerGround();
          return [p.x, p.y, p.z];
        })(),
        centerHit: !!v.camera.pickEllipsoid({ x: w / 2, y: h / 2 }),
        sideDistances: planes.slice(0, 4).map((p) => p.w),
        count: c.snapshot.count,
        selected: [...c.snapshot.selected],
        filter: c.snapshot.filter,
        renderErrors: v.diagnostics().renderErrorCount,
      };
    });
  const canvas = page.locator(".cesium-widget canvas");
  for (const viewport of [
    { width: 1200, height: 1000 },
    { width: 2000, height: 1000 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      window.__chronoscope.view.viewer.resize();
    });
    for (const control of ["n", "Home"]) {
      await pose();
      const before = await state();
      await (control === "n" ? canvas : page.locator(".navigation-sphere")).focus();
      await page.keyboard.press(control);
      const after = await state();
      assertCentered(after);
      assert(Math.min(after.bearing, 360 - after.bearing) < 0.02, JSON.stringify(after));
      assert(Math.abs(after.distance - before.distance) < 1, "North recenter changed orbital zoom");
      assert.equal(after.count, before.count);
      assert.deepEqual(after.filter, before.filter);
      assert.deepEqual(after.selected, before.selected);
      evidence.push({ control, before, after });
    }
  }
  pass(
    "N and compass Home recenter an Earth overview facing north without changing orbital zoom, records, selection or filters",
  );
  for (const [lon, lat] of [
    [-80, 20],
    [179, 80],
    [-179, -80],
    [0, 0],
  ]) {
    await pose(lon, lat, 25000000, 45, 20);
    const before = await state();
    // Valid legacy/saved poses can aim past Earth; exercise the real camera
    // render constraint, rather than only the explicit reset action.
    await page.evaluate(
      (antipodal) => {
        const v = window.__chronoscope.view;
        if (antipodal) v.lookAtGeographic([0, 0, 0], 25000000, 0, 0);
        v.camera.lookRight(antipodal ? Math.PI : 0.95);
        v.viewer.render();
      },
      lon === 0 && lat === 0,
    );
    const after = await state();
    assert(
      after.sideDistances.every((d) => d >= 0),
      JSON.stringify(after),
    );
    if (lon !== 0 || lat !== 0) assert(Math.abs(after.distance - before.distance) < 1);
    assert.equal(after.renderErrors, 0);
    evidence.push({ legacyPose: [lon, lat], before, after });
  }
  pass(
    "An overview globe center stays inside the viewport after an off-screen pose, including date-line and polar views",
  );
  await pose(-80, 20, 14000000, 0, 80);
  const oblique = await state();
  assert(Math.abs(oblique.tilt - 80) < 0.02, JSON.stringify(oblique));
  evidence.push({ partlyClippedOblique: oblique });
  await pose(-80, 20, 25000000, 0, 0);
  const before = await state();
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + box.width * 0.61, box.y + box.height * 0.55);
  for (let i = 0; i < 36; i++) {
    await page.mouse.wheel(80, 40);
    if (i % 6 === 0) await page.waitForTimeout(20);
  }
  for (let i = 0; i < 16; i++) {
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.6, {
      steps: 5,
    });
    await page.mouse.up();
  }
  const after = await state();
  assert(
    after.sideDistances.every((d) => d >= 0),
    JSON.stringify(after),
  );
  assert.equal(after.renderErrors, 0);
  assert.equal(after.count, before.count);
  assert.deepEqual(after.filter, before.filter);
  evidence.push({ wheelAndDrags: { before, after } });
  await pose();
  await page.locator("#navigation-zoom").focus();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.mouse.wheel(0, 50);
  await page.keyboard.press("n");
  const wheelNorth = await state();
  assert(await canvas.evaluate((c) => document.activeElement === c));
  assertCentered(wheelNorth);
  evidence.push({ wheelNorth });
  // North must also recover from a close saved camera looking into the sky.
  await pose(-80, 20, 4000, 100, 35);
  await page.evaluate(() => {
    const v = window.__chronoscope.view;
    v.camera.lookUp(1.4);
    v.viewer.render();
  });
  await canvas.focus();
  await page.keyboard.press("n");
  const recovered = await state();
  assert(recovered.centerHit);
  assert(Math.min(recovered.bearing, 360 - recovered.bearing) < 0.02);
  evidence.push({ closeRecovery: recovered });
  pass(
    "Repeated wheel/drag input keeps the overview reachable; wheel focuses the map for N, which also recovers a close camera aimed at the sky",
  );
  await pose(-80, 20, 4000, 100, 35);
  const regionalBefore = await state();
  await canvas.focus();
  await page.keyboard.press("n");
  const regionalAfter = await state();
  assert(Math.abs(regionalAfter.tilt - regionalBefore.tilt) < 0.02);
  assert(Math.abs(regionalAfter.range - regionalBefore.range) < 0.02);
  assert(Math.hypot(...regionalAfter.focus.map((n, i) => n - regionalBefore.focus[i])) < 0.02);
  evidence.push({ regionalBefore, regionalAfter });
  pass("Regional North preserves the current ground focus, tilt and zoom");
  await pose();
  await canvas.focus();
  await page.keyboard.press("n");
  await page.screenshot({ path: path.join(out, "globe-framing.png") });
  fs.writeFileSync(path.join(out, "details.json"), JSON.stringify(evidence, null, 2));
}
