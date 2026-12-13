import {
  Cartesian2,
  Cartesian3,
  Color,
  ClassificationType,
  EllipsoidalOccluder,
  Ellipsoid,
  GeometryInstance,
  GroundPrimitive,
  LabelCollection,
  LabelStyle,
  PerInstanceColorAppearance,
  PointPrimitiveCollection,
  PolygonGeometry,
  PolygonHierarchy,
  Primitive,
  Rectangle,
  SingleTileImageryProvider,
  ColorGeometryInstanceAttribute,
  HorizontalOrigin,
  VerticalOrigin,
  type ImageryLayer,
  type Viewer,
} from "cesium";
import type {
  DisplayBin,
  DisplayCell,
  DisplayOptions,
  DisplayPacket,
} from "./display-options";
import { heatColor, heatColorStops } from "./display-math";
import { fixedDensityMaximum } from "./display-options";
import "./density-legend.css";
import { entityColor } from "./types";
import { eventCircleOutline } from "./scene-appearance";
import type { GroundEffectRequest, GroundEffectResult } from "./cesium-effects-math";
import type {GroundFrame, GroundTile} from "./cesium-effects-webgpu";
import { CanvasAtlasProvider } from "./canvas-atlas-provider";

declare const __TIMESCOPE_WEBGPU__: boolean;

// Standard Cesium types are shared with the WebGL-only build.
const gpuProvider = (SingleTileImageryProvider as typeof SingleTileImageryProvider & {
  fromGpuBuffer?(options: GroundTile & { rectangle: Rectangle }): SingleTileImageryProvider;
}).fromGpuBuffer;

export interface CesiumDisplayContext {
  viewer: Viewer;
  host: HTMLElement;
  controlsHost: HTMLElement;
  mode: string;
  bounds: number[];
  lo: number;
  hi: number;
  timeHeight: number;
  theme: string;
  selected: Set<string>;
  position(
    lat: number,
    lon: number,
    time?: number,
    groundOnly?: boolean,
  ): Cartesian3;
  groundHeight(lat: number, lon: number): number;
  project(position: Cartesian3): Cartesian2 | undefined;
  requestRender(): void;
  setSelection?(ids: string[]): void;
  mapZoom?(): number;
  mapProjector?(): ((lon: number, lat: number) => { x: number; y: number } | undefined) | undefined;
  terrainGeneration?: number;
  exaggeration?: number;
  globeTime?: boolean;
  globeTimeScale?: number;
}
interface HexPick {
  kind: "cluster";
  bin: DisplayBin;
}
interface HexDensity {
  primitive: GroundPrimitive;
  picks: Map<string, HexPick>;
  terrainGeneration: number | undefined;
  exaggeration: number | undefined;
}
interface Hit {
  bin: DisplayBin;
  x: number;
  y: number;
  r: number;
}

