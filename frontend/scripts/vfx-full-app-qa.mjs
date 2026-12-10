import { holdFullGraphicsProfile } from "./workspace-qa-helpers.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";
import { chromium } from "./qa-runtime.mjs";

const functionalOnly = process.env.CHRONOSCOPE_VFX_FUNCTIONAL_ONLY === "1";
// Both modes share the same uncapped browser. A display refresh ceiling can
// mask a difference in renderer throughput.
const launch = () => functionalOnly
  ? chromium.launch()
  : chromium.launchHardware({ args: ["--disable-frame-rate-limit"] });

await withLocalApp("vfx-full-app", async ({ page, api, out, root, pass }) => {
  page.on("console", (message) => {
    if (["error", "info"].includes(message.type()))
      console.log("BROWSER", message.type(), message.text());
  });
  const report = {
    scope:
      "Full Chronoscope application, imported 100k events, normal Play control and engine filters",
    framePacing: functionalOnly ? "display-paced" : "uncapped",
    samples: [],
    passed: false,
  };
  const publish = () =>
    fs.writeFileSync(
      path.join(out, "integration.json"),
      JSON.stringify(report, null, 2),
    );
  try {
    const csv = path.join(out, "regional-100k.csv");
    const rows = ["entity,timestamp,latitude,longitude,category"];
    for (let t = 0; t < 1000; t++)
      for (let e = 0; e < 100; e++)
        rows.push(
          `Track ${String(e).padStart(3, "0")},${new Date(1735689600000 + t * 1000).toISOString()},${32 + e * 0.004 + Math.sin(t / 35) * 0.025},${-80 + t * 0.0005 + Math.cos(t / 35) * 0.025},C${e % 5}`,
        );
    fs.writeFileSync(csv, rows.join("\n"));
    const preview = await api("import_preview", { path: csv, storage: "disk" });
    await api("import_commit", { import_id: preview.import_id });
    await api("filter", { filter: { start: 1735689600, end: 1735689799 } });
    await page.evaluate(async () => {
      const c = window.__chronoscope;
      await c.refresh();
      const changed = await c.call("view_set", {
        mode: "globe",
        fit: true,
        display: {
          mode: "points",
          spatial_culling: false,
          show_points: true,
          show_tracks: true,
          show_trails: false,
          trail_gap_minutes: 0,
          bloom: false,
        },
      });
      await c.restoreScene(changed.scene, changed.revision);
      await c.sceneIdle();
      await c.liveViewRequest("view_playback", {
        action: "configure",
        speed: 0.25,
        increment_seconds: 60,
        fade_amount: 50,
      });
    });
    await page.bringToFront();
    assert.equal(await page.locator("#open").count(), 1);
    assert.equal(await page.locator("#save").count(), 1);
    assert.equal(await page.locator("#vfx-playground").count(), 0);
    assert.match(await page.title(), /^TimeScope \d/);
    assert.equal(
      await page.getByText("VFX Experimental", { exact: true }).count(),
      0,
    );
    const desktopConfig = JSON.parse(
      fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"),
    );
    assert.equal(desktopConfig.productName, "TimeScope");
    assert.equal(desktopConfig.identifier, "org.timescope.desktop");
    await page.reload();
    if (functionalOnly) await holdFullGraphicsProfile(page);
    await page.waitForFunction(() => window.__chronoscope?.snapshot?.count === 100000 && !window.__chronoscope.busy);
    await page.evaluate(() => window.__chronoscope.sceneIdle());
    await page.waitForFunction(() => window.__chronoscope.view.residentPlaybackActive);
    await page.evaluate(() => window.__chronoscope.liveViewRequest("view_playback", {
      action: "configure", speed: 0.25, increment_seconds: 60, fade_amount: 50,
    }));
    pass(
      "Automatic graphics resumes after reloading the 100,000-event workspace",
    );
    pass(
      "Full application imports 100k real records and retains ordinary workspace controls",
    );
    const play = async () => {
      await page.locator("#play").click();
      await page.waitForFunction(() =>
        document.querySelector("#play").textContent.includes("Pause"),
      );
    };
    const pause = async () => {
      await page.locator("#play").click();
      await page.waitForFunction(
        () =>
          document.querySelector("#play").textContent.includes("Play") &&
          !window.__chronoscope.view.playback,
      );
      await page.evaluate(() => window.__chronoscope.filterIdle());
      await page.evaluate(() => window.__chronoscope.sceneIdle());
    };
    let delayPool = true,
      poolPending = false;
    await page.route("**/api/invoke", async (route) => {
      const request = route.request().postDataJSON();
      if (
        delayPool &&
        request.command === "render_data" &&
        request.args?.playback_pool
      ) {
        poolPending = true;
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
      await route.continue();
    });
    for (const cancelWithOverride of [true, false]) {
      // Change a real scene property while the diagnostic renderer is stopped,
      // so automatic navigation cannot reuse the already-prepared pool.
      await page.evaluate(async pointScale => {
        const c=window.__chronoscope;
        await c.setSmoothGraphicsForTesting(false);
        const change=await c.call("view_set",{display:{point_scale:pointScale}});
        await c.restoreScene(change.scene,change.revision);
        await c.setSmoothGraphicsForTesting(true);
      },cancelWithOverride ? 0.8 : 0.9);
      poolPending = false;
      await page.locator("#play").click();
      for (let i = 0; i < 100 && !poolPending; i++)
        await page.waitForTimeout(25);
      assert(
        poolPending,
        "Exercise cancellation while the pool request is pending",
      );
      if (cancelWithOverride)
        await page.evaluate(() => window.__chronoscope.setSmoothGraphicsForTesting(false));
      else await page.locator("#play").click();
      await page.waitForTimeout(1000);
      assert(
        await page.evaluate(
          () =>
            !window.__chronoscope.view.playback &&
            !window.__chronoscope.view.residentPlaybackActive,
        ),
      );
      assert((await page.locator("#play").textContent()).includes("Play"));
      await page.evaluate(() => window.__chronoscope.setSmoothGraphicsForTesting(true));
    }
    delayPool = false;
    pass(
      "Play and diagnostic renderer override cancel pending preparation without late activation",
    );
    await play();
    await page.waitForFunction(
      () => window.__chronoscope.view.residentPlaybackActive,
    );
    const startRevision = await page.evaluate(
      () => window.__chronoscope.snapshot.revision,
    );
    await page.waitForFunction(
      (revision) => window.__chronoscope.snapshot.revision >= revision + 3,
      startRevision,
    );
    assert(
      await page.evaluate(
        () => window.__chronoscope.view.residentPlaybackActive,
      ),
    );
    pass(
      "GPU clock stays active while the authoritative engine publishes changing time filters",
    );
    const point = await page.evaluate(() => {
      const v = window.__chronoscope.view;
      for (const p of v.resident.visiblePoints()) {
        const pixel = v.project(v.pos(p));
        if (
          !pixel ||
          pixel.x < 90 ||
          pixel.y < 80 ||
          pixel.x > v.host.clientWidth - 90 ||
          pixel.y > v.host.clientHeight - 80
        )
          continue;
        const hit = v.pickId(pixel.x, pixel.y);
        if (hit?.kind === "event") {
          const selected = v.resident.point(hit.id);
          const [start, end] = v.resident.diagnostics().window;
          return {
            id: hit.id,
            valid: selected.time >= start && selected.time <= end,
          };
        }
      }
      return null;
    });
    assert(point?.valid, JSON.stringify(point));
    pass("GPU picking resolves an actual visible event ID");
    await page.evaluate((id) => window.__chronoscope.select([id]), point.id);
    await page.waitForFunction(
      id => window.__chronoscope.snapshot.selected.includes(id) && window.__chronoscope.view.selected.has(id),
      point.id,
    );
    assert.equal((await api("snapshot", { compact: true })).selected_count, 1);
    await pause();
    pass(
      "Selecting during automatic playback keeps exact engine and renderer selection linked",
    );
    await api("select", { ids: [], mode: "replace" });
    await page.evaluate(() => window.__chronoscope.refresh());
    await play();
    await page.waitForFunction(
      () => window.__chronoscope.view.residentPlaybackActive,
    );
    const gpuWindow = await page.evaluate(
      () => window.__chronoscope.view.resident.diagnostics().window,
    );
    await pause();
    const stopped = await api("snapshot", { compact: true });
    assert.equal(await page.evaluate(() => window.__chronoscope.view.playback),false);
    assert(
      stopped.filter.start >= gpuWindow[0] - 1 &&
        stopped.filter.end >= gpuWindow[1] - 1,
    );
    const render = await api("render_data", { max_points: 100000 });
    const visible = await api("query", { limit: 1, fields: ["id"] });
    assert.equal(render.located_count, visible.count);
    const stoppedIds=await page.evaluate(()=>window.__chronoscope.view.points.map(p=>p.id));
    assert.deepEqual(stoppedIds.slice().sort(),render.ids.slice().sort());
    pass(
      "Pause commits the displayed window and restores exact canonical membership",
    );
    // Exercise a real sidebar filter during playback; the prepared pool must
    // never continue displaying evidence from the old non-temporal predicate.
    await play();
    await page.waitForFunction(
      () => window.__chronoscope.view.residentPlaybackActive,
    );
    await page.locator("#search").fill("Track 007");
    await page.waitForFunction(
      () => window.__chronoscope.snapshot.filter.search === "Track 007",
    );
    await page.waitForFunction(()=>{
      const v=window.__chronoscope.view;
      return v.points.length>0 && v.points.every(p=>v.names[p.entity]==="Track 007");
    });
    await pause();
    assert.equal(
      (
        await api("query", {
          apply_filter: false,
          filter: { search: "Track 007" },
          limit: 1,
        })
      ).count,
      1000,
    );
    pass(
      "Sidebar changes invalidate the prepared pool without losing ordinary search",
    );
    await page.locator("#search").fill("");
    await page.evaluate(() => window.__chronoscope.filterIdle());
    await page.locator('[data-view="map"]').click();
    await play();
    assert(
      await page.evaluate(
        () => window.__chronoscope.view.residentPlaybackActive,
      ),
    );
    await page.waitForTimeout(1500);
    assert.equal(
      await page.evaluate(
        () => window.__chronoscope.view.diagnostics().renderErrorCount,
      ),
      0,
    );
    await pause();
    await page.locator('[data-view="space-time"]').click();
    await page.waitForFunction(
      () => window.__chronoscope.view.mode === "space-time",
    );
    await play();
    assert(
      await page.evaluate(
        () => window.__chronoscope.view.residentPlaybackActive,
      ),
    );
    await page.waitForTimeout(1500);
    assert.equal(
      await page.evaluate(
        () => window.__chronoscope.view.diagnostics().renderErrorCount,
      ),
      0,
    );
    await pause();
    pass(
      "Map and Time use the integrated GPU playback path without renderer errors",
    );
    await page.locator('[data-view="globe"]').click();
    await page.evaluate(async () => {
      const c = window.__chronoscope;
      await c.call("filter", {
        filter: { start: 1735689600, end: 1735689799 },
      });
      await c.refresh();
    });
    await api("save", { path: path.join(out, "full-app-vfx.chronoscope") });
    assert.equal((await api("snapshot", { compact: true })).count, 100000);
    pass("Experimental workspace saves through the normal Chronoscope engine");
    if (functionalOnly) {
      report.passed = true;
      return;
    }
    // Full-app hardware A/B: engine requests, sidebar and timeline stay live.
    // Keep the real governor enabled; these are render-loop, not presentation timings.
    for (const smooth of [false, true, true, false]) {
      await page.evaluate(enabled => window.__chronoscope.setSmoothGraphicsForTesting(enabled), smooth);
      await page.evaluate(async () => {
        const c = window.__chronoscope;
        await c.call("filter", {
          filter: { start: 1735689600, end: 1735689799 },
        });
        await c.refresh();
      });
      await play();
      await page.waitForTimeout(2000);
      if (smooth)
        assert(
          await page.evaluate(
            () => window.__chronoscope.view.residentPlaybackActive,
          ),
        );
      const sample = await page.evaluate(
        async ({ smooth }) => {
          const v = window.__chronoscope.view,
            frames = [],
            start = performance.now();
          let last;
          const remove = v.scene.postRender.addEventListener(() => {
            const now = performance.now();
            if (last !== undefined) frames.push(now - last);
            last = now;
          });
          await new Promise((resolve) => setTimeout(resolve, 10000));
          remove();
          frames.sort((a, b) => a - b);
          return {
            smooth,
            elapsedMs: performance.now() - start,
            frames: frames.length,
            fps: (frames.length * 1000) / frames.reduce((a, b) => a + b, 0),
            p95: frames[Math.floor(frames.length * 0.95)],
            p99: frames[Math.floor(frames.length * 0.99)],
            worst: frames.at(-1),
            over50ms: frames.filter((x) => x > 50).length,
            diagnostics: v.diagnostics(),
          };
        },
        { smooth },
      );
      report.samples.push(sample);
      publish();
      await pause();
    }
    const fast = report.samples.filter((s) => s.smooth),
      standard = report.samples.filter((s) => !s.smooth);
    report.averageFps = {
      standard: standard.reduce((a, s) => a + s.fps, 0) / standard.length,
      smooth: fast.reduce((a, s) => a + s.fps, 0) / fast.length,
    };
    assert(
      report.samples.every(
        (s) =>
          s.diagnostics.renderErrorCount === 0 &&
          s.diagnostics.experimentalPlayback.active === s.smooth &&
          s.diagnostics.resourceGovernor.profile === "full" &&
          s.diagnostics.graphics.renderer &&
          !/SwiftShader|llvmpipe|software/i.test(s.diagnostics.graphics.renderer),
      ),
      "Each sample must use its expected playback mode at full hardware graphics quality",
    );
    assert(
      report.averageFps.smooth > report.averageFps.standard * 1.3,
      JSON.stringify(report.averageFps),
    );
    await page.screenshot({ path: path.join(out, "full-app.png") });
    pass(
      "Full-app hardware comparison shows a significant playback improvement without renderer errors",
    );
    report.passed = true;
  } finally {
    report.lastState = await page
      .evaluate(() => ({
        label: window.__chronoscope.graphicsStatus,
        reason: window.__chronoscope.view.residentPlaybackReason(),
        snapshot: window.__chronoscope.snapshot,
        diagnostics: window.__chronoscope.view.diagnostics(),
      }))
      .catch(() => null);
    await page
      .screenshot({ path: path.join(out, "last-state.png") })
      .catch(() => {});
    publish();
  }
}, { launch });
