import { blockExternalRequests, openWorkspacePage } from "./workspace-qa-helpers.mjs";

/** Isolate synthetic track geometry from the real workspace while preserving Cesium rendering. */
export async function trackRendererPage(browser, url, token, report) {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
    deviceScaleFactor: 1,
  });
  page.setDefaultTimeout(120000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token);
  await page.evaluate(async () => {
    const c = window.__chronoscope;
    await c.ready;
    // A separate real renderer keeps application refreshes from replacing the
    // synthetic fixture while preserving the production Cesium/shader code.
    c.view.viewer.useDefaultRenderLoop = false;
    const host = document.createElement("div");
    host.id = "renderer-reuse-scene";
    Object.assign(host.style, {
      position: "fixed",
      inset: "0",
      zIndex: "9999",
    });
    document.body.append(host);
    const v = new c.view.constructor(host, host, () => {});
    // Exercise the Mac-native position-sharing path in the isolated fixture.
    v.trackPositionSharingEnabled = true;
    window.__reuseView = v;
    await v.ready;
    v.onViewportChange = () => {};
    v.onSceneChange = () => {};
    v.setPlayback(false);
    v.setSelection([]);
    v.setMode("space-time");
    v.setTheme("dark");
    v.setDisplayOptions({
      ...v.display,
      mode: "points",
      bloom: false,
      show_points: true,
      show_shape_centers: true,
      show_tracks: true,
      show_trails: true,
      trail_gap_minutes: 0,
    });
    await v.displayLayer.set(null, v.display);
    v.viewer.useDefaultRenderLoop = false;
    window.__reuseRender = () => {
      v.viewer.resize();
      v.requestRender();
      v.scene.render();
    };
  });
  report.renderer = await page.evaluate(() => {
    const gl = window.__reuseView.viewer.canvas.getContext("webgl2");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  });
  return page;
}