/** Bounded Cesium primitives for exact backend cells, never per-source Entities. */
export class DisplayLayer {
  packet: DisplayPacket | null = null;
  visibleDensityMaximum: number | null = null;
  private densityLegend = document.createElement("aside");
  private densityLegendTicks = document.createElement("div");
  private densityLegendFixed = false;
  active = false;
  options!: DisplayOptions;
  /** Ground bloom is an overlay; only a summary representation replaces events. */
  get replacesEvents() {
    return (
      this.active &&
      !this.options.bloom &&
      this.options.mode !== "heatmap" &&
      this.options.mode !== "points" &&
      (this.options.mode !== "auto" || !!this.packet?.aggregated)
    );
  }
  hits: Hit[] = [];
  /** Public diagnostics describe real Cesium resources, useful to MCP/UI tests. */
  diagnostics = {
    renderer: "cesium-webgl2",
    groundOnly: false,
    bloomIsolation: "event-layer-only",
    clusterPoints: 0,
    clusterLabels: 0,
    densityInstances: 0,
    atlasLayers: 0,
    rasterWidth: 0,
    rasterHeight: 0,
    heatPeak: 0,
    heatCeiling: 0,
    pending: false,
    error: "",
    workerStarts: 0,
    groundEffectBuilds: 0,
    computeBuilds: 0,
    computeReadbackBytes: 0,
    liveGpuTiles: 0,
    computeFallbacks: 0,
    computeError: "",
    optimizedPlayback: false,
  };
  private points?: PointPrimitiveCollection;
  private labels?: LabelCollection;
  private densityPrimitive?: Primitive;
  private hexDensity?: HexDensity;
  private atlas?: ImageryLayer;
  private gpuTiles = new WeakMap<ImageryLayer, GroundTile>();
  private worker?: Worker;
  private compute?: import("./cesium-effects-webgpu").GroundCompute;
  private computeDisabled = false;
  private lastComputeMs = Infinity;
  get fastGroundEffects() {
    return !!this.compute && this.lastComputeMs < 32;
  }
  private generation = 0;
  private disposed = false;
  private cameraTimer?: ReturnType<typeof setTimeout>;
  private effectScale = 0;
  private finishWorker?: () => void;
  private renderKey = "";
  private requestedKey = "";
  private pendingRebuild?: Promise<void>;
  private playback = false;
  private optimizedPlayback = false;
  setOptimizedPlayback(active: boolean) {
    if (this.optimizedPlayback === active) return;
    this.optimizedPlayback=active; this.diagnostics.optimizedPlayback=active;
    this.renderKey="";
    if (!active && this.worker && !this.finishWorker) { this.worker.terminate(); this.worker=undefined; }
  }
  private exposure?: number;
  private transitionFrame = 0;
  private transitionTimer?: ReturnType<typeof setTimeout>;
  private finishTransition?: () => void;
  private nextAtlas?: ImageryLayer;
  setPlayback(active: boolean) {
    if (this.playback === active) return;
    this.playback = active;
    this.exposure = undefined;
    this.renderKey = "";
  }
  constructor(private view: CesiumDisplayContext) {
    const title = document.createElement("strong");
    title.textContent = "Events per cell";
    const ramp = document.createElement("div");
    ramp.className = "density-legend-ramp";
    const stops = heatColorStops.map(rgb => `rgb(${rgb.join(" ")})`);
    ramp.style.backgroundImage = `linear-gradient(90deg, ${stops.join(", ")})`;
    ramp.setAttribute("aria-hidden", "true");
    this.densityLegend.className = "density-legend";
    this.densityLegend.setAttribute("aria-label", title.textContent);
    this.densityLegend.hidden = true;
    this.densityLegendTicks.className = "density-legend-ticks";
    this.densityLegend.append(title, ramp, this.densityLegendTicks);
    this.view.controlsHost.append(this.densityLegend);
  }

