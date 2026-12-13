import { blockExternalRequests, useOfflineMaps } from "./workspace-qa-helpers.mjs";
import { chromium, spawn, localServerUrl, writeJsonReport, root, qaPaths } from "./qa-runtime.mjs";
// Opt-in scale proof: a real million-row Rust import and bounded Cesium display.
// Inputs/private databases stay outside Git; no public services or paid APIs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { PNG } from "pngjs";
const webgpu = process.env.CHRONOSCOPE_QA_WEBGPU === "1";
const dir = qaPaths.data;
const out = qaPaths.screenshots;
const count = Number(process.env.CHRONOSCOPE_SCALE_ROWS || 1000000);
assert(Number.isInteger(count) && count >= 10000 && count <= 1000000);
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(out, { recursive: true });
const free = () => {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
};
// A million-event portable copy, live databases and staging files consume
// over 4 GiB together. Keep reserve space for the largest write in progress.
const requiredGiB = Math.max(2, Math.ceil(6 * count / 1000000));
assert(free() > requiredGiB * 1024 ** 3,
  `At least ${requiredGiB} GiB free space required for this opt-in run`);
const report = {
  passed: false,
  rows: count,
  synthetic: true,
  rustBuildProfile: process.env.CHRONOSCOPE_QA_RUST_PROFILE || "unspecified",
  renderer: webgpu ? "CesiumJS WebGPU" : "CesiumJS WebGL2",
  softwareRenderer: null,
  publicRequests: 0,
  githubRunnersUsed: false,
  started: new Date().toISOString(),
  timingsSeconds: {},
  checks: [],
  errors: [],
  memory: {},
  disk: { initialFreeBytes: free() },
  limitations: [
    "Caller-selected Rust build; ingestion wall times include validation and persistence.",
    "Browser measurements use offline maps. Reopen uses the same engine and warm OS file cache.",
    "RSS from /proc is Linux only. Summed RSS may count shared pages more than once.",
    "GPU memory samples cover the Chromium GPU process, including browser overhead. Short peaks may be missed.",
  ],
};
let server, browser, page, monitor, forcedStop, gpuMonitor;
let stage = "initial";
const save = () =>
  writeJsonReport(path.join(out, "report.json"), report);
const check = (name, evidence) => {
  report.checks.push({ name, evidence });
  save();
  console.log("PASS", name);
};
const timed = async (name, fn) => {
  const t = performance.now();
  const r = await fn();
  report.timingsSeconds[name] = Number(
    ((performance.now() - t) / 1000).toFixed(4),
  );
  save();
  return r;
};
const clockTicks =
  process.platform === "linux"
    ? Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim())
    : null;
