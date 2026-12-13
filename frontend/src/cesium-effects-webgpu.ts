/// <reference types="@webgpu/types" />
import type { GroundEffectRequest } from "./cesium-effects-math";
import { heatColorStops } from "./display-math";
import shader from "./cesium-effects.wgsl?raw";

const side = 512;
const pixels = side * side;
const header = (4 + 256) * 4; // Four statistics and a 256-entry radix histogram.
const outputSize = header + pixels * 4;
export interface GroundTile {
  device: GPUDevice;
  buffer: GPUBuffer;
  width: number;
  height: number;
  offset: number;
  release(): void;
}

export interface GroundFrame {
  tile: GroundTile;
  peak: number;
  ceiling: number;
  exposure: number;
  readbackBytes: number;
}

const kernels = [
  "scatter",
  "heatX",
  "heatY",
  "emitX",
  "emitY",
  "histogram",
  "selectByte",
  "glowX",
  "glowY",
  "compose",
] as const;
type Kernel = (typeof kernels)[number];

async function prepare(device: GPUDevice) {
  const module = device.createShaderModule({
    label: "TimeScope ground effects",
    code: shader
      .replace(
        "/*HEAT_STOPS*/",
        heatColorStops.map((rgb) => `vec3f(${rgb})`).join(","),
      )
      .replaceAll("/*LAST_STOP*/", `${heatColorStops.length - 1}u`),
  });
  const bindings = device.createBindGroupLayout({
    entries: Array.from({ length: 8 }, (_, binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: {
        type:
          binding === 0
            ? "uniform"
            : binding === 1
              ? "read-only-storage"
              : "storage",
      },
    })),
  });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindings] });
  const pipelines = new Map<Kernel, GPUComputePipeline>();
  await Promise.all(
    kernels.map(async (entryPoint) => {
      pipelines.set(
        entryPoint,
        await device.createComputePipelineAsync({
          layout,
          compute: { module, entryPoint },
        }),
      );
    }),
  );
  return { bindings, pipelines };
}

// Reuse compiled kernels between layers. All mutable storage stays local to
// the display layer, whose rebuild queue serializes requests and drops stale work.
const programs = new WeakMap<GPUDevice, ReturnType<typeof prepare>>();

export class GroundCompute {
  private buffers: GPUBuffer[] = [];
  private input = new Float32Array(0);
  private groups = new WeakMap<GPUBuffer, GPUBindGroup>();
  private spare?: GPUBuffer;
  private disposed = false;

  constructor(private device: GPUDevice) {}

  private allocate(count: number) {
    if (this.buffers.length && this.input.length >= count * 4) return;
    this.groups = new WeakMap();
    for (const buffer of this.buffers) buffer.destroy();
    const capacity = 2 ** Math.ceil(Math.log2(Math.max(2048, count)));
    this.input = new Float32Array(capacity * 4);
    const { STORAGE, UNIFORM, COPY_DST, MAP_READ } = GPUBufferUsage;
    this.buffers = [];
    const add = (size: number, usage: number) =>
      this.buffers.push(this.device.createBuffer({ size, usage }));
    add(48, UNIFORM | COPY_DST);
    add(this.input.byteLength, STORAGE | COPY_DST);
    add(pixels * 8, STORAGE | COPY_DST);
    for (let i = 0; i < 4; ++i) add(pixels * 4, STORAGE);
    add(8, MAP_READ | COPY_DST);
  }

  // An imagery provider may request its tile again after a pan or a zoom.
  // The two sides of a fade need independently owned immutable pixels.
  private acquire(): GroundTile {
    const device = this.device;
    const buffer =
      this.spare ??
      device.createBuffer({
        size: outputSize,
        usage:
          GPUBufferUsage.STORAGE |
          GPUBufferUsage.COPY_SRC |
          GPUBufferUsage.COPY_DST,
      });
    this.spare = undefined;
    let owned = true;
    return {
      device,
      buffer,
      width: side,
      height: side,
      offset: header,
      release: () => {
        if (!owned) return;
        owned = false;
        if (this.disposed || this.spare) buffer.destroy();
        else this.spare = buffer;
      },
    };
  }

