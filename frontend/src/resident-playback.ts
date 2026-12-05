// Experimental playback renderer. The engine still owns all analytical filters.
import {
  BoundingSphere,
  Cartesian4,
  ComponentDatatype,
  Geometry,
  GeometryAttribute,
  GeometryAttributes,
  GeometryInstance,
  Material,
  MaterialAppearance,
  Primitive,
  PrimitiveType,
  type Cartesian3,
  type Color,
  type Scene,
} from "cesium";
import type { EventCircleOutline } from "./scene-appearance";
import type { Point } from "./types";
import { ResidentLines } from "./resident-lines";
import { timeParts, orderedTrackIndices } from "./resident-track-math";

interface ResidentOptions {
  points: boolean;
  tracks: boolean;
  pointScale: number;
  pointOutline?: EventCircleOutline;
  trackOpacity: number;
  gapSeconds: number;
  ground?: (point: Point) => Cartesian3;
  groundTracks?: (point: Point) => Cartesian3;
  trailOpacity?: number;
  stemOpacity?: number;
  curvedTracks?: boolean;
  maximumStep?: number;
  selection?: boolean;
}

const timeWindowShader = `
uniform vec4 residentWindow;
float timeDifference(vec2 time, vec2 bound) {
  return (time.x - bound.x) + (time.y - bound.y);
}`;

const vertexShader = `
in vec3 position3DHigh;
in vec3 position3DLow;
in float batchId;
#ifdef RESIDENT_POINTS
in vec2 sampleTimes;
#else
in vec4 sampleTimes;
out vec2 v_sampleTime;
#endif
in vec4 sampleColor;
${timeWindowShader}
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_sampleColor;
void main() {
#ifdef RESIDENT_POINTS
  bool hidden = timeDifference(sampleTimes, residentWindow.xy) < 0.0 ||
                timeDifference(sampleTimes, residentWindow.zw) > 0.0;
#else
  // Reject an entire segment only when both ends are outside on the same
  // side. Leave room for float interpolation at the window boundary.
  const float padding = 1.0e-7;
  bool hidden =
    (timeDifference(sampleTimes.xy, residentWindow.xy) < -padding &&
     timeDifference(sampleTimes.zw, residentWindow.xy) < -padding) ||
    (timeDifference(sampleTimes.xy, residentWindow.zw) > padding &&
     timeDifference(sampleTimes.zw, residentWindow.zw) > padding);
  v_sampleTime = sampleTimes.xy;
#endif
  if (hidden) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 1.0;
    return;
  }
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = vec3(0.0, 0.0, 1.0);
  v_sampleColor = sampleColor;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
  gl_PointSize = 7.0 * czm_pixelRatio;
}`;

export class ResidentPlayback {
  private primitives: Primitive[] = [];
  private materials: Material[] = [];
  private primitiveWindow = new Cartesian4(0, 0, 1, 0);
  private start = 0;
  private end = 1;
  readonly epoch: number;
  readonly span: number;
  readonly pointCount: number;
  segmentCount = 0;
  preparedBytes = 0;
  preparationMs = 0;
  private pending?: Generator<void>;
  private uploads: (() => void)[] = [];
  private uploadBatches = 0;
  private largestUploadVertices = 0;
  private uploadWarmupMs = 0;
  private groups = new Map<number, Point[]>();
  private byId = new Map<string, Point>();
  private positionsById = new Map<string, Cartesian3>();
  private lines?: ResidentLines;
  private selection?: ResidentPlayback;
  private selectionKey = "";

  constructor(
    private scene: Scene,
    points: Point[],
    position: (point: Point) => Cartesian3,
    color: (entity: number) => Color,
    private options: ResidentOptions = {
      points: true,
      tracks: true,
      pointScale: 1,
      trackOpacity: 0.25,
      gapSeconds: 0,
    },
    private incremental = false,
  ) {
    const started = performance.now();
    if (!points.length || points.length > 100000)
      throw Error("Smooth graphics requires 1-100,000 points");
    // Flat tracks are regional. Curved tracks handle date-line splitting;
    // rich geometry and duration semantics stay with the canonical renderer.
    const west = points.reduce((n, p) => Math.min(n, p.lon), Infinity),
      east = points.reduce((n, p) => Math.max(n, p.lon), -Infinity);
    if (
      !options.curvedTracks &&
      (east - west > 120 || west < -170 || east > 170)
    )
      throw Error("Resident preview currently requires a regional dataset");
    this.epoch = points.reduce((n, p) => Math.min(n, p.time), Infinity);
    this.span = Math.max(
      1,
      points.reduce((n, p) => Math.max(n, p.time), -Infinity) - this.epoch,
    );
    this.pointCount = points.length;
    this.pending = this.construct(points, position, color, options);
    if (!incremental) {
      try {
        for (const _ of this.pending) { /* small synchronous overlays */ }
        this.pending = undefined;
        this.preparedBytes += this.lines?.preparedBytes || 0;
      } catch (error) { this.destroy(); throw error; }
    }
    this.preparationMs = performance.now() - started;
  }

