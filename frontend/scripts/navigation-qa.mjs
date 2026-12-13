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
    path.join(root, "target/release/timescope"),
  frontend: process.env.CHRONOSCOPE_QA_FRONTEND || undefined,
});
const report = { passed: false, checks: [], errors: [], publicRequests: 0 };
let browser;
const check = (name, evidence = {}) => recordCheck(report, { name, evidence });
try {
  const { url, api } = await connect();
  const p = await useOfflineMaps(api, { flatTerrain: true, theme: "light" });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
  });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token, { count: 192 });
  const state = () =>
    page.evaluate(() => {
      const c = window.__chronoscope,
        v = c.view;
      return {
        camera: v.captureCamera().cesium_camera,
        bearing: v.bearing(),
        tilt: v.tilt(),
        height: v.camera.positionCartographic.height,
        width: v.captureCamera().cesium_camera.frustum_width,
        selected: [...c.snapshot.selected].sort(),
        rendererSelected: [...v.selected].sort(),
        selectedCount: c.snapshot.selected_count,
        nav: v.diagnostics().navigation,
        timeHeight: v.timeHeight,
        time: [v.lo, v.hi],
        filter: c.snapshot.filter,
      };
    });
  const selectionUnchanged = async (ids, label) => {
    // view.selected is intentionally only the selected evidence in the
    // current render packet. Verify the full selection in the engine, then
    // require every currently represented selected event to be highlighted.
    await page.waitForFunction(async (ids) => {
      const c = window.__chronoscope,
        v = c.view;
      const backend = await c.call("snapshot", {
        compact: true,
        selection_limit: 1000000,
      });
      const expected = new Set(ids);
      return (
        backend.selected_count === ids.length &&
        backend.selected.length === ids.length &&
        backend.selected.every((id) => expected.has(id)) &&
        c.snapshot.selected_count === ids.length &&
        [...v.selected].every((id) => expected.has(id)) &&
        [...v.points, ...v.geometryFeatures].every(
          (p) => !expected.has(p.id) || v.selected.has(p.id),
        )
      );
    }, ids);
    const backend = await api("snapshot", {
      compact: true,
      selection_limit: 1000000,
    });
    assert.deepEqual([...backend.selected].sort(), [...ids].sort(), label);
  };
  const changed = (a, b) =>
    JSON.stringify(a.camera) !== JSON.stringify(b.camera);
  const sameCamera = (actual, expected, label = "camera unchanged") => {
    for (const key of ["position", "direction", "up"])
      assert(
        Math.hypot(
          ...actual[key].map((x, i) => {
            // Cesium recomputes 2D camera depth when updating an orthographic
            // view. Its visible framing is XY + orientation + frustum width.
            if (
              key === "position" &&
              i === 2 &&
              actual.frustum_width !== undefined &&
              expected.frustum_width !== undefined
            )
              return 0;
            return x - expected[key][i];
          }),
        ) < (key === "position" ? 1e-5 : 1e-10),
        `${label} ${key}: ${JSON.stringify({ actual: actual[key], expected: expected[key] })}`,
      );
    if (actual.frustum_width !== undefined)
      assert(
        Math.abs(actual.frustum_width - expected.frustum_width) < 1e-5,
        label + " frustum",
      );
  };
  const metric = (s) => s.width ?? s.height;
  const fit = async () => {
    await page.evaluate(() => window.__chronoscope.view.fit());
    await page.waitForTimeout(80);
  };
  const canvas = page.locator(".cesium-widget canvas");
  const location = async () => {
    const r = await canvas.boundingBox();
    return {
      x: Math.round(r.x + r.width * 0.57),
      y: Math.round(r.y + r.height * 0.52),
    };
  };
  const drag = async (button, dx, dy, modifier, p = null) => {
    p ??= await location();
    await page.mouse.move(p.x, p.y);
    if (modifier) await page.keyboard.down(modifier);
    await page.mouse.down({ button });
    await page.mouse.move(p.x + dx, p.y + dy, { steps: 6 });
    await page.mouse.up({ button });
    if (modifier) await page.keyboard.up(modifier);
    await page.waitForTimeout(70);
  };
  const wheel = async (dy, modifier) => {
    const p = await location();
    await page.mouse.move(p.x, p.y);
    if (modifier) await page.keyboard.down(modifier);
    await page.mouse.wheel(0, dy);
    if (modifier) await page.keyboard.up(modifier);
    await page.waitForTimeout(70);
  };
  const invariant = (a, b) => {
    assert.deepEqual(b.time, a.time);
    assert.equal(b.timeHeight, a.timeHeight);
    assert.deepEqual(b.filter, a.filter);
  };
  for (const mode of ["globe", "space-time", "map"]) {
    await page.click(`[data-view="${mode}"]`);
    await page.waitForFunction(
      (m) => window.__chronoscope.view.mode === m && !window.__chronoscope.busy,
      mode,
    );
    await fit();
    const initial = await state();
    assert.equal(initial.nav.inertia, false);
    assert.equal(initial.nav.freeLook, false);
    await drag("left", 45, 15);
    let next = await state();
    assert(changed(initial, next), mode + " left drag");
    invariant(initial, next);
    const stopped = await state();
    await page.waitForTimeout(250);
    sameCamera(
      (await state()).camera,
      stopped.camera,
      mode + " no left-drag inertia",
    );
    await fit();
    const orbitBefore = await state();
    await drag("middle", 55, -35);
    const orbit = await state();
    if (mode === "map")
      sameCamera(orbit.camera, orbitBefore.camera, "2D middle drag ignored");
    else {
      assert(changed(orbitBefore, orbit), mode + " middle orbit");
      assert(orbit.tilt <= 85.001);
      assert(
        Math.abs(orbit.bearing - orbitBefore.bearing) > 1,
        mode + " middle drag rotates horizontally",
      );
    }
    const orbitStopped = await state();
    await page.waitForTimeout(200);
    sameCamera(
      (await state()).camera,
      orbitStopped.camera,
      mode + " no middle-drag inertia",
    );
    await fit();
    const rotateBefore = await state();
    await drag("right", 60, 0);
    const rightRotated = await state();
    if (mode === "map")
      sameCamera(
        rightRotated.camera,
        rotateBefore.camera,
        "Map ignores horizontal right drag",
      );
    else {
      assert(
        Math.abs(rightRotated.bearing - rotateBefore.bearing) > 1,
        mode + " right drag rotates",
      );
      assert(
        Math.abs(rightRotated.tilt - rotateBefore.tilt) < 0.01,
        mode + " right drag preserves tilt",
      );
    }
    await fit();
    const z = await state();
    await drag("right", 0, 55);
    const zoomed = await state();
    assert(metric(zoomed) < metric(z), mode + " right drag zoom");
    assert(
      Math.hypot(
        ...zoomed.camera.direction.map((n, i) => n - z.camera.direction[i]),
      ) < 1e-10,
      mode + " no automatic tilt",
    );
    await fit();
    const p = await location();
    await page.mouse.move(p.x, p.y);
    const anchor = await page.evaluate(({ x, y }) => {
      const v = window.__chronoscope.view,
        r = v.viewer.canvas.getBoundingClientRect(),
        p = v.groundAt({ x: x - r.left, y: y - r.top });
      return p && [p.x, p.y, p.z];
    }, p);
    assert(anchor, mode + " has ground anchor");
    const wheelBefore = await state();
    await wheel(-150);
    const zoomWheel = await state();
    assert(metric(zoomWheel) < metric(wheelBefore), mode + " wheel zoom");
    const anchorError = await page.evaluate(
      ({ anchor, p }) => {
        const v = window.__chronoscope.view,
          r = v.viewer.canvas.getBoundingClientRect();
        const projected = v.scene.cartesianToCanvasCoordinates({
          x: anchor[0],
          y: anchor[1],
          z: anchor[2],
        });
        return Math.hypot(
          projected.x - (p.x - r.left),
          projected.y - (p.y - r.top),
        );
      },
      { anchor, p },
    );
    assert(anchorError < 0.1, mode + " zoom anchor pixel error " + anchorError);
    await fit();
    const normalBefore = await state();
    await wheel(-100);
    const normal = Math.abs(
      Math.log(metric(await state()) / metric(normalBefore)),
    );
    await fit();
    const fineBefore = await state();
    await wheel(-100, "Alt");
    const fine = Math.abs(Math.log(metric(await state()) / metric(fineBefore)));
    assert(fine > 0 && fine < normal * 0.5, mode + " fine zoom");
    await fit();
    const modBefore = await state();
    await wheel(100, "Shift");
    const tilted = await state();
    await wheel(100, "Control");
    const rotated = await state();
    if (mode === "map")
      sameCamera(
        rotated.camera,
        modBefore.camera,
        "2D modifier wheels ignored",
      );
    else {
      assert(tilted.tilt > modBefore.tilt);
      assert(Math.abs(rotated.bearing - tilted.bearing) > 1);
    }
    await fit();
    if (mode !== "map") {
      const box = await canvas.boundingBox();
      const cursor = {
        x: Math.round(box.x + box.width * 0.72),
        y: Math.round(box.y + box.height * 0.54),
      };
      const pivot = await page.evaluate(({ x, y }) => {
        const v = window.__chronoscope.view;
        const bounds = v.viewer.canvas.getBoundingClientRect();
        const pixel = { x: x - bounds.left, y: y - bounds.top };
        const picked =
          // Match the actual navigation anchor. WebGPU depth reads are
          // asynchronous, so dragging uses the globe intersection there.
          (!v.renderer.backend.isWebGPUBackend && v.scene.pickPositionSupported && v.scene.pickPosition(pixel)) ||
          v.groundAt(pixel);
        return picked && { x: picked.x, y: picked.y, z: picked.z };
      }, cursor);
      assert(pivot, mode + " Shift-drag has an off-center surface to pick");
      const projectPivot = () => page.evaluate(point => {
        const pixel = window.__chronoscope.view.scene.cartesianToCanvasCoordinates(point);
        return pixel && { x: pixel.x, y: pixel.y };
      }, pivot);
      const before = await state();
      const start = await projectPivot();
      await drag("left", 86, -34, "Shift", cursor);
      const end = await projectPivot();
      const after = await state();
      assert(changed(before, after), mode + " Shift-drag moves the camera");
      assert(after.tilt <= 85.001 && after.tilt > 0, mode + " Shift-drag constrained orbit");
      const drift = end ? Math.hypot(end.x - start.x, end.y - start.y) : Infinity;
      assert(drift < 1.5, `${mode} Shift-drag moved its starting point by ${drift} pixels`);
      check(mode + " Shift-drag keeps the starting terrain point at the same screen position", { drift });
    } else {
      await drag("left", 35, -25, "Shift");
    }
    await fit();
    const ids = await page.evaluate(() =>
      window.__chronoscope.view.points.slice(0, 2).map((p) => p.id),
    );
    await api("select", { ids });
    await page.evaluate(() => window.__chronoscope.refresh(false));
    const selectedBefore = await state();
    assert.deepEqual(selectedBefore.selected, [...ids].sort());
    const d = await location();
    await page.mouse.dblclick(d.x, d.y);
    await page.waitForTimeout(350);
    await selectionUnchanged(
      ids,
      mode + " double-click preserves the full engine selection",
    );
    let afterDouble = await state();
    assert(
      metric(afterDouble) < metric(selectedBefore),
      mode + " double-click zoom in",
    );
    assert.deepEqual(
      afterDouble.selected,
      selectedBefore.selected,
      mode + " double-click preserves selection",
    );
    await canvas.focus();
    const keyBefore = await state();
    await page.keyboard.press("ArrowRight");
    const keyAfter = await state();
    assert(changed(keyBefore, keyAfter), mode + " keyboard pan");
    await page.keyboard.press("PageUp");
    assert(metric(await state()) < metric(keyAfter), mode + " PageUp zoom");
    if (mode !== "map") {
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("n");
      assert(Math.abs((await state()).bearing) < 0.01);
      await page.keyboard.press("u");
      assert((await state()).tilt < 0.01);
      const h = (await state()).height;
      await page.keyboard.press("Shift+PageUp");
      assert((await state()).height > h);
      await page.keyboard.press("r");
    }
    await page.locator("#search").focus();
    const field = await state();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("n");
    sameCamera(
      (await state()).camera,
      field.camera,
      mode + " field keys do not navigate",
    );
    await page.locator("#search").fill("");
    await fit();
    const e = await location();
    await page.mouse.move(e.x, e.y);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(e.x, e.y + 20, { steps: 3 });
    await page.keyboard.press("Escape");
    const escaped = await state();
    await page.mouse.move(e.x, e.y + 70, { steps: 3 });
    await page.mouse.up({ button: "right" });
    await page.waitForTimeout(80);
    sameCamera(
      (await state()).camera,
      escaped.camera,
      mode + " Escape stops held drag",
    );
    assert.deepEqual(
      (await state()).selected,
      selectedBefore.selected,
      mode + " Escape did not clear selection",
    );
    await selectionUnchanged(
      ids,
      mode + " keyboard/Escape preserves selection",
    );
    const final = await state();
    invariant(initial, final);
    assert(final.height >= 2, mode + " camera above floor");
    if (mode === "map") {
      assert.equal(final.tilt, 0);
      assert(
        Math.min(final.bearing, 360 - final.bearing) < 0.01,
        "Map remains north-facing after Fit",
      );
    }
    assert.equal(
      (await page.evaluate(() => window.__chronoscope.view.diagnostics()))
        .renderErrorCount,
      0,
    );
    check(
      mode +
        " mouse, wheel modifiers, double-click, keyboard focus, selection, immediate stop and bounds",
      {
        anchorErrorPixels: anchorError,
        fineZoomRatio: fine / normal,
        navigation: final.nav,
      },
    );
  }
  await checkContextRadius(page, api);
  await page.click('[data-view="map"]');
  await page.evaluate(() => window.__chronoscope.viewModeIdle());
  // Prepared navigation intentionally retains the complete eligible pool.
  // Exercise the original off-screen-selection rollback in the canonical
  // renderer, where viewport culling can actually omit those selected rows.
  await page.evaluate(enabled => window.__chronoscope.setSmoothGraphicsForTesting(enabled), false);
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  await page.waitForFunction(
    () => !window.__chronoscope.view.residentPlaybackActive,
  );
  await fit();
  // Reproduce the actual slow-double-click bug with off-screen selections.
  const preserved = ["1", "2"];
  await api("select", { ids: preserved });
  await page.evaluate(() => window.__chronoscope.refresh(false));
  const centre = await location();
  for (let i = 0; i < 4; i++) {
    await page.mouse.dblclick(centre.x, centre.y);
    await page.waitForTimeout(350);
    await selectionUnchanged(
      preserved,
      "fast Map zoom preserves complete selection",
    );
    if ((await state()).rendererSelected.length < preserved.length) break;
  }
  assert(
    (await state()).rendererSelected.length < preserved.length,
    "fixture must cull selected evidence",
  );
  for (const delay of [300, 750]) {
    const before = await state();
    await page.mouse.click(centre.x, centre.y);
    await page.waitForTimeout(delay);
    const interim = await api("snapshot", { compact: true });
    assert(
      interim.selected_count < 2,
      "the first click must have committed before rollback",
    );
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(350);
    await selectionUnchanged(
      preserved,
      "slow Map double-click restores off-screen selections",
    );
    assert(
      metric(await state()) < metric(before),
      "slow double-click still zooms",
    );
  }
  await fit();
  await page.waitForFunction((ids) => {
    const v = window.__chronoscope.view;
    return ids.every(
      (id) => v.points.some((p) => p.id === id) && v.selected.has(id),
    );
  }, preserved);
  await selectionUnchanged(
    preserved,
    "zooming back restores selected highlights",
  );
  assert.deepEqual((await state()).rendererSelected, preserved);
  check(
    "Map fast and slow double-clicks preserve off-screen selections and restore visible highlights",
    { delaysMs: [300, 750] },
  );
  const exported = await api("export", {
    path: path.join(out, "double-click-selected.csv"),
    selected_only: true,
    overwrite: true,
  });
  assert.equal(
    exported.exported,
    2,
    "selected-only export uses the complete preserved selection",
  );
  const query = await api("query", {
    filter: { selected_only: true },
    apply_filter: false,
    limit: 1000,
  });
  assert.deepEqual(query.events.map((e) => e.id).sort(), preserved);
  check(
    "Selected-only query and CSV export retain both off-screen and on-screen selections",
  );
  await api("select", { ids: [] });
  await page.evaluate(() => window.__chronoscope.refresh(false));
  const picks = await page.evaluate(async () => {
    const v = window.__chronoscope.view,
      r = v.viewer.canvas.getBoundingClientRect(),
      found = [];
    v.requestRender();
    await new Promise(requestAnimationFrame);
    v.viewer.render();
    for (const p of v.points) {
      const q = v.projectEvent(p.id);
      if (
        !q ||
        q.x < 20 ||
        q.y < 60 ||
        q.x > r.width - 100 ||
        q.y > r.height - 100
      )
        continue;
      const x = Math.round(q.x + r.left),
        y = Math.round(q.y + r.top);
      if (document.elementFromPoint(x, y) !== v.viewer.canvas) continue;
      const hit = await v.pickId(x - r.left, y - r.top);
      if (
        hit?.kind !== "event" ||
        found.some(
          (f) => f.id === hit.id || Math.hypot(f.x - x, f.y - y) < 20,
        )
      )
        continue;
      found.push({ id: hit.id, x, y });
      if (found.length === 2) break;
    }
    return found;
  });
  assert.equal(picks.length, 2, "two real rendered events can be picked");
  // Hold the first real GPU result until both releases have arrived. A fast
  // additive click must keep the earlier ID even if its read finishes last.
  await page.evaluate(() => {
    const v = window.__chronoscope.view;
    if (!v.renderer.backend.isWebGPUBackend) return;
    const original = v.pickId;
    const gate = new Promise((resolve) => { window.releaseFirstPick = resolve; });
    v.pickId = function (...args) {
      v.pickId = original;
      const hit = original.apply(this, args);
      return gate.then(() => hit);
    };
  });
  await page.mouse.click(picks[0].x, picks[0].y);
  await page.keyboard.down("Shift");
  await page.mouse.click(picks[1].x, picks[1].y);
  await page.keyboard.up("Shift");
  await page.evaluate(() => {
    window.releaseFirstPick?.();
    delete window.releaseFirstPick;
  });
  await page.waitForFunction(
    (ids) =>
      ids.every((id) => window.__chronoscope.view.selected.has(id)) &&
      window.__chronoscope.snapshot.selected_count === 2,
    picks.map((p) => p.id),
  );
  check("Rapid additive map clicks retain both exact records", {
    ids: picks.map((p) => p.id),
  });
  const savedSelection = (await state()).selected;
  await page.mouse.click(picks[0].x, picks[0].y);
  await page.waitForTimeout(320);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await page.waitForTimeout(350);
  assert.deepEqual((await state()).selected, savedSelection);
  check("Slower double-click restores selection after initial click feedback");
  await fit();
  await page.mouse.click(picks[0].x, picks[0].y);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  assert.equal((await state()).selected.length, 0);
  check("Escape cancels delayed picking without reselecting a record");
  for (const m of ["globe", "space-time", "map"]) {
    await page.click(`[data-view="${m}"]`);
    await fit();
    const before = await state();
    await page.evaluate(() => {
      const v = window.__chronoscope.view;
      for (let i = 0; i < 8; i++) v.zoom(20);
    });
    const near = await state();
    assert(near.height >= 1.99, m + " close zoom stays above floor");
    await page.evaluate(() => {
      const v = window.__chronoscope.view;
      for (let i = 0; i < 10; i++) v.zoom(0.05);
    });
    const far = await state();
    assert(Object.values(far.camera).flat().every(Number.isFinite));
    assert(far.height <= 8e7 + 0.01);
    invariant(before, far);
    if (m !== "map") {
      await fit();
      await wheel(10000, "Shift");
      assert((await state()).tilt <= 85.001);
      await wheel(-10000, "Shift");
      assert((await state()).tilt < 0.01);
    }
  }
  check(
    "Extreme zoom/tilt remains bounded and never changes event time or Time height",
  );
  await page.click('[data-view="space-time"]');
  await fit();
  // Selection mode retains additive boxes; these never turn into Shift-orbit.
  await api("select", { ids: [] });
  await page.evaluate(() => window.__chronoscope.refresh(false));
  await page.click("#box-select");
  const beforeBox = await state();
  await drag("left", 80, 60, "Shift");
  sameCamera((await state()).camera, beforeBox.camera);
  await page.click("#navigate");
  check("Select mode keeps Shift-drag box selection and camera position");
  await canvas.focus();
  await page.keyboard.press("o");
  await page.waitForFunction(() => window.__chronoscope.view.mode === "globe");
  await canvas.focus();
  await page.keyboard.press("o");
  await page.waitForFunction(() => window.__chronoscope.view.mode === "map");
  check("Focused O switches Globe/2D");
  await canvas.focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() =>
    document.querySelector("#play").textContent.includes("Pause"),
  );
  await page.keyboard.press("Space");
  await page.waitForFunction(() =>
    document.querySelector("#play").textContent.includes("Play"),
  );
  check("Space retains timeline play/pause");
  await page.click("#toggle-table");
  await page.locator("#tables-menu [data-table-layer-source]").first().click();
  await page.waitForSelector("#table-body [data-event]");
  await page.locator("#table-body [data-event]").first().click();
  const tableCamera = await state();
  await page.keyboard.press("Shift+ArrowDown");
  await page.waitForFunction(
    () => window.__chronoscope.snapshot.selected_count === 2,
  );
  sameCamera((await state()).camera, tableCamera.camera);
  check("Table Shift+Down selects rows without camera navigation");
  await page.click("#close-table");
  await page.click('[data-view="map"]');
  await fit();
  const apiZoomBefore = await state();
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_navigate", {
      action: "zoom",
      factor: 4,
    }),
  );
  assert(Math.abs(metric(apiZoomBefore) / metric(await state()) - 4) < 1e-6);
  check("Shared CLI/MCP view adapter retains full zoom factor semantics");
  await page.screenshot({ path: path.join(out, "navigation-final.png") });
  assert.deepEqual(report.errors, []);
  assert.equal(report.publicRequests, 0);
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