  private updateDensityLegend(maximum: number | null, fixed = false) {
    const previous = this.visibleDensityMaximum;
    if (previous === maximum && this.densityLegendFixed === fixed) return;
    this.visibleDensityMaximum = maximum;
    this.densityLegendFixed = fixed;
    this.densityLegend.hidden = maximum === null;
    if (maximum !== null) {
      const values = [0, maximum / 2, fixed ? Math.ceil(maximum) : maximum];
      this.densityLegendTicks.replaceChildren(...values.map((value, index) => {
        const tick = document.createElement("span");
        tick.textContent = value.toLocaleString(undefined, { maximumSignificantDigits: 8 }) +
          (fixed && index === 2 ? "+" : "");
        return tick;
      }));
    }
    if ((previous === null) !== (maximum === null))
      this.view.host.dispatchEvent(new Event("density-scale-availability"));
  }
  private clear(keepAtlas = false, keepHexDensity = false, keepClusters = false) {
    if (!keepAtlas) {
      cancelAnimationFrame(this.transitionFrame);
      clearTimeout(this.transitionTimer);
      this.finishTransition?.();
      this.finishTransition = undefined;
      if (this.nextAtlas) {
        this.retireAtlas(this.nextAtlas);
        this.nextAtlas = undefined;
      }
    }
    this.generation++;
    if (!keepAtlas && this.compute) {
      this.compute.destroy();
      this.compute = undefined;
    }
    if (!keepAtlas || !this.optimizedPlayback) { this.worker?.terminate(); this.worker=undefined; }
    this.finishWorker?.();
    this.finishWorker = undefined;
    clearTimeout(this.cameraTimer);
    const scene = this.view.viewer.scene;
    if (!keepClusters) {
      if (this.points) scene.primitives.remove(this.points);
      if (this.labels) scene.primitives.remove(this.labels);
      this.points = undefined;
      this.labels = undefined;
    }
    if (this.densityPrimitive) scene.primitives.remove(this.densityPrimitive);
    this.densityPrimitive = undefined;
    if (this.hexDensity && !keepHexDensity) {
      scene.groundPrimitives.remove(this.hexDensity.primitive);
      this.hexDensity = undefined;
    }
    if (this.atlas && !keepAtlas) {
      this.retireAtlas(this.atlas);
      this.atlas = undefined;
    }
    this.hits = [];
    Object.assign(this.diagnostics, {
      clusterPoints: 0,
      clusterLabels: 0,
      densityInstances: 0,
      atlasLayers: this.atlas ? 1 : 0,
      rasterWidth: this.atlas ? this.diagnostics.rasterWidth : 0,
      rasterHeight: this.atlas ? this.diagnostics.rasterHeight : 0,
      heatPeak: 0,
      heatCeiling: 0,
      pending: false,
      error: "",
    });
  }
  dispose() {
    this.disposed = true;
    this.clear();
    this.densityLegend.remove();
  }
  get updating() {
    return !!this.pendingRebuild;
  }
  set(packet: DisplayPacket | null, options: DisplayOptions): Promise<void> {
    this.packet = packet;
    this.options = options;
    const v = this.view;
    // Cache metadata changes do not change pixels. Include every spatial/style
    // input so terrain, mode, time scaling and selected cells still invalidate.
    const { cache_hit: _cache, revision: _revision, ...visual } = packet || {};
    // Track geometry/style does not affect density, heat or bloom. Keep the
    // current atlas and worker when a user adjusts only a track control.
    const {
      show_tracks: _tracks,
      show_trails: _trails,
      track_opacity: _trackOpacity,
      trail_opacity: _trailOpacity,
      trail_pixels: _pixels,
      trail_gap_minutes: _gap,
      ...layerOptions
    } = options;
    const key = JSON.stringify([
      packet ? visual : null,
      layerOptions,
      v.mode,
      v.bounds,
      v.lo,
      v.hi,
      v.timeHeight,
      v.theme,
      // Custom colors are outside the packet; include their resolved values.
      packet?.bins.map((b) =>
        b.cell.partition === "entity" ? entityColor(b.cell.key, v.theme) : null,
      ),
      v.terrainGeneration,
      v.exaggeration,
      v.globeTime,
      v.globeTimeScale,
    ]);
    this.requestedKey = key;
    if (this.diagnostics.error) this.renderKey = "";
    if (this.pendingRebuild) return this.pendingRebuild;
    if (key === this.renderKey && !this.diagnostics.error)
      return Promise.resolve();
    // Let the current effect reach the screen, then render the newest request.
    // Restarting a worker on every input event starves live slider previews.
    const pending = Promise.resolve().then(async () => {
      try {
        while (!this.disposed && this.requestedKey !== this.renderKey) {
          const current = this.requestedKey;
          await this.rebuild();
          this.renderKey = current;
        }
      } catch (error) {
        this.renderKey = "";
        this.diagnostics.error = String(error);
        throw error;
      } finally {
        this.pendingRebuild = undefined;
      }
    });
    this.pendingRebuild = pending;
    return pending;
  }
  async rebuild() {
    const p = this.packet,
      o = this.options;
    const density = o.mode === "density" && !o.bloom;
    const mapDensity = this.view.mode === "map" && density;
    const fixed = mapDensity ? fixedDensityMaximum(o) : o.heat_max;
    const maximum = fixed ?? (density && p
      ? p.bins.reduce((peak, bin) => Math.max(peak, bin.count), 1)
      : 1);
    if (!mapDensity || !p?.bins.length)
      this.updateDensityLegend(mapDensity && p ? fixed : null, mapDensity && fixed !== null);
    const reuseHexDensity = !!p && mapDensity && this.updateHexDensity(p.bins, maximum);
    const active =
      !!p &&
      (o.bloom || (o.mode !== "points" && (o.mode !== "auto" || p.aggregated)));
    const clusters = active && !!p?.bins.length && !o.bloom && !density && o.mode !== "heatmap";
    this.clear(
      !!p &&
        (o.mode === "heatmap" || o.bloom) &&
        (!!p.bins.length || this.playback),
      reuseHexDensity,
      clusters,
    );
    this.active = active;
    this.diagnostics.groundOnly =
      o.bloom ||
      o.mode === "heatmap" ||
      (o.mode === "density" && this.view.mode !== "space-time");
    this.view.setSelection?.([...this.view.selected]);
    if (!this.active || !p) {
      this.view.requestRender();
      return;
    }
    if (!p.bins.length) {
      if (this.playback && this.atlas) await this.replaceAtlas(undefined);
      this.view.requestRender();
      return;
    }
    if (o.mode === "heatmap" || o.bloom) await this.groundEffects();
    else if (o.mode === "density") {
      if (reuseHexDensity) this.diagnostics.densityInstances = p.bins.length;
      else await this.density(p, maximum);
      if (mapDensity && !this.disposed) this.updateDensityLegend(maximum, fixed !== null);
    } else this.clusters();
    this.cameraChanged();
    this.view.requestRender();
  }

