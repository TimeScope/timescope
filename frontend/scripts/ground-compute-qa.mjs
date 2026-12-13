// Compare the real WGSL pipelines against the existing Float64 worker math.
// Run with npm run qa:ground-compute and a WebGPU-capable Chrome installation.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { browserOptions } from "./qa-config.mjs";

const modules = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { GroundCompute } from "./src/cesium-effects-webgpu";
      export { renderGroundEffects } from "./src/cesium-effects-math";
    `,
  },
  bundle: true,
  loader: { ".wgsl": "text" },
  write: false,
  globalName: "testEffects",
});
const browser = await chromium.launch(
  browserOptions(process.env, process.platform, { hardware: true }),
);
try {
  const page = await browser.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  await page.route("https://localhost/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Ground effects</title>",
    }),
  );
  await page.goto("https://localhost/");
  await page.addScriptTag({ content: modules.outputFiles[0].text });
  const report = await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter || adapter.info.isFallbackAdapter)
      throw new Error("Hardware WebGPU required");
    const device = await adapter.requestDevice();
    const errors = [];
    device.addEventListener("uncapturederror", (event) =>
      errors.push(event.error.message),
    );
    const { GroundCompute, renderGroundEffects } = testEffects;
    const compute = new GroundCompute(device);
    let seed = 3327;
    const rand = () =>
      (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const points = Array.from({ length: 1900 }, (_, i) => ({
      x: rand(),
      y: rand(),
      weight: rand() * 18,
      count: 1 + (i % 27),
    }));
    const base = {
      width: 512,
      height: 512,
      points,
      heat: true,
      heatRadius: 8.5,
      heatRadiusY: 12,
      heatMaximum: null,
      bloom: true,
      bloomRadius: 18.75,
      bloomRadiusY: 21,
      bloomThreshold: 0.47,
      bloomStrength: 1.1,
    };
    const cases = {
      mixed: {},
      heat: { bloom: false },
      bloom: { heat: false },
      pinned: { heatMaximum: 30, bloomExposure: 12 },
      corners: {
        points: [0, 1, 0.5, -0.001, 1.001].map((x) => ({
          x,
          y: 1 - x,
          weight: 4,
          count: 5,
        })),
      },
      overlap: {
        points: Array.from({ length: 3000 }, () => ({
          x: 0.25,
          y: 0.75,
          count: 100,
          weight: 0.25,
        })),
      },
      wide: {
        heatRadius: 256,
        heatRadiusY: 1,
        bloomRadius: 85,
        bloomRadiusY: 33,
        bloomThreshold: 0,
      },
      empty: { points: [] },
      reset: {
        points: [{ x: 0.36, y: 0.56, weight: 1, count: 1 }],
        bloom: false,
      },
    };
    // Only this oracle reads pixels back. The viewer hands the buffer
    // straight to the imagery provider once per frame.
    const readTile = async (tile) => {
      const size = tile.width * tile.height * 4;
      const out = device.createBuffer({
        size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(tile.buffer, tile.offset, out, 0, size);
        device.queue.submit([encoder.finish()]);
        await out.mapAsync(GPUMapMode.READ);
        return new Uint8Array(out.getMappedRange().slice(0));
      } finally {
        out.destroy();
      }
    };
    const checks = [];
    let previous;
    for (const [name, config] of Object.entries(cases)) {
      const r = { ...base, ...config };
      const start = performance.now();
      const b = await compute.render(r);
      await device.queue.onSubmittedWorkDone();
      const mid = performance.now();
      b.image = await readTile(b.tile);
      if (b.readbackBytes !== (r.heat || r.bloomExposure === undefined ? 8 : 0))
        throw Error("Unexpected readback");
      if (previous) {
        const pixels = await readTile(previous.tile);
        if (
          previous.tile.buffer === b.tile.buffer ||
          !pixels.every((x, i) => x === previous.image[i])
        )
          throw Error(
            "A later compute dispatch overwrote the active imagery tile",
          );
        previous.tile.release();
      }
      previous = b;
      const cpuStart = performance.now();
      const a = renderGroundEffects(r);
      const end = performance.now();
      let max = 0,
        mean = 0,
        changed = 0;
      for (let i = 0; i < a.image.length; ++i) {
        const c = i | 3;
        const diff = Math.abs(
          a.image[i] * (i === c ? 1 : a.image[c] / 255) -
            b.image[i] * (i === c ? 1 : b.image[c] / 255),
        );
        max = Math.max(max, diff);
        mean += diff;
        if (diff > 1) ++changed;
      }
      const error = (k) => Math.abs(a[k] - b[k]) / Math.max(1, Math.abs(a[k]));
      checks.push({
        name,
        gpuMs: mid - start,
        cpuMs: end - cpuStart,
        max,
        mean: mean / a.image.length,
        changed,
        peak: error("peak"),
        ceiling: error("ceiling"),
        exposure: error("exposure"),
      });
    }
    previous.tile.release();
    const samples = { cpu: [], gpu: [] };
    for (let i = 0; i < 12; i++) {
      const r = { ...base, heat: false, bloomExposure: 12 };
      const order = i % 2 ? ["cpu", "gpu"] : ["gpu", "cpu"];
      for (const which of order) {
        const t = performance.now();
        if (which === "cpu") renderGroundEffects(r);
        else {
          const b = await compute.render(r);
          if (b.readbackBytes !== 0)
            throw Error("Fixed bloom should not map a buffer");
          await device.queue.onSubmittedWorkDone();
          b.tile.release();
        }
        samples[which].push(performance.now() - t);
      }
    }
    compute.destroy();
    await device.queue.onSubmittedWorkDone();
    device.destroy();
    return {
      device: adapter.info.description || adapter.info.architecture,
      checks,
      errors,
      samples,
    };
  });
  console.log(JSON.stringify(report, null, 2));
  assert.deepEqual(report.errors, []);
  for (const c of report.checks) {
    assert(c.mean < 0.025 && c.max <= 4, `Pixel parity: ${c.name}`);
    assert(
      Math.max(c.peak, c.ceiling, c.exposure) < 0.001,
      `Legend parity: ${c.name}`,
    );
  }
} finally {
  await browser.close();
}