  private *construct(points: Point[], position: (point: Point) => Cartesian3,
    color: (entity: number) => Color, options: ResidentOptions): Generator<void> {
    // Resolve colors and positions once per entity/record, including curved runs.
    const colorSource = color, colorCache = new Map<number, Color>();
    color = entity => {
      let value = colorCache.get(entity);
      if (!value) { value = colorSource(entity); colorCache.set(entity, value); }
      return value;
    };
    const positions: Cartesian3[] = [];
    const originalPosition = position;
    for (let i=0;i<points.length;i++) {
      const point=points[i],value=originalPosition(point);
      positions.push(value);this.positionsById.set(point.id,value);this.byId.set(point.id,point);
      const group = this.groups.get(point.entity) || [];
      group.push(point);
      this.groups.set(point.entity, group);
      if(i%512===511)yield;
    }
    position = p => this.positionsById.get(p.id) || originalPosition(p);
    if (this.groups.size > 2048)
      throw Error("This dataset uses standard playback");
    const order = yield* orderedTrackIndices(points);
    const edges: number[] = [];
    for (let i = 1; i < order.length; i++) {
      const a = order[i - 1],
        b = order[i];
      if (
        points[a].entity === points[b].entity &&
        !points[a].inferred &&
        !points[b].inferred &&
        (!options.gapSeconds ||
          points[b].time - points[a].time <= options.gapSeconds)
      )
        edges.push(a, b);
      if(i%512===511)yield;
    }
    this.segmentCount = edges.length / 2;
    this.preparedBytes =
      (options.points
        ? yield* this.add(
            points.map((_, i) => i),
            PrimitiveType.POINTS,
            points,
            positions,
            color,
          )
        : 0) +
      (options.tracks && !options.curvedTracks
        ? yield* this.add(edges, PrimitiveType.LINES, points, positions, color)
        : 0);
    if (options.curvedTracks) {
      this.lines = new ResidentLines(this.scene, this.epoch, this.span, this.incremental);
      const lines = this.lines;
        if (options.tracks)
          yield* lines.prepareTracks(points, order, position, color, options.gapSeconds,
            options.trackOpacity, options.maximumStep ?? 200000);
        if (options.groundTracks)
          yield* lines.prepareTracks(points, order, options.groundTracks, color, options.gapSeconds,
            options.trailOpacity ?? 0.25, options.maximumStep ?? 200000, 2);
        if (options.ground)
          yield* lines.prepareStems(points, options.ground, position, options.stemOpacity ?? 0.15);
        lines.seal();
    }
    if (options.ground && !options.curvedTracks) {
      const stemPoints: Point[] = [],
        stemPositions: Cartesian3[] = [];
      for(let i=0;i<points.length;i++) {
        const p=points[i];
        stemPoints.push(p, p);
        stemPositions.push(options.ground!(p), positions[i]);
        if(i%512===511)yield;
      }
      this.preparedBytes += yield* this.add(
        stemPoints.map((_, i) => i),
        PrimitiveType.LINES,
        stemPoints,
        stemPositions,
        () => ({ red: 0.6, green: 0.72, blue: 0.78 }) as Color,
        options.stemOpacity ?? 0.15,
      );
    }
    if (options.groundTracks && !options.curvedTracks) {
      const groundPositions: Cartesian3[]=[];
      for(let i=0;i<points.length;i++){groundPositions.push(options.groundTracks(points[i]));if(i%512===511)yield;}
      this.preparedBytes += yield* this.add(
        edges,
        PrimitiveType.LINES,
        points,
        groundPositions,
        color,
        options.trailOpacity ?? 0.25,
      );
    }
  }