  private color(bin: DisplayBin, maximum: number, alpha = 0.92) {
    if (bin.selected_count)
      return Color.fromBytes(255, 220, 80, Math.round(alpha * 255));
    const c = heatColor(bin.count, maximum);
    return Color.fromBytes(c[0], c[1], c[2], Math.round(alpha * 255));
  }
  private clusters() {
    const p = this.packet!,
      scene = this.view.viewer.scene;
    const { color: outlineColor, width: outlineWidth } = eventCircleOutline(this.view.theme);
    // Keep the font atlas and pick handles alive across moving windows.
    // Reassign ids as well as positions because a slot can change cells.
    const points = this.points ??= scene.primitives.add(new PointPrimitiveCollection());
    const labels = this.labels ??= scene.primitives.add(new LabelCollection({ scene }));
    const selectedColor = Color.fromCssColorString(
      this.view.theme === "light" ? "#7c4b00" : "#ffd27a",
    )!;
    // PointPrimitiveCollection compacts on get() after a removal. Collect
    // the tail before mutating the collection to keep trimming linear.
    const tail = [];
    for (let i = p.bins.length; i < points.length; ++i) tail.push(points.get(i));
    for (const point of tail) points.remove(point);
    const existing = points.length;
    // Thousands of cells usually share a small palette. Point setters copy
    // the supplied color, so parse each CSS value only once per packet.
    const palette = new Map<string, Color>();
    for (let i = 0; i < p.bins.length; ++i) {
      const bin = p.bins[i];
      const position = this.view.position(
        bin.latitude, bin.longitude, (bin.first_time + bin.last_time) / 2,
      );
      const pixelSize = 2 * Math.min(27, 10 + Math.log2(bin.count + 1) * 1.3);
      const css = entityColor(bin.cell.key, this.view.theme);
      let color = palette.get(css);
      if (!color) {
        color = Color.fromCssColorString(css) || Color.CYAN;
        palette.set(css, color);
      }
      const edge = bin.selected_count ? selectedColor : outlineColor;
      const id = { kind: "cluster", bin };
      if (i < existing) {
        const point = points.get(i);
        point.position = position;
        point.pixelSize = pixelSize;
        point.color = color;
        point.outlineColor = edge;
        point.outlineWidth = outlineWidth;
        point.id = id;
      } else {
        points.add({position, pixelSize, color, outlineColor: edge, outlineWidth, id});
      }
    }
    const largest = p.bins
      .filter((b) => b.count > 1)
      .sort((a, b) => b.count - a.count)
      .slice(0, 80);
    while (labels.length > largest.length) labels.remove(labels.get(labels.length - 1));
    for (let i = 0; i < largest.length; ++i) {
      const bin = largest[i];
      const position = this.view.position(
        bin.latitude, bin.longitude, (bin.first_time + bin.last_time) / 2,
      );
      const text = bin.count.toLocaleString();
      const id = { kind: "cluster", bin };
      if (i < labels.length) {
        const label = labels.get(i);
        label.position = position;
        label.text = text;
        label.id = id;
      } else {
        labels.add({
          position, text, id,
          font: "bold 12px sans-serif",
          fillColor: Color.WHITE,
          outlineColor: Color.BLACK,
          outlineWidth: 3,
          style: LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: HorizontalOrigin.CENTER,
          verticalOrigin: VerticalOrigin.CENTER,
        });
      }
    }
    this.diagnostics.clusterPoints = p.bins.length;
    this.diagnostics.clusterLabels = largest.length;
  }
  cameraChanged() {
    if (!this.active || !this.packet || this.disposed) return;
    const width = this.view.host.clientWidth,
      height = this.view.host.clientHeight;
    const occluder = new EllipsoidalOccluder(
      Ellipsoid.WGS84,
      this.view.viewer.camera.positionWC,
    );
    const globe = this.view.mode === "globe";
    this.hits = [];
    const ground =
      this.options.bloom ||
      this.options.mode === "heatmap" ||
      (this.options.mode === "density" && this.view.mode !== "space-time");
    const flat = this.view.mapProjector?.();
    for (const bin of this.packet.bins) {
      let pixel = flat?.(bin.longitude, bin.latitude);
      if (!pixel) {
        const position = this.view.position(
          bin.latitude,
          bin.longitude,
          (bin.first_time + bin.last_time) / 2,
          ground,
        );
        if (globe && !occluder.isPointVisible(position)) continue;
        pixel = this.view.project(position);
      }
      if (
        !pixel ||
        pixel.x < -30 ||
        pixel.x > width + 30 ||
        pixel.y < -30 ||
        pixel.y > height + 30
      )
        continue;
      this.hits.push({
        bin,
        x: pixel.x,
        y: pixel.y,
        r: ground ? 8 : Math.min(27, 10 + Math.log2(bin.count + 1) * 1.3),
      });
    }
    // Labels are actual GPU glyphs. Suppress overlapping count strings while
    // retaining every count primitive and its exact cell membership.
    if (this.labels) {
      const occupied = new Set<string>();
      for (let i = 0; i < this.labels.length; i++) {
        const label = this.labels.get(i),
          pixel = this.view.project(label.position);
        const key = pixel
          ? `${Math.round(pixel.x / 55)}:${Math.round(pixel.y / 30)}`
          : "";
        label.show = !!pixel && !occupied.has(key);
        if (label.show) occupied.add(key);
      }
    }
    if (this.options.mode === "heatmap" || this.options.bloom) {
      const scale = this.metresPerPixel();
      if (
        this.effectScale &&
        Math.abs(Math.log(scale / this.effectScale)) > Math.log(1.2)
      ) {
        clearTimeout(this.cameraTimer);
        this.cameraTimer = setTimeout(() => {
          if (!this.disposed && this.active) {
            this.renderKey = "";
            void this.set(this.packet, this.options);
          }
        }, 180);
      }
    }
  }
  pick(clientX: number, clientY: number) {
    const rect = this.view.host.getBoundingClientRect();
    let nearest: DisplayBin | undefined,
      distance = Infinity;
    for (const hit of this.hits) {
      const d = Math.hypot(
        clientX - rect.left - hit.x,
        clientY - rect.top - hit.y,
      );
      if (d <= hit.r && d < distance && !hit.bin.cell.hex_id) {
        nearest = hit.bin;
        distance = d;
      }
    }
    return nearest;
  }
  get hasHexDensity() {
    return !!this.hexDensity;
  }
  inBox(x0: number, y0: number, x1: number, y1: number): DisplayCell[] {
    const r = this.view.host.getBoundingClientRect();
    return this.hits
      .filter(
        (h) =>
          h.x + r.left >= x0 &&
          h.x + r.left <= x1 &&
          h.y + r.top >= y0 &&
          h.y + r.top <= y1,
      )
      .map((h) => h.bin.cell);
  }
  private metresPerPixel() {
    const v = this.view,
      bounds = this.packet?.bounds || v.bounds;
    const latitude = (bounds[1] + bounds[3]) / 2,
      longitude = (bounds[0] + bounds[2]) / 2;
    // Project a short geodetic baseline through Cesium's actual scene mode.
    // camera.positionWC is projected rather than ECEF in Columbus/2D, so an
    // ECEF bounding sphere would produce a catastrophically oversized kernel.
    const delta = 0.001;
    const origin = v.project(v.position(latitude, longitude, undefined, true));
    const east = v.project(
      v.position(
        latitude,
        Math.min(179.999999, longitude + delta),
        undefined,
        true,
      ),
    );
    if (origin && east) {
      const pixels = Math.hypot(east.x - origin.x, east.y - origin.y);
      const metres =
        111320 *
        Math.max(0.01, Math.cos((latitude * Math.PI) / 180)) *
        Math.abs(Math.min(179.999999, longitude + delta) - longitude);
      if (pixels > 1e-6 && metres > 0) return Math.max(0.01, metres / pixels);
    }
    if (v.mapZoom)
      return Math.max(0.01, 40075016.68557849 / (256 * 2 ** v.mapZoom()));
    return 40075016.68557849 / Math.max(256, v.host.clientWidth);
  }
  private retireAtlas(layer: ImageryLayer) {
    this.view.viewer.imageryLayers.remove(layer, true);
    const tile = this.gpuTiles.get(layer);
    if (tile) {
      this.gpuTiles.delete(layer);
      this.diagnostics.liveGpuTiles--;
      tile.release();
    }
  }