function processMemory(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/status`, "utf8"),
      stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"),
      fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      cpuTimeSeconds: (Number(fields[11]) + Number(fields[12])) / clockTicks,
      rssBytes: Number(s.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024,
      peakRssBytes: Number(s.match(/^VmHWM:\s+(\d+)/m)?.[1] || 0) * 1024,
    };
  } catch {
    return null;
  }
}
// Sample out of process so counter reads do not pause the animation loop.
async function monitorGpu(cdp) {
  const gpu = (await cdp.send("SystemInfo.getProcessInfo")).processInfo
    .find((p) => p.type.toLowerCase() === "gpu");
  const pid = Number(gpu?.id);
  assert(Number.isSafeInteger(pid) && pid > 0, "Missing browser GPU process");
  const samples = [];
  report.memory.gpu = { pid, samples };
  const script = `
    # Unrelated processes can exit mid-sample. Only accept valid counters for this PID.
    Get-Counter -Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Process Memory(*)\\Shared Usage' -SampleInterval 1 -Continuous -ErrorAction SilentlyContinue |
      ForEach-Object {
        $values = $_.CounterSamples | Where-Object { $_.InstanceName -like 'pid_${pid}_*' -and $_.Status -in 0,1 }
        if (($values | Where-Object Path -Like '*dedicated usage') -and ($values | Where-Object Path -Like '*shared usage')) {
          $dedicated = ($values | Where-Object Path -Like '*dedicated usage' | Measure-Object CookedValue -Sum).Sum
          $shared = ($values | Where-Object Path -Like '*shared usage' | Measure-Object CookedValue -Sum).Sum
          Write-Output "$([long]$dedicated),$([long]$shared)"
        }
      }`;
  gpuMonitor = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  createInterface({ input: gpuMonitor.stdout }).on("line", (line) => {
    const [dedicatedBytes, sharedBytes] = line.split(",").map(Number);
    if (Number.isFinite(dedicatedBytes) && Number.isFinite(sharedBytes))
      samples.push({ stage, time: Date.now(), dedicatedBytes, sharedBytes });
  });
}

async function measurePlayback() {
  return page.evaluate(async () => {
    const app = window.__chronoscope;
    const command = (action, args = {}) => app.liveViewRequest("view_playback", { action, ...args });
    await app.refresh(true, false);
    await app.sceneIdle();
    await command("configure", { increment_seconds: 86400, speed: 1, fade_amount: 50 });
    const launch = performance.now();
    await command("play");
    const startLatencyMs = performance.now() - launch;
    await new Promise(requestAnimationFrame);
    const startedAt = Date.now();
    const start = performance.now();
    const initial = await command("status");
    const frames = [];
    const windows = new Set();
    const remove = app.view.viewer.scene.postRender.addEventListener(() => {
      frames.push(performance.now());
      windows.add(app.snapshot.filter.start);
    });
    const graphics = app.graphicsStatus;
    await new Promise((resolve) => setTimeout(resolve, 10000));
    remove();
    const elapsedMs = performance.now() - start;
    const endedAt = Date.now();
    const final = await command("status");
    await command("pause");
    await app.filterIdle();
    await app.sceneIdle();
    const deltas = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b);
    const percentile = (p) => deltas[Math.ceil(deltas.length * p) - 1];
    return {
      startLatencyMs, startedAt, endedAt, elapsedMs, graphics, initial, final,
      frames: frames.length, framesPerSecond: frames.length * 1000 / elapsedMs,
      medianMs: percentile(0.5), p95Ms: percentile(0.95), maxMs: deltas.at(-1),
      distinctRenderedWindows: windows.size, visibleAfterPause: app.snapshot.visible,
    };
  });
}
try {
  save();
  const csv = path.join(dir, "million-events.csv");
  await timed("generateCsv", async () => {
    const stream = fs.createWriteStream(csv);
    stream.write("entity,timestamp,latitude,longitude,category\n");
    for (let start = 0; start < count; start += 10000) {
      let text = "";
      for (let i = start; i < Math.min(count, start + 10000); i++)
        text += `T${i % 100},${1735689600 + i * 60},${(33.3 + (i % 1000) / 2000).toFixed(4)},${(-84.5 + (Math.floor(i / 1000) % 1000) / 2000).toFixed(4)},C${i % 5}\n`;
      if (!stream.write(text)) await once(stream, "drain");
    }
    stream.end();
    await once(stream, "finish");
  });
  report.disk.inputBytes = fs.statSync(csv).size;
  const token = randomBytes(32).toString("hex"),
    tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  server = spawn(
    process.env.CHRONOSCOPE_CLI || path.join(root, "target/debug/timescope"),
    [
      "--data-dir",
      path.join(dir, "profile"),
      "--demo-data",
      "serve",
      "--listen",
      "127.0.0.1:0",
      "--token-file",
      tokenFile,
      "--frontend",
      process.env.CHRONOSCOPE_QA_FRONTEND || path.join(root, "frontend/dist"),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const url = await localServerUrl(server);
  report.memory.rustPeakObservedRssBytes = null;
  report.disk.minimumFreeBytes = free();
  monitor = setInterval(() => {
    const m = processMemory(server.pid);
    if (m)
      report.memory.rustPeakObservedRssBytes = Math.max(
        report.memory.rustPeakObservedRssBytes,
        m.peakRssBytes,
        m.rssBytes,
      );
    report.disk.minimumFreeBytes = Math.min(
      report.disk.minimumFreeBytes,
      free(),
    );
    if (free() < 750 * 1024 ** 2) {
      forcedStop = "Stopped before disk exhaustion (<750 MiB free)";
      server.kill("SIGTERM");
    }
    save();
  }, 1000);
  const api = async (command, args = {}) => {
    if (forcedStop) throw Error(forcedStop);
    const r = await fetch(url + "/api/invoke", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ command, args }),
    });
    const body = await r.json();
    assert(r.ok, JSON.stringify(body));
    return body.result;
  };
  await useOfflineMaps(api, { flatTerrain: true, auto_save_unsaved: false, theme: "dark" });
  const preview = await timed("importPreview", () =>
    api("import_preview", { path: csv, storage: "disk" }),
  );
  const imported = await timed("importCommit", () =>
    api("import_commit", { import_id: preview.import_id }),
  );
  report.import = {
    accepted: imported.accepted,
    rejected: imported.rejected,
  };
  const snapshot = await timed("exactSnapshot", () =>
    api("snapshot", { compact: true }),
  );
  assert.equal(snapshot.count, count);
  assert.equal(snapshot.visible, count);
  check("Import retains the exact source count", {
    count: snapshot.count,
    visible: snapshot.visible,
  });
  const all = await timed("exactSourceQuery", () =>
    api("query", { limit: 5, fields: ["id", "entity", "source"] }),
  );
  assert.equal(all.count, count);
  assert.equal(all.events.length, 5);
  const source = all.events[0].source;
  const bySource = await timed("exactNamedSourceQuery", () =>
    api("query", { source, limit: 5, fields: ["id", "entity"] }),
  );
  assert.equal(bySource.count, count);
  const entity = await timed("exactEntityQuery", () =>
    api("query", {
      filter: { predicates: [{ field: "entity", op: "Equals", value: "T0" }] },
      limit: 5,
      fields: ["id", "entity"],
    }),
  );
  assert.equal(entity.count, Math.ceil(count / 100));
  check("Bounded source/entity query pages retain exact dataset totals", {
    source,
    sourceCount: bySource.count,
    entityCount: entity.count,
    returned: all.events.length,
  });
  await api("view_set", {
    mode: "map",
    display: { mode: "auto", bloom: false },
  });
  const packet = await timed("displayGrid", () =>
    api("display_data", { flat: false, level: 18, max_cells: 4000 }),
  );
  assert.equal(packet.count, count);
  assert(packet.bins.length > 0 && packet.bins.length <= 4000);
  assert.equal(
    packet.bins.reduce((n, b) => n + b.count, 0),
    count,
  );
  const bin = packet.bins.find((b) => b.count > 1 && b.count < 10000);
  assert(bin, "Fixture should produce a selective nonempty grid cell");
  // Independent enumeration of the known synthetic coordinates, not another SQL count.
  const n = 2 ** bin.cell.level;
  let independentlyCounted = 0;
  for (let i = 0; i < count; i++) {
    const lat = 33.3 + (i % 1000) / 2000,
      lon = -84.5 + (Math.floor(i / 1000) % 1000) / 2000;
    const x = Math.floor(((lon + 180) / 360) * n),
      y = Math.floor(
        (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) * 0.5 * n,
      );
    if (x === bin.cell.x && y === bin.cell.y) independentlyCounted++;
  }
  assert.equal(bin.count, independentlyCounted);
  const members = await timed("exactClusterMemberQuery", () =>
    api("attribute_table", {
      display_cell: bin.cell,
      apply_filter: true,
      limit: 5,
      fields: ["id", "lat", "lon"],
    }),
  );
  assert.equal(members.count, independentlyCounted);
  const selected = await timed("exactClusterSelection", () =>
    api("select_query", { display_cell: bin.cell, mode: "replace" }),
  );
  const selection = await api("snapshot", { compact: true });
  assert.equal(selection.selected_count, independentlyCounted);
  await api("select", { ids: [] });
  check(
    "Bounded clusters and selection agree with independent source-coordinate enumeration",
    {
      cells: packet.bins.length,
      level: packet.level,
      sourceCount: packet.count,
      cellCount: bin.count,
      independentlyCounted,
      memberQueryCount: members.count,
      selectionCount: selection.selected_count,
    },
  );
  report.memory.rustAfterImportAndQueries = processMemory(server.pid);
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1800, height: 1100 } });
  const cdp = await browser.newBrowserCDPSession();
  if (process.env.CHRONOSCOPE_SCALE_GPU_MEMORY === "1") {
    assert.equal(process.platform, "win32", "GPU Process Memory counters require Windows");
    await monitorGpu(cdp);
  }
  page.setDefaultTimeout(120000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") report.errors.push(m.text());
  });
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await timed("browserInitialDisplay", async () => {
    await page.goto(url + "/#token=" + token);
    await page.waitForFunction(
      (rows) =>
        window.__chronoscope?.snapshot?.count === rows &&
        !window.__chronoscope.busy &&
        window.__chronoscope.view.displayLayer.active,
      count,
      { timeout: 180000 },
    );
    await page.evaluate(async () => {
      const c = window.__chronoscope;
      await c.view.ready;
      await c.refresh(true, false);
      c.view.fit();
      await c.sceneIdle();
    });
    await page.waitForFunction(
      () =>
        window.__chronoscope.view.displayLayer.diagnostics.clusterPoints > 0,
    );
  });
  const native = await page.evaluate(() => {
    const v = window.__chronoscope.view,
      p = v.displayLayer.packet,
      scene = v.viewer.scene;
    scene.requestRender();
    const gpu = v.renderer.backend.isWebGPUBackend ? scene.context.device : null;
    const gl = gpu ? null : scene.canvas.getContext("webgl2");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    return {
      device: gpu ? [gpu.adapterInfo.vendor, gpu.adapterInfo.architecture, gpu.adapterInfo.description].filter(Boolean).join(" ") :
        info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null,
      fallbackAdapter: gpu?.adapterInfo.isFallbackAdapter,
      webgpu: !!gpu,
      count: window.__chronoscope.snapshot.count,
      visible: window.__chronoscope.snapshot.visible,
      defaultMode: v.display.mode,
      actualMode: scene.mode,
      clusterCount: p.bins.length,
      packetCount: p.count,
      actualNativeClusterPoints: v.displayLayer.points.length,
      actualNativeClusterLabels: v.displayLayer.labels.length,
      displayDiagnostics: v.displayLayer.diagnostics,
      representativeEvents: v.points.length,
      cesiumEntities: v.viewer.entities.values.length,
      primitiveCollections: scene.primitives.length,
      canvasWidth: scene.canvas.width,
      canvasHeight: scene.canvas.height,
      webgl2: !!gl,
    };
  });
  assert.equal(native.defaultMode, "auto");
  assert.equal(native.count, count);
  assert.equal(native.packetCount, count);
  assert(native.clusterCount > 0 && native.clusterCount <= 4000);
  assert.equal(native.actualNativeClusterPoints, native.clusterCount);
  assert(native.cesiumEntities < 4000);
  assert(native.representativeEvents <= 20000);
  assert(webgpu ? native.webgpu : native.webgl2, "Wrong renderer selected");
  assert.equal(native.displayDiagnostics.renderer, webgpu ? "cesium-webgpu" : "cesium-webgl2");
  report.device = native.device;
  report.softwareRenderer = native.fallbackAdapter || (native.device ? /swiftshader|llvmpipe|software|basic render|warp/i.test(native.device) : null);
  if (process.env.CHRONOSCOPE_QA_HARDWARE === "1")
    assert.equal(report.softwareRenderer, false, `Hardware rendering unconfirmed: ${native.device}`);
  check(
    "Actual default Cesium display uses bounded native collections, not a million Entities",
    native,
  );
  // Filter changes reuse the GPU collections. Every hit must still resolve
  // to the current bin, including after shrinking and expanding the packet.
  const reuse = await page.evaluate(async () => {
    const app = window.__chronoscope;
    const layer = app.view.displayLayer;
    const { points, labels, packet, options } = layer;
    const checks = [];
    try {
      for (const bins of [packet.bins.slice(1, 19).reverse(), packet.bins]) {
        await layer.set({ ...packet, bins }, options);
        await app.sceneIdle();
        checks.push({
          kept: points === layer.points && labels === layer.labels,
          points: points.length === bins.length &&
            bins.every((bin, i) => points.get(i).id.bin === bin),
          labels: Array.from({ length: labels.length }, (_, i) => labels.get(i))
            .every(label => bins.includes(label.id.bin) && label.text === label.id.bin.count.toLocaleString()),
        });
      }
    } finally {
      await layer.set(packet, options);
      await app.sceneIdle();
    }
    return checks;
  });
  assert(reuse.every(row => row.kept && row.points && row.labels));
  check("Cluster slots and labels track the latest bin identities", reuse);
  const frame = async (show) =>
    page.evaluate(async (show) => {
      const v = window.__chronoscope.view;
      v.displayLayer.points.show = show;
      v.displayLayer.labels.show = show;
      v.viewer.scene.requestRender();
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
      v.requestRender();
      v.viewer.render();
      return v.viewer.canvas.toDataURL("image/png").split(",")[1];
    }, show);
  const hidden = PNG.sync.read(Buffer.from(await frame(false), "base64"));
  const shownBuffer = Buffer.from(await frame(true), "base64"),
    shown = PNG.sync.read(shownBuffer);
  let changed = 0,
    colored = 0;
  for (let i = 0; i < shown.data.length; i += 4) {
    if (
      Math.abs(shown.data[i] - hidden.data[i]) +
        Math.abs(shown.data[i + 1] - hidden.data[i + 1]) +
        Math.abs(shown.data[i + 2] - hidden.data[i + 2]) >
      60
    )
      changed++;
    if (
      Math.max(shown.data[i], shown.data[i + 1], shown.data[i + 2]) -
        Math.min(shown.data[i], shown.data[i + 1], shown.data[i + 2]) >
      50
    )
      colored++;
  }
  assert(
    changed > 300,
    `Cluster rendering should change visible canvas pixels; got ${changed}`,
  );
  fs.writeFileSync(path.join(out, "million-clusters-canvas.png"), shownBuffer);
  await page.screenshot({ path: path.join(out, "million-clusters-app.png") });
  check("Native cluster layer produces visible nonblank canvas pixels", {
    width: shown.width,
    height: shown.height,
    clusterChangedPixels: changed,
    coloredPixels: colored,
  });
  const evidence = await page.evaluate(() => {
    const v = window.__chronoscope.view;
    v.rebuild(true, undefined, false);
    const id = v.renderPoints[0].id;
    const hidden = v.glyphById.size;
    v.setSelection([id]);
    const selected = v.glyphById.get(id)?.show;
    v.setSelection([]);
    v.rebuild(true, undefined, false);
    const options = v.display;
    v.setDisplayOptions({ ...options, mode: "points" });
    const restored = v.glyphById.size === v.renderPoints.length && v.glyphById.get(id)?.show;
    v.setDisplayOptions(options);
    return { hidden, selected, restored };
  });
  assert.deepEqual(evidence, { hidden: 0, selected: true, restored: true });
  check("Cluster rebuilds defer hidden markers and restore them for selection and Points", evidence);
  const tracks = await page.evaluate(async () => {
    const app = window.__chronoscope, v = app.view;
    await app.sceneIdle();
    await v.screenshot();
    // Compare the same map packet after a full build and after reusing
    // perturbed lines. Check every vertex and uniform in draw order.
    v.rebuild(true, undefined, false);
    const snapshot = () => JSON.stringify(v.trailBatches.map(({ line, kind }) =>
      [kind, line.width, line.show, line.material.uniforms.color, line.positions]));
    const expected = snapshot(), prior = v.trailBatches;
    const packet = { sorted: v.trailOrder, edges: v.mapTrailEdges, byId: v.pointById, current: () => true };
    const active = prior.filter(b => b.ready);
    for (const { line } of active) {
      line.positions = line.positions.slice().reverse();
      line.material.uniforms.color.alpha = 0;
    }
    // Keep the two draws in one task so an idle camera refresh cannot
    // replace the collection between the perturbation and the comparison.
    v.requestRender();
    v.viewer.render();
    const changed = expected !== snapshot();
    v.trailRenderKey = "";
    v.rebuildTrails(packet);
    v.requestRender();
    v.viewer.render();
    const kept = v.trailBatches.every((b, i) => b.line === prior[i].line);
    const matches = expected === snapshot();
    const shorter = packet.edges.slice(0, 1);
    v.trailRenderKey = "";
    v.rebuildTrails({ ...packet, edges: shorter });
    const trimmed = v.trails.length;
    v.rebuild(true, undefined, false);
    return { changed, kept, matches, trimmed, active: active.length };
  });
  assert(tracks.active > 1 && tracks.changed && tracks.kept && tracks.matches && tracks.trimmed === 2, JSON.stringify(tracks));
  check("Reused trail slots match full map geometry and trim stale chains", tracks);
  stage = "save";
  const workspace = path.join(dir, "scale.timescope");
  const selectedIds = ["1", String(count)];
  await api("select", { ids: selectedIds });
  await timed("saveWorkspace", () => api("save", { path: workspace }));
  report.disk.workspaceBytes = fs.statSync(workspace).size;
  await api("select", { ids: [] });
  const [lo, hi] = snapshot.time_bounds;
  await api("filter", { filter: { start: lo, end: lo + (hi - lo) * 0.1 } });
  stage = "playback";
  report.playback = await timed("playbackWithSetupAndPause", measurePlayback);
  const play = report.playback;
  assert(play.initial.playing && play.final.playing && play.initial.time !== play.final.time);
  assert(play.frames > 1 && play.distinctRenderedWindows > 1);
  assert(play.visibleAfterPause > 0 && play.visibleAfterPause < count);
  check("Cesium renders advancing playback windows over the imported dataset", play);

  stage = "reopen";
  await page.goto("about:blank");
  await timed("reopenWorkspace", () => api("open", { path: workspace }));
  const restored = await api("snapshot", { compact: true, selection_limit: 2 });
  assert.equal(restored.count, count);
  assert.equal(restored.visible, count);
  assert.deepEqual(restored.selected, selectedIds);
  await timed("reopenedDisplay", async () => {
    await page.goto(url + "/#token=" + token);
    await page.waitForFunction((rows) => {
      const app = window.__chronoscope;
      return app?.snapshot?.count === rows && !app.busy &&
        app.view.displayLayer.packet?.count === rows && app.view.displayLayer.diagnostics.clusterPoints > 0;
    }, count);
    await page.evaluate(() => window.__chronoscope.sceneIdle());
  });
  check("Reopen restores all rows, original selection and clustered display", {
    count: restored.count, selected: restored.selected, bytes: report.disk.workspaceBytes,
  });
  const processes = await cdp.send("SystemInfo.getProcessInfo");
  if (gpuMonitor) {
    const { pid, samples } = report.memory.gpu;
    assert(processes.processInfo.some((p) => Number(p.id) === pid), "GPU process restarted");
    const active = samples.filter((s) => s.time >= play.startedAt && s.time <= play.endedAt);
    report.memory.gpu.playbackSamples = active.length;
    assert(active.length >= 2 && active.some((s) => s.dedicatedBytes || s.sharedBytes),
      "Playback GPU memory counters unavailable");
    report.memory.gpu.peakPlaybackDedicatedBytes = Math.max(...active.map((s) => s.dedicatedBytes));
    report.memory.gpu.peakPlaybackSharedBytes = Math.max(...active.map((s) => s.sharedBytes));
  }
  report.memory.chromiumProcesses = processes.processInfo.map((p) => ({
    type: p.type,
    pid: Number(p.id),
    ...processMemory(Number(p.id)),
    cpuTimeSeconds: p.cpuTime,
  }));
  report.memory.chromiumSummedRssBytes = process.platform !== "linux" ? null : report.memory.chromiumProcesses.reduce(
    (n, p) => n + (p.rssBytes || 0),
    0,
  );
  report.memory.rustEnd = processMemory(server.pid);
  assert.equal(report.publicRequests, 0);
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (e) {
  report.failure = e.stack || String(e);
  console.error(report.failure);
  if (page)
    try {
      await page.screenshot({ path: path.join(out, "failure.png") });
    } catch {}
} finally {
  clearInterval(monitor);
  gpuMonitor?.kill();
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([
      once(server, "exit"),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
  }
  report.disk.finalFreeBytes = free();
  report.disk.approximateConsumedBytes =
    report.disk.initialFreeBytes - report.disk.finalFreeBytes;
  report.finished = new Date().toISOString();
  save();
}
process.exitCode = report.passed ? 0 : 1;