async function checkContextRadius(page, api) {
  const collapsed = await page.locator(".workspace.inspector-collapsed").isVisible();
  await api("select", { ids: [] });
  await page.evaluate(() => window.__chronoscope.refresh(false));
  await page.click('[data-view="map"]');
  await page.evaluate(() => window.__chronoscope.viewModeIdle());
  const canvas = page.locator("#scene canvas").first();
  await canvas.focus();
  await page.keyboard.press("f");
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  const find = async (kind) =>
    page.evaluate(async (kind) => {
      const v = window.__chronoscope.view,
        r = v.viewer.canvas.getBoundingClientRect();
      if (kind === "event") {
        for (const point of v.points) {
          const pixel = v.project(v.pos(point));
          if (!pixel || pixel.x < 10 || pixel.y < 10 || pixel.x >= r.width || pixel.y >= r.height)
            continue;
          const id = await v.pickId(pixel.x, pixel.y);
          if (id?.kind === "event") return { x: r.left + pixel.x, y: r.top + pixel.y, id: id.id };
        }
      } else {
        for (let y = 40; y < r.height - 40; y += 30)
          for (let x = 40; x < r.width - 40; x += 30)
            if (!(await v.pickId(x, y)) && v.groundAt({ x, y })) return { x: r.left + x, y: r.top + y };
      }
    }, kind);
  const ground = await find("ground");
  assert(ground);
  await page.mouse.click(ground.x, ground.y, { button: "right" });
  await page.waitForSelector("#radius-query");
  const popup = await page.locator("#radius-popover").boundingBox();
  assert(popup && popup.width <= 300 && popup.height <= 250, JSON.stringify(popup));
  assert(Math.min(Math.abs(popup.x - ground.x), Math.abs(popup.x + popup.width - ground.x)) <= 16);
  assert(Math.min(Math.abs(popup.y - ground.y), Math.abs(popup.y + popup.height - ground.y)) <= 16);
  assert.equal(await page.locator(".modal-backdrop").count(), 0);
  assert.equal(
    await page.locator('#radius-popover [role="dialog"]').getAttribute("aria-modal"),
    "false",
  );
  assert.equal(
    await page.locator("#radius-popover").evaluate((node) => getComputedStyle(node).backdropFilter),
    "none",
  );
  await page.screenshot({ path: path.join(out, "radius-compact.png") });
  check("Radius selection stays small beside the pointer with a clear, interactive background");
  await page.locator(".radius-location summary").click();
  await page.waitForFunction(() =>
    document.querySelector("#radius-coordinates")?.textContent.includes("MGRS"),
  );
  assert.match(await page.locator("#radius-coordinates").innerText(), /Decimal degrees/);
  await page.screenshot({ path: path.join(out, "radius-dialog.png") });
  await page.locator("#query-radius").fill("0");
  await page.locator('#radius-query [type="submit"]').click();
  assert.match(await page.locator("#radius-error").innerText(), /greater than zero/);
  await page.locator("#query-radius").fill("21000");
  await page.locator('#radius-query [type="submit"]').click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 192);
  await page.waitForSelector("#radius-query", { state: "detached" });
  check("Radius dialog shows coordinates, validates input and selects all workspace records");
  await page.mouse.click(ground.x, ground.y, { button: "right" });
  await page.waitForSelector("#radius-query");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#radius-query").count(), 0);
  assert.equal((await api("snapshot")).selected_count, 192);
  check("Cancel preserves selection");
  await page.mouse.click(ground.x, ground.y, { button: "right" });
  await page.waitForSelector("#radius-popover");
  await page.locator(".topbar .brand").click();
  assert.equal(await page.locator("#radius-popover").count(), 0);
  assert.equal((await api("snapshot")).selected_count, 192);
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
  assert.equal(await page.locator('[data-tab="inspect"]').getAttribute("class"), "active");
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
    // A previous all-record selection must not satisfy the next assertion.
    await page.locator("#clear").click();
    await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 0);
    await page.click(`[data-view="${mode}"]`);
    await page.waitForFunction(
      (mode) => window.__chronoscope.view.mode === mode && !window.__chronoscope.busy,
      mode,
    );
    await canvas.focus();
    await page.keyboard.press("f");
    await page.waitForTimeout(500);
    const surface = await find("ground");
    assert(surface, mode + " ground found");
    await page.mouse.click(surface.x, surface.y, { button: "right" });
    await page.waitForSelector("#radius-query");
    const box = await page.locator("#radius-popover").boundingBox();
    assert(
      box.x >= 8 && box.y >= 8 && box.x + box.width <= 1600 - 8 && box.y + box.height <= 1000 - 8,
    );
    await page.locator("#query-radius-unit").selectOption("1");
    await page.locator("#query-radius").fill("21000000");
    await page.locator('#radius-query [type="submit"]').click();
    await page.waitForSelector("#radius-query", { state: "detached" });
    await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 192);
    check(mode + " ground right-click and radius selection in meters");
  }
  await page.locator("#clear").click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 0);
  if (collapsed) await page.locator("#collapse-right-pane").click();
}