  private async addAtlas(
    source: HTMLCanvasElement | GroundTile,
    bounds: number[],
    generation: number,
  ) {
    if (bounds[2] <= bounds[0] || bounds[1] >= bounds[3]) {
      if ("buffer" in source) source.release();
      return;
    }
    const rectangle = Rectangle.fromDegrees(bounds[0], bounds[1], bounds[2], bounds[3]);
    const provider = "buffer" in source
      ? gpuProvider!({...source, rectangle})
      : this.optimizedPlayback ? new CanvasAtlasProvider(source, bounds) :
        await SingleTileImageryProvider.fromUrl(source.toDataURL("image/png"), { rectangle });
    if (
      this.disposed ||
      generation !== this.generation ||
      this.view.viewer.isDestroyed()
    ) {
      if ("buffer" in source) source.release();
      return;
    }
    const layer = this.view.viewer.imageryLayers.addImageryProvider(provider);
    if ("buffer" in source) {
      this.gpuTiles.set(layer, source);
      this.diagnostics.liveGpuTiles++;
    }
    (
      layer as ImageryLayer & { chronoscopeEffects: boolean }
    ).chronoscopeEffects = true;
    // A zero-alpha Cesium layer does not load tiles. Keep it almost transparent
    // while the previous atlas remains visible and the new texture is uploaded.
    layer.alpha = 0.001;
    layer.show = true;
    await this.replaceAtlas(layer);
    Object.assign(this.diagnostics, {
      atlasLayers: 1,
      rasterWidth: source.width,
      rasterHeight: source.height,
    });
    this.view.requestRender();
  }
  private replaceAtlas(layer?: ImageryLayer) {
    const old = this.atlas;
    this.nextAtlas = layer;
    // Keep the fade within one refresh period on fast compute devices.
    const fadeMs = this.fastGroundEffects ? 90 : 350;
    return new Promise<void>((resolve) => {
      this.finishTransition = resolve;
      const started = performance.now();
      let frames = 0,
        readyAt: number | undefined;
      const schedule = () => {
        this.transitionFrame = requestAnimationFrame(frame);
        // WKWebView can suspend animation frames in a locked/background window.
        // Finish bounded native requests there without changing foreground FPS.
        this.transitionTimer = setTimeout(() => frame(performance.now()), 200);
      };
      const frame = (now: number) => {
        cancelAnimationFrame(this.transitionFrame);
        clearTimeout(this.transitionTimer);
        if (this.disposed) {
          resolve();
          return;
        }
        // Wait for real scene frames and tile readiness, bounded independently
        // of public WMTS sources that might remain loading or unreachable.
        if (
          readyAt === undefined &&
          ++frames >= 2 &&
          (!layer ||
            this.view.viewer.scene.globe.tilesLoaded ||
            now - started >= 1200)
        )
          readyAt = now;
        const fraction =
          readyAt === undefined
            ? 0
            : this.playback && old
              ? Math.min(1, (now - readyAt) / fadeMs)
              : 1;
        const mix = fraction * fraction * (3 - 2 * fraction);
        if (layer) layer.alpha = Math.max(0.001, mix);
        if (old) old.alpha = 1 - mix;
        this.view.requestRender();
        if (fraction < 1) schedule();
        else {
          if (old) this.retireAtlas(old);
          this.atlas = layer;
          this.nextAtlas = undefined;
          this.transitionFrame = 0;
          this.finishTransition = undefined;
          this.diagnostics.atlasLayers = layer ? 1 : 0;
          resolve();
        }
      };
      schedule();
    });
  }
  private updateHexDensity(bins: DisplayBin[], maximum: number): boolean {
    const density = this.hexDensity, v = this.view;
    if (!density?.primitive.ready || density.picks.size !== bins.length ||
        density.terrainGeneration !== v.terrainGeneration ||
        density.exaggeration !== v.exaggeration) return false;

    const updates = [];
    for (const bin of bins) {
      const pick = bin.cell.hex_id && density.picks.get(bin.cell.hex_id);
      if (!pick) return false;
      const attributes = density.primitive.getGeometryInstanceAttributes(pick);
      const previous = attributes?.color as Uint8Array | undefined;
      if (!previous) return false;
      const color = ColorGeometryInstanceAttribute.toValue(this.color(bin, maximum, 0.68));
      updates.push({ pick, bin, attributes, color, previous });
    }
    for (const { pick, bin, attributes, color, previous } of updates) {
      if (!color.every((value, i) => value === previous[i])) attributes.color = color;
      // Cesium keeps this object's identity for picking. Retain the latest
      // viewport, count and member descriptor through each recolor.
      pick.bin = bin;
    }
    return true;
  }
  private async density(p: DisplayPacket, maximum: number) {
    const v = this.view;
    if (v.mode === "map" && p.bins[0]?.boundary) {
      const picks = new Map<string, HexPick>();
      const instances = p.bins.map((bin) => {
        const pick: HexPick = { kind: "cluster", bin };
        picks.set(bin.cell.hex_id!, pick);
        return new GeometryInstance({
          geometry: new PolygonGeometry({
            polygonHierarchy: new PolygonHierarchy(
              Cartesian3.fromDegreesArray(bin.boundary!.flat()),
            ),
            vertexFormat: PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
          }),
          attributes: {
            color: ColorGeometryInstanceAttribute.fromColor(
              this.color(bin, maximum, 0.68),
            ),
          },
          id: pick,
        });
      });
      this.hexDensity = {
        primitive: v.viewer.scene.groundPrimitives.add(
          new GroundPrimitive({
            geometryInstances: instances,
            appearance: new PerInstanceColorAppearance({ flat: true, translucent: true }),
            classificationType: ClassificationType.TERRAIN,
          }),
        ),
        picks,
        terrainGeneration: v.terrainGeneration,
        exaggeration: v.exaggeration,
      };
      this.diagnostics.densityInstances = instances.length;
    } else if (v.mode !== "space-time") {
      const bounds = [180, 90, -180, -90],
        canvas = document.createElement("canvas");
      for (const bin of p.bins) {
        bounds[0] = Math.min(bounds[0], bin.bounds[0]);
        bounds[1] = Math.min(bounds[1], bin.bounds[1]);
        bounds[2] = Math.max(bounds[2], bin.bounds[2]);
        bounds[3] = Math.max(bounds[3], bin.bounds[3]);
      }
      canvas.width = 1024;
      canvas.height = 512;
      const context = canvas.getContext("2d")!;
      for (const b of p.bins) {
        const box = b.bounds,
          c = this.color(b, maximum, 0.68);
        context.fillStyle = c.toCssColorString();
        context.fillRect(
          ((box[0] - bounds[0]) / (bounds[2] - bounds[0])) * canvas.width,
          ((bounds[3] - box[3]) / (bounds[3] - bounds[1])) * canvas.height,
          ((box[2] - box[0]) / (bounds[2] - bounds[0])) * canvas.width,
          ((box[3] - box[1]) / (bounds[3] - bounds[1])) * canvas.height,
        );
      }
      await this.addAtlas(canvas, bounds, this.generation);
    } else {
      const instances = p.bins.map((bin) => {
        const b = bin.bounds,
          time = (bin.first_time + bin.last_time) / 2;
        const positions = [
          [b[1], b[0]],
          [b[1], b[2]],
          [b[3], b[2]],
          [b[3], b[0]],
        ].map(([lat, lon]) => v.position(lat, lon, time));
        return new GeometryInstance({
          geometry: new PolygonGeometry({
            polygonHierarchy: new PolygonHierarchy(positions),
            perPositionHeight: true,
            vertexFormat: PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
          }),
          attributes: {
            color: ColorGeometryInstanceAttribute.fromColor(
              this.color(bin, maximum, 0.68),
            ),
          },
          id: { kind: "cluster", bin },
        });
      });
      this.densityPrimitive = v.viewer.scene.primitives.add(
        new Primitive({
          geometryInstances: instances,
          appearance: new PerInstanceColorAppearance({
            flat: true,
            translucent: true,
            closed: false,
          }),
          asynchronous: false,
          releaseGeometryInstances: true,
        }),
      );
      this.diagnostics.densityInstances = instances.length;
    }
  }
  private async groundEffects() {
    const p = this.packet,
      o = this.options;
    if (!p || !p.bins.length || this.disposed) return;
    if (!this.optimizedPlayback) { this.worker?.terminate(); this.worker=undefined; }
    this.finishWorker?.();
    const generation = ++this.generation;
    const metres = this.metresPerPixel();
    this.effectScale = metres;
    const data = this.playback
      ? this.view.bounds
      : p.bounds || this.view.bounds;
    const middle = (data[1] + data[3]) / 2;
    const reference =
      o.heat_reference_zoom == null
        ? 1
        : 2 **
          (Math.log2(40075016.68557849 / (256 * metres)) -
            o.heat_reference_zoom);
    const heatMetres = Math.max(1, o.heat_radius * reference * metres),
      bloomMetres = (8 + 80 * o.bloom_radius) * metres;
    const influence = Math.max(
      o.mode === "heatmap" ? heatMetres : 0,
      o.bloom ? bloomMetres : 0,
    );
    const latPad = Math.max(1e-7, (influence / 111320) * 2),
      lonPad = latPad / Math.max(0.01, Math.cos((middle * Math.PI) / 180));
    const bounds = [
      Math.max(-180, data[0] - lonPad),
      Math.max(-90, data[1] - latPad),
      Math.min(180, data[2] + lonPad),
      Math.min(90, data[3] + latPad),
    ];
    if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return;
    const width = 512,
      height = 512;
    const xMetres =
        (bounds[2] - bounds[0]) *
        111320 *
        Math.max(0.01, Math.cos((middle * Math.PI) / 180)),
      yMetres = (bounds[3] - bounds[1]) * 111320;
    const radius = (m: number, size: number, length: number) =>
      Math.max(1, Math.min(256, (m / length) * size));
    const request: GroundEffectRequest = {
      width,
      height,
      points: p.bins.map((bin) => ({
        x: (bin.longitude - bounds[0]) / (bounds[2] - bounds[0]),
        y: (bounds[3] - bin.latitude) / (bounds[3] - bounds[1]),
        count: bin.count,
        weight: o.heat_weight === "count" ? bin.count : bin.weight,
      })),
      heat: o.mode === "heatmap",
      heatRadius: radius(heatMetres, width, xMetres),
      heatRadiusY: radius(heatMetres, height, yMetres),
      heatMaximum: o.heat_max,
      bloom: o.bloom,
      bloomRadius: radius(bloomMetres, width, xMetres),
      bloomRadiusY: radius(bloomMetres, height, yMetres),
      bloomStrength: Math.max(0, Math.min(10, o.bloom_strength)),
      bloomThreshold: o.bloom_threshold,
      bloomExposure: this.playback ? this.exposure : undefined,
    };
    Object.assign(this.diagnostics, { pending: true, error: "" });
    this.diagnostics.groundEffectBuilds++;
    const present = async (result: GroundEffectResult | GroundFrame) => {
      try {
        if (this.playback && this.exposure === undefined)
          this.exposure = result.exposure;
        if ("tile" in result) {
          await this.addAtlas(result.tile, bounds, generation);
        } else {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          canvas.getContext("2d")!.putImageData(new ImageData(result.image, width, height), 0, 0);
          await this.addAtlas(canvas, bounds, generation);
        }
        if (generation !== this.generation || this.disposed) return;
        Object.assign(this.diagnostics, {
          heatPeak: result.peak,
          heatCeiling: result.ceiling,
          pending: false,
        });
      } catch (error) {
        if ("tile" in result) result.tile.release();
        this.diagnostics.error = String(error);
        this.diagnostics.pending = false;
      }
    };
    if (typeof __TIMESCOPE_WEBGPU__ !== "undefined" && __TIMESCOPE_WEBGPU__ && !this.computeDisabled) {
      const scene = this.view.viewer.scene as { context?: {device?: GPUDevice} };
      const device = scene.context?.device;
      if (device && gpuProvider) {
        try {
          if (!this.compute) {
            const { GroundCompute } = await import("./cesium-effects-webgpu");
            if (generation !== this.generation || this.disposed) return;
            this.compute = new GroundCompute(device);
          }
          const started = performance.now();
          const result = await this.compute.render(request);
          if (generation !== this.generation || this.disposed) {
            result?.tile.release();
            return;
          }
          if (result) {
            this.lastComputeMs = performance.now() - started;
            this.diagnostics.computeBuilds++;
            this.diagnostics.computeReadbackBytes += result.readbackBytes;
            return present(result);
          }
        } catch (error) {
          if (generation !== this.generation || this.disposed) return;
          this.compute?.destroy();
          this.compute = undefined;
          this.computeDisabled = true;
          this.diagnostics.computeError = String(error);
        }
        this.lastComputeMs = Infinity;
        this.diagnostics.computeFallbacks++;
      }
    }
    await new Promise<void>((resolve) => {
      this.finishWorker = resolve;
      const worker = this.worker || new Worker(
        new URL("./cesium-effects-worker.ts", import.meta.url),
        { type: "module" },
      );
      if (this.worker !== worker) this.diagnostics.workerStarts++;
      this.worker = worker;
      const finish = () => {
        if (!this.optimizedPlayback) worker.terminate();
        if (this.worker === worker) {
          if (!this.optimizedPlayback) this.worker = undefined;
          if (this.finishWorker === resolve) this.finishWorker = undefined;
        }
        resolve();
      };
      worker.onmessage = async (event: MessageEvent) => {
        if (event.data.id !== generation) return;
        if (generation !== this.generation || this.disposed) {
          finish();
          return;
        }
        if (event.data.error) {
          this.diagnostics.error = event.data.error;
          this.diagnostics.pending = false;
          finish();
          return;
        }
        await present(event.data);
        finish();
      };
      worker.onerror = (error) => {
        worker.terminate(); if (this.worker===worker) this.worker=undefined;
        this.diagnostics.error = error.message;
        this.diagnostics.pending = false;
        finish();
      };
      worker.postMessage({ ...request, id: generation });
    });
  }
}
