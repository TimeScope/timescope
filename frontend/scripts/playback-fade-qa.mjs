import { holdFullGraphicsProfile } from "./workspace-qa-helpers.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";
await withLocalApp("playback-fade", async ({ page, api, out, pass }) => {
  const rows = ["entity,timestamp,latitude,longitude,value"];
  const epoch = Date.parse("2026-10-29T00:00:00Z");
  for (let i = 0; i <= 100; i++)
    for (let group = 0; group < 2; group++)
      rows.push(
        `Group ${group},${new Date(epoch + i * 1000).toISOString()},${40 + ((i % 10) - 5) * 0.05 + group * 0.015},${-74 + (Math.floor(i / 10) - 5) * 0.05},${i}`,
      );
  const file = path.join(out, "fade-fixture.csv");
  fs.writeFileSync(file, rows.join("\n") + "\n");
  const preview = await api("import_preview", { path: file });
  await api("import_commit", { import_id: preview.import_id });
  await api("preferences", { preferences: { theme: "light" } });
  await api("view_set", {
    mode: "globe",
    display: {
      mode: "points",
      point_scale: 0.4,
      show_points: true,
      show_tracks: false,
      show_trails: false,
      bloom: false,
      spatial_culling: false,
    },
  });
  await page.reload();
  await holdFullGraphicsProfile(page);
  await page.waitForFunction(
    () =>
      window.__chronoscope?.snapshot?.count === 202 &&
      !window.__chronoscope.busy,
  );
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  const original = (await api("query", { apply_filter: false, limit: 1000 }))
    .events;
  const markerStyle = () => page.evaluate(() => {
    const v = window.__chronoscope.view;
    return {
      theme: v.theme,
      widths: [...v.glyphById.values()]
        .filter((g) => "outlineWidth" in g)
        .map((g) => [g.outlineWidth, g.outlineColor.toCssColorString(), g.color.alpha]),
    };
  });
  const lightStyle = await markerStyle();
  assert.equal(lightStyle.theme, "light");
  assert(lightStyle.widths.length > 0);
  assert(lightStyle.widths.every(([width, outline, alpha]) =>
    width === 1 && outline === "rgba(24,32,40,0.8)" && alpha === 1));
  await api("select", { ids: ["1"] });
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    await c.refresh(false);
    await c.sceneIdle();
  });
  const selection = await page.evaluate(() => {
    const v = window.__chronoscope.view;
    return {
      active: v.residentPlaybackActive,
      residentSelected: v.resident?.diagnostics().selectedCount,
      width: v.selections.get(0)?.outlineWidth,
      color: v.selections.get(0)?.outlineColor.toCssColorString(),
    };
  });
  if (selection.active) assert.equal(selection.residentSelected, 1);
  else {
    assert.equal(selection.width, 1);
    assert(!/255,\s*255,\s*255/.test(selection.color));
  }
  pass(
    "Light-mode event circles keep opaque fills and a thin dark outline, with a distinct selection edge",
  );
  await page.locator("#theme").click();
  await page.waitForFunction(() => {
    const v = window.__chronoscope.view;
    return v.theme === "dark" && v.residentPlaybackActive;
  });
  const darkStyle = await markerStyle();
  assert(darkStyle.widths.length > 0);
  assert(darkStyle.widths.every(([width, outline, alpha]) =>
    width === 1 && outline === "rgb(24,32,40)" && alpha === 1));
  const residentOutlines = await page.evaluate(() => window.__chronoscope.view.resident.materials
    .filter(material => material.type === "ResidentOutlinedPoints")
    .map(material => {
      const { red, green, blue, alpha } = material.uniforms.outlineColor;
      return { color: [red, green, blue, alpha].map(channel => Math.round(channel * 255)), innerRadius: material.uniforms.innerRadius };
    }));
  assert(residentOutlines.length > 0);
  for (const outline of residentOutlines) {
    assert.deepEqual(outline.color, [24, 32, 40, 255]);
    const fillDiameter = 7 * 0.4;
    assert.equal(outline.innerRadius, 0.5 * fillDiameter / (fillDiameter + 2));
  }
  pass("Dark mode matches the one-pixel light-mode outline width in both Event renderers");
  const brightMapContrast = await page.evaluate(() => {
    const v = window.__chronoscope.view;
    const canvas = v.viewer.canvas;
    const gl = canvas.getContext("webgl2");
    const radius = 4;
    const side = 2 * radius + 1;
    const point = v.renderPoints
      .filter(point => !v.selected.has(point.id))
      .map(point => v.projectEvent(point.id))
      .find(p => p && p.x > 10 && p.y > 10 && p.x < canvas.clientWidth - 10 && p.y < canvas.clientHeight - 10);
    const x = Math.round(point.x * gl.drawingBufferWidth / canvas.clientWidth);
    const y = gl.drawingBufferHeight - 1 - Math.round(point.y * gl.drawingBufferHeight / canvas.clientHeight);
    const foreground = new Uint8Array(side * side * 4);
    const background = new Uint8Array(foreground.length);
    const read = (buffer) => {
      v.requestRender();
      v.viewer.render();
      gl.readPixels(x - radius, y - radius, side, side, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
    };
    const referenceVisible = v.referenceVisible;
    const originalBackground = v.scene.backgroundColor;
    const originalSurface = v.scene.globe.baseColor;
    const layers = v.resident.primitives;
    const visibility = layers.map(layer => layer.show);
    try {
      v.setReferenceVisible(false);
      const bright = originalBackground.constructor.fromCssColorString("#c9d2df");
      v.scene.backgroundColor = bright;
      v.scene.globe.baseColor = bright;
      read(foreground);
      layers.forEach(layer => { layer.show = false; });
      read(background);
    } finally {
      layers.forEach((layer, i) => { layer.show = visibility[i]; });
      v.setReferenceVisible(referenceVisible);
      v.scene.backgroundColor = originalBackground;
      v.scene.globe.baseColor = originalSurface;
      v.requestRender();
    }
    const linear = (byte) => {
      const value = byte / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (rgba, i) =>
      0.2126 * linear(rgba[i]) + 0.7152 * linear(rgba[i + 1]) + 0.0722 * linear(rgba[i + 2]);
    let contrast = 1;
    for (let i = 0; i < foreground.length; i += 4)
      contrast = Math.max(contrast, (luminance(background, i) + 0.05) / (luminance(foreground, i) + 0.05));
    return contrast;
  });
  assert(brightMapContrast >= 3, "Dark-mode Event rim over bright ground had only " + brightMapContrast + ":1 contrast");
  pass("Dark-mode Event outlines maintain at least 3:1 edge contrast over bright map pixels");
  await page.locator("#theme").click();
  await page.waitForFunction(() => window.__chronoscope.view.theme === "light");
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  await page.locator("#time-rail-playback").click();
  const slider = page.locator("#playback-fade");
  assert.equal(await slider.getAttribute("type"), "range");
  await slider.focus();
  await page.keyboard.press("End");
  assert.equal(await slider.inputValue(), "100");
  assert.match(
    await slider.getAttribute("aria-valuetext"),
    /latest few time slices/,
  );
  await page.screenshot({ path: path.join(out, "fade-slider-light.png") });
  await page.keyboard.press("Escape");
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", {
      action: "configure",
      speed: 1,
      increment_seconds: 1,
    }),
  );
  await page.locator("#play").click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.visible <= 6);
  await page.waitForTimeout(300);
  await page.locator("#play").click();
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  const high = await api("snapshot", { compact: true });
  const highStatus = await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", { action: "status" }),
  );
  assert.equal(highStatus.fade_amount, 100);
  assert(
    Math.abs(high.filter.end - high.filter.start - 2) < 0.01,
    JSON.stringify(high.filter),
  );
  assert(high.visible >= 2 && high.visible <= 6);
  const visible = await api("query", { limit: 1000 });
  assert.equal(visible.count, high.visible);
  assert.equal(new Set(visible.events.map((e) => e.entity)).size, 2);
  pass(
    "Maximum fade keeps only the latest few timestamps while retaining concurrent entities and exact table membership",
  );
  await page.locator("#play").click();
  await page.waitForTimeout(400);
  await page.locator("#play").click();
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  const resumed = await api("snapshot", { compact: true });
  assert(Math.abs(resumed.filter.end - resumed.filter.start - 2) < 0.01);
  pass(
    "Pausing and resuming does not progressively shrink the playback window",
  );
  await page.evaluate(() =>
    window.__chronoscope.liveViewRequest("view_playback", {
      action: "configure",
      fade_amount: 10,
    }),
  );
  assert.equal(await slider.inputValue(), "10");
  await page.locator("#play").click();
  await page.waitForTimeout(400);
  await page.locator("#play").click();
  await page.evaluate(() => window.__chronoscope.sceneIdle());
  const low = await api("snapshot", { compact: true });
  const durations = await page.evaluate(
    () => window.__chronoscope.view.diagnostics().fadeDurationsMs,
  );
  assert(low.visible > high.visible);
  assert(durations.departure > 3000);
  pass(
    "Lower fade lengthens both history and departure lifetime; API changes update the slider",
  );
  const scene = await page.evaluate(() => window.__chronoscope.captureScene());
  const saved = path.join(out, "fade.chronoscope");
  await api("save", { path: saved, scene });
  await api("open", { path: saved });
  await page.reload();
  await holdFullGraphicsProfile(page);
  await page.waitForFunction(
    () =>
      window.__chronoscope?.snapshot?.count === 202 &&
      !window.__chronoscope.busy,
  );
  assert.equal(await page.locator("#playback-fade").inputValue(), "10");
  assert.equal(
    (await api("snapshot", { compact: true })).scene.playback_fade_amount,
    10,
  );
  assert.deepEqual(
    (await api("query", { apply_filter: false, limit: 1000 })).events,
    original,
  );
  pass(
    "Fade percentage persists in portable workspaces and original records remain unchanged",
  );
});