  /** Warm discarded geometry while the current renderer remains visible.
   * Yield curved preparation to input/rendering; cancel obsolete work promptly. */
  async prepare(accept: () => boolean, requestRender = () => this.scene.requestRender()) {
    const started = performance.now();
    const alive = () => accept() && !this.scene.isDestroyed();
    this.setWindow(this.epoch + this.span, this.epoch - this.span);
    if (this.pending) {
      let deadline = performance.now() + 6;
      while(true) {
        if (!alive()) return false;
        if(this.pending.next().done)break;
        if (performance.now() >= deadline) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          deadline = performance.now() + 6;
        }
      }
      this.pending = undefined;
      this.preparedBytes += this.lines?.preparedBytes || 0;
      // The line material was created at seal(), after the first discarded window.
      this.setWindow(this.epoch + this.span, this.epoch - this.span);
    }
    // This optional optimization also runs before attached Play replies. Leave
    // room inside the desktop's 15-second deadline for standard playback when
    // an occluded/hidden WebView or stalled GPU never uploads the primitives.
    const limit = performance.now() + 5000;
    const ready = () => this.primitives.every(p => p.ready) && (!this.lines || this.lines.ready);
    const warmStarted = performance.now();
    // One bounded upload at a time. Waking the view keeps the idle frame-rate
    // reduction from delaying preparation; the old scene remains visible.
    do {
      if (!alive()) return false;
      const upload = this.uploads.shift() || this.lines?.takeUpload();
      upload?.();
      do {
        if (!alive()) return false;
        requestRender();
        await new Promise<void>(resolve => setTimeout(resolve, 16));
        if (performance.now() > limit) throw Error("Prepared graphics timed out");
      } while (!this.primitives.every(p => p.ready) || (this.lines && !this.lines.uploadedReady));
    } while (this.uploads.length || this.lines?.pendingUploads);
    this.uploadWarmupMs = performance.now() - warmStarted;
    if (alive() && ready()) {
      this.preparationMs += performance.now() - started;
      return true;
    }
    return false;
  }

  private *add(
    indices: number[],
    primitiveType: PrimitiveType,
    points: Point[],
    positions: Cartesian3[],
    color: (entity: number) => Color,
    opacity = this.options.trackOpacity,
  ): Generator<void,number> {
    if (!indices.length) return 0;
    const isPoint = primitiveType === PrimitiveType.POINTS;
    const timeComponents = isPoint ? 2 : 4;
    const outline = isPoint && !this.options.selection ? this.options.pointOutline : undefined;
    const fillDiameter = 7 * this.options.pointScale;
    const diameter = fillDiameter + (outline ? outline.width * 2 : this.options.selection ? 3 : 0);
    let pointStyle = "";
    if (this.options.selection) {
      pointStyle = "float radius = length(gl_PointCoord - vec2(0.5)); if (radius > 0.5 || radius < 0.35) discard;";
    } else if (outline) {
      pointStyle = `
        float radius = length(gl_PointCoord - vec2(0.5));
        float edge = 0.5 * fwidth(radius);
        float rim = smoothstep(innerRadius - edge, innerRadius + edge, radius);
        m.diffuse = mix(m.diffuse, outlineColor.rgb, rim);
        m.alpha = mix(m.alpha, outlineColor.a, rim) *
                  (1.0 - smoothstep(0.5 - edge, 0.5 + edge, radius));`;
    } else if (isPoint) {
      pointStyle = `
        float radius = length(gl_PointCoord - vec2(0.5));
        if (radius > 0.5) discard;
        m.alpha *= 1.0 - smoothstep(0.2, 0.5, radius);`;
    }
    const material = new Material({
      fabric: {
        type: this.options.selection
          ? "ResidentSelectionRing"
          : isPoint
            ? outline ? "ResidentOutlinedPoints" : "ResidentPreviewPoints"
            : "ResidentPreviewTracks",
        ...(outline && {
          uniforms: {
            outlineColor: outline.color,
            innerRadius: 0.5 * fillDiameter / diameter,
          },
        }),
        source: `in vec4 v_sampleColor;
      ${isPoint ? "" : `${timeWindowShader}\nin vec2 v_sampleTime;`}
      czm_material czm_getMaterial(czm_materialInput materialInput) {
        ${isPoint ? "" : `if (timeDifference(v_sampleTime, residentWindow.xy) < 0.0 ||
                              timeDifference(v_sampleTime, residentWindow.zw) > 0.0) discard;`}
        czm_material m = czm_getDefaultMaterial(materialInput);
        m.diffuse = v_sampleColor.rgb;
        m.alpha = v_sampleColor.a;
        ${pointStyle}
        return m;
      }`,
      },
    });
    this.materials.push(material);
    const vertexShaderSource = (isPoint ? "#define RESIDENT_POINTS\n" : "") +
      vertexShader.replace("7.0 * czm_pixelRatio", `${diameter.toFixed(5)} * czm_pixelRatio`);
    const appearance = Object.assign(new MaterialAppearance({
      material, flat: true, translucent: true,
      materialSupport: MaterialAppearance.MaterialSupport.BASIC,
      vertexShaderSource,
    }), { uniforms: { residentWindow: this.primitiveWindow } });
    const instances: {instance: GeometryInstance; count: number}[] = [];
    let bytes = 0;
    const geometryFor = (members: number[], entity?: number) => {
      const xyz = new Float64Array(members.length * 3);
      const times = new Float32Array(members.length * timeComponents);
      const colors = new Uint8Array(members.length * 4);
      const storeTime = (offset: number, time: number) => {
        const relative = (time - this.epoch) / this.span;
        times[offset] = relative;
        times[offset + 1] = relative - times[offset];
      };
      for (let i = 0; i < members.length; i++) {
        const index = members[i];
        const position = positions[index], point = points[index], tint = color(point.entity);
        xyz[i * 3] = position.x;
        xyz[i * 3 + 1] = position.y;
        xyz[i * 3 + 2] = position.z;
        const offset = i * timeComponents;
        storeTime(offset, point.time);
        if (!isPoint) {
          const partner = i % 2 === 0 ? i + 1 : i - 1;
          storeTime(offset + 2, points[members[partner]].time);
        }
        colors[i * 4] = tint.red * 255;
        colors[i * 4 + 1] = tint.green * 255;
        colors[i * 4 + 2] = tint.blue * 255;
        colors[i * 4 + 3] = isPoint ? 230 : opacity * 255;
      }
      bytes += xyz.byteLength + times.byteLength + colors.byteLength;
      const geometry=new Geometry({
        attributes:Object.assign(new GeometryAttributes(),{
          position:new GeometryAttribute({componentDatatype:ComponentDatatype.DOUBLE,componentsPerAttribute:3,values:xyz}),
          sampleTimes:new GeometryAttribute({componentDatatype:ComponentDatatype.FLOAT,componentsPerAttribute:timeComponents,values:times}),
          sampleColor:new GeometryAttribute({componentDatatype:ComponentDatatype.UNSIGNED_BYTE,componentsPerAttribute:4,normalize:true,values:colors}),
        }),primitiveType,boundingSphere:BoundingSphere.fromVertices(xyz),
      });
      // Cesium's raw LINES longitude splitter copies positions/applyOffset,
      // not our per-vertex time/color attributes. A broad Time-frame sphere
      // can trigger that splitter even when records never cross the seam.
      // Reject before installing any staged buffers; canonical lines preserve
      // all features and filtering without publishing invalid GPU geometry.
      const sphere=geometry.boundingSphere!;
      if(!isPoint && sphere.center.x-sphere.radius<=0 && Math.abs(sphere.center.y)<=sphere.radius)
        throw Error("This track frame uses standard rendering to preserve time and color attributes");
      instances.push({instance:new GeometryInstance({geometry,...(isPoint?{id:{residentEntity:entity!,residentSelection:!!this.options.selection}}:{})}),count:members.length});
    };
    // Point pages retain entity IDs for exact CPU-assisted GPU picking. Line
    // pages end on segment pairs so no segment is lost or joined to another.
    if(isPoint) {
      const grouped=new Map<number,number[]>();
      for(let i=0;i<indices.length;i++){const index=indices[i],e=points[index].entity,group=grouped.get(e)||[];group.push(index);grouped.set(e,group);if(i%512===511)yield;}
      for(const [entity,members] of grouped)for(let i=0;i<members.length;i+=8192){geometryFor(members.slice(i,i+8192),entity);yield;}
    } else for(let i=0;i<indices.length;i+=8192){geometryFor(indices.slice(i,i+8192));yield;}
    let page: GeometryInstance[]=[],count=0;
    const flush=()=>{
      if(!page.length)return;
      const geometryInstances=page,vertices=count;
      const upload=()=>this.primitives.push(this.scene.primitives.add(new Primitive({
        geometryInstances,appearance,asynchronous:false,allowPicking:isPoint,compressVertices:false,
      })));
      if(this.incremental)this.uploads.push(upload);else upload();
      this.uploadBatches++;this.largestUploadVertices=Math.max(this.largestUploadVertices,vertices);
      page=[];count=0;
    };
    for(const item of instances){if(count+item.count>8192)flush();page.push(item.instance);count+=item.count;}
    flush();
    return bytes;
  }

  setWindow(start: number, end: number) {
    this.start = start;
    this.end = end;
    const bounds = this.primitiveWindow;
    [bounds.x, bounds.y] = timeParts((start - this.epoch) / this.span);
    [bounds.z, bounds.w] = timeParts((end - this.epoch) / this.span);
    this.lines?.setWindow(start, end);
    this.selection?.setWindow(start, end);
    this.scene.requestRender();
  }
  point(id: string) {
    return this.byId.get(id);
  }
  visiblePoint(id: string) {
    const point = this.byId.get(id);
    return point && point.time >= this.start && point.time <= this.end
      ? point
      : undefined;
  }
  setSelection(ids: readonly string[], color: Color) {
    const key = JSON.stringify([ids, color.toCssColorString()]);
    if (key === this.selectionKey) return;
    this.selectionKey = key;
    this.selection?.destroy();
    this.selection = undefined;
    const selected = ids.flatMap((id) => {
      const p = this.byId.get(id);
      return p ? [p] : [];
    });
    if (selected.length) {
      this.selection = new ResidentPlayback(
        this.scene,
        selected,
        (p) => this.positionsById.get(p.id)!,
        () => color,
        {
          points: true,
          tracks: false,
          pointScale: this.options.pointScale,
          trackOpacity: 1,
          gapSeconds: 0,
          selection: true,
          curvedTracks: true,
        },
      );
      this.selection.setWindow(this.start, this.end);
    }
  }
  pointPosition(id: string) {
    return this.positionsById.get(id);
  }
  visiblePoints() {
    return [...this.byId.values()].filter(
      (p) => p.time >= this.start && p.time <= this.end,
    );
  }
  pick(
    entity: number,
    x: number,
    y: number,
    project: (point: Point) => { x: number; y: number } | undefined,
    selectedOnly = false,
  ): string | undefined {
    if (selectedOnly) return this.selection?.pick(entity, x, y, project);
    let result: Point | undefined,
      distance = Math.max(7, 5 * this.options.pointScale) ** 2;
    for (const point of this.groups.get(entity) || []) {
      if (point.time < this.start || point.time > this.end) continue;
      const pixel = project(point);
      if (!pixel) continue;
      const d = (pixel.x - x) ** 2 + (pixel.y - y) ** 2;
      if (d < distance) {
        result = point;
        distance = d;
      }
    }
    return result?.id;
  }
  diagnostics() {
    return {
      uploadBatches: this.uploadBatches + (this.lines?.batches || 0),
      largestUploadVertices: Math.max(this.largestUploadVertices,this.lines?.largestUploadVertices || 0),
      uploadWarmupMs: this.uploadWarmupMs,
      pointCount: this.pointCount,
      segmentCount: this.segmentCount,
      preparedBytes: this.preparedBytes,
      preparationMs: this.preparationMs,
      selectedCount: this.selection?.pointCount || 0,
      window: [this.start, this.end],
      drawPrimitives: this.primitives.length + (this.lines?.batches || 0),
      curvedTracks: this.lines
        ? {
            batches: this.lines.batches,
            runs: this.lines.runs,
            vertices: this.lines.vertices,
            dateLineCuts: this.lines.dateLineCuts,
            interpolated: this.lines.interpolated,
            coarsened: this.lines.coarsened,
          }
        : null,
    };
  }
  destroy() {
    this.pending = undefined;
    this.selection?.destroy();
    this.selection = undefined;
    this.lines?.destroy();
    this.lines = undefined;
    if (!this.scene.isDestroyed())
      for (const primitive of this.primitives) this.scene.primitives.remove(primitive);
    this.primitives = [];
    for(const material of this.materials) material.destroy();
    this.materials = [];
    this.uploads = [];
    this.byId.clear();this.positionsById.clear();this.groups.clear();
    if (!this.scene.isDestroyed()) this.scene.requestRender();
  }
}