  async render(r: GroundEffectRequest): Promise<GroundFrame | undefined> {
    if (r.width !== side || r.height !== side || r.points.length > 1_000_000)
      return;
    const device = this.device;
    let program = programs.get(device);
    if (!program) {
      program = prepare(device);
      programs.set(device, program);
    }
    const { bindings, pipelines } = await program;
    if (this.disposed) return;
    let tile: GroundTile | undefined;
    const needStats = r.heat || (r.bloom && r.bloomExposure === undefined);
    try {
      // Always close error scopes before yielding control over this shared device.
      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");
      let errors: Promise<(GPUError | null)[]>;
      let staging: GPUBuffer;
      try {
        this.allocate(r.points.length);
        const [params, points, raster] = this.buffers;
        staging = this.buffers[7];
        tile = this.acquire();
        const result = tile.buffer;
        let group = this.groups.get(result);
        if (!group) {
          group = device.createBindGroup({
            layout: bindings,
            entries: [...this.buffers.slice(0, 7), result].map(
              (buffer, binding) => ({ binding, resource: { buffer } }),
            ),
          });
          this.groups.set(result, group);
        }
        let n = 0;
        for (const { x, y, weight, count } of r.points) {
          if (!Number.isFinite(x + y) || x < -1 || x > 2 || y < -1 || y > 2)
            continue;
          this.input[n++] = x * (side - 1);
          this.input[n++] = y * (side - 1);
          this.input[n++] = Number.isFinite(weight) ? Math.max(0, weight) : 0;
          this.input[n++] = Number.isFinite(count) ? Math.max(0, count) : 0;
        }
        const radius = (v: number) => Math.max(1, Math.floor(v));
        device.queue.writeBuffer(
          params,
          0,
          new Float32Array([
            radius(r.heatRadius),
            radius(r.heatRadiusY),
            r.heatMaximum ?? 0,
            +r.heat,
            radius(r.bloomRadius),
            radius(r.bloomRadiusY),
            r.bloomStrength,
            Math.max(0, Math.min(1, r.bloomThreshold)),
            r.bloomExposure ?? 0,
            +r.bloom,
            n / 4,
            0,
          ]),
        );
        if (n) device.queue.writeBuffer(points, 0, this.input, 0, n);
        const encoder = device.createCommandEncoder();
        encoder.clearBuffer(raster);
        encoder.clearBuffer(result, 0, header);
        const pass = encoder.beginComputePass();
        pass.setBindGroup(0, group);
        const dispatch = (name: Kernel, groups = side) => {
          pass.setPipeline(pipelines.get(name)!);
          pass.dispatchWorkgroups(groups);
        };
        if (n) dispatch("scatter", Math.ceil(n / 256));
        if (r.heat) {
          dispatch("heatX");
          dispatch("heatY");
        }
        if (r.bloom) {
          dispatch("emitX");
          dispatch("emitY");
          if (r.bloomExposure === undefined) {
            for (let byte = 0; byte < 4; ++byte) {
              dispatch("histogram", pixels / 256);
              dispatch("selectByte", 1);
            }
          }
          dispatch("glowX");
          dispatch("glowY");
        }
        dispatch("compose", pixels / 256);
        pass.end();
        if (needStats) encoder.copyBufferToBuffer(result, 0, staging, 0, 8);
        device.queue.submit([encoder.finish()]);
      } finally {
        errors = Promise.all([device.popErrorScope(), device.popErrorScope()]);
      }
      const [validation, memory] = await errors;
      if (validation || memory)
        throw new Error((validation ?? memory)!.message);
      if (this.disposed) return;
      let peak = 0,
        exposure = r.bloomExposure ?? 1;
      if (needStats) {
        await staging.mapAsync(GPUMapMode.READ);
        try {
          const stats = new Float32Array(staging.getMappedRange());
          peak = stats[0];
          if (r.bloom && r.bloomExposure === undefined)
            exposure = stats[1] || 1;
          if (!Number.isFinite(peak + exposure))
            throw new Error("Ground raster exceeds GPU precision");
        } finally {
          staging.unmap();
        }
      }
      const frame = {
        tile,
        peak,
        exposure,
        readbackBytes: needStats ? 8 : 0,
        ceiling: r.heatMaximum && r.heatMaximum > 0 ? r.heatMaximum : peak || 1,
      };
      tile = undefined;
      return frame;
    } finally {
      tile?.release();
    }
  }

  destroy() {
    this.disposed = true;
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
    this.spare?.destroy();
    this.spare = undefined;
    this.groups = new WeakMap();
  }
}
